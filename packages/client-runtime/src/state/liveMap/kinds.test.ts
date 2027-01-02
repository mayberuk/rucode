import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RemoteThread } from "@t3tools/contracts/coordinator";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { recordServerClock } from "../../clock.ts";
import { presentThreadShell } from "../models.ts";
import { v2ThreadShell } from "../orchestrationV2TestFixtures.ts";
import { liveHelpers } from "./helper.ts";
import { countMap, MAP_SOURCES } from "./kinds.ts";
import { buildMap, type MapSource, reuseMap, visibleMap } from "./model.ts";
import type { LiveMapCoordinator, LiveMapState } from "./state.ts";
import { isUnfinishedChat, waitsOnChats } from "./waiting.ts";

const desk = EnvironmentId.make("desk");
const attic = EnvironmentId.make("attic");
const away = EnvironmentId.make("away");

const chat = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
  environmentId = desk,
) =>
  presentThreadShell(environmentId, {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: id,
    ...overrides,
  });

const coordinator = (overrides: Partial<LiveMapCoordinator> = {}): LiveMapCoordinator => ({
  environmentId: desk,
  threadId: ThreadId.make("mcp:launch:lead"),
  name: "Garden",
  remoteThreads: [],
  remoteThreadTotal: 0,
  feedReadable: true,
  ...overrides,
});

const server = (environmentId: EnvironmentId): LiveMapState["servers"][number] => ({
  environmentId,
  label: environmentId,
  machine: "server",
  contact: "live",
  since: null,
  sendsFollowers: true,
  chiefAnswered: true,
  coordinatorsAnswered: true,
});

const stateOf = (overrides: Partial<LiveMapState> = {}): LiveMapState => ({
  chats: [],
  coordinators: [],
  chief: null,
  servers: [server(desk), server(attic)],
  projects: new Map(),
  workspaceNames: new Map(),
  asks: new Set(),
  done: new Set(),
  helpers: new Map(),
  ...overrides,
});

const report = (environmentId: EnvironmentId, id: string): RemoteThread => ({
  environmentId,
  environmentLabel: environmentId,
  threadId: ThreadId.make(id),
  title: id,
  stage: null,
  waitingOn: null,
  question: null,
  pullRequests: [],
  spendUsd: null,
  reportedAt: "2026-06-20T00:00:00.000Z",
});

const runBy = { overseenByThreadId: ThreadId.make("mcp:launch:lead") };
const build = (state: LiveMapState) => buildMap(state, MAP_SOURCES);
const ends = (map: ReturnType<typeof build>) => map.links.map(({ from, to }) => [from, to]);
const chief = { environmentId: desk, threadId: ThreadId.make("mcp:launch:chief"), on: true };

