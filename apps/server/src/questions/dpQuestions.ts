import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { operatorArgs } from "../dispatchInstruction/dpInstructionCli.ts";
import { type DpJsonRead, locateDp, runDpJson } from "../pluginCards/runs/dpCommand.ts";

/** An open question from dispatch's record. Times are dp's ISO strings. */
export interface DpQuestion {
  readonly id: string;
  readonly question: string;
  readonly for: "person" | "coordinator" | "agent";
  readonly initiative: string | null;
  readonly part: string | null;
  readonly decision: { readonly dir: string; readonly id: string } | null;
  readonly options: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    /** What happens after this answer. */
    readonly effect?: string | null | undefined;
  }>;
  readonly why: string | null;
  /** The page to look at before answering. */
  readonly open: { readonly url: string; readonly label: string | null } | null;
  /** Raised ahead of time: nobody can do it yet. */
  readonly later: boolean;
  /** What has to happen before it can be done. */
  readonly waitsFor: string | null;
  /** The answer dp picks itself at `at`. */
  readonly fallback: { readonly key: string; readonly at: string } | null;
  /** The kind of protected question this is. */
  readonly protected: string | null;
  /** dp settles this one only by the person's own act, never by a quoted chat message. */
  readonly guarded: boolean;
  readonly estimateUsd: number | null;
  /** Every thread that asked. */
  readonly places: ReadonlyArray<string>;
  readonly askedBy: { readonly thread: string; readonly engine: string } | null;
  readonly earlier: {
    readonly quote: string;
    readonly link: { readonly threadId: string; readonly messageId: string } | null;
    readonly at: string | null;
  } | null;
  readonly changed: string | null;
  readonly wouldPick: string | null;
  readonly raisedAt: string;
  /** When the coordinator passed it to the person. */
  readonly passedAt: string | null;
  readonly endsAt: string | null;
  readonly parkedAt: string | null;
  readonly pending: {
    readonly choice: string;
    readonly by: string;
    readonly until: string;
    readonly claimedAt: string | null;
  } | null;
}

/** The transcript line that quotes the person. */
export type QuotedTurnRef = { readonly transcriptPath: string; readonly uuid: string };

export class QuestionCommandError extends Schema.TaggedError<QuestionCommandError>()(
  "QuestionCommandError",
  { code: Schema.NullOr(Schema.String), detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

const maybe = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema));

const ListedQuestion = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  for: Schema.Literals(["person", "coordinator", "agent"]),
  initiative: maybe(Schema.String),
  part: maybe(Schema.String),
  decision: maybe(Schema.Struct({ dir: Schema.String, id: Schema.String })),
  options: maybe(
    Schema.Array(
      Schema.Struct({ key: Schema.String, label: Schema.String, effect: maybe(Schema.String) }),
    ),
  ),
  why: maybe(Schema.String),
  open: maybe(Schema.Struct({ url: Schema.String, label: maybe(Schema.String) })),
  later: maybe(Schema.Boolean),
  waitsFor: maybe(Schema.String),
  atEnd: maybe(Schema.String),
  defaultAt: maybe(Schema.String),
  protected: maybe(Schema.String),
  personOnly: maybe(Schema.Boolean),
  needsPerson: maybe(Schema.Boolean),
  estimateUsd: maybe(Schema.Number),
  places: maybe(Schema.Array(Schema.String)),
  askedBy: maybe(Schema.Struct({ thread: Schema.String, engine: Schema.String })),
  earlier: maybe(
    Schema.Struct({ quote: Schema.String, link: maybe(Schema.String), at: maybe(Schema.String) }),
  ),
  changed: maybe(Schema.String),
  wouldPick: maybe(Schema.String),
  raisedAt: Schema.String,
  passedAt: maybe(Schema.String),
  endsAt: maybe(Schema.String),
  parkedAt: maybe(Schema.String),
  pending: maybe(
    Schema.Struct({
      choice: Schema.String,
      by: Schema.String,
      until: Schema.String,
      claimedAt: maybe(Schema.String),
    }),
  ),
});

const decodeList = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)));
const decodeListed = Schema.decodeUnknownOption(ListedQuestion);
const decodeId = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));
const decodeForOthers = Schema.decodeUnknownOption(
  Schema.Struct({ for: Schema.Literals(["coordinator", "agent"]) }),
);

const messageLink = (link: string) => {
  const [threadId, messageId, ...rest] = link.split("/");
  return threadId && messageId && rest.length === 0 ? { threadId, messageId } : null;
};

/** dp takes its safe answer, "stop", for a protected question, whatever the agent would pick. */
const fallbackOf = (listed: typeof ListedQuestion.Type): DpQuestion["fallback"] => {
  const key = listed.protected ? "stop" : listed.wouldPick;
  const at = listed.atEnd === "default" ? listed.endsAt : listed.defaultAt;
  return at && listed.options?.some((option) => option.key === key) && key ? { key, at } : null;
};

