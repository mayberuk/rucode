import type { RunId } from "@t3tools/contracts/baseSchemas";
import {
  CHIEF_NOTICE_MAX_CHARS,
  CHIEF_NOTICES_PER_DAY,
  type ChiefWake,
  isQuiet,
} from "@t3tools/contracts/chief";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { compactDynamicToolOutput, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ChiefService, ChiefWakes } from "./services.ts";
import { readWakeOrigin } from "./wakeCause.ts";
import { classifyChiefText, textAsks } from "./wakeText.ts";

const isDueReminder = (tellKey: string | null) => tellKey?.startsWith("watch:reminder:") === true;
const shown = { shown: true } as const;
const tooLong = {
  shown: false,
  reason: "A short notice is at most 300 characters. Shorten it and send it again.",
} as const;
const kept = {
  shown: false,
  reason:
    "Six short notices were already shown today. This one is kept, and you will be reminded to pass it on the next time the person writes.",
} as const;

const make = Effect.gen(function* () {
  const chief = yield* ChiefService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const store = yield* Store.CoordinatorStore;
  const threads = yield* Threads.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const timeZone = Option.getOrElse(
    yield* Effect.serviceOption(DateTime.CurrentTimeZone),
    DateTime.zoneMakeLocal,
  );
  // A run cut short by a server restart must keep its null class even after recovery.
  const started = new Map<RunId, ChiefWake>();

  const notice: ChiefWakes["Service"]["notice"] = Effect.fn("ChiefWakes.notice")(
    function* ({ threadId, runId, text }) {
      if ((yield* settings.getSettings).chiefThreadId !== threadId) return shown;
      const current = yield* chief.current;
      if (!current?.on || current.threadId !== threadId) return shown;
      if (!isQuiet(Option.getOrNull(yield* store.getSetting("chiefProfile")))) return shown;
      if (started.get(runId)?.cause === "person") return shown;
      const { runs, messages } = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
        runIds: [runId],
        messageRunIds: [runId],
        messageRoles: ["user"],
      });
      const run = runs[0];
      if (!run) return shown;
      const origin = yield* readWakeOrigin({ threads, store }, run);
      if (origin.cause === "person") return shown;
      if (text.length > CHIEF_NOTICE_MAX_CHARS) return tooLong;
      if (isDueReminder(origin.tellKey) || textAsks(text)) return shown;

      const chats = new Set<string>();
      if (origin.tellKey?.startsWith("held:")) {
        const batchId = origin.tellKey.slice("held:".length);
        const rows = yield* store.listRecords({ kind: "chief-held", limit: -1 });
        for (const { body } of rows) {
          if (body.batchId === batchId) chats.add(`${body.environmentId}:${body.threadId}`);
        }
      } else {
        const prompt = messages.find((message) => message.id === run.userMessageId);
        if (prompt?.linkedSender) {
          const { environmentId, threadId: sender } = prompt.linkedSender;
          chats.add(`${environmentId}:${sender}`);
        } else if (prompt?.senderThreadId) {
          chats.add(`${current.environmentId}:${prompt.senderThreadId}`);
        }
      }

      return yield* store.inTransaction(
        Effect.gen(function* () {
          const now = DateTime.setZone(yield* DateTime.now, timeZone);
          const at = DateTime.formatIso(now);
          for (const id of chats) {
            const mark = Option.getOrNull(yield* store.getRecord("chief-awaited", id));
            if (!mark?.body.noticeLeft || mark.body.until <= at) continue;
            yield* store.putRecord({
              ...mark,
              updatedAt: at,
              body: { ...mark.body, noticeLeft: false },
            });
            return shown;
          }
          const day = DateTime.formatIsoDate(now);
          const midnight = DateTime.startOf(now, "day");
          const today = yield* store.listRecords({
            kind: "chief-notice",
            status: "shown",
            createdFrom: DateTime.formatIso(midnight),
            createdBefore: DateTime.formatIso(DateTime.add(midnight, { days: 1 })),
            limit: CHIEF_NOTICES_PER_DAY,
          });
          const full = today.length >= CHIEF_NOTICES_PER_DAY;
          yield* store.putRecord({
            kind: "chief-notice",
            id: yield* random.uuidV7(),
            status: full ? "kept" : "shown",
            threadId,
            createdAt: at,
            updatedAt: at,
            body: { runId, text, day, handedRunId: null },
          });
          return full ? kept : shown;
        }),
      );
    },
    Effect.catch((error) =>
      Effect.logWarning("Chief could not count short notices.", { error }).pipe(Effect.as(shown)),
    ),
  );

  const settleNotices = Effect.fn("ChiefWakes.settleNotices")(function* (run: OrchestrationV2Run) {
    const waiting = yield* store.listRecords({ kind: "chief-notice", status: "kept", limit: -1 });
    for (const row of waiting) {
      if (row.body.handedRunId !== run.id) continue;
      const given = run.status === "completed";
      yield* store.putRecord({
        ...row,
        status: given ? "given" : "kept",
        updatedAt: DateTime.formatIso(yield* DateTime.now),
        body: given ? row.body : { ...row.body, handedRunId: null },
      });
    }
  });

  const record = Effect.fn("ChiefWakes.record")(function* (run: OrchestrationV2Run) {
    if (run.status === "queued" || run.status === "preparing") return;
    const previous = started.get(run.id);
    const ended = Threads.isTerminalRunStatus(run.status);
    if (!previous) {
      if (ended || (yield* settings.getSettings).chiefThreadId !== run.threadId) return;
      const current = yield* chief.current;
      if (!current?.on || current.threadId !== run.threadId) return;
      if (Option.isSome(yield* store.getRecord("chief-wake", run.id))) return;
    } else if (!ended) return;

    if (ended) {
      started.delete(run.id);
      yield* store.inTransaction(settleNotices(run));
    }
    const origin = yield* readWakeOrigin({ threads, store }, run);
    const cause = previous?.cause === "person" ? "person" : origin.cause;
    const at = previous?.at ?? DateTime.formatIso(run.startedAt ?? run.requestedAt);
    let classification: ChiefWake["class"] = null;
    if (ended) {
      const { messages, turnItems } = yield* threads.getThreadRecords(
        run.threadId,
        ["messages", "turnItems"],
        {
          messageRoles: ["assistant"],
          messageRunIds: [run.id],
          turnItemTypes: ["dynamic_tool"],
          turnItemRunIds: [run.id],
        },
      );
      let cardRaised = false;
      let readyToTry = false;
      let noticeShown = false;
      for (const item of turnItems) {
        if (item.type !== "dynamic_tool" || item.status !== "completed") continue;
        const name = resolveT3McpToolId(item.toolName);
        switch (name) {
          case "chief_ask":
          case "chief_confirm_card":
          case "chief_draft_message":
            cardRaised ||= !compactDynamicToolOutput(item.output)?.isError;
            break;
          case "chief_change_setting": {
            const output = compactDynamicToolOutput(item.output, name);
            cardRaised ||= output?.cardRaised === true && !output.isError;
            break;
          }
          case "chief_ready_to_try":
            readyToTry ||= !compactDynamicToolOutput(item.output)?.isError;
            break;
          case "send_to_user":
            noticeShown ||= !compactDynamicToolOutput(item.output)?.isError;
            break;
          default:
            noticeShown ||= sentMessageFromToolItem(item) !== undefined;
        }
      }
      classification = classifyChiefText({
        cause,
        failed: run.status !== "completed",
        text: messages.map(({ text }) => text).join("\n"),
        cardRaised,
        readyToTry,
        dueReminder: isDueReminder(origin.tellKey),
        noticeShown,
      });
    }
    const body: ChiefWake = {
      runId: run.id,
      messageId: run.userMessageId,
      cause,
      class: classification,
      at,
    };
    if (!ended) started.set(run.id, body);
    yield* store.putRecord({
      kind: "chief-wake",
      id: run.id,
      threadId: run.threadId,
      status: null,
      createdAt: at,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
      body,
    });
  });

  const prune = Effect.fn("ChiefWakes.prune")(function* () {
    const createdBefore = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 30 }));
    for (const filter of [
      { kind: "chief-wake" },
      { kind: "chief-notice", status: "shown" },
      { kind: "chief-notice", status: "given" },
    ] as const) {
      while (true) {
        const rows = yield* store.listRecords({ ...filter, createdBefore, limit: 100 });
        for (const row of rows) yield* store.removeRecord(filter.kind, row.id);
        if (rows.length < 100) break;
      }
    }
  });
  yield* forkParked(
    threads.streamReactorEvents("lifecycle").pipe(
      Stream.tapError((error) => Effect.logWarning("Chief could not follow wakes.", { error })),
      Stream.retry(Schedule.spaced("1 minute")),
      Stream.runForEach((event) => {
        if (event.type !== "run.created" && event.type !== "run.updated") return Effect.void;
        return record(event.payload).pipe(
          Effect.catch((error) => Effect.logWarning("Chief could not record a wake.", { error })),
        );
      }),
    ),
  );
  yield* forkParked(
    prune().pipe(
      Effect.catch((error) => Effect.logWarning("Chief could not clear old wakes.", { error })),
      Effect.repeat(Schedule.spaced("1 day")),
    ),
  );
  return ChiefWakes.of({ notice });
});

export const layer = Layer.effect(ChiefWakes, make);
