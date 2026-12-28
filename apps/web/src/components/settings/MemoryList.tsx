import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useGT, useLocale } from "gt-react";
import { CircleAlertIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { commandOutcome } from "./CoordinatorProfileDialog";

const SHOWN = 3;

export interface Memory {
  readonly id: string;
  readonly text: string;
  readonly at: string;
  readonly note?: string | undefined;
}

type Send = () => Promise<AtomCommandResult<unknown, unknown>>;

export function MemoryList<M extends Memory>({
  items,
  disabled,
  onAdd,
  onForget,
  onRestore,
  onUnknown,
}: {
  readonly items: ReadonlyArray<M>;
  readonly disabled: boolean;
  readonly onAdd: (text: string) => ReturnType<Send>;
  readonly onForget: (item: M) => ReturnType<Send>;
  readonly onRestore: (item: M) => ReturnType<Send>;
  readonly onUnknown?: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [forgotten, setForgotten] = useState<
    ReadonlyArray<{ readonly item: M; readonly unknown: boolean }>
  >([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [today] = useState(() => new Date().toDateString());

  const run = async (send: Send) => {
    setBusy(true);
    setError(null);
    const outcome = commandOutcome(await send());
    setBusy(false);
    if (outcome.kind === "refused") setError(outcome.detail ?? gt`Not saved`);
    if (outcome.kind === "unknown") onUnknown?.();
    return outcome.kind;
  };
  const drop = (id: string) => setForgotten((list) => list.filter((entry) => entry.item.id !== id));

  const forget = async (item: M) => {
    drop(item.id);
    setForgotten((list) => [...list, { item, unknown: false }]);
    const kind = await run(() => onForget(item));
    if (kind === "refused") drop(item.id);
    // Only the next snapshot knows whether it went, so it stays offered for Undo only if absent.
    if (kind === "unknown") {
      setForgotten((list) =>
        list.map((entry) => (entry.item.id === item.id ? { item, unknown: true } : entry)),
      );
    }
  };
  const restore = async (item: M) => {
    if ((await run(() => onRestore(item))) !== "refused") drop(item.id);
  };
  const add = async (text: string) => {
    if ((await run(() => onAdd(text))) !== "refused") setDraft(null);
  };

  const present = new Set(items.map((item) => item.id));
  const gone = new Map(
    forgotten
      .filter((entry) => !entry.unknown || !present.has(entry.item.id))
      .map((entry) => [entry.item.id, entry.item]),
  );
  const rows = [...items.filter((item) => !gone.has(item.id)), ...gone.values()].toSorted((a, b) =>
    b.at.localeCompare(a.at),
  );
  const day = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });

  return (
    <div className="pt-1">
      {rows.length === 0 ? null : (
        <ul aria-label={gt`Remembered`} className="flex flex-col">
          {(all ? rows : rows.slice(0, SHOWN)).map((item) => {
            const removed = gone.has(item.id);
            const at = new Date(item.at);
            return (
              <li
                key={item.id}
                className="group/told flex min-h-8 flex-wrap items-center gap-x-3 @min-[32rem]/settings-row:flex-nowrap"
              >
                <span
                  className={cn(
                    "w-full min-w-0 text-sm wrap-anywhere @min-[32rem]/settings-row:w-auto",
                    removed ? "text-muted-foreground line-through" : "text-foreground/90",
                  )}
                >
                  {item.text}
                </span>
                {item.note === undefined ? null : (
                  <span className="max-w-full shrink-0 text-xs text-muted-foreground @min-[32rem]/settings-row:max-w-none">
                    {item.note}
                  </span>
                )}
                <span className="hidden flex-1 @min-[32rem]/settings-row:block" />
                {removed ? (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    className="ms-auto @min-[32rem]/settings-row:ms-0"
                    disabled={disabled || busy}
                    onClick={() => void restore(item)}
                  >
                    {gt`Undo`}
                  </Button>
                ) : (
                  <>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {at.toDateString() === today ? gt`Today` : day.format(at)}
                    </span>
                    <span className="ms-auto opacity-0 @min-[32rem]/settings-row:ms-0 group-hover/told:opacity-100 has-focus-visible:opacity-100 pointer-coarse:opacity-100">
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        disabled={disabled || busy}
                        onClick={() => void forget(item)}
                      >
                        <XIcon />
                        {gt`Forget`}
                      </Button>
                    </span>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {draft === null ? (
        <div className="-ms-2 flex gap-1 py-1">
          <Button size="xs" variant="ghost-muted" disabled={disabled} onClick={() => setDraft("")}>
            <PlusIcon />
            {gt`Add`}
          </Button>
          {rows.length > SHOWN ? (
            <Button size="xs" variant="ghost-muted" onClick={() => setAll(!all)}>
              {all ? gt`Show fewer` : gt`Show ${{ count: rows.length - SHOWN }} more`}
            </Button>
          ) : null}
        </div>
      ) : (
        <Input
          autoFocus
          aria-label={gt`Something to remember`}
          placeholder={gt`Something to remember`}
          maxLength={500}
          className="my-1"
          disabled={disabled || busy}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => {
            if (draft.trim() === "") setDraft(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setDraft(null);
            if (event.key !== "Enter" || event.nativeEvent.isComposing || busy) return;
            const text = draft.trim();
            if (text !== "") void add(text);
          }}
        />
      )}
      {error === null ? null : (
        <p
          role="alert"
          className="flex items-center gap-1.5 pb-1 text-xs text-destructive-foreground"
        >
          <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 wrap-anywhere">{error}</span>
        </p>
      )}
    </div>
  );
}
