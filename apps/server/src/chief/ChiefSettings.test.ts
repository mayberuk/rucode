import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ChiefError, type ChiefCard } from "@t3tools/contracts/chief";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  decodeAnswer,
  OWN_ENVIRONMENT,
  stubEnvironment,
} from "../coordinator/CoordinatorGrant.testkit.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Settings from "../serverSettings.ts";
import * as ChiefCards from "./ChiefCards.ts";
import * as ChiefRecords from "./ChiefRecords.ts";
import * as ChiefService from "./ChiefService.ts";
import * as ChiefSettings from "./ChiefSettings.ts";
import { SETTING_CLASSES } from "./settingsRegistry.ts";
import * as Services from "./services.ts";

const at = "2026-12-28T09:00:00.000Z";
const there = EnvironmentId.make("there");
const chat = { kind: "thread", environmentId: OWN_ENVIRONMENT, id: "asking-chat" } as const;
const why = "Less to look at";
const ASK_FIRST = "Ask first. This one needs a yes.";
const SWITCHED_OFF = "Changing settings is switched off.";
const CHANGED_SINCE = "Changed since. Not undone.";
const encodeError = Schema.encodeSync(Schema.fromJsonString(ChiefError));

const notLinked = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "Not linked.",
});

type Remote = PeerMcpClient.PeerMcpClient["Service"]["call"];

const world = Effect.fn("world")(function* (
  options: {
    readonly maySettings?: boolean;
    readonly chiefHere?: boolean;
    readonly settings?: Parameters<typeof Settings.layerTest>[0];
    readonly remote?: Remote;
    readonly brokenRecords?: boolean;
    readonly chiefDeaf?: boolean;
    readonly store?: CoordinatorStore.CoordinatorStore["Service"];
  } = {},
) {
  const state = { maySettings: options.maySettings ?? true };
  const recorded = yield* Queue.unbounded<string>();
  const told = yield* Queue.unbounded<string>();
  const stored = Layer.effect(
    Services.ChiefRecords,
    Effect.map(Services.ChiefRecords, (records) => ({
      ...records,
      done: {
        ...records.done,
        append: (entry) =>
          options.brokenRecords
            ? Effect.fail(new ChiefError({ reason: "store-failed", detail: "Disk full." }))
            : records.done.append(entry).pipe(Effect.tap(() => Queue.offer(recorded, entry.id))),
      },
    })),
  ).pipe(Layer.provide(ChiefRecords.layer));
  const layer = ChiefSettings.layer.pipe(
    Layer.provideMerge(ChiefCards.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        stored,
        Settings.layerTest(options.settings),
        Layer.succeed(ServerEnvironment.ServerEnvironment, stubEnvironment),
        Layer.succeed(Services.WorkState, {
          read: () => Effect.succeed([]),
          changes: Stream.empty,
        }),
        Layer.succeed(Services.ChiefService, {
          ...ChiefService.unavailable,
          tell: (text, key) =>
            key.startsWith("chief-setting:")
              ? options.chiefDeaf
                ? Effect.fail(new ChiefError({ reason: "off", detail: "Chief is off." }))
                : Queue.offer(told, text).pipe(Effect.asVoid)
              : Effect.void,
        }),
        Layer.succeed(Services.ChiefDirectory, {
          here: Effect.sync(() =>
            options.chiefHere === false
              ? null
              : {
                  thread: { id: "chief" } as unknown as OrchestrationV2ThreadShell,
                  profile: {
                    on: true,
                    createdAt: at,
                    maySettings: state.maySettings,
                    notify: "never" as const,
                  },
                },
          ),
          find: Effect.succeed({ place: "here" as const }),
        }),
        Layer.succeed(PeerMcpClient.PeerMcpClient, {
          diagnose: () => Effect.fail(notLinked),
          call: options.remote ?? (() => Effect.fail(notLinked)),
        }),
      ),
    ),
    Layer.provideMerge(
      options.store
        ? Layer.succeed(CoordinatorStore.CoordinatorStore, options.store)
        : CoordinatorStore.layer,
    ),
    Layer.provideMerge(Layer.merge(NodeCrypto.layer, Sqlite.layerMemory)),
  );
  const services = yield* Layer.build(layer.pipe(Layer.fresh));
  return yield* Effect.gen(function* () {
    const chief = yield* Services.ChiefSettings;
    const settings = yield* Settings.ServerSettingsService;
    const records = yield* Services.ChiefRecords;
    const cards = yield* Services.ChiefCards;
    const change = (setting: string, value: unknown, extra: { ask?: boolean } = {}) =>
      chief.change({
        environmentId: OWN_ENVIRONMENT,
        setting,
        valueJson: JSON.stringify(value),
        why,
        ...extra,
      });
    return {
      chief,
      cards,
      settings,
      state,
      recorded,
      told,
      change,
      read: settings.getSettings,
      done: records.done.list,
      apply: (setting: string, value: unknown) =>
        change(setting, value).pipe(
          Effect.map((result) => ("done" in result ? result.done : expect.fail("not applied"))),
        ),
      askFor: (setting: string, value: unknown) =>
        change(setting, value, { ask: true }).pipe(
          Effect.map((result) => ("card" in result ? result.card : expect.fail("no card"))),
        ),
      answer: (card: ChiefCard, optionKey: string) =>
        cards.answer({ cardId: card.id, answer: { kind: "option", optionKey, text: null } }),
    };
  }).pipe(Effect.provideContext(services));
});

