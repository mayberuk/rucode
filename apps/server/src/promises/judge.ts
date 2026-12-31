import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  Decision,
  KeptReading,
  PieceFacts,
  PieceRef,
  PieceWaits,
  PromiseEntry,
  PromiseLink,
  WorkInitiative,
} from "@t3tools/contracts/promises";
import * as DateTime from "effect/DateTime";

/** @public How long a login reading stays fresh, in milliseconds. */
export const READING_COUNTS_MS = 180_000;
/** @public Delay in milliseconds before a warning for quiet work or a failed source. */
export const QUIET_MS = 7_200_000;
/** @public Minimum milliseconds between warning messages. */
export const MESSAGE_GAP_MS = 7_200_000;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const OLD_AFTER_MS = 14 * DAY_MS;
const MESSAGE_MAX = 2_000;

export type PieceState =
  | "cant-tell"
  | "finished"
  | "dropped"
  | "parked"
  | "until-date"
  | "needs-yes-again"
  | "not-agreed"
  | "held"
  | "after"
  | "quiet"
  | "moving";

type PieceWait = PieceWaits["waits"][number];

export interface JudgedPiece {
  readonly piece: PieceRef;
  readonly facts: PieceFacts;
  readonly initiative: WorkInitiative;
  readonly label: string;
  readonly state: PieceState;
  readonly lastKnownState: Exclude<PieceState, "cant-tell">;
  readonly cantTellSince: string | null;
  readonly line: string;
  readonly old: boolean;
  readonly quietSince: number | null;
  readonly holdEndedAt: string | null;
  readonly dependencies: ReadonlyArray<PieceRef>;
  readonly decision: Decision | null;
  readonly wait: PieceWait | null;
}

interface JudgeLogin {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly linked: boolean;
  readonly readable: boolean;
  readonly tooOld: boolean;
  readonly kept: KeptReading;
}

export interface JudgeInput {
  readonly logins: ReadonlyArray<JudgeLogin>;
  readonly entries: ReadonlyArray<{ readonly entry: PromiseEntry; readonly open: boolean }>;
  /** Includes due reservations and sent warnings, plus written-down warnings on Trial. */
  readonly told: ReadonlyMap<string, ReadonlyArray<number>>;
}

export interface Quiet {
  readonly key: string;
  readonly piece?: PieceRef;
  readonly source?: string;
  readonly nth: 1 | 2;
  readonly quietSince: number;
  readonly dueAt: number;
  readonly line: string;
}

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const secondsClock = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const calendarDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const dateAndTime = (at: number) => `${calendarDay.format(at)} at ${clock.format(at)}`;
const sinceTime = (at: number, readAt: number) =>
  calendarDay.format(at) === calendarDay.format(readAt) ? clock.format(at) : dateAndTime(at);

function deadlineText(at: number): string {
  if (at % 60_000 === 0) return dateAndTime(at);
  const { millisecond } = DateTime.toPartsUtc(DateTime.makeUnsafe(at));
  const fraction = millisecond ? `.${String(millisecond).padStart(3, "0")}` : "";
  return `${calendarDay.format(at)} at ${secondsClock.format(at)}${fraction}`;
}
const oneLine = (value: string) => value.replace(/\s+/gu, " ").trim();

function latest(times: Iterable<string | null>): string | null {
  let result: string | null = null;
  let newest = -Infinity;
  for (const at of times) {
    if (at === null) continue;
    const time = Date.parse(at);
    if (time > newest) {
      result = at;
      newest = time;
    }
  }
  return result;
}

function firstEnd(times: ReadonlyArray<string | undefined>): string | null {
  let result: string | null = null;
  let earliest = Infinity;
  for (const at of times) {
    if (at === undefined) continue;
    const time = Date.parse(at);
    if (time < earliest) {
      result = at;
      earliest = time;
    }
  }
  return result;
}

