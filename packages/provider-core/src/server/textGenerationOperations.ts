import * as Cause from "effect/Cause";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Provider text operations run without an Effect platform service context.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Provider text operations run without an Effect platform service context.
import * as NodePath from "node:path";

import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { extractJsonObject } from "@t3tools/shared/schemaJson";

import type { ProviderTextGeneration } from "./textGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildNoteRepeatCheckPrompt,
  buildNoteWriteUpPrompt,
  buildPlanCheckPrompt,
  buildPrContentPrompt,
  buildProjectActionsPrompt,
  buildReviewGuidePrompt,
  buildThreadRecapPrompt,
  buildThreadTitlePrompt,
} from "./textGenerationPrompts.ts";
import { buildHandoffSummaryPrompt } from "./handoffSummaryPrompt.ts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";

export const TranscriptionPostProcessingOutput = Schema.Struct({ transcription: Schema.String });

// Only for runners that decode JSON from plain text: with an enforced schema, also asking for
// a JSON object makes some models put a JSON string inside the "transcription" field.
const TRANSCRIPTION_JSON_REPLY_INSTRUCTION =
  'Return only a JSON object with a single "transcription" string containing the cleaned transcript. This response format overrides any output-format instructions above. Do not include Markdown fences or commentary.';

/** What every provider is asked for. */
export type Operation = Exclude<keyof ProviderTextGeneration, "generateHandoffSummary">;

export interface Request<S extends Schema.Top, O extends keyof ProviderTextGeneration = Operation> {
  readonly operation: O;
  readonly cwd: string;
  readonly prompt: string;
  readonly outputSchema: S;
  readonly modelSelection: ModelSelection;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** Bounds the model's answer; a runner that times it itself excludes its provider's startup. */
  readonly responseTimeout?: `${number} ${Duration.Unit}` | undefined;
  /** Investigate cwd with read-only tools across turns; fail if the runner cannot guarantee read-only access. */
  readonly investigate?:
    | {
        readonly timeoutMs: number;
        /** cwd holds the content under review; paths the user configured resolve here instead. */
        readonly projectCwd: string;
      }
    | undefined;
}

const INVESTIGATION_TIMEOUT_MS = 15 * 60_000;

export const investigationUnsupported = (operation: Operation, provider: string) =>
  new TextGenerationError({
    operation,
    detail: `${provider} cannot investigate a checkout read-only. Choose another review guide model, or source control writer model when none is set.`,
  });

export type Runner<O extends keyof ProviderTextGeneration = Operation> = <S extends Schema.Top>(
  request: Request<S, O>,
) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>;

export const withoutInvestigation =
  (provider: string, run: Runner): Runner =>
  (request) =>
    request.investigate
      ? Effect.fail(investigationUnsupported(request.operation, provider))
      : run(request);

export const timeoutResponse =
  (request: Pick<Request<Schema.Top>, "operation" | "responseTimeout">) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | TextGenerationError, R> => {
    const duration = request.responseTimeout;
    return duration === undefined
      ? effect
      : effect.pipe(
          Effect.timeoutOrElse({
            duration,
            orElse: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: request.operation,
                  detail: `Timed out after ${duration}.`,
                }),
              ),
          }),
        );
  };