const refused = <A>(effect: Effect.Effect<A, ChiefError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.detail),
  );

it.effect("applies an undoable change, records it, and undoes it once", () =>
  Effect.gen(function* () {
    const w = yield* world();
    const done = yield* w.apply("hideTaggedThreads", true);
    expect((yield* w.read).hideTaggedThreads).toBe(true);
    expect(done).toMatchObject({
      from: "false",
      to: "true",
      why,
      environmentId: OWN_ENVIRONMENT,
      undo: "available",
    });
    expect(yield* w.done).toEqual([done]);

    expect(yield* w.chief.undo(done.id)).toEqual({ ...done, undo: "done" });
    expect((yield* w.read).hideTaggedThreads).toBe(false);
    expect(yield* w.done).toEqual([{ ...done, undo: "done" }]);
    expect(yield* refused(w.chief.undo(done.id))).toBe("Undo is unavailable.");
  }),
);

it.effect("keeps a later change when Undo is pressed", () =>
  Effect.gen(function* () {
    const w = yield* world({ settings: { environmentName: "First" } });
    const done = yield* w.apply("environmentName", "Second");
    yield* w.settings.updateSettings({ environmentName: "Third" });
    expect(yield* refused(w.chief.undo(done.id))).toBe(CHANGED_SINCE);
    expect((yield* w.read).environmentName).toBe("Third");
    expect((yield* w.done)[0]?.undo).toBe("available");
  }),
);

type Undoable = {
  [K in keyof typeof SETTING_CLASSES]: (typeof SETTING_CLASSES)[K] extends "undoable" ? K : never;
}[keyof typeof SETTING_CLASSES];

const samples = {
  favorites: [{ provider: "codex", model: "b" }],
  providerModelPreferences: { claude: { hiddenModels: ["b"], modelOrder: [] } },
  fastWorktreeCheckout: true,
  responseStreamingMode: "turn",
  enableProviderUpdateChecks: true,
  keepAwakeWhileAgentsWork: false,
  speechAcceleration: "cpu",
  speechModelUnloadTimeout: "never",
  speechProjectCustomWords: [{ term: "RuCode", aliases: [] }],
  deviceOnboardingCompleted: true,
  githubStarPromptDismissed: true,
  snoozeLimitedThreads: true,
  snoozePresets: [{ kind: "after", minutes: 5 }],
  hiddenThreadTags: ["later"],
  hideTaggedThreads: true,
  threadGroupsEnabled: true,
  threadFactsEnabled: true,
  reviewdeskQueueCardEnabled: true,
  environmentIcon: "laptop",
  environmentName: "Desk",
  defaultThreadEnvMode: "worktree",
  newWorktreesStartFromOrigin: false,
  worktreeSubmodules: "none",
  ghqCloneLayout: true,
  threadTitleInstructions: "Be brief",
  branchNamingMode: "semantic",
  branchNamePrefix: "work",
  branchNameInstructions: "Short",
  sourceControlWritingStyle: { mode: "custom", customInstructions: "Plain" },
  reviewGuideInstructions: "Short",
} satisfies Record<Undoable, unknown>;