function liveLinks(links: PromiseEntry["links"]): ReadonlyArray<PromiseLink> {
  const linkKey = ({ environmentId, kind, id }: PromiseLink) =>
    JSON.stringify([environmentId, kind, id]);
  const byKey = new Map<string, PromiseLink[]>();
  for (const link of links) {
    const key = linkKey(link);
    const matches = byKey.get(key);
    if (matches === undefined) byKey.set(key, [link]);
    else matches.push(link);
  }
  return links.map((start) => {
    let link = start;
    const seen = new Set([linkKey(link)]);
    while (link.replacedBy !== undefined) {
      const { kind, id } = link.replacedBy;
      const target = {
        environmentId: start.environmentId,
        kind,
        id,
        ...(start.ask === undefined ? {} : { ask: start.ask }),
      };
      const key = linkKey(target);
      const matches = byKey.get(key);
      link = matches?.find(({ ask }) => ask === start.ask) ?? matches?.[0] ?? target;
      if (seen.has(key)) break;
      seen.add(key);
    }
    return { ...start, kind: link.kind, id: link.id };
  });
}

function linkStrength(link: PromiseLink, piece: PieceRef): number {
  if (link.environmentId !== piece.environmentId) return 0;
  if (link.kind === "piece" && link.id === `${piece.initiative}/${piece.part}`) return 2;
  return link.kind === "initiative" && link.id === piece.initiative ? 1 : 0;
}

type PreparedEntry = {
  readonly wantedLinks: ReadonlyArray<PromiseLink>;
  readonly decisions: ReadonlyArray<Decision>;
};

function prepareEntry({ entry, open }: JudgeInput["entries"][number]): PreparedEntry {
  const removed = new Set(entry.asks.filter(({ remove }) => remove).map(({ n }) => n));
  return {
    wantedLinks: open
      ? liveLinks(entry.links.filter(({ ask }) => ask === undefined || !removed.has(ask)))
      : [],
    decisions: entry.decisions.filter(
      ({ what, until }) =>
        what !== "works" && (what !== "date" || Number.isFinite(Date.parse(until ?? ""))),
    ),
  };
}

type Hold = {
  readonly decision: Decision;
  readonly strength: number;
  readonly end: string | null;
};

function holdsFor(piece: PieceRef, entries: ReadonlyArray<PreparedEntry>) {
  return entries.flatMap(({ wantedLinks, decisions }) => {
    const wanted = new Set(
      wantedLinks.filter((link) => linkStrength(link, piece) > 0).map(({ ask }) => ask),
    );
    const holds = decisions.flatMap((decision): ReadonlyArray<Hold> => {
      const strength = decision.piece
        ? decision.piece.environmentId === piece.environmentId &&
          decision.piece.initiative === piece.initiative &&
          decision.piece.part === piece.part
          ? 3
          : 0
        : Math.max(0, ...decision.links.map((link) => linkStrength(link, piece)));
      if (strength === 0) return [];
      const end = firstEnd([decision.until, decision.undone?.at]);
      return [{ decision, strength, end }];
    });
    return wanted.size || holds.length ? [{ wanted, holds }] : [];
  });
}

function standingDecision(groups: ReturnType<typeof holdsFor>, at: number): Decision | null {
  let strongest: Hold | null = null;
  let stillWanted = false;
  for (const { wanted, holds } of groups) {
    const active = holds.filter(
      ({ decision, end }) =>
        Date.parse(decision.at) <= at && (end === null || at < Date.parse(end)),
    );
    for (const hold of active) {
      if (
        strongest === null ||
        hold.strength > strongest.strength ||
        (hold.strength === strongest.strength &&
          Date.parse(hold.decision.at) >= Date.parse(strongest.decision.at))
      ) {
        strongest = hold;
      }
    }
    for (const ask of wanted) {
      if (!active.some(({ decision }) => decision.ask === undefined || decision.ask === ask)) {
        stillWanted = true;
      }
    }
  }
  return strongest && (strongest.strength === 3 || !stillWanted) ? strongest.decision : null;
}

type TimedWait = { readonly wait: PieceWait; readonly end: string | null };

function timedWaits(waits: ReadonlyArray<PieceWait>): ReadonlyArray<TimedWait> {
  return waits.map((wait, index) => ({
    wait,
    end: firstEnd([wait.until, wait.nextCheckAt, wait.endedAt, waits[index + 1]?.setAt]),
  }));
}

