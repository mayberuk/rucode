import { ChiefError, type ChiefPushSubscribeInput } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { CoordinatorStore } from "../persistence/CoordinatorStore.ts";
import { ReadyToTry } from "../questions/ReadyToTry.ts";
import { quietWindow } from "../relay/quietHours.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { pushAddress, sendPush, type PushPayload } from "../webPush/send.ts";
import { createVapidKeys } from "../webPush/vapid.ts";
import { ChiefCards, ChiefDirectory, ChiefNotify, notAvailable } from "./services.ts";

export const unavailable = ChiefNotify.of({
  subscribe: notAvailable,
  unsubscribe: notAvailable,
  publicKey: Effect.succeed({ publicKey: "" }),
});

const KEY_NAME = "chief-vapid-key-pair";
const keyPairJson = Schema.fromJsonString(
  Schema.Struct({
    publicKey: Schema.String.check(Schema.isPattern(/^[\w-]{87}$/)),
    privateKey: Schema.String.check(Schema.isPattern(/^[\w-]{43}$/)),
  }),
);
const decodeKeyPair = Schema.decodeEffect(keyPairJson);
const encodeKeyPair = Schema.encodeEffect(keyPairJson);
const encoder = new TextEncoder();
const retryDelays = [0, 1_000, 5_000, 30_000];
const unsupportedAddress = () =>
  new ChiefError({ reason: "unsupported-push-address", detail: "Unsupported push address." });
const keyFailure = () =>
  new ChiefError({ reason: "store-failed", detail: "Could not load Chief's notification key." });