it.effect("restores the exact old value of every undoable setting", () =>
  Effect.gen(function* () {
    for (const [setting, value] of Object.entries(samples)) {
      const w = yield* world({
        settings: {
          favorites: [{ provider: "codex", model: "a" }],
          providerModelPreferences: { codex: { hiddenModels: ["a"], modelOrder: [] } },
        } as unknown as Parameters<typeof Settings.layerTest>[0],
      });
      const before = yield* w.read;
      const key = setting as keyof ServerSettings;
      const result = yield* w.apply(setting, value).pipe(Effect.result);
      if (result._tag === "Failure") return expect.fail(`${setting}: ${result.failure.detail}`);
      expect((yield* w.read)[key], setting).not.toEqual(before[key]);
      yield* w.chief.undo(result.success.id);
      expect(yield* w.read, setting).toEqual(before);
    }
  }),
);

it.effect("asks first for an undoable setting whose old value can't be put back", () =>
  Effect.gen(function* () {
    const w = yield* world();
    expect((yield* w.read).favorites).toBeNull();
    expect(yield* refused(w.change("favorites", samples.favorites))).toBe(ASK_FIRST);
    expect((yield* w.read).favorites).toBeNull();
  }),
);

it.effect.each([
  "promptSuggestionsEnabled",
  "suggestProjectActions",
  "continueThreadsAfterServerUpdate",
] as const)("requires a yes for %s and still lets the person undo it", (setting) =>
  Effect.gen(function* () {
    const w = yield* world({ settings: { [setting]: false } });
    const before = yield* w.read;
    expect(yield* refused(w.change(setting, true))).toBe(ASK_FIRST);
    expect(yield* refused(w.chief.apply({ setting, valueJson: "true", why }))).toBe(ASK_FIRST);
    const card = yield* w.askFor(setting, true);
    expect(yield* w.read).toEqual(before);
    expect(yield* w.done).toEqual([]);
    yield* w.answer(card, "yes");
    const id = yield* Queue.take(w.recorded);
    expect((yield* w.read)[setting]).toBe(true);
    yield* w.chief.undo(id);
    expect(yield* w.read).toEqual(before);
  }),
);

it.effect.each([
  ["guestSharingEnabled", true],
  ["defaultRuntimeMode", "full-access"],
  ["deleteOldToolCalls", true],
  ["cloudSpeechCredentials", { openai: "sk-new" }],
  ["maySettings", true],
  ["setAgentMcpServerOff", { name: "slack", off: true }],
  ["__proto__", true],
  ["not a setting", true],
] as const)("refuses %s without a yes and leaves everything as it was", ([setting, value]) =>
  Effect.gen(function* () {
    const w = yield* world();
    const before = yield* w.read;
    expect(yield* refused(w.change(setting, value))).toBe(ASK_FIRST);
    expect(yield* refused(w.chief.apply({ setting, valueJson: JSON.stringify(value), why }))).toBe(
      ASK_FIRST,
    );
    expect(yield* w.read).toEqual(before);
    expect(yield* w.done).toEqual([]);
  }),
);

it.effect("refuses everything while changing settings is off", () =>
  Effect.gen(function* () {
    const w = yield* world({ maySettings: false });
    for (const setting of ["hideTaggedThreads", "guestSharingEnabled", "fontSizeCode"]) {
      expect(yield* refused(w.change(setting, true))).toBe(SWITCHED_OFF);
      expect(yield* refused(w.change(setting, true, { ask: true }))).toBe(SWITCHED_OFF);
      expect(yield* refused(w.chief.apply({ setting, valueJson: "true", why }))).toBe(SWITCHED_OFF);
    }
    expect((yield* w.read).hideTaggedThreads).toBe(false);
  }),
);

it.effect("refuses a setting that belongs to one device, asked for or not", () =>
  Effect.gen(function* () {
    const w = yield* world();
    for (const ask of [false, true])
      expect(yield* refused(w.change("fontSizeCode", 14, { ask }))).toBe(
        "Only this device can change that.",
      );
    expect(yield* refused(w.chief.apply({ setting: "fontSizeCode", valueJson: "14", why }))).toBe(
      "Only this device can change that.",
    );
  }),
);

it.effect("applies what a card showed once the person says yes, and nothing on a no", () =>
  Effect.gen(function* () {
    const w = yield* world();
    const no = yield* w.askFor("workflowsEnabled", true);
    yield* w.answer(no, "no");
    const card = yield* w.askFor("guestSharingEnabled", true);
    expect(card).toMatchObject({ kind: "confirm", otherwise: null, irreversible: false, why });
    for (const part of ["guestSharingEnabled", "Now: false", "New: true"])
      expect(card.text).toContain(part);
    expect((yield* w.read).guestSharingEnabled).toBe(false);

    yield* w.answer(card, "yes");
    yield* Queue.take(w.recorded);
    expect(yield* w.read).toMatchObject({ guestSharingEnabled: true, workflowsEnabled: false });
    const [done, ...rest] = yield* w.done;
    expect(rest).toEqual([]);
    expect(done).toMatchObject({ from: "false", to: "true", undo: "available" });

    const deletes = yield* w.askFor("deleteOldToolCalls", true);
    expect(deletes.irreversible).toBe(true);
    yield* w.answer(deletes, "yes");
    const id = yield* Queue.take(w.recorded);
    expect((yield* w.done).find((entry) => entry.id === id)?.undo).toBe("none");
    expect(yield* refused(w.chief.undo(id))).toBe("Undo is unavailable.");
  }),
);