const toQuestion = (listed: typeof ListedQuestion.Type): DpQuestion => ({
  id: listed.id,
  question: listed.question,
  for: listed.for,
  initiative: listed.initiative ?? null,
  part: listed.part ?? null,
  decision: listed.decision ?? null,
  options: listed.options ?? [],
  why: listed.why || null,
  open: listed.open ? { url: listed.open.url, label: listed.open.label || null } : null,
  later: listed.later === true,
  waitsFor: listed.waitsFor || null,
  fallback: fallbackOf(listed),
  protected: listed.protected ?? null,
  guarded: Boolean(listed.protected) || listed.personOnly === true || listed.needsPerson === true,
  estimateUsd: listed.estimateUsd ?? null,
  places: listed.places ?? [],
  askedBy: listed.askedBy ?? null,
  earlier: listed.earlier
    ? {
        quote: listed.earlier.quote,
        link: messageLink(listed.earlier.link ?? ""),
        at: listed.earlier.at ?? null,
      }
    : null,
  changed: listed.changed ?? null,
  wouldPick: listed.wouldPick ?? null,
  raisedAt: listed.raisedAt,
  passedAt: listed.passedAt ?? null,
  endsAt: listed.endsAt ?? null,
  parkedAt: listed.parkedAt ?? null,
  pending: listed.pending
    ? { ...listed.pending, claimedAt: listed.pending.claimedAt ?? null }
    : null,
});

interface ListRead {
  readonly questions: ReadonlyArray<DpQuestion>;
  /** Open in dp, though this server cannot read them. `after` counts the `questions` dp listed first. */
  readonly skipped: ReadonlyArray<{
    readonly id: string | null;
    readonly after: number;
    readonly forOthers?: true;
  }>;
}

/** Decodes record by record, so one odd record never hides the others. */
function decodeQuestionList(stdout: string): DpJsonRead<ListRead> {
  const records = decodeList(stdout);
  if (Option.isNone(records)) {
    return { kind: "incompatible", detail: "dp did not print a list of questions." };
  }
  const questions: Array<DpQuestion> = [];
  const skipped: Array<ListRead["skipped"][number]> = [];
  for (const record of records.value) {
    const listed = decodeListed(record);
    if (Option.isSome(listed)) questions.push(toQuestion(listed.value));
    else {
      const id = Option.getOrNull(decodeId(record))?.id ?? null;
      const others = Option.isSome(decodeForOthers(record)) ? { forOthers: true as const } : {};
      skipped.push({ id, after: questions.length, ...others });
    }
  }
  return { kind: "ok", value: { questions, skipped } };
}

export const listQuestions = Effect.gen(function* () {
  const dp = yield* locateDp;
  if (dp === null) return { kind: "missing" } satisfies DpJsonRead<never>;
  // Without --all dp lists only the person's, and the other counts would always be zero.
  const read = yield* runDpJson(dp, ["question", "list", "--all", "--json"], decodeQuestionList, {
    timeout: Duration.seconds(15),
  });
  // Not arg_error: dp also uses it for real refusals.
  if (read.kind === "failed" && (read.code === "unknown_command" || read.code === "unknown_verb")) {
    return { kind: "incompatible", detail: read.detail } satisfies DpJsonRead<never>;
  }
  if (read.kind !== "ok") return read;
  for (const { id } of read.value.skipped) {
    yield* Effect.logWarning("skipped a question dp listed that this server cannot read", { id });
  }
  return {
    kind: "ok",
    value: read.value.questions,
    skipped: read.value.skipped,
  } satisfies DpJsonRead<ReadonlyArray<DpQuestion>> & Pick<ListRead, "skipped">;
}).pipe(Effect.withSpan("Questions.list"));

const run = Effect.fn("Questions.runCommand")(function* <A>(
  args: ReadonlyArray<string>,
  decode: (stdout: string) => DpJsonRead<A>,
) {
  const dp = yield* locateDp;
  const read: DpJsonRead<A> =
    dp === null
      ? { kind: "missing" }
      : yield* runDpJson(dp, args, decode, { timeout: Duration.seconds(30) });
  if (read.kind === "ok") return read.value;
  return yield* new QuestionCommandError({
    code: read.kind === "failed" ? read.code : null,
    detail: read.kind === "missing" ? "dp is not installed." : read.detail,
  });
});

const runCommand = (args: ReadonlyArray<string>) =>
  run(args, (stdout) => ({ kind: "ok", value: stdout.trim() }));

// The shape of dp's own ids; anything else could be read by dp as a flag.
const QUESTION_ID = /^[0-9a-f]{12}-[0-9]{1,12}$/;

const requireQuestionId = (id: string) =>
  QUESTION_ID.test(id)
    ? Effect.void
    : Effect.fail(new QuestionCommandError({ code: null, detail: "That is not a question id." }));

