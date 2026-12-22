export type RestingBlockId = "account" | "mode";

/**
 * Which resting blocks show, which of them overflow, where the permissions chip shows, and which
 * control answers the composer.mode shortcut. The account block comes first, so the mode block
 * overflows before it. The model picker's footer always holds Permissions, so the chip only shows
 * while the mode differs from the default. The rule: composer.mode has one target.
 */
export function resolveComposerControlsOwnership(input: {
  /** Permissions hide while the mode is the default, or while the new-thread strip names it. */
  readonly matchesDefault: boolean;
  readonly collapsed: boolean;
  /** The thread or draft runs on a registered account, so its chip shows. */
  readonly hasAccountBlock: boolean;
  /** How many trailing blocks the width measurement moved into the overflow menu. */
  readonly measuredHiddenBlockCount: number;
}) {
  const accessDisplay = input.matchesDefault
    ? ("hidden" as const)
    : input.collapsed
      ? ("icon" as const)
      : ("label" as const);
  const showModeBlock = accessDisplay !== "hidden";
  const blockIds: ReadonlyArray<RestingBlockId> = [
    ...(input.hasAccountBlock ? (["account"] as const) : []),
    ...(showModeBlock ? (["mode"] as const) : []),
  ];
  const hiddenCount = Math.min(Math.max(0, input.measuredHiddenBlockCount), blockIds.length);
  const hiddenBlockIds = blockIds.slice(blockIds.length - hiddenCount);
  const overflowShowsPermissions = hiddenBlockIds.includes("mode");
  return {
    accessDisplay,
    showModeBlock,
    blockIds,
    hiddenBlockCount: hiddenBlockIds.length,
    hiddenBlockIds,
    overflowShowsPermissions,
    overflowShowsAccount: hiddenBlockIds.includes("account"),
    /** Without a visible chip or an overflow menu holding it, the model picker answers composer.mode. */
    pickerOwnsModeShortcut: !overflowShowsPermissions && accessDisplay === "hidden",
  };
}
