import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { decisionAnswerArgs } from "../pluginCards/dispatch/decisionAnswer.ts";
import { type DpJsonRead, locateDp, runDpJson } from "../pluginCards/runs/dpCommand.ts";

/** An open question from dispatch's record. Times are dp's ISO strings. */
export interface DpQuestion {
  readonly id: string;
  readonly question: string;
  readonly for: "person" | "coordinator" | "agent";
  readonly initiative: string | null;
  readonly decision: { readonly dir: string; readonly id: string } | null;
  readonly options: ReadonlyArray<{ readonly key: string; readonly label: string }>;
  /** The kind of protected question this is. */
  readonly protected: string | null;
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
  decision: maybe(Schema.Struct({ dir: Schema.String, id: Schema.String })),
  options: maybe(Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String }))),
  protected: maybe(Schema.String),
  estimateUsd: maybe(Schema.Number),
  places: maybe(Schema.Array(Schema.String)),
  askedBy: maybe(Schema.Struct({ thread: Schema.String, engine: Schema.String })),
  earlier: maybe(
    Schema.Struct({ quote: Schema.String, link: maybe(Schema.String), at: maybe(Schema.String) }),
  ),
  changed: maybe(Schema.String),
  wouldPick: maybe(Schema.String),
  raisedAt: Schema.String,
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

const messageLink = (link: string) => {
  const [threadId, messageId, ...rest] = link.split("/");
  return threadId && messageId && rest.length === 0 ? { threadId, messageId } : null;
};

const toQuestion = (listed: typeof ListedQuestion.Type): DpQuestion => ({
  id: listed.id,
  question: listed.question,
  for: listed.for,
  initiative: listed.initiative ?? null,
  decision: listed.decision ?? null,
  options: listed.options ?? [],
  protected: listed.protected ?? null,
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
  endsAt: listed.endsAt ?? null,
  parkedAt: listed.parkedAt ?? null,
  pending: listed.pending
    ? { ...listed.pending, claimedAt: listed.pending.claimedAt ?? null }
    : null,
});

interface ListRead {
  readonly questions: ReadonlyArray<DpQuestion>;
  /** Open in dp, though this server cannot read them. `after` counts the `questions` dp listed first. */
  readonly skipped: ReadonlyArray<{ readonly id: string | null; readonly after: number }>;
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
      skipped.push({ id, after: questions.length });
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

const runCommand = Effect.fn("Questions.runCommand")(function* (args: ReadonlyArray<string>) {
  const dp = yield* locateDp;
  const read: DpJsonRead<string> =
    dp === null
      ? { kind: "missing" }
      : yield* runDpJson(dp, args, (stdout) => ({ kind: "ok", value: stdout.trim() }), {
          timeout: Duration.seconds(30),
        });
  if (read.kind === "ok") return read.value;
  return yield* new QuestionCommandError({
    code: read.kind === "failed" ? read.code : null,
    detail: read.kind === "missing" ? "dp is not installed." : read.detail,
  });
});

// The shape of dp's own ids; anything else could be read by dp as a flag.
const QUESTION_ID = /^[0-9a-f]{12}-[0-9]{1,12}$/;

const requireQuestionId = (id: string) =>
  QUESTION_ID.test(id)
    ? Effect.void
    : Effect.fail(new QuestionCommandError({ code: null, detail: "That is not a question id." }));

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
  const { decision } = question;
  // dp refuses to approve a guarded question through `question answer`, so its decision is answered.
  yield* runCommand(
    decision === null
      ? ["question", "answer", question.id, optionKey, ...quotedByPerson(turn)]
      : decisionAnswerArgs(decision.id, optionKey, decision.dir, turn.transcriptPath, turn.uuid),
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
