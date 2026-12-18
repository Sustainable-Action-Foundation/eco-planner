"use client";

import TabList from "@/components/generic/tablist/tabList";
import type { DateValuesWithUnit } from "@/types";
import styles from "../../forms.module.css";
import { GoalGraph } from "@/components/graph/graphs/goal/main";
import { useState } from "react";
import { IconGraphFilled, IconTableFilled } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import HistoricalFootnote, { type HistoricalSourceInfo } from "@/components/graph/historicalFootnote";
import { useIsClient } from "@/functions/useClientState";

function SeriesTable({
  series,
}: {
  series: (DateValuesWithUnit & { name: string }),
}) {
  const { t, i18n } = useTranslation(["components"]);
  // Dates are shown in the viewer's time zone, which the server does not know
  const isClient = useIsClient();
  
  return (
    <table className={`${styles['preview-table']}`}>
      <thead>
        <tr className="display-contents">
          <th className="text-align-center" style={{paddingInline: '.75rem'}}>{t("components:preview.index")}</th>
          <th>{t("components:preview.date")}</th>
          <th>{t("components:preview.value")}</th>
        </tr>
      </thead>
      <tbody>
        {Object.entries(series.dateValues).map(([date, value], index) => (
          <tr className="display-contents" key={date}>
            <th>{index}</th>
            <td>{isClient ? new Date(date).toLocaleDateString(i18n.language) : null}</td>
            <td>{value}</td>
          </tr>
        ))}
      </tbody>
      <caption>
        {series.name}
      </caption>
    </table>
  );
}

function PreviewTable({
  main,
  baseline,
  historical,
}: {
  main: (DateValuesWithUnit & { name: string }) | undefined | null;
  baseline: (DateValuesWithUnit & { name: string }) | undefined | null;
  historical: (DateValuesWithUnit & { name: string }) | undefined | null;
}) {
  const { t } = useTranslation(["components"]);

  return (
    <TabList compact={true}>
      {main ? [
        <TabList.Tab key="main-tab">{t("components:preview.goal")}</TabList.Tab>,
        <TabList.TabPanel className="height-100" style={{minHeight: '0'}} key="main-panel">
          <SeriesTable series={main} />
        </TabList.TabPanel>,
      ] : null}
      {baseline ? [
        <TabList.Tab key="baseline-tab">{t("components:preview.baseline")}</TabList.Tab>,
        <TabList.TabPanel className="height-100" style={{minHeight: '0'}} key="baseline-panel">
          <SeriesTable series={baseline} />
        </TabList.TabPanel>,
      ] : null}
      {historical ? [
        <TabList.Tab key="historical-tab">{t("components:preview.historical")}</TabList.Tab>,
        <TabList.TabPanel className="height-100" style={{minHeight: '0'}} key="historical-panel">
          <SeriesTable series={historical} />
        </TabList.TabPanel>,
      ] : null}
    </TabList>
  );
}

export default function PreviewSeries({
  main,
  baseline,
  historical,
  historicalSource,
}: {
  main: (DateValuesWithUnit & { name: string }) | undefined | null;
  baseline: (DateValuesWithUnit & { name: string }) | undefined | null;
  historical: (DateValuesWithUnit & { name: string }) | undefined | null;
  /** Where the historical series comes from, shown as a footnote its legend points to */
  historicalSource?: HistoricalSourceInfo | null;
}) {
  const { t } = useTranslation(["components"]);

  const [displayGraph, setDisplayGraph] = useState<boolean>(true);

  return (
    <>
      <button 
        type="button"
        style={{transform: 'scale(1)'}}
        className="flex align-items-center gap-25 margin-inline-auto height-fit-content transparent"
        onClick={() => setDisplayGraph(!displayGraph)}
      >
        {displayGraph ?
          <>
            <IconTableFilled width={16} height={16} />
            {t("components:preview.view_as_table")}
          </>
          :
          <>
            <IconGraphFilled width={16} height={16} />
            {t("components:preview.view_as_graph")}
          </>
        }
      </button>

      <div
        className="padding-50 flex flex-direction-column flex-grow-100" 
        style={{minHeight: '0'}}
      >
        {displayGraph ?
            <GoalGraph
              chartType="preview"
              series={{
                main: main,
                baseline: baseline,
                historical: historical,
              }}
            />
          :
          <PreviewTable
            main={main}
            baseline={baseline}
            historical={historical}
          />
        }
        {historical ? <HistoricalFootnote source={historicalSource} className="font-size-14px text-align-center margin-block-25" /> : null}
      </div>
    </>
  );
}