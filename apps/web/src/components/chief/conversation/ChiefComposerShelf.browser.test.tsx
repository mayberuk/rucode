import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { AccountPoolBook, AccountPoolSnapshot } from "@t3tools/contracts/accountPools";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { MessageId, ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ChiefError,
  type ChiefAnswerInput,
  type ChiefAnswerReadyInput,
  type ChiefCard,
  type ChiefSnapshot,
} from "@t3tools/contracts/chief";
import type { CoordinatorSnapshot } from "@t3tools/contracts/coordinator";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { QuestionInboxState } from "@t3tools/contracts/questionInbox";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import {
  answerRpc,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  dispatchedCommands,
  dropConnection,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
  updateThreadShell,
} from "../../../../test/fakeEnvironment";
import { act } from "../../../../test/render";

await installFakeDriver();
const { finishTestAfter, openApp } = await import("../../../../test/openApp");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");
const { useComposerDraftStore } = await import("~/composerDraftStore");
const { environmentCatalog } = await import("~/connection/catalog");

const CHIEF = ThreadId.make("thread-chief");
const OTHER = ThreadId.make("thread-other");
// The fixtures' messages and last visit are all from 19:12 that day.
const LATER_THAT_DAY = "2026-03-17T20:00:00.000Z";
const ANSWERED_AT = "2026-03-18T09:00:01.000Z";

const card = (fields: Partial<ChiefCard> = {}): ChiefCard => ({
  id: "tests",
  kind: "question",
  workspaceId: null,
  from: "Compare four models",
  short: "Rerun nine tests?",
  text: "Spend $17 to rerun nine tests?",
  why: "Nine of them ran with old settings.",
  options: [
    { key: "rerun", label: "Rerun them", means: ["run them again"] },
    { key: "leave", label: "Leave them out", means: ["leave them"] },
  ],
  otherwise: null,
  askAgainAt: "2099-01-01T00:00:00.000Z",
  irreversible: false,
  refs: [],
  askedAt: "2026-03-18T08:00:00.000Z",
  status: "open",
  laterUntil: null,
  answer: null,
  always: null,
  draft: null,
  ...fields,
});

const answered = (fields: Partial<ChiefCard> = {}) =>
  card({
    status: "answered",
    answer: {
      by: "person",
      kind: "option",
      optionKey: "leave",
      text: "leave them",
      at: LATER_THAT_DAY,
    },
    ...fields,
  });

const otherCard = card({
  id: "review",
  short: "Keep the old review?",
  text: "Keep the old review, or leave it?",
  options: [
    { key: "keep", label: "Keep it", means: [] },
    { key: "drop", label: "Leave them", means: [] },
  ],
});

const facts = (value: unknown = null) => ({
  value,
  source: value === null ? "unknown" : "status-tool",
  observedAt: LATER_THAT_DAY,
  budgetSeconds: null,
});

