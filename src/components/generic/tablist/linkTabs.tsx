"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import type { ComponentProps, ReactNode } from "react";
import styles from "./tablist.module.css" with { type: "css" };

/*
 * The app's tabs for sections that each have their own URL (a query parameter, a route):
 * the same browser-like look as TabList (tabList.tsx), but every tab is a link and the
 * page renders the selected section itself. It is navigation, so the row is a `nav` and
 * the selected tab carries `aria-current="page"` rather than the tablist roles.
 *
 *   <LinkTabs label="Sections" selected={tab}>
 *     <LinkTab href="/?tab=one" selected={tab === "one"}>One</LinkTab>
 *     <LinkTab href="/?tab=two" selected={tab === "two"}>Two <TabBadge>3</TabBadge></LinkTab>
 *   </LinkTabs>
 *   <LinkTabPanel>…</LinkTabPanel>
 */

type DataAttributes = { [key: `data-${string}`]: string | undefined };

/** The row of tabs. On a narrow screen it scrolls sideways and keeps the selected tab in view. */
export function LinkTabs({ label, selected, compact, className, children, ...rest }: {
  /** Names the navigation for assistive technology */
  label: string,
  /** What identifies the selected tab; the row scrolls to it when this changes */
  selected: string,
  /** Smaller tabs, for tab sets inside a form section or a card */
  compact?: boolean,
  className?: string,
  children: ReactNode,
} & DataAttributes) {
  const rowRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const row = rowRef.current;
    const tab = row?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!row || !tab) return;
    const rowBox = row.getBoundingClientRect();
    const tabBox = tab.getBoundingClientRect();
    // Nothing to do while hidden (a route kept mounted) or when the tab is fully in view
    if (rowBox.width === 0 || (tabBox.left >= rowBox.left && tabBox.right <= rowBox.right)) return;
    row.scrollLeft += tabBox.left - rowBox.left - (rowBox.width - tabBox.width) / 2;
  }, [selected]);

  return (
    <nav
      ref={rowRef}
      className={`${styles.tablist}${compact ? ` ${styles.compact}` : ""}${className ? ` ${className}` : ""}`}
      aria-label={label}
      {...rest}
    >
      {children}
    </nav>
  );
}

/** One tab: a link to the section's URL */
export function LinkTab({ selected, className, children, ...rest }: {
  selected: boolean,
  children: ReactNode,
} & Omit<ComponentProps<typeof Link>, "aria-current" | "children"> & DataAttributes) {
  return (
    <Link
      {...rest}
      className={`${styles.tab}${className ? ` ${className}` : ""}`}
      aria-current={selected ? "page" : undefined}
    >
      {children}
    </Link>
  );
}

/** A number after a tab's name, such as how many items the section holds */
export function TabBadge({ children }: { children: ReactNode }) {
  return <span className={styles.count}>{children}</span>;
}

/** The selected section, joined to its tab */
export function LinkTabPanel({ className, children, ...rest }: {
  className?: string,
  children: ReactNode,
} & DataAttributes) {
  return (
    <div className={`${styles.panel}${className ? ` ${className}` : ""}`} {...rest}>
      {children}
    </div>
  );
}
