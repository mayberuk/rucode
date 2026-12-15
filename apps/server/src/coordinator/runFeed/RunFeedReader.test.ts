import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { readRunFeedSince, resolveRunFeedPath, type RunFeedRead } from "./RunFeedReader.ts";

const TS = "2026-12-12T12:00:00Z";

const settled = (phase: string, seq?: number, extra: object = {}) => ({
  ts: TS,
  event: "phase-settled",
  run: "r-20261212T120000Z-abc123",
  dir: "/repo/wt",
  part: "core",
  wave: 1,
  pid: 4242,
  phase,
  passed: true,
  disposition: "settled",
  ...(seq === undefined ? {} : { seq }),
  schema: "dp-run/1",
  ...extra,
});

const lines = (rows: ReadonlyArray<object>) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const seqs = (...numbers: ReadonlyArray<number>) => numbers.map((seq) => settled(`p${seq}`, seq));
const phases = (read: RunFeedRead) =>
  read.rows.map((row) => (row.event === "phase-settled" ? row.phase : row.event));

const feedDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-coordinator-feed-" });
  const feed = path.join(dir, "runs.jsonl");
  return {
    fs,
    feed,
    backup: `${feed}.1`,
    keep: (name: string) => path.join(dir, name),
    write: (file: string, text: string) => fs.writeFileString(file, text),
    append: (file: string, text: string) => fs.writeFileString(file, text, { flag: "a" }),
    inoOf: (file: string) =>
      fs.stat(file).pipe(Effect.map((info) => Option.getOrNull(Option.map(info.ino, String)))),
  };
});

describe("resolveRunFeedPath", () => {
  it.each([
    { env: { DP_RUN_FEED: "/x/feed.jsonl", XDG_STATE_HOME: "/state" }, want: "/x/feed.jsonl" },
    { env: { DP_RUN_FEED: "", XDG_STATE_HOME: "/state" }, want: "/state/dispatch/runs.jsonl" },
    { env: { XDG_STATE_HOME: "/state/" }, want: "/state/dispatch/runs.jsonl" },
    { env: { XDG_STATE_HOME: "" }, want: "/home/me/.local/state/dispatch/runs.jsonl" },
    { env: {}, want: "/home/me/.local/state/dispatch/runs.jsonl" },
  ])("resolves $env to $want", ({ env, want }) => {
    assert.strictEqual(resolveRunFeedPath(env, "/home/me"), want);
  });
});

