import "server-only";
import { actionSummarySelection } from "@/fetchers/inclusionSelectors";
import { getUserAccessContext } from "@/fetchers/getUserAccessContext";
import { boundedFill, uncachedFallback } from "@/fetchers/cacheFallback";
import { withImplementations } from "@/functions/actionFamilies";
import { listedActionsWHERE } from "@/lib/accessFilters";
import { prisma } from "@/lib/prisma";
import type { ActionSummary, UserAccessContext } from "@/types";
import { cacheTag } from "next/cache";

/**
 * The visible actions as the action list cards show them (name, years, owning org, fields, author,
 * and the family: the original of a copy, the number of implementations of an original),
 * optionally only those owned by one org. A hidden original is not named; hidden copies are
 * counted, and only their number leaves the reader (`withImplementations`). Unlike `getActions` this leaves
 * out effects, series, comments and the roadmap, which the list never reads: for the biggest org
 * that is most of the page's payload.
 *
 * Returns an empty array if none are found or on error.
 * @param orgId Only actions owned by this org; all visible actions when omitted
 * @param options.asVisitor What a visitor without a login gets, whoever asks (the public view's preview)
 */
export async function getActionSummaries(orgId?: string, options: { asVisitor?: boolean } = {}): Promise<ActionSummary[]> {
  const accessContext = options.asVisitor ? null : await getUserAccessContext();
  return uncachedFallback(() => getCachedActionSummaries(accessContext, orgId ?? null), [], "Error fetching action summaries", { orgId });
}

/**
 * Caches the action summaries per user and org.
 * @param accessContext Requesting user's access context (null for anonymous visitors); part of the cache key.
 */
async function getCachedActionSummaries(accessContext: UserAccessContext | null, orgId: string | null): Promise<ActionSummary[]> {
  'use cache';
  // Visibility comes from roadmap access and iteration status, so those tags too; `org` for the owners' names
  cacheTag('database', 'action', 'roadmap', 'roadmapIteration', 'org');

  return boundedFill("getCachedActionSummaries", async () => {
    const actions = await prisma.actions.findMany({
      where: listedActionsWHERE(accessContext, orgId),
      select: actionSummarySelection(accessContext),
      // Shown (and cut to the first few) as fetched: a fixed order, so the list does not shuffle when an action is edited
      orderBy: { id: "asc" },
    });
    // Only the number leaves the reader, not the copies it was counted from
    return actions.map(withImplementations);
  });
}
