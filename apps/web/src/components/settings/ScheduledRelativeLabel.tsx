import { useMessages } from "gt-react";

import { useNowUntil } from "../../hooks/useNowUntil";
import { scheduledRelativeLabel } from "./scheduledTasksSettings.logic";

// Use a clock store because the compiler caches render-time Date.now() on the timestamp.
export function ScheduledRelativeLabel(props: { value: string | null }) {
  const messages = useMessages();
  const nowMs = useNowUntil(props.value === null ? Number.NaN : Date.parse(props.value));
  return scheduledRelativeLabel(props.value, nowMs, messages);
}