it.layer(NodeServices.layer)("readRunFeedSince", (it) => {
  it.effect("decodes all ten dp-run/1 event kinds with their optional fields", () =>
    Effect.gen(function* () {
      const { feed, write } = yield* feedDir;
      const launch = { run: "r-1", dir: "/repo/wt", part: "core", wave: 2, pid: 4242 };
      const decision = { id: "d-1", dir: "/repo/wt", kind: "guard-failure", part: "core", wave: 2 };
      const all = [
        {
          event: "run-opened",
          ...launch,
          spec: "/repo/wt/spec.md",
          phases: 3,
          previous_pid: 4100,
          previous_end: "crashed",
        },
        {
          event: "phase-settled",
          ...launch,
          phase: "p1",
          passed: false,
          disposition: "deadline",
          failed: "tests,lint",
        },
        { event: "run-settled", ...launch, outcome: "awaiting-gate", reason: "all phases passed" },
        { event: "gate-opened", ...launch, initiative: "coord" },
        {
          event: "gate-settled",
          ...launch,
          outcome: "passed",
          record: "/repo/wt/wave-run-2.json",
          revision: "abc1234",
          reused: true,
          ledger: true,
        },
        { event: "heartbeat", ...launch, role: "gate", every_s: 60 },
        {
          event: "decision-raised",
          ...decision,
          needs_person: true,
          person_only: "secret",
          file: "/repo/wt/d-1.json",
        },
        {
          event: "decision-resolved",
          ...decision,
          state: "answered",
          chosen_by: "delegate",
          chosen_via: "delegate:t-1",
          choice: "a",
        },
        { event: "decision-applied", ...decision, choice: "a", reason: "ran the command" },
        {
          event: "part-merged",
          initiative: "coord",
          part: "core",
          commit: "def5678",
          note: "merged",
        },
      ].map((row, index) => ({ ts: TS, seq: index + 1, ...row, schema: "dp-run/1" }));
      yield* write(feed, lines(all));

      const read = yield* readRunFeedSince(feed, null);

      assert.deepStrictEqual(
        read.rows.map((row) => row.event),
        [
          "run-opened",
          "phase-settled",
          "run-settled",
          "gate-opened",
          "gate-settled",
          "heartbeat",
          "decision-raised",
          "decision-resolved",
          "decision-applied",
          "part-merged",
        ],
      );
      assert.strictEqual(read.skipped, 0);
      assert.strictEqual(read.gap, null);
      assert.strictEqual(read.bookmark?.seq, 10);
      const raised = read.rows[6];
      assert.ok(raised?.event === "decision-raised");
      assert.strictEqual(raised.person_only, "secret");
      assert.strictEqual(raised.file, "/repo/wt/d-1.json");
      const beat = read.rows[5];
      assert.ok(beat?.event === "heartbeat");
      assert.strictEqual(beat.every_s, 60);
      assert.strictEqual(beat.role, "gate");
      const failedPhase = read.rows[1];
      assert.ok(failedPhase?.event === "phase-settled");
      assert.strictEqual(failedPhase.passed, false);
      assert.strictEqual(failedPhase.failed, "tests,lint");
    }),
  );

  it.effect("returns nothing and no bookmark while no feed file exists", () =>
    Effect.gen(function* () {
      const { feed } = yield* feedDir;
      assert.deepStrictEqual(yield* readRunFeedSince(feed, null), {
        rows: [],
        bookmark: null,
        gap: null,
        skipped: 0,
      });
    }),
  );

  it.effect("keeps the bookmark when the feed disappears and no backup exists", () =>
    Effect.gen(function* () {
      const { fs, feed, write } = yield* feedDir;
      yield* write(feed, lines(seqs(1)));
      const first = yield* readRunFeedSince(feed, null);
      yield* fs.remove(feed);

      const read = yield* readRunFeedSince(feed, first.bookmark);

      assert.deepStrictEqual(read, { rows: [], bookmark: first.bookmark, gap: null, skipped: 0 });
    }),
  );

  it.effect("resumes from a mid-file bookmark without rereading earlier rows", () =>
    Effect.gen(function* () {
      const { feed, write, append, inoOf } = yield* feedDir;
      const early = lines([settled("a"), settled("b")]);
      yield* write(feed, early);
      const first = yield* readRunFeedSince(feed, null);
      assert.deepStrictEqual(phases(first), ["a", "b"]);
      assert.deepStrictEqual(first.bookmark, {
        ino: yield* inoOf(feed),
        offset: bytes(early),
        seq: null,
      });

      const late = lines([settled("c")]);
      yield* append(feed, late);
      const second = yield* readRunFeedSince(feed, first.bookmark);

      assert.deepStrictEqual(phases(second), ["c"]);
      assert.strictEqual(second.gap, null);
      assert.strictEqual(second.bookmark?.offset, bytes(early) + bytes(late));
    }),
  );

  it.effect("leaves a half-written trailing line unread and reads it whole next time", () =>
    Effect.gen(function* () {
      const { feed, write, append } = yield* feedDir;
      const complete = lines([
        settled("a", 1, { dir: "/répo/é" }),
        settled("b", 2, { dir: "/répo/é" }),
      ]);
      const third = JSON.stringify(settled("c", 3, { dir: "/répo/é" }));
      const cut = third.length - 20;
      yield* write(feed, complete + third.slice(0, cut));

      const first = yield* readRunFeedSince(feed, null);

      assert.deepStrictEqual(phases(first), ["a", "b"]);
      assert.strictEqual(first.skipped, 0);
      assert.strictEqual(first.bookmark?.offset, bytes(complete));
      assert.strictEqual(first.bookmark?.seq, 2);

      yield* append(feed, `${third.slice(cut)}\n`);
      const second = yield* readRunFeedSince(feed, first.bookmark);

      assert.deepStrictEqual(phases(second), ["c"]);
      assert.strictEqual(second.skipped, 0);
      assert.strictEqual(second.bookmark?.offset, bytes(complete) + bytes(`${third}\n`));
    }),
  );

  it.effect(
    "reads from byte 0 and reports a truncated gap when the file is shorter than the offset",
    () =>
      Effect.gen(function* () {
        const { feed, write, inoOf } = yield* feedDir;
        yield* write(feed, lines(seqs(1, 2, 3)));
        const first = yield* readRunFeedSince(feed, null);
        const rewritten = lines(seqs(4));
        assert.ok(bytes(rewritten) < (first.bookmark?.offset ?? 0));
        yield* write(feed, rewritten);

        const read = yield* readRunFeedSince(feed, first.bookmark);

        assert.deepStrictEqual(phases(read), ["p4"]);
        assert.deepStrictEqual(read.gap, { rows: null, reason: "truncated" });
        assert.deepStrictEqual(read.bookmark, {
          ino: yield* inoOf(feed),
          offset: bytes(rewritten),
          seq: 4,
        });
      }),
  );

  it.effect(
    "finishes runs.jsonl.1 from the offset, then reads the new file from 0, after one rotation",
    () =>
      Effect.gen(function* () {
        const { fs, feed, backup, write, append, inoOf } = yield* feedDir;
        yield* write(feed, lines(seqs(1, 2)));
        const first = yield* readRunFeedSince(feed, null);
        yield* append(feed, lines(seqs(3, 4)));
        yield* fs.rename(feed, backup);
        const fresh = lines(seqs(5, 6));
        yield* write(feed, fresh);

        const read = yield* readRunFeedSince(feed, first.bookmark);

        assert.deepStrictEqual(phases(read), ["p3", "p4", "p5", "p6"]);
        assert.strictEqual(read.gap, null);
        assert.deepStrictEqual(read.bookmark, {
          ino: yield* inoOf(feed),
          offset: bytes(fresh),
          seq: 6,
        });
      }),
  );

  it.effect("does not reread the backup's earlier rows after a rotation", () =>
    Effect.gen(function* () {
      const { fs, feed, backup, write, append } = yield* feedDir;
      yield* write(feed, lines([settled("a"), settled("b")]));
      const first = yield* readRunFeedSince(feed, null);
      yield* append(feed, lines([settled("c")]));
      yield* fs.rename(feed, backup);
      yield* write(feed, lines([settled("d")]));

      const read = yield* readRunFeedSince(feed, first.bookmark);

      assert.deepStrictEqual(phases(read), ["c", "d"]);
    }),
  );

  it.effect("keeps reading the backup while no new active file exists yet", () =>
    Effect.gen(function* () {
      const { fs, feed, backup, write, append, inoOf } = yield* feedDir;
      const original = lines(seqs(1, 2));
      yield* write(feed, original);
      const first = yield* readRunFeedSince(feed, null);
      const tail = lines(seqs(3));
      yield* append(feed, tail);
      yield* fs.rename(feed, backup);

      const second = yield* readRunFeedSince(feed, first.bookmark);

      assert.deepStrictEqual(phases(second), ["p3"]);
      assert.strictEqual(second.gap, null);
      assert.deepStrictEqual(second.bookmark, {
        ino: yield* inoOf(backup),
        offset: bytes(original) + bytes(tail),
        seq: 3,
      });

      const fresh = lines(seqs(4, 5));
      yield* write(feed, fresh);
      const third = yield* readRunFeedSince(feed, second.bookmark);

      assert.deepStrictEqual(phases(third), ["p4", "p5"]);
      assert.strictEqual(third.gap, null);
      assert.strictEqual(third.bookmark?.ino, yield* inoOf(feed));
    }),
  );

  it.effect(
    "reads the backup then the active file from 0 and counts the lost rows when neither has the bookmarked inode",
    () =>
      Effect.gen(function* () {
        const { fs, feed, backup, write, append, keep, inoOf } = yield* feedDir;
        yield* write(feed, lines(seqs(1, 2, 3)));
        const first = yield* readRunFeedSince(feed, null);
        yield* append(feed, lines(seqs(4, 5)));
        // Hold the first file's inode so the next file cannot be handed the same number.
        yield* fs.link(feed, keep("first-generation"));
        yield* fs.rename(feed, backup);
        yield* write(feed, lines(seqs(6, 7)));
        yield* fs.rename(feed, backup);
        const newest = lines(seqs(8));
        yield* write(feed, newest);

        const read = yield* readRunFeedSince(feed, first.bookmark);

        assert.deepStrictEqual(phases(read), ["p6", "p7", "p8"]);
        assert.deepStrictEqual(read.gap, { rows: 2, reason: "rotated-twice" });
        assert.deepStrictEqual(read.bookmark, {
          ino: yield* inoOf(feed),
          offset: bytes(newest),
          seq: 8,
        });
      }),
  );

  it.effect("reports no gap when the lost generation left the sequence unbroken", () =>
    Effect.gen(function* () {
      const { fs, feed, backup, write, keep } = yield* feedDir;
      yield* write(feed, lines(seqs(1, 2, 3)));
      const first = yield* readRunFeedSince(feed, null);
      yield* fs.link(feed, keep("first-generation"));
      yield* fs.rename(feed, backup);
      yield* fs.remove(backup);
      yield* write(feed, lines(seqs(4, 5)));

      const read = yield* readRunFeedSince(feed, first.bookmark);

      assert.deepStrictEqual(phases(read), ["p4", "p5"]);
      assert.strictEqual(read.gap, null);
    }),
  );

  it.effect("reports a seq-jump gap for rows missing inside one read", () =>
    Effect.gen(function* () {
      const { feed, write } = yield* feedDir;
      yield* write(feed, lines(seqs(1, 2, 5)));

      const read = yield* readRunFeedSince(feed, null);

      assert.deepStrictEqual(phases(read), ["p1", "p2", "p5"]);
      assert.deepStrictEqual(read.gap, { rows: 2, reason: "seq-jump" });
      assert.strictEqual(read.bookmark?.seq, 5);
    }),
  );

  it.effect("reports a seq-jump gap against the bookmarked seq on a later read", () =>
    Effect.gen(function* () {
      const { feed, write, append } = yield* feedDir;
      yield* write(feed, lines(seqs(1, 2)));
      const first = yield* readRunFeedSince(feed, null);
      yield* append(feed, lines(seqs(4)));

      const read = yield* readRunFeedSince(feed, first.bookmark);

      assert.deepStrictEqual(phases(read), ["p4"]);
      assert.deepStrictEqual(read.gap, { rows: 1, reason: "seq-jump" });
    }),
  );

  it.effect("reports no gap for the first rows ever read, whatever their seq", () =>
    Effect.gen(function* () {
      const { feed, write } = yield* feedDir;
      yield* write(feed, lines(seqs(40, 41)));

      const read = yield* readRunFeedSince(feed, null);

      assert.deepStrictEqual(phases(read), ["p40", "p41"]);
      assert.strictEqual(read.gap, null);
      assert.strictEqual(read.bookmark?.seq, 41);
    }),
  );

  it.effect("treats a lower first seq in a rotated-in file as a reset and keeps its rows", () =>
    Effect.gen(function* () {
      const { fs, feed, backup, write } = yield* feedDir;
      yield* write(feed, lines(seqs(1, 2, 3, 4, 5)));
      const first = yield* readRunFeedSince(feed, null);
      yield* fs.rename(feed, backup);
      yield* write(feed, lines(seqs(1, 2, 3)));

      const read = yield* readRunFeedSince(feed, first.bookmark);

      assert.deepStrictEqual(phases(read), ["p1", "p2", "p3"]);
      assert.deepStrictEqual(read.gap, { rows: null, reason: "reset" });
      assert.strictEqual(read.bookmark?.seq, 3);
    }),
  );

  it.effect("treats a recreated feed that restarts its seq as a reset, not a rotation gap", () =>
    Effect.gen(function* () {
      const { fs, feed, write, keep } = yield* feedDir;
      yield* write(feed, lines(seqs(1, 2, 3, 4, 5)));
      const first = yield* readRunFeedSince(feed, null);
      yield* fs.link(feed, keep("first-generation"));
      yield* fs.remove(feed);
      yield* write(feed, lines(seqs(1, 2)));

      const read = yield* readRunFeedSince(feed, first.bookmark);

      assert.deepStrictEqual(phases(read), ["p1", "p2"]);
      assert.deepStrictEqual(read.gap, { rows: null, reason: "reset" });
      assert.strictEqual(read.bookmark?.seq, 2);
    }),
  );

  it.effect("skips rows whose seq is at most the bookmarked seq, including equal", () =>
    Effect.gen(function* () {
      const { feed, write, inoOf } = yield* feedDir;
      yield* write(feed, lines(seqs(1, 2, 3, 4)));

      const read = yield* readRunFeedSince(feed, {
        ino: yield* inoOf(feed),
        offset: 0,
        seq: 2,
      });

      assert.deepStrictEqual(phases(read), ["p3", "p4"]);
      assert.strictEqual(read.gap, null);
      assert.strictEqual(read.skipped, 0);
    }),
  );

  it.effect("reads a row without seq and leaves the bookmarked seq as it was", () =>
    Effect.gen(function* () {
      const { feed, write, append } = yield* feedDir;
      yield* write(feed, lines(seqs(1, 2)));
      const first = yield* readRunFeedSince(feed, null);
      yield* append(feed, lines([settled("legacy")]));

      const read = yield* readRunFeedSince(feed, first.bookmark);

      assert.deepStrictEqual(phases(read), ["legacy"]);
      assert.strictEqual(read.gap, null);
      assert.strictEqual(read.bookmark?.seq, 2);
    }),
  );

  it.effect("skips and counts unknown kinds and malformed rows without a false seq gap", () =>
    Effect.gen(function* () {
      const { feed, write } = yield* feedDir;
      const { passed: _passed, ...missingPassed } = settled("p3", 3);
      yield* write(
        feed,
        lines([
          settled("p1", 1),
          { ts: TS, event: "future-kind", seq: 2, schema: "dp-run/1", anything: true },
          missingPassed,
          settled("p4", 4),
        ]),
      );

      const read = yield* readRunFeedSince(feed, null);

      assert.deepStrictEqual(phases(read), ["p1", "p4"]);
      assert.strictEqual(read.skipped, 2);
      assert.strictEqual(read.gap, null);
      assert.strictEqual(read.bookmark?.seq, 4);
    }),
  );

  it.effect.each([
    { name: "a line that is not JSON", line: "not json at all" },
    { name: "a JSON value that is not an object", line: "42" },
    {
      name: "a row missing a required field",
      line: JSON.stringify((({ passed: _p, ...rest }) => rest)(settled("bad"))),
    },
    {
      name: "a row with a field of the wrong type",
      line: JSON.stringify(settled("bad", undefined, { wave: "1" })),
    },
    {
      name: "a row of another schema version",
      line: JSON.stringify(settled("bad", undefined, { schema: "dp-run/2" })),
    },
    {
      name: "a row whose seq is not a number",
      line: JSON.stringify(settled("bad", undefined, { seq: "7" })),
    },
    {
      name: "an unknown event kind",
      line: JSON.stringify({ ts: TS, event: "future-kind", schema: "dp-run/1" }),
    },
  ])("skips $name and keeps the rows around it", ({ line }) =>
    Effect.gen(function* () {
      const { feed, write } = yield* feedDir;
      yield* write(feed, `${lines([settled("a")])}${line}\n${lines([settled("b")])}`);

      const read = yield* readRunFeedSince(feed, null);

      assert.deepStrictEqual(phases(read), ["a", "b"]);
      assert.strictEqual(read.skipped, 1);
    }),
  );

  it.effect("returns a row of a known kind that carries a key dp-run/1 does not name", () =>
    Effect.gen(function* () {
      const { feed, write } = yield* feedDir;
      yield* write(feed, lines([settled("p1", 1, { added_later: "x", nested: { a: 1 } })]));

      const read = yield* readRunFeedSince(feed, null);

      assert.strictEqual(read.skipped, 0);
      assert.strictEqual(read.rows.length, 1);
      const [row] = read.rows;
      assert.ok(row?.event === "phase-settled");
      assert.strictEqual(row.phase, "p1");
      assert.strictEqual(row.passed, true);
      assert.strictEqual(row.seq, 1);
    }),
  );
});
