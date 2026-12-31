import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { NoteSource } from "@t3tools/contracts/note";

import { buildThreadRouteParams } from "../../threadRoutes";
import { openThreadFindOnQuery } from "../chat/threadFindStore";

const PHRASE_MAX_LENGTH = 60;

function sourcePhrase(said: string): string {
  const line = said.trim().split("\n", 1)[0]!.trim();
  if (line.length <= PHRASE_MAX_LENGTH) return line;
  // One character past the limit shows whether the last word ends exactly on it.
  const cut = line.slice(0, PHRASE_MAX_LENGTH + 1).search(/\s+\S*$/);
  if (cut > 0) return line.slice(0, cut);
  // A lone high surrogate would be half an emoji, which matches nothing.
  return line.slice(0, PHRASE_MAX_LENGTH).replace(/[\uD800-\uDBFF]$/, "");
}

/** Opens the thread the words came from, with find on them at the linked message. */
export async function openNoteSource(
  environmentId: EnvironmentId,
  source: NoteSource,
  said: string,
  navigate: (options: {
    to: "/$environmentId/$threadId";
    params: ReturnType<typeof buildThreadRouteParams>;
  }) => Promise<void>,
): Promise<void> {
  const ref = scopeThreadRef(environmentId, source.threadId);
  await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  const query = sourcePhrase(said);
  if (source.messageId === null || query === "") return;
  openThreadFindOnQuery(scopedThreadKey(ref), {
    query,
    start: { entryId: source.messageId, occurrence: 0 },
  });
}