it.effect("keeps the proposal across a restart and directs Change answer to Undo after a yes", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    const card = yield* Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world({ store });
        return yield* w.askFor("guestSharingEnabled", true);
      }),
    );
    const w = yield* world({ store });
    yield* w.answer(card, "yes");
    const id = yield* Queue.take(w.recorded);
    expect((yield* w.read).guestSharingEnabled).toBe(true);
    expect(yield* refused(w.cards.changeAnswer({ cardId: card.id }))).toContain("Undo");
    yield* w.chief.undo(id);
    expect((yield* w.read).guestSharingEnabled).toBe(false);
  }).pipe(Effect.provide(CoordinatorStore.layer.pipe(Layer.provide(Sqlite.layerMemory)))),
);

/** Leaves a saved yes the way a server that stopped before the setting was settled leaves it. */
const stopAfterYes = Effect.fn("stopAfterYes")(function* (
  store: CoordinatorStore.CoordinatorStore["Service"],
  claimed: boolean,
) {
  yield* Effect.scoped(
    Effect.gen(function* () {
      const w = yield* world({ store, settings: { environmentName: "First" } });
      const { id } = yield* w.askFor("environmentName", "Second");
      const row = Option.getOrThrow(yield* store.getRecord("chief-card", id));
      yield* store.putRecord({
        ...row,
        status: "answered",
        body: {
          ...row.body,
          status: "answered",
          answer: { kind: "option", optionKey: "yes", text: null, by: "person", at },
        },
      });
      if (claimed) expect(yield* w.cards.claimSetting(id, at)).not.toBeNull();
    }),
  );
});

/** Recovery holds the settings lock from the start, so a later yes landing means it is over. */
const afterRecovery = Effect.fn("afterRecovery")(function* (
  w: Effect.Success<ReturnType<typeof world>>,
) {
  const next = yield* w.askFor("workflowsEnabled", !(yield* w.read).workflowsEnabled);
  yield* w.answer(next, "yes");
  const ids: string[] = [];
  while (!ids.at(-1)?.startsWith("setting:workflowsEnabled:"))
    ids.push(yield* Queue.take(w.recorded));
  return {
    name: (yield* w.read).environmentName,
    told: yield* Queue.clear(w.told),
    recorded: ids.length - 1,
    done: (yield* w.done).filter(({ id }) => id.startsWith("setting:environmentName:")),
  };
});
const restartStore = CoordinatorStore.layer.pipe(Layer.provide(Sqlite.layerMemory));

it.effect.each([
  { when: "before the change began", claimed: false, now: "First" },
  { when: "after the change was written", claimed: true, now: "Second" },
])("finishes and records an approved change once when the server stopped $when", (stop) =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    yield* stopAfterYes(store, stop.claimed);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world({ store, settings: { environmentName: stop.now } });
        const result = yield* afterRecovery(w);
        expect(result).toMatchObject({ name: "Second", told: [], recorded: 1 });
        expect(result.done).toMatchObject([{ from: '"First"', to: '"Second"', undo: "available" }]);
        yield* w.chief.undo(result.done[0]!.id);
        expect((yield* w.read).environmentName).toBe("First");
      }),
    );
    const again = yield* world({ store, settings: { environmentName: "First" } });
    expect(yield* afterRecovery(again)).toMatchObject({ name: "First", told: [], recorded: 0 });
  }).pipe(Effect.provide(restartStore)),
);

