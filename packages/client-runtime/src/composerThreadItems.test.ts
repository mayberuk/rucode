import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  matchComposerChiefItem,
  matchComposerEnvironmentItems,
  matchComposerProjectItems,
  matchComposerThreadItems,
  typedChiefTag,
  type ComposerProjectCandidate,
  type ComposerThreadCandidate,
} from "./composerThreadItems.ts";
import { settleComposerSearch } from "./composerEditor/triggerContinuation.ts";
import { makeThreadOpenLedger } from "./state/threadSearch.ts";

const environmentId = EnvironmentId.make("env-composer");

it("references projects by their host folder, leaving out other machines, archives and scratch", () => {
  const project: ComposerProjectCandidate = {
    id: ProjectId.make("common"),
    environmentId,
    title: "Common library",
    workspaceRoot: "/work/Shared code",
  };
  const projects = [
    project,
    { ...project, id: ProjectId.make("remote"), environmentId: EnvironmentId.make("other") },
    { ...project, id: ProjectId.make("archived"), archivedAt: "2026-10-01T00:00:00.000Z" },
    { ...project, id: ProjectId.make("scratch"), isScratch: true as const },
  ];
  const expected = [
    {
      id: "project:env-composer:common",
      type: "path",
      path: "/work/Shared code",
      label: "Common library",
      description: "/work/Shared code",
    },
  ];
  expect(matchComposerProjectItems({ projects, environmentId, query: " COMMON " })).toEqual(
    expected,
  );
  expect(matchComposerProjectItems({ projects, environmentId, query: "shared" })).toEqual(expected);
  expect(matchComposerProjectItems({ projects, environmentId, query: "" })).toEqual([]);
  expect(matchComposerProjectItems({ projects, environmentId, query: "missing" })).toEqual([]);

  const crowded = [
    ...["web-a", "web-b", "web-c", "web-d", "web-e"].map((name) => ({
      ...project,
      id: ProjectId.make(name),
      title: name,
      workspaceRoot: `/work/${name}`,
    })),
    { ...project, id: ProjectId.make("web"), title: "Web", workspaceRoot: "/work/site" },
    { ...project, id: ProjectId.make("folder"), title: "Site", workspaceRoot: "/work/web" },
  ];
  expect(
    matchComposerProjectItems({ projects: crowded, environmentId, query: "web" }).map(
      (item) => item.label,
    ),
  ).toEqual(["Web", "Site", "web-a", "web-b", "web-c"]);
});

function shell(
  id: string,
  title: string,
  overrides: Partial<ComposerThreadCandidate> = {},
): ComposerThreadCandidate {
  return {
    environmentId,
    id: ThreadId.make(id),
    title,
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: null,
    opens: null,
    archivedAt: null,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    ...overrides,
  };
}

it("ranks thread mentions like the palette and leaves out subagent, remote-delegate, and departed threads", () => {
  const items = matchComposerThreadItems({
    threadOpens: makeThreadOpenLedger(),
    shells: [
      shell("newer-mid-word", "Remodel the settings page", {
        updatedAt: "2026-10-20T00:00:00.000Z",
      }),
      shell("word", "Fix model picker"),
      shell("subagent", "Model review", {
        lineage: {
          rootThreadId: ThreadId.make("word"),
          parentThreadId: ThreadId.make("word"),
          relationshipToParent: "subagent",
        },
      }),
      shell("remote-delegate", "Model task", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("env-parent"),
          threadId: ThreadId.make("parent"),
          title: "Model task",
        },
      }),
      shell("departed", "Model handoff", {
        handoff: {
          handoffId: "h-1",
          state: "departed",
          environmentId: EnvironmentId.make("env-dest"),
          label: "Dest",
          threadId: ThreadId.make("dest"),
        },
      }),
      shell("other-environment", "Model docs", { environmentId: EnvironmentId.make("env-other") }),
    ],
    environmentId,
    linkedEnvironments: new Map(),
    excludeThreadId: null,
    query: "model",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map((item) => item.thread.threadId)).toEqual(["word", "newer-mid-word"]);
});

