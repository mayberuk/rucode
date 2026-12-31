import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import * as DateTime from "effect/DateTime";
import { AccountKey } from "@t3tools/contracts/accounts";
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { createRef, Profiler, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  threadState: null as unknown as Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>,
  workflow: null as unknown,
  commandResult: undefined as unknown,
  commandCalls: 0,
}));

vi.mock(import("@t3tools/client-runtime/state/thread-workflows"), async (importOriginal) => ({
  ...(await importOriginal()),
  deriveThreadQueueWorkflowState: (() => state.workflow) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  // The linked environment is connected, but its thread is not in the loaded shell.
  useQuietThreadShell: ((target: { readonly environmentId: string } | null) =>
    target === null || target.environmentId === "environment:linked"
      ? null
      : { title: "Release lead" }) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentLabel: ((environmentId: string | null) =>
    environmentId === "environment:linked" ? "Linked" : null) as never,
}));

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: { tasks: [{ id: "task:webhook", title: "PR dispatcher" }] },
  })) as never,
}));

// Model mention chips read the environment's provider models from its server config.
vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make({
    environment: { platform: { os: "linux" }, capabilities: {} },
    availableEditors: [],
    settings: { providerInstances: {} },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        models: [{ slug: "gpt-6.1", name: "GPT-6.1", isCustom: false, capabilities: {} }],
      },
    ],
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => config) as never,
    },
  };
});

// The thread detail atoms are real, fed by one state atom the test writes.
vi.mock(import("../../state/threads"), async (importOriginal) => {
  const { createEnvironmentThreadDetailAtoms, EMPTY_ENVIRONMENT_THREAD_STATE } =
    await import("@t3tools/client-runtime/state/threads");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  const { makeThreadProjectionFixture } = await import("../../test-fixtures");
  state.threadState = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some(makeThreadProjectionFixture()),
    }),
  ).pipe(Atom.keepAlive);
  return {
    ...(await importOriginal()),
    environmentThreadDetails: createEnvironmentThreadDetailAtoms(() => state.threadState),
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => async () => {
    state.commandCalls += 1;
    return state.commandResult;
  }) as never,
}));

vi.mock(import("../../assets/assetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAssetUrls: ((_environmentId: never, resources: ReadonlyArray<{ attachmentId: string }>) =>
    resources.map((resource) => `https://assets.test/${resource.attachmentId}`)) as never,
}));

import "~/index.css";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";

import { act, render as renderUi } from "../../../test/render";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./QueuedRunsControl";

function setup() {
  state.workflow = null;
  state.commandResult = undefined;
  state.commandCalls = 0;
}

const baseProps = {
  canOperateThread: true,
  environmentId: "environment:test" as never,
  optimisticMessages: [],
  threadId: "thread:test" as never,
  editingRunId: null,
  editBlockedReason: null,
  onEditQueuedRun: () => undefined,
  onCancelEdit: () => undefined,
  timestampFormat: "locale",
  onOpenThread: () => undefined,
  onImageExpand: () => undefined,
} satisfies ComponentProps<typeof QueuedRunsControl>;

async function renderQueue(props: Partial<ComponentProps<typeof QueuedRunsControl>> = {}) {
  return renderUi(<QueuedRunsControl {...baseProps} {...props} />);
}

