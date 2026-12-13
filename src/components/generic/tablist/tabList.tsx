"use client";

import type { TabProps, TabPanelProps, GenericElement } from "@/components/types";
import React, { useId, useRef, useState } from "react";
import styles from "./tablist.module.css" with { type: "css" };

/*
 * The app's tabs for content that is switched on the client: a row of browser-like tabs and
 * the panel of the selected one (the others stay mounted, hidden). Tabs that are links to
 * another URL use `LinkTabs` (linkTabs.tsx); both share tablist.module.css.
 *
 *   <TabList>
 *     <TabList.Tab>One</TabList.Tab>
 *     <TabList.Tab>Two</TabList.Tab>
 *     <TabList.TabPanel>…</TabList.TabPanel>
 *     <TabList.TabPanel>…</TabList.TabPanel>
 *   </TabList>
 *
 * Tabs and panels pair up by order. Arrow keys, Home and End move between the tabs and
 * select as they go; only the selected tab is in the tab order.
 */

const Tab = React.forwardRef<HTMLButtonElement, TabProps>(
  ({ id, className, style, tabIndex, selected, controls, children, onClick }, ref) => (
    <button
      type="button"
      id={id}
      className={`${styles.tab}${className ? ` ${className}` : ""}`}
      style={style}
      ref={ref}
      tabIndex={tabIndex}
      aria-selected={selected}
      aria-controls={controls}
      onClick={onClick}
      role="tab"
    >
      {children}
    </button>
  ),
);
Tab.displayName = "Tab";

const TabPanel = React.forwardRef<HTMLDivElement, TabPanelProps>(
  ({ id, className, style, children, hidden, labelledBy }, ref) => (
    <div
      id={id}
      className={`${styles.panel}${className ? ` ${className}` : ""}`}
      style={style}
      ref={ref}
      hidden={hidden}
      aria-labelledby={labelledBy}
      role="tabpanel"
    >
      {children}
    </div>
  ),
);
TabPanel.displayName = "TabPanel";

/** Type guard */
function isForwardRefWithDisplayName<P>(
  element: React.ReactNode,
  displayName: string,
): element is React.ReactElement<P> {
  if (!React.isValidElement(element)) return false;

  const type = element.type;

  return (
    (typeof type === "function" || typeof type === "object") &&
    "displayName" in type &&
    type.displayName === displayName
  );
}

type TabListProps = {
  /** Class and style for the row of tabs */
  props?: GenericElement,
  /** The tab selected at first; the first one by default */
  defaultIndex?: number,
  /** Smaller tabs, for tab sets inside a form section or a card */
  compact?: boolean,
  /** Panels without padding, for content that brings its own layout */
  flush?: boolean,
  /** Controls that belong to the tab set but are not tabs; shown after the tabs, outside the tablist */
  actions?: React.ReactNode,
  children: React.ReactNode,
};

function TabList({ props, defaultIndex = 0, compact, flush, actions, children }: TabListProps) {
  const childrenArray = React.Children.toArray(children);

  const tabs = childrenArray.filter(
    (child): child is React.ReactElement<TabProps> =>
      isForwardRefWithDisplayName<TabProps>(child, "Tab"),
  );

  const panels = childrenArray.filter(
    (child): child is React.ReactElement<TabPanelProps> =>
      isForwardRefWithDisplayName<TabPanelProps>(child, "TabPanel"),
  );

  const [selectedIndex, setSelectedIndex] = useState(defaultIndex);
  // The tabs can change while mounted (a tab that depends on data); never point past the last one
  const activeIndex = selectedIndex < tabs.length ? selectedIndex : 0;

  const baseId = useId();
  const tabListRef = useRef<HTMLDivElement | null>(null);

  /** Selects a tab from the keyboard and moves focus to it */
  function moveTo(index: number) {
    setSelectedIndex(index);
    tabListRef.current?.querySelectorAll<HTMLButtonElement>(":scope > [role='tab']")[index]?.focus();
  }

  return (
    <>
      <div className={`${styles.row}${props?.className ? ` ${props.className}` : ""}`} style={props?.style}>
        <div
          ref={tabListRef}
          className={`${styles.tablist}${compact ? ` ${styles.compact}` : ""}`}
          role="tablist"
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") {
              moveTo(activeIndex !== tabs.length - 1 ? activeIndex + 1 : 0);
            }
            if (e.key === "ArrowLeft") {
              moveTo(activeIndex !== 0 ? activeIndex - 1 : tabs.length - 1);
            }
            if (e.key === "Home") {
              e.preventDefault();
              moveTo(0);
            }
            if (e.key === "End") {
              e.preventDefault();
              moveTo(tabs.length - 1);
            }
          }}
        >
          {tabs.map((tab, index) =>
            React.cloneElement(tab as React.ReactElement<TabProps & React.RefAttributes<HTMLButtonElement>>, {
              id: `${baseId}tab-${index}`,
              controls: `${baseId}panel-${index}`,
              tabIndex: index === activeIndex ? 0 : -1,
              selected: index === activeIndex,
              onClick: () => setSelectedIndex(index),
              key: index,
            }),
          )}
        </div>
        {actions ? <div className={styles.actions}>{actions}</div> : null}
      </div>
      {panels.map((panel, index) =>
        React.cloneElement(panel, {
          id: `${baseId}panel-${index}`,
          labelledBy: `${baseId}tab-${index}`,
          className: `${flush ? `${styles.flush} ` : ""}${compact ? `${styles.compact} ` : ""}${panel.props.className ?? ""}`.trim() || undefined,
          hidden: index !== activeIndex,
          key: index,
        }),
      )}
    </>
  );
}

TabList.Tab = Tab;
TabList.TabPanel = TabPanel;

export default TabList;
