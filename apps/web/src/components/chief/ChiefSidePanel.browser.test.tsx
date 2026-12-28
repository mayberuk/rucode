import { MessageId, ThreadId, WS_METHODS, type ChiefSnapshot } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";

await installFakeDriver();
const { finishTestAfter, openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("../../rpc/atomRegistry");
const { useThreadFindStore } = await import("../chat/threadFindStore");

const CHIEF = ThreadId.make("thread-chief");
const askedAt = DateTime.makeUnsafe("2026-03-17T19:12:00.000Z");

const snapshot: ChiefSnapshot = {
  chiefThreadId: CHIEF,
  profile: {
    on: true,
    createdAt: "2026-03-01T00:00:00.000Z",
    maySettings: true,
    notify: "questions",
  },
  cards: [],
  comingUp: [],
  done: [],
  finished: [],
  handedOn: [],
  memories: [],
};

const asked = (key: string, summary: string) => ({
  key,
  summary,
  kind: "just-confirm" as const,
  firstAskedAt: askedAt,
  messageId: MessageId.make(key),
});

describe("Chief's panel", () => {
  it.each([
    { at: "on a desktop", width: 1600 },
    { at: "on a phone", width: 390 },
  ])("starts with what Chief's own chat asks and goes to it, $at", async ({ width }) => {
    await using stack = new AsyncDisposableStack();
    finishTestAfter(stack);
    const { innerWidth, innerHeight } = window;
    stack.defer(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(width, 844);
    useThreadFindStore.setState(useThreadFindStore.getInitialState(), true);
    appAtomRegistry.reset();
    stack.defer(() => appAtomRegistry.reset());
    stack.use(
      installFakeEnvironment(
        [
          {
            ...threadWithHistory(CHIEF, 1),
            title: "Chief",
            shell: {
              pendingRuntimeRequest: {
                id: "question:limit",
                kind: "user_input",
                createdAt: askedAt,
                blocking: false,
              } as never,
              openQuestions: [asked("limit", "Raise the limit?"), asked("ship", "Ship **today**?")],
            },
          },
        ],
        { settings: { chiefThreadId: CHIEF } },
      ),
    );
    stack.use(answerRpc(WS_METHODS.chiefSubscribe, () => Stream.make(snapshot)));
    stack.use(await openApp(`/${ENVIRONMENT_ID}/${CHIEF}`));
    if (width < 640) {
      await userEvent.click(page.getByRole("button", { name: /^Toggle thread details/ }));
    }

    await expect
      .element(page.getByRole("heading", { name: "Waiting for your answer" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Answer now: Ship today?" }))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Answer now: Raise the limit?" }));

    // The fake server offers no find bar, so this reads what the panel asked find to show.
    await expect
      .poll(() => useThreadFindStore.getState())
      .toMatchObject({
        threadKey: `${ENVIRONMENT_ID}:${CHIEF}`,
        query: "Raise the limit?",
        start: { entryId: "limit" },
      });
  });
});
