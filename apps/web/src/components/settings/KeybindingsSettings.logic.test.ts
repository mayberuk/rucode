import { mSource } from "gt-react";
import { assert, describe, expect, it } from "vite-plus/test";
import { type ResolvedKeybindingsConfig } from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  mergeWithDefaultKeybindings,
  compileResolvedKeybindingsConfig,
  parseKeybindingShortcut,
} from "@t3tools/shared/keybindings";
import { resolveShortcutCommand } from "../../keybindings";
import type { MessageResolver } from "../../i18n/messages";

import {
  buildKeybindingRows,
  buildWhenVariableOptions,
  commandLabel,
  filterKeybindingRows,
  groupKeybindingRows,
  keybindingConflictLabels,
  keybindingFromKeyboardEvent,
  keybindingRowShortcutLabel,
  parseWhenExpressionDraft,
  shortcutToKeybindingInput,
  unknownWhenVariables,
  whenAstToExpression,
} from "./KeybindingsSettings.logic";

describe("KeybindingsSettings.logic", () => {
  it("finds a shortcut by the label its row shows", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "commandPalette.toggle", key: "mod+k" },
        { command: "chat.new", key: "mod+shift+o" },
      ]),
      "Linux x86_64",
    );
    expect(
      filterKeybindingRows(rows, "Ctrl+K", undefined, "Linux x86_64").map((row) => row.command),
    ).toEqual(["commandPalette.toggle"]);
    expect(
      filterKeybindingRows(rows, "ctrl+shift+o", undefined, "Linux x86_64").map(
        (row) => row.command,
      ),
    ).toEqual(["chat.new"]);
  });

  it("finds disabled and never-bound shortcuts by their Unassigned label", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "commandPalette.toggle", key: "mod+k", when: "false" },
        { command: "chat.new", key: "mod+shift+o" },
      ]),
      "Linux x86_64",
    );
    const unassigned = filterKeybindingRows(rows, "unassigned", undefined, "Linux x86_64");
    expect(unassigned.map((row) => row.command)).toContain("commandPalette.toggle");
    expect(unassigned.some((row) => row.binding === null)).toBe(true);
    expect(unassigned.map((row) => row.command)).not.toContain("chat.new");
  });

  it("finds shortcuts with no condition by their Always label", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "commandPalette.toggle", key: "mod+k" },
        { command: "chat.new", key: "mod+shift+o", when: "terminalFocus" },
      ]),
      "Linux x86_64",
    );
    const always = filterKeybindingRows(rows, "always", undefined, "Linux x86_64");
    expect(always.map((row) => row.command)).toContain("commandPalette.toggle");
    expect(always.map((row) => row.command)).not.toContain("chat.new");
    expect(always.some((row) => row.isUnassigned)).toBe(false);
  });

  it("finds an accented label from an unaccented or decomposed query", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([{ command: "chat.new", key: "mod+shift+o" }]),
      "Linux x86_64",
    );
    const french = ((message) =>
      mSource(message) === "Chat: New"
        ? "Créer une discussion"
        : mSource(message)) as MessageResolver;
    for (const query of ["creer", "Cre\u0301er"]) {
      expect(
        filterKeybindingRows(rows, query, french, "Linux x86_64").map((row) => row.command),
      ).toEqual(["chat.new"]);
    }
  });

  it("binds note capture to alt+n outside the terminal, and no other command to that key", () => {
    const rows = buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS).filter(
      (row) => row.key === "alt+n" || row.command === "notes.capture",
    );
    expect(rows.map(({ command, key, when }) => ({ command, key, when }))).toEqual([
      { command: "notes.capture", key: "alt+n", when: "!terminalFocus" },
    ]);
    expect(commandLabel("notes.capture")).toBe("Notes: Capture");
  });

  it.each([
    { name: "fresh config", rules: [] },
    { name: "existing config", rules: [{ key: "ctrl+g", command: "board.open" as const }] },
  ])("lists the default attach-note binding for a $name", ({ rules }) => {
    const bindings = mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(rules));
    const rows = buildKeybindingRows(bindings, "MacIntel").filter(
      (row) => row.key === "alt+shift+n" || row.command === "composer.attachNote",
    );
    expect(rows.map(({ command, key, when }) => ({ command, key, when }))).toEqual([
      { command: "composer.attachNote", key: "alt+shift+n", when: "!terminalFocus" },
    ]);
    expect(commandLabel("composer.attachNote")).toBe("Composer: Attach note");
  });

  it.each([
    { terminalFocus: false, expected: "composer.attachNote" },
    { terminalFocus: true, expected: null },
  ])(
    "dispatches Option+Shift+N with terminalFocus $terminalFocus",
    ({ terminalFocus, expected }) => {
      expect(
        resolveShortcutCommand(
          { key: "˜", code: "KeyN", altKey: true, shiftKey: true, metaKey: false, ctrlKey: false },
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform: "MacIntel", context: { terminalFocus } },
        ),
      ).toBe(expected);
    },
  );

  it("lists a customized attach-note shortcut in place of the default", () => {
    const bindings = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        { key: "alt+shift+j", command: "composer.attachNote", when: "!terminalFocus" },
      ]),
    );
    const rows = buildKeybindingRows(bindings).filter(
      (row) => row.key === "alt+shift+n" || row.command === "composer.attachNote",
    );
    expect(rows.map(({ command, key, when, source }) => ({ command, key, when, source }))).toEqual([
      {
        command: "composer.attachNote",
        key: "alt+shift+j",
        when: "!terminalFocus",
        source: "Custom",
      },
    ]);
  });

  it.each([
    { context: { terminalFocus: false }, expected: "notes.capture" },
    { context: {}, expected: "notes.capture" },
    { context: { terminalFocus: true }, expected: null },
  ])("dispatches Option+N with context $context to $expected", ({ context, expected }) => {
    expect(
      resolveShortcutCommand(
        {
          key: "Dead",
          code: "KeyN",
          altKey: true,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
        },
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context },
      ),
    ).toBe(expected);
  });

  it("lists Board: Open as a default row bound to mod+alt+g", () => {
    const row = buildKeybindingRows(
      mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig([])),
      "Linux x86_64",
    ).find((candidate) => candidate.command === "board.open");
    expect(commandLabel("board.open")).toBe("Board: Open");
    expect(row).toMatchObject({
      key: "mod+alt+g",
      when: "!terminalFocus",
      source: "Default",
      isUnassigned: false,
    });
  });

  it("labels Thread: Recap through the translation table, not the generated fallback", () => {
    expect(commandLabel("thread.recap")).toBe("Thread: Recap");
    expect(commandLabel("thread.recap", (() => "Fil : Récap") as MessageResolver)).toBe(
      "Fil : Récap",
    );
  });

  it("names the usage view commands after the Accounts · Cost · Tokens toggle", () => {
    expect(
      (["usage.limits", "usage.cost", "usage.tokens"] as const).map((command) =>
        commandLabel(command),
      ),
    ).toEqual(["Usage: Accounts", "Usage: Cost", "Usage: Tokens"]);
  });

  it("captures platform-specific mod shortcuts", () => {
    expect(
      keybindingFromKeyboardEvent(
        { key: "K", code: "KeyK", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        "MacIntel",
      ),
    ).toBe("mod+shift+k");
    expect(
      keybindingFromKeyboardEvent(
        { key: "K", code: "KeyK", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
        "Win32",
      ),
    ).toBe("mod+shift+k");
  });

  it("captures Insert like the other named keys", () => {
    expect(
      keybindingFromKeyboardEvent(
        {
          key: "Insert",
          code: "Insert",
          metaKey: false,
          ctrlKey: true,
          altKey: false,
          shiftKey: false,
        },
        "Linux x86_64",
        { layoutCharacter: true },
      ),
    ).toBe("mod+insert");
  });

  it("keeps recording after a modifier, a bare dead key or AltGr text input", () => {
    const released = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    const altGraph = { ...released, getModifierState: (key: string) => key === "AltGraph" };
    for (const { platform, ...pressed } of [
      { ...released, key: "Meta", code: "MetaLeft", metaKey: true, platform: "MacIntel" },
      { ...released, key: "Dead", code: "KeyE", platform: "MacIntel" },
      { ...altGraph, key: "Dead", code: "KeyE", ctrlKey: true, altKey: true, platform: "Win32" },
      { ...altGraph, key: "@", code: "KeyQ", ctrlKey: true, altKey: true, platform: "Win32" },
      { ...altGraph, key: "l", code: "KeyL", platform: "Linux" },
    ]) {
      expect(keybindingFromKeyboardEvent(pressed, platform)).toBeNull();
      expect(keybindingFromKeyboardEvent(pressed, platform, { layoutCharacter: true })).toBeNull();
    }
  });

  it.each([["@", "Digit2", "mod+shift+2"]])(
    "captures %s at %s by physical key",
    (key, code, expected) => {
      expect(
        keybindingFromKeyboardEvent(
          {
            key,
            code,
            metaKey: true,
            ctrlKey: false,
            altKey: false,
            shiftKey: true,
          },
          "MacIntel",
        ),
      ).toBe(expected);
    },
  );

  it("records layout punctuation while preserving physical Alt shortcuts; saved bindings still trigger", () => {
    for (const { key, code, metaKey = false, altKey = false, shiftKey, expected, defaultInput } of [
      { key: "#", code: "Backslash", shiftKey: false, expected: "#", defaultInput: "\\" },
      {
        key: "'",
        code: "Backslash",
        shiftKey: true,
        expected: "shift+'",
        defaultInput: "shift+\\",
      },
      {
        key: "¡",
        code: "Digit1",
        altKey: true,
        shiftKey: false,
        expected: "alt+1",
        defaultInput: "alt+1",
      },
      {
        key: "π",
        code: "KeyP",
        altKey: true,
        shiftKey: false,
        expected: "alt+p",
        defaultInput: "alt+p",
      },
      // Dvorak Option+L and AZERTY Option+A: not the US glyph at its US key.
      {
        key: "¬",
        code: "KeyP",
        altKey: true,
        shiftKey: false,
        expected: "alt+¬",
        defaultInput: "alt+¬",
      },
      {
        key: "æ",
        code: "KeyQ",
        altKey: true,
        shiftKey: false,
        expected: "alt+æ",
        defaultInput: "alt+æ",
      },
      // US Mac Option+E is a dead key; without a layout map only event.code names the letter.
      {
        key: "Dead",
        code: "KeyE",
        metaKey: true,
        altKey: true,
        shiftKey: false,
        expected: "mod+alt+e",
        defaultInput: "mod+alt+e",
      },
      // With Cmd held, Safari reports the dead key's spacing accent instead of "Dead".
      {
        key: "´",
        code: "KeyE",
        metaKey: true,
        altKey: true,
        shiftKey: false,
        expected: "mod+alt+e",
        defaultInput: "mod+alt+e",
      },
    ]) {
      const pressed = {
        key,
        code,
        metaKey,
        ctrlKey: false,
        altKey,
        shiftKey,
        // A macOS browser may report Option as AltGraph.
        getModifierState: (modifier: string) => altKey && modifier === "AltGraph",
      };
      expect(keybindingFromKeyboardEvent(pressed, "MacIntel")).toBe(defaultInput);
      const input = keybindingFromKeyboardEvent(pressed, "MacIntel", { layoutCharacter: true });
      expect(input).toBe(expected);
      assert(input);
      const shortcut = parseKeybindingShortcut(input);
      assert(shortcut);
      expect(
        resolveShortcutCommand(pressed, [{ command: "chat.new", shortcut }], {
          platform: "MacIntel",
        }),
      ).toBe("chat.new");
    }
  });

  it("serializes shortcuts and when expressions for upserts", () => {
    expect(
      shortcutToKeybindingInput({
        key: " ",
        modKey: true,
        metaKey: false,
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toBe("mod+alt+space");

    expect(
      whenAstToExpression({
        type: "and",
        left: { type: "identifier", name: "editorFocus" },
        right: {
          type: "not",
          node: { type: "identifier", name: "terminalFocus" },
        },
      }),
    ).toBe("editorFocus && !terminalFocus");

    expect(parseWhenExpressionDraft("editorFocus && (!terminalFocus || modelPickerOpen)")).toEqual({
      ok: true,
      value: {
        type: "and",
        left: { type: "identifier", name: "editorFocus" },
        right: {
          type: "or",
          left: {
            type: "not",
            node: { type: "identifier", name: "terminalFocus" },
          },
          right: { type: "identifier", name: "modelPickerOpen" },
        },
      },
    });
    for (const [expression, condition] of [
      ["previewOpen && !previewFocus", "previewOpen"],
      ["composerFocus && turnRunning && composerEmpty", "composerEmpty"],
    ] as const) {
      const draft = parseWhenExpressionDraft(expression);
      assert(draft.ok);
      expect(unknownWhenVariables(draft.value)).toEqual([]);
      expect(buildWhenVariableOptions()).toContain(condition);
    }
    expect(parseWhenExpressionDraft("editorFocus &&")).toEqual({
      ok: false,
      message: "Use variables with !, &&, ||, and parentheses.",
    });

    expect(parseWhenExpressionDraft("!(terminalFocus || modelPickerOpen)")).toEqual({
      ok: true,
      value: {
        type: "not",
        node: {
          type: "or",
          left: { type: "identifier", name: "terminalFocus" },
          right: { type: "identifier", name: "modelPickerOpen" },
        },
      },
    });
  });

  it("reports conflicting shortcuts that share an active when context", () => {
    const config = [
      {
        command: "chat.new",
        shortcut: {
          key: "n",
          modKey: true,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
        },
        whenAst: {
          type: "not",
          node: { type: "identifier", name: "terminalFocus" },
        },
      },
      {
        command: "chat.newLocal",
        shortcut: {
          key: "n",
          modKey: true,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
        },
        whenAst: {
          type: "not",
          node: { type: "identifier", name: "terminalFocus" },
        },
      },
    ] as const satisfies ResolvedKeybindingsConfig;
    const rows = buildKeybindingRows(config);
    const chatNew = rows.find((row) => row.command === "chat.new");

    expect(chatNew?.conflicts).toEqual(["Chat: New Local"]);
    const disabledRows = buildKeybindingRows([
      config[0],
      { ...config[1], whenAst: { type: "identifier", name: "false" } },
    ]);
    expect(disabledRows.find((row) => row.when === "false")?.previewLabels).toEqual([]);
    expect(disabledRows.flatMap((row) => row.conflicts)).toEqual([]);

    expect(
      keybindingConflictLabels(rows, {
        rowId: chatNew?.id ?? "",
        key: "mod+n",
        when: "",
      }),
    ).toEqual(["Chat: New Local"]);
  });
});

describe("keybindingRowShortcutLabel", () => {
  const labelFor = (
    rules: Parameters<typeof compileResolvedKeybindingsConfig>[0],
    platform: string,
    pick: (row: ReturnType<typeof buildKeybindingRows>[number]) => boolean,
  ) => {
    const rows = buildKeybindingRows(
      mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(rules)),
      platform,
    );
    const row = rows.find(pick);
    assert(row);
    return keybindingRowShortcutLabel(row, platform);
  };
  const nextWaiting = (row: { command: string }) => row.command === "thread.nextWaiting";

  it.each([
    {
      name: "next waiting on Linux",
      platform: "Linux",
      pick: nextWaiting,
      expected: "Ctrl+Space, A",
    },
    {
      name: "next waiting on macOS",
      platform: "MacIntel",
      pick: nextWaiting,
      expected: "⌃Space, A",
    },
    {
      name: "new chat after the prefix",
      platform: "Linux",
      pick: (row: { command: string; key: string }) =>
        row.command === "chat.new" && row.key === "c",
      expected: "Ctrl+Space, C",
    },
    {
      name: "new chat without the prefix",
      platform: "Linux",
      pick: (row: { command: string; key: string }) =>
        row.command === "chat.new" && row.key === "mod+n",
      expected: "Ctrl+N",
    },
    {
      name: "the prefix itself",
      platform: "Linux",
      pick: (row: { command: string }) => row.command === "prefix.start",
      expected: "Ctrl+Space",
    },
  ])("reads $name as $expected", ({ platform, pick, expected }) => {
    expect(labelFor([], platform, pick)).toBe(expected);
  });

  it("keeps prefixShortcut null on rows that do not need the prefix", () => {
    const rows = buildKeybindingRows(mergeWithDefaultKeybindings([]), "Linux");
    const plain = rows.find((row) => row.command === "chat.new" && row.key === "mod+n");
    const prefixed = rows.find((row) => row.command === "thread.nextWaiting");
    expect(plain?.prefixShortcut).toBeNull();
    expect(prefixed?.prefixShortcut).toMatchObject({ key: " ", ctrlKey: true });
  });

  it("relabels every prefix row when the prefix is rebound, leaving the rules alone", () => {
    const rules = [{ command: "prefix.start" as const, key: "ctrl+b" }];
    expect(labelFor(rules, "Linux", nextWaiting)).toBe("Ctrl+B, A");
    expect(labelFor(rules, "Linux", (row) => row.command === "chat.new" && row.key === "c")).toBe(
      "Ctrl+B, C",
    );
    const rows = buildKeybindingRows(
      mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(rules)),
      "Linux",
    );
    expect(rows.find(nextWaiting)?.key).toBe("a");
    expect(rows.find(nextWaiting)?.when).toBe("prefixActive");
  });

  it("shows the bare key when the prefix is unassigned", () => {
    expect(
      labelFor(
        [{ command: "prefix.start", key: "ctrl+space", when: "false" }],
        "Linux",
        nextWaiting,
      ),
    ).toBe("A");
  });

  it("shows the bare key when no prefix rule exists", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "thread.nextWaiting", key: "a", when: "prefixActive" },
      ]),
      "Linux",
    );
    const row = rows.find(nextWaiting);
    assert(row);
    expect(keybindingRowShortcutLabel(row, "Linux")).toBe("A");
    expect(row.when).toBe("prefixActive");
  });

  it.each([
    { when: "prefixActive && terminalFocus", expected: "Ctrl+Space, X" },
    { when: "terminalFocus && prefixActive", expected: "Ctrl+Space, X" },
    { when: "(terminalFocus && prefixActive) && isDesktop", expected: "Ctrl+Space, X" },
    { when: "!prefixActive", expected: "X" },
    { when: "!prefixActive && terminalFocus", expected: "X" },
    { when: "prefixActive || terminalFocus", expected: "X" },
    { when: "terminalFocus", expected: "X" },
  ])("labels a rule with condition `$when` as $expected", ({ when, expected }) => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "prefix.start", key: "ctrl+space" },
        { command: "chat.newLocal", key: "x", when },
      ]),
      "Linux",
    );
    const row = rows.find((candidate) => candidate.command === "chat.newLocal");
    assert(row);
    expect(keybindingRowShortcutLabel(row, "Linux")).toBe(expected);
  });

  it("reads an unassigned row as Unassigned even when it carries a prefix", () => {
    const rows = buildKeybindingRows(mergeWithDefaultKeybindings([]), "Linux");
    const row = rows.find(nextWaiting);
    assert(row);
    expect(keybindingRowShortcutLabel({ ...row, isUnassigned: true }, "Linux")).toBe("Unassigned");
  });
});

