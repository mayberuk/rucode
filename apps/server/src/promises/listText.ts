import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import type {
  ChiefListParameters,
  ChiefListRef,
  ChiefListResult,
  ListLine,
  LoginReading,
  PromiseEntry,
  PromiseLink,
} from "@t3tools/contracts";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { judge, READING_COUNTS_MS, type JudgeInput, type JudgedPiece } from "./judge.ts";
import { isReleaseRepository } from "./marks.ts";
import { liveLink } from "./PromiseEntries.ts";

export interface ListInput extends JudgeInput, Partial<ChiefListParameters> {
  readonly now: number;
}
export interface ListText extends ChiefListResult {
  readonly lines: ReadonlyArray<ListLine>;
  readonly coverage: string;
}
type Login = JudgeInput["logins"][number];
const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const stamp = (at: string, now: number) =>
  (date.format(Date.parse(at)) === date.format(now) ? "" : date.format(Date.parse(at)) + " ") +
  clock.format(Date.parse(at));
const clean = (text: string) => text.replace(/\s+/gu, " ").trim();
const clip = (value: string, size: number) =>
  value.length <= size
    ? value
    : value.slice(0, Math.max(0, size - 1)).replace(/[\uD800-\uDBFF]$/u, "") + "…";
const key = (...ids: ReadonlyArray<unknown>) => JSON.stringify(ids);
const factsOf = (value: unknown) => {
  const json = JSON.stringify(value);
  return json.length <= 16_000 ? json : fileContentRevision(json);
};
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
    return [...failures]
      .filter(
        ([source, { at }]) =>
          !visibleOnly ||
          !kept.reading ||
          !kept.failedSince[source] ||
          input.now - Date.parse(at) >= READING_COUNTS_MS,
      )
      .map(([source, { at, why }]) => {
        const name = loginLabel(login) + (source === "login" ? "" : " " + clean(source));
        return {
          key: key(environmentId, source),
          text: clip(name + " since " + stamp(at, input.now), 2000),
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

interface Chat {
  readonly key: string;
  readonly login: Login;
  readonly threadId: string | null;
  readonly title: string;
  readonly chat?: LoginReading["chats"][number];
  readonly ready?: LoginReading["ready"][number];
  readonly question?: { text: string; askedAt: string; callId?: string };
}
function chats(login: Login): Chat[] {
  const reading = login.kept.reading;
  if (!reading) return [];
  const threads = new Map<string, Chat>();
  for (const chat of reading.chats) {
    threads.set(chat.threadId, {
      login,
      threadId: chat.threadId,
      key: key(login.environmentId, "thread", chat.threadId),
      title: chat.title,
      chat,
      ...(chat.asks ? { question: chat.asks } : {}),
    });
  }
  for (const ready of reading.ready) {
    threads.set(ready.threadId, {
      login,
      threadId: ready.threadId,
      key: key(login.environmentId, "thread", ready.threadId),
      title: ready.name,
      ...threads.get(ready.threadId),
      ready,
    });
  }
  const calls: Chat[] = [];
  for (const call of reading.calls) {
    const thread = call.threadId ? threads.get(call.threadId) : undefined;
    const question = { text: call.question, askedAt: call.askedAt, callId: call.id };
    if (thread && !thread.question) threads.set(call.threadId!, { ...thread, question });
    else
      calls.push({
        login,
        threadId: call.threadId,
        key: key(login.environmentId, "call", call.id),
        title: call.title,
        question,
      });
  }
  return [...threads.values(), ...calls];
}
function matches(link: PromiseLink, p: JudgedPiece) {
  return (
    link.environmentId === p.piece.environmentId &&
    ((link.kind === "initiative" && link.id === p.piece.initiative) ||
      (link.kind === "piece" && link.id === p.piece.initiative + "/" + p.piece.part) ||
      (link.kind === "pull-request" && link.id === p.facts.request?.url))
  );
}
const rank = (p: JudgedPiece) =>
  p.lastKnownState === "quiet"
    ? 0
    : p.lastKnownState === "moving"
      ? 3
      : p.lastKnownState === "finished" && p.facts.marks.released.state === "yes"
        ? 4
        : 5;
const age = (p: JudgedPiece) => p.quietSince ?? Infinity;

function pieceText(p: JudgedPiece, name: string, now: number) {
  const { initiative, facts } = p;
  const title = clean(initiative.title + ', "' + facts.title + '": ');
  let detail = p.line.slice(title.length).trim();
  if (p.dependencies.length === 1) {
    const dep = initiative.pieces.find((d) => d.part === p.dependencies[0]!.part);
    if (dep)
      detail = detail.replace(
        "It waits on " + dep.title + ".",
        () => 'It waits on "' + clip(clean(dep.title), 36) + '".',
      );
  }
  const request = facts.request;
  if (request) {
    const asOf =
      now - Date.parse(request.syncedAt) > 1800000 ? " as of " + stamp(request.syncedAt, now) : "";
    detail += " Checks: " + request.checks + asOf + ".";
  }
  const gap = detail.match(/Can't tell since [^.]+\./u)?.[0];
  const prefix = clip(clean(name), 36) + ', "' + clip(clean(facts.title), 28) + '": ';
  const text = prefix + detail;
  if (gap && text.length > 155) return clip(text.replace(gap, ""), 154 - gap.length) + " " + gap;
  return text;
}

function pieceFacts(p: JudgedPiece) {
  const { request, marks, finished, repoFound, agreed } = p.facts;
  return [
    p.piece,
    p.lastKnownState,
    p.initiative.paused,
    repoFound,
    agreed?.outOfDate,
    finished?.reason,
    marks,
    p.wait,
    p.decision?.id,
    p.dependencies,
    request && [request.url, request.state, request.checks, request.head],
    ...(p.cantTellSince ? [p.cantTellSince] : []),
  ];
}

function resultLines(input: ListInput) {
  const { pieces } = judge(input, input.now);
  const all = input.view === "all";
  const byInitiative = Map.groupBy(pieces, (p) => p.initiative);
  const old = new Set<string>();
  const rows: Array<{ line: ListLine; rank: number; age: number }> = [];
  const refs = new Map<ListLine, ChiefListRef>();
  const linked = new Set<JudgedPiece>();
  const linkedInitiatives = new Set<string>();
  const conversations = input.logins.flatMap(chats);
  const used = new Set<Chat>();
  function group(
    id: string,
    name: string,
    work: JudgedPiece[],
    threads: Chat[],
    entry?: PromiseEntry,
    home?: Pick<ChiefListRef, "environmentId" | "initiative">,
  ) {
    const sorted = work.toSorted((a, b) => rank(a) - rank(b) || age(a) - age(b));
    const p = sorted[0];
    const ready = threads.find((t) => t.ready);
    const chat = threads.find((t) => t.chat?.working) ?? threads.find((t) => t.chat);
    const questions = threads.filter((t) => t.question);
    const decisions = entry?.decisions.filter((d) => !d.undone) ?? [];
    const works = decisions.some((d) => d.what === "works");
    const evidence = factsOf([
      work.map(pieceFacts),
      decisions.map((d) => [d.id, d.what, d.until]),
      threads.map((t) => [t.key, t.chat?.working, t.question, t.ready?.places, t.ready?.doneAt]),
    ]);
    const threadFailure = threads
      .flatMap((t) => {
        const sources = t.question?.callId
          ? ["login", "calls"]
          : t.ready && !t.question
            ? ["login", "ready"]
            : ["login", "chats"];
        return sources.flatMap((source) => {
          const failure = t.login.kept.failedSince[source];
          return failure && input.now - Date.parse(failure.at) >= READING_COUNTS_MS
            ? [failure.at]
            : [];
        });
      })
      .sort()[0];
    const workFailure = work.flatMap((p) => p.cantTellSince ?? []).sort()[0];
    const add = (
      key: string,
      text: string,
      priority: number,
      facts = evidence,
      piece?: JudgedPiece,
    ) => {
      const failed = piece?.cantTellSince ? undefined : (threadFailure ?? workFailure);
      const gap =
        failed && priority >= 2 ? " Can't tell since " + stamp(failed, input.now) + "." : "";
      const line = { key, text: clip(clean(text), 155 - gap.length) + gap, facts };
      rows.push({ line, rank: priority, age: piece && priority === 0 ? age(piece) : Infinity });
      const about = { ...(entry ? { entryId: entry.id } : home), ...piece?.piece };
      if (Object.keys(about).length) refs.set(line, about);
    };
    // A key follows what its line names, never how many lines the group has.
    const pieceLineKey = ({ piece: { environmentId, initiative, part } }: JudgedPiece) =>
      key(id, environmentId, initiative, part);
    const addPiece = (item: JudgedPiece) =>
      add(pieceLineKey(item), pieceText(item, name, input.now), rank(item), evidence, item);
    const urgent = sorted.filter((p) => rank(p) === 0);
    urgent.forEach(addPiece);
    for (const t of questions) {
      const question = t.question!;
      const title = t.threadId ? ' (chat "' + clip(clean(t.title), 24) + '")' : "";
      const start = clip(clean(name), 36) + ': waits for you. "';
      const end = '"' + title + ", asked " + stamp(question.askedAt, input.now) + ".";
      add(
        // A conversation in no promise is its own group, which already has its key.
        t.key === id ? id : key(id, t.key),
        start + clip(clean(question.text), 155 - start.length - end.length) + end,
        2,
      );
    }
    if (urgent.length || questions.length) return;
    if (p && rank(p) === 3) {
      addPiece(p);
      return;
    }
    const prefix = clip(clean(name), 48) + ": ";
    const shownKey = p ? pieceLineKey(p) : id;
    if (chat?.chat?.working) {
      add(shownKey, prefix + "working.", 3);
      return;
    }
    const release = p?.facts.marks.released;
    const version =
      p?.facts.finished?.reason === "merged" &&
      isReleaseRepository(p.facts.repo) &&
      release?.state === "yes"
        ? release.detail
        : undefined;
    if (ready?.ready || version) {
      const places = version
        ? input.logins.map((login) => {
            const installed = login.kept.reading?.version;
            const ok =
              installed && parseSemver(installed) && parseSemver(version)
                ? compareSemverVersions(installed, version) >= 0
                : null;
            return { place: loginLabel(login), ok };
          })
        : ready!.ready!.places;
      const names = (ok: boolean | null) =>
        places
          .filter((place) => place.ok === ok)
          .map((p) => p.place)
          .join(" and ");
      const yes = names(true),
        no = names(false),
        unknown = names(null);
      const installed =
        [
          yes && "installed on " + yes,
          no && "not on " + no,
          unknown && "installed: can't tell on " + unknown,
        ]
          .filter(Boolean)
          .join(", ") || "ready to try";
      const lost = ready?.login.kept.reading?.readyLostBefore;
      const tried =
        works || ready?.ready?.doneAt
          ? true
          : lost && ready?.ready && Date.parse(lost) > Date.parse(ready.ready.reportedAt)
            ? null
            : false;
      const outcome =
        tried === null
          ? "Can't tell if you tried it."
          : tried
            ? "You have tried it."
            : "You have not tried it.";
      add(
        shownKey,
        prefix + installed + ". " + outcome,
        4,
        factsOf([evidence, places.map((p) => p.ok), tried]),
      );
    } else if (p) addPiece(p);
    else if (chat?.chat) add(id, prefix + "last active " + stamp(chat.chat.at, input.now) + ".", 5);
    else add(id, prefix + (works ? "tried." : "no work recorded."), 5);
  }
  for (const { entry, open } of input.entries) {
    const links = entry.links.map((l) => liveLink(l, entry.links));
    for (const link of links)
      if (link.kind === "initiative")
        linkedInitiatives.add(key(link.environmentId, link.kind, link.id));
    const work = pieces.filter((p) => links.some((l) => matches(l, p)));
    const threads = conversations.filter((c) =>
      links.some(
        (l) =>
          l.kind === "thread" && l.id === c.threadId && l.environmentId === c.login.environmentId,
      ),
    );
    const shown = open || all;
    // A closed promise must not take warned (quiet) work or a question out of the list.
    for (const p of work) if (shown || p.old || p.lastKnownState !== "quiet") linked.add(p);
    for (const c of threads) if (shown || !c.question) used.add(c);
    if (shown) group(key("entry", entry.id), entry.name, work, threads, entry);
  }
  for (const login of input.logins) {
    for (const initiative of login.kept.reading?.initiatives ?? []) {
      const id = key(login.environmentId, "initiative", initiative.slug);
      const work = (byInitiative.get(initiative) ?? []).filter((p) => !linked.has(p));
      if (!work.length && (initiative.pieces.length || linkedInitiatives.has(id))) continue;
      if (!all && work[0]?.old) {
        old.add(id);
        continue;
      }
      const { environmentId } = login;
      group(id, initiative.title, work, [], undefined, {
        environmentId,
        initiative: initiative.slug,
      });
    }
  }
  for (const c of conversations) if (!used.has(c)) group(c.key, c.ready?.name ?? c.title, [], [c]);
  return {
    lines: rows.sort((a, b) => a.rank - b.rank || a.age - b.age).map((r) => r.line),
    old: old.size,
    refs,
  };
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
  const { lines: sorted, old, refs: about } = resultLines(input);
  const start = ((input.page ?? 1) - 1) * limits.lines;
  const lines = sorted.slice(start, start + limits.lines);
  const bytes = limits.bytes ?? Infinity;
  while (true) {
    const leftOut = sorted.length - lines.length;
    const counts = [leftOut && leftOut + " more", old && old + " old"].filter(Boolean).join(", ");
    const footer = coverage + (counts ? " " + counts + "." : "");
    // Without the empty line, markdown reads the footer as part of the last item.
    const numbered = lines.map((l, n) => n + 1 + ". " + l.text).join("\n");
    const text = numbered ? numbered + "\n\n" + footer : footer;
    if (Buffer.byteLength(text) <= bytes) {
      const refs = lines.flatMap((l, n) => {
        const ref = about.get(l);
        return ref ? [{ line: n + 1, ...ref }] : [];
      });
      return { text, leftOut, lines, coverage: footer, ...(refs.length ? { refs } : {}) };
    }
    if (!lines.length) {
      let short = counts ? counts + "." : "";
      for (const c of coverage) {
        if (Buffer.byteLength(short + c) > bytes) break;
        short += c;
      }
      return { text: short, leftOut, lines, coverage: short };
    }
    lines.pop();
  }
}
