import type { Note } from "@t3tools/contracts/note";

const DEFAULT_LIMIT = 20;
/** Far past where a note names its subject; scoring every word of thousands of logs would stall the server. */
const MAX_SCORED_CHARS = 4_000;

const wordsOf = (text: string): ReadonlySet<string> =>
  new Set(
    text
      .slice(0, MAX_SCORED_CHARS)
      .toLowerCase()
      .match(/\p{L}{4,}/gu),
  );

/** The notes sharing the most words of four letters or more with `said`, newest first when equal. */
export function likelyRepeats<N extends Pick<Note, "title" | "said" | "created">>(
  said: string,
  notes: ReadonlyArray<N>,
  limit = DEFAULT_LIMIT,
): ReadonlyArray<N> {
  const wanted = wordsOf(said);
  if (wanted.size === 0) return [];
  return notes
    .flatMap((note) => {
      const words = wordsOf(`${note.title}\n${note.said}`);
      let shared = 0;
      for (const word of wanted) if (words.has(word)) shared += 1;
      return shared === 0 ? [] : [{ note, shared, at: Date.parse(note.created) }];
    })
    .toSorted((a, b) => b.shared - a.shared || b.at - a.at)
    .slice(0, limit)
    .map(({ note }) => note);
}
