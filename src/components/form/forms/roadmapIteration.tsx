'use client';

import { useFormTimestamp } from "./useFormTimestamp";
import formSubmitter from "@/functions/formSubmitter";
import { csvToGoalList, parseGoalCsv } from "@/functions/parseGoalCsv";
import type { GoalCreateFull, Roadmap, RoadmapIteration, RoadmapIterationCreateInput, RoadmapIterationUpdateInput } from "@/types";
import { useEffect, useMemo, useRef, useState } from "react";
import styles from '../forms.module.css';
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import SelectSingleSearch from "../elements/combobox/selectSingleSearch";
import TextEditor from "../elements/textEditor/editor";
import { IconEye, IconPencil, IconUpload } from "@tabler/icons-react";
import { IterationStatus } from "@/lib/prisma/generated";
import { isIterationStatus } from "@/types/typeguards";
import { useToast } from "@/components/generic/toast/toastContext.use";
import { useRouter } from "next/navigation";
import { RoadmapIterationFormName } from "@/types/form-names";
import { acceptableFiles, chosenFiles, thenAttach } from "@/components/attachments/uploadAttachments";
import CreateAttachmentsFieldset from "@/components/attachments/createAttachmentsFieldset";
import { roadmapPickerLabel } from "@/functions/roadmapName";
import HydratedForm from "@/components/form/hydratedForm";

function checkForBadDecoding(csv: string[][], t: TFunction, addToast: (text: string, type: 'success' | 'error' | 'warning') => void) {
  if (csv.some((row) => row.some((cell) => cell.includes("�")))) {
    addToast(t("forms:roadmap_iteration.bad_decoding"), "warning");
  }
}

