import { IconPlus } from "@tabler/icons-react";
import Link from "next/link";
import type { ReactNode } from "react";
import styles from "./addRowLink.module.css";

/**
 * The "add another" link of a list, placed as the row after the last item: a
 * plus sign and a label across the list's width, quiet until hovered, so it
 * reads as the place where the list continues and not as a page-level action.
 */
export default function AddRowLink({
  href,
  testId,
  children,
}: {
  href: string,
  testId?: string,
  children: ReactNode,
}) {
  return (
    <Link href={href} className={styles.link} data-testid={testId}>
      <IconPlus aria-hidden="true" width={14} height={14} style={{ minWidth: '14px' }} />
      {children}
    </Link>
  );
}
