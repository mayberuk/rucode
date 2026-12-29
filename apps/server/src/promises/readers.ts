import type {
  ChatLine,
  LoginReading,
  OrchestrationV2ThreadShell,
  PieceWaits,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { isListedThreadLineage } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { graphemeCutIndex, trimCutPrefix } from "@t3tools/shared/String";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { resolveRunFeedPath } from "../coordinator/runFeed/RunFeedReader.ts";
import { questionKeyOfRequest } from "../orchestration-v2/needsYouQuestions.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import {
  type DispatchInitiativeState,
  readInitiativeState,
} from "../pluginCards/dispatch/initiativeState.ts";
import { dispatchInitiativesRoot } from "../pluginCards/dispatch/liveRegistry.ts";
import { isInitiativeSlug } from "../pluginCards/live/dispatchLiveSummary.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ReadyToTry from "../questions/ReadyToTry.ts";
import * as ServerSettings from "../serverSettings.ts";

/** A source that exists and could not be read in full. One that is not there reads as empty. */
export class UnreadableSource extends Schema.TaggedError<UnreadableSource>()("UnreadableSource", {
  what: Schema.String,
  problem: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Could not read ${this.what}: ${this.problem}`;
  }
}

const DAY_MS = 24 * 60 * 60_000;
const CHAT_DAYS_MS = 7 * DAY_MS;
const GIT_TIMEOUT = "10 seconds";
const NEWLINE = 0x0a;
const utf8 = new TextDecoder();

/** `max` as the contracts count it, the dots of a cut text included. */
export function clip(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const suffix = "...".slice(0, max);
  const limit = max - suffix.length;
  const characters: string[] = [];
  let units = 0;
  let end = 0;
  for (const character of trimmed) {
    characters.push(character);
    if (units + character.length > limit) break;
    units += character.length;
    end += 1;
  }
  end = graphemeCutIndex(characters, end);
  return trimCutPrefix(characters.slice(0, end).join(""), characters[end] ?? "") + suffix;
}

const textOf = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value : null;

const timeOf = (value: unknown) =>
  typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value))
    ? value
    : null;

// dp accepts a quoted number too, since the ledger can be edited by hand.
const numberOf = (value: unknown) => {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isInteger(number) && number > 0 ? number : null;
};

const isoOfSeconds = (seconds: string) =>
  DateTime.formatIso(DateTime.makeUnsafe(Number(seconds) * 1000));

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

const unreadable =
  (what: string) => (cause: PlatformError.PlatformError | ProcessRunner.ProcessRunError) =>
    new UnreadableSource({
      what,
      problem: cause._tag === "PlatformError" ? cause.reason._tag : cause._tag,
      cause,
    });

type Row = Readonly<Record<string, unknown>>;

const decodeRow = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/** Null when one complete line is not a row. A line without its line break is still being written. */
function completeRows(text: string): ReadonlyArray<Row> | null {
  const rows: Array<Row> = [];
  for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
    if (line.trim() === "") continue;
    const row = decodeRow(line);
    if (Option.isNone(row)) return null;
    rows.push(row.value);
  }
  return rows;
}

interface TimedFact {
  readonly at: string;
  readonly what: string;
}

export type NamedRequest =
  | { readonly url: string }
  | { readonly repository: string | null; readonly number: number };

export interface LedgerGate {
  readonly at: string | null;
  readonly passed: boolean;
  readonly commit: string | null;
  readonly wave: number | null;
  readonly of: number | null;
}

interface LedgerPiece {
  readonly firstAt: string | null;
  readonly plannedAt: string | null;
  readonly planned: boolean;
  /** Its rows with a time, in ledger order, without the notes. */
  readonly rows: ReadonlyArray<TimedFact>;
  /** Its first gate, request or merge. */
  readonly startedAt: string | null;
  readonly request: { readonly named: NamedRequest; readonly at: string | null } | null;
  readonly gates: ReadonlyArray<LedgerGate>;
  readonly mergedAt: ReadonlyArray<string>;
  readonly droppedAt: string | null;
}

interface LedgerApproval {
  /** Null on a row without a time; `nearAt` is then the closest time around it. */
  readonly at: string | null;
  readonly nearAt: string | null;
  readonly by: "person" | "coordinator" | null;
  readonly text: string | null;
  readonly covers: ReadonlySet<string>;
}

/** What one initiative's ledger records, before any other source is joined to it. */
export interface LedgerRows {
  readonly firstAt: string | null;
  readonly lastAt: string | null;
  /** The last closing row, while no reopening row follows it. */
  readonly closed: { readonly at: string | null } | null;
  /** The spans in which the initiative was open, in epoch milliseconds. */
  readonly open: ReadonlyArray<{ readonly from: number; readonly to: number }>;
  readonly approvals: ReadonlyArray<LedgerApproval>;
  readonly pieces: ReadonlyMap<string, LedgerPiece>;
}

const REQUEST_URL =
  /https?:\/\/[^\s?#]+?\/(?:pull|pulls|merge_requests|pull-requests|pullrequest)\/\d+/u;

/** The request a ledger row names; many rows hold a sentence about a local merge instead. */
function namedRequest(value: unknown): NamedRequest | null {
  const text = typeof value === "number" ? String(value) : textOf(value)?.trim();
  if (text === undefined) return null;
  const url = REQUEST_URL.exec(text)?.[0];
  if (url !== undefined) return { url };
  const short =
    /^(?<repository>[\w./-]+)?[#!](?<number>\d+)\b/u.exec(text) ??
    /^(?:PR|MR)-(?<number>\d+)\b/u.exec(text) ??
    /^(?<number>\d+)$/u.exec(text);
  const number = numberOf(short?.groups?.number);
  return number === null ? null : { repository: short?.groups?.repository ?? null, number };
}

const STATUS_AFTER: Readonly<Record<string, string>> = {
  "brief-issued": "briefed",
  "spec-emitted": "specced",
  "mr-opened": "mr-open",
  "gate-pass": "gate-pass",
  "gate-fail": "gate-fail",
  merged: "merged",
};
const START_ROWS: ReadonlySet<string> = new Set(["gate-pass", "gate-fail", "mr-opened", "merged"]);
const LEDGER_WORDS: Readonly<Record<string, string>> = {
  split: "listed in the split",
  "zone-assigned": "files assigned",
  "brief-issued": "brief written",
  "spec-emitted": "plan written",
  "mr-opened": "request opened",
  "gate-pass": "gate passed",
  "gate-fail": "gate failed",
};
const wordsFor = (words: Readonly<Record<string, string>>, name: string) =>
  words[name] ?? name.replaceAll("-", " ");

interface DraftPiece {
  stage: number;
  status: string;
  firstAt: string | null;
  plannedAt: string | null;
  planned: boolean;
  rows: Array<TimedFact>;
  startedAt: string | null;
  request: LedgerPiece["request"];
  gates: Array<LedgerGate>;
  mergedAt: Array<string>;
  droppedAt: string | null;
}

/**
 * Null when a complete line is not a row: a ledger with a hole in it proves nothing.
 *
 * @public for the tests that join old rows without any other source.
 */
export function ledgerRows(text: string): LedgerRows | null {
  const rows = completeRows(text);
  if (rows === null) return null;

  const pieces = new Map<string, DraftPiece>();
  const pieceOf = (id: string) => {
    let piece = pieces.get(id);
    if (piece === undefined) {
      piece = {
        stage: 0,
        status: "planned",
        firstAt: null,
        plannedAt: null,
        planned: false,
        rows: [],
        startedAt: null,
        request: null,
        gates: [],
        mergedAt: [],
        droppedAt: null,
      };
      pieces.set(id, piece);
    }
    return piece;
  };

  const approvals: Array<LedgerApproval> = [];
  const open: Array<{ from: number; to: number }> = [];
  const times = rows.flatMap((row) => timeOf(row.at) ?? []);
  const firstAt = times[0] ?? null;
  let closed: LedgerRows["closed"] = null;
  // A row without a time sits where it stands, so it takes the time of the row before it.
  let nearAt = firstAt;
  const nearMs = () => (nearAt === null ? -Infinity : Date.parse(nearAt));
  if (rows.length > 0) {
    open.push({ from: timeOf(rows[0]?.at) === null ? -Infinity : nearMs(), to: Infinity });
  }

  for (const row of rows) {
    const type = textOf(row.type) ?? "";
    const at = timeOf(row.at);
    nearAt = at ?? nearAt;

    const listed =
      type === "split" && Array.isArray(row.parts) ? (row.parts as Array<unknown>) : [];
    for (const entry of listed) {
      const part = typeof entry === "object" && entry !== null ? (entry as Row) : {};
      const id = textOf(part.id);
      if (id === null) continue;
      const piece = pieceOf(id);
      piece.stage = numberOf(part.wave) ?? piece.stage;
      piece.status = textOf(part.status) ?? piece.status;
      if (part.status === "dropped") piece.droppedAt = nearAt;
      piece.firstAt ??= at;
      if (at !== null) piece.rows.push({ at, what: wordsFor(LEDGER_WORDS, type) });
    }

    const id = textOf(row.part);
    if (id !== null) {
      const piece = pieceOf(id);
      piece.firstAt ??= at;
      piece.status = STATUS_AFTER[type] ?? piece.status;
      if (at !== null && type !== "discovery") {
        piece.rows.push({ at, what: wordsFor(LEDGER_WORDS, type) });
      }
      if (START_ROWS.has(type)) piece.startedAt ??= nearAt;
      if (type === "spec-emitted") {
        piece.planned = true;
        piece.plannedAt ??= nearAt;
      }
      if (type === "merged" && nearAt !== null) piece.mergedAt.push(nearAt);
      const named = namedRequest(row.mr) ?? namedRequest(row.pr);
      if (named !== null) piece.request = { named, at: nearAt };
      if (type === "gate-pass" || type === "gate-fail") {
        piece.gates.push({
          at: nearAt,
          passed: type === "gate-pass",
          commit: textOf(row.revision),
          wave: numberOf(row.wave),
          of: numberOf(row.of),
        });
      }
    }

    if (type === "nod") {
      const stage = numberOf(row.stage);
      const covered = [...pieces].filter(([, piece]) =>
        stage === null ? piece.planned : piece.stage === stage && piece.status !== "backlog",
      );
      approvals.push({
        at,
        nearAt,
        by: row.actor === "person" || row.actor === "coordinator" ? row.actor : null,
        text: textOf(row.summary) ?? textOf(row.batch),
        covers: new Set(covered.map(([id]) => id)),
      });
    } else if (type === "initiative-closed") {
      closed = { at: nearAt };
      const span = open.at(-1);
      if (span?.to === Infinity) span.to = nearMs();
    } else if (type === "initiative-reopened" && closed !== null) {
      closed = null;
      open.push({ from: nearMs(), to: Infinity });
    }
  }

  const lastAt = times.reduce<string | null>(
    (latest, at) => (latest === null || Date.parse(at) > Date.parse(latest) ? at : latest),
    null,
  );
  return { firstAt, lastAt, closed, open, approvals, pieces };
}

/** A run feed row, cut down to what the reading joins on. */
export interface FeedRow extends TimedFact {
  readonly event: string;
  readonly run: string | null;
  readonly initiative: string | null;
  readonly part: string | null;
  /** The name of the folder it ran in. */
  readonly folder: string | null;
}

const FEED_WORDS: Readonly<Record<string, string>> = {
  "run-opened": "run started",
  "run-settled": "run ended",
  heartbeat: "run working",
  "phase-settled": "step finished",
  "gate-opened": "gate started",
  "part-merged": "merged",
};

function feedRow(row: Row): FeedRow | null {
  const at = timeOf(row.ts);
  const event = textOf(row.event);
  if (at === null || event === null) return null;
  return {
    at,
    event,
    what:
      event === "gate-settled"
        ? row.outcome === "passed"
          ? "gate passed"
          : "gate did not pass"
        : wordsFor(FEED_WORDS, event),
    run: textOf(row.run),
    initiative: textOf(row.initiative),
    part: textOf(row.part),
    folder: textOf(
      textOf(row.dir)
        ?.split(/[\\/]/u)
        .findLast((name) => name !== ""),
    ),
  };
}

export interface SyncedRequest {
  readonly url: string;
  readonly repository: string;
  readonly number: number;
  readonly state: string;
  readonly checks: string;
  readonly head: string | null;
  readonly headBranch: string | null;
  /** The first time any chat linked it. */
  readonly linkedAt: string;
  readonly pushedAt: string | null;
  readonly mergedAt: string | null;
  readonly syncedAt: string;
}

const laterOf = (left: string | null, right: string | null) =>
  left === null || (right !== null && Date.parse(right) > Date.parse(left)) ? right : left;

/** Several chats can link one request; the newest sync says how it stands. */
function syncedRequests(links: ReadonlyArray<ThreadPullRequestLink>): ReadonlyArray<SyncedRequest> {
  const byUrl = new Map<string, SyncedRequest>();
  for (const { url, repository, number, linkedAt, pushedAt, snapshot } of links) {
    const known = byUrl.get(url);
    const syncedAt = snapshot?.syncedAt ?? linkedAt;
    const mergedAt =
      snapshot?.state === "merged"
        ? (timeOf(snapshot.mergedAt) ?? timeOf(snapshot.closedAt) ?? snapshot.syncedAt)
        : null;
    const read = {
      url,
      repository,
      number,
      state: snapshot?.state ?? "unknown",
      checks: snapshot?.checksState ?? "unknown",
      head: snapshot?.headSha ?? null,
      headBranch: snapshot?.headBranch ?? null,
      mergedAt,
      syncedAt,
    };
    const older =
      known !== undefined &&
      (snapshot === null ||
        (known.state !== "unknown" && Date.parse(known.syncedAt) >= Date.parse(syncedAt)));
    byUrl.set(url, {
      ...(older ? known : read),
      linkedAt:
        known !== undefined && Date.parse(known.linkedAt) < Date.parse(linkedAt)
          ? known.linkedAt
          : linkedAt,
      pushedAt: laterOf(known?.pushedAt ?? null, pushedAt ?? null),
    });
  }
  return [...byUrl.values()];
}

export interface BranchTip {
  readonly commit: string;
  readonly at: string;
}

interface HeldCommit {
  /** It stands on the default branch's own line, as a new branch without commits does. */
  readonly direct: boolean;
  /** When the default branch first held it. */
  readonly at: string;
}

/** What one repository records about its branches, as last fetched. */
export interface BranchFacts {
  /** By branch name, local and `origin`. */
  readonly tips: ReadonlyMap<string, ReadonlyArray<BranchTip>>;
  /** The asked commits that the default branch holds. */
  readonly held: ReadonlyMap<string, HeldCommit>;
}

export interface ReleaseTags {
  /** Version tags, oldest first. */
  readonly tags: ReadonlyArray<{ readonly name: string; readonly at: string }>;
  /** Changes when a tag is added, moved or removed. */
  readonly version: string;
  /** When a fetch that brings tags last ran; null when that is not recorded. */
  readonly fetchedAt: string | null;
}

const VERSION_TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const COMMIT = /^[0-9a-f]{7,64}$/u;

const LiveFile = Schema.fromJsonString(
  Schema.Struct({
    orchestratorCwd: Schema.optionalKey(Schema.NullOr(Schema.String)),
    repos: Schema.optionalKey(
      Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            root: Schema.String,
            worktrees: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
          }),
        ),
      ),
    ),
  }),
);
const decodeLiveFile = Schema.decodeUnknownOption(LiveFile);

interface LiveEntry {
  readonly driverFolder: string | null;
  readonly roots: ReadonlyArray<string>;
  readonly worktrees: ReadonlyArray<string>;
}

interface LiveEntries {
  /** By initiative, the newest file first. Null where the file could not be read. */
  readonly entries: ReadonlyMap<string, LiveEntry | null>;
}

const Grant = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.String,
    initiative: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const decodeGrant = Schema.decodeUnknownOption(Grant);

const ReadyFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    entries: Schema.Array(Schema.Struct({ source: Schema.String })),
  }),
);
const decodeReadyFile = Schema.decodeUnknownOption(ReadyFile);

const SET_ASIDE = /\.unreadable-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d(?:\.\d+)?Z)$/u;

export interface LedgerFile {
  readonly version: string;
  readonly modifiedAt: string;
  /** Null when a line of it is not a row. */
  readonly rows: LedgerRows | null;
}

interface FeedFile {
  readonly offset: number;
  readonly rows: ReadonlyArray<FeedRow>;
}

interface DefaultBranch {
  readonly commit: string;
  /** The first-parent line, newest first. */
  readonly line: ReadonlyArray<BranchTip>;
  readonly index: ReadonlyMap<string, number>;
  /** Commits it holds, and those it does not (null). */
  readonly answers: Map<string, HeldCommit | null>;
}

const chatActivityAt = (chat: OrchestrationV2ThreadShell) =>
  [
    chat.latestUserMessageAt,
    chat.latestVisibleMessage?.updatedAt,
    chat.latestRunRequestedAt,
    chat.latestRunStartedAt,
    chat.latestRunCompletedAt,
  ].reduce<DateTime.Utc>(
    (latest, at) => (at == null ? latest : DateTime.max(latest, at)),
    chat.createdAt,
  );

/** What the chat's newest message wants from the person. Its open questions only supply the words. */
function chatAsks(chat: OrchestrationV2ThreadShell): ChatLine["asks"] {
  const request = chat.pendingRuntimeRequest;
  if (request !== null && request.kind !== "auth_refresh") {
    const key = questionKeyOfRequest(request.id);
    const questions = key === null ? [] : (chat.openQuestions ?? []);
    const asked = questions.find((question) => question.key === key) ?? questions.at(-1);
    const text =
      asked?.text ??
      asked?.summary ??
      request.question ??
      (request.kind === "user_input" ? "A question in the chat" : "Permission to go on");
    return { text: clip(text, 2000), askedAt: DateTime.formatIso(request.createdAt) };
  }
  const task = (chat.pendingBackgroundTasks ?? [])
    .filter(({ needsUserAction }) => needsUserAction === true)
    .toSorted((a, b) => (b.needsUserActionAt ?? "").localeCompare(a.needsUserActionAt ?? ""))[0];
  if (task === undefined) return undefined;
  return {
    text: clip(task.description ?? "A step only you can do", 2000),
    askedAt: timeOf(task.needsUserActionAt) ?? DateTime.formatIso(chat.updatedAt),
  };
}

/** The newest `max` rows, and how many were left out. */
const newest = <A>(rows: ReadonlyArray<A>, at: (row: A) => string, max: number) => ({
  rows: rows.toSorted((a, b) => Date.parse(at(b)) - Date.parse(at(a))).slice(0, max),
  leftOut: Math.max(0, rows.length - max),
});

/** One reader for each source. What a reader keeps between readings only saves reading it again. */
export const makeReaders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const store = yield* CoordinatorStore.CoordinatorStore;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
  >();
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  // The reference always answers, with an empty list where nobody provided it.
  const readyToTry = context.mapUnsafe.has(ReadyToTry.ReadyToTry.key)
    ? Option.some(Context.get(context, ReadyToTry.ReadyToTry))
    : Option.none();
  for (const [service, found] of [
    ["server settings", settings._tag],
    ["server config", config._tag],
    ["ready to try", readyToTry._tag],
  ] as const) {
    if (found === "None") {
      yield* Effect.logWarning("Work reading starts without a service it reads", { service });
    }
  }

  const root = yield* dispatchInitiativesRoot;
  const feedPath = resolveRunFeedPath(
    yield* HostProcess.Environment,
    yield* HostProcess.HomeDirectory,
  );

  const storeFailed = (what: string) => (cause: unknown) =>
    new UnreadableSource({ what, problem: "the database did not answer", cause });
  const missing = (what: string) =>
    new UnreadableSource({ what, problem: "it is not available on this server" });

  const versionOf = (info: FileSystem.File.Info) => {
    const modified = Option.getOrNull(info.mtime);
    return {
      version: `${modified?.getTime() ?? ""}:${info.size}`,
      modifiedMs: modified?.getTime() ?? 0,
    };
  };

  /** Reads a file again only when its time or size changed. Null when it is not there. */
  const readChanged = Effect.fn("WorkReaders.readChanged")(function* <
    A extends { readonly version: string },
  >(
    file: string,
    known: A | undefined,
    parse: (text: string, info: { readonly version: string; readonly modifiedMs: number }) => A,
  ) {
    return yield* Effect.gen(function* () {
      const info = versionOf(yield* fs.stat(file));
      return known?.version === info.version ? known : parse(yield* fs.readFileString(file), info);
    }).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed(null)),
      Effect.mapError(unreadable(path.basename(file))),
    );
  });

  let ledgerCache = new Map<string, LedgerFile>();
  /** Every initiative folder with a ledger. One whose ledger cannot be opened is a failure of its own. */
  const initiatives = Effect.fn("WorkReaders.initiatives")(function* () {
    const names = yield* fs.readDirectory(root).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed<ReadonlyArray<string>>([])),
      Effect.mapError(unreadable("the initiatives folder")),
    );
    const ledgers = new Map<string, LedgerFile>();
    const failures = new Map<string, UnreadableSource>();
    for (const slug of names.filter(isInitiativeSlug).toSorted()) {
      const folder = path.join(root, slug);
      const read = yield* readChanged(
        path.join(folder, "ledger.jsonl"),
        ledgerCache.get(slug),
        (text, { version, modifiedMs }): LedgerFile => ({
          version,
          modifiedAt: DateTime.formatIso(DateTime.makeUnsafe(modifiedMs)),
          rows: ledgerRows(text),
        }),
      ).pipe(Effect.result);
      if (read._tag === "Success") {
        if (read.success !== null) ledgers.set(slug, read.success);
        continue;
      }
      const isFile = yield* fs.stat(folder).pipe(
        Effect.map(({ type }) => type === "File"),
        Effect.orElseSucceed(() => false),
      );
      if (!isFile) failures.set(slug, read.failure);
    }
    ledgerCache = ledgers;
    return { ledgers: ledgers as ReadonlyMap<string, LedgerFile>, failures };
  });

  const states = new Map<string, { version: string; state: DispatchInitiativeState }>();
  const initiativeState = Effect.fn("WorkReaders.initiativeState")(function* (
    slug: string,
    version: string,
  ) {
    const known = states.get(slug);
    if (known?.version === version) return known.state;
    const state = yield* readInitiativeState(slug).pipe(Effect.provideContext(context));
    const what = `dispatch's state of ${slug}`;
    if (state === null) {
      return yield* new UnreadableSource({ what, problem: "dispatch gave no usable answer" });
    }
    if (state.stagesUnreadable) {
      return yield* new UnreadableSource({ what, problem: "its stages are not readable" });
    }
    states.set(slug, { version, state });
    return state;
  });

  type LiveCache = { version: string; modifiedMs: number; entry: LiveEntry | null };
  let liveCache = new Map<string, LiveCache>();
  const liveEntries = Effect.fn("WorkReaders.liveEntries")(function* () {
    const folder = path.join(root, ".live");
    const names = yield* fs.readDirectory(folder).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed<ReadonlyArray<string>>([])),
      Effect.mapError(unreadable("the folder of live initiatives")),
    );
    const read = new Map<string, LiveCache>();
    for (const name of names.filter((entry) => entry.endsWith(".json"))) {
      const slug = name.slice(0, -".json".length);
      const file = yield* readChanged(
        path.join(folder, name),
        liveCache.get(slug),
        (text, { version, modifiedMs }): LiveCache => ({
          version,
          modifiedMs,
          entry: Option.getOrNull(
            Option.map(decodeLiveFile(text), ({ orchestratorCwd, repos }) => ({
              driverFolder: orchestratorCwd || null,
              roots: (repos ?? []).map((repo) => repo.root),
              worktrees: (repos ?? []).flatMap((repo) => repo.worktrees ?? []),
            })),
          ),
        }),
      ).pipe(Effect.orElseSucceed((): LiveCache => ({ version: "", modifiedMs: 0, entry: null })));
      if (file !== null) read.set(slug, file);
    }
    liveCache = read;
    const newestFirst = [...read].toSorted(([, a], [, b]) => b.modifiedMs - a.modifiedMs);
    return {
      entries: new Map(newestFirst.map(([slug, { entry }]) => [slug, entry])),
    } satisfies LiveEntries;
  });

  const paused = Effect.fn("WorkReaders.paused")(function* (slug: string, entry: LiveEntry | null) {
    const checkouts = new Set([
      ...(entry?.driverFolder ? [entry.driverFolder] : []),
      ...(entry?.roots ?? []),
      ...(entry?.worktrees ?? []),
    ]);
    let answer: "no" | "failed" = "no";
    for (const checkout of checkouts) {
      const text = yield* fs
        .readFileString(path.join(checkout, ".claude", "work", "grant.json"))
        .pipe(
          Effect.catchIf(isNotFound, () => Effect.succeed(null)),
          Effect.option,
        );
      if (Option.isSome(text) && text.value === null) continue;
      const grant = Option.flatMap(text, decodeGrant);
      if (Option.isNone(grant)) answer = "failed";
      else if (grant.value.state === "paused" && (grant.value.initiative ?? slug) === slug) {
        return "yes" as const;
      }
    }
    return answer;
  });

  const feedFiles = new Map<string, FeedFile>();
  /** Reads on from where the last reading of the same file ended. Null when the file is not there. */
  const readFeedFile = Effect.fnUntraced(function* (file: string) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(file);
        const info = yield* handle.stat;
        // A folder opens and reads as nothing on some file systems.
        if (info.type !== "File") {
          return yield* new UnreadableSource({
            what: path.basename(file),
            problem: "it is not a file",
          });
        }
        const size = Number(info.size);
        const key = Option.match(info.ino, { onNone: () => file, onSome: String });
        const known = feedFiles.get(key);
        // A file shorter than what was read of it is a new one under a reused inode.
        const before =
          known === undefined || Option.isNone(info.ino) || known.offset > size
            ? { offset: 0, rows: [] }
            : known;
        const chunks: Array<Uint8Array> = [];
        let position = before.offset;
        while (position < size) {
          const chunk = yield* handle.readAlloc(size - position, { position: BigInt(position) });
          if (Option.isNone(chunk) || chunk.value.byteLength === 0) break;
          chunks.push(chunk.value);
          position += chunk.value.byteLength;
        }
        const bytes = Buffer.concat(chunks);
        const end = bytes.lastIndexOf(NEWLINE) + 1;
        const rows = completeRows(utf8.decode(bytes.subarray(0, end)))?.map(feedRow);
        if (rows === undefined || !rows.every((row) => row !== null)) {
          return yield* new UnreadableSource({
            what: path.basename(file),
            problem: "a line in it is damaged",
          });
        }
        const read: FeedFile = {
          offset: before.offset + end,
          rows: rows.length === 0 ? before.rows : [...before.rows, ...rows],
        };
        return { key, read };
      }),
    ).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          isNotFound(error)
            ? Effect.succeed(null)
            : Effect.fail(unreadable(path.basename(file))(error)),
      }),
    );
  });

  const feed = Effect.fn("WorkReaders.feed")(function* () {
    // The active file is opened first: a rotation in between then shows it again as the backup,
    // where the other order would miss it.
    const active = yield* readFeedFile(feedPath);
    const backup = yield* readFeedFile(`${feedPath}.1`);
    feedFiles.clear();
    if (backup !== null) feedFiles.set(backup.key, backup.read);
    if (active !== null && active.key !== backup?.key) feedFiles.set(active.key, active.read);
    return [...feedFiles.values()].flatMap(({ rows }) => rows);
  });

  const git = Effect.fn("WorkReaders.git")(function* (
    repoRoot: string,
    args: ReadonlyArray<string>,
    options: { readonly stdin?: string; readonly codes?: ReadonlyArray<number> } = {},
  ) {
    const what = `the repository ${path.basename(repoRoot)}`;
    const output = yield* runner
      .run({
        command: "git",
        args: ["-C", repoRoot, ...args],
        timeout: GIT_TIMEOUT,
        // A partial clone would otherwise fetch the objects it lacks from the network.
        env: { GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
        ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
      })
      .pipe(Effect.mapError(unreadable(what)));
    if (output.code === null || !(options.codes ?? [0]).includes(output.code)) {
      return yield* new UnreadableSource({ what, problem: `git ${args[0]} did not succeed` });
    }
    return output;
  });

  const holds = (repoRoot: string, commit: string, within: string) =>
    git(repoRoot, ["merge-base", "--is-ancestor", commit, within], { codes: [0, 1] }).pipe(
      Effect.map(({ code }) => code === 0),
    );

  const defaults = new Map<string, DefaultBranch>();
  const defaultBranch = Effect.fnUntraced(function* (repoRoot: string, commit: string) {
    const known = defaults.get(repoRoot);
    if (known?.commit === commit) return known;
    const { stdout } = yield* git(repoRoot, [
      "log",
      "--first-parent",
      "--format=%H %ct",
      commit,
      "--",
    ]);
    const line = stdout
      .split("\n")
      .filter((entry) => entry !== "")
      .map((entry): BranchTip => {
        const [id = "", seconds = "0"] = entry.split(" ");
        return { commit: id, at: isoOfSeconds(seconds) };
      });
    const index = new Map(line.map((entry, position) => [entry.commit, position]));
    // Where the branch only moved forward, what it already held it still holds, since the same time.
    const kept =
      known !== undefined && index.has(known.commit)
        ? [...known.answers].filter(([, answer]) => answer !== null)
        : [];
    const read: DefaultBranch = { commit, line, index, answers: new Map(kept) };
    defaults.set(repoRoot, read);
    return read;
  });

  const heldBy = Effect.fnUntraced(function* (
    repoRoot: string,
    branch: DefaultBranch,
    commit: string,
  ) {
    const known = branch.answers.get(commit);
    if (known !== undefined) return known;
    const position = branch.index.get(commit);
    let answer: HeldCommit | null = null;
    if (position !== undefined) {
      answer = { direct: true, at: branch.line[position]!.at };
    } else if (yield* holds(repoRoot, commit, branch.commit)) {
      let holding = 0;
      let without = branch.line.length;
      while (without - holding > 1) {
        const middle = Math.floor((holding + without) / 2);
        if (yield* holds(repoRoot, commit, branch.line[middle]!.commit)) holding = middle;
        else without = middle;
      }
      answer = { direct: false, at: branch.line[holding]!.at };
    }
    branch.answers.set(commit, answer);
    return answer;
  });

  const branches = Effect.fn("WorkReaders.branches")(function* (
    repoRoot: string,
    names: ReadonlySet<string>,
    commits: ReadonlySet<string>,
  ) {
    const { stdout } = yield* git(repoRoot, [
      "for-each-ref",
      "--format=%(refname) %(objectname) %(committerdate:unix) %(symref)",
      "refs/heads",
      "refs/remotes/origin",
    ]);
    const refs = new Map<string, BranchTip & { readonly target: string }>();
    for (const entry of stdout.split("\n")) {
      const [name = "", commit = "", seconds = "", target = ""] = entry.split(" ");
      if (name !== "" && seconds !== "") {
        refs.set(name, { commit, at: isoOfSeconds(seconds), target });
      }
    }
    const tips = new Map<string, ReadonlyArray<BranchTip>>();
    for (const name of names) {
      const found = [`refs/heads/${name}`, `refs/remotes/origin/${name}`].flatMap((ref) => {
        const tip = refs.get(ref);
        return tip === undefined ? [] : [{ commit: tip.commit, at: tip.at }];
      });
      if (found.length > 0) tips.set(name, found);
    }

    const hasOrigin = [...refs.keys()].some((name) => name.startsWith("refs/remotes/origin/"));
    const main = [
      refs.get("refs/remotes/origin/HEAD")?.target ?? "",
      ...["main", "master"].map((name) =>
        hasOrigin ? `refs/remotes/origin/${name}` : `refs/heads/${name}`,
      ),
    ].find((name) => refs.has(name));
    const held = new Map<string, HeldCommit>();
    if (main === undefined) return { tips, held } satisfies BranchFacts;

    const branch = yield* defaultBranch(repoRoot, refs.get(main)!.commit);
    const asked = new Set([
      ...[...tips.values()].flat().map(({ commit }) => commit),
      ...[...commits].filter((commit) => COMMIT.test(commit)),
    ]);
    const unknown = [...asked].filter((commit) => !branch.answers.has(commit));
    if (unknown.length > 0) {
      // A gate's commit can be gone, and git treats a commit it does not have as an error.
      const { stdout: found } = yield* git(repoRoot, ["cat-file", "--batch-check=%(objecttype)"], {
        stdin: `${unknown.join("\n")}\n`,
      });
      const kinds = found.split("\n");
      unknown.forEach((commit, position) => {
        if (kinds[position] !== "commit") branch.answers.set(commit, null);
      });
    }
    yield* Effect.forEach(
      asked,
      (commit) =>
        heldBy(repoRoot, branch, commit).pipe(
          Effect.tap((answer) =>
            Effect.sync(() => {
              if (answer !== null) held.set(commit, answer);
            }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
    return { tips, held } satisfies BranchFacts;
  });

  /** The first root that is there. A folder that cannot be looked at is left for git to report. */
  const existingRoot = Effect.fnUntraced(function* (roots: ReadonlyArray<string>) {
    for (const candidate of roots) {
      const there = yield* fs.stat(candidate).pipe(
        Effect.as(true),
        Effect.catchIf(isNotFound, () => Effect.succeed(false)),
        Effect.orElseSucceed(() => true),
      );
      if (there) return candidate;
    }
    return null;
  });

  const releaseTags = Effect.fn("WorkReaders.releaseTags")(function* (repoRoot: string) {
    const { stdout } = yield* git(repoRoot, [
      "for-each-ref",
      "--sort=creatordate",
      "--format=%(refname:strip=2) %(creatordate:unix) %(objectname)",
      "refs/tags/v*",
    ]);
    const lines = stdout
      .split("\n")
      .map((entry) => entry.split(" "))
      .filter(([name = ""]) => VERSION_TAG.test(name));

    const { stdout: common } = yield* git(repoRoot, ["rev-parse", "--git-common-dir"]);
    const gitFolder = path.resolve(repoRoot, common.trim());
    // Each worktree keeps its own record of its last fetch, while the tags are shared.
    const worktrees = yield* fs.readDirectory(path.join(gitFolder, "worktrees")).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed<ReadonlyArray<string>>([])),
      Effect.mapError(unreadable("the worktrees of the release repository")),
    );
    let fetchedMs = 0;
    for (const folder of [
      gitFolder,
      ...worktrees.map((name) => path.join(gitFolder, "worktrees", name)),
    ]) {
      const file = path.join(folder, "FETCH_HEAD");
      const fetch = yield* Effect.all({ info: fs.stat(file), text: fs.readFileString(file) }).pipe(
        Effect.catchIf(isNotFound, () => Effect.succeed(null)),
        Effect.mapError(unreadable("the record of the last fetch")),
      );
      // A fetch of another branch alone brings no release tags.
      if (fetch !== null && /\t(?:branch '(?:main|master)'|tag ')/u.test(fetch.text)) {
        fetchedMs = Math.max(fetchedMs, versionOf(fetch.info).modifiedMs);
      }
    }
    return {
      tags: lines.map(([name = "", seconds = "0"]) => ({ name, at: isoOfSeconds(seconds) })),
      version: lines.map((entry) => entry.join(" ")).join("\n"),
      fetchedAt: fetchedMs === 0 ? null : DateTime.formatIso(DateTime.makeUnsafe(fetchedMs)),
    } satisfies ReleaseTags;
  });

  const tagsWith = (repoRoot: string, commit: string) =>
    git(repoRoot, [
      "for-each-ref",
      `--contains=${commit}`,
      "--format=%(refname:strip=2)",
      "refs/tags/v*",
    ]).pipe(Effect.map(({ stdout }) => new Set(stdout.split("\n"))));

  const requests = Effect.fn("WorkReaders.requests")(function* () {
    const threads = yield* projections
      .getThreadsWithPullRequests(undefined, { includeArchived: true })
      .pipe(Effect.mapError(storeFailed("the synced pull requests")));
    return syncedRequests(threads.flatMap((thread) => thread.pullRequests ?? []));
  });

  const chats = Effect.fn("WorkReaders.chats")(function* () {
    if (Option.isNone(settings)) return yield* missing("which chat is Chief");
    const failed = storeFailed("the chats");
    const { chiefThreadId } = yield* settings.value.getSettings.pipe(Effect.mapError(failed));
    const coordinator = Option.getOrNull(
      yield* store.getSetting("coordinatorThreadId").pipe(Effect.mapError(failed)),
    );
    const { threads } = yield* projections
      .getShellSnapshot({ location: "active" })
      .pipe(Effect.mapError(failed));
    const since = DateTime.toEpochMillis(yield* DateTime.now) - CHAT_DAYS_MS;
    const direct = threads.flatMap((chat): ReadonlyArray<ChatLine> => {
      if (
        chat.archivedAt !== null ||
        chat.deletedAt !== null ||
        chat.overseenByThreadId != null ||
        chat.delegatedFrom != null ||
        chat.createdBy !== "user" ||
        !isListedThreadLineage(chat.lineage) ||
        chat.id === chiefThreadId ||
        chat.id === coordinator
      ) {
        return [];
      }
      const activeAt = chatActivityAt(chat);
      if (DateTime.toEpochMillis(activeAt) < since) return [];
      const asks = chatAsks(chat);
      return [
        {
          threadId: chat.id,
          title: clip(chat.title, 300),
          working: chat.activeRunId !== null || (chat.pendingBackgroundTasks ?? []).length > 0,
          at: DateTime.formatIso(activeAt),
          ...(asks === undefined ? {} : { asks }),
        },
      ];
    });
    return newest(direct, ({ at }) => at, 100);
  });

  const waits = Effect.fn("WorkReaders.waits")(function* () {
    const rows = yield* store
      .listRecords({ kind: "piece-wait", limit: -1 })
      .pipe(Effect.mapError(storeFailed("the recorded waits")));
    return rows.map(({ body }): PieceWaits => body);
  });

  const calls = Effect.fn("WorkReaders.calls")(function* () {
    const failed = storeFailed("the coordinator's questions");
    const rows = yield* store
      .listRecords({ kind: "call", status: "waits-for-you", limit: -1 })
      .pipe(Effect.mapError(failed));
    const waiting = newest(
      // A question that Chief holds waits for Chief, not for the person.
      rows.map(({ body }) => body).filter(({ waitsForChief }) => waitsForChief !== true),
      ({ createdAt }) => createdAt,
      50,
    );
    const titles = yield* projections
      .getThreadTitles(waiting.rows.flatMap(({ threadId }) => threadId ?? []))
      .pipe(Effect.mapError(failed));
    return {
      leftOut: waiting.leftOut,
      rows: waiting.rows.map(
        ({ id, threadId, question, createdAt }): LoginReading["calls"][number] => ({
          id,
          threadId,
          title: clip((threadId === null ? undefined : titles[threadId]) ?? "Coordinator", 300),
          question: clip(question, 2000),
          askedAt: createdAt,
        }),
      ),
    };
  });

  const ready = Effect.fn("WorkReaders.ready")(function* () {
    if (Option.isNone(readyToTry) || Option.isNone(config)) {
      return yield* missing("the ready to try list");
    }
    // The service answers an unreadable file with an empty list, so the file is looked at as well.
    // It comes second: the service moves a damaged file aside when it first reads it.
    let entries = yield* readyToTry.value.list;
    const file = ReadyToTry.readyToTryPath(config.value.stateDir);
    const what = "the ready to try list";
    const text = yield* fs.readFileString(file).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed(null)),
      Effect.mapError(unreadable(what)),
    );
    if (text !== null) {
      const stored = decodeReadyFile(text);
      if (Option.isNone(stored)) {
        return yield* new UnreadableSource({ what, problem: "its file is damaged" });
      }
      const reported = stored.value.entries.some(({ source }) => source === "report");
      if (reported && entries.length === 0) entries = yield* readyToTry.value.list;
      if (reported && entries.length === 0) {
        return yield* new UnreadableSource({ what, problem: "its file holds more than was read" });
      }
    }
    const names = yield* fs.readDirectory(path.dirname(file)).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed<ReadonlyArray<string>>([])),
      Effect.mapError(unreadable(what)),
    );
    let lostBefore: string | null = null;
    for (const name of names) {
      const time = name.startsWith(`${path.basename(file)}.`) ? SET_ASIDE.exec(name) : null;
      lostBefore = laterOf(lostBefore, timeOf(time?.slice(1).join(":")));
    }
    const listed = newest(
      entries.filter(({ withdrawn }) => withdrawn === undefined),
      ({ reportedAt }) => reportedAt,
      50,
    );
    return {
      lostBefore,
      leftOut: listed.leftOut,
      rows: listed.rows.map((entry): LoginReading["ready"][number] => ({
        threadId: entry.threadId,
        name: clip(entry.name ?? entry.what ?? "", 60),
        reportedAt: entry.reportedAt,
        doneAt: entry.doneAt,
        places: entry.installedOn.map(({ place, item, checked }) => ({ place, item, ok: checked })),
      })),
    };
  });

  return {
    initiatives,
    initiativeState,
    liveEntries,
    paused,
    feed,
    branches,
    existingRoot,
    releaseTags,
    tagsWith,
    requests,
    chats,
    waits,
    calls,
    ready,
  };
});
