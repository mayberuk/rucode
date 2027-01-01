import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { comingUp, openQuestions } from "@t3tools/client-runtime/state/chief/view";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ChiefBehindProject,
  ChiefCard,
  ChiefComingUp,
  ChiefDone,
  ChiefFinished,
} from "@t3tools/contracts/chief";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import type { UsageAccountReading, UsageWindowForecast } from "@t3tools/contracts/usageLedger";
import type { AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import { paceRemainingPercent, remainingPercent } from "@t3tools/shared/usageLimits";
import { blockingWindows, USAGE_STALE_AFTER_MINUTES } from "@t3tools/shared/usageInsights";
import * as DateTime from "effect/DateTime";

import { formatShortTimestamp } from "../../../timestampFormat";
import { hasLogin, signInKey, timeOrDay } from "../usageLimits.logic";

export const LINES_SHOWN = 5;

export interface BirdsEyeWork {
  readonly key: string;
  readonly title: string;
  /** The chat's own title, where `title` is a request's name. */
  readonly chatTitle?: string | undefined;
  readonly place: "moving" | "still";
  readonly environmentId: EnvironmentId;
  /** The server whose coordinator reported it. */
  readonly reportedBy: EnvironmentId;
  /** Empty where the record has none. */
  readonly stage: string;
  readonly pullRequest: string;
  readonly expectedAt: string | null;
  readonly heardAt: string;
}

interface Section<Line> {
  readonly lines: ReadonlyArray<Line>;
  /** More may still arrive, so no count can be given. */
  readonly loading: boolean;
}

export const linkedChat = (card: ChiefCard) => card.refs.find(({ kind }) => kind === "thread");

/** A shown line keeps its place until it leaves; the oldest waiting one then takes the end. */
function shownQuestions(
  cards: ReadonlyArray<ChiefCard>,
  shown: ReadonlyArray<string>,
): ReadonlyArray<ChiefCard> {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const kept = shown.flatMap((id) => byId.get(id) ?? []);
  const next = cards
    .filter((card) => !kept.includes(card))
    .toSorted((a, b) => Date.parse(a.askedAt) - Date.parse(b.askedAt));
  return [...kept, ...next].slice(0, LINES_SHOWN);
}

const time = (at: string | null, missing: number) => (at === null ? missing : Date.parse(at));

/** Everything the list draws. Nothing from a server that can't be reached now gets through. */
export function birdsEyeSections<
  Ready extends { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
>(input: {
  readonly chief: {
    readonly environmentId: EnvironmentId;
    /** When contact ended, in epoch milliseconds; null while connected. */
    readonly lostSince: number | null;
  };
  /** Logins that can't be reached, with when contact ended; null when there was none since the app opened. */
  readonly lost: ReadonlyMap<EnvironmentId, number | null>;
  /** Logins still being reached for the first time. */
  readonly connecting: ReadonlySet<EnvironmentId>;
  readonly connected: ReadonlySet<EnvironmentId>;
  /** Null until Chief's first snapshot, as are its other lists. */
  readonly snapshot: {
    readonly cards: ReadonlyArray<ChiefCard>;
    readonly comingUp: ReadonlyArray<ChiefComingUp>;
    readonly done: ReadonlyArray<ChiefDone>;
    readonly finished: ReadonlyArray<ChiefFinished>;
  } | null;
  readonly work: ReadonlyArray<BirdsEyeWork>;
  readonly workLoading: boolean;
  /** Project folders on Chief's machine that stay behind. */
  readonly behind?: ReadonlyArray<ChiefBehindProject>;
  readonly ready: ReadonlyArray<Ready>;
  readonly readyLoading: boolean;
  /** The question lines on screen before, in their order. */
  readonly shown: ReadonlyArray<string>;
  readonly now: string;
}) {
  const { chief, lost, snapshot } = input;
  const chiefLost = chief.lostSince !== null;
  const gone = (environmentId: EnvironmentId) =>
    chiefLost || lost.has(environmentId) || input.connecting.has(environmentId);
  const cardGone = (card: ChiefCard) => {
    const chat = linkedChat(card);
    return chat !== undefined && gone(chat.environmentId);
  };

  const cards = chiefLost ? [] : (snapshot?.cards ?? []);
  const waiting = openQuestions(cards, input.now).current.filter((card) => !cardGone(card));
  const questions = shownQuestions(waiting, input.shown);

  const work = input.work.filter((item) => !gone(item.environmentId) && !gone(item.reportedBy));
  // Stuck work that only waits for an answer already shows under "Waits for you".
  const asked = new Set(
    waiting.flatMap((card) => {
      const chat = linkedChat(card);
      return chat
        ? scopedThreadKey(scopeThreadRef(chat.environmentId, ThreadId.make(chat.id)))
        : [];
    }),
  );
  const workLoading = !chiefLost && input.workLoading;
  const listed = work.filter(({ place, key }) => place === "moving" || !asked.has(key));
  const titles = new Map<string, number>();
  for (const { title } of listed) titles.set(title, (titles.get(title) ?? 0) + 1);
  // Only rows that read the same need to say which chat each one is.
  const rows = listed.map((item) =>
    (titles.get(item.title) ?? 0) > 1 ? item : { ...item, chatTitle: "" },
  );

  const ready = input.ready.filter(
    (item) => !gone(item.environmentId) && input.connected.has(item.environmentId),
  );
  const offered = new Set(ready.map((item) => `${item.environmentId}\n${item.threadId}`));
  const finished = (chiefLost ? [] : (snapshot?.finished ?? [])).filter(
    (item) => !gone(item.environmentId) && !offered.has(`${item.environmentId}\n${item.threadId}`),
  );
  const done = (chiefLost ? [] : (snapshot?.done ?? [])).filter(
    (item) => !gone(item.environmentId),
  );
  const oldest = [...finished, ...done].toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));

  const cardsById = new Map(cards.map((card) => [card.id, card]));
  const upcoming = chiefLost
    ? []
    : comingUp({
        comingUp: snapshot?.comingUp ?? [],
        cards,
        now: input.now,
      }).filter((item) => {
        const card = item.cardId === null ? undefined : cardsById.get(item.cardId);
        return card === undefined || !cardGone(card);
      });
  const chiefLoading = !chiefLost && snapshot === null;

  return {
    offline: chiefLost
      ? [{ environmentId: chief.environmentId, since: chief.lostSince }]
      : Array.from(lost, ([environmentId, since]) => ({ environmentId, since })),
    chiefLost,
    waiting: {
      lines: questions,
      loading: chiefLoading,
      more: waiting.length > questions.length,
    },
    notMoving: {
      lines: rows
        .filter(({ place }) => place === "still")
        .toSorted((a, b) => Date.parse(a.heardAt) - Date.parse(b.heardAt)),
      projects: chiefLost ? [] : (input.behind ?? []),
      loading: workLoading,
    },
    running: {
      lines: rows
        .filter(({ place }) => place === "moving")
        .toSorted(
          (a, b) =>
            time(a.expectedAt, Number.MAX_SAFE_INTEGER) -
            time(b.expectedAt, Number.MAX_SAFE_INTEGER),
        ),
      loading: workLoading,
    } satisfies Section<BirdsEyeWork>,
    comingUp: { lines: upcoming, loading: chiefLoading } satisfies Section<ChiefComingUp>,
    done: {
      ready,
      finished,
      done,
      since: oldest[0]?.at ?? null,
      loading: chiefLoading || (!chiefLost && input.readyLoading),
    },
  };
}

