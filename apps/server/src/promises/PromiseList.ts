import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChiefError, type ChiefProfile } from "@t3tools/contracts/chief";
import {
  CoordinatorDirectoryResult,
  type CoordinatorSnapshot,
} from "@t3tools/contracts/coordinator";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import {
  ChiefWorkReadingResult,
  PromiseChiefs,
  listRunsOn,
  promiseModeOf,
  type ChiefListParameters,
  type KeptReading,
  type ListEvent,
  type ListLine,
  type PieceRef,
  type PromiseMode,
} from "@t3tools/contracts/promises";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { wasTold } from "../chief/ChiefService.ts";
import { ChiefService } from "../chief/services.ts";
import { CoordinatorService } from "../coordinator/CoordinatorService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import { forkParked } from "../serverActivation.ts";
import { judge, nextListMessage, type JudgeInput, type Quiet } from "./judge.ts";
import { keepReading, type ReadingAnswer } from "./keepReading.ts";
import { coverageGaps, listText, type ListInput, type ListText } from "./listText.ts";
import type { LoginWork } from "./nowList.ts";
import { isPersonsAct } from "./personMessages.ts";
import { trialReport } from "./trialReport.ts";
import * as WorkReading from "./WorkReading.ts";

type EventRow = Store.CoordinatorRecord<"list-event">;
type ReadingRow = Store.CoordinatorRecord<"work-reading">;
type Warning = Extract<ListEvent, { type: "warning" }>;
type WarningRow = EventRow & { readonly body: Warning };
type View = ChiefListParameters["view"] | ChiefListParameters;
const minute = 60_000;
/** A message this recent belongs to the talk the list is asked in. */
const LOOKED_AFTER_MS = 180 * minute;
const NEVER_LOOKED_MS = 24 * 60 * minute;
const RECENT_MESSAGES = 200;
const sameChiefs = Schema.toEquivalence(PromiseChiefs);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const date = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
});
const pieceKey = (p: PieceRef) => JSON.stringify([p.environmentId, p.initiative, p.part]);
const warning = (row: EventRow): row is WarningRow => row.body.type === "warning";
const storeFailed = () =>
  new ChiefError({ reason: "store-failed", detail: "The promise list store failed." });

export interface PostSource {
  readonly list: ListText;
  readonly all: ReadonlyArray<ListLine>;
  readonly gaps: ReadonlyArray<ListLine>;
}

export class PromiseList extends Context.Service<
  PromiseList,
  {
    readonly list: (view?: View, page?: number) => Effect.Effect<ListText, ChiefError>;
    readonly turnText: Effect.Effect<string, ChiefError>;
    readonly trial: (from: string, to: string) => Effect.Effect<string, ChiefError>;
    readonly runsOn: Effect.Effect<string | null, ChiefError>;
    readonly forPost: Effect.Effect<PostSource | null, ChiefError>;
    readonly changes: Stream.Stream<void>;
  }
>()("t3/promises/PromiseList") {}

function history(rows: ReadonlyArray<EventRow>, mode: PromiseMode, unknown: ReadonlySet<string>) {
  const told = new Map<string, number[]>();
  const pending = new Set<string>();
  let last: number | null = null;
  for (const row of rows) {
    if (!warning(row) || (mode !== "trial" && row.status === "written-down")) continue;
    const at = Date.parse(row.body.at);
    if (!unknown.has(row.id)) last = Math.max(last ?? at, at);
    for (const item of row.body.items) {
      if (row.status === "due") pending.add(item.piece ? pieceKey(item.piece) : item.key);
      const times = told.get(item.key) ?? [];
      times.push(at);
      told.set(item.key, times);
    }
  }
  return { told, last, pending };
}

