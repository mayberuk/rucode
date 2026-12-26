import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthMcpClientAccess } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { noteCliCommand } from "./note.ts";
import { ThreadToolSessionConnector } from "./thread.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
);

const KEY = "2026-12-20-abcdefgh";
const ok = (structuredContent: unknown) => Effect.succeed({ structuredContent });

/** A server home with a project at `<root>/project`, plus a record of every call made to it. */
const setup = Effect.fn("test.setup")(function* (options?: { readonly running?: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs
    .makeTempDirectoryScoped({ prefix: "t3-note-cli-" })
    .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
  const baseDir = path.join(root, "state");
  const workspaceRoot = path.join(root, "project");
  yield* fs.makeDirectory(workspaceRoot);
  if (options?.running !== false) {
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
  }
  const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
  let sessions = 0;
  const projects = [
    { id: "project-other", title: "Other", workspaceRoot: path.join(root, "other") },
    { id: "project-here", title: "Here", workspaceRoot },
  ];
  const run = (
    args: ReadonlyArray<string>,
    input: {
      readonly stdin?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly tools?: McpToolSession["call"];
      readonly signedIn?: (authorization: string) => Effect.Effect<void>;
    } = {},
  ) =>
    Command.runWith(noteCliCommand, { version: "0.0.0" })([...args, "--base-dir", baseDir]).pipe(
      Effect.provideService(ThreadToolSessionConnector, ({ authorization }) => {
        sessions += 1;
        const session: McpToolSession = {
          call: (tool, toolArgs) => {
            if (tool === "t3_project_list") return ok({ projects, nextCursor: null });
            calls.push({ tool, args: toolArgs });
            return input.tools?.(tool, toolArgs) ?? Effect.die(`unexpected ${tool} call`);
          },
        };
        return Effect.as(input.signedIn?.(authorization) ?? Effect.void, session);
      }),
      Effect.provide(
        Stdio.layerTest({ stdin: Stream.make(new TextEncoder().encode(input.stdin ?? "")) }),
      ),
      Effect.provideService(HostProcess.Environment, input.env ?? {}),
      Effect.provideService(HostProcess.WorkingDirectory, workspaceRoot),
    );
  return { root, baseDir, calls, run, sessions: () => sessions };
});

const created: McpToolSession["call"] = (tool) =>
  tool === "create_note" ? ok({ key: KEY }) : Effect.die(`unexpected ${tool} call`);

/** The server's outside-client authenticator, over the same database and secrets as the CLI. */
const layerAuthenticator = (baseDir: string) =>
  McpOAuth.layerMcpClientAuthenticator.pipe(
    Layer.provideMerge(EnvironmentAuth.layerRuntime),
    Layer.provide(ServerEnvironment.layer),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerSettingsService.layerTest()),
    Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provide(testLayer),
  );

const grantsNoteTools = Effect.fn("test.grantsNoteTools")(function* (authorization: string) {
  const authenticator = yield* McpHttpServer.McpClientAuthenticator;
  const scope = yield* authenticator.authenticate(
    HttpServerRequest.fromWeb(
      new Request("http://127.0.0.1:3773/mcp", { headers: { authorization } }),
    ),
  );
  assert.isDefined(scope);
  return scope.capabilities.has("issues");
});

const lastLine = Effect.map(TestConsole.logLines, (lines) => String(lines.at(-1)));

