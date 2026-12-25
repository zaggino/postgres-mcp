import { afterEach, beforeEach, expect, test } from 'vitest';

import { ErrorResult, ExplainPlanArtifact, HypotheticalPlanComparison } from '../../src/artifacts.ts';
import { ExplainPlanTool } from '../../src/explain/explain-plan.ts';
import * as cell from '../../src/sql/cells.ts';
import { AccessMode, getSqlDriver } from '../../src/sql/driver-factory.ts';
import { IndexDefinition } from '../../src/sql/index-definition.ts';
import { MultipleStatementsError } from '../../src/sql/one-statement.ts';
import { queryRows } from '../../src/sql/safe-sql.ts';
import { SqlDriver } from '../../src/sql/sql-driver.ts';
import { executeSql } from '../../src/tools/sql.ts';
import { describeWithPostgres } from '../support/postgres.ts';
import { restrictedDriver } from '../support/restricted.ts';

async function setupTestTables(sqlDriver: SqlDriver): Promise<void> {
  // Drop existing tables if they exist
  await queryRows(sqlDriver, 'DROP TABLE IF EXISTS test_orders');
  await queryRows(sqlDriver, 'DROP TABLE IF EXISTS test_customers');

  // Create tables with various features for testing explain plan
  await queryRows(
    sqlDriver,
    `
            CREATE TABLE test_customers (
                id SERIAL PRIMARY KEY,
                name TEXT NOT NULL,
                email TEXT UNIQUE,
                created_at TIMESTAMP DEFAULT NOW()
            )
        `
  );

  await queryRows(
    sqlDriver,
    `
            CREATE TABLE test_orders (
                id SERIAL PRIMARY KEY,
                customer_id INTEGER REFERENCES test_customers(id),
                total DECIMAL NOT NULL,
                status TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT NOW()
            )
        `
  );

  // Create some indexes to test explain plans
  await queryRows(
    sqlDriver,
    `
            CREATE INDEX idx_orders_customer ON test_orders(customer_id)
            `
  );
  await queryRows(
    sqlDriver,
    `
            CREATE INDEX idx_orders_status ON test_orders(status)
            `
  );

  // Insert some test data
  await queryRows(
    sqlDriver,
    `
            INSERT INTO test_customers (name, email)
            SELECT
                'Customer ' || i,
                'customer' || i || '@example.com'
            FROM generate_series(1, 100) i
        `
  );

  await queryRows(
    sqlDriver,
    `
            INSERT INTO test_orders (customer_id, total, status)
            SELECT
                (random() * 99)::int + 1,
                (random() * 1000)::decimal,
                CASE (random() * 2)::int
                    WHEN 0 THEN 'pending'
                    WHEN 1 THEN 'completed'
                    ELSE 'cancelled'
                END
            FROM generate_series(1, 1000) i
        `
  );

  // Run ANALYZE to update statistics
  await queryRows(sqlDriver, 'ANALYZE test_customers');
  await queryRows(sqlDriver, 'ANALYZE test_orders');
}

async function cleanupTestTables(sqlDriver: SqlDriver): Promise<void> {
  await queryRows(sqlDriver, 'DROP TABLE IF EXISTS test_orders');
  await queryRows(sqlDriver, 'DROP TABLE IF EXISTS test_customers');
}

const RELATION_NOT_EXIST = /relation.*not exist/u;
const HYPOPG_INDEX = /using <\d+>btree_/u;

