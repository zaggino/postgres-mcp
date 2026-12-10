import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';

import { toJson } from '../json.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';

/** The arguments a tool body gets: its input schema's parsed output. */
export type ToolArgs<Shape extends z.ZodRawShape> = z.output<z.ZodObject<Shape>>;

interface ToolConfig<Shape extends z.ZodRawShape> {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  /** Prefix of the ERROR line logged for a failure that is not a UsageError. */
  errorLog: string;
  /** Without `database`, which every database tool gets on registration. */
  inputSchema: Shape;
}

/** A database tool as `createServer` registers it. */
export interface DatabaseTool extends ToolConfig<z.ZodRawShape> {
  outputSchema?: z.ZodRawShape;
  run: (sqlDriver: SqlExecutor, args: Record<string, unknown>) => Promise<CallToolResult>;
}

function toolArgs<Shape extends z.ZodRawShape>(args: Record<string, unknown>): ToolArgs<Shape> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the SDK has parsed the arguments against this inputSchema, but its callback type cannot follow a generic shape
  return args as ToolArgs<Shape>;
}

/** A tool whose result is text; its body may return an error result. */
export function defineDatabaseTool<Shape extends z.ZodRawShape>({
  body,
  ...config
}: ToolConfig<Shape> & {
  body: (sqlDriver: SqlExecutor, args: ToolArgs<Shape>) => Promise<CallToolResult>;
}): DatabaseTool {
  return { ...config, run: (sqlDriver, args) => body(sqlDriver, toolArgs<Shape>(args)) };
}

/**
 * A tool with an `outputSchema`. Its body returns the structured result, sent as `structuredContent` and as JSON text,
 * and reports every failure by throwing: the SDK refuses a result with neither `isError` nor valid `structuredContent`.
 */
export function defineStructuredDatabaseTool<Shape extends z.ZodRawShape, Output extends z.ZodRawShape>({
  body,
  outputSchema,
  ...config
}: ToolConfig<Shape> & {
  outputSchema: z.ZodObject<Output>;
  body: (sqlDriver: SqlExecutor, args: ToolArgs<Shape>) => Promise<z.output<z.ZodObject<Output>>>;
}): DatabaseTool {
  return {
    ...config,
    outputSchema: outputSchema.shape,
    async run(sqlDriver, args) {
      const result = await body(sqlDriver, toolArgs<Shape>(args));
      return { content: [{ type: 'text', text: toJson(result) }], structuredContent: result };
    },
  };
}
