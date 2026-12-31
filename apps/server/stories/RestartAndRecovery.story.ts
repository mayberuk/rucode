import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Server Restart Continuation & Recovery", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "restart-continuation-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels an interrupted turn on startup and automatically continues it when enabled",
    () => {
      const t1 = Thread.ref("restart-auto");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),

        // Server restarts while turn is running -> old run is cancelled, continuation turn starts.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["cancelled", "completed"]),
      );
    },
  );

  it.effect.each([true, false])(
    "retains restart reminders when the interrupted request was kept=%s",
    (kept) => {
      const thread = Thread.ref(`restart-note-native-history-${kept}`);
      const note = Story.projection(thread, (p) => {
        const text = p.messages.at(-1)?.text ?? "";
        assert.equal(text.split("- shell: sleep 600").length - 1, 1);
        assert.equal(text.split("- shell: old-background").length - 1, kept ? 0 : 1);
        if (!kept) assert.isTrue(p.providerTurns.some((turn) => turn.promptDropped === true));
        const notification = p.turnItems.find(
          (item) => item.type === "notification" && item.runId === p.runs.at(-1)?.id,
        );
        assert.equal(notification?.type === "notification" ? notification.detail : undefined, text);
      });
      return Story.make({
        name: `restart-note-native-history-${kept}`,
        continueThreadsAfterServerUpdate: true,
        providers: { codex: { scriptNativeTurnKept: true } },
      })(
        Story.runningTurn(thread, "start old-background"),
        Story.emit(
          Provider.backgroundTasks(thread, [
            {
              taskId: "old-background",
              kind: "command",
              description: "old-background",
              awaited: true,
            },
          ]),
        ),
        Story.emit(Provider.turnCompleted(thread)),
        Story.reconcile("startup"),
        Story.turnStarts(thread, /old-background/),
        Story.emit(Provider.backgroundTasks(thread, [])),
        Story.emit(
          Provider.commandItem(thread, {
            id: "old-finished",
            command: "old-background",
            status: "completed",
          }),
        ),
        Story.emit(Provider.commandItem(thread, { id: "new-open", command: "sleep 600" })),
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.call(Provider.nativeTurnKept, { threadId: thread }),
        Story.succeed(Provider.nativeTurnKept, kept),
        Story.turnStarts(thread, /- shell: sleep 600/),
        note,
        // Another restart before any output must retain the repaired reminder exactly once.
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.call(Provider.nativeTurnKept, { threadId: thread }),
        Story.succeed(Provider.nativeTurnKept, true),
        Story.turnStarts(thread, /- shell: sleep 600/),
        note,
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "next")),
        Story.turnStarts(thread, "next"),
        Story.emit(Provider.turnCompleted(thread)),
      );
    },
  );

  // regression: #63041 the scheduled retry was refused because the dropped turn had ended
  it.effect(
    "starts a continuation again after its provider turn failed with a dropped prompt",
    () => {
      const t1 = Thread.ref("restart-dropped-prompt");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "The provider timed out.",
            class: "transport_error",
            promptDropped: true,
          }),
        ),
        Story.runs(t1, ["cancelled", "failed"]),

        Story.advance("61 seconds"),
        Story.turnStarts(t1),
        Story.runs(t1, ["cancelled", "failed", "running"]),
      );
    },
  );

  it.effect("cancels an interrupted turn without continuing when continuation is disabled", () => {
    const t1 = Thread.ref("restart-disabled");
    return noContinueStory(
      Story.runningTurn(t1, "refactor parser"),

      // Server restarts with continuation disabled -> cancelled, no new startTurn.
      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled"]),
    );
  });

  it.effect(
    "upgrades a cut blocking delegate_task to completionWake=always so it wakes its parent",
    () => {
      const parent = Thread.ref("cut-blocking-parent");
      const waited = Thread.ref("cut-blocking-waited");
      const asyncTask = Thread.ref("cut-blocking-async");
      return autoContinueStory(
        Story.runningTurn(parent, "coordinate tasks"),
        Story.when(
          Thread.delegate(parent, "blocking child", {
            as: waited,
            completionWake: "settled_only",
          }),
        ),
        Story.turnStarts(waited, /blocking child/),

        Story.when(
          Thread.delegate(parent, "async child", {
            as: asyncTask,
            completionWake: "always",
          }),
        ),
        Story.turnStarts(asyncTask, /async child/),

        // Restart cuts parent and both children; blocking child is upgraded to wake its parent.
        Story.reconcile("startup"),
        Story.projection(parent, (p) => {
          const waitedTask = p.subagents.find((task) => task.prompt === "blocking child");
          const asyncSub = p.subagents.find((task) => task.prompt === "async child");
          assert.equal(waitedTask?.completionWake, "always");
          assert.equal(asyncSub?.completionWake, "always");
        }),

        // Answer continuations spawned by startup recovery.
        Story.call(Provider.startTurn, { threadId: parent }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: waited }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: asyncTask }),
        Story.succeed(Provider.startTurn),
      );
    },
  );

  it.effect(
    "continues a cut run ahead of queued follow-ups, leaving queued follow-ups held",
    () => {
      const t1 = Thread.ref("restart-queued");
      return autoContinueStory(
        Story.runningTurn(t1, "first task"),
        Story.when(Thread.queue(t1, "queued follow-up")),
        Story.runs(t1, ["running", "queued"]),

        // Restart cancels run 1 and runs continuation FIRST while keeping the queued follow-up held.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.projection(t1, (p) => {
          const queued = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queued);
          assert.isTrue(queued.queueHeld);
        }),
      );
    },
  );

  it.effect.each([
    { sentBy: "the user", options: {} },
    { sentBy: "a client on return", options: { idleCompaction: "onReturn" as const } },
  ])(
    "[#30206] finishes a restarted /compact from $sentBy before draining its queue in order",
    ({ options }) => {
      const thread = Thread.ref("restart-compact");
      const compaction = [
        Story.call(Provider.compactThread, { threadId: thread, text: "/compact" }),
        Story.succeed(Provider.compactThread),
        Story.emit(Provider.turnRunning(thread)),
      ];
      return autoContinueStory(
        Story.runningTurn(thread, "hello"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "/compact", options)),
        compaction,
        Story.when(Thread.queue(thread, "first")),
        Story.when(Thread.queue(thread, "second")),
        Story.reconcile("startup"),
        compaction,
        Story.advance("1 second"),
        Story.reconcile("startup"),
        compaction,
        Story.projection(thread, (p) => {
          assert.lengthOf(
            p.runs.filter((run) => run.status === "queued" && run.queueHeld),
            2,
          );
        }),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "first"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "second"),
      );
    },
  );

  it.effect("does not continue a run the user already asked to stop before the restart", () => {
    const t1 = Thread.ref("restart-after-stop");
    return autoContinueStory(
      Story.runningTurn(t1, "stop me before restart"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Process dies while interruptTurn is in flight; startup recovery must NOT resume the stopped run.
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.projection(t1, (p) => {
        assert.equal(p.runs.length, 1);
        assert.notEqual(p.runs[0]?.status, "running");
      }),
    );
  });

  it.effect(
    "stops auto-continuing after 3 consecutive process losses even across 22+ minutes",
    () => {
      const t1 = Thread.ref("restart-process-loss-cap");
      return autoContinueStory(
        Story.runningTurn(t1, "long running job"),

        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // The 4th process loss exceeds the continuation cap even outside the 5m loop window.
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "cancelled", "cancelled"]),
      );
    },
  );
});

