import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ChiefError,
  chiefTellKey,
  type ChiefHeldMessage,
  type ChiefHold,
  ChiefMailReport,
  CHIEF_RIDE_MESSAGES,
  isQuiet,
} from "@t3tools/contracts/chief";
import { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { renderMail, renderMails } from "@t3tools/shared/chief/mail";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  AgentMessageGate,
  type ChiefGate,
  type Offered,
  type Send,
} from "../coordinator/AgentMessageGate.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Peer from "../peer/PeerMcpClient.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { byUrgency, holdMinutes, mailOf, mailReport, mainTextId, rideText } from "./chiefMail.ts";
import { wasTold } from "./ChiefService.ts";
import { ChiefService } from "./services.ts";
import { readWakeOrigin } from "./wakeCause.ts";
import { textAsks } from "./wakeText.ts";

/** For messages held by a version that did not record when each one is due. */
const UNDATED_HOLD_MINUTES = 5;
const BUSY_MINUTES = 10;
const CHIEF_MAIL_CONTEXT_KEY = "rucode_chief_mail";
const AWAITED_HOURS = 24;
const HOLD_MAX_CHARS = 48_000;
const MINUTE = 60_000;
const LINKED_LOOKUP = "3 seconds";
const receiptRetry = {
  retry:
    "RuCode could not check whether this message already arrived. Send it again with the same clientRequestId.",
};
const releaseRetry = {
  retry:
    "Earlier messages to Chief could not be delivered yet. Send this again in a minute with the same clientRequestId.",
};

