import { describe, expect, it } from "@effect/vitest";
import {
  AccountPoolError,
  type AccountPoolBook,
  type AccountPoolSnapshot,
} from "@t3tools/contracts/accountPools";
import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistrySnapshot,
} from "@t3tools/contracts/accounts";
import { AuthProvidersManageScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createAccountEnvironmentAtoms } from "./accounts.ts";
import { createAccountPoolAtoms, syncPoolBooks } from "./accountPools.ts";

const laptop = EnvironmentId.make("laptop");
const added = {
  key: AccountKey.make("new"),
  provider: "codex",
  label: "New",
  scope: "personal",
  planKind: "individual",
  plan: null,
  organizationId: null,
  poolOverride: null,
  color: "#4f7ee0",
  icon: "leaf",
  createdAt: DateTime.makeUnsafe(3),
  updatedAt: DateTime.makeUnsafe(3),
} as const;
const desk = EnvironmentId.make("desk");
const poolId = AccountPoolKey.make("home");
const edit = { _tag: "renamePool", poolId, name: "New" } as const;
const book = (name: string, at: number): AccountPoolBook => ({
  ...emptyPoolBook(),
  pools: [
    {
      id: poolId,
      provider: "codex",
      existence: { removed: false, replacedBy: null, stamp: { at: 0, by: laptop } },
      settings: {
        name,
        owner: null,
        switchAutomatically: true,
        keep: { _tag: "percent", left: 2 },
        stamp: { at, by: laptop },
      },
    },
  ],
});
const old = book("Old", 1);
const current = book("Current", 2);
const changed = book("New", 3);
const ready = (value: AccountPoolBook): AccountPoolSnapshot => ({
  book: value,
  state: "ready",
  conversion: null,
});
const machine = (environmentId: EnvironmentId, value: AccountPoolBook) => ({
  environmentId,
  snapshot: ready(value),
});

describe("pool sync", () => {
  it("combines disjoint changes in either order and stops when both copies match", () => {
    const defaults = [
      { environmentId: desk, provider: "codex", poolId, stamp: { at: 1, by: desk } },
    ] as const;
    const merged = { ...current, machineDefaults: defaults };
    const machines = [
      machine(laptop, current),
      machine(desk, { ...old, machineDefaults: defaults }),
    ];
    for (const pair of [machines, machines.toReversed()]) {
      const plan = syncPoolBooks(pair);
      expect(plan.book).toEqual(merged);
      expect(plan.targets.toSorted()).toEqual([desk, laptop]);
    }
    expect(syncPoolBooks([machine(laptop, merged), machine(desk, merged)]).targets).toEqual([]);
  });

  it("ignores the order in which two hosts appended the same pools", () => {
    const other = { ...current.pools[0]!, id: AccountPoolKey.make("spare") };
    const left = { ...current, pools: [other, ...current.pools] };
    const right = { ...current, pools: [...current.pools, other] };
    expect(syncPoolBooks([machine(laptop, left), machine(desk, right)]).targets).toEqual([]);
  });

  it("skips each unavailable machine as both a source and destination", () => {
    const states = ["readOnly", "converting", "notConverted", "undone"] as const;
    const skipped = states.map((state) => ({
      environmentId: EnvironmentId.make(state),
      snapshot: { ...ready(changed), state },
    }));
    const plan = syncPoolBooks([
      machine(laptop, current),
      ...skipped,
      { environmentId: desk, snapshot: "offline" },
      { environmentId: EnvironmentId.make("legacy"), snapshot: "olderVersion" },
    ]);
    expect(plan.book).toEqual(current);
    expect(plan.targets).toEqual([]);
    expect(plan.notUpdated).toEqual([
      { environmentId: "readOnly", reason: "readOnly" },
      { environmentId: "converting", reason: "converting" },
      { environmentId: "notConverted", reason: "notConverted" },
      { environmentId: "undone", reason: "undone" },
      { environmentId: desk, reason: "offline" },
      { environmentId: "legacy", reason: "olderVersion" },
    ]);
  });
});

