import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "~/rpc/atomRegistry";

import { InstructionDialog } from "./InstructionDialog";

export interface InstructionDialogTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly slug?: string;
}

const instructionDialogTargetAtom = Atom.make<InstructionDialogTarget | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("instruction:dialog-target"),
);

/** The thread menu and the command palette close as their command runs, so one host renders the dialog. */
export function openInstructionDialog(target: InstructionDialogTarget): void {
  appAtomRegistry.set(instructionDialogTargetAtom, target);
}

export function InstructionDialogHost() {
  const target = useAtomValue(instructionDialogTargetAtom);
  if (target === null) return null;
  return (
    <InstructionDialog
      key={`${target.environmentId}:${target.threadId}:${target.slug ?? ""}`}
      {...target}
      onClose={() => appAtomRegistry.set(instructionDialogTargetAtom, null)}
    />
  );
}
