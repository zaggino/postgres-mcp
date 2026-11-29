import { loadModule, parseSync, SqlError } from 'libpg-query';

import type { JsonObject } from '../json.ts';
import { isJsonObject } from '../json.ts';

/** A statement as returned in `ParseResult.stmts` (the pglast `RawStmt`). */
export type RawStmtJson = JsonObject;

export interface ParseTree {
  readonly stmts: readonly RawStmtJson[];
}

/** A node serialised as `{ NodeType: { ...fields } }`. */
export interface WrappedNode {
  readonly fields: JsonObject;
  readonly type: string;
}

/** The SQL text is not valid PostgreSQL grammar. */
export class SqlParseError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SqlParseError';
  }
}

// Node type names start with an uppercase letter (`SelectStmt`, `A_Const`);
// field names never do, which is what tells a wrapped node from a bare struct.
const NODE_TYPE_NAME = /^[A-Z]/u;

/** Returns the node when `value` is a `{ NodeType: {...} }` wrapper, else undefined. */
export function asWrappedNode(value: unknown): WrappedNode | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const keys = Object.keys(value);
  const [type] = keys;
  if (keys.length !== 1 || type === undefined || !NODE_TYPE_NAME.test(type)) {
    return undefined;
  }
  const fields = value[type];
  return isJsonObject(fields) ? { type, fields } : undefined;
}

/**
 * Fields that libpg-query serialises as a bare struct (no node-type wrapper
 * key) instead of a `{ NodeType: {...} }` node, by owning node type. pglast
 * exposes these as nodes, so the visitor and the restricted-mode validator
 * both need the struct's type.
 */
const STRUCT_FIELD_TYPES: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  [
    'SelectStmt',
    new Map([
      ['intoClause', 'IntoClause'],
      ['withClause', 'WithClause'],
      ['larg', 'SelectStmt'],
      ['rarg', 'SelectStmt'],
    ]),
  ],
  [
    'A_Const',
    new Map([
      ['ival', 'Integer'],
      ['fval', 'Float'],
      ['boolval', 'Boolean'],
      ['sval', 'String'],
      ['bsval', 'BitString'],
    ]),
  ],
  ['RangeVar', new Map([['alias', 'Alias']])],
  [
    'JoinExpr',
    new Map([
      ['join_using_alias', 'Alias'],
      ['alias', 'Alias'],
    ]),
  ],
  [
    'CommonTableExpr',
    new Map([
      ['search_clause', 'CTESearchClause'],
      ['cycle_clause', 'CTECycleClause'],
    ]),
  ],
  ['FuncCall', new Map([['over', 'WindowDef']])],
  ['TypeCast', new Map([['typeName', 'TypeName']])],
  ['RangeSubselect', new Map([['alias', 'Alias']])],
  ['RangeFunction', new Map([['alias', 'Alias']])],
  ['RangeTableFunc', new Map([['alias', 'Alias']])],
  ['RangeTableFuncCol', new Map([['typeName', 'TypeName']])],
  ['IndexStmt', new Map([['relation', 'RangeVar']])],
]);

/** The node type of the bare struct that field `field` of a `owner` node holds, if it holds one. */
export function structFieldType(owner: string, field: string): string | undefined {
  return STRUCT_FIELD_TYPES.get(owner)?.get(field);
}

/** What a field value of a parse tree is; see {@link classifyAstValue}. */
export type AstValue =
  | { readonly kind: 'scalar' }
  | { readonly kind: 'list'; readonly items: readonly unknown[] }
  | { readonly kind: 'empty' }
  | { readonly fields: JsonObject; readonly kind: 'node'; readonly type: string }
  | { readonly fields: JsonObject; readonly kind: 'struct' };

/**
 * Classifies a parse-tree value: a scalar, a list, a node (a `{ NodeType: {...} }`
 * wrapper, or a bare struct when `structType` names its type, from
 * {@link structFieldType}), an empty object (a NULL list item), or a non-empty
 * bare struct of unknown type. The visitor and the restricted-mode validator
 * both walk the tree through this one rule, each with its own policy for an
 * unknown struct.
 */
export function classifyAstValue(value: unknown, structType?: string): AstValue {
  if (Array.isArray(value)) {
    return { kind: 'list', items: value };
  }
  if (!isJsonObject(value)) {
    return { kind: 'scalar' };
  }
  const wrapped = asWrappedNode(value);
  if (wrapped) {
    return { kind: 'node', type: wrapped.type, fields: wrapped.fields };
  }
  if (structType !== undefined) {
    return { kind: 'node', type: structType, fields: value };
  }
  return Object.keys(value).length > 0 ? { kind: 'struct', fields: value } : { kind: 'empty' };
}

const UNKNOWN_NODE_TYPE = '';

/**
 * Appends the nodes of a field value: the node it is, or the nodes of a list.
 * A bare struct of unknown type becomes an untyped node only when `untyped` is
 * set (a struct held directly by a field, which pglast exposes as a node); one
 * inside a list is skipped.
 */
function collectNodes(value: unknown, structType: string | undefined, out: AstNode[], untyped: boolean): void {
  const classified = classifyAstValue(value, structType);
  if (classified.kind === 'list') {
    for (const item of classified.items) {
      collectNodes(item, undefined, out, false);
    }
  } else if (classified.kind === 'node') {
    out.push(new AstNode(classified.type, classified.fields));
  } else if (classified.kind === 'struct' && untyped) {
    out.push(new AstNode(UNKNOWN_NODE_TYPE, classified.fields));
  }
}

