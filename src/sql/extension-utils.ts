import pg from 'pg';

import { UsageError } from '../errors.ts';
import * as cell from './cells.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { SafeSqlDriver, poolCacheKey, queryRows } from './safe-sql.ts';
import type { DbConnPool, QueryOptions } from './sql-driver.ts';

export type MessageType = 'plain' | 'markdown';

export interface ExtensionStatus {
  defaultVersion: string | null;
  isAvailable: boolean;
  isInstalled: boolean;
  message: string;
  name: string;
}

const INTEGER = /^\s*[+-]?\d+\s*$/u;

// Major version per connection pool (see poolCacheKey).
let versions = new WeakMap<DbConnPool | SqlExecutor, number>();

/** Reset the PostgreSQL version cache. Primarily used for testing. */
export function resetPostgresVersionCache(): void {
  versions = new WeakMap();
}

/**
 * Get the major PostgreSQL version as an integer (e.g. 16 for PostgreSQL 16.2).
 */
export async function getPostgresVersion(sqlDriver: SqlExecutor): Promise<number> {
  const cached = versions.get(poolCacheKey(sqlDriver));
  if (cached !== undefined) {
    return cached;
  }

  const versionString = cell.text(cell.single(await queryRows(sqlDriver, 'SHOW server_version')), 'server_version');
  // Extract the major version (before the first dot)
  const majorVersion = versionString.split('.')[0] ?? '';
  if (!INTEGER.test(majorVersion)) {
    throw new Error(`Invalid PostgreSQL version: ${versionString}`);
  }
  const version = Number.parseInt(majorVersion, 10);

  versions.set(poolCacheKey(sqlDriver), version);
  return version;
}

/** Returns `[meetsRequirement, message]`. */
export async function checkPostgresVersionRequirement(
  sqlDriver: SqlExecutor,
  minVersion: number,
  featureName: string
): Promise<[boolean, string]> {
  const pgVersion = await getPostgresVersion(sqlDriver);

  if (pgVersion >= minVersion) {
    return [true, `PostgreSQL version ${pgVersion} meets the requirement for ${featureName}`];
  }

  return [
    false,
    `This feature (${featureName}) requires PostgreSQL ${minVersion} or later. Your current version is PostgreSQL ${pgVersion}.`,
  ];
}

function installedMessage(name: string, version: string, messageType: MessageType): string {
  return messageType === 'markdown'
    ? `The **${name}** extension (version ${version}) is already installed.`
    : `The ${name} extension (version ${version}) is already installed.`;
}

function availableMessage(name: string, messageType: MessageType): string {
  return messageType === 'markdown'
    ? `The **${name}** extension is available but not installed.\n\n` +
        `You can install it by running: \`CREATE EXTENSION ${name};\`.`
    : `The ${name} extension is available but not installed.\n` +
        `You can install it by running: CREATE EXTENSION ${name};`;
}

function unavailableMessage(name: string, messageType: MessageType): string {
  return messageType === 'markdown'
    ? `The **${name}** extension is not available on this PostgreSQL server.\n\n` +
        'To install it, you need to:\n' +
        '1. Install the extension package on the server\n' +
        `2. Run: \`CREATE EXTENSION ${name};\``
    : `The ${name} extension is not available on this PostgreSQL server.\n` +
        'To install it, you need to:\n' +
        '1. Install the extension package on the server\n' +
        `2. Run: CREATE EXTENSION ${name};`;
}

/** Check if a PostgreSQL extension is installed or available. */
export async function checkExtension(
  sqlDriver: SqlExecutor,
  extensionName: string,
  includeMessages = true,
  messageType: MessageType = 'plain'
): Promise<ExtensionStatus> {
  const installedResult = await SafeSqlDriver.executeParamQuery(
    sqlDriver,
    'SELECT extversion FROM pg_extension WHERE extname = {}',
    [extensionName]
  );

  const result: ExtensionStatus = {
    isInstalled: false,
    isAvailable: false,
    name: extensionName,
    message: '',
    defaultVersion: null,
  };

  const [installed] = installedResult;
  if (installed) {
    const version = cell.text(installed, 'extversion');
    result.isInstalled = true;
    result.isAvailable = true;

    if (includeMessages) {
      result.message = installedMessage(extensionName, version, messageType);
    }
    return result;
  }

  const availableResult = await SafeSqlDriver.executeParamQuery(
    sqlDriver,
    'SELECT default_version FROM pg_available_extensions WHERE name = {}',
    [extensionName]
  );

  const [available] = availableResult;
  if (available) {
    result.isAvailable = true;
    result.defaultVersion = cell.nullableText(available, 'default_version');

    if (includeMessages) {
      result.message = availableMessage(extensionName, messageType);
    }
  } else if (includeMessages) {
    result.message = unavailableMessage(extensionName, messageType);
  }

  return result;
}