type Failure = {
  readonly source: string;
  readonly since: string;
  readonly showAt: number;
  readonly why: string;
};

function failuresFor(login: JudgeLogin, now: number): ReadonlyArray<Failure> {
  const { kept } = login;
  const failures = new Map<string, Failure>();
  if (kept.reading !== null) {
    const since = kept.reading.readAt;
    const showAt = Date.parse(since) + READING_COUNTS_MS;
    for (const { source, why } of kept.reading.failed) {
      failures.set(source, { source, since, showAt, why });
    }
  }
  const freshUntil = Date.parse(kept.receivedAt ?? kept.linkedSince) + READING_COUNTS_MS;
  if (kept.reading === null || !login.readable || login.tooOld || now >= freshUntil) {
    const since =
      kept.reading === null
        ? kept.linkedSince
        : login.readable
          ? DateTime.formatIso(DateTime.makeUnsafe(Math.min(now, freshUntil)))
          : (kept.receivedAt ?? kept.linkedSince);
    failures.set("login", { source: "login", since, showAt: freshUntil, why: "no recent reading" });
  }
  for (const [source, { at, why }] of Object.entries(kept.failedSince)) {
    if (Date.parse(at) > now) continue;
    failures.set(source, {
      source,
      since: source === "login" && kept.reading === null ? kept.linkedSince : at,
      showAt:
        source === "login"
          ? Math.min(freshUntil, Date.parse(at) + READING_COUNTS_MS)
          : Date.parse(at) + READING_COUNTS_MS,
      why,
    });
  }
  return [...failures.values()].toSorted((a, b) => Date.parse(a.since) - Date.parse(b.since));
}

const loginWide = new Set(["login", "initiatives", "feed", "pull-requests", "waits"]);

function covers({ source }: Failure, initiative: WorkInitiative, facts: PieceFacts): boolean {
  return (
    loginWide.has(source) ||
    source === `initiative:${initiative.slug}` ||
    (facts.repo !== null &&
      (source === `branches:${facts.repo}` ||
        source === `branches:${facts.repo.split("/").at(-1)}`))
  );
}

function namedPieces(pieces: ReadonlyArray<PieceFacts>): string {
  const names = pieces.slice(0, 2).map(({ title }) => title);
  if (pieces.length > 2) return `${names.join(", ")} and ${pieces.length - 2} more`;
  return names.join(" and ");
}

function finishedText(facts: PieceFacts): string {
  if (facts.finished?.reason === "dropped") return "dropped";
  if (facts.finished?.reason === "closed") return "closed, no merge found";
  const built = {
    yes: "built",
    no: "build not recorded",
    "cannot-tell": "build can't be confirmed",
  }[facts.marks.built.state];
  const releaseUntracked =
    facts.marks.released.detail === "not tracked" ||
    (facts.repo !== null && facts.repo.split("/").at(-1)?.toLowerCase() !== "rucode");
  const released = releaseUntracked
    ? "release not tracked"
    : facts.marks.released.state === "yes" && facts.marks.released.detail !== undefined
      ? `released in ${facts.marks.released.detail}`
      : "can't tell if released";
  const text = `${facts.marks.built.detail ?? built}, merged, ${released}`;
  return facts.request === null ? `${text}, no pull request found` : text;
}

function decisionText(decision: Decision, facts: PieceFacts, at: number) {
  switch (decision.what) {
    case "drop": {
      const moved = Date.parse(facts.recorded?.at ?? "");
      return moved > Date.parse(decision.at)
        ? ({
            state: "dropped",
            text: `dropped, but still moving since ${sinceTime(moved, at)}`,
          } as const)
        : ({ state: "dropped", text: "dropped" } as const);
    }
    case "date":
      return {
        state: "until-date",
        text: `held by you until ${dateAndTime(Date.parse(decision.until!))}`,
      } as const;
  }
  return {
    state: "parked",
    text: `parked by you on ${calendarDay.format(Date.parse(decision.at))}`,
  } as const;
}

