import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ErrorResult, ExplainPlanArtifact, HypotheticalPlanComparison } from '../../../src/artifacts.ts';
import { ExplainPlanTool } from '../../../src/explain/explain-plan.ts';
import { parseJsonLossless } from '../../../src/json.ts';
import { resetPostgresVersionCache } from '../../../src/sql/extension-utils.ts';
import { IndexDefinition } from '../../../src/sql/index-definition.ts';
import type { SqlExecutor } from '../../../src/sql/safe-sql.ts';
import type { ResultSet, Row } from '../../../src/sql/sql-driver.ts';
import { fakeExecutor, sentQueries } from '../../support/fake-executor.ts';

/** `{n}` in the replacement becomes the number of the replacement call, so each sampling gives different text. */
const bindParams = vi.hoisted(() => ({ replacement: '', calls: 0 }));

vi.mock('../../../src/sql/bind-params.ts', () => ({
  SqlBindParams: class {
    replaceParameters(): Promise<string> {
      bindParams.calls += 1;
      return Promise.resolve(bindParams.replacement.replace('{n}', String(bindParams.calls)));
    }
  },
}));

type ExecuteResultSet = SqlExecutor['executeResultSet'];

function cell(data: Row): ResultSet {
  return { columns: Object.keys(data), rows: [data] };
}

const noResultSet: ResultSet = { columns: [], rows: [] };

function createDriver(): {
  driver: SqlExecutor;
  executeResultSet: ReturnType<typeof vi.fn<ExecuteResultSet>>;
} {
  const driver = fakeExecutor(() => []);
  return { driver, executeResultSet: driver.executeResultSet };
}

const seqScanPlan = {
  Plan: {
    'Node Type': 'Seq Scan',
    'Relation Name': 'users',
    'Startup Cost': 0,
    'Total Cost': 10,
    'Plan Rows': 100,
    'Plan Width': 20,
  },
};

const analyzedPlan = {
  Plan: {
    ...seqScanPlan.Plan,
    'Actual Startup Time': 0.01,
    'Actual Total Time': 1.23,
    'Actual Rows': 95,
    'Actual Loops': 1,
  },
  'Planning Time': 0.05,
  'Execution Time': 1.3,
};

beforeEach(() => {
  resetPostgresVersionCache();
  bindParams.calls = 0;
});