it.effect("add saves piped words unchanged in this directory's project and prints the key", () =>
  Effect.gen(function* () {
    const { calls, run } = yield* setup();
    const words = "  the list jumps\n\n  when I scroll — é\n";

    yield* run(["add"], { stdin: words, tools: created });
    assert.deepStrictEqual(calls, [
      { tool: "create_note", args: { said: words, flag: false, projectId: "project-here" } },
    ]);
    assert.strictEqual(yield* lastLine, KEY);

    yield* run(["add", "--json"], { stdin: words, tools: created });
    assert.deepStrictEqual(JSON.parse(yield* lastLine), { key: KEY, saved: true });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("add --flag links the flag to --thread, or else to $T3CODE_THREAD_ID", () =>
  Effect.gen(function* () {
    const { calls, run } = yield* setup();
    const env = { T3CODE_THREAD_ID: " thread-env " };

    yield* run(["add", "--flag", "--thread", "thread-named"], {
      stdin: "broken",
      env,
      tools: created,
    });
    yield* run(["add", "--flag"], { stdin: "broken", env, tools: created });

    assert.deepStrictEqual(
      calls.map((call) => call.args),
      [
        { said: "broken", flag: true, threadId: "thread-named" },
        { said: "broken", flag: true, threadId: "thread-env" },
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("add refuses empty words without reaching the server", () =>
  Effect.gen(function* () {
    const { run, sessions } = yield* setup();
    for (const stdin of ["", " \n\t\n"]) {
      const error = yield* run(["add"], { stdin }).pipe(Effect.flip);
      assert.strictEqual(error.message, "The note is empty.");
      assert.strictEqual(Runtime.getErrorExitCode(error), 1);
    }
    assert.strictEqual(sessions(), 0);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("without a running server each command prints one line and writes no file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { root, baseDir, run, sessions } = yield* setup({ running: false });
    for (const args of [
      ["add"],
      ["close", KEY, "--fixed-by", "4f2a9c1"],
      ["list", "--json", "--since", "2026-12-20T00:00:00Z"],
    ]) {
      const errorCount = (yield* TestConsole.errorLines).length;
      const error = yield* run(args, { stdin: "words" }).pipe(Effect.flip);
      const line = `No running RuCode server uses ${baseDir}. Start RuCode, then retry.`;
      assert.strictEqual(error.message, line);
      assert.strictEqual(Runtime.getErrorExitCode(error), 3);
      assert.deepStrictEqual((yield* TestConsole.errorLines).slice(errorCount), [line]);
    }
    assert.strictEqual(sessions(), 0);
    assert.deepStrictEqual(yield* TestConsole.logLines, []);
    for (const entry of yield* fs.readDirectory(root, { recursive: true })) {
      assert.strictEqual((yield* fs.stat(path.join(root, entry))).type, "Directory", entry);
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("a refused call exits non-zero with the server's one line and prints nothing", () =>
  Effect.gen(function* () {
    const { run } = yield* setup();
    const refuse: McpToolSession["call"] = () =>
      Effect.succeed({
        isError: true,
        content: [{ type: "text", text: "Thread thread-gone was not found." }],
      });
    for (const args of [
      ["add", "--thread", "thread-gone"],
      ["close", KEY, "--fixed-by", "4f2a9c1"],
      ["list", "--since", "2026-12-20T00:00:00Z"],
    ]) {
      const errorCount = (yield* TestConsole.errorLines).length;
      const error = yield* run(args, { stdin: "words", tools: refuse }).pipe(Effect.flip);
      assert.strictEqual(Runtime.getErrorExitCode(error), 1);
      assert.deepStrictEqual((yield* TestConsole.errorLines).slice(errorCount), [
        "Thread thread-gone was not found.",
      ]);
    }
    assert.deepStrictEqual(yield* TestConsole.logLines, []);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

const row = (key: string, createdAt: string, closedAt: string | null = null) => ({
  key,
  title: `Note ${key}`,
  flag: true,
  status: closedAt === null ? "open" : "closed",
  created: createdAt,
  closedAt,
  built: closedAt === null ? null : { url: "4f2a9c1", label: "4f2a9c1" },
  repeatOf: key === "new" ? { key: "old", state: "unclear" } : null,
});

const before = "2026-12-19T23:59:59.999Z";
const since = "2026-12-20T00:00:00.000Z";
const after = "2026-12-21T00:00:00.000Z";

it.effect("list prints every note created or closed since the time, across all pages", () =>
  Effect.gen(function* () {
    const { calls, run } = yield* setup();
    const extras = { url: "file:///n.md", startedByItself: false, someday: false };
    const pages = [
      [row("new", after), row("stale", before), row("closed-since", before, since)],
      [row("on-time", since), row("closed-before", before, before)],
    ];
    const tools: McpToolSession["call"] = (tool, args) => {
      if (tool !== "list_notes") return Effect.die(`unexpected ${tool} call`);
      const page = args.cursors === undefined ? 0 : 1;
      return ok({
        issues: pages[page]!.map((note) => ({ ...note, ...extras })),
        nextCursors: page === 0 ? { notes: "100" } : {},
        errors: [],
      });
    };

    // The same instant as `since`, written with an offset.
    yield* run(["list", "--json", "--since", "2026-12-20T02:00:00+02:00"], { tools });

    assert.deepStrictEqual(JSON.parse(yield* lastLine), [
      row("new", after),
      row("closed-since", before, since),
      row("on-time", since),
    ]);
    const query = { projectId: "project-other", state: "all", limit: 100 };
    assert.deepStrictEqual(
      calls.map((call) => call.args),
      [query, { ...query, cursors: { notes: "100" } }],
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("list prints no array when the time is unreadable or a note could not be read", () =>
  Effect.gen(function* () {
    const { run, sessions } = yield* setup();
    for (const value of ["yesterday", "1", "2026-13-01", "Dec 20 2026"]) {
      const error = yield* run(["list", "--since", value]).pipe(Effect.flip);
      assert.strictEqual(
        error.message,
        `'${value}' is not an ISO time, such as 2026-12-20T00:00:00Z.`,
      );
    }
    assert.strictEqual(sessions(), 0);

    const error = yield* run(["list", "--since", since], {
      tools: () =>
        ok({
          issues: [{ ...row("new", after), url: "file:///notes/new.md" }],
          nextCursors: {},
          errors: [{ projectId: "project-other", message: "stale: Could not read the note." }],
        }),
    }).pipe(Effect.flip);
    assert.strictEqual(error.message, "stale: Could not read the note.");
    assert.deepStrictEqual(yield* TestConsole.logLines, []);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("close sends what fixed the note and prints the key", () =>
  Effect.gen(function* () {
    const { calls, run } = yield* setup();
    yield* run(["close", KEY, "--fixed-by", "https://example.test/pull/7"], {
      tools: () => ok({ key: KEY }),
    });
    assert.deepStrictEqual(calls, [
      {
        tool: "set_issue_state",
        args: {
          projectId: "project-other",
          key: KEY,
          state: "Closed",
          fixedBy: "https://example.test/pull/7",
        },
      },
    ]);
    assert.strictEqual(yield* lastLine, KEY);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("close names a hand-named note file by its URL, so no other tracker can take it", () =>
  Effect.gen(function* () {
    const { calls, run } = yield* setup();
    const tools: McpToolSession["call"] = (tool) =>
      tool === "list_notes"
        ? ok({
            issues: [{ ...row("my-idea", before), url: "file:///notes/my-idea.md" }],
            nextCursors: {},
            errors: [],
          })
        : ok({ key: "my-idea" });

    yield* run(["close", "my-idea", "--fixed-by", "4f2a9c1"], { tools });
    assert.deepStrictEqual(calls.at(-1), {
      tool: "set_issue_state",
      args: {
        projectId: "project-other",
        url: "file:///notes/my-idea.md",
        state: "Closed",
        fixedBy: "4f2a9c1",
      },
    });

    const made = calls.length;
    const error = yield* run(["close", "missing", "--fixed-by", "4f2a9c1"], { tools }).pipe(
      Effect.flip,
    );
    assert.strictEqual(error.message, "No note has the key 'missing'.");
    assert.deepStrictEqual(
      calls.slice(made).map((call) => call.tool),
      ["list_notes"],
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("signs in with a session the server grants the note tools", () =>
  Effect.gen(function* () {
    const { baseDir, run } = yield* setup();
    const granted: Array<boolean> = [];

    // Checked while the command runs, because it revokes its session on the way out.
    yield* run(["add"], {
      stdin: "words",
      tools: created,
      signedIn: (authorization) =>
        grantsNoteTools(authorization).pipe(
          Effect.map((grants) => void granted.push(grants)),
          Effect.provide(layerAuthenticator(baseDir)),
          Effect.orDie,
        ),
    });

    assert.deepStrictEqual(granted, [true]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("only a full-access outside client is granted the note tools", () =>
  Effect.gen(function* () {
    const { baseDir } = yield* setup();
    const granted = yield* Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      return yield* Effect.forEach(AuthMcpClientAccess.literals, (access) =>
        auth
          .issueMcpClientSession({
            label: access,
            access,
            peerLink: false,
            client: { deviceType: "bot" },
          })
          .pipe(
            Effect.flatMap((session) => grantsNoteTools(`Bearer ${session.token}`)),
            Effect.map((grants) => [access, grants] as const),
          ),
      );
    }).pipe(Effect.provide(layerAuthenticator(baseDir)));

    assert.deepStrictEqual(Object.fromEntries(granted), {
      "read-only": false,
      "approval-required": false,
      "auto-accept-edits": false,
      auto: false,
      "full-access": true,
    });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
