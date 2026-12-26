import type { PlanNode, ReplacedPart } from '../artifacts.ts';
import { ErrorResult, ExplainPlanArtifact, HypotheticalPlanComparison, RewrittenPlans } from '../artifacts.ts';
import { errorMessage } from '../errors.ts';
import { SqlBindParams } from '../sql/bind-params.ts';
import { CatalogColumns, writtenTableName } from '../sql/catalog-columns.ts';
import * as cell from '../sql/cells.ts';
import { visitNodes } from '../sql/column-collector.ts';
import { getPostgresVersion } from '../sql/extension-utils.ts';
import type { IndexDefinition } from '../sql/index-definition.ts';
import { requireOneStatement } from '../sql/one-statement.ts';
import { AstNode, parseSql, SqlParseError } from '../sql/pg-ast.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { SafeSqlDriver, queryRows } from '../sql/safe-sql.ts';
import type { Row } from '../sql/sql-driver.ts';

const BIND_VARIABLE_PATTERN = /\$\d+/u;
const LIKE_PATTERN = /\bLIKE\b/iu;

/**
 * The plan as plain JSON values. The pool parses json losslessly, so every cost and row count arrives as a raw JSON
 * value; plan readers do arithmetic and need doubles, so the plan is re-parsed with plain JSON.parse. Text a driver
 * hands over is parsed directly and kept as it is when it is not JSON.
 */
