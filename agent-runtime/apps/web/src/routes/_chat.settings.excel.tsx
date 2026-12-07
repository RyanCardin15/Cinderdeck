import { createFileRoute } from "@tanstack/react-router";
import { ExcelSettingsPanel } from "../components/excel/ExcelSettingsPanel";

export const Route = createFileRoute("/_chat/settings/excel")({
  component: ExcelSettingsPanel,
});
