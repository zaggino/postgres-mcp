import type { ColumnProfile } from './column-profile.ts';
import type { ParameterUse } from './parameter-uses.ts';

const PARAM_AT_START_PATTERN = /^\$\d+/u;

/** One `$n` with the profile of its column and the value the two give. */
export interface Occurrence {
  readonly parameter: ParameterUse;
  readonly profile: ColumnProfile | null;
  readonly value: string;
}

export type Replacement = (occurrence: Occurrence) => string;

/** Occurrences asked for under one number. */
export type Unit = readonly Occurrence[];

/** Units that may be copies of one expression. */
export type PossibleCopies = readonly Unit[];

/** The characters of `text` as Postgres counts them. */
export function codePoints(text: string): string[] {
  return text.match(/[^]/gu) ?? [];
}

/** A `$n` of the query and the text after it, up to the next one. */
interface Piece {
  readonly occurrence: Occurrence;
  readonly parameter: string;
  readonly rest: string;
}

/** The query cut at each `$n`. `ParamRef.location` counts UTF-8 bytes, so the text is cut as bytes. */
function cut(query: string, occurrences: readonly Occurrence[]): { readonly head: string; readonly pieces: Piece[] } {
  const bytes = Buffer.from(query);
  return {
    head: bytes.subarray(0, occurrences[0]?.parameter.location).toString(),
    pieces: occurrences.map((occurrence, index) => {
      const end = occurrences[index + 1]?.parameter.location;
      const text = bytes.subarray(occurrence.parameter.location, end).toString();
      const parameter = PARAM_AT_START_PATTERN.exec(text)?.[0] ?? '';
      return { occurrence, parameter, rest: text.slice(parameter.length) };
    }),
  };
}

/** The query with each `$n` written as `replacement` says, in the order of `occurrences`. */
export function splice(query: string, occurrences: readonly Occurrence[], replacement: Replacement): string {
  const { head, pieces } = cut(query, occurrences);
  return head + pieces.map(({ occurrence, rest }) => replacement(occurrence) + rest).join('');
}

/**
 * The byte offset in `query` of the place that is `fromEnd` code points before the end of the text `splice` returns. A
 * place where a replacement starts is its `$n`, and one further inside a replacement is none.
 */
export function offsetOf(
  query: string,
  occurrences: readonly Occurrence[],
  replacement: Replacement,
  fromEnd: number
): number | undefined {
  const characters = codePoints(splice(query, occurrences, replacement));
  if (fromEnd > characters.length) {
    return undefined;
  }
  /** Bytes between the place and the point in the spliced text the walk has reached. */
  let left = Buffer.byteLength(characters.slice(0, characters.length - fromEnd).join(''));
  const { head, pieces } = cut(query, occurrences);
  const headLength = Buffer.byteLength(head);
  if (left < headLength) {
    return left;
  }
  left -= headLength;
  for (const { occurrence, parameter, rest } of pieces) {
    const { location } = occurrence.parameter;
    if (left === 0) {
      return location;
    }
    left -= Buffer.byteLength(replacement(occurrence));
    if (left < 0) {
      return undefined;
    }
    const restLength = Buffer.byteLength(rest);
    if (left < restLength) {
      return location + parameter.length + left;
    }
    left -= restLength;
  }
  return Buffer.byteLength(query);
}
