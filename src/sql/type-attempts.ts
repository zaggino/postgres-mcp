import { errorMessage } from '../errors.ts';
import type { Occurrence, Replacement, Unit } from './occurrences.ts';
import { offsetOf, splice } from './occurrences.ts';
import { StatementRefusedError } from './parameter-types.ts';
import { SqlParseError } from './pg-ast.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { isRefusal } from './sql-driver.ts';

/** Each attempt is a transaction and a session reset of its own, so their number per query is limited. */
export const MAX_ATTEMPTS = 20;

/** `refusedAt` is the `fromEnd` of the refusal, when Postgres places it. */
export type Answer = { readonly accepted: true } | { readonly accepted: false; readonly refusedAt: number | undefined };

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
