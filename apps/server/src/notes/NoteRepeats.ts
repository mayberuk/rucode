/** Checks a report that seems to repeat a fixed fault, and starts the work again when it does. */
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { type Note, NoteError } from "@t3tools/contracts/note";
import type {
  NoteRepeatCheckGenerationInput,
  NoteRepeatCheckGenerationResult,
} from "@t3tools/provider-core/server/textGeneration";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveThreadRecapModelSelection } from "@t3tools/shared/serverSettings";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { parseReviewGuideChange } from "../pullRequest/pullRequestReviewGuideNormalize.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { normalizeThreadPullRequestKey } from "../sourceControl/threadPullRequests.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as NoteActions from "./NoteActions.ts";
import * as NoteIntake from "./NoteIntake.ts";
import { type NoteRepeatFinding, NoteRepeatTry } from "./NoteRepeatTry.ts";

class NoteRepeats extends Context.Service<
  NoteRepeats,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/notes/NoteRepeats") {}

const COMPARE_LIMIT = Duration.seconds(60);
/** As many as the comparison's prompt names. */
const MAX_FILES = 100;

type RepeatOf = NonNullable<Note["repeatOf"]>;
type ReportNote = Note & { readonly repeatOf: RepeatOf };

/** A fault that was looked for and not seen is not clear; one that could not be tried still is. */
export function isClearRepeat(
  compared: NoteRepeatCheckGenerationResult,
  tried: NoteRepeatFinding,
): boolean {
  return compared.verdict === "same" && tried !== "not-seen";
}

const waitsAs = (note: Note, state: RepeatOf["state"]): note is ReportNote =>
  note.status === "open" && note.joined === null && note.repeatOf?.state === state;

/** Claiming a note moves what it was closed with, so a second report finds that there. */
const builtOf = (note: Note) => note.built ?? note.brokeAgain?.earlier ?? null;

const isNoteError = Schema.is(NoteError);

/** Never quotes a note or a pull request: other errors can carry both in their message. */
function reasonOf(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  if (isNoteError(error)) return error.detail;
  return error instanceof Error ? error.name : "unknown";
}

const failed = (detail: string) => new NoteError({ reason: "failed", detail });

