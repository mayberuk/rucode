import {
  ChiefError,
  chiefTellKey,
  type ChiefHeldMessage,
  type ChiefHold,
  type EnvironmentId,
  isQuiet,
  OrchestratorMcpThreadReadResult,
  type ThreadId,
} from "@t3tools/contracts";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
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
import { wasTold } from "./ChiefService.ts";
import { ChiefService } from "./services.ts";
import { readWakeOrigin } from "./wakeCause.ts";
import { textAsks } from "./wakeText.ts";

const HOLD_MINUTES = 5;
const AWAITED_HOURS = 24;
const HOLD_MAX_CHARS = 48_000;
const MINUTE = 60_000;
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
const due = (at: string) => Date.parse(at) + HOLD_MINUTES * MINUTE;
const note = ({ body, createdAt }: Held) => {
  if (body.heldWhileOff) return "Held until Chief is switched on again.";
  if (body.awaited) return "Delivered to Chief as its next turn.";
  return `Held for Chief, delivered about ${time(iso(due(createdAt)))}. An answer Chief is waiting for goes straight through.`;
};

const replay = (saved: Held, text: string): Offered => {
  if (saved.body.text !== text) return { changed: true };
  return saved.status === "passed" ? { queue: true } : { note: note(saved) };
};

const entry = (message: ChiefHeldMessage, stopped: boolean, local: EnvironmentId) =>
  `From ${message.title.trim().replace(/\s+/g, " ")} (${message.environmentLabel}) · thread ` +
  (message.environmentId === local
    ? message.threadId
    : `${JSON.stringify(message.threadId)} on linked environment ${JSON.stringify(message.environmentId)}`) +
  ` · sent ${message.at.slice(0, 16)}Z` +
  (stopped ? " (this chat has since stopped)" : "") +
  "\n" +
  message.text;
const render = (entries: ReadonlyArray<string>) =>
  `${entries.length} messages from other chats:\n${entries.join("\n\n")}`;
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
          Effect.timeout("10 seconds"),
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
    const states = new Map<string, boolean>();
    let offset = 0;
    while (offset < rows.length) {
      const entries: string[] = [];
      const batch: Held[] = [];
      for (; offset < rows.length; offset++) {
        const row = rows[offset]!;
        const id = chatId(row.body);
        const inactive = states.get(id) ?? (yield* stopped(row.body, current.environmentId));
        states.set(id, inactive);
        const line = entry(row.body, inactive, current.environmentId);
        if (entries.length > 0 && tooLong(render([...entries, line]))) break;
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
        text: render(entries),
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

  const release = Effect.fn("ChiefHold.release")(function* (
    flush: boolean,
    fromSender?: (row: Held) => boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (now < retryAt) return retryAt;
    const current = yield* chief.current;
    if (!current?.on) return Infinity;
    const pending = Option.getOrNull(yield* store.getSetting("chiefHold"))?.pending;
    if (pending) yield* deliver(pending, current.threadId);
    const backlog = yield* held;
    let rows = fromSender === undefined ? backlog : backlog.filter(fromSender);
    while (rows.length > 0) {
      const index = rows.findIndex(({ body }) => body.awaited !== null);
      if (index >= 0) {
        const sender = chatId(rows[index]!.body);
        const earlier = rows.slice(0, index + 1).filter(({ body }) => chatId(body) === sender);
        yield* send(earlier, current);
        const sent = new Set(earlier.map((row) => row.id));
        rows = rows.filter((row) => !sent.has(row.id));
        continue;
      }
      if (!flush && (yield* quiet)) {
        const at = due(rows[0]!.body.at);
        if (now < at) return at;
        const deadline = at + 10 * MINUTE;
        if (now < deadline) {
          const shell = yield* threads.getThreadShell(current.threadId);
          if (shell?.activeRunId != null || shell?.activityRunStatus != null) return deadline;
        }
      }
      yield* send(rows, current);
      break;
    }
    return Infinity;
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

  const consider = Effect.fn("ChiefHold.consider")(function* (
    send: Send,
    alreadySent: Parameters<ChiefGate["offer"]>[1],
    waiting: ReadonlyArray<Held>,
  ) {
    const saved = Option.getOrNull(yield* store.getRecord("chief-held", send.messageId));
    if (saved) return replay(saved, send.text);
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
    const message: ChiefHeldMessage = {
      messageId: send.messageId,
      seq: lastSeq + 1,
      text: send.text,
      environmentId,
      threadId: send.senderThreadId,
      title: send.senderTitle,
      environmentLabel: send.environmentLabel,
      at,
      awaited: null,
      batchId: null,
      ...(!current.on ? { heldWhileOff: true } : {}),
    };
    const pass = tooLong(render([entry(message, false, current.environmentId)]));
    if (pass || !holding) {
      const next = yield* release(true).pipe(Effect.catch(retry), Effect.ensuring(wake));
      const remaining = yield* held;
      if (!holding && !remaining.some(fromSender)) return { queue: true } as const;
      if (pass && (Number.isFinite(next) || remaining.length > 0)) return retrySend;
    }
    const row = yield* store
      .inTransaction(
        Effect.gen(function* () {
          const mark = Option.getOrNull(yield* store.getRecord("chief-awaited", chatId(message)));
          let awaited: ChiefHeldMessage["awaited"] = null;
          if (mark?.status === "waiting" && mark.body.at <= at && mark.body.until > at) {
            awaited = mark.body.by;
            yield* store.putRecord({ ...mark, status: "used", updatedAt: at });
          }
          // Keep the original estimate on retries, even after the batch has gone.
          const first = pass || awaited ? undefined : (yield* held).find((r) => !r.body.awaited);
          const row: Held = {
            kind: "chief-held",
            id: message.messageId,
            threadId: send.threadId,
            createdAt: first?.body.at ?? at,
            updatedAt: at,
            status: pass ? "passed" : "held",
            body: { ...message, awaited },
          };
          yield* store.putRecord(row);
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
          ? replay(saved, send.text)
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

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const previous = holder.chief;
      holder.chief = { offer, mark };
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
    const createdBefore = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 30 }));
    for (const kind of ["chief-held", "chief-awaited"] as const) {
      while (true) {
        const count = yield* store.inTransaction(
          Effect.gen(function* () {
            const rows = yield* store.listRecords({
              kind,
              ...(kind === "chief-held" ? { status: "released" } : {}),
              createdBefore,
              limit: 100,
            });
            for (const row of rows) yield* store.removeRecord(kind, row.id);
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