describe("pair seat shortcuts", () => {
  it("lists Pair: Previous seat and Pair: Next seat under Threads", () => {
    const rows = buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS, "Linux x86_64")
      .filter((row) => row.command.startsWith("seat."))
      .toSorted((left, right) => left.command.localeCompare(right.command));
    expect(rows.map(({ command, key, when }) => ({ command, key, when }))).toEqual([
      { command: "seat.next", key: "mod+alt+]", when: "!terminalFocus" },
      { command: "seat.previous", key: "mod+alt+[", when: "!terminalFocus" },
    ]);
    expect(commandLabel("seat.previous")).toBe("Pair: Previous seat");
    expect(commandLabel("seat.next")).toBe("Pair: Next seat");
    expect(groupKeybindingRows(rows).map((group) => group.id)).toEqual(["threads"]);
  });

  const bracket = (key: "[" | "]") => ({
    key,
    code: key === "[" ? "BracketLeft" : "BracketRight",
    shiftKey: false,
  });

  it.each([
    { key: "[", terminalFocus: false, expected: "seat.previous" },
    { key: "]", terminalFocus: false, expected: "seat.next" },
    { key: "[", terminalFocus: true, expected: "terminal.previous" },
    { key: "]", terminalFocus: true, expected: "terminal.next" },
  ] as const)(
    "sends Ctrl+Alt+$key on Linux with terminalFocus $terminalFocus to $expected",
    ({ key, terminalFocus, expected }) => {
      expect(
        resolveShortcutCommand(
          { ...bracket(key), ctrlKey: true, altKey: true, metaKey: false },
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform: "Linux x86_64", context: { terminalFocus } },
        ),
      ).toBe(expected);
    },
  );

  it.each([
    { key: "[", typed: "“", terminalFocus: false, expected: "seat.previous" },
    { key: "]", typed: "‘", terminalFocus: false, expected: "seat.next" },
    { key: "]", typed: "‘", terminalFocus: true, expected: null },
  ] as const)(
    "sends Command+Option+$key on a Mac with terminalFocus $terminalFocus to $expected",
    ({ key, typed, terminalFocus, expected }) => {
      expect(
        resolveShortcutCommand(
          { ...bracket(key), key: typed, metaKey: true, altKey: true, ctrlKey: false },
          DEFAULT_RESOLVED_KEYBINDINGS,
          { platform: "MacIntel", context: { terminalFocus } },
        ),
      ).toBe(expected);
    },
  );

  it("does not cycle seats on Ctrl+[ without Alt or on Ctrl+Alt+Shift+[", () => {
    const commands = [
      { ...bracket("["), ctrlKey: true, altKey: false, metaKey: false },
      { ...bracket("["), ctrlKey: true, altKey: true, metaKey: false, shiftKey: true },
    ].map((event) =>
      resolveShortcutCommand(event, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Linux x86_64",
        context: { terminalFocus: false },
      }),
    );
    expect(commands).not.toContain("seat.previous");
  });
});
