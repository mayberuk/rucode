import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { NoteTab } from "@t3tools/shared/noteList";
import { noteLinksClipboard } from "@t3tools/shared/noteLinks";
import { part, plural, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { showAnchoredCopyErrorToast } from "~/components/ui/anchoredCopyToast";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useStableCallback } from "~/hooks/useStableCallback";
import { registerCommands } from "~/shortcuts/dispatcher";
import { useProjects } from "~/state/entities";
import { toastManager } from "~/components/ui/toast";
import { startChatWithNotes } from "./startChatWithNotes";
import { Button } from "~/components/ui/button";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { type ListedNote, type BulkAction, useBulkNotes } from "./useNotes";

export function SelectedCount({ count }: { count: number }) {
  const gt = useGT();
  return <span role="status">{gt`${{ count }} selected`}</span>;
}

export function NoteSelectionBar(props: {
  tab: NoteTab;
  notes: ReadonlyArray<ListedNote>;
  connected: ReadonlyArray<EnvironmentId>;
  pending: boolean;
  onChange: (failed: Promise<string[]>) => void;
}) {
  const gt = useGT();
  const { tab, notes } = props;
  const count = notes.length;
  const small = useMediaQuery("max-sm");
  // A size down on a phone, so four buttons still share one row.
  const size = small ? "xs" : "sm";
  const { permissions, run } = useBulkNotes(notes);
  const projects = useProjects();
  const { defaultProjectRef, handleNewThread } = useHandleNewThread();
  const [opening, setOpening] = useState(false);
  const disabled = count === 0 || props.pending || opening;
  const m = useMessages();
  const copyButton = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error) => showAnchoredCopyErrorToast(copyButton, error, m),
  });
  const copy = useStableCallback(() => {
    if (disabled) return;
    const { text, html } = noteLinksClipboard(
      notes.map(({ environmentId, row }) => ({ environmentId, key: row.key, title: row.title })),
    );
    copyToClipboard(text, undefined, { "text/html": html });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a window keydown listener for copying the selection
  useEffect(
    () =>
      registerCommands(
        {},
        {
          observe: (event, consumed) => {
            if (consumed || event.repeat || event.shiftKey || event.altKey) return;
            if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "c") return;
            // Selected text, and a field being typed in, keep the browser's own copy.
            if (window.getSelection()?.toString()) return;
            if (document.activeElement?.matches("textarea, input:not([type=checkbox])")) return;
            event.preventDefault();
            copy();
          },
        },
      ),
    [copy],
  );
  const start = async () => {
    if (disabled) return;
    setOpening(true);
    const result = await startChatWithNotes(
      notes,
      projects,
      defaultProjectRef,
      handleNewThread,
      props.connected,
    ).catch(() => ({ status: "failed" }) as const);
    setOpening(false);
    if (result.status !== "opened") {
      toastManager.add({
        type: "error",
        title:
          result.status === "unavailable"
            ? gt`Add a project on the machine with your notes to start a chat.`
            : gt`Could not start a thread`,
      });
    } else if (result.skipped > 0) {
      const count = result.skipped;
      toastManager.add({
        type: "warning",
        title: gt`${plural({ count }, { one: part`Left out ${{ count }} note because its machine has no project.`, other: part`Left out ${{ count }} notes because their machines have no project.` })}`,
      });
    }
  };
  const change = (action: BulkAction) => {
    if (!disabled) props.onChange(run(action));
  };
  const status =
    tab === "closed"
      ? small
        ? gt`Reopen ${{ count }}`
        : gt`${plural({ count }, { one: part`Reopen ${{ count }} note`, other: part`Reopen ${{ count }} notes` })}`
      : small
        ? gt`Close ${{ count }}`
        : gt`${plural({ count }, { one: part`Close ${{ count }} note`, other: part`Close ${{ count }} notes` })}`;
  return (
    <div className="flex min-h-13 flex-wrap items-center justify-end gap-2 rounded-2xl border border-input bg-card p-1.5 ps-4 text-sm sm:min-h-12">
      {!small && (
        <div className="me-auto">
          <SelectedCount count={count} />
        </div>
      )}
      <span role="status" className="sr-only">
        {isCopied
          ? gt`${plural({ count }, { one: part`Copied ${{ count }} note`, other: part`Copied ${{ count }} notes` })}`
          : ""}
      </span>
      <Button
        ref={copyButton}
        size={small ? "icon-xs" : "sm"}
        variant="secondary"
        aria-label={small ? (isCopied ? gt`Copied` : gt`Copy`) : undefined}
        aria-keyshortcuts="Control+C Meta+C"
        disabled={disabled}
        onClick={copy}
      >
        {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
        {small ? null : isCopied ? gt`Copied` : gt`Copy`}
      </Button>
      <Button
        size={size}
        variant="secondary"
        disabled={disabled || !permissions.status}
        onClick={() => change(tab === "closed" ? "reopen" : "close")}
      >
        {status}
      </Button>
      {tab !== "closed" && (
        <Button
          size={size}
          variant="secondary"
          disabled={disabled || !permissions.move}
          onClick={() => change(tab === "someday" ? "open" : "someday")}
        >
          {tab === "someday"
            ? small
              ? gt`To Open`
              : gt`Move to Open`
            : small
              ? gt`To Someday`
              : gt`Move to Someday`}
        </Button>
      )}
      <Button
        size={size}
        disabled={disabled}
        onClick={() => void start()}
      >{gt`Start a chat`}</Button>
    </div>
  );
}
