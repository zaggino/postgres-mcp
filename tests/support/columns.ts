import { CatalogColumns } from '../../src/sql/catalog-columns.ts';
import type { ColumnRole } from '../../src/sql/column-collector.ts';
import { collectColumns, collectParameters } from '../../src/sql/column-collector.ts';
import type { ParameterUse } from '../../src/sql/parameter-uses.ts';
import { AstNode, parseSql } from '../../src/sql/pg-ast.ts';
import { catalogExecutor } from './catalog.ts';

/** Table, then column, to its role. */
export type Roles = Record<string, Record<string, ColumnRole>>;

/** The column roles of a statement, with unqualified columns placed through `catalog`. */
export async function rolesOf(
  sql: string,
  catalog: Record<string, string[]> = {},
  canonical: Record<string, string> = {}
): Promise<Roles> {
  const { stmts } = await parseSql(sql);
  const stmt = AstNode.from(stmts[0]?.stmt);
  if (!stmt) {
    throw new Error(`no statement in ${sql}`);
  }
  const columns = await collectColumns(stmt, new CatalogColumns(catalogExecutor(catalog, undefined, { canonical })));
  return Object.fromEntries([...columns].map(([table, roles]) => [table, Object.fromEntries(roles)]));
}

/** The parameters of a statement, each with its `$n` as written in place of the location. */
export async function parametersOf(
  sql: string,
  catalog: Record<string, string[]> = {}
): Promise<(Omit<ParameterUse, 'location' | 'operatorLocation'> & { param: string })[]> {
  const { stmts } = await parseSql(sql);
  const stmt = AstNode.from(stmts[0]?.stmt);
  if (!stmt) {
    throw new Error(`no statement in ${sql}`);
  }
  const parameters = await collectParameters(stmt, new CatalogColumns(catalogExecutor(catalog)));
  return parameters.map(({ location, operatorLocation: _operatorLocation, ...use }) => ({
    param: /^\$\d+/u.exec(sql.slice(location))?.[0] ?? '',
    ...use,
  }));
}
