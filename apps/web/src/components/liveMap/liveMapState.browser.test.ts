import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefSnapshot } from "@t3tools/contracts/chief";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { PluginCardId, type PluginLiveState } from "@t3tools/contracts/pluginCards";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Atom from "effect/reactivity/Atom";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  addSecondEnvironment,
  answerRpc,
  ENVIRONMENT_ID,
  type FakeThread,
  fakeDriver,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";

await installFakeDriver();
const { openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("../../rpc/atomRegistry");
const { environmentCatalog } = await import("../../connection/catalog");
const { environmentPresentations } = await import("../../state/presentation");
const { environmentShell } = await import("../../state/shell");
const { useUiStateStore } = await import("../../uiStateStore");
const { pluginLiveStateAtomFamily } = await import("../../rpc/pluginCards");
const { liveMapStateAtom, mapFooterAtom } = await import("./liveMapState");

const LAPTOP = EnvironmentId.make("environment-laptop");
const AT = "2026-03-17T19:12:28.000Z";

const NO_CHIEF: ChiefSnapshot = {
  cards: [],
  chiefThreadId: null,
  profile: null,
  comingUp: [],
  done: [],
  finished: [],
  handedOn: [],
  memories: [],
};

const chat = (name: string, shell?: FakeThread["shell"]): FakeThread => ({
  ...threadWithHistory(name, 1),
  ...(shell ? { shell } : {}),
});

const waiting = {
  pendingRuntimeRequest: {
    id: "request-1",
    kind: "command",
    createdAt: DateTime.makeUnsafe(AT),
  },
} as never;

const keyOf = (environmentId: EnvironmentId, name: string) =>
  scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(name)));

function until<A>(atom: Atom.Atom<A>, passes: (value: A) => boolean): Promise<A> {
  const { promise, resolve } = Promise.withResolvers<A>();
  let stop: (() => void) | undefined;
  let done = false;
  stop = appAtomRegistry.subscribe(
    atom,
    (value) => {
      if (done || !passes(value)) return;
      done = true;
      resolve(value);
      queueMicrotask(() => stop?.());
    },
    { immediate: true },
  );
  return promise;
}

const serverIn = (environmentId: EnvironmentId) => (state: Atom.Type<typeof liveMapStateAtom>) =>
  state.servers.find((server) => server.environmentId === environmentId);

const chatIds = (state: Atom.Type<typeof liveMapStateAtom>) => state.chats.map(({ id }) => id);

function install(...fixtures: FakeThread[]) {
  const stack = new DisposableStack();
  stack.use(installFakeEnvironment(fixtures, { capabilities: { threadFollowers: true } }));
  stack.use(
    answerRpc(WS_METHODS.chiefSubscribe, () =>
      Stream.concat(Stream.succeed(NO_CHIEF), Stream.never),
    ),
  );
  return stack;
}

