import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import type * as McpInvocationContext from "../../McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { threadNotFound } from "../../threadAccess.ts";
import { THREAD_OUTLINE_NOTE, threadOutlinePage, threadReadHint } from "./threadOutline.ts";

const thread = ThreadId.make("thread:outline");
const at = DateTime.makeUnsafe("2026-03-02T14:05:09.000Z");
const layer = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-thread-outline-",
  name: "thread-outline",
});

type Say =
  | { readonly user: string; readonly run: string; readonly agentFrom?: string }
  | { readonly wake: string; readonly run: string }
  | { readonly notice: string; readonly run: string }
  | { readonly answer: string; readonly run: string };

const turnItem = (threadId: ThreadId, say: Say, ordinal: number): OrchestrationV2TurnItem => {
  const base = {
    id: TurnItemId.make(`${threadId}:item:${ordinal}`),
    threadId,
    runId: RunId.make(`${threadId}:${say.run}`),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const messageId = MessageId.make(`${threadId}:message:${ordinal}`);
  if ("answer" in say) {
    return {
      ...base,
      type: "assistant_message",
      messageId,
      text: say.answer,
      streaming: false,
    };
  }
  if ("notice" in say) {
    return {
      ...base,
      type: "notification",
      source: { kind: "monitor" },
      outcome: "updated",
      summary: say.notice,
      detail: say.notice,
    };
  }
  const sender = "user" in say ? say.agentFrom : undefined;
  return {
    ...base,
    type: "user_message",
    messageId,
    text: "user" in say ? say.user : say.wake,
    attachments: [],
    inputIntent: "turn_start",
    createdBy: "wake" in say || sender !== undefined ? "agent" : "user",
    creationSource: "wake" in say ? "server" : sender !== undefined ? "mcp" : "web",
    ...(sender === undefined ? {} : { senderThreadId: ThreadId.make(sender) }),
  };
};

const seed = (
  says: ReadonlyArray<Say>,
  options: {
    readonly id?: ThreadId;
    readonly title?: string;
    readonly running?: string;
    readonly archived?: boolean;
    readonly deleted?: boolean;
    readonly sessionId?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const id = options.id ?? thread;
    const projected = idleThreadProjection(liveThreadShell(id)).thread;
    const events: Array<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make(`${id}:created`),
        type: "thread.created",
        threadId: id,
        occurredAt: at,
        payload: {
          ...projected,
          title: options.title ?? id,
          archivedAt: options.archived ? at : null,
          deletedAt: options.deleted ? at : null,
        },
      },
    ];
    for (const [index, name] of [...new Set(says.map((say) => say.run))].entries()) {
      const runId = RunId.make(`${id}:${name}`);
      const run: OrchestrationV2Run = {
        id: runId,
        threadId: id,
        ordinal: index + 1,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`${id}:run-message:${index}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: name === options.running ? "running" : "completed",
        requestedAt: at,
        startedAt: at,
        completedAt: name === options.running ? null : at,
        checkpointId: null,
        contextHandoffId: null,
      };
      events.push({
        id: EventId.make(`${runId}:created`),
        type: "run.created",
        threadId: id,
        runId,
        occurredAt: at,
        payload: run,
      });
    }
    for (const [index, say] of says.entries()) {
      const item = turnItem(id, say, index + 1);
      events.push({
        id: EventId.make(item.id),
        type: "turn-item.updated",
        threadId: id,
        occurredAt: at,
        payload: item,
      });
    }
    if (options.sessionId !== undefined) {
      events.push({
        id: EventId.make(`${id}:provider-thread`),
        type: "provider-thread.updated",
        threadId: id,
        occurredAt: at,
        payload: {
          id: ProviderThreadId.make(`${id}:provider-thread`),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: null,
          appThreadId: id,
          ownerNodeId: null,
          nativeThreadRef: {
            driver: ProviderDriverKind.make("codex"),
            nativeId: options.sessionId,
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          contextUsage: null,
          nativeMetadata: null,
          goal: null,
          createdAt: at,
          updatedAt: at,
        },
      });
    }
    yield* sink.write({ events });
  });

const envelope = {
  thread: { threadId: thread, title: "Outline", link: "[Outline](t3-thread://v2/env/outline)" },
  items: [],
};

const outline = (
  options: {
    readonly beforePosition?: number;
    readonly afterPosition?: number;
    readonly limit?: number;
  } = {},
) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const source = yield* threads.getTimelineOutline(thread);
    return threadOutlinePage({ source, envelope, ...options });
  });

it.layer(layer, { excludeTestServices: true })("thread outline entries", (it) => {
  it.effect("pairs each request with its turn's last answer", () =>
    Effect.gen(function* () {
      yield* seed([
        { user: "Add a retry to the upload", run: "a" },
        { answer: "Looking at the upload code.", run: "a" },
        { answer: "Done, uploads retry twice.", run: "a" },
        { user: "Now log each retry", run: "b", agentFrom: "thread:coordinator" },
        { answer: "Retries are logged.", run: "b" },
      ]);
      const page = yield* outline();
      expect(page.outline.entries).toEqual([
        {
          position: 0,
          time: "2026-03-02T14:05Z",
          from: "user",
          ask: "Add a retry to the upload",
          answerPosition: 2,
          answer: "Done, uploads retry twice.",
        },
        {
          position: 3,
          time: "2026-03-02T14:05Z",
          from: "agent",
          sender: "thread:coordinator",
          ask: "Now log each retry",
          answerPosition: 4,
          answer: "Retries are logged.",
        },
      ]);
      expect(page.outline.card).toEqual({
        requests: 2,
        turns: 2,
        startedAt: "2026-03-02T14:05Z",
        first: { position: 0, text: "Add a retry to the upload" },
        latestRequest: { position: 3, text: "Now log each retry" },
        latestAnswer: { position: 4, text: "Retries are logged." },
      });
      expect(page.note).toBe(THREAD_OUTLINE_NOTE);
    }),
  );
});

it.layer(layer, { excludeTestServices: true })("thread outline automatic turns", (it) => {
  it.effect("gives a turn nobody asked for its own entry, without the automatic text", () =>
    Effect.gen(function* () {
      yield* seed(
        [
          { user: "Watch the build", run: "a" },
          { answer: "Watching.", run: "a" },
          { notice: "secret-notice-text", run: "b" },
          { answer: "The build passed.", run: "b" },
          { wake: "secret-wake-text", run: "c" },
          { answer: "Picked up the next item.", run: "c" },
          { wake: "/compact", run: "d" },
          { user: "Thanks", run: "e" },
        ],
        { running: "e" },
      );
      const page = yield* outline();
      expect(page.outline.entries.map(({ time: _time, ...entry }) => entry)).toEqual([
        {
          position: 0,
          from: "user",
          ask: "Watch the build",
          answerPosition: 1,
          answer: "Watching.",
        },
        {
          position: 2,
          from: "system",
          trigger: "monitor",
          answerPosition: 3,
          answer: "The build passed.",
        },
        {
          position: 4,
          from: "system",
          trigger: "server",
          answerPosition: 5,
          answer: "Picked up the next item.",
        },
        { position: 7, from: "user", ask: "Thanks", status: "running" },
      ]);
      expect(page.outline.card?.requests).toBe(2);
      expect(JSON.stringify(page)).not.toContain("secret-");
      expect(JSON.stringify(page)).not.toContain("/compact");
    }),
  );
});

it.layer(layer, { excludeTestServices: true })("thread outline steering", (it) => {
  it.effect("leaves a steered turn's answer on the last request only", () =>
    Effect.gen(function* () {
      yield* seed([
        { user: "Rename the flag", run: "a" },
        { answer: "Renaming now.", run: "a" },
        { user: "Keep the old name as an alias", run: "a" },
        { answer: "Renamed, with the alias.", run: "a" },
      ]);
      const [first, second] = (yield* outline()).outline.entries;
      expect(first).not.toHaveProperty("answer");
      expect(second?.answer).toBe("Renamed, with the alias.");
    }),
  );
});

const noisy = (label: string) => `${label} "quoted"\n\t'and' \\ 🎉🎉 \u001b[31m `.repeat(40);

it.layer(layer, { excludeTestServices: true })("thread outline size", (it) => {
  it.effect("keeps every page under the limit and returns each entry once", () =>
    Effect.gen(function* () {
      yield* seed(
        Array.from({ length: 90 }, (_, index): ReadonlyArray<Say> => [
          { user: noisy(`ask ${index}`), run: `run-${index}` },
          { answer: noisy(`answer ${index}`), run: `run-${index}` },
        ]).flat(),
      );
      const positions: Array<number> = [];
      let beforePosition: number | undefined;
      let pages = 0;
      do {
        const page: Effect.Success<ReturnType<typeof outline>> = yield* outline(
          beforePosition === undefined ? {} : { beforePosition },
        );
        expect(JSON.stringify({ ...envelope, ...page }).length).toBeLessThan(10_000);
        expect(page.outline.card === undefined).toBe(pages > 0);
        expect(page.note).toBe(THREAD_OUTLINE_NOTE);
        for (const entry of page.outline.entries) {
          expect(entry.ask).toContain(`ask ${entry.position / 2} `);
          expect(entry.ask?.isWellFormed()).toBe(true);
        }
        positions.unshift(...page.outline.entries.map((entry) => entry.position));
        beforePosition = page.earlierPosition;
        pages += 1;
      } while (beforePosition !== undefined && pages < 90);
      expect(pages).toBeGreaterThan(2);
      expect(positions).toEqual(Array.from({ length: 90 }, (_, index) => index * 2));

      const forward = yield* outline({ afterPosition: 170, limit: 2 });
      expect(forward.outline.entries.map((entry) => entry.position)).toEqual([172, 174]);
      expect(forward.hasMore).toBe(true);
      expect(forward.outline).not.toHaveProperty("card");
    }),
  );
});

it.layer(layer, { excludeTestServices: true })("thread outline note", (it) => {
  it.effect("opens a request and its answer by following the note literally", () =>
    Effect.gen(function* () {
      yield* seed([
        { user: "First question", run: "a" },
        { answer: "First answer", run: "a" },
        { notice: "checks finished", run: "b" },
        { user: "Second question", run: "c" },
        { answer: "Second answer", run: "c" },
      ]);
      const threads = yield* ThreadManagement.ThreadManagementService;
      const open = (position: number) =>
        threads
          .getTimelinePage(thread, { view: "messages", afterPosition: position - 1, limit: 1 })
          .pipe(
            Effect.map(({ items }) => {
              const item = items[0]?.item;
              return item !== undefined && "text" in item ? item.text : undefined;
            }),
          );
      for (const entry of (yield* outline()).outline.entries) {
        expect(yield* open(entry.position)).toBe(entry.ask);
        expect(yield* open(entry.answerPosition!)).toBe(entry.answer);
      }
    }),
  );
});

it.layer(layer, { excludeTestServices: true })("thread outline redaction", (it) => {
  it.effect("never shows part of a webhook token, even one the read cuts through", () =>
    Effect.gen(function* () {
      const url = `https://t3.example/api/hooks/task/${"SECRETTOKEN".repeat(8)}`;
      yield* seed([{ user: `${" ".repeat(950)}${url}`, run: "a" }]);
      const page = yield* outline();
      expect(page.outline.entries[0]?.ask).toContain("/api/hooks/task/[withheld]");
      expect(JSON.stringify(page)).not.toContain("SECRET");
    }),
  );
});

