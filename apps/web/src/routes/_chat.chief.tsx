import { createFileRoute } from "@tanstack/react-router";

import { ChiefPage } from "../components/chief/ChiefPage";

export const Route = createFileRoute("/_chat/chief")({
  component: ChiefPage,
});
