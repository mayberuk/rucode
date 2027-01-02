import { chatSource } from "./chat.ts";
import { chiefSource } from "./chief.ts";
import { coordinatorSource } from "./coordinator.ts";
import { helperSource } from "./helper.ts";
import type { LiveMap, MapSource } from "./model.ts";
import { reportSource } from "./report.ts";
import type { LiveMapState } from "./state.ts";

/** A link's id is `<kind>:<from>-><to>`, and its kind is that of the node it leaves from. */
export const MAP_SOURCES = {
  chief: chiefSource,
  coordinator: coordinatorSource,
  chat: chatSource,
  report: reportSource,
  helper: helperSource,
} satisfies Record<string, MapSource<LiveMapState>>;

export type MapKind = keyof typeof MAP_SOURCES;

/**
 * Chats and helpers in all and on each machine, where Chief's and the coordinators' own chats are
 * left out. A machine's chats are the ones with a row, so the done ones are left out there too.
 */
export function countMap({ nodes }: LiveMap) {
  const total = { chats: 0, helpers: 0, done: 0 };
  const machines = new Map<string, { chats: number; helpers: number }>();
  for (const { kind, machine = "", done, count = 1 } of nodes.values()) {
    const on = machines.get(machine) ?? { chats: 0, helpers: 0 };
    machines.set(machine, on);
    if (kind === "helper") {
      if (done) continue;
      total.helpers += count;
      on.helpers += count;
    } else if (kind === "chat" || kind === "report") {
      total.chats += 1;
      if (done) total.done += 1;
      else on.chats += 1;
    }
  }
  return { ...total, machines };
}
