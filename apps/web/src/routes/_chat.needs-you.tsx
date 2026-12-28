import { createFileRoute, Navigate } from "@tanstack/react-router";

import { useChiefOn } from "~/components/chief/useChief";
import { NeedsYouPage } from "~/components/needsYou/NeedsYouPage";

function NeedsYouRoute() {
  return useChiefOn() ? <Navigate to="/chief" replace /> : <NeedsYouPage />;
}

export const Route = createFileRoute("/_chat/needs-you")({
  // `question` names the one a link asks for, as `environmentId:questionId`.
  validateSearch: (search: Record<string, unknown>): { question?: string } =>
    typeof search.question === "string" ? { question: search.question } : {},
  component: NeedsYouRoute,
});