describe("the live map's state", () => {
  it("names Chief's server as not reached when it was out of contact at the start", async () => {
    const connect = fakeDriver.connect;
    using unreachable = vi
      .spyOn(fakeDriver, "connect")
      .mockImplementation((entry) =>
        entry.target.environmentId === LAPTOP ? Effect.never : connect(entry),
      );
    using _environment = install();
    await using _app = await openApp("/");
    await using _laptop = await addSecondEnvironment([], {
      environmentId: LAPTOP,
      label: "Laptop",
    });
    using _mounted = mount();

    const footer = await until(mapFooterAtom, ({ servers }) =>
      servers.some(({ environmentId }) => environmentId === LAPTOP),
    );

    expect(unreachable).toHaveBeenCalled();
    expect(appAtomRegistry.get(liveMapStateAtom).chief).toBeNull();
    expect(footer.servers).toContainEqual(
      expect.objectContaining({ label: "Laptop", note: "loading", since: null }),
    );
  });

  it("marks a server's chats through loading, a drop and a reconnect", async () => {
    const connect = fakeDriver.connect;
    let listGate: Promise<void> | null = null;
    using _gated = vi.spyOn(fakeDriver, "connect").mockImplementation((entry) =>
      entry.target.environmentId !== LAPTOP
        ? connect(entry)
        : connect(entry).pipe(
            Effect.map((lease) => ({
              ...lease,
              session: {
                ...lease.session,
                client: new Proxy(lease.session.client, {
                  get: (target, method) => {
                    const original = Reflect.get(target, method) as (
                      input: unknown,
                    ) => Stream.Stream<unknown>;
                    const gate = listGate;
                    return method !== ORCHESTRATION_V2_WS_METHODS.subscribeShell || gate === null
                      ? original
                      : (input: unknown) =>
                          Stream.unwrap(
                            Effect.promise(() => gate).pipe(Effect.as(original(input))),
                          );
                  },
                }),
              },
            })),
          ),
    );
    using _environment = install();
    await using _app = await openApp("/");
    await using laptop = await addSecondEnvironment([chat("remote", waiting)], {
      environmentId: LAPTOP,
      label: "Laptop",
      holdThreads: true,
    });
    const remote = keyOf(LAPTOP, "remote");

    await until(
      environmentPresentations.connectionPhaseAtom(LAPTOP),
      (phase) => phase === "connected",
    );

    using _mounted = mount();
    const loading = await until(mapFooterAtom, ({ servers }) =>
      servers.some(({ environmentId, note }) => environmentId === LAPTOP && note === "loading"),
    );
    expect(loading.servers).toContainEqual(expect.objectContaining({ label: "Laptop" }));

    laptop.sendThreads();
    const live = await until(liveMapStateAtom, (state) => state.asks.has(remote));
    expect(serverIn(LAPTOP)(live)).toMatchObject({ contact: "live", since: null });
    expect(serverIn(LAPTOP)(live)?.sendsFollowers).toBe(false);
    expect(serverIn(ENVIRONMENT_ID)(live)?.sendsFollowers).toBe(true);
    expect(appAtomRegistry.get(mapFooterAtom).servers).toContainEqual(
      expect.objectContaining({ environmentId: LAPTOP, note: "needs-update" }),
    );

    laptop.drop();
    await until(liveMapStateAtom, (state) => serverIn(LAPTOP)(state)?.contact === "offline");
    const dropped = appAtomRegistry.get(liveMapStateAtom);
    expect(chatIds(dropped)).toContain("remote");
    expect(dropped.asks.has(remote)).toBe(false);
    // The client says offline at once; the time waits for a minute out of contact.
    expect(serverIn(LAPTOP)(dropped)?.since).toBeNull();

    const list = Promise.withResolvers<void>();
    listGate = list.promise;
    laptop.allowReconnect();
    await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, LAPTOP);
    await until(
      environmentPresentations.connectionPhaseAtom(LAPTOP),
      (phase) => phase === "connected",
    );
    const resyncing = appAtomRegistry.get(liveMapStateAtom);
    expect(serverIn(LAPTOP)(resyncing)?.contact).toBe("connecting");
    expect(chatIds(resyncing)).toContain("remote");
    expect(resyncing.asks.has(remote)).toBe(false);

    list.resolve();
    const back = await until(liveMapStateAtom, (state) => state.asks.has(remote));
    expect(serverIn(LAPTOP)(back)).toMatchObject({ contact: "live", since: null });
  });

  it("gives the time contact ended, not the time of a later retry", async () => {
    using _environment = install();
    await using _app = await openApp("/");
    await using laptop = await addSecondEnvironment([], {
      environmentId: LAPTOP,
      label: "Laptop",
    });
    const phase = environmentPresentations.connectionPhaseAtom(LAPTOP);
    await until(phase, (value) => value === "connected");
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    const ended = Date.parse("2026-12-20T09:00:00.000Z");
    vi.setSystemTime(ended);
    laptop.drop();
    await until(phase, (value) => value !== "connected");
    vi.setSystemTime(ended + 60_000);
    const retried = Promise.withResolvers<void>();
    const connect = fakeDriver.connect;
    using _connects = vi.spyOn(fakeDriver, "connect").mockImplementation((entry) => {
      if (entry.target.environmentId === LAPTOP) retried.resolve();
      return connect(entry);
    });
    await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, LAPTOP);
    await retried.promise;

    using _mounted = mount();
    const state = await until(
      liveMapStateAtom,
      (value) => serverIn(LAPTOP)(value)?.contact === "offline",
    );

    expect(serverIn(LAPTOP)(state)?.since).toBe(ended);
  });

  it("says reconnecting for a minute, then offline since the drop, with no new event", async () => {
    using _environment = install();
    await using _app = await openApp("/");
    await using laptop = await addSecondEnvironment([chat("remote")], {
      environmentId: LAPTOP,
      label: "Laptop",
    });
    const phase = environmentPresentations.connectionPhaseAtom(LAPTOP);
    await until(phase, (value) => value === "connected");
    await until(environmentShell.hasSnapshotAtom(LAPTOP), (value) => value);
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    // setSystemTime alone fakes only the date, so the app's own timer still fires.
    const ended = Date.parse("2026-12-20T09:00:00.000Z");
    vi.setSystemTime(ended);
    laptop.drop();
    await until(phase, (value) => value !== "connected");
    // Three seconds short of the minute, which the app's timer then waits out.
    vi.setSystemTime(ended + 57_000);
    // One refusal the client retries, then an attempt that stays open, so no event follows.
    const { ConnectionTransientError } = await import("@t3tools/client-runtime/connection");
    const retrying = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    using _release = { [Symbol.dispose]: () => held.resolve() };
    let attempts = 0;
    const connect = fakeDriver.connect;
    using _refusing = vi.spyOn(fakeDriver, "connect").mockImplementation((entry) => {
      if (entry.target.environmentId !== LAPTOP) return connect(entry);
      attempts += 1;
      if (attempts === 1) {
        return Effect.fail(
          new ConnectionTransientError({ reason: "timeout", detail: "No answer." }),
        );
      }
      retrying.resolve();
      return Effect.promise(() => held.promise).pipe(Effect.andThen(connect(entry)));
    });
    laptop.allowReconnect();
    await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, LAPTOP);
    await retrying.promise;
    await until(phase, (value) => value === "reconnecting");
    using _mounted = mount();
    const footerIn = (footer: Atom.Type<typeof mapFooterAtom>) =>
      footer.servers.find((server) => server.environmentId === LAPTOP);

    const state = await until(
      liveMapStateAtom,
      (value) => serverIn(LAPTOP)(value)?.contact === "connecting",
    );
    expect(serverIn(LAPTOP)(state)?.since).toBeNull();
    expect(footerIn(appAtomRegistry.get(mapFooterAtom))).toMatchObject({
      note: "reconnecting",
      since: null,
    });

    vi.setSystemTime(ended + 60_000);
    const footer = await until(mapFooterAtom, (value) => footerIn(value)?.note === "offline");
    expect(footerIn(footer)?.since).toBe(ended);
    expect(serverIn(LAPTOP)(appAtomRegistry.get(liveMapStateAtom))).toMatchObject({
      contact: "offline",
      since: ended,
    });
  });

  it("says offline with no time for a server not reached since the page loaded", async () => {
    using _environment = install();
    await using _app = await openApp("/");
    const { ConnectionTransientError } = await import("@t3tools/client-runtime/connection");
    const connect = fakeDriver.connect;
    using _refusing = vi
      .spyOn(fakeDriver, "connect")
      .mockImplementation((entry) =>
        entry.target.environmentId === LAPTOP
          ? Effect.fail(new ConnectionTransientError({ reason: "timeout", detail: "No answer." }))
          : connect(entry),
      );
    await using _laptop = await addSecondEnvironment([], {
      environmentId: LAPTOP,
      label: "Laptop",
    });
    await until(
      environmentPresentations.connectionPhaseAtom(LAPTOP),
      (value) => value === "reconnecting",
    );
    using _mounted = mount();

    const state = await until(
      liveMapStateAtom,
      (value) => serverIn(LAPTOP)(value)?.contact === "offline",
    );

    expect(serverIn(LAPTOP)(state)?.since).toBeNull();
  });

  it("follows a snooze ending and a new decision, and stops with its last reader", async () => {
    const opened = Promise.withResolvers<Queue.Queue<PluginLiveState>>();
    using _live = answerRpc(WS_METHODS.pluginCardsSubscribeLive, () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<PluginLiveState>();
          opened.resolve(queue);
          return Stream.fromQueue(queue);
        }),
      ),
    );
    using _environment = install(chat("desk"));
    await using _app = await openApp("/");
    // Earlier tests in this file left the shared subscription on an unanswered stream.
    appAtomRegistry.refresh(
      pluginLiveStateAtomFamily({ environmentId: ENVIRONMENT_ID, input: {} }),
    );
    // setSystemTime alone fakes only the date, so the app's own timer still fires.
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    const start = Date.parse("2026-12-20T09:00:00.000Z");
    vi.setSystemTime(start);
    const soon = DateTime.makeUnsafe(start + 1_000);
    await using _laptop = await addSecondEnvironment(
      [chat("later", { snoozedAt: DateTime.makeUnsafe(AT), snoozedUntil: soon })],
      { environmentId: LAPTOP, label: "Laptop" },
    );

    const release = Promise.withResolvers<void>();
    const subscribe = useUiStateStore.subscribe;
    const spy = vi.spyOn(useUiStateStore, "subscribe").mockImplementation((listener) => {
      const stop = subscribe(listener);
      return () => {
        stop();
        release.resolve();
      };
    });
    const mounted = mount();
    spy.mockRestore();

    await until(mapFooterAtom, ({ snoozed }) => snoozed === 1);
    expect(chatIds(appAtomRegistry.get(liveMapStateAtom))).not.toContain("later");
    vi.setSystemTime(start + 1_000);
    const woken = await until(liveMapStateAtom, (state) =>
      chatIds(state).includes(ThreadId.make("later")),
    );
    expect(chatIds(woken)).toContain("desk");
    expect(appAtomRegistry.get(mapFooterAtom).snoozed).toBe(0);

    const desk = keyOf(ENVIRONMENT_ID, "desk");
    expect(woken.asks.has(desk)).toBe(false);
    Queue.offerUnsafe(await opened.promise, {
      asOf: AT,
      initiatives: [],
      children: [],
      decisions: [
        {
          cardId: PluginCardId.make("card-1"),
          decisionId: "decision-1",
          dir: "/tmp/initiative",
          kind: "question",
          question: "Ship it?",
          initiative: null,
          part: "one",
          threadId: ThreadId.make("desk"),
          needsPerson: true,
          raisedAt: AT,
          applyAfter: null,
          waitsOnPerson: true,
        },
      ],
      waitingThreadIds: [],
      dispatch: {
        checkedAt: AT,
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
    });
    await until(liveMapStateAtom, (state) => state.asks.has(desk));

    mounted[Symbol.dispose]();
    await release.promise;
  });
});

function mount() {
  const state = appAtomRegistry.mount(liveMapStateAtom);
  const footer = appAtomRegistry.mount(mapFooterAtom);
  return {
    [Symbol.dispose]: () => {
      state();
      footer();
    },
  };
}
