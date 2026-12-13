import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { cacheWindowFromUsage, readCacheWindow } from "./CacheWindowReader.ts";

const SESSION = "6e67a33e-c729-44db-9a4b-1d3d611dd8df";

const usage = (written: { h1?: number; m5?: number } | null) => ({
  input_tokens: 6,
  cache_read_input_tokens: 51_000,
  cache_creation_input_tokens: (written?.h1 ?? 0) + (written?.m5 ?? 0),
  ...(written === null
    ? {}
    : {
        cache_creation: {
          ephemeral_5m_input_tokens: written.m5 ?? 0,
          ephemeral_1h_input_tokens: written.h1 ?? 0,
        },
      }),
  output_tokens: 120,
});

const assistant = (timestamp: string, written: { h1?: number; m5?: number } | null) =>
  JSON.stringify({
    type: "assistant",
    timestamp,
    sessionId: SESSION,
    message: { id: "msg_1", model: "claude-model", usage: usage(written) },
  });

const userRow = (timestamp: string) =>
  JSON.stringify({ type: "user", timestamp, message: { role: "user", content: "hello" } });

const lines = (...rows: ReadonlyArray<string>) => `${rows.join("\n")}\n`;

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const claudeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-coordinator-claude-" });
  const session = Effect.fnUntraced(function* (project: string, content: string, id = SESSION) {
    const dir = path.join(claudeHome, "projects", project);
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(path.join(dir, `${id}.jsonl`), content);
  });
  return { fs, path, claudeHome, session };
});

describe("cacheWindowFromUsage", () => {
  it.each([
    { name: "a 1-hour write", usage: usage({ h1: 744 }), want: 3600 },
    { name: "a 5-minute write", usage: usage({ m5: 744 }), want: 300 },
    { name: "both, where 1 hour wins", usage: usage({ h1: 10, m5: 10 }), want: 3600 },
    { name: "no tokens written", usage: usage({}), want: null },
    { name: "one token in the 1-hour bucket", usage: usage({ h1: 1 }), want: 3600 },
    { name: "no cache_creation object", usage: usage(null), want: null },
    {
      name: "tokens given as strings",
      usage: { cache_creation: { ephemeral_1h_input_tokens: "744" } },
      want: null,
    },
    {
      name: "negative tokens",
      usage: { cache_creation: { ephemeral_1h_input_tokens: -5 } },
      want: null,
    },
    { name: "a null cache_creation", usage: { cache_creation: null }, want: null },
    { name: "null", usage: null, want: null },
    { name: "undefined", usage: undefined, want: null },
    { name: "a string", usage: "usage", want: null },
  ])("reads $name as $want", ({ usage: input, want }) => {
    assert.strictEqual(cacheWindowFromUsage(input), want);
  });
});