/** A coordinator with one driver at work on the ordinary chat's thread. */
const coordinator = {
  generatedAt: LATER_THAT_DAY,
  coordinatorThreadId: ThreadId.make("thread-coordinator"),
  sources: [],
  threads: [
    {
      threadId: OTHER,
      projectId: "project-render",
      title: "Fix idle builds",
      link: {
        threadId: OTHER,
        overseerThreadId: ThreadId.make("thread-coordinator"),
        reason: "launched-by-coordinator",
        createdAt: LATER_THAT_DAY,
        createdBy: "auto",
        releasedAt: null,
      },
      provider: facts(),
      helpers: facts(),
      status: facts({ threadStatus: "running", update: "Finding the cause", needs: "nothing" }),
      stage: facts(),
      health: "ok",
      group: "on-track",
      waitingOn: facts(),
      nextExpected: facts(),
      spend: facts(),
      run: facts(),
      progress: facts(),
      pullRequests: facts(),
      stageClaim: null,
      hold: null,
      lastHeardAt: LATER_THAT_DAY,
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
  cacheWindow: facts(),
  host: facts(),
  spend: facts(),
  modelMix: facts(),
  flags: { open: 0, latest: [] },
  lastWake: null,
  delegate: facts(),
} as unknown as CoordinatorSnapshot;

const inbox: QuestionInboxState = {
  status: "ok",
  asOf: LATER_THAT_DAY,
  chiefThreadId: null,
  questions: [],
  questionTotal: 0,
  parked: [],
  notCounted: { coordinator: 0, agents: 0 },
  ready: [
    {
      threadId: OTHER,
      threadTitle: "Notes",
      source: "report",
      failed: false,
      what: "Edit your notes",
      name: "Edit your notes",
      firstStep: "Open a note",
      how: "Open a note and change a word.",
      link: null,
      installedOn: [],
      reportedAt: LATER_THAT_DAY,
      doneAt: null,
      agedOutAt: null,
      settled: false,
    },
  ],
  olderTotal: 0,
  lastRefusal: null,
};

/** The app with Chief and one ordinary chat, on a server that keeps cards the way the real one does. */
async function openChat(
  path: ThreadId,
  first: Partial<ChiefSnapshot> = {},
  options: {
    /** Runs before the server records an answer; returning false refuses it. */
    readonly onAnswer?: (input: ChiefAnswerInput, server: { set: SetCards }) => boolean;
    /** Answers these RPC methods too. */
    readonly rpc?: Record<string, (input: never) => unknown>;
    readonly phone?: boolean;
    /** Lays these over the runs and items of Chief's chat. */
    readonly chief?: Partial<ReturnType<typeof threadWithHistory>>;
    readonly providers?: ReadonlyArray<unknown>;
    readonly capabilities?: Record<string, unknown>;
    readonly settings?: Record<string, unknown>;
  } = {},
) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  const { innerWidth, innerHeight } = window;
  stack.defer(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(options.phone ? 390 : 1280, 844);
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  stack.defer(() => void vi.useRealTimers());

  let snapshot: ChiefSnapshot = {
    chiefThreadId: CHIEF,
    profile: PROFILE,
    cards: [],
    comingUp: [],
    done: [],
    finished: [],
    handedOn: [],
    memories: [],
    ...first,
  };
  const subscribers = new Set<Queue.Queue<ChiefSnapshot, Cause.Done>>();
  const set: SetCards = (cards) => {
    snapshot = { ...snapshot, cards };
    for (const queue of subscribers) Queue.offerUnsafe(queue, snapshot);
  };
  const update = (cardId: string, fields: Partial<ChiefCard>) => {
    set(snapshot.cards.map((entry) => (entry.id === cardId ? { ...entry, ...fields } : entry)));
    return snapshot.cards.find((entry) => entry.id === cardId)!;
  };
  const answers: ChiefAnswerInput[] = [];

  stack.use(
    installFakeEnvironment(
      [
        { ...threadWithHistory(CHIEF, 1), title: "Chief", ...options.chief },
        { ...threadWithHistory(OTHER, 1), title: "Ordinary chat" },
      ],
      {
        acceptCommands: true,
        settings: { chiefThreadId: CHIEF, ...options.settings },
        ...(options.providers ? { providers: options.providers } : {}),
        ...(options.capabilities ? { capabilities: options.capabilities } : {}),
      },
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.chiefSubscribe, () =>
      Stream.callback<ChiefSnapshot>((queue) =>
        Effect.gen(function* () {
          subscribers.add(queue);
          Queue.offerUnsafe(queue, snapshot);
          yield* Effect.addFinalizer(() => Effect.sync(() => subscribers.delete(queue)));
        }),
      ),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.chiefAnswer, (input: ChiefAnswerInput) =>
      Effect.suspend(() => {
        answers.push(input);
        if (options.onAnswer?.(input, { set }) === false) {
          return Effect.fail(new ChiefError({ reason: "not-found", detail: "server text" }));
        }
        const held = snapshot.cards.find((entry) => entry.id === input.cardId)!;
        if (held.status !== "open") return Effect.succeed(held);
        return Effect.succeed(
          update(input.cardId, {
            status: "answered",
            answer: { ...input.answer, by: "person", at: ANSWERED_AT },
          }),
        );
      }),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.chiefChangeAnswer, (input: { cardId: string }) =>
      Effect.sync(() => update(input.cardId, { status: "open", answer: null })),
    ),
  );
  for (const [method, handler] of Object.entries(options.rpc ?? {})) {
    stack.use(answerRpc(method, handler));
  }
  const app = stack.use(await openApp(`/${ENVIRONMENT_ID}/${path}`));
  if (!options.phone) await expect.element(editor()).toBeVisible();
  const owned = stack.move();
  return {
    answers,
    /** Replaces the cards as the server would push them. */
    push: (cards: ReadonlyArray<ChiefCard>) => act(async () => set(cards)),
    go: (threadId: ThreadId) =>
      act(() =>
        app.router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: ENVIRONMENT_ID, threadId },
        }),
      ),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

const accountChoices = () =>
  dispatchedCommands().flatMap((command) =>
    command.type === "thread.account-choice.set" ? [command.choice] : [],
  );

const MAIN_LOGIN = CLAUDE_PROVIDER.instanceId as ProviderInstanceId;
const SPARE_LOGIN = ProviderInstanceId.make("claude_spare");

/** Chief's chat pinned to "Main", with a second Claude account "Spare" owned by `spareOwner`. */
function openPinnedChat(spareOwner: string, runs?: ReturnType<typeof threadWithHistory>["runs"]) {
  const selection = { instanceId: MAIN_LOGIN, model: "claude-opus-4-6" };
  const main = AccountKey.make("main");
  const pinned = { _tag: "pinned", accountKey: main } as const;
  return openChat(
    CHIEF,
    {},
    {
      chief: {
        ...threadWithHistory(CHIEF, 1, selection),
        ...(runs && { runs }),
        providerThreads: [
          {
            ...longContext,
            driver: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: MAIN_LOGIN,
            contextUsage: { usedTokens: 1_000, maxTokens: 1_000_000 },
          },
        ],
        shell: {
          accountChoice: pinned,
          accountMode: pinned,
          accountPool: { poolId: AccountPoolKey.make("1"), from: "thread" },
        },
      },
      providers: [
        { ...CLAUDE_PROVIDER, displayName: "Claude Main", slashCommands: [{ name: "compact" }] },
        { ...CLAUDE_PROVIDER, instanceId: SPARE_LOGIN, displayName: "Claude Spare" },
      ],
      settings: { providerInstances: { claude_spare: { driver: "claudeAgent", enabled: true } } },
      rpc: accountRpcs([
        { key: main, name: "Main", owner: "personal", instanceId: MAIN_LOGIN },
        {
          key: AccountKey.make("spare"),
          name: "Spare",
          owner: spareOwner,
          instanceId: SPARE_LOGIN,
        },
      ]),
    },
  );
}

/** The app reads the chat again on reconnect, with whatever changed on the server. */
async function reload(changes: Parameters<typeof updateThreadShell>[1] = {}) {
  // Numbers the next snapshot past the one the app already holds.
  updateThreadShell(CHIEF, changes);
  using connection = await dropConnection();
  connection.restore();
  await act(() => runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID));
}

