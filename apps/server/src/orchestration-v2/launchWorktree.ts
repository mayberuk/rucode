import { CommandId } from "@t3tools/contracts";

const SUFFIX = ":made-worktree";

/** Binds a thread to a worktree its launch has just made, never to one that was already there. */
export const madeWorktreeCommandId = (launch: CommandId) => CommandId.make(`${launch}${SUFFIX}`);

export const isMadeWorktreeCommandId = (commandId: CommandId | null) =>
  commandId?.endsWith(SUFFIX) === true;
