import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import type { Occurrence, Replacement } from './occurrences.ts';
import { splice } from './occurrences.ts';
import { SqlParseError } from './pg-ast.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { isRefusal } from './sql-driver.ts';

/** Each attempt is a transaction and a session reset of its own, so their number per query is limited. */
const MAX_ATTEMPTS = 20;

/** Occurrences asked for under one number. */
type Unit = readonly Occurrence[];

type Outcome = { readonly oids: readonly number[] } | { readonly refusal: string };

const INTERVAL = "'1 day'::interval";

/** What a stand-in writes for an addend: its value, or a text. */
type Written = 'value' | 'NULL' | typeof INTERVAL;

/** An operand of `+`, `-` or a RANGE offset, beside which a NULL can leave the operator ambiguous. */
function isAddend({ parameter: { use } }: Occurrence): boolean {
  return use === 'shift' || use === 'pairedShift' || use === 'distance';
}

/** Writes an addend beside another parameter as `paired`, any other addend as `other` and the rest as NULL. */
function standInWriting([paired, other]: readonly [Written, Written]): Replacement {
  return (occurrence) => {
    if (!isAddend(occurrence)) {
      return 'NULL';
    }
    const written = occurrence.parameter.use === 'pairedShift' ? paired : other;
    return written === 'value' ? occurrence.value : written;
  };
}

function halves(units: readonly Unit[]): Unit[][] {
  const middle = Math.ceil(units.length / 2);
  return [units.slice(0, middle), units.slice(middle)];
}

/** Asks Postgres once for the types of the parameters of `text`. */
async function attempt(driver: Pick<SqlExecutor, 'parameterTypes'>, text: string): Promise<Outcome> {
  try {
    return { oids: await driver.parameterTypes(text) };
  } catch (error) {
    if (!isRefusal(error) && !(error instanceof SqlParseError)) {
      throw error;
    }
    return { refusal: errorMessage(error) };
  }
}

/**
 * The type OIDs Postgres infers for the occurrences of `units`, which are those that neither a cast nor a column types.
 * One parameter without a type makes Postgres refuse the whole statement, so after a refusal it is asked about smaller
 * groups. An occurrence missing from the result has no known type.
 */
export async function inferTypes(
  driver: Pick<SqlExecutor, 'parameterTypes'>,
  query: string,
  occurrences: readonly Occurrence[],
  units: readonly Unit[]
): Promise<ReadonlyMap<Occurrence, number>> {
  const types = new Map<Occurrence, number>();
  const untyped = new Set(units.flat());
  let attempts = 0;
  let firstRefusal: string | undefined;

  /** Asks for the types of `asked`, writing the other untyped occurrences as `standIn` says. False when refused. */
  const ask = async (asked: readonly Unit[], standIn: Replacement): Promise<boolean> => {
    attempts += 1;
    const numbers = new Map(asked.flatMap((unit, index) => unit.map((occurrence) => [occurrence, `$${index + 1}`])));
    // Every other parameter keeps its value: restricted mode wants a constant LIKE pattern, and `interval $1` does not
    // parse.
    const text = splice(
      query,
      occurrences,
      (occurrence) => numbers.get(occurrence) ?? (untyped.has(occurrence) ? standIn(occurrence) : occurrence.value)
    );
    const outcome = await attempt(driver, text);
    if ('refusal' in outcome) {
      firstRefusal ??= outcome.refusal;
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
    for (const standIn of written.map(standInWriting)) {
      if (await ask([], standIn)) {
        return standIn;
      }
    }
    return undefined;
  };

  let limitReached = false;
  if (!(await ask(units, () => 'NULL')) && units.length > 1) {
    const standIn = await findStandIn();
    if (standIn) {
      // Breadth first, so the attempts go to the large groups before the small ones.
      const queue = halves(units);
      while (queue.length > 0) {
        if (attempts >= MAX_ATTEMPTS) {
          break;
        }
        const group = queue.shift() ?? [];
        if (!(await ask(group, standIn)) && group.length > 1) {
          queue.push(...halves(group));
        }
      }
      limitReached = queue.length > 0;
    }
  }

  const guessed = untyped.size - types.size;
  if (guessed > 0 && firstRefusal !== undefined) {
    const reason = limitReached
      ? `: their types were not found in ${MAX_ATTEMPTS} attempts. The first refusal`
      : ', as their types cannot be inferred';
    log('WARNING', `Guessing ${guessed} of ${untyped.size} untyped parameter values${reason}: ${firstRefusal}`);
  }
  return types;
}
