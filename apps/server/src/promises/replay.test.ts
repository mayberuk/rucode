import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LoginReading, PieceWaits } from "@t3tools/contracts/promises";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import fixture from "./fixtures/waiting-on-our-own-piece.json" with { type: "json" };
import { ledgerRows, type FeedRow } from "./readers.ts";
import { listText } from "./listText.ts";
import { readReplay, replay, type ReplayStep } from "./replay.ts";

const { initiative, run, firstDeskRun } = fixture;
const desk = "canvas-review-desk";
const approval = "2026-12-26T16:48:18Z";
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const range = {
  from: Date.parse("2026-12-26T15:44:00Z"),
  to: Date.parse("2026-12-27T23:47:00Z"),
  repositories: ["studio"],
};

function history() {
  const steps: ReplayStep[] = [];
  let ledger = "";
  let parts = fixture.parts;
  for (const { at, events, status } of fixture.history) {
    for (const row of events) {
      const extra =
        row.type === "split" ? { parts } : row.type === "initiative-created" ? initiative : {};
      ledger += JSON.stringify({ ...row, ...extra, at }) + "\n";
    }
    const updates = new Map(Object.entries(status ?? {}));
    parts = parts.map((part) => ({ ...part, status: updates.get(part.id) ?? part.status }));
    steps.push({ at, states: [{ initiative, parts, ledger: ledgerRows(ledger)! }] });
  }
  function record(at: string, part: string, event: string) {
    const row: FeedRow = {
      at,
      event,
      what: event === "heartbeat" ? "run working" : "run started",
      part,
      initiative: initiative.slug,
      run: part,
      passedGate: null,
      folder: null,
    };
    steps.push({ at, rows: [row] });
  }
  const first = Date.parse(run.from);
  for (let time = first; time <= Date.parse(run.through); time += run.everyMinutes * 60_000)
    record(iso(time), run.part, time === first ? "run-opened" : "heartbeat");
  record(firstDeskRun.at, firstDeskRun.part, "run-opened");
  return steps;
}

const setAt = "2026-12-26T16:40:00Z";
const wait: PieceWaits = {
  initiative: initiative.slug,
  part: desk,
  firstSetAt: setAt,
  waits: [
    {
      setAt,
      setBy: ThreadId.make("mcp:launch:" + "f".repeat(64)),
      reason: "our-piece",
      need: "The layout's column widths",
      until: "2026-12-26T23:00:00Z",
    },
  ],
};

const expected = (at: string, nth: 1 | 2) => {
  const recorded = day.format(Date.parse(approval));
  const line =
    'Canvas kit, "Desk": approved, nothing recorded since ' +
    (recorded === day.format(Date.parse(at)) ? "" : recorded + " at ") +
    clock.format(Date.parse(approval)) +
    ". It waits on Layout.";
  return {
    at,
    parts: [[desk, nth]],
    text:
      "From the list of promises, as of " +
      clock.format(Date.parse(at)) +
      ".\n- " +
      (nth === 2 ? "still " : "") +
      line,
  };
};

function warnings(steps: ReplayStep[]) {
  return replay(steps, range).map(({ at, items, text }) => ({
    at,
    text,
    parts: items.map(({ piece, nth }) => [piece?.part, nth]),
  }));
}

it("tells Chief only about Desk at 18:48:18 and 20:48:18 UTC on Dec 26", () => {
  expect(warnings(history().reverse())).toEqual([
    expected("2026-12-26T18:48:18.000Z", 1),
    expected("2026-12-26T20:48:18.000Z", 2),
  ]);
});

it("a wait set before approval holds Desk until 23:00:00 and no longer", () => {
  expect(warnings([...history(), { at: setAt, waits: [wait] }])).toEqual([
    expected("2026-12-26T23:00:00.000Z", 1),
    expected("2026-12-27T01:00:00.000Z", 2),
  ]);
});