it.effect.each([
  { value: "the old value", claimed: true, now: "First" },
  { value: "a later choice", claimed: true, now: "Third" },
  { value: "a later choice, with the change not begun", claimed: false, now: "Third" },
])("keeps $value after a restart and tells Chief once", (stop) =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    yield* stopAfterYes(store, stop.claimed);
    const settings = { environmentName: stop.now };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const result = yield* afterRecovery(yield* world({ store, settings }));
        expect(result).toMatchObject({ name: stop.now, recorded: 0, done: [] });
        expect(result.told).toHaveLength(1);
        expect(result.told[0]).toContain("The person said yes");
      }),
    );
    const again = yield* world({ store, settings });
    expect(yield* afterRecovery(again)).toMatchObject({ name: stop.now, told: [], recorded: 0 });
  }).pipe(Effect.provide(restartStore)),
);

it.effect("tells Chief at the next start about a refusal it could not hear", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    yield* stopAfterYes(store, false);
    const settings = { environmentName: "Third" };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const w = yield* world({ store, settings, chiefDeaf: true });
        expect(yield* afterRecovery(w)).toMatchObject({ name: "Third", told: [], recorded: 0 });
      }),
    );
    const result = yield* afterRecovery(yield* world({ store, settings }));
    expect(result).toMatchObject({ name: "Third", recorded: 0 });
    expect(result.told).toHaveLength(1);
  }).pipe(Effect.provide(restartStore)),
);

it.effect("discards a yes reopened while a linked change holds the settings lock", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<void>();
    const release = yield* Queue.unbounded<void>();
    const w = yield* world({
      remote: () =>
        Queue.offer(started, undefined).pipe(
          Effect.andThen(Queue.take(release)),
          Effect.andThen(Effect.fail(notLinked)),
        ),
    });
    const card = yield* w.askFor("guestSharingEnabled", true);
    const next = yield* w.askFor("workflowsEnabled", true);
    yield* w.chief
      .change({ environmentId: there, setting: "environmentName", valueJson: '"Studio"', why })
      .pipe(Effect.flip, Effect.forkChild);
    yield* Queue.take(started);
    yield* w.answer(card, "yes");
    yield* w.cards.changeAnswer({ cardId: card.id });
    yield* w.answer(card, "no");
    yield* Queue.offer(release, undefined);
    yield* w.answer(next, "yes");
    yield* Queue.take(w.recorded);
    expect(yield* w.read).toMatchObject({ guestSharingEnabled: false, workflowsEnabled: true });
  }),
);

it.effect.each([
  ["usageModelAliases", { a: null }],
  ["accountSwitching", { automatic: false }],
  ["backgroundActivityProfile", "performance"],
] as const)("sends the person to Settings before offering a card for %s", ([setting, value]) =>
  Effect.gen(function* () {
    const w = yield* world({ settings: { usageModelAliases: { a: "model" } } });
    const before = yield* w.read;
    expect(yield* refused(w.askFor(setting, value))).toContain("Settings");
    expect(yield* w.cards.open).toEqual([]);
    expect(yield* w.read).toEqual(before);
  }),
);

it.effect("does not take a yes for a copied card, even with identical words", () =>
  Effect.gen(function* () {
    const w = yield* world();
    const real = yield* w.askFor("guestSharingEnabled", true);
    yield* w.cards.withdraw({ cardId: real.id, why: "Rewriting it" });
    const { workspaceId, from, short, text, options, irreversible, always, askAgainAt } = real;
    const copy = {
      kind: "confirm" as const,
      workspaceId,
      from,
      short,
      text,
      why,
      options,
      otherwise: null,
      askAgainAt,
      irreversible,
      refs: [chat],
      always,
    };
    const [yes, no] = options;
    if (!yes || !no) return expect.fail("The card needs both choices.");
    const forged = [
      copy,
      { ...copy, short: "Use a darker theme?" },
      { ...copy, options: [{ ...yes, label: "No, leave it" }, no] },
      { ...copy, options: [{ ...yes, means: ["Nothing changes."] }, no] },
      { ...copy, text: text.replace("Change this setting", "Keep this setting") },
      { ...copy, kind: "question" as const },
    ];
    for (const input of forged) yield* w.answer(yield* w.cards.ask(input), "yes");

    // The stream is ordered, so this one landing means the ones before it were judged.
    yield* w.answer(yield* w.askFor("workflowsEnabled", true), "yes");
    yield* Queue.take(w.recorded);
    expect(yield* w.read).toMatchObject({ guestSharingEnabled: false, workflowsEnabled: true });
  }),
);