/** The server's answer to the last `/compact`. */
function endSummary(
  runs: Array<ReturnType<typeof threadWithHistory>["runs"][number]>,
  status: "completed" | "failed",
  changes?: Parameters<typeof reload>[0],
) {
  const command = dispatchedCommands().findLast(({ type }) => type === "message.dispatch");
  runs.push({
    ...runs[0]!,
    id: RunId.make(`compact-${status}`),
    ordinal: runs.length + 1,
    userMessageId: (command as { messageId: MessageId }).messageId,
    status,
  });
  return reload(changes);
}

async function pickOnSpare() {
  await page.getByRole("button", { name: /Claude Opus 4\.6/ }).click();
  await page.getByRole("button", { name: "Claude Spare" }).click();
  await page.getByRole("option", { name: /Claude Opus 4\.6/ }).click();
}

/** A server whose personal pool holds the personal accounts, each signed in on its own instance. */
function accountRpcs(
  rows: ReadonlyArray<{
    readonly key: AccountKey;
    readonly name: string;
    readonly owner: string;
    readonly instanceId: ProviderInstanceId;
  }>,
) {
  const environmentId = ENVIRONMENT_ID;
  const stamp = { by: environmentId, at: 1 };
  const poolId = AccountPoolKey.make("1");
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const book: AccountPoolBook = {
    version: 1,
    accounts: rows.map(({ key, name, owner }) => ({
      key,
      provider: "claudeAgent",
      kind: "plan",
      owner,
      existence: { removed: false, stamp },
      settings: { name, icon: "house", color: "#9a5bd8", stamp },
    })),
    pools: [
      {
        id: poolId,
        provider: "claudeAgent",
        existence: { removed: false, replacedBy: null, stamp },
        settings: {
          name: "Personal",
          owner: "personal",
          switchAutomatically: true,
          keep: { _tag: "percent", left: 2 },
          stamp,
        },
      },
    ],
    memberships: rows
      .filter((row) => row.owner === "personal")
      .map(({ key: accountKey }, order) => ({
        accountKey,
        poolId,
        existence: { removed: false, crossingAcceptedAt: null, stamp },
        settings: { backup: false, order, keep: null, stamp },
      })),
    machineDefaults: [{ environmentId, provider: "claudeAgent", poolId, stamp }],
    instances: [],
  };
  return {
    [WS_METHODS.accountsSubscribe]: () =>
      Stream.concat(
        Stream.make({
          environmentId,
          machineScope: "any",
          accounts: rows.map(({ key, name: label, owner }) => ({
            key,
            provider: "claudeAgent",
            organizationId: null,
            planKind: "individual",
            plan: "max",
            label,
            scope: owner === "personal" ? "personal" : "organization",
            color: "#9a5bd8",
            icon: "house",
            poolOverride: null,
            createdAt: at,
            updatedAt: at,
          })),
          pools: [],
          signIns: rows.map(({ key: accountKey, instanceId }) => ({
            accountKey,
            instanceId,
            status: "signedIn",
            origin: "rucode",
            mismatchKind: null,
            observedAccountKey: accountKey,
            loginExpiresAt: null,
            checkedAt: at,
            boundaryOverride: false,
            eligibleForAutomatic: true,
          })),
        }),
        Stream.never,
      ),
    [WS_METHODS.accountsPoolsSubscribe]: () =>
      Stream.concat(
        Stream.make({ book, state: "ready", conversion: null } satisfies AccountPoolSnapshot),
        Stream.never,
      ),
    [WS_METHODS.accountsPoolsMerge]: () => Effect.void,
    [WS_METHODS.usageRead]: () =>
      Effect.succeed({
        asOf: at,
        partial: false,
        machines: [{ environmentId, label: "Laptop", state: "answered", lastSeenAt: at }],
        answers: [
          {
            environmentId,
            asOf: at,
            status: { state: "ready", reason: null, lastIngestAt: null, otelReceiver: "off" },
            body: { _tag: "accounts", result: [] },
          },
        ],
      }),
  };
}

type SetCards = (cards: ReadonlyArray<ChiefCard>) => void;

const PROFILE: ChiefSnapshot["profile"] = {
  on: true,
  createdAt: "2026-03-01T00:00:00.000Z",
  maySettings: true,
  notify: "questions",
};

/** Chief's provider session, holding 330k tokens of the chat. */
const longContext: OrchestrationV2ProviderThread = {
  id: ProviderThreadId.make("provider-thread-chief"),
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerSessionId: null,
  appThreadId: CHIEF,
  ownerNodeId: null,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 1,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [],
  contextUsage: { usedTokens: 330_000, maxTokens: 1_000_000 },
  nativeMetadata: null,
  goal: null,
  createdAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z"),
};

const editor = () => page.getByTestId("composer-editor");
const strip = (text = "Spend $17 to rerun nine tests?") => page.getByRole("group", { name: text });
const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
const sentMessages = () =>
  dispatchedCommands().flatMap((command) =>
    command.type === "message.dispatch" ? [{ to: command.threadId, text: command.text }] : [],
  );
/** Moves past the moment in which a question that just appeared takes no answer. */
const settle = () => vi.setSystemTime(Date.now() + 1000);

async function type(text: string) {
  await userEvent.click(editor());
  await userEvent.keyboard(text);
  await expect.element(editor()).toHaveTextContent(text);
}

