/** Artifacts for the Database Tuning Advisor. */

import { structuredPatch } from 'diff';

import type { JsonObject } from './json.ts';
import { isJsonObject } from './json.ts';

const MAX_FILTER_LENGTH = 100;

/** Simple error result class; `cause` keeps the error it was built from. */
export class ErrorResult {
  readonly value: string;
  readonly cause: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    this.value = message;
    this.cause = options?.cause;
  }

  toText(): string {
    return this.value;
  }
}

function requireField(node: JsonObject, key: string): unknown {
  if (!(key in node)) {
    throw new Error(`Missing '${key}'`);
  }
  return node[key];
}

function requireNumber(node: JsonObject, key: string): number {
  const value = requireField(node, key);
  if (typeof value !== 'number') {
    throw new TypeError(`Expected a number for '${key}'`);
  }
  return value;
}

function optionalNumber(node: JsonObject, key: string): number | null {
  const value = requireField(node, key);
  return typeof value === 'number' ? value : null;
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export class PlanNode {
  nodeType: string;
  totalCost: number;
  startupCost: number;
  planRows: number;
  planWidth: number;

  // Actual metrics from ANALYZE
  actualTotalTime: number | null = null;
  actualStartupTime: number | null = null;
  actualRows: number | null = null;
  actualLoops: number | null = null;

  // Buffer info
  sharedHitBlocks: number | null = null;
  sharedReadBlocks: number | null = null;
  sharedWrittenBlocks: number | null = null;

  // Other common fields
  relationName: string | null = null;
  indexName: string | null = null;
  filter: string | null = null;
  children: PlanNode[] = [];

  constructor(nodeType: string, totalCost: number, startupCost: number, planRows: number, planWidth: number) {
    this.nodeType = nodeType;
    this.totalCost = totalCost;
    this.startupCost = startupCost;
    this.planRows = planRows;
    this.planWidth = planWidth;
  }

  static fromJsonData(jsonNode: unknown): PlanNode {
    if (!isJsonObject(jsonNode)) {
      throw new TypeError('Plan node must be an object');
    }

    const nodeType = requireField(jsonNode, 'Node Type');
    if (typeof nodeType !== 'string') {
      throw new TypeError("Expected a string for 'Node Type'");
    }
    const node = new PlanNode(
      nodeType,
      requireNumber(jsonNode, 'Total Cost'),
      requireNumber(jsonNode, 'Startup Cost'),
      requireNumber(jsonNode, 'Plan Rows'),
      requireNumber(jsonNode, 'Plan Width')
    );

    // Optional ANALYZE fields
    if ('Actual Total Time' in jsonNode) {
      node.actualTotalTime = optionalNumber(jsonNode, 'Actual Total Time');
      node.actualStartupTime = optionalNumber(jsonNode, 'Actual Startup Time');
      node.actualRows = optionalNumber(jsonNode, 'Actual Rows');
      node.actualLoops = optionalNumber(jsonNode, 'Actual Loops');
    }

    // Optional BUFFERS fields
    if ('Shared Hit Blocks' in jsonNode) {
      node.sharedHitBlocks = optionalNumber(jsonNode, 'Shared Hit Blocks');
      node.sharedReadBlocks = optionalNumber(jsonNode, 'Shared Read Blocks');
      node.sharedWrittenBlocks = optionalNumber(jsonNode, 'Shared Written Blocks');
    }

    // Common optional fields
    if ('Relation Name' in jsonNode) {
      node.relationName = optionalString(jsonNode['Relation Name']);
    }
    if ('Index Name' in jsonNode) {
      node.indexName = optionalString(jsonNode['Index Name']);
    }
    if ('Filter' in jsonNode) {
      node.filter = optionalString(jsonNode.Filter);
    }

    // Recursively process child plans
    if ('Plans' in jsonNode) {
      const plans = jsonNode.Plans;
      if (!Array.isArray(plans)) {
        throw new TypeError("'Plans' must be a list");
      }
      node.children = plans.map((child: unknown) => PlanNode.fromJsonData(child));
    }

    return node;
  }
}

/** The ` on <table> using <index>` part of a node's line, for the parts the node has. */
function nodeTarget(node: PlanNode): string {
  const on = node.relationName ? ` on ${node.relationName}` : '';
  const using = node.indexName ? ` using ${node.indexName}` : '';
  return on + using;
}

/** The plan tree as indented text. */
export function formatPlanNode(node: PlanNode, level = 0): string {
  const indent = '  '.repeat(level);
  let output = `${indent}→ ${node.nodeType} (Cost: ${node.startupCost.toFixed(2)}..${node.totalCost.toFixed(2)})${nodeTarget(node)}`;

  // Add rows information
  output += ` [Rows: ${node.planRows}]`;

  // Add actual metrics if available in a compact form
  if (node.actualTotalTime !== null) {
    output += ` [Actual: ${node.actualStartupTime?.toFixed(2)}..${node.actualTotalTime.toFixed(2)} ms, Rows: ${node.actualRows}, Loops: ${node.actualLoops}]`;
  }

  // Add filter if present
  if (node.filter) {
    // Truncate long filters for readability (by code point)
    // oxlint-disable-next-line typescript/no-misused-spread -- truncation is by code point on purpose
    const chars = [...node.filter];
    const filterText =
      chars.length > MAX_FILTER_LENGTH ? `${chars.slice(0, MAX_FILTER_LENGTH - 3).join('')}...` : node.filter;
    output += `\n${indent}  Filter: ${filterText}`;
  }

  // Add buffer information if available in a compact form
  if (node.sharedHitBlocks !== null) {
    output += `\n${indent}  Buffers - hit: ${node.sharedHitBlocks}, read: ${node.sharedReadBlocks}, written: ${node.sharedWrittenBlocks}`;
  }

  // Recursively format children
  for (const child of node.children) {
    output += `\n${formatPlanNode(child, level + 1)}`;
  }

  return output;
}

function extractNodeTypes(node: PlanNode, level = 0, result: string[] = []): string[] {
  const indent = '  '.repeat(level);
  result.push(`${indent}→ ${node.nodeType}${nodeTarget(node)}`);
  for (const child of node.children) {
    extractNodeTypes(child, level + 1, result);
  }
  return result;
}

const SEQ_SCAN_TYPES: ReadonlySet<string> = new Set(['Seq Scan']);
// A Bitmap Index Scan is not counted: it feeds a Bitmap Heap Scan and is not an index scan of the table.
const INDEX_SCAN_TYPES: ReadonlySet<string> = new Set(['Index Scan', 'Index Only Scan']);

function countNodes(node: PlanNode, nodeTypes: ReadonlySet<string>): number {
  let count = nodeTypes.has(node.nodeType) ? 1 : 0;
  for (const child of node.children) {
    count += countNodes(child, nodeTypes);
  }
  return count;
}

/** Format a range the way Python's difflib does for unified diffs. */
function formatRange(start: number, length: number): string {
  if (length === 1) {
    return String(start);
  }
  return `${length === 0 ? start - 1 : start},${length}`;
}

/** Equivalent of `difflib.unified_diff(a, b, n=1, lineterm="")`. */
function unifiedDiff(before: readonly string[], after: readonly string[]): string[] {
  const joinLines = (items: readonly string[]): string =>
    items
      .map(
        (line) => `${line}
`
      )
      .join('');
  const patch = structuredPatch('', '', joinLines(before), joinLines(after), '', '', {
    context: 1,
  });
  if (patch.hunks.length === 0) {
    return [];
  }
  const lines = ['--- ', '+++ '];
  for (const hunk of patch.hunks) {
    lines.push(
      `@@ -${formatRange(hunk.oldStart, hunk.oldLines)} +${formatRange(hunk.newStart, hunk.newLines)} @@`,
      ...hunk.lines
    );
  }
  return lines;
}

/** A textual diff between two plan trees. */
export function diffPlanTrees(beforeTree: PlanNode, afterTree: PlanNode): string {
  const diffLines: string[] = [
    'PLAN CHANGES:',
    '------------',
    `Cost: ${beforeTree.totalCost.toFixed(2)} → ${afterTree.totalCost.toFixed(2)}`,
    '',
    'Operation Changes:',
  ];

  const structureDiff = unifiedDiff(extractNodeTypes(beforeTree), extractNodeTypes(afterTree));
  if (structureDiff.length > 0) {
    diffLines.push(...structureDiff);
  } else {
    diffLines.push('No structural changes detected');
  }

  diffLines.push('', 'Major Changes:');

  if (beforeTree.nodeType !== afterTree.nodeType) {
    diffLines.push(`- Root operation changed: ${beforeTree.nodeType} → ${afterTree.nodeType}`);
  }

  // Compare scan methods used
  const beforeScans = countNodes(beforeTree, SEQ_SCAN_TYPES);
  const afterScans = countNodes(afterTree, SEQ_SCAN_TYPES);
  if (beforeScans > afterScans) {
    diffLines.push(`- ${beforeScans - afterScans} sequential scans replaced with more efficient access methods`);
  }

  // Look for new index scans
  const beforeIdxScans = countNodes(beforeTree, INDEX_SCAN_TYPES);
  const afterIdxScans = countNodes(afterTree, INDEX_SCAN_TYPES);
  if (afterIdxScans > beforeIdxScans) {
    diffLines.push(`- ${afterIdxScans - beforeIdxScans} new index scans used`);
  }

  return diffLines.join('\n');
}

export class ExplainPlanArtifact {
  planTree: PlanNode;
  planningTime: number | null;
  executionTime: number | null;

  constructor(planTree: PlanNode, planningTime: number | null = null, executionTime: number | null = null) {
    this.planTree = planTree;
    this.planningTime = planningTime;
    this.executionTime = executionTime;
  }

  /** A string representation of the execution plan with timing information. */
  toText(): string {
    const result: string[] = [];

    // Add timing information if available
    if (this.planningTime !== null) {
      result.push(`Planning Time: ${this.planningTime.toFixed(3)} ms`);
    }
    if (this.executionTime !== null) {
      result.push(`Execution Time: ${this.executionTime.toFixed(3)} ms`);
    }

    // Add plan tree representation
    result.push(formatPlanNode(this.planTree));

    return result.join('\n');
  }

  static fromJsonData(planData: unknown): ExplainPlanArtifact {
    if (!(isJsonObject(planData) && 'Plan' in planData)) {
      throw new Error("Missing 'Plan' field in explain plan data");
    }

    // Create plan tree from the "Plan" field
    const planTree = PlanNode.fromJsonData(planData.Plan);

    // Extract optional timing information
    const planningTime = planData['Planning Time'];
    const executionTime = planData['Execution Time'];

    return new ExplainPlanArtifact(
      planTree,
      typeof planningTime === 'number' ? planningTime : null,
      typeof executionTime === 'number' ? executionTime : null
    );
  }
}

/** The plan of a query without and with hypothetical indexes. */
export class HypotheticalPlanComparison {
  readonly current: ExplainPlanArtifact;
  readonly hypothetical: ExplainPlanArtifact;

  constructor(current: ExplainPlanArtifact, hypothetical: ExplainPlanArtifact) {
    this.current = current;
    this.hypothetical = hypothetical;
  }

  toText(): string {
    return [
      'Current plan:',
      this.current.toText(),
      '',
      'Plan with hypothetical indexes:',
      this.hypothetical.toText(),
      '',
      diffPlanTrees(this.current.planTree, this.hypothetical.planTree),
    ].join('\n');
  }
}

/** Which part of a statement a rule replaced: the statement itself, a write in its WITH clause, or both. */
export type ReplacedPart = 'statement' | 'with' | 'both';

const STATEMENT_REPLACED =
  'A rule replaces this statement with another one, which Postgres runs instead. This is the plan of that other statement.';
const WITH_REPLACED =
  'A rule replaces a statement in the WITH clause with another one, which Postgres runs instead. That part of this plan is of the other statement.';

const REPLACED_NOTES: Readonly<Record<ReplacedPart, readonly string[]>> = {
  statement: [STATEMENT_REPLACED],
  with: [WITH_REPLACED],
  both: [STATEMENT_REPLACED, WITH_REPLACED],
};

/**
 * The plans of a statement that rules changed: either one for each of the several statements they rewrite it to, or the
 * one plan in which they replaced a part. A string is the name of a statement that has no plan, such as "Notify".
 */
export class RewrittenPlans<T extends ExplainPlanArtifact | HypotheticalPlanComparison> {
  readonly statements: readonly (T | string)[];

  /** Set when there is one plan and a rule replaced a part of the statement it was asked for. */
  readonly replaced: ReplacedPart | undefined;

  private constructor(statements: readonly (T | string)[], replaced: ReplacedPart | undefined) {
    this.statements = statements;
    this.replaced = replaced;
  }

  static several<T extends ExplainPlanArtifact | HypotheticalPlanComparison>(
    statements: readonly (T | string)[]
  ): RewrittenPlans<T> {
    return new RewrittenPlans(statements, undefined);
  }

  static replacedBy<T extends ExplainPlanArtifact | HypotheticalPlanComparison>(
    plan: T,
    replaced: ReplacedPart
  ): RewrittenPlans<T> {
    return new RewrittenPlans([plan], replaced);
  }

  /** The same rewrite with other contents for its statements. */
  withStatements<U extends ExplainPlanArtifact | HypotheticalPlanComparison>(
    statements: readonly (U | string)[]
  ): RewrittenPlans<U> {
    return new RewrittenPlans(statements, this.replaced);
  }

  toText(): string {
    const total = this.statements.length;
    const texts = this.statements.map((statement) =>
      typeof statement === 'string' ? `${statement} (no plan)` : statement.toText()
    );
    if (this.replaced !== undefined) {
      return [...REPLACED_NOTES[this.replaced], ...texts].join('\n\n');
    }
    return [
      `A rule rewrites this statement to ${total} statements. EXPLAIN does not say which one, if any, is the original.`,
      ...texts.map((text, index) => `Plan ${index + 1} of ${total}:\n${text}`),
    ].join('\n\n');
  }
}
