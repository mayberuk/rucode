import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  OVERVIEW_MAX_CHARACTERS,
  OverviewPart,
  type CoordinatorSnapshot,
  type CoordinatorThreadRecord,
  type OverviewDetail,
  type OverviewParameters,
  type OverviewSummary,
  type UnstartedPart,
} from "@t3tools/contracts/coordinator";
import type { LoginReading } from "@t3tools/contracts/promises";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { WakeRules } from "../../../coordinator/WakeRules.ts";
import * as CoordinatorStore from "../../../persistence/CoordinatorStore.ts";
import { pieceWaitId, waitEndsAt } from "../../../promises/pieceWaits.ts";
import { clip } from "../../../promises/readers.ts";
import * as WorkReading from "../../../promises/WorkReading.ts";

type Work = Pick<LoginReading, "failed" | "initiatives" | "waits"> &
  Partial<Pick<LoginReading, "readAt">>;
type Section<Line> = { lines: Line[]; leftOut: number };

const HOUR = 3_600_000;
const NEAR_LIMIT = 0.8;

const short = (text: string, limit: number) =>
  clip(text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " "), limit);
const line = (items: ReadonlyArray<string>, limit: number) =>
  short(items.filter(Boolean).join(" | "), limit);

function age(at: string, now: number) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`;
}

function time(at: string, asOf: string) {
  const timestamp = Date.parse(at);
  if (!Number.isFinite(timestamp)) return at;
  const iso = DateTime.formatIso(DateTime.makeUnsafe(timestamp));
  return iso.slice(0, 10) === asOf.slice(0, 10)
    ? `${iso.slice(11, 16)}Z`
    : `${iso.slice(5, 10)} ${iso.slice(11, 16)}Z`;
}

function spendLimit(label: string, usd: number, limit: number | null) {
  if (limit === null || limit <= 0 || usd < limit * NEAR_LIMIT) return [];
  const state = usd >= limit ? "has reached" : "is near";
  return [
    short(
      `${label} ${state} its spending limit ($${usd.toFixed(2)} of $${limit.toFixed(2)}).`,
      200,
    ),
  ];
}

function problems(
  snapshot: CoordinatorSnapshot,
  notStarted: ReadonlyArray<UnstartedPart>,
  work: Work,
) {
  const daily = snapshot.spend.value;
  const spent = snapshot.spentTodayUsd ?? daily?.usd;
  const dailyLimit = daily?.dailyBudgetUsd ?? snapshot.profile?.dailyBudgetUsd ?? null;
  return [
    ...snapshot.sources.flatMap(({ state, source, detail }) =>
      state === "failed" ? [short(`Can't read ${source}${detail ? `: ${detail}` : ""}`, 200)] : [],
    ),
    ...work.failed.map(({ source, why }) => short(`Can't read ${source}: ${why}`, 200)),
    ...snapshot.threads.flatMap(({ health, threadId, title }) =>
      health === "failed" ? [short(`Failed chat ${threadId}: ${title}`, 200)] : [],
    ),
    ...notStarted.map(({ initiative, part, since, driverThreadId }) =>
      short(
        `Not started: ${initiative}/${part} since ${time(since, snapshot.generatedAt)} (chat ${driverThreadId})`,
        200,
      ),
    ),
    ...(spent === undefined ? [] : spendLimit("The coordinator", spent, dailyLimit)),
    ...snapshot.threads.flatMap(({ title, spend: { value }, budget }) => {
      const usd = budget?.spentUsd ?? value?.usd;
      return usd === undefined
        ? []
        : spendLimit(short(title, 100), usd, budget?.highUsd ?? value?.ceilingUsd ?? null);
    }),
  ];
}

