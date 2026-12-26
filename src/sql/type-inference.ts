import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import type { Occurrence, Replacement } from './occurrences.ts';
import { offsetOf, splice } from './occurrences.ts';
import { refusedFromEnd } from './parameter-types.ts';
import { SqlParseError } from './pg-ast.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { isRefusal } from './sql-driver.ts';

/** Each attempt is a transaction and a session reset of its own, so their number per query is limited. */
const MAX_ATTEMPTS = 20;

/** Occurrences asked for under one number. */
type Unit = readonly Occurrence[];

type Outcome =
  | { readonly oids: readonly number[] }
  | { readonly refusal: string; readonly fromEnd: number | undefined };

const INTERVAL = "'1 day'::interval";

/** What a stand-in writes for an addend: its value, or a text. */
type Written = 'value' | 'NULL' | typeof INTERVAL;

/** What one addend is written as, in the order tried. */
const ADDEND_CHOICES: readonly Written[] = ['NULL', 'value', INTERVAL];

/** An operand of `+`, `-` or a RANGE offset, beside which a NULL can leave the operator ambiguous. */
function isAddend({ parameter: { use } }: Occurrence): boolean {
  return use === 'shift' || use === 'pairedShift' || use === 'distance';
}

function write({ value }: Occurrence, written: Written): string {
  return written === 'value' ? value : written;
}

/** Writes an addend beside another parameter as `paired`, any other addend as `other` and the rest as NULL. */
function standInWriting([paired, other]: readonly [Written, Written]): Replacement {
  return (occurrence) => {
    if (!isAddend(occurrence)) {
      return 'NULL';
    }
    return write(occurrence, occurrence.parameter.use === 'pairedShift' ? paired : other);
  };
}

function halves<T>(items: readonly T[]): T[][] {
  const middle = Math.ceil(items.length / 2);
  return [items.slice(0, middle), items.slice(middle)];
}

/** The groups to ask about after `group` is refused. Each member of a group takes one number. */
function smaller(group: readonly (readonly Unit[])[]): (readonly (readonly Unit[])[])[] {
  if (group.length > 1) {
    return halves(group);
  }
  const units = group[0] ?? [];
  return units.length > 1 ? [units.map((unit) => [unit])] : [];
}

/** Asks Postgres once for the types of the parameters of `text`. */
async function attempt(driver: Pick<SqlExecutor, 'parameterTypes'>, text: string): Promise<Outcome> {
  try {
    return { oids: await driver.parameterTypes(text) };
  } catch (error) {
    if (!isRefusal(error) && !(error instanceof SqlParseError)) {
      throw error;
    }
    return { refusal: errorMessage(error), fromEnd: refusedFromEnd(error) };
  }
}

/**
 * The type OIDs Postgres infers for the occurrences of `units`, which are those that neither a cast nor a column types.
 * One parameter without a type makes Postgres refuse the whole statement, so after a refusal it is asked about smaller
 * groups. An occurrence missing from the result has no known type.
 *
 * `possible` holds the units again, together where they may be copies of one expression. A group of them is asked about
 * under one number, which Postgres refuses when they are not copies and their types differ.
 */
