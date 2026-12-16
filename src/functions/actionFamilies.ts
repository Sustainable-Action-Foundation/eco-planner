/*
 * Action families: an original and the copies other orgs hold of it (`Actions.origin_action_id`,
 * one level only). Lists that mix orgs show a family as one row; see docs/context/actions.md.
 */

/** What folding needs to know about a row */
type FamilyMember = { id: string, origin_action_id: string | null };

/**
 * Folds copies into their original, leaving one row per family, among the given actions only.
 * Pass the actions that match the current search and filters: a copy is left out when its
 * original is among them (the original's row stands for the family), and stays a row of its own
 * when it is not (the original does not match, or the viewer never got it). Order is kept.
 */
export function foldActionFamilies<T extends FamilyMember>(actions: T[]): T[] {
  const ids = new Set(actions.map(action => action.id));
  return actions.filter(action => !action.origin_action_id || !ids.has(action.origin_action_id));
}

/**
 * Replaces the counted copies a reader selected (`actionFamilySelection`) with their number.
 * Every reader that selects them returns its actions through this, so the copies themselves
 * never leave the reader: they include copies the viewer may not see, of which only the number
 * may be told.
 */
export function withImplementations<T extends { derived_actions: { org_id: string }[] }>(action: T): Omit<T, "derived_actions"> & { implementations: number } {
  const { derived_actions, ...rest } = action;
  return { ...rest, implementations: implementationCount(derived_actions.map(copy => copy.org_id)) };
}

/**
 * How many implementations an original has: the orgs holding at least one of the given copies.
 * An org with several copies (one per roadmap version, say) counts once.
 * @param copyOrgIds The owning org of each copy that counts; which copies those are is decided
 * where they are selected (`countedCopiesSelection`), not here
 */
export function implementationCount(copyOrgIds: string[]): number {
  return new Set(copyOrgIds).size;
}
