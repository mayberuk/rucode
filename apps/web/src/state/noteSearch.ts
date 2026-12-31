import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  nextShownOrder,
  THREAD_SEARCH_SETTLE_MS,
  visibleThreadSearch,
  type ShownOrder,
} from "@t3tools/client-runtime/state/thread-search";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { NoteMatch } from "@t3tools/contracts/note";
import { normalizeThreadSearchQuery } from "@t3tools/shared/String";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useEffect, useState } from "react";

import { useEnvironments } from "./environments";
import { noteEnvironment } from "./notes";
import { useDebouncedValue } from "./queries";

const DEBOUNCE_MS = 120;
const MULTI_ENV_DEBOUNCE_MS = 180;
/** As many as one server returns, so more servers do not make a longer list. */
const MATCH_LIMIT = 20;

interface EnvironmentNoteMatch extends NoteMatch {
  readonly environmentId: EnvironmentId;
  /** Unique across servers, unlike the note's key. */
  readonly id: string;
}

interface NoteSearchResult {
  readonly matches: ReadonlyArray<EnvironmentNoteMatch>;
  readonly isLoading: boolean;
  readonly failed: boolean;
}

const resultsAtom = Atom.family((target: string) =>
  Atom.make((get): NoteSearchResult => {
    const [environmentIds, query] = JSON.parse(target) as [ReadonlyArray<EnvironmentId>, string];
    const matches: EnvironmentNoteMatch[] = [];
    let isLoading = false;
    let failures = 0;
    for (const environmentId of environmentIds) {
      const result = get(noteEnvironment.search({ environmentId, input: { query } }));
      isLoading ||= result.waiting;
      if (AsyncResult.isFailure(result)) failures += 1;
      for (const match of AsyncResult.getOrElse(result, () => null)?.matches ?? []) {
        matches.push({ ...match, environmentId, id: `${environmentId}:${match.key}` });
      }
    }
    // The server's own order, applied again across servers.
    matches.sort(
      (left, right) =>
        right.quality - left.quality ||
        Number(right.snippet === null) - Number(left.snippet === null) ||
        Date.parse(right.created) - Date.parse(left.created),
    );
    return { matches, isLoading, failed: failures === environmentIds.length };
  }).pipe(Atom.withLabel(`web:note-search:${target}`)),
);

const NO_RESULT: NoteSearchResult = { matches: [], isLoading: false, failed: false };
const noResultAtom = Atom.make(NO_RESULT).pipe(Atom.withLabel("web:note-search:empty"));

/**
 * Note matches from every connected server. They re-rank until the servers settle or
 * `hasInteracted`; after that, rows on screen keep their places.
 */
export function useNoteSearch(query: string, hasInteracted: boolean) {
  const registry = useContext(RegistryContext);
  const { environments } = useEnvironments();
  const environmentIds = environments
    .filter(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.issues === true,
    )
    .map((environment) => environment.environmentId);
  const normalizedQuery = normalizeThreadSearchQuery(query);
  const debouncedQuery = useDebouncedValue(
    normalizedQuery,
    environmentIds.length > 1 ? MULTI_ENV_DEBOUNCE_MS : DEBOUNCE_MS,
  );
  const canSearch = environmentIds.length > 0 && normalizedQuery.length >= 2;
  const settledQuery = canSearch && normalizedQuery === debouncedQuery ? debouncedQuery : null;
  const result = useAtomValue(
    settledQuery === null
      ? noResultAtom
      : resultsAtom(JSON.stringify([environmentIds, settledQuery])),
  );
  // One server's notes show without waiting for a slower one.
  const ready =
    settledQuery !== null && (!result.isLoading || result.matches.length > 0)
      ? { query: settledQuery, result }
      : null;
  const [previous, setPrevious] = useState<typeof ready>(null);
  if (ready !== null && previous?.result !== ready.result) setPrevious(ready);
  // Thread search's rule for which older answer may stand in while the next one loads.
  const previousApplies =
    canSearch &&
    previous !== null &&
    visibleThreadSearch(normalizedQuery, null, { query: previous.query, matches: [] }).query !== "";
  const shown = ready ?? (previousApplies ? previous : null);

  const matches = shown?.result.matches ?? NO_RESULT.matches;
  const shownQuery = shown?.query ?? "";
  const [settledQueryShown, setSettledQueryShown] = useState<string | null>(null);
  if (settledQueryShown !== null && settledQueryShown !== shownQuery) setSettledQueryShown(null);
  // One macrotask after loading ends, so the last server's answer still ranks freely.
  const settleDelayMs =
    shownQuery === "" || shownQuery !== settledQuery || settledQueryShown === shownQuery
      ? null
      : result.isLoading
        ? THREAD_SEARCH_SETTLE_MS
        : 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- locks multi-server result order after the final answer renders or the settle window expires
  useEffect(() => {
    if (settleDelayMs === null) return;
    const timer = window.setTimeout(() => setSettledQueryShown(shownQuery), settleDelayMs);
    return () => window.clearTimeout(timer);
  }, [settleDelayMs, shownQuery]);
  const [shownOrder, setShownOrder] = useState<ShownOrder | null>(null);
  const order = nextShownOrder(
    shownOrder,
    shownQuery,
    matches.map((match) => match.id),
    MATCH_LIMIT,
    { locked: hasInteracted || settledQueryShown === shownQuery },
  );
  if (order !== shownOrder) setShownOrder(order);
  const matchById = new Map(matches.map((match) => [match.id, match]));

  return {
    matches: order.keys.slice(0, order.shown).flatMap((id) => matchById.get(id) ?? []),
    /** The words `matches` answers, which can lag the box. */
    query: shownQuery,
    failed: shown !== null && !shown.result.isLoading && shown.result.failed,
    isPending: canSearch && (settledQuery === null || result.isLoading),
    retry: () => {
      for (const environmentId of environmentIds) {
        registry.refresh(
          noteEnvironment.search({ environmentId, input: { query: normalizedQuery } }),
        );
      }
    },
  };
}
