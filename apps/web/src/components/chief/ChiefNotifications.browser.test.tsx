import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCard, ChiefSnapshot } from "@t3tools/contracts/chief";
import type { DesktopNoticeEvent, DesktopNoticeInput } from "@t3tools/contracts/ipc";
import type { QuestionInboxState } from "@t3tools/contracts/questionInbox";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { mSource } from "gt-react";
import { type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  addSecondEnvironment,
  answerRpc,
  fakeDriver,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act, render, stubGlobal } from "../../../test/render";
import type { InboxReadyItem } from "../needsYou/useQuestionInbox";
import { openNotices } from "./chiefNotifications.logic";

await installFakeDriver();
const { ChiefNotifications, NoticeHost } = await import("./ChiefNotifications");
const { openApp } = await import("../../../test/openApp");
const { AppAtomRegistryProvider, appAtomRegistry } = await import("../../rpc/atomRegistry");

const at = "2026-12-20T09:00:00Z";
const card: ChiefCard = {
  id: "pilot",
  text: "Start the pilot?",
  from: "Work",
  short: "Start?",
  kind: "question",
  workspaceId: null,
  options: [
    { key: "start", label: "Start", means: ["yes"] },
    { key: "no", label: "No", means: [] },
  ],
  askedAt: at,
  why: "Ready",
  otherwise: null,
  askAgainAt: at,
  irreversible: false,
  refs: [],
  status: "open",
  laterUntil: null,
  answer: null,
  always: null,
  draft: null,
};

function delivery(cards: ChiefCard[] = [card]): ComponentProps<typeof NoticeHost> {
  const snapshot: ChiefSnapshot = {
    cards,
    chiefThreadId: ThreadId.make("chief"),
    profile: { on: true, createdAt: at, maySettings: true, notify: "questions" },
    comingUp: [],
    done: [],
    finished: [],
    handedOn: [],
    memories: [],
  };
  return {
    m: mSource,
    snapshot,
    connected: true,
    loading: [],
    unread: [],
    quiet: false,
    viewing: false,
    canAnswer: true,
    open: vi.fn(),
    refresh: vi.fn(),
    send: vi.fn(async () => "sent" as const),
    notices: openNotices({ cards, ready: [], notify: "questions", workspace: String, m: mSource }),
  };
}

function desktop() {
  localStorage.clear();
  const listeners = new Set<(event: DesktopNoticeEvent) => void>();
  const early: DesktopNoticeEvent[] = [];
  const bridge = {
    showNotice: vi.fn(async (_notice: DesktopNoticeInput) => true),
    removeNotice: vi.fn(async (_id: string) => {}),
    keepOpenForNotices: vi.fn(async (_on: boolean) => {}),
    onNoticeEvent: (listener: (event: DesktopNoticeEvent) => void) => {
      listeners.add(listener);
      for (const event of early.splice(0)) listener(event);
      return () => listeners.delete(listener);
    },
  };
  return {
    ...stubGlobal("desktopBridge", bridge),
    ...bridge,
    /** Like the preload script, keeps an event until the page listens. */
    receive(event: DesktopNoticeEvent) {
      if (listeners.size === 0) early.push(event);
      for (const listener of listeners) listener(event);
    },
  };
}

it("one page owns the notice and withdraws it when the card is answered elsewhere", async () => {
  using bridge = desktop();
  await using screen = await render(
    <>
      <NoticeHost {...delivery()} />
      <NoticeHost {...delivery()} />
    </>,
  );
  await vi.waitFor(async () => {
    const locks = await navigator.locks.query();
    expect(locks.pending?.some(({ name }) => name === "chief-notifications")).toBe(true);
    expect(bridge.showNotice).toHaveBeenCalledOnce();
  });
  expect(bridge.keepOpenForNotices).toHaveBeenCalledWith(true);
  await screen.rerender(
    <>
      <NoticeHost {...delivery([])} />
      <NoticeHost {...delivery([])} />
    </>,
  );
  expect(bridge.removeNotice).toHaveBeenCalledExactlyOnceWith("pilot");
  await screen.rerender(null);
  expect(bridge.keepOpenForNotices).toHaveBeenLastCalledWith(false);
});