it("also offers threads on linked machines, naming the machine, but no other machine's", () => {
  const vps = EnvironmentId.make("env-vps");
  const items = matchComposerThreadItems({
    threadOpens: makeThreadOpenLedger(),
    shells: [
      shell("here", "Deploy script"),
      shell("there", "Deploy script", { environmentId: vps }),
      shell("unlinked", "Deploy notes", { environmentId: EnvironmentId.make("env-unlinked") }),
    ],
    environmentId,
    linkedEnvironments: new Map([[vps, "Hetzner VPS"]]),
    excludeThreadId: null,
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(items.map(({ thread, label, description }) => ({ thread, label, description }))).toEqual([
    { thread: { environmentId, threadId: "here" }, label: "Deploy script", description: "Thread" },
    {
      thread: { environmentId: vps, threadId: "there" },
      label: "Deploy script",
      description: "Thread on Hetzner VPS",
    },
  ]);

  const sameIdItems = matchComposerThreadItems({
    threadOpens: makeThreadOpenLedger(),
    shells: [
      shell("same", "Deploy script"),
      shell("same", "Deploy script", { environmentId: vps }),
    ],
    environmentId,
    linkedEnvironments: new Map([[vps, "Hetzner VPS"]]),
    excludeThreadId: ThreadId.make("same"),
    query: "deploy",
    now: Date.parse("2026-10-23T00:00:00.000Z"),
  });
  expect(sameIdItems.map(({ thread, description }) => ({ thread, description }))).toEqual([
    {
      thread: { environmentId: vps, threadId: "same" },
      description: "Thread on Hetzner VPS",
    },
  ]);
});

it("offers a thread found by a typo only when no other result holds the typed text", () => {
  const offered = (query: string, others: ReadonlyArray<{ label: string; path?: string }>) => {
    const threads = matchComposerThreadItems({
      threadOpens: makeThreadOpenLedger(),
      shells: [shell("attract", "Trial attract demos"), shell("remodel", "Remodel settings")],
      environmentId,
      linkedEnvironments: new Map(),
      excludeThreadId: null,
      query,
      now: Date.parse("2026-10-23T00:00:00.000Z"),
    });
    return settleComposerSearch({
      trigger: { kind: "path", query, rangeStart: 0, rangeEnd: query.length + 1 },
      results: [...threads, ...others],
      isPending: false,
    }).items.map((item) => item.label);
  };
  const file = { label: "index.ts", path: "src/astra/index.ts" };
  const unrelated = { label: "aStreamReader.ts", path: "src/aStreamReader.ts" };
  expect(offered("astra", [file])).toEqual(["index.ts"]);
  expect(offered("astra", [unrelated])).toEqual(["Trial attract demos", "aStreamReader.ts"]);
  // The typo pass also finds text inside a word, which is a real match.
  expect(offered("model", [{ label: "model.ts" }])).toEqual(["Remodel settings", "model.ts"]);
});

describe("matchComposerEnvironmentItems", () => {
  const environments = [
    { environmentId: EnvironmentId.make("env-here"), label: "Laptop", machine: "laptop" },
    { environmentId: EnvironmentId.make("env-vps"), label: "Hetzner VPS", machine: "cloud" },
    { environmentId: EnvironmentId.make("env-mini"), label: "Mac mini", machine: "mac-mini" },
  ] as const;

  it("offers the other machines matching the query, never the composer's own", () => {
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "  vps ",
      }),
    ).toEqual([
      {
        id: "environment:env-vps",
        type: "environment",
        environmentId: "env-vps",
        machine: "cloud",
        label: "Hetzner VPS",
        description: "Machine",
      },
    ]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "lap",
      }),
    ).toEqual([]);
    expect(
      matchComposerEnvironmentItems({
        environments,
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query: "",
      }),
    ).toEqual([]);
    const labelsFor = (label: string, query: string) =>
      matchComposerEnvironmentItems({
        environments: [
          { environmentId: EnvironmentId.make("env-other"), label, machine: "laptop" },
        ],
        linkedEnvironments: new Map(),
        environmentId: EnvironmentId.make("env-here"),
        query,
      }).map((item) => item.label);
    expect(labelsFor("Ada’s MacBook Pro", "ada's")).toEqual(["Ada’s MacBook Pro"]);
    expect(labelsFor("Café Mac", "cafe")).toEqual(["Café Mac"]);
  });
});

it("offers Chief by name in other chats whose server reaches it", () => {
  const desk = EnvironmentId.make("env-desk");
  const chief = { environmentId: desk, threadId: ThreadId.make("chief") };
  const offered = (input: Partial<Parameters<typeof matchComposerChiefItem>[0]>) =>
    matchComposerChiefItem({
      chief,
      environmentId: desk,
      linkedEnvironments: new Map(),
      activeThreadId: ThreadId.make("chat"),
      query: "ch",
      ...input,
    }) !== null;
  expect(offered({})).toBe(true);
  expect(offered({ query: "" })).toBe(false);
  expect(offered({ query: "chat" })).toBe(false);
  expect(offered({ chief: null })).toBe(false);
  expect(offered({ activeThreadId: chief.threadId })).toBe(false);
  expect(offered({ environmentId })).toBe(false);
  expect(offered({ environmentId, linkedEnvironments: new Map([[desk, "Desk"]]) })).toBe(true);
});

it("tags Chief when the name is typed out, never when it is pasted", () => {
  const typed = (previous: string, text: string, cursor = text.length) => {
    const tag = typedChiefTag({ previous, text, cursor });
    return tag && text.slice(tag.start, tag.end);
  };
  expect(typed("Hi @Chief", "Hi @Chief ")).toBe("@Chief");
  expect(typed("@chief", "@chief,")).toBe("@chief");
  expect(typed("@Chief wait", "@Chief  wait", 7)).toBe("@Chief");
  expect(typed("Ask @ now", "Ask @Chief  now", 11)).toBe("@Chief");
  expect(typed("Hi @Chief", "Hi @Chiefs")).toBeNull();
  expect(typed("me@chief", "me@chief ")).toBeNull();
  expect(typed("", "Then I wrote @Chief ")).toBeNull();
  expect(typed("Hi @Chief  ", "Hi @Chief ")).toBeNull();
});
