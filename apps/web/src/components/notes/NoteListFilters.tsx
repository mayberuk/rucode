import { THREAD_SEARCH_QUERY_MAX_LENGTH } from "@t3tools/contracts/threadSearch";
import { useGT } from "gt-react";
import { ChevronDownIcon, ListFilterIcon, SearchIcon, XIcon } from "lucide-react";
import { useRef } from "react";

import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "~/components/ui/menu";

export function NoteListFilters(props: {
  query: string;
  onQuery: (query: string) => void;
  repository: string | undefined;
  repositories: ReadonlyArray<string>;
  labels: ReadonlyMap<string, string>;
  showRepository: boolean;
  onRepository: (repository: string | undefined) => void;
}) {
  const gt = useGT();
  const input = useRef<HTMLInputElement>(null);
  const { repository, labels } = props;
  const label = (name: string) => labels.get(name) ?? name;
  const choices = [...new Set([...props.repositories, ...(repository ? [repository] : [])])].sort(
    (a, b) => label(a).localeCompare(label(b)),
  );
  const current = repository === undefined ? gt`All repositories` : label(repository);
  const clear = () => {
    props.onQuery("");
    input.current?.focus();
  };
  return (
    <>
      <div className="min-w-0 flex-1">
        <InputGroup>
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            ref={input}
            data-notes-search
            aria-label={gt`Search all notes`}
            placeholder={gt`Search all notes`}
            maxLength={THREAD_SEARCH_QUERY_MAX_LENGTH}
            value={props.query}
            onChange={(event) => props.onQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && props.query) {
                event.stopPropagation();
                clear();
              }
            }}
          />
          {props.query && (
            <InputGroupAddon align="inline-end">
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Clear search`}
                onClick={clear}
              >
                <XIcon />
              </Button>
            </InputGroupAddon>
          )}
        </InputGroup>
      </div>
      {props.showRepository && (
        <Menu>
          <MenuTrigger
            aria-label={current}
            render={
              <Button size="sm" variant={repository === undefined ? "ghost-muted" : "secondary"} />
            }
          >
            <span className="hidden max-w-36 truncate sm:inline" dir="auto">
              {current}
            </span>
            <span className="max-sm:hidden">
              <ChevronDownIcon aria-hidden />
            </span>
            <span className="sm:hidden">
              <ListFilterIcon aria-hidden />
            </span>
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuRadioGroup
              value={repository ?? ""}
              onValueChange={(value) => props.onRepository(String(value) || undefined)}
            >
              <MenuRadioItem closeOnClick value="">{gt`All repositories`}</MenuRadioItem>
              {choices.map((name) => (
                <MenuRadioItem key={name} closeOnClick value={name}>
                  <bdi className="truncate">{label(name)}</bdi>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      )}
    </>
  );
}
