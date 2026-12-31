// The route loads ChatView lazily; importing it here keeps the first transform out of each test's timeout.
import "~/components/ChatView";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { PluginCardError, type PluginLiveState } from "@t3tools/contracts/pluginCards";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  threadWithHistory,
} from "./fakeEnvironment";
import { act, render } from "./render";
import * as Cause from "effect/Cause";
import * as Queue from "effect/Queue";
import { useHeldCommentsStore } from "~/components/chat/comments/heldCommentsStore";
import { useHeldAnswersStore } from "~/components/chat/confirmBlock/heldAnswersStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { pluginLiveStateAtomFamily } from "~/rpc/pluginCards";

export const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

export function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

/** Sets the viewport until disposed: layout follows it, and it carries over to the next test. */
export async function useViewport(width: number, height: number): Promise<AsyncDisposable> {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  return { [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height) };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
export const insertText = (text: string) => cdp().send("Input.insertText", { text });

export const confirmQuestion = {
  number: 1,
  group: "needs-your-call",
  groupLabel: "Needs your call",
  text: "What should change?",
  kind: "open",
  multiple: false,
  options: [],
} as const;

export function threadWithConfirmQuestion(name: string) {
  const thread = threadWithHistory(name, 1);
  return {
    ...thread,
    items: thread.items.map((item) =>
      item.type === "assistant_message"
        ? { ...item, text: `${item.text}\n\n**Needs your call — 1. ${confirmQuestion.text}**` }
        : item,
    ),
  };
}

export function seedHeldComposerItems(
  thread: ReturnType<typeof threadWithHistory>,
  {
    commentCount = 2,
    answer = "Keep the newer option",
  }: { commentCount?: number; answer?: string | null } = {},
) {
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const key = scopedThreadKey(ref);
  const reply = thread.items.find((item) => item.type === "assistant_message")!;
  const commentsStore = useHeldCommentsStore.getState();
  const answersStore = useHeldAnswersStore.getState();
  commentsStore.clear(key);
  answersStore.clear(key);
  const links = [
    {
      text: "Answer 0",
      end: 8,
      suffix: " for",
      comment: "Please expand",
      query: "text=Answer+0&start=0&end=8&prefix=&suffix=+for&comment=Please+expand",
    },
    {
      text: "Answer",
      end: 6,
      suffix: " 0",
      comment: "Check this too",
      query: "text=Answer&start=0&end=6&prefix=&suffix=+0&comment=Check+this+too",
    },
  ]
    .slice(0, commentCount)
    .map(({ text, end, suffix, comment, query }) => {
      commentsStore.add(key, {
        version: 1,
        ...ref,
        messageId: reply.messageId,
        text,
        start: 0,
        end,
        prefix: "",
        suffix,
        comment,
      });
      return `[Assistant quote](t3-citation://v1/${ENVIRONMENT_ID}/${thread.id}/${reply.messageId}?${query})`;
    });
  if (answer !== null) {
    answersStore.update(key, reply.messageId, [confirmQuestion], () => ({
      1: { picks: [], edits: {}, text: answer },
    }));
  }
  const read = () => ({
    comments: useHeldCommentsStore.getState().byThread[key],
    answers: useHeldAnswersStore.getState().byThread[key],
  });
  return {
    key,
    links: links.join("\n"),
    read,
    initial: read(),
    [Symbol.dispose]: () => {
      commentsStore.clear(key);
      answersStore.clear(key);
    },
  };
}

export function messageDispatches() {
  return dispatchedCommands().filter((command) => command.type === "message.dispatch");
}

export async function mountComposerThread(thread: ReturnType<typeof threadWithHistory>) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    followUpBehavior: "queue",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using stack = new AsyncDisposableStack();
  const app = stack.use(
    await render(<AppRoot router={router} />, {
      // AppRoot supplies the thread route.
      router: false,
    }),
  );
  const editor = app.getByTestId("composer-editor");
  await expect.element(app.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  const stackMoved = stack.move();
  return { app, editor, [Symbol.asyncDispose]: () => stackMoved.disposeAsync() };
}

export class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

export function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

export const RUN_AT = "2026-01-01T00:00:00.000Z";

export function serveLiveState() {
  let queue: Queue.Queue<PluginLiveState, PluginCardError> | null = null;
  const answer = answerRpc(WS_METHODS.pluginCardsSubscribeLive, () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const next = yield* Queue.unbounded<PluginLiveState, PluginCardError>();
        queue = next;
        return Stream.fromQueue(next);
      }),
    ),
  );
  // An earlier view can leave the shared subscription on an unanswered stream.
  appAtomRegistry.refresh(pluginLiveStateAtomFamily({ environmentId: ENVIRONMENT_ID, input: {} }));
  const opened = async () => {
    await vi.waitFor(() => expect(queue).not.toBeNull());
    return queue!;
  };
  return {
    push: async (state: PluginLiveState) => {
      const target = await opened();
      await act(() => {
        Queue.offerUnsafe(target, state);
      });
    },
    fail: async () => {
      const target = await opened();
      await act(() => {
        Queue.failCauseUnsafe(target, Cause.fail(new PluginCardError({ reason: "dp-failed" })));
      });
    },
    [Symbol.dispose]: () => answer[Symbol.dispose](),
  };
}

export function liveState(input: Partial<Pick<PluginLiveState, "cliSessions">>): PluginLiveState {
  return {
    asOf: RUN_AT,
    initiatives: [],
    children: [],
    decisions: [],
    waitingThreadIds: [],
    dispatch: {
      checkedAt: RUN_AT,
      dp: {
        status: "ok",
        path: "/usr/local/bin/dp",
        version: "1.0.0",
        minimumVersion: "1.0.0",
        detail: null,
      },
      tmux: { available: true, version: "3.4", reason: null },
      claude: { found: true, version: "2.0.0" },
      messaging: { usable: true, reason: null },
      steering: { available: true, reason: null },
    },
    ...input,
  };
}