it.each([
  ["limit", "Waits until 4:25 PM", 16],
  ["limit", "Waits for usage", 13],
  ["pinnedLimit", "Waits for usage", null],
  ["signedOut", "Sign-in needed", null],
  ["backgroundWork", "Finishing work", null],
  ["emptyPool", "No account", null],
] as const)(
  "shows the queued %s until the server reports the run started",
  async (reason, expected, hour) => {
    setup();
    await page.viewport(390, 844);
    const now = new Date(2026, 11, 20, 14);
    using _now = vi.spyOn(Date, "now").mockReturnValue(now.getTime());
    const wait = {
      reason,
      accountKey: AccountKey.make("spare"),
      until: hour ? DateTime.makeUnsafe(new Date(2026, 11, 20, hour, 25)) : null,
      canSpendKept: false,
    };
    state.workflow = {
      activeRun: null,
      queuedRuns: [
        {
          run: { id: "queued", userMessageId: "next", accountWait: wait },
          text: "Finish the work",
          attachments: [],
        },
      ],
    };
    const props = {
      ...baseProps,
      accountNames: {
        accountName: (key: AccountKey) => {
          expect(key).toBe("spare");
          return "Spare";
        },
        pool: "Personal",
        machine: "Laptop",
        pinned: false,
        cause: () => null,
      },
    } as const;
    await using screen = await renderUi(<QueuedRunsControl {...props} />);
    const line = page.getByText(expected, { exact: true });
    await expect.element(line).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Send now" })).not.toBeInTheDocument();
    expect(line.element().getBoundingClientRect().right).toBeLessThanOrEqual(390);
    expect(line.element().scrollWidth).toBeLessThanOrEqual(line.element().clientWidth);
    document.dispatchEvent(new Event("visibilitychange"));
    await expect.element(line).toBeVisible();
    state.workflow = { activeRun: { id: "queued" }, queuedRuns: [] };
    document.dispatchEvent(new Event("visibilitychange"));
    await screen.rerender(<QueuedRunsControl {...props} />);
    await expect.element(line).not.toBeInTheDocument();
  },
);

it("does not re-render while assistant text streams into the thread", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Run the tests next",
        attachments: [],
      },
    ],
  };
  const base = makeThreadProjectionFixture();
  // Each delta replaces only the streaming reply; every other item keeps its identity.
  const timeline = makeStreamingTimelineFixture().visibleTurnItems;
  const thread = (text: string, done = false) => {
    const items = timeline.map((entry) =>
      entry.item.type === "assistant_message" && entry.item.streaming
        ? {
            ...entry,
            item: done
              ? { ...entry.item, text, streaming: false, status: "completed" as const }
              : { ...entry.item, text },
          }
        : entry,
    );
    return AsyncResult.success<EnvironmentThreadState>({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some({
        ...base,
        turnItems: items.map(({ item }) => item),
        visibleTurnItems: items,
      }),
    });
  };
  const registry = AtomRegistry.make();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => registry.dispose());
  registry.set(state.threadState, thread("Hel"));
  let renders = 0;
  await using _screen = await renderUi(
    <RegistryContext.Provider value={registry}>
      <Profiler id="queue" onRender={() => (renders += 1)}>
        <QueuedRunsControl {...baseProps} />
      </Profiler>
    </RegistryContext.Provider>,
  );
  await expect.element(page.getByText("Run the tests next", { exact: true })).toBeVisible();
  const settled = renders;

  await act(() => registry.set(state.threadState, thread("Hello")));
  await act(() => registry.set(state.threadState, thread("Hello there")));
  expect(renders).toBe(settled);

  await act(() => registry.set(state.threadState, thread("Hello there", true)));
  expect(renders).toBeGreaterThan(settled);
});

it("keeps the send shortcut without sending while editing the first queued message", async () => {
  setup();
  const firstRunId = RunId.make("run:first");
  const secondRunId = RunId.make("run:second");
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: firstRunId, userMessageId: "message:first" },
        text: "First follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
      {
        run: { id: secondRunId, userMessageId: "message:second" },
        text: "Second follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  const ref = createRef<QueuedRunsControlHandle>();
  await using screen = await renderQueue({ ref, editingRunId: firstRunId });

  await expect.element(page.getByText("First follow up", { exact: true })).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(true);
  expect(state.commandCalls).toBe(0);

  await screen.rerender(<QueuedRunsControl {...baseProps} ref={ref} editingRunId={secondRunId} />);
  await act(async () => {
    expect(ref.current?.steerNext(false)).toBe(true);
  });
  expect(state.commandCalls).toBe(1);
  const moveDown = page.getByRole("button", { name: "Move down" });
  await expect.element(moveDown).toBeEnabled();
  await screen.rerender(<QueuedRunsControl {...baseProps} canOperateThread={false} />);
  await expect.element(moveDown).not.toBeInTheDocument();
});

const MAY_HAVE_ARRIVED = "RuCode restarted. The agent may not have got this.";
const WAITS = "RuCode restarted. This message waits until you send it.";
const WAIT = "RuCode restarted. These messages wait until you send them.";
const maybeSent = { queueHeld: true, queueHeldByRestart: "maybe-sent" };
const unsent = { queueHeld: true, queueHeldByRestart: "unsent" };
const stopped = { queueHeld: true };

