import {
  AccountSwitchingError,
  type AccountSwitchListInput,
  type AccountSwitchRecord,
} from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { SWITCH_LOG_RETENTION_DAYS } from "@t3tools/shared/accountSwitching";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  accountSwitchListKey,
  combineSwitchLists,
  createAccountSwitchingAtoms,
} from "@t3tools/client-runtime/state/account-switching";

const DEVBOX = EnvironmentId.make("devbox-biruk");
const MACBOOK = EnvironmentId.make("macbook");
const WORK = EnvironmentId.make("devbox-work");
const at = (iso: string) => DateTime.makeUnsafe(iso);
const NOW_MS = Date.parse("2026-12-22T12:00:30.000Z");
const DAY_MS = 86_400_000;
const main = AccountKey.make("codex:main:none");
const spare = AccountKey.make("codex:spare:none");

const INPUT: AccountSwitchListInput = {
  since: at("2026-12-15T10:00:00.000Z"),
  accountKeys: [main, spare],
  threadId: ThreadId.make("thread-a"),
  limit: 20,
};

const record = (switchId: string, when: string, settledAt: string | null): AccountSwitchRecord => ({
  switchId,
  threadId: ThreadId.make("thread-a"),
  environmentId: DEVBOX,
  runId: RunId.make(`run-${switchId}`),
  threadTitle: null,
  provider: "codex",
  poolKey: AccountPoolKey.make("codex:personal"),
  fromAccountKey: main,
  toAccountKey: spare,
  fromInstanceId: ProviderInstanceId.make("codex-main"),
  toInstanceId: ProviderInstanceId.make("codex-spare"),
  at: at(when),
  reason: "pinned",
  trigger: null,
  method: "nativeResume",
  contextTokens: null,
  compactedFromTokens: null,
  savedMinutes: null,
  firstTurnCacheWriteTokens: null,
  settledAt: settledAt === null ? null : at(settledAt),
});

describe("accountSwitchListKey", () => {
  it.each([
    { name: "a copy", input: { ...INPUT } },
    { name: "a later second", input: { ...INPUT, since: at("2026-12-15T10:00:59.999Z") } },
    { name: "accounts in another order", input: { ...INPUT, accountKeys: [spare, main] } },
  ])("gives $name the same key", ({ input }) => {
    expect(accountSwitchListKey(input)).toBe(accountSwitchListKey(INPUT));
  });

  it.each([
    { name: "another minute", input: { ...INPUT, since: at("2026-12-15T10:01:00.000Z") } },
    { name: "other accounts", input: { ...INPUT, accountKeys: [main] } },
    { name: "another thread", input: { ...INPUT, threadId: ThreadId.make("thread-b") } },
    { name: "another limit", input: { ...INPUT, limit: 21 } },
  ])("gives $name a different key", ({ input }) => {
    expect(accountSwitchListKey(input)).not.toBe(accountSwitchListKey(INPUT));
  });
});

describe("combineSwitchLists", () => {
  const failure = new AccountSwitchingError({ reason: "logUnavailable", message: "Unreadable." });

  it("merges the successes and reports what is pending or failed", () => {
    const listed = record("one", "2026-12-20T10:00:00.000Z", null);
    expect(
      combineSwitchLists([
        { environmentId: DEVBOX, result: AsyncResult.success({ switches: [listed] }) },
        { environmentId: MACBOOK, result: AsyncResult.initial(true) },
        { environmentId: WORK, result: AsyncResult.fail(failure) },
      ]),
    ).toStrictEqual({ switches: [listed], pending: true, failedEnvironments: [WORK] });
  });

  it("is not pending once every environment has answered", () => {
    expect(
      combineSwitchLists([
        { environmentId: DEVBOX, result: AsyncResult.success({ switches: [] }) },
      ]),
    ).toStrictEqual({ switches: [], pending: false, failedEnvironments: [] });
  });

  it("keeps what each environment listed, not only the last", () => {
    const first = record("first", "2026-12-19T10:00:00.000Z", null);
    const shared = record("shared", "2026-12-20T10:00:00.000Z", null);
    const sharedSettled = record("shared", "2026-12-20T10:00:00.000Z", "2026-12-20T10:05:00.000Z");
    const last = record("last", "2026-12-21T10:00:00.000Z", null);
    expect(
      combineSwitchLists([
        { environmentId: DEVBOX, result: AsyncResult.success({ switches: [shared, first] }) },
        {
          environmentId: MACBOOK,
          result: AsyncResult.success({ switches: [last, sharedSettled] }),
        },
      ]).switches,
    ).toStrictEqual([last, sharedSettled, first]);
  });

  it.each([
    { name: "in either order", order: [DEVBOX, MACBOOK] },
    { name: "the other way round", order: [MACBOOK, DEVBOX] },
  ])("shows a still open switch known to two environments once, $name", ({ order }) => {
    const open = record("one", "2026-12-20T10:00:00.000Z", null);
    expect(
      combineSwitchLists(
        order.map((environmentId) => ({
          environmentId,
          result: AsyncResult.success({ switches: [open] }),
        })),
      ).switches,
    ).toStrictEqual([open]);
  });

  it("shows a switch known to two environments once, settled, newest first", () => {
    const open = record("one", "2026-12-20T10:00:00.000Z", null);
    const settled = record("one", "2026-12-20T10:00:00.000Z", "2026-12-20T10:05:00.000Z");
    const later = record("two", "2026-12-21T10:00:00.000Z", null);
    expect(
      combineSwitchLists([
        { environmentId: DEVBOX, result: AsyncResult.success({ switches: [open] }) },
        { environmentId: MACBOOK, result: AsyncResult.success({ switches: [later, settled] }) },
      ]).switches,
    ).toStrictEqual([later, settled]);
  });
});

