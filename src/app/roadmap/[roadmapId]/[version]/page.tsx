import { notFound } from "next/navigation";
import { getRoadmapIterationByVersion, getUserAccessContext } from "@/fetchers";
import { getGoalListLikes } from "@/fetchers/getGoalListLikes";
import { likeFilterHref, likeFilterParam, parseLikeFilter, wantsLikeFilter } from "@/functions/likeFilter";
import { parseVersionSlug } from "@/functions/versionSlug";
import { getSession } from "@/lib/session";
import { cookies } from "next/headers";
import accessChecker, { hasEditAccess, isSuperAdminAccess } from "@/lib/accessChecker";
import Goals from "@/components/tables/goals";
import { getNationalGoalMappings } from "@/lib/curatedHistoricalData";
import Attachments from "@/components/attachments/attachments";
import Comments from "@/components/comments/comments";
import { AccessLevel, LikeFilter } from "@/types/enums";
import { GoalListing, RoadmapType } from "@/lib/prisma/generated";
import { Breadcrumb } from "@/components/breadcrumbs/breadcrumb";
import serveTea from "@/lib/i18nServer";
import { buildMetadata } from "@/functions/buildMetadata";
import { IconArrowNarrowRight, IconBuildings, IconCircleFilled, IconInfoCircle } from "@tabler/icons-react";
import Link from "next/link";
import TextEditor from "@/components/form/elements/textEditor/editor";
import { AdminPanel } from "@/components/elements/controls/controls";
import EntityTimestamps from "@/components/generic/timestamps/entityTimestamps";
import VisibilityBadges from "@/components/generic/visibility/visibilityBadges";
import SharingLine from "@/components/generic/visibility/sharingLine";
import ActionTable from "@/components/tables/actions";
import GoalGraph from "@/components/graph/graphs/goal/main";
import graphStyles from "@/components/graph/graphs/goal/goal.module.css";
import { getHistoricalDataset } from "@/functions/getHistoricalDataset";
import { parseUnit } from "@/functions/unit";
import type { Metadata } from "next";

export async function generateMetadata(props: { params: Promise<{ roadmapId: string, version: string }> }): Promise<Metadata> {
  const params = await props.params;
  const version = parseVersionSlug(params.version);
  const [t, session, iteration] = await Promise.all([
    serveTea("metadata"),
    getSession(await cookies()),
    version == null ? null : getRoadmapIterationByVersion(params.roadmapId, version),
  ]);

  if (!session.user?.isLoggedIn) {
    return buildMetadata({
      title: t("metadata:login.title"),
      description: t("metadata:login.title"),
      og_url: `/roadmap/${params.roadmapId}/${params.version}`,
      og_image_url: '/images/og_wind.png',
    });
  }

  return buildMetadata({
    title: iteration?.roadmap.name,
    description: iteration?.description,
    og_url: `/roadmap/${params.roadmapId}/${params.version}`,
    og_image_url: undefined,
  });
}