describe("Chief's message box", () => {
  it("attaches one question at a time and, with the new view off, leaves out the model", async () => {
    await using _chat = await openChat(CHIEF, {
      cards: [card(), otherCard],
      profile: { ...PROFILE, birdsEye: false },
    });

    await expect.element(strip()).toBeVisible();
    expect(strip(otherCard.text).elements()).toHaveLength(0);
    await expect.element(button(/^1 of 2/)).toBeVisible();
    await expect.element(page.getByText("Answer, or ask for anything")).toBeVisible();
    expect(document.querySelector("[data-chat-provider-model-picker]")).toBeNull();
  });

  it("offers the model alone and asks before a switch rereads the chat", async () => {
    const priced: unknown[] = [];
    await using _chat = await openChat(
      CHIEF,
      { cards: [card()] },
      {
        chief: { providerThreads: [longContext] },
        providers: [{ ...CODEX_PROVIDER, slashCommands: [{ name: "compact" }] }],
        rpc: {
          // A server without the method answers like this.
          [WS_METHODS.chiefSwitchCost]: (input: unknown) => {
            priced.push(input);
            return Effect.die("Unknown request tag: chief.switchCost");
          },
        },
      },
    );
    const changes = () =>
      dispatchedCommands().flatMap((command) =>
        command.type === "thread.model-selection.set" ? [command.modelSelection.model] : [],
      );
    const pick = async (name: string) => {
      await page.getByRole("option", { name, exact: false }).click();
    };

    const messages = () =>
      dispatchedCommands().flatMap((command) =>
        command.type === "message.dispatch" ? [command] : [],
      );

    await expect.element(strip()).toBeVisible();
    expect(document.querySelector('[data-composer-shortcut~="composer.mode"]')).toBeNull();
    await button("GPT-5.4").click();
    await expect.element(page.getByPlaceholder("Search models...")).toBeVisible();
    expect(document.querySelector("[data-composer-permissions-trigger]")).toBeNull();
    await pick("GPT-5.5");

    await expect
      .element(page.getByText("Switching reads the whole chat again: about 330k tokens"))
      .toBeVisible();
    expect(priced).toEqual([{ model: "gpt-5.5", driver: "codex", contextTokens: 330_000 }]);
    expect(changes()).toEqual([]);
    expect(document.querySelector("[data-slot=toast-title]")).toBeNull();
    await button("Keep the current model").click();
    await expect.element(button("Summarize first")).not.toBeInTheDocument();
    await expect.element(button("GPT-5.4")).toBeVisible();

    await button("GPT-5.4").click();
    await pick("GPT-5.5");
    await button("Switch").click();
    await vi.waitFor(() => expect(changes()).toEqual(["gpt-5.5"]));
    await type("carry on");
    settle();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(messages().map((sent) => [sent.text, sent.modelSelection?.model])).toEqual([
        ["carry on", "gpt-5.5"],
      ]),
    );
  });

  it("keeps the account menu on a pinned chat, and a pick with the model button ends the pin", async () => {
    await using _chat = await openPinnedChat("personal");
    const choices = accountChoices;

    await expect.element(page.getByRole("button", { name: /Main/ }).first()).toBeVisible();
    await pickOnSpare();
    // Nothing is chosen while Chief still asks about rereading the chat.
    await expect.element(button("Switch")).toBeVisible();
    expect(choices()).toEqual([]);
    await button("Switch").click();

    await vi.waitFor(() => expect(choices()).toEqual([{ _tag: "picked", accountKey: "spare" }]));
  });

  it("asks before a model pick takes a pinned chat to a company account", async () => {
    await using _chat = await openPinnedChat("org:acme");

    await pickOnSpare();
    await button("Switch").click();
    const agree = page.getByRole("button", { name: "Use Spare" });
    await expect.element(agree).toBeVisible();
    expect(accountChoices()).toEqual([]);
    await agree.click();

    await vi.waitFor(() =>
      expect(
        dispatchedCommands().flatMap((command) =>
          command.type === "thread.account-choice.set"
            ? [[command.choice?._tag, command.crossings?.length]]
            : [],
        ),
      ).toEqual([["picked", 1]]),
    );
  });

  it("keeps the company question on its own chat, and a newer choice wins over it", async () => {
    await using chat = await openPinnedChat("org:acme");
    await pickOnSpare();
    await button("Switch").click();
    const agree = page.getByRole("button", { name: "Use Spare" });
    await expect.element(agree).toBeVisible();

    await chat.go(OTHER);
    await expect.element(agree).not.toBeInTheDocument();
    await chat.go(CHIEF);
    // The chat already shows Spare's model, so picking it again only asks about the account.
    await pickOnSpare();
    await expect.element(agree).toBeVisible();
    await reload({ accountChoice: { _tag: "automatic" }, accountMode: { _tag: "automatic" } });
    await agree.click();
    await expect.element(agree).not.toBeInTheDocument();

    expect(accountChoices()).toEqual([]);
  });

  it("drops a pick held for a summary when the account is chosen meanwhile", async () => {
    const runs = [...threadWithHistory(CHIEF, 1).runs];
    await using _chat = await openPinnedChat("personal", runs);
    await pickOnSpare();
    await button("Summarize first").click();
    await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));

    const chosen = { _tag: "picked", accountKey: AccountKey.make("main") } as const;
    await endSummary(runs, "completed", { accountChoice: chosen });

    await expect.element(page.getByText("Summarizing, then switching")).not.toBeInTheDocument();
    expect(accountChoices()).toEqual([]);
  });

  it("puts the server's price in the question without moving it", async () => {
    let answer!: (result: { readonly usd: number }) => void;
    const reply = new Promise<{ readonly usd: number }>((resolve) => {
      answer = resolve;
    });
    await using _chat = await openChat(
      CHIEF,
      {},
      {
        phone: true,
        chief: { providerThreads: [longContext] },
        rpc: { [WS_METHODS.chiefSwitchCost]: () => Effect.promise(() => reply) },
      },
    );
    await button("GPT-5.4").click();
    await page.getByRole("option", { name: "GPT-5.5", exact: false }).click();
    const size = page.getByText("Switching reads the whole chat again: about 330k tokens");
    await expect.element(size).toBeVisible();
    const row = () =>
      document.querySelector("[data-composer-banner-layout=wrap-actions]")!.getBoundingClientRect()
        .height;
    const height = row();

    await act(async () => answer({ usd: 2.6 }));
    await expect
      .element(page.getByText("Switching reads the whole chat again: about $2.60"))
      .toBeVisible();
    await expect.element(size).not.toBeVisible();
    expect(row()).toBe(height);
  });

  it("switches after the summary ends, and keeps the model when it fails", async () => {
    const runs = [...threadWithHistory(CHIEF, 1).runs];
    await using _chat = await openChat(
      CHIEF,
      {},
      {
        chief: { runs, providerThreads: [longContext] },
        providers: [{ ...CODEX_PROVIDER, slashCommands: [{ name: "compact" }] }],
      },
    );
    const changes = () =>
      dispatchedCommands().flatMap((command) =>
        command.type === "thread.model-selection.set" ? [command.modelSelection.model] : [],
      );
    const summarize = async () => {
      const sent = sentMessages().length;
      await button("GPT-5.4").click();
      await page.getByRole("option", { name: "GPT-5.5", exact: false }).click();
      await button("Summarize first").click();
      await vi.waitFor(() => expect(sentMessages()).toHaveLength(sent + 1));
    };
    const end = (status: "completed" | "failed") => endSummary(runs, status);

    await summarize();
    await end("failed");
    await expect.element(page.getByText("Couldn't summarize the chat")).toBeVisible();
    await expect.element(page.getByText("Summarizing, then switching")).not.toBeInTheDocument();
    expect(changes()).toEqual([]);
    await expect.element(button("GPT-5.4")).toBeVisible();

    await summarize();
    await end("completed");
    await vi.waitFor(() => expect(changes()).toEqual(["gpt-5.5"]));
  });

  it("shows the question above the folded message box on a phone", async () => {
    await using chat = await openChat(CHIEF, { cards: [card()] }, { phone: true });

    await expect.element(strip()).toBeVisible();
    await expect
      .element(button("Expand composer"))
      .toHaveTextContent("Answer, or ask for anything");
    settle();
    await button(/Leave them out/).click();
    await vi.waitFor(() => expect(chat.answers).toHaveLength(1));
  });

  it("answers with a number key", async () => {
    await using chat = await openChat(CHIEF, { cards: [card()] });

    await expect.element(strip()).toBeVisible();
    settle();
    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard("2");

    await vi.waitFor(() =>
      expect(chat.answers).toEqual([
        { cardId: "tests", answer: { kind: "option", optionKey: "leave", text: null } },
      ]),
    );
    await expect.element(strip()).not.toBeInTheDocument();
    expect(sentMessages()).toEqual([]);
    expect(editor().element().textContent).toBe("");
  });

  it("answers the question with a typed line and does not also send it", async () => {
    await using chat = await openChat(CHIEF, { cards: [card()] });

    await expect.element(strip()).toBeVisible();
    await type("leave them");
    await expect.element(button(/Leave them out/)).toHaveAttribute("aria-pressed", "true");
    settle();
    await userEvent.keyboard("{Enter}");

    await expect.element(button("Change answer")).toBeVisible();
    expect(chat.answers).toEqual([
      { cardId: "tests", answer: { kind: "option", optionKey: "leave", text: "leave them" } },
    ]);
    await vi.waitFor(() => expect(editor().element().textContent).toBe(""));
    expect(sentMessages()).toEqual([]);
  });

  it("keeps a line for later without answering the open question with it", async () => {
    const stored: unknown[] = [];
    await using chat = await openChat(
      CHIEF,
      { cards: [card()] },
      {
        capabilities: { sendLater: true },
        rpc: {
          [WS_METHODS.sendLaterSubscribe]: () =>
            Stream.concat(Stream.make({ messages: [] }), Stream.never),
          [WS_METHODS.sendLaterSchedule]: (input: { readonly text: string }) => {
            stored.push(input.text);
            return Effect.void;
          },
        },
      },
    );

    await expect.element(strip()).toBeVisible();
    await type("leave them");
    settle();
    await userEvent.click(button("Send later"));
    await userEvent.click(page.getByRole("menuitem", { name: /^5 minutes/ }));

    await vi.waitFor(() => expect(stored).toEqual(["leave them"]));
    expect(chat.answers).toEqual([]);
    await expect.element(strip()).toBeVisible();
  });

  it("sends a line that is only close to an answer to Chief as a message", async () => {
    await using chat = await openChat(CHIEF, { cards: [card()] });

    await expect.element(strip()).toBeVisible();
    await type("leave them until Monday");
    settle();
    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() =>
      expect(sentMessages()).toEqual([{ to: CHIEF, text: "leave them until Monday" }]),
    );
    expect(chat.answers).toEqual([]);
    await expect.element(strip()).toBeVisible();
  });

  it("keeps the text when the question is overtaken and checks it against the next one", async () => {
    await using chat = await openChat(CHIEF, { cards: [card()] });

    await expect.element(strip()).toBeVisible();
    await type("leave them");
    settle();
    await chat.push([card({ status: "overtaken" }), otherCard]);

    await expect.element(strip(otherCard.text)).toBeVisible();
    await expect.element(editor()).toHaveTextContent("leave them");
    await expect.element(button(/Leave them/)).toHaveAttribute("aria-pressed", "true");

    // Pressed for the question that has only just gone.
    await userEvent.keyboard("{Enter}");
    expect(chat.answers).toEqual([]);
    expect(sentMessages()).toEqual([]);
    await expect.element(editor()).toHaveTextContent("leave them");

    settle();
    await userEvent.keyboard("{Enter}");
    await expect.element(button(/Confirm: Leave them/)).toBeVisible();
    expect(chat.answers).toEqual([]);

    settle();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(chat.answers).toEqual([
        { cardId: "review", answer: { kind: "option", optionKey: "drop", text: "leave them" } },
      ]),
    );
  });

  it("answers the next question at once with a line typed for it", async () => {
    await using chat = await openChat(CHIEF, { cards: [card()] });

    await expect.element(strip()).toBeVisible();
    await type("leave");
    await chat.push([otherCard]);
    await expect.element(strip(otherCard.text)).toBeVisible();
    await userEvent.keyboard(" them");
    await expect.element(button(/Leave them/)).toHaveAttribute("aria-pressed", "true");
    settle();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(chat.answers).toHaveLength(1));
  });

  it("asks to confirm a typed answer that cannot be undone", async () => {
    await using chat = await openChat(CHIEF, { cards: [card({ irreversible: true })] });

    await expect.element(strip()).toBeVisible();
    await type("leave them");
    settle();
    await userEvent.keyboard("{Enter}");
    await expect.element(button(/Confirm: Leave them out/)).toBeVisible();
    settle();
    expect(chat.answers).toEqual([]);

    await userEvent.keyboard("{Backspace}");
    await expect.element(button(/Confirm/)).not.toBeInTheDocument();
    await userEvent.keyboard("m{Enter}");
    await expect.element(button(/Confirm: Leave them out/)).toBeVisible();
    expect(chat.answers).toEqual([]);

    // Arming another answer by its button takes the place of the typed one.
    await button(/Rerun them/).click();
    await expect.element(button(/Confirm: Rerun them/)).toBeVisible();
    await expect.element(button(/Confirm: Leave them out/)).not.toBeInTheDocument();
    expect(chat.answers).toEqual([]);

    await userEvent.click(editor());
    await userEvent.keyboard("{Enter}");
    await expect.element(button(/Confirm: Leave them out/)).toBeVisible();
    settle();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(chat.answers).toEqual([
        { cardId: "tests", answer: { kind: "option", optionKey: "leave", text: "leave them" } },
      ]),
    );
    expect(sentMessages()).toEqual([]);
  });

  it("stays in the message box with the phone keyboard open when Send is held back", async () => {
    await using chat = await openChat(CHIEF, { cards: [] }, { phone: true });

    await button("Expand composer").click();
    await type("leave them");
    using _height = vi
      .spyOn(VisualViewport.prototype, "height", "get")
      .mockReturnValue(window.innerHeight - 300);
    await act(async () => void window.visualViewport!.dispatchEvent(new Event("resize")));
    vi.setSystemTime(Date.now());
    await chat.push([card()]);
    await expect.element(strip()).toBeVisible();
    await button("Submit message").click();

    expect(chat.answers).toEqual([]);
    expect(button("Expand composer").elements()).toHaveLength(0);
    expect(editor().element().contains(document.activeElement)).toBe(true);
    await expect.element(editor()).toHaveTextContent("leave them");
  });

  it.each([
    { name: "shows an answer once, not also what Chief was told about it", listed: true },
    { name: "shows no id in what Chief was told about an older answer", listed: false },
  ])("$name", async ({ listed }) => {
    const history = threadWithHistory(CHIEF, 2);
    const asked = MessageId.make(`${CHIEF}-user-1`);
    const told = MessageId.make(`chief-tell:${CHIEF}:chief-answer:1`);
    await using _chat = await openChat(
      CHIEF,
      { cards: listed ? [answered({ id: "tests-1f0c" })] : [] },
      {
        chief: {
          runs: history.runs.map((run) =>
            run.userMessageId === asked ? { ...run, userMessageId: told } : run,
          ),
          items: history.items
            // Chief has not replied yet, so the hidden message is the newest one.
            .filter((item) => item.id !== `${CHIEF}-assistant-1`)
            .map((item) =>
              item.type === "user_message" && item.messageId === asked
                ? {
                    ...item,
                    messageId: told,
                    text: "From Compare four models · Rerun nine tests?\nAnswered by person · Leave them out\n\n[chief-card]: <tests-1f0c>\n[chief-ref-1]: <thread desk 77aa>",
                    createdBy: "agent" as const,
                    creationSource: "server" as const,
                  }
                : item,
            ),
        },
      },
    );

    if (!listed) {
      const told = page.getByText(/Answered by person/);
      await expect.element(told).toBeVisible();
      expect(document.body.textContent).not.toMatch(/tests-1f0c|77aa|chief-card|chief-ref/);
      return;
    }
    await expect.element(button("Change answer")).toBeVisible();
    await expect.element(page.getByText("leave them", { exact: true })).toBeVisible();
    expect(page.getByText(/Answered by person/).elements()).toHaveLength(0);
  });

  it("shows a question forwarded to Chief as a sentence", async () => {
    const history = threadWithHistory(CHIEF, 1);
    const text = JSON.stringify({
      ref: { kind: "coordinator-call", environmentId: "desk-77aa", id: "call_ship" },
      from: "Coordinator",
      text: "Ship today?",
      why: "Reviews are open.",
      options: [{ key: "ship", label: "Ship", means: ["Release it"] }],
      irreversible: false,
    });
    await using _chat = await openChat(
      CHIEF,
      {},
      {
        chief: {
          runs: history.runs,
          items: history.items.map((item) =>
            item.type === "user_message"
              ? { ...item, text, createdBy: "agent" as const, creationSource: "server" as const }
              : item,
          ),
        },
      },
    );

    await expect
      .element(page.getByText("A question from Coordinator: Ship today?", { exact: true }))
      .toBeVisible();
    expect(document.body.textContent).not.toMatch(/desk-77aa|call_ship/);
  });

  it("leaves a queued message being edited alone when an answer is pressed", async () => {
    const history = threadWithHistory(CHIEF, 1);
    const queued = {
      ...history.runs[0]!,
      id: RunId.make("queued-run"),
      ordinal: 2,
      userMessageId: MessageId.make("queued-user"),
      status: "queued" as const,
      startedAt: null,
      completedAt: null,
    };
    await using chat = await openChat(
      CHIEF,
      { cards: [card()] },
      { chief: { runs: [...history.runs, queued] } },
    );

    await expect.element(strip()).toBeVisible();
    await userEvent.click(page.getByLabelText("Edit queued message"));
    await expect.element(editor()).toHaveTextContent("Queued message");
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}leave them");
    await expect.element(editor()).toHaveTextContent("leave them");
    settle();
    await button(/Leave them out/).click();

    await expect.element(strip()).not.toBeInTheDocument();
    expect(chat.answers).toHaveLength(1);
    await expect.element(editor()).toHaveTextContent("leave them");
  });

  it("keeps the text when the server says the question was already overtaken", async () => {
    await using chat = await openChat(
      CHIEF,
      { cards: [card()] },
      {
        onAnswer: (_input, server) => {
          server.set([card({ status: "overtaken" })]);
          return true;
        },
      },
    );

    await expect.element(strip()).toBeVisible();
    await type("leave them");
    settle();
    await userEvent.keyboard("{Enter}");

    await expect.element(strip()).not.toBeInTheDocument();
    expect(chat.answers).toHaveLength(1);
    await expect.element(page.getByText("leave them", { exact: true })).toBeVisible();
    await expect.element(editor()).toHaveTextContent("leave them");
  });

  it("keeps the question on screen when a more urgent one arrives", async () => {
    await using chat = await openChat(CHIEF, { cards: [card()] });

    await expect.element(strip()).toBeVisible();
    await type("leave them");
    await chat.push([
      card({
        ...otherCard,
        otherwise: { optionKey: "keep", at: "2099-01-01T00:00:00.000Z" },
      }),
      card(),
    ]);

    await expect.element(button(/^2 of 2/)).toBeVisible();
    await expect.element(strip()).toBeVisible();
    await expect.element(editor()).toHaveTextContent("leave them");
  });

  it("keeps the text when an answer is not sent, and sends it again", async () => {
    let refuse = true;
    await using chat = await openChat(CHIEF, { cards: [card()] }, { onAnswer: () => !refuse });

    await expect.element(strip()).toBeVisible();
    await type("leave them");
    settle();
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByRole("alert")).toHaveTextContent("Not sent");
    await expect.element(editor()).toHaveTextContent("leave them");
    await expect.element(strip()).toBeVisible();

    refuse = false;
    await button("Try again").click();
    await expect.element(button("Change answer")).toBeVisible();
    await vi.waitFor(() => expect(editor().element().textContent).toBe(""));
    expect(chat.answers).toHaveLength(2);
    expect(sentMessages()).toEqual([]);
  });

  it("keeps the question and the text while offline and sends nothing", async () => {
    await using chat = await openChat(CHIEF, { cards: [card()] });

    await expect.element(strip()).toBeVisible();
    await type("leave them");
    settle();
    using _offline = await dropConnection();
    await expect.element(page.getByText(/offline|disconnected/i).first()).toBeVisible();

    await userEvent.click(editor());
    await userEvent.keyboard("{Enter}");
    await button(/Rerun them/).click();

    await expect.element(page.getByText("Not sent", { exact: true })).toBeVisible();
    await expect.element(strip()).toBeVisible();
    await expect.element(editor()).toHaveTextContent("leave them");
    expect(chat.answers).toEqual([]);
    expect(sentMessages()).toEqual([]);
  });

  it("puts an answered question back on the message box, without losing what is typed", async () => {
    await using _chat = await openChat(CHIEF, {
      cards: [otherCard, answered()],
    });

    await expect.element(strip(otherCard.text)).toBeVisible();
    await type("one more thing");
    await button("Change answer").click();

    await expect.element(strip()).toBeVisible();
    await expect.element(editor()).toHaveTextContent("one more thing");
    await expect.element(button("Change answer")).not.toBeInTheDocument();
  });

  it("offers no way to change an answer that cannot be undone", async () => {
    await using _chat = await openChat(CHIEF, { cards: [answered({ irreversible: true })] });

    await expect.element(page.getByText("leave them", { exact: true })).toBeVisible();
    await expect.element(button("Change answer")).not.toBeInTheDocument();
  });

  it("offers a message to send, and starts a change only in an empty message box", async () => {
    const draft = card({
      kind: "message",
      options: [],
      askAgainAt: null,
      draft: { to: "Priya", text: "The labels are fixed." },
    });
    await using _chat = await openChat(CHIEF, { cards: [draft] });

    await expect.element(page.getByText("The labels are fixed.")).toBeVisible();
    await type("half a thought");
    await button("Change it").click();
    await expect.element(editor()).toHaveTextContent("half a thought");
    expect(editor().element().textContent).toBe("half a thought");

    // `clear` selects through the DOM, which the editor undoes for 20 ms after it takes focus.
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
    await button("Change it").click();
    await expect.element(editor()).toHaveTextContent("Change the message to Priya:");
  });

  it("folds what finished since the last visit, by day", async () => {
    const finished = (id: string, at: string) => ({
      id,
      at,
      title: id,
      environmentId: ENVIRONMENT_ID,
      threadId: OTHER,
    });
    await using _chat = await openChat(CHIEF, {
      finished: [
        finished("Before the visit", "2026-03-17T10:00:00.000Z"),
        finished("Labels fixed", "2026-03-18T12:00:00.000Z"),
        finished("Desk redesigned", "2026-03-20T12:00:00.000Z"),
      ],
    });

    await button(/^2 things finished since/).click();
    await expect.element(page.getByText("Labels fixed")).toBeVisible();
    await expect.element(page.getByText("Fri, Mar 20")).toBeVisible();
    expect(page.getByText("Before the visit").elements()).toHaveLength(0);
  });
});