const listThrough = Effect.fn("AccountSwitchingTest.listThrough")(function* (
  input: AccountSwitchListInput,
  answer: Effect.Effect<
    unknown,
    AccountSwitchingError | EnvironmentAuthorizationError
  > = Effect.succeed({ switches: [] }),
) {
  const clock = { ...(yield* Clock.Clock), currentTimeMillis: Effect.succeed(NOW_MS) };
  const calls: Array<unknown> = [];
  const client = {
    [WS_METHODS.switchingListSwitches]: (sent: unknown) =>
      Effect.sync(() => calls.push(sent)).pipe(Effect.andThen(answer)),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession = {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: () => Stream.never,
    socketOpened: Effect.void,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: DEVBOX,
      label: DEVBOX,
      httpBaseUrl: "https://environment.example.test",
      wsBaseUrl: "wss://environment.example.test",
    }),
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const environments = EnvironmentRegistry.EnvironmentRegistry.of({
    run: (_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const atoms = createAccountSwitchingAtoms(
    Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
        Layer.succeed(Clock.Clock, clock),
      ),
    ),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const result = yield* AtomRegistry.toStream(
    registry,
    atoms.switches({ environmentId: DEVBOX, input }),
  ).pipe(
    Stream.filter((result) => !AsyncResult.isInitial(result) && !result.waiting),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
  return { result, calls };
});

describe("combineSwitchLists with the atoms' results", () => {
  it.effect("accepts the error union the atom yields", () =>
    Effect.gen(function* () {
      const listed = record("one", "2026-12-20T10:00:00.000Z", null);
      const answered = yield* listThrough(INPUT, Effect.succeed({ switches: [listed] }));
      const refused = yield* listThrough(
        INPUT,
        Effect.fail(
          new EnvironmentAuthorizationError({
            message: "Not allowed.",
            requiredScope: AuthOrchestrationReadScope,
          }),
        ),
      );
      expect(
        combineSwitchLists([
          { environmentId: DEVBOX, result: answered.result },
          { environmentId: WORK, result: refused.result },
        ]),
      ).toStrictEqual({ switches: [listed], pending: false, failedEnvironments: [WORK] });
    }),
  );
});

describe("createAccountSwitchingAtoms", () => {
  it.effect("lists switches with the range start back as a date, on the whole minute", () =>
    Effect.gen(function* () {
      const { result, calls } = yield* listThrough({
        ...INPUT,
        since: at("2026-12-15T10:00:42.000Z"),
      });
      expect(Option.getOrThrow(AsyncResult.value(result))).toStrictEqual({ switches: [] });
      expect(calls).toStrictEqual([INPUT]);
    }),
  );

  it.effect("keeps a range that rounds past the retention limit inside it", () =>
    Effect.gen(function* () {
      const insideBySeconds = DateTime.makeUnsafe(
        NOW_MS - SWITCH_LOG_RETENTION_DAYS * DAY_MS + 5_000,
      );
      const { calls } = yield* listThrough({ ...INPUT, since: insideBySeconds });
      const [sent] = calls as ReadonlyArray<AccountSwitchListInput>;
      expect(DateTime.toEpochMillis(sent!.since)).toBeGreaterThanOrEqual(
        NOW_MS - SWITCH_LOG_RETENTION_DAYS * DAY_MS,
      );
    }),
  );
});
