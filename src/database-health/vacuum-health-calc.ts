import * as cell from '../sql/cells.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { SafeSqlDriver } from '../sql/safe-sql.ts';

interface TransactionIdMetrics {
  isHealthy: boolean;
  schema: string;
  table: string;
  transactionsLeft: number;
}

/** The 2^31 transaction ID wraparound horizon less a one-million-transaction safety margin, not a typo for 2^31 - 1. */
const WRAPAROUND_LIMIT_XIDS = 2 ** 31 - 1_000_000;

export class VacuumHealthCalc {
  private readonly maxValue: number;
  private readonly sqlDriver: SqlExecutor;
  private readonly threshold: number;

  constructor(sqlDriver: SqlExecutor, threshold = 10_000_000, maxValue = WRAPAROUND_LIMIT_XIDS) {
    this.sqlDriver = sqlDriver;
    this.threshold = threshold;
    this.maxValue = maxValue;
  }

  /** Check if any tables are approaching transaction ID wraparound. */
  async transactionIdDangerCheck(): Promise<string> {
    const metrics = await this.getTransactionIdMetrics();

    if (metrics.length === 0) {
      return 'No tables found with transaction ID wraparound danger.';
    }

    // Sort by transactions left ascending to show most critical first
    const sorted = metrics.toSorted((a, b) => a.transactionsLeft - b.transactionsLeft);

    const unhealthy = sorted.filter((m) => !m.isHealthy);
    if (unhealthy.length === 0) {
      return 'All tables have healthy transaction ID age.';
    }

    const result = ['Tables approaching transaction ID wraparound:'];
    for (const metric of unhealthy) {
      result.push(
        `Table '${metric.schema}.${metric.table}' has ${metric.transactionsLeft.toLocaleString('en-US')} transactions ` +
          `remaining before wraparound (threshold: ${this.threshold.toLocaleString('en-US')})`
      );
    }
    return result.join('\n');
  }

  private async getTransactionIdMetrics(): Promise<TransactionIdMetrics[]> {
    const results = await SafeSqlDriver.executeParamQuery(
      this.sqlDriver,
      `
            SELECT
                n.nspname AS schema,
                c.relname AS table,
                {} - GREATEST(AGE(c.relfrozenxid), AGE(t.relfrozenxid)) AS transactions_left
            FROM
                pg_class c
            INNER JOIN
                pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            LEFT JOIN
                pg_class t ON c.reltoastrelid = t.oid
            WHERE
                c.relkind = 'r'
                AND ({} - GREATEST(AGE(c.relfrozenxid), AGE(t.relfrozenxid))) < {}
            ORDER BY
                3, 1, 2
        `,
      [this.maxValue, this.maxValue, this.threshold]
    );

    return results.map((row) => {
      const transactionsLeft = cell.integer(row, 'transactions_left');
      return {
        schema: cell.text(row, 'schema'),
        table: cell.text(row, 'table'),
        transactionsLeft,
        isHealthy: transactionsLeft >= this.threshold,
      };
    });
  }
}
