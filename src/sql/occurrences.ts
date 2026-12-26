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

/** The characters of `text` as Postgres counts them. */
export function codePoints(text: string): string[] {
  return text.match(/[^]/gu) ?? [];
}

/** The query with each `$n` written as `replacement` says, in the order of `occurrences`. */
export function splice(query: string, occurrences: readonly Occurrence[], replacement: Replacement): string {
  // `ParamRef.location` counts UTF-8 bytes, so the text is cut as bytes.
  const bytes = Buffer.from(query);
  let text = bytes.subarray(0, occurrences[0]?.parameter.location).toString();
  for (const [index, occurrence] of occurrences.entries()) {
    const end = occurrences[index + 1]?.parameter.location;
    const piece = bytes.subarray(occurrence.parameter.location, end).toString();
    const value = replacement(occurrence);
    // A function, since `$` in a replacement string is special and a value may contain it.
    text += piece.replace(PARAM_AT_START_PATTERN, () => value);
  }
  return text;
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
  const bytes = Buffer.from(query);
  let left = fromEnd;
  let end = bytes.length;
  const within = (text: string): number => end - Buffer.byteLength(codePoints(text).slice(-left).join(''));
  for (const occurrence of occurrences.toReversed()) {
    const { location } = occurrence.parameter;
    const kept = bytes.subarray(location, end).toString().replace(PARAM_AT_START_PATTERN, '');
    const { length } = codePoints(kept);
    if (left <= length) {
      return within(kept);
    }
    left -= length + codePoints(replacement(occurrence)).length;
    if (left <= 0) {
      return left === 0 ? location : undefined;
    }
    end = location;
  }
  const head = bytes.subarray(0, end).toString();
  return left <= codePoints(head).length ? within(head) : undefined;
}