const presentation = (phase: EnvironmentConnectionPhase, alwaysOn?: boolean) => ({
  entry: { enabled: true },
  connection: { phase },
  serverConfig: { environment: { alwaysOn } },
});
const machines = (phase: EnvironmentConnectionPhase, alwaysOn?: boolean) =>
  new Map([
    [laptop, presentation("connected")],
    [desk, presentation(phase, alwaysOn)],
  ] as const);
const setup = Effect.fnUntraced(function* (
  options: {
    online?: boolean;
    deskStream?: Stream.Stream<AccountPoolSnapshot, AccountPoolError>;
    reject?: AccountPoolError | "lost";
    mergeError?: AccountPoolError | "lost";
    readOnly?: boolean;
  } = {},
) {
  const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>();
  const writes: unknown[] = [];
  const presentations = Atom.make(machines(options.online === false ? "offline" : "connected"));
  const source = yield* SubscriptionRef.make(ready(current));
  const target = yield* SubscriptionRef.make(ready(old));
  let resumed = false;
  for (const environmentId of [laptop, desk]) {
    const client = {
      [WS_METHODS.accountsPoolsSubscribe]: (input: unknown) => {
        expect(input).toEqual({});
        if (environmentId === desk) return options.deskStream ?? SubscriptionRef.changes(target);
        return resumed
          ? Stream.make(ready(changed)).pipe(Stream.concat(Stream.never))
          : SubscriptionRef.changes(source);
      },
      [WS_METHODS.accountsSubscribe]: (input: unknown) => {
        expect(input).toEqual({});
        const value: AccountRegistrySnapshot = {
          environmentId,
          machineScope: "any",
          accounts: resumed ? [added] : [],
          signIns: [],
          pools: [],
        };
        return Stream.make(value).pipe(Stream.concat(Stream.never));
      },
      [WS_METHODS.accountsPoolsMerge]: (input: { book: AccountPoolBook }) => {
        writes.push({ environmentId, ...input });
        expect(environmentId).toBe(desk);
        expect(input).toEqual({ book: resumed ? changed : SubscriptionRef.getUnsafe(source).book });
        if (options.mergeError === "lost") return Effect.die("socket lost");
        if (options.mergeError) return Effect.fail(options.mergeError);
        return SubscriptionRef.set(target, ready(input.book));
      },
      [WS_METHODS.accountsPoolsEdit]: (input: unknown) => {
        writes.push({ environmentId, edit: input });
        expect(environmentId).toBe(laptop);
        expect(input).toEqual({ edit });
        if (options.reject === "lost") return Effect.die("socket lost");
        if (options.reject) return Effect.fail(options.reject);
        return SubscriptionRef.set(source, ready(changed));
      },
    };
    const session = yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession));
    const connectionTarget = new BearerConnectionTarget({
      environmentId,
      label: environmentId,
      connectionId: environmentId,
    });
    supervisors.set(environmentId, {
      session,
      target: connectionTarget,
      state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
      connect: Effect.die("Unexpected connect"),
      disconnect: Effect.die("Unexpected disconnect"),
      retryNow: Effect.die("Unexpected retry"),
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.some({
          target: connectionTarget,
          environmentId,
          label: environmentId,
          httpBaseUrl: `https://${environmentId}.example.test`,
          socketUrl: `wss://${environmentId}.example.test/ws`,
          httpAuthorization: null,
        }),
      ),
    });
  }
  const supervisor = (id: EnvironmentId) => {
    const value = supervisors.get(id);
    if (!value) throw new Error(id);
    return value;
  };
  const environments = {
    run: (id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor(id)),
    followStream: (id, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor, supervisor(id)),
  } as EnvironmentRegistry["Service"];
  const http = layerRemoteHttpClient(async (resource, init) => {
    const request = new Request(resource, init);
    const url = new URL(request.url);
    expect(request.method).toBe("GET");
    expect(url.pathname).toBe("/api/auth/session");
    expect(["laptop.example.test", "desk.example.test"]).toContain(url.hostname);
    const scopes =
      options.readOnly && url.hostname === "desk.example.test" ? [] : [AuthProvidersManageScope];
    return Response.json({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes,
      permissions: scopes,
    } satisfies AuthSessionState);
  });
  const connect = Effect.fnUntraced(function* () {
    const runtime = Atom.runtime(
      Layer.merge(Layer.succeed(EnvironmentRegistry, environments), http),
    );
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const accounts = createAccountEnvironmentAtoms(runtime);
    const atoms = createAccountPoolAtoms(runtime, presentations, accounts.snapshot);
    yield* Effect.forkScoped(atoms.sync(registry), { startImmediately: true });
    const until = (match: (state: Atom.Type<typeof atoms.fleetAtom>) => boolean) =>
      AtomRegistry.toStream(registry, atoms.fleetAtom).pipe(
        Stream.filter(match),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
    const resume = () => {
      resumed = true;
      atoms.refresh(registry);
    };
    return { atoms, registry, accounts, until, resume };
  });
  return { ...(yield* connect()), connect, writes, presentations, target, source };
});