it("points at the outline only on a long thread's first messages page", () => {
  const base = {
    forAgent: true,
    view: "messages" as const,
    firstPage: true,
    hasEarlier: true,
    runCount: 21,
    totalItems: 100,
  };
  expect(threadReadHint(base)).toContain('view:"outline"');
  for (const change of [
    { forAgent: false },
    { view: "activity" as const },
    { firstPage: false },
    { hasEarlier: false },
    { runCount: 20 },
  ]) {
    expect(threadReadHint({ ...base, ...change })).toBeUndefined();
  }
});

it("says positions moved back when the cursor is past the thread's end", () => {
  const read = {
    forAgent: true,
    view: "messages" as const,
    firstPage: false,
    hasEarlier: false,
    runCount: 1,
    totalItems: 40,
  };
  expect(threadReadHint({ ...read, afterPosition: 40 })).toContain("moved back");
  expect(threadReadHint({ ...read, afterPosition: 39 })).toBeUndefined();
});

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-here"),
  requestNamespace: "outline-session",
  thread: undefined,
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const miss = (id: string) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    return (yield* Effect.flip(
      threadNotFound(threads, scope, ThreadId.make(id), "The thread was not found."),
    )).message;
  });

it.layer(layer, { excludeTestServices: true })("provider session ids", (it) => {
  it.effect("names the one thread a session belongs to, with its link", () =>
    Effect.gen(function* () {
      yield* seed([], { id: ThreadId.make("thread:one"), title: "One", sessionId: "session-one" });
      const message = yield* miss("session-one");
      expect(message).toContain("is a provider session id, not a thread id");
      expect(message).toContain("`thread:one`");
      expect(message).toContain("[One](");
    }),
  );

  it.effect("names every thread sharing a session, up to five, and picks none", () =>
    Effect.gen(function* () {
      for (let index = 0; index < 7; index += 1) {
        yield* seed([], {
          id: ThreadId.make(`thread:shared-${index}`),
          sessionId: "session-shared",
          archived: true,
        });
      }
      const message = yield* miss("session-shared");
      expect(message).toContain("shared by 7 threads");
      expect(message.match(/`thread:shared-\d` \(archived\)/g)).toHaveLength(5);
      expect(message).toContain("and 2 more");
    }),
  );

  it.effect("says nothing new about a deleted thread's session or an unknown id", () =>
    Effect.gen(function* () {
      yield* seed([], {
        id: ThreadId.make("thread:gone"),
        sessionId: "session-gone",
        deleted: true,
      });
      for (const id of ["session-gone", "session-unknown"]) {
        const message = yield* miss(id);
        expect(message).toMatch(/^The thread was not found\./);
        expect(message).not.toContain("thread:gone");
      }
    }),
  );
});
