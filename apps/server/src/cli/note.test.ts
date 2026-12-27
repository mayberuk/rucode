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
import { AcpMcpBridgeError, type McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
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
const LINKS = [
  { environmentId: "env-laptop", label: "Laptop" },
  { environmentId: "env-devbox", label: " Devbox " },
];
const LINKS_CALL = { tool: "t3_environment_links", args: {} };
const unreadStdin = Stream.die(new Error("standard input was read"));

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
      readonly stdin?: string | typeof unreadStdin;
      /** What `t3_environment_links` answers; null for a server without the tool. */
      readonly links?: typeof LINKS | null;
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
            if (tool === "t3_environment_links") {
              if (input.links !== null) {
                return ok({ environmentId: "env-here", links: input.links ?? LINKS });
              }
              const message = `Tool '${tool}' not found`;
              return Effect.fail(
                new AcpMcpBridgeError({ message, rpcError: { code: -32602, message } }),
              );
            }
            return input.tools?.(tool, toolArgs) ?? Effect.die(`unexpected ${tool} call`);
          },
        };
        return Effect.as(input.signedIn?.(authorization) ?? Effect.void, session);
      }),
      Effect.provide(
        Stdio.layerTest({
          stdin:
            typeof input.stdin === "object"
              ? input.stdin
              : Stream.make(new TextEncoder().encode(input.stdin ?? "")),
        }),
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
    const { calls, run, root } = yield* setup();
    const words = "  the list jumps\n\n  when I scroll — é\n";

    yield* run(["add"], { stdin: words, tools: created });
    assert.deepStrictEqual(calls, [
      { tool: "create_note", args: { said: words, flag: false, projectId: "project-here" } },
    ]);
    assert.strictEqual(yield* lastLine, KEY);

    yield* run(["add", "--json"], { stdin: words, tools: created });
    assert.deepStrictEqual(JSON.parse(yield* lastLine), { key: KEY, saved: true });

    const path = yield* Path.Path;
    yield* run(["add", "--project", path.join(root, "other")], { stdin: words, tools: created });
    assert.deepStrictEqual(calls.at(-1)?.args, {
      said: words,
      flag: false,
      projectId: "project-other",
    });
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
      ["read", KEY],
      ["edit", KEY, "--title", "New"],
      ["comment", KEY],
      ["reopen", KEY],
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
      ["read", KEY],
      ["edit", KEY, "--title", "New"],
      ["comment", KEY],
      ["reopen", KEY],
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

it.effect("--machine takes a name in any case or an id, and every command acts only there", () =>
  Effect.gen(function* () {
    const { calls, run } = yield* setup();
    const env = { T3CODE_THREAD_ID: "thread-here" };
    const tools: McpToolSession["call"] = (tool) =>
      ok(tool === "read_issue" ? { key: KEY, body: "The body." } : { key: KEY });
    const laptop = { environmentId: "env-laptop" };
    const close = ["close", KEY, "--fixed-by", "4f2a9c1"];

    for (const { args, stdin, tool, sent, printed = KEY } of [
      {
        args: ["add", "--machine", " lAPTOP "],
        stdin: "words",
        tool: "create_note",
        sent: { ...laptop, said: "words", flag: false },
      },
      {
        args: ["read", KEY, "--machine", "env-laptop"],
        tool: "read_issue",
        sent: { ...laptop, key: KEY },
        printed: "The body.",
      },
      {
        args: ["edit", KEY, "--title", "New", "--machine", "laptop"],
        stdin: unreadStdin,
        tool: "edit_note",
        sent: { ...laptop, key: KEY, title: "New" },
      },
      {
        args: ["edit", KEY, "--body", "--machine", "Laptop"],
        stdin: "All of it.\n",
        tool: "edit_note",
        sent: { ...laptop, key: KEY, body: "All of it.\n" },
      },
      {
        args: ["comment", KEY, "--machine", "devbox"],
        stdin: "Seen again.",
        tool: "comment_on_issue",
        sent: { environmentId: "env-devbox", key: KEY, body: "Seen again." },
      },
      {
        args: [...close, "--machine", "Laptop"],
        tool: "set_issue_state",
        sent: { ...laptop, key: KEY, state: "Closed", fixedBy: "4f2a9c1" },
      },
      {
        args: ["reopen", KEY, "--machine", "env-here"],
        tool: "set_issue_state",
        sent: { environmentId: "env-here", key: KEY, state: "Open" },
      },
    ]) {
      const made = calls.length;
      yield* run(args, { env, tools, ...(stdin === undefined ? {} : { stdin }) });
      assert.deepStrictEqual(calls.slice(made), [LINKS_CALL, { tool, args: sent }], args.join(" "));
      assert.strictEqual(yield* lastLine, printed, args.join(" "));
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("add --machine takes that machine's thread and project id, never a path", () =>
  Effect.gen(function* () {
    const { calls, run, sessions } = yield* setup();
    for (const value of [".", "..", "../app", "/srv/app", "~/app", "C:\\app"]) {
      const error = yield* run(["add", "--machine", "Laptop", "--project", value], {
        stdin: "words",
      }).pipe(Effect.flip);
      assert.strictEqual(error.message, "With --machine, --project takes a project id.", value);
    }
    assert.strictEqual(sessions(), 0);

    yield* run(["add", "--machine", "Laptop", "--thread", "thread-there", "--project", "p-there"], {
      stdin: "words",
      tools: created,
    });
    assert.deepStrictEqual(calls.at(-1)?.args, {
      said: "words",
      flag: false,
      environmentId: "env-laptop",
      threadId: "thread-there",
      projectId: "p-there",
    });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("a machine that is not one linked name prints the choices and sends nothing else", () =>
  Effect.gen(function* () {
    const { calls, run } = yield* setup();
    const twins = [
      { environmentId: "id1", label: "Box" },
      { environmentId: "id2", label: "box " },
    ];
    const commands = [
      ["add"],
      ["read", KEY],
      ["edit", KEY, "--title", "New"],
      ["comment", KEY],
      ["close", KEY, "--fixed-by", "4f2a9c1"],
      ["reopen", KEY],
      ["list", "--since", "2026-12-20T00:00:00Z"],
    ];
    const unknown = "No linked machine is called 'Desk'. Linked: Laptop, Devbox.";
    for (const { args, links, line } of [
      ...commands.map((command) => ({
        args: [...command, "--machine", "Desk"],
        links: LINKS,
        line: unknown,
      })),
      {
        args: ["reopen", KEY, "--machine", "ENV-LAPTOP"],
        links: LINKS,
        line: "No linked machine is called 'ENV-LAPTOP'. Linked: Laptop, Devbox.",
      },
      {
        args: ["reopen", KEY, "--machine", "Desk"],
        links: [],
        line: "No linked machine is called 'Desk'. This machine has no links.",
      },
      {
        args: ["reopen", KEY, "--machine", "BOX"],
        links: twins,
        line: "Several linked machines are called 'BOX'. Pass one's id: id1, id2.",
      },
      {
        args: ["reopen", KEY, "--machine", "Laptop"],
        links: null,
        line: "This RuCode server cannot reach other machines. Update RuCode or turn on linked environments, then retry.",
      },
    ]) {
      const made = calls.length;
      const errorCount = (yield* TestConsole.errorLines).length;
      const error = yield* run(args, { stdin: "words", links }).pipe(Effect.flip);
      assert.strictEqual(Runtime.getErrorExitCode(error), 1);
      assert.deepStrictEqual((yield* TestConsole.errorLines).slice(errorCount), [line]);
      assert.deepStrictEqual(calls.slice(made), [LINKS_CALL], args.join(" "));
    }
    assert.deepStrictEqual(yield* TestConsole.logLines, []);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect(
  "a named machine that does not answer prints its message and nothing is retried here",
  () =>
    Effect.gen(function* () {
      const { calls, run } = yield* setup();
      const message = "Laptop did not answer. The call may have run.";
      const tools: McpToolSession["call"] = () =>
        Effect.succeed({ isError: true, content: [{ type: "text", text: message }] });
      for (const args of [
        ["add"],
        ["read", KEY],
        ["edit", KEY, "--title", "New"],
        ["comment", KEY],
        ["close", KEY, "--fixed-by", "4f2a9c1"],
        ["reopen", KEY],
      ]) {
        const made = calls.length;
        const error = yield* run([...args, "--machine", "Laptop"], { stdin: "words", tools }).pipe(
          Effect.flip,
        );
        assert.strictEqual(error.message, message);
        assert.strictEqual(calls.length - made, 2, args.join(" "));
      }
      assert.deepStrictEqual(yield* TestConsole.logLines, []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

const noteOn = (environmentId: string, key: string) => ({
  ...row(key, after),
  url: `file:///${environmentId}/${key}.md`,
  environmentId,
});
const devboxMissed = {
  environmentId: "env-devbox",
  machine: " Devbox ",
  reason: "It did not answer.",
};

it.effect("list --machine keeps that machine's notes and follows only its cursors", () =>
  Effect.gen(function* () {
    const { calls, run } = yield* setup();
    const tools: McpToolSession["call"] = (_tool, args) =>
      ok(
        args.cursors === undefined
          ? {
              issues: [
                noteOn("env-here", "same"),
                noteOn("env-laptop", "same"),
                noteOn("env-devbox", "theirs"),
              ],
              nextCursors: {
                "local notes": "here",
                "env-laptop/notes": "a",
                "env-devbox/notes": "b",
              },
              errors: [
                {
                  environmentId: "env-devbox",
                  message: " Devbox : broken: Could not read the note.",
                },
              ],
              notSearched: [devboxMissed],
            }
          : {
              issues: [
                noteOn(
                  "env-laptop/notes" in (args.cursors as object) ? "env-laptop" : "env-here",
                  "two",
                ),
              ],
              nextCursors: {},
              errors: [],
              notSearched: [],
            },
      );
    const query = { state: "all", limit: 100 };

    for (const [machine, cursors] of [
      ["Laptop", { "env-laptop/notes": "a" }],
      ["env-here", { "local notes": "here" }],
    ] as const) {
      const made = calls.length;
      yield* run(["list", "--since", since, "--machine", machine], { tools });
      assert.deepStrictEqual(JSON.parse(yield* lastLine), [row("same", after), row("two", after)]);
      assert.deepStrictEqual(calls.slice(made), [
        LINKS_CALL,
        { tool: "list_notes", args: query },
        { tool: "list_notes", args: { ...query, cursors } },
      ]);
    }
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("an unreadable note counts only against the machine it is on, not one of its name", () =>
  Effect.gen(function* () {
    const { run } = yield* setup();
    const links = [
      { environmentId: "env-box", label: "Box" },
      { environmentId: "env-other-box", label: "Box" },
    ];
    const tools: McpToolSession["call"] = () =>
      ok({
        issues: [noteOn("env-box", "same")],
        nextCursors: {},
        errors: [
          { environmentId: "env-other-box", message: "Box: stale: Could not read the note." },
        ],
      });
    const list = ["list", "--since", since, "--machine"];

    yield* run([...list, "env-box"], { links, tools });
    assert.deepStrictEqual(JSON.parse(yield* lastLine), [row("same", after)]);

    const error = yield* run([...list, "env-other-box"], { links, tools }).pipe(Effect.flip);
    assert.strictEqual(error.message, "Box was not searched: stale: Could not read the note.");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("a named machine that was not searched prints no array and changes nothing", () =>
  Effect.gen(function* () {
    const { calls, run } = yield* setup();
    const answer = (extra: object) => () =>
      ok({ issues: [noteOn("env-here", "my-idea")], nextCursors: {}, errors: [], ...extra });
    const missed = answer({
      notSearched: [
        { environmentId: "env-laptop", machine: "Laptop", reason: "Its link expired." },
      ],
    });
    const list = ["list", "--since", since];
    for (const { args, tools, line, machine = "Laptop" } of [
      { args: list, tools: missed, line: "Laptop was not searched: Its link expired." },
      {
        args: ["close", "my-idea", "--fixed-by", "4f2a9c1"],
        tools: missed,
        line: "Laptop was not searched: Its link expired.",
      },
      {
        args: list,
        tools: answer({
          errors: [
            { environmentId: "env-laptop", message: "Laptop: stale: Could not read the note." },
          ],
        }),
        line: "Laptop was not searched: stale: Could not read the note.",
      },
      {
        args: ["read", "my-idea"],
        tools: answer({
          errors: [{ environmentId: "env-laptop", message: "Laptop: Could not list the notes." }],
        }),
        line: "Laptop was not searched: Could not list the notes.",
      },
      {
        args: list,
        machine: "env-here",
        tools: answer({ errors: [{ message: "stale: Could not read the note." }] }),
        line: "This machine was not searched: stale: Could not read the note.",
      },
    ]) {
      const made = calls.length;
      const error = yield* run([...args, "--machine", machine], { tools }).pipe(Effect.flip);
      assert.strictEqual(error.message, line);
      assert.deepStrictEqual(
        calls.slice(made).map((call) => call.tool),
        ["t3_environment_links", "list_notes"],
      );
    }
    assert.deepStrictEqual(yield* TestConsole.logLines, []);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("a hand-named key is found among the named machine's notes, or else this one's", () =>
  Effect.gen(function* () {
    const { calls, run } = yield* setup();
    const tools: McpToolSession["call"] = (tool) =>
      tool === "list_notes"
        ? ok({
            // This machine's copy comes last, so an unfiltered lookup would take it.
            issues: [
              noteOn("env-laptop", "my-idea"),
              noteOn("env-here", "my-idea"),
              noteOn("env-here", "only-here"),
            ],
            nextCursors: {},
            errors: [],
            notSearched: [devboxMissed],
          })
        : ok({ key: "my-idea", body: "The body." });
    const there = { environmentId: "env-laptop", url: "file:///env-laptop/my-idea.md" };
    const here = { projectId: "project-other", url: "file:///env-here/my-idea.md" };

    for (const { command, flags = [], tool, sent = {} } of [
      { command: "read", tool: "read_issue" },
      { command: "comment", tool: "comment_on_issue", sent: { body: "words" } },
      {
        command: "close",
        flags: ["--fixed-by", "4f2a9c1"],
        tool: "set_issue_state",
        sent: { state: "Closed", fixedBy: "4f2a9c1" },
      },
      { command: "reopen", tool: "set_issue_state", sent: { state: "Open" } },
    ]) {
      const args = [command, "my-idea", ...flags];
      yield* run([...args, "--machine", "Laptop"], { stdin: "words", tools });
      assert.deepStrictEqual(calls.slice(-2), [
        { tool: "list_notes", args: { state: "all", limit: 100 } },
        { tool, args: { ...there, ...sent } },
      ]);
      yield* run(args, { stdin: "words", tools });
      assert.deepStrictEqual(calls.slice(-2), [
        { tool: "list_notes", args: { projectId: "project-other", state: "all", limit: 100 } },
        { tool, args: { ...here, ...sent } },
      ]);
    }

    const error = yield* run(["reopen", "only-here", "--machine", "Laptop"], { tools }).pipe(
      Effect.flip,
    );
    assert.strictEqual(error.message, "No note has the key 'only-here'.");
    assert.strictEqual(calls.at(-1)?.tool, "list_notes");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("without --machine the new commands name notes as close does", () =>
  Effect.gen(function* () {
    const { calls, run } = yield* setup();
    const note = { key: KEY, body: "The body.", title: "Title", comments: [] };
    const tools: McpToolSession["call"] = () => ok(note);

    yield* run(["read", KEY], { tools });
    assert.strictEqual(yield* lastLine, "The body.");
    yield* run(["read", KEY, "--json"], { tools });
    assert.deepStrictEqual(JSON.parse(yield* lastLine), note);
    yield* run(["comment", KEY], { stdin: "Seen.", tools });
    yield* run(["reopen", KEY], { tools });
    // `edit_note` only knows notes, so even a hand-named key goes as typed.
    yield* run(["edit", "my-idea", "--title", "New"], { stdin: unreadStdin, tools });

    const target = { projectId: "project-other", key: KEY };
    assert.deepStrictEqual(calls, [
      { tool: "read_issue", args: target },
      { tool: "read_issue", args: target },
      { tool: "comment_on_issue", args: { ...target, body: "Seen." } },
      { tool: "set_issue_state", args: { ...target, state: "Open" } },
      { tool: "edit_note", args: { key: "my-idea", title: "New" } },
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("edit and comment refuse missing words without reaching the server", () =>
  Effect.gen(function* () {
    const { run, sessions } = yield* setup();
    for (const { args, stdin, line } of [
      { args: ["edit", KEY], stdin: unreadStdin, line: "Pass --title or --body." },
      { args: ["edit", KEY, "--body"], stdin: " \n", line: "The new body is empty." },
      { args: ["comment", KEY], stdin: "\n\t", line: "The comment is empty." },
    ]) {
      const error = yield* run(args, { stdin }).pipe(Effect.flip);
      assert.strictEqual(error.message, line);
    }
    assert.strictEqual(sessions(), 0);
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
