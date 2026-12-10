import { afterEach, beforeEach, expect, test } from 'vitest';

import { DatabaseHealthTool } from '../../src/database-health/database-health.ts';
import { IndexHealthCalc } from '../../src/database-health/index-health-calc.ts';
import { queryRows } from '../../src/sql/safe-sql.ts';
import { SqlDriver } from '../../src/sql/sql-driver.ts';
import { describeWithPostgres } from '../support/postgres.ts';
import { restrictedDriver } from '../support/restricted.ts';

async function setupTestTables(sqlDriver: SqlDriver): Promise<void> {
  const statements = [
    // Drop existing tables if they exist
    'DROP TABLE IF EXISTS test_orders',
    'DROP TABLE IF EXISTS "UpperCaseOrders"',
    'DROP TABLE IF EXISTS test_customers',
    'DROP SEQUENCE IF EXISTS test_seq',

    // Create test sequence
    'CREATE SEQUENCE test_seq',

    // Create tables with various features to test health checks
    `
            CREATE TABLE test_customers (
                id SERIAL PRIMARY KEY,
                name TEXT NOT NULL,
                email TEXT UNIQUE,
                created_at TIMESTAMP DEFAULT NOW()
            )
        `,

    // Lowercase table name (original test case)
    `
            CREATE TABLE test_orders (
                id SERIAL PRIMARY KEY,
                customer_id INTEGER REFERENCES test_customers(id),
                total DECIMAL NOT NULL CHECK (total >= 0),
                status TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT NOW()
            )
        `,

    // Uppercase table name to test quoted identifier handling (PR #94 fix)
    `
            CREATE TABLE "UpperCaseOrders" (
                id SERIAL PRIMARY KEY,
                customer_id INTEGER REFERENCES test_customers(id),
                amount DECIMAL NOT NULL,
                created_at TIMESTAMP DEFAULT NOW()
            )
        `,

    // Create some indexes to test index health
    `
            CREATE INDEX idx_orders_customer ON test_orders(customer_id)
            `,
    `
            CREATE INDEX idx_orders_status ON test_orders(status)
            `,
    `
            CREATE INDEX idx_orders_created ON test_orders(created_at)
            `,
    // Create a duplicate index to test duplicate index detection
    `
            CREATE INDEX idx_orders_customer_dup ON test_orders(customer_id)
            `,

    // Insert some test data
    `
            INSERT INTO test_customers (name, email)
            SELECT
                'Customer ' || i,
                'customer' || i || '@example.com'
            FROM generate_series(1, 100) i
        `,

    `
            INSERT INTO test_orders (customer_id, total, status)
            SELECT
                (random() * 99)::int + 1,  -- Changed to ensure IDs are between 1 and 100
                (random() * 1000)::decimal,
                CASE (random() * 2)::int
                    WHEN 0 THEN 'pending'
                    WHEN 1 THEN 'completed'
                    ELSE 'cancelled'
                END
            FROM generate_series(1, 1000) i
        `,

    // Insert data into uppercase table to test sequence handling
    `
            INSERT INTO "UpperCaseOrders" (customer_id, amount)
            SELECT
                (random() * 99)::int + 1,
                (random() * 500)::decimal
            FROM generate_series(1, 100) i
        `,

    // Run ANALYZE to update statistics
    'ANALYZE test_customers',
    'ANALYZE test_orders',
    'ANALYZE "UpperCaseOrders"',
  ];
  for (const statement of statements) {
    await queryRows(sqlDriver, statement);
  }
}

async function cleanupTestTables(sqlDriver: SqlDriver): Promise<void> {
  await queryRows(sqlDriver, 'DROP TABLE IF EXISTS test_orders');
  await queryRows(sqlDriver, 'DROP TABLE IF EXISTS "UpperCaseOrders"');
  await queryRows(sqlDriver, 'DROP TABLE IF EXISTS test_customers');
  await queryRows(sqlDriver, 'DROP SEQUENCE IF EXISTS test_seq');
}