export async function inferTypes(
  driver: Pick<SqlExecutor, 'parameterTypes'>,
  query: string,
  occurrences: readonly Occurrence[],
  units: readonly Unit[],
  possible: readonly (readonly Unit[])[]
): Promise<ReadonlyMap<Occurrence, number>> {
  const types = new Map<Occurrence, number>();
  const untyped = new Set(units.flat());
  let attempts = 0;
  let firstRefusal: string | undefined;
  let refusedAt: number | undefined;
  let limitReached = false;

  /** `standIn` for the untyped occurrences and the value for every other. */
  const unaskedAs =
    (standIn: Replacement): Replacement =>
    (occurrence) =>
      untyped.has(occurrence) ? standIn(occurrence) : occurrence.value;

  /** Asks for the types of `asked`, writing the other untyped occurrences as `standIn` says. False when refused. */
  const ask = async (asked: readonly Unit[], standIn: Replacement): Promise<boolean> => {
    attempts += 1;
    const numbers = new Map(asked.flatMap((unit, index) => unit.map((occurrence) => [occurrence, `$${index + 1}`])));
    // Every other parameter keeps its value: restricted mode wants a constant LIKE pattern, and `interval $1` does not
    // parse.
    const written = unaskedAs(standIn);
    const text = splice(query, occurrences, (occurrence) => numbers.get(occurrence) ?? written(occurrence));
    const outcome = await attempt(driver, text);
    if ('refusal' in outcome) {
      firstRefusal ??= outcome.refusal;
      refusedAt = outcome.fromEnd;
      return false;
    }
    for (const [index, unit] of asked.entries()) {
      const oid = outcome.oids[index];
      if (oid !== undefined) {
        for (const occurrence of unit) {
          types.set(occurrence, oid);
        }
      }
    }
    return true;
  };

  /**
   * A stand-in chosen for each addend, for a query that no stand-in suits as a whole. Each refusal that Postgres places
   * at an addend moves that addend and its possible copies to their next choice. `fromEnd` places the refusal of the
   * statement with every choice the first one.
   */
  const chooseStandIn = async (fromEnd: number | undefined): Promise<Replacement | undefined> => {
    // Postgres points at the operator of a `+` or `-`, and at a RANGE offset itself.
    const addends = new Map<number, Occurrence>();
    for (const occurrence of units.flat()) {
      const { use, location, operatorLocation } = occurrence.parameter;
      if (use === 'distance') {
        addends.set(location, occurrence);
      } else if (use === 'shift' && operatorLocation !== undefined) {
        addends.set(operatorLocation, occurrence);
      }
    }
    const copies = new Map<Occurrence, readonly Occurrence[]>();
    for (const group of possible) {
      const together = group.flat();
      for (const occurrence of together) {
        copies.set(occurrence, together);
      }
    }
    const chosen = new Map<Occurrence, number>();
    const standIn: Replacement = (occurrence) => {
      if (!isAddend(occurrence)) {
        return 'NULL';
      }
      const choice = occurrence.parameter.use === 'pairedShift' ? 'value' : ADDEND_CHOICES[chosen.get(occurrence) ?? 0];
      return write(occurrence, choice ?? 'NULL');
    };

    let place = fromEnd;
    while (place !== undefined) {
      const offset = offsetOf(query, occurrences, unaskedAs(standIn), place);
      const addend = offset === undefined ? undefined : addends.get(offset);
      const next = addend === undefined ? 0 : (chosen.get(addend) ?? 0) + 1;
      if (addend === undefined || next === ADDEND_CHOICES.length) {
        return undefined;
      }
      if (attempts >= MAX_ATTEMPTS) {
        limitReached = true;
        return undefined;
      }
      // A copy written differently from the others gets the statement refused.
      for (const copy of copies.get(addend) ?? [addend]) {
        chosen.set(copy, next);
      }
      if (await ask([], standIn)) {
        return standIn;
      }
      place = refusedAt;
    }
    return undefined;
  };

  /** A way to write the unasked occurrences with which Postgres accepts the statement. */
  const findStandIn = async (): Promise<Replacement | undefined> => {
    const unasked = units.flat();
    // A NULL leaves a pair of parameters ambiguous, so a pair keeps its values while another addend of the query may
    // take no number. With a pair, NULL everywhere is never accepted.
    const written: (readonly [Written, Written])[] = unasked.some(({ parameter }) => parameter.use === 'pairedShift')
      ? [
          ['value', 'NULL'],
          ['value', INTERVAL],
        ]
      : [['NULL', 'NULL']];
    if (unasked.some(isAddend)) {
      // A NULL leaves `date + NULL` ambiguous and a guessed number cannot be added to an interval.
      written.push(['value', 'value'], [INTERVAL, INTERVAL]);
    }
    // The first of these writes what `chooseStandIn` starts from, so its refusal is not asked for again.
    let first: number | undefined;
    for (const [index, standIn] of written.map(standInWriting).entries()) {
      if (await ask([], standIn)) {
        return standIn;
      }
      if (index === 0) {
        first = refusedAt;
      }
    }
    return unasked.some(isAddend) ? await chooseStandIn(first) : undefined;
  };

  const askGroup = (group: readonly (readonly Unit[])[], standIn: Replacement): Promise<boolean> =>
    ask(
      group.map((together) => together.flat()),
      standIn
    );

  const search = async (): Promise<void> => {
    if ((await ask(units, () => 'NULL')) || units.length === 1) {
      return;
    }
    if (possible.length < units.length && (await askGroup(possible, () => 'NULL'))) {
      return;
    }
    const standIn = await findStandIn();
    if (!standIn) {
      return;
    }
    // Breadth first, so the attempts go to the large groups before the small ones. One group of everything splits into
    // all the units, which were asked about first, so the queue starts with their halves.
    const queue = possible.length > 1 ? smaller(possible) : halves(units.map((unit) => [unit]));
    while (queue.length > 0) {
      if (attempts >= MAX_ATTEMPTS) {
        break;
      }
      const group = queue.shift() ?? [];
      if (!(await askGroup(group, standIn))) {
        queue.push(...smaller(group));
      }
    }
    limitReached = queue.length > 0;
  };
  await search();

  const guessed = untyped.size - types.size;
  if (guessed > 0 && firstRefusal !== undefined) {
    const reason = limitReached
      ? `: their types were not found in ${MAX_ATTEMPTS} attempts. The first refusal`
      : ', as their types cannot be inferred';
    log('WARNING', `Guessing ${guessed} of ${untyped.size} untyped parameter values${reason}: ${firstRefusal}`);
  }
  return types;
}
