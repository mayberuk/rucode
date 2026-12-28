import type { ChiefCard, ChiefComingUp, ChiefMemory, ThreadId } from "@t3tools/contracts";
import {
  COORDINATOR_CONTEXT_MAX_BYTES,
  byteLength,
  chiefRoleInstructions,
} from "@t3tools/provider-core/server/runtimeInstructions";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { singleLine } from "../coordinator/StandingOrders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Services from "./services.ts";

const LOOKUPS_PER_TURN = 5;
const ENTRY_MAX_BYTES = 600;
/** A linked server that does not answer must not hold up a coordinator's turn. */
const FIND_TIMEOUT = "1 second";

function fitSection(title: string, entries: ReadonlyArray<string>, room: number) {
  const lines = entries.map((entry) => `- ${singleLine(entry, ENTRY_MAX_BYTES)}`);
  const fits = (candidate: ReadonlyArray<string>) => byteLength(candidate.join("\n")) + 1 <= room;
  if (fits([title, ...lines])) return [title, ...lines];
  const more = (count: number) => `- ${count} more in \`chief_overview\`, as far as they fit.`;
  let shown = 0;
  while (fits([title, ...lines.slice(0, shown + 1), more(lines.length)])) shown++;
  return [title, ...lines.slice(0, shown), more(lines.length - shown)];
}

/** What Chief needs in mind each turn; compaction and a fresh session drop everything else. */
export function chiefStateText(input: {
  readonly cards: ReadonlyArray<Pick<ChiefCard, "id" | "short" | "status">>;
  readonly comingUp: ReadonlyArray<ChiefComingUp>;
  readonly memories: ReadonlyArray<ChiefMemory>;
  readonly now: number;
}) {
  const sections = [
    {
      title: "Open cards:",
      entries: input.cards
        .filter((card) => card.status === "open")
        .map((card) => `${card.id}: ${card.short}`),
    },
    {
      title: "Reminders due:",
      entries: input.comingUp
        .filter((entry) => entry.kind === "reminder" && Date.parse(entry.at) <= input.now)
        .map((entry) => `${entry.title} (due ${entry.at})`),
    },
    {
      title: "You remember:",
      entries: input.memories.map(({ text, workspaceId }) =>
        workspaceId === null ? text : `(workspace ${workspaceId} only) ${text}`,
      ),
    },
  ].filter(({ entries }) => entries.length > 0);
  const lines = [`Look-ups left this turn: ${LOOKUPS_PER_TURN}.`];
  for (const [index, { title, entries }] of sections.entries()) {
    // What a short section leaves unused goes to the ones after it.
    const free = COORDINATOR_CONTEXT_MAX_BYTES - byteLength(lines.join("\n"));
    lines.push(...fitSection(title, entries, Math.floor(free / (sections.length - index))));
  }
  return lines.join("\n");
}

/** Null on a server that runs without Chief's services. */
export const make = Effect.gen(function* () {
  const chief = Option.getOrNull(yield* Effect.serviceOption(Services.ChiefService));
  const directory = Option.getOrNull(yield* Effect.serviceOption(Services.ChiefDirectory));
  const cards = Option.getOrNull(yield* Effect.serviceOption(Services.ChiefCards));
  const records = Option.getOrNull(yield* Effect.serviceOption(Services.ChiefRecords));
  const providers = Option.getOrNull(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  if (chief === null || directory === null || cards === null || records === null) return null;

  const state = Effect.gen(function* () {
    return chiefStateText({
      cards: yield* cards.open,
      comingUp: yield* records.comingUp.list,
      memories: yield* records.memories.list,
      now: yield* Clock.currentTimeMillis,
    });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to read Chief's cards and records for its turn.", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );

  /** Null for every chat but a Chief that is on, and when Chief cannot be read. */
  const entriesFor = Effect.fn("ChiefTurnContext.entriesFor")(
    function* (threadId: ThreadId) {
      const current = yield* chief.current;
      if (current === null || !current.on || current.threadId !== threadId) return null;
      const here = yield* directory.here;
      if (here === null || here.profile === null) return null;
      const { providerInstanceId } = here.thread;
      const instances = providers === null ? [] : yield* providers.getProviders;
      const driver = instances.find((entry) => entry.instanceId === providerInstanceId)?.driver;
      const role = chiefRoleInstructions({
        maySettings: here.profile.maySettings,
        // Only Claude's pre-tool hook sees shell and file calls.
        toolLimitEnforced: (driver ?? providerInstanceId) === "claudeAgent",
      });
      const text = yield* state;
      return [
        { key: "rucode_chief", text: role },
        ...(text === null ? [] : [{ key: "rucode_chief_state", text }]),
      ];
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to read Chief's turn context.", { cause }).pipe(Effect.as(null)),
    ),
  );

  const hasChief = directory.find.pipe(
    Effect.timeout(FIND_TIMEOUT),
    Effect.map((found) => found !== null),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not tell whether a Chief is on.", { cause }).pipe(Effect.as(false)),
    ),
  );

  return { entriesFor, hasChief };
});