function pieceLines(work: Work, asOf: string) {
  const waits = new Map(work.waits.map((wait) => [pieceWaitId(wait), wait.waits.at(-1)]));
  return work.initiatives.flatMap(({ slug: initiative, closed, pieces }) =>
    closed
      ? []
      : pieces.flatMap(({ part, stage, status, recorded, finished, request }) => {
          if (finished !== null) return [];
          const wait = waits.get(pieceWaitId({ initiative, part }));
          const end = wait === undefined ? null : waitEndsAt(wait);
          const detail = wait?.need ?? wait?.person;
          return [
            line(
              [
                `${short(initiative, 22)}/${short(part, 25)} stage ${stage} ${short(status, 16)}`,
                recorded === null
                  ? ""
                  : `last ${time(recorded.at, asOf)} ${short(recorded.what, 21)}`,
                wait === undefined || end === null
                  ? ""
                  : `${wait.reason}${detail ? ` (${short(detail, 20)})` : ""} ${Date.parse(end) <= Date.parse(asOf) ? "ended" : "until"} ${time(end, asOf)}`,
                request === null
                  ? ""
                  : `PR ${short(request.state, 10)} ${short(request.checks, 10)} ${short(request.url, 35)}`,
              ],
              160,
            ),
          ];
        }),
  );
}

function chatFields(
  chat: CoordinatorThreadRecord,
  asOf: string,
  mode: "full" | "compact" | "compare",
) {
  const now = Date.parse(asOf);
  const compact = mode === "compact";
  const ageOf = (at: string) => (mode === "compare" ? at : age(at, now));
  const {
    stage,
    stageClaim,
    status,
    waitingOn,
    hold,
    run,
    pullRequests,
    spend,
    budget,
    lastHeardAt,
  } = chat;
  const fresh = (at: string) => now - Date.parse(at) < 24 * HOUR;
  const current = stage.value;
  const stageText =
    current === null || (current.stageSource !== "dispatch" && !fresh(stage.observedAt))
      ? ""
      : `${current.stage} (${ageOf(stage.observedAt)})${current.step ? ` ${short(current.step, compact ? 9 : 23)}` : ""}`;
  const claim =
    stageClaim !== null && fresh(stageClaim.at)
      ? `${stageClaim.stage} unproven (${ageOf(stageClaim.at)})`
      : "";
  const typedStatus = status.source === "status-tool" || status.source === "coordinator";
  const currentStatus =
    status.value !== null && (!typedStatus || fresh(status.observedAt))
      ? `${short((compact ? status.value.threadStatus : status.value.update) ?? status.value.threadStatus, compact ? 10 : 23)}${typedStatus ? ` (${ageOf(status.observedAt)})` : ""}`
      : "";
  const wait =
    waitingOn.value ??
    (hold !== null && Date.parse(hold.until) > now ? { label: hold.reason } : null);
  const requestCount = pullRequests.value?.length ?? 0;
  const shownRequests = compact ? 1 : 2;
  const requests = pullRequests.value
    ?.slice(0, shownRequests)
    .map(({ number, state, checks }) => `#${number} ${state} ${checks}`)
    .join(", ");
  const actual = budget?.spentUsd ?? spend.value?.usd;
  const planned = budget?.highUsd ?? spend.value?.ceilingUsd;
  const money =
    actual === undefined
      ? ""
      : `$${actual.toFixed(2)}${compact ? "" : " spent"}${planned == null ? "" : compact ? `/$${planned.toFixed(2)} planned` : ` / $${planned.toFixed(2)} planned`}`;
  return {
    title: short(chat.title, compact ? 12 : 36),
    health: chat.health,
    stage: stageText,
    claim,
    status: currentStatus,
    wait: wait === null ? "" : `waits on ${short(wait.label, compact ? 12 : 26)}`,
    run:
      run.value === null
        ? ""
        : `dispatch ${run.value.state}${run.value.outcome ? ` ${short(run.value.outcome, 12)}` : ""}`,
    requests: requests
      ? `PR ${requests}${requestCount > shownRequests ? ` +${requestCount - shownRequests}` : ""}`
      : "",
    money,
    heard:
      lastHeardAt === null
        ? ""
        : `heard ${mode === "compare" ? lastHeardAt : time(lastHeardAt, asOf)}`,
  };
}

