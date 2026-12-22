import { UsageError } from '../errors.ts';
import { parseSql } from './pg-ast.ts';

/** The SQL that must be one statement holds several. */
export class MultipleStatementsError extends UsageError {
  constructor(count: number) {
    super(`Only one statement can be explained, but the SQL has ${count}`);
    this.name = 'MultipleStatementsError';
  }
}

/**
 * EXPLAIN and PREPARE cover only the first statement of the text after them. Postgres would run the others, and a COMMIT
 * among them ends the READ ONLY transaction. SQL the parser cannot read is refused too, since its statements cannot be
 * counted.
 */
export async function requireOneStatement(query: string): Promise<void> {
  const { stmts } = await parseSql(query);
  if (stmts.length > 1) {
    throw new MultipleStatementsError(stmts.length);
  }
}