it("retries exactly the reply that failed and ignores a second press while sending", async () => {
  using bridge = desktop();
  const props = delivery();
  const send = vi.fn(props.send).mockResolvedValueOnce("failed").mockResolvedValueOnce("sent");
  await using _screen = await render(<NoticeHost {...props} send={send} />);
  await vi.waitFor(() => expect(bridge.showNotice).toHaveBeenCalledOnce());
  bridge.receive({ kind: "reply", text: "yes!", id: "pilot" });
  await vi.waitFor(() =>
    expect(bridge.showNotice).toHaveBeenLastCalledWith(
      expect.objectContaining({
        subtitle: "Not sent",
        actions: [{ key: "retry", label: "Try again" }],
      }),
    ),
  );
  bridge.receive({ kind: "action", key: "retry", id: "pilot" });
  bridge.receive({ kind: "action", key: "retry", id: "pilot" });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(send.mock.calls[1]?.[0]).toMatchObject({
    input: { cardId: "pilot", answer: { kind: "option", optionKey: "start" } },
  });
});

it.each([true, false])(
  "waits for a new snapshot after a lost answer (still open %s)",
  async (open) => {
    using bridge = desktop();
    const props = delivery();
    const send = vi.fn(async () => "unknown" as const);
    await using screen = await render(<NoticeHost {...props} send={send} />);
    await vi.waitFor(() => expect(bridge.showNotice).toHaveBeenCalledOnce());
    bridge.receive({ kind: "action", key: "start", id: "pilot" });
    await vi.waitFor(() => expect(props.refresh).toHaveBeenCalledOnce());
    await screen.rerender(<NoticeHost {...props} connected={false} />);
    await screen.rerender(<NoticeHost {...props} />);
    expect(bridge.showNotice).toHaveBeenCalledOnce();
    await screen.rerender(<NoticeHost {...delivery(open ? [card] : [])} />);
    expect(bridge.showNotice).toHaveBeenCalledTimes(open ? 2 : 1);
    if (open) expect(bridge.showNotice.mock.lastCall?.[0].subtitle).toBe("Not sent");
  },
);

it("waits through quiet hours, omits settled work in the morning and stays withdrawn once seen", async () => {
  using bridge = desktop();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await using screen = await render(
    <NoticeHost {...delivery([card, { ...card, id: "gone" }])} quiet />,
  );
  await vi.waitFor(async () =>
    expect(
      (await navigator.locks.query()).held?.some(({ name }) => name === "chief-notifications"),
    ).toBe(true),
  );
  expect(bridge.showNotice).not.toHaveBeenCalled();
  await screen.rerender(<NoticeHost {...delivery()} />);
  expect(bridge.showNotice.mock.calls.map(([notice]) => notice.id)).toEqual(["pilot"]);
  await screen.rerender(<NoticeHost {...delivery()} viewing />);
  expect(bridge.removeNotice).toHaveBeenCalledWith("pilot");
  using _hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(bridge.showNotice).toHaveBeenCalledOnce();
  await screen.rerender(<NoticeHost {...delivery([{ ...card, text: "Start it today?" }])} />);
  expect(bridge.showNotice).toHaveBeenCalledTimes(2);
  await screen.rerender(<NoticeHost {...delivery([])} />);
  await screen.rerender(<NoticeHost {...delivery([{ ...card, text: "Start it today?" }])} />);
  expect(bridge.showNotice).toHaveBeenCalledTimes(3);
});

/** What the page leaves behind when it reloads, which runs no React cleanup. */
async function reloadAfter(bridge: ReturnType<typeof desktop>, props = delivery()) {
  const calls = bridge.showNotice.mock.calls.length;
  await using _screen = await render(<NoticeHost {...props} />);
  await vi.waitFor(() => expect(bridge.showNotice).toHaveBeenCalledTimes(calls + 1));
  const stored = Object.entries(localStorage);
  return () => {
    for (const [key, value] of stored) localStorage.setItem(key, value as string);
    bridge.showNotice.mockClear();
    bridge.removeNotice.mockClear();
  };
}

