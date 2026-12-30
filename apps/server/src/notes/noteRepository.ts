import type { NoteFilledRepository } from "@t3tools/contracts";

const plain = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();

const shortName = (repository: string) => repository.slice(repository.lastIndexOf("/") + 1);

const named = (text: string, repository: string) => {
  // Not `RegExp.escape`, which Node 22 lacks.
  const name = plain(shortName(repository)).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${name}(?![\\p{L}\\p{N}_-])`, "u").test(text);
};

/**
 * The repository a write-up claims the words point to, or null when the claim does not hold: the
 * name must be a known one, the quote must be in the words, and they must not name another one.
 * A wrong repository is worse than none, so any doubt is null.
 */
export function repositoryFromWords(
  said: string,
  claim: NoteFilledRepository | null,
  known: ReadonlyArray<string>,
): NoteFilledRepository | null {
  if (claim === null || !known.includes(claim.name)) return null;
  const words = plain(said);
  const quote = plain(claim.quote);
  // A stored quote holds 600 characters, and a longer one would lose the whole write-up.
  if (quote.length < 3 || claim.quote.length > 600 || !words.includes(quote)) return null;
  return known.some((other) => other !== claim.name && named(words, other)) ? null : claim;
}