function waitText({ wait, end }: TimedWait): string {
  const reason = {
    "your-answer": "waiting for your answer",
    "other-person": `waiting for ${wait.person ?? "someone else"}`,
    "usage-limit": "waiting for the usage limit to reset",
    "machine-slot": "waiting for a machine slot",
    "our-piece": "waiting for another piece",
  }[wait.reason];
  const missing = wait.need ? `, needs ${wait.need}` : "";
  return end === null
    ? reason + missing
    : `${reason}${missing}, until ${dateAndTime(Date.parse(end))}`;
}

type Status = {
  readonly state: Exclude<PieceState, "cant-tell">;
  readonly text: string;
};

type PieceContext = {
  readonly piece: PieceRef;
  readonly facts: PieceFacts;
  readonly failure: Failure | undefined;
  readonly dependencies: ReadonlyArray<PieceFacts>;
  readonly quietSince: string | null;
  readonly waits: ReadonlyArray<TimedWait>;
  readonly holds: ReturnType<typeof holdsFor>;
  readonly holdChanges: ReadonlyArray<string>;
};

function judgeInitiative(
  initiative: WorkInitiative,
  login: JudgeLogin,
  failures: ReadonlyArray<Failure>,
  waits: ReadonlyMap<string, PieceWaits>,
  entries: ReadonlyArray<PreparedEntry>,
  told: JudgeInput["told"],
  now: number,
  upcoming: Quiet[],
): ReadonlyArray<JudgedPiece> {
  const byPart = new Map(initiative.pieces.map((facts) => [facts.part, facts]));
  const hasOpenLink = entries.some(({ wantedLinks }) =>
    wantedLinks.some(
      (link) =>
        link.environmentId === login.environmentId &&
        ((link.kind === "initiative" && link.id === initiative.slug) ||
          (link.kind === "piece" && link.id.startsWith(`${initiative.slug}/`))),
    ),
  );
  const oldAt = hasOpenLink ? Infinity : Date.parse(initiative.lastEventAt) + OLD_AFTER_MS;
  const old = now >= oldAt;
  const contexts = new Map(
    initiative.pieces.map((facts): [string, PieceContext] => {
      const piece = {
        environmentId: login.environmentId,
        initiative: initiative.slug,
        part: facts.part,
      };
      const dependencies = facts.dependsOn.length
        ? [...new Set(facts.dependsOn)].flatMap((part) => {
            const found = byPart.get(part);
            return found === undefined ? [] : [found];
          })
        : initiative.pieces.filter((other) => other.stage < facts.stage);
      const unfinished = dependencies.filter(({ finished }) => finished === null);
      const quietSince = latest([
        facts.recorded?.at ?? facts.agreed?.at ?? facts.startedAt,
        ...(unfinished.length === 0 ? dependencies.map(({ finished }) => finished!.at) : []),
      ]);
      const pieceWaits = timedWaits(
        waits.get(JSON.stringify([initiative.slug, facts.part]))?.waits ?? [],
      );
      const holds = holdsFor(piece, entries);
      const holdChanges = [
        ...pieceWaits.flatMap(({ end }) => (end === null ? [] : [end])),
        ...holds.flatMap(({ holds }) => holds.flatMap(({ end }) => (end === null ? [] : [end]))),
      ];
      return [
        facts.part,
        {
          piece,
          facts,
          quietSince,
          waits: pieceWaits,
          holds,
          holdChanges,
          dependencies: unfinished,
          failure: failures.find((failure) => covers(failure, initiative, facts)),
        },
      ];
    }),
  );
  const memo = new Map<PieceContext, Map<number, ReturnType<typeof evaluate>>>();

  function status(
    context: PieceContext,
    at: number,
    decision: Decision | null,
    wait: TimedWait | null,
  ): Status {
    const { facts, dependencies, quietSince } = context;
    if (facts.finished !== null) return { state: "finished", text: finishedText(facts) };
    if (decision !== null) return decisionText(decision, facts, at);
    if (facts.startedAt === null) {
      if (facts.agreed?.outOfDate) return { state: "needs-yes-again", text: "needs a yes again" };
      if (facts.agreed === null) {
        return {
          state: "not-agreed",
          text: facts.planned ? "plan written, no yes recorded" : "no yes recorded",
        };
      }
    }
    if (wait !== null) return { state: "held", text: waitText(wait) };
    const blocked = dependencies.filter(({ part }) => {
      const dependency = contexts.get(part)!;
      // A dependency with unfinished work of its own blocks here, including cycles.
      if (dependency.dependencies.length) return true;
      // An unreadable source stops the quiet clock at its last read; a later park or wait applies.
      const { decision, wait } = evaluate(dependency, at);
      const { failure } = dependency;
      const readAt = failure === undefined ? at : Math.min(at, Date.parse(failure.since));
      const { state } = status(dependency, readAt, decision, wait);
      return (
        state === "dropped" ||
        state === "parked" ||
        state === "until-date" ||
        state === "held" ||
        state === "quiet"
      );
    });
    if (blocked.length) return { state: "after", text: `after ${namedPieces(blocked)}` };

    if (quietSince !== null && at >= Date.parse(quietSince) + QUIET_MS) {
      const approval = facts.agreed === null ? "started, no yes recorded" : "approved";
      return {
        state: "quiet",
        text: `${approval}, nothing recorded since ${sinceTime(Date.parse(quietSince), at)}`,
      };
    }
    const recorded =
      facts.recorded === null
        ? `approved at ${clock.format(Date.parse(facts.agreed?.at ?? facts.startedAt!))}`
        : `last recorded ${clock.format(Date.parse(facts.recorded.at))}: ${facts.recorded.what}`;
    const text =
      facts.agreed === null
        ? facts.recorded === null
          ? "started, no yes recorded"
          : `started, no yes recorded. ${recorded}`
        : recorded;
    return { state: "moving", text };
  }

  function evaluate(
    context: PieceContext,
    at: number,
  ): {
    readonly status: Status;
    readonly decision: Decision | null;
    readonly wait: TimedWait | null;
  } {
    let history = memo.get(context);
    if (history === undefined) {
      history = new Map();
      memo.set(context, history);
    }
    const cached = history.get(at);
    if (cached !== undefined) return cached;
    const decision = standingDecision(context.holds, at);
    const last = context.waits.findLast(({ wait }) => Date.parse(wait.setAt) <= at);
    const wait = last && (last.end === null || at < Date.parse(last.end)) ? last : null;
    const result = { status: status(context, at, decision, wait), decision, wait };
    history.set(at, result);
    return result;
  }

  function holdEndedAt(context: PieceContext, at: number): string | null {
    return latest([
      ...context.waits.flatMap(({ wait, end }) =>
        end !== null && Date.parse(wait.setAt) < Date.parse(end) && Date.parse(end) <= at
          ? [end]
          : [],
      ),
      ...context.holds.flatMap(({ holds }) =>
        holds.flatMap(({ end }) => {
          if (end === null) return [];
          const time = Date.parse(end);
          return time <= at &&
            standingDecision(context.holds, time - 1) !== null &&
            standingDecision(context.holds, time) === null
            ? [end]
            : [];
        }),
      ),
    ]);
  }

  function line(context: PieceContext, status: Status, now: number): string {
    const { facts, dependencies, failure } = context;
    const additions = [
      ...(status.state !== "after" && facts.finished === null && dependencies.length
        ? [`It waits on ${namedPieces(dependencies)}.`]
        : []),
      ...(failure !== undefined && now >= failure.showAt
        ? [`Can't tell since ${sinceTime(Date.parse(failure.since), now)}.`]
        : []),
      ...(initiative.paused === "yes" ? ["Paused in dispatch."] : []),
      ...(initiative.paused === "failed" ? ["Dispatch pause could not be read."] : []),
      ...(facts.repoFound ? [] : ["Its repository was not found here, so commits are not seen."]),
    ];
    const detail = oneLine(`${initiative.title}, "${facts.title}": ${status.text}`);
    return [/[.!?]$/u.test(detail) ? detail : `${detail}.`, ...additions].join(" ");
  }

  function forecast(context: PieceContext): Quiet | null {
    const quietAt = context.quietSince;
    if (quietAt === null || context.failure !== undefined || old) return null;

    const changes = [
      ...context.holdChanges,
      ...context.dependencies.flatMap(({ part }) => contexts.get(part)!.holdChanges),
    ]
      .map(Date.parse)
      .filter((time) => time > now)
      .toSorted((a, b) => a - b);
    for (const at of [now, ...new Set(changes)]) {
      const { status } = evaluate(context, at);
      if (status.state !== "moving" && status.state !== "quiet") continue;
      const ended = holdEndedAt(context, at);
      const piece = context.piece;
      const key = JSON.stringify([
        piece.environmentId,
        piece.initiative,
        piece.part,
        quietAt,
        ended,
      ]);
      const times = told.get(key) ?? [];
      if (times.length >= 2) continue;
      const quietSince = Date.parse(quietAt);
      const first = times[0];
      const dueAt = Math.max(
        first === undefined
          ? Math.max(quietSince + QUIET_MS, ended === null ? -Infinity : Date.parse(ended))
          : first + QUIET_MS,
        at === now ? -Infinity : at,
      );
      if (dueAt >= oldAt) return null;
      const dueStatus = evaluate(context, Math.max(at, dueAt)).status;
      if (dueStatus.state !== "quiet") continue;
      return {
        key,
        piece,
        quietSince,
        dueAt,
        nth: first === undefined ? 1 : 2,
        line: clip(line(context, dueStatus, now), MESSAGE_MAX),
      };
    }
    return null;
  }

  return [...contexts.values()].map((context) => {
    const { piece, facts, failure, quietSince, dependencies } = context;
    const asOf = failure === undefined ? now : Math.min(now, Date.parse(failure.since));
    const current = evaluate(context, asOf);
    const warning = forecast(context);
    if (warning !== null) upcoming.push(warning);
    return {
      piece,
      facts,
      initiative,
      label: login.label,
      old,
      state: failure === undefined ? current.status.state : "cant-tell",
      lastKnownState: current.status.state,
      cantTellSince: failure && now >= failure.showAt ? failure.since : null,
      line: line(context, current.status, now),
      decision: current.decision,
      wait: current.wait?.wait ?? null,
      quietSince: quietSince === null ? null : Date.parse(quietSince),
      holdEndedAt: holdEndedAt(context, asOf),
      dependencies: dependencies.map(({ part }) => contexts.get(part)!.piece),
    };
  });
}