function chatLine(chat: CoordinatorThreadRecord, asOf: string, changed: boolean) {
  const id = (changed ? "changed " : "") + chat.threadId;
  if (id.length > 200) return null;
  const format = ({ title, ...fields }: ReturnType<typeof chatFields>) =>
    [title ? `${id} ${title}` : id, ...Object.values(fields).filter(Boolean)].join(" | ");
  const full = format(chatFields(chat, asOf, "full"));
  if (full.length <= 200) return full;

  const compact = chatFields(chat, asOf, "compact");
  let room = 200 - id.length;
  for (const field of [
    "requests",
    "money",
    "heard",
    "health",
    "stage",
    "claim",
    "run",
    "wait",
    "status",
    "title",
  ] as const) {
    if (!compact[field]) continue;
    const size = compact[field].length + (field === "title" ? 1 : 3);
    if (size <= room) room -= size;
    else Object.assign(compact, { [field]: "" });
  }
  return format(compact);
}

function addLines<Line>(
  section: Section<Line>,
  candidates: ReadonlyArray<Line>,
  limit: number,
  answer: OverviewSummary,
) {
  for (const candidate of candidates.slice(0, limit)) {
    section.lines.push(candidate);
    section.leftOut--;
    if (JSON.stringify(answer).length > OVERVIEW_MAX_CHARACTERS) {
      section.lines.pop();
      section.leftOut++;
      break;
    }
  }
}

export function makeOverview() {
  let previous:
    | { readonly coordinator: ThreadId | null; readonly lines: ReadonlyMap<ThreadId, string> }
    | undefined;
  return (
    snapshot: CoordinatorSnapshot,
    notStarted: ReadonlyArray<UnstartedPart>,
    work: Work,
  ): OverviewSummary => {
    const asOf = snapshot.generatedAt;
    const seen =
      previous?.coordinator === snapshot.coordinatorThreadId ? previous.lines : undefined;
    const issues = problems(snapshot, notStarted, work);
    const calls = snapshot.calls.open
      .filter(({ status }) => status === "waits-for-you")
      .map(({ id, threadId, question, status, createdAt }) => ({
        id,
        threadId,
        question: clip(question, 120),
        status,
        since: createdAt,
      }));
    const pieces = pieceLines(work, asOf);
    const chats = snapshot.threads
      .map((chat) => {
        const signature = JSON.stringify(chatFields(chat, asOf, "compare"));
        const last = seen?.get(chat.threadId);
        return {
          chat,
          signature,
          unseen: seen !== undefined && last === undefined,
          changed: seen !== undefined && signature !== last,
        };
      })
      .toSorted(
        (a, b) =>
          Number(b.changed) - Number(a.changed) ||
          Number(b.chat.health === "failed") - Number(a.chat.health === "failed") ||
          Number(b.unseen) - Number(a.unseen),
      );

    const problemSection: Section<string> = { lines: [], leftOut: issues.length };
    const callSection: Section<(typeof calls)[number]> = {
      lines: [],
      leftOut: Math.max(calls.length, snapshot.calls.counts.waitsForYou),
    };
    const pieceSection: Section<string> = { lines: [], leftOut: pieces.length };
    const chatSection = {
      lines: [] as string[],
      leftOut: Math.max(chats.length, snapshot.threadTotal ?? 0),
      comparison:
        seen === undefined ? "No previous overview in memory." : "Changes since the last overview.",
    };
    const answer = {
      asOf,
      problems: problemSection,
      calls: callSection,
      pieces: pieceSection,
      chats: chatSection,
      more: OverviewPart.literals,
    };
    addLines(problemSection, issues, 15, answer);
    addLines(callSection, calls, 10, answer);
    addLines(pieceSection, pieces, 15, answer);
    const candidates = chats.flatMap(({ chat, signature, changed }) => {
      const line = chatLine(chat, asOf, changed);
      return line === null ? [] : [{ threadId: chat.threadId, signature, line }];
    });
    addLines(
      chatSection,
      candidates.map(({ line }) => line),
      30,
      answer,
    );
    previous = {
      coordinator: snapshot.coordinatorThreadId,
      lines: new Map(
        candidates
          .slice(0, chatSection.lines.length)
          .map(({ threadId, signature }) => [threadId, signature]),
      ),
    };
    return answer;
  };
}

