import { assert, describe, it } from "@effect/vitest";
import { AccountKey } from "@t3tools/contracts/accounts";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import {
  attributeRecord,
  homeRelativeFolder,
  usageConsumerOf,
  type RecordAttributionInput,
  type RecordAttribution,
} from "./ledgerAttribution.ts";

const MAIN = AccountKey.make("claude:main:none");
const SPARE = AccountKey.make("claude:spare:none");
const CLAUDE_DEFAULT = ProviderInstanceId.make("claudeAgent");
const CLAUDE_SPARE = ProviderInstanceId.make("claude_account_1");
const THREAD = ThreadId.make("thread-rucode");
const RUCODE = ProjectId.make("project-rucode");
const HOMEBASE = ProjectId.make("project-homebase");
const CHECKOUT = ProjectId.make("project-checkout");

const base: RecordAttributionInput = {
  origin: "transcript",
  textGeneration: false,
  aliasAccountKey: null,
  bindingAccountKey: null,
  session: null,
  directoryInstanceId: null,
  sidechain: false,
  initiative: null,
  otel: null,
  cwd: null,
  projects: [
    { projectId: RUCODE, workspaceRoot: "/home/biruk/dev/rucode" },
    { projectId: CHECKOUT, workspaceRoot: "/home/biruk/dev/rucode/apps/checkout/" },
    { projectId: HOMEBASE, workspaceRoot: "/srv/homebase" },
  ],
  homeDirectory: "/home/biruk",
};

const unattributed: RecordAttribution = {
  accountKey: null,
  providerInstanceId: null,
  threadId: null,
  projectId: null,
  initiative: null,
  folder: null,
  source: "terminal",
};

describe("attributeRecord", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly input: Partial<RecordAttributionInput>;
    readonly expected: Partial<RecordAttribution>;
  }> = [
    {
      name: "a known alias wins over the instance binding",
      input: { aliasAccountKey: MAIN, bindingAccountKey: SPARE },
      expected: { accountKey: MAIN },
    },
    {
      name: "the binding applies when no alias is known",
      input: { bindingAccountKey: SPARE, directoryInstanceId: CLAUDE_SPARE },
      expected: { accountKey: SPARE, providerInstanceId: CLAUDE_SPARE },
    },
    {
      name: "a joined session's attempt instance wins over the directory's",
      input: {
        directoryInstanceId: CLAUDE_DEFAULT,
        session: { threadId: THREAD, projectId: RUCODE, providerInstanceId: CLAUDE_SPARE },
      },
      expected: {
        providerInstanceId: CLAUDE_SPARE,
        threadId: THREAD,
        projectId: RUCODE,
        source: "thread",
      },
    },
    {
      name: "a joined session without an instance falls back to the directory's",
      input: {
        directoryInstanceId: CLAUDE_DEFAULT,
        cwd: "/srv/homebase",
        session: { threadId: THREAD, projectId: null, providerInstanceId: null },
      },
      expected: {
        providerInstanceId: CLAUDE_DEFAULT,
        threadId: THREAD,
        projectId: HOMEBASE,
        source: "thread",
      },
    },
    {
      name: "the thread's project wins over the folder's",
      input: {
        cwd: "/srv/homebase/src",
        session: { threadId: THREAD, projectId: RUCODE, providerInstanceId: null },
      },
      expected: { threadId: THREAD, projectId: RUCODE, source: "thread" },
    },
    {
      name: "the longest containing workspace root names the project",
      input: { cwd: "/home/biruk/dev/rucode/apps/checkout/src" },
      expected: { projectId: CHECKOUT },
    },
    {
      name: "a workspace root matches the folder itself",
      input: { cwd: "/home/biruk/dev/rucode" },
      expected: { projectId: RUCODE },
    },
    {
      name: "a sibling folder sharing a root's prefix is outside it",
      input: { cwd: "/home/biruk/dev/rucode-old" },
      expected: { folder: "~/dev/rucode-old" },
    },
    {
      name: "a folder outside home keeps its path",
      input: { cwd: "/srv/scratch" },
      expected: { folder: "/srv/scratch" },
    },
    {
      name: "the registry's initiative with no thread is a dispatch run",
      input: { initiative: { slug: "account-fleet", rule: "registry-worktree" } },
      expected: { initiative: "account-fleet", source: "dispatch" },
    },
    {
      name: "an orchestrator session is the coordinator, even in a thread",
      input: {
        initiative: { slug: "account-fleet", rule: "registry-orchestrator" },
        session: { threadId: THREAD, projectId: RUCODE, providerInstanceId: null },
      },
      expected: {
        initiative: "account-fleet",
        threadId: THREAD,
        projectId: RUCODE,
        source: "coordinator",
      },
    },
    {
      name: "a pair seat is the coordinator",
      input: { initiative: { slug: "account-fleet", rule: "pair-seat" } },
      expected: { initiative: "account-fleet", source: "coordinator" },
    },
    {
      name: "a sidechain is a subagent before the coordinator rule",
      input: {
        sidechain: true,
        initiative: { slug: "account-fleet", rule: "registry-orchestrator" },
        session: { threadId: THREAD, projectId: RUCODE, providerInstanceId: null },
      },
      expected: {
        initiative: "account-fleet",
        threadId: THREAD,
        projectId: RUCODE,
        source: "subagent",
      },
    },
    {
      name: "a text-generation result comes before every other source",
      input: {
        origin: "sdkResult",
        textGeneration: true,
        sidechain: true,
        session: { threadId: THREAD, projectId: RUCODE, providerInstanceId: null },
      },
      expected: { threadId: THREAD, projectId: RUCODE, source: "textGeneration" },
    },
    {
      name: "an SDK result with nothing attributed is unknown",
      input: { origin: "sdkResult" },
      expected: { source: "unknown" },
    },
    {
      name: "an OTel record takes its initiative attribute as a dispatch run",
      input: { origin: "otel", otel: { initiative: "account-fleet", source: "terminal" } },
      expected: { initiative: "account-fleet", source: "dispatch" },
    },
    {
      name: "an OTel record takes a known source attribute",
      input: { origin: "otel", otel: { initiative: null, source: "coordinator" } },
      expected: { source: "coordinator" },
    },
    {
      name: "an OTel source that is not a literal is unknown",
      input: { origin: "otel", otel: { initiative: null, source: "cron" } },
      expected: { source: "unknown" },
    },
  ];
  it.each(cases)("$name", (testCase) => {
    assert.deepStrictEqual(attributeRecord({ ...base, ...testCase.input }), {
      ...unattributed,
      ...testCase.expected,
    });
  });
});

