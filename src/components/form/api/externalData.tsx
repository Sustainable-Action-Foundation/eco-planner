"use client";

import getTableContent from "@/lib/api/getTableContent";
import getTableMetadata from "@/lib/api/getTableMetadata";
import getTables from "@/lib/api/getTables";
import { formQueryHelper, ExternalDataset } from "@/lib/api/utility";
import { LocaleContext } from "@/lib/i18nClient";
import type { HistoricalSource } from "@/functions/getHistoricalDataset";
import { useContext, useCallback, useRef, useEffect, useMemo, useReducer, useState } from "react";
import { IconAlertTriangle, IconCheck } from "@tabler/icons-react";
import type { SubmitEvent } from "react";
import { useTranslation } from "react-i18next";
import SelectSingleSearch from "../elements/combobox/selectSingleSearch";
import { getInitialSelectionValue, shouldVariableFieldsetBeVisible, metricSelectionHelper, optionalTag, timeVariableSelectionHelper, variableSelectionHelper, externalDataReducer, EXTERNAL_SELECTION_DETACHED_FORM } from "./helpers";
import type { ExternalData, ExternalDataState } from "@/components/types";
import type { ApiSelectionItem, ApiTableContent } from "@/lib/api/apiTypes";

/**
 * How the table picker searches. The default only matches near the start of the name, but a
 * table is often looked for by its id, which ends the label, or by a word late in a long title
 * (Kolada's KPI titles): search the id too, and anywhere in the text, less loosely in return.
 */
const tableSearchOptions = { keys: ["name", "value"], ignoreLocation: true, threshold: 0.3 };

// TODO: Maybe this should not be in /api
// TODO: All id's in this component must be dynamic in case it is used multiple times on the same page.

/**
 * The state of the selection in one line: what is still to pick, that it is
 * being fetched, that the table has no values for it, or what series it gives.
 */
function SelectionStatus({ missing, fetching, content }: { missing: string[], fetching: boolean, content: ApiTableContent | null }) {
  const { t } = useTranslation("components");

  if (missing.length > 0) {
    return (
      <p role="status" className="flex gap-25 align-items-center margin-top-0 margin-bottom-100" style={{ color: 'var(--orange, #b45309)' }}>
        <IconAlertTriangle aria-hidden="true" width={18} height={18} style={{ minWidth: '18px' }} />
        {t("components:query_builder.selection_incomplete", { fields: missing.join(", ") })}
      </p>
    );
  }
  if (fetching) {
    return <p role="status" className="margin-top-0 margin-bottom-100 color-gray">{t("components:query_builder.loading")}</p>;
  }
  const periods = (content?.values ?? []).filter(entry => entry.value !== null && entry.value !== undefined && entry.value !== "").map(entry => entry.period).sort();
  if (periods.length === 0) {
    return (
      <p role="status" className="flex gap-25 align-items-center margin-top-0 margin-bottom-100" style={{ color: 'var(--orange, #b45309)' }}>
        <IconAlertTriangle aria-hidden="true" width={18} height={18} style={{ minWidth: '18px' }} />
        {t("components:query_builder.no_values_for_selection")}
      </p>
    );
  }
  return (
    <p role="status" className="flex gap-25 align-items-center margin-top-0 margin-bottom-100 color-gray">
      <IconCheck aria-hidden="true" width={18} height={18} style={{ minWidth: '18px' }} />
      {t("components:query_builder.series_summary", { count: periods.length, first: periods[0], last: periods[periods.length - 1] })}
    </p>
  );
}