describeWithPostgres('database health with a real database', (postgres) => {
  let sqlDriver: SqlDriver;

  beforeEach(async () => {
    sqlDriver = new SqlDriver({ engineUrl: postgres.connectionString() });
    await setupTestTables(sqlDriver);
  });

  afterEach(async () => {
    try {
      await cleanupTestTables(sqlDriver);
    } finally {
      await sqlDriver.conn?.close();
    }
  });

  test('reports every health check for health type all', async () => {
    const healthTool = new DatabaseHealthTool(sqlDriver);

    const healthReport = await healthTool.health('all');

    expect(healthReport).toBeTypeOf('string');
    // Check that all health components are present
    expect(healthReport).toContain('Invalid index check:');
    expect(healthReport).toContain('Duplicate index check:');
    expect(healthReport).toContain('Index bloat:');
    expect(healthReport).toContain('Unused index check:');
    expect(healthReport).toContain('Connection health:');
    expect(healthReport).toContain('Vacuum health:');
    expect(healthReport).toContain('Sequence health:');
    expect(healthReport).toContain('Replication health:');
    expect(healthReport).toContain('Buffer health for indexes:');
    expect(healthReport).toContain('Buffer health for tables:');
    expect(healthReport).toContain('Constraint health:');
    // Should detect duplicate index
    expect(healthReport).toContain('idx_orders_customer_dup');
    // Each check reports a failure on its own line; against a real database none should fail.
    expect(healthReport).not.toContain(': Error:');
  });

  /** The duplicate-index report, checked in restricted mode, with a scratch table and the given indexes on it. */
  async function duplicateReport(columns: string, indexes: readonly string[]): Promise<string> {
    try {
      await queryRows(sqlDriver, `CREATE TABLE test_dup_idx (${columns})`);
      for (const index of indexes) {
        await queryRows(sqlDriver, index);
      }
      return await new IndexHealthCalc(restrictedDriver(sqlDriver)).duplicateIndexCheck();
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS test_dup_idx');
    }
  }

  test('reports a partial index covered by a wider one with the same predicate', async () => {
    const report = await duplicateReport('a int, b int, c int', [
      'CREATE INDEX idx_dup_wide ON test_dup_idx (a, b) WHERE c IN (1, 2)',
      'CREATE INDEX idx_dup_narrow ON test_dup_idx (a) WHERE c IN (1, 2)',
    ]);

    expect(report).toContain("Index 'idx_dup_narrow' on table 'test_dup_idx' is covered by index 'idx_dup_wide'");
  });

  test('reports an expression index with a comma covered by a wider one', async () => {
    const report = await duplicateReport('a int, b int, c int', [
      'CREATE INDEX idx_dup_wide ON test_dup_idx (coalesce(a, b), c)',
      'CREATE INDEX idx_dup_narrow ON test_dup_idx (coalesce(a, b))',
    ]);

    expect(report).toContain("Index 'idx_dup_narrow' on table 'test_dup_idx' is covered by index 'idx_dup_wide'");
  });

  test('reports an index whose INCLUDE columns the covering index holds as key or INCLUDE columns', async () => {
    const report = await duplicateReport('p int, q int, r int, s int', [
      'CREATE INDEX idx_dup_p ON test_dup_idx (p)',
      'CREATE INDEX idx_dup_p_include_q ON test_dup_idx (p) INCLUDE (q)',
      'CREATE INDEX idx_dup_r_include_s ON test_dup_idx (r) INCLUDE (s)',
      'CREATE INDEX idx_dup_r_s ON test_dup_idx (r, s)',
    ]);

    expect(report).toContain("Index 'idx_dup_p' on table 'test_dup_idx' is covered by index 'idx_dup_p_include_q'");
    expect(report).toContain("Index 'idx_dup_r_include_s' on table 'test_dup_idx' is covered by index 'idx_dup_r_s'");
    expect(report).not.toContain("Index 'idx_dup_p_include_q'");
    expect(report).not.toContain("Index 'idx_dup_r_s'");
  });

  test('does not report a partial index as covered by a wider index without its predicate', async () => {
    const report = await duplicateReport('a int, b int, c int', [
      'CREATE INDEX idx_dup_wide ON test_dup_idx (a, b)',
      'CREATE INDEX idx_dup_partial ON test_dup_idx (a) WHERE c = 1',
    ]);

    expect(report).not.toContain("on table 'test_dup_idx'");
  });

  test('does not report a hash index as covered by a btree index on the same column', async () => {
    const report = await duplicateReport('a int, b int', [
      'CREATE INDEX idx_dup_btree ON test_dup_idx (a, b)',
      'CREATE INDEX idx_dup_hash ON test_dup_idx USING hash (a)',
    ]);

    expect(report).not.toContain("on table 'test_dup_idx'");
  });

  test('does not report indexes on one column with another operator class or ordering', async () => {
    const report = await duplicateReport('t text', [
      'CREATE INDEX idx_dup_plain ON test_dup_idx (t)',
      'CREATE INDEX idx_dup_pattern ON test_dup_idx (t text_pattern_ops)',
      'CREATE INDEX idx_dup_desc ON test_dup_idx (t DESC)',
    ]);

    expect(report).not.toContain("on table 'test_dup_idx'");
  });

  test('reports a smallint sequence near its maximum next to a never-used sequence', async () => {
    try {
      await queryRows(sqlDriver, 'CREATE TABLE test_small_ids (id SMALLSERIAL PRIMARY KEY)');
      await queryRows(sqlDriver, 'CREATE TABLE test_unused_ids (id SERIAL PRIMARY KEY)');
      await queryRows(sqlDriver, "SELECT setval('test_small_ids_id_seq', 32000)");

      const healthReport = await new DatabaseHealthTool(sqlDriver).health('sequence');

      expect(healthReport).toContain("Sequence 'public.test_small_ids_id_seq' used for test_small_ids.id");
      expect(healthReport).not.toContain('Error');
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS test_small_ids');
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS test_unused_ids');
    }
  });
});