export const decodeJsonReply = <S extends Schema.Top>(
  request: Pick<Request<S>, "operation" | "outputSchema">,
  provider: string,
  text: string,
) => {
  const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(request.outputSchema));
  return decodeOutput(extractJsonObject(text)).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${provider} returned invalid structured output.`,
          cause,
        }),
    ),
  );
};

export const generatedThreadTitle = (raw: string) => {
  const title = sanitizeThreadTitle(raw);
  // Some models echo the output schema's key instead of a title.
  return title.toLowerCase() === "title"
    ? Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: 'The model returned the placeholder title "title".',
        }),
      )
    : Effect.succeed(title);
};

const recapEntries = (entries: ReadonlyArray<string>) =>
  entries
    .map((entry) => entry.trim())
    .filter(Boolean)
    .slice(0, 3);

const singleLine = (text: string) =>
  text
    .split(/[\r\n\u2028\u2029]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");

const NOTE_TITLE_MAX_CHARS = 80;
const NOTE_REPEAT_MAX_CHARS = 400;
/** `PlanEstimate` cannot read a recorded check whose finding or change is longer. */
const PLAN_FINDING_MAX_CHARS = 1_000;
export const PLAN_CHECK_TIMEOUT = "3 minutes";

// Half an emoji serializes to a lone surrogate escape, which JSON parsers can reject.
const cutText = (value: string, maxChars: number) =>
  value
    .trim()
    .slice(0, maxChars)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trimEnd();

const filledLines = (lines: ReadonlyArray<string>) => lines.map(singleLine).filter(Boolean);

export function fromRunner(
  name: string,
  runner: Runner,
  options?: {
    readonly timesResponse?: boolean;
    /** The runner makes the model reply in `outputSchema`, so prompts need not ask for JSON. */
    readonly enforcesOutputSchema?: boolean;
  },
) {
  const run: Runner = options?.timesResponse
    ? runner
    : (request) => runner(request).pipe(timeoutResponse(request));

  const generateCommitMessage: ProviderTextGeneration["generateCommitMessage"] = Effect.fn(
    `${name}.generateCommitMessage`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      }),
    });
    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generatePrContent: ProviderTextGeneration["generatePrContent"] = Effect.fn(
    `${name}.generatePrContent`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generatePrContent",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
        threadContext: input.threadContext,
        producedBy: input.producedBy,
      }),
    });
    return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
  });

  const generateBranchName: ProviderTextGeneration["generateBranchName"] = Effect.fn(
    `${name}.generateBranchName`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateBranchName",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      responseTimeout: input.responseTimeout,
      ...buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
        naming: input.naming,
      }),
    });
    return { branch: formatGeneratedBranchName(generated.branch, input.naming) };
  });

  const generateProjectActions: NonNullable<ProviderTextGeneration["generateProjectActions"]> =
    Effect.fn(`${name}.generateProjectActions`)(function* (input) {
      const { actions } = yield* run({
        operation: "generateProjectActions",
        cwd: input.cwd,
        modelSelection: input.modelSelection,
        ...buildProjectActionsPrompt(input),
      });
      return {
        actions: actions.map(({ name, command, icon }) => ({
          name: name.trim(),
          command: command.trim(),
          icon: icon.trim(),
        })),
      };
    });

  const generateThreadTitle: ProviderTextGeneration["generateThreadTitle"] = Effect.fn(
    `${name}.generateThreadTitle`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildThreadTitlePrompt({
        message: input.message,
        projectTitle: input.projectTitle,
        previousTitle: input.previousTitle,
        forkSource: input.forkSource,
        referencedThreadTitles: input.referencedThreadTitles,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
        instructions: input.instructions,
      }),
    });
    return {
      title: yield* generatedThreadTitle(generated.title),
      ...(generated.needsRefinement ? { needsRefinement: true } : {}),
      ...("declined" in generated && generated.declined ? { declined: true } : {}),
    };
  });

  const generateThreadRecap: NonNullable<ProviderTextGeneration["generateThreadRecap"]> = Effect.fn(
    `${name}.generateThreadRecap`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadRecap",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildThreadRecapPrompt(input),
    });
    return {
      about: generated.about.trim(),
      decided: recapEntries(generated.decided),
      open: recapEntries(generated.open),
      lastAsk: singleLine(generated.lastAsk),
      lastReply: singleLine(generated.lastReply),
    };
  });

  const generateNoteWriteUp: NonNullable<ProviderTextGeneration["generateNoteWriteUp"]> = Effect.fn(
    `${name}.generateNoteWriteUp`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateNoteWriteUp",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildNoteWriteUpPrompt(input),
    });
    const title = singleLine(generated.title).slice(0, NOTE_TITLE_MAX_CHARS).trimEnd();
    const gist = singleLine(generated.gist);
    const want = singleLine(generated.want);
    const where = singleLine(generated.where);
    const done = filledLines(generated.done).slice(0, 3);
    if (!title || !gist || !want || done.length === 0) {
      return yield* new TextGenerationError({
        operation: "generateNoteWriteUp",
        detail: "The model returned an incomplete note write-up.",
      });
    }
    const question = singleLine(generated.ask?.question ?? "");
    const answers = (generated.ask?.answers ?? [])
      .map(({ label, sentence }) => ({ label: singleLine(label), sentence: singleLine(sentence) }))
      .filter(({ label, sentence }) => label && sentence)
      .slice(0, 3);
    const repeatOf = generated.repeatOf?.trim();
    const name = singleLine(generated.repository?.name ?? "");
    const quote = singleLine(generated.repository?.quote ?? "");
    return {
      title,
      kind: generated.kind,
      gist,
      want,
      where,
      done,
      ask:
        generated.ask && question && answers.length >= 2
          ? { question, line: generated.ask.line, answers }
          : null,
      blocks: singleLine(generated.blocks ?? "") || null,
      repository: name && quote ? { name, quote } : null,
      repeatOf: input.candidates.find(({ id }) => id === repeatOf)?.id ?? null,
    };
  });

  const checkNoteRepeat: NonNullable<ProviderTextGeneration["checkNoteRepeat"]> = Effect.fn(
    `${name}.checkNoteRepeat`,
  )(function* (input) {
    const generated = yield* run({
      operation: "checkNoteRepeat",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildNoteRepeatCheckPrompt(input),
    });
    const reason = cutText(generated.reason, NOTE_REPEAT_MAX_CHARS);
    if (!reason) {
      return yield* new TextGenerationError({
        operation: "checkNoteRepeat",
        detail: "The model returned a note comparison without a reason.",
      });
    }
    return {
      verdict: generated.verdict,
      reason,
      tryIt:
        generated.verdict === "same"
          ? cutText(generated.tryIt ?? "", NOTE_REPEAT_MAX_CHARS) || null
          : null,
    };
  });

  const checkPlan: NonNullable<ProviderTextGeneration["checkPlan"]> = Effect.fn(
    `${name}.checkPlan`,
  )(function* (input) {
    const cwd =
      input.cwd ??
      (yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-plan-check-")),
          catch: (cause) =>
            new TextGenerationError({
              operation: "checkPlan",
              detail: "Could not create a temporary directory for the plan check.",
              cause,
            }),
        }),
        (directory) =>
          Effect.tryPromise({
            try: () => NodeFSP.rm(directory, { recursive: true, force: true }),
            catch: (cause) =>
              new TextGenerationError({
                operation: "checkPlan",
                detail: "Could not remove the temporary directory for the plan check.",
                cause,
              }),
          }).pipe(Effect.ignore({ log: true })),
      ));
    const { findings } = yield* run({
      operation: "checkPlan",
      cwd,
      modelSelection: input.modelSelection,
      responseTimeout: PLAN_CHECK_TIMEOUT,
      ...buildPlanCheckPrompt(input),
    });
    return {
      findings: findings
        .map(({ question, found, change, saves }) => ({
          question,
          found: cutText(singleLine(found), PLAN_FINDING_MAX_CHARS),
          change: cutText(singleLine(change ?? ""), PLAN_FINDING_MAX_CHARS),
          saves,
        }))
        .filter(({ found, change }) => found && change),
    };
  }, Effect.scoped);

  const generateTranscriptionPostProcessing: ProviderTextGeneration["generateTranscriptionPostProcessing"] =
    Effect.fn(`${name}.generateTranscriptionPostProcessing`)(function* (input) {
      return yield* run({
        operation: "generateTranscriptionPostProcessing",
        cwd: input.cwd,
        prompt: options?.enforcesOutputSchema
          ? input.prompt
          : `${input.prompt}\n\n${TRANSCRIPTION_JSON_REPLY_INSTRUCTION}`,
        outputSchema: TranscriptionPostProcessingOutput,
        modelSelection: input.modelSelection,
      });
    });

  const generateReviewGuide: ProviderTextGeneration["generateReviewGuide"] = Effect.fn(
    `${name}.generateReviewGuide`,
  )(function* (input) {
    return yield* run({
      operation: "generateReviewGuide",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      investigate: { timeoutMs: INVESTIGATION_TIMEOUT_MS, projectCwd: input.projectCwd },
      ...buildReviewGuidePrompt(input),
    });
  });

  return {
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateProjectActions,
    generateThreadTitle,
    generateThreadRecap,
    generateNoteWriteUp,
    checkNoteRepeat,
    checkPlan,
    generateReviewGuide,
    generateTranscriptionPostProcessing,
  } satisfies ProviderTextGeneration;
}

/**
 * For providers whose instance holds one login: the prompt is a whole conversation. What `run`
 * reports can repeat it, and errors and spans are written to traces, so none of that gets out.
 */
export const handoffSummaryFromRunner = (
  name: string,
  run: Runner<"generateHandoffSummary">,
): NonNullable<ProviderTextGeneration["generateHandoffSummary"]> =>
  Effect.fn(`${name}.generateHandoffSummary`)(function* (input) {
    const generated = yield* run({
      operation: "generateHandoffSummary",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildHandoffSummaryPrompt(input),
    }).pipe(
      Effect.withTracerEnabled(false),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateHandoffSummary",
              detail: "The model could not write a handoff summary.",
            }),
          ),
      ),
    );
    if (generated.goal.trim() === "") {
      return yield* new TextGenerationError({
        operation: "generateHandoffSummary",
        detail: "The model returned a handoff summary without a goal.",
      });
    }
    return generated;
  });
