import { SafeSqlDriver } from '../../src/sql/safe-sql.ts';
import { SqlDriver } from '../../src/sql/sql-driver.ts';

/** A SafeSqlDriver over a read-only SqlDriver on the same pool, as restricted mode builds it. */
export function restrictedDriver(driver: SqlDriver): SafeSqlDriver {
  return new SafeSqlDriver(new SqlDriver({ conn: driver.connect(), readOnly: true }), []);
}
