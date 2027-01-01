import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefBehindProject, ChiefCard, ChiefSnapshot } from "@t3tools/contracts/chief";
import type { CoordinatorSnapshot } from "@t3tools/contracts/coordinator";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { type Locator, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act } from "../../../../test/render";
import {
  addSecondEnvironment,
  answerRpc,
  dropConnection,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
  PROJECT_ID,
} from "../../../../test/fakeEnvironment";

await installFakeDriver();
const { finishTestAfter, openApp } = await import("../../../../test/openApp");
const { environmentCatalog } = await import("../../../connection/catalog");
const { appAtomRegistry } = await import("../../../rpc/atomRegistry");
const { runAtomCommand } = await import("@t3tools/client-runtime/state/runtime");
const { useRightPanelStore } = await import("../../../rightPanelStore");
const { useBirdsEyeStore } = await import("./birdsEyeStore");
const { DraftId, useComposerDraftStore } = await import("../../../composerDraftStore");

const NOW = Date.parse("2026-03-17T20:00:00.000Z");
const AT = new Date(NOW).toISOString();
const CHIEF = ThreadId.make("thread-chief");
const SHED = ThreadId.make("thread-shed");
const STUDIO = EnvironmentId.make("environment-studio");

const card = (
  id: string,
  minute: number,
  extra: Partial<ChiefCard> = {},
  environmentId = ENVIRONMENT_ID,
): ChiefCard => ({
  id,
  kind: "question",
  workspaceId: null,
  from: "Garden shed",
  short: `Question ${id}`,
  text: `Question ${id}`,
  why: "The work waits on it.",
  options: [],
  otherwise: null,
  askAgainAt: "2099-01-01T00:00:00.000Z",
  irreversible: false,
  refs: [{ environmentId, kind: "thread", id: SHED }],
  askedAt: new Date(NOW - (60 - minute) * 60_000).toISOString(),
  status: "open",
  laterUntil: null,
  answer: null,
  always: null,
  draft: null,
  ...extra,
});

const chiefSnapshot = (cards: ReadonlyArray<ChiefCard>): ChiefSnapshot => ({
  chiefThreadId: CHIEF,
  profile: { on: true, createdAt: AT, maySettings: true, notify: "questions" },
  cards: [...cards],
  comingUp: [],
  done: [],
  finished: [],
  handedOn: [],
  memories: [],
});

/** A coordinator's snapshot with one chat per name; a name starting "Stuck" has failed. */
const coordinating = (...titles: ReadonlyArray<string>) => {
  const unknown = { value: null, source: "unknown", observedAt: AT, budgetSeconds: null };
  return {
    generatedAt: AT,
    coordinatorThreadId: ThreadId.make("thread-coordinator"),
    profile: null,
    threads: titles.map((title) => ({
      threadId: ThreadId.make(title),
      title,
      link: { createdAt: AT, releasedAt: null, reason: "dispatch-driver" },
      health: title.startsWith("Stuck") ? "failed" : "ok",
      group: "on-track",
      provider: unknown,
      helpers: unknown,
      status: unknown,
      stage: unknown,
      waitingOn: unknown,
      nextExpected: unknown,
      spend: unknown,
      run: unknown,
      progress: unknown,
      pullRequests: unknown,
      hold: null,
      lastHeardAt: AT,
    })),
    remoteThreads: [],
    host: unknown,
    spend: unknown,
    modelMix: unknown,
    delegate: unknown,
    cacheWindow: unknown,
    sources: [],
    calls: { open: [], reviewedToday: [], implementationToday: [], counts: {} },
    rules: [],
    watches: [],
    grant: [],
    standingOrders: [],
    pendingBatch: 0,
    nextBatchAt: null,
    flags: { open: 0, latest: [] },
    lastWake: null,
  } as unknown as CoordinatorSnapshot;
};

/** A subscription that sends what it holds, then every later `send`. */
function feed<A>(first: A) {
  let latest = first;
  const listeners = new Set<Queue.Queue<A>>();
  return {
    subscribe: () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<A>();
          listeners.add(queue);
          yield* Effect.addFinalizer(() => Effect.sync(() => listeners.delete(queue)));
          yield* Queue.offer(queue, latest);
          return Stream.fromQueue(queue);
        }),
      ),
    /** Changes what the server holds without telling a live subscription. */
    hold: (next: A) => {
      latest = next;
    },
    send: (next: A) =>
      act(async () => {
        latest = next;
        for (const queue of listeners) Queue.offerUnsafe(queue, next);
      }),
  };
}

const large = page.getByRole("region", { name: "Bird's-eye view" });
const waits = large.getByRole("region", { name: "Waits for you" });
const running = large.getByRole("region", { name: "Running" });
const notMoving = large.getByRole("region", { name: "Not moving" });
const offline = (name: string) => large.getByText(new RegExp(`^${name} offline since .`));

