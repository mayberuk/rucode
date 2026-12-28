import {
  ThreadId,
  WS_METHODS,
  type ChiefCard,
  type ChiefSnapshot,
  type DesktopNoticeEvent,
  type DesktopNoticeInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { mSource } from "gt-react";
import { type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";

import {
  answerRpc,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act, render, stubGlobal } from "../../../test/render";
import { openNotices } from "./chiefNotifications.logic";

await installFakeDriver();
const { NoticeHost } = await import("./ChiefNotifications");
const { openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("../../rpc/atomRegistry");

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
  const listeners = new Set<(event: DesktopNoticeEvent) => void>();
  const bridge = {
    showNotice: vi.fn(async (_notice: DesktopNoticeInput) => true),
    removeNotice: vi.fn(async (_id: string) => {}),
    keepOpenForNotices: vi.fn(async (_on: boolean) => {}),
    onNoticeEvent: (listener: (event: DesktopNoticeEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    ...stubGlobal("desktopBridge", bridge),
    ...bridge,
    receive(event: DesktopNoticeEvent) {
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

it("waits through quiet hours, omits settled work in the morning and withdraws on focus", async () => {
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
  expect(bridge.showNotice).toHaveBeenCalledTimes(2);
});

it("waits for the first snapshot and opens Chief from a plain browser notification outside Chief", async () => {
  const sent: EventTarget[] = [];
  const close = vi.fn();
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