describe("work in Chief's chat", () => {
  it("shows handed-on work under its message, and opens it", async () => {
    await using _chat = await openChat(
      CHIEF,
      {
        handedOn: [
          {
            messageId: MessageId.make(`${CHIEF}-user-0`),
            at: LATER_THAT_DAY,
            threads: [{ environmentId: ENVIRONMENT_ID, threadId: OTHER }],
          },
        ],
      },
      {
        rpc: {
          [WS_METHODS.coordinatorSubscribe]: () =>
            Stream.concat(Stream.succeed(coordinator), Stream.never),
        },
      },
    );

    const row = page.getByRole("button", { name: /Fix idle builds.*Finding the cause/ });
    await expect.element(row).toBeVisible();
    await row.click();
    await expect.element(page.getByText(`Answer 0 for ${OTHER}.`)).toBeVisible();
  });

  it("keeps a chat's title whole on a phone beside a long report", async () => {
    const title = "Upstream sync: take the new release";
    const update =
      "Server type errors 618 to 2; watches and moving a chat settled; old and new versions can talk.";
    const [thread] = coordinator.threads;
    await using _chat = await openChat(
      CHIEF,
      {
        handedOn: [
          {
            messageId: MessageId.make(`${CHIEF}-user-0`),
            at: LATER_THAT_DAY,
            threads: [{ environmentId: ENVIRONMENT_ID, threadId: OTHER }],
          },
        ],
      },
      {
        phone: true,
        rpc: {
          [WS_METHODS.coordinatorSubscribe]: () =>
            Stream.concat(
              Stream.succeed({
                ...coordinator,
                threads: [
                  {
                    ...thread!,
                    title,
                    status: facts({ threadStatus: "running", update, needs: "nothing" }),
                  },
                ],
              }),
              Stream.never,
            ),
        },
      },
    );

    const shown = page.getByText(title, { exact: true });
    await expect.element(shown).toBeVisible();
    const element = shown.element();
    expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
  });

  it("offers finished work to try once no question is waiting", async () => {
    const verdicts: ChiefAnswerReadyInput[] = [];
    await using chat = await openChat(
      CHIEF,
      { cards: [card()] },
      {
        rpc: {
          [WS_METHODS.questionInboxSubscribe]: () =>
            Stream.concat(Stream.succeed(inbox), Stream.never),
          [WS_METHODS.chiefAnswerReady]: (input: ChiefAnswerReadyInput) =>
            Effect.sync(() => {
              verdicts.push(input);
              return {};
            }),
        },
      },
    );

    await expect.element(strip()).toBeVisible();
    expect(button("Not quite").elements()).toHaveLength(0);
    await chat.push([]);

    await type("half a thought");
    await button("Not quite").click();
    const wrong = page.getByRole("textbox", { name: "What went wrong?" });
    await wrong.fill("The title is lost");
    await userEvent.type(wrong, "{Enter}");
    await expect.element(button("It works")).not.toBeInTheDocument();
    expect(verdicts).toEqual([{ threadId: OTHER, works: false, text: "The title is lost" }]);
    expect(sentMessages()).toEqual([]);
    await expect.element(editor()).toHaveTextContent("half a thought");
  });
});