export function judge(
  input: JudgeInput,
  now: number,
): {
  readonly pieces: ReadonlyArray<JudgedPiece>;
  readonly upcoming: ReadonlyArray<Quiet>;
} {
  const entries = input.entries.map(prepareEntry);
  const pieces: JudgedPiece[] = [];
  const upcoming: Quiet[] = [];
  for (const login of input.logins) {
    if (!login.linked) continue;
    const reading = login.kept.reading;
    const failures = failuresFor(login, now);
    const waits = new Map(
      reading?.waits.map((wait) => [JSON.stringify([wait.initiative, wait.part]), wait]),
    );
    for (const initiative of reading?.initiatives ?? []) {
      pieces.push(
        ...judgeInitiative(initiative, login, failures, waits, entries, input.told, now, upcoming),
      );
    }
    const hasUnfinishedWork =
      reading === null ||
      reading.initiatives.some(({ pieces }) =>
        pieces.some(
          ({ agreed, startedAt, finished }) =>
            finished === null && (agreed !== null || startedAt !== null),
        ),
      );
    for (const { source, since, why } of failures) {
      const missingInitiatives = source === "initiatives" && reading?.initiatives.length === 0;
      const missingInitiative =
        source.startsWith("initiative:") &&
        !reading?.initiatives.some(({ slug }) => source === `initiative:${slug}`);
      if (
        !hasUnfinishedWork &&
        !missingInitiatives &&
        !missingInitiative &&
        !source.startsWith("pause:")
      )
        continue;
      const key = JSON.stringify([login.environmentId, source, since]);
      if (input.told.get(key)?.length) continue;
      const quietSince = Date.parse(since);
      upcoming.push({
        key,
        source,
        nth: 1,
        quietSince,
        dueAt: quietSince + QUIET_MS,
        line: clip(
          oneLine(
            `${login.label}: can't read ${source} since ${sinceTime(quietSince, Math.max(now, quietSince + QUIET_MS))} (${why}).`,
          ),
          MESSAGE_MAX,
        ),
      });
    }
  }
  return { pieces, upcoming: upcoming.toSorted((a, b) => a.dueAt - b.dueAt) };
}

