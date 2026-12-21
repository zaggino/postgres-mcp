import { AstNode, parseSql } from './pg-ast.ts';

/** A statement that has to run outside a transaction block. */
export interface StandaloneStatement {
  /** A CREATE INDEX or REINDEX with CONCURRENTLY, which can leave an invalid index behind when it fails. */
  buildsIndexConcurrently: boolean;
}

/**
 * Statements Postgres refuses in a transaction block always or under a condition only the catalog knows (a partitioned
 * table, a subscription's slot, which option an ALTER DATABASE sets). The ones it would accept there are atomic without
 * a block too.
 */
const STANDALONE_TYPES: ReadonlySet<string> = new Set([
  'AlterDatabaseStmt',
  'AlterSubscriptionStmt',
  'AlterSystemStmt',
  'ClusterStmt',
  'CreateSubscriptionStmt',
  'CreateTableSpaceStmt',
  'CreatedbStmt',
  'DropSubscriptionStmt',
  'DropTableSpaceStmt',
  'DropdbStmt',
  'ReindexStmt',
]);

const PREPARED_TRANSACTION_KINDS: ReadonlySet<string | undefined> = new Set([
  'TRANS_STMT_COMMIT_PREPARED',
  'TRANS_STMT_ROLLBACK_PREPARED',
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

function buildsIndexConcurrently(stmt: AstNode): boolean {
  return (
    stmt.is('IndexStmt') ||
    (stmt.is('ReindexStmt') && stmt.nodes('params').some((param) => param.string('defname') === 'concurrently'))
  );
}

/**
 * The one statement of `sql` when it has to run outside a transaction block, else null. Null too for several
 * statements, which Postgres runs in an implicit block, and for SQL the parser cannot read, which Postgres judges.
 */
export async function standaloneStatement(sql: string): Promise<StandaloneStatement | null> {
  let stmts;
  try {
    ({ stmts } = await parseSql(sql));
  } catch {
    return null;
  }
  const stmt = stmts.length === 1 ? AstNode.from(stmts[0]?.stmt) : undefined;
  return stmt && isStandalone(stmt) ? { buildsIndexConcurrently: buildsIndexConcurrently(stmt) } : null;
}