describe("MAP_SOURCES", () => {
  it("never gives a card an id that a column's list is keyed by", () => {
    const map = build(
      stateOf({
        chats: [chat("mcp:launch:abc"), chat("mcp:launch:chief")],
        chief,
        coordinators: [coordinator()],
      }),
    );

    expect(map.nodes.size).toBeGreaterThan(2);
    for (const node of map.nodes.values()) expect(node.id.startsWith(`${node.kind}:`)).toBe(true);
  });

  it("finds a chat by its project and by its machine", () => {
    const launched = chat("mcp:launch:abc");
    const map = build(
      stateOf({
        chats: [launched],
        projects: new Map([[`${desk}:${launched.projectId}`, "Orchard shed"]]),
        servers: [{ ...server(desk), label: "Greenhouse" }],
      }),
    );
    const found = (query: string) => [...visibleMap(map, { needsYou: false, query }).nodes.keys()];

    expect(found("orchard")).toEqual([`chat:${desk}:mcp:launch:abc`]);
    expect(found("greenhouse")).toEqual([`chat:${desk}:mcp:launch:abc`]);
  });

  it("places every driver under its coordinator, past the 100 its snapshot lists", () => {
    const ids = Array.from({ length: 130 }, (_, index) => `mcp:launch:${index}`);
    const map = build(
      stateOf({
        chats: ids.map((id) => chat(id, runBy)),
        coordinators: [
          coordinator({
            remoteThreads: ids.slice(0, 100).map((id) => report(desk, id)),
            remoteThreadTotal: 130,
          }),
        ],
      }),
    );

    expect(new Set(map.children.get("coordinator:desk"))).toEqual(
      new Set(ids.map((id) => `chat:desk:${id}`)),
    );
    expect(map.children.get("talk")).toBeUndefined();
  });

  it("makes one node for Chief's chat and one for a coordinator's chat", () => {
    const map = build(
      stateOf({
        chats: [chat("mcp:launch:chief"), chat("mcp:launch:lead")],
        coordinators: [coordinator()],
        chief,
      }),
    );

    expect([...map.nodes.values()].map(({ kind }) => kind).sort()).toEqual([
      "chief",
      "coordinator",
    ]);
    expect(map.children.get("talk")).toBeUndefined();
    expect(ends(map)).toEqual([["chief:node", "coordinator:desk"]]);
  });

  it("keeps a followed chat in the talk column, with a line from the coordinator", () => {
    const followed = chat("mcp:launch:abc", {
      followedByThreadId: ThreadId.make("mcp:launch:lead"),
    });
    const map = build(stateOf({ chats: [followed], coordinators: [coordinator()] }));

    expect(map.children.get("talk")).toEqual(["chat:desk:mcp:launch:abc"]);
    expect(map.links.map(({ id }) => id)).toEqual([
      "coordinator:coordinator:desk->chat:desk:mcp:launch:abc",
    ]);
  });

  it("draws Chief's line to a chat it launched on another server that nobody runs", () => {
    const launchedFrom = { environmentId: desk, threadId: chief.threadId };
    const state = stateOf({
      chats: [
        chat("mcp:launch:abc", { launchedFrom }, attic),
        chat("mcp:launch:driven", { launchedFrom, ...runBy }),
      ],
      coordinators: [coordinator()],
      chief,
    });

    expect(ends(build(state))).toEqual([
      ["chief:node", "chat:attic:mcp:launch:abc"],
      ["chief:node", "coordinator:desk"],
    ]);
    expect(ends(build({ ...state, chief: { ...chief, on: false } }))).toEqual([]);
  });

  it("nests a chain of launched chats one step, under the topmost one", () => {
    const launched = (id: string, from: string) =>
      chat(id, { launchedFrom: { threadId: ThreadId.make(from) } });
    const map = build(
      stateOf({
        chats: [chat("mcp:a"), launched("mcp:b", "mcp:a"), launched("mcp:c", "mcp:b")],
      }),
    );

    expect(map.children.get("talk")).toEqual(["chat:desk:mcp:a"]);
    expect(new Set(map.children.get("chat:desk:mcp:a"))).toEqual(
      new Set(["chat:desk:mcp:b", "chat:desk:mcp:c"]),
    );
  });

  it("makes a card for a coordinator it has no feed for", () => {
    const map = build(
      stateOf({
        chats: [
          chat("mcp:launch:driver", runBy),
          chat("mcp:launch:abc", {
            followedFrom: { environmentId: away, name: "Orchard", runs: true },
          }),
        ],
      }),
    );

    expect(map.children.get("coordinator:desk")).toEqual(["chat:desk:mcp:launch:driver"]);
    expect(map.children.get("coordinator:away")).toEqual(["chat:desk:mcp:launch:abc"]);
    expect(map.nodes.get("coordinator:away")?.words).toBe("Orchard");
  });

  it("makes report rows only for machines without a connection", () => {
    const map = build(
      stateOf({
        coordinators: [
          coordinator({
            remoteThreads: [report(attic, "mcp:launch:done"), report(away, "mcp:launch:far")],
          }),
        ],
      }),
    );

    expect(map.children.get("coordinator:desk")).toEqual(["report:away:mcp:launch:far"]);
  });

  it("keeps a helper's asking report under its parent's, without counting it for the person", () => {
    const asking = {
      ...report(away, "helper"),
      parentThreadId: ThreadId.make("driver"),
      question: "Which shed?",
    };
    const reported = (...remoteThreads: ReadonlyArray<RemoteThread>) =>
      build(stateOf({ coordinators: [coordinator({ remoteThreads })] }));

    const nested = reported(report(away, "driver"), asking);
    expect(nested.children.get("report:away:driver")).toEqual(["report:away:helper"]);
    expect([...visibleMap(nested, { needsYou: true, query: "" }).nodes.keys()]).toEqual([]);
    expect(reported(asking).children.get("coordinator:desk")).toEqual(["report:away:helper"]);
  });

  it("leaves out the report of a finished thread", () => {
    const map = build(
      stateOf({
        coordinators: [
          coordinator({
            remoteThreads: [
              { ...report(away, "over"), stage: "done" },
              { ...report(away, "asks"), stage: "done", question: "Ship it?" },
              { ...report(away, "held"), stage: "paused" },
            ],
          }),
        ],
      }),
    );

    expect(map.children.get("coordinator:desk")).toEqual(["report:away:asks", "report:away:held"]);
  });

  it("ignores a follower only once its server has answered that it has no coordinator", () => {
    const followed = chat("mcp:launch:abc", {
      followedFrom: { environmentId: attic, name: "Orchard", runs: true },
    });
    const withAttic = (overrides: Partial<LiveMapState["servers"][number]>) =>
      build(
        stateOf({ chats: [followed], servers: [server(desk), { ...server(attic), ...overrides }] }),
      );

    const answered = withAttic({});
    expect([...answered.nodes.keys()]).toEqual(["chat:desk:mcp:launch:abc"]);
    expect(answered.children.get("talk")).toEqual(["chat:desk:mcp:launch:abc"]);
    for (const unknown of [
      { contact: "offline" as const },
      { contact: "connecting" as const },
      { coordinatorsAnswered: false },
    ]) {
      expect(withAttic(unknown).children.get("coordinator:attic")).toEqual([
        "chat:desk:mcp:launch:abc",
      ]);
    }
  });

  it("finds a coordinator by its workspace's name and by its own", () => {
    const map = build(
      stateOf({ coordinators: [coordinator()], workspaceNames: new Map([[desk, "Orchard"]]) }),
    );
    const found = (query: string) => [...visibleMap(map, { needsYou: false, query }).nodes.keys()];

    expect(found("orchard")).toEqual(["coordinator:desk"]);
    expect(found("garden")).toEqual(["coordinator:desk"]);
  });

  it("returns the same map when only a chat's status changes", () => {
    const at = (status: OrchestrationV2ThreadShell["status"]) =>
      build(stateOf({ chats: [chat("mcp:launch:abc", { status })] }));
    const first = at("running");

    expect(reuseMap(first, at("completed"))).toBe(first);
  });

  it("places, links, searches and filters the nodes of one more source", () => {
    const pullRequest = (number: number) => ({
      host: "example.test",
      repository: "orchard/shed",
      number,
      url: `https://example.test/orchard/shed/pull/${number}`,
      source: "created" as const,
      linkedAt: "2026-06-20T00:00:00.000Z",
      stack: null,
      snapshot: {
        state: "open" as const,
        title: `Change ${number}`,
        headBranch: `change-${number}`,
        baseBranch: "main",
        isDraft: false,
        updatedAt: null,
        syncedAt: "2026-06-20T00:00:00.000Z",
      },
    });
    const pullRequests: MapSource<LiveMapState> = (state) => {
      const found = state.chats.flatMap((shell) =>
        shell.pullRequests
          .filter(({ snapshot }) => snapshot?.state === "open")
          .map(({ number }) => {
            const chatId = `chat:${shell.environmentId}:${shell.id}`;
            return {
              chatId,
              node: {
                id: `pull:${number}`,
                column: "talk" as const,
                parent: chatId,
                needsYou: number === 7,
                words: `pull request ${number}`,
                order: number,
              },
            };
          }),
      );
      return {
        nodes: found.map(({ node }) => node),
        links: found.map(({ chatId, node }) => ({ from: chatId, to: node.id })),
      };
    };
    const map = buildMap(
      stateOf({
        chats: [
          chat("mcp:launch:abc", { pullRequests: [pullRequest(3)] }),
          chat("mcp:launch:driver", { ...runBy, pullRequests: [pullRequest(7)] }),
        ],
        coordinators: [coordinator()],
      }),
      { ...MAP_SOURCES, pull: pullRequests },
    );

    expect(map.children.get("chat:desk:mcp:launch:abc")).toEqual(["pull:3"]);
    expect(map.children.get("chat:desk:mcp:launch:driver")).toEqual(["pull:7"]);
    expect(map.nodes.get("chat:desk:mcp:launch:driver")?.parent).toBe("coordinator:desk");
    expect(ends(map)).toContainEqual(["chat:desk:mcp:launch:driver", "pull:7"]);
    for (const filter of [
      { needsYou: false, query: "request 7" },
      { needsYou: true, query: "" },
    ]) {
      expect([...visibleMap(map, filter).nodes.keys()].sort()).toEqual([
        "chat:desk:mcp:launch:driver",
        "coordinator:desk",
        "pull:7",
      ]);
    }
  });
});