export const make = Effect.gen(function* () {
  const { notes } = yield* IssueTrackerRegistry.IssueTrackerRegistry;
  const intake = yield* NoteIntake.NoteIntake;
  const actions = yield* NoteActions.NoteActions;
  const repeatTry = yield* NoteRepeatTry;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;

  const logged = <A, E, R>(effect: Effect.Effect<A, E, R>, message: string, key: string) =>
    effect.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning(message, { key, reason: reasonOf(cause) }),
      ),
    );

  /** The project whose checkout holds the fix, or null when none can be told. */
  const projectOf = Effect.fn("NoteRepeats.projectOf")(function* (older: Note, report: Note) {
    const from = [older.picked, older.source, report.source].flatMap((link) =>
      link === null ? [] : [link.threadId],
    );
    const shells = yield* Effect.forEach(from, (threadId) =>
      threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)),
    );
    const related = shells.flatMap((shell) => (shell === null ? [] : [shell.projectId]));
    const repository = older.repository?.toLowerCase();
    if (repository === undefined) return related[0] ?? null;
    const { projects: known } = yield* projects.listPage({
      cursor: 0,
      limit: Number.MAX_SAFE_INTEGER,
    });
    const holding = known.flatMap(({ id, archivedAt, repositoryIdentity }) =>
      archivedAt == null &&
      `${repositoryIdentity?.owner}/${repositoryIdentity?.name}`.toLowerCase() === repository
        ? [id]
        : [],
    );
    return related.find((id) => holding.includes(id)) ?? holding[0] ?? related[0] ?? null;
  });

  const changedFiles = Effect.fn("NoteRepeats.changedFiles")(function* (
    ref: Parameters<PullRequestService.PullRequestService["Service"]["diff"]>[0],
  ) {
    const files = new Set<string>();
    let cursor: string | null = null;
    do {
      const page: Effect.Success<ReturnType<typeof pullRequests.diff>> = yield* pullRequests.diff({
        ...ref,
        ...(cursor === null ? {} : { cursor }),
      });
      for (const file of parseReviewGuideChange("", page.patch).hunks.keys()) files.add(file);
      for (const { path } of page.omittedFileStats ?? []) files.add(path);
      cursor = page.nextCursor;
    } while (cursor !== null && files.size < MAX_FILES);
    return [...files].slice(0, MAX_FILES);
  });

  const whatWasBuilt = Effect.fn("NoteRepeats.whatWasBuilt")(function* (
    { url, label }: NonNullable<Note["built"]>,
    projectId: ProjectId | null,
  ): Effect.fn.Return<
    NoteRepeatCheckGenerationInput["built"],
    NoteError | Effect.Error<ReturnType<typeof pullRequests.detail | typeof pullRequests.diff>>
  > {
    // A thread is recorded under its title.
    if (parseThreadLinkHref(url) !== null) {
      return { label, title: label, description: "", files: [] };
    }
    const link = sourceControlDefinitions.parseChangeRequestUrl(url)?.link;
    if (link === undefined) return yield* failed("What was built is not a known kind of link.");
    if (projectId === null) return yield* failed("No project was found for the pull request.");
    const ref = { projectId, ...normalizeThreadPullRequestKey(link) };
    const { detail, files } = yield* Effect.all(
      { detail: pullRequests.detail(ref), files: changedFiles(ref) },
      { concurrency: "unbounded" },
    );
    return { label, title: detail.title, description: detail.body, files };
  });

  const compare = Effect.fn("NoteRepeats.compare")(
    function* (report: Note, older: Note, projectId: ProjectId | null) {
      const built = builtOf(older);
      if (built === null) return yield* failed("The older note does not say what fixed it.");
      const { settings } = resolveProjectSettings(yield* serverSettings.getSettings, projectId);
      const { writeUp } = older;
      const closedAt =
        older.closedAt ?? older.history.findLast(({ event }) => event === "closed")?.at;
      return yield* (
        textGeneration.checkNoteRepeat?.({
          // The words are untrusted, and nothing here needs a checkout.
          cwd: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-note-repeat-" }),
          report: { said: report.said, at: report.created },
          fixed: {
            title: older.title,
            said: older.said,
            gist: writeUp?.gist ?? "",
            want: writeUp?.want ?? "",
            where: writeUp?.where ?? "",
            done: writeUp?.done ?? [],
            closedAt: closedAt ?? older.updated,
          },
          built: yield* whatWasBuilt(built, projectId),
          modelSelection: resolveThreadRecapModelSelection(settings, yield* providers.getProviders),
        }) ?? failed("This server has no model that can compare notes.")
      );
    },
    Effect.scoped,
    Effect.timeout(COMPARE_LIMIT),
  );

  const judge = Effect.fn("NoteRepeats.judge")(function* (report: ReportNote) {
    const older = yield* notes.get(report.repeatOf.key);
    if (!NoteActions.mayRestart(report, older)) {
      return { verdict: "untrusted" as const, tried: null, clear: false };
    }
    const projectId = yield* projectOf(older, report);
    const compared = yield* compare(report, older, projectId);
    const { verdict, tryIt } = compared;
    if (verdict !== "same") return { verdict, tried: null, clear: false };
    const tried: NoteRepeatFinding =
      // He may have started or closed it during the comparison, which leaves nothing to find out.
      waitsAs(yield* notes.get(report.key), "checking")
        ? yield* repeatTry.run({ key: report.key, projectId, tryIt, report: report.said })
        : "could-not-try";
    return { verdict, tried, clear: isClearRepeat(compared, tried) };
  });

  const startAgain = (key: string) =>
    logged(actions.startRepeat(key), "Could not start a note that broke again", key);

  const check = Effect.fn("NoteRepeats.check")(function* (key: string) {
    const report = yield* notes.get(key);
    if (!waitsAs(report, "checking")) return yield* repeatTry.stop(key);
    const { verdict, tried, clear } = yield* judge(report).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Could not check whether a report repeats a fixed fault", {
              key,
              reason: reasonOf(cause),
            }).pipe(Effect.as({ verdict: "failed" as const, tried: null, clear: false })),
      ),
    );
    // One launched before a restart is still there when this check did not try again.
    yield* repeatTry.stop(key);
    yield* Effect.logInfo("Checked whether a report repeats a fixed fault", {
      key,
      verdict,
      tried,
    });
    const stored = yield* notes.update(key, (note) =>
      waitsAs(note, "checking")
        ? { repeatOf: { ...note.repeatOf, state: clear ? "same" : "unclear" } }
        : null,
    );
    // Not awaited, so that a slow launch does not hold up the check of the next report.
    if (waitsAs(stored, "same")) yield* Effect.forkScoped(startAgain(key));
  });

  /** What a stop of the server left between a stored outcome and its thread. */
  const resume = Effect.fn("NoteRepeats.resume")(function* (all: ReadonlyArray<Note>) {
    const unstarted = new Set(all.flatMap((note) => (waitsAs(note, "same") ? [note.key] : [])));
    yield* Effect.forEach(
      all,
      (note) => {
        const { status, brokeAgain, picked } = note;
        if (status !== "picked-up" || brokeAgain === null || picked === null) return Effect.void;
        return logged(
          threads.getThreadShell(picked.threadId).pipe(
            Effect.map((shell) => {
              if (shell === null) unstarted.add(brokeAgain.key);
            }),
          ),
          "Could not look for the thread of a note that broke again",
          note.key,
        );
      },
      { discard: true },
    );
    yield* Effect.forEach(unstarted, (key) => Effect.forkScoped(startAgain(key)), {
      discard: true,
    });
  });

  const checkLogged = (key: string) =>
    logged(check(key), "Could not store whether a report repeats a fixed fault", key);

  const start = Effect.fn("NoteRepeats.start")(function* () {
    // Before the list below is read, so that no report is missed by both.
    const announced = yield* intake.subscribeRepeats;
    yield* forkParked(
      Effect.gen(function* () {
        const all = yield* notes.list.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not look for reports left to check", {
              reason: reasonOf(cause),
            }).pipe(Effect.as(null)),
          ),
        );
        yield* resume(all ?? []);
        const left = (all ?? [])
          .filter((note) => waitsAs(note, "checking"))
          .toSorted((a, b) => Date.parse(a.created) - Date.parse(b.created));
        // Starting or closing a report clears its `repeatOf`, so its note no longer tells of a helper.
        if (all !== null) yield* repeatTry.stopOthers(left.map(({ key }) => key));
        yield* Effect.forEach(left, ({ key }) => checkLogged(key), { discard: true });
        yield* Stream.runForEach(announced, checkLogged);
      }),
    );
  });

  return NoteRepeats.of({ start });
});
