import { createFileRoute, Navigate, useLocation } from "@tanstack/react-router";

import { NeedsYouPage } from "~/components/needsYou/NeedsYouPage";
import { READY_HASH } from "~/components/needsYou/readyHash";
import { useNeedsYouCount } from "~/components/needsYou/useNeedsYouCount";

function NeedsYouRoute() {
  const { chief, holdsAny, inbox } = useNeedsYouCount();
  const ready = useLocation({ select: ({ hash }) => hash === READY_HASH });
  const mayHold = holdsAny || inbox.skeleton || inbox.loading.length > 0;
  return chief !== null && (ready || !mayHold) ? (
    <Navigate to="/chief" replace />
  ) : (
    <NeedsYouPage />
  );
}

export const Route = createFileRoute("/_chat/needs-you")({
  // `question` names the one a link asks for, as `environmentId:questionId`.
  validateSearch: (search: Record<string, unknown>): { question?: string } =>
    typeof search.question === "string" ? { question: search.question } : {},
  component: NeedsYouRoute,
});
