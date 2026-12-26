import type { Occurrence, PossibleCopies, Replacement } from './occurrences.ts';
import type { Attempts } from './type-inference.ts';

const INTERVAL = "'1 day'::interval";

/** What a stand-in writes for an addend: its value, or a text. */
type Written = 'value' | 'NULL' | typeof INTERVAL;

/** What one addend is written as, in the order tried. */
const ADDEND_CHOICES: readonly Written[] = ['NULL', 'value', INTERVAL];

/** An operand of `+`, `-` or a RANGE offset, beside which a NULL can leave the operator ambiguous. */
function isAddend({ parameter: { use } }: Occurrence): boolean {
  return use === 'shift' || use === 'pairedShift' || use === 'distance';
}

function write({ value }: Occurrence, written: Written): string {
  return written === 'value' ? value : written;
}

/** Writes an addend beside another parameter as `paired`, any other addend as `other` and the rest as NULL. */
function standInWriting([paired, other]: readonly [Written, Written]): Replacement {
  return (occurrence) => {
    if (!isAddend(occurrence)) {
      return 'NULL';
    }
    return write(occurrence, occurrence.parameter.use === 'pairedShift' ? paired : other);
  };
}

/**
 * A stand-in chosen for each addend, for a query that no stand-in suits as a whole. Each refusal that Postgres places at
 * an addend moves that addend and its possible copies to their next choice. `fromEnd` places the refusal of the statement
 * with every choice the first one.
 */
async function chooseStandIn(
  attempts: Attempts,
  groups: readonly PossibleCopies[],
  fromEnd: number | undefined
): Promise<Replacement | undefined> {
  const addends = new Map<number, Occurrence>();
  const copies = new Map<Occurrence, readonly Occurrence[]>();
  for (const group of groups) {
    const together = group.flat();
    for (const occurrence of together) {
      copies.set(occurrence, together);
      const { refusalLocation } = occurrence.parameter;
      if (refusalLocation !== undefined) {
        addends.set(refusalLocation, occurrence);
      }
    }
  }
  const chosen = new Map<Occurrence, number>();
  const standIn: Replacement = (occurrence) => {
    if (!isAddend(occurrence)) {
      return 'NULL';
    }
    const choice = occurrence.parameter.use === 'pairedShift' ? 'value' : ADDEND_CHOICES[chosen.get(occurrence) ?? 0];
    return write(occurrence, choice ?? 'NULL');
  };

  let place = fromEnd;
  while (place !== undefined) {
    const offset = attempts.offsetOf(standIn, place);
    const addend = offset === undefined ? undefined : addends.get(offset);
    const next = addend === undefined ? 0 : (chosen.get(addend) ?? 0) + 1;
    if (addend === undefined || next === ADDEND_CHOICES.length) {
      return undefined;
    }
    // A copy written differently from the others gets the statement refused.
    for (const copy of copies.get(addend) ?? [addend]) {
      chosen.set(copy, next);
    }
    const answer = await attempts.ask([], standIn);
    if (answer.accepted) {
      return standIn;
    }
    place = answer.refusedAt;
  }
  return undefined;
}

/** A way to write the unasked occurrences, those of `groups`, with which Postgres accepts the statement. */
export async function findStandIn(
  attempts: Attempts,
  groups: readonly PossibleCopies[]
): Promise<Replacement | undefined> {
  const unasked = groups.flat().flat();
  // A NULL leaves a pair of parameters ambiguous, so a pair keeps its values while another addend of the query may take
  // no number. With a pair, NULL everywhere is never accepted.
  const written: (readonly [Written, Written])[] = unasked.some(({ parameter }) => parameter.use === 'pairedShift')
    ? [
        ['value', 'NULL'],
        ['value', INTERVAL],
      ]
    : [['NULL', 'NULL']];
  if (unasked.some(isAddend)) {
    // A NULL leaves `date + NULL` ambiguous and a guessed number cannot be added to an interval.
    written.push(['value', 'value'], [INTERVAL, INTERVAL]);
  }
  // These go before the choice per addend: they work when Postgres places no refusal, and they take at most four
  // attempts, while the choice takes one for each addend it moves.
  // The first of them writes what `chooseStandIn` starts from, so its refusal is not asked for again.
  let first: number | undefined;
  for (const [index, standIn] of written.map(standInWriting).entries()) {
    const answer = await attempts.ask([], standIn);
    if (answer.accepted) {
      return standIn;
    }
    if (index === 0) {
      first = answer.refusedAt;
    }
  }
  return unasked.some(isAddend) ? await chooseStandIn(attempts, groups, first) : undefined;
}