it.each([
  ["may have reached the agent", [maybeSent, unsent], {}, [MAY_HAVE_ARRIVED]],
  ["never left", [unsent, unsent], {}, [WAIT]],
  ["never left, the first being edited", [unsent, unsent], { editing: 0 }, [WAIT]],
  ["is being edited", [maybeSent, stopped], { editing: 0 }, [WAITS]],
  ["is below the collapsed list", [stopped, stopped, stopped, maybeSent], {}, [WAITS]],
  ["is held by Stop", [stopped, stopped], {}, []],
] as const)("says once why a message waits that %s", async (_name, holds, options, lines) => {
  setup();
  await page.viewport(390, 844);
  const runId = (index: number) => RunId.make(`run:${index}`);
  state.workflow = {
    activeRun: null,
    canSendNow: true,
    queuedRuns: holds.map((hold, index) => ({
      run: { id: runId(index), userMessageId: `message:${index}`, ...hold },
      text: "Do the phone page too",
      attachments: [],
      stopBlocksPromotion: false,
    })),
  };
  await using _screen = await renderQueue(
    "editing" in options ? { editingRunId: runId(options.editing) } : {},
  );

  await expect
    .element(page.getByRole("button", { name: "Remove queued message" }).first())
    .toBeVisible();
  const shown = page.getByText(/^RuCode restarted\./).elements();
  expect(shown.map((line) => line.textContent)).toEqual(lines);
  for (const line of shown) {
    const box = line.getBoundingClientRect();
    // A squeezed sentence wraps to several lines.
    expect(box.height).toBeLessThan(24);
    for (const button of line.closest("li")?.querySelectorAll("button") ?? []) {
      expect(button.getBoundingClientRect().top).toBeGreaterThanOrEqual(box.bottom);
      expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(390);
    }
  }
});

it("shows a queued code fragment with its first line's indentation", async () => {
  setup();
  const fragment = "  retries: 3\n  timeout: 30";
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:indented"), userMessageId: "message:indented" },
        text: fragment,
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  const bubble = page.getByText("retries: 3", { exact: false });
  await expect.element(bubble).toBeVisible();
  expect(bubble.element().textContent).toBe(fragment);
});

it.each([
  {
    name: "a forwarded question as a sentence",
    text: JSON.stringify({
      ref: { kind: "coordinator-call", environmentId: "desk-77aa", id: "call_ship" },
      from: "Coordinator",
      text: "Ship today?",
      why: "Reviews are open.",
      options: [{ key: "ship", label: "Ship", means: ["Release it"] }],
      irreversible: false,
    }),
    shown: "A question from Coordinator: Ship today?",
  },
  {
    name: "a notice without the ids Chief reads",
    text: "An answer was not delivered. The person already decided.\n\n[chief-ref]: <desk-77aa>",
    shown: "An answer was not delivered. The person already decided.",
  },
  {
    name: "other JSON as it is",
    text: '{"from":"Coordinator","text":"Ship today?"}',
    shown: '{"from":"Coordinator","text":"Ship today?"}',
  },
])("shows $name in a message RuCode queued", async ({ text, shown }) => {
  setup();
  const message = {
    id: "message:told",
    role: "user",
    text,
    createdBy: "agent",
    creationSource: "server",
    createdAt: DateTime.makeUnsafe("2026-03-20T12:00:00.000Z"),
  };
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:told"), userMessageId: message.id },
        text,
        message,
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  await expect.element(page.getByText("Sent by RuCode")).toBeVisible();
  const row = page.getByRole("listitem", { name: /^Queued message/ });
  await expect.element(row.getByText(shown, { exact: true })).toBeVisible();
  expect(row.element().textContent).not.toMatch(/desk-77aa|call_ship/);
});

it("shows model mentions in a queued message as chips", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:mention"), userMessageId: "message:mention" },
        text: "Compare with model:codex/gpt-6.1 next",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  await expect
    .element(page.getByRole("button", { name: "Model GPT-6.1. Show details" }))
    .toBeVisible();
  await expect
    .element(page.getByText("model:codex/gpt-6.1", { exact: false }))
    .not.toBeInTheDocument();
});