/**
 * A parse-tree node: a `{ NodeType: {...} }` wrapper, or a bare struct whose
 * type is known from its owning field ({@link structFieldType}), as pglast exposes
 * both. Accessors return `undefined` for omitted (false/empty/zero) fields.
 */
export class AstNode {
  readonly fields: JsonObject;
  readonly type: string;

  constructor(type: string, fields: JsonObject) {
    this.type = type;
    this.fields = fields;
  }

  static from(value: unknown): AstNode | undefined {
    const wrapped = asWrappedNode(value);
    return wrapped ? new AstNode(wrapped.type, wrapped.fields) : undefined;
  }

  is(type: string): boolean {
    return this.type === type;
  }

  string(name: string): string | undefined {
    const value = this.fields[name];
    return typeof value === 'string' ? value : undefined;
  }

  number(name: string): number | undefined {
    const value = this.fields[name];
    return typeof value === 'number' ? value : undefined;
  }

  /** A single child node (wrapped, or a bare struct of a known type). */
  node(name: string): AstNode | undefined {
    const out: AstNode[] = [];
    const value = this.fields[name];
    if (!Array.isArray(value)) {
      collectNodes(value, structFieldType(this.type, name), out, false);
    }
    return out[0];
  }

  /** The nodes of a list field; empty when the field is absent. */
  nodes(name: string): AstNode[] {
    const out: AstNode[] = [];
    const value = this.fields[name];
    if (Array.isArray(value)) {
      collectNodes(value, undefined, out, false);
    }
    return out;
  }

  /** A field that is either one node or a list of nodes (e.g. `A_Expr.rexpr`); empty list is undefined. */
  operand(name: string): AstNode | AstNode[] | undefined {
    if (Array.isArray(this.fields[name])) {
      const list = this.nodes(name);
      return list.length > 0 ? list : undefined;
    }
    return this.node(name);
  }

  /** Child nodes in field (slot) order, lists flattened. */
  children(): AstNode[] {
    const out: AstNode[] = [];
    for (const [name, value] of Object.entries(this.fields)) {
      // pglast exposes every bare struct held by a field as a node, listed or
      // not; an unlisted one is an untyped node that dispatches no visit method.
      collectNodes(value, structFieldType(this.type, name), out, true);
    }
    return out;
  }
}

export type VisitRoot = AstNode | readonly AstNode[] | undefined;

/**
 * Mimics `pglast.visitors.Visitor`. Calling `visit` walks the tree
 * breadth-first from the root(s) (a FIFO queue; children are enqueued in field
 * order after a node's visit method returns). A node of type `T` is dispatched
 * to `visit<T>(ancestors, node)` with underscores removed from `T`
 * (`RangeVar` -> `visitRangeVar`, `A_Expr` -> `visitAExpr`) when the subclass
 * defines it. Visit methods return nothing, so descent always continues, and
 * may call `visit` again on a child; each call has its own queue, so nodes
 * reached that way are visited again by the outer walk (as in pglast).
 */
export class Visitor {
  visit(root: VisitRoot): void {
    const roots = root instanceof AstNode ? [root] : (root ?? []);
    const queue = roots.map((node) => ({
      node,
      ancestors: [] as readonly AstNode[],
    }));
    // for-of over an array also visits elements appended during iteration.
    for (const { node, ancestors } of queue) {
      const method: unknown =
        node.type === UNKNOWN_NODE_TYPE ? undefined : Reflect.get(this, `visit${node.type.replaceAll('_', '')}`);
      if (typeof method === 'function') {
        Reflect.apply(method, this, [ancestors, node]);
      }
      const childAncestors = [...ancestors, node];
      for (const child of node.children()) {
        queue.push({ node: child, ancestors: childAncestors });
      }
    }
  }
}

let loading: Promise<void> | undefined;

/** Loads the WASM module once; required before {@link parseSqlSync}. */
export function loadParser(): Promise<void> {
  loading ??= loadModule().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

function toParseTree(result: unknown): ParseTree {
  if (!isJsonObject(result)) {
    throw new Error('Unexpected parser output');
  }
  const { stmts } = result;
  if (stmts === undefined) {
    return { stmts: [] };
  }
  if (!Array.isArray(stmts)) {
    throw new Error('Unexpected parser output');
  }
  const checked: RawStmtJson[] = [];
  for (const stmt of stmts) {
    if (!isJsonObject(stmt)) {
      throw new Error('Unexpected parser output');
    }
    checked.push(stmt);
  }
  return { stmts: checked };
}

/** Synchronous parse; the module must already be loaded via {@link loadParser}. */
export function parseSqlSync(sql: string): ParseTree {
  // The parser rejects an empty string; an empty script has no statements.
  if (sql === '') {
    return { stmts: [] };
  }
  try {
    return toParseTree(parseSync(sql));
  } catch (error) {
    if (error instanceof SqlError) {
      throw new SqlParseError(error.message, { cause: error });
    }
    throw error;
  }
}

export async function parseSql(sql: string): Promise<ParseTree> {
  await loadParser();
  return parseSqlSync(sql);
}
