import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { readKeptSummary } from "./compactionKept.ts";

const FIRST = "2026-03-01T10:00:00.000Z";
const SECOND = "2026-03-01T11:00:00.000Z";

const json = (value: unknown) => JSON.stringify(value);
const boundary = (timestamp: string) =>
  json({ type: "system", subtype: "compact_boundary", timestamp });
const summary = (content: unknown) =>
  json({ type: "user", isCompactSummary: true, message: { role: "user", content } });
const filler = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    json({ type: "user", message: { role: "user", content: `filler ${index}` } }),
  );

const twoCompactions = [
  ...filler(3),
  boundary(FIRST),
  ...filler(6),
  summary("first kept"),
  ...filler(3),
  boundary(SECOND),
  ...filler(10),
  summary("second kept"),
];

/** Two boundaries 8 seconds apart, so both are close enough to a time between them. */
const closePair = [
  boundary("2026-03-01T10:00:00.000Z"),
  summary("earlier of the pair"),
  boundary("2026-03-01T10:00:08.000Z"),
  summary("later of the pair"),
];

const nearestWithoutSummary = {
  earlier: [boundary("2026-03-01T10:00:00.000Z"), summary("earlier")],
  nearest: [boundary("2026-03-01T10:00:08.000Z")],
};

const read = Effect.fnUntraced(function* (contents: string, completedAt: string) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compaction-kept-" });
  const transcript = `${dir}/session.jsonl`;
  yield* fs.writeFileString(transcript, contents);
  return yield* readKeptSummary(transcript, DateTime.makeUnsafe(completedAt));
});

const lines = (rows: ReadonlyArray<string>) => rows.map((row) => `${row}\n`).join("");

interface Case {
  readonly name: string;
  readonly rows: ReadonlyArray<string>;
  readonly at?: string;
  readonly expected: string | null;
}

const cases: ReadonlyArray<Case> = [
  { name: "the first of two compactions", rows: twoCompactions, expected: "first kept" },
  {
    name: "the second of two compactions",
    rows: twoCompactions,
    at: SECOND,
    expected: "second kept",
  },
  {
    name: "the nearer boundary when it comes first",
    rows: closePair,
    at: "2026-03-01T10:00:03.000Z",
    expected: "earlier of the pair",
  },
  {
    name: "the nearer boundary when it comes last",
    rows: closePair,
    at: "2026-03-01T10:00:05.000Z",
    expected: "later of the pair",
  },
  {
    name: "a summary given as text blocks",
    rows: [
      boundary(FIRST),
      summary([
        { type: "text", text: "part one" },
        { type: "image" },
        { type: "text", text: "part two" },
      ]),
    ],
    expected: "part one\npart two",
  },
  {
    name: "the first of two summary lines",
    rows: [boundary(FIRST), summary("kept"), summary("later flagged line")],
    expected: "kept",
  },
  {
    name: "a boundary exactly 10 seconds before the time",
    rows: [boundary(FIRST), summary("kept")],
    at: "2026-03-01T10:00:10.000Z",
    expected: "kept",
  },
  {
    name: "a boundary exactly 10 seconds after the time",
    rows: [boundary(FIRST), summary("kept")],
    at: "2026-03-01T09:59:50.000Z",
    expected: "kept",
  },
  {
    name: "a boundary 11 seconds before the time",
    rows: [boundary(FIRST), summary("kept")],
    at: "2026-03-01T10:00:11.000Z",
    expected: null,
  },
  {
    name: "a boundary 11 seconds after the time",
    rows: [boundary(FIRST), summary("kept")],
    at: "2026-03-01T09:59:49.000Z",
    expected: null,
  },
  {
    name: "a boundary 10.001 seconds before the time",
    rows: [boundary(FIRST), summary("kept")],
    at: "2026-03-01T10:00:10.001Z",
    expected: null,
  },
  {
    name: "a boundary 10.001 seconds after the time",
    rows: [boundary(FIRST), summary("kept")],
    at: "2026-03-01T09:59:49.999Z",
    expected: null,
  },
  {
    name: "a nearest boundary without a summary after an earlier one with it",
    rows: [...nearestWithoutSummary.earlier, ...nearestWithoutSummary.nearest],
    at: "2026-03-01T10:00:05.000Z",
    expected: null,
  },
  {
    name: "a nearest boundary without a summary before an earlier one with it",
    rows: [...nearestWithoutSummary.nearest, ...nearestWithoutSummary.earlier],
    at: "2026-03-01T10:00:05.000Z",
    expected: null,
  },
  {
    name: "no boundary at all",
    rows: [...filler(2), summary("orphan")],
    expected: null,
  },
  {
    name: "a boundary without a summary",
    rows: [summary("before the boundary"), boundary(FIRST), ...filler(8)],
    expected: null,
  },
  {
    name: "the next compaction beginning before the summary",
    rows: [boundary(FIRST), ...filler(2), boundary(SECOND), summary("belongs to the second")],
    expected: null,
  },
  {
    name: "a summary 40 lines after the boundary",
    rows: [boundary(FIRST), ...filler(39), summary("kept")],
    expected: "kept",
  },
  {
    name: "a summary 41 lines after the boundary",
    rows: [boundary(FIRST), ...filler(40), summary("too far")],
    expected: null,
  },
  { name: "an empty summary", rows: [boundary(FIRST), summary("")], expected: null },
  { name: "a blank summary", rows: [boundary(FIRST), summary(" \n ")], expected: null },
  {
    name: "a broken line between the boundary and its summary",
    rows: [boundary(FIRST), '{"isCompactSummary":true,"message":', summary("kept")],
    expected: "kept",
  },
  {
    name: "messages that only mention the two markers",
    rows: [
      boundary(FIRST),
      json({
        type: "user",
        message: { role: "user", content: 'compact_boundary and "isCompactSummary": true' },
      }),
      summary("kept"),
    ],
    expected: "kept",
  },
  {
    name: "a summary longer than the limit",
    rows: [boundary(FIRST), summary(`${"a".repeat(60_000)}b`)],
    expected: "a".repeat(60_000),
  },
];

it.layer(NodeServices.layer)("readKeptSummary", (it) => {
  describe("a transcript", () => {
    it.effect.each(cases)("reads $name", ({ rows, at = FIRST, expected }) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* read(lines(rows), at), expected);
      }),
    );

    it.effect("returns nothing while the summary line is half written", () =>
      Effect.gen(function* () {
        const contents = `${boundary(FIRST)}\n${summary("kept").slice(0, -5)}`;
        assert.strictEqual(yield* read(contents, FIRST), null);
      }),
    );

    it.effect("returns nothing when there is no such file", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compaction-kept-" });
        const kept = yield* readKeptSummary(`${dir}/missing.jsonl`, DateTime.makeUnsafe(FIRST));
        assert.strictEqual(kept, null);
      }),
    );
  });
});
