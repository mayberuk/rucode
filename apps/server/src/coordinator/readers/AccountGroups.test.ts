import { assert, describe, it } from "@effect/vitest";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostView } from "@t3tools/contracts/coordinator";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import { AccountPoolStore } from "../../accounts/pools/AccountPoolStore.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import {
  accountLabel,
  groupByAccount,
  sampleAccountUsage,
  withAccountGroups,
  withSampledAccounts,
} from "./AccountGroups.ts";
import type { Measured } from "./MachineView.ts";

type AuthFields = Partial<ServerProvider["auth"]>;

const provider = (
  id: string,
  auth: AuthFields = {},
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", ...auth },
  checkedAt: "2026-12-14T12:00:00.000Z" as ServerProvider["checkedAt"],
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

describe("accountLabel", () => {
  it("names providers by organisation, then email", () => {
    const labels = [
      provider("a", { organizationName: "Sezzle", email: "a@x.com" }),
      provider("b", { email: "b@x.com" }),
      provider("c", { email: "c@x.com" }, { driver: ProviderDriverKind.make("codex") }),
    ].map(accountLabel);
    assert.deepStrictEqual(labels, ["Sezzle", "b@x.com", "c@x.com"]);
  });

  it("falls back to the display name, then to the instance id", () => {
    assert.strictEqual(accountLabel(provider("a", {}, { displayName: "Personal" })), "Personal");
    assert.strictEqual(accountLabel(provider("claude-work")), "claude-work");
  });

  it("prefers the email over the display name", () => {
    assert.strictEqual(
      accountLabel(provider("a", { email: "a@x.com" }, { displayName: "Personal" })),
      "a@x.com",
    );
  });
});

describe("groupByAccount", () => {
  it("sums a label's scopes, rounds its busy threads, and lists idle accounts last with zeros", () => {
    assert.deepStrictEqual(
      groupByAccount(
        [
          { label: "Sezzle", cpuCores: 1.2, memoryBytes: 300 },
          { label: "Sezzle", cpuCores: 1.4, memoryBytes: 200 },
          { label: "b@x.com", cpuCores: 0.3, memoryBytes: 100 },
        ],
        ["c@x.com"],
      ),
      {
        kind: "account",
        rows: [
          { label: "Sezzle", threads: 3, memoryBytes: 500 },
          { label: "b@x.com", threads: 0, memoryBytes: 100 },
          { label: "c@x.com", threads: 0, memoryBytes: 0 },
        ],
      },
    );
  });

  it("rounds 2.5 busy cores up to 3 threads and 2.49 down to 2", () => {
    const threads = (cpuCores: number) =>
      groupByAccount([{ label: "a", cpuCores, memoryBytes: 1 }], [])?.rows[0]?.threads;
    assert.strictEqual(threads(2.5), 3);
    assert.strictEqual(threads(2.49), 2);
  });

  it("does not add a second row, or reset a row, for an idle label that is also running", () => {
    assert.deepStrictEqual(
      groupByAccount([{ label: "Sezzle", cpuCores: 1, memoryBytes: 500 }], ["Sezzle"]),
      { kind: "account", rows: [{ label: "Sezzle", threads: 1, memoryBytes: 500 }] },
    );
  });

  it("orders equal memory by label, ascending", () => {
    assert.deepStrictEqual(
      groupByAccount([], ["zed", "alpha", "mid"])?.rows.map((row) => row.label),
      ["alpha", "mid", "zed"],
    );
  });

  it("is null when there is neither a running scope nor an idle account", () => {
    assert.strictEqual(groupByAccount([], []), null);
  });
});

describe("withAccountGroups", () => {
  const view = (groups: HostView["groups"]): HostView => ({
    host: "devbox",
    platform: "linux",
    cores: { total: 1, busy: 0, perCore: [0] },
    memory: { totalBytes: 1, usedBytes: 0, agentsBytes: null },
    disk: { usedFraction: null },
    load1: 0,
    jobs: [],
    groups,
  });
  const measured = (value: HostView | null): Measured<HostView> => ({
    value,
    source: "host",
    observedAt: "2026-12-14T12:00:00.000Z" as Measured<HostView>["observedAt"],
    budgetSeconds: 30,
    sources: [],
  });
  const accounts = {
    kind: "account",
    rows: [{ label: "Sezzle", threads: 1, memoryBytes: 5 }],
  } as const;
  const logins = {
    kind: "login",
    rows: [{ label: "alice", threads: 2, memoryBytes: 9 }],
  } as const;

  it("sets the account rows where the machine sample has no groups", () => {
    const sample = measured(view(null));
    const result = withAccountGroups(sample, accounts);
    assert.deepStrictEqual(result, { ...sample, value: view(accounts) });
  });

  it("keeps login groups", () => {
    const sample = measured(view(logins));
    assert.strictEqual(withAccountGroups(sample, accounts), sample);
  });

  it("returns a sample with no value unchanged", () => {
    const sample = measured(null);
    assert.strictEqual(withAccountGroups(sample, accounts), sample);
  });

  it("returns the sample unchanged when there are no account rows", () => {
    const sample = measured(view(null));
    assert.strictEqual(withAccountGroups(sample, null), sample);
  });
});

const CGROUP = "/sys/fs/cgroup";
const A = "/agents.slice/t3code-claude-aaaaaaaa.scope";
const B = "/agents.slice/t3code-claude-bbbbbbbb.scope";
const SHARED = "/agents.slice/t3code-claude-cccccccc.scope";
const GHOST = "/agents.slice/t3code-claude-dddddddd.scope";

const cpuStat = (micros: number) => `usage_usec ${micros}\nuser_usec 1\nsystem_usec 1\n`;

interface World {
  /** Successive reads of a path return successive entries, a null one failing; the last repeats. */
  readonly files: Record<string, ReadonlyArray<string | null>>;
}

const scopes = [
  { path: A, threadId: "thread-a", agent: "claude" },
  { path: B, threadId: "thread-b", agent: "claude" },
  { path: SHARED, threadId: undefined, agent: "claude" },
  { path: GHOST, threadId: "thread-ghost", agent: "claude" },
];

const baseFiles: World["files"] = {
  [`${CGROUP}${A}/cpu.stat`]: [cpuStat(1_000_000), cpuStat(3_500_000)],
  [`${CGROUP}${A}/memory.current`]: ["300\n"],
  [`${CGROUP}${B}/cpu.stat`]: [cpuStat(0), cpuStat(400_000)],
  [`${CGROUP}${B}/memory.current`]: ["100\n"],
};

const providers = [
  provider("claude-sezzle", { organizationName: "Sezzle", email: "a@x.com" }),
  provider("claude-b", { email: "b@x.com" }),
  provider("codex-c", { email: "c@x.com" }, { driver: ProviderDriverKind.make("codex") }),
  provider("codex-off", { email: "off@x.com" }, { enabled: false }),
  provider("codex-missing", { email: "missing@x.com" }, { installed: false }),
  provider("codex-out", { email: "out@x.com", status: "unauthenticated" }),
];

const threadInstances: Record<string, string> = {
  "thread-a": "claude-sezzle",
  "thread-b": "claude-b",
  "thread-ghost": "claude-removed",
};

const notFound = (path: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method: "readFileString",
    pathOrDescriptor: path,
    description: "fixture has no such path",
  });