// TODO: Still need to clean this up a bit
export default function RoadmapIterationForm({
  roadmapAlternatives,
  currentIteration,
  defaultRoadmapId,
}: {
  /** Roadmaps the user can create iterations under */
  roadmapAlternatives?: (Pick<Roadmap, "id" | "name" | "parent_roadmap_id" | "geo_area" | "access_control"> & {
    iterations: { id: string, version: number }[],
  })[],
  currentIteration?: RoadmapIteration,
  defaultRoadmapId?: string,
}) {
  const { t, i18n } = useTranslation(["forms", "common", "components"]);
  const descriptionRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  const { addToast } = useToast();

  const [currentFile, setCurrentFile] = useState<File | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const timestamp = useFormTimestamp();
  // New iterations start as drafts
  const initialStatus: IterationStatus = currentIteration?.status ?? IterationStatus.DRAFT;
  const [roadmapId, setRoadmapId] = useState<string>(currentIteration?.roadmap_id || defaultRoadmapId || "");
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const [targetVersion, setTargetVersion] = useState<number | null>(0);
  const roadmapTarget = useMemo(() => {
    // The roadmap that the parent roadmap works towards, if any
    return roadmapAlternatives?.find((parentRoadmap) => parentRoadmap.id === roadmapAlternatives?.find((roadmap) => roadmap.id === roadmapId)?.parent_roadmap_id);
  }, [roadmapId, roadmapAlternatives]);

  // Validate file when it changes
  useEffect(() => {
    if (!currentFile) return;
    if (currentFile) {
      setIsLoading(true);
      try {
        currentFile.arrayBuffer()
          .then((buffer) => parseGoalCsv(buffer))
          .then((csv) => {
            checkForBadDecoding(csv, t, addToast);
            return csvToGoalList(
              csv,
              () => addToast(t("forms:roadmap_iteration.scale_deprecated_extended"), "warning"),
              () => addToast(t("forms:roadmap_iteration.all_goals_hidden"), "warning"),
            );
          })
          .then(() => setIsLoading(false))
          .catch((err: unknown) => {
            // Shown here rather than thrown: nothing catches a rejection of this chain, so a file the parser
            // refuses would otherwise leave the form loading with no word on why
            addToast(t("forms:roadmap_iteration.file_read_error", { error: err instanceof Error ? err.message || t("forms:roadmap_iteration.unknown_error") : t("forms:roadmap_iteration.unknown_error") }), "error");
            setIsLoading(false);
          });
      }
      catch (err) {
        addToast(t("forms:roadmap_iteration.file_read_error", { error: err instanceof Error ? err.message || t("forms:roadmap_iteration.unknown_error") : t("forms:roadmap_iteration.unknown_error") }), "error");
        setIsLoading(false);
        return;
      }
    }
  }, [addToast, currentFile, t]);

  async function handleSubmit(event: React.ChangeEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!roadmapId && !currentIteration) { return; }

    // Documents chosen while creating are attached once the version exists. Refusals
    // stop the submit here, so a version isn't created with a file silently dropped.
    const notify = { t, language: i18n.language, addToast };
    const files = currentIteration ? [] : chosenFiles(new FormData(event.target).getAll(RoadmapIterationFormName.Attachments));
    const attachments = acceptableFiles(files, 0, notify);
    if (attachments?.length !== files.length) return;

    setIsLoading(true);

    const form = event.target.elements;
    const description = (form.namedItem("description") as HTMLInputElement | null)?.value ?? null;
    const statusValue = (form.namedItem("status") as RadioNodeList | null)?.value;
    const status: IterationStatus = isIterationStatus(statusValue) ? statusValue : IterationStatus.DRAFT;

    let goals: GoalCreateFull[] = [];
    if (currentFile) {
      try {
        goals = csvToGoalList(parseGoalCsv(await currentFile.arrayBuffer()), () => addToast(t("forms:roadmap_iteration.scale_deprecated"), "warning"));
      }
      catch (err) {
        setIsLoading(false);
        addToast(t("forms:roadmap_iteration.roadmap_version_creation_error", { error: err instanceof Error ? err.message || t("forms:roadmap_iteration.unknown_error") : t("forms:roadmap_iteration.unknown_error") }), "error");
        return;
      }
    }

    let formData: RoadmapIterationCreateInput | RoadmapIterationUpdateInput;
    if (currentIteration) {
      // Updating existing iteration
      formData = {
        iterationId: currentIteration.id,
        timestamp: timestamp,

        description: description ?? undefined,
        targetVersion: parseInt((form.namedItem('target-version') as HTMLSelectElement)?.value, 10) || null,
        status: status,

        roadmapId: undefined, // Can't change the roadmap after creation
        goals: goals,
      } satisfies RoadmapIterationUpdateInput;
    } else {
      // Creating new iteration
      formData = {
        iterationId: undefined,
        timestamp: undefined,

        description: description ?? null,
        targetVersion: parseInt((form.namedItem('target-version') as HTMLSelectElement)?.value, 10) || null,
        status: status,

        roadmapId: roadmapId,
        goals: goals,
      } satisfies RoadmapIterationCreateInput;
    }

    const formJSON = JSON.stringify(formData);

    if (attachments.length === 0) {
      formSubmitter('/api/roadmap-iteration', formJSON, currentIteration ? 'PUT' : 'POST', t, setIsLoading, undefined, undefined, undefined, addToast, (url) => router.push(url));
      return;
    }

    // With documents to attach, the version page is only shown once they have been sent
    formSubmitter('/api/roadmap-iteration', formJSON, 'POST', t, setIsLoading, undefined,
      thenAttach(attachments, notify, (url) => router.push(url), () => "../", () => setIsLoading(false)),
      undefined, addToast);
  }

  // Indexes for the data-position attribute in the legend elements
  let positionIndex = 1;

  const roadmapOptions = useMemo(() => {
    return (roadmapAlternatives ?? []).map(roadmap => ({
      name: roadmapPickerLabel(roadmap),
      value: roadmap.id,
    }));
  }, [roadmapAlternatives]);

  return (
    <HydratedForm onSubmit={(e: React.ChangeEvent<HTMLFormElement>) => {
      e.preventDefault();
      void handleSubmit(e);
    }}>
      {/* This hidden submit button prevents submitting by pressing enter, this avoids accidental submission in text inputs */}
      <input type="submit" disabled={true} className="display-none" aria-hidden={true} />

      {(!(currentIteration?.roadmap_id || defaultRoadmapId) || roadmapTarget?.iterations.length) ?

        <fieldset className={`${styles.timeLineFieldset} width-100`}>
          <legend data-position={positionIndex++} className={`${styles.timeLineLegend} font-weight-bold padding-block-125`}>{t("forms:roadmap_iteration.relationship_legend")}</legend>
          {/* Allow user to select parent roadmap if not already selected */}
          {!(currentIteration?.roadmap_id || defaultRoadmapId) ?
            <>
              <label id="parent-roadmap-label" htmlFor="parent-roadmap">{t("forms:roadmap_iteration.relationship_label")}</label> {/* TODO: Not capitalized properly due to issues in english translation */}
              <SelectSingleSearch
                props={{
                  required: true,
                  className: "margin-top-25 margin-bottom-100",
                  id: "parent-roadmap",
                  name: "parent-roadmap",
                  placeholder: `${t("common:tsx.select")}  ${t("common:roadmap_one")}`,
                }}
                onChange={(value) => value?.value ? setRoadmapId(value.value) : setRoadmapId("")}
                options={roadmapOptions}
              />

            </>
            : null
          }

          {roadmapTarget?.iterations.length ? <label>
            {t("forms:roadmap_iteration.roadmap_target_label", { targetName: roadmapTarget.name })}
            {/* A stored null target means "always latest" (the 0 option), so an existing version never reopens on the empty placeholder */}
            <select className="block margin-top-25 margin-bottom-100 width-100" name="target-version" id="target-version" required={true} defaultValue={currentIteration ? String(currentIteration.target_version ?? 0) : ""} onChange={(e) => setTargetVersion(parseInt(e.target.value, 10) || null)}>
              <option value="">{t("forms:roadmap_iteration.roadmap_target_no_chosen")}</option>
              <option value={0}>{t("forms:roadmap_iteration.roadmap_target_always_latest")}</option>
              {roadmapTarget.iterations.map((iteration) => {
                return (
                  <option key={iteration.version} value={iteration.version}>{`Version ${iteration.version}`}</option>
                );
              })}
            </select>
          </label> : null}
        </fieldset>
        : null
      }

      <fieldset className={`${styles.timeLineFieldset} width-100 ${positionIndex > 1 ? "margin-top-200" : ""}`}>
        <legend data-position={positionIndex++} className={`${styles.timeLineLegend} font-weight-bold padding-block-125`}>{t("forms:roadmap_iteration.roadmap_version_legend")}</legend>
        <label id="description-label">{t("forms:roadmap_iteration.roadmap_description")}</label>
        <TextEditor
          className="margin-top-25 margin-bottom-100" // TODO: Need label for texteditormenu
          id="description"
          ariaLabelledBy="description-label"
          placeholder={t("forms:text_editor_menu.default_placeholder")}
          editable={true}
          content={currentIteration ? currentIteration.description : ""}
          updater={(json) => descriptionRef.current ? descriptionRef.current.value = JSON.stringify(json) : null}
        />
        <input ref={descriptionRef} type="hidden" name="description" />

        {/* Status: draft (editors only) or published */}
        <fieldset className="margin-top-100 margin-bottom-100">
          <legend>{t("forms:roadmap_iteration.status")}</legend>
          {[
            {
              value: IterationStatus.DRAFT,
              id: "draft",
              icon: <IconPencil aria-hidden="true" width={20} height={20} style={{ minWidth: '20px' }} />,
              label: t("forms:roadmap_iteration.status_draft"),
              description: t("forms:roadmap_iteration.status_draft_description"),
            },
            {
              value: IterationStatus.PUBLISHED,
              id: "publish",
              icon: <IconEye aria-hidden="true" width={20} height={20} style={{ minWidth: '20px' }} />,
              label: t("forms:roadmap_iteration.status_published"),
              description: t("forms:roadmap_iteration.status_published_description"),
            },
          ].map((option) => (
            <label key={option.value} className="flex align-items-start gap-50 margin-top-50 margin-bottom-50">
              <input
                type="radio"
                required={true}
                name="status"
                id={option.id}
                value={option.value}
                defaultChecked={initialStatus === option.value}
              />
              <span>
                <span className="flex align-items-center gap-25" style={{ textShadow: '0 0' }}>{option.icon}{option.label}</span>
                <span className="block" style={{ color: '#292929' }}>{option.description}</span>
              </span>
            </label>
          ))}
        </fieldset>
      </fieldset>

      {/* Documents to attach, create only: an existing version attaches from its page, where the list lives */}
      {!currentIteration ?
        <CreateAttachmentsFieldset
          name={RoadmapIterationFormName.Attachments}
          position={positionIndex++}
          description={t("forms:roadmap_iteration.attachments_description")}
          testId="roadmap-iteration-attachment"
        />
        : null}

      <fieldset className={`${styles.timeLineFieldset} width-100 margin-top-200`}>
        <legend
          data-position={positionIndex++}
          className={`${styles.timeLineLegend} font-weight-bold padding-block-125`}
        >{t("forms:roadmap_iteration.upload_goals")}</legend>
        <label>
          <Trans
            i18nKey={"forms:roadmap_iteration.goal_accepted_formats"}
            tOptions={{ fileTypes: [".csv"], encodings: ["UTF-8"], type: "unit" }}
            components={{ small: <small /> }}
          />
          <div className="focusable flex width-fit-content align-items-center gap-50 margin-top-25 margin-bottom-100">
            <div className="gray-90 padding-block-50 padding-inline-75" style={{ borderRadius: '.25rem 0 0 .25rem' }}>
              <IconUpload width={20} height={20} aria-hidden={true} className="grid" />
            </div>
            <input
              type="file"
              name="csv-upload"
              id="csv-upload"
              accept=".csv"
              onChange={(e) => e.target.files ? setCurrentFile(e.target.files[0]) : setCurrentFile(null)}
            />
          </div>
        </label>
      </fieldset>

      {/* Access control lives on the parent roadmap; sharing is edited in the roadmap form */}

      <div className="margin-top-400 padding-top-100 margin-bottom-100" style={{ borderTop: '1px solid var(--gray-80)' }}>
        <button
          className="text-align-center seagreen color-purewhite width-100"
          style={{ fontSize: '14px', transform: 'none' }}
          type="submit"
          id="submit-button"
          disabled={isLoading}
        >
          {currentIteration ? t("common:tsx.save") : t("forms:roadmap_iteration.create")}
        </button>
      </div>
    </HydratedForm>
  );
}