export const PG_STAT_STATEMENTS = 'pg_stat_statements';

/** Throws a UsageError with install instructions when pg_stat_statements is not installed in the database. */
async function requirePgStatStatements(sqlDriver: SqlExecutor, purpose: string): Promise<void> {
  if ((await checkExtension(sqlDriver, PG_STAT_STATEMENTS, false)).isInstalled) {
    return;
  }
  throw new UsageError(
    `The pg_stat_statements extension is required to ${purpose}, but it is not installed in this database.\n\n` +
      'You can install it by running: `CREATE EXTENSION pg_stat_statements;` ' +
      '(the server must also load it through `shared_preload_libraries`).\n\n' +
      '**What does it do?** It records statistics (like execution time, number of calls, rows returned) for ' +
      'every query executed against the database.\n\n' +
      "**Is it safe?** Installing 'pg_stat_statements' is generally safe and a standard practice for performance " +
      'monitoring. It adds overhead by tracking statistics, but this is usually negligible unless under extreme load.'
  );
}

/**
 * Runs `read`, which must only read the pg_stat_statements view, after checking that the extension is installed.
 * Throws a UsageError with install instructions when it is not installed, and with the preload guidance when the
 * server has not loaded it (the read then fails with SQLSTATE 55000).
 */
export async function readPgStatStatements<T>(
  sqlDriver: SqlExecutor,
  purpose: string,
  read: () => Promise<T>
): Promise<T> {
  await requirePgStatStatements(sqlDriver, purpose);
  try {
    return await read();
  } catch (error) {
    if (error instanceof pg.DatabaseError && error.code === '55000') {
      throw new UsageError(
        'The pg_stat_statements extension is installed in this database, but the server has not loaded it.\n\n' +
          'Add `pg_stat_statements` to `shared_preload_libraries` and restart the server.',
        { cause: error }
      );
    }
    throw error;
  }
}

/** Drops every hypothetical index of the backend; run as a driver `cleanup` so none outlives its call. */
export const HYPOPG_RESET = 'SELECT hypopg_reset()';

// In restricted mode a hypopg function is called by name, written out or as a Unicode-escaped identifier (U&"..."),
// so matching both finds those calls. A view that calls one, or SQL text that ts_stat or ts_rewrite runs, escapes it
// (see docs/TODO.md).
const HYPOPG_CALL = /hypopg|u&"/iu;

/**
 * The driver options for running `sql`: the hypopg reset as cleanup when the SQL can call hypopg and the extension is
 * installed, otherwise none. The text check saves the catalog query on every other call.
 */
export async function hypopgResetOptions(sqlDriver: SqlExecutor, sql: string): Promise<QueryOptions> {
  if (!HYPOPG_CALL.test(sql)) {
    return {};
  }
  const installed = await queryRows(sqlDriver, "SELECT 1 FROM pg_extension WHERE extname = 'hypopg'");
  return installed.length > 0 ? { cleanup: HYPOPG_RESET } : {};
}

/** Throws a UsageError with install instructions when HypoPG is not installed in the database. */
export async function requireHypopg(sqlDriver: SqlExecutor): Promise<void> {
  const status = await checkExtension(sqlDriver, 'hypopg', false);
  if (status.isInstalled) {
    return;
  }

  if (status.isAvailable) {
    throw new UsageError(
      'The **hypopg** extension is required to test hypothetical indexes, but it is not currently installed.\n\n' +
        "You can ask me to install 'hypopg' using the 'execute_sql' tool.\n\n" +
        "**Is it safe?** Installing 'hypopg' is generally safe and a standard practice for index testing. " +
        'It adds a virtual layer that simulates indexes without actually creating them in the database. ' +
        'It requires database privileges (often superuser) to install.\n\n' +
        '**What does it do?** It allows you to create virtual indexes and test how they would affect query performance ' +
        'without the overhead of actually creating the indexes.\n\n' +
        "**How to undo?** If you later decide to remove it, you can ask me to run 'DROP EXTENSION hypopg;'."
    );
  }

  const majorVersion = String(await getPostgresVersion(sqlDriver));
  throw new UsageError(
    'The **hypopg** extension is not available on this PostgreSQL server.\n\n' +
      'To install HypoPG:\n' +
      `1. For Debian/Ubuntu: \`sudo apt-get install postgresql-${majorVersion}-hypopg\`\n` +
      `2. For RHEL/CentOS: \`sudo yum install postgresql${majorVersion}-hypopg\`\n` +
      '3. For MacOS with Homebrew: `brew install hypopg`\n' +
      '4. For other systems, build from source: `git clone https://github.com/HypoPG/hypopg`\n\n' +
      'After installing the extension packages, connect to your database and run: `CREATE EXTENSION hypopg;`'
  );
}