const subscriptionFailure = () =>
  new ChiefError({
    reason: "store-failed",
    detail: "Could not save Chief's notification subscription.",
  });

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const store = yield* CoordinatorStore;
  const cards = yield* ChiefCards;
  const directory = yield* ChiefDirectory;
  const ready = yield* ReadyToTry;
  const settings = yield* ServerSettingsService;
  const environment = yield* ServerEnvironmentIdentity;
  const digest = yield* Digest.Digest;
  const scope = yield* Effect.scope;
  const timeZone = Option.getOrElse(
    yield* Effect.serviceOption(DateTime.CurrentTimeZone),
    DateTime.zoneMakeLocal,
  );

  const readKeys = secrets.get(KEY_NAME).pipe(Effect.mapError(keyFailure));
  const parseKeys = (data: Uint8Array) =>
    decodeKeyPair(new TextDecoder().decode(data)).pipe(Effect.mapError(keyFailure));
  let cachedKeys: ReturnType<typeof createVapidKeys> | undefined;
  const keys = Effect.gen(function* () {
    if (cachedKeys !== undefined) return cachedKeys;
    const saved = yield* readKeys;
    if (Option.isSome(saved)) {
      cachedKeys = yield* parseKeys(saved.value);
      return cachedKeys;
    }
    const created = yield* Effect.try({ try: createVapidKeys, catch: keyFailure });
    const json = yield* encodeKeyPair(created).pipe(Effect.mapError(keyFailure));
    const published = yield* secrets.create(KEY_NAME, encoder.encode(json)).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        ServerSecretStore.isSecretAlreadyExistsError(error)
          ? Effect.succeed(false)
          : Effect.fail(keyFailure()),
      ),
    );
    if (published) {
      cachedKeys = created;
    } else {
      const winner = yield* readKeys;
      if (Option.isNone(winner)) return yield* keyFailure();
      cachedKeys = yield* parseKeys(winner.value);
    }
    return cachedKeys;
  });

  const subscriptionId = (endpoint: string) =>
    digest.digestHex(Digest.sha256, encoder.encode(endpoint));
  const subscribe: ChiefNotify["Service"]["subscribe"] = Effect.fn("ChiefNotify.subscribe")(
    function* (input) {
      const url = pushAddress(input.endpoint);
      if (url === null) return yield* unsupportedAddress();
      const endpoint = url.href;
      const id = yield* subscriptionId(endpoint);
      yield* store
        .inTransaction(
          Effect.gen(function* () {
            const previous = yield* store.getRecord("chief-push", id);
            const at = DateTime.formatIso(yield* DateTime.now);
            yield* store.putRecord({
              kind: "chief-push",
              id,
              status: null,
              threadId: null,
              createdAt: Option.getOrUndefined(previous)?.createdAt ?? at,
              updatedAt: at,
              body: { ...input, endpoint },
            });
          }),
        )
        .pipe(Effect.mapError(subscriptionFailure));
    },
  );
  const unsubscribe: ChiefNotify["Service"]["unsubscribe"] = Effect.fn("ChiefNotify.unsubscribe")(
    function* ({ endpoint }) {
      const url = pushAddress(endpoint);
      if (url === null) return yield* unsupportedAddress();
      const id = yield* subscriptionId(url.href);
      yield* store.removeRecord("chief-push", id).pipe(Effect.mapError(subscriptionFailure));
    },
  );

  const readSubscription = (id: string) =>
    store.getRecord("chief-push", id).pipe(Effect.map(Option.getOrUndefined));
  const removeGone = Effect.fn("ChiefNotify.removeGone")(function* (
    id: string,
    sent: ChiefPushSubscribeInput,
  ) {
    yield* store.inTransaction(
      Effect.gen(function* () {
        const row = yield* readSubscription(id);
        if (
          row?.body.endpoint === sent.endpoint &&
          row.body.auth === sent.auth &&
          row.body.p256dh === sent.p256dh
        ) {
          yield* store.removeRecord("chief-push", id);
        }
      }),
    );
  });

  const waitForQuietHours = Effect.scoped(
    Effect.gen(function* () {
      const changes = yield* settings.subscribeChanges;
      while (true) {
        const current = yield* settings.getSettings;
        const now = yield* Clock.currentTimeMillis;
        const window = quietWindow(current, now, timeZone);
        if (!window.quiet) return;
        yield* Stream.runHead(changes).pipe(
          Effect.timeoutOrElse({
            duration: window.changesAtMs - now,
            orElse: () => Effect.succeedNone,
          }),
        );
      }
    }),
  );

  const chiefFor = Effect.fn("ChiefNotify.chiefFor")(function* (forReady: boolean) {
    const current = yield* directory.here;
    if (!current?.profile?.on || current.profile.notify === "never") return null;
    if (forReady && current.profile.notify !== "questions-and-ready") return null;
    return current.thread.id;
  });

  const deliver = Effect.fn("ChiefNotify.deliver")(
    function* <E>(
      forReady: boolean,
      resolve: (path: string) => Effect.Effect<PushPayload | null, E>,
    ) {
      const chiefThreadId = yield* chiefFor(forReady);
      if (chiefThreadId === null) return;
      const subscriptions = yield* store.listRecords({ kind: "chief-push", limit: -1 });
      if (subscriptions.length === 0) return;
      const environmentId = yield* environment.getEnvironmentId;
      const path = forReady
        ? "/needs-you#ready-to-try"
        : `/${encodeURIComponent(environmentId)}/${encodeURIComponent(chiefThreadId)}`;
      yield* Effect.forEach(
        subscriptions,
        ({ id }) =>
          Effect.gen(function* () {
            for (const delay of retryDelays) {
              if (delay > 0) yield* Effect.sleep(delay);
              yield* waitForQuietHours;
              if ((yield* chiefFor(forReady)) !== chiefThreadId) return;
              const row = yield* readSubscription(id);
              if (!row) return;
              const keyPair = yield* keys;
              const payload = yield* resolve(path);
              if (!payload) return;
              const result = yield* sendPush(row.body, payload, keyPair);
              if (result === "gone") yield* removeGone(id, row.body);
              if (result !== "retry") return;
            }
          }).pipe(Effect.ignore),
        { concurrency: 4, discard: true },
      );
    },
    (effect) => Effect.ignore(effect),
  );

  const open = new Map<string, Fiber.Fiber<void> | null>();
  for (const { id, status } of yield* cards.open.pipe(Effect.orElseSucceed(() => []))) {
    if (status === "open") open.set(id, null);
  }
  yield* Effect.forkScoped(
    Stream.runForEach(
      cards.changes,
      Effect.fn("ChiefNotify.cardChanged")(function* ({ id, status }) {
        if (status !== "open") {
          const active = open.get(id);
          open.delete(id);
          if (active) yield* Fiber.interrupt(active);
          return;
        }
        if (open.has(id)) return;
        const delivery = deliver(false, (path) =>
          store.getRecord("chief-card", id).pipe(
            Effect.map((row) => {
              const card = Option.getOrUndefined(row)?.body;
              return card?.status === "open"
                ? { id, workspace: card.workspaceId, question: card.text, path }
                : null;
            }),
          ),
        );
        open.set(id, yield* Effect.forkIn(delivery, scope));
      }),
    ),
    { startImmediately: true },
  );

  const reported = new Map(
    (yield* ready.list).map(({ threadId, reportedAt }) => [threadId, reportedAt]),
  );
  yield* Effect.forkScoped(
    Stream.runForEach(
      ready.changes,
      Effect.fn("ChiefNotify.readyChanged")(function* (threadId) {
        const current = (yield* ready.list).find(
          (item) => item.threadId === threadId && item.agedOutAt === null,
        );
        if (!current || reported.get(threadId) === current.reportedAt) return;
        reported.set(threadId, current.reportedAt);
        yield* Effect.forkIn(
          deliver(true, (path) =>
            ready.list.pipe(
              Effect.map((items) => {
                const item = items.find(
                  (entry) => entry.threadId === threadId && entry.reportedAt === current.reportedAt,
                );
                return item?.agedOutAt === null &&
                  item.doneAt === null &&
                  !item.failed &&
                  item.what !== null
                  ? {
                      id: `ready:${threadId}:${item.reportedAt}`,
                      workspace: null,
                      question: item.what,
                      path,
                    }
                  : null;
              }),
            ),
          ),
          scope,
        );
      }),
    ),
    { startImmediately: true },
  );

  return ChiefNotify.of({
    subscribe,
    unsubscribe,
    publicKey: keys.pipe(Effect.map(({ publicKey }) => ({ publicKey }))),
  });
});

export const layer = Layer.effect(ChiefNotify, make);