function detailPage(asOf: string, serialized: string, requested: number): OverviewDetail | string {
  let offset = 0;
  for (let page = 1; offset < serialized.length; page++) {
    const remaining = serialized.length - offset;
    const answer = { asOf, page, hasMore: false, text: "" };
    if (remaining <= OVERVIEW_MAX_CHARACTERS) {
      answer.text = serialized.slice(offset);
      if (JSON.stringify(answer).length <= OVERVIEW_MAX_CHARACTERS) {
        if (page === requested) return answer;
        break;
      }
    }

    answer.hasMore = true;
    let low = 1;
    let high = Math.min(remaining, OVERVIEW_MAX_CHARACTERS);
    while (low < high) {
      const size = Math.ceil((low + high) / 2);
      answer.text = serialized.slice(offset, offset + size);
      if (JSON.stringify(answer).length <= OVERVIEW_MAX_CHARACTERS) low = size;
      else high = size - 1;
    }
    answer.text = serialized.slice(offset, offset + low).replace(/[\uD800-\uDBFF]$/u, "");
    if (page === requested) return answer;
    offset += answer.text.length;
  }
  return `There is no overview detail on page ${requested}.`;
}

function detailValue(
  snapshot: CoordinatorSnapshot,
  notStarted: ReadonlyArray<UnstartedPart>,
  work: Work,
  { threadId, part }: OverviewParameters,
) {
  if (threadId !== undefined)
    return snapshot.threads.find((thread) => thread.threadId === threadId);
  const parts = {
    problems: problems(snapshot, notStarted, work),
    calls: snapshot.calls,
    orders: snapshot.standingOrders,
    permissions: snapshot.grant,
    rules: {
      rules: snapshot.rules,
      sources: snapshot.sources,
      cacheWindow: snapshot.cacheWindow,
      nextBatchAt: snapshot.nextBatchAt,
      pendingBatch: snapshot.pendingBatch,
    },
    watches: snapshot.watches,
    machine: snapshot.host,
    spend: {
      spend: snapshot.spend,
      modelMix: snapshot.modelMix,
      spentTodayUsd: snapshot.spentTodayUsd,
    },
    peers: {
      peers: snapshot.peers,
      remoteThreads: snapshot.remoteThreads,
      delegate: snapshot.delegate,
    },
    flags: snapshot.flags,
    "last-wake": snapshot.lastWake,
    chats: {
      threads: snapshot.threads,
      threadTotal: snapshot.threadTotal,
      workspaceNames: snapshot.workspaceNames,
    },
    pieces: { ...work, notStarted, budgetWatch: snapshot.budgetWatch },
    whole: { snapshot, notStarted, work },
  };
  return parts[part ?? "whole"];
}

