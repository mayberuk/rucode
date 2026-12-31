import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createDispatchInstructionEnvironmentAtoms } from "./dispatchInstruction.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);

const env = EnvironmentId.make("target");
const otherEnv = EnvironmentId.make("other");
const driver = ThreadId.make("thread:driver");

const previewInput = { slug: "billing", threadId: driver, kind: "note", text: "Wait." } as const;
const giveInput = {
  ...previewInput,
  requestId: "rq-1",
  confirm: "instruction give billing thread=thread:driver digest=sha256:aa",
} as const;
const list = { slug: "billing", entries: [] };

const instructionActions = [
  ["preview", WS_METHODS.dispatchInstructionPreview, previewInput],
  ["give", WS_METHODS.dispatchInstructionGive, giveInput],
] as const;

const grant = (scope: AuthEnvironmentScope): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [scope],
  permissions: [scope],
});

const setup = (reply: Effect.Effect<unknown> = Effect.succeed({})) =>
  Effect.gen(function* () {
    const calls: Array<readonly [string, unknown]> = [];
    const client = {
      ...Object.fromEntries(
        instructionActions.map(([, method]) => [
          method,
          (input: unknown) =>
            Effect.suspend(() => {
              calls.push([method, input]);
              return reply;
            }),
        ]),
      ),
      [WS_METHODS.dispatchInstructionSubscribe]: (input: unknown) => {
        calls.push([WS_METHODS.dispatchInstructionSubscribe, input]);
        return Stream.succeed(list).pipe(Stream.concat(Stream.never));
      },
    };
    const environment = {
      target: new BearerConnectionTarget({
        environmentId: env,
        label: "Test",
        connectionId: "test",
      }),
      session: yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession)),
      state: yield* SubscriptionRef.make({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected" as const,
      }),
    } as EnvironmentSupervisor["Service"];
    const atoms = createDispatchInstructionEnvironmentAtoms(
      Atom.runtime(
        Layer.succeed(EnvironmentRegistry, {
          run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, environment),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor, environment),
        } as EnvironmentRegistry["Service"]),
      ),
    );
    const registry = AtomRegistry.make();
    registry.mount(sessions(env));
    registry.mount(sessions(otherEnv));
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const hold = (scope: AuthEnvironmentScope, id = env) =>
      registry.set(sessions(id), AsyncResult.success(grant(scope)));
    return { atoms, registry, calls, hold };
  });

describe("dispatch instruction commands", () => {
  it.effect.each(instructionActions)(
    "%s needs orchestration:operate and calls %s",
    ([name, method, input]) =>
      Effect.gen(function* () {
        const { atoms, registry, calls, hold } = yield* setup();
        const command = atoms[name];
        hold(AuthOrchestrationReadScope);
        expect(registry.get(command.permissionAtom(env))).toBe(false);
        hold(AuthOrchestrationOperateScope);
        expect(registry.get(command.permissionAtom(env))).toBe(true);
        yield* command.run(registry, { environmentId: env, input: input as never });
        expect(calls).toEqual([[method, input]]);
      }),
  );

  it.effect("a give returns the server's reply", () =>
    Effect.gen(function* () {
      const result = {
        instruction: {},
        duplicate: false,
        delivery: "steered",
        deliveryMessage: null,
      };
      const { atoms, registry, hold } = yield* setup(Effect.succeed(result));
      hold(AuthOrchestrationOperateScope);

      const reply = yield* atoms.give.run(registry, {
        environmentId: env,
        input: giveInput,
      });

      expect(reply).toEqual(result);
    }),
  );

  it.effect("a give shares one in-flight call per request id, and not across environments", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<unknown>();
      const { atoms, registry, calls, hold } = yield* setup(Deferred.await(release));
      hold(AuthOrchestrationOperateScope);
      hold(AuthOrchestrationOperateScope, otherEnv);
      const another = { ...giveInput, requestId: "rq-2" };
      const run = (
        environmentId: EnvironmentId,
        input: Omit<typeof giveInput, "requestId"> & { readonly requestId: string },
      ) => atoms.give.run(registry, { environmentId, input });

      const fibers = yield* Effect.forEach(
        [run(env, giveInput), run(env, giveInput), run(env, another), run(otherEnv, giveInput)],
        (call) => Effect.forkChild(call, { startImmediately: true }),
      );
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, {});
      yield* Effect.forEach(fibers, Fiber.join);

      expect(calls).toEqual(
        [giveInput, another, giveInput].map((input) => [WS_METHODS.dispatchInstructionGive, input]),
      );
    }),
  );

  it.effect("two previews of one run with different text each reach the server", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<unknown>();
      const { atoms, registry, calls, hold } = yield* setup(Deferred.await(release));
      hold(AuthOrchestrationOperateScope);
      const edited = { ...previewInput, text: "Wait longer." };

      const fibers = yield* Effect.forEach([previewInput, edited], (input) =>
        Effect.forkChild(atoms.preview.run(registry, { environmentId: env, input }), {
          startImmediately: true,
        }),
      );
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, {});
      yield* Effect.forEach(fibers, Fiber.join);

      expect(calls).toEqual(
        [previewInput, edited].map((input) => [WS_METHODS.dispatchInstructionPreview, input]),
      );
    }),
  );
});

describe("dispatch instruction subscription", () => {
  it.effect("reads the instruction list stream for the run and thread it names", () =>
    Effect.gen(function* () {
      const { atoms, registry, calls } = yield* setup();
      const input = { slug: "billing", threadId: driver };
      const atom = atoms.instructions({ environmentId: env, input });
      registry.mount(atom);

      const received = yield* AtomRegistry.getResult(registry, atom);

      expect(received).toEqual(list);
      expect(calls).toEqual([[WS_METHODS.dispatchInstructionSubscribe, input]]);
    }),
  );

  it.effect("passes a null thread through for the whole run", () =>
    Effect.gen(function* () {
      const { atoms, registry, calls } = yield* setup();
      const input = { slug: "billing", threadId: null };
      const atom = atoms.instructions({ environmentId: env, input });
      registry.mount(atom);

      yield* AtomRegistry.getResult(registry, atom);

      expect(calls).toEqual([[WS_METHODS.dispatchInstructionSubscribe, input]]);
    }),
  );
});
