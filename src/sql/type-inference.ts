import { log } from '../log.ts';
import type { Occurrence, PossibleCopies, Replacement } from './occurrences.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { findStandIn } from './stand-ins.ts';
import type { Answer } from './type-attempts.ts';
import { Attempts, MAX_ATTEMPTS } from './type-attempts.ts';

function halves<T>(items: readonly T[]): T[][] {
  const middle = Math.ceil(items.length / 2);
  return [items.slice(0, middle), items.slice(middle)];
}

/** The groups to ask about after `group` is refused. Each member of a group takes one number. */
function smaller(group: readonly PossibleCopies[]): (readonly PossibleCopies[])[] {
  if (group.length > 1) {
    return halves(group);
  }
  const units = group[0] ?? [];
  return units.length > 1 ? [units.map((unit) => [unit])] : [];
}

async function search(attempts: Attempts, groups: readonly PossibleCopies[]): Promise<void> {
  const units = groups.flat();
  if ((await attempts.ask(units, () => 'NULL')).accepted || units.length === 1) {
    return;
  }
  const askGroup = (group: readonly PossibleCopies[], standIn: Replacement): Promise<Answer> =>
    attempts.ask(
      group.map((together) => together.flat()),
      standIn
    );
  if (groups.length < units.length && (await askGroup(groups, () => 'NULL')).accepted) {
    return;
  }
  const standIn = await findStandIn(attempts, groups);
  if (!standIn) {
    return;
  }
  // Breadth first, so the attempts go to the large groups before the small ones. One group of everything splits into all
  // the units, which were asked about first, so the queue starts with their halves.
  const queue = groups.length > 1 ? smaller(groups) : halves(units.map((unit) => [unit]));
  while (queue.length > 0 && !attempts.limitReached) {
    const group = queue.shift() ?? [];
    if (!(await askGroup(group, standIn)).accepted) {
      queue.push(...smaller(group));
    }
  }
}

/**
 * The type OIDs Postgres infers for the occurrences of `groups`, which are those that neither a cast nor a column types.
 * One parameter without a type makes Postgres refuse the whole statement, so after a refusal it is asked about smaller
 * groups. An occurrence missing from the result has no known type.
 *
 * Each group holds the units that may be copies of one expression, and is asked about under one number. Postgres can
 * refuse one number for expressions that are not copies. It accepts it when the type of the first use suits the others.
 */
export async function inferTypes(
  driver: Pick<SqlExecutor, 'parameterTypes'>,
  query: string,
  occurrences: readonly Occurrence[],
  groups: readonly PossibleCopies[]
): Promise<ReadonlyMap<Occurrence, number>> {
  const untyped = new Set(groups.flat().flat());
  const attempts = new Attempts(driver, query, occurrences, untyped);
  await search(attempts, groups);

  const { types, firstRefusal } = attempts;
  const guessed = untyped.size - types.size;
  if (guessed > 0 && firstRefusal !== undefined) {
    const reason = attempts.limitReached
      ? `: their types were not found in ${MAX_ATTEMPTS} attempts. The first refusal`
      : ', as their types cannot be inferred';
    log('WARNING', `Guessing ${guessed} of ${untyped.size} untyped parameter values${reason}: ${firstRefusal}`);
  }
  return types;
}