const measure = (
  input: {
    readonly pool?: string;
    readonly platform?: NodeJS.Platform;
    readonly controlGroups?: AgentScope.AgentControlGroups | undefined | "none";
    readonly files?: World["files"];
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly failedThreads?: ReadonlyArray<string>;
  } = {},
) =>
  Effect.gen(function* () {
    const files = input.files ?? baseFiles;
    const counts = new Map<string, number>();
    const reads: Array<string> = [];
    const fileSystem = FileSystem.layerNoop({
      readFileString: (path) => {
        reads.push(path);
        const entry = files[path];
        if (entry === undefined) return Effect.die(`unexpected read of ${path}`);
        const index = counts.get(path) ?? 0;
        counts.set(path, index + 1);
        const content = entry[Math.min(index, entry.length - 1)];
        return content === null || content === undefined
          ? Effect.fail(notFound(path))
          : Effect.succeed(content);
      },
    });
    const registry = Layer.mock(ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? providers),
    });
    const store = Layer.mock(ProjectionStoreV2)({
      findThread: (threadId: ThreadId) => {
        if (input.failedThreads?.includes(threadId)) {
          return Effect.fail({ _tag: "ProjectionStoreV2Error" } as never);
        }
        const instance = threadInstances[threadId];
        return Effect.succeed(
          instance === undefined ? null : ({ providerInstanceId: instance } as never),
        );
      },
    });
    const controlGroups =
      input.controlGroups === "none"
        ? undefined
        : (input.controlGroups ?? { slice: "/agents.slice", scopes });
    const environmentId = EnvironmentId.make("here");
    const poolId = AccountPoolKey.make("desk");
    const stamp = { at: 1, by: environmentId };
    const pools = Layer.mock(AccountPoolStore)({
      read: Effect.succeed({
        state: "ready",
        conversion: null,
        book: {
          ...emptyPoolBook(),
          instances: [
            {
              environmentId,
              instanceId: ProviderInstanceId.make("claude-sezzle"),
              accountKey: AccountKey.make("work"),
              poolId,
              sharesLoginOf: null,
              stamp,
            },
          ],
          pools: [
            {
              id: poolId,
              provider: "claudeAgent",
              existence: { removed: false, replacedBy: null, stamp },
              settings: {
                owner: "org:1",
                name: input.pool ?? null,
                keep: { _tag: "percent", left: 2 },
                switchAutomatically: true,
                stamp,
              },
            },
          ],
        },
      }),
    });
    const fiber = yield* sampleAccountUsage.pipe(
      Effect.provide(pools),
      Effect.provideService(ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
      Effect.provide(Layer.mergeAll(fileSystem, registry, store)),
      Effect.provideService(AgentScope.AgentScope, {
        ...AgentScope.AgentScope.defaultValue(),
        controlGroups: Effect.succeed(controlGroups),
      }),
      Effect.provideService(HostProcess.Platform, input.platform ?? "linux"),
      Effect.forkChild({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 second");
    return { groups: yield* Fiber.join(fiber), reads };
  });

describe("sampleAccountUsage", () => {
  it.effect("uses the local pool name for active and idle copies", () =>
    Effect.gen(function* () {
      const { groups } = yield* measure({ pool: "Office" });
      assert.deepStrictEqual(groups, {
        kind: "account",
        rows: [
          { label: "Office", threads: 3, memoryBytes: 300 },
          { label: "b@x.com", threads: 0, memoryBytes: 100 },
        ],
      });
    }),
  );
  it.effect("measures each named scope over one second and lists idle Claude accounts", () =>
    Effect.gen(function* () {
      const { groups, reads } = yield* measure();
      assert.deepStrictEqual(groups, {
        kind: "account",
        rows: [
          { label: "Sezzle", threads: 3, memoryBytes: 300 },
          { label: "b@x.com", threads: 0, memoryBytes: 100 },
        ],
      });
      assert.isFalse(reads.some((path) => path.includes("cccccccc") || path.includes("dddddddd")));
    }),
  );

  it.effect(
    "counts 0 busy threads but keeps the memory when cpu.stat is unreadable in the first read",
    () =>
      Effect.gen(function* () {
        const { groups } = yield* measure({
          files: { ...baseFiles, [`${CGROUP}${A}/cpu.stat`]: [null, cpuStat(3_500_000)] },
        });
        assert.deepStrictEqual(groups?.rows[0], { label: "Sezzle", threads: 0, memoryBytes: 300 });
      }),
  );

  it.effect(
    "counts 0 busy threads but keeps the memory when cpu.stat is unreadable in the second read",
    () =>
      Effect.gen(function* () {
        const { groups } = yield* measure({
          files: { ...baseFiles, [`${CGROUP}${A}/cpu.stat`]: [cpuStat(1_000_000), null] },
        });
        assert.deepStrictEqual(groups?.rows[0], { label: "Sezzle", threads: 0, memoryBytes: 300 });
      }),
  );

  it.effect("counts 0 busy threads when the usage counter went backwards", () =>
    Effect.gen(function* () {
      const { groups } = yield* measure({
        files: { ...baseFiles, [`${CGROUP}${A}/cpu.stat`]: [cpuStat(9_000_000), cpuStat(1_000)] },
      });
      assert.deepStrictEqual(groups?.rows[0], { label: "Sezzle", threads: 0, memoryBytes: 300 });
    }),
  );

  it.effect("reports 0 bytes for a scope whose memory.current cannot be read", () =>
    Effect.gen(function* () {
      const { groups } = yield* measure({
        files: { ...baseFiles, [`${CGROUP}${A}/memory.current`]: [null] },
      });
      assert.deepStrictEqual(
        groups?.rows.find((row) => row.label === "Sezzle"),
        {
          label: "Sezzle",
          threads: 3,
          memoryBytes: 0,
        },
      );
    }),
  );

  it.effect("leaves out a scope whose thread cannot be read", () =>
    Effect.gen(function* () {
      const { groups } = yield* measure({ failedThreads: ["thread-b"] });
      assert.deepStrictEqual(
        groups?.rows.map((row) => row.label),
        ["Sezzle", "b@x.com"],
      );
      assert.deepStrictEqual(groups?.rows[1], { label: "b@x.com", threads: 0, memoryBytes: 0 });
    }),
  );

  it.effect("gives a Codex account no row when its shared scope names no thread", () =>
    Effect.gen(function* () {
      const { groups, reads } = yield* measure({
        providers: [
          provider("codex-c", { email: "c@x.com" }, { driver: ProviderDriverKind.make("codex") }),
        ],
        controlGroups: {
          slice: "/agents.slice",
          scopes: [{ path: SHARED, threadId: undefined, agent: "codex" }],
        },
      });
      assert.isNull(groups);
      assert.deepStrictEqual(reads, []);
    }),
  );

  it.effect("warns once with only a count when reads were swallowed", () =>
    Effect.gen(function* () {
      const warnings: Array<unknown> = [];
      yield* measure({
        files: { ...baseFiles, [`${CGROUP}${A}/memory.current`]: [null] },
        failedThreads: ["thread-b"],
      }).pipe(
        Effect.provide(
          Logger.layer(
            [
              Logger.make(({ logLevel, message }) => {
                if (logLevel === "Warn") warnings.push(message);
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      );
      assert.strictEqual(warnings.length, 1);
      const text = JSON.stringify(warnings);
      assert.include(text, '"failedReads":2');
      for (const secret of ["Sezzle", "a@x.com", "b@x.com", "c@x.com"]) {
        assert.notInclude(text, secret);
      }
    }),
  );

  it.effect("gives two providers on one account a single row", () =>
    Effect.gen(function* () {
      const { groups } = yield* measure({
        providers: [
          provider("claude-sezzle", { organizationName: "Sezzle" }),
          provider("claude-b", { organizationName: "Sezzle" }),
        ],
      });
      assert.deepStrictEqual(groups, {
        kind: "account",
        rows: [{ label: "Sezzle", threads: 3, memoryBytes: 400 }],
      });
    }),
  );

  it.effect("is null off Linux without reading anything", () =>
    Effect.gen(function* () {
      const { groups, reads } = yield* measure({ platform: "darwin" });
      assert.isNull(groups);
      assert.deepStrictEqual(reads, []);
    }),
  );

  it.effect("is null when the agent control groups are unavailable", () =>
    Effect.gen(function* () {
      const { groups, reads } = yield* measure({ controlGroups: "none" });
      assert.isNull(groups);
      assert.deepStrictEqual(reads, []);
    }),
  );
});

describe("withSampledAccounts", () => {
  const sample: Measured<HostView> = {
    value: {
      host: "devbox",
      platform: "linux",
      cores: { total: 1, busy: 0, perCore: [0] },
      memory: { totalBytes: 1, usedBytes: 0, agentsBytes: null },
      disk: { usedFraction: null },
      load1: 0,
      jobs: [],
      groups: null,
    },
    source: "host",
    observedAt: "2026-12-14T12:00:00.000Z" as Measured<HostView>["observedAt"],
    budgetSeconds: 30,
    sources: [],
  };
  const accounts = {
    kind: "account",
    rows: [{ label: "Sezzle", threads: 1, memoryBytes: 5 }],
  } as const;

  it.effect("adds the account rows to the machine sample", () =>
    Effect.gen(function* () {
      const result = yield* withSampledAccounts(Effect.succeed(sample), Effect.succeed(accounts));
      assert.deepStrictEqual(result.value?.groups, accounts);
    }),
  );

  it.effect("leaves the machine sample intact when the account reader fails", () =>
    Effect.gen(function* () {
      const result = yield* withSampledAccounts(
        Effect.succeed(sample),
        Effect.die({ _tag: "AccountReaderBroke" }),
      );
      assert.deepStrictEqual(result, sample);
    }),
  );

  it.effect("leaves the machine sample intact when the account reader hangs", () =>
    Effect.gen(function* () {
      const fiber = yield* withSampledAccounts(Effect.succeed(sample), Effect.never).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(yield* Fiber.join(fiber), sample);
    }),
  );

  it.effect("logs the error tag but nothing about the accounts when the reader fails", () =>
    Effect.gen(function* () {
      const warnings: Array<unknown> = [];
      yield* withSampledAccounts(
        Effect.succeed(sample),
        Effect.die({ _tag: "AccountReaderBroke", label: "Sezzle" }),
      ).pipe(
        Effect.provide(
          Logger.layer(
            [
              Logger.make(({ logLevel, message }) => {
                if (logLevel === "Warn") warnings.push(message);
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      );
      const text = JSON.stringify(warnings);
      assert.include(text, "AccountReaderBroke");
      assert.notInclude(text, "Sezzle");
    }),
  );
});