describe("typed text", () => {
  it("stays in the chat it was typed in, in an ordinary chat and in Chief's", async () => {
    await using chat = await openChat(OTHER, { cards: [card()] });

    await type("leave them");
    await chat.push([card({ short: "Still nine tests?" })]);
    await expect.element(editor()).toHaveTextContent("leave them");

    await chat.go(CHIEF);
    await expect.element(strip()).toBeVisible();
    await vi.waitFor(() => expect(editor().element().textContent).toBe(""));
    await type("words for Chief");

    await chat.go(OTHER);
    await expect.element(editor()).toHaveTextContent("leave them");
    await chat.go(CHIEF);
    await expect.element(editor()).toHaveTextContent("words for Chief");
    expect(chat.answers).toEqual([]);
    expect(sentMessages()).toEqual([]);
  });
});

describe("an ordinary chat", () => {
  it("shows none of this and sends an answer-like line as a message", async () => {
    await using chat = await openChat(OTHER, { cards: [card(), answered({ id: "old" })] });

    await expect.element(page.getByText(`Answer 0 for ${OTHER}.`)).toBeVisible();
    await expect
      .poll(() => document.querySelector("[data-chat-provider-model-picker]"))
      .not.toBeNull();
    expect(strip().elements()).toHaveLength(0);
    expect(button("Change answer").elements()).toHaveLength(0);
    expect(page.getByText("Answer, or ask for anything").elements()).toHaveLength(0);

    await type("leave them");
    settle();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(sentMessages()).toEqual([{ to: OTHER, text: "leave them" }]));
    expect(chat.answers).toEqual([]);
  });
});
