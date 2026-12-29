import type { PieceFacts } from "@t3tools/contracts";
import { CLI_RELEASE_REPOSITORY } from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";

import type { LedgerGate, ReleaseTags, UnreadableSource } from "./readers.ts";

type Mark = PieceFacts["marks"]["built"];

const cannotTell = (detail: string): Mark => ({ state: "cannot-tell", detail });

export const repositoryName = (repository: string) =>
  repository.split("/").findLast((name) => name !== "") ?? repository;

/** Whether a piece's repository, named with or without its owner, is the one whose releases are tracked. */
export const isReleaseRepository = (repository: string | null) =>
  repository === CLI_RELEASE_REPOSITORY || repository === repositoryName(CLI_RELEASE_REPOSITORY);

/** The last passed gate of the final wave, by the number of waves the newest gate names. */
export function finalGate(gates: ReadonlyArray<LedgerGate>): LedgerGate | null {
  const waves = gates.findLast(({ of }) => of !== null)?.of ?? null;
  if (waves === null) return null;
  return gates.findLast((gate) => gate.passed && gate.wave === waves && gate.of === waves) ?? null;
}

interface BuildInput {
  /** In the order they ran. */
  readonly gates: ReadonlyArray<LedgerGate>;
  /** The last commit of the piece's branch; null when the branch is not known. */
  readonly branchCommit: string | null;
  /** Its repository is there, and git could not read it. */
  readonly branchesFailed: boolean;
}

const UNREADABLE_REPOSITORY = "its repository could not be read";

// A gate row written by hand can hold a shortened commit.
const sameCommit = (left: string, right: string) =>
  left.startsWith(right) || right.startsWith(left);

export function buildMark({ gates, branchCommit, branchesFailed }: BuildInput): Mark {
  const last = gates.at(-1);
  if (last === undefined) return { state: "no", detail: "no gate recorded" };
  const at = last.at === null ? {} : { at: last.at };
  if (!last.passed) return { state: "no", ...at, detail: "the last gate did not pass" };
  if (last.wave === null || last.of === null) {
    return { ...cannotTell("the last gate does not say which step it was for"), ...at };
  }
  if (last.wave !== last.of) {
    return { state: "no", ...at, detail: `step ${last.wave} of ${last.of} passed` };
  }
  if (last.commit === null) {
    return { ...cannotTell("the last gate does not name its commit"), ...at };
  }
  if (branchesFailed) return { ...cannotTell(UNREADABLE_REPOSITORY), ...at };
  if (branchCommit === null) {
    return { state: "yes", ...at, detail: `checks passed on ${last.commit}` };
  }
  return sameCommit(branchCommit, last.commit)
    ? { state: "yes", ...at }
    : { state: "no", ...at, detail: "checks passed on an older commit" };
}

const MERGED_BY: Readonly<Record<NonNullable<PieceFacts["finished"]>["by"], string>> = {
  ledger: "recorded in the ledger",
  "pull-request": "by its pull request",
  "final-gate": "the commit of its final gate is in the default branch",
  branch: "its branch is in the default branch",
};

export function mergedMark(input: {
  readonly finished: PieceFacts["finished"];
  readonly repoFound: boolean;
  readonly branchesFailed: boolean;
}): Mark {
  if (input.finished?.reason === "merged") {
    return { state: "yes", at: input.finished.at, detail: MERGED_BY[input.finished.by] };
  }
  if (!input.repoFound) return cannotTell("its repository was not found here");
  return input.branchesFailed ? cannotTell(UNREADABLE_REPOSITORY) : { state: "no" };
}

interface ReleaseInput {
  /** As the piece names it, with or without its owner, or the name of the folder it was found in. */
  readonly repository: string | null;
  /** Null unless a merge is proven. */
  readonly mergedAt: string | null;
  /** Of the final gate's commit and the branch's last one, those the default branch holds. */
  readonly commits: ReadonlyArray<string>;
  /** Null when they could not be read. */
  readonly tags: ReleaseTags | null;
  readonly tagsWith: (commit: string) => Effect.Effect<ReadonlySet<string>, UnreadableSource>;
}

const TAGS_UNREADABLE = "the release tags could not be read";

export const releasedMark: (input: ReleaseInput) => Effect.Effect<Mark> = Effect.fn(
  "WorkMarks.releasedMark",
)(
  function* ({
    repository,
    mergedAt,
    commits,
    tags,
    tagsWith,
  }): Effect.fn.Return<Mark, UnreadableSource> {
    if (!isReleaseRepository(repository)) return cannotTell("not tracked");
    if (mergedAt === null) return cannotTell("not merged");
    if (tags === null) return cannotTell(TAGS_UNREADABLE);
    if (commits.length === 0) {
      return cannotTell("none of its commits is in the default branch as last fetched");
    }
    const holding = yield* Effect.forEach(commits, tagsWith);
    const first = tags.tags.find(({ name }) => holding.some((names) => names.has(name)));
    if (first !== undefined) return { state: "yes", at: first.at, detail: first.name };
    return tags.fetchedAt !== null && Date.parse(tags.fetchedAt) > Date.parse(mergedAt)
      ? { state: "no" }
      : cannotTell("the release tags were last fetched before the merge");
  },
  Effect.catchTags({ UnreadableSource: () => Effect.succeed(cannotTell(TAGS_UNREADABLE)) }),
);
