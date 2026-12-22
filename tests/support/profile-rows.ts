import { SqlBindParams } from '../../src/sql/bind-params.ts';
import { CatalogColumns } from '../../src/sql/catalog-columns.ts';
import type { SqlExecutor } from '../../src/sql/safe-sql.ts';
import type { Row } from '../../src/sql/sql-driver.ts';

/** A binder that reads the catalog through `executor`. */
export function bindParams(executor: SqlExecutor): SqlBindParams {
  return new SqlBindParams(executor, new CatalogColumns(executor));
}

/** The columns of a profile row that describe the type. */
export function typeRow(name: string, schema = 'pg_catalog', elementVisible = true): Row {
  const element = name.startsWith('_') ? name.slice(1) : null;
  return {
    type_schema: schema,
    type_name: name,
    is_string: name === 'text' || name === 'citext',
    first_label: name === 'mood' || name === '_mood' ? 'happy' : null,
    element_type: element,
    element_schema: element === null ? null : schema,
    element_visible: element !== null && elementVisible,
  };
}

/** The values of a profile row of a column without statistics. */
export const NO_VALUES = { common_vals: null, common_freqs: null, histogram_bounds: null };

/** The statistics row of a column of a `pg_catalog` type, with no values unless given. */
export function statsRow(type: string, values: Row = {}): Row {
  return { ...NO_VALUES, ...typeRow(type), ...values };
}
