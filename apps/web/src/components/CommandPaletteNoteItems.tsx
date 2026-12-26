import { findSearchTokenRanges, splitSearchText } from "@t3tools/shared/paletteSearch";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { StickyNoteIcon } from "lucide-react";

import { useNoteSearch } from "../state/noteSearch";
import { markdownProseDirection } from "../textDirection";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import { noteLinkOptions } from "./notes/notesSearch.logic";
import { NoteStatusMark, useNoteStatusLabel } from "./notes/NoteStatusMark";

/** The text around the match, styled as a thread row's message excerpt. */
function NoteSnippet({ snippet, query }: { snippet: string; query: string }) {
  return (
    <span className="flex min-w-0 text-xs text-muted-foreground/85">
      <bdi className="min-w-0 truncate" dir={markdownProseDirection(snippet)}>
        {splitSearchText(snippet, findSearchTokenRanges(snippet, query)).map((part) =>
          part.highlighted ? (
            <mark className="bg-transparent font-semibold text-foreground" key={part.start}>
              {part.text}
            </mark>
          ) : (
            part.text
          ),
        )}
      </bdi>
    </span>
  );
}

/** The notes matching `query` as palette rows, or one row to ask again when no server answered. */
export function useCommandPaletteNoteItems(
  query: string,
  hasInteractedWithResults: boolean,
): {
  noteItems: ReadonlyArray<CommandPaletteActionItem>;
  isPending: boolean;
} {
  const search = useNoteSearch(query, hasInteractedWithResults);
  const navigate = useNavigate();
  const statusLabel = useNoteStatusLabel();
  const gt = useGT();
  const icon = <StickyNoteIcon className={ITEM_ICON_CLASS} />;

  if (search.failed && search.matches.length === 0) {
    const retry: CommandPaletteActionItem = {
      kind: "action",
      value: "note-search:retry",
      searchTerms: [],
      title: gt`Try again`,
      icon,
      keepOpen: true,
      run: async () => search.retry(),
    };
    return { noteItems: [retry], isPending: search.isPending };
  }

  const noteItems = search.matches.map((match): CommandPaletteActionItem => ({
    kind: "action",
    value: `note:${match.id}`,
    searchTerms: [],
    title: match.title,
    ...(match.snippet === null
      ? {}
      : {
          description: <NoteSnippet snippet={match.snippet} query={search.query} />,
          descriptionBelow: true,
        }),
    titleTrailingContent: (
      <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground/70">
        <NoteStatusMark status={match.status} />
        {statusLabel(match)}
      </span>
    ),
    icon,
    run: async () => {
      await navigate(
        noteLinkOptions({
          environmentId: match.environmentId,
          projectId: undefined,
          key: match.key,
        }),
      );
    },
  }));
  return { noteItems, isPending: search.isPending };
}