describeWithPostgres('explain plan with a real database', (postgres) => {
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

  test('explains a query with a real database connection', async () => {
    const tool = new ExplainPlanTool(sqlDriver);

    const result = await tool.explain('SELECT * FROM test_customers WHERE id = 1');

    expect(result).toBeInstanceOf(ExplainPlanArtifact);
    if (!(result instanceof ExplainPlanArtifact)) {
      return;
    }
    // PostgreSQL may choose different scan types depending on statistics;
    // for small tables, a sequential scan may win over an index scan.
    expect(['Index Scan', 'Index Only Scan', 'Seq Scan']).toContain(result.planTree.nodeType);
  });

  test('explains a query with analyze against a real database', async () => {
    const tool = new ExplainPlanTool(sqlDriver);

    const result = await tool.explainAnalyze('SELECT * FROM test_customers WHERE id = 1');

    expect(result).toBeInstanceOf(ExplainPlanArtifact);
    if (!(result instanceof ExplainPlanArtifact)) {
      return;
    }
    // Check for analyze-specific fields
    expect(result.executionTime).toBeTypeOf('number');
    expect(result.planTree.actualRows).toBeTypeOf('number');
    expect(result.planTree.actualTotalTime).toBeTypeOf('number');
  });

  test('explains a join query', async () => {
    const tool = new ExplainPlanTool(sqlDriver);

    const result = await tool.explain(`
        SELECT c.name, o.total, o.status
        FROM test_customers c
        JOIN test_orders o ON c.id = o.customer_id
        WHERE o.status = 'completed'
        `);

    expect(result).toBeInstanceOf(ExplainPlanArtifact);
    if (!(result instanceof ExplainPlanArtifact)) {
      return;
    }
    // Verify this is a join plan
    expect(result.planTree.children).not.toHaveLength(0);
  });

  test('explains a query with bind variables', async () => {
    const tool = new ExplainPlanTool(sqlDriver);

    const result = await tool.explain('SELECT * FROM test_customers WHERE id = $1');

    expect(result).toBeInstanceOf(ExplainPlanArtifact);
  });

  test('explains a query with LIKE expressions', async () => {
    const tool = new ExplainPlanTool(sqlDriver);

    const result = await tool.explain("SELECT * FROM test_customers WHERE name LIKE 'Customer%'");

    expect(result).toBeInstanceOf(ExplainPlanArtifact);
    if (!(result instanceof ExplainPlanArtifact)) {
      return;
    }
    // This should be a sequential scan since there's no index on name
    expect(result.planTree.nodeType).toBe('Seq Scan');
  });

  test('explains a query with both LIKE and bind variables', async () => {
    const tool = new ExplainPlanTool(sqlDriver);

    const result = await tool.explain('SELECT * FROM test_customers WHERE name LIKE $1');

    expect(result).toBeInstanceOf(ExplainPlanArtifact);
  });

  test('returns an error result for an invalid query', async () => {
    const tool = new ExplainPlanTool(sqlDriver);

    const result = await tool.explain('SELECT * FROM nonexistent_table');

    expect(result).toBeInstanceOf(ErrorResult);
    expect(result.toText().toLowerCase()).toMatch(RELATION_NOT_EXIST);
  });

  /** The driver of a read-only tool in unrestricted mode, as the registry builds it. */
  const readOnlyTool = (driver: SqlDriver) =>
    new ExplainPlanTool(
      getSqlDriver(AccessMode.UNRESTRICTED, driver.connect(), {
        statementTimeoutSeconds: 0,
        trustedRoles: [],
        readOnly: true,
      })
    );

  test('does not run a second statement that would end the read-only transaction and write', async () => {
    const result = await readOnlyTool(sqlDriver).explain('SELECT 1; COMMIT; DELETE FROM test_orders');

    await expect(queryRows(sqlDriver, 'SELECT count(*) AS n FROM test_orders')).resolves.toEqual([{ n: 1000 }]);
    expect(result).toHaveProperty('cause', expect.any(MultipleStatementsError));
  });

  test('shows every plan of a DELETE that a rule rewrites, or why there is none', async () => {
    await queryRows(sqlDriver, 'CREATE TABLE explain_audit (order_id INTEGER)');
    try {
      const explainWithRule = async (action: string) => {
        await queryRows(sqlDriver, `CREATE OR REPLACE RULE explain_rule AS ON DELETE TO test_orders DO ${action}`);
        const result = await readOnlyTool(sqlDriver).explain('DELETE FROM test_orders WHERE id = 1');
        return result.toText();
      };

      const audited = await explainWithRule('ALSO INSERT INTO explain_audit VALUES (OLD.id)');
      expect(audited).toContain('A rule rewrites this statement to 2 statements');
      expect(audited).toMatch(/^→ ModifyTable .* on explain_audit /mu);
      expect(audited).toMatch(/^→ ModifyTable .* on test_orders /mu);

      const notified = await explainWithRule('ALSO NOTIFY x');
      expect(notified).toMatch(/^Notify \(no plan\)$/imu);
      expect(notified).toMatch(/^→ ModifyTable .* on test_orders /mu);

      await expect(explainWithRule('INSTEAD NOTHING')).resolves.toBe(
        'A rule rewrites this statement to nothing, so it has no plan'
      );
      await expect(explainWithRule('INSTEAD NOTIFY x')).resolves.toBe(
        'A rule rewrites this statement to a NOTIFY, so it has no plan'
      );

      const replaced = await explainWithRule('INSTEAD (SELECT 1; SELECT 2)');
      expect(replaced).toContain('which one, if any, is the original');
      expect(replaced).not.toContain('ModifyTable');
    } finally {
      await queryRows(sqlDriver, 'DROP RULE IF EXISTS explain_rule ON test_orders');
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS explain_audit');
    }
  });

  test('says that a plan is of another statement only when a rule replaces the explained one', async () => {
    const explain = async (sql: string) => {
      const result = await readOnlyTool(sqlDriver).explain(sql);
      return result.toText();
    };
    const deletion = 'DELETE FROM test_orders WHERE id = 1';
    const createRule = (rule: string) =>
      queryRows(sqlDriver, `CREATE OR REPLACE RULE explain_rule AS ON DELETE TO test_orders ${rule}`);
    const note = /^A rule replaces this statement with another one/u;
    const planOnly = /^→ ModifyTable /u;

    await createRule("DO INSTEAD UPDATE test_orders SET status = 'cancelled' WHERE id = OLD.id");
    await expect(explain(deletion)).resolves.toMatch(note);
    await expect(explain("UPDATE test_orders SET status = 'pending' WHERE id = 1")).resolves.toMatch(planOnly);

    await queryRows(sqlDriver, 'ALTER TABLE test_orders DISABLE RULE explain_rule');
    await expect(explain(deletion)).resolves.toMatch(planOnly);

    await queryRows(sqlDriver, 'ALTER TABLE test_orders ENABLE RULE explain_rule');
    await createRule('WHERE OLD.id = 5 DO INSTEAD NOTHING');
    await expect(explain(deletion)).resolves.toMatch(planOnly);

    await queryRows(sqlDriver, 'CREATE VIEW explain_view AS SELECT id, name FROM test_customers');
    try {
      const insertion = "INSERT INTO explain_view VALUES (1000, 'x')";
      const action = 'DO INSTEAD DELETE FROM test_orders';
      await queryRows(sqlDriver, `CREATE RULE view_update AS ON UPDATE TO explain_view ${action}`);
      await expect(explain("UPDATE explain_view SET name = 'x'")).resolves.toMatch(note);
      await expect(explain(insertion)).resolves.toMatch(planOnly);

      await queryRows(sqlDriver, `CREATE RULE view_insert AS ON INSERT TO explain_view ${action}`);
      await expect(explain(insertion)).resolves.toMatch(note);
    } finally {
      await queryRows(sqlDriver, 'DROP VIEW IF EXISTS explain_view');
    }
  });

  // PostgreSQL 19 refuses `standard_conforming_strings = off`.
  test.skipIf(postgres.major >= 19)(
    'does not run a second statement hidden in a literal the database reads with backslash escapes',
    async () => {
      const uri = new URL(postgres.connectionString());
      uri.pathname = '/explain_escapes';
      await sqlDriver.executeTable('CREATE DATABASE explain_escapes', { autocommit: true });
      const escapes = new SqlDriver({ engineUrl: uri.toString() });
      try {
        await queryRows(sqlDriver, 'ALTER DATABASE explain_escapes SET standard_conforming_strings = off');
        await queryRows(escapes, 'CREATE TABLE kept AS SELECT 1 AS id');

        const result = await readOnlyTool(escapes).explain(String.raw`SELECT 'a\', ' ; COMMIT; DELETE FROM kept; --'`);

        await expect(queryRows(escapes, 'SELECT id FROM kept')).resolves.toEqual([{ id: 1 }]);
        expect(result).toBeInstanceOf(ExplainPlanArtifact);
      } finally {
        await escapes.conn?.close();
        await sqlDriver.executeTable('DROP DATABASE explain_escapes WITH (FORCE)', { autocommit: true });
      }
    }
  );

  const backendPid = async () =>
    cell.integer(cell.single(await queryRows(sqlDriver, 'SELECT pg_backend_pid() AS pid')), 'pid');

  test('leaves no hypothetical index on the connection after explaining with one', async () => {
    await queryRows(sqlDriver, 'CREATE EXTENSION IF NOT EXISTS hypopg');
    const pidBefore = await backendPid();

    const result = await new ExplainPlanTool(restrictedDriver(sqlDriver)).explainWithHypotheticalIndexes(
      "SELECT * FROM test_orders WHERE status = 'pending'",
      [new IndexDefinition('test_orders', ['status'])]
    );

    if (!(result instanceof HypotheticalPlanComparison)) {
      throw new TypeError('expected a HypotheticalPlanComparison');
    }
    expect(result.current.toText()).not.toMatch(HYPOPG_INDEX);
    expect(result.hypothetical.toText()).toMatch(HYPOPG_INDEX);
    const left = cell.single(await queryRows(sqlDriver, 'SELECT count(*)::int AS n FROM hypopg_list_indexes'));
    // Calls run one at a time, so the pool keeps reusing the one connection it opened: the explain ran on this backend.
    await expect(backendPid()).resolves.toBe(pidBefore);
    expect(cell.integer(left, 'n')).toBe(0);
  });

  test('leaves no hypothetical index on the connection after execute_sql creates one', async () => {
    await queryRows(sqlDriver, 'CREATE EXTENSION IF NOT EXISTS hypopg');
    const pidBefore = await backendPid();

    const result = await executeSql(restrictedDriver(sqlDriver), {
      sql: "SELECT * FROM hypopg_create_index('CREATE INDEX ON test_orders (status)')",
    });

    expect(result.isError).toBeUndefined();
    const left = cell.single(await queryRows(sqlDriver, 'SELECT count(*)::int AS n FROM hypopg_list_indexes'));
    await expect(backendPid()).resolves.toBe(pidBefore);
    expect(cell.integer(left, 'n')).toBe(0);
  });
});