describe("waitsOnChats", () => {
  const waits = (state: LiveMapState, nodeId: string) =>
    waitsOnChats(build(state), state, nodeId, (environmentId, threadId) =>
      isUnfinishedChat({
        chat:
          state.chats.find(
            (shell) => shell.environmentId === environmentId && shell.id === threadId,
          ) ?? null,
        contact:
          state.servers.find((entry) => entry.environmentId === environmentId)?.contact ?? "live",
        asks: false,
      }),
    );
  const working = { status: "running" as const, latestRunId: RunId.make("run") };
  const lead = "mcp:launch:lead";

  it("waits while a chat it runs works, and not once that finishes", () => {
    const state = (driver: Partial<OrchestrationV2ThreadShell>) =>
      stateOf({
        chats: [chat(lead), chat("mcp:launch:driver", { ...runBy, ...driver })],
        coordinators: [coordinator()],
        chief,
      });

    for (const nodeId of ["coordinator:desk", "chief:node"]) {
      expect(waits(state(working), nodeId)).toBe(true);
      expect(waits(state({ ...working, status: "completed" }), nodeId)).toBe(false);
    }
  });

  it("does not count a chat it only follows", () => {
    const state = stateOf({
      chats: [
        chat("mcp:launch:abc", {
          ...working,
          followedByThreadId: ThreadId.make(lead),
          launchedFrom: { environmentId: desk, threadId: chief.threadId },
        }),
      ],
      coordinators: [coordinator()],
      chief,
    });

    expect(waits(state, "coordinator:desk")).toBe(false);
    expect(waits(state, "chief:node")).toBe(false);
  });

  it("counts a chat Chief runs itself, and a coordinator that works or is out of contact", () => {
    const run = chat("mcp:launch:abc", { ...working, overseenByThreadId: chief.threadId });
    expect(waits(stateOf({ chats: [run], chief }), "chief:node")).toBe(true);
    expect(
      waits(
        stateOf({ chats: [chat(lead, working)], coordinators: [coordinator()], chief }),
        "chief:node",
      ),
    ).toBe(true);
    expect(
      waits(
        stateOf({
          coordinators: [coordinator()],
          chief,
          servers: [{ ...server(desk), contact: "offline" }],
        }),
        "chief:node",
      ),
    ).toBe(true);
  });

  it("uses what the feed knows about drivers it left out", () => {
    const listed = { ...report(attic, "mcp:launch:driver") };
    const state = (remoteThread: RemoteThread, remoteThreadTotal: number) =>
      stateOf({
        chats: [chat("mcp:launch:driver", runBy, attic)],
        coordinators: [coordinator({ remoteThreads: [remoteThread], remoteThreadTotal })],
      });

    expect(waits(state({ ...listed, stage: "done" }, 200), "coordinator:desk")).toBe(false);
    const asking = { ...listed, stage: "done" as const, waitingOn: "A key" };
    expect(waits(state(asking, 200), "coordinator:desk")).toBe(true);
    expect(waits(state(listed, 200), "coordinator:desk")).toBe(true);
    expect(waits(state(listed, 1), "coordinator:desk")).toBe(false);
  });
});