it("the facts passed to the rule at each moment contain no later one", () => {
  const readings = new Map<string, LoginReading>();
  const syncedAt = "2026-12-27T23:40:00Z";
  const request = {
    url: "https://example.org/studio/pull/12",
    repository: "studio",
    number: 12,
    state: "open",
    checks: "pending",
    head: null,
    headBranch: desk,
    linkedAt: syncedAt,
    syncedAt,
    pushedAt: null,
    mergedAt: null,
  };
  const commitAt = "2026-12-27T23:42:00Z";
  replay(
    [
      ...history().map((step) => ({ ...step, at: "2026-12-26T15:44:00Z" })),
      {
        at: "2026-12-26T15:44:00Z",
        requests: [request],
        waits: [wait],
        commits: [
          {
            repository: "studio",
            part: desk,
            commit: "a".repeat(40),
            at: commitAt,
            mergedAt: "2026-12-27T23:44:00Z",
          },
        ],
      },
    ],
    {
      ...range,
      observe: (reading) => {
        const now = Date.parse(reading.readAt);
        readings.set(reading.readAt, reading);
        for (const current of reading.initiatives) {
          const times = [
            current.lastEventAt,
            ...current.pieces.flatMap((p) => [
              p.agreed?.at,
              p.startedAt,
              p.ranAt,
              p.recorded?.at,
              p.finished?.at,
              p.request?.syncedAt,
              p.marks.built.at,
              p.marks.merged.at,
            ]),
            ...reading.waits.flatMap((w) => w.waits.map((entry) => entry.setAt)),
          ];
          for (const time of times)
            if (time && Date.parse(time) > now) throw new Error(time + " at " + reading.readAt);
        }
      },
    },
  );
  for (let now = range.from; now <= range.to; now += 60_000)
    expect(readings.has(iso(now))).toBe(true);
  const at = (time: string) => readings.get("2026-12-" + time + ".000Z")!;
  const pieceAt = (time: string, part = desk) =>
    at(time).initiatives[0]!.pieces.find((p) => p.part === part)!;
  expect(at("26T15:44:00").initiatives).toEqual([]);
  expect(
    at("26T15:45:00").initiatives[0]!.pieces.map((p) => [p.part, p.stage, p.dependsOn]),
  ).toEqual([
    ["shared-canvas-layout", 1, []],
    [desk, 2, ["shared-canvas-layout"]],
    ["canvas-browser-extension", 3, [desk]],
    ["canvas-export-tools", 4, ["canvas-browser-extension"]],
  ]);
  expect(pieceAt("26T16:28:00").planned).toBe(false);
  expect(pieceAt("26T16:29:00").planned).toBe(true);
  expect(at("26T16:39:00").waits).toEqual([]);
  expect(at("26T16:40:00").waits).toEqual([wait]);
  expect(pieceAt("26T16:48:00").agreed).toBeNull();
  expect(pieceAt("26T16:49:00").agreed?.at).toBe(approval);
  expect(pieceAt("26T16:55:00", run.part).startedAt).toBe("2026-12-26T16:55:00.000Z");
  expect(pieceAt("26T20:45:00", run.part).ranAt).toBe("2026-12-26T20:45:00Z");
  expect(pieceAt("27T23:26:00", run.part).recorded?.at).toBe("2026-12-27T23:25:00.000Z");
  expect(pieceAt("27T23:27:00", run.part).ranAt).toBe("2026-12-27T23:26:18Z");
  expect(pieceAt("27T23:39:00").request).toBeNull();
  expect(pieceAt("27T23:40:00").recorded).toEqual({ at: syncedAt, what: "request opened" });
  expect(pieceAt("27T23:42:00").recorded).toEqual({ at: commitAt, what: "commit on its branch" });
  expect(pieceAt("27T23:43:00").finished).toBeNull();
  expect(pieceAt("27T23:44:00").finished).toEqual({
    at: "2026-12-27T23:44:00Z",
    by: "branch",
    reason: "merged",
  });
  expect(pieceAt("27T23:46:00").startedAt).toBeNull();
  expect(pieceAt("27T23:47:00").finished).toBeNull();
  expect(pieceAt("27T23:47:00").startedAt).toBe("2026-12-27T23:46:56Z");
});

