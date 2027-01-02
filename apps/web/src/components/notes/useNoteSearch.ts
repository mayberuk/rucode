import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isAwaitingAnswer } from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useState } from "react";

import { noteEnvironment } from "~/state/notes";
import { listedNoteRow, type ListedNote } from "./useNotes";

interface SearchTarget {
  readonly query: string;
  readonly environments: ReadonlyArray<EnvironmentId>;
  readonly repository: string | undefined;
  readonly pages: number;
}

const searchAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const { query, repository, environments, pages } = JSON.parse(key) as SearchTarget;
    const matches: ListedNote[] = [];
    const requests: Atom.Atom<unknown>[] = [];
    let loading = false;
    let hasMore = false;
    let failed = false;
    for (const environmentId of environments) {
      const seen = new Set<string>();
      let offset: number | null = 0;
      for (let page = 0; page < pages && offset !== null; page += 1) {
        const atom = noteEnvironment.search({
          environmentId,
          input: { query, page: { offset, ...(repository === undefined ? {} : { repository }) } },
        });
        requests.push(atom);
        const result = get(atom);
        loading ||= isAwaitingAnswer(result);
        failed ||= result._tag === "Failure";
        const answer = Option.getOrUndefined(AsyncResult.value(result));
        if (answer === undefined) {
          hasMore ||= page > 0;
          break;
        }
        for (const match of answer.matches) {
          if (seen.has(match.key)) continue;
          seen.add(match.key);
          let row = match.row;
          if (row === undefined) {
            const detail = noteEnvironment.get({ environmentId, input: { key: match.key } });
            requests.push(detail);
            const result = get(detail);
            loading ||= isAwaitingAnswer(result);
            failed ||= result._tag === "Failure";
            const note = Option.getOrUndefined(AsyncResult.value(result));
            if (note === undefined || note.joined !== null) continue;
            row = listedNoteRow(note);
          }
          if (repository === undefined || repository === row.repository) {
            matches.push({ environmentId, row, snippet: match.snippet });
          }
        }
        offset = answer.nextOffset ?? null;
        hasMore ||= page === pages - 1 && offset !== null;
      }
    }

    return { matches, loading, failed, hasMore, requests };
  }).pipe(Atom.withLabel("notes:search-results")),
);

export function useNoteSearch(
  query: string,
  environments: ReadonlyArray<EnvironmentId>,
  repository: string | undefined,
) {
  const registry = useContext(RegistryContext);
  const key = JSON.stringify([query, repository]);
  const [loaded, setLoaded] = useState({ key, pages: 1 });
  const pages = loaded.key === key ? loaded.pages : 1;
  const result = useAtomValue(
    searchAtom(
      JSON.stringify({
        query,
        repository,
        pages,
        environments: query ? environments : [],
      } satisfies SearchTarget),
    ),
  );
  return {
    ...result,
    loadMore: () => setLoaded({ key, pages: pages + 1 }),
    refresh: () => {
      for (const atom of result.requests) registry.refresh(atom);
    },
  };
}