describe("done chats", () => {
  const under = (id: string) => ({
    launchedFrom: { environmentId: desk, threadId: ThreadId.make(id) },
  });

  it("folds a done chat unless a chat under it is unfinished", () => {
    const map = build(
      stateOf({
        chats: [
          chat("mcp:holder"),
          chat("mcp:busy", under("mcp:holder")),
          chat("mcp:ended", under("mcp:holder")),
          chat("mcp:quiet"),
        ],
        done: new Set(["desk:mcp:holder", "desk:mcp:ended", "desk:mcp:quiet"]),
      }),
    );

    expect(map.children.get("talk")).toEqual(["chat:desk:mcp:holder"]);
    expect(map.children.get("chat:desk:mcp:holder")).toEqual(["chat:desk:mcp:busy"]);
    expect(map.children.get("done:chat:desk:mcp:holder")).toEqual(["chat:desk:mcp:ended"]);
    expect(map.children.get("done:talk")).toEqual(["chat:desk:mcp:quiet"]);
  });
});

describe("helpers and machines", () => {
  const helperShell = (id: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) => ({
    environmentId: desk,
    shell: {
      ...v2ThreadShell,
      id: ThreadId.make(id),
      title: id,
      status: "running" as const,
      lineage: {
        rootThreadId: ThreadId.make("mcp:owner"),
        parentThreadId: ThreadId.make("mcp:owner"),
        relationshipToParent: "subagent" as const,
      },
      ...overrides,
    },
  });
  const at = (iso: string) => DateTime.makeUnsafe(iso);

  it("keeps helpers of the present work, and counts the ones it has no thread for", () => {
    const owner = {
      ...chat("mcp:owner", {
        status: "running",
        latestRunId: RunId.make("run"),
        activityRunStartedAt: at("2026-06-20T10:00:00Z"),
      }),
      runningSubagentCount: 3,
    };
    const ended = (id: string, iso: string) =>
      helperShell(id, { status: "completed", latestRunCompletedAt: at(iso) });

    const helpers = liveHelpers(owner, [
      helperShell("one"),
      ended("today", "2026-06-20T10:05:00Z"),
      ended("before", "2026-06-20T09:00:00Z"),
    ]);

    expect(helpers?.named.map(({ title, done }) => [title, done])).toEqual([
      ["one", false],
      ["today", true],
    ]);
    expect(helpers?.unnamed).toBe(2);
    expect(
      liveHelpers({ ...owner, runningSubagentCount: 0 }, [ended("today", "2026-06-20T10:05:00Z")]),
    ).toBeNull();
    const failed = helperShell("failed", {
      status: "failed",
      latestRunCompletedAt: at("2026-06-20T10:05:00Z"),
    });
    expect(
      liveHelpers({ ...owner, runningSubagentCount: 0 }, [failed])?.named.map(({ title }) => title),
    ).toEqual(["failed"]);
  });

  it("keeps a helper whose turn ended with its question open, also once its chat goes on", () => {
    const owner = chat("mcp:owner", {
      status: "running",
      latestRunId: RunId.make("run"),
      activityRunStartedAt: at("2026-06-20T11:00:00Z"),
    });
    const asks = helperShell("asks", {
      status: "completed",
      latestRunCompletedAt: at("2026-06-20T10:05:00Z"),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("question"),
        kind: "user_input",
        blocking: false,
        createdAt: at("2026-06-20T10:04:00Z"),
      },
    });
    expect(liveHelpers(owner, [asks])?.named.map(({ title, done }) => [title, done])).toEqual([
      ["asks", false],
    ]);
    const failed = { ...asks, shell: { ...asks.shell, status: "failed" as const } };
    expect(liveHelpers(owner, [failed])?.named).toHaveLength(1);
  });

  it("keeps a failed helper whose machine's clock runs behind the chat's", () => {
    const sample = (serverTimeMs: number | undefined) =>
      recordServerClock(attic, { serverTimeMs, requestedAtMs: 100_000, receivedAtMs: 100_000 });
    sample(70_000);
    try {
      const owner = {
        ...chat("mcp:owner", {
          status: "running",
          latestRunId: RunId.make("run"),
          activityRunStartedAt: at("2026-06-20T10:00:00Z"),
        }),
        runningSubagentCount: 0,
      };
      const failed = (iso: string) => ({
        ...helperShell("failed", { status: "failed", latestRunCompletedAt: at(iso) }),
        environmentId: attic,
      });
      expect(liveHelpers(owner, [failed("2026-06-20T09:59:40Z")])?.named).toHaveLength(1);
      expect(liveHelpers(owner, [failed("2026-06-20T09:59:20Z")])).toBeNull();
    } finally {
      sample(undefined);
    }
  });

  const crowd = () => {
    const named = (id: string, done: boolean) => ({
      environmentId: desk,
      threadId: ThreadId.make(id),
      title: id,
      createdAt: 0,
      done,
    });
    return build(
      stateOf({
        chats: [
          chat("mcp:launch:chief"),
          chat("mcp:launch:lead"),
          chat("mcp:owner"),
          chat("mcp:ended"),
          chat("mcp:driver", { followedFrom: { environmentId: desk, runs: true } as never }, attic),
        ],
        chief,
        coordinators: [coordinator({ remoteThreads: [report(away, "far"), report(away, "off")] })],
        done: new Set(["desk:mcp:ended"]),
        helpers: new Map([
          ["desk:mcp:owner", { named: [named("one", false), named("two", true)], unnamed: 2 }],
          ["desk:mcp:launch:chief", { named: [named("three", false)], unnamed: 0 }],
        ]),
      }),
    );
  };

  it("stands helpers beside their chat and joins them to it", () => {
    const map = crowd();
    const owner = "chat:desk:mcp:owner";

    expect(new Set(map.children.get(`beside:${owner}`))).toEqual(
      new Set(["helper:desk:one", "helper:desk:two", `helper:more:${owner}`]),
    );
    expect(ends(map)).toContainEqual([owner, "helper:desk:one"]);
    expect(map.children.get("talk")).toEqual([owner]);
  });

  it("counts for each machine the rows and helpers it has, reported ones too", () => {
    const counts = countMap(crowd());

    expect({ ...counts, machines: Object.fromEntries(counts.machines) }).toEqual({
      chats: 5,
      helpers: 4,
      done: 1,
      machines: {
        desk: { chats: 1, helpers: 4 },
        attic: { chats: 1, helpers: 0 },
        away: { chats: 2, helpers: 0 },
      },
    });
  });

  it("lists one machine's rows with Chief and the cards that hold them", () => {
    const seen = visibleMap(crowd(), { needsYou: false, query: "", machine: attic });

    expect(
      [...seen.nodes.values()]
        .filter(({ kind }) => kind !== "helper")
        .map(({ id }) => id)
        .sort(),
    ).toEqual(["chat:attic:mcp:driver", "chief:node", "coordinator:desk"]);
  });
});

