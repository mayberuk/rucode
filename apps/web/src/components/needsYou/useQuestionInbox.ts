import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  combineQuestionInboxes,
  type CombinedQuestionInbox,
} from "@t3tools/client-runtime/state/question-inbox-view";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext } from "react";

import { useEnvironments } from "~/state/environments";
import { questionInboxEnvironment } from "~/state/questionInbox";

export type InboxView = CombinedQuestionInbox;
export type InboxQuestion = InboxView["questions"][number];
export type InboxReadyItem = InboxView["ready"][number];
export const questionKey = (question: InboxQuestion) => `${question.environmentId}:${question.id}`;

const stateAtom = (environmentId: EnvironmentId) =>
  questionInboxEnvironment.stateAtomFamily({ environmentId, input: {} });

// Combined inside an atom so that rows keep their identity until a list changes.
const inboxAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const reads = (JSON.parse(key) as ReadonlyArray<readonly [EnvironmentId, boolean]>).flatMap(
      ([environmentId, connected]) => {
        const result = get(stateAtom(environmentId));
        const state = Option.getOrUndefined(AsyncResult.value(result));
        // Offline, only a list read before counts: nothing is loading, and nothing new can fail.
        if (!connected && state == null) return [];
        return [{ environmentId, state, failed: connected && result._tag === "Failure" }];
      },
    );
    const combined = combineQuestionInboxes(
      reads.map(({ environmentId, state, failed }) => ({
        environmentId,
        state: state ?? null,
        failed: failed && state !== null,
      })),
    );
    // An older server keeps the questions whose time ran out apart. They still need an answer.
    const view: InboxView = {
      ...combined,
      questions: [...combined.questions, ...combined.parked],
      needsYou: combined.needsYou + combined.parked.length,
      questionTotal: combined.questionTotal + combined.parked.length,
    };
    // A null list is a server without the call; no list at all is still loading.
    const outdated = reads.filter((read) => read.state === null);
    const failed = view.problems.some(({ status }) => status === "failed");
    const loading = reads
      .filter((read) => read.state === undefined && !read.failed)
      .map((read) => read.environmentId);
    return {
      view,
      outdated: outdated.map((read) => read.environmentId),
      loading,
      /** A list is missing, so more may wait than is counted. */
      incomplete: loading.length > 0 || failed,
      failed,
      shown: reads.length,
      readable: reads.filter((read) => read.state != null).map((read) => read.environmentId),
      withOlder: reads
        .filter((read) => (read.state?.olderTotal ?? 0) > 0)
        .map((read) => read.environmentId),
      read: reads.some((read) => read.state?.status === "ok"),
      answered: reads.some((read) => read.state !== undefined || read.failed),
    };
  }),
);

export function useQuestionInbox() {
  const registry = useContext(RegistryContext);
  const { isReady, environments: saved } = useEnvironments();
  const environments = saved.filter(({ entry }) => entry.enabled);
  const inbox = useAtomValue(
    inboxAtom(
      JSON.stringify(
        environments
          .map(({ environmentId, connection }) => [environmentId, connection.phase === "connected"])
          .sort(),
      ),
    ),
  );
  const names = new Map<EnvironmentId, string>(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );
  return {
    ...inbox,
    // A first connection is still loading; once anything has answered, it is an unknown state.
    offline: environments.filter(
      ({ connection }) =>
        connection.phase !== "connected" && (connection.phase !== "connecting" || inbox.answered),
    ),
    noEnvironment: isReady && environments.length === 0,
    skeleton:
      !isReady ||
      (!inbox.answered &&
        environments.some(
          ({ connection }) => connection.phase === "connected" || connection.phase === "connecting",
        )),
    multiple: inbox.shown > 1,
    name: (environmentId: EnvironmentId) => names.get(environmentId) ?? environmentId,
    // The server reads again for a subscription that starts after a failed read.
    retry: (environmentId: EnvironmentId) => registry.refresh(stateAtom(environmentId)),
  };
}