type Held = Store.CoordinatorRecord<"chief-held">;
type Pending = NonNullable<ChiefHold["pending"]>;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const time = (at: string) => at.slice(11, 16) + "Z";
const chatId = ({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) => `${environmentId}:${threadId}`;
const due = ({ at, dueAt }: ChiefHeldMessage) =>
  dueAt === undefined ? Date.parse(at) + UNDATED_HOLD_MINUTES * MINUTE : Date.parse(dueAt);
const sameReport = Schema.toEquivalence(Schema.UndefinedOr(ChiefMailReport));
const ownText = (send: Send) => send.report?.text ?? send.text;
const note = ({ body }: Held) => {
  if (body.heldWhileOff) return "Held until Chief is switched on again.";
  const by = time(iso(Math.ceil(due(body) / MINUTE) * MINUTE));
  return (
    `Held for Chief. It goes along with Chief's next turn or is sent by ${by}, up to ${BUSY_MINUTES} minutes later while Chief is busy. Chief then reads it after the turn it is in.` +
    (body.report === undefined
      ? " Send `report` next time: a question that says your chat stopped goes out soonest."
      : "")
  );
};

const entry = (message: ChiefHeldMessage, stopped: boolean, local: EnvironmentId) =>
  renderMail(mailOf(message, stopped, local));
const tooLong = (text: string) => expandAssistantCitationsForProvider(text).length > HOLD_MAX_CHARS;

const install = Effect.gen(function* () {
  const holder = yield* AgentMessageGate;
  const store = yield* Store.CoordinatorStore;
  const chief = yield* ChiefService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* Threads.ThreadManagementService;
  const peer = Option.getOrUndefined(yield* Effect.serviceOption(Peer.PeerMcpClient));
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* Semaphore.make(1);
  const signal = yield* Queue.sliding<void>(1);
  const wake = Queue.offer(signal, undefined).pipe(Effect.asVoid);
  let retryAt = 0;
  let lastSeq: number | undefined;

  const mark: ChiefGate["mark"] = Effect.fn("ChiefHold.mark")(
    function* ({ callerThreadId, targets, text }) {
      const current = yield* chief.current;
      if (!current?.on || current.threadId !== callerThreadId) return;
      const shell = yield* threads.getThreadShell(callerThreadId);
      if (!shell?.activeRunId) return;
      const { runs } = yield* threads.getThreadRecords(callerThreadId, ["runs"], {
        runIds: [shell.activeRunId],
      });
      const run = runs[0];
      if (!run) return;
      const { ownAct } = yield* readWakeOrigin({ threads, store }, run);
      if (!ownAct && !textAsks(text)) return;
      yield* store.inTransaction(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const at = iso(now);
          for (const target of targets) {
            const id = chatId(target);
            const previous = Option.getOrNull(yield* store.getRecord("chief-awaited", id));
            const live = previous && previous.body.until > at ? previous : null;
            if (!ownAct && live?.status === "waiting" && live.body.by === "person") continue;
            yield* store.putRecord({
              kind: "chief-awaited",
              id,
              status: "waiting",
              threadId: target.threadId,
              createdAt: at,
              updatedAt: at,
              body: {
                by: ownAct ? "person" : "chief",
                at,
                until: iso(now + AWAITED_HOURS * 60 * MINUTE),
                noticeLeft: ownAct || live?.body.noticeLeft === true,
              },
            });
          }
        }),
      );
    },
    Effect.catch((error) =>
      Effect.logWarning("Chief could not mark a chat for a reply.", { error }),
    ),
  );

  const stopped = Effect.fn("ChiefHold.stopped")(
    function* ({ threadId, environmentId }: ChiefHeldMessage, here: EnvironmentId) {
      if (environmentId === here) {
        const shell = yield* threads.getThreadShell(threadId);
        return (
          !shell ||
          shell.archivedAt !== null ||
          shell.deletedAt !== null ||
          shell.status === "interrupted" ||
          shell.status === "cancelled" ||
          shell.latestRunStopRequested === true
        );
      }
      if (!peer) return false;
      return yield* peer
        .call({
          tool: "t3_thread_read",
          environmentId,
          arguments: { threadId, limit: 1, runLimit: 1, maxCharsPerItem: 1 },
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: OrchestratorMcpThreadReadResult,
        })
        .pipe(
          Effect.map(
            ({ thread }) =>
              thread.archived || thread.status === "interrupted" || thread.status === "cancelled",
          ),
          Effect.catch((error) => Effect.succeed(error.code === "thread_not_found")),
          Effect.timeout(LINKED_LOOKUP),
        );
    },
    Effect.orElseSucceed(() => false),
  );

  const savePending = Effect.fn("ChiefHold.savePending")(function* (pending: Pending | null) {
    yield* store.putSetting("chiefHold", { pending }, DateTime.formatIso(yield* DateTime.now));
  });

  const deliver = Effect.fn("ChiefHold.deliver")(function* (pending: Pending, threadId: ThreadId) {
    let accepted = false;
    if (pending.threadId !== threadId) {
      const receipt = yield* wasTold(threads, pending.threadId, pending.key);
      if (receipt === "unknown")
        return yield* new ChiefError({
          reason: "not-sent",
          detail: "Chief's receipt is unavailable.",
        });
      accepted = receipt === "yes";
      if (!accepted) yield* savePending({ ...pending, threadId });
    }
    if (!accepted) yield* chief.tell(pending.text, pending.key, threadId);
    yield* store.inTransaction(
      Effect.gen(function* () {
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        for (const id of pending.messageIds) {
          const row = Option.getOrNull(yield* store.getRecord("chief-held", id));
          if (row) yield* store.putRecord({ ...row, status: "released", updatedAt });
        }
        yield* savePending(null);
      }),
    );
  });

  const send = Effect.fn("ChiefHold.send")(function* (
    rows: ReadonlyArray<Held>,
    current: { environmentId: EnvironmentId; threadId: ThreadId },
  ) {
    const chats = new Map(rows.map(({ body }) => [chatId(body), body]));
    const states = new Map(
      yield* Effect.forEach(
        chats,
        ([id, body]) =>
          stopped(body, current.environmentId).pipe(
            Effect.map((inactive) => [id, inactive] as const),
          ),
        { concurrency: "unbounded" },
      ),
    );
    let offset = 0;
    while (offset < rows.length) {
      const entries: string[] = [];
      const batch: Held[] = [];
      for (; offset < rows.length; offset++) {
        const row = rows[offset]!;
        const inactive = states.get(chatId(row.body)) === true;
        const line = entry(row.body, inactive, current.environmentId);
        if (entries.length > 0 && tooLong(renderMails([...entries, line]))) break;
        entries.push(line);
        batch.push(row);
      }
      const id = yield* random.uuidV4();
      const forPerson = batch.some(({ body }) => body.awaited === "person");
      const pending: Pending = {
        id,
        key: `${forPerson ? "reply-for-person" : "held"}:${id}`,
        threadId: current.threadId,
        messageIds: batch.map(({ body }) => body.messageId),
        text: renderMails(entries),
      };
      yield* store.inTransaction(
        Effect.gen(function* () {
          yield* savePending(pending);
          for (const row of batch)
            yield* store.putRecord({ ...row, body: { ...row.body, batchId: id } });
        }),
      );
      yield* deliver(pending, current.threadId);
    }
  });

  const held = store
    .listRecords({ kind: "chief-held", status: "held", limit: -1 })
    .pipe(Effect.map((rows) => rows.toSorted((a, b) => a.body.seq - b.body.seq)));
  const quiet = store
    .getSetting("chiefProfile")
    .pipe(Effect.map((profile) => isQuiet(Option.getOrNull(profile))));

  /** A ride counts as read once the start that took it along completes; any other end puts it back. */
  const settleRides = Effect.fn("ChiefHold.settleRides")(function* (chiefId: ThreadId | undefined) {
    let open = false;
    for (const ride of yield* store.listRecords({
      kind: "chief-ride",
      status: "riding",
      limit: -1,
    })) {
      const { runId, attemptId, messageIds } = ride.body;
      const run = ride.threadId
        ? yield* threads.getThreadRecords(ride.threadId, ["runs"], { runIds: [runId] }).pipe(
            Effect.map(({ runs }) => runs[0] ?? null),
            Effect.orElseSucceed(() => (ride.threadId === chiefId ? undefined : null)),
          )
        : null;
      if (run === undefined || (run !== null && !Threads.isTerminalRunStatus(run.status))) {
        open = true;
        continue;
      }
      const read = run?.status === "completed" && run.activeAttemptId === attemptId;
      yield* store.inTransaction(
        Effect.gen(function* () {
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          for (const id of messageIds) {
            const row = Option.getOrNull(yield* store.getRecord("chief-held", id));
            if (row?.status === "riding")
              yield* store.putRecord({ ...row, status: read ? "released" : "held", updatedAt });
          }
          if (read) yield* store.putRecord({ ...ride, status: "given", updatedAt });
          else yield* store.removeRecord("chief-ride", ride.id);
        }),
      );
    }
    return open;
  });

  const release = Effect.fn("ChiefHold.release")(function* (
    flush: boolean,
    fromSender?: (row: Held) => boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (now < retryAt) return retryAt;
    const current = yield* chief.current;
    // The end of the turn wakes this too; looking again covers an end that was missed.
    const again = (yield* settleRides(current?.threadId)) ? now + BUSY_MINUTES * MINUTE : Infinity;
    if (!current?.on) return again;
    const pending = Option.getOrNull(yield* store.getSetting("chiefHold"))?.pending;
    if (pending) yield* deliver(pending, current.threadId);
    const backlog = yield* held;
    const rows = fromSender === undefined ? backlog : backlog.filter(fromSender);
    if (rows.length === 0) return again;
    if (!flush && (yield* quiet)) {
      const at = rows.reduce((first, { body }) => Math.min(first, due(body)), Infinity);
      if (now < at) return Math.min(at, again);
      const deadline = at + BUSY_MINUTES * MINUTE;
      if (now < deadline) {
        const shell = yield* threads.getThreadShell(current.threadId);
        const urgent = rows.some(
          ({ body }) =>
            due(body) <= now && holdMinutes(body.report, body.awaited, body.urgent) <= 5,
        );
        // Work left running in the background does not keep Chief from taking a turn.
        if (shell?.activeRunId != null || (!urgent && shell?.activityRunStatus != null))
          return deadline;
      }
    }
    yield* send(byUrgency(rows), current);
    return again;
  });

  const retry = Effect.fn("ChiefHold.retry")(function* (error: unknown) {
    yield* Effect.logWarning("Chief could not deliver held messages.", { error });
    retryAt = (yield* Clock.currentTimeMillis) + MINUTE;
    return retryAt;
  });

  const hasQueuedFromSender = Effect.fn("ChiefHold.hasQueuedFromSender")(function* (
    current: { threadId: ThreadId; environmentId: EnvironmentId },
    sender: { threadId: ThreadId; environmentId: EnvironmentId },
  ) {
    const { runs } = yield* threads.getThreadRecords(current.threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const batches = new Set<string>();
    const direct = [];
    for (const run of runs) {
      if (run.queueHeld === true) continue;
      const key = chiefTellKey(run.userMessageId, current.threadId);
      if (key?.startsWith("held:") || key?.startsWith("reply-for-person:")) {
        batches.add(key.slice(key.indexOf(":") + 1));
      } else {
        direct.push(run.userMessageId);
      }
    }
    if (direct.length > 0) {
      const messages = yield* threads.getMessagesById(current.threadId, direct);
      for (const message of messages.values()) {
        if (
          (message.linkedSender?.threadId ?? message.senderThreadId) === sender.threadId &&
          (message.linkedSender?.environmentId ?? current.environmentId) === sender.environmentId
        )
          return true;
      }
    }
    if (batches.size === 0) return false;
    const released = yield* store.listRecords({
      kind: "chief-held",
      status: "released",
      limit: -1,
    });
    return released.some(
      ({ body }) =>
        body.threadId === sender.threadId &&
        body.environmentId === sender.environmentId &&
        body.batchId !== null &&
        batches.has(body.batchId),
    );
  });

  const keepDetail = (
    { id, title, text }: { readonly id: string; readonly title: string; readonly text: string },
    messageId: ChiefHeldMessage["messageId"],
    at: string,
  ) =>
    store.putRecord({
      kind: "chief-detail",
      id,
      status: null,
      threadId: null,
      createdAt: at,
      updatedAt: at,
      body: { messageId, title, text },
    });

  const replay = Effect.fn("ChiefHold.replay")(function* (saved: Held, send: Send) {
    const changed: Offered = { changed: true };
    // A version without reports kept the text that carries the report too.
    const asText = saved.body.report === undefined && saved.body.text === send.text;
    const report = asText
      ? undefined
      : send.report && mailReport(send.report.fields, saved.body.seq);
    if (!asText && (saved.body.text !== ownText(send) || !sameReport(saved.body.report, report)))
      return changed;
    if (saved.status === "passed") return { queue: true } satisfies Offered;
    for (const [index, { id, text }] of (report?.details ?? []).entries()) {
      if (text !== undefined) continue;
      const kept = Option.getOrNull(yield* store.getRecord("chief-detail", id));
      if (kept && kept.body.text !== send.report?.fields.details?.[index]?.text) return changed;
    }
    return { note: note(saved) } satisfies Offered;
  });

  const consider = Effect.fn("ChiefHold.consider")(function* (
    send: Send,
    alreadySent: Parameters<ChiefGate["offer"]>[1],
    waiting: ReadonlyArray<Held>,
  ) {
    const saved = Option.getOrNull(yield* store.getRecord("chief-held", send.messageId));
    if (saved) return yield* replay(saved, send);
    if (send.senderThreadId === null) return null;
    const current = yield* chief.current;
    if (!current || current.threadId !== send.threadId) return null;
    const environmentId = send.senderEnvironmentId ?? current.environmentId;
    if (environmentId === current.environmentId && send.senderThreadId === current.threadId)
      return null;
    const holding = !send.hasAttachments && current.on && (yield* quiet);
    const sender = { threadId: send.senderThreadId, environmentId };
    const fromSender = ({ body }: Held) =>
      body.threadId === sender.threadId && body.environmentId === sender.environmentId;
    if (!holding && !(yield* held).some(fromSender)) {
      return waiting.some(fromSender) || (yield* hasQueuedFromSender(current, sender))
        ? ({ queue: true } as const)
        : null;
    }
    const receipt = yield* alreadySent;
    if (receipt === "yes") return null;
    if (receipt === "unknown") return receiptRetry;

    const retrySend = current.on
      ? releaseRetry
      : {
          retry:
            "Chief is off. When Chief is switched on again, resend this with the same clientRequestId.",
        };
    if (send.hasAttachments) {
      yield* release(true, fromSender).pipe(Effect.catch(retry), Effect.ensuring(wake));
      return (yield* held).some(fromSender) ? retrySend : ({ queue: true } as const);
    }

    if (lastSeq === undefined) {
      const rows = yield* store.listRecords({ kind: "chief-held", limit: -1 });
      lastSeq = rows.reduce((max, row) => Math.max(max, row.body.seq), 0);
    }
    const at = DateTime.formatIso(yield* DateTime.now);
    const seq = lastSeq + 1;
    const report = send.report && mailReport(send.report.fields, seq);
    const urgent =
      send.mode === "steer" &&
      (send.senderCoordinates ||
        (environmentId === current.environmentId &&
          (yield* holder.coordinates(send.senderThreadId))));
    const message: ChiefHeldMessage = {
      messageId: send.messageId,
      seq,
      text: ownText(send),
      environmentId,
      threadId: send.senderThreadId,
      title: send.senderTitle,
      environmentLabel: send.environmentLabel,
      at,
      awaited: null,
      batchId: null,
      ...(report === undefined ? {} : { report }),
      ...(urgent ? { urgent: true } : {}),
      ...(!current.on ? { heldWhileOff: true } : {}),
    };
    const pass = tooLong(renderMails([entry(message, false, current.environmentId)]));
    if (pass || !holding) {
      yield* release(true).pipe(Effect.catch(retry), Effect.ensuring(wake));
      const remaining = yield* held;
      if (!holding && !remaining.some(fromSender)) return { queue: true } as const;
      if (pass && remaining.length > 0) return retrySend;
    }
    const row = yield* store
      .inTransaction(
        Effect.gen(function* () {
          const mark = Option.getOrNull(yield* store.getRecord("chief-awaited", chatId(message)));
          let awaited: ChiefHeldMessage["awaited"] = null;
          if (
            // A note is news on the way, so the answer they wait for is still to come.
            report?.kind !== "note" &&
            mark?.status === "waiting" &&
            mark.body.at <= at &&
            mark.body.until > at
          ) {
            awaited = mark.body.by;
            if (report?.kind !== "question")
              yield* store.putRecord({ ...mark, status: "used", updatedAt: at });
          }
          const row: Held = {
            kind: "chief-held",
            id: message.messageId,
            threadId: send.threadId,
            createdAt: at,
            updatedAt: at,
            status: pass ? "passed" : "held",
            body: {
              ...message,
              awaited,
              dueAt: iso(Date.parse(at) + holdMinutes(report, awaited, message.urgent) * MINUTE),
            },
          };
          yield* store.putRecord(row);
          for (const [index, detail] of (report?.details ?? []).entries()) {
            if (pass || detail.text !== undefined) continue;
            const { title, text } = send.report!.fields.details![index]!;
            yield* keepDetail({ id: detail.id, title, text }, message.messageId, at);
          }
          return row;
        }),
      )
      .pipe(
        Effect.tap(() => {
          lastSeq = message.seq;
          return pass ? Effect.void : wake;
        }),
        // A disconnect after commit must not strand the first message without a timer.
        Effect.uninterruptible,
        Effect.catch((error) =>
          Effect.logWarning("Chief could not store a message.", { error }).pipe(Effect.as(null)),
        ),
      );
    if (pass) return { queue: true } as const;
    if (row) return { note: note(row) };
    if (!holding) return retrySend;
    return waiting.some(fromSender) || (yield* hasQueuedFromSender(current, sender))
      ? ({ queue: true } as const)
      : null;
  });

  let chiefId: ThreadId | null = null;
  const offer: ChiefGate["offer"] = Effect.fn("ChiefHold.offer")(
    function* (send, alreadySent) {
      if (send.createdBy !== "agent") return null;
      const target = yield* settings.getSettings.pipe(
        Effect.map(({ chiefThreadId }) => chiefThreadId),
        Effect.orElseSucceed(() => chiefId),
      );
      if (send.threadId !== target) {
        const saved = Option.getOrNull(yield* store.getRecord("chief-held", send.messageId));
        if (!saved) return null;
        return saved.threadId === send.threadId
          ? yield* replay(saved, send)
          : ({ changed: true } as const);
      }
      const immediate = yield* lock.withPermitsIfAvailable(1)(consider(send, alreadySent, []));
      if (Option.isSome(immediate)) return immediate.value;
      // A flush can queue this sender's backlog while we wait. Steering would jump that queue.
      const waiting = yield* held;
      return yield* lock.withPermit(consider(send, alreadySent, waiting));
    },
    Effect.catch((error) =>
      Effect.logWarning("Chief could not check a previous send.", { error }).pipe(
        Effect.as<Offered>(receiptRetry),
      ),
    ),
  );

  const ride: ChiefGate["ride"] = Effect.fn("ChiefHold.ride")(
    function* ({ threadId, runId, attemptId, forPerson }) {
      const current = yield* chief.current;
      if (!current?.on || current.threadId !== threadId) return [];
      const textFor = Effect.fn("ChiefHold.rideText")(function* ({ body }: Held) {
        // Asking a linked server could hold up the turn, so only a chat here is checked.
        const inactive =
          body.environmentId === current.environmentId &&
          (yield* stopped(body, current.environmentId));
        const fitted = rideText(body, inactive, current.environmentId);
        return (
          fitted && {
            ...fitted,
            inactive,
            entry: { key: `${CHIEF_MAIL_CONTEXT_KEY}_${body.seq}`, text: fitted.text },
          }
        );
      });
      const board = Effect.fn("ChiefHold.board")(function* (
        rows: ReadonlyArray<Held>,
        at: string,
        again: boolean,
      ) {
        if (rows.length === 0) return [];
        const riding: Array<{
          readonly row: Held;
          readonly fitted: NonNullable<Effect.Success<ReturnType<typeof textFor>>>;
        }> = [];
        for (const row of rows) {
          if (riding.length === CHIEF_RIDE_MESSAGES) break;
          const fitted = yield* textFor(row);
          if (fitted) riding.push({ row, fitted });
        }
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        const chats = new Set(riding.map(({ row }) => chatId(row.body)));
        return yield* store.inTransaction(
          Effect.gen(function* () {
            // This turn can end while its messages are looked up; they are not its own any more.
            if (again) {
              const ride = Option.getOrNull(yield* store.getRecord("chief-ride", runId));
              if (ride?.status !== "riding") return [];
            }
            for (const row of rows)
              if (row.status === "riding" && !riding.some((taken) => taken.row === row))
                yield* store.putRecord({ ...row, status: "held", updatedAt });
            for (const { row, fitted } of riding) {
              yield* store.putRecord({ ...row, status: "riding", updatedAt });
              for (const detail of fitted.kept)
                yield* keepDetail(detail, row.body.messageId, updatedAt);
            }
            if (riding.length === 0) {
              yield* store.removeRecord("chief-ride", runId);
              return [];
            }
            const { environmentId, threadId: sender, title } = riding[0]!.row.body;
            yield* store.putRecord({
              kind: "chief-ride",
              id: runId,
              status: "riding",
              threadId,
              createdAt: at,
              updatedAt,
              body: {
                runId,
                attemptId,
                at,
                chats: chats.size,
                ...(chats.size === 1 ? { chat: { environmentId, threadId: sender, title } } : {}),
                ...(riding.some(({ row }) => row.body.report?.kind === "question")
                  ? { asked: true }
                  : {}),
                messageIds: riding.map(({ row }) => row.body.messageId),
                stoppedIds: riding.flatMap(({ row, fitted }) =>
                  fitted.inactive ? [row.body.messageId] : [],
                ),
              },
            });
            return riding.map(({ fitted }) => fitted.entry);
          }),
        );
      });
      // A turn that starts again gets the messages it already has, never more.
      const earlier = Option.getOrNull(yield* store.getRecord("chief-ride", runId));
      if (earlier) {
        const rows = yield* Effect.forEach(earlier.body.messageIds, (id) =>
          store.getRecord("chief-held", id),
        );
        return yield* board(rows.flatMap(Option.toArray), earlier.body.at, true);
      }
      const taken = yield* lock
        .withPermitsIfAvailable(1)(
          Effect.gen(function* () {
            // Chief can move to another chat or be turned off while this waits for the lock.
            const still = yield* chief.current;
            if (!still?.on || still.threadId !== threadId || !(yield* quiet)) return [];
            const pending = Option.getOrNull(yield* store.getSetting("chiefHold"))?.pending;
            const rows = byUrgency(yield* held).filter(
              ({ body }) =>
                !pending?.messageIds.includes(body.messageId) &&
                (forPerson || body.awaited !== "person"),
            );
            return yield* board(rows, DateTime.formatIso(yield* DateTime.now), false);
          }),
        )
        .pipe(
          // Waiting without end could lock up: whoever holds the lock may be starting this very turn.
          Effect.repeat({
            until: Option.isSome,
            schedule: Schedule.spaced("50 millis"),
            times: 80,
          }),
        );
      return Option.getOrElse(taken, () => []);
    },
    Effect.catch((error) =>
      Effect.logWarning("Chief's waiting messages could not join its turn.", { error }).pipe(
        Effect.as([]),
      ),
    ),
  );

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const previous = holder.chief;
      holder.chief = { offer, mark, ride };
      return previous;
    }),
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) delete holder.chief;
        else holder.chief = previous;
      }),
  );

  yield* forkParked(
    chief.snapshot.pipe(
      Stream.changesWith(
        (a, b) =>
          a.chiefThreadId === b.chiefThreadId &&
          a.profile?.on === b.profile?.on &&
          isQuiet(a.profile) === isQuiet(b.profile),
      ),
      Stream.retry(Schedule.spaced("1 minute")),
      Stream.runForEach(({ chiefThreadId }) => {
        chiefId = chiefThreadId;
        return wake;
      }),
    ),
  );
  yield* forkParked(
    threads.streamReactorEvents("lifecycle").pipe(
      Stream.filter(
        (event) =>
          event.type === "run.updated" &&
          event.threadId === chiefId &&
          Threads.isTerminalRunStatus(event.payload.status),
      ),
      Stream.retry(Schedule.spaced("1 minute")),
      Stream.runForEach(() => wake),
    ),
  );
  yield* forkParked(
    Effect.forever(
      Effect.gen(function* () {
        const next = yield* release(false).pipe(Effect.catch(retry), lock.withPermit);
        if (!Number.isFinite(next)) yield* Queue.take(signal);
        else
          yield* Queue.take(signal).pipe(
            Effect.timeoutOrElse({
              duration: Math.max(0, next - (yield* Clock.currentTimeMillis)),
              orElse: () => Effect.void,
            }),
          );
      }),
    ),
  );

  const prune = Effect.fn("ChiefHold.prune")(function* () {
    const updatedBefore = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 30 }));
    for (const { kind, ...status } of [
      { kind: "chief-held", status: "released" },
      { kind: "chief-held", status: "passed" },
      { kind: "chief-awaited" },
      { kind: "chief-ride", status: "given" },
    ] as const) {
      while (true) {
        const count = yield* store.inTransaction(
          Effect.gen(function* () {
            const rows = yield* store.listRecords({
              kind,
              ...status,
              updatedBefore,
              limit: 100,
            });
            for (const row of rows) {
              yield* store.removeRecord(kind, row.id);
              if (row.kind !== "chief-held") continue;
              const { seq, report } = (row as Held).body;
              for (const id of [mainTextId(seq), ...(report?.details ?? []).map(({ id }) => id)])
                yield* store.removeRecord("chief-detail", id);
            }
            return rows.length;
          }),
        );
        if (count < 100) break;
      }
    }
  });
  yield* forkParked(
    prune().pipe(
      Effect.catch((error) => Effect.logWarning("Chief could not clear old messages.", { error })),
      Effect.repeat(Schedule.spaced("1 day")),
    ),
  );
});

export const layer = Layer.effectDiscard(install);
