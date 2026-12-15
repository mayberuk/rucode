import { createFileRoute } from "@tanstack/react-router";

import { PendingPanelPage } from "../components/panel/PendingPanelPage";

export const Route = createFileRoute("/panel")({
  component: PendingPanelPage,
});
