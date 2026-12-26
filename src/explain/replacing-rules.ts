import type { ReplacedPart } from '../artifacts.ts';
import * as cell from '../sql/cells.ts';
import { visitNodes } from '../sql/column-collector.ts';
import { AstNode, parseSql, SqlParseError } from '../sql/pg-ast.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { SafeSqlDriver } from '../sql/safe-sql.ts';

// oxlint-disable no-await-in-loop -- a statement has few writes, and each view names the next relation to read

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
 *
 * The name is matched in the catalog because a `regclass` cast raises for a schema the role cannot use, such as that of
 * a table behind a view. The casts give operators exact operand types, so an operator another role puts on the
 * `search_path` cannot match better than the built-in one.
 */
const REPLACEMENT_QUERY = `
  SELECT c.oid AS oid,
         EXISTS (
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
             WHERE t.tgrelid = c.oid
               AND (t.tgtype::pg_catalog.int4 & 64) <> 0
               AND (t.tgtype::pg_catalog.int4 & {}) <> 0
           ) THEN pg_catalog.pg_get_viewdef(c.oid)
         END AS definition
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relname = {}::pg_catalog.name
    AND CASE
          WHEN {}::pg_catalog.text IS NULL THEN pg_catalog.pg_table_is_visible(c.oid)
          ELSE n.nspname = {}::pg_catalog.name
        END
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

/** Whether a rule replaces a write: one on its target or, through views Postgres rewrites itself, on the relation underneath. */
async function isReplacedByRule(driver: SqlExecutor, write: AstNode, event: RuleEvent): Promise<boolean> {
  // Views can be replaced after the EXPLAIN so that they read each other.
  const seen = new Set<number>();
  let relation = write.node('relation');
  while (relation) {
    const relname = relation.string('relname');
    if (relname === undefined) {
      return false;
    }
    const schema = relation.string('schemaname') ?? null;
    const [row] = await SafeSqlDriver.executeParamQuery(driver, REPLACEMENT_QUERY, [
      event.ruleType,
      event.triggerBit,
      relname,
      schema,
      schema,
    ]);
    if (!row) {
      return false;
    }
    const oid = cell.integer(row, 'oid');
    if (seen.has(oid)) {
      return false;
    }
    seen.add(oid);
    if (cell.boolean(row, 'replaced')) {
      return true;
    }
    const definition = cell.nullableText(row, 'definition');
    relation = definition === null ? undefined : await baseRelation(definition);
  }
  return false;
}

/**
 * The parts of `query` that rules replace, so that its one plan is, there, that of another statement. The writes are the
 * statement itself and those in its WITH clause.
 */
export async function replacedParts(driver: SqlExecutor, query: string): Promise<readonly ReplacedPart[]> {
  const { stmts } = await parseSql(query);
  const stmt = AstNode.from(stmts[0]?.stmt);
  if (!stmt) {
    return [];
  }
  const writes: { readonly write: AstNode; readonly event: RuleEvent }[] = [];
  visitNodes(stmt, (write) => {
    const event = RULE_EVENTS.get(write.type);
    if (event) {
      writes.push({ write, event });
    }
  });
  const found = new Set<ReplacedPart>();
  for (const { write, event } of writes) {
    if (await isReplacedByRule(driver, write, event)) {
      found.add(write.fields === stmt.fields ? 'statement' : 'with');
    }
  }
  return (['statement', 'with'] as const).filter((part) => found.has(part));
}
