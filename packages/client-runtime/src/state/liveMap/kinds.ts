import { chatSource } from "./chat.ts";
import { chiefSource } from "./chief.ts";
import { coordinatorSource } from "./coordinator.ts";
import type { LiveMap, MapSource } from "./model.ts";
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

export function countMapChats({ nodes }: LiveMap) {
  let total = 0;
  const byParent = new Map<string, number>();
  for (const { kind, parent } of nodes.values()) {
    if (kind !== "chat") continue;
    total += 1;
    if (parent !== null) byParent.set(parent, (byParent.get(parent) ?? 0) + 1);
  }
  return { total, byParent };
}
