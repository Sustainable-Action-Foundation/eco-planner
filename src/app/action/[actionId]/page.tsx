import { getOneAction } from "@/fetchers";
import { ActionFieldHeaders, actionFieldLabel, getActionDescription, groupActionFields } from "@/functions/fields";
import { getUserAccessContext } from "@/fetchers/getUserAccessContext";
import { getSession } from "@/lib/session";
import { ActionFieldType, OrgRole } from "@/lib/prisma/generated";
import { cookies } from "next/headers";
import Link from "next/link";
import { IconWorld } from "@tabler/icons-react";
import { notFound } from "next/navigation";
import { AccessLevel } from "@/types/enums";
import accessChecker, { hasEditAccess, isSuperAdminAccess, managesOrg, withoutSuperAdmin } from "@/lib/accessChecker";
import Attachments from "@/components/attachments/attachments";
import Comments from "@/components/comments/comments";
import EffectTable from "@/components/tables/effects";
import ActionNeighbours from "@/components/actions/actionNeighbours";
import { Breadcrumb } from "@/components/breadcrumbs/breadcrumb";
import serveTea from "@/lib/i18nServer";
import { buildMetadata } from "@/functions/buildMetadata";
import { AdminPanel } from "@/components/elements/controls/controls";
import { iterationPath } from "@/functions/versionSlug";
import EntityTimestamps from "@/components/generic/timestamps/entityTimestamps";
import type { Metadata } from "next";

export async function generateMetadata(props: { params: Promise<{ actionId: string }> }): Promise<Metadata> {
  const params = await props.params;
  const [t, session, action] = await Promise.all([
    serveTea("metadata"),
    getSession(await cookies()),
    getOneAction(params.actionId),
  ]);

  if (!session.user?.isLoggedIn) {
    return buildMetadata({
      title: t("metadata:login.title"),
      description: t("metadata:login.title"),
      og_url: `/action/${params.actionId}`,
      og_image_url: '/images/og_wind.png',
    });
  }

  return buildMetadata({
    title: action?.name,
    description: getActionDescription(action?.fields),
    og_url: `/action/${params.actionId}`,
    og_image_url: undefined,
  });

}

