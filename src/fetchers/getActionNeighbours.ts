import "server-only";
import { getUserAccessContext } from "@/fetchers/getUserAccessContext";
import { boundedFill, uncachedFallback } from "@/fetchers/cacheFallback";
import { countedCopiesSelection } from "@/fetchers/inclusionSelectors";
import { implementationCount } from "@/functions/actionFamilies";
import { visibleActionsWHERE } from "@/lib/accessFilters";
import { prisma } from "@/lib/prisma";
import type { UserAccessContext } from "@/types";
import { cacheTag } from "next/cache";

/** Just enough of an action to list it as a neighbour and spot drift from the origin */
const actionNeighbourSelection = {
  id: true,
  name: true,
  start_year: true,
  end_year: true,
  updated_at: true,
  origin_action_id: true,
  org: { select: { id: true, name: true, geo_area: { select: { code: true, name: true } } } },
  roadmap_iteration: { select: { id: true, version: true, roadmap: { select: { id: true, name: true } } } },
  fields: { select: { header: true, value: true }, orderBy: { order: 'asc' as const } },
} as const;

export type ActionNeighbour = Awaited<ReturnType<typeof prisma.actions.findMany<{ select: typeof actionNeighbourSelection }>>>[number];

export type ActionNeighbours = {
  /** The neighbours the viewer may see, the origin first */
  neighbours: ActionNeighbour[],
  /**
   * For an original: how many orgs hold a copy of it, whether or not the viewer may see the
   * copy (the number the action lists show). Null for a copy, whose page tells nothing it
   * cannot list: a copy's viewer may not see the original, and the number is the original's.
   */
  implementations: number | null,
};

/**
 * The other actions sharing this action's origin: the origin itself and every other copy
 * of it (or, for an origin, its copies). Only neighbours the user may see are returned, so
 * copies under draft or group-shared roadmaps stay hidden from outsiders. For an origin, the
 * number of orgs holding a copy is returned too, counting the hidden copies like the action
 * lists do; of those, only the number leaves the reader.
 *
 * Returns no neighbours for unlinked actions and on error.
 */
export async function getActionNeighbours(action: { id: string, origin_action_id: string | null }): Promise<ActionNeighbours> {
  const accessContext = await getUserAccessContext();
  return uncachedFallback(
    () => getCachedActionNeighbours(action.origin_action_id, action.id, accessContext),
    { neighbours: [], implementations: null },
    `Error fetching neighbours of action ${action.id}`,
  );
}

/**
 * @param originId The action's origin; null when the action is an original itself
 */
async function getCachedActionNeighbours(originId: string | null, selfId: string, accessContext: UserAccessContext | null): Promise<ActionNeighbours> {
  'use cache';
  cacheTag('database', 'action', 'roadmap', 'roadmapIteration', 'org');

  const rootId = originId ?? selfId;
  return boundedFill("getCachedActionNeighbours", async () => {
    const [neighbours, copies] = await Promise.all([
      prisma.actions.findMany({
        where: {
          AND: [
            { OR: [{ id: rootId }, { origin_action_id: rootId }] },
            { id: { not: selfId } },
            visibleActionsWHERE(accessContext),
          ],
        },
        select: actionNeighbourSelection,
        orderBy: [{ org: { name: 'asc' } }, { name: 'asc' }],
      }),
      // Every copy of an original, the hidden ones too, counted the way the lists count them
      originId === null
        ? prisma.actions.findMany({ where: { origin_action_id: rootId }, ...countedCopiesSelection })
        : null,
    ]);
    // The origin first, then the copies
    neighbours.sort((a, b) => Number(b.id === rootId) - Number(a.id === rootId));
    // Only the number leaves the reader, not the copies it was counted from
    return { neighbours, implementations: copies && implementationCount(copies.map(copy => copy.org_id)) };
  });
}