describe("live pool books", () => {
  it.effect("catches up a reconnecting machine, sends an edit once and spreads the answer", () =>
    Effect.gen(function* () {
      const h = yield* setup({ online: false });
      const offline = yield* h.until((state) => state.book !== null);
      expect(offline.notUpdated).toEqual([{ environmentId: desk, reason: "offline" }]);
      expect(h.writes).toEqual([]);
      for (const phase of ["connecting", "reconnecting"] as const) {
        h.registry.set(h.presentations, machines(phase, false));
        expect(h.registry.get(h.atoms.fleetAtom)).toMatchObject({
          state: "ready",
          notUpdated: [{ environmentId: desk, reason: "offline" }],
        });
      }
      for (const [phase, state, reason] of [
        ["connecting", "loading", "loading"],
        ["reconnecting", "ready", "offline"],
        ["unsupported", "ready", "incompatible"],
      ] as const) {
        h.registry.set(h.presentations, machines(phase));
        expect(h.registry.get(h.atoms.fleetAtom)).toMatchObject({
          state,
          notUpdated: [{ environmentId: desk, reason }],
        });
      }
      h.registry.set(h.presentations, machines("connected"));
      yield* h.until((state) => state.notUpdated.length === 0 && state.targets.length === 0);
      expect(h.writes).toEqual([{ environmentId: desk, book: current }]);
      expect(yield* h.atoms.edit(h.registry, edit)).toEqual({
        _tag: "saved",
        environmentId: laptop,
      });
      const synced = yield* h.until(
        (state) => state.book?.pools[0]?.settings.name === "New" && state.targets.length === 0,
      );
      expect(synced.book).toEqual(changed);
      expect(h.writes).toEqual([
        { environmentId: desk, book: current },
        { environmentId: laptop, edit: { edit } },
        { environmentId: desk, book: changed },
      ]);
    }),
  );

  it.effect("two apps settle on the merged book and ignore echoes", () =>
    Effect.gen(function* () {
      const h = yield* setup({ online: false });
      const other = yield* h.connect();
      for (const app of [h, other]) {
        yield* app.until((s) => s.book !== null);
        app.registry.set(h.presentations, machines("connected"));
      }
      for (const app of [h, other]) {
        const settled = yield* app.until(
          (s) => s.targets.length === 0 && s.notUpdated.length === 0,
        );
        expect(settled.book).toEqual(current);
      }
      expect(h.writes.length).toBeGreaterThanOrEqual(1);
      expect(h.writes.length).toBeLessThanOrEqual(2);
      const writes = [...h.writes];
      for (const write of writes) expect(write).toEqual({ environmentId: desk, book: current });
      const notice = { at: 9, notes: [], canUndo: false, dismissed: true, setupHomes: [] };
      yield* SubscriptionRef.set(h.target, { ...ready(current), conversion: notice });
      for (const app of [h, other]) {
        const echo = yield* app.until((s) =>
          s.machines.some(
            ({ snapshot }) => typeof snapshot !== "string" && snapshot.conversion?.at === 9,
          ),
        );
        expect(echo.targets).toEqual([]);
        expect(echo.notUpdated).toEqual([]);
      }
      expect(h.writes).toEqual(writes);
    }),
  );

  it.effect("refuses edits when the only connected book has been undone", () =>
    Effect.gen(function* () {
      const h = yield* setup({ online: false });
      yield* SubscriptionRef.set<AccountPoolSnapshot>(h.source, { ...ready(old), state: "undone" });
      yield* h.until((s) => s.notUpdated.some(({ reason }) => reason === "undone"));
      expect(yield* h.atoms.edit(h.registry, edit)).toEqual({
        _tag: "failed",
        reason: "undone",
        book: null,
      });
      expect(h.writes).toEqual([]);
    }),
  );

  it.effect("reopens pool and account subscriptions on resume even on the same session", () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const account = h.accounts.snapshot(laptop);
      yield* AtomRegistry.mount(h.registry, account);
      expect((yield* AtomRegistry.getResult(h.registry, account)).accounts).toEqual([]);
      expect(
        (yield* h.until((s) => s.targets.length === 0 && s.notUpdated.length === 0)).book,
      ).toEqual(current);
      h.resume();
      expect(
        (yield* h.until(
          (state) =>
            state.book?.pools[0]?.settings.name === "New" &&
            state.targets.length === 0 &&
            state.notUpdated.length === 0,
        )).book,
      ).toEqual(changed);
      expect((yield* AtomRegistry.getResult(h.registry, account)).accounts).toEqual([added]);
      expect(h.writes).toEqual([
        { environmentId: desk, book: current },
        { environmentId: desk, book: changed },
      ]);
    }),
  );

  it.effect.each([
    {
      reason: "olderVersion",
      deskStream: Stream.die("Unknown request tag: accounts.poolsSubscribe"),
    },
    {
      reason: "bookReadOnly",
      deskStream: Stream.fail(new AccountPoolError({ reason: "bookReadOnly", message: "refused" })),
    },
    { reason: "failed", deskStream: Stream.die("broken stream") },
    { reason: "readOnly", readOnly: true },
  ] as const)("does not send to a machine reporting $reason", (options) =>
    Effect.gen(function* () {
      const h = yield* setup(options);
      const state = yield* h.until(
        (s) => s.book !== null && !s.notUpdated.some((row) => row.reason === "loading"),
      );
      expect(state.notUpdated).toEqual([{ environmentId: desk, reason: options.reason }]);
      expect(h.writes).toEqual([]);
    }),
  );

  it.effect.each([
    {
      mergeError: new AccountPoolError({ reason: "bookReadOnly", message: "refused" }),
      reason: "bookReadOnly",
    },
    { mergeError: "lost", reason: "unknown" },
  ] as const)(
    "reports a $reason merge once despite repeated stale snapshots",
    ({ mergeError, reason }) =>
      Effect.gen(function* () {
        const h = yield* setup({ mergeError });
        const state = yield* h.until((s) => s.notUpdated.some((row) => row.reason === reason));
        expect(state.notUpdated).toEqual([{ environmentId: desk, reason }]);
        yield* SubscriptionRef.set(h.target, ready(emptyPoolBook()));
        yield* h.until((s) =>
          s.machines.some(
            ({ snapshot }) => typeof snapshot !== "string" && snapshot.book.pools.length === 0,
          ),
        );
        expect(h.writes).toEqual([{ environmentId: desk, book: current }]);
      }),
  );

  it.effect.each([
    { reject: "lost", expected: { _tag: "unknown", reason: "editOutcomeUnknown" } },
    {
      reject: new AccountPoolError({ reason: "crossingNotAccepted", message: "refused" }),
      expected: { _tag: "failed", reason: "crossingNotAccepted" },
    },
  ] as const)("keeps the last confirmed book after $expected.reason", ({ reject, expected }) =>
    Effect.gen(function* () {
      const h = yield* setup({ reject });
      yield* h.until((s) => s.targets.length === 0 && s.notUpdated.length === 0);
      expect(yield* h.atoms.edit(h.registry, edit)).toEqual({
        ...expected,
        environmentId: laptop,
        book: current,
      });
      expect(h.registry.get(h.atoms.fleetAtom).book).toEqual(current);
      expect(h.writes).toEqual([
        { environmentId: desk, book: current },
        { environmentId: laptop, edit: { edit } },
      ]);
    }),
  );
});
