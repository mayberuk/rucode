import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { NoteTab } from "@t3tools/shared/noteList";
import { part, plural, useGT } from "gt-react";
import { useState } from "react";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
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
  const { permissions, run } = useBulkNotes(notes);
  const projects = useProjects();
  const { defaultProjectRef, handleNewThread } = useHandleNewThread();
  const [opening, setOpening] = useState(false);
  const disabled = count === 0 || props.pending || opening;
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
      <Button
        size="sm"
        variant="secondary"
        disabled={disabled || !permissions.status}
        onClick={() => change(tab === "closed" ? "reopen" : "close")}
      >
        {status}
      </Button>
      {tab !== "closed" && (
        <Button
          size="sm"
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
      <Button size="sm" disabled={disabled} onClick={() => void start()}>{gt`Start a chat`}</Button>
    </div>
  );
}
