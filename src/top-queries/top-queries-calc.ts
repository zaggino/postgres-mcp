import { toJson } from '../json.ts';
import { readPgStatStatements, requirePgStatStatements } from '../sql/extension-utils.ts';
import { literal } from '../sql/literal.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { SafeSqlDriver, queryRows } from '../sql/safe-sql.ts';

/** Tool for retrieving the slowest SQL queries. */
export class TopQueriesCalc {
  private readonly sqlDriver: SqlExecutor;

  constructor(sqlDriver: SqlExecutor) {
    this.sqlDriver = sqlDriver;
  }

  /**
   * Reports the slowest SQL queries based on execution time: by `"total"`
   * execution time or by `"mean"` execution time per call (default).
   */
  async getTopQueriesByTime(limit = 10, sortBy: 'total' | 'mean' = 'mean'): Promise<string> {
    await requirePgStatStatements(this.sqlDriver, 'report slow queries');

    const orderByColumn = sortBy === 'total' ? 'total_exec_time' : 'mean_exec_time';

    const query = `
              SELECT
                  query,
                  calls,
                  total_exec_time,
                  mean_exec_time,
                  rows
              FROM pg_stat_statements
              ORDER BY ${orderByColumn} DESC
              LIMIT {};
          `;
    const slowQueryRows = await readPgStatStatements(() =>
      SafeSqlDriver.executeParamQuery(this.sqlDriver, query, [limit])
    );

    // Create result description based on sort criteria
    const criteria = sortBy === 'total' ? 'total execution time' : 'mean execution time per call';

    return `Top ${slowQueryRows.length} slowest queries by ${criteria}:\n${toJson(slowQueryRows)}`;
  }

  /**
   * Reports the most time consuming queries based on a resource blend;
   * `fracThreshold` filters queries by their fraction of total usage.
   */
  async getTopResourceQueries(fracThreshold = 0.05): Promise<string> {
    await requirePgStatStatements(this.sqlDriver, 'report slow queries');

    const threshold = literal(fracThreshold);
    const query = `
              WITH resource_fractions AS (
                  SELECT
                      query,
                      calls,
                      rows,
                      total_exec_time,
                      mean_exec_time,
                      stddev_exec_time,
                      shared_blks_hit,
                      shared_blks_read,
                      shared_blks_dirtied,
                      wal_bytes,
                      total_exec_time / NULLIF(SUM(total_exec_time) OVER (), 0)
                          AS total_exec_time_frac,
                      (shared_blks_hit + shared_blks_read)
                          / NULLIF(SUM(shared_blks_hit + shared_blks_read) OVER (), 0)
                          AS shared_blks_accessed_frac,
                      shared_blks_read / NULLIF(SUM(shared_blks_read) OVER (), 0)
                          AS shared_blks_read_frac,
                      shared_blks_dirtied / NULLIF(SUM(shared_blks_dirtied) OVER (), 0)
                          AS shared_blks_dirtied_frac,
                      wal_bytes / NULLIF(SUM(wal_bytes) OVER (), 0) AS total_wal_bytes_frac
                  FROM pg_stat_statements
              )
              SELECT
                  query,
                  calls,
                  rows,
                  total_exec_time,
                  mean_exec_time,
                  stddev_exec_time,
                  total_exec_time_frac,
                  shared_blks_accessed_frac,
                  shared_blks_read_frac,
                  shared_blks_dirtied_frac,
                  total_wal_bytes_frac,
                  shared_blks_hit,
                  shared_blks_read,
                  shared_blks_dirtied,
                  wal_bytes
              FROM resource_fractions
              WHERE
                  total_exec_time_frac > ${threshold}
                  OR shared_blks_accessed_frac > ${threshold}
                  OR shared_blks_read_frac > ${threshold}
                  OR shared_blks_dirtied_frac > ${threshold}
                  OR total_wal_bytes_frac > ${threshold}
              ORDER BY total_exec_time DESC
          `;

    const slowQueryRows = await readPgStatStatements(() => queryRows(this.sqlDriver, query));

    return toJson(slowQueryRows);
  }
}