export default async function Page(props: {
  params: Promise<{ roadmapId: string, version: string }>,
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>,
}) {
  const params = await props.params;
  const version = parseVersionSlug(params.version);
  if (version == null) {
    return notFound();
  }
  const [t, accessContext, iteration, searchParams] = await Promise.all([
    serveTea(["pages", "common"]),
    getUserAccessContext(),
    getRoadmapIterationByVersion(params.roadmapId, version),
    props.searchParams,
  ]);

  // Unlisted goals stay out of the featured strip and the public count; they
  // are only listed inside <Goals> for users with edit access
  const featuredGoals = (iteration?.goals ?? [])
    .filter((goal) => goal.listing === GoalListing.FEATURED)
    .map((goal) => ({
      id: goal.id,
      name: goal.name,
      indicator_parameter: goal.indicator_parameter,
      data_series: goal.data_series,
      historical: goal.historical,
    }));

  let accessLevel: AccessLevel = AccessLevel.None;
  if (iteration) {
    accessLevel = accessChecker({ access_control: iteration.roadmap.access_control, status: iteration.status }, accessContext);
  }

  // 404 if the iteration doesn't exist or if the user doesn't have access to it
  if (!iteration || !accessLevel) {
    return notFound();
  }

  // `?likes=` narrows the goal list to liked goals; the links between its states keep the slug the page was opened with
  const path = `/roadmap/${params.roadmapId}/${params.version}`;
  const likes = await getGoalListLikes(iteration, path, searchParams);

  return <>

    <Breadcrumb object={iteration} />

    {hasEditAccess(accessLevel) &&
      <AdminPanel
        accessLevel={accessLevel}
        superAdmin={isSuperAdminAccess({ access_control: iteration.roadmap.access_control, status: iteration.status }, accessContext)}
        object={iteration}
      />
    }

    <main>
      <header className="margin-block-300" >
        <div className="flex align-items-center gap-50 flex-wrap-wrap">
          <span style={{ color: 'gray' }}>{t("pages:roadmap_iteration.version", { version: iteration.version })}</span>
          <VisibilityBadges hidden={iteration.roadmap.hidden} status={iteration.status} />
        </div>
        <h1 className="margin-0">{iteration.roadmap.name}</h1>
        <div className="margin-block-25 flex justify-content-space-between margin-bottom-50 padding-bottom-50" style={{ borderBottom: '1px solid var(--gray-80)' }}>
          {iteration.roadmap.actor ?
            <div className="flex gap-25 align-items-center">
              <IconBuildings strokeWidth={1.75} style={{ minWidth: '24px' }} />
              {iteration.roadmap.actor}
            </div>
            :
            null
          }
          <Link href={`/roadmap/${iteration.roadmap_id}`} className="discrete-link flex gap-25 align-items-center" style={{ lineHeight: '1' }} data-testid="show-roadmap">
            {t("pages:roadmap_iteration.show_series")}
            <IconArrowNarrowRight height={20} width={20} style={{ minWidth: '20px' }} />
          </Link>
        </div>
        <div className="flex align-items-center gap-100 flex-wrap-wrap">
          <span className="font-weight-600">
            {t("common:count.goal", { count: iteration.goals.filter(goal => goal.listing !== GoalListing.UNLISTED).length })}
          </span>
          <SharingLine accessControl={iteration.roadmap.access_control} />
        </div>
        <EntityTimestamps createdAt={iteration.created_at} updatedAt={iteration.updated_at} className="margin-top-25" />
      </header>

      <div className="margin-top-300">
        <TextEditor
          id="rich-description"
          editable={false}
          defaultStyles={false}
          content={iteration.roadmap.description}
        />
      </div>
      {iteration.description ? (
        <div className="margin-top-100">
          <TextEditor
            id="rich-description"
            editable={false}
            defaultStyles={false}
            content={iteration.description}
          />
        </div>
      ) : null}

      {featuredGoals.length > 0 ?
        <section className="margin-block-300">
          <h2>{t("pages:roadmap_iteration.featured_goals")}</h2>
          <div className="flex flex-wrap-nowrap gap-100 overflow-x-scroll padding-bottom-100" style={{ scrollbarWidth: 'thin', scrollbarColor: 'var(--gray) rgba(0,0,0,0)', scrollSnapType: 'x mandatory', direction: 'ltr' }}>
            {featuredGoals.map((goal, key) => {
              if (!goal) return null;
              const historicalDataset = goal.historical && getHistoricalDataset(goal);

              return (
                <Link key={key} href={`/goal/${goal.id}`} className="color-pureblack text-decoration-none" style={{ width: '300px', minWidth: '300px', height: '250px', scrollSnapAlign: 'start' }} data-testid="featured-goals">
                  <div className={`${graphStyles['thumbnail-graph']}`}>
                    <h3 className="font-weight-500 margin-0 padding-top-75 padding-inline-75 overflow-hidden white-space-nowrap text-align-center text-overflow-ellipsis">
                      {goal.name ? goal.name : goal.indicator_parameter}
                    </h3>
                    <div className="flex-grow-100">
                      <GoalGraph
                        chartType="thumbnail"
                        series={{
                          main: goal?.data_series && {
                            name: `${(goal.name || goal.indicator_parameter).split('\\').slice(-1)[0]} (${t("common:goal_one")})`,
                            unit: parseUnit(goal.data_series.unit),
                            dateValues: Object.fromEntries(
                              goal.data_series.values.map((value) => [
                                value.timestamp.toISOString(),
                                value.value,
                              ]),
                            ),
                          },
                          historical: goal?.historical && {
                            name: historicalDataset?.label
                              ? `${historicalDataset.label} (${t("common:historical_data")})`
                              : t("common:historical_data"),
                            unit: parseUnit(goal.historical.unit),
                            dateValues: Object.fromEntries(
                              goal.historical.values.map((value) => [
                                value.timestamp.toISOString(),
                                value.value,
                              ]),
                            ),
                          },
                        }}
                      />
                    </div>
                  </div>
                </Link>
              );
            })}
          </div>
          {featuredGoals.some(
            goal => goal?.historical,
          ) && (
              <div className="display-flex align-items-center gap-100 margin-top-100 font-weight-500">
                <span style={{ color: 'var(--gray-20)' }}><IconCircleFilled width={12} height={12} fill="#0090ff" aria-hidden="true" className="margin-right-25" />{t("common:goal_one")}</span>
                <span style={{ color: 'var(--gray-20)' }}><IconCircleFilled width={12} height={12} fill="#2e8a56" aria-hidden="true" className="margin-right-25" />{t("common:historical_data")}</span>
              </div>
            )}
        </section>
        : null}

      <section className="margin-block-300">
        <h2 className='margin-bottom-100 padding-bottom-50' style={{ borderBottom: '1px solid var(--gray)' }}>{t("pages:roadmap_iteration.all_goals")}</h2>
        {/* Likes are for signed-in users; a link to the liked goals says so instead of quietly showing every goal */}
        {!likes && wantsLikeFilter(searchParams[likeFilterParam]) ?
          <p className="flex gap-50 align-items-center margin-top-0 margin-bottom-100 padding-50 smooth" style={{ border: '1px solid var(--gray-80)' }} data-testid="liked-goals-login">
            <IconInfoCircle aria-hidden="true" width={20} height={20} style={{ minWidth: '20px' }} />
            <span>
              {t("pages:roadmap_iteration.liked_goals_need_login")}{" "}
              <Link href={`/login?from=${encodeURIComponent(likeFilterHref(path, searchParams, parseLikeFilter(searchParams[likeFilterParam]) ?? LikeFilter.Org))}`}>
                {t("common:tsx.login")}
              </Link>
            </span>
          </p>
          : null}
        <Goals
          iteration={iteration}
          accessLevel={accessLevel}
          likes={likes}
          localizableIndicators={iteration.roadmap.type === RoadmapType.NATIONAL ? getNationalGoalMappings().map(mapping => mapping.indicatorParameter) : undefined}
        />
      </section>

      <section className="margin-block-300">
        <h2 className='margin-bottom-100 padding-bottom-50' style={{ borderBottom: '1px solid var(--gray)' }}>{t("pages:roadmap_iteration.all_actions")}</h2>
        <ActionTable actions={iteration.actions} accessLevel={accessLevel} iterationId={iteration.id} />
      </section>
    </main>

    {/* Reports and other documents backing this version */}
    <section className="margin-block-500">
      <Attachments attachments={iteration.attachments} objectId={iteration.id} canEdit={hasEditAccess(accessLevel)} />
    </section>

    <section className="margin-block-500">
      <Comments comments={iteration.comments} objectId={iteration.id} signedIn={!!accessContext} />
    </section>
  </>;
}
