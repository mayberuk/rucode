import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ChiefApplySettingResult,
  ChiefError,
  type ChiefCard,
  type ChiefDone,
} from "@t3tools/contracts/chief";
import { ClientServerSettingsPatch, ServerSettings } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as Settings from "../serverSettings.ts";
import {
  ChiefCards,
  ChiefDirectory,
  ChiefRecords,
  ChiefService,
  ChiefSettings,
  type SettingProposal,
  notAvailable,
} from "./services.ts";
import { holdsSecret, isDeviceSetting, settingClass, settingTitle } from "./settingsRegistry.ts";

export const unavailable = ChiefSettings.of({
  change: notAvailable,
  apply: notAvailable,
  undo: notAvailable,
});

type Input<K extends "change" | "apply"> = Parameters<ChiefSettings["Service"][K]>[0];

const refusal = (reason: string, detail: string) => new ChiefError({ reason, detail });
const askFirst = refusal("needs-yes", "Ask first. This one needs a yes.");
const switchedOff = refusal("switched-off", "Changing settings is switched off.");
const onlyThisDevice = refusal("device-setting", "Only this device can change that.");
const changedSince = refusal("changed-since", "Changed since. Not undone.");
const cannotUndo = refusal("cannot-undo", "Undo is unavailable.");
const invalidValue = refusal("invalid-value", "That value doesn't fit this setting.");
const unchanged = refusal("unchanged", "It is already set to that.");
const tooLong = refusal("too-long", "That value is too long to change from here.");
const notChanged = refusal("not-changed", "The setting could not be changed.");
const notFromHere = refusal(
  "not-from-here",
  "Chief can't change that. The person can in Settings.",
);
const secretSetting = refusal(
  "secret",
  "This can hold a password or key. Only the person can change it, in Settings.",
);
const askThere = refusal("ask-there", "The person has to change this on that computer.");

/** What a done record and a card can store. */
const MAX_VALUE = 1_800;

const encodeSettings = Schema.encodeSync(ServerSettings);
const decodePatch = Schema.decodeUnknownOption(Schema.toCodecJson(ClientServerSettingsPatch));
const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct(ChiefError.fields)),
);

const readJson = (settings: ServerSettings, setting: string): string => {
  const encoded = encodeSettings(settings) as Readonly<Record<string, unknown>>;
  return JSON.stringify(encoded[setting] ?? null);
};

// Decoding drops unknown keys, so one that isn't checked first would pass as an empty change.
const patchFor = (setting: string, valueJson: string) =>
  Object.hasOwn(ServerSettings.fields, setting) &&
  Object.hasOwn(ClientServerSettingsPatch.fields, setting)
    ? Option.flatMap(parseJson(valueJson), (value) => decodePatch({ [setting]: value }))
    : Option.none();

const changesOtherSettings = (current: ServerSettings, next: ServerSettings, setting: string) =>
  JSON.stringify({ ...encodeSettings(current), [setting]: undefined }) !==
  JSON.stringify({ ...encodeSettings(next), [setting]: undefined });

// An entry-wise merge can leave removed entries behind when the displayed value is sent back.
const reproduces = (
  current: ServerSettings,
  expected: ServerSettings,
  setting: string,
  valueJson: string,
) => {
  const patch = patchFor(setting, valueJson);
  return (
    Option.isSome(patch) &&
    JSON.stringify(encodeSettings(applyServerSettingsPatch(current, patch.value))) ===
      JSON.stringify(encodeSettings(expected))
  );
};

const proposalCard = ({ setting, from, to }: SettingProposal) => {
  const irreversible = settingClass(setting) === "irreversible";
  return {
    kind: "confirm" as const,
    from: "Chief",
    short: `Change ${settingTitle(setting).toLowerCase()}?`.slice(0, 60),
    text: `Change this setting on this computer?\nSetting: ${setting}\nNow: ${from}\nNew: ${to}`,
    irreversible,
    options: [
      {
        key: "yes",
        label: "Yes, change it",
        means: [irreversible ? "This can't be undone." : "The new value applies now."],
      },
      { key: "no", label: "No, leave it", means: ["Nothing changes."] },
    ],
  };
};

