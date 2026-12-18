import type { IterationStatus, OrgRole, Prisma, GeoAreaType, RoadmapType } from "@/lib/prisma/generated";
import type { accessControlSelection, actionInclusionSelection, actionSummarySelection, clientSafeDataSeriesSelection, clientSafeGoalSelection, clientSafeMultiRoadmapSelection, clientSafeRoadmapIterationSelection, effectInclusionSelection, goalInclusionSelection, multiRoadmapInclusionSelection, nameSelector, recipeSelector, relatedGoalSelection, roadmapInclusionSelection, roadmapIterationInclusionSelection, siblingGoalSelection, userInfoSelector } from "@/fetchers/inclusionSelectors";
import type { UnitFlags } from "@/types/enums";
import type { DataSeriesVariable, ExternalVariable, SerializedRecipe } from "@/functions/recipe/types";

/** The access control record shape consumed by accessChecker, as selected by `accessControlSelection`. */
export type AccessControlInfo = Prisma.AccessControlsGetPayload<{
  select: typeof accessControlSelection
}>;

/** An object that implements the AccessControlled interface can be checked with the accessChecker function. */
export type AccessControlled = {
  access_control: AccessControlInfo,
  /**
   * Present when checking a roadmap version (or something inheriting from one):
   * DRAFT requires edit access to see at all. Omitted (a roadmap itself) means no such gate.
   */
  status?: IterationStatus,
};

/**
 * A type used by the breadcrumbs component to display the names of objects rather than their UUIDs.
 */
export type GenericEntry = (
  {
    // Actions and Roadmaps
    id: string,
    name: string,
    indicator_parameter?: never,
    roadmap?: never,
  } |
  {
    // Goals
    id: string,
    name?: string | null,
    indicator_parameter: string,
    roadmap?: never,
  } |
  {
    // RoadmapIterations
    id: string,
    name?: never,
    indicator_parameter?: never,
    roadmap: { name: string },
  }
);

/** The return type of JSON.parse */
export type JSONValue = Partial<{ [key: string]: JSONValue }> | JSONValue[] | string | number | boolean | null;

// Usually part of an array with the type NameObject[]
export type NameObject = Prisma.RoadmapsGetPayload<{
  select: typeof nameSelector
}>;

export type Roadmap = Prisma.RoadmapsGetPayload<{
  include: typeof roadmapInclusionSelection
}>;

/** A roadmap version as `roadmapIterationInclusionSelection` reads it */
export type RoadmapIterationRow = Prisma.RoadmapIterationsGetPayload<{
  include: ReturnType<typeof roadmapIterationInclusionSelection>
}>;

/** A roadmap version as its readers return it: its actions carry their number of implementations */
export type RoadmapIteration = Omit<RoadmapIterationRow, "actions"> & {
  actions: WithImplementations<RoadmapIterationRow["actions"][number]>[],
};

export type ClientRoadmapIteration = Prisma.RoadmapIterationsGetPayload<{
  select: ReturnType<typeof clientSafeRoadmapIterationSelection>
}>;

// Will usually be part of an array with the type MultiRoadmapInstance[]
export type MultiRoadmapInstance = Prisma.RoadmapIterationsGetPayload<{
  include: typeof multiRoadmapInclusionSelection
}>;

// Will usually be part of an array with the type ClientMultiRoadmapInstance[]
export type ClientMultiRoadmapInstance = Prisma.RoadmapIterationsGetPayload<{
  select: typeof clientSafeMultiRoadmapSelection
}>;

export type Goal = Prisma.GoalsGetPayload<{
  include: ReturnType<typeof goalInclusionSelection>
}>;

/** A goal as `getOneGoal` returns it */
export type GoalWithHiddenEffects = Goal & {
  /**
   * How many effects on the goal are left out of `effects` (and of `_count.effects`) because
   * the viewer may not see their action. Only the number is known.
   */
  hidden_effect_count: number,
};

/** A parent or child goal on the goal page, see `relatedGoalSelection`. */
export type RelatedGoal = Prisma.GoalsGetPayload<{
  select: ReturnType<typeof relatedGoalSelection>
}>;

/** A sibling candidate on the goal page, see `siblingGoalSelection`. */
export type SiblingGoal = Prisma.GoalsGetPayload<{
  select: typeof siblingGoalSelection
}>;

/** The least a stored series needs to be plotted or turned into DateValues. */
export type PlottedSeries = {
  unit: string | null,
  values: { timestamp: Date, value: number }[],
};

export type ClientGoal = Prisma.GoalsGetPayload<{
  select: ReturnType<typeof clientSafeGoalSelection>
}>;

export type Action = Prisma.ActionsGetPayload<{
  include: ReturnType<typeof actionInclusionSelection>
}>;

/**
 * An action as its reader returns it once the counted copies (`actionFamilySelection`) have
 * become a number (`withImplementations`).
 */
type WithImplementations<T> = Omit<T, "derived_actions"> & {
  /** For an original: how many orgs hold a copy, seen by the viewer or not (`implementationCount`) */
  implementations: number,
};

/**
 * What a list row knows of an action's family. `origin_action` is the original of a copy when
 * the viewer may see it: null for an original, and for a copy of a hidden one.
 */
export type ActionFamilyInfo = Pick<ActionSummary, "id" | "origin_action_id" | "origin_action" | "implementations">;

/** An action as the action list shows it */
export type ActionSummary = WithImplementations<Prisma.ActionsGetPayload<{
  select: ReturnType<typeof actionSummarySelection>
}>>;

export type Effect = Prisma.EffectsGetPayload<{
  include: ReturnType<typeof effectInclusionSelection>
}>;

