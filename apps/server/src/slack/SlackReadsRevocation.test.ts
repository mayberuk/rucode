import { describe, expect, it } from "@effect/vitest";
import { SlackChannelId, SlackError, SlackUserId } from "@t3tools/contracts/slack";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SlackDirectory from "./SlackDirectory.ts";
import {
  SlackGateway,
  type SlackReadTool,
  type SlackToolArgs,
  type SlackToolResponse,
} from "./SlackGateway.ts";
import * as SlackLocalState from "./SlackLocalState.ts";
import * as SlackReads from "./SlackReads.ts";
import * as SlackSearchBudget from "./SlackSearchBudget.ts";
import * as SlackStore from "./SlackStore.ts";

type Handlers = {
  readonly [T in SlackReadTool]?: (
    args: SlackToolArgs[T],
  ) => Effect.Effect<SlackToolResponse<T>, SlackError>;
};

const database = SlackStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const channelId = SlackChannelId.make("CDEPLOYS");
const cachedMessage = { ts: "3400000.000000", text: "Deploy finished" };
const channelInfo = { channel: { id: channelId, name: "deploys" } };
const historyPage = { messages: [cachedMessage, { ts: "500000.000000", text: "Old deploy" }] };
const channelNotFound = new SlackError({ reason: "not-found", message: "channel_not_found" });
const rateLimited = new SlackError({ reason: "rate-limited", message: "ratelimited" });
const ownerChanges = [
  { change: "the store owner changes first", updateReadsIdentity: false },
  { change: "the store owner and read identity both change", updateReadsIdentity: true },
];

const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect).pipe(Effect.orDie);

const setup = Effect.gen(function* () {
  yield* TestClock.adjust("40 days");
  const store = yield* SlackStore.SlackStore;
  yield* store.setDirectoryLoadedAt(yield* Clock.currentTimeMillis);
  const history = yield* Ref.make<
    Effect.Effect<SlackToolResponse<"slack_get_channel_history">, SlackError>
  >(
    // History before the retention window leaves a cursor for paging outside the local copy.
    Effect.succeed(historyPage),
  );
  const info = yield* Ref.make<
    Effect.Effect<SlackToolResponse<"slack_get_channel_info">, SlackError>
  >(Effect.succeed(channelInfo));
  const historyCalls: Array<SlackToolArgs["slack_get_channel_history"]> = [];
  const handlers: Handlers = {
    slack_get_channel_info: () => Ref.get(info).pipe(Effect.flatten),
    slack_get_channel_history: (args) => {
      historyCalls.push(args);
      return Ref.get(history).pipe(Effect.flatten);
    },
  };
  const gateway = SlackGateway.of({
    call(tool, args) {
      const handler = handlers[tool];
      return handler === undefined
        ? Effect.die(new Error(`Unexpected Slack tool: ${tool}`))
        : handler(args);
    },
  });
  const directory = yield* SlackDirectory.make.pipe(
    Effect.provideService(SlackGateway, gateway),
    Effect.provideService(SlackStore.SlackStore, store),
  );
  const budget = yield* SlackSearchBudget.make;
  const localState = yield* SlackLocalState.make.pipe(Effect.provide(KeyValueStore.layerMemory));
  const reads = yield* SlackReads.make.pipe(
    Effect.provideService(SlackGateway, gateway),
    Effect.provideService(SlackDirectory.SlackDirectory, directory),
    Effect.provideService(SlackSearchBudget.SlackSearchBudget, budget),
    Effect.provideService(SlackLocalState.SlackLocalState, localState),
    Effect.provideService(SlackStore.SlackStore, store),
  );
  const identity = { userId: SlackUserId.make("UME"), teamId: undefined };
  yield* store.claimOwner(identity);
  yield* reads.setIdentity(identity);

  const readLatest = reads.readConversation({ channelId });
  const storedMessages = store.messages({ channelId, threadTs: null, limit: 10 });
  const conversations = store.conversations([channelId]);
  const readable = conversations.pipe(Effect.map((rows) => rows.get(channelId)?.readable));

  yield* readLatest;
  const cached = yield* readLatest;
  expect(cached.messages).toMatchObject([cachedMessage]);
  expect(cached.nextCursor).toBe(`local:${cachedMessage.ts}`);
  expect(historyCalls).toHaveLength(1);
  expect(yield* readable).toBe(true);

  const channels = [...(yield* conversations).values()];
  const messages = yield* storedMessages;
  const switchOwner = Effect.fnUntraced(function* (updateReadsIdentity: boolean) {
    const other = { userId: SlackUserId.make("UOTHER"), teamId: undefined };
    yield* store.claimOwner(other);
    if (updateReadsIdentity) yield* reads.setIdentity(other);
    yield* store.upsertConversations(channels.map((channel) => ({ ...channel, name: "releases" })));
    yield* store.upsertMessages(
      messages.map((message) => ({ ...message, text: "Release finished" })),
    );
  });

  const readOlder = reads.readConversation({ channelId, cursor: cached.nextCursor });
  return {
    history,
    historyCalls,
    info,
    readLatest,
    readOlder,
    storedMessages,
    conversations,
    readable,
    switchOwner,
  };
});

