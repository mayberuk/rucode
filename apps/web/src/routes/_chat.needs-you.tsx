import { createFileRoute } from "@tanstack/react-router";

import { NeedsYouPage } from "~/components/needsYou/NeedsYouPage";

export const Route = createFileRoute("/_chat/needs-you")({
  // `question` names the one a link asks for, as `environmentId:questionId`.
  validateSearch: (search: Record<string, unknown>): { question?: string } =>
    typeof search.question === "string" ? { question: search.question } : {},
  component: NeedsYouPage,
});
