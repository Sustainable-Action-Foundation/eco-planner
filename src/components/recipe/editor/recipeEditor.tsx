import "client-only";
import TabList from "@/components/generic/tablist/tabList";
import { useTranslation } from "react-i18next";
import { VariableCreator, EquationEditor, VariablesEditor, TextStatus, OutputDataSeries, OutputGraph, FormSync } from "@/components/recipe";

export function RecipeEditor() {
  const { t } = useTranslation(["components"]);

  return (
    <>
      <TabList compact={true} flush={true} actions={<VariableCreator />}>
        <TabList.Tab style={{ textTransform: 'capitalize' }}>{t("components:recipe_editor.recipe")}</TabList.Tab>
        <TabList.Tab style={{ textTransform: 'capitalize' }}>{t("components:recipe_editor.variables")}</TabList.Tab>

        {/* The status box below continues the panel, hence no rounding at the bottom */}
        <TabList.TabPanel style={{ borderBottomLeftRadius: 0, borderBottomRightRadius: 0 }}>
          <div style={{ resize: 'vertical', overflow: 'auto', borderRadius: 'inherit' }}>
            <EquationEditor />
          </div>
        </TabList.TabPanel>
        <TabList.TabPanel style={{ borderBottomLeftRadius: 0, borderBottomRightRadius: 0 }}>
          <div
            className="padding-25 flex flex-direction-column"
            style={{ minHeight: '225px', resize: 'vertical', overflow: 'auto', borderRadius: 'inherit' }}
          >
            <VariablesEditor />
          </div>
        </TabList.TabPanel>
      </TabList>

      <div
        className="padding-50"
        style={{ backgroundColor: 'var(--gray-95)', border: '1px solid var(--gray-80)', borderTop: '0', borderRadius: '0 0 .5rem .5rem' }}
      >
        <TextStatus />

        <TabList compact={true} props={{ className: "margin-top-100" }}>
          <TabList.Tab style={{ textTransform: 'capitalize' }}>{t("components:recipe_editor.data_series")}</TabList.Tab>
          <TabList.Tab style={{ textTransform: 'capitalize' }}>{t("components:recipe_editor.graph")}</TabList.Tab>

          {/* The outputs bring their own side padding */}
          <TabList.TabPanel style={{ paddingInline: 0 }}>
            <OutputDataSeries />
          </TabList.TabPanel>
          <TabList.TabPanel style={{ paddingInline: 0 }}>
            <OutputGraph />
          </TabList.TabPanel>
        </TabList>
      </div>

      <FormSync
        RecipeFormElement={<input name="resultingRecipe" />}
      />
    </>
  );
}