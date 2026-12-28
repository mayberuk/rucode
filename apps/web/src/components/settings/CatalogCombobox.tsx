import { foldSearchText } from "@t3tools/shared/path";
import type { ReactNode } from "react";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  useComboboxFilter,
} from "../ui/combobox";

/** `detail` tells apart entries that share a name. */
type CatalogEntry = { readonly id: string; readonly name: string; readonly detail?: string };

/** Searchable pick from a provider catalog, such as its models or voices, by name or id. */
export function CatalogCombobox<Entry extends CatalogEntry>({
  items,
  value,
  onChange,
  disabled = false,
  id,
  label,
  placeholder,
  empty,
  showIds = true,
  touchRows = false,
  fitInput = false,
}: {
  items: ReadonlyArray<Entry>;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  id?: string;
  label: string;
  placeholder: string;
  empty: ReactNode;
  /** Shows each entry's id under its name, for ids people search by, such as model slugs. */
  showIds?: boolean;
  /** Makes each choice a full touch target on a touch screen. */
  touchRows?: boolean;
  /** Keeps the list no wider than the box, however long its names are. */
  fitInput?: boolean;
}) {
  const { contains } = useComboboxFilter();
  // Base UI resets a typed query whenever `value` changes identity, so it gets primitive ids.
  const names = new Map(items.map((entry) => [entry.id, entry.name]));
  const nameOf = (entryId: string) => names.get(entryId) ?? entryId;
  const details = new Map(items.map((entry) => [entry.id, entry.detail]));
  return (
    <Combobox
      items={[...names.keys()]}
      itemToStringLabel={nameOf}
      filter={(entryId: string, query) => {
        // The matcher compares in the system language, where Turkish keeps I and i apart.
        const needle = foldSearchText(query);
        return (
          contains(foldSearchText(nameOf(entryId)), needle) ||
          contains(foldSearchText(entryId), needle)
        );
      }}
      value={names.has(value) ? value : null}
      onValueChange={(entryId) => onChange(entryId ?? "")}
      autoHighlight
      disabled={disabled}
    >
      <ComboboxInput
        id={id}
        aria-label={label}
        placeholder={placeholder}
        size="sm"
        // Typing replaces the picked name instead of adding to it.
        onFocus={(event) => event.target.select()}
      />
      <ComboboxPopup className={fitInput ? "max-w-(--anchor-width)" : undefined}>
        <ComboboxEmpty>{empty}</ComboboxEmpty>
        <ComboboxList scrollAreaClassName="max-h-64">
          {(entryId: string) => (
            <ComboboxItem
              key={entryId}
              value={entryId}
              className={touchRows ? "pointer-coarse:min-h-11" : undefined}
            >
              <span className="flex min-w-0 flex-col">
                <span className="truncate">{nameOf(entryId)}</span>
                {details.get(entryId) && (
                  <span className="truncate text-xs text-muted-foreground">
                    {details.get(entryId)}
                  </span>
                )}
                {showIds && entryId && entryId !== nameOf(entryId) && (
                  <span className="truncate text-xs text-muted-foreground">{entryId}</span>
                )}
              </span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