const questions = () =>
  waits
    .getByRole("button")
    .elements()
    .flatMap(
      (button) => button.textContent.match(/Question \w+?(?=Garden shed|Studio shed)/) ?? [],
    );
const expectQuestions = (...ids: ReadonlyArray<string>) =>
  vi.waitFor(() => expect(questions()).toEqual(ids.map((id) => `Question ${id}`)));

// Not `expect.element`: its retry hangs here instead of seeing the next render.
const shows = (locator: Locator) => vi.waitFor(() => expect(locator.query()).toBeVisible());
const leaves = (locator: Locator) => vi.waitFor(() => expect(locator.query()).toBeNull());
const expanded = (locator: Locator, value: string) =>
  vi.waitFor(() => expect(locator.query()?.getAttribute("aria-expanded")).toBe(value));

/** Boots the app on Chief's chat with the view already open over it. */
async function openList(options: {
  readonly cards: ReadonlyArray<ChiefCard>;
  readonly work?: CoordinatorSnapshot;
  readonly behind?: ReadonlyArray<ChiefBehindProject>;
  readonly width?: number;
  readonly pair?: (stack: AsyncDisposableStack) => Promise<void>;
}) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  const { innerWidth, innerHeight } = window;
  stack.defer(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(options.width ?? 1600, 900);
  vi.setSystemTime(NOW);
  stack.defer(() => void vi.useRealTimers());
  const ref = scopeThreadRef(ENVIRONMENT_ID, CHIEF);
  useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);
  useRightPanelStore.getState().setThreadPanelOpen(ref, "inline", false);
  useBirdsEyeStore.setState(
    { ...useBirdsEyeStore.getInitialState(), size: "large", largeFor: scopedThreadKey(ref) },
    true,
  );
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());

  const chief = feed(chiefSnapshot(options.cards));
  const coordinator = feed(options.work ?? coordinating());
  stack.use(
    installFakeEnvironment(
      [
        { ...threadWithHistory(CHIEF, 0), title: "Chief" },
        { ...threadWithHistory(SHED, 1), title: "Garden shed" },
      ],
      { settings: { chiefThreadId: CHIEF } },
    ),
  );
  stack.use(answerRpc(WS_METHODS.chiefSubscribe, chief.subscribe));
  stack.use(answerRpc(WS_METHODS.coordinatorSubscribe, coordinator.subscribe));
  const behind = feed(options.behind ?? []);
  stack.use(answerRpc(WS_METHODS.chiefBehindProjects, behind.subscribe));
  await options.pair?.(stack);
  const { router } = stack.use(await openApp(`/${ENVIRONMENT_ID}/${CHIEF}`));
  const owned = stack.move();
  return { chief, coordinator, behind, router, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

const retry = (environmentId: EnvironmentId) =>
  act(() => runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId));

