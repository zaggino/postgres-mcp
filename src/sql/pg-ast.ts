import { loadModule, parseSync, scanSync, SqlError } from 'libpg-query';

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
 * both need the struct's type. An entry also decides what restricted mode
 * accepts: the validator rejects a bare struct with no entry, and checks one
 * with an entry against the node allowlist as the listed type.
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
  // The table of ANALYZE t, checked as a RangeVar like any table in FROM.
  ['VacuumRelation', new Map([['relation', 'RangeVar']])],
  // For the visitor (`extractIndexInfo` reads `node('relation')`). It grants
  // nothing in restricted mode: IndexStmt is not on the node allowlist, so the
  // validator rejects it before reaching its fields.
  ['IndexStmt', new Map([['relation', 'RangeVar']])],
  // For the column collector, which scopes the CTEs of a WITH on a data-modifying statement. They grant nothing in
  // restricted mode: none of these statements is on the node allowlist. Allowlisting one means revisiting its entry.
  ['InsertStmt', new Map([['withClause', 'WithClause']])],
  ['UpdateStmt', new Map([['withClause', 'WithClause']])],
  ['DeleteStmt', new Map([['withClause', 'WithClause']])],
  ['MergeStmt', new Map([['withClause', 'WithClause']])],
]);

/**
 * What a parse-tree value is: a scalar, a list of classified items, a node (a
 * `{ NodeType: {...} }` wrapper, or a bare struct whose type its owning field
 * gives), an empty object (a NULL list item), or a non-empty bare struct of
 * unknown type.
 */
export type AstValue =
  | { readonly kind: 'scalar' }
  | { readonly items: readonly AstValue[]; readonly kind: 'list' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'node'; readonly node: AstNode }
  | { readonly fields: JsonObject; readonly kind: 'struct' };

function classify(value: unknown, structType: string | undefined): AstValue {
  if (Array.isArray(value)) {
    // No field owns a list item, so a bare struct in a list is never typed.
    return { kind: 'list', items: value.map((item) => classify(item, undefined)) };
  }
  if (!isJsonObject(value)) {
    return { kind: 'scalar' };
  }
  const wrapped = AstNode.from(value);
  if (wrapped) {
    return { kind: 'node', node: wrapped };
  }
  if (structType !== undefined) {
    return { kind: 'node', node: new AstNode(structType, value) };
  }
  return Object.keys(value).length > 0 ? { kind: 'struct', fields: value } : { kind: 'empty' };
}

/**
 * Classifies the value of field `name` of an `owner` node, typing a bare struct
 * from STRUCT_FIELD_TYPES. The visitor (AstNode) and the restricted-mode
 * validator both walk the tree through this, each with its own policy for a
 * bare struct of unknown type.
 */
export function classifyField(owner: string, name: string, value: unknown): AstValue {
  return classify(value, STRUCT_FIELD_TYPES.get(owner)?.get(name));
}

/** Classifies a value that is a tree root rather than a field of a node: a bare struct in it is never typed. */
export function classifyValue(value: unknown): AstValue {
  return classify(value, undefined);
}

const UNKNOWN_NODE_TYPE = '';

/** The nodes of a list's items, nested lists flattened; a bare struct of unknown type is skipped. */
function listNodes(items: readonly AstValue[]): AstNode[] {
  return items.flatMap((item) => {
    if (item.kind === 'list') {
      return listNodes(item.items);
    }
    return item.kind === 'node' ? [item.node] : [];
  });
}

/**
 * A parse-tree node: a `{ NodeType: {...} }` wrapper, or a bare struct whose
 * type is known from its owning field ({@link classifyField}), as pglast exposes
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
    const classified = this.classified(name);
    return classified.kind === 'node' ? classified.node : undefined;
  }

  /** The nodes of a list field; empty when the field is absent. */
  nodes(name: string): AstNode[] {
    const classified = this.classified(name);
    return classified.kind === 'list' ? listNodes(classified.items) : [];
  }

  /** The `sval`s of the String nodes of a list field. */
  strings(name: string): string[] {
    return this.nodes(name)
      .filter((item) => item.is('String'))
      .map((item) => item.string('sval') ?? '');
  }

  /** A field that is either one node or a list of nodes (e.g. `A_Expr.rexpr`); empty list is undefined. */
  operand(name: string): AstNode | AstNode[] | undefined {
    const classified = this.classified(name);
    if (classified.kind === 'list') {
      const list = listNodes(classified.items);
      return list.length > 0 ? list : undefined;
    }
    return classified.kind === 'node' ? classified.node : undefined;
  }

  private classified(name: string): AstValue {
    return classifyField(this.type, name, this.fields[name]);
  }

  /** Child nodes in field (slot) order, lists flattened. */
  children(): AstNode[] {
    const out: AstNode[] = [];
    for (const [name, value] of Object.entries(this.fields)) {
      const classified = classifyField(this.type, name, value);
      if (classified.kind === 'list') {
        out.push(...listNodes(classified.items));
      } else if (classified.kind === 'node') {
        out.push(classified.node);
      } else if (classified.kind === 'struct') {
        // pglast exposes every bare struct held by a field as a node, listed or
        // not; an unlisted one is an untyped node that dispatches no visit method.
        out.push(new AstNode(UNKNOWN_NODE_TYPE, classified.fields));
      }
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
/**
 * The keyword category the grammar gives `word` (`RESERVED_KEYWORD`, `UNRESERVED_KEYWORD` and so on), or
 * `NO_KEYWORD` when it is not a single keyword. The parser must be loaded (`loadParser`).
 */
export function keywordCategory(word: string): string {
  const { tokens } = scanSync(word);
  const [token] = tokens;
  return tokens.length === 1 && token ? token.keywordName : 'NO_KEYWORD';
}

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