it.live.each([
  "empty ledger",
  "damaged ledger",
  "missing feed",
  "damaged feed",
  "missing repository",
  "unreadable dispatch state",
] as const)("%s leaves the open question and the due Desk warning in place", (fault) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const folder = path.join(root, "initiatives");
    const source = path.join(folder, initiative.slug);
    yield* fs.makeDirectory(source, { recursive: true });
    const parts = fixture.parts.slice(0, 2);
    if (fault === "missing repository") parts.push({ ...fixture.parts[2]!, repo: "absent" });
    const rows = [
      { type: "initiative-created", ...initiative, at: approval },
      { type: "split", parts, at: approval },
      { type: "nod", stage: 2, batch: "Go", at: approval },
    ];
    const badTime = "2026-12-26T17:12:05.000Z";
    const later =
      fault === "unreadable dispatch state"
        ? JSON.stringify({ type: "discovery", at: badTime }) + "\n"
        : "";
    yield* fs.writeFileString(
      path.join(source, "ledger.jsonl"),
      rows.map((r) => JSON.stringify(r) + "\n").join("") + later,
    );
    const answer = JSON.stringify({ initiative, parts, waves: [], closed: false });
    yield* fs.writeFileString(
      path.join(root, "dp"),
      [
        "#!/bin/sh",
        "set -eu",
        'test "$*" = "initiative show canvas-kit --json"',
        'ledger="$DISPATCH_INITIATIVES_ROOT/canvas-kit/ledger.jsonl"',
        'test -f "$ledger"',
        'if grep -q discovery "$ledger"; then exit 7; fi',
        "echo '" + answer + "'",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    const runner = yield* ProcessRunner.ProcessRunner;
    const git = yield* runner.run({ command: "git", args: ["init", "-q", root] });
    expect(git.code, git.stderr).toBe(0);
    const feed = path.join(folder, "runs.jsonl");
    if (fault !== "missing feed")
      yield* fs.writeFileString(feed, fault === "damaged feed" ? "broken\n" : "");
    const broken = path.join(folder, "unrelated-work");
    yield* fs.makeDirectory(broken);
    if (fault.endsWith("ledger"))
      yield* fs.writeFileString(
        path.join(broken, "ledger.jsonl"),
        fault === "empty ledger" ? "" : "broken\n",
      );
    const { steps, gaps, repositories } = yield* readReplay({
      initiatives: folder,
      feed,
      repo: ["studio=" + root, "absent=" + path.join(root, "absent")],
      ...range,
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        PATH: root + ":" + (yield* HostProcess.Environment).PATH,
      }),
    );
    const failed = fault.endsWith("ledger")
      ? "initiative:unrelated-work"
      : fault === "missing repository"
        ? "branches:absent"
        : "feed";
    expect(gaps).toEqual([
      fault === "unreadable dispatch state"
        ? "initiative:canvas-kit: can't tell since " + badTime
        : failed + ": can't tell since 2026-12-26T15:44:00.000Z",
    ]);
    const threadId = ThreadId.make("mcp:launch:" + "d".repeat(64));
    const due = "2026-12-26T18:48:18.000Z";
    const shown: string[][] = [];
    const messages = replay(steps, {
      ...range,
      repositories,
      to: Date.parse(due),
      observe: (reading) => {
        if (reading.readAt !== due) return;
        const { environmentId, label } = reading;
        const chats = [
          {
            threadId,
            title: "Export",
            working: false,
            at: approval,
            asks: { text: "Which format?", askedAt: approval },
          },
        ];
        const kept = {
          reading: { ...reading, chats },
          linkedSince: approval,
          receivedAt: due,
          requests: {},
          failedSince: {},
        };
        const login = { environmentId, label, kept, linked: true, readable: true, tooOld: false };
        const { lines } = listText(
          {
            logins: [login],
            entries: [],
            told: new Map(),
            now: Date.parse(due),
            work: [],
            cards: [],
            since: 0,
          },
          { lines: 15 },
        );
        shown.push(lines.map((l) => l.text));
        expect(lines[0]?.key).toBe(JSON.stringify([environmentId, threadId]));
      },
    });
    const time = clock.format(Date.parse(approval));
    expect(shown).toEqual([['Export: asks "Which format?" Asked ' + time + "."]]);
    expect(messages.map(({ at, text }) => [at, text])).toEqual([[due, expected(due, 1).text]]);
  }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.live(
  "the program asks dispatch about each ledger prefix and replays branch and named merge history read-only",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const root = yield* fs.makeTempDirectoryScoped();
      const source = path.join(root, "source", initiative.slug);
      const repo = path.join(root, "studio");
      yield* fs.makeDirectory(source, { recursive: true });
      const parts = ["canvas-review-desk", "canvas-print-tools", "canvas-feed-worker"].map(
        (id) => ({
          id,
          title: id,
          wave: 1,
          repo: "studio",
          status: "planned",
          zone: [],
        }),
      );
      const start = "2026-12-26T15:44:44Z";
      const ledger = [
        { type: "initiative-created", ...initiative, at: start },
        { type: "split", parts, at: start },
        { type: "nod", stage: 1, batch: "Go", at: approval },
      ]
        .map((row) => JSON.stringify(row) + "\n")
        .join("");
      const file = path.join(source, "ledger.jsonl");
      yield* fs.writeFileString(file, ledger);
      const feed = path.join(root, "source", "runs.jsonl");
      const row =
        JSON.stringify({
          ts: "2026-12-26T18:15:00Z",
          event: "run-opened",
          initiative: initiative.slug,
          part: "canvas-feed-worker",
        }) + "\n";
      yield* fs.writeFileString(feed, row);
      yield* fs.writeFileString(
        path.join(root, "answer"),
        JSON.stringify({ initiative, parts, waves: [], closed: false }),
      );
      yield* fs.writeFileString(
        path.join(root, "dp"),
        [
          "#!/bin/sh",
          "set -eu",
          'test "$*" = "initiative show canvas-kit --json"',
          'dir="$DISPATCH_INITIATIVES_ROOT/canvas-kit"',
          'test -d "$dir/.git"',
          'echo "$dir" >> "$CASE/paths"',
          'cat "$dir/ledger.jsonl" >> "$CASE/prefixes"',
          'cat "$CASE/answer"',
        ].join("\n") + "\n",
        { mode: 0o755 },
      );
      const git = Effect.fnUntraced(function* (args: string[], stdin?: string) {
        const result = yield* runner.run({ command: "git", args, cwd: root, stdin });
        expect(result.code, result.stderr).toBe(0);
        return result.stdout;
      });
      yield* git(["init", "-q", "-b", "main", repo]);
      const revision = (branch: string, id: number, time: string, subject: string, parents = "") =>
        `commit refs/heads/${branch}\nmark :${id}\ncommitter Test <test@example.org> ${Date.parse("2026-12-26T" + time + "Z") / 1000} +0000\ndata ${subject.length}\n${subject}\n${parents}\n`;
      yield* git(
        ["-C", repo, "fast-import", "--quiet"],
        revision("main", 1, "15:00:00", "base") +
          revision(desk, 2, "17:10:09", "desk", "from :1\n") +
          revision("retired", 3, "18:05:00", "print", "from :1\n") +
          revision(
            "main",
            4,
            "18:30:00",
            "Merge branch 'canvas-print-tools'",
            "from :1\nmerge :3\n",
          ) +
          revision(desk, 5, "21:00:00", "later", "from :2\n") +
          revision(desk, 6, "22:15:00", "evening", "from :5\n") +
          "done\n",
      );
      const refs = yield* git(["-C", repo, "show-ref"]);
      const result = yield* runner.run({
        command: yield* HostProcess.ExecutablePath,
        args: [
          path.join(import.meta.dirname, "replay.ts"),
          "--initiatives",
          path.dirname(source),
          "--feed",
          feed,
          "--repo",
          "studio=" + repo,
          "--from",
          "2026-12-26T15:00:00Z",
          "--to",
          "2026-12-27T00:00:00Z",
        ],
        env: { CASE: root, PATH: root + ":" + (yield* HostProcess.Environment).PATH, TZ: "UTC" },
        cwd: root,
      });
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout.trim().split("\n")).toEqual([
        "2026-12-26: 3 messages",
        "2026-12-26T19:10:09.000Z From the list of promises, as of 19:10.",
        '- Canvas kit, "canvas-review-desk": approved, nothing recorded since 17:10.',
        "2026-12-26T21:10:09.000Z From the list of promises, as of 21:10.",
        '- Canvas kit, "canvas-feed-worker": approved, nothing recorded since 18:15.',
        "2026-12-26T23:10:09.000Z From the list of promises, as of 23:10.",
        '- still Canvas kit, "canvas-feed-worker": approved, nothing recorded since 18:15.',
        "2026-12-27: 0 messages",
      ]);
      const paths = (yield* fs.readFileString(path.join(root, "paths"))).trim().split("\n");
      expect(paths).toHaveLength(2);
      expect(new Set(paths).size).toBe(2);
      expect(paths).not.toContain(source);
      expect(yield* fs.readFileString(path.join(root, "prefixes"))).toBe(
        ledger.split("\n").slice(0, 2).join("\n") + "\n" + ledger,
      );
      expect(yield* fs.readFileString(file)).toBe(ledger);
      expect(yield* fs.readDirectory(source)).toEqual(["ledger.jsonl"]);
      expect(yield* fs.readFileString(feed)).toBe(row);
      expect(yield* git(["-C", repo, "show-ref"])).toBe(refs);
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