describe("Spec: Provider Runtime Recovery", () => {
  const story = Story.make({
    name: "runtime-recovery",
    continueThreadsAfterServerUpdate: false,
  });
  const restartHolds = (
    threadId: ThreadId,
    marks: ReadonlyArray<OrchestrationV2Run["queueHeldByRestart"]>,
  ) => [
    Story.projection(threadId, (p) =>
      assert.deepEqual(
        p.runs.map((run) => run.queueHeldByRestart),
        [...marks],
      ),
    ),
    Story.shell(threadId, (shell) =>
      assert.equal(
        shell.messageHeld === true,
        marks.some((mark) => mark !== undefined),
      ),
    ),
  ];

  it.effect(
    "cancels in-flight runs, expires live runtime requests, and stops persisted sessions idempotently on process loss",
    () => {
      const t1 = Thread.ref("recovery-live-request");
      let eventsAfterFirstReconcile = 0;
      return story(
        Story.runningTurn(t1, "run migration"),
        Story.emit(Provider.approvalRequest(t1, { id: "approval-lost" })),
        Story.emit(Provider.userInputRequest(t1, { id: "question-lost" })),

        Story.reconcile("startup"),
        Story.events(t1, (events) => {
          eventsAfterFirstReconcile = events.length;
        }),
        Story.reconcile("startup"),
        Story.events(t1, (events) => {
          assert.equal(events.length, eventsAfterFirstReconcile);
        }),
        Story.runs(t1, ["cancelled"]),
        Story.projection(t1, (p) => {
          const byId = new Map<string, (typeof p.runtimeRequests)[number]>(
            p.runtimeRequests.map((req) => [req.id, req]),
          );
          assert.equal(byId.get("approval-lost")?.status, "expired");
          assert.equal(byId.get("approval-lost")?.responseCapability.type, "not_resumable");
          assert.equal(byId.get("question-lost")?.status, "expired");
          assert.equal(byId.get("question-lost")?.responseCapability.type, "not_resumable");
          assert.isTrue(p.providerSessions.every((session) => session.status === "stopped"));
        }),
      );
    },
  );

  it.effect("shows a background approval where it was asked and closes it on restart", () => {
    const t1 = Thread.ref("recovery-background-approval");
    return story(
      Story.runningTurn(t1, "clean up in the background"),
      Story.when(Thread.queue(t1, "next")),
      Story.when(Thread.queue(t1, "last")),
      Story.emit(Provider.approvalRequest(t1, { id: "background", background: true })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "next"),
      Story.projection(t1, (p) => {
        assert.equal(p.runtimeRequests[0]?.status, "pending");
        // Clients drop a new item that sorts before the history they loaded, and a queued run's
        // place is still to come.
        const order = p.turnItems.flatMap((item) =>
          item.type === "user_message" || item.type === "approval_request" ? [item.type] : [],
        );
        assert.deepEqual(order, ["user_message", "approval_request", "user_message"]);
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "last"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.reconcile("startup"),
      Story.projection(t1, (p) => {
        const card = p.turnItems.find((item) => item.type === "approval_request");
        assert.equal(p.runtimeRequests[0]?.status, "expired");
        assert.equal(card?.status, "cancelled");
        assert.equal(p.nodes.find((node) => node.id === card?.nodeId)?.status, "cancelled");
      }),
    );
  });

  it.effect("preserves async message-backed questions across startup and shutdown recovery", () => {
    const t1 = Thread.ref("recovery-async-question");
    return story(
      Story.runningTurn(t1, "ask async question"),
      Story.emit(Provider.userInputRequest(t1, { id: "async-q-1", responseMode: "message" })),
      Story.emit(Provider.turnCompleted(t1)),

      // Both shutdown and startup recovery keep async message-backed questions pending.
      Story.reconcile("shutdown"),
      Story.advance("1 second"),
      Story.reconcile("startup"),
      Story.projection(t1, (p) => {
        const question = p.runtimeRequests.find((req) => req.id === "async-q-1");
        assert.isDefined(question);
        assert.equal(question.status, "pending");
        assert.equal(question.responseCapability.type, "message");
      }),
    );
  });

  it.effect(
    "terminalizes stale running background commands on settled runs during recovery",
    () => {
      const t1 = Thread.ref("recovery-stale-bg");
      return story(
        Story.runningTurn(t1, "start background watcher"),
        Story.emit(
          Provider.commandItem(t1, {
            id: "bg-cmd-stale",
            command: "npm run watch",
            status: "running",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        Story.reconcile("startup"),
        Story.projection(t1, (p) => {
          const cmd = p.turnItems.find((item) => item.id === "bg-cmd-stale");
          assert.isDefined(cmd);
          assert.notEqual(cmd.status, "running");
        }),
      );
    },
  );

  it.effect(
    "leaves delegated tasks on a settled parent to their own child threads after process loss",
    () => {
      const parent = Thread.ref("recovery-deleg-parent");
      const child = Thread.ref("recovery-deleg-child");
      return story(
        Story.runningTurn(parent, "spawn worker"),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        // Startup recovery cancels the child's run, which settles the child and wakes the parent.
        Story.reconcile("startup"),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(child, ["cancelled"]),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.status, "completed");
          assert.notEqual(p.subagents[0]?.status, "running");
        }),
      );
    },
  );

  it.effect("holds queued messages across process loss until explicitly resumed", () => {
    const t1 = Thread.ref("recovery-queued-hold");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "queued-after-crash")),
      Story.when(Thread.queue(t1, "later follow-up")),

      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled", "queued:held", "queued:held"]),
      restartHolds(t1, [undefined, "unsent", "unsent"]),
      Story.reconcile("startup"),
      restartHolds(t1, [undefined, "unsent", "unsent"]),

      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "queued-after-crash"),
      restartHolds(t1, [undefined, undefined, undefined]),

      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
      Story.runs(t1, ["cancelled", "interrupted", "queued:held"]),
      restartHolds(t1, [undefined, undefined, undefined]),
    );
  });

  it.effect("marks a prompt the agent may have received, but not one Stop already held", () => {
    const t1 = Thread.ref("recovery-maybe-sent");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "held by stop")),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),

      // A send from the web would release the message Stop held.
      Story.when(Thread.send(t1, "starting", { creationSource: "server" })),
      Story.call(Provider.startTurn, { threadId: t1, text: "starting" }),
      Story.runs(t1, ["interrupted", "queued:held", "running"]),

      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),
      restartHolds(t1, [undefined, undefined, "maybe-sent"]),
      Story.reconcile("startup"),
      restartHolds(t1, [undefined, undefined, "maybe-sent"]),

      Story.when(Thread.cancelQueued(t1)),
      Story.runs(t1, ["interrupted", "queued:held", "cancelled:held"]),
      restartHolds(t1, [undefined, undefined, undefined]),
    );
  });

  it.effect.each([
    { cutBy: "a restart", restarted: true },
    { cutBy: "the provider", restarted: false },
  ])("holds a steer whose turn was cancelled by $cutBy", ({ restarted }) => {
    const t1 = Thread.ref("recovery-cut-steer");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.steer(t1, "steered")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "steered" }),
      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
      Story.succeed(Provider.steerTurn),
      restarted ? Story.reconcile("startup") : Story.emit(Provider.turnCancelled(t1)),
      Story.runs(t1, ["cancelled", "queued:held"]),
      restartHolds(t1, [undefined, restarted ? "maybe-sent" : undefined]),
    );
  });

  it.effect("holds a launch notice cut by a restart without a mark, as no chat shows it", () => {
    const t1 = Thread.ref("recovery-cut-notice");
    return Story.make({
      name: "runtime-recovery-receipts",
      continueThreadsAfterServerUpdate: false,
      providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
    })(
      Story.runningTurn(t1, "coordinate"),
      Story.when(
        Thread.queue(t1, "launch completed", {
          createdBy: "agent",
          creationSource: "server",
          notification: {
            source: { kind: "system", launchedThreadId: Thread.ref("launched") },
            outcome: "completed",
            summary: "Launched thread completed",
          },
        }),
      ),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
      Story.succeed(Provider.steerTurn),
      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled", "queued:held"]),
      restartHolds(t1, [undefined, undefined]),
    );
  });

  it.effect(
    "closes the long-chat notice once, without counting as activity or reaching a fork",
    () => {
      const t1 = Thread.ref("long-chat-notice");
      const fork = Thread.ref("long-chat-notice-fork");
      let before: OrchestrationV2AppThread | undefined;
      let closed: OrchestrationV2AppThread | undefined;
      return story(
        Story.runningTurn(t1, "active"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          before = p.thread;
          assert.isUndefined(before.longChatNoticeClosedAt);
        }),

        Story.advance("1 minute"),
        Story.when(Thread.updateMetadata(t1, { closeLongChatNotice: true })),
        Story.projection(t1, (p) => {
          closed = p.thread;
          assert.isDefined(closed.longChatNoticeClosedAt);
          assert.deepEqual(closed.updatedAt, before?.updatedAt);
        }),
        Story.advance("1 minute"),
        Story.when(Thread.updateMetadata(t1, { closeLongChatNotice: true })),
        Story.projection(t1, (p) => assert.deepEqual(p.thread, closed)),

        Story.when(Thread.fork(t1, fork)),
        Story.projection(fork, (p) => assert.isUndefined(p.thread.longChatNoticeClosedAt)),
      );
    },
  );

  it.effect("settles a native subagent's child thread when its provider process is gone", () => {
    const parent = Thread.ref("recovery-native-subagent-parent");
    const child = Thread.ref("recovery-native-subagent-child");
    return story(
      Story.runningTurn(parent, "audit adapters in background"),
      Story.emit(
        Provider.nativeChild(parent, {
          child,
          status: "running",
        }),
      ),
      Story.emit(Provider.turnCompleted(parent, { childTurnsContinue: true })),

      Story.reconcile("startup"),
      Story.projection(parent, (p) => {
        const subagent = p.subagents[0];
        assert.isDefined(subagent);
        assert.notEqual(subagent.status, "running");
      }),
      Story.projection(child, (p) => {
        assert.isTrue(p.nodes.every((node) => node.status !== "running"));
        assert.isTrue(p.turnItems.every((item) => item.status !== "running"));
      }),
    );
  });
});