it("does not announce a question again after a reload, but still withdraws it", async () => {
  using bridge = desktop();
  (await reloadAfter(bridge))();
  await using screen = await render(<NoticeHost {...delivery([card, { ...card, id: "new" }])} />);
  await vi.waitFor(() => expect(bridge.showNotice).toHaveBeenCalled());
  expect(bridge.showNotice.mock.calls.map(([notice]) => notice.id)).toEqual(["new"]);
  await screen.rerender(<NoticeHost {...delivery([])} />);
  expect(bridge.removeNotice).toHaveBeenCalledWith("pilot");
});

it("sends an answer tapped while the page was loading", async () => {
  using bridge = desktop();
  (await reloadAfter(bridge))();
  bridge.receive({ kind: "action", key: "start", id: "pilot" });
  const props = delivery();
  await using _screen = await render(<NoticeHost {...props} />);
  await vi.waitFor(() => expect(props.send).toHaveBeenCalledOnce());
  expect(props.send).toHaveBeenCalledWith({
    kind: "answer",
    input: { cardId: "pilot", answer: { kind: "option", optionKey: "start", text: null } },
  });
});

it.each([
  ["the question changed", { text: "Delete the pilot?" }],
  ["it can no longer be undone", { irreversible: true }],
])("shows an early answer as Not sent when %s", async (_name, change) => {
  using bridge = desktop();
  (await reloadAfter(bridge))();
  bridge.receive({ kind: "action", key: "start", id: "pilot" });
  const props = delivery([{ ...card, ...change }]);
  await using _screen = await render(<NoticeHost {...props} />);
  await vi.waitFor(() =>
    expect(bridge.showNotice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: "pilot",
        subtitle: "Not sent",
        actions: [{ key: "open", label: "Open" }],
      }),
    ),
  );
  expect(props.send).not.toHaveBeenCalled();
});

it("opens Chief for an early click, and for an answer whose question is gone", async () => {
  using bridge = desktop();
  bridge.receive({ kind: "open", id: "pilot" });
  bridge.receive({ kind: "action", key: "start", id: "gone" });
  const props = delivery();
  await using _screen = await render(<NoticeHost {...props} />);
  await vi.waitFor(() => expect(props.open).toHaveBeenCalledTimes(2));
  expect(props.send).not.toHaveBeenCalled();
});

it("shows a refused typed number as Not sent", async () => {
  using bridge = desktop();
  const props = delivery();
  await using _screen = await render(<NoticeHost {...props} />);
  await vi.waitFor(() => expect(bridge.showNotice).toHaveBeenCalledOnce());
  bridge.receive({ kind: "reply", text: "1", id: "pilot" });
  await vi.waitFor(() => expect(bridge.showNotice.mock.lastCall?.[0].subtitle).toBe("Not sent"));
  expect(props.send).not.toHaveBeenCalled();
});

it("waits for the first snapshot and opens Chief from a plain browser notification outside Chief", async () => {
  const sent: EventTarget[] = [];
  const close = vi.fn();
  localStorage.clear();
  using _desktop = stubGlobal("desktopBridge", undefined);
  using _focus = vi.spyOn(window, "focus").mockImplementation(() => {});
  using _notifications = stubGlobal(
    "Notification",
    class extends EventTarget {
      static permission = "granted";
      close = close;
      constructor(
        readonly title: string,
        readonly options: NotificationOptions,
      ) {
        super();
        sent.push(this);
      }
    },
  );
  appAtomRegistry.reset();
  using _reset = { [Symbol.dispose]: () => appAtomRegistry.reset() };
  using _server = installFakeEnvironment([threadWithHistory("chief", 0)], {
    settings: { chiefThreadId: "chief", phoneQuietHoursEnabled: false },
  });
  const subscribed = Promise.withResolvers<(snapshot: ChiefSnapshot) => void>();
  using _feed = answerRpc(WS_METHODS.chiefSubscribe, () =>
    Stream.callback<ChiefSnapshot>((queue) =>
      Effect.sync(() => subscribed.resolve((snapshot) => void Queue.offerUnsafe(queue, snapshot))),
    ),
  );
  await using screen = await openApp("/settings/general");
  const push = await subscribed.promise;
  expect(sent).toHaveLength(0);
  await act(() => push(delivery().snapshot));
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({
    title: "Work",
    options: { tag: "pilot", body: "Start the pilot?" },
  });
  await act(() => {
    sent[0]!.dispatchEvent(new Event("click"));
  });
  await vi.waitFor(() => expect(screen.router.state.location.pathname).toBe("/chief"));
  expect(close).toHaveBeenCalled();
});