const startOfDay = (at: number) => new Date(at).setHours(0, 0, 0, 0);
const DAY_MS = 24 * 60 * 60_000;

/** When something in the past happened: the time today, then the day. */
export function askedWhen(
  at: string,
  now: number,
  format: TimestampFormat,
  locale: string | undefined,
  yesterday: string,
): string {
  const ms = Date.parse(at);
  const days = Math.round((startOfDay(now) - startOfDay(ms)) / DAY_MS);
  if (days === 0) return formatShortTimestamp(at, format);
  if (days === 1) return yesterday;
  if (days > 1 && days < 7) return new Intl.DateTimeFormat(locale, { weekday: "long" }).format(ms);
  return timeOrDay(ms, now, format, locale);
}

/** How long ago, in the largest whole unit: "8h". */
export function quietFor(since: string, now: number, locale: string | undefined): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  const [value, unit] =
    minutes < 60
      ? [minutes, "minute" as const]
      : minutes < 24 * 60
        ? [Math.floor(minutes / 60), "hour" as const]
        : [Math.floor(minutes / (24 * 60)), "day" as const];
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" }).format(
    value,
  );
}

export interface UsageBarLine {
  readonly left: number;
  readonly mark: number | null;
  readonly low: boolean;
  /** Set when the reading is older than its budget: when it was taken. */
  readonly staleAt: number | null;
}

const LOW_LEFT_PERCENT = 15;
const BEHIND_POINTS = 10;

function usageBar(window: UsageWindowForecast | undefined, now: number): UsageBarLine | null {
  if (window === undefined) return null;
  const shaped = {
    id: window.windowId,
    kind: window.kind,
    label: window.label,
    usedPercent: window.usedPercent,
    ...(window.resetsAt === null ? {} : { resetsAt: DateTime.formatIso(window.resetsAt) }),
    ...(window.windowDurationMins === null
      ? {}
      : { windowDurationMins: window.windowDurationMins }),
  };
  const left = remainingPercent(shaped);
  const mark = paceRemainingPercent(shaped, now);
  const observedAt = DateTime.toEpochMillis(window.observedAt);
  return {
    left,
    mark,
    low: left <= LOW_LEFT_PERCENT || (mark !== null && mark - left >= BEHIND_POINTS),
    staleAt:
      window.stale || now - observedAt > USAGE_STALE_AFTER_MINUTES * 60_000 ? observedAt : null,
  };
}

/** One line per signed-in account that a reachable server can still speak for. */
export function usageLines(input: {
  readonly accounts: ReadonlyArray<AccountFleetAccount>;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly reachable: ReadonlySet<EnvironmentId>;
  /** `signInKey` of every provider instance that is switched off. */
  readonly disabled: ReadonlySet<string>;
  readonly now: number;
}) {
  return input.accounts.flatMap((account) => {
    const environmentIds = account.signIns
      .filter(
        (signIn) =>
          hasLogin(signIn) &&
          input.reachable.has(signIn.environmentId) &&
          !input.disabled.has(signInKey(signIn.environmentId, signIn.instanceId)),
      )
      .map(({ environmentId }) => environmentId);
    if (environmentIds.length === 0) return [];
    const windows =
      input.readings.find(({ accountKey }) => accountKey === account.key)?.windows ?? [];
    return [
      {
        account,
        environmentIds,
        week: usageBar(
          blockingWindows(windows).find(({ kind }) => kind === "weekly"),
          input.now,
        ),
        // Spend past the plan never blocks while plan windows exist, so it is not a blocking window.
        month: usageBar(
          windows.find(({ kind }) => kind === "monthly"),
          input.now,
        ),
      },
    ];
  });
}