it.layer(NodeServices.layer)("readCacheWindow", (it) => {
  it.effect("reports 3600 seconds from a 1-hour write, lapsing an hour after that row", () =>
    Effect.gen(function* () {
      const { claudeHome, session } = yield* setup;
      yield* session(
        "-home-me-proj",
        lines(
          userRow("2026-12-12T09:59:00.000Z"),
          assistant("2026-12-12T10:00:00.000Z", { h1: 744 }),
          userRow("2026-12-12T10:00:30.000Z"),
        ),
      );
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.deepStrictEqual(fact.value, {
        windowSeconds: 3600,
        lastModelCallAt: "2026-12-12T10:00:00.000Z",
        lapsesAt: "2026-12-12T11:00:00.000Z",
      });
      assert.strictEqual(fact.source, "session-file");
      assert.strictEqual(fact.budgetSeconds, 21_600);
      assert.strictEqual(fact.observedAt, "1970-01-01T00:00:00.000Z");
    }),
  );

  it.effect("reports 300 seconds from a 5-minute write, lapsing five minutes after that row", () =>
    Effect.gen(function* () {
      const { claudeHome, session } = yield* setup;
      yield* session("-home-me-proj", lines(assistant("2026-12-12T10:00:00.000Z", { m5: 744 })));
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.deepStrictEqual(fact.value, {
        windowSeconds: 300,
        lastModelCallAt: "2026-12-12T10:00:00.000Z",
        lapsesAt: "2026-12-12T10:05:00.000Z",
      });
      assert.strictEqual(fact.source, "session-file");
    }),
  );

  it.effect("uses the last cache write, not an earlier one", () =>
    Effect.gen(function* () {
      const { claudeHome, session } = yield* setup;
      yield* session(
        "-home-me-proj",
        lines(
          assistant("2026-12-12T08:00:00.000Z", { m5: 100 }),
          assistant("2026-12-12T09:00:00.000Z", { h1: 100 }),
          assistant("2026-12-12T10:00:00.000Z", { m5: 100 }),
        ),
      );
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.strictEqual(fact.value?.windowSeconds, 300);
      assert.strictEqual(fact.value?.lastModelCallAt, "2026-12-12T10:00:00.000Z");
    }),
  );

  it.effect("skips assistant rows that wrote nothing and reads the write before them", () =>
    Effect.gen(function* () {
      const { claudeHome, session } = yield* setup;
      yield* session(
        "-home-me-proj",
        lines(
          assistant("2026-12-12T09:00:00.000Z", { h1: 100 }),
          assistant("2026-12-12T10:00:00.000Z", {}),
          assistant("2026-12-12T10:01:00.000Z", null),
        ),
      );
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.strictEqual(fact.value?.windowSeconds, 3600);
      assert.strictEqual(fact.value?.lastModelCallAt, "2026-12-12T09:00:00.000Z");
    }),
  );

  it.effect("ignores a non-assistant row and a row without a readable time", () =>
    Effect.gen(function* () {
      const { claudeHome, session } = yield* setup;
      yield* session(
        "-home-me-proj",
        lines(
          assistant("2026-12-12T09:00:00.000Z", { m5: 100 }),
          JSON.stringify({
            type: "user",
            timestamp: "2026-12-12T10:00:00.000Z",
            message: { usage: usage({ h1: 100 }) },
          }),
          assistant("not a time", { h1: 100 }),
        ),
      );
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.strictEqual(fact.value?.windowSeconds, 300);
      assert.strictEqual(fact.value?.lastModelCallAt, "2026-12-12T09:00:00.000Z");
    }),
  );

  it.effect("skips a half-written last line", () =>
    Effect.gen(function* () {
      const { claudeHome, session } = yield* setup;
      yield* session(
        "-home-me-proj",
        `${assistant("2026-12-12T10:00:00.000Z", { h1: 100 })}\n{"type":"assistant","timest`,
      );
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.strictEqual(fact.source, "session-file");
      assert.strictEqual(fact.value?.windowSeconds, 3600);
    }),
  );

  it.effect("finds the session in any project directory", () =>
    Effect.gen(function* () {
      const { claudeHome, session } = yield* setup;
      yield* session(
        "-home-me-a",
        lines(assistant("2026-12-12T10:00:00.000Z", { m5: 1 })),
        "other",
      );
      yield* session("-home-me-b", lines(assistant("2026-12-12T10:00:00.000Z", { h1: 1 })));
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.strictEqual(fact.value?.windowSeconds, 3600);
      assert.strictEqual(fact.source, "session-file");
    }),
  );

  it.effect("assumes 300 seconds when the session file is missing", () =>
    Effect.gen(function* () {
      const { claudeHome, session } = yield* setup;
      yield* session(
        "-home-me-proj",
        lines(assistant("2026-12-12T10:00:00.000Z", { h1: 1 })),
        "other",
      );
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.deepStrictEqual(fact.value, {
        windowSeconds: 300,
        lastModelCallAt: null,
        lapsesAt: null,
      });
      assert.strictEqual(fact.source, "assumed");
      assert.strictEqual(fact.budgetSeconds, 21_600);
    }),
  );

  it.effect("assumes 300 seconds when the Claude home has no projects directory", () =>
    Effect.gen(function* () {
      const { claudeHome } = yield* setup;
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.strictEqual(fact.value?.windowSeconds, 300);
      assert.strictEqual(fact.source, "assumed");
    }),
  );

  it.effect("assumes 300 seconds when the Claude home does not exist", () =>
    Effect.gen(function* () {
      const { claudeHome, path } = yield* setup;
      const fact = yield* readCacheWindow({
        claudeHome: path.join(claudeHome, "missing"),
        sessionId: SESSION,
      });
      assert.strictEqual(fact.value?.windowSeconds, 300);
      assert.strictEqual(fact.source, "assumed");
    }),
  );

  it.effect("assumes 300 seconds when the file has no cache write", () =>
    Effect.gen(function* () {
      const { claudeHome, session } = yield* setup;
      yield* session(
        "-home-me-proj",
        lines(
          userRow("2026-12-12T09:59:00.000Z"),
          assistant("2026-12-12T10:00:00.000Z", {}),
          assistant("2026-12-12T10:01:00.000Z", null),
        ),
      );
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.deepStrictEqual(fact.value, {
        windowSeconds: 300,
        lastModelCallAt: null,
        lapsesAt: null,
      });
      assert.strictEqual(fact.source, "assumed");
    }),
  );

  it.effect("assumes 300 seconds for an empty file", () =>
    Effect.gen(function* () {
      const { claudeHome, session } = yield* setup;
      yield* session("-home-me-proj", "");
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.strictEqual(fact.source, "assumed");
    }),
  );

  it.effect("reads only the last 256 KiB of the file", () =>
    Effect.gen(function* () {
      const { claudeHome, session } = yield* setup;
      const filler = Array.from({ length: 3000 }, (_, index) =>
        userRow(`2026-12-12T09:${String(index % 60).padStart(2, "0")}:00.000Z`),
      );
      yield* session(
        "-home-me-proj",
        lines(assistant("2026-12-12T08:00:00.000Z", { h1: 1 }), ...filler),
      );
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.isAbove(filler.join("\n").length, 256 * 1024);
      assert.strictEqual(fact.source, "assumed");
    }),
  );

  it.effect("finds a write inside the last 256 KiB of a larger file", () =>
    Effect.gen(function* () {
      const { claudeHome, session } = yield* setup;
      const filler = Array.from({ length: 3000 }, () => userRow("2026-12-12T09:00:00.000Z"));
      yield* session(
        "-home-me-proj",
        lines(...filler, assistant("2026-12-12T10:00:00.000Z", { h1: 1 })),
      );
      const fact = yield* readCacheWindow({ claudeHome, sessionId: SESSION });
      assert.strictEqual(fact.source, "session-file");
      assert.strictEqual(fact.value?.lastModelCallAt, "2026-12-12T10:00:00.000Z");
    }),
  );

  it.effect("does not follow a session id out of the projects directory", () =>
    Effect.gen(function* () {
      const { fs, path, claudeHome, session } = yield* setup;
      yield* session("-home-me-proj", "");
      yield* fs.writeFileString(
        path.join(claudeHome, "outside.jsonl"),
        lines(assistant("2026-12-12T10:00:00.000Z", { h1: 1 })),
      );
      for (const sessionId of ["../../outside", "../outside", "a/b", "", ".."]) {
        const fact = yield* readCacheWindow({ claudeHome, sessionId });
        assert.strictEqual(fact.source, "assumed", sessionId);
      }
    }),
  );
});
