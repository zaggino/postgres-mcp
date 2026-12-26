import { afterEach, beforeEach, expect, test } from 'vitest';

import { ErrorResult, ExplainPlanArtifact, HypotheticalPlanComparison } from '../../src/artifacts.ts';
import { ExplainPlanTool } from '../../src/explain/explain-plan.ts';
import { replacedParts } from '../../src/explain/replacing-rules.ts';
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

  /** Runs `use` on a new database, which is dropped afterwards with everything in it. */
  const inDatabase = async (name: string, use: (driver: SqlDriver, url: URL) => Promise<void>) => {
    const uri = new URL(postgres.connectionString());
    uri.pathname = `/${name}`;
    await sqlDriver.executeTable(`CREATE DATABASE ${name}`, { autocommit: true });
    const driver = new SqlDriver({ engineUrl: uri.toString() });
    try {
      await use(driver, uri);
    } finally {
      await driver.conn?.close();
      await sqlDriver.executeTable(`DROP DATABASE ${name} WITH (FORCE)`, { autocommit: true });
    }
  };

  const explainText = async (driver: SqlDriver, sql: string) => {
    const result = await readOnlyTool(driver).explain(sql);
    return result.toText();
  };

  const STATEMENT_NOTE = /^A rule replaces this statement with another one/u;
  const WITH_NOTE = /^A rule replaces a statement in the WITH clause/u;
  const PLAN_ONLY = /^→ /u;

  /** The query is part of the assertion, so that a failure of a table-driven case names it. */
  const expectExplain = async (driver: SqlDriver, sql: string, pattern: RegExp) => {
    const wanted: unknown = expect.stringMatching(pattern);
    expect([sql, await explainText(driver, sql)]).toEqual([sql, wanted]);
  };

  test('notes a replacing rule on the relation a write reaches, as statement and in WITH', async () => {
    await inDatabase('explain_targets', async (driver) => {
      for (const ddl of [
        'CREATE TABLE sink (id int)',
        'CREATE TABLE plain (id int, name text)',
        'CREATE SCHEMA hidden',
        'CREATE TABLE hidden.apart (id int, name text)',
        'CREATE TABLE "Mixed Case" (id int, name text)',
        'CREATE TABLE viewed (id int, name text)',
        'CREATE VIEW over_table AS SELECT id, name FROM viewed',
        'CREATE TABLE nested (id int, name text)',
        'CREATE VIEW inner_view AS SELECT id, name FROM ONLY nested',
        'CREATE VIEW outer_view AS SELECT id, name FROM inner_view',
        'CREATE TABLE filtered (id int, name text)',
        'CREATE TABLE listed (id int, name text)',
        'CREATE VIEW with_subquery AS SELECT id, name FROM filtered WHERE id IN (SELECT id FROM listed)',
        'CREATE TABLE triggered (id int, name text)',
        'CREATE VIEW with_trigger AS SELECT id, name FROM triggered',
        'CREATE FUNCTION keep_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$',
        'CREATE TRIGGER instead INSTEAD OF INSERT OR UPDATE OR DELETE ON with_trigger FOR EACH ROW EXECUTE FUNCTION keep_row()',
        'CREATE VIEW insert_trigger AS SELECT id, name FROM triggered',
        'CREATE TRIGGER instead INSTEAD OF INSERT ON insert_trigger FOR EACH ROW EXECUTE FUNCTION keep_row()',
        'CREATE VIEW update_trigger AS SELECT id, name FROM triggered',
        'CREATE TRIGGER instead INSTEAD OF UPDATE ON update_trigger FOR EACH ROW EXECUTE FUNCTION keep_row()',
      ]) {
        await queryRows(driver, ddl);
      }
      const all = ['INSERT', 'UPDATE', 'DELETE'];
      const targets = [
        { written: 'plain', ruleOn: 'plain', noted: all },
        { written: 'hidden.apart', ruleOn: 'hidden.apart', noted: all },
        { written: '"Mixed Case"', ruleOn: '"Mixed Case"', noted: all },
        { written: 'over_table', ruleOn: 'viewed', noted: all },
        { written: 'outer_view', ruleOn: 'nested', noted: all },
        { written: 'with_subquery', ruleOn: 'listed', noted: [] },
        { written: 'with_trigger', ruleOn: 'triggered', noted: [] },
        { written: 'insert_trigger', ruleOn: 'triggered', noted: ['UPDATE', 'DELETE'] },
        { written: 'update_trigger', ruleOn: 'triggered', noted: ['INSERT', 'DELETE'] },
      ];
      const events = [
        { event: 'INSERT', sql: (target: string) => `INSERT INTO ${target} VALUES (1, 'x')` },
        { event: 'UPDATE', sql: (target: string) => `UPDATE ${target} SET name = 'y'` },
        { event: 'DELETE', sql: (target: string) => `DELETE FROM ${target}` },
      ];

      for (const { written, ruleOn, noted } of targets) {
        for (const { event, sql } of events) {
          const statement = sql(written);
          const inWith = `WITH changed AS (${statement}) SELECT 1`;
          await queryRows(
            driver,
            `CREATE RULE replace AS ON ${event} TO ${ruleOn} DO INSTEAD INSERT INTO sink VALUES (1)`
          );
          await expectExplain(driver, statement, noted.includes(event) ? STATEMENT_NOTE : PLAN_ONLY);
          await expectExplain(driver, inWith, noted.includes(event) ? WITH_NOTE : PLAN_ONLY);

          await queryRows(driver, `DROP RULE replace ON ${ruleOn}`);
          await expectExplain(driver, statement, PLAN_ONLY);
          await expectExplain(driver, inWith, PLAN_ONLY);
        }
      }

      // explain_query refuses a write in restricted mode, so the lookup is run there by itself.
      await queryRows(driver, 'CREATE RULE replace AS ON DELETE TO viewed DO INSTEAD INSERT INTO sink VALUES (1)');
      await expect(replacedParts(restrictedDriver(driver), 'DELETE FROM over_table')).resolves.toEqual(['statement']);
    });
  });

  // oxlint-disable-next-line vitest/expect-expect -- the assertions are in check
  test('follows session_replication_role in which rules replace a statement', async () => {
    const check = async (driver: SqlDriver, replacing: readonly string[]) => {
      await queryRows(driver, 'CREATE TABLE replaced (id int)');
      await queryRows(
        driver,
        'CREATE RULE replace AS ON DELETE TO replaced DO INSTEAD INSERT INTO replaced VALUES (1)'
      );
      for (const state of ['ENABLE', 'ENABLE ALWAYS', 'ENABLE REPLICA', 'DISABLE']) {
        await queryRows(driver, `ALTER TABLE replaced ${state} RULE replace`);
        const expected = replacing.includes(state) ? STATEMENT_NOTE : PLAN_ONLY;
        await expectExplain(driver, `DELETE FROM replaced /* ${state} */`, expected);
      }
    };

    await inDatabase('explain_origin', (driver) => check(driver, ['ENABLE', 'ENABLE ALWAYS']));
    await inDatabase('explain_replica', async (driver) => {
      await queryRows(sqlDriver, 'ALTER DATABASE explain_replica SET session_replication_role = replica');
      await check(driver, ['ENABLE ALWAYS', 'ENABLE REPLICA']);
    });
  });

  test('explains a write on a view for a role that cannot use the schema of the table behind it', async () => {
    await queryRows(sqlDriver, "CREATE ROLE explain_viewer LOGIN PASSWORD 'viewer'");
    try {
      await inDatabase('explain_viewed', async (driver, url) => {
        for (const ddl of [
          'CREATE SCHEMA secret',
          'CREATE TABLE secret.kept (id int)',
          'CREATE RULE replace AS ON DELETE TO secret.kept DO INSTEAD INSERT INTO secret.kept VALUES (1)',
          'CREATE VIEW shown AS SELECT id FROM secret.kept',
          'GRANT SELECT, DELETE ON shown TO explain_viewer',
        ]) {
          await queryRows(driver, ddl);
        }
        url.username = 'explain_viewer';
        url.password = 'viewer';
        const viewer = new SqlDriver({ engineUrl: url.toString() });
        try {
          await expect(explainText(viewer, 'DELETE FROM shown')).resolves.toMatch(STATEMENT_NOTE);
        } finally {
          await viewer.conn?.close();
        }
      });
    } finally {
      await queryRows(sqlDriver, 'DROP ROLE explain_viewer');
    }
  });

  // PostgreSQL 19 refuses `standard_conforming_strings = off`.
  test.skipIf(postgres.major >= 19)(
    'does not run a second statement hidden in a literal the database reads with backslash escapes',
    async () => {
      await inDatabase('explain_escapes', async (escapes) => {
        await queryRows(sqlDriver, 'ALTER DATABASE explain_escapes SET standard_conforming_strings = off');
        await queryRows(escapes, 'CREATE TABLE kept AS SELECT 1 AS id');

        const result = await readOnlyTool(escapes).explain(String.raw`SELECT 'a\', ' ; COMMIT; DELETE FROM kept; --'`);

        await expect(queryRows(escapes, 'SELECT id FROM kept')).resolves.toEqual([{ id: 1 }]);
        expect(result).toBeInstanceOf(ExplainPlanArtifact);
      });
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
