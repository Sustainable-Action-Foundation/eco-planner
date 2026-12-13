import { getCuratedHistoricalEntries } from "@/fetchers/getCuratedHistoricalData";
import { findLocalSeries } from "@/fetchers/getNationalGoalMatches";
import { getUserOrgs } from "@/fetchers/getUserOrgs";
import { getNationalGoalMappings } from "@/lib/curatedHistoricalData";
import { formatSeriesRef, SeriesRefKind } from "@/lib/seriesRef";
import serveTea from "@/lib/i18nServer";
import { RoadmapType } from "@/lib/prisma/generated";
import PendingLink from "@/components/generic/links/pendingLink";
import { IconInfoCircle } from "@tabler/icons-react";
import Link from "next/link";
import type { ReactNode } from "react";

/**
 * A quiet note under the goal page's graph, for the two things the graph
 * toolbar's "use" button (`UseGoalLink`, a plain copy started from the goal)
 * does not say. The page renders it only for signed-in viewers who cannot
 * edit the goal:
 *
 * - A national goal the curated catalog can measure locally gets one link per
 *   org of the user's with a geo area and data for the statistic, the same
 *   copy link as the org landing page's card (see `getGoalPrefill`).
 * - Without a roadmap version to put a copy in there is no toolbar button
 *   either; the note says a roadmap is needed first.
 *
 * Any other goal gets nothing: the toolbar button is the whole offer.
 */
export default async function UseGoalInRoadmap({
  goal,
  roadmapType,
  canCreateGoals,
}: {
  goal: { id: string, indicator_parameter: string },
  roadmapType: RoadmapType,
  /** Whether the user can add goals to some roadmap version */
  canCreateGoals: boolean,
}) {
  const t = await serveTea(["pages", "common"]);

  if (!canCreateGoals) {
    return (
      <UseNote testId="goal-use-no-roadmap">
        {t("pages:goal.use_in_roadmap.no_roadmap")}{" "}
        <Link href="/roadmap/create" className="white-space-nowrap">{t("pages:goal.use_in_roadmap.create_roadmap")}</Link>
      </UseNote>
    );
  }

  const local = roadmapType === RoadmapType.NATIONAL ? await localTargets(goal, t) : [];
  if (local.length === 0) return null;

  return (
    <UseNote testId="goal-use-locally">
      {t("pages:goal.use_locally.description", { series: local[0].seriesName })}
      {local.map(target => (
        <PendingLink key={target.orgId} className="display-inline-flex align-items-center gap-25 margin-left-50 font-weight-500" href={target.href} iconSize={16}>
          {local.length > 1 ? t("pages:goal.use_locally.link_org", { org: target.orgName }) : t("pages:goal.use_locally.link")}
        </PendingLink>
      ))}
    </UseNote>
  );
}

/** One line of small gray text led by an info icon: reads as a footnote to the graph above it, not as a section of its own. */
function UseNote({ testId, children }: { testId: string, children: ReactNode }) {
  return (
    <p className="flex gap-50 align-items-flex-start margin-top-50 margin-bottom-0 font-size-14px color-gray" data-testid={testId}>
      <IconInfoCircle aria-hidden="true" width={18} height={18} style={{ minWidth: '18px', marginTop: '.1rem' }} />
      <span>{children}</span>
    </p>
  );
}

/** For a mapped national goal: the user's orgs whose area the statistic has data for, each with its copy link. */
async function localTargets(goal: { id: string, indicator_parameter: string }, t: Awaited<ReturnType<typeof serveTea>>) {
  const mapping = getNationalGoalMappings().find(mapping => mapping.indicatorParameter === goal.indicator_parameter);
  if (!mapping) return [];

  const orgs = (await getUserOrgs()).filter(org => org.isMember && !org.isGuest && org.geoArea);
  const targets = await Promise.all(orgs.map(async org => {
    if (!org.geoArea) return null;
    const entries = await getCuratedHistoricalEntries(t, org.geoArea, mapping.series.map(candidate => candidate.entryKey));
    const local = findLocalSeries(mapping, entries);
    if (!local) return null;
    const ref = formatSeriesRef({ kind: SeriesRefKind.Curated, entryKey: local.entry.key, seriesKey: local.series.key });
    // A multi-series entry's series are only distinct together with the entry
    const seriesName = local.entry.series.length > 1 ? `${local.entry.name}: ${local.series.name}` : local.entry.name;
    return {
      orgId: org.id,
      orgName: org.name,
      seriesName,
      href: `/goal/create?org=${encodeURIComponent(org.id)}&series=${encodeURIComponent(ref)}&from=${encodeURIComponent(goal.id)}`,
    };
  }));
  return targets.filter(target => target !== null);
}