describe("isUnfinishedChat", () => {
  const run = { latestRunId: RunId.make("run") };
  const request = (kind: "user_input" | "command") => ({
    ...run,
    status: "running" as const,
    pendingRuntimeRequest: {
      id: "request",
      kind,
      createdAt: v2ThreadShell.createdAt,
    } as never,
  });
  const done = { ...run, status: "completed" as const };
  const unfinished = (
    overrides: Partial<OrchestrationV2ThreadShell>,
    facts: { asks?: boolean; contact?: "connecting" | "offline" } = {},
  ) =>
    isUnfinishedChat({
      chat: chat("mcp:a", overrides),
      contact: facts.contact ?? "live",
      asks: facts.asks ?? false,
    });

  it("counts a chat that waits, asks, failed or is out of contact, and not a finished one", () => {
    expect(unfinished(request("user_input"))).toBe(true);
    expect(unfinished(request("command"))).toBe(true);
    expect(unfinished({ ...run, status: "idle" })).toBe(true);
    expect(unfinished({ ...run, status: "failed" })).toBe(true);
    expect(unfinished(done, { asks: true })).toBe(true);
    expect(unfinished(done, { contact: "connecting" })).toBe(true);
    expect(unfinished(done, { contact: "offline" })).toBe(true);
    expect(unfinished(done)).toBe(false);
    expect(unfinished({})).toBe(false);
  });

  it("counts a report row on its own", () => {
    const state = stateOf({
      coordinators: [coordinator({ remoteThreads: [report(away, "far")] })],
    });
    expect(waitsOnChats(build(state), state, "coordinator:desk", () => false)).toBe(true);
  });
});
