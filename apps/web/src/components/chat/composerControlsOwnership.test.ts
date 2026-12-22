import { describe, expect, it } from "vite-plus/test";

import { resolveComposerControlsOwnership } from "./composerControlsOwnership";

const base = {
  matchesDefault: true,
  collapsed: false,
  hasAccountBlock: false,
  measuredHiddenBlockCount: 0,
};

describe("resolveComposerControlsOwnership", () => {
  it("shows a labelled chip that owns composer.mode when the mode differs", () => {
    const result = resolveComposerControlsOwnership({ ...base, matchesDefault: false });
    expect(result).toMatchObject({
      accessDisplay: "label",
      showModeBlock: true,
      pickerOwnsModeShortcut: false,
    });
  });

  it.each([
    {
      name: "the mode block alone overflows into the menu, which then owns composer.mode",
      input: { matchesDefault: false, measuredHiddenBlockCount: 1 },
      blockIds: ["mode"],
      hidden: ["mode"],
      permissions: true,
      account: false,
      picker: false,
    },
    {
      name: "the account block comes first, so the mode block overflows before it",
      input: { matchesDefault: false, hasAccountBlock: true, measuredHiddenBlockCount: 1 },
      blockIds: ["account", "mode"],
      hidden: ["mode"],
      permissions: true,
      account: false,
      picker: false,
    },
    {
      name: "both blocks overflow when two do not fit",
      input: { matchesDefault: false, hasAccountBlock: true, measuredHiddenBlockCount: 2 },
      blockIds: ["account", "mode"],
      hidden: ["account", "mode"],
      permissions: true,
      account: true,
      picker: false,
    },
    {
      name: "the account block overflows alone while permissions match the default",
      input: { hasAccountBlock: true, measuredHiddenBlockCount: 1 },
      blockIds: ["account"],
      hidden: ["account"],
      permissions: false,
      account: true,
      picker: true,
    },
    {
      name: "a measured count past the blocks present hides only those blocks",
      input: { hasAccountBlock: true, measuredHiddenBlockCount: 3 },
      blockIds: ["account"],
      hidden: ["account"],
      permissions: false,
      account: true,
      picker: true,
    },
    {
      name: "nothing overflows when no block is present",
      input: { measuredHiddenBlockCount: 2 },
      blockIds: [],
      hidden: [],
      permissions: false,
      account: false,
      picker: true,
    },
    {
      name: "everything stays when it all fits",
      input: { matchesDefault: false, hasAccountBlock: true },
      blockIds: ["account", "mode"],
      hidden: [],
      permissions: false,
      account: false,
      picker: false,
    },
  ])("$name", ({ input, blockIds, hidden, permissions, account, picker }) => {
    const result = resolveComposerControlsOwnership({ ...base, ...input });
    expect(result.blockIds).toEqual(blockIds);
    expect(result.hiddenBlockIds).toEqual(hidden);
    expect(result.hiddenBlockCount).toBe(hidden.length);
    expect(result.overflowShowsPermissions).toBe(permissions);
    expect(result.overflowShowsAccount).toBe(account);
    expect(result.pickerOwnsModeShortcut).toBe(picker);
  });
});
