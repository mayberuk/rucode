import type { AccountPoolBook, AccountPoolSnapshot } from "@t3tools/contracts/accountPools";
import { AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChiefError, type ChiefCard, type ChiefSnapshot } from "@t3tools/contracts/chief";
import type { CoordinatorSnapshot, CoordinatorThreadRecord } from "@t3tools/contracts/coordinator";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { QuestionInboxState } from "@t3tools/contracts/questionInbox";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { SidebarProfile } from "@t3tools/contracts/settings";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import {
  addSecondEnvironment,
  answerRpc,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  fakeDriver,
  type FakeThread,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act } from "../../../test/render";

await installFakeDriver();
const { finishTestAfter, openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");
const { useRightPanelStore } = await import("~/rightPanelStore");
const { readThreadRouteRef, subscribeThreadRouteTarget } =
  await import("~/hooks/useThreadRouteTarget");
const { toastManager } = await import("~/components/ui/toast");

const CHIEF = ThreadId.make("thread-chief");
const CHIEF_REF = { environmentId: ENVIRONMENT_ID, threadId: CHIEF };
const STUDIO = EnvironmentId.make("environment-studio");
const WORKER = ThreadId.make("thread-worker");
const CLAUDE = ProviderInstanceId.make("claudeAgent");
const AT = "2026-12-20T09:00:00.000Z";

const snapshot = (fields: Partial<ChiefSnapshot> = {}): ChiefSnapshot => ({
  chiefThreadId: CHIEF,
  // These cases are about the panel the Bird's-eye view replaces.
  profile: { on: true, createdAt: AT, maySettings: true, notify: "questions", birdsEye: false },
  cards: [],
  comingUp: [],
  done: [],
  finished: [],
  handedOn: [],
  memories: [],
  ...fields,
});
const NO_CHIEF = snapshot({ chiefThreadId: null, profile: null });
const OFF = snapshot({
  profile: { on: false, createdAt: AT, maySettings: true, notify: "questions", birdsEye: false },
});
const DONE = snapshot({
  done: [
    {
      id: "done-1",
      at: AT,
      title: "Filed the restart bug",
      why: "You asked for it",
      from: null,
      to: null,
      environmentId: ENVIRONMENT_ID,
      undo: "available",
    },
  ],
});

const claudeChat = (id: string, title: string, hour: number, extra: Partial<FakeThread> = {}) => ({
  ...threadWithHistory(id, 1, { instanceId: CLAUDE, model: "claude-opus-4-6" }),
  title,
  shell: {
    latestUserMessageAt: DateTime.makeUnsafe(`2026-12-20T0${hour}:00:00.000Z`),
    updatedAt: DateTime.makeUnsafe(`2026-12-20T0${hour}:00:00.000Z`),
  },
  ...extra,
});

/** A coordinator's snapshot that oversees one chat. */
const overseeing = (coordinatorThreadId: ThreadId, threadId: ThreadId) => {
  const unknown = { value: null, source: "unknown", observedAt: AT, budgetSeconds: null };
  return {
    generatedAt: AT,
    coordinatorThreadId,
    sources: [],
    threads: [
      {
        threadId,
        projectId: "project-render",
        title: "Driver work",
        displayName: null,
        worktreePath: null,
        branch: null,
        link: { source: "launched", linkedAt: AT, releasedAt: null, note: null },
        provider: unknown,
        helpers: unknown,
        status: unknown,
        stage: unknown,
        health: "ok",
        group: "on-track",
        waitingOn: unknown,
        nextExpected: unknown,
        spend: unknown,
        run: unknown,
        progress: unknown,
        pullRequests: unknown,
        stageClaim: null,
        hold: null,
        lastHeardAt: AT,
      },
    ],
    calls: {
      open: [],
      reviewedToday: [],
      implementationToday: [],
      counts: { waitsForYou: 0, toReview: 0 },
    },
    rules: [],
    watches: [],
    grant: [],
    standingOrders: [],
    pendingBatch: 0,
    nextBatchAt: null,
    cacheWindow: unknown,
    host: unknown,
    spend: unknown,
    modelMix: unknown,
    flags: { open: 0, latest: [] },
    lastWake: null,
    delegate: unknown,
  } as unknown as CoordinatorSnapshot;
};

const poolsOf = (book: AccountPoolBook) =>
  Stream.concat(
    Stream.make({ book, state: "ready", conversion: null } satisfies AccountPoolSnapshot),
    Stream.never,
  );

async function openChief(
  first: ChiefSnapshot | null,
  options: {
    readonly width?: number;
    /** Replaces the first subscription's stream; later ones send the current snapshot. */
    readonly firstSubscription?: Stream.Stream<ChiefSnapshot, ChiefError>;
    readonly secondSubscription?: Stream.Stream<ChiefSnapshot, ChiefError>;
    /** Pairs further servers before the app opens. */
    readonly pair?: (stack: AsyncDisposableStack) => Promise<void>;
    readonly keepPanelState?: boolean;
    readonly answers?: Record<string, (input: never) => unknown>;
    readonly chats?: ReadonlyArray<FakeThread>;
    readonly providers?: ReadonlyArray<unknown>;
    readonly profiles?: ReadonlyArray<SidebarProfile>;
  } = {},
) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  await page.viewport(options.width ?? 1600, 900);
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());
  if (!options.keepPanelState) {
    useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  }

  let latest = first;
  const listeners = new Set<(next: ChiefSnapshot) => void>();
  const calls = { subscribe: 0, create: [] as unknown[], update: [] as unknown[] };
  const live = Stream.callback<ChiefSnapshot>((queue) =>
    Effect.sync(() => {
      const listener = (next: ChiefSnapshot) => void Queue.offerUnsafe(queue, next);
      listeners.add(listener);
      if (latest !== null) listener({ ...latest });
    }),
  );
  stack.use(
    installFakeEnvironment(
      [{ ...threadWithHistory(CHIEF, 0), title: "Chief chat" }, ...(options.chats ?? [])],
      {
        settings: {
          chiefThreadId: CHIEF,
          ...(options.profiles ? { sidebarProfiles: options.profiles } : {}),
        },
        ...(options.providers ? { providers: options.providers } : {}),
      },
    ),
  );
  const answers: Record<string, (input: never) => unknown> = {
    [WS_METHODS.chiefSubscribe]: () => {
      calls.subscribe += 1;
      const scripted = [options.firstSubscription, options.secondSubscription];
      return scripted[calls.subscribe - 1] ?? live;
    },
    [WS_METHODS.accountsPoolsSubscribe]: () => poolsOf(emptyPoolBook()),
    [WS_METHODS.chiefCreate]: (input: never) => {
      calls.create.push(input);
      return Effect.never;
    },
    ...options.answers,
  };
  for (const [method, handler] of Object.entries(answers)) stack.use(answerRpc(method, handler));
  await options.pair?.(stack);
  const screen = stack.use(await openApp("/chief"));
  const owned = stack.move();
  return {
    router: screen.router,
    calls,
    push: (next: ChiefSnapshot) =>
      act(() => {
        latest = next;
        for (const listener of listeners) listener(next);
      }),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

const header = () => document.querySelector<HTMLElement>("[data-chat-header]");
const panel = () => document.querySelector<HTMLElement>("aside[data-thread-details-panel]");
const composer = () =>
  document.querySelector<HTMLElement>('[data-chat-column] [contenteditable="true"]');
const toggle = () => page.getByRole("button", { name: "Toggle thread details panel" });

async function expectChiefChat() {
  await expect.poll(() => header()?.textContent).toBe("Chief");
}

/** The panel sits wholly to the right of the message box, so it covers none of the conversation. */
async function expectBesideConversation() {
  await expect
    .poll(() => {
      const box = composer()?.getBoundingClientRect();
      const side = panel()?.getBoundingClientRect();
      return box && side ? box.right <= side.left : null;
    })
    .toBe(true);
}

describe("Chief's page", () => {
  it("shows a placeholder until the snapshot arrives", async () => {
    await using chief = await openChief(null);
    await expect.element(page.getByRole("status", { name: "Loading" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Set up Chief" }))
      .not.toBeInTheDocument();

    await chief.push(snapshot());
    await expectChiefChat();
  });

  it("shows why the snapshot could not load and asks again", async () => {
    await using chief = await openChief(NO_CHIEF, {
      firstSubscription: Stream.fail(
        new ChiefError({ reason: "failed", detail: "The store cannot be read." }),
      ),
    });
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("failed: The store cannot be read.");

    await page.getByRole("button", { name: "Try again" }).click();
    await expect.element(page.getByRole("button", { name: "Set up Chief" })).toBeVisible();
    expect(chief.calls.subscribe).toBe(2);
  });

  it("names a server it cannot read before offering set-up there or elsewhere", async () => {
    let asked = 0;
    await using chief = await openChief(NO_CHIEF, {
      pair: async (stack) => {
        stack.use(
          await addSecondEnvironment([threadWithHistory(CHIEF, 0)], {
            environmentId: STUDIO,
            label: "Studio",
            answers: {
              [WS_METHODS.chiefSubscribe]: () =>
                asked++ === 0
                  ? Stream.fail(
                      new ChiefError({ reason: "failed", detail: "The store cannot be read." }),
                    )
                  : Stream.concat(Stream.succeed(snapshot()), Stream.never),
            },
          }),
        );
      },
    });
    const notice = page.getByRole("alert");
    await expect.element(notice.getByText("Studio", { exact: true })).toBeVisible();
    await expect.element(notice.getByText("failed: The store cannot be read.")).toBeVisible();
    await expect
      .element(page.getByText("Setting up here could make a second Chief."))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Set up Chief" })).toBeVisible();

    await page.getByRole("button", { name: "Try again" }).click();
    await expect
      .poll(() => readThreadRouteRef(chief.router))
      .toEqual({ environmentId: STUDIO, threadId: CHIEF });
  });

  it("stops waiting on a server that is retrying its connection", async () => {
    const connect = fakeDriver.connect;
    let attempts = 0;
    using spy = vi.spyOn(fakeDriver, "connect").mockImplementation((entry) => {
      if (entry.target.environmentId !== STUDIO) return connect(entry);
      attempts += 1;
      return attempts === 1
        ? Effect.fail(
            new ConnectionTransientError({ reason: "network", detail: "Studio is asleep." }),
          )
        : Effect.never;
    });
    await using _chief = await openChief(NO_CHIEF, {
      pair: async (stack) => {
        stack.use(await addSecondEnvironment([], { environmentId: STUDIO, label: "Studio" }));
      },
    });
    await expect.poll(() => spy.mock.calls.length >= 2 && attempts, { timeout: 10_000 }).toBe(2);
    const notice = page.getByRole("alert");
    await expect.element(notice.getByText("Studio", { exact: true })).toBeVisible();
    await expect.element(notice.getByText("Studio is asleep.")).toBeVisible();
    await expect.element(page.getByRole("status", { name: "Loading" })).not.toBeInTheDocument();
  });

  it("counts Chief's chat as the open chat", async () => {
    await using chief = await openChief(null);
    const heard: unknown[] = [];
    const stop = subscribeThreadRouteTarget(chief.router, () => {
      heard.push(readThreadRouteRef(chief.router));
    });
    try {
      await chief.push(snapshot());
      await expectChiefChat();
      expect(readThreadRouteRef(chief.router)).toEqual(CHIEF_REF);
      await expect.poll(() => heard.at(-1)).toEqual(CHIEF_REF);
    } finally {
      stop();
    }

    await act(() => {
      toastManager.add({
        type: "info",
        title: "Your typed text was set aside",
        data: { threadRef: CHIEF_REF },
      });
    });
    await expect.element(page.getByText("Your typed text was set aside")).toBeVisible();

    await act(() => chief.router.navigate({ to: "/settings/general" }));
    await expect.element(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
    expect(composer()).not.toBeNull();
  });

  it("says why when it cannot ask again after a lost reply", async () => {
    await using chief = await openChief(OFF, {
      secondSubscription: Stream.fail(
        new ChiefError({ reason: "failed", detail: "The store cannot be read." }),
      ),
      answers: { [WS_METHODS.chiefUpdate]: () => Effect.die("The connection closed") },
    });
    await page.getByRole("button", { name: "Switch on" }).click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("failed: The store cannot be read.");
    await expect.element(page.getByRole("button", { name: "Switch on" })).toBeEnabled();

    await page.getByRole("button", { name: "Try again" }).click();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Switch on" })).toBeEnabled();
    expect(chief.calls.subscribe).toBe(3);
  });

  it("sets Chief up with the chosen provider and then shows its chat", async () => {
    const create: unknown[] = [];
    await using chief = await openChief(NO_CHIEF, {
      answers: {
        [WS_METHODS.chiefCreate]: (input: never) => {
          create.push(input);
          return Effect.succeed(snapshot());
        },
      },
    });
    await page.getByRole("button", { name: "Set up Chief" }).click();
    await expect.poll(() => create).toEqual([{ providerInstanceId: "codex", model: "gpt-5.4" }]);

    await chief.push(snapshot());
    await expectChiefChat();
  });

  it("picks the company account on a work machine whose saved default is the personal one", async () => {
    const environmentId = EnvironmentId.make(ENVIRONMENT_ID);
    const stamp = { at: 1, by: environmentId };
    const personal = AccountPoolKey.make("claude:personal");
    const company = AccountPoolKey.make("claude:acme");
    const office = ProviderInstanceId.make("claude_office");
    const pool = (id: AccountPoolKey, owner: string): AccountPoolBook["pools"][number] => ({
      id,
      provider: "claudeAgent",
      existence: { removed: false, stamp, replacedBy: null },
      settings: {
        name: null,
        owner,
        switchAutomatically: true,
        keep: { _tag: "percent", left: 2 },
        stamp,
      },
    });
    const login = (instanceId: ProviderInstanceId, poolId: AccountPoolKey) => ({
      environmentId,
      instanceId,
      accountKey: null,
      poolId,
      sharesLoginOf: null,
      stamp,
    });
    const create: unknown[] = [];
    await using _chief = await openChief(NO_CHIEF, {
      providers: [CLAUDE_PROVIDER, { ...CLAUDE_PROVIDER, instanceId: office }],
      profiles: [
        {
          id: "work",
          name: "Work",
          icon: "briefcase",
          iconColor: "blue",
          theme: null,
          environmentIds: [environmentId],
          coordinatorEnvironmentId: null,
        },
      ],
      answers: {
        [WS_METHODS.accountsPoolsSubscribe]: () =>
          poolsOf({
            ...emptyPoolBook(),
            pools: [pool(personal, "personal"), pool(company, "org:acme")],
            machineDefaults: [{ environmentId, provider: "claudeAgent", poolId: personal, stamp }],
            instances: [login(CLAUDE, personal), login(office, company)],
          }),
        [WS_METHODS.chiefCreate]: (input: never) => {
          create.push(input);
          return Effect.succeed(snapshot());
        },
      },
    });

    await expect.element(page.getByText(/^Uses Work Claude, /)).toBeVisible();
    await page.getByRole("button", { name: "Change" }).click();
    expect(page.getByRole("radio", { name: /Claude/ }).elements()).toHaveLength(1);
    await page.getByRole("button", { name: "Set up Chief" }).click();
    await expect.poll(() => create).toMatchObject([{ providerInstanceId: "claude_office" }]);
  });

  it("offers only the chats that can be Chief, newest first, and names the chosen one", async () => {
    const archived = claudeChat("thread-archived", "Archived plan", 8);
    const writes: unknown[] = [];
    await using chief = await openChief(NO_CHIEF, {
      providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
      chats: [
        claudeChat("thread-older", "Older plan", 2),
        claudeChat("thread-release", "Release plan", 5),
        claudeChat("thread-helper", "Helper run", 6, {
          providerSubagentOf: ThreadId.make("thread-release"),
        }),
        claudeChat("thread-side", "Side note", 6, { sideChatOf: ThreadId.make("thread-release") }),
        { ...archived, shell: { ...archived.shell, archivedAt: DateTime.makeUnsafe(AT) } },
        claudeChat("thread-driver", "Driver work", 7),
        claudeChat("thread-coordinator", "Desk", 7),
      ],
      answers: {
        [WS_METHODS.coordinatorSubscribe]: () =>
          Stream.concat(
            Stream.succeed(
              overseeing(ThreadId.make("thread-coordinator"), ThreadId.make("thread-driver")),
            ),
            Stream.never,
          ),
        [WS_METHODS.serverUpdateSettings]: (input: never) => {
          writes.push(input);
          return Effect.die("not answered");
        },
      },
    });

    await page.getByRole("button", { name: "Change" }).first().click();
    await page.getByRole("combobox", { name: "Chat" }).click();
    await expect.element(page.getByRole("option", { name: "Release plan" })).toBeVisible();
    await expect
      .poll(() =>
        page
          .getByRole("option")
          .elements()
          .map((option) => option.textContent),
      )
      .toEqual(["New chat", "Driver work", "Release plan", "Older plan"]);
    const stops = page.getByText("The coordinator stops watching it.");
    await page.getByRole("option", { name: "Driver work" }).click();
    await expect.element(stops).toBeVisible();
    await page.getByRole("button", { name: "Change" }).first().click();
    await page.getByRole("combobox", { name: "Chat" }).click();
    await page.getByRole("option", { name: "Older plan" }).click();
    await expect.element(stops).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Use this chat" }).click();

    await expect.poll(() => writes).toMatchObject([{ patch: { chiefThreadId: "thread-older" } }]);
    expect(chief.calls.create).toEqual([]);
  });

  it("offers the chat already called Chief while the coordinator oversees it", async () => {
    const writes: unknown[] = [];
    await using chief = await openChief(NO_CHIEF, {
      providers: [CLAUDE_PROVIDER],
      chats: [
        claudeChat("thread-acting", "Chief", 2),
        claudeChat("thread-release", "Release plan", 5),
        claudeChat("thread-coordinator", "Desk", 7),
      ],
      answers: {
        [WS_METHODS.coordinatorSubscribe]: () =>
          Stream.concat(
            Stream.succeed(
              overseeing(ThreadId.make("thread-coordinator"), ThreadId.make("thread-acting")),
            ),
            Stream.never,
          ),
        [WS_METHODS.serverUpdateSettings]: (input: never) => {
          writes.push(input);
          return Effect.die("not answered");
        },
      },
    });

    await expect.element(page.getByText("Continues your chat “Chief”")).toBeVisible();
    await expect.element(page.getByText("The coordinator stops watching it.")).toBeVisible();
    await page.getByRole("button", { name: "Use this chat" }).click();

    await expect.poll(() => writes).toMatchObject([{ patch: { chiefThreadId: "thread-acting" } }]);
    expect(chief.calls.create).toEqual([]);
  });

  const chiefRowMenu = async (item: string) => {
    await userEvent.click(page.getByRole("button", { name: /^Chief/ }), { button: "right" });
    await userEvent.click(page.getByRole("menuitem", { name: item }));
  };

  it("switches Chief off from its row and says where to switch it on", async () => {
    const update: unknown[] = [];
    await using _chief = await openChief(snapshot(), {
      answers: {
        [WS_METHODS.chiefUpdate]: (input: never) => {
          update.push(input);
          return Effect.succeed(snapshot());
        },
      },
    });
    await expectChiefChat();
    await chiefRowMenu("Switch off Chief");

    await expect.poll(() => update).toEqual([{ on: false }]);
    await expect
      .element(page.getByText("Switch it on again in Settings, Chief and coordinators."))
      .toBeVisible();
  });

  it("keeps Chief until another chat is chosen", async () => {
    const writes: unknown[] = [];
    await using _chief = await openChief(snapshot(), {
      providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
      chats: [
        {
          ...threadWithHistory("thread-release", 1, {
            instanceId: CLAUDE,
            model: "claude-opus-4-6",
          }),
          title: "Release plan",
        },
      ],
      answers: {
        [WS_METHODS.coordinatorSubscribe]: () =>
          Stream.concat(
            Stream.succeed(overseeing(ThreadId.make("thread-desk"), WORKER)),
            Stream.never,
          ),
        [WS_METHODS.serverUpdateSettings]: (input: never) => {
          writes.push(input);
          return Effect.die("not answered");
        },
      },
    });
    await expectChiefChat();
    await chiefRowMenu("Use another chat");

    const dialog = page.getByRole("dialog", { name: "Use another chat" });
    await expect.element(dialog).toBeVisible();
    expect(writes).toEqual([]);
    await expect
      .element(dialog.getByRole("button", { name: "Start a new chat" }))
      .not.toBeInTheDocument();
    await dialog.getByRole("combobox", { name: "Chat" }).click();
    await page.getByRole("option", { name: "Release plan" }).click();
    await dialog.getByRole("button", { name: "Use this chat" }).click();

    await expect.poll(() => writes).toMatchObject([{ patch: { chiefThreadId: "thread-release" } }]);
    // The write is never answered, so the chooser is closed by hand before the next test.
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("switches a switched-off Chief on", async () => {
    const update: unknown[] = [];
    await using chief = await openChief(OFF, {
      answers: {
        [WS_METHODS.chiefUpdate]: (input: never) => {
          update.push(input);
          return Effect.succeed(snapshot());
        },
      },
    });
    await expect.element(page.getByRole("heading", { name: "Switched off" })).toBeVisible();
    expect(composer()).toBeNull();
    expect(readThreadRouteRef(chief.router)).toBeNull();

    await page.getByRole("button", { name: "Switch on" }).click();
    await expect.poll(() => update).toEqual([{ on: true }]);
    await chief.push(snapshot());
    await expectChiefChat();
  });

  it("says how many questions wait while Chief is switched off, here and in Needs you", async () => {
    const card = (id: string, status: ChiefCard["status"] = "open"): ChiefCard => ({
      id,
      kind: "question",
      workspaceId: null,
      from: "Build",
      short: "Ship?",
      text: "Should we ship today?",
      why: "The checks passed.",
      options: [
        { key: "yes", label: "Ship", means: [] },
        { key: "no", label: "Wait", means: [] },
      ],
      otherwise: null,
      askAgainAt: AT,
      irreversible: false,
      refs: [],
      askedAt: AT,
      status,
      laterUntil: null,
      answer: null,
      always: null,
      draft: null,
    });
    const cards = [card("one"), card("two"), card("done", "answered")];
    await using chief = await openChief({ ...OFF, cards });
    const notice = page.getByText("2 questions are waiting. Switch Chief on to see them.");
    await expect.element(notice).toBeVisible();

    await act(() => chief.router.navigate({ to: "/needs-you" }));
    await expect.element(page.getByRole("heading", { name: "Needs you" })).toBeVisible();
    await expect.element(notice).toBeVisible();
    await page.getByRole("link", { name: "Open Chief" }).click();
    await expect.element(page.getByRole("button", { name: "Switch on" })).toBeVisible();

    await chief.push({ ...OFF, cards: [card("one")] });
    await expect
      .element(page.getByText("1 question is waiting. Switch Chief on to see it."))
      .toBeVisible();
    await chief.push(OFF);
    await expect.element(page.getByText(/waiting/)).not.toBeInTheDocument();
  });

  it("shows the next snapshot's state when the reply to switching on is lost", async () => {
    await using chief = await openChief(OFF, {
      answers: { [WS_METHODS.chiefUpdate]: () => Effect.die("The connection closed") },
    });
    await page.getByRole("button", { name: "Switch on" }).click();

    // The server's next snapshot still says off, so the control comes back with no error.
    await expect.poll(() => chief.calls.subscribe).toBe(2);
    await expect.element(page.getByRole("button", { name: "Switch on" })).toBeEnabled();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();

    await chief.push(snapshot());
    await expectChiefChat();
  });

  it("heads Chief's chat with its name only and leaves the message box ready", async () => {
    await using _chief = await openChief(DONE);
    await expectChiefChat();
    await expect.poll(composer).not.toBeNull();
    await userEvent.click(composer()!);
    await userEvent.keyboard("hello");
    expect(composer()!.textContent).toBe("hello");

    await expect.poll(panel).not.toBeNull();
    for (const area of [header()!, panel()!]) {
      expect(area.textContent).not.toMatch(/repository|branch|model/i);
      expect(area.textContent).not.toContain("GPT-5.4");
    }
  });

  it("starts with the panel open beside the conversation in a wide window", async () => {
    await using _chief = await openChief(DONE, { width: 1600 });
    await expectChiefChat();
    await expect.element(page.getByRole("button", { name: /^Done for you/ })).toBeVisible();
    await expectBesideConversation();
  });

  it.each([1360, 1100])(
    "starts with the panel closed at %i px and opens it beside the conversation",
    async (width) => {
      await using _chief = await openChief(DONE, { width });
      await expectChiefChat();
      await expect.element(toggle()).toBeVisible();
      await expect.poll(panel).toBeNull();

      await toggle().click();
      await expect.element(page.getByRole("button", { name: /^Done for you/ })).toBeVisible();
      await expectBesideConversation();
      await userEvent.click(composer()!);
      await expect.element(page.getByRole("button", { name: /^Done for you/ })).toBeVisible();
      await expectBesideConversation();

      await toggle().click();
      await expect.poll(panel).toBeNull();
    },
  );

  it("opens the panel again when a narrow window is widened", async () => {
    await using _chief = await openChief(DONE, { width: 1100 });
    await expectChiefChat();
    await expect.element(toggle()).toBeVisible();
    await expect.poll(panel).toBeNull();

    await page.viewport(1600, 900);
    await expectBesideConversation();
  });

  it("keeps a narrow visit's closed start out of the saved choice", async () => {
    const saved = () => {
      const stored = localStorage.getItem(useRightPanelStore.persist.getOptions().name!);
      return stored === null ? {} : JSON.parse(stored).state.threadPanelVisibilityByThreadKey;
    };
    {
      await using _chief = await openChief(DONE, { width: 1100 });
      await expectChiefChat();
      await expect.element(toggle()).toBeVisible();
      await expect.poll(panel).toBeNull();
      expect(saved()).toEqual({});
    }
    await using _chief = await openChief(DONE, { width: 1600, keepPanelState: true });
    await expectChiefChat();
    await expectBesideConversation();
  });

  it("leaves a panel the person closed closed after a narrow visit", async () => {
    useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
    useRightPanelStore.getState().setThreadPanelOpen(CHIEF_REF, "inline", false);
    await using _chief = await openChief(DONE, { width: 1100, keepPanelState: true });
    await expectChiefChat();
    await expect.element(toggle()).toBeVisible();

    await page.viewport(1600, 900);
    await expect.element(toggle()).toHaveAttribute("aria-pressed", "false");
    await expect.poll(panel).toBeNull();
  });

  it("offers the panel as a sheet called Status on a phone", async () => {
    await using _chief = await openChief(DONE, { width: 390 });
    await expectChiefChat();
    await expect.element(page.getByRole("dialog", { name: "Status" })).not.toBeInTheDocument();

    await toggle().click();
    const sheet = page.getByRole("dialog", { name: "Status" });
    await expect.element(sheet).toBeVisible();
    await expect.element(sheet.getByRole("button", { name: /^Done for you/ })).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(sheet).not.toBeInTheDocument();
  });
});

describe("Chief's panel", () => {
  it("undoes what Chief did and brings a put-off question back", async () => {
    const undo: unknown[] = [];
    const bringBack: unknown[] = [];
    const card = {
      id: "card-1",
      kind: "question",
      short: "Who turns on the limit?",
      workspaceId: null,
      status: "later",
      laterUntil: "2099-01-01T00:00:00.000Z",
    } as unknown as ChiefCard;
    await using _chief = await openChief(snapshot({ ...DONE, cards: [card] }), {
      answers: {
        [WS_METHODS.chiefUndo]: (input: never) => {
          undo.push(input);
          return Effect.succeed(snapshot());
        },
        [WS_METHODS.chiefBringBack]: (input: never) => {
          bringBack.push(input);
          return Effect.succeed(snapshot());
        },
      },
    });
    await expectChiefChat();

    await page.getByRole("button", { name: /^Coming up/ }).click();
    await page.getByRole("button", { name: "Answer now: Who turns on the limit?" }).click();
    await expect.poll(() => bringBack).toEqual([{ cardId: "card-1" }]);

    await page.getByRole("button", { name: /^Done for you/ }).click();
    await page.getByRole("button", { name: "Undo: Filed the restart bug" }).click();
    await expect.poll(() => undo).toEqual([{ doneId: "done-1" }]);
  });

  it("brings the question pressed in the panel to the message box", async () => {
    const card = (id: string, short: string) =>
      ({
        id,
        kind: "question",
        workspaceId: null,
        from: "Compare four models",
        short,
        text: `${short} It costs $17.`,
        why: "The limit is off.",
        options: [{ key: "yes", label: "Yes", means: ["yes"] }],
        otherwise: null,
        askAgainAt: "2099-01-01T00:00:00.000Z",
        irreversible: false,
        refs: [],
        askedAt: AT,
        status: "open",
        laterUntil: null,
        answer: null,
        always: null,
        draft: null,
      }) as unknown as ChiefCard;
    const cards = [card("limit", "Raise the limit?"), card("tests", "Rerun nine tests?")];
    await using _chief = await openChief(snapshot({ cards }));
    await expectChiefChat();
    const strip = (text: string) => page.getByRole("group", { name: text });
    await expect.element(strip("Raise the limit? It costs $17.")).toBeVisible();

    await page.getByRole("button", { name: "Answer now: Rerun nine tests?" }).click();

    await expect.element(strip("Rerun nine tests? It costs $17.")).toBeVisible();
    expect(document.activeElement).toBe(composer());
  });

  it("shows what is under way and what is ready, and opens a ready chat", async () => {
    const unknown = { value: null, source: "unknown", observedAt: AT, budgetSeconds: null };
    const record = {
      threadId: ThreadId.make("thread-fix"),
      projectId: "project-render",
      title: "Fix idle builds",
      link: {
        threadId: ThreadId.make("thread-fix"),
        overseerThreadId: ThreadId.make("thread-coordinator"),
        reason: "launched-by-coordinator",
        createdAt: AT,
        createdBy: "auto",
        releasedAt: null,
      },
      provider: unknown,
      helpers: unknown,
      status: {
        value: { threadStatus: "running", update: "Finding the cause", needs: "nothing" },
        source: "status-tool",
        observedAt: AT,
        budgetSeconds: null,
      },
      stage: unknown,
      health: "ok",
      group: "on-track",
      waitingOn: unknown,
      nextExpected: unknown,
      spend: unknown,
      run: unknown,
      progress: unknown,
      pullRequests: unknown,
      stageClaim: null,
      hold: null,
      lastHeardAt: "2099-01-01T00:00:00.000Z",
    } as unknown as CoordinatorThreadRecord;
    const coordinator = {
      generatedAt: AT,
      coordinatorThreadId: ThreadId.make("thread-coordinator"),
      sources: [],
      threads: [record],
      calls: {
        open: [],
        reviewedToday: [],
        implementationToday: [],
        counts: { waitsForYou: 0, toReview: 0 },
      },
      rules: [],
      watches: [],
      grant: [],
      standingOrders: [],
      pendingBatch: 0,
      nextBatchAt: null,
      cacheWindow: unknown,
      host: unknown,
      spend: unknown,
      modelMix: unknown,
      flags: { open: 0, latest: [] },
      lastWake: null,
      delegate: unknown,
    } as unknown as CoordinatorSnapshot;
    const inbox: QuestionInboxState = {
      status: "ok",
      asOf: AT,
      chiefThreadId: null,
      questions: [],
      questionTotal: 0,
      parked: [],
      notCounted: { coordinator: 0, agents: 0 },
      ready: [
        {
          threadId: WORKER,
          threadTitle: "Notes",
          source: "report",
          failed: false,
          what: "Edit your notes",
          name: "Edit your notes",
          firstStep: "Choose Notes in the sidebar",
          how: "Choose Notes in the sidebar and type.",
          link: null,
          installedOn: [],
          reportedAt: AT,
          doneAt: null,
          agedOutAt: null,
          settled: false,
        },
      ],
      olderTotal: 0,
      lastRefusal: null,
    };
    const verdicts: unknown[] = [];
    await using chief = await openChief(snapshot(), {
      answers: {
        [WS_METHODS.coordinatorSubscribe]: () =>
          Stream.concat(Stream.succeed(coordinator), Stream.never),
        [WS_METHODS.questionInboxSubscribe]: () =>
          Stream.concat(Stream.succeed(inbox), Stream.never),
        [WS_METHODS.chiefAnswerReady]: (input: never) => {
          verdicts.push(input);
          return Effect.succeed({});
        },
      },
    });
    await expectChiefChat();
    await expect.element(page.getByText("Choose Notes in the sidebar")).toBeVisible();
    await page.getByRole("button", { name: /^Under way/ }).click();
    await expect.element(page.getByRole("button", { name: /^Fix idle builds/ })).toBeVisible();

    await page.getByRole("button", { name: /^Edit your notes/ }).click();
    await page.getByRole("button", { name: "Not quite" }).click();
    await page.getByRole("textbox", { name: "What went wrong?" }).fill("It lost a line");
    await page.getByRole("button", { name: "Send" }).last().click();
    await expect
      .poll(() => verdicts)
      .toEqual([{ threadId: WORKER, works: false, text: "It lost a line" }]);

    await page.getByRole("button", { name: "Open", exact: true }).click();
    await expect
      .poll(() => chief.router.state.location.pathname)
      .toBe(`/${EnvironmentId.make(ENVIRONMENT_ID)}/${WORKER}`);
  });
});
