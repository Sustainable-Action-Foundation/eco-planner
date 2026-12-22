"use client";

import styles from "./actionFamilyLine.module.css";
import type { ActionFamilyInfo } from "@/types";
import { IconGitBranch } from "@tabler/icons-react";
import Link from "next/link";
import { useTranslation } from "react-i18next";

/**
 * What a row of an action list says about the action's family: a copy names the org that has
 * its original and links to it, an original says how many orgs have a copy and links to the
 * list of them on its own page (the neighbours section). The number includes copies the viewer
 * may not see (only the number is known of those). Renders nothing for an unlinked action.
 *
 * It is a link of its own, so place it outside the row's link to the action.
 */
export default function ActionFamilyLine({ action, className = "" }: { action: ActionFamilyInfo, className?: string }) {
  const { t } = useTranslation("pages");
  const lineClass = `flex gap-25 align-items-center ${styles.line} ${className}`;
  const icon = <IconGitBranch width={16} height={16} style={{ minWidth: '16px' }} aria-hidden="true" />;

  if (action.origin_action_id) {
    // A copy of an original the viewer may not see: nothing to name or link to
    if (!action.origin_action) {
      return <span className={lineClass} data-testid="action-copy-of">{icon}<span>{t("pages:actions.copy")}</span></span>;
    }
    return (
      <Link href={`/action/${action.origin_action.id}`} className={lineClass} title={t("pages:actions.copy_of_title")} data-testid="action-copy-of">
        {icon}
        <span>{t("pages:actions.copy_of", { org: action.origin_action.org.name })}</span>
      </Link>
    );
  }

  if (action.implementations > 0) {
    return (
      <Link href={`/action/${action.id}#neighbours`} className={lineClass} title={t("pages:actions.implementations_title")} data-testid="action-implementations">
        {icon}
        <span>{t("pages:actions.implementations", { count: action.implementations })}</span>
      </Link>
    );
  }

  return null;
}
