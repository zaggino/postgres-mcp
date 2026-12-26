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
  const characters = codePoints(splice(query, occurrences, replacement));
  if (fromEnd > characters.length) {
    return undefined;
  }
  const place = Buffer.byteLength(characters.slice(0, characters.length - fromEnd).join(''));
  const bytes = Buffer.from(query);
  // How many bytes longer the spliced text is than the query, up to the place.
  let shift = 0;
  for (const [index, occurrence] of occurrences.entries()) {
    const { location } = occurrence.parameter;
    const start = location + shift;
    if (place < start) {
      break;
    }
    if (place === start) {
      return location;
    }
    const written = Buffer.byteLength(replacement(occurrence));
    if (place < start + written) {
      return undefined;
    }
    const piece = bytes.subarray(location, occurrences[index + 1]?.parameter.location).toString();
    shift += written - (PARAM_AT_START_PATTERN.exec(piece)?.[0].length ?? 0);
  }
  return place - shift;
}
