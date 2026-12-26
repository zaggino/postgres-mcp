import type { Occurrence, PossibleCopies, Replacement } from './occurrences.ts';
import type { Attempts } from './type-attempts.ts';

const INTERVAL = "'1 day'::interval";

/** What a stand-in writes for an addend: its value, or a text. */
type Written = 'value' | 'NULL' | typeof INTERVAL;

/** What one addend is written as, in the order tried. */
const ADDEND_CHOICES: readonly Written[] = ['NULL', 'value', INTERVAL];

/** An operand of `+`, `-` or a RANGE offset, beside which a NULL can leave the operator ambiguous. */
function isAddend({ parameter: { use } }: Occurrence): boolean {
  return use === 'shift' || use === 'pairedShift' || use === 'distance';
}

/** An addend beside another parameter as `paired`, any other addend as `other`, and the rest as NULL. */
function writtenAs(occurrence: Occurrence, paired: Written, other: Written): string {
  if (!isAddend(occurrence)) {
    return 'NULL';
  }
  const written = occurrence.parameter.use === 'pairedShift' ? paired : other;
  return written === 'value' ? occurrence.value : written;
}

/**
 * The addend a refusal at `offset` is about: the one Postgres points at, else the nearest. In
 * `current_date - NULL > '2020-01-01'` the subtraction gives an integer, and Postgres points at the literal.
 */
function refusedAddend(addends: ReadonlyMap<number, Occurrence>, offset: number): Occurrence | undefined {
  let nearest: Occurrence | undefined;
  let distance = Infinity;
  for (const [location, addend] of addends) {
    if (Math.abs(location - offset) < distance) {
      nearest = addend;
      distance = Math.abs(location - offset);
    }
  }
  return nearest;
}

/**
 * A stand-in chosen for each addend, for a query that no stand-in suits as a whole. Each refusal that Postgres places
 * moves the addend it is about and its possible copies to their next choice. `fromEnd` places the refusal of the statement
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
  const standIn: Replacement = (occurrence) =>
    writtenAs(occurrence, 'value', ADDEND_CHOICES[chosen.get(occurrence) ?? 0] ?? 'NULL');

  let place = fromEnd;
  while (place !== undefined) {
    const offset = attempts.offsetOf(standIn, place);
    const addend = offset === undefined ? undefined : refusedAddend(addends, offset);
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
  // `chooseStandIn` starts from this one. A NULL leaves a pair of parameters ambiguous, so a pair keeps its values while
  // another addend of the query may take no number.
  const first: Replacement = (occurrence) => writtenAs(occurrence, 'value', 'NULL');
  const answer = await attempts.ask([], first);
  if (answer.accepted) {
    return first;
  }
  if (!unasked.some(isAddend)) {
    return undefined;
  }
  // A NULL leaves `date + NULL` ambiguous and a guessed number cannot be added to an interval.
  const uniform: Replacement[] = [
    (occurrence) => writtenAs(occurrence, 'value', 'value'),
    (occurrence) => writtenAs(occurrence, INTERVAL, INTERVAL),
  ];
  if (unasked.some(({ parameter }) => parameter.use === 'pairedShift')) {
    uniform.unshift((occurrence) => writtenAs(occurrence, 'value', INTERVAL));
  }
  // These go before the choice per addend: they work when Postgres places no refusal, and they take at most three
  // attempts, while the choice takes one for each addend it moves.
  for (const standIn of uniform) {
    if ((await attempts.ask([], standIn)).accepted) {
      return standIn;
    }
  }
  return await chooseStandIn(attempts, groups, answer.refusedAt);
}