export default async function Page(props: { params: Promise<{ actionId: string }> }) {
  const params = await props.params;
  const [t, accessContext, action] = await Promise.all([
    serveTea(["pages", "forms", "common"]),
    getUserAccessContext(),
    getOneAction(params.actionId),
  ]);

  let accessLevel: AccessLevel = AccessLevel.None;
  if (action) {
    if (action.roadmap_iteration) {
      accessLevel = accessChecker({
        access_control: action.roadmap_iteration.roadmap.access_control,
        status: action.roadmap_iteration.status,
      }, accessContext);
    } else if (accessContext?.isSuperAdmin) {
      accessLevel = AccessLevel.Admin;
    } else if (accessContext?.memberships.some(membership => membership.orgId === action.org_id && membership.role === OrgRole.MANAGER)) {
      // Roadmapless actions (the public action database) are editable by the owning org's managers
      accessLevel = AccessLevel.Edit;
    } else {
      // Roadmapless actions are visible to everyone
      accessLevel = AccessLevel.View;
    }
  }

  // 404 if the action doesn't exist or if the user doesn't have access to it
  if (!accessLevel || !action) {
    return notFound();
  }

  // Whether that level comes from super-admin powers rather than a role in the owning org: colours the admin panel
  const superAdminAccess = action.roadmap_iteration
    ? isSuperAdminAccess({
      access_control: action.roadmap_iteration.roadmap.access_control,
      status: action.roadmap_iteration.status,
    }, accessContext)
    : !!accessContext?.isSuperAdmin && !managesOrg(withoutSuperAdmin(accessContext), action.org_id);

  // Tags are TAG-headed fields but render as cards under the title rather than as a field group.
  // Sorted alphabetically since the rows come back from the database in arbitrary order.
  const tags = action.fields.filter(field => field.header === ActionFieldHeaders.Tag).map(field => field.value).sort((a, b) => a.localeCompare(b));

  return (
    <>
      <Breadcrumb object={action} />
      {hasEditAccess(accessLevel) &&
        <AdminPanel accessLevel={accessLevel} superAdmin={superAdminAccess} object={action} />
      }

      <main>
        <section className="margin-block-300 container">
          <span style={{ color: 'gray' }}>{t("pages:action.action_label")}</span>
          <h1 className="margin-0">{action.name}</h1>
          {/* The action's own name is the heading; the roadmap version it belongs to is context under it */}
          {action.roadmap_iteration ?
            <p className="margin-block-25" style={{ color: 'gray' }} data-testid="action-roadmap-context">
              {t("pages:action.roadmap_context")}{" "}
              <Link href={iterationPath(action.roadmap_iteration.roadmap_id, action.roadmap_iteration.version)}>
                {t("common:roadmap_version_name", { name: action.roadmap_iteration.roadmap.name, version: action.roadmap_iteration.version })}
              </Link>
            </p>
            : null}
          {tags.length > 0 &&
            <ul className="flex gap-25 margin-block-25 padding-0" style={{ listStyle: 'none', flexWrap: 'wrap' }}>
              {tags.map(tag => (
                <li key={tag} className="smooth" style={{ backgroundColor: 'var(--seagreen-90)', border: '1px solid var(--seagreen-80)' }}>
                  <Link
                    href={`/actions?tag=${encodeURIComponent(tag)}`}
                    className="discrete-link block padding-inline-50 padding-block-25"
                    style={{ color: 'var(--seagreen-30)' }}
                  >
                    {tag}
                  </Link>
                </li>
              ))}
            </ul>
          }
          <p className="margin-top-0 margin-bottom-25">{action.start_year} - {action.end_year}</p>
          <EntityTimestamps createdAt={action.created_at} updatedAt={action.updated_at} className="margin-bottom-100" />
          {/* Roadmapless actions follow no roadmap's sharing: say so, since nothing else on the page does */}
          {!action.roadmap_iteration ?
            <span className="inline-flex align-items-center gap-25 margin-bottom-100" style={{ color: 'gray' }} data-testid="sharing-line">
              <IconWorld aria-hidden="true" width={20} height={20} style={{ minWidth: '20px' }} />
              {t("pages:action.shared_database_note")}
            </span>
            : null}
        </section>

        <section className="margin-block-300">
          {/* Fields sharing a header form one group; repeated non-paragraph values collapse into a list.
              Tags are excluded here since they already render under the title. */}
          {groupActionFields(action.fields).filter(group => group.header !== ActionFieldHeaders.Tag).map(group => (
            <div key={group.header}>
              <h2 className="margin-top-300">{actionFieldLabel(group.header, t)}</h2>
              {group.values.length > 1 && group.type !== ActionFieldType.PARAGRAPH ? (
                <ul>
                  {group.values.map((value, index) => <li key={index}>{value}</li>)}
                </ul>
              ) : (
                group.values.map((value, index) => <p key={index}>{value}</p>)
              )}
            </div>
          ))}
        </section>

        <ActionNeighbours action={action} />

        <section className="margin-block-300">
          {/* The heading with the list's add button beside it (the goal page has its add links as plus rows under the lists instead) */}
          <div
            className='margin-bottom-100 padding-bottom-50 flex justify-content-space-between align-items-center gap-100 flex-wrap-wrap'
            style={{ borderBottom: '1px solid var(--gray)' }}>
            <h2 className='margin-0 font-weight-600' style={{ fontSize: '1.1rem' }}>{t("pages:action.effects_label")}</h2>
            {hasEditAccess(accessLevel) &&
              <Link
                href={`/effect/create?actionId=${action.id}`}
                className="button smooth seagreen color-purewhite"
                data-testid="action-new-effect"
                style={{ fontSize: '.75rem', padding: '.3rem .6rem' }}>
                {t("pages:action.create_new_effect")}
              </Link>
            }
          </div>
          <EffectTable object={action} accessLevel={accessLevel} />
        </section>
      </main>

      {/* Reports and other documents backing the action */}
      <section className="margin-block-500">
        <Attachments attachments={action.attachments} objectId={action.id} canEdit={hasEditAccess(accessLevel)} />
      </section>

      <section className="margin-block-500">
        <Comments comments={action.comments} objectId={action.id} signedIn={!!accessContext} />
      </section>
    </>
  );
}