it.effect.each(['{"enabled":true}', '{"enabled":true,"dryRun":true}'])(
  "ignores a generic card that shows a partial or invented value %s",
  (value) =>
    Effect.gen(function* () {
      const w = yield* world();
      const real = yield* w.askFor("jarvis", { enabled: true });
      yield* w.cards.withdraw({ cardId: real.id, why: "Rewriting it" });
      const { draft: _, ...copy } = real;
      const forged = yield* w.cards.ask({
        ...copy,
        kind: "confirm",
        refs: [chat],
        text: real.text.replace(/New: .+$/, `New: ${value}`),
      });
      yield* w.answer(forged, "yes");
      yield* w.answer(yield* w.askFor("workflowsEnabled", true), "yes");
      yield* Queue.take(w.recorded);
      expect(yield* w.read).toMatchObject({ jarvis: { enabled: false }, workflowsEnabled: true });
    }),
);

it.effect("tells Chief when a yes arrives too late or while the permission is off", () =>
  Effect.gen(function* () {
    const w = yield* world();
    const card = yield* w.askFor("defaultRuntimeMode", "auto-accept-edits");
    yield* w.settings.updateSettings({ defaultRuntimeMode: "approval-required" });
    yield* w.answer(card, "yes");
    expect(yield* Queue.take(w.told)).toContain("It changed since you asked.");
    expect((yield* w.read).defaultRuntimeMode).toBe("approval-required");

    const second = yield* w.askFor("guestSharingEnabled", true);
    w.state.maySettings = false;
    yield* w.answer(second, "yes");
    expect(yield* Queue.take(w.told)).toContain(SWITCHED_OFF);
    expect((yield* w.read).guestSharingEnabled).toBe(false);
    expect(yield* w.done).toEqual([]);
  }),
);

it.effect("never puts a secret on a card, in a record or in an error", () =>
  Effect.gen(function* () {
    const w = yield* world({ settings: { cloudSpeechCredentials: { openai: "sk-saved" } } });
    const seen: string[] = [];
    for (const ask of [false, true]) {
      const error = yield* w
        .change("cloudSpeechCredentials", { openai: "sk-new" }, { ask })
        .pipe(Effect.flip);
      seen.push(error.message);
    }
    seen.push(JSON.stringify([yield* w.cards.open, yield* w.done]));
    expect(seen.join("\n")).not.toMatch(/sk-(saved|new)/);
    expect((yield* w.read).cloudSpeechCredentials.openai).toBe("sk-saved");
  }),
);

it.effect("puts the old value back when the change can't be recorded", () =>
  Effect.gen(function* () {
    const w = yield* world({ brokenRecords: true });
    expect(yield* refused(w.change("hideTaggedThreads", true))).toBe("Disk full.");
    expect((yield* w.read).hideTaggedThreads).toBe(false);
  }),
);

const linkedTo =
  (far: { readonly chief: Services.ChiefSettings["Service"] }): Remote =>
  (input) =>
    input.environmentId === there && input.tool === "chief_apply_setting"
      ? far.chief.apply(input.arguments as Parameters<typeof far.chief.apply>[0]).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: encodeError(error),
              }),
          ),
          Effect.flatMap((done) => decodeAnswer(input.success, { done })),
        )
      : Effect.fail(notLinked);

it.effect("changes and undoes a setting on a linked server, keeping a later change there", () =>
  Effect.gen(function* () {
    const far = yield* world({ chiefHere: false });
    const w = yield* world({ remote: linkedTo(far) });
    const change = (setting: string, value: unknown, ask = false) =>
      w.chief.change({
        environmentId: there,
        setting,
        valueJson: JSON.stringify(value),
        why,
        ask,
      });
    const rename = Effect.fn("rename")(function* (name: string) {
      const result = yield* change("environmentName", name);
      return "done" in result ? result.done : expect.fail("not applied");
    });
    const done = yield* rename("Studio");
    expect((yield* far.read).environmentName).toBe("Studio");
    expect((yield* w.read).environmentName).toBe("");
    expect(done).toMatchObject({ environmentId: there, from: '""', to: '"Studio"', why });

    expect((yield* w.chief.undo(done.id)).undo).toBe("done");
    expect((yield* far.read).environmentName).toBe("");

    const again = yield* rename("Studio");
    yield* far.settings.updateSettings({ environmentName: "Attic" });
    expect(yield* refused(w.chief.undo(again.id))).toBe(CHANGED_SINCE);
    expect((yield* far.read).environmentName).toBe("Attic");

    expect(yield* refused(change("guestSharingEnabled", true))).toBe(ASK_FIRST);
    expect(yield* refused(change("guestSharingEnabled", true, true))).toBe(
      "The person has to change this on that computer.",
    );
    expect((yield* far.read).guestSharingEnabled).toBe(false);
  }),
);
