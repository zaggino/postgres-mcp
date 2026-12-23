import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import packageJson from '../package.json' with { type: 'json' };
import type { DatabaseRegistry } from './database-registry.ts';
import { errorMessage, UsageError } from './errors.ts';
import { toJson } from './json.ts';
import { log } from './log.ts';
import { RunningCalls } from './running-calls.ts';
import { serverInstructions } from './server-instructions.ts';
import { AccessMode } from './sql/driver-factory.ts';
import { isRefusal, QueryCancelledError } from './sql/sql-driver.ts';
import type { DatabaseTool } from './tools/define.ts';
import { analyzeQueryIndexesTool, analyzeWorkloadIndexesTool } from './tools/index-advisor.ts';
import { analyzeDbHealthTool, getTopQueriesTool } from './tools/monitoring.ts';
import { getObjectDetailsTool, listObjectsTool, listSchemasTool } from './tools/objects.ts';
import { formatError, formatTextResponse } from './tools/result.ts';
import { executeSqlTool, explainQueryTool } from './tools/sql.ts';

const SERVER_NAME = 'postgres-mcp';
const SERVER_VERSION = packageJson.version;

const databaseSchema = z.string().describe('Name of the database to run against (see list_databases)');

/** The tools that run against a named database, in the order clients list them. */
function databaseTools(accessMode: AccessMode): DatabaseTool[] {
  return [
    listSchemasTool,
    listObjectsTool,
    getObjectDetailsTool,
    explainQueryTool,
    analyzeWorkloadIndexesTool,
    analyzeQueryIndexesTool,
    analyzeDbHealthTool,
    getTopQueriesTool,
    executeSqlTool(accessMode),
  ];
}

/** Logs a tool's failure; a refused statement and a cancelled call are no failure of the server. */
function logToolFailure(errorLog: string, error: unknown): void {
  const expected = isRefusal(error) || error instanceof QueryCancelledError;
  log(expected ? 'WARNING' : 'ERROR', `${errorLog}: ${errorMessage(error)}`);
}

/** Build an MCP server with every tool registered against the registry's databases and access mode. */
export function createServer(registry: DatabaseRegistry): McpServer {
  const offersCancelQuery = registry.accessMode === AccessMode.UNRESTRICTED;
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: serverInstructions(registry, { offersCancelQuery }) }
  );

  // Per MCP session: createServer runs once per session.
  const calls = new RunningCalls();

  /**
   * Register a tool that runs against a named database: adds the required `database` argument, tracks the call for
   * cancel_query, and turns a failure into the tool's failure result (logged under `errorLog`, except a UsageError).
   * A tool annotated `readOnlyHint` gets a driver that runs every statement in a READ ONLY transaction in both access
   * modes.
   */
  const registerDatabaseTool = (tool: DatabaseTool): void => {
    const { name, description, annotations, errorLog, inputSchema } = tool.config;
    const readOnly = annotations.readOnlyHint === true;
    server.registerTool<z.ZodRawShape, z.ZodRawShape>(
      name,
      {
        description,
        annotations,
        inputSchema: { database: databaseSchema, ...inputSchema },
        outputSchema: tool.outputSchema,
      },
      async (args, { signal }) => {
        try {
          // The SDK has validated it; the parse only narrows its type to string.
          const database = databaseSchema.parse(args.database);
          return await calls.track(name, database, signal, (callSignal) =>
            registry.use(database, (sqlDriver) => tool.run(sqlDriver, args), { signal: callSignal, readOnly })
          );
        } catch (error) {
          if (!(error instanceof UsageError)) {
            logToolFailure(errorLog, error);
          }
          return tool.failure(error);
        }
      }
    );
  };

  for (const tool of databaseTools(registry.accessMode)) {
    registerDatabaseTool(tool);
  }

  server.registerTool(
    'list_databases',
    {
      description:
        'List the databases this server can query, grouped by source, with the state of each connection pool and any configuration errors; a bare name is a closed pool with no error.',
      inputSchema: {},
      annotations: { title: 'List Databases', readOnlyHint: true },
    },
    async (_args, { signal }) => {
      try {
        return formatTextResponse(toJson(await registry.list({ signal })));
      } catch (error) {
        logToolFailure('Error listing databases', error);
        return formatError(error);
      }
    }
  );

  if (offersCancelQuery) {
    server.registerTool(
      'cancel_query',
      {
        description:
          "List this session's running tool calls, or cancel one by call_id. Cancelling stops its statement in Postgres. Only reachable if the client can issue a call while another is running, or has given up on one.",
        inputSchema: {
          call_id: z.string().optional().describe('Id of the call to cancel, from the list returned without it'),
        },
        annotations: { title: 'Cancel Query', readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      ({ call_id }) => {
        if (call_id === undefined) {
          return formatTextResponse(toJson(calls.list()));
        }
        return calls.cancel(call_id)
          ? formatTextResponse(toJson({ cancelled: true, call_id }))
          : formatError(new Error(`No running call with call_id "${call_id}"`));
      }
    );
  }

  return server;
}