function storedItems(items: ReadonlyArray<Quiet>, text: string): Warning["items"] {
  // The final line may include the overflow count. Retries must reproduce it without rejudging.
  const lines = text.split("\n- ").slice(1);
  return items.map((item, index) => ({
    ...item,
    quietSince: iso(item.quietSince),
    dueAt: iso(item.dueAt),
    line: item.nth === 2 ? lines[index]!.slice("still ".length) : lines[index]!,
  }));
}
function warningText(body: Warning) {
  return [
    `From the list of promises, as of ${clock.format(Date.parse(body.at))}.`,
    ...body.items.map((item) => "- " + (item.nth === 2 ? "still " : "") + item.line),
  ].join("\n");
}
function facts(kept: KeptReading) {
  return JSON.stringify(kept, (key, value: unknown) =>
    key === "receivedAt" || key === "readAt" || key === "syncedAt" ? undefined : value,
  );
}

const make = Effect.gen(function* () {
  const chief = yield* ChiefService;
  const threads = yield* Threads.ThreadManagementService;
  const store = yield* Store.CoordinatorStore;
  const random = yield* SecureRandom.SecureRandom;
  const links = Option.getOrUndefined(yield* Effect.serviceOption(PeerLinks.PeerLinks));
  const client = Option.getOrUndefined(yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient));
  const local = Option.getOrUndefined(yield* Effect.serviceOption(WorkReading.WorkReading));
  const coordinator = Option.getOrUndefined(yield* Effect.serviceOption(CoordinatorService));
  for (const [name, service] of Object.entries({
    PeerLinks: links,
    PeerMcpClient: client,
    WorkReading: local,
    CoordinatorService: coordinator,
  })) {
    if (!service) yield* Effect.logWarning("The promise list cannot read a source.", { name });
  }
  const changes = yield* PubSub.unbounded<void>();
  const located = yield* Latch.make();
  const signal = yield* Queue.sliding<void>(1);
  const wake = Queue.offer(signal, undefined).pipe(Effect.asVoid);
  const events = store.listRecords({ kind: "list-event", oldestFirst: true, limit: -1 });
  const entries = store
    .listRecords({ kind: "promise", limit: -1 })
    .pipe(
      Effect.map((rows) => rows.map((row) => ({ entry: row.body, open: row.status === "open" }))),
    );
  const profile = store.getSetting("chiefProfile").pipe(Effect.map(Option.getOrNull));
  const hosts = store
    .getSetting("promiseChiefs")
    .pipe(Effect.map((value) => Option.getOrNull(value) ?? { chiefs: [] }));
  let owner: string | null = null;
  let logins: JudgeInput["logins"] | null = null;
  let nextPoll = 0;
  let active = "";
  const cache = new Map<string, ReadingRow>();
  const answered = new Map<EnvironmentId, LoginWork>();
  let work: ReadonlyArray<LoginWork> = [];
  /** Without an answer from live chats, the last one stays and says since when. */
  const keepWork = (
    environmentId: EnvironmentId,
    snapshot: CoordinatorSnapshot | null | undefined,
    at: string,
  ) => {
    const before = answered.get(environmentId);
    const kept: LoginWork =
      snapshot === undefined ||
      snapshot?.sources.some(({ source, state }) => source === "rucode-events" && state !== "live")
        ? {
            environmentId,
            failedSince: before?.failedSince ?? at,
            snapshot: before?.snapshot ?? null,
          }
        : { environmentId, failedSince: null, snapshot };
    answered.set(environmentId, kept);
    return kept;
  };

  const addEvent = Effect.fn("PromiseList.addEvent")(function* (
    body: ListEvent,
    at: string,
    status: string | null = null,
  ) {
    const row: EventRow = {
      kind: "list-event",
      id: yield* random.uuidV4(),
      threadId: null,
      createdAt: at,
      updatedAt: at,
      status,
      body,
    };
    yield* store.putRecord(row);
    return row;
  });
  const closeOutages = Effect.fn("PromiseList.closeOutages")(function* (
    environmentId: EnvironmentId,
    previous: KeptReading["failedSince"],
    current: KeptReading["failedSince"],
    endedAt: string,
  ) {
    for (const [source, { at, why }] of Object.entries(previous)) {
      if (current[source]?.at !== at)
        yield* addEvent(
          { type: "outage", environmentId, source, startedAt: at, endedAt, why },
          endedAt,
        );
    }
  });
  const discover = Effect.fn("PromiseList.discover")(function* (
    peers: ReadonlyArray<PeerLinkSummary> | null,
    environmentId: EnvironmentId,
    own: ChiefProfile,
  ) {
    const prior = yield* hosts;
    if (!peers)
      return listRunsOn({ environmentId, createdAt: own.createdAt }, prior)?.label ?? null;
    const answers = yield* Effect.forEach(
      peers.filter((p) => p.access === "full-access"),
      Effect.fnUntraced(function* (peer) {
        const { environmentId } = peer;
        const answer =
          client && peer.status === "reachable" && links?.disabled === undefined
            ? yield* client
                .call({
                  environmentId,
                  tool: "coordinator_directory",
                  arguments: {},
                  // A directory answer carries its snapshot only for a full-access call.
                  limits: { runtimeMode: "full-access", interactionMode: "default" },
                  success: CoordinatorDirectoryResult,
                })
                .pipe(
                  Effect.timeout("10 seconds"),
                  Effect.orElseSucceed(() => null),
                )
            : null;
        const own = answer?.environmentId === environmentId ? answer : null;
        const label = peer.label.slice(0, 200);
        const chiefs = !own
          ? prior.chiefs.filter((c) => c.environmentId === environmentId)
          : own.chief
            ? [{ environmentId, label, createdAt: own.chief.createdAt }]
            : [];
        return {
          chiefs,
          work: keepWork(
            environmentId,
            own ? (own.snapshot ?? null) : undefined,
            iso(yield* Clock.currentTimeMillis),
          ),
        };
      }),
      { concurrency: "unbounded" },
    );
    work = answers.map((answer) => answer.work);
    const next = { chiefs: answers.flatMap(({ chiefs }) => chiefs) };
    if (!sameChiefs(prior, next))
      yield* store.putSetting("promiseChiefs", next, iso(yield* Clock.currentTimeMillis));
    return listRunsOn({ environmentId, createdAt: own.createdAt }, next)?.label ?? null;
  });

  const ask = Effect.fn("PromiseList.ask")(function* (
    environmentId: EnvironmentId,
    peer?: PeerLinkSummary,
  ): Effect.fn.Return<ReadingAnswer> {
    if (peer?.access === "read-only") return { environmentId, why: "read-only link" };
    if (peer && peer.status !== "reachable") return { environmentId, why: peer.status };
    if (peer && links?.disabled !== undefined) return { environmentId, why: "links disabled" };
    const effect = peer
      ? client?.call({
          environmentId,
          tool: "chief_work_reading",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: ChiefWorkReadingResult,
        })
      : local?.read;
    if (!effect) return { environmentId, why: "work reading unavailable" };
    return yield* effect.pipe(
      Effect.timeout("10 seconds"),
      Effect.map((reading) => ({ environmentId, reading })),
      Effect.catch((error) =>
        Effect.succeed({
          environmentId,
          why:
            error._tag === "TimeoutError"
              ? "no answer in 10 seconds"
              : error.code === "invalid_request"
                ? "older version without work readings"
                : error.message,
        }),
      ),
      Effect.catchDefect((defect) =>
        Effect.logError("Work reading failed", { environmentId, defect }).pipe(
          Effect.as({ environmentId, why: "work reading failed" }),
        ),
      ),
    );
  });
  const gather = Effect.fn("PromiseList.gather")(function* (
    here: EnvironmentId,
    peers: ReadonlyArray<PeerLinkSummary> | null,
    since: string,
  ) {
    if (!cache.size)
      for (const row of yield* store.listRecords({ kind: "work-reading", limit: -1 }))
        cache.set(row.id, row);
    const linked = peers
      ? peers.map((peer) => ({
          environmentId: peer.environmentId,
          label: peer.label,
          linkedSince: iso(Math.max(Date.parse(since), DateTime.toEpochMillis(peer.linkedAt))),
          peer,
        }))
      : (logins ?? [])
          .filter((login) => login.environmentId !== here)
          .map(({ environmentId, label, kept }) => ({
            environmentId,
            label,
            linkedSince: kept.linkedSince,
            peer: undefined,
          }));
    const targets = [
      { environmentId: here, label: "here", linkedSince: since, peer: undefined },
      ...linked,
    ];
    const removedAt = iso(yield* Clock.currentTimeMillis);
    const stillLinked = new Set<string>(targets.map(({ environmentId }) => environmentId));
    const removed =
      peers === null ? [] : [...cache.values()].filter(({ id }) => !stillLinked.has(id));
    const answers = yield* Effect.forEach(
      targets,
      Effect.fnUntraced(function* ({ environmentId, label, linkedSince, peer }) {
        const answer =
          !peer && environmentId !== here
            ? { environmentId, why: "could not read the links" }
            : yield* ask(environmentId, peer);
        const now = yield* Clock.currentTimeMillis;
        const prior = cache.get(environmentId);
        const before = prior?.body;
        const initial: KeptReading = {
          reading: null,
          receivedAt: null,
          linkedSince,
          failedSince: {},
          requests: {},
        };
        const kept = keepReading(
          before && before.linkedSince === linkedSince ? before : initial,
          environmentId === here && (!peers || !client) && "reading" in answer
            ? {
                environmentId,
                reading: {
                  ...answer.reading,
                  failed: [
                    ...answer.reading.failed,
                    { source: "links", why: "linked servers unavailable" },
                  ],
                },
              }
            : answer,
          now,
        );
        const at = iso(now);
        const row: ReadingRow = {
          kind: "work-reading",
          id: environmentId,
          status: null,
          threadId: null,
          createdAt: prior?.createdAt ?? at,
          updatedAt: at,
          body: kept,
        };
        const save =
          !prior ||
          now - Date.parse(prior.updatedAt) >= 10 * minute ||
          facts(prior.body) !== facts(kept);
        return {
          row,
          prior,
          save,
          login: {
            environmentId,
            label: kept.reading?.label ?? label,
            linked: true,
            readable: !kept.failedSince.login,
            tooOld: false,
            kept,
          },
        };
      }),
      { concurrency: "unbounded" },
    );
    yield* store.inTransaction(
      Effect.gen(function* () {
        for (const { id, kind, body } of removed) {
          yield* closeOutages(EnvironmentId.make(id), body.failedSince, {}, removedAt);
          yield* store.removeRecord(kind, id);
        }
        for (const { row, prior, save, login } of answers) {
          if (!save) continue;
          yield* store.putRecord(row);
          const old = prior?.body.failedSince ?? {};
          const current = row.body.failedSince;
          const { environmentId } = login;
          yield* closeOutages(environmentId, old, current, row.updatedAt);
          for (const [source, { at, why }] of Object.entries(current)) {
            if (old[source]?.at !== at)
              yield* addEvent(
                { type: "outage", environmentId, source, startedAt: at, endedAt: null, why },
                row.updatedAt,
              );
          }
        }
      }),
    );
    for (const { id } of removed) cache.delete(id);
    const result: JudgeInput["logins"][number][] = [];
    for (const { row, prior, save, login } of answers) {
      cache.set(row.id, save || !prior ? row : { ...row, updatedAt: prior.updatedAt });
      result.push(login);
    }

    return result;
  });

  const deliver = Effect.fn("PromiseList.deliver")(function* (
    row: WarningRow,
    target: ThreadId | null,
  ) {
    const key = "promise-list:" + row.id;
    const to = row.body.to;
    if (!to) return "unknown";
    let status = "sent";
    if (to !== target) {
      const receipt = yield* wasTold(threads, to, key);
      if (receipt === "unknown") return "unknown";
      if (receipt === "no") {
        if (!target) {
          status = "written-down";
          const { to: _, ...body } = row.body;
          row = { ...row, body };
        } else {
          row = {
            ...row,
            body: { ...row.body, to: target },
            updatedAt: iso(yield* Clock.currentTimeMillis),
          };
          yield* store.inTransaction(store.putRecord(row));
        }
      }
    }
    if (target && row.body.to === target) {
      const sent = yield* chief.tell(warningText(row.body), key, target).pipe(Effect.result);
      if (sent._tag === "Failure") return "refused";
    }
    yield* store.inTransaction(
      store.putRecord({ ...row, status, updatedAt: iso(yield* Clock.currentTimeMillis) }),
    );
    return "resolved";
  });
  const pending = Effect.fn("PromiseList.pending")(function* (target: ThreadId | null) {
    const unknown = new Set<string>();
    const due = yield* store.listRecords({
      kind: "list-event",
      status: "due",
      oldestFirst: true,
      limit: -1,
    });
    for (const row of due) {
      if (warning(row) && (yield* deliver(row, target)) === "unknown") unknown.add(row.id);
    }
    return unknown;
  });
  const record = Effect.fn("PromiseList.record")(function* (
    rows: ReadonlyArray<EventRow>,
    input: JudgeInput,
    now: number,
  ) {
    const latest = new Map<string, { readonly at: string; readonly what: string }>();
    for (const login of input.logins)
      for (const initiative of login.kept.reading?.initiatives ?? []) {
        for (const { part, recorded } of initiative.pieces) {
          if (recorded)
            latest.set(
              pieceKey({ environmentId: login.environmentId, initiative: initiative.slug, part }),
              recorded,
            );
        }
      }
    const seen = Map.groupBy(
      rows.flatMap((r) => (r.body.type === "recorded" ? [r.body] : [])),
      (r) => pieceKey(r.piece),
    );
    for (const row of rows) {
      if (!warning(row)) continue;
      for (const { piece } of row.body.items) {
        if (!piece) continue;
        const id = pieceKey(piece);
        const recorded = seen.get(id);
        const found = recorded?.findIndex((r) => Date.parse(r.at) > Date.parse(row.body.at)) ?? -1;
        if (recorded && found >= 0) {
          recorded.splice(found, 1);
          continue;
        }
        const fact = latest.get(id);
        if (fact && Date.parse(fact.at) > Date.parse(row.body.at))
          yield* addEvent({ type: "recorded", piece, ...fact }, iso(now));
      }
    }
  });

  const pass = Effect.fn("PromiseList.pass")(function* () {
    const start = yield* Clock.currentTimeMillis;
    const current = yield* chief.current;
    const own = yield* profile;
    const mode = current?.on ? promiseModeOf(own) : "off";
    const key = `${current?.threadId}:${own?.createdAt}:${mode === "off"}:${current?.on}`;
    if (key !== active) {
      logins = null;
      nextPoll = 0;
      active = key;
    }
    const setting = yield* store.inTransaction(
      Effect.gen(function* () {
        const stored = Option.getOrNull(yield* store.getSetting("promiseList"));
        if (stored) return stored;
        const initial = { mode, since: iso(start), readingSince: iso(start) };
        yield* store.putSetting("promiseList", initial, initial.since);
        return initial;
      }),
    );
    if (!current?.on || !own) {
      owner = null;
      logins = null;
      yield* located.open;
      return (yield* pending(null)).size ? start + minute : Infinity;
    }
    if (start >= nextPoll) {
      const peers = links
        ? yield* links.list.pipe(
            Effect.timeout("10 seconds"),
            Effect.orElseSucceed(() => null),
          )
        : null;
      owner = yield* discover(peers, current.environmentId, own);
      yield* located.open;
      if (mode !== "off" && owner === null && promiseModeOf(yield* profile) !== "off")
        logins = yield* gather(current.environmentId, peers, setting.readingSince);
      else logins = null;
      nextPoll = start + minute;
    }
    const latestMode = promiseModeOf(yield* profile);
    if (!logins || mode === "off" || owner !== null || latestMode === "off") {
      logins = null;
      yield* pending(null);
      return nextPoll;
    }
    if (latestMode !== mode || (yield* chief.current)?.threadId !== current.threadId) return start;
    const target = mode === "on" ? current.threadId : null;
    const unknown = yield* pending(target);
    const now = yield* Clock.currentTimeMillis;
    const at = iso(now);
    const expired = yield* store.listRecords({
      kind: "list-event",
      createdBefore: iso(now - 60 * 24 * 60 * minute),
      limit: -1,
    });
    for (const row of expired) yield* store.removeRecord(row.kind, row.id);
    const rows = yield* events;
    const past = history(rows, mode, unknown);
    const input = { logins, entries: yield* entries, told: past.told };
    yield* record(rows, input, now);
    const { upcoming } = judge(input, now);
    const available = (item: Quiet) =>
      !past.pending.has(item.piece ? pieceKey(item.piece) : item.key);
    const candidates = upcoming.filter(available);
    const next = nextListMessage(candidates, past.last, now);
    if ("at" in next) return Math.min(nextPoll, next.at ?? Infinity);
    const reserved = yield* store.inTransaction(
      Effect.gen(function* () {
        if (promiseModeOf(yield* profile) !== mode) return null;
        const check = history(yield* events, mode, unknown);
        const left = candidates.filter(
          (item) =>
            (check.told.get(item.key)?.length ?? 0) < item.nth &&
            !check.pending.has(item.piece ? pieceKey(item.piece) : item.key),
        );
        const message = nextListMessage(left, check.last, now);
        if ("at" in message) return null;
        return yield* addEvent(
          {
            type: "warning",
            at,
            items: storedItems(message.items, message.text),
            ...(target ? { to: target } : {}),
          },
          at,
          target ? "due" : "written-down",
        );
      }),
    );
    if (reserved && target && warning(reserved)) yield* deliver(reserved, target);
    return nextPoll;
  });

  yield* forkParked(
    chief.snapshot.pipe(
      Stream.changesWith(
        (a, b) =>
          a.chiefThreadId === b.chiefThreadId &&
          a.profile?.on === b.profile?.on &&
          promiseModeOf(a.profile) === promiseModeOf(b.profile),
      ),
      Stream.retry(Schedule.spaced("1 minute")),
      Stream.runForEach(() => wake),
    ),
  );
  yield* forkParked(
    (yield* store.subscribeRecordChanges).pipe(
      Stream.filter((kind) => kind === "promise"),
      Stream.runForEach(() => wake),
    ),
  );
  const loop = Effect.forever(
    Effect.gen(function* () {
      const next = yield* pass().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not update the list of promises.", { cause }).pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.map((now) => now + minute),
          ),
        ),
      );
      yield* PubSub.publish(changes, undefined);
      if (Number.isFinite(next)) {
        yield* Queue.take(signal).pipe(
          Effect.timeoutOption(Math.max(0, next - (yield* Clock.currentTimeMillis))),
        );
      } else yield* Queue.take(signal);
    }),
  );
  yield* forkParked(Queue.take(signal).pipe(Effect.andThen(loop)));

  const ownWork = Effect.fn("PromiseList.ownWork")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    at: string,
  ) {
    if (!coordinator) return [];
    const head = yield* coordinator.subscribe({ kind: "thread", threadId }).pipe(
      Stream.runHead,
      Effect.timeout("10 seconds"),
      Effect.catchCause((cause) =>
        Effect.logWarning("The promise list could not read the coordinator.", { cause }).pipe(
          Effect.as(Option.none()),
        ),
      ),
    );
    return [keepWork(environmentId, Option.getOrUndefined(head), at)];
  });
  const lastLooked = Effect.fn("PromiseList.lastLooked")(function* (
    threadId: ThreadId,
    now: number,
  ) {
    const { messages } = yield* threads
      .getThreadRecords(threadId, ["messages"], { recentMessageLimit: RECENT_MESSAGES })
      .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
    const earlier = messages
      .filter(isPersonsAct)
      .map(({ createdAt }) => DateTime.toEpochMillis(createdAt))
      .filter((at) => at <= now - LOOKED_AFTER_MS);
    return earlier.length ? Math.max(...earlier) : now - NEVER_LOOKED_MS;
  });
  const snapshot = Effect.gen(function* () {
    const current = yield* chief.current;
    if (!logins || !current || owner !== null || promiseModeOf(yield* profile) === "off")
      return null;
    const now = yield* Clock.currentTimeMillis;
    const cards = yield* store.listRecords({ kind: "chief-card", status: "open", limit: -1 });
    return {
      now,
      logins,
      work: [...(yield* ownWork(current.environmentId, current.threadId, iso(now))), ...work],
      cards: cards.map(({ body }) => body),
      since: yield* lastLooked(current.threadId, now),
      entries: yield* entries,
      told: new Map<string, number[]>(),
    };
  });
  const render = Effect.fn("PromiseList.render")(function* (input: ListInput, turn: boolean) {
    const result = listText(input, {
      lines: input.view === "all" ? 40 : 12,
      ...(turn ? { bytes: 3000 } : {}),
    });
    if (result.leftOut) {
      const at = iso(input.now);
      yield* store.inTransaction(
        Effect.gen(function* () {
          if (
            !(yield* events).some(
              (row) =>
                row.body.type === "cut" &&
                date.format(Date.parse(row.body.at)) === date.format(input.now),
            )
          )
            yield* addEvent(
              { type: "cut", at, shown: result.lines.length, leftOut: result.leftOut },
              at,
            );
        }),
      );
    }
    return result;
  });
  return PromiseList.of({
    runsOn: located.await.pipe(Effect.map(() => owner)),
    changes: Stream.fromPubSub(changes),
    list: Effect.fn("PromiseList.list")(function* (view: View = "now", page?: number) {
      const input = yield* snapshot;
      if (!input)
        return {
          text:
            owner !== null
              ? `The list of promises runs on ${owner}. Ask the Chief there.`
              : "The list is not available yet.",
          lines: [],
          leftOut: 0,
          coverage: "",
        };
      const said = Option.getOrElse(yield* store.getSetting("promiseUnlinked"), () => []);
      const result = yield* render(
        {
          ...input,
          ...(typeof view === "string" ? { view } : view),
          ...(page === undefined ? {} : { page }),
          unlinkedSaid: new Set(said),
        },
        false,
      );
      if (result.unlinked)
        yield* store.putSetting(
          "promiseUnlinked",
          [...said, ...result.unlinked].slice(-500),
          iso(input.now),
        );
      return result;
    }, Effect.mapError(storeFailed)),
    trial: Effect.fn("PromiseList.trial")(function* (from: string, to: string) {
      return trialReport(
        (yield* events).map((row) => {
          if (!warning(row) || row.status === "sent") return row.body;
          const { to: _, ...unsent } = row.body;
          return unsent;
        }),
        { from, to },
      );
    }, Effect.mapError(storeFailed)),
    turnText: Effect.gen(function* () {
      const input = yield* snapshot;
      if (!input || promiseModeOf(yield* profile) !== "on") return "";
      return (yield* render(input, true)).text;
    }).pipe(Effect.mapError(storeFailed)),
    forPost: Effect.gen(function* () {
      const input = yield* snapshot;
      if (!input) return null;
      return {
        list: listText(input, { lines: 12 }),
        all: listText({ ...input, view: "all" }, { lines: Number.MAX_SAFE_INTEGER }).lines,
        gaps: coverageGaps(input),
      };
    }).pipe(Effect.mapError(storeFailed)),
  });
});
export const layer = Layer.effect(PromiseList, make);
