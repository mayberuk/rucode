import type { DispatchFixFaultKind } from "@t3tools/contracts/pluginCards";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const list = <S extends Schema.Top>(item: S) =>
  Schema.optionalKey(Schema.NullOr(Schema.Array(item)));

const RunRecord = Schema.fromJsonString(
  Schema.Struct({
    runId: Schema.String,
    summary: Schema.Struct({
      parts: list(
        Schema.Struct({
          id: Schema.String,
          phases: list(
            Schema.Struct({
              id: Schema.String,
              attempts: list(
                Schema.Struct({
                  openGaps: list(Schema.String),
                  checks: list(
                    Schema.Struct({
                      name: Schema.String,
                      state: Schema.String,
                      reason: Schema.optionalKey(Schema.String),
                      findings: list(Schema.Struct({ title: Schema.String })),
                    }),
                  ),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  }),
);
const decodeRunRecord = Schema.decodeUnknownOption(RunRecord);

/** What one task's reviewers wrote, and why its checks failed, over all of the run's attempts. */
export interface TaskReviews {
  readonly findings: ReadonlyArray<string>;
  readonly failures: ReadonlyArray<{ readonly check: string; readonly reason: string }>;
}

/** Per task id; empty when the record is missing, unreadable or of another run. */
export const readTaskReviews = Effect.fn("DispatchReader.readTaskReviews")(function* (step: {
  readonly dir: string;
  readonly part: string;
  readonly wave: number;
  readonly run: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const reviews = new Map<string, TaskReviews>();
  const text = yield* fs
    .readFileString(path.join(step.dir, ".claude", "work", `wave-run-${step.wave}.json`))
    .pipe(Effect.option);
  const record = Option.flatMap(text, decodeRunRecord);
  if (Option.isNone(record) || record.value.runId !== step.run) return reviews;
  const part = record.value.summary.parts?.find(({ id }) => id === step.part);
  for (const { id, attempts } of part?.phases ?? []) {
    const checks = (attempts ?? []).flatMap((attempt) => attempt.checks ?? []);
    reviews.set(id, {
      findings: [
        ...checks.flatMap(({ findings }) => (findings ?? []).map(({ title }) => title)),
        ...(attempts ?? []).flatMap(({ openGaps }) => openGaps ?? []),
      ],
      failures: checks.flatMap(({ name, state, reason }) =>
        state === "FAIL" && reason ? [{ check: name, reason }] : [],
      ),
    });
  }
  return reviews;
});

/** dispatch cuts a fault to this many bytes, without a mark. */
const FAULT_BYTES = 200;
/** A gap dispatch writes itself, about a test report that no person sees. */
const OWN_GAP = /(?:^|: )credited .+ has no executed pass in a complete case-level report/;

const oneLine = (text: string) => text.replace(/\r\n|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();

/** Whether the fault is this text, alone or followed by when it goes wrong. */
const saidAs = (fault: string, text: string) => {
  const said = oneLine(text);
  if (said === "") return false;
  if (fault === said || fault.startsWith(`${said}: `)) return true;
  // Three bytes less, for a cut inside a character.
  return Buffer.byteLength(fault) >= FAULT_BYTES - 3 && `${said}: `.startsWith(fault);
};

const WORK_ENDS = new Map<string, DispatchFixFaultKind>([
  ["deadline", "work-timed-out"],
  ["stalled", "work-cut-off"],
  ["exited-nonzero", "work-cut-off"],
  ["cancelled", "work-cut-off"],
  ["reaped", "work-cut-off"],
  ["aborted", "work-cut-off"],
  ["incomplete", "work-cut-off"],
  ["max-turns", "work-cut-off"],
  ["spawn-failed", "work-not-started"],
  ["unpackageable", "work-not-started"],
  ["dependency-failed", "work-not-started"],
  ["spend-capped", "work-spend-limit"],
  ["empty-change-set", "work-no-changes"],
]);
const CUT_OFF = new Set(
  [...WORK_ENDS].flatMap(([end, kind]) => (kind === "work-cut-off" ? [end] : [])),
);

const reviewEnd = (reason: string) => {
  const end = /^the (?:test )?(?:reviewer|adversary) settled as ([a-z-]+)/.exec(reason)?.[1];
  if (end === "deadline") return "timed-out";
  if (end !== undefined && CUT_OFF.has(end)) return "cut-off";
  if (/\bspend(?:ing)? cap\b/.test(reason)) return "spend-limit";
  return "no-answer";
};

/**
 * What a fault from the run feed is about. The feed does not say whether a reviewer wrote it, so
 * only one that the run record also lists as a finding is a `finding`.
 */
export function fixFaultKind(
  fault: string,
  reviews: TaskReviews | undefined,
  /** How the agent that did the task ended. */
  workEnd: string | undefined,
): DispatchFixFaultKind {
  if (/^its executor (?:has no result$|ended )/.test(fault))
    return WORK_ENDS.get(workEnd ?? "") ?? "unknown";
  const unsettled =
    /^its (review|test-adversary) (has no answer|may not be asked again): (.*)/s.exec(fault);
  if (unsettled !== null) {
    const review = unsettled[1] === "review" ? "review" : "test-review";
    return unsettled[2] === "has no answer"
      ? `${review}-${reviewEnd(unsettled[3]!)}`
      : `${review}-round-limit`;
  }
  const wrote = reviews?.findings.find((text) => saidAs(fault, text));
  if (wrote !== undefined) return OWN_GAP.test(wrote) ? "test-review-failed" : "finding";
  switch (reviews?.failures.find(({ reason }) => saidAs(fault, reason))?.check) {
    case "review":
      return "review-failed";
    case "test-adversary":
      return "test-review-failed";
    case "contract":
      return "contract-failed";
    default:
      return "unknown";
  }
}
