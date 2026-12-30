import type { MapKind } from "@t3tools/client-runtime/state/live-map/kinds";

import { chatCard } from "./ChatMapCard";
import { chiefCard } from "./ChiefMapCard";
import { coordinatorCard } from "./CoordinatorMapCard";
import type { MapCard } from "./mapCard";
import { reportCard } from "./ReportMapCard";

export const MAP_CARDS = {
  chief: chiefCard,
  coordinator: coordinatorCard,
  chat: chatCard,
  report: reportCard,
} satisfies Record<MapKind, MapCard>;
