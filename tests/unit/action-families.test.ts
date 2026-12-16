import { expect, test } from "playwright/test";

import { actionFamilySelection, actionSummarySelection, countedCopiesSelection, roadmapIterationInclusionSelection } from "../../src/fetchers/inclusionSelectors";
import { foldActionFamilies, implementationCount, withImplementations } from "../../src/functions/actionFamilies";
import { visibleActionsWHERE } from "../../src/lib/accessFilters";
import { contexts } from "../lib/access-contexts";

/*
 * An action family is an original and the copies other orgs hold of it. A list that mixes orgs
 * shows one row per family, folded among the rows that match the current search and filters,
 * and an original says how many orgs have a copy. The list only ever holds what the viewer may
 * see, and a hidden original is not named; the count takes every copy, hidden ones included, and
 * the readers deliver only the number.
 */

type Row = { id: string, origin_action_id: string | null, org_id: string };
const original = (id: string, org = "owner"): Row => ({ id, origin_action_id: null, org_id: org });
const copy = (id: string, of: string, org: string): Row => ({ id, origin_action_id: of, org_id: org });
const ids = (rows: Row[]) => rows.map(row => row.id);

test.describe("foldActionFamilies", () => {
  test("the original matches: its matching copies fold into its row", () => {
    const rows = foldActionFamilies([original("a"), copy("a1", "a", "x"), copy("a2", "a", "y"), original("b")]);
    expect(ids(rows)).toEqual(["a", "b"]);
  });

  test("a copy listed before its original still folds", () => {
    expect(ids(foldActionFamilies([copy("a1", "a", "x"), original("b"), original("a")]))).toEqual(["b", "a"]);
  });

  test("the original is filtered out: the matching copies stay as rows of their own", () => {
    // What is left of the family after a filter only the copies pass (a tag the original lacks)
    const rows = foldActionFamilies([copy("a1", "a", "x"), copy("a2", "a", "y"), original("b")]);
    expect(ids(rows)).toEqual(["a1", "a2", "b"]);
  });

  test("the original is not visible: it is not in the list, so the copies stay as rows", () => {
    // The list holds only what the viewer may see; a hidden original is simply absent
    const visible = [copy("a1", "hidden", "x"), copy("a2", "hidden", "y")];
    expect(ids(foldActionFamilies(visible))).toEqual(["a1", "a2"]);
  });

  test("families fold independently, and unlinked actions are untouched", () => {
    const rows = foldActionFamilies([
      original("a"), copy("a1", "a", "x"),
      copy("b1", "b", "x"),
      original("c"),
      original("d"), copy("d1", "d", "y"), copy("d2", "d", "x"),
    ]);
    expect(ids(rows)).toEqual(["a", "b1", "c", "d"]);
  });

  test("the rows of a list never outnumber its actions, and nothing is invented", () => {
    const actions = [original("a"), copy("a1", "a", "x"), copy("b1", "b", "x")];
    const rows = foldActionFamilies(actions);
    expect(rows.length).toBeLessThanOrEqual(actions.length);
    expect(rows.every(row => actions.includes(row))).toBe(true);
    expect(foldActionFamilies([])).toEqual([]);
  });
});

test.describe("implementationCount", () => {
  test("counts the orgs holding a copy, each once", () => {
    expect(implementationCount([])).toBe(0);
    expect(implementationCount(["x"])).toBe(1);
    expect(implementationCount(["x", "y", "z"])).toBe(3);
    // One org with a copy in each of two roadmap versions is one implementation
    expect(implementationCount(["x", "x", "y"])).toBe(2);
  });
});

test.describe("the family in an action list follows the viewer", () => {
  const viewers = { anonymous: contexts.anonymous, orgless: contexts.orgless, member: contexts.member, manager: contexts.manager, superAdmin: contexts.superAdmin };

  test("every copy is counted, the hidden ones too, and only its org is read", () => {
    // No visibility filter: the number is the same for every viewer
    expect(countedCopiesSelection).toEqual({ select: { org_id: true } });
    expect(countedCopiesSelection).not.toHaveProperty("where");
  });

  for (const [viewer, ctx] of Object.entries(viewers)) {
    test(`the counted copies are the same for everyone (${viewer})`, () => {
      expect(actionFamilySelection(ctx).derived_actions).toEqual(countedCopiesSelection);
    });

    test(`a hidden original is not named (${viewer})`, () => {
      expect(actionFamilySelection(ctx).origin_action.where).toEqual(visibleActionsWHERE(ctx));
    });

    test(`every list reads the family the same way (${viewer})`, () => {
      const family = actionFamilySelection(ctx);
      expect(actionSummarySelection(ctx)).toMatchObject(family);
      expect(roadmapIterationInclusionSelection(ctx).actions.include).toMatchObject(family);
    });
  }

  test("a visitor's filter is not a member's", () => {
    // Guards the original's filter above against one that ignores the viewer
    expect(actionFamilySelection(contexts.anonymous).origin_action.where).not.toEqual(actionFamilySelection(contexts.member).origin_action.where);
  });

  test("a reader delivers the number, not the copies it was counted from", () => {
    // An original with three copies in two orgs, one of them hidden from the viewer: all are counted
    const row = { id: "a", origin_action_id: null, origin_action: null, derived_actions: [{ org_id: "x" }, { org_id: "y" }, { org_id: "hidden-org" }] };
    const delivered = withImplementations(row);
    expect(delivered).toEqual({ id: "a", origin_action_id: null, origin_action: null, implementations: 3 });
    // Nothing of the copies is left, not even the org of the hidden one
    expect(JSON.stringify(delivered)).not.toContain("hidden-org");
    // A copy has none of its own
    expect(withImplementations({ id: "a1", origin_action_id: "a", derived_actions: [] })).toEqual({ id: "a1", origin_action_id: "a", implementations: 0 });
  });
});
