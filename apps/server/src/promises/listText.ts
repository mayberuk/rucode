import type {
  ChiefListParameters,
  ChiefListResult,
  ListLine,
  PromiseEntry,
} from "@t3tools/contracts/promises";
import { judge, READING_COUNTS_MS, type JudgeInput, type JudgedPiece } from "./judge.ts";
import {
  clean,
  factsOf,
  key,
  liveItems,
  matches,
  planItems,
  restingParts,
  shorten,
  stamp,
  type Group,
  type Item,
  type NowInput,
} from "./nowList.ts";
import { liveLink } from "./PromiseEntries.ts";

export interface ListInput extends NowInput, Partial<ChiefListParameters> {
  /** Set to name the running chats no request is linked to, each only until it is in here. */
  readonly unlinkedSaid?: ReadonlySet<string>;
}
export interface ListText extends ChiefListResult {
  /** The chats the last line named. */
  readonly unlinked?: ReadonlyArray<string>;
  readonly lines: ReadonlyArray<ListLine>;
  readonly coverage: string;
}
type Login = JudgeInput["logins"][number];
const loginLabel = (login: Login) => clean(login.kept.reading?.label || login.label);

export function coverageGaps(input: ListInput, visibleOnly = false): ListLine[] {
  return input.logins.flatMap((login) => {
    const { kept, environmentId } = login;
    const failures = new Map(Object.entries(kept.failedSince));
    const last = kept.receivedAt ?? kept.linkedSince;
    if (
      !failures.has("login") &&
      (!kept.reading ||
        !login.readable ||
        login.tooOld ||
        input.now - Date.parse(last) >= READING_COUNTS_MS)
    )
      failures.set("login", { at: last, why: "no recent reading" });
    const work = input.work.find((item) => item.environmentId === environmentId);
    if (work?.failedSince && !failures.has("login"))
      failures.set("coordinator", { at: work.failedSince, why: "no answer" });
    return [...failures]
      .filter(
        ([source, { at }]) =>
          !visibleOnly ||
          !kept.reading ||
          (source !== "coordinator" && !kept.failedSince[source]) ||
          input.now - Date.parse(at) >= READING_COUNTS_MS,
      )
      .map(([source, { at, why }]) => {
        const name = loginLabel(login) + (source === "login" ? "" : " " + clean(source));
        return {
          key: key(environmentId, source),
          text: shorten(name, 1900) + " since " + stamp(at, input.now),
          facts: factsOf([at, why]),
        };
      });
  });
}

export function coverageLine(input: ListInput): string {
  const read: string[] = [];
  const extra: string[] = [];
  for (const login of input.logins) {
    const { reading, receivedAt, failedSince } = login.kept;
    const label = loginLabel(login);
    if (!reading) {
      if (failedSince.login?.why) extra.push(label + ": " + clean(failedSince.login.why) + ".");
      continue;
    }
    read.push(stamp(reading.readAt, input.now) + " (" + label + ")");
    const skew = Date.parse(reading.readAt) - Date.parse(receivedAt ?? reading.readAt);
    if (Math.abs(skew) > 120000) {
      const seconds = Math.floor(Math.abs(skew) / 1000);
      extra.push(
        `${label} clock is ${Math.floor(seconds / 60)}m${seconds % 60 ? " " + (seconds % 60) + "s" : ""} ${skew > 0 ? "ahead" : "behind"}.`,
      );
    }
    const cut = Object.entries(reading.leftOut)
      .filter(([, n]) => n > 0)
      .map(([source, n]) => n + " " + source);
    if (cut.length) extra.push(label + " left out " + cut.join(", ") + ".");
  }
  const gaps = coverageGaps(input, true);
  return [
    read.length ? "Read " + read.join(" and ") + "." : "No reading yet.",
    ...(gaps.length ? ["Can't tell: " + gaps.map((g) => g.text).join(", ") + "."] : []),
    ...extra,
  ].join(" ");
}

function pieceRefs(pieces: ReadonlyArray<JudgedPiece>) {
  return pieces.length ? { refs: pieces.map((p) => ({ title: p.facts.title, ...p.piece })) } : {};
}

function entryDetail(entry: PromiseEntry) {
  return [
    entry.name,
    ...entry.messages.map((m) => m.text),
    ...entry.asks.map((a) => a.n + ". " + (a.remove ? "Remove: " : "") + a.text),
    ...entry.links.map(
      (l) =>
        l.environmentId + " " + l.kind + " " + l.id + (l.replacedBy ? " → " + l.replacedBy.id : ""),
    ),
    ...entry.decisions.flatMap((d) => [
      d.at +
        " " +
        d.what +
        " " +
        (d.piece?.part ?? d.ask ?? entry.name) +
        (d.until ? " until " + d.until : ""),
      ...d.messages.map((m) => m.text),
      ...(d.undone ? ["Undone " + d.undone.at, ...d.undone.messages.map((m) => m.text)] : []),
    ]),
  ].join("\n");
}