describe("homeRelativeFolder", () => {
  const cases = [
    { folder: "/home/biruk", home: "/home/biruk", expected: "~" },
    { folder: "/home/biruk/dev/x", home: "/home/biruk/", expected: "~/dev/x" },
    { folder: "/home/biruka/dev", home: "/home/biruk", expected: "/home/biruka/dev" },
    { folder: "C:\\Users\\biruk\\dev", home: "C:\\Users\\biruk", expected: "~\\dev" },
  ];
  it.each(cases)("$folder under $home", ({ folder, home, expected }) => {
    assert.strictEqual(homeRelativeFolder(folder, home), expected);
  });
});

describe("usageConsumerOf", () => {
  const record = {
    initiative: null,
    source: "unknown",
    threadId: null,
    folder: null,
    projectId: null,
  } as const;
  const cases = [
    {
      name: "an initiative wins",
      input: { initiative: "account-fleet", source: "thread", threadId: THREAD },
      expected: {
        kind: "initiative",
        key: "account-fleet",
        threadId: THREAD,
        initiative: "account-fleet",
      },
    },
    {
      name: "a coordinator without an initiative",
      input: { source: "coordinator", threadId: THREAD },
      expected: { kind: "coordinator", key: THREAD, threadId: THREAD, initiative: null },
    },
    {
      name: "a subagent counts toward its parent thread",
      input: { source: "subagent", threadId: THREAD },
      expected: { kind: "thread", key: THREAD, threadId: THREAD, initiative: null },
    },
    {
      name: "titles and commits",
      input: { source: "textGeneration" },
      expected: { kind: "textGeneration", key: "textGeneration", threadId: null, initiative: null },
    },
    {
      name: "a terminal keyed by folder",
      input: { source: "terminal", folder: "~/scratch" },
      expected: { kind: "terminal", key: "~/scratch", threadId: null, initiative: null },
    },
    {
      name: "nothing attributed",
      input: {},
      expected: { kind: "unknown", key: "unknown", threadId: null, initiative: null },
    },
  ] as const;
  it.each(cases)("$name", ({ input, expected }) => {
    assert.deepStrictEqual(usageConsumerOf({ ...record, ...input }), {
      label: null,
      ...expected,
    });
  });
});
