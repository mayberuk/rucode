import type { DispatchInitiativeCardData } from "@t3tools/contracts/pluginCards";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import type {
  PluginCardSource,
  PluginCardSourceFactory,
  RecognizableCommand,
} from "../core/PluginCardSource.ts";
import { readInitiativeState, type DispatchInitiativeStage } from "../dispatch/initiativeState.ts";
import { dispatchInitiativesRoot } from "../dispatch/liveRegistry.ts";
import { isInitiativeSlug } from "../live/dispatchLiveSummary.ts";
import { commandSegments, invokes, positionals } from "./shared/commandText.ts";
import { makeDirectoryWatcher } from "./shared/directoryWatcher.ts";
import { makeUpdatedAtStamper } from "./shared/updatedAtStamper.ts";

const CARD_KIND = "dispatch.initiative";
const VALUE_FLAGS: ReadonlySet<string> = new Set(["--actor", "--specs", "--stage", "--summary"]);

const recognize = (command: RecognizableCommand) => {
  const slugs = new Set<string>();
  for (const { words } of commandSegments(command.command, command.cwd)) {
    if (!invokes(words, "dp")) continue;
    const [, group, verb] = words;
    if (
      (group === "delivery" && (verb === "map" || verb === "lint")) ||
      (group === "initiative" && verb === "approve")
    ) {
      const [slug] = positionals(words.slice(2), VALUE_FLAGS);
      if (slug !== undefined && isInitiativeSlug(slug)) slugs.add(slug);
    }
  }
  return Array.from(slugs, (key) => ({ kind: CARD_KIND, key }) as const);
};

const lowestStageAwaitingReview = (stages: ReadonlyArray<DispatchInitiativeStage>) => {
  let lowest: number | null = null;
  for (const stage of stages) {
    if (stage.state !== "review" || !stage.needsPerson || stage.approval !== null) continue;
    if (lowest === null || stage.number < lowest) lowest = stage.number;
  }
  return lowest;
};

export const dispatchInitiativeSource: PluginCardSourceFactory = Effect.gen(function* () {
  const path = yield* Path.Path;
  const initiativesRoot = yield* dispatchInitiativesRoot;
  const watcher = yield* makeDirectoryWatcher({
    debounce: Duration.millis(250),
    accept: (_dir, fileName) => fileName === "ledger.jsonl",
  });
  const stamp = yield* makeUpdatedAtStamper;

  const resolve: PluginCardSource["resolve"] = Effect.fn("PluginCards.dispatchInitiative.resolve")(
    function* (ref) {
      const slug = ref.key;
      if (ref.kind !== CARD_KIND || !isInitiativeSlug(slug)) return null;
      yield* watcher.watchWhenPresent(path.join(initiativesRoot, slug));

      const state = yield* readInitiativeState(slug);
      const title = state?.initiative.title ?? null;
      const reviewStage = lowestStageAwaitingReview(state?.stages ?? []);
      const data: DispatchInitiativeCardData = { slug, title, reviewStage };
      const actions =
        reviewStage === null
          ? []
          : ([
              {
                id: "request-changes",
                label: "Request changes",
                type: "message",
                message: `I want changes to Stage ${reviewStage} in the initiative ${title ?? slug} before it runs.`,
              },
              {
                id: "approve",
                label: `Approve Stage ${reviewStage}`,
                type: "message",
                message: `Stage ${reviewStage} in the initiative ${title ?? slug} is approved. Go ahead.`,
              },
            ] as const);
      const updatedAt = yield* stamp(slug, { kind: CARD_KIND, actions, data });
      return { kind: CARD_KIND, updatedAt, actions, data } as const;
    },
  );

  return {
    id: "dispatch-initiative",
    recognize,
    resolve,
    changes: watcher.changes,
  } satisfies PluginCardSource;
});
