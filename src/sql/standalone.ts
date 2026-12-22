import { AstNode, parseSql } from './pg-ast.ts';

/** A statement that has to run outside a transaction block. */
export interface StandaloneStatement {
  /** What a failure can leave behind and how to clean it up; null when a failure leaves nothing. */
  failureHint: string | null;
}

/**
 * Statements Postgres refuses in a transaction block always or under a condition only the catalog knows (a partitioned
 * table, a subscription's slot, which option an ALTER DATABASE sets). The ones it would accept there are atomic without
 * a block too. A CALL or DO is refused there only once its body commits or rolls back, which the SQL does not show.
 */
const STANDALONE_TYPES: ReadonlySet<string> = new Set([
  'AlterDatabaseStmt',
  'AlterSubscriptionStmt',
  'AlterSystemStmt',
  'CallStmt',
  'ClusterStmt',
  'CreateSubscriptionStmt',
  'CreateTableSpaceStmt',
  'CreatedbStmt',
  'DoStmt',
  'DropSubscriptionStmt',
  'DropTableSpaceStmt',
  'DropdbStmt',
  'ReindexStmt',
]);

const PREPARED_TRANSACTION_KINDS: ReadonlySet<string | undefined> = new Set([
  'TRANS_STMT_COMMIT_PREPARED',
  'TRANS_STMT_ROLLBACK_PREPARED',
]);

const TRANSACTION_END_KINDS: ReadonlySet<string | undefined> = new Set([
  'TRANS_STMT_COMMIT',
  'TRANS_STMT_PREPARE',
  'TRANS_STMT_ROLLBACK',
]);

function isStandalone(stmt: AstNode): boolean {
  switch (stmt.type) {
    case 'VacuumStmt': {
      // The node of ANALYZE too, which runs in a transaction.
      return stmt.fields.is_vacuumcmd === true;
    }
    case 'IndexStmt':
    case 'DropStmt': {
      return stmt.fields.concurrent === true;
    }
    case 'AlterTableStmt': {
      // ALTER TABLE ... DETACH PARTITION ... CONCURRENTLY
      return stmt.nodes('cmds').some((command) => command.node('def')?.fields.concurrent === true);
    }
    case 'TransactionStmt': {
      return PREPARED_TRANSACTION_KINDS.has(stmt.string('kind'));
    }
    default: {
      return STANDALONE_TYPES.has(stmt.type);
    }
  }
}

const INVALID_INDEX_HINT =
  'If the build had started, an invalid index may remain: look for it in pg_index (indisvalid = false) and drop it before retrying.';
const UNFINISHED_DROP_HINT =
  'If the drop had started, the index may remain but be invalid: run the same DROP INDEX CONCURRENTLY again to finish it.';
const PENDING_DETACH_HINT =
  'If the detach had started, the partition may be pending detach: finish it with ALTER TABLE ... DETACH PARTITION ... FINALIZE.';
const COMMITTED_BODY_HINT =
  'If the body had committed, the work before its last COMMIT remains: check it before retrying.';

/** The CONCURRENTLY forms, and a CALL or DO that commits, work in steps, so a failure keeps the steps already done. */
function failureHint(stmt: AstNode): string | null {
  switch (stmt.type) {
    case 'IndexStmt': {
      return INVALID_INDEX_HINT;
    }
    case 'ReindexStmt': {
      const concurrently = stmt.nodes('params').some((param) => param.string('defname') === 'concurrently');
      return concurrently ? INVALID_INDEX_HINT : null;
    }
    case 'DropStmt': {
      return UNFINISHED_DROP_HINT;
    }
    case 'AlterTableStmt': {
      return PENDING_DETACH_HINT;
    }
    case 'CallStmt':
    case 'DoStmt': {
      return COMMITTED_BODY_HINT;
    }
    default: {
      return null;
    }
  }
}

/** The top-level statements of `sql`; none for SQL the parser cannot read, which Postgres judges. */
async function statementsOf(sql: string): Promise<AstNode[]> {
  try {
    const { stmts } = await parseSql(sql);
    return stmts.flatMap(({ stmt }) => AstNode.from(stmt) ?? []);
  } catch {
    return [];
  }
}

/**
 * The one statement of `sql` when it has to run outside a transaction block, else null. Null too for several
 * statements, which Postgres runs in an implicit block, and for SQL the parser cannot read.
 */
export async function standaloneStatement(sql: string): Promise<StandaloneStatement | null> {
  const [stmt, ...others] = await statementsOf(sql);
  return stmt && others.length === 0 && isStandalone(stmt) ? { failureHint: failureHint(stmt) } : null;
}

/**
 * Whether the last statement of `sql` is a query that returns a result set, which Postgres can send with no columns
 * (`SELECT FROM t`). False for SELECT INTO, and for SQL the parser cannot read.
 */
export async function returnsRows(sql: string): Promise<boolean> {
  const stmts = await statementsOf(sql);
  let stmt = stmts.at(-1);
  if (!stmt?.is('SelectStmt')) {
    return false;
  }
  // A set operation keeps its INTO in the leftmost arm.
  let arm = stmt.node('larg');
  while (arm) {
    stmt = arm;
    arm = stmt.node('larg');
  }
  return !stmt.node('intoClause');
}

/**
 * Whether a statement of `sql` ends the transaction the call opened, so that a later rollback cannot undo all of it.
 * False for SQL the parser cannot read.
 */
export async function endsTransaction(sql: string): Promise<boolean> {
  const stmts = await statementsOf(sql);
  return stmts.some((stmt) => stmt.is('TransactionStmt') && TRANSACTION_END_KINDS.has(stmt.string('kind')));
}
