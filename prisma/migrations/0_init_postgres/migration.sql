-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "RoadmapType" AS ENUM ('NATIONAL', 'REGIONAL', 'MUNICIPAL', 'LOCAL', 'ORGANIZATIONAL', 'OTHER');

-- CreateEnum
CREATE TYPE "ActionImpactType" AS ENUM ('PERCENT', 'ABSOLUTE', 'DELTA');

-- CreateEnum
CREATE TYPE "AccessLevel" AS ENUM ('RO', 'RW');

-- CreateEnum
CREATE TYPE "OrgRole" AS ENUM ('GUEST', 'MEMBER', 'MANAGER');

-- CreateEnum
CREATE TYPE "OrgType" AS ENUM ('MUNICIPAL_ADMINISTRATION', 'MUNICIPAL_COMPANY', 'ASSOCIATION', 'AUTHORITY', 'TRADE_ORGANISATION', 'LIMITED_COMPANY');

-- CreateEnum
CREATE TYPE "ProcessStep" AS ENUM ('INDICATORS', 'GOALS', 'BASELINE', 'ACTIONS', 'DECISION');

-- CreateEnum
CREATE TYPE "Sharing" AS ENUM ('GROUPS', 'ORG', 'PUBLIC');

-- CreateEnum
CREATE TYPE "IterationStatus" AS ENUM ('DRAFT', 'PUBLISHED');

-- CreateEnum
CREATE TYPE "GoalListing" AS ENUM ('LISTED', 'UNLISTED', 'FEATURED');

-- CreateEnum
CREATE TYPE "ActionFieldType" AS ENUM ('PARAGRAPH', 'DATE', 'SHORT');

-- CreateEnum
CREATE TYPE "GeoAreaType" AS ENUM ('NATION', 'COUNTY', 'MUNICIPALITY');

-- CreateTable
CREATE TABLE "GeoAreas" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "GeoAreaType" NOT NULL,
    "parent_code" TEXT,

    CONSTRAINT "GeoAreas_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "Roadmaps" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "actor" TEXT,
    "geo_area_code" TEXT,
    "type" "RoadmapType" NOT NULL DEFAULT 'OTHER',
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "parent_roadmap_id" TEXT,
    "author_id" TEXT,
    "access_control_id" TEXT NOT NULL,

    CONSTRAINT "Roadmaps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RoadmapIterations" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "description" TEXT,
    "roadmap_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "target_version" INTEGER,
    "status" "IterationStatus" NOT NULL DEFAULT 'DRAFT',
    "published_at" TIMESTAMP(3),
    "author_id" TEXT,

    CONSTRAINT "RoadmapIterations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Goals" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "name" TEXT,
    "description" TEXT,
    "indicator_parameter" TEXT NOT NULL,
    "listing" "GoalListing" NOT NULL DEFAULT 'LISTED',
    "data_series_id" TEXT,
    "baseline_id" TEXT,
    "historical_id" TEXT,
    "author_id" TEXT,
    "roadmap_iteration_id" TEXT NOT NULL,

    CONSTRAINT "Goals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DataSeries" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "org_id" TEXT NOT NULL,
    "author_id" TEXT,
    "unit" TEXT DEFAULT '',
    "recipe_used_id" TEXT NOT NULL,

    CONSTRAINT "DataSeries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DateRecords" (
    "timestamp" DATE NOT NULL,
    "value" DOUBLE PRECISION NOT NULL,
    "data_series_id" TEXT NOT NULL,

    CONSTRAINT "DateRecords_pkey" PRIMARY KEY ("data_series_id","timestamp")
);

