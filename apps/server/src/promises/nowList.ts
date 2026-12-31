import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { holdsStage, isRunFinished, mergedWorkAt, saysDone } from "@t3tools/shared/coordinator";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCard } from "@t3tools/contracts/chief";
import type {
  CoordinatorSnapshot,
  CoordinatorStage,
  CoordinatorThreadRecord,
} from "@t3tools/contracts/coordinator";
import type {
  ChiefListRef,
  ListLine,
  LoginReading,
  PromiseEntry,
  PromiseLink,
} from "@t3tools/contracts/promises";
import { NOBODY_MS } from "../coordinator/budgetWatch.ts";
import { READING_COUNTS_MS, type JudgedPiece, type JudgeInput } from "./judge.ts";
import { liveLink } from "./PromiseEntries.ts";

type Answer = Pick<CoordinatorSnapshot, "threads" | "budgetWatch">;
/** What a login's coordinator last answered about its own chats. */
export interface LoginWork {
  readonly environmentId: EnvironmentId;
  readonly failedSince: string | null;
  /** Null when the login has no coordinator, or never answered. */
  readonly snapshot: Answer | null;
}
export interface NowInput extends JudgeInput {
  readonly now: number;
  readonly work: ReadonlyArray<LoginWork>;
  readonly cards: ReadonlyArray<Pick<ChiefCard, "id" | "short" | "askedAt">>;
  /** Finished work counts from here. */
  readonly since: number;
}
export type Group = "you" | "running" | "finished" | "stuck" | "held" | "plans";
export interface Item extends ListLine {
  readonly group: Group;
  readonly ref: ChiefListRef;
  readonly name: string;
  /** Its hold ends within a day and does not say who it waits for. */
  readonly endsSoon?: true;
  /** Finished before the time the list counts from. */
  readonly older?: true;
}
type Said = Pick<Item, "group" | "endsSoon"> & {
  readonly text: string;
  readonly order: number;
  /** Its turn ended without a question. */
  readonly idle?: true;
};

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
export const stamp = (at: string | number, now: number) => {
  const time = typeof at === "number" ? at : Date.parse(at);
  const day = date.format(time);
  return (day === date.format(now) ? "" : day + " ") + clock.format(time);
};
export const clean = (text: string) => text.replace(/\s+/gu, " ").trim();
export const key = (...ids: ReadonlyArray<unknown>) => JSON.stringify(ids);
export const factsOf = (value: unknown) => {
  const json = JSON.stringify(value);
  return json.length <= 16_000 ? json : fileContentRevision(json);
};
const NAME_MAX = 160;
const DETAIL_MAX = 140;
const DAY_MS = 24 * 60 * 60_000;
/** Ends at a whole word, also where the writer already cut one in half. */
export function shorten(value: string, max: number): string {
  const text = clean(value)
    .replace(/https?:\/\/\S+\/(merge_requests|pull)\/(\d+)\S*/gu, (_, kind: string, n: string) =>
      kind === "pull" ? "#" + n : "!" + n,
    )
    .replace(/\s\S*…$/u, "…");
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = cut.lastIndexOf(" ");
  return cut.slice(0, end > max / 2 ? end : max - 1).replace(/[\s,;:.(\uD800-\uDBFF]+$/u, "") + "…";
}
const sentence = (text: string) => (/[.!?…]["”)]?$/u.test(text) ? text : text + ".");

const DOING: Record<Exclude<CoordinatorStage, "done">, string> = {
  exploring: "looking into it",
  planning: "planning",
  building: "building",
  testing: "testing",
  "in-review": "in review",
  "ready-to-merge": "ready to merge",
  shipping: "releasing",
  fixing: "fixing a failed check",
  blocked: "blocked",
  paused: "paused",
};
type PullRequests = NonNullable<CoordinatorThreadRecord["pullRequests"]["value"]>;
const names = (requests: PullRequests) =>
  requests
    .map(
      ({ repository, number, url }) =>
        repository.split("/").at(-1) + (url.includes("/merge_requests/") ? "!" : "#") + number,
    )
    .join(" and ");

function due({ nextExpected, budget }: CoordinatorThreadRecord, now: number) {
  const planned = budget?.finishBy;
  const next = nextExpected.value?.dueAt;
  const ahead = (at: string | undefined): at is string => at !== undefined && Date.parse(at) > now;
  if (ahead(planned)) return ", due " + stamp(planned, now);
  if (ahead(next))
    return planned
      ? ", due " + stamp(next, now) + ", was " + stamp(planned, now)
      : ", next result " + stamp(next, now);
  const missed = [planned, next]
    .flatMap((at) => at ?? [])
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  return missed ? ", late, was due " + stamp(missed, now) : "";
}

/** What an overseen chat is doing and, when it stands still, who has to move. */
function jobState(job: CoordinatorThreadRecord, snapshot: Answer, now: number): Said | null {
  const { stage, waitingOn, hold, stageClaim, idleSince } = job;
  const wait = waitingOn.value;
  const requests = job.pullRequests.value ?? [];
  const open = requests.filter(({ state }) => state === "open");
  const finished = (what: string, at: string): Said => ({
    group: "finished",
    text: what + " " + stamp(at, now) + ".",
    order: -Date.parse(at),
  });
  const stuck = (text: string, at: string): Said => ({
    group: "stuck",
    text,
    order: Date.parse(at),
  });
  if (job.settledAt != null) {
    const merged = requests
      .flatMap(({ mergedAt }) => mergedAt ?? [])
      .sort((a, b) => Date.parse(a) - Date.parse(b))
      .at(-1);
    if (merged && !open.length) return finished("merged", merged);
    if (saysDone(job)) return finished("done", job.settledAt);
    // The requests of a closed chat are no longer kept up to date, so an open one proves nothing.
    return merged ? finished("closed", job.settledAt) : null;
  }
  if (wait?.kind === "person")
    return {
      group: "you",
      text: sentence("waits for you: " + shorten(wait.label, DETAIL_MAX)),
      order: Date.parse(wait.since),
    };
  const held = hold !== null && Date.parse(hold.until) > now;
  if (held && hold.waitsFor === "person")
    return {
      group: "you",
      text: sentence("waits for you: " + shorten(hold.reason, DETAIL_MAX)),
      order: Date.parse(hold.until),
    };
  if (held) {
    if (hold.waitsFor === "chief")
      return stuck(sentence("waits for Chief: " + shorten(hold.reason, DETAIL_MAX)), hold.until);
    return {
      group: "held",
      ...(hold.waitsFor === undefined && Date.parse(hold.until) - now <= DAY_MS
        ? { endsSoon: true as const }
        : {}),
      text: sentence(
        "on hold until " + stamp(hold.until, now) + ": " + shorten(hold.reason, DETAIL_MAX),
      ),
      order: Date.parse(hold.until),
    };
  }
  const merged = idleSince != null ? mergedWorkAt(job) : null;
  if (merged) return finished("merged", merged);
  const working = idleSince === null;
  if (!working && saysDone(job)) {
    const proven = isRunFinished({ stage });
    const at = proven ? stage.observedAt : (stageClaim?.at ?? stage.observedAt);
    return open.length
      ? stuck(
          "says it is done, but " + names(open) + " is not merged. The coordinator has to act.",
          at,
        )
      : finished(proven ? "done" : "reported done", at);
  }
  if (!working && wait?.kind === "usage-limit")
    return stuck(
      wait.resetAt && Date.parse(wait.resetAt) <= now
        ? "stopped by a usage limit that ended " +
            stamp(wait.resetAt, now) +
            ". The coordinator has to start it again."
        : "waits for a usage limit" +
            (wait.resetAt ? " that ends " + stamp(wait.resetAt, now) : "") +
            ". Nobody has to act.",
      wait.since,
    );
  if (job.health === "failed")
    return stuck("stopped on an error. The coordinator has to restart it.", stage.observedAt);
  // A chat that runs again after it asked has its answer.
  if (!working && (wait?.kind === "coordinator" || wait?.kind === "dispatch-decision"))
    return stuck(
      sentence("waits for the coordinator: " + shorten(wait.label, DETAIL_MAX)),
      wait.since,
    );
  const current = stage.value?.stage;
  if (!working && (current === "blocked" || current === "paused")) {
    const step = stage.value?.step;
    // The step can name who has to act, so nobody else is named beside it.
    const text = step
      ? sentence(DOING[current] + ": " + shorten(step, DETAIL_MAX))
      : DOING[current] + ". The coordinator has to act.";
    return current === "paused"
      ? { group: "held", text, order: Infinity }
      : stuck(text, stage.observedAt);
  }
  const alarm = snapshot.budgetWatch?.drivers?.find(({ subjectId }) => subjectId === job.threadId);
  const failing = open.filter(({ checks }) => checks === "failing");
  if (alarm?.kind === "unmerged" || (idleSince != null && current === "ready-to-merge"))
    return stuck(
      "ready to merge since " + stamp(stage.observedAt, now) + ". The coordinator has to merge it.",
      stage.observedAt,
    );
  if (idleSince != null && failing.length)
    return stuck(
      "checks failed on " +
        names(failing) +
        " and nobody is fixing them. The coordinator has to act.",
      idleSince,
    );
  if (idleSince != null && hold !== null && Date.parse(hold.until) > Date.parse(idleSince))
    return stuck(
      "its hold ended " + stamp(hold.until, now) + ". The coordinator has to act.",
      hold.until,
    );
  if (!alarm && !current && idleSince != null && now - Date.parse(idleSince) >= NOBODY_MS)
    return stuck("idle since " + stamp(idleSince, now) + ".", idleSince);
  if (alarm)
    return stuck(
      "stopped without a word" +
        (idleSince == null ? "" : " at " + stamp(idleSince, now)) +
        ". The coordinator has to look.",
      idleSince ?? stage.observedAt,
    );
  const doing = !current
    ? "working"
    : holdsStage(current)
      ? "working again" + (current === "done" ? "" : ", was " + DOING[current])
      : DOING[current];
  return {
    group: "running",
    ...(idleSince == null ? {} : { idle: true as const }),
    text:
      doing + (failing.length ? ", checks failed on " + names(failing) : "") + due(job, now) + ".",
    order: Date.parse(job.budget?.finishBy ?? job.nextExpected.value?.dueAt ?? "") || Infinity,
  };
}

export function matches(link: PromiseLink, p: JudgedPiece) {
  return (
    link.environmentId === p.piece.environmentId &&
    ((link.kind === "initiative" && link.id === p.piece.initiative) ||
      (link.kind === "piece" && link.id === p.piece.initiative + "/" + p.piece.part) ||
      (link.kind === "pull-request" && link.id === p.facts.request?.url))
  );
}

const over = ({ lastKnownState }: JudgedPiece) =>
  lastKnownState === "finished" || lastKnownState === "dropped";
const onHold = new Set(["parked", "until-date", "held"]);

/** What the plan files say of a promise that no chat speaks for. */
function planState(pieces: ReadonlyArray<JudgedPiece>, now: number): Said {
  const work = pieces.filter(({ lastKnownState }) => lastKnownState !== "dropped");
  const done = work.filter(over).length;
  const last = work
    .map(({ facts }) => facts.recorded?.at ?? "")
    .toSorted()
    .at(-1);
  const order = last ? Date.parse(last) : 0;
  const parts = done + " of " + work.length + " parts done";
  if (done === work.length) return { group: "finished", text: "all parts done.", order: -order };
  if (work.some(({ lastKnownState }) => lastKnownState === "moving"))
    return { group: "running", text: parts + ".", order };
  const next = work.filter((piece) => !over(piece) && piece.lastKnownState !== "after");
  if (next.length && next.every(({ lastKnownState }) => onHold.has(lastKnownState)))
    return { group: "held", text: parts + ", the rest is on hold.", order: Infinity };
  return {
    group: "stuck",
    text:
      parts +
      (last ? ", nothing recorded since " + stamp(last, now) : "") +
      ". Chief has to check.",
    order,
  };
}

/** What the person decided for the whole promise, when it says to wait. */
function parkedState({ decisions }: PromiseEntry, now: number): Said | null {
  const last = decisions.findLast(
    ({ undone, piece, ask, what, until }) =>
      !undone &&
      piece === undefined &&
      ask === undefined &&
      (what === "park" || (what === "date" && Date.parse(until ?? "") > now)),
  );
  if (!last) return null;
  const text = last.until
    ? "on hold until " + stamp(last.until, now) + ", as you said."
    : "parked by you " + stamp(last.at, now) + ".";
  return { group: "held", text, order: Date.parse(last.until ?? "") || Infinity };
}

interface Chat {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly name: string;
  readonly said: Said;
  readonly missing: string;
  /** Finished and not tried yet, so it stays however old it is. */
  readonly untried?: boolean;
}
const GROUPS: ReadonlyArray<Group> = ["you", "running", "finished", "stuck", "held", "plans"];

export function liveItems(input: NowInput, pieces: ReadonlyArray<JudgedPiece>): Item[] {
  const { now } = input;
  const items: Array<Item & { readonly order: number }> = [];
  const chats = new Map<string, Chat>();
  const promises = input.entries
    .filter(({ open }) => open)
    .map(({ entry }) => ({ entry, links: entry.links.map((link) => liveLink(link, entry.links)) }));
  const chatsOf = (links: ReadonlyArray<PromiseLink>) => [
    ...new Set(
      links.flatMap((link) => (link.kind === "thread" ? key(link.environmentId, link.id) : [])),
    ),
  ];
  const linked = new Set(promises.flatMap(({ links }) => chatsOf(links)));
  const closed = new Set(
    input.entries.flatMap(({ entry, open }) => (open ? [] : chatsOf(entry.links))),
  );
  const gap = (at: string | null | undefined) =>
    at && now - Date.parse(at) >= READING_COUNTS_MS
      ? " Can't tell since " + stamp(at, now) + "."
      : "";
  const add = (id: string, name: string, said: Said, ref: ChiefListRef, missing = "") => {
    const text = shorten(name, NAME_MAX) + ": " + said.text + missing;
    items.push({
      key: id,
      text,
      // A time that passes is not news in the live view, so only the words count.
      facts: factsOf([said.group, text.replace(/(?:[A-Z][a-z]{2} \d+ )?\d\d:\d\d/gu, "")]),
      ...(said.group === "you" ? { waitsForYou: true as const } : {}),
      name: shorten(name, NAME_MAX),
      group: said.group,
      ...(said.endsSoon ? { endsSoon: true as const } : {}),
      ...(said.group === "finished" && -said.order < input.since ? { older: true as const } : {}),
      ref,
      order: said.order,
    });
  };
  const addChat = (chat: Chat) => {
    const id = key(chat.environmentId, chat.threadId);
    if (!chats.has(id)) chats.set(id, chat);
  };

  for (const card of input.cards)
    add(
      key("card", card.id),
      "Chief asks",
      {
        group: "you",
        text: sentence(clean(card.short)) + " Asked " + stamp(card.askedAt, now) + ".",
        order: Date.parse(card.askedAt),
      },
      {},
    );
  for (const { environmentId, kept } of input.logins) {
    const { reading, failedSince } = kept;
    const missing = (source: string) => gap((failedSince.login ?? failedSince[source])?.at);
    const asks = (question: string, askedAt: string): Said => ({
      group: "you",
      text: `asks "${shorten(question, DETAIL_MAX)}" Asked ${stamp(askedAt, now)}.`,
      order: Date.parse(askedAt),
    });
    for (const call of reading?.calls ?? []) {
      const said = asks(call.question, call.askedAt);
      if (call.threadId)
        addChat({
          environmentId,
          threadId: call.threadId,
          name: call.title,
          said,
          missing: missing("calls"),
        });
      else
        add(
          key(environmentId, "call", call.id),
          call.title,
          said,
          { environmentId },
          missing("calls"),
        );
    }
    for (const chat of reading?.chats ?? []) {
      const said: Said | null = chat.asks
        ? asks(chat.asks.text, chat.asks.askedAt)
        : chat.working
          ? { group: "running", text: "working.", order: Infinity }
          : linked.has(key(environmentId, chat.threadId))
            ? {
                group: "you",
                idle: true,
                text: "answered " + stamp(chat.at, now) + ", waits for your reply.",
                order: Date.parse(chat.at),
              }
            : null;
      if (said)
        addChat({
          environmentId,
          threadId: chat.threadId,
          name: chat.title,
          said,
          missing: missing("chats"),
        });
    }
  }
  for (const { environmentId, snapshot, failedSince } of input.work) {
    const kept = input.logins.find((login) => login.environmentId === environmentId)?.kept;
    const ready = kept?.reading?.ready;
    const toTry = new Set(
      ready?.filter(({ doneAt }) => doneAt === null).map(({ threadId }) => threadId),
    );
    for (const job of snapshot?.threads ?? []) {
      if (
        job.helper != null ||
        job.link.reason === "evidence-helper" ||
        job.link.releasedAt !== null
      )
        continue;
      const said = jobState(job, snapshot!, now);
      if (!said) continue;
      const untried = said.group === "finished" && toTry.has(job.threadId);
      addChat({
        environmentId,
        threadId: job.threadId,
        name: job.title,
        said: untried ? { ...said, text: said.text.slice(0, -1) + ", ready to try." } : said,
        missing: gap(failedSince ?? kept?.failedSince.login?.at),
        untried,
      });
    }
  }
  for (const { environmentId, kept } of input.logins)
    for (const item of kept.reading?.ready ?? [])
      if (item.doneAt === null)
        addChat({
          environmentId,
          threadId: item.threadId,
          name: item.name,
          said: {
            group: "finished",
            text: "ready to try since " + stamp(item.reportedAt, now) + ".",
            order: -Date.parse(item.reportedAt),
          },
          missing: gap((kept.failedSince.login ?? kept.failedSince.ready)?.at),
          untried: true,
        });

  const named = new Map<Chat, Array<{ readonly entry: PromiseEntry; readonly name: string }>>();
  for (const { entry, links } of promises) {
    const work = pieces.filter((piece) => links.some((link) => matches(link, piece)));
    const chat = links.find(({ kind }) => kind === "thread");
    const lost = links
      .map(({ environmentId }) => {
        const coordinator = input.work.find((login) => login.environmentId === environmentId);
        if (coordinator?.failedSince && !coordinator.snapshot)
          return " Can't tell since " + stamp(coordinator.failedSince, now) + ".";
        return gap(
          coordinator?.failedSince ??
            input.logins.find((login) => login.environmentId === environmentId)?.kept.failedSince
              .login?.at,
        );
      })
      .find((text) => text !== "");
    const parked = parkedState(entry, now);
    const mine = chatsOf(links).flatMap((id) => chats.get(id) ?? []);
    const open = mine.filter(({ said }) => said.group !== "finished");
    // A parked promise speaks for its idle chats. One that runs or asks speaks for itself.
    const going = open.filter(
      ({ said }) => !parked || (!said.idle && (said.group === "running" || said.group === "you")),
    );
    // A merge ends the promise only when nothing else linked to it goes on.
    const ended =
      !parked && !open.length && !lost && work.every(over)
        ? mine.toSorted((a, b) => a.said.order - b.said.order).slice(0, 1)
        : [];
    const speakers = going.length ? going : ended;
    for (const chat of new Set([...open, ...speakers])) {
      const name = speakers.length > 1 ? entry.name + " (" + chat.name + ")" : entry.name;
      const others = named.get(chat) ?? [];
      named.set(chat, speakers.includes(chat) ? [...others, { entry, name }] : others);
    }
    if (speakers.length) continue;
    const said: Said =
      parked ??
      (work.length
        ? planState(work, now)
        : {
            group: "stuck",
            text: chat
              ? "its chat is closed and shows no result. Chief has to check."
              : "no chat is linked to it, so maybe nobody is on it. Chief has to check.",
            order: Infinity,
          });
    add(
      key("entry", entry.id),
      entry.name,
      lost && !work.length && !parked ? { ...said, text: "its chat can't be read." } : said,
      {
        entryId: entry.id,
        ...(chat ? { environmentId: chat.environmentId, threadId: ThreadId.make(chat.id) } : {}),
      },
      lost,
    );
  }
  for (const [id, chat] of chats) {
    const { environmentId, threadId, said, missing } = chat;
    const news = !closed.has(id) && (chat.untried || -said.order >= input.since);
    for (const { entry, name } of named.get(chat) ?? [])
      add(
        key(environmentId, threadId, entry.id),
        name,
        said,
        { entryId: entry.id, environmentId, threadId },
        missing,
      );
    if (!named.has(chat) && (said.group !== "finished" || news))
      add(id, chat.name, said, { environmentId, threadId }, missing);
  }
  return items
    .toSorted(
      (a, b) =>
        GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) ||
        (a.order === b.order ? 0 : a.order - b.order),
    )
    .map(({ order: _, ...item }) => item);
}

type Initiative = LoginReading["initiatives"][number];

/** Two logins can hold a copy of one plan. The newer copy speaks for both. */
function plansOf(pieces: ReadonlyArray<JudgedPiece>) {
  const newest = new Map<string, Initiative>();
  for (const { initiative } of pieces) {
    const other = newest.get(initiative.slug);
    if (!other || Date.parse(other.lastEventAt) < Date.parse(initiative.lastEventAt))
      newest.set(initiative.slug, initiative);
  }
  return Map.groupBy(
    pieces.filter(({ initiative }) => newest.get(initiative.slug) === initiative),
    ({ initiative }) => initiative,
  );
}
const resting = (work: ReadonlyArray<JudgedPiece>) =>
  work.filter(({ lastKnownState, old }) => lastKnownState === "quiet" && !old);

/** One line for each plan that still has work, newest change first. */
export function planItems(input: NowInput, pieces: ReadonlyArray<JudgedPiece>): Item[] {
  return [...plansOf(pieces)]
    .filter(([, work]) => !work.every(over))
    .toSorted(([a], [b]) => Date.parse(b.lastEventAt) - Date.parse(a.lastEventAt))
    .map(([plan, work]): Item => {
      const { environmentId } = work[0]!.piece;
      const done = work.filter(({ lastKnownState }) => lastKnownState === "finished").length;
      const parts = done + " of " + work.length + " parts done";
      const lost = work.flatMap(({ cantTellSince }) => cantTellSince ?? []).sort()[0];
      const quiet = resting(work).map(({ facts }) => shorten(facts.title, NAME_MAX));
      const name = shorten(plan.title, NAME_MAX);
      return {
        key: key(environmentId, "initiative", plan.slug),
        text:
          name +
          ": " +
          parts +
          (plan.paused === "yes" ? ", paused" : "") +
          ", last change " +
          stamp(plan.lastEventAt, input.now) +
          "." +
          (quiet.length ? " No recent record: " + quiet.join("; ") + "." : "") +
          (lost ? " Can't tell since " + stamp(lost, input.now) + "." : ""),
        facts: factsOf(["plans", parts, plan.paused, quiet, lost !== undefined]),
        name,
        group: "plans",
        ref: { environmentId, initiative: plan.slug },
      };
    });
}

const count = (n: number, noun: string) => n + " " + noun + (n === 1 ? "" : "s");
/** Agreed parts that no fact has touched lately. */
export function restingParts(pieces: ReadonlyArray<JudgedPiece>): string {
  const plans = [...plansOf(pieces).values()];
  const recent = plans.map((work) => resting(work).length).filter((n) => n > 0);
  const parts = recent.reduce((sum, n) => sum + n, 0);
  const old = plans.flat().filter((p) => p.old && p.lastKnownState === "quiet").length;
  return [
    parts &&
      `${count(parts, "agreed part")} in ${count(recent.length, "plan")} ${parts === 1 ? "has" : "have"} no recent record. \`all\` names them.`,
    old && old + " older ones are not listed.",
  ]
    .filter(Boolean)
    .join(" ");
}