function clip(text: string, length: number): string {
  if (text.length <= length) return text;
  return `${text.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

export function nextListMessage(
  upcoming: ReadonlyArray<Quiet>,
  lastMessageAt: number | null,
  now: number,
):
  | { readonly items: ReadonlyArray<Quiet>; readonly text: string }
  | { readonly at: number | null } {
  if (upcoming.length === 0) return { at: null };
  const ordered = upcoming.toSorted((a, b) => a.dueAt - b.dueAt);
  const next = Math.max(
    ordered[0]!.dueAt,
    lastMessageAt === null ? -Infinity : lastMessageAt + MESSAGE_GAP_MS,
  );
  if (now < next) return { at: next };

  const due = ordered.filter(({ dueAt }) => dueAt <= now);
  let text = `From the list of promises, as of ${clock.format(now)}.`;
  const lines = due.map((item) => `\n- ${item.nth === 2 ? "still " : ""}${oneLine(item.line)}`);
  const allLinesLength = lines.reduce((length, line) => length + line.length, 0);
  if (text.length + allLinesLength <= MESSAGE_MAX)
    return { items: due, text: text + lines.join("") };

  const items: Quiet[] = [];
  for (const [index, line] of lines.entries()) {
    const leftOut = due.length - 1 - index;
    const overflow = leftOut > 0 ? `\n${leftOut} more.` : "";
    const room = MESSAGE_MAX - text.length - overflow.length;
    if (line.length > room && index !== 0) {
      return { items, text: `${text}\n${leftOut + 1} more.` };
    }
    items.push(due[index]!);
    text += clip(line, room);
    if (line.length > room) return { items, text: text + overflow };
  }
  return { items, text };
}

const waitLimits = new Map<PieceWait["reason"], number>([
  ["our-piece", 8 * HOUR_MS],
  ["your-answer", DAY_MS],
  ["other-person", 14 * DAY_MS],
  ["usage-limit", DAY_MS],
  ["machine-slot", DAY_MS],
]);

export function waitRefusal(
  next: PieceWaits["waits"][number],
  firstSetAt: number,
  piece: { readonly part: string; readonly title: string },
): string | null {
  const limit = waitLimits.get(next.reason);
  if (limit === undefined) return "Only the person can park a piece.";
  const end = Date.parse(next.until);
  const latest = firstSetAt + limit;
  if (!Number.isFinite(end) || !Number.isFinite(latest))
    return "Give a valid end time for this wait.";
  if (end > latest) {
    return `This wait can last until ${deadlineText(latest)} at the latest, counted from the first wait since something was recorded.`;
  }
  if (next.reason === "our-piece") {
    const need = oneLine(next.need ?? "").toLowerCase();
    const generic = [
      "merge",
      "merged",
      "done",
      oneLine(piece.part).toLowerCase(),
      oneLine(piece.title).toLowerCase(),
    ];
    if (need.length < 12 || generic.includes(need.replace(/[.!?]+$/u, ""))) {
      return "Name what is missing from that piece, or build ahead on its own branch.";
    }
  }
  if (next.reason === "other-person") {
    const check = Date.parse(next.nextCheckAt ?? "");
    const setAt = Date.parse(next.setAt);
    if (
      !next.person?.trim() ||
      !Number.isFinite(setAt) ||
      !Number.isFinite(check) ||
      check < setAt ||
      check > setAt + DAY_MS
    ) {
      return "Name the person and set a next check within 24 hours.";
    }
  }
  return null;
}