describe("SlackReads.readConversation access revocation", () => {
  it.effect("forgets refused history and reloads it after access returns", () =>
    Effect.gen(function* () {
      const { history, historyCalls, readLatest, readOlder, storedMessages, readable } =
        yield* setup;
      yield* TestClock.adjust("31 seconds");
      yield* Ref.set(history, Effect.fail(channelNotFound));

      expect(yield* failure(readOlder)).toMatchObject({ reason: "not-found" });
      expect(historyCalls.at(-1)).toMatchObject({
        channel_id: channelId,
        latest: cachedMessage.ts,
      });
      expect(yield* failure(readLatest)).toMatchObject({ reason: "not-found" });
      expect(historyCalls).toHaveLength(2);
      expect(yield* readable).toBe(false);
      expect(yield* storedMessages).toStrictEqual([]);

      yield* Ref.set(history, Effect.succeed({ messages: [cachedMessage] }));
      yield* TestClock.adjust("59 seconds");
      expect(yield* failure(readLatest)).toMatchObject({ reason: "not-found" });
      expect(historyCalls).toHaveLength(2);

      yield* TestClock.adjust("2 seconds");
      expect((yield* readLatest).messages).toMatchObject([cachedMessage]);
      expect(historyCalls).toHaveLength(3);
      expect(yield* readable).toBe(true);
      expect(yield* storedMessages).toMatchObject([cachedMessage]);
    }).pipe(Effect.provide(database)),
  );

  it.effect.each(ownerChanges)(
    "preserves the new owner's history when $change during a history request",
    ({ updateReadsIdentity }) =>
      Effect.gen(function* () {
        const { history, readOlder, storedMessages, readable, switchOwner } = yield* setup;
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(
          history,
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.fail(channelNotFound)),
          ),
        );

        const pending = yield* failure(readOlder).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* switchOwner(updateReadsIdentity);
        const stored = yield* storedMessages;
        expect(stored).toMatchObject([{ ts: cachedMessage.ts, text: "Release finished" }]);

        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(pending)).toMatchObject({ reason: "not-found" });
        expect(yield* readable).toBe(true);
        expect(yield* storedMessages).toStrictEqual(stored);
      }).pipe(Effect.provide(database)),
  );

  it.effect.each(ownerChanges)(
    "preserves the new owner's conversation when $change during an access re-check",
    ({ updateReadsIdentity }) =>
      Effect.gen(function* () {
        const { history, info, readOlder, readLatest, conversations, switchOwner } = yield* setup;
        yield* Ref.set(history, Effect.fail(channelNotFound));
        expect(yield* failure(readOlder)).toMatchObject({ reason: "not-found" });
        yield* Ref.set(history, Effect.succeed(historyPage));
        yield* TestClock.adjust("10 minutes");

        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(
          info,
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(channelInfo),
          ),
        );

        const pending = yield* Effect.result(readLatest).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* switchOwner(updateReadsIdentity);
        const stored = yield* conversations;
        expect(stored.get(channelId)).toMatchObject({ name: "releases", readable: true });

        yield* Deferred.succeed(release, undefined);
        const result = yield* Fiber.join(pending);
        expect(yield* conversations).toStrictEqual(stored);
        expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "unavailable" } });
      }).pipe(Effect.provide(database)),
  );

  it.effect("forgets stored history when a background sync is refused", () =>
    Effect.gen(function* () {
      const failures = yield* Queue.unbounded<void>();
      const logger = Logger.make(({ message }) => {
        const [first] = Array.isArray(message) ? message : [message];
        if (first === "Slack conversation sync failed") Queue.offerUnsafe(failures, undefined);
      });

      yield* Effect.gen(function* () {
        const { history, historyCalls, readLatest, storedMessages, readable } = yield* setup;
        const release = yield* Deferred.make<void>();
        yield* TestClock.adjust("31 seconds");
        yield* Ref.set(
          history,
          Deferred.await(release).pipe(Effect.andThen(Effect.fail(channelNotFound))),
        );

        expect((yield* readLatest).messages).toMatchObject([cachedMessage]);
        yield* Deferred.succeed(release, undefined);
        yield* Queue.take(failures).pipe(Effect.orDie);

        expect(historyCalls.at(-1)).toMatchObject({
          channel_id: channelId,
          oldest: cachedMessage.ts,
        });
        expect(yield* failure(readLatest)).toMatchObject({ reason: "not-found" });
        expect(historyCalls).toHaveLength(2);
        expect(yield* readable).toBe(false);
        expect(yield* storedMessages).toStrictEqual([]);
      }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    }).pipe(Effect.provide(database)),
  );

  it.effect("keeps the cache through rate limiting and drops it when access is revoked", () =>
    Effect.gen(function* () {
      const { history, readLatest, readOlder, storedMessages, readable } = yield* setup;
      const stored = yield* storedMessages;
      yield* Ref.set(history, Effect.fail(rateLimited));

      expect(yield* failure(readOlder)).toMatchObject({ reason: "rate-limited" });
      expect(yield* readable).toBe(true);
      expect(yield* storedMessages).toStrictEqual(stored);

      yield* Ref.set(history, Effect.succeed({ messages: [] }));
      expect((yield* readLatest).messages).toMatchObject([cachedMessage]);
      expect((yield* readOlder).messages).toStrictEqual([]);

      yield* Ref.set(history, Effect.fail(channelNotFound));
      expect(yield* failure(readOlder)).toMatchObject({ reason: "not-found" });
      expect(yield* readable).toBe(false);
      expect(yield* storedMessages).toStrictEqual([]);
    }).pipe(Effect.provide(database)),
  );
});
