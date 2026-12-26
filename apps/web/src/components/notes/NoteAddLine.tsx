import { useAtom, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { ArrowUpIcon } from "lucide-react";

import { NOTE_BODY_MAX } from "~/components/issue/noteCapture.logic";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { noteEnvironment } from "~/state/notes";

import { noteDraftAtom } from "./useNotes";

const deniedAtom = Atom.make(false);

export function NoteAddLine(props: {
  /** Null while no connected environment takes notes, which keeps the words in the line. */
  environmentId: EnvironmentId | null;
  onSave: (said: string) => void;
}) {
  const { environmentId } = props;
  const gt = useGT();
  const [draft, setDraft] = useAtom(noteDraftAtom);
  const canWrite = useAtomValue(
    environmentId === null ? deniedAtom : noteEnvironment.add.permissionAtom(environmentId),
  );
  const canSave = canWrite && draft.text.trim() !== "";
  return (
    <div className="flex flex-col gap-2">
      {draft.error === null ? null : (
        <Alert variant="error" size="compact">
          <AlertDescription>{draft.error}</AlertDescription>
        </Alert>
      )}
      <form
        className="flex items-center gap-2 rounded-2xl border border-input bg-card py-1.5 ps-1 pe-1.5 text-base text-foreground focus-within:border-ring sm:text-sm"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSave) props.onSave(draft.text);
        }}
      >
        <Input
          unstyled
          size="lg"
          className="min-w-0 flex-1"
          aria-label={gt`Add a note`}
          placeholder={gt`Drop a line`}
          autoComplete="off"
          enterKeyHint="done"
          maxLength={NOTE_BODY_MAX}
          value={draft.text}
          onChange={(event) => setDraft({ text: event.currentTarget.value, error: null })}
        />
        <Button type="submit" size="icon-sm-pill" aria-label={gt`Add note`} disabled={!canSave}>
          <ArrowUpIcon />
        </Button>
      </form>
    </div>
  );
}
