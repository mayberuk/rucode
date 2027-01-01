import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { nowIso } from "./CoordinatorGrant.ts";

type Store = CoordinatorStore.CoordinatorStore["Service"];
type Mark = CoordinatorStore.CoordinatorRecordBody<"review-mark">;

interface PullRequest {
  /** `host/owner/name`, in any case. */
  readonly repository: string;
  readonly number: number;
}

interface GreenPullRequest extends PullRequest {
  readonly commit: string;
  readonly draft: boolean;
  readonly conflicting: boolean;
}

interface HoldingChat {
  readonly threadId: ThreadId;
  readonly paused: boolean;
}

const markId = ({ repository, number }: PullRequest) => `${repository.toLowerCase()}#${number}`;
const paperId = (pullRequest: PullRequest & { readonly commit: string }) =>
  `${markId(pullRequest)}@${pullRequest.commit}`;

export const markReviewed = Effect.fn("mergePaper.markReviewed")(function* (
  store: Store,
  input: Pick<Mark, "repository" | "number" | "commit" | "reviewedBy" | "threadId">,
) {
  const now = yield* nowIso;
  yield* store.putRecord({
    kind: "review-mark",
    id: markId(input),
    status: null,
    threadId: input.threadId,
    createdAt: now,
    updatedAt: now,
    body: { ...input, repository: input.repository.toLowerCase(), at: now },
  });
});

export const withdrawMark = Effect.fn("mergePaper.withdrawMark")(function* (
  store: Store,
  pullRequest: PullRequest,
) {
  const stored = yield* store.getRecord("review-mark", markId(pullRequest));
  if (Option.isNone(stored)) return;
  const now = yield* nowIso;
  yield* store.putRecord({
    ...stored.value,
    updatedAt: now,
    body: { ...stored.value.body, withdrawn: true, at: now },
  });
});

export const onPaperAsMergeable = (
  store: Store,
  pullRequest: PullRequest & { readonly commit: string },
) =>
  Effect.map(
    store.getRecord("merge-paper", paperId(pullRequest)),
    (stored) => Option.isSome(stored) && stored.value.body.verdict === "would-merge",
  );

const judge = (
  pullRequest: GreenPullRequest,
  chats: ReadonlyArray<HoldingChat>,
  mark: Mark | undefined,
) => {
  const no = (why: string) => ({ verdict: "would-not-merge" as const, why });
  if (chats.every(({ paused }) => paused)) return no("its chat is paused");
  if (pullRequest.draft) return no("still a draft");
  if (pullRequest.conflicting) return no("conflicts with its base");
  if (mark === undefined) return no("no review recorded");
  if (mark.withdrawn) return no("changes were requested after the review");
  if (mark.commit !== pullRequest.commit) {
    return no(`reviewed at ${mark.commit.slice(0, 12)}, new commits followed`);
  }
  const own = chats.some(({ threadId }) => threadId === mark.threadId)
    ? ", marked by its own chat"
    : "";
  return {
    verdict: "would-merge" as const,
    why: `green, allowed by the list and reviewed at this commit by ${mark.reviewedBy}${own}`,
  };
};

/** Writes down what a merging watcher would do with a green pull request the list covers. */
export const lookAtMerge = Effect.fn("mergePaper.lookAtMerge")(function* (
  store: Store,
  {
    pullRequest,
    chats,
  }: { readonly pullRequest: GreenPullRequest; readonly chats: ReadonlyArray<HoldingChat> },
) {
  const id = paperId(pullRequest);
  const stored = Option.getOrUndefined(yield* store.getRecord("merge-paper", id));
  // Final: a real watcher would have merged then, so nothing later can take it back.
  if (stored?.body.verdict === "would-merge") return;
  const mark = Option.getOrUndefined(yield* store.getRecord("review-mark", markId(pullRequest)));
  const { verdict, why } = judge(pullRequest, chats, mark?.body);
  if (stored?.body.verdict === verdict && stored.body.why === why) return;
  const now = yield* nowIso;
  yield* store.putRecord({
    kind: "merge-paper",
    id,
    status: verdict,
    threadId: null,
    createdAt: stored?.createdAt ?? now,
    updatedAt: now,
    body: {
      repository: pullRequest.repository.toLowerCase(),
      number: pullRequest.number,
      commit: pullRequest.commit,
      threadIds: [...new Set(chats.map(({ threadId }) => threadId))].toSorted(),
      verdict,
      why,
      at: now,
    },
  });
});