describe("Regressions: Restart Continuation", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-regressions",
    continueThreadsAfterServerUpdate: true,
  });

  it.effect(
    "[PR #27222] chains continuation across repeated restarts and never duplicates or cancels a completed run",
    () => {
      const t1 = Thread.ref("chained-restart-cont");
      return autoContinueStory(
        Story.runningTurn(t1, "long analysis"),

        // First restart -> continuation #1 starts and is running when a second restart hits.
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // Second restart -> server chains continuation #2 cleanly and completes.
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        // Shutdown/startup after completion never cancels or duplicates the completed run.
        Story.advance("1 second"),
        Story.reconcile("shutdown"),
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "completed"]),
      );
    },
  );
});

describe("Spec: a first prompt cut off while it is handed to the provider", () => {
  const story = Story.make({
    name: "restart-prompt-handoff",
    continueThreadsAfterServerUpdate: true,
    providers: { codex: { driver: "codex", marksPromptHandoff: true } },
  });
  const firstSend = (threadId: ThreadId) => [
    Story.when(Thread.create(threadId)),
    Story.when(Thread.send(threadId, "first")),
    Story.call(Provider.startTurn, { threadId, text: "first" }),
  ];
  const held = (threadId: ThreadId, mark: OrchestrationV2Run["queueHeldByRestart"]) => [
    Story.runs(threadId, ["queued:held"]),
    Story.projection(threadId, (p) => assert.equal(p.runs[0]?.queueHeldByRestart, mark)),
  ];

  it.effect("sends it by itself after a restart that came before the provider had it", () => {
    const t1 = Thread.ref("handoff-before");
    return story(
      firstSend(t1),
      Story.reconcile("shutdown", { abortInFlightCalls: true }),
      Story.reconcile("startup"),
      Story.turnStarts(t1, "first"),
      Story.runs(t1, ["running"]),
    );
  });

  it.effect("holds it once the provider may have it", () => {
    const t1 = Thread.ref("handoff-after");
    return story(
      firstSend(t1),
      Story.succeed(Provider.startTurn),
      Story.reconcile("shutdown"),
      Story.reconcile("startup"),
      held(t1, "maybe-sent"),
    );
  });

  it.effect("holds an agent-sent prompt once the provider may have it", () => {
    const t1 = Thread.ref("handoff-agent");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "first", { createdBy: "agent", creationSource: "mcp" })),
      Story.call(Provider.startTurn, { threadId: t1 }),
      Story.succeed(Provider.startTurn),
      Story.reconcile("shutdown"),
      Story.reconcile("startup"),
      held(t1, "maybe-sent"),
    );
  });

  it.effect("keeps that record when the turn ends", () => {
    const t1 = Thread.ref("handoff-ended");
    return story(
      Story.runningTurn(t1, "first"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
      Story.projection(t1, (p) => assert.equal(p.attempts[0]?.promptHandoff, "sent")),
    );
  });

  it.effect("holds it as unsent after a crash that came before the provider had it", () => {
    const t1 = Thread.ref("handoff-crash");
    return story(
      firstSend(t1),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      held(t1, "unsent"),
    );
  });
});
