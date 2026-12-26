import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import type { Occurrence, PossibleCopies, Replacement, Unit } from './occurrences.ts';
import { offsetOf, splice } from './occurrences.ts';
import { StatementRefusedError } from './parameter-types.ts';
import { SqlParseError } from './pg-ast.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { isRefusal } from './sql-driver.ts';
import { findStandIn } from './stand-ins.ts';

/** Each attempt is a transaction and a session reset of its own, so their number per query is limited. */
const MAX_ATTEMPTS = 20;

/** `refusedAt` is the `fromEnd` of the refusal, when Postgres places it. */
type Answer = { readonly accepted: true } | { readonly accepted: false; readonly refusedAt: number | undefined };

/** What the attempts to type the parameters of one query share. */
export class Attempts {
  readonly types = new Map<Occurrence, number>();
  firstRefusal: string | undefined;
  /** Set when an attempt was asked for and the limit left none. */
  limitReached = false;
  private count = 0;
  private readonly driver: Pick<SqlExecutor, 'parameterTypes'>;
  private readonly query: string;
  private readonly occurrences: readonly Occurrence[];
  private readonly untyped: ReadonlySet<Occurrence>;

  constructor(
    driver: Pick<SqlExecutor, 'parameterTypes'>,
    query: string,
    occurrences: readonly Occurrence[],
    untyped: ReadonlySet<Occurrence>
  ) {
    this.driver = driver;
    this.query = query;
    this.occurrences = occurrences;
    this.untyped = untyped;
  }

  /** Asks Postgres for the types of `asked`, writing the other untyped occurrences as `standIn` says. */
  async ask(asked: readonly Unit[], standIn: Replacement): Promise<Answer> {
    if (this.count >= MAX_ATTEMPTS) {
      this.limitReached = true;
      return { accepted: false, refusedAt: undefined };
    }
    this.count += 1;
    const numbers = new Map(asked.flatMap((unit, index) => unit.map((occurrence) => [occurrence, `$${index + 1}`])));
    // Every other parameter keeps its value: restricted mode wants a constant LIKE pattern, and `interval $1` does not
    // parse.
    const written = this.unaskedAs(standIn);
    const text = splice(this.query, this.occurrences, (occurrence) => numbers.get(occurrence) ?? written(occurrence));
    let oids: readonly number[];
    try {
      oids = await this.driver.parameterTypes(text);
    } catch (error) {
      if (!isRefusal(error) && !(error instanceof SqlParseError)) {
        throw error;
      }
      this.firstRefusal ??= errorMessage(error);
      return { accepted: false, refusedAt: error instanceof StatementRefusedError ? error.fromEnd : undefined };
    }
    for (const [index, unit] of asked.entries()) {
      const oid = oids[index];
      if (oid !== undefined) {
        for (const occurrence of unit) {
          this.types.set(occurrence, oid);
        }
      }
    }
    return { accepted: true };
  }

  /** `offsetOf` in the text an attempt with no parameters asked sends. */
  offsetOf(standIn: Replacement, fromEnd: number): number | undefined {
    return offsetOf(this.query, this.occurrences, this.unaskedAs(standIn), fromEnd);
  }

  /** `standIn` for the untyped occurrences and the value for every other. */
  private unaskedAs(standIn: Replacement): Replacement {
    return (occurrence) => (this.untyped.has(occurrence) ? standIn(occurrence) : occurrence.value);
  }
}

function halves<T>(items: readonly T[]): T[][] {
  const middle = Math.ceil(items.length / 2);
  return [items.slice(0, middle), items.slice(middle)];
}

/** The groups to ask about after `group` is refused. Each member of a group takes one number. */
function smaller(group: readonly PossibleCopies[]): (readonly PossibleCopies[])[] {
  if (group.length > 1) {
    return halves(group);
  }
  const units = group[0] ?? [];
  return units.length > 1 ? [units.map((unit) => [unit])] : [];
}

async function search(attempts: Attempts, groups: readonly PossibleCopies[]): Promise<void> {
  const units = groups.flat();
  if ((await attempts.ask(units, () => 'NULL')).accepted || units.length === 1) {
    return;
  }
  const askGroup = (group: readonly PossibleCopies[], standIn: Replacement): Promise<Answer> =>
    attempts.ask(
      group.map((together) => together.flat()),
      standIn
    );
  if (groups.length < units.length && (await askGroup(groups, () => 'NULL')).accepted) {
    return;
  }
  const standIn = await findStandIn(attempts, groups);
  if (!standIn) {
    return;
  }
  // Breadth first, so the attempts go to the large groups before the small ones. One group of everything splits into all
  // the units, which were asked about first, so the queue starts with their halves.
  const queue = groups.length > 1 ? smaller(groups) : halves(units.map((unit) => [unit]));
  while (queue.length > 0 && !attempts.limitReached) {
    const group = queue.shift() ?? [];
    if (!(await askGroup(group, standIn)).accepted) {
      queue.push(...smaller(group));
    }
  }
}

/**
 * The type OIDs Postgres infers for the occurrences of `groups`, which are those that neither a cast nor a column types.
 * One parameter without a type makes Postgres refuse the whole statement, so after a refusal it is asked about smaller
 * groups. An occurrence missing from the result has no known type.
 *
 * Each group holds the units that may be copies of one expression, and is asked about under one number. Postgres can
 * refuse one number for expressions that are not copies. It accepts it when the type of the first use suits the others.
 */
export async function inferTypes(
  driver: Pick<SqlExecutor, 'parameterTypes'>,
  query: string,
  occurrences: readonly Occurrence[],
  groups: readonly PossibleCopies[]
): Promise<ReadonlyMap<Occurrence, number>> {
  const untyped = new Set(groups.flat().flat());
  const attempts = new Attempts(driver, query, occurrences, untyped);
  await search(attempts, groups);

  const { types, firstRefusal } = attempts;
  const guessed = untyped.size - types.size;
  if (guessed > 0 && firstRefusal !== undefined) {
    const reason = attempts.limitReached
      ? `: their types were not found in ${MAX_ATTEMPTS} attempts. The first refusal`
      : ', as their types cannot be inferred';
    log('WARNING', `Guessing ${guessed} of ${untyped.size} untyped parameter values${reason}: ${firstRefusal}`);
  }
  return types;
}