-- CreateTable
CREATE TABLE "Recipes" (
    "id" TEXT NOT NULL,
    "recipe" JSON NOT NULL,
    "org_id" TEXT NOT NULL,

    CONSTRAINT "Recipes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GoalLikes" (
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "goal_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,

    CONSTRAINT "GoalLikes_pkey" PRIMARY KEY ("goal_id","user_id")
);

-- CreateTable
CREATE TABLE "GoalLikeAspects" (
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "goal_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "aspect" VARCHAR(64) NOT NULL,

    CONSTRAINT "GoalLikeAspects_pkey" PRIMARY KEY ("goal_id","user_id","aspect")
);

-- CreateTable
CREATE TABLE "GoalTags" (
    "name" TEXT NOT NULL,

    CONSTRAINT "GoalTags_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "Actions" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "org_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "indicator_parameter" VARCHAR(1024) NOT NULL,
    "start_year" INTEGER,
    "end_year" INTEGER,
    "roadmap_iteration_id" TEXT,
    "parent_action_id" TEXT,
    "origin_action_id" TEXT,
    "author_id" TEXT,

    CONSTRAINT "Actions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ActionFields" (
    "id" TEXT NOT NULL,
    "action_id" TEXT NOT NULL,
    "header" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "type" "ActionFieldType" NOT NULL DEFAULT 'PARAGRAPH',
    "order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ActionFields_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Effects" (
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "data_series_id" TEXT,
    "impact_type" "ActionImpactType" NOT NULL DEFAULT 'ABSOLUTE',
    "action_id" TEXT NOT NULL,
    "goal_id" TEXT NOT NULL,

    CONSTRAINT "Effects_pkey" PRIMARY KEY ("action_id","goal_id")
);

-- CreateTable
CREATE TABLE "Comments" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "comment_text" TEXT NOT NULL,
    "author_id" TEXT,
    "action_id" TEXT,
    "goal_id" TEXT,
    "roadmap_iteration_id" TEXT,
    "roadmap_id" TEXT,

    CONSTRAINT "Comments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Attachments" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "name" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "content_type" TEXT NOT NULL,
    "author_id" TEXT,
    "action_id" TEXT,
    "goal_id" TEXT,
    "roadmap_iteration_id" TEXT,

    CONSTRAINT "Attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Orgs" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "domain" TEXT,
    "geo_area_code" TEXT,
    "banner_updated_at" TIMESTAMP(3),
    "description" TEXT,
    "org_type" "OrgType",
    "contact_email" TEXT,
    "website" TEXT,
    "focus_step" "ProcessStep",
    "focus_period" VARCHAR(60),

    CONSTRAINT "Orgs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LoginTokens" (
    "token_hash" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "remember" BOOLEAN NOT NULL DEFAULT false,
    "redirect" TEXT,

    CONSTRAINT "LoginTokens_pkey" PRIMARY KEY ("token_hash")
);

-- CreateTable
CREATE TABLE "GuestInvites" (
    "token" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "org_id" TEXT NOT NULL,
    "invited_by_id" TEXT,

    CONSTRAINT "GuestInvites_pkey" PRIMARY KEY ("token")
);

-- CreateTable
CREATE TABLE "Groups" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "org_id" TEXT NOT NULL,

    CONSTRAINT "Groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgMemberships" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "org_id" TEXT NOT NULL,
    "role" "OrgRole" NOT NULL DEFAULT 'MEMBER',
    "role_changed_at" TIMESTAMP(3),
    "role_changed_by_id" TEXT,

    CONSTRAINT "OrgMemberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GroupMemberships" (
    "membership_id" TEXT NOT NULL,
    "org_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,

    CONSTRAINT "GroupMemberships_pkey" PRIMARY KEY ("membership_id","group_id")
);

-- CreateTable
CREATE TABLE "AccessControls" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "org_id" TEXT NOT NULL,
    "sharing" "Sharing" NOT NULL DEFAULT 'ORG',

    CONSTRAINT "AccessControls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccessGrants" (
    "access_control_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "org_id" TEXT NOT NULL,
    "access_level" "AccessLevel" NOT NULL DEFAULT 'RO',

    CONSTRAINT "AccessGrants_pkey" PRIMARY KEY ("access_control_id","group_id")
);

-- CreateTable
CREATE TABLE "Users" (
    "id" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "username_lower" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "first_name" TEXT,
    "last_name" TEXT,
    "is_verified" BOOLEAN NOT NULL DEFAULT false,
    "session_version" INTEGER NOT NULL DEFAULT 0,
    "is_super_admin" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "Users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "_inheritance_suggestions" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_inheritance_suggestions_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_source_data_series" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_source_data_series_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_goal_tags" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_goal_tags_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateIndex
CREATE INDEX "GeoAreas_name_idx" ON "GeoAreas"("name");

-- CreateIndex
CREATE UNIQUE INDEX "RoadmapIterations_roadmap_id_version_key" ON "RoadmapIterations"("roadmap_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "Goals_data_series_id_key" ON "Goals"("data_series_id");

-- CreateIndex
CREATE UNIQUE INDEX "Goals_baseline_id_key" ON "Goals"("baseline_id");

-- CreateIndex
CREATE UNIQUE INDEX "Goals_historical_id_key" ON "Goals"("historical_id");

-- CreateIndex
CREATE UNIQUE INDEX "DataSeries_recipe_used_id_key" ON "DataSeries"("recipe_used_id");

-- CreateIndex
CREATE INDEX "GoalLikes_user_id_idx" ON "GoalLikes"("user_id");

-- CreateIndex
CREATE INDEX "Actions_origin_action_id_idx" ON "Actions"("origin_action_id");

-- CreateIndex
CREATE UNIQUE INDEX "Effects_data_series_id_key" ON "Effects"("data_series_id");

-- CreateIndex
CREATE UNIQUE INDEX "Attachments_storage_key_key" ON "Attachments"("storage_key");

-- CreateIndex
CREATE UNIQUE INDEX "Orgs_name_key" ON "Orgs"("name");

-- CreateIndex
CREATE UNIQUE INDEX "Orgs_domain_key" ON "Orgs"("domain");

-- CreateIndex
CREATE UNIQUE INDEX "LoginTokens_email_key" ON "LoginTokens"("email");

-- CreateIndex
CREATE UNIQUE INDEX "GuestInvites_org_id_email_key" ON "GuestInvites"("org_id", "email");

-- CreateIndex
CREATE UNIQUE INDEX "Groups_org_id_name_key" ON "Groups"("org_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "Groups_id_org_id_key" ON "Groups"("id", "org_id");

-- CreateIndex
CREATE UNIQUE INDEX "OrgMemberships_user_id_org_id_key" ON "OrgMemberships"("user_id", "org_id");

-- CreateIndex
CREATE UNIQUE INDEX "OrgMemberships_id_org_id_key" ON "OrgMemberships"("id", "org_id");

-- CreateIndex
CREATE UNIQUE INDEX "AccessControls_id_org_id_key" ON "AccessControls"("id", "org_id");

-- CreateIndex
CREATE UNIQUE INDEX "Users_username_key" ON "Users"("username");

-- CreateIndex
CREATE UNIQUE INDEX "Users_username_lower_key" ON "Users"("username_lower");

-- CreateIndex
CREATE UNIQUE INDEX "Users_email_key" ON "Users"("email");

-- CreateIndex
CREATE INDEX "_inheritance_suggestions_B_index" ON "_inheritance_suggestions"("B");

-- CreateIndex
CREATE INDEX "_source_data_series_B_index" ON "_source_data_series"("B");

-- CreateIndex
CREATE INDEX "_goal_tags_B_index" ON "_goal_tags"("B");

-- AddForeignKey
ALTER TABLE "GeoAreas" ADD CONSTRAINT "GeoAreas_parent_code_fkey" FOREIGN KEY ("parent_code") REFERENCES "GeoAreas"("code") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Roadmaps" ADD CONSTRAINT "Roadmaps_geo_area_code_fkey" FOREIGN KEY ("geo_area_code") REFERENCES "GeoAreas"("code") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Roadmaps" ADD CONSTRAINT "Roadmaps_parent_roadmap_id_fkey" FOREIGN KEY ("parent_roadmap_id") REFERENCES "Roadmaps"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Roadmaps" ADD CONSTRAINT "Roadmaps_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "Users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Roadmaps" ADD CONSTRAINT "Roadmaps_access_control_id_fkey" FOREIGN KEY ("access_control_id") REFERENCES "AccessControls"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoadmapIterations" ADD CONSTRAINT "RoadmapIterations_roadmap_id_fkey" FOREIGN KEY ("roadmap_id") REFERENCES "Roadmaps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RoadmapIterations" ADD CONSTRAINT "RoadmapIterations_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "Users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Goals" ADD CONSTRAINT "Goals_data_series_id_fkey" FOREIGN KEY ("data_series_id") REFERENCES "DataSeries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Goals" ADD CONSTRAINT "Goals_baseline_id_fkey" FOREIGN KEY ("baseline_id") REFERENCES "DataSeries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Goals" ADD CONSTRAINT "Goals_historical_id_fkey" FOREIGN KEY ("historical_id") REFERENCES "DataSeries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Goals" ADD CONSTRAINT "Goals_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "Users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Goals" ADD CONSTRAINT "Goals_roadmap_iteration_id_fkey" FOREIGN KEY ("roadmap_iteration_id") REFERENCES "RoadmapIterations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataSeries" ADD CONSTRAINT "DataSeries_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "Orgs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataSeries" ADD CONSTRAINT "DataSeries_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "Users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataSeries" ADD CONSTRAINT "DataSeries_recipe_used_id_fkey" FOREIGN KEY ("recipe_used_id") REFERENCES "Recipes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DateRecords" ADD CONSTRAINT "DateRecords_data_series_id_fkey" FOREIGN KEY ("data_series_id") REFERENCES "DataSeries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Recipes" ADD CONSTRAINT "Recipes_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "Orgs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoalLikes" ADD CONSTRAINT "GoalLikes_goal_id_fkey" FOREIGN KEY ("goal_id") REFERENCES "Goals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoalLikes" ADD CONSTRAINT "GoalLikes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "Users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoalLikeAspects" ADD CONSTRAINT "GoalLikeAspects_goal_id_user_id_fkey" FOREIGN KEY ("goal_id", "user_id") REFERENCES "GoalLikes"("goal_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Actions" ADD CONSTRAINT "Actions_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "Orgs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Actions" ADD CONSTRAINT "Actions_roadmap_iteration_id_fkey" FOREIGN KEY ("roadmap_iteration_id") REFERENCES "RoadmapIterations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Actions" ADD CONSTRAINT "Actions_parent_action_id_fkey" FOREIGN KEY ("parent_action_id") REFERENCES "Actions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Actions" ADD CONSTRAINT "Actions_origin_action_id_fkey" FOREIGN KEY ("origin_action_id") REFERENCES "Actions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Actions" ADD CONSTRAINT "Actions_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "Users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ActionFields" ADD CONSTRAINT "ActionFields_action_id_fkey" FOREIGN KEY ("action_id") REFERENCES "Actions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Effects" ADD CONSTRAINT "Effects_data_series_id_fkey" FOREIGN KEY ("data_series_id") REFERENCES "DataSeries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Effects" ADD CONSTRAINT "Effects_action_id_fkey" FOREIGN KEY ("action_id") REFERENCES "Actions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Effects" ADD CONSTRAINT "Effects_goal_id_fkey" FOREIGN KEY ("goal_id") REFERENCES "Goals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Comments" ADD CONSTRAINT "Comments_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "Users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Comments" ADD CONSTRAINT "Comments_action_id_fkey" FOREIGN KEY ("action_id") REFERENCES "Actions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Comments" ADD CONSTRAINT "Comments_goal_id_fkey" FOREIGN KEY ("goal_id") REFERENCES "Goals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Comments" ADD CONSTRAINT "Comments_roadmap_iteration_id_fkey" FOREIGN KEY ("roadmap_iteration_id") REFERENCES "RoadmapIterations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Comments" ADD CONSTRAINT "Comments_roadmap_id_fkey" FOREIGN KEY ("roadmap_id") REFERENCES "Roadmaps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Attachments" ADD CONSTRAINT "Attachments_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "Users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Attachments" ADD CONSTRAINT "Attachments_action_id_fkey" FOREIGN KEY ("action_id") REFERENCES "Actions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Attachments" ADD CONSTRAINT "Attachments_goal_id_fkey" FOREIGN KEY ("goal_id") REFERENCES "Goals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Attachments" ADD CONSTRAINT "Attachments_roadmap_iteration_id_fkey" FOREIGN KEY ("roadmap_iteration_id") REFERENCES "RoadmapIterations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Orgs" ADD CONSTRAINT "Orgs_geo_area_code_fkey" FOREIGN KEY ("geo_area_code") REFERENCES "GeoAreas"("code") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GuestInvites" ADD CONSTRAINT "GuestInvites_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "Orgs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GuestInvites" ADD CONSTRAINT "GuestInvites_invited_by_id_fkey" FOREIGN KEY ("invited_by_id") REFERENCES "Users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Groups" ADD CONSTRAINT "Groups_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "Orgs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgMemberships" ADD CONSTRAINT "OrgMemberships_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "Users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgMemberships" ADD CONSTRAINT "OrgMemberships_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "Orgs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgMemberships" ADD CONSTRAINT "OrgMemberships_role_changed_by_id_fkey" FOREIGN KEY ("role_changed_by_id") REFERENCES "Users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupMemberships" ADD CONSTRAINT "GroupMemberships_membership_id_org_id_fkey" FOREIGN KEY ("membership_id", "org_id") REFERENCES "OrgMemberships"("id", "org_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupMemberships" ADD CONSTRAINT "GroupMemberships_group_id_org_id_fkey" FOREIGN KEY ("group_id", "org_id") REFERENCES "Groups"("id", "org_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessControls" ADD CONSTRAINT "AccessControls_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "Orgs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessGrants" ADD CONSTRAINT "AccessGrants_access_control_id_org_id_fkey" FOREIGN KEY ("access_control_id", "org_id") REFERENCES "AccessControls"("id", "org_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessGrants" ADD CONSTRAINT "AccessGrants_group_id_org_id_fkey" FOREIGN KEY ("group_id", "org_id") REFERENCES "Groups"("id", "org_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_inheritance_suggestions" ADD CONSTRAINT "_inheritance_suggestions_A_fkey" FOREIGN KEY ("A") REFERENCES "Goals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_inheritance_suggestions" ADD CONSTRAINT "_inheritance_suggestions_B_fkey" FOREIGN KEY ("B") REFERENCES "Recipes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_source_data_series" ADD CONSTRAINT "_source_data_series_A_fkey" FOREIGN KEY ("A") REFERENCES "DataSeries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_source_data_series" ADD CONSTRAINT "_source_data_series_B_fkey" FOREIGN KEY ("B") REFERENCES "Recipes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_goal_tags" ADD CONSTRAINT "_goal_tags_A_fkey" FOREIGN KEY ("A") REFERENCES "GoalTags"("name") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_goal_tags" ADD CONSTRAINT "_goal_tags_B_fkey" FOREIGN KEY ("B") REFERENCES "Goals"("id") ON DELETE CASCADE ON UPDATE CASCADE;
