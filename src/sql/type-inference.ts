import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import type { ColumnProfile } from './column-profile.ts';
import type { ParameterUse } from './parameter-uses.ts';
import { SqlParseError } from './pg-ast.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { isRefusal } from './sql-driver.ts';

const PARAM_AT_START_PATTERN = /^\$\d+/u;

/** Each attempt is a transaction and a session reset of its own, so their number per query is limited. */
const MAX_ATTEMPTS = 20;

/** One `$n` with the profile of its column and the value the two give. */
export interface Occurrence {
  readonly parameter: ParameterUse;
  readonly profile: ColumnProfile | null;
  readonly value: string;
}

/** Occurrences asked for under one number. */
export type Unit = readonly Occurrence[];

type Replacement = (occurrence: Occurrence) => string;

/** The query with each `$n` written as `replacement` says, in the order of `occurrences`. */
export function splice(query: string, occurrences: readonly Occurrence[], replacement: Replacement): string {
  // `ParamRef.location` counts UTF-8 bytes, so the text is cut as bytes.
  const bytes = Buffer.from(query);
  let text = bytes.subarray(0, occurrences[0]?.parameter.location).toString();
  for (const [index, occurrence] of occurrences.entries()) {
    const end = occurrences[index + 1]?.parameter.location;
    const piece = bytes.subarray(occurrence.parameter.location, end).toString();
    const value = replacement(occurrence);
    // A function, since `$` in a replacement string is special and a value may contain it.
    text += piece.replace(PARAM_AT_START_PATTERN, () => value);
  }
  return text;
}

/** An operand of `+`, `-` or a RANGE offset, beside which a NULL can leave the operator ambiguous. */
function isAddend({ parameter }: Occurrence): boolean {
  return parameter.use === 'shift' || parameter.use === 'distance';
}

function halves(units: readonly Unit[]): Unit[][] {
  const middle = Math.ceil(units.length / 2);
  return [units.slice(0, middle), units.slice(middle)];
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
  if (units.length === 0) {
    return types;
  }
  const untyped = new Set(units.flat());
  let attempts = 0;
  let firstRefusal: string | undefined;

  /** Asks for the types of `asked`, writing the other untyped occurrences as `standIn` says. False when refused. */
  const ask = async (asked: readonly Unit[], standIn: Replacement): Promise<boolean> => {
    if (attempts >= MAX_ATTEMPTS) {
      return false;
    }
    attempts += 1;
    const numbers = new Map(asked.flatMap((unit, index) => unit.map((occurrence) => [occurrence, `$${index + 1}`])));
    // Every other parameter keeps its value: restricted mode wants a constant LIKE pattern, and `interval $1` does not
    // parse.
    const text = splice(
      query,
      occurrences,
      (occurrence) => numbers.get(occurrence) ?? (untyped.has(occurrence) ? standIn(occurrence) : occurrence.value)
    );
    let oids: number[];
    try {
      oids = await driver.parameterTypes(text);
    } catch (error) {
      if (!isRefusal(error) && !(error instanceof SqlParseError)) {
        throw error;
      }
      firstRefusal ??= errorMessage(error);
      return false;
    }
    for (const [index, unit] of asked.entries()) {
      const oid = oids[index];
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
    const standIns: Replacement[] = [() => 'NULL'];
    if (units.flat().some(isAddend)) {
      standIns.push((occurrence) => (isAddend(occurrence) ? occurrence.value : 'NULL'));
    }
    for (const standIn of standIns) {
      if (await ask([], standIn)) {
        return standIn;
      }
    }
    return undefined;
  };

  if (!(await ask(units, ({ value }) => value)) && units.length > 1) {
    const standIn = await findStandIn();
    if (standIn) {
      // Breadth first, so the attempts go to the large groups before the small ones.
      const groups = halves(units);
      for (const group of groups) {
        if (!(await ask(group, standIn)) && group.length > 1) {
          groups.push(...halves(group));
        }
      }
    }
  }

  const guessed = untyped.size - types.size;
  if (guessed > 0 && firstRefusal !== undefined) {
    log(
      'WARNING',
      `Guessing ${guessed} of ${untyped.size} untyped parameter values, as their types cannot be inferred: ${firstRefusal}`
    );
  }
  return types;
}
