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