export default function ExternalData({
  initialSource,
  onChange,
}: {
  /** The selection the panel starts out on (e.g. a goal's saved historical source); the panel starts empty without one. */
  initialSource: HistoricalSource | null,
  onChange?: (data: ExternalDataState) => void;
}) {

  const { t } = useTranslation("components");
  // Locale has the format language-REGION, e.g. "sv-SE" or "en-US", we only need the language part
  const lang = new Intl.Locale(useContext(LocaleContext)).language;

  const historicalSource = initialSource;
  const historicalSelection: ApiSelectionItem[] = useMemo(
    () => historicalSource?.selection ?? [],
    [historicalSource],
  );

  const initialState: ExternalData = {
    dataSource: historicalSource?.dataset ?? "",
    table: historicalSource?.tableId
      ? { label: historicalSource.tableId, tableId: historicalSource.tableId }
      : null,
    tables: null,
    tableMetadata: null,
    tableContent: null,
    selection: null,
    mainTimeDimensionId: null,
  };

  const [state, dispatch] = useReducer(externalDataReducer, initialState);
  // What the status line below the selection says: the dimensions still to pick, and whether a fetch is in flight
  const [missing, setMissing] = useState<string[]>([]);
  const [fetching, setFetching] = useState(false);
  const { dataSource, table, tables, tableMetadata, tableContent, selection, mainTimeDimensionId } = state;
  const datasetInfo = useMemo(
    () => ExternalDataset.getDatasetByAlternateName(dataSource),
    [dataSource],
  );
  const sectionRef = useRef<HTMLDivElement | null>(null);
  const onChangeRef = useRef(onChange);
  // eslint-disable-next-line react-hooks/refs
  onChangeRef.current = onChange;
  const didInitialLoadRef = useRef(false);

  // Reads the current form state out of the DOM and turns it into a query,
  // Also checks if the form is currently valid.
  const buildQuery = useCallback(() => {
    if (!sectionRef.current) return null;

    const elements = sectionRef.current.querySelectorAll<HTMLSelectElement | HTMLInputElement>("select, input");
    const isValid = Array.from(elements).every(el => el.checkValidity());

    // The dimensions still to pick, by their labels, for the status line
    const labels = new Map<string, string>();
    if (tableMetadata) {
      for (const dimension of tableMetadata.metricDimensions) labels.set(dimension.id, dimension.label === "ApiContentsVariableName" ? t("components:query_builder.contents_variable") : dimension.label || dimension.name);
      for (const dimension of tableMetadata.timeDimensions) labels.set(dimension.id, t("components:query_builder.period"));
      for (const dimension of tableMetadata.regularDimensions) labels.set(dimension.id, dimension.label || dimension.name);
      for (const hierarchy of tableMetadata.hierarchies ?? []) for (const child of hierarchy.children) labels.set(child.id, child.label || child.name);
    }
    setMissing(Array.from(elements).filter(el => el.name && labels.has(el.name) && !el.checkValidity()).map(el => labels.get(el.name) as string));

    const nativeFormData = new FormData();
    elements.forEach(el => {
      if (el.name) nativeFormData.append(el.name, el.value);
    });

    const query = formQueryHelper(nativeFormData, tableMetadata, mainTimeDimensionId);

    return { query, isValid };
  }, [tableMetadata, mainTimeDimensionId, t]);


  const refreshTrafaMetadata = useCallback((
    event: React.ChangeEvent<HTMLSelectElement> | SubmitEvent<HTMLFormElement> | Event | undefined,
    query: ReturnType<typeof formQueryHelper>,
  ) => {
    if (dataSource !== "Trafa" || !table) return;

    const changedSelect = event?.target instanceof HTMLSelectElement ? event.target : null;
    if (!changedSelect) return;

    const isRelevantChange =
      tableMetadata?.metricDimensions.some(metricDimension => metricDimension.id === changedSelect.name)
      || tableMetadata?.regularDimensions.some(variable => variable.id === changedSelect.name)
      || tableMetadata?.timeDimensions.some(variable => variable.id === changedSelect.name)
      || tableMetadata?.hierarchies?.some(hierarchy => hierarchy.children.some(child => child.id === changedSelect.name));

    if (!isRelevantChange) return;

    void getTableMetadata(table.tableId, dataSource, query, lang).then(metadata => {
      dispatch({ type: "SET_METADATA", metadata });
    });
  }, [dataSource, table, tableMetadata, lang]);

  // Fetches table content for the current query, or clears it if the form
  // isn't currently valid.
  const fetchContent = useCallback((query: ReturnType<typeof formQueryHelper>, isValid: boolean) => {
    if (!isValid) {
      dispatch({ type: "SET_CONTENT", content: null, selection: null });
      return;
    }

    setFetching(true);
    getTableContent(table ? table.tableId : "", dataSource, query, lang)
      .then(result => {
        dispatch({ type: "SET_CONTENT", content: result, selection: query });
      })
      .catch((err: unknown) => {
        const errorMessage = err instanceof Error ? err.message : String(err);
        console.error("Error fetching table content:", errorMessage);
        dispatch({ type: "SET_CONTENT", content: null, selection: null });
      })
      .finally(() => setFetching(false));
  }, [dataSource, lang, table]);

  const tryGetResult = useCallback((event?: React.ChangeEvent<HTMLSelectElement> | SubmitEvent<HTMLFormElement> | Event) => {
    const result = buildQuery();
    if (!result) return;

    const { query, isValid } = result;

    refreshTrafaMetadata(event, query);
    fetchContent(query, isValid);
  }, [buildQuery, refreshTrafaMetadata, fetchContent]);

  useEffect(() => {
    onChangeRef.current?.({ dataSource, table, tables, tableMetadata, tableContent, selection, mainTimeDimensionId });
  }, [dataSource, table, tables, tableMetadata, tableContent, selection, mainTimeDimensionId]);

  const initialTableId = historicalSource?.tableId ?? null;
  useEffect(() => {
    if (!table || !dataSource || !datasetInfo?.baseUrl) return;

    const isInitialLoad = !didInitialLoadRef.current && table.tableId === initialTableId;
    didInitialLoadRef.current = true;

    let cancelled = false;
    void getTableMetadata(
      table.tableId,
      dataSource,
      isInitialLoad ? historicalSelection : undefined,
      lang,
    ).then(metadata => {
      if (!cancelled) dispatch({ type: "SET_METADATA", metadata });
    });

    return () => { cancelled = true; };

  }, [table, table?.tableId, dataSource, datasetInfo?.baseUrl, lang, initialTableId, historicalSelection]);

  useEffect(() => {
    if (!sectionRef.current || !tableMetadata) return;
    tryGetResult();
  }, [tableMetadata, tryGetResult]);

  useEffect(() => {
    if (!dataSource) return;

    void getTables(dataSource, lang).then(result => {
      dispatch({ type: "SET_TABLES", tables: result });
    });
  }, [dataSource, lang]);

  return (
    <div ref={sectionRef}>
      <label className="margin-block-75">
        {t("components:query_builder.data_source")}
        {/* Display warning message if the selected language is not supported by the api */}
        {(datasetInfo && !(datasetInfo?.supportedLanguages.includes(lang))) ?
          <small className="font-weight-normal font-style-italic margin-left-50" style={{ color: "red" }}>
            {t("components:query_builder.language_support_warning", { dataSource: dataSource })}
          </small>
          : null}
        <select
          value={dataSource}
          className="block margin-top-25 margin-bottom-100 width-100"
          form={EXTERNAL_SELECTION_DETACHED_FORM}
          required={true}
          name="externalDataset"
          id="externalDataset"
          onChange={e => dispatch({ type: "SELECT_DATASET", dataSource: e.target.value })}>
          <option value="" className="font-style-italic color-gray">{t("components:query_builder.select_source")}</option>
          {ExternalDataset.knownDatasetKeys.map((name) => (
            <option key={name} value={name}>{ExternalDataset[name]?.fullName}</option>
          ))}
        </select>
      </label>
      <label htmlFor="externalTableId">{t("components:query_builder.table")}</label>
      <SelectSingleSearch
        props={{
          className: 'margin-top-25 margin-bottom-100',
          id: 'externalTableId',
          name: 'externalTableId',
          placeholder: !dataSource ? t("components:query_builder.select_source_for_table") : t("components:query_builder.select_table"),
          required: true,
          // Required within this selection panel, but it must not gate the
          // surrounding goal form — an incomplete historical selection is
          // deliberately skipped on submit.
          form: EXTERNAL_SELECTION_DETACHED_FORM,
          disabled: !dataSource ? true : false,
        }}
        fuseOptions={tableSearchOptions}
        defaultValue={table ? { name: table.label, value: table.tableId } : false}
        options={
          tables
            ? tables.map(({ tableId, label }) => ({
              name: label,
              value: tableId,
            }))
            : []
        }
        onChange={(value) => dispatch({
          type: "SELECT_TABLE",
          table: value?.value ? { tableId: value.value, label: value.name } : null,
        })} />

      {/* What the source says the table measures: a title alone can mislead about what is counted */}
      {table && tableMetadata?.description ?
        <p className="margin-top-0 margin-bottom-100 font-size-14px color-gray" lang={tableMetadata.language} data-testid="table-description">
          <span className="font-weight-500">{t("components:query_builder.table_description")}: </span>
          {tableMetadata.description}
        </p>
        : null}

      {/* A table that is its own measure (a Kolada KPI) has no metric to choose */}
      {table && tableMetadata?.metricDimensions.length === 0 ? null : (
        <fieldset className={`width-100 min-width-0 ${!table ? 'fieldset-unset-pseudo-class' : ''}`}>
          <legend className="padding-top-125 padding-bottom-75 font-weight-bold">
            {t("components:query_builder.select_metric_for_table")}
          </legend>
          {table && tableMetadata ? (
            // eslint-disable-next-line react-hooks/refs
            tableMetadata.metricDimensions?.map((metricDimension) => (
              metricSelectionHelper({
                t,
                metricDimension,
                tableMetadata,
                dataSource,
                historicalSelection,
                tryGetResult,
                getInitialSelectionValue,
              })
            ))
          ) : (
            <p className="margin-0 color-gray margin-bottom-100">
              {t("components:query_builder.select_source_for_metric")}
            </p>
          )}
        </fieldset>
      )}

      <fieldset className={`width-100 min-width-0 ${!table ? 'fieldset-unset-pseudo-class' : ''}`}>
        <legend className="padding-top-125 padding-bottom-75 font-weight-bold">
          {t("components:query_builder.select_values_for_table")}
        </legend>

        {!table ? (
          <p className="color-gray margin-0 margin-bottom-100">
            {t("components:query_builder.select_source_for_values")}
          </p>
        ) : tableMetadata && shouldVariableFieldsetBeVisible(tableMetadata, datasetInfo) ? (
          <div>
            {/* eslint-disable-next-line react-hooks/refs */}
            {tableMetadata.timeDimensions?.map(time => {
              return timeVariableSelectionHelper({
                t,
                language: tableMetadata.language,
                time: time,
                dataSource,
                datasetInfo,
                historicalSelection,
                optionalTag,
                tryGetResult,
                getInitialSelectionValue,
              });
            })}

            {/* eslint-disable-next-line react-hooks/refs */}
            {tableMetadata.regularDimensions.map(variable => {
              return variableSelectionHelper({
                t,
                dimension: variable,
                tableMetadata,
                historicalSelection,
                dataSource,
                datasetInfo,
                optionalTag,
                tryGetResult,
              });
            })}

            {/* eslint-disable-next-line react-hooks/refs */}
            {tableMetadata.hierarchies?.map(hierarchy => {
              if (!hierarchy.children?.some(variable => variable.options.length > 0)) return null;
              return (
                <fieldset key={hierarchy.name} className="width-100 min-width-0">
                  <legend className="padding-block-125 font-weight-bold">{hierarchy.label}</legend>
                  <div className="block">
                    {hierarchy.children?.map(variable => {
                      return variableSelectionHelper({
                        t,
                        dimension: variable,
                        tableMetadata,
                        historicalSelection,
                        dataSource,
                        datasetInfo,
                        optionalTag,
                        tryGetResult,
                      });
                    })}
                  </div>
                </fieldset>
              );
            })}
          </div>
        ) : (
          <p className="color-gray margin-0 margin-bottom-100">
            {t("components:query_builder.no_variables_found")}
          </p>
        )}
      </fieldset>

      {/* What the selection amounts to right now, so an unfinished one doesn't fail silently */}
      {table && tableMetadata ? <SelectionStatus missing={missing} fetching={fetching} content={tableContent} /> : null}
    </div>
  );
}