it("asks for browser permission when Chief notifications are chosen, and shows when it is missing", async () => {
  localStorage.clear();
  await page.viewport(1280, 800);
  const browser = {
    permission: "default",
    requestPermission: vi.fn(async () => (browser.permission = "denied")),
  };
  using _desktop = stubGlobal("desktopBridge", undefined);
  using _notifications = stubGlobal("Notification", browser);
  appAtomRegistry.reset();
  using _reset = { [Symbol.dispose]: () => appAtomRegistry.reset() };
  using _server = installFakeEnvironment([threadWithHistory("chief", 0)], {
    settings: { chiefThreadId: "chief" },
  });
  const { snapshot } = delivery([]);
  using _feed = answerRpc(WS_METHODS.chiefSubscribe, () =>
    Stream.concat(Stream.succeed(snapshot), Stream.never),
  );
  const update = vi.fn((_input: unknown) => Effect.succeed(snapshot));
  using _update = answerRpc(WS_METHODS.chiefUpdate, update);
  await using _screen = await openApp("/settings/general");

  await expect
    .element(page.getByText("This browser needs your permission to show them."))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Allow notifications" })).toBeVisible();
  expect(browser.requestPermission).not.toHaveBeenCalled();
  (page.getByRole("combobox", { name: "Chief notifications" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("option", { name: "For questions", exact: true }))
    .toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
  expect(browser.requestPermission).toHaveBeenCalledOnce();
  await expect
    .element(
      page.getByText(
        "Blocked. Allow notifications for RuCode in your browser or system settings.",
        {
          exact: true,
        },
      ),
    )
    .toBeVisible();
});

/**
 * Waits for the connection to Chief's server, which reads more of the desktop bridge than
 * `desktop()` has: call that after this, then `push` the snapshot that mounts the notices.
 */
async function connectChief() {
  const subscribed = Promise.withResolvers<(snapshot: ChiefSnapshot) => void>();
  await using stack = new AsyncDisposableStack();
  stack.use(
    answerRpc(WS_METHODS.chiefSubscribe, () =>
      Stream.callback<ChiefSnapshot>((queue) =>
        Effect.sync(() =>
          subscribed.resolve((snapshot) => void Queue.offerUnsafe(queue, snapshot)),
        ),
      ),
    ),
  );
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <ChiefNotifications />
      </AppAtomRegistryProvider>,
    ),
  );
  const push = await subscribed.promise;
  const owned = stack.move();
  return {
    screen,
    push: (snapshot: ChiefSnapshot) => act(() => push(snapshot)),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

it("shows a question once, with its buttons, when permission arrives after it", async () => {
  appAtomRegistry.reset();
  using _reset = { [Symbol.dispose]: () => appAtomRegistry.reset() };
  using _server = installFakeEnvironment([threadWithHistory("chief", 0)], {
    settings: { chiefThreadId: "chief", phoneQuietHoursEnabled: false },
  });
  const permission = Promise.withResolvers<void>();
  const serve = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("/api/auth/session")) await permission.promise;
    return serve(input, init);
  };
  await using chief = await connectChief();
  using bridge = desktop();
  await chief.push(delivery().snapshot);
  await vi.waitFor(async () =>
    expect(
      (await navigator.locks.query()).held?.some(({ name }) => name === "chief-notifications"),
    ).toBe(true),
  );
  await act(() => permission.resolve());
  await vi.waitFor(() =>
    expect(bridge.showNotice).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "pilot",
        actions: [
          { key: "start", label: "Start" },
          { key: "no", label: "No" },
        ],
        replyPlaceholder: "Reply",
      }),
    ),
  );
  expect(bridge.showNotice).toHaveBeenCalledOnce();
});

