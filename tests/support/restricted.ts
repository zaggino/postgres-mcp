import { AccessMode, getSqlDriver } from '../../src/sql/driver-factory.ts';
import type { SqlDriver, SqlExecutor } from '../../src/sql/sql-driver.ts';

/** The restricted-mode executor over a driver's pool, as the registry builds it. */
export function restrictedDriver(driver: SqlDriver): SqlExecutor {
  return getSqlDriver(AccessMode.RESTRICTED, driver.connect(), { statementTimeoutSeconds: 0, trustedRoles: [] });
}