const doneId = (setting: string, id: string) => `setting:${setting}:${id}`;

const canPutBack = (current: ServerSettings, setting: string, from: string) => {
  const patch = patchFor(setting, from);
  if (settingClass(setting) === "irreversible" || Option.isNone(patch)) return false;
  const previous = applyServerSettingsPatch(current, patch.value);
  return readJson(previous, setting) === from && !changesOtherSettings(current, previous, setting);
};

const shownOn = (
  card: Pick<ChiefCard, "kind" | "from" | "short" | "text" | "irreversible" | "options">,
) =>
  JSON.stringify([
    card.kind,
    card.from,
    card.short,
    card.text,
    card.irreversible,
    card.options.map(({ key, label, means, ...extra }) => [key, label, means, extra]),
  ]);

const make = Effect.gen(function* () {
  const context = yield* Effect.context<never>();
  const optional = <I, S>(key: Context.Key<I, S>) =>
    Option.getOrUndefined(Context.getOption(context, key));
  const settings = optional(Settings.ServerSettingsService);
  const records = optional(ChiefRecords);
  const directory = optional(ChiefDirectory);
  const environment = optional(ServerEnvironment.ServerEnvironment);
  const random = optional(SecureRandom.SecureRandom);
  if (!settings || !records || !directory || !environment || !random) return unavailable;
  const cards = optional(ChiefCards);
  const chief = optional(ChiefService);
  const peers = optional(PeerMcpClient.PeerMcpClient);
  const links = optional(PeerLinks.PeerLinks);
  const here = yield* environment.getEnvironmentId;
  const exclusive = (yield* Semaphore.make(1)).withPermits(1);

  const requireAllowed = Effect.gen(function* () {
    const local = yield* directory.here;
    if (!local?.profile?.maySettings) return yield* switchedOff;
  });

  const write = Effect.fn("ChiefSettings.write")(function* (
    setting: string,
    valueJson: string,
    options: { readonly approved?: boolean; readonly onlyIf?: string } = {},
  ) {
    if (setting === "accountSwitching") return yield* notFromHere;
    const patch = patchFor(setting, valueJson);
    if (Option.isNone(patch)) return yield* invalidValue;
    const seen: { from: string; undoable: boolean; refused: ChiefError | null } = {
      from: "null",
      undoable: false,
      refused: notChanged,
    };
    const saved = yield* settings
      .updateSettings(patch.value, (current) => {
        const next = applyServerSettingsPatch(current, patch.value);
        const to = readJson(next, setting);
        seen.from = readJson(current, setting);
        seen.undoable =
          settingClass(setting) !== "irreversible" && reproduces(next, current, setting, seen.from);
        if (options.onlyIf !== undefined && seen.from !== options.onlyIf)
          seen.refused = changedSince;
        else if (
          changesOtherSettings(current, next, setting) ||
          (options.onlyIf !== undefined && to !== valueJson)
        )
          seen.refused = notFromHere;
        else if (!options.approved && !seen.undoable) seen.refused = askFirst;
        else if (seen.from.length > MAX_VALUE || to.length > MAX_VALUE) seen.refused = tooLong;
        else seen.refused = seen.from === to ? unchanged : null;
        return seen.refused === null;
      })
      .pipe(Effect.mapError(() => notChanged));
    if (seen.refused !== null) return yield* seen.refused;
    return { from: seen.from, to: readJson(saved, setting), undoable: seen.undoable };
  });

  const record = Effect.fn("ChiefSettings.record")(function* (
    setting: string,
    entry: Pick<ChiefDone, "from" | "to" | "why" | "environmentId" | "undo">,
    cardId?: string,
  ) {
    return yield* records.done.append({
      ...entry,
      id: doneId(setting, cardId ?? (yield* random.uuidV4())),
      at: DateTime.formatIso(yield* DateTime.now),
      title: `Set "${settingTitle(setting)}" to ${entry.to}`.slice(0, 120),
    });
  });

  const writeAndRecord = Effect.fn("ChiefSettings.writeAndRecord")(function* (
    setting: string,
    valueJson: string,
    why: string,
    options?: { readonly approved?: boolean; readonly onlyIf?: string; readonly cardId?: string },
  ) {
    const { from, to, undoable } = yield* write(setting, valueJson, options);
    return yield* record(
      setting,
      { from, to, why, environmentId: here, undo: undoable ? "available" : "none" },
      options?.cardId,
    ).pipe(
      Effect.tapError(() =>
        write(setting, from, { approved: true, onlyIf: to }).pipe(Effect.ignore({ log: true })),
      ),
    );
  }, Effect.uninterruptible);

  const applyThere = Effect.fn("ChiefSettings.applyThere")(function* (
    environmentId: EnvironmentId,
    input: Input<"apply">,
  ) {
    if (!peers || links?.disabled !== undefined) return yield* notAvailable();
    const { done } = yield* peers
      .call({
        environmentId,
        tool: "chief_apply_setting",
        arguments: input,
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: ChiefApplySettingResult,
      })
      .pipe(
        Effect.mapError((error) =>
          Option.match(decodeRefusal(error.message), {
            onNone: () => refusal("linked-failed", error.message.slice(0, 2_000)),
            onSome: ({ reason, detail }) => refusal(reason, detail),
          }),
        ),
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(
              refusal(
                "linked-failed",
                "That computer did not answer. Check the setting there before trying again.",
              ),
            ),
        }),
      );
    return done;
  });

  const ask = Effect.fn("ChiefSettings.ask")(function* ({
    setting,
    valueJson,
    why,
  }: Input<"change">) {
    if (!cards) return yield* notAvailable();
    if (holdsSecret(setting)) return yield* secretSetting;
    if (
      !Object.hasOwn(ServerSettings.fields, setting) ||
      !Object.hasOwn(ClientServerSettingsPatch.fields, setting)
    )
      return yield* notFromHere;
    const patch = patchFor(setting, valueJson);
    if (Option.isNone(patch)) return yield* invalidValue;
    const current = yield* settings.getSettings.pipe(Effect.mapError(() => notChanged));
    const from = readJson(current, setting);
    const next = applyServerSettingsPatch(current, patch.value);
    if (changesOtherSettings(current, next, setting)) return yield* notFromHere;
    const to = readJson(next, setting);
    if (from === to) return yield* unchanged;
    if (!reproduces(current, next, setting, to)) return yield* notFromHere;
    const proposal = { setting, from, to };
    const card = proposalCard(proposal);
    if (from.length > MAX_VALUE || to.length > MAX_VALUE || card.text.length > 2_000)
      return yield* tooLong;
    return yield* cards.askSetting(
      {
        ...card,
        why,
        workspaceId: null,
        refs: [],
        otherwise: null,
        always: null,
        askAgainAt: DateTime.formatIso(DateTime.addDuration(yield* DateTime.now, "1 day")),
      },
      proposal,
    );
  });

  const change = Effect.fn("ChiefSettings.change")(function* (input: Input<"change">) {
    const { environmentId, setting, valueJson, why } = input;
    yield* requireAllowed;
    if (isDeviceSetting(setting)) return yield* onlyThisDevice;
    if (setting === "accountSwitching") return yield* notFromHere;
    if (input.ask) return { card: yield* environmentId === here ? ask(input) : askThere };
    if (settingClass(setting) !== "undoable") return yield* askFirst;
    if (environmentId === here) return { done: yield* writeAndRecord(setting, valueJson, why) };
    const there = yield* applyThere(environmentId, { setting, valueJson, why });
    const done = yield* record(setting, {
      from: there.from,
      to: there.to,
      undo: there.undo,
      why,
      environmentId,
    }).pipe(
      Effect.tapError(() =>
        there.from === null || there.to === null
          ? Effect.void
          : applyThere(environmentId, {
              setting,
              valueJson: there.from,
              onlyIfJson: there.to,
              why: "The change could not be recorded.",
            }).pipe(Effect.ignore({ log: true })),
      ),
    );
    return { done };
  }, exclusive);

  const apply = Effect.fn("ChiefSettings.apply")(function* ({
    setting,
    valueJson,
    why,
    onlyIfJson,
  }: Input<"apply">) {
    // A server without its own Chief has no switch to read. Its full-access link is the permission.
    if ((yield* directory.here) !== null) yield* requireAllowed;
    if (setting === "accountSwitching") return yield* notFromHere;
    if (isDeviceSetting(setting)) return yield* onlyThisDevice;
    if (settingClass(setting) !== "undoable") return yield* askFirst;
    return yield* writeAndRecord(
      setting,
      valueJson,
      why,
      onlyIfJson === undefined ? {} : { onlyIf: onlyIfJson },
    );
  }, exclusive);

  const undo = Effect.fn("ChiefSettings.undo")(function* (id: string) {
    const done = (yield* records.done.list).find((entry) => entry.id === id);
    const [kind, setting] = id.split(":");
    if (
      done?.undo !== "available" ||
      kind !== "setting" ||
      !setting ||
      done.from === null ||
      done.to === null
    )
      return yield* cannotUndo;
    if (done.environmentId === here)
      yield* write(setting, done.from, { approved: true, onlyIf: done.to });
    else
      yield* applyThere(done.environmentId, {
        setting,
        valueJson: done.from,
        onlyIfJson: done.to,
        why: "The person pressed Undo.",
      });
    return yield* records.done.undo(id);
  }, exclusive);

  const tellOutcome = (card: ChiefCard, outcome: string) =>
    chief?.tell(
      `The person said yes, but ${outcome}`,
      `chief-setting:${card.id}:${card.answer?.at}`,
    ) ?? Effect.void;

  const applyAnswer = Effect.fn("ChiefSettings.applyAnswer")(function* (event: ChiefCard) {
    if (!cards || event.answer?.optionKey !== "yes") return;
    const claimed = yield* cards.claimSetting(event.id, event.answer.at);
    if (!claimed) return;
    const { card, proposal } = claimed;
    const { setting, from, to } = proposal;
    yield* Effect.gen(function* () {
      yield* requireAllowed;
      if (holdsSecret(setting)) return yield* secretSetting;
      if (shownOn(card) !== shownOn(proposalCard(proposal))) return yield* notFromHere;
      yield* writeAndRecord(setting, to, card.why, {
        approved: true,
        onlyIf: from,
        cardId: card.id,
      });
    }).pipe(
      Effect.catch((error) =>
        tellOutcome(
          card,
          `"${settingTitle(setting)}" was not changed. ${
            error.reason === "changed-since" ? "It changed since you asked." : error.detail
          }`,
        ),
      ),
    );
    yield* cards.settleSetting(card.id);
  });

  // The write may have landed before the server stopped, and the person may have changed the setting
  // since, so a claimed change is recorded or reported here but never written again.
  const settleClaimed = Effect.fn("ChiefSettings.settleClaimed")(function* (
    card: ChiefCard,
    { setting, from, to }: SettingProposal,
  ) {
    if (!cards) return;
    const id = doneId(setting, card.id);
    if (!(yield* records.done.list).some((entry) => entry.id === id)) {
      const current = yield* settings.getSettings.pipe(Effect.mapError(() => notChanged));
      if (readJson(current, setting) === to)
        yield* record(
          setting,
          {
            from,
            to,
            why: card.why,
            environmentId: here,
            undo: canPutBack(current, setting, from) ? "available" : "none",
          },
          card.id,
        );
      else
        yield* tellOutcome(
          card,
          `the server stopped while changing "${settingTitle(setting)}". It is not set to the new value now. Ask again if it is still needed.`,
        );
    }
    yield* cards.settleSetting(card.id);
  });

  if (cards) {
    yield* Effect.forkScoped(
      Stream.runForEach(cards.changes, (card) =>
        applyAnswer(card).pipe(exclusive, Effect.ignore({ log: true })),
      ),
      { startImmediately: true },
    );
    const recover = Effect.gen(function* () {
      for (const { card, proposal, claimed } of yield* cards.unsettledSettings)
        yield* (claimed ? settleClaimed(card, proposal) : applyAnswer(card)).pipe(
          Effect.ignore({ log: true }),
        );
    }).pipe(exclusive);
    yield* Effect.forkScoped(
      settings.ready.pipe(Effect.andThen(recover), Effect.ignore({ log: true })),
      { startImmediately: true },
    );
  }

  return ChiefSettings.of({ change, apply, undo });
});

export const layer = Layer.effect(ChiefSettings, make);
