/**
 * The workshops whose action lists have been imported (scripts/prisma/import-workshop-actions.ts),
 * with the orgs each one's actions were created for. Shared with the script that gives a workshop's
 * actions originals (scripts/prisma/plan-workshop-originals.ts), which derives the same ids.
 */
import type { Workshop, WorkshopOrg } from "./workshopImport";

/** Never change a key once a plan has been applied: every generated id derives from the workshop's and the org's. */
export const workshops: Record<string, { workshop: Workshop, orgs: WorkshopOrg[] }> = {
  "boden-lulea": {
    workshop: {
      key: "ws-viable-cities-boden-lulea-2026-03-11",
      tag: "WS Boden-Luleå",
      roadmapName: org => `WS Viable Cities – workshop Boden och Luleå 2026-03-11 (${org.actor})`,
      roadmapDescription: "Åtgärdsförslag från den gemensamma Viable Cities-workshopen för Boden och Luleå den 11 mars 2026, grupperade efter område och den målbana varje åtgärd är tänkt att påverka. Åtgärderna är förslag från workshopen, inte beslutade åtgärder.",
      iterationDescription: "Importerad från workshopens sammanställning. Utkast tills någon har gått igenom och publicerat.",
    },
    orgs: [
      {
        key: "lulea",
        id: "40d179aa-3782-4f05-b690-b90783ab36c2",
        // Named "Luleå" when the plan was applied (2026-12-04), renamed since
        name: "Luleå Kommun",
        actor: "Luleå",
        geoAreaCode: "2580",
        // Luleå has no ansvariga; this group is what gives its members edit access to the org's other draft roadmap
        editorGroup: "lulea.se",
        // "Viable Cities-färdplan utifrån Koordinerad klimatomställning", a draft
        goalRoadmapIds: ["b7c292fd-4298-46d7-a61d-afa044dffa15"],
      },
      {
        key: "boden",
        id: "bcce9931-a7a0-11f1-b6cc-92000701dd1f",
        name: "Bodens kommun",
        actor: "Boden",
        geoAreaCode: "2582",
        editorGroup: null,
        // Boden's scaled copy of the national scenario is public by URL, so it is opt-in (--goal-roadmap)
        goalRoadmapIds: [],
      },
    ],
  },
  "sundsvall": {
    workshop: {
      key: "ws-sundsvall-bygg-anlaggning-2026-12-09",
      tag: "WS Sundsvall",
      roadmapName: org => `WS Bygg och anläggning – workshop ${org.actor} 2026-12-09`,
      roadmapDescription: "Underlag till workshopen om bygg och anläggning i Sundsvall den 9 december 2026: nationella målbanor ur Energimyndighetens scenario Lokal miljöhänsyn som rör bygg och anläggning, skalade till Sundsvall, och åtgärdsförslag kopplade till dem. Åtgärderna är förslag hämtade från Viable Cities-workshopen för Boden och Luleå och från Uppsalas och Enköpings åtgärdslistor, inte beslutade åtgärder i Sundsvall.",
      iterationDescription: "Sammanställd inför workshopen. Målbanorna är skalade kopior av de nationella, åtgärderna är förslag att utgå från.",
    },
    orgs: [
      {
        key: "sundsvall",
        id: "a101b3f0-f576-4f1f-8b5a-1b06aa4feea4",
        name: "Sundsvall Kommun",
        actor: "Sundsvall",
        geoAreaCode: "2281",
        // No grant: the org has no ansvariga, so only super admins edit until one is appointed (or the group "sundsvall.se" is given RW)
        editorGroup: null,
        goalRoadmapIds: [],
      },
    ],
  },
};
