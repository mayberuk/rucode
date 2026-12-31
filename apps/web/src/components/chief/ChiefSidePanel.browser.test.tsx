import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefSnapshot } from "@t3tools/contracts/chief";
import { WS_METHODS } from "@t3tools/contracts/rpc";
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
const { useRightPanelStore } = await import("../../rightPanelStore");
const { useBirdsEyeStore } = await import("./birdsEye/birdsEyeStore");

const CHIEF = ThreadId.make("thread-chief");
const OTHER = ThreadId.make("thread-shed");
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
    const off = { ...snapshot, profile: { ...snapshot.profile!, birdsEye: false } };
    stack.use(answerRpc(WS_METHODS.chiefSubscribe, () => Stream.make(off)));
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

  it.each([
    { at: "on a desktop", width: 1600 },
    { at: "on a phone", width: 390 },
  ])(
    "opens the Bird's-eye view from its button and goes to a line's chat, $at",
    async ({ width }) => {
      await using stack = new AsyncDisposableStack();
      finishTestAfter(stack);
      const { innerWidth, innerHeight } = window;
      stack.defer(() => page.viewport(innerWidth, innerHeight));
      await page.viewport(width, 844);
      useBirdsEyeStore.setState(useBirdsEyeStore.getInitialState(), true);
      useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);
      appAtomRegistry.reset();
      stack.defer(() => appAtomRegistry.reset());
      stack.use(
        installFakeEnvironment(
          [
            { ...threadWithHistory(CHIEF, 1), title: "Chief" },
            { ...threadWithHistory(OTHER, 1), title: "Garden shed" },
          ],
          { settings: { chiefThreadId: CHIEF } },
        ),
      );
      const linked: ChiefSnapshot = {
        ...snapshot,
        cards: [
          {
            id: "paint",
            kind: "question",
            workspaceId: null,
            from: "Garden shed",
            short: "Which paint?",
            text: "Which paint should the shed get?",
            why: "Two tins are open.",
            options: [
              { key: "green", label: "Green", means: [] },
              { key: "white", label: "White", means: [] },
            ],
            otherwise: null,
            askAgainAt: "2099-01-01T00:00:00.000Z",
            irreversible: false,
            refs: [{ environmentId: ENVIRONMENT_ID, kind: "thread", id: OTHER }],
            askedAt: "2026-03-17T19:12:00.000Z",
            status: "open",
            laterUntil: null,
            answer: null,
            always: null,
            draft: null,
          },
        ],
      };
      stack.use(answerRpc(WS_METHODS.chiefSubscribe, () => Stream.make(linked)));
      const app = stack.use(await openApp(`/${ENVIRONMENT_ID}/${CHIEF}`));

      const button = page.getByRole("button", { name: "Bird's-eye view", exact: true });
      const waits = page.getByRole("region", { name: "Waits for you" });
      const large = page.getByRole("region", { name: "Bird's-eye view" });
      const line = page.getByRole("button", { name: /Which paint should the shed get/ });
      if (width < 640) {
        await userEvent.click(button);
        await expect.element(large).toBeVisible();
        await userEvent.keyboard("{Escape}");
        await expect.element(large).not.toBeInTheDocument();
        await expect.element(button).toHaveFocus();
        await userEvent.click(button);
      } else {
        // A wide window starts with the small size open, as the panel it replaces does.
        await expect.element(waits).toBeVisible();
        await expect.element(large).not.toBeInTheDocument();
        await userEvent.click(button);
        await expect.element(waits).not.toBeInTheDocument();
        await userEvent.click(button);
        await userEvent.click(page.getByRole("button", { name: "Expand Bird's-eye view" }));
      }
      await expect.element(large).toBeVisible();
      await userEvent.click(line);

      await expect
        .poll(() => app.router.state.location.pathname)
        .toBe(`/${ENVIRONMENT_ID}/${OTHER}`);
    },
  );
});
