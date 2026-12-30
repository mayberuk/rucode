import { chatSource } from "./chat.ts";
import { chiefSource } from "./chief.ts";
import { coordinatorSource } from "./coordinator.ts";
import type { MapSource } from "./model.ts";
import { reportSource } from "./report.ts";
import type { LiveMapState } from "./state.ts";

/** A link's id is `<kind>:<from>-><to>`, and its kind is that of the node it leaves from. */
export const MAP_SOURCES = {
  chief: chiefSource,
  coordinator: coordinatorSource,
  chat: chatSource,
  report: reportSource,
} satisfies Record<string, MapSource<LiveMapState>>;

export type MapKind = keyof typeof MAP_SOURCES;