export function makeOverviewDetail() {
  let last: { readonly key: string; readonly asOf: string; readonly text: string } | undefined;
  return (
    snapshot: CoordinatorSnapshot,
    notStarted: ReadonlyArray<UnstartedPart>,
    work: Work,
    input: OverviewParameters,
  ): OverviewDetail | string => {
    const { threadId, part, page = 1 } = input;
    if (threadId !== undefined && part !== undefined)
      return "Ask for either a chat or an overview part.";

    const key = JSON.stringify([snapshot.coordinatorThreadId, threadId, part]);
    if (page > 1)
      return last?.key === key
        ? detailPage(last.asOf, last.text, page)
        : "Start again at page 1 to read this overview detail.";
    const value = detailValue(snapshot, notStarted, work, input);
    if (value === undefined)
      return `No chat ${short(threadId ?? "", 256)} in this coordinator's overview.`;
    const asOf = snapshot.generatedAt;
    const text = JSON.stringify(value);
    const answer = detailPage(asOf, text, page);
    // Paging across fresh snapshots can skip or repeat text when the underlying records change.
    last = typeof answer !== "string" && answer.hasMore ? { key, asOf, text } : undefined;
    return answer;
  };
}

const emptyWork: Work = { failed: [], initiatives: [], waits: [] };

const readWork = Effect.gen(function* () {
  const reader = yield* Effect.serviceOption(WorkReading.WorkReading);
  const unavailable = {
    ...emptyWork,
    failed: [{ source: "work", why: "the work reading is unavailable" }],
  };
  if (Option.isNone(reader)) return unavailable;
  const reading = yield* reader.value.read.pipe(
    Effect.catchDefect((defect) =>
      Effect.logError("Could not read work for the coordinator overview", { defect }).pipe(
        Effect.as(null),
      ),
    ),
  );
  if (reading === null) return unavailable;
  const { failed, initiatives, readAt, waits } = reading;
  const store = yield* Effect.serviceOption(CoordinatorStore.CoordinatorStore);
  if (Option.isNone(store)) return { failed, initiatives, readAt, waits };
  return yield* store.value.listRecords({ kind: "piece-wait", limit: -1 }).pipe(
    Effect.match({
      onFailure: () => ({
        failed: [
          ...failed.filter(({ source }) => source !== "waits"),
          { source: "waits", why: "the wait store could not be read" },
        ],
        initiatives,
        readAt,
        waits: [],
      }),
      onSuccess: (records) => ({
        failed: failed.filter(({ source }) => source !== "waits"),
        initiatives,
        readAt,
        waits: records.map(({ body }) => body),
      }),
    }),
  );
});

/** For a fresh session's first message: every problem, uncut, and how many pieces are open. */
export const readProblems = Effect.fn("CoordinatorOverview.problems")(function* (
  snapshot: CoordinatorSnapshot,
) {
  const rules = yield* Effect.serviceOption(WakeRules);
  const notStarted = Option.isSome(rules) ? yield* rules.value.unstartedParts : [];
  const reader = yield* Effect.serviceOption(WorkReading.WorkReading);
  const work = Option.isSome(reader) ? yield* readWork : emptyWork;
  return {
    problems: problems(snapshot, notStarted, work),
    openPieces: pieceLines(work, snapshot.generatedAt).length,
  };
});

export const overviewResult = Effect.fn("CoordinatorOverview.read")(function* (
  snapshot: CoordinatorSnapshot,
  input: OverviewParameters,
  shortOverview: ReturnType<typeof makeOverview>,
  detailOf: ReturnType<typeof makeOverviewDetail>,
) {
  const summary =
    input.threadId === undefined && input.part === undefined && input.page === undefined;
  const readsWork =
    summary ||
    (input.threadId === undefined &&
      (input.part === "whole" || input.part === "pieces" || input.part === "problems"));
  const rules = yield* Effect.serviceOption(WakeRules);
  const notStarted = readsWork && Option.isSome(rules) ? yield* rules.value.unstartedParts : [];
  const work = readsWork ? yield* readWork : emptyWork;

  if (summary) return shortOverview(snapshot, notStarted, work);
  if (input.threadId === undefined && input.part === undefined)
    return yield* new CoordinatorError({
      reason: "not_found",
      detail: "Name a chat or overview part to use page.",
    });
  const detail = detailOf(snapshot, notStarted, work, input);
  return typeof detail === "string"
    ? yield* new CoordinatorError({ reason: "not_found", detail })
    : detail;
});