const laptop = EnvironmentId.make("environment-laptop");
const readyWork = (name: string): InboxReadyItem => ({
  environmentId: laptop,
  threadId: ThreadId.make(name),
  threadTitle: name,
  source: "report",
  failed: false,
  what: `Try ${name}`,
  how: null,
  link: null,
  installedOn: [],
  reportedAt: at,
  doneAt: null,
  agedOutAt: null,
  settled: false,
});
const inbox = (ready: QuestionInboxState["ready"]): QuestionInboxState => ({
  status: "ok",
  asOf: at,
  chiefThreadId: null,
  questions: [],
  questionTotal: 0,
  parked: [],
  notCounted: { coordinator: 0, agents: 0 },
  ready,
  olderTotal: 0,
  lastRefusal: null,
});

it.each([
  ["keeps ready work announced", false],
  ["shows a tapped old answer again with only Open", true],
])("%s when its machine connects", async (_name, tapped) => {
  const known = readyWork("known");
  const knownId = `ready:${laptop}:known:${at}`;
  appAtomRegistry.reset();
  using _reset = { [Symbol.dispose]: () => appAtomRegistry.reset() };
  using _server = installFakeEnvironment([threadWithHistory("chief", 0)], {
    settings: { chiefThreadId: "chief", phoneQuietHoursEnabled: false },
  });
  using _inbox = answerRpc(WS_METHODS.questionInboxSubscribe, () =>
    Stream.concat(Stream.succeed(inbox([])), Stream.never),
  );
  const connected = Promise.withResolvers<void>();
  const connect = fakeDriver.connect;
  using _driver = vi.spyOn(fakeDriver, "connect").mockImplementation((entry) =>
    entry.target.environmentId === laptop
      ? Effect.andThen(
          Effect.promise(() => connected.promise),
          connect(entry),
        )
      : connect(entry),
  );
  const answerReady = vi.fn((_input: unknown) => Effect.never);
  await using _laptop = await addSecondEnvironment([], {
    environmentId: laptop,
    label: "Laptop",
    answers: {
      [WS_METHODS.questionInboxSubscribe]: () =>
        Stream.concat(Stream.succeed(inbox([known, readyWork("new")])), Stream.never),
      [WS_METHODS.chiefAnswerReady]: answerReady,
    },
  });
  await using chief = await connectChief();
  using bridge = desktop();
  const restore = await reloadAfter(bridge, {
    ...delivery(),
    notices: openNotices({
      cards: [],
      ready: [known],
      notify: "questions-and-ready",
      workspace: String,
      m: mSource,
    }),
  });
  restore();
  const { snapshot } = delivery();
  await chief.push({
    ...snapshot,
    profile: { ...snapshot.profile!, notify: "questions-and-ready" },
  });
  const shown = () => bridge.showNotice.mock.calls.map(([notice]) => notice.id);
  await vi.waitFor(() => expect(shown()).toEqual(["pilot"]));
  if (tapped) bridge.receive({ kind: "action", key: "works", id: knownId });
  expect(bridge.removeNotice).not.toHaveBeenCalled();

  await act(() => connected.resolve());
  const newId = `ready:${laptop}:new:${at}`;
  const expected = tapped ? ["pilot", knownId, newId] : ["pilot", newId];
  await vi.waitFor(() => expect(shown()).toEqual(expected));
  // Work on a server without Chief can't be answered from an alert, even by an older one.
  if (tapped) {
    const again = bridge.showNotice.mock.calls.find(([notice]) => notice.id === knownId)?.[0];
    expect(again?.actions?.map(({ key }) => key)).toEqual(["open"]);
  }
  expect(answerReady).not.toHaveBeenCalled();
  expect(bridge.removeNotice).not.toHaveBeenCalled();
  expect(chief.screen.router?.state.location.pathname).toBe("/");
});