export function listText(input: ListInput, limits: { lines: number; bytes?: number }): ListText {
  const coverage = coverageLine(input);
  if (input.view === "entry") {
    const entry = input.entries.find((r) => r.entry.id === input.entryId)?.entry;
    const links = entry?.links.map((l) => liveLink(l, entry.links)) ?? [];
    return {
      ...pieceRefs(judge(input, input.now).pieces.filter((p) => links.some((l) => matches(l, p)))),
      text: entry ? entryDetail(entry) : "That promise is missing.",
      coverage,
      lines: [],
      leftOut: 0,
      ...(entry ? { entry } : {}),
    };
  }
  if (input.view === "initiative") {
    const work = judge(input, input.now).pieces.filter(
      (p) =>
        p.piece.initiative === input.initiative &&
        (!input.environmentId || input.environmentId === p.piece.environmentId),
    );
    const text = work
      .flatMap((p) => [
        p.line,
        ...(p.facts.agreed
          ? [
              p.facts.agreed.at + " · " + (p.facts.agreed.by ?? "approved"),
              p.facts.agreed.text ?? "",
            ]
          : []),
      ])
      .join("\n");
    return {
      ...pieceRefs(work),
      text: (text || "That initiative is missing.") + "\n" + coverage,
      coverage,
      lines: [],
      leftOut: 0,
    };
  }
  return groupedText(input, limits, coverage);
}

const HEADINGS: Record<Group, string> = {
  you: "Waits for you",
  running: "Running now",
  finished: "Finished",
  stuck: "Not moving, and who has to act",
  held: "On hold on purpose",
  plans: "Unfinished plans, newest first",
};
const FINISHED_MAX = 5;
const LATEST = 3;

/** Work that waits for someone keeps its place. Finished work is cut first, then running work. */
function choose(items: ReadonlyArray<Item>, max: number): ReadonlySet<Item> {
  const of = (group: Group) => items.filter((item) => item.group === group);
  const shown = new Set([...of("you"), ...of("stuck")]);
  for (const [group, most] of [
    [of("running"), Infinity],
    [of("finished"), FINISHED_MAX],
  ] as const)
    for (const item of group.slice(0, Math.min(most, Math.max(0, max - shown.size))))
      shown.add(item);
  return shown;
}

function groupedText(
  input: ListInput,
  limits: { lines: number; bytes?: number },
  coverage: string,
): ListText {
  const { pieces } = judge(input, input.now);
  const live = liveItems(input, pieces);
  const all = input.view === "all";
  const items = all ? [...live, ...planItems(input, pieces)] : live;
  const start = all ? ((input.page ?? 1) - 1) * limits.lines : 0;
  const footer = [coverage, all ? "" : restingParts(pieces)].filter(Boolean).join(" ");

  const render = (shown: ReadonlySet<Item>): ListText => {
    const lines = items.filter((item) => shown.has(item));
    const groups = [...Map.groupBy(items, ({ group }) => group)].flatMap(([group, members]) => {
      const present = lines.filter((line) => line.group === group);
      const hidden = members.length - present.length;
      if (all && !present.length) return [];
      if (group === "held" && !all) {
        const soon = members.filter(({ endsSoon }) => endsSoon).map(({ name }) => name);
        return [
          `**${HEADINGS.held}: ${members.length}**\n` +
            (soon.length ? "Ending within 24 hours: " + soon.join("; ") + ". " : "") +
            "`all` gives the reasons.",
        ];
      }
      const since =
        group === "finished" && !members.some(({ older }) => older)
          ? " since " + stamp(input.since, input.now)
          : "";
      if (group === "finished" && !all && !present.length) {
        const latest = members.slice(0, LATEST).map(({ name }) => name);
        return [
          `**${HEADINGS.finished}${since}: ${members.length}**\n` +
            (members.length > LATEST ? "Latest: " : "") +
            latest.join("; ") +
            ". `all` lists them.",
        ];
      }
      const more = hidden && !all ? ` (${hidden} more not shown)` : "";
      return [
        [
          `**${HEADINGS[group]}${since}${more}**`,
          ...present.map((line) => lines.indexOf(line) + 1 + ". " + line.text),
        ].join("\n"),
      ];
    });
    const leftOut = items.filter(({ group }) => all || group !== "held").length - lines.length;
    const last = all && leftOut ? footer + " " + leftOut + " more on other pages." : footer;
    const said = input.view === "now" ? input.unlinkedSaid : undefined;
    const unlinked = said
      ? lines.flatMap(({ group, key, ref }, n) =>
          group === "running" && ref.entryId === undefined && !said.has(key)
            ? [{ key, line: n + 1 }]
            : [],
        )
      : [];
    const text = [
      ...(groups.length ? groups : ["Nothing is running or waiting."]),
      last,
      ...(unlinked.length
        ? [`Not linked to an open request: ${unlinked.map(({ line }) => line).join(", ")}.`]
        : []),
    ].join("\n\n");
    const refs = lines.flatMap(({ ref }, n) =>
      Object.keys(ref).length ? [{ line: n + 1, ...ref }] : [],
    );
    return {
      text,
      leftOut,
      ...(unlinked.length ? { unlinked: unlinked.map(({ key }) => key) } : {}),
      lines: lines.map(({ key, text, facts, waitsForYou }) => ({
        key,
        text,
        facts,
        ...(waitsForYou ? { waitsForYou } : {}),
      })),
      coverage: last,
      ...(refs.length ? { refs } : {}),
    };
  };
  if (all) return render(new Set(items.slice(start, start + limits.lines)));

  const fits = ({ text }: ListText) => Buffer.byteLength(text) <= (limits.bytes ?? Infinity);
  let shown = choose(items, limits.lines);
  let result = render(shown);
  while (!fits(result) && shown.size > 0) {
    const fewer = choose(items, shown.size - 1);
    // Only the byte limit of a turn may cut waiting work, and only once nothing else is left.
    shown = fewer.size < shown.size ? fewer : new Set([...shown].slice(0, -1));
    result = render(shown);
  }
  return result;
}