describe("the Bird's-eye view", () => {
  it("drops an answered question and takes the sixth at the end", async () => {
    const all = ["one", "two", "three", "four", "five", "six"].map((id, minute) =>
      card(id, minute),
    );
    await using list = await openList({ cards: all });
    await expectQuestions("one", "two", "three", "four", "five");
    await shows(waits.getByText("More after these"));

    await list.chief.send(chiefSnapshot(all.filter(({ id }) => id !== "two")));
    await expectQuestions("one", "three", "four", "five", "six");
    await leaves(waits.getByText("More after these"));
  });

  it("drops what a finished chat or a merged pull request settled", async () => {
    const chat = card("chat", 0);
    const merge = card("merge", 1);
    const other = card("other", 2);
    await using list = await openList({
      cards: [chat, merge, other],
      work: coordinating("Paint the shed", "Fix the gate"),
    });
    await expectQuestions("chat", "merge", "other");
    await shows(running.getByText("Paint the shed"));

    await list.chief.send(
      chiefSnapshot([{ ...chat, status: "overtaken" }, { ...merge, status: "overtaken" }, other]),
    );
    await list.coordinator.send(coordinating("Fix the gate"));
    await expectQuestions("other");
    await leaves(running.getByText("Paint the shed"));
    await shows(running.getByText("Fix the gate"));
  });

  it("takes out a login's lines while it is unreachable and brings them back", async () => {
    const studio = feed(coordinating("Sand the door", "Stuck on the hinge"));
    let second!: Awaited<ReturnType<typeof addSecondEnvironment>>;
    await using _list = await openList({
      cards: [card("here", 0), card("there", 1, {}, STUDIO)],
      work: coordinating("Paint the shed"),
      pair: async (stack) => {
        second = stack.use(
          await addSecondEnvironment([{ ...threadWithHistory(SHED, 1), title: "Studio shed" }], {
            environmentId: STUDIO,
            label: "Studio",
            answers: { [WS_METHODS.coordinatorSubscribe]: studio.subscribe },
          }),
        );
      },
    });
    const theirs = async () => {
      await expectQuestions("here", "there");
      await shows(running.getByText("Sand the door"));
      await shows(notMoving.getByText("Stuck on the hinge"));
    };
    await theirs();

    await act(async () => second.drop());
    await shows(offline("Studio"));
    await expectQuestions("here");
    await leaves(running.getByText("Sand the door"));
    await leaves(notMoving);
    await shows(running.getByText("Paint the shed"));

    second.allowReconnect();
    await retry(STUDIO);
    await theirs();
    await leaves(offline("Studio"));
  });

  it("says which login was already offline when the app opened, and brings its lines back", async () => {
    let studio!: Awaited<ReturnType<typeof addSecondEnvironment>>;
    await using _list = await openList({
      cards: [card("here", 0), card("there", 1, {}, STUDIO)],
      pair: async (stack) => {
        studio = stack.use(
          await addSecondEnvironment([{ ...threadWithHistory(SHED, 1), title: "Studio shed" }], {
            environmentId: STUDIO,
            label: "Studio",
          }),
        );
        studio.drop();
      },
    });
    const line = large.getByText("Studio offline", { exact: true });
    await shows(line);
    await expectQuestions("here");

    studio.allowReconnect();
    await retry(STUDIO);
    await expectQuestions("here", "there");
    await leaves(line);
  });

  it("shows only what Chief's restarted server holds, with a doubted question in place", async () => {
    const [gone, doubted, kept, added] = ["gone", "doubted", "kept", "added"].map((id, minute) =>
      card(id, minute),
    ) as [ChiefCard, ChiefCard, ChiefCard, ChiefCard];
    await using list = await openList({
      cards: [gone, doubted, kept],
      work: coordinating("Paint the shed"),
    });
    await expectQuestions("gone", "doubted", "kept");
    await shows(running.getByText("Paint the shed"));

    using connection = await act(() => dropConnection());
    await shows(offline("Render scenarios"));
    await leaves(large.getByText("Question", { exact: false }));
    await leaves(large.getByText("Paint the shed"));

    list.chief.hold(chiefSnapshot([doubted, kept, added]));
    list.coordinator.hold(coordinating());
    connection.restore();
    await retry(ENVIRONMENT_ID);
    await expectQuestions("doubted", "kept", "added");
    await leaves(offline("Render scenarios"));
    await leaves(large.getByText("Paint the shed"));

    await list.chief.send(chiefSnapshot([doubted, { ...kept, checking: true }, added]));
    const marked = waits.getByRole("button", { name: /Question kept/ });
    await vi.waitFor(() =>
      expect(marked.element().textContent).toContain("Checking if it's still needed"),
    );
    await expectQuestions("doubted", "kept", "added");
  });

  it("keeps one section open at a time on a phone", async () => {
    await using _list = await openList({
      cards: [card("one", 0)],
      work: coordinating("Paint the shed"),
      width: 390,
    });
    const header = (title: string) => large.getByRole("button", { name: new RegExp(`^${title}`) });
    await expanded(header("Waits for you"), "true");
    await expanded(header("Running"), "false");

    await userEvent.click(header("Running"));
    await expanded(header("Running"), "true");
    await expanded(header("Waits for you"), "false");
    await shows(running.getByText("Paint the shed"));
  });

  it("shows a folder that stays behind until it is up to date", async () => {
    await using list = await openList({
      cards: [],
      behind: [
        {
          projectId: PROJECT_ID,
          name: "Shed manual",
          since: "2020-01-01T00:00:00.000Z",
          reason: "changed-files",
          files: 3,
        },
      ],
    });
    await shows(notMoving.getByText("3 changed files in the way"));
    await userEvent.click(notMoving.getByText("Shed manual"));
    await vi.waitFor(() => expect(list.router.state.location.pathname).toMatch(/^\/draft\//));
    const draftId = DraftId.make(list.router.state.location.pathname.slice("/draft/".length));
    // Auto routing would move it to a machine where the folder is fine.
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      environmentSelection: "manual",
    });
    await list.behind.send([]);
    await leaves(notMoving.getByText("Shed manual"));
  });

  it("names a row by the request its chat works on", async () => {
    await using list = await openList({ cards: [], work: coordinating("Paint the shed") });
    await list.chief.send({
      ...chiefSnapshot([]),
      requests: [
        {
          environmentId: ENVIRONMENT_ID,
          threadId: ThreadId.make("Paint the shed"),
          name: "Winter-proof the garden shed",
        },
      ],
    });
    await shows(running.getByText("Winter-proof the garden shed"));
    await leaves(running.getByText("Paint the shed"));
  });
});
