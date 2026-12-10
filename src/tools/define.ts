import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';

import { toJson } from '../json.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { formatError } from './result.ts';

/** The arguments a tool body gets: its input schema's parsed output. */
export type ToolArgs<Shape extends z.ZodRawShape> = z.output<z.ZodObject<Shape>>;

interface ToolConfig<Shape extends z.ZodRawShape> {
  readonly name: string;
  readonly description: string;
  readonly annotations: ToolAnnotations;
  /** Prefix of the ERROR line logged for a failure that is not a UsageError. */
  readonly errorLog: string;
  /** Without `database`, which every database tool gets on registration. */
  readonly inputSchema: Shape;
}

type Run = (sqlDriver: SqlExecutor, args: Record<string, unknown>) => Promise<CallToolResult>;

function toolArgs<Shape extends z.ZodRawShape>(args: Record<string, unknown>): ToolArgs<Shape> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the SDK has parsed the arguments against this inputSchema, but its callback type cannot follow a generic shape
  return args as ToolArgs<Shape>;
}

/**
 * A database tool as `createServer` registers it. Only `text` and `structured` build one (the private fields keep an
 * object literal from passing as one), so a tool with an `outputSchema` always answers with `structuredContent` and
 * flags every failure.
 */
export class DatabaseTool {
  readonly config: ToolConfig<z.ZodRawShape>;
  readonly outputSchema: z.ZodRawShape | undefined;
  readonly #run: Run;
  readonly #failure: (error: unknown) => CallToolResult;

  private constructor(
    config: ToolConfig<z.ZodRawShape>,
    outputSchema: z.ZodRawShape | undefined,
    run: Run,
    failure: (error: unknown) => CallToolResult
  ) {
    this.config = config;
    this.outputSchema = outputSchema;
    this.#run = run;
    this.#failure = failure;
  }

  run(sqlDriver: SqlExecutor, args: Record<string, unknown>): Promise<CallToolResult> {
    return this.#run(sqlDriver, args);
  }

  /** The result for a failure of `run` or of the call around it. */
  failure(error: unknown): CallToolResult {
    return this.#failure(error);
  }

  /** A tool whose result is text; its body may return an error result. */
  static text<Shape extends z.ZodRawShape>({
    body,
    ...config
  }: ToolConfig<Shape> & {
    body: (sqlDriver: SqlExecutor, args: ToolArgs<Shape>) => Promise<CallToolResult>;
  }): DatabaseTool {
    return new DatabaseTool(
      config,
      undefined,
      (sqlDriver, args) => body(sqlDriver, toolArgs<Shape>(args)),
      formatError
    );
  }

  /**
   * A tool with an `outputSchema`. Its body returns the structured result, sent as `structuredContent` and as JSON
   * text, and reports a failure by throwing. Every failure sets `isError`, statement rejections included: the SDK
   * refuses a result with neither `isError` nor valid `structuredContent`.
   */
  static structured<Shape extends z.ZodRawShape, Output extends z.ZodRawShape>({
    body,
    outputSchema,
    ...config
  }: ToolConfig<Shape> & {
    outputSchema: z.ZodObject<Output>;
    body: (sqlDriver: SqlExecutor, args: ToolArgs<Shape>) => Promise<z.output<z.ZodObject<Output>>>;
  }): DatabaseTool {
    return new DatabaseTool(
      config,
      outputSchema.shape,
      async (sqlDriver, args) => {
        const result = await body(sqlDriver, toolArgs<Shape>(args));
        return { content: [{ type: 'text', text: toJson(result) }], structuredContent: result };
      },
      (error) => ({ ...formatError(error), isError: true })
    );
  }
}