const shellWord = (text: string) =>
  /^[\w.:-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;

const terminalAnswer = (question: Pick<DpQuestion, "id">, optionKey: string) =>
  `dp question answer ${question.id} ${shellWord(optionKey)}`;

/** The command for an answer that dp takes only from the person's own terminal, else null. */
export const terminalOnlyAnswer = (question: DpQuestion, optionKey: string) =>
  question.guarded && question.decision === null && QUESTION_ID.test(question.id)
    ? terminalAnswer(question, optionKey)
    : null;

const quotedByPerson = (turn: QuotedTurnRef) => [
  "--actor",
  "person",
  "--from-turn",
  `${turn.transcriptPath}:${turn.uuid}`,
];

export const answerQuestion = Effect.fn("Questions.answer")(function* (
  question: DpQuestion,
  optionKey: string,
  turn: QuotedTurnRef,
) {
  yield* requireQuestionId(question.id);
  yield* runCommand(["question", "answer", question.id, optionKey, ...quotedByPerson(turn)]);
});

export const answerAsDelegate = Effect.fn("Questions.answerAsDelegate")(function* (
  id: string,
  optionKey: string,
) {
  yield* requireQuestionId(id);
  const question = yield* showQuestion(id);
  if (
    !question.isOpen ||
    question.guarded ||
    question.protected ||
    question.decision ||
    question.pending ||
    !question.options.some((option) => option.key === optionKey)
  ) {
    return yield* new QuestionCommandError({
      code: null,
      detail: "This question needs the person's answer.",
    });
  }
  yield* runCommand(["question", "answer", id, optionKey, "--actor", "delegate"]);
});

/** As `answerByButton`, for a decision: only the person's own button press may lead here. */
export const answerDecisionByButton = Effect.fn("Questions.answerDecisionByButton")(function* (
  decision: { readonly dir: string; readonly id: string },
  optionKey: string,
) {
  return yield* runCommand([
    "decision",
    "answer",
    decision.id,
    optionKey,
    "--dir",
    decision.dir,
    "--actor",
    "person",
    ...operatorArgs(`decision answer ${decision.id} ${optionKey}`),
    "--json",
  ]);
});

/**
 * Answers in the person's name with no chat message to prove it, so only the person's own button
 * press may lead here: never a typed or relayed message, an agent's tool, a schedule or a
 * coordinator.
 */
export const answerByButton = Effect.fn("Questions.answerByButton")(function* (
  question: DpQuestion,
  optionKey: string,
) {
  yield* requireQuestionId(question.id);
  const { decision } = question;
  if (decision !== null) return yield* answerDecisionByButton(decision, optionKey);
  // `question answer` takes no operator, so dp refuses this one, and its refusal is what is shown.
  return yield* runCommand([
    "question",
    "answer",
    question.id,
    optionKey,
    "--actor",
    "person",
  ]).pipe(
    Effect.mapError((error) =>
      error.code === "actor_unbound"
        ? new QuestionCommandError({
            code: error.code,
            detail: `${error.detail.replace(/\.$/, "")}. To answer it, run this in a terminal: ${terminalAnswer(question, optionKey)}`,
          })
        : error,
    ),
  );
});

/** Returns dp's confirmation line. dp holds the answer for 60 seconds, during which it can be undone. */
export const answerLatest = Effect.fn("Questions.answerLatest")(function* (
  choice: string,
  turn: QuotedTurnRef,
) {
  return yield* runCommand(["question", "answer", "--latest", choice, ...quotedByPerson(turn)]);
});

export const markNotNeeded = Effect.fn("Questions.markNotNeeded")(function* (
  id: string,
  turn: QuotedTurnRef,
) {
  yield* requireQuestionId(id);
  yield* runCommand(["question", "not-needed", id, ...quotedByPerson(turn)]);
});

export const undoAnswer = Effect.fn("Questions.undoAnswer")(function* (id: string) {
  yield* requireQuestionId(id);
  yield* runCommand(["question", "undo", id]);
});

const ShownQuestion = Schema.Struct({
  ...ListedQuestion.fields,
  state: Schema.String,
  outcome: maybe(Schema.String),
  choice: maybe(Schema.String),
  turn: maybe(Schema.String),
});
const decodeShown = Schema.decodeUnknownOption(Schema.fromJsonString(ShownQuestion));

export interface ShownDpQuestion extends DpQuestion {
  readonly isOpen: boolean;
  /** How it closed, such as `answered` or `not-needed`. */
  readonly outcome: string | null;
  readonly choice: string | null;
  /** The transcript line whose words closed it. */
  readonly turn: string | null;
}

/** Reads one question, closed ones too. dp first applies every answer whose 60 seconds are over. */
export const showQuestion = Effect.fn("Questions.show")(function* (id: string) {
  yield* requireQuestionId(id);
  return yield* run(["question", "show", id, "--json"], (stdout): DpJsonRead<ShownDpQuestion> => {
    const shown = Option.getOrNull(decodeShown(stdout));
    return shown === null
      ? { kind: "incompatible", detail: "dp did not print a question." }
      : {
          kind: "ok",
          value: {
            ...toQuestion(shown),
            isOpen: shown.state === "open",
            outcome: shown.outcome ?? null,
            choice: shown.choice || null,
            turn: shown.turn || null,
          },
        };
  });
});