export type UserInfo = Prisma.UsersGetPayload<{
  select: typeof userInfoSelector
}>;

export type DataSeries = Prisma.DataSeriesGetPayload<{
  select: typeof clientSafeDataSeriesSelection
}>;

export type DBRecipe = Prisma.RecipesGetPayload<{
  select: typeof recipeSelector,
}>;

/** The goal fields `goalsToTree` needs, and that its consumers render. */
export type GoalTreeEntry = Pick<Goal, "id" | "name" | "indicator_parameter" | "data_series">;

/** A nested tree of goals keyed by the segments of their indicator parameters. */
export type GoalTree = { [key: string]: GoalTree | GoalTreeEntry };

/**
 * The information we store in our session cookie.
 * Org/group memberships are deliberately NOT stored here: managers can edit groups
 * and grants at any time, so memberships are fetched fresh per request (as a
 * `UserAccessContext`) instead of being frozen into the cookie until re-login.
 */
export type LoginData = {
  user?: {
    id: string;
    username: string;
    isLoggedIn?: boolean;
    /**
     * Whether the user acts as a super admin. As stored in the cookie this is
     * `Users.is_super_admin` at login; `getSession()` hands out the *effective* value,
     * false while {@link superAdminSuspended} is set.
     */
    isSuperAdmin?: boolean;
    /** The super admin switched their powers off for this browser session (POST /api/user/privileges); a new login clears it. */
    superAdminSuspended?: boolean;
    /** Not stored: set by `getSession()` to the raw super-admin flag, so the toggle stays reachable while suspended. */
    canToggleSuperAdmin?: boolean;
    /** The login was made with "remember me"; re-saving the cookie keeps that lifetime. Absent on older cookies. */
    remember?: boolean;
    /** `Users.session_version` when this session was issued; a mismatch means the user logged out everywhere since. Absent on sessions issued before the field existed (treated as 0). */
    sessionVersion?: number;
  };
};

/**
 * A user's org and group memberships, fetched per request and consumed by
 * accessChecker together with an `AccessControlled` item.
 */
export type UserAccessContext = {
  id: string;
  username: string;
  isSuperAdmin: boolean;
  memberships: {
    orgId: string;
    role: OrgRole;
    groupIds: string[];
  }[];
};

/**
 * `"" -> MISSING_UNIT`
 * `null -> UNITLESS`
 * `string -> the string itself`
 */
export type Unit = string & { __unitStringBrand: never } | typeof UnitFlags[keyof typeof UnitFlags];
export type ISOIshDate = `${number}-${number}-${number}T00:00:00${`.000` | ``}Z`;
export type DateValues = Record<ISOIshDate, number>;
export type DateValuesWithUnit = { dateValues: DateValues, unit: Unit };

/** A geo area as carried around the UI: the SCB area code, its name, and which level it is. */
export type GeoAreaRef = { code: string, name: string, type: GeoAreaType };

/**
 * A series handed to the goal form to start a goal from, e.g. a browsable
 * historical series resolved from a link (see `resolveSeriesRef`). The
 * variable reads the series the way a recipe would (an external source today;
 * a stored data series once a data lab publishes its own), so the form can seed
 * both the historical data and the goal's recipe with it.
 */
export type PrefilledSeries = {
  name: string;
  /** Display unit as declared by the source, if it has one. */
  unit: string | null;
  variable: ExternalVariable | DataSeriesVariable;
  /** The series' values when known at resolve time (the variable still reads them from the source) */
  dateValues?: DateValues;
};

/**
 * Everything the goal creation form is started with from a link (see
 * `getGoalPrefill`): a series for the historical section, the series the
 * suggested methods scale, and, when a goal is being copied, its fields and a
 * national reference for scaling it down to the org's area.
 */
export type GoalPrefill = {
  /** Seeds the historical section (a copied goal's local statistic); absent when a goal is copied as is */
  historical?: PrefilledSeries;
  /** What the suggested methods scale: the historical series itself, or a copied goal's data series */
  parent: PrefilledSeries;
  /** Methods stored on the copied goal (`Goals.recipe_suggestions`), serialized; shown instead of the defaults */
  storedSuggestions?: SerializedRecipe[];
  /** The goal being copied, if any: its fields seed the form, and its id goes with the created goal (see `GoalCreateFull.copiedFromGoalId`) */
  copy?: {
    id: string;
    name: string | null;
    description: string | null;
    indicatorParameter: string;
  };
  /** The copied goal's roadmap area, the "from" side of an area-ratio scaling */
  sourceGeoArea?: GeoAreaRef;
  /** The copied goal's roadmap type: only goals of national scenarios (the seeded LEAP scenarios) get the LEAP scaling methods */
  sourceRoadmapType?: RoadmapType;
  /**
   * For a copied goal the curated catalog can measure locally: the local
   * statistic per geo area code of the roadmaps the user can copy into, so the
   * form can switch history and scaling to the target roadmap's area
   */
  byArea?: Record<string, { historical: PrefilledSeries, localReference: NonNullable<GoalPrefill["localReference"]> }>;
  /**
   * The local statistic a copied goal's trajectory is scaled to:
   * `local(latest) * goal / goal(year)`, the two joined at the year of the
   * local series' latest value, so the copy follows the goal's development
   * from the local level and is in the statistic's own unit (the goal's unit
   * cancels out, which sidesteps mislabeled units)
   */
  localReference?: {
    series: PrefilledSeries;
    /** The year of the series' latest value */
    year: number;
    /** The copied goal's value that year (or the nearest year it has) */
    goalValue: number;
  };
};
