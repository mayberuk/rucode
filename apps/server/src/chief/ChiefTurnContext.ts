import type { RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ChiefCard,
  type ChiefComingUp,
  type ChiefMemory,
  isQuiet,
} from "@t3tools/contracts/chief";
import { promiseModeOf } from "@t3tools/contracts/promises";
import type { ProviderAdapterTurnMessage } from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CHIEF_WAITING_CONTEXT_KEY,
  COORDINATOR_CONTEXT_MAX_BYTES,
  byteLength,
  chiefListInstructions,
  chiefRoleInstructions,
  coordinatorContextText,
} from "@t3tools/provider-core/server/runtimeInstructions";
import { SLASH_COMMAND_PATTERN, trimMessageText } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { AgentMessageGate } from "../coordinator/AgentMessageGate.ts";
import { singleLine } from "../coordinator/StandingOrders.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import { PromiseList } from "../promises/PromiseList.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Services from "./services.ts";
import { readWakeOrigin } from "./wakeCause.ts";

const LOOKUPS_PER_TURN = 5;
const ENTRY_MAX_BYTES = 600;
const LIST_MAX_BYTES = 3_000;
const listUnreadable = "The list could not be read. Say so if asked.";
const listEntry = (text: string) => ({
  key: "rucode_chief_list",
  // Use one-byte replacements so escaping a name never displaces the coverage line.
  text: coordinatorContextText(
    text.replaceAll("<", "[").replaceAll(">", "]"),
    COORDINATOR_CONTEXT_MAX_BYTES - LIST_MAX_BYTES,
  ),
});
/** The other providers drop a turn's context, and a message sent that way would be lost. */
const CARRIES_CONTEXT = ["claudeAgent", "codex"];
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
        .map((entry) => `${entry.id}: ${entry.title} (due ${entry.at})`),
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
/** What is sent to the provider: resuming a command that never left sends that command again. */
export interface TurnPrompt {
  readonly text: string;
  readonly creationSource: ProviderAdapterTurnMessage["creationSource"];
  readonly attemptId: RunAttemptId;
  readonly resumes: boolean;
}

export const make = Effect.gen(function* () {
  const chief = Option.getOrNull(yield* Effect.serviceOption(Services.ChiefService));
  const directory = Option.getOrNull(yield* Effect.serviceOption(Services.ChiefDirectory));
  const cards = Option.getOrNull(yield* Effect.serviceOption(Services.ChiefCards));
  const records = Option.getOrNull(yield* Effect.serviceOption(Services.ChiefRecords));
  const providers = Option.getOrNull(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  if (chief === null || directory === null || cards === null || records === null) return null;

  const list = Option.getOrNull(yield* Effect.serviceOption(PromiseList));
  const listHome = list?.runsOn.pipe(
    Effect.timeout(FIND_TIMEOUT),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not tell where the list of promises runs.", { cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  );
  const listText = list?.turnText.pipe(
    Effect.filterOrElse(
      (text) => text !== "",
      () =>
        Effect.logWarning("The list of promises is not ready for this turn.").pipe(
          Effect.as(listUnreadable),
        ),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to read the list of promises for Chief's turn.", { cause }).pipe(
        Effect.as(listUnreadable),
      ),
    ),
  );
  const store = Option.getOrNull(yield* Effect.serviceOption(Store.CoordinatorStore));
  const threads = Option.getOrNull(yield* Effect.serviceOption(Threads.ThreadManagementService));
  const waiting = Effect.fn("ChiefTurnContext.waiting")(
    function* (threadId: ThreadId, runId: RunId | null) {
      if (!runId || !store || !threads) return null;
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      const run = runs[0];
      if (!run) return null;
      const origin = yield* readWakeOrigin({ threads, store }, run);
      // Slash commands can complete without sending any context to the model.
      if (!origin.typed || origin.slashCommand) return null;
      return yield* store.inTransaction(
        Effect.gen(function* () {
          const rows = yield* store.listRecords({
            kind: "chief-notice",
            status: "kept",
            oldestFirst: true,
            limit: -1,
          });
          const title = "Pass these on now:";
          let text = title;
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          for (const row of rows) {
            const next = `${text}\n- ${row.body.text}`;
            if (byteLength(next) > COORDINATOR_CONTEXT_MAX_BYTES) break;
            text = next;
            if (row.body.handedRunId !== runId) {
              yield* store.putRecord({
                ...row,
                updatedAt,
                body: { ...row.body, handedRunId: runId },
              });
            }
          }
          return text === title ? null : { key: CHIEF_WAITING_CONTEXT_KEY, text };
        }),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to read Chief's kept notices.", { cause }).pipe(Effect.as(null)),
    ),
  );

  const gate = yield* AgentMessageGate;
  const mail = Effect.fn("ChiefTurnContext.mail")(
    function* (threadId: ThreadId, runId: RunId | null, prompt: TurnPrompt) {
      if (!runId || !store || !threads || !gate.chief) return [];
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      const run = runs[0];
      if (!run) return [];
      // None of these sends the model any context: a resume, Claude's own wake, a slash command.
      if (
        prompt.resumes ||
        prompt.creationSource === "provider" ||
        SLASH_COMMAND_PATTERN.test(trimMessageText(prompt.text))
      )
        return [];
      const { cause } = yield* readWakeOrigin({ threads, store }, run);
      return yield* gate.chief.ride({
        threadId,
        runId,
        attemptId: prompt.attemptId,
        forPerson: cause === "person",
      });
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to read the messages waiting for Chief.", { cause }).pipe(
        Effect.as([]),
      ),
    ),
  );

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
    function* (threadId: ThreadId, prompt?: TurnPrompt) {
      const current = yield* chief.current;
      if (current === null || !current.on || current.threadId !== threadId) return null;
      const here = yield* directory.here;
      if (here === null || here.profile === null) return null;
      const { providerInstanceId } = here.thread;
      const instances = providers === null ? [] : yield* providers.getProviders;
      const driver = instances.find((entry) => entry.instanceId === providerInstanceId)?.driver;
      const mode = promiseModeOf(here.profile);
      if (mode === "on" && listHome === undefined)
        yield* Effect.logWarning("The list of promises is unavailable for this turn.");
      const home = mode === "off" || listHome === undefined ? undefined : yield* listHome;
      // An owner not known yet still gets the rules: only a named other server takes them away.
      const localMode = typeof home === "string" || list === null ? "off" : mode;
      const role = chiefRoleInstructions({
        listOn: localMode === "on" && home === null,
        maySettings: here.profile.maySettings,
        quiet: isQuiet(here.profile),
        // Only Claude's pre-tool hook sees shell and file calls.
        toolLimitEnforced: (driver ?? providerInstanceId) === "claudeAgent",
      });
      const text = yield* state;
      const notices = yield* waiting(threadId, here.thread.activeRunId);
      const promises =
        mode === "on" && typeof home !== "string"
          ? listEntry(home === null && listText !== undefined ? yield* listText : listUnreadable)
          : null;
      const messages =
        prompt && CARRIES_CONTEXT.includes(driver ?? providerInstanceId)
          ? yield* mail(threadId, here.thread.activeRunId, prompt)
          : [];
      return [
        { key: "rucode_chief", text: role },
        ...(text === null ? [] : [{ key: "rucode_chief_state", text }]),
        ...(notices === null ? [] : [notices]),
        ...(promises === null ? [] : [promises]),
        ...(localMode === "off"
          ? []
          : [
              {
                key: "rucode_chief_list_rules",
                text: coordinatorContextText(chiefListInstructions(localMode)),
              },
            ]),
        ...messages,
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
