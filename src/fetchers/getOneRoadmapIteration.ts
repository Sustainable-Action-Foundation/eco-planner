import "server-only";
import { roadmapIterationInclusionSelection } from "@/fetchers/inclusionSelectors";
import { withoutHiddenSources } from "@/fetchers/hiddenSources";
import { getUserAccessContext } from "@/fetchers/getUserAccessContext";
import { boundedFill, uncachedFallback } from "@/fetchers/cacheFallback";
import { visibleRoadmapIterationsWHERE } from "@/lib/accessFilters";
import { goalSorter } from "@/lib/sorters";
import { prisma } from "@/lib/prisma";
import { withImplementations } from "@/functions/actionFamilies";
import type { RoadmapIteration, UserAccessContext } from "@/types";
import { cacheTag } from "next/cache";

/**
 * Gets specified roadmap iteration and all goals for that iteration.
 *
 * Returns null if the iteration is not found or user does not have access to it. Also returns null on error.
 * @param id ID of the iteration to get
 * @returns Roadmap iteration object with goals or null
 */
export async function getOneRoadmapIteration(id: string): Promise<RoadmapIteration | null> {
  const accessContext = await getUserAccessContext();
  return uncachedFallback(() => getCachedRoadmapIteration(id, accessContext), null, `Error fetching roadmap iteration with ID ${id}:`);
}

/**
 * Caches the specified roadmap iteration and all goals for that iteration.
 * Cache is invalidated when `revalidateTag()` is called on one of the tags in its `cacheTag()` call, which is done in relevant API routes.
 * @param id ID of the iteration to cache
 * @param accessContext Requesting user's access context (null for anonymous visitors); part of the cache key.
 */
async function getCachedRoadmapIteration(id: string, accessContext: UserAccessContext | null): Promise<RoadmapIteration | null> {
  'use cache';
  cacheTag('database', 'roadmap', 'roadmapIteration', 'goal', 'action', 'dataSeries', 'org');

  return boundedFill("getCachedRoadmapIteration", async () => {
    const iteration = await prisma.roadmapIterations.findUnique({
      where: {
        // Spread first: the filter type has an optional `id` that would otherwise widen the unique key
        ...visibleRoadmapIterationsWHERE(accessContext),
        id,
      },
      include: roadmapIterationInclusionSelection(accessContext),
    });

    iteration?.goals.sort(goalSorter);

    // Only the number of implementations leaves the reader, not the copies it was counted from
    return withoutHiddenSources(iteration && { ...iteration, actions: iteration.actions.map(withImplementations) });
  });
};
