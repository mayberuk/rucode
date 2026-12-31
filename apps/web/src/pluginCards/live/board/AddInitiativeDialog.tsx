import { useAtomValue } from "@effect/atom-react";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import type { CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { CommandPaletteContent } from "~/components/CommandPaletteContent";
import { CommandPaletteResults } from "~/components/CommandPaletteResults";
import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { CommandDialog, CommandDialogPopup } from "~/components/ui/command";
import { pluginCardsAtoms } from "~/rpc/pluginCards";
import { primaryServerKeybindingsAtom } from "~/state/server";

import type { BoardLaneCard } from "./boardList.logic";

const addableEnvironmentsAtom = Atom.family((key: string) => {
  const environmentIds: ReadonlyArray<EnvironmentId> = JSON.parse(key);
  return Atom.make(
    (get): ReadonlySet<EnvironmentId> =>
      new Set(
        environmentIds.filter(
          (environmentId) =>
            get(pluginCardsAtoms.moveBoardInitiative.permissionAtom(environmentId)) === true,
        ),
      ),
  );
});

function matchesQuery(card: BoardLaneCard, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return (
    needle === "" ||
    [card.title, card.slug, card.environmentLabel].some((text) =>
      text.toLowerCase().includes(needle),
    )
  );
}

export function AddInitiativeDialog({
  open,
  onOpenChange,
  initiatives,
  writableEnvironmentIds,
  machines,
  nowMs,
  onAdd,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Open initiatives that are not on the board, newest activity first. */
  readonly initiatives: ReadonlyArray<BoardLaneCard>;
  /** Connected environments whose placements can be written. */
  readonly writableEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly machines: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly nowMs: number;
  readonly onAdd: (card: BoardLaneCard) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [query, setQuery] = useState("");
  const [highlightedItemValue, setHighlightedItemValue] = useState<string | null>(null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const addable = useAtomValue(addableEnvironmentsAtom(JSON.stringify(writableEnvironmentIds)));

  const items: CommandPaletteActionItem[] = initiatives
    .filter((card) => matchesQuery(card, query))
    .map((card) => ({
      kind: "action",
      value: `add-initiative:${card.environmentId}:${card.slug}`,
      searchTerms: [card.title, card.slug, card.environmentLabel],
      title: card.title,
      description:
        card.total === 0
          ? gt`${{ machine: card.environmentLabel }} · No parts yet`
          : gt`${{ machine: card.environmentLabel }} · ${{ merged: card.merged }} of ${{ total: card.total }} merged`,
      ...(card.activityAt === null
        ? {}
        : {
            timestamp: formatRelativeTimeLabel(
              new Date(card.activityAt).toISOString(),
              messages,
              nowMs,
            ),
          }),
      icon: (
        <EnvironmentMachineIcon
          kind={machines.get(card.environmentId) ?? "server"}
          aria-hidden
          className="size-4 text-muted-foreground"
        />
      ),
      disabled: !addable.has(card.environmentId),
      run: async () => onAdd(card),
    }));

  const close = () => {
    onOpenChange(false);
    setQuery("");
    setHighlightedItemValue(null);
  };

  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        if (next) onOpenChange(true);
        else close();
      }}
    >
      {open ? (
        <CommandDialogPopup
          aria-label={gt`Add initiative`}
          className="overflow-hidden"
          onBackdropPointerDown={close}
        >
          <CommandPaletteContent
            aria-label={gt`Add initiative`}
            autoHighlight="always"
            escapeLabel={gt`Close`}
            footerActionLabel={gt`Add to Next`}
            inputProps={{ placeholder: gt`Add an open initiative to the board…` }}
            mode="none"
            onItemHighlighted={(value) => {
              setHighlightedItemValue(typeof value === "string" ? value : null);
            }}
            onValueChange={(value) => {
              setHighlightedItemValue(null);
              setQuery(value);
            }}
            value={query}
          >
            <CommandPaletteResults
              groups={
                items.length > 0
                  ? [
                      {
                        value: "off-board-initiatives",
                        label: gt`Open, not on the board`,
                        items,
                      },
                    ]
                  : []
              }
              highlightedItemValue={highlightedItemValue}
              isActionsOnly={false}
              keybindings={keybindings}
              onExecuteItem={(item) => {
                if (item.kind !== "action") return;
                close();
                void item.run();
              }}
              emptyStateMessage={
                query.trim() === ""
                  ? gt`Every open initiative is already on the board.`
                  : gt`No open initiative matches.`
              }
            />
          </CommandPaletteContent>
        </CommandDialogPopup>
      ) : null}
    </CommandDialog>
  );
}