describe(ExplainPlanTool, () => {
  it('keeps the driver it was created with', () => {
    const { driver } = createDriver();
    expect(new ExplainPlanTool(driver).sqlDriver).toBe(driver);
  });

  it('detects bind variables', () => {
    expect(ExplainPlanTool.hasBindVariables('SELECT * FROM users WHERE id = $1')).toBe(true);
    expect(ExplainPlanTool.hasBindVariables('INSERT INTO users VALUES ($1, $2)')).toBe(true);
    expect(ExplainPlanTool.hasBindVariables('SELECT * FROM users WHERE id = 1')).toBe(false);
    expect(ExplainPlanTool.hasBindVariables("INSERT INTO users VALUES (1, 'test')")).toBe(false);
  });

  it('detects LIKE expressions case-insensitively', () => {
    expect(ExplainPlanTool.hasLikeExpressions("SELECT * FROM users WHERE name LIKE '%John%'")).toBe(true);
    expect(ExplainPlanTool.hasLikeExpressions("SELECT * FROM users WHERE name like 'John%'")).toBe(true);
    expect(ExplainPlanTool.hasLikeExpressions("SELECT * FROM users WHERE UPPER(name) LIKE 'JOHN%'")).toBe(true);
    expect(ExplainPlanTool.hasLikeExpressions("SELECT * FROM users WHERE name = 'John'")).toBe(false);
    expect(ExplainPlanTool.hasLikeExpressions('SELECT * FROM users WHERE id > 100')).toBe(false);
  });

  it('explains a query without bind variables using plain FORMAT JSON', async () => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockResolvedValue(cell({ 'QUERY PLAN': [seqScanPlan] }));

    const result = await new ExplainPlanTool(driver).explain('SELECT * FROM users');

    expect(executeResultSet).toHaveBeenCalledOnce();
    expect(sentQueries(executeResultSet)[0]).toContain('EXPLAIN (FORMAT JSON) SELECT * FROM users');
    expect(result).toBeInstanceOf(ExplainPlanArtifact);
    expect(result).toMatchObject({ planTree: { nodeType: 'Seq Scan', relationName: 'users', totalCost: 10 } });
  });

  it('explains a plan whose costs and rows the pool parsed as raw JSON numbers', async () => {
    const { driver, executeResultSet } = createDriver();
    const plan = parseJsonLossless(
      '[{"Plan": {"Node Type": "Nested Loop", "Startup Cost": 0.00, "Total Cost": 98765432109876.54, "Plan Rows": 1000003000003000064, "Plan Width": 12}}]'
    );
    executeResultSet.mockResolvedValue(cell({ 'QUERY PLAN': plan }));

    const result = await new ExplainPlanTool(driver).explain('SELECT * FROM a, b, c');

    if (!(result instanceof ExplainPlanArtifact)) {
      throw new TypeError('expected an ExplainPlanArtifact');
    }
    expect(result.planTree).toMatchObject({ totalCost: 98_765_432_109_876.55, planRows: 1_000_003_000_003_000_064 });
  });

  it('uses GENERIC_PLAN for bind variables on PostgreSQL 16', async () => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) =>
      Promise.resolve(
        query === 'SHOW server_version_num'
          ? cell({ server_version_num: '160000' })
          : cell({ 'QUERY PLAN': [seqScanPlan] })
      )
    );

    const result = await new ExplainPlanTool(driver).explain('SELECT * FROM users WHERE id = $1');

    expect(result).toBeInstanceOf(ExplainPlanArtifact);
    const explainCall = sentQueries(executeResultSet).find((q) => q.includes('EXPLAIN'));
    expect(explainCall).toContain('EXPLAIN (FORMAT JSON, GENERIC_PLAN) SELECT * FROM users WHERE id = $1');
  });

  it('replaces bind variables instead of using GENERIC_PLAN on PostgreSQL 15', async () => {
    bindParams.replacement = 'SELECT * FROM users WHERE id = 42';
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) => {
      if (query === 'SHOW server_version_num') {
        return Promise.resolve(cell({ server_version_num: '150004' }));
      }
      if (query.includes('EXPLAIN') && query.includes('id = 42')) {
        return Promise.resolve(cell({ 'QUERY PLAN': [seqScanPlan] }));
      }
      return Promise.resolve(noResultSet);
    });

    const result = await new ExplainPlanTool(driver).explain('SELECT * FROM users WHERE id = $1');

    expect(result).toBeInstanceOf(ExplainPlanArtifact);
    const sent = sentQueries(executeResultSet);
    expect(sent.some((q) => q.includes('server_version_num'))).toBe(true);
    const explainCall = sent.find((q) => q.includes('EXPLAIN'));
    expect(explainCall).toBeDefined();
    expect(explainCall).not.toContain('GENERIC_PLAN');
    expect(explainCall).toContain('id = 42');
  });

  it('explain analyze with bind variables uses parameter replacement', async () => {
    bindParams.replacement = 'SELECT * FROM users WHERE id = 42';
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) => {
      if (query === 'SHOW server_version_num') {
        return Promise.resolve(cell({ server_version_num: '150004' }));
      }
      return Promise.resolve(
        query.includes('EXPLAIN') && query.includes('id = 42') ? cell({ 'QUERY PLAN': [analyzedPlan] }) : noResultSet
      );
    });

    const result = await new ExplainPlanTool(driver).explainAnalyze('SELECT * FROM users WHERE id = $1');

    expect(result).toBeInstanceOf(ExplainPlanArtifact);
    const lastQuery = sentQueries(executeResultSet).at(-1);
    expect(lastQuery).toContain('ANALYZE');
    expect(lastQuery).not.toContain('GENERIC_PLAN');
    expect(lastQuery).toContain('id = 42');
  });

  it('explain analyze sends FORMAT JSON, ANALYZE and returns the plan', async () => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockResolvedValue(cell({ 'QUERY PLAN': [analyzedPlan] }));

    const result = await new ExplainPlanTool(driver).explainAnalyze('SELECT * FROM users');

    expect(sentQueries(executeResultSet).at(-1)).toContain('EXPLAIN (FORMAT JSON, ANALYZE) SELECT * FROM users');
    expect(result).toBeInstanceOf(ExplainPlanArtifact);
    expect(result).toMatchObject({ planTree: { actualRows: 95 }, planningTime: 0.05, executionTime: 1.3 });
  });

  it('returns an error result when the database fails', async () => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockRejectedValue(new Error('Database error'));

    const result = await new ExplainPlanTool(driver).explain('SELECT * FROM users');

    expect(result).toBeInstanceOf(ErrorResult);
    expect(result).toHaveProperty('value', expect.stringContaining('Database error'));
  });

  it('returns an error, not a plan without a note, when the lookup for replacing rules fails', async () => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) =>
      query.includes('pg_rewrite')
        ? Promise.reject(new Error('Connection lost'))
        : Promise.resolve(cell({ 'QUERY PLAN': [seqScanPlan] }))
    );

    const result = await new ExplainPlanTool(driver).explain('DELETE FROM users');

    expect(result).toBeInstanceOf(ErrorResult);
    expect(result).toHaveProperty('value', 'Error executing explain plan: Connection lost');
  });

  it('shows the plan of a write on a view whose definition the parser cannot read', async () => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) =>
      Promise.resolve(
        query.includes('pg_rewrite')
          ? cell({ oid: 1, replaced: false, definition: 'SELECT id FROM users NEW SYNTAX (' })
          : cell({ 'QUERY PLAN': [seqScanPlan] })
      )
    );

    const result = await new ExplainPlanTool(driver).explain('DELETE FROM shown');

    expect(result).toBeInstanceOf(ExplainPlanArtifact);
  });

  it('rejects a QUERY PLAN that is not a list', async () => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockResolvedValue(cell({ 'QUERY PLAN': 'invalid' }));

    const result = await new ExplainPlanTool(driver).explain('SELECT * FROM users');

    expect(result).toBeInstanceOf(ErrorResult);
    expect(result).toHaveProperty('value', expect.stringContaining('Expected a JSON array'));
  });

  it('reports no results when EXPLAIN returns no rows', async () => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockResolvedValue({ columns: [], rows: [] });

    const result = await new ExplainPlanTool(driver).explain('SELECT * FROM users');

    expect(result).toBeInstanceOf(ErrorResult);
    expect(result).toHaveProperty('value', 'No results returned from EXPLAIN');
  });

  it('says that a rule left nothing to explain when QUERY PLAN is an empty list', async () => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockResolvedValue(cell({ 'QUERY PLAN': [] }));

    const result = await new ExplainPlanTool(driver).explain('SELECT * FROM users');

    expect(result).toBeInstanceOf(ErrorResult);
    expect(result).toHaveProperty('value', 'A rule rewrites this statement to nothing, so it has no plan');
  });

  it('reports a missing plan when EXPLAIN with hypothetical indexes returns none', async () => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) =>
      Promise.resolve(cell({ 'QUERY PLAN': query.includes('hypopg_create_index') ? [] : [seqScanPlan] }))
    );

    const result = await new ExplainPlanTool(driver).explainWithHypotheticalIndexes('SELECT * FROM users', [
      IndexDefinition.fromElements('users', ['name']),
    ]);

    expect(result).toBeInstanceOf(ErrorResult);
    expect(result).toHaveProperty('value', expect.stringMatching(/^Plan with hypothetical indexes: A rule /u));
  });

  it('compares the plans of a rewritten statement one by one', async () => {
    const plan = (relation: string, cost: number) => ({
      Plan: { ...seqScanPlan.Plan, 'Relation Name': relation, 'Total Cost': cost },
    });
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) =>
      Promise.resolve(
        cell({
          'QUERY PLAN': query.includes('hypopg_create_index')
            ? [plan('audit', 5), 'Notify', plan('users', 2)]
            : [plan('audit', 5), 'Notify', plan('users', 10)],
        })
      )
    );

    const result = await new ExplainPlanTool(driver).explainWithHypotheticalIndexes('DELETE FROM users', [
      IndexDefinition.fromElements('users', ['name']),
    ]);

    const [note, audit, notify, users] = result.toText().split(/\n\n(?=Plan \d of)/u);
    expect(note).toContain('A rule rewrites this statement to 3 statements');
    expect(audit).toContain('Cost: 5.00 → 5.00');
    expect(notify).toBe('Plan 2 of 3:\nNotify (no plan)');
    expect(users).toContain('Cost: 10.00 → 2.00');
  });

  const statementNote = 'A rule replaces this statement with another one';
  const withNote = 'A rule replaces a statement in the WITH clause with another one';

  it.each([
    ['the statement', 'DELETE FROM users', [statementNote]],
    ['a write in WITH', 'WITH gone AS (DELETE FROM users) SELECT 1', [withNote]],
    ['both', 'WITH gone AS (DELETE FROM users) DELETE FROM users', [statementNote, withNote]],
  ])('says once, above the comparison, that a rule replaces %s', async (_, sql, notes) => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) => {
      if (query.includes('pg_rewrite')) {
        return Promise.resolve(cell({ oid: 1, replaced: true, definition: null }));
      }
      const cost = query.includes('hypopg_create_index') ? 2 : 10;
      return Promise.resolve(cell({ 'QUERY PLAN': [{ Plan: { ...seqScanPlan.Plan, 'Total Cost': cost } }] }));
    });

    const result = await new ExplainPlanTool(driver).explainWithHypotheticalIndexes(sql, [
      IndexDefinition.fromElements('users', ['name']),
    ]);

    const paragraphs = result.toText().split('\n\n');
    const ruleNotes = paragraphs.filter((paragraph) => paragraph.startsWith('A rule '));
    expect(ruleNotes.map((paragraph) => notes.find((note) => paragraph.startsWith(note)))).toEqual(notes);
    expect(paragraphs[0]).toContain(notes[0]);
    expect(result.toText()).toContain('Cost: 10.00 → 2.00');
  });

  it.each([
    ['a plan more', [seqScanPlan, seqScanPlan, seqScanPlan]],
    ['a statement without a plan', [seqScanPlan, 'Notify']],
    ['a single plan', [seqScanPlan]],
  ])('does not compare plans when the second EXPLAIN returns %s', async (_, hypothetical) => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) =>
      Promise.resolve(
        cell({ 'QUERY PLAN': query.includes('hypopg_create_index') ? hypothetical : [seqScanPlan, seqScanPlan] })
      )
    );

    const result = await new ExplainPlanTool(driver).explainWithHypotheticalIndexes('DELETE FROM users', [
      IndexDefinition.fromElements('users', ['name']),
    ]);

    expect(result).toBeInstanceOf(ErrorResult);
    expect(result.toText()).toContain('The rules of the table changed between the two plans');
  });

  it('samples bind variables once, so the current and the hypothetical plan explain the same query', async () => {
    bindParams.replacement = "SELECT * FROM users WHERE name LIKE 'sample{n}'";
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) =>
      Promise.resolve(
        query.includes('EXPLAIN') ? cell({ 'QUERY PLAN': [seqScanPlan] }) : cell({ server_version_num: '160000' })
      )
    );

    const result = await new ExplainPlanTool(driver).explainWithHypotheticalIndexes(
      'SELECT * FROM users WHERE name LIKE $1',
      [IndexDefinition.fromElements('users', ['name'])]
    );

    expect(result).toBeInstanceOf(HypotheticalPlanComparison);
    const explains = sentQueries(executeResultSet).filter((q) => q.includes('EXPLAIN'));
    expect(explains).toHaveLength(2);
    expect(explains.every((q) => q.endsWith("LIKE 'sample1'"))).toBe(true);
  });

  it('replaces bind variables for LIKE queries even on PostgreSQL 16', async () => {
    bindParams.replacement = "SELECT * FROM users WHERE name LIKE '%John%'";
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) => {
      if (query === 'SHOW server_version_num') {
        return Promise.resolve(cell({ server_version_num: '160000' }));
      }
      if (query.includes('EXPLAIN') && query.includes("LIKE '%John%'")) {
        return Promise.resolve(cell({ 'QUERY PLAN': [seqScanPlan] }));
      }
      return Promise.resolve(noResultSet);
    });

    const result = await new ExplainPlanTool(driver).explain('SELECT * FROM users WHERE name LIKE $1');

    expect(result).toBeInstanceOf(ExplainPlanArtifact);
    const explainCall = sentQueries(executeResultSet).find((q) => q.includes('EXPLAIN'));
    expect(explainCall).toBeDefined();
    expect(explainCall).not.toContain('GENERIC_PLAN');
    expect(explainCall).toContain("LIKE '%John%'");
  });

  it('creates functional hypothetical indexes in a single EXPLAIN batch', async () => {
    const indexPlan = {
      Plan: {
        'Node Type': 'Index Scan',
        'Index Name': 'hypothetical_idx',
        'Relation Name': 'title_basics',
        'Startup Cost': 0,
        'Total Cost': 100,
        'Plan Rows': 100,
        'Plan Width': 20,
      },
    };
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) =>
      Promise.resolve(
        query.includes('hypopg_') || query.includes('EXPLAIN') ? cell({ 'QUERY PLAN': [indexPlan] }) : noResultSet
      )
    );

    const sqlQuery = `
    SELECT * FROM title_basics
    WHERE primary_title ILIKE '%star%' OR original_title ILIKE '%star%'
    ORDER BY start_year DESC
    LIMIT 20 OFFSET 0;
    `;

    const result = await new ExplainPlanTool(driver).explainWithHypotheticalIndexes(sqlQuery, [
      IndexDefinition.fromElements('title_basics', ['LOWER(primary_title)']),
      IndexDefinition.fromElements('title_basics', ['LOWER(original_title)']),
      IndexDefinition.fromElements('title_basics', ['start_year DESC']),
    ]);

    expect(result).toBeInstanceOf(HypotheticalPlanComparison);
    const hypotheticalCalls = sentQueries(executeResultSet).filter((q) => q.includes('hypopg_create_index'));
    expect(hypotheticalCalls).toHaveLength(1);
    const [hypotheticalCall] = hypotheticalCalls;
    expect(hypotheticalCall).toContain('LOWER(primary_title)');
    expect(hypotheticalCall).toContain('LOWER(original_title)');
    expect(hypotheticalCall).toContain('start_year DESC');
  });

  it('compares a plain EXPLAIN with the hypothetical one, both on the same query text', async () => {
    const indexPlan = {
      Plan: {
        'Node Type': 'Index Scan',
        'Index Name': 'hypothetical_idx',
        'Relation Name': 'users',
        'Startup Cost': 0,
        'Total Cost': 2,
        'Plan Rows': 1,
        'Plan Width': 20,
      },
    };
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockImplementation((query) =>
      Promise.resolve(
        query.includes('EXPLAIN')
          ? cell({ 'QUERY PLAN': [query.includes('hypopg_create_index') ? indexPlan : seqScanPlan] })
          : noResultSet
      )
    );

    const result = await new ExplainPlanTool(driver).explainWithHypotheticalIndexes('SELECT * FROM users', [
      IndexDefinition.fromElements('users', ['name']),
    ]);

    const explains = sentQueries(executeResultSet).filter((q) => q.includes('EXPLAIN'));
    expect(explains).toHaveLength(2);
    expect(explains[0]).not.toContain('hypopg_create_index');
    expect(explains[0]).toContain('SELECT * FROM users');
    expect(explains[1]).toContain('hypopg_create_index');
    expect(explains[1]).toContain('SELECT * FROM users');
    if (!(result instanceof HypotheticalPlanComparison)) {
      throw new TypeError('expected a HypotheticalPlanComparison');
    }
    const text = result.toText();
    expect(text).toContain('Current plan:\n→ Seq Scan (Cost: 0.00..10.00) on users');
    expect(text).toContain(
      'Plan with hypothetical indexes:\n→ Index Scan (Cost: 0.00..2.00) on users using hypothetical_idx'
    );
    expect(text).toContain('PLAN CHANGES:');
  });

  it('fails for the advisor when the plan has no total cost', async () => {
    const { driver, executeResultSet } = createDriver();
    const { 'Total Cost': _, ...withoutCost } = seqScanPlan.Plan;
    executeResultSet.mockResolvedValue(cell({ 'QUERY PLAN': [{ Plan: withoutCost }] }));

    await expect(
      new ExplainPlanTool(driver).generateExplainPlanWithHypotheticalIndexes('SELECT * FROM users', [])
    ).rejects.toThrow("Cannot read the explain plan: Missing 'Total Cost'");
  });

  it('returns the current plan error without creating a hypothetical index', async () => {
    const { driver, executeResultSet } = createDriver();
    executeResultSet.mockResolvedValue(noResultSet);

    const result = await new ExplainPlanTool(driver).explainWithHypotheticalIndexes('SELECT * FROM users', [
      IndexDefinition.fromElements('users', ['name']),
    ]);

    expect(result).toBeInstanceOf(ErrorResult);
    if (!(result instanceof ErrorResult)) {
      throw new TypeError('expected an ErrorResult');
    }
    expect(result.value).toMatch(/^Current plan: /u);
    expect(sentQueries(executeResultSet).some((q) => q.includes('hypopg_create_index'))).toBe(false);
  });
});
