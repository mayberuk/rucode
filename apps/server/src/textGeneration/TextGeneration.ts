import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ProjectActionsGenerationInput,
  ProjectActionsGenerationResult,
  HandoffSummaryGenerationInput,
  HandoffSummaryGenerationResult,
  NoteRepeatCheckGenerationInput,
  NoteRepeatCheckGenerationResult,
  NoteWriteUpGenerationInput,
  NoteWriteUpGenerationResult,
  PlanCheckGenerationInput,
  PlanCheckGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadRecapGenerationInput,
  ThreadRecapGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@t3tools/provider-core/server/textGeneration";

export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "t3/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateProjectActions"
  | "generateThreadTitle"
  | "generateThreadRecap"
  | "generateNoteWriteUp"
  | "checkNoteRepeat"
  | "checkPlan"
  | "generateHandoffSummary"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing";

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    const textGenerator = yield* textGenerators.runner(selection.instanceId);
    const rejectedId = selection.instanceId;
    if (textGenerator !== undefined && operation !== "generateReviewGuide") {
      return yield* invoke(
        TextGenerationOperations.fromRunner("TextGenerator", textGenerator),
        selection,
      );
    }
    const instances = yield* registry.listInstances;
    const snapshots = yield* Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot);
    const investigates = (instanceId: string) =>
      instances.some(
        (instance) => instance.instanceId === instanceId && instance.investigatesCheckout === true,
      );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const selected = snapshots.find((provider) => provider.instanceId === selection.instanceId);
    const selectedDisabled = selected?.enabled === false;
    // A review guide reaches a text generator or non-investigating agent only through a fallback.
    const cannotInvestigate =
      operation === "generateReviewGuide" &&
      (textGenerator !== undefined ||
        (selected !== undefined && !investigates(selected.instanceId)));
    // Only a failed probe counts: a pending one is also not installed yet.
    const unusable =
      cannotInvestigate ||
      selectedDisabled ||
      (selected?.enabled === true &&
        (!isProviderTextGenerationCapable(selected) ||
          selected.models.find((model) => model.slug === selection.model)
            ?.supportsTextGeneration === false ||
          (selected.status === "error" &&
            (!selected.installed || selected.auth.status === "unauthenticated"))));
    if (unusable || exhaustedUsageWindow(selected, now, selection.model)) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read fallback model settings.",
              cause,
            }),
        ),
      );
      const rejected = selection;
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, _driver, model) => {
            const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
            return (
              (instanceId === rejected.instanceId) === sameInstance &&
              (!sameInstance || model !== rejected.model) &&
              provider?.enabled === true &&
              resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.status !== "error" &&
              isProviderAvailable(provider) &&
              isProviderTextGenerationCapable(provider) &&
              provider.models.find((candidate) => candidate.slug === model)
                ?.supportsTextGeneration !== false &&
              (operation !== "generateReviewGuide" || investigates(instanceId)) &&
              !exhaustedUsageWindow(provider, now, model)
            );
          },
          { defaultModelSelection: settings.defaultModelSelection },
        );
      if (operation === "generateHandoffSummary") {
        // The whole conversation is in the prompt, and only the login it moves to may receive it.
        const sameLogin = fallbackWhere(true);
        if (sameLogin === null) {
          return yield* new TextGenerationError({
            operation,
            detail: "The provider this thread moves to cannot write a handoff summary right now.",
          });
        }
        selection = sameLogin;
      } else {
        // Another instance first; the rejected instance's other models only when none qualifies.
        selection = fallbackWhere(false) ?? fallbackWhere(true) ?? selection;
      }
    }
    if (cannotInvestigate && selection.instanceId === rejectedId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex or Claude as the review guide model in Settings → Source control & issues.",
      });
    }
    if (selectedDisabled && selection.instanceId === selected.instanceId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
      });
    }
    return yield* installationGate.execute(
      selection.instanceId,
      resolveInstance(registry, operation, selection.instanceId).pipe(
        Effect.flatMap((service) => invoke(service, selection)),
      ),
    );
  });
  return TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function* (input) {
      // The provider starts its own limit only once the installation gate lets the call in, so the
      // wait for a provider update needs one too.
      const admitted = yield* Deferred.make<void>();
      const admissionTimeout = Deferred.await(admitted).pipe(
        TextGenerationOperations.timeoutResponse({
          operation: "generateBranchName",
          responseTimeout: input.responseTimeout,
        }),
        Effect.andThen(Effect.never),
      );
      return yield* generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) =>
          Deferred.succeed(admitted, undefined).pipe(
            Effect.andThen(service.generateBranchName({ ...input, modelSelection })),
          ),
      ).pipe(Effect.raceFirst(admissionTimeout));
    }),
    generateProjectActions: Effect.fn("TextGeneration.generateProjectActions")(function (input) {
      return generate(
        "generateProjectActions",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) =>
          service.generateProjectActions?.({ ...input, modelSelection }) ??
          Effect.fail(
            new TextGenerationError({
              operation: "generateProjectActions",
              detail:
                "This model's provider cannot suggest project actions. Choose another model for generated text in Settings.",
            }),
          ),
      );
    }),
    generateThreadRecap: Effect.fn("TextGeneration.generateThreadRecap")(function (input) {
      return generate(
        "generateThreadRecap",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) =>
          service.generateThreadRecap?.({ ...input, modelSelection }) ??
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadRecap",
              detail:
                "This model's provider cannot write thread recaps. Choose another model for thread recaps in Settings.",
            }),
          ),
      );
    }),
    generateNoteWriteUp: Effect.fn("TextGeneration.generateNoteWriteUp")(function (input) {
      return generate(
        "generateNoteWriteUp",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.generateNoteWriteUp?.({ ...input, modelSelection }) ??
          Effect.fail(
            new TextGenerationError({
              operation: "generateNoteWriteUp",
              detail: `This model's provider cannot write up notes (provider '${modelSelection.instanceId}'). Choose another model.`,
            }),
          ),
      );
    }),
    checkNoteRepeat: Effect.fn("TextGeneration.checkNoteRepeat")(function (input) {
      return generate(
        "checkNoteRepeat",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.checkNoteRepeat?.({ ...input, modelSelection }) ??
          Effect.fail(
            new TextGenerationError({
              operation: "checkNoteRepeat",
              detail: `This model's provider cannot write up notes (provider '${modelSelection.instanceId}'). Choose another model.`,
            }),
          ),
      );
    }),
    checkPlan: Effect.fn("TextGeneration.checkPlan")(function (input) {
      return generate(
        "checkPlan",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.checkPlan?.({ ...input, modelSelection }) ??
          Effect.fail(
            new TextGenerationError({
              operation: "checkPlan",
              detail: `Plan checks are not supported by this model's provider ('${modelSelection.instanceId}'). Choose another model.`,
            }),
          ),
      ).pipe(
        TextGenerationOperations.timeoutResponse({
          operation: "checkPlan",
          responseTimeout: TextGenerationOperations.PLAN_CHECK_TIMEOUT,
        }),
      );
    }),
    generateHandoffSummary: Effect.fn("TextGeneration.generateHandoffSummary")(function (input) {
      return generate(
        "generateHandoffSummary",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) =>
          service.generateHandoffSummary?.({ ...input, modelSelection }) ??
          Effect.fail(
            new TextGenerationError({
              operation: "generateHandoffSummary",
              detail: "This model's provider cannot write handoff summaries.",
            }),
          ),
      );
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateReviewGuide({ ...input, modelSelection }),
      );
    }),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate(
        "generateTranscriptionPostProcessing",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      return generate(
        "generateThreadTitle",
        input.modelSelection,
        input.projectId,
        (textGeneration, modelSelection) =>
          Effect.gen(function* () {
            const linkedContext =
              input.linkedContext ??
              (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
                Effect.provideService(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  sourceControl,
                ),
              ));
            return yield* textGeneration.generateThreadTitle({
              ...input,
              linkedContext,
              modelSelection,
            });
          }),
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
