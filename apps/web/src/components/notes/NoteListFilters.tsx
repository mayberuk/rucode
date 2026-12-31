import type { NoteAuthorFilter, NotesListResult } from "@t3tools/contracts/note";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "~/components/ui/menu";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";

export function NoteListFilters(props: {
  by: NoteAuthorFilter;
  repository: string | undefined;
  repositories: ReadonlyArray<string>;
  labels: ReadonlyMap<string, string>;
  counts: NotesListResult["counts"];
  onBy: (by: NoteAuthorFilter) => void;
  onRepository: (repository: string | undefined) => void;
}) {
  const gt = useGT();
  const { by, repository, labels, counts } = props;
  const label = (name: string) => labels.get(name) ?? name;
  const choices = [...props.repositories].sort((a, b) => label(a).localeCompare(label(b)));
  const count = (value: number | undefined) =>
    value === undefined ? null : (
      <span className="font-normal text-muted-foreground tabular-nums">{value}</span>
    );
  return (
    <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-1 pb-2 @2xl/note-filters:ms-auto @2xl/note-filters:h-9 @2xl/note-filters:w-auto @2xl/note-filters:flex-nowrap @2xl/note-filters:pb-0">
      {choices.length === 0 && repository === undefined ? null : (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="sm"
                variant="ghost-muted"
                className="-ms-2.5 min-w-0 max-w-full @2xl/note-filters:ms-0 @2xl/note-filters:max-w-44"
              />
            }
          >
            <span className="truncate">
              {repository === undefined ? gt`All repositories` : label(repository)}
            </span>
            <ChevronDownIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuRadioGroup
              value={repository ?? ""}
              onValueChange={(value) => props.onRepository(String(value) || undefined)}
            >
              <MenuRadioItem closeOnClick value="">{gt`All repositories`}</MenuRadioItem>
              {choices.map((name) => (
                <MenuRadioItem key={name} closeOnClick value={name}>
                  {label(name)}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      )}
      <ToggleGroup
        className="ms-auto"
        aria-label={gt`Written by`}
        value={[by]}
        onValueChange={(value) => {
          // Pressing the pressed one would leave none, and the list always shows someone's.
          const [next] = value as ReadonlyArray<NoteAuthorFilter>;
          if (next !== undefined) props.onBy(next);
        }}
      >
        <ToggleGroupItem value="yours">
          {gt({ context: "notes written by the person" })`Yours`} {count(counts?.yours)}
        </ToggleGroupItem>
        <ToggleGroupItem value="agents">
          {gt({ context: "notes written by agents" })`Agents`} {count(counts?.agents)}
        </ToggleGroupItem>
        <ToggleGroupItem value="all">
          {gt({ context: "notes written by anyone" })`All`}
        </ToggleGroupItem>
      </ToggleGroup>
    </div>
  );
}