function parsePlanColumn(value: unknown): unknown {
  if (typeof value !== 'string') {
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- not a clone: the round trip turns raw JSON numbers into doubles, structuredClone would copy them as they are
    return JSON.parse(JSON.stringify(value)) as unknown;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** The parsed `QUERY PLAN` of an EXPLAIN result, or undefined when it returned no row. */
function queryPlan(rows: readonly Row[]): unknown {
  const [row] = rows;
  return row ? parsePlanColumn(cell.value(row, 'QUERY PLAN')) : undefined;
}

interface RuleEvent {
  /** `pg_rewrite.ev_type` */
  readonly ruleType: string;
  /** The bit of the event in `pg_trigger.tgtype`. */
  readonly triggerBit: number;
}

/** The writes a rule can replace. Postgres refuses MERGE on a table with rules. */
const RULE_EVENTS: ReadonlyMap<string, RuleEvent> = new Map([
  ['UpdateStmt', { ruleType: '2', triggerBit: 16 }],
  ['InsertStmt', { ruleType: '3', triggerBit: 4 }],
  ['DeleteStmt', { ruleType: '4', triggerBit: 8 }],
]);

/**
 * For one relation and event: whether a rule replaces every such statement, and the definition of a view Postgres
 * rewrites the statement through. A rule with a condition (`ev_qual` other than `<>`) keeps the original statement for
 * the other rows. `ev_enabled` says in which `session_replication_role` a rule fires: `A` always, `O` unless it is
 * `replica`, `R` only when it is, `D` never. A view with an INSTEAD OF trigger (`tgtype` bit 64) for the event, enabled or
 * not, is not rewritten to its base relation.
 */
export const REPLACEMENT_QUERY = `
  SELECT EXISTS (
           SELECT 1
           FROM pg_catalog.pg_rewrite r
           WHERE r.ev_class = c.oid
             AND r.ev_type::pg_catalog.text = {}
             AND r.is_instead
             AND r.ev_enabled::pg_catalog.text IN (
               'A',
               CASE pg_catalog.current_setting('session_replication_role') WHEN 'replica' THEN 'R' ELSE 'O' END
             )
             AND r.ev_qual::pg_catalog.text = '<>'
         ) AS replaced,
         CASE
           WHEN c.relkind = 'v' AND NOT EXISTS (
             SELECT 1
             FROM pg_catalog.pg_trigger t
             WHERE t.tgrelid = c.oid AND (t.tgtype & 64) <> 0 AND (t.tgtype & {}) <> 0
           ) THEN pg_catalog.pg_get_viewdef(c.oid)
         END AS definition
  FROM pg_catalog.pg_class c
  WHERE c.oid = {}
`;

/**
 * The one table or view a view definition reads in FROM, which is what Postgres writes when the view is written.
 * Undefined for any other FROM clause, or a definition the parser cannot read.
 */
async function baseRelation(definition: string): Promise<AstNode | undefined> {
  try {
    const { stmts } = await parseSql(definition);
    const [item, ...others] = AstNode.from(stmts[0]?.stmt)?.nodes('fromClause') ?? [];
    return item?.is('RangeVar') && others.length === 0 ? item : undefined;
  } catch (error) {
    if (error instanceof SqlParseError) {
      return undefined;
    }
    throw error;
  }
}

/** EXPLAIN (GENERIC_PLAN) needs PostgreSQL 16. */
const GENERIC_PLAN_MIN_VERSION = 16;

interface ExplainOptions {
  readonly analyze?: boolean;
  readonly genericPlan?: boolean;
  readonly hypotheticalIndexes?: readonly IndexDefinition[];
}

/** The EXPLAIN statement, preceded by one `hypopg_create_index` call per hypothetical index. */
function explainStatement(query: string, { analyze, genericPlan, hypotheticalIndexes = [] }: ExplainOptions): string {
  const options = ['FORMAT JSON'];
  if (analyze) {
    options.push('ANALYZE');
  }
  if (genericPlan) {
    options.push('GENERIC_PLAN');
  }
  if (hypotheticalIndexes.length > 0) {
    options.push('COSTS TRUE');
  }
  const indexes = [...new Map(hypotheticalIndexes.map((idx) => [idx.key, idx])).values()];
  // The driver resets the session after the call, which drops these hypothetical indexes.
  const createIndexes = SafeSqlDriver.paramSqlToQuery(
    'SELECT hypopg_create_index({});'.repeat(indexes.length),
    indexes.map((idx) => idx.definition)
  );
  return `${createIndexes}EXPLAIN (${options.join(', ')}) ${query}`;
}

/** EXPLAIN ran, but its result is not a plan that can be read. */
export class UnreadablePlanError extends Error {}

/** A rule rewrites the statement, so EXPLAIN did not return one plan: it returned none, several, or the name of a utility statement. */
export class RewrittenQueryError extends Error {}

type Explained = ExplainPlanArtifact | RewrittenPlans<ExplainPlanArtifact>;
type Compared = HypotheticalPlanComparison | RewrittenPlans<HypotheticalPlanComparison>;

/** Compares two explains of one query; null when they do not hold the same statements. */
function compare(current: Explained, hypothetical: Explained): Compared | null {
  if (current instanceof ExplainPlanArtifact && hypothetical instanceof ExplainPlanArtifact) {
    return new HypotheticalPlanComparison(current, hypothetical);
  }
  if (
    !(current instanceof RewrittenPlans && hypothetical instanceof RewrittenPlans) ||
    current.replaced !== hypothetical.replaced ||
    current.statements.length !== hypothetical.statements.length
  ) {
    return null;
  }
  const statements: (HypotheticalPlanComparison | string)[] = [];
  for (const [index, before] of current.statements.entries()) {
    const after = hypothetical.statements[index];
    if (before instanceof ExplainPlanArtifact && after instanceof ExplainPlanArtifact) {
      statements.push(new HypotheticalPlanComparison(before, after));
    } else if (typeof before === 'string' && before === after) {
      statements.push(before);
    } else {
      return null;
    }
  }
  return current.withStatements(statements);
}

/** Tool for generating and analyzing PostgreSQL explain plans. */
export class ExplainPlanTool {
  readonly sqlDriver: SqlExecutor;

  constructor(sqlDriver: SqlExecutor) {
    this.sqlDriver = sqlDriver;
  }

  /** Replace bind variables with sample values in a query when needed. */
  async replaceQueryParametersIfNeeded(sqlQuery: string): Promise<{ query: string; useGenericPlan: boolean }> {
    let useGenericPlan = false;
    let query = sqlQuery;

    // If query has bind variables, check PostgreSQL version for generic plan support
    if (ExplainPlanTool.hasBindVariables(query)) {
      const hasLike = ExplainPlanTool.hasLikeExpressions(query);

      // LIKE expressions don't work with GENERIC_PLAN
      if (hasLike || (await getPostgresVersion(this.sqlDriver)) < GENERIC_PLAN_MIN_VERSION) {
        const bindParams = new SqlBindParams(this.sqlDriver, new CatalogColumns(this.sqlDriver));
        query = await bindParams.replaceParameters(query);
      } else {
        useGenericPlan = true;
      }
    }

    return { query, useGenericPlan };
  }

  /** Generate an EXPLAIN plan for a SQL query. */
  async explain(sqlQuery: string, doAnalyze = false): Promise<Explained | ErrorResult> {
    const { query, useGenericPlan } = await this.replaceQueryParametersIfNeeded(sqlQuery);
    return await this.runExplainQuery(query, { analyze: doAnalyze, genericPlan: useGenericPlan });
  }

  /** Generate an EXPLAIN ANALYZE plan for a SQL query. */
  explainAnalyze(sqlQuery: string): Promise<Explained | ErrorResult> {
    return this.explain(sqlQuery, true);
  }

  /** Generate an explain plan for a query as if certain indexes existed; client input goes through checkHypotheticalIndexes first. */
  async explainWithHypotheticalIndexes(
    sqlQuery: string,
    hypotheticalIndexes: readonly IndexDefinition[]
  ): Promise<Compared | ErrorResult> {
    // Replaced once: sampled parameter values can differ between runs, and both plans must see the same query.
    const { query, useGenericPlan } = await this.replaceQueryParametersIfNeeded(sqlQuery);

    const current = await this.runExplainQuery(query, { genericPlan: useGenericPlan });
    if (current instanceof ErrorResult) {
      return new ErrorResult(`Current plan: ${current.value}`, { cause: current.cause });
    }
    const hypothetical = await this.runExplainQuery(query, { genericPlan: useGenericPlan, hypotheticalIndexes });
    if (hypothetical instanceof ErrorResult) {
      return new ErrorResult(`Plan with hypothetical indexes: ${hypothetical.value}`, { cause: hypothetical.cause });
    }
    return (
      compare(current, hypothetical) ??
      new ErrorResult('The rules of the table changed between the two plans, so they cannot be compared; try again')
    );
  }

  /** Check if a query contains bind variables ($1, $2, etc). */
  static hasBindVariables(query: string): boolean {
    return BIND_VARIABLE_PATTERN.test(query);
  }

  /** Check if a query contains LIKE expressions, which don't work with GENERIC_PLAN. */
  static hasLikeExpressions(query: string): boolean {
    return LIKE_PATTERN.test(query);
  }

  private async runExplainQuery(query: string, options: ExplainOptions): Promise<Explained | ErrorResult> {
    try {
      return await this.explainPlan(query, options);
    } catch (error) {
      if (error instanceof UnreadablePlanError) {
        return new ErrorResult(error.message);
      }
      return new ErrorResult(`Error executing explain plan: ${errorMessage(error)}`, { cause: error });
    }
  }

  /** The plan tree of a query as if the indexes existed. */
  async generateExplainPlanWithHypotheticalIndexes(
    queryText: string,
    indexes: readonly IndexDefinition[]
  ): Promise<PlanNode> {
    const [plan, ...others] = await this.explainPlans(queryText, { hypotheticalIndexes: indexes });
    if (plan === undefined || typeof plan === 'string' || others.length > 0) {
      throw new RewrittenQueryError('A rule rewrites this statement, so EXPLAIN gives no single plan for it');
    }
    return this.readPlan(plan).planTree;
  }

  /** Runs the EXPLAIN and reads its plans; throws an UnreadablePlanError when there is none. */
  private async explainPlan(query: string, options: ExplainOptions): Promise<Explained> {
    const plans = await this.explainPlans(query, options);
    const [plan, ...others] = plans;
    if (plan === undefined) {
      throw new UnreadablePlanError('A rule rewrites this statement to nothing, so it has no plan');
    }
    if (others.length > 0) {
      return RewrittenPlans.several(plans.map((each) => (typeof each === 'string' ? each : this.readPlan(each))));
    }
    // EXPLAIN takes no NOTIFY, so only a rule can lead to one.
    if (plan === 'Notify') {
      throw new UnreadablePlanError('A rule rewrites this statement to a NOTIFY, so it has no plan');
    }
    // CREATE TABLE IF NOT EXISTS ... AS on an existing table gives only a name too.
    if (typeof plan === 'string') {
      throw new UnreadablePlanError(`EXPLAIN gives no plan for this statement, only its name: ${plan}`);
    }
    const artifact = this.readPlan(plan);
    const replaced = await this.replacedPart(query);
    return replaced === undefined ? artifact : RewrittenPlans.replacedBy(artifact, replaced);
  }

  /**
   * Which part of `query` rules replace, so that its one plan is, there, that of another statement. The writes are the
   * statement itself and those in its WITH clause.
   */
  private async replacedPart(query: string): Promise<ReplacedPart | undefined> {
    const { stmts } = await parseSql(query);
    const stmt = AstNode.from(stmts[0]?.stmt);
    if (!stmt) {
      return undefined;
    }
    const writes: AstNode[] = [];
    visitNodes(stmt, (node) => {
      if (RULE_EVENTS.has(node.type)) {
        writes.push(node);
      }
    });
    const catalog = new CatalogColumns(this.sqlDriver);
    let statement = false;
    let withClause = false;
    for (const write of writes) {
      // oxlint-disable-next-line no-await-in-loop -- one catalog cache, and a statement has few writes
      if (await this.isReplacedByRule(write, catalog)) {
        if (write.fields === stmt.fields) {
          statement = true;
        } else {
          withClause = true;
        }
      }
    }
    if (statement) {
      return withClause ? 'both' : 'statement';
    }
    return withClause ? 'with' : undefined;
  }

  /**
   * Whether a rule replaces a write: one on its target or, through views Postgres rewrites itself, on the relation
   * underneath. Names are resolved by reading the catalog, not by a `regclass` cast, which raises for a schema the role
   * cannot use, such as that of a table behind a view.
   */
  private async isReplacedByRule(write: AstNode, catalog: CatalogColumns): Promise<boolean> {
    const event = RULE_EVENTS.get(write.type);
    const seen = new Set<number>();
    if (!event) {
      return false;
    }
    let relation = write.node('relation');
    while (relation) {
      const relname = relation.string('relname');
      if (relname === undefined) {
        return false;
      }
      // oxlint-disable-next-line no-await-in-loop -- each view names the next relation
      const table = await catalog.table(writtenTableName(relation.string('schemaname'), relname));
      if (!table || seen.has(table.oid)) {
        return false;
      }
      seen.add(table.oid);
      // oxlint-disable-next-line no-await-in-loop -- each view names the next relation
      const [row] = await SafeSqlDriver.executeParamQuery(this.sqlDriver, REPLACEMENT_QUERY, [
        event.ruleType,
        event.triggerBit,
        table.oid,
      ]);
      if (!row) {
        return false;
      }
      if (cell.boolean(row, 'replaced')) {
        return true;
      }
      const definition = cell.nullableText(row, 'definition');
      // oxlint-disable-next-line no-await-in-loop -- each view names the next relation
      relation = definition === null ? undefined : await baseRelation(definition);
    }
    return false;
  }

  /** The plans of the statement, one for each statement the rules of its table rewrite it to. */
  private async explainPlans(query: string, options: ExplainOptions): Promise<readonly unknown[]> {
    const json = await this.explainJson(query, options);
    if (json === undefined) {
      throw new UnreadablePlanError('No results returned from EXPLAIN');
    }
    if (!Array.isArray(json)) {
      throw new UnreadablePlanError('Expected a JSON array from EXPLAIN');
    }
    const plans: readonly unknown[] = json;
    return plans;
  }

  private readPlan(plan: unknown): ExplainPlanArtifact {
    try {
      return ExplainPlanArtifact.fromJsonData(plan);
    } catch (error) {
      throw new UnreadablePlanError(`Cannot read the explain plan: ${errorMessage(error)}`, { cause: error });
    }
  }

  /** The parsed `QUERY PLAN` of the EXPLAIN, or undefined when it returned no row. */
  private async explainJson(query: string, options: ExplainOptions): Promise<unknown> {
    await requireOneStatement(query);
    return queryPlan(await queryRows(this.sqlDriver, explainStatement(query, options)));
  }
}
