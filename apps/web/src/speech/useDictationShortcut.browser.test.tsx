import {
  compileResolvedKeybindingRule,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import { createRef, useRef, useState, type RefObject } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../test/render";
import { ComposerStashMenu } from "../components/chat/ComposerStashMenu";
import { OwnerWindowContext } from "../lib/ownerWindow";
import { registerCommands } from "../shortcuts/dispatcher";
import { useDictationSubmissionShortcut } from "./useDictationSubmissionShortcut";
import { useDictationShortcut } from "./useDictationShortcut";

const settings = vi.hoisted(() => ({ mode: "hold" as "hold" | "auto" | "toggle" }));
vi.mock("../hooks/useSettings", () => ({ useClientSettings: () => settings.mode }));

type ShortcutInput = Parameters<typeof useDictationShortcut>[0];

function Probe({
  keybindings = DEFAULT_RESOLVED_KEYBINDINGS,
  speech,
  targetRef,
  subscribeKeys,
  editsWhileDictating,
  onSubmitKey,
}: {
  keybindings?: ShortcutInput["keybindings"];
  speech: ShortcutInput["speech"];
  targetRef?: RefObject<HTMLElement | null>;
  subscribeKeys?: ShortcutInput["subscribeKeys"];
  editsWhileDictating?: boolean;
  onSubmitKey?: (event: KeyboardEvent) => void;
}) {
  useDictationSubmissionShortcut({
    enabled: !!onSubmitKey,
    onKeyDown: (event) => onSubmitKey?.(event),
  });
  useDictationShortcut({
    keybindings,
    speech,
    disabled: false,
    terminalOpen: false,
    modelPickerOpen: false,
    ...(targetRef ? { targetRef } : {}),
    ...(editsWhileDictating ? { editsWhileDictating } : {}),
    ...(subscribeKeys ? { subscribeKeys, ownsFocus: () => true } : {}),
  });
  return null;
}

const press = (repeat = false) =>
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "D",
      code: "KeyD",
      ctrlKey: !/Mac/i.test(navigator.platform),
      metaKey: /Mac/i.test(navigator.platform),
      shiftKey: true,
      cancelable: true,
      repeat,
    }),
  );

function actions(available: boolean, mode: typeof settings.mode = "hold") {
  settings.mode = mode;
  const stop = vi.fn(async () => {});
  return {
    available,
    state: { phase: "idle" as const, error: null, errorAction: null },
    start: vi.fn(async () => {}),
    stop,
    bindRecording: () => ({ stop, cancel: () => {} }),
    cancel: vi.fn(),
  };
}

it("stops on a new press when the OS omitted keyup, but ignores autorepeat", async () => {
  const speech = actions(true);
  await using screen = await render(<Probe speech={speech} />);
  expect(press()).toBe(false);
  expect(speech.start).toHaveBeenCalledOnce();
  await screen.rerender(
    <Probe speech={{ ...speech, state: { ...speech.state, phase: "recording" } }} />,
  );
  press(true);
  expect(speech.stop).not.toHaveBeenCalled();
  press();
  expect(speech.stop).toHaveBeenCalledOnce();
});

it("stops the draft that started a hold when the chord is released after its editor unmounts", async () => {
  const speech = actions(true);
  const bound = { stop: vi.fn(async () => {}), cancel: vi.fn() };
  speech.bindRecording = () => bound;
  await using screen = await render(<Probe speech={speech} />);
  press();
  await screen.unmount();
  window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyD" }));
  await speech.start.mock.results[0]?.value;
  expect(bound.stop).toHaveBeenCalledOnce();
  expect(speech.stop).not.toHaveBeenCalled();
});

it("cancels the draft that started a hold on Escape after another editor replaced it", async () => {
  const speech = actions(true);
  const bound = { stop: vi.fn(async () => {}), cancel: vi.fn() };
  speech.bindRecording = () => bound;
  await using screen = await render(<Probe key="first" speech={speech} />);
  press();
  await screen.rerender(<Probe key="second" speech={actions(true)} />);
  window.dispatchEvent(escape());
  expect(bound.cancel).toHaveBeenCalledOnce();
});

it("finishes a released hold after startup even if the chord was pressed again while preparing", async () => {
  const speech = actions(true);
  let finishStart!: () => void;
  const startup = new Promise<void>((resolve) => {
    finishStart = resolve;
  });
  speech.start.mockReturnValue(startup);
  await using screen = await render(<Probe speech={speech} />);
  press();
  await screen.rerender(
    <Probe speech={{ ...speech, state: { ...speech.state, phase: "preparing" } }} />,
  );
  window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyD" }));
  press();
  window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyD" }));
  finishStart();
  await startup;
  expect(speech.start).toHaveBeenCalledOnce();
  expect(speech.stop).toHaveBeenCalledOnce();
});

it.each([
  { mode: "hold", heldMs: 0, stops: 1 },
  { mode: "auto", heldMs: 300, stops: 1 },
  { mode: "auto", heldMs: 299, stops: 0 },
] as const)(
  "ends a $mode press held $heldMs ms when a chord modifier is released without the letter keyup",
  async ({ mode, heldMs, stops }) => {
    const speech = actions(true, mode);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    await using _screen = await render(<Probe speech={speech} />);
    using clock = vi.spyOn(performance, "now").mockReturnValue(0);
    press();
    clock.mockReturnValue(heldMs);
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", code: "AltLeft" }));
    await speech.start.mock.results[0]?.value;
    expect(speech.stop).not.toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", code: "MetaLeft" }));
    await speech.start.mock.results[0]?.value;
    expect(speech.stop).toHaveBeenCalledTimes(stops);
  },
);

const dictateWith = (key: string) =>
  compileResolvedKeybindingRule({ key, command: "composer.dictation" })!;
const rightOption = dictateWith("right-option");

/** Faked only after mounting, which waits on real timers. */
function fakeClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  return { [Symbol.dispose]: () => vi.useRealTimers() };
}
const option = { key: "Alt", code: "AltRight", cancelable: true };
const optionDown = () =>
  window.dispatchEvent(new KeyboardEvent("keydown", { ...option, altKey: true }));
const optionUp = () => window.dispatchEvent(new KeyboardEvent("keyup", option));

it.each([
  { name: "tap starts", heldMs: 100, calls: { start: 1, stop: 0, cancel: 0 } },
  { name: "hold talks", heldMs: 2_000, calls: { start: 1, stop: 1, cancel: 0 } },
  {
    name: "tap finishes",
    phase: "recording",
    heldMs: 100,
    calls: { start: 0, stop: 1, cancel: 0 },
  },
  // Option+E types an accent: it must neither record nor end a recording that is running.
  { name: "quick chord", chordAt: 200, calls: { start: 0, stop: 0, cancel: 0 } },
  { name: "slow chord", chordAt: 800, calls: { start: 1, stop: 0, cancel: 1 } },
  {
    name: "chord while recording",
    phase: "recording",
    chordAt: 200,
    calls: { start: 0, stop: 0, cancel: 0 },
  },
  // A key brushed late in a held recording must not throw the speech away.
  { name: "late key", chordAt: 5_000, calls: { start: 1, stop: 1, cancel: 0 } },
  { name: "tap in hold mode", mode: "hold", heldMs: 100, calls: { start: 0, stop: 0, cancel: 0 } },
  {
    name: "hold in toggle mode",
    mode: "toggle",
    heldMs: 2_000,
    calls: { start: 1, stop: 0, cancel: 0 },
  },
  // Starting retries the kept recording and cancelling deletes it, so a chord may do neither.
  { name: "tap to retry", kept: true, heldMs: 100, calls: { start: 1, stop: 0, cancel: 0 } },
  {
    name: "tap to retry in hold mode",
    kept: true,
    mode: "hold",
    heldMs: 100,
    calls: { start: 1, stop: 0, cancel: 0 },
  },
  {
    name: "chord with a kept recording",
    kept: true,
    chordAt: 800,
    calls: { start: 0, stop: 0, cancel: 0 },
  },
  {
    name: "hold after another error",
    phase: "error",
    heldMs: 2_000,
    calls: { start: 1, stop: 1, cancel: 0 },
  },
  // These editors lock while dictating, which would eat the letter of a slow Shift+A.
  {
    name: "slow chord in a comment",
    locks: true,
    chordAt: 800,
    calls: { start: 0, stop: 0, cancel: 0 },
  },
  {
    name: "window left just after recording starts",
    chordAt: 500,
    chord: () => new Event("blur"),
    calls: { start: 1, stop: 0, cancel: 1 },
  },
  {
    name: "hold in a comment",
    locks: true,
    heldMs: 2_000,
    calls: { start: 1, stop: 1, cancel: 0 },
  },
] as ReadonlyArray<{
  name: string;
  phase?: "recording" | "error";
  kept?: boolean;
  mode?: typeof settings.mode;
  locks?: boolean;
  heldMs?: number;
  chordAt?: number;
  chord?: () => Event;
  calls: Record<"start" | "stop" | "cancel", number>;
}>)("Right Option alone: $name", async (example) => {
  const { kept = false, mode = "auto", locks = false, heldMs = 0, chordAt, calls } = example;
  const state = {
    phase: example.phase ?? (kept ? "error" : "idle"),
    error: null,
    errorAction: null,
    ...(kept ? { keepsRecording: true as const } : {}),
  } as const;
  const speech = actions(true, mode);
  const bound = { stop: vi.fn(async () => {}), cancel: vi.fn() };
  speech.bindRecording = () => bound;
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  await using _screen = await render(
    <Probe
      keybindings={[rightOption]}
      speech={{ ...speech, state }}
      editsWhileDictating={!locks}
    />,
  );
  using _clock = fakeClock();
  optionDown();
  expect(speech.start).not.toHaveBeenCalled();
  if (chordAt === undefined) vi.advanceTimersByTime(heldMs);
  else {
    vi.advanceTimersByTime(chordAt);
    const letter = { key: "´", code: "KeyE", altKey: true };
    window.dispatchEvent(example.chord?.() ?? new KeyboardEvent("keydown", letter));
  }
  optionUp();
  await Promise.resolve();
  expect({
    start: speech.start.mock.calls.length,
    stop: bound.stop.mock.calls.length,
    cancel: bound.cancel.mock.calls.length,
  }).toEqual(calls);
});

it.each(["idle", "recording"] as const)(
  "sees a chord that one of the app's own shortcuts takes while %s",
  async (phase) => {
    // As the prefix key does: listeners added after the dispatcher never see it.
    const taken = vi.fn((event: KeyboardEvent) => event.stopImmediatePropagation());
    const unregister = registerCommands(
      { "sidebar.toggle": taken },
      {
        capture: true,
        keybindings: () => [
          compileResolvedKeybindingRule({ key: "ctrl+b", command: "sidebar.toggle" })!,
        ],
      },
    );
    using _commands = { [Symbol.dispose]: unregister };
    const speech = actions(true, "auto");
    await using _screen = await render(
      <Probe
        keybindings={[dictateWith("left-ctrl")]}
        speech={{ ...speech, state: { ...speech.state, phase } }}
      />,
    );
    const control = { key: "Control", code: "ControlLeft" };
    window.dispatchEvent(new KeyboardEvent("keydown", { ...control, ctrlKey: true }));
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "b", code: "KeyB", ctrlKey: true, cancelable: true }),
    );
    window.dispatchEvent(new KeyboardEvent("keyup", control));
    expect(taken).toHaveBeenCalledOnce();
    expect(speech.start).not.toHaveBeenCalled();
    expect(speech.stop).not.toHaveBeenCalled();
  },
);

const FLAGS = { Alt: "altKey", Control: "ctrlKey", Meta: "metaKey", Shift: "shiftKey" } as const;
const modifiers = [
  ["left-option", "Alt", "AltLeft"],
  ["right-option", "Alt", "AltRight"],
  ["left-ctrl", "Control", "ControlLeft"],
  ["right-ctrl", "Control", "ControlRight"],
  ["left-cmd", "Meta", "MetaLeft"],
  ["right-cmd", "Meta", "MetaRight"],
  ["left-shift", "Shift", "ShiftLeft"],
  ["right-shift", "Shift", "ShiftRight"],
] as const;

it.each([
  ["MacIntel", modifiers.map(([name]) => name)],
  // Alone, Alt opens the window's menu and the Windows key the system's.
  ["Linux x86_64", ["left-ctrl", "right-ctrl", "left-shift", "right-shift"]],
  ["Win32", ["left-ctrl", "right-ctrl", "left-shift", "right-shift"]],
])("on %s each modifier dictates from its own side only", async (platform, usable) => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  const started: Record<string, string[]> = {};
  for (const [name] of modifiers) {
    const speech = actions(true, "toggle");
    await using _screen = await render(<Probe keybindings={[dictateWith(name)]} speech={speech} />);
    for (const [pressed, key, code] of modifiers) {
      speech.start.mockClear();
      window.dispatchEvent(new KeyboardEvent("keydown", { key, code, [FLAGS[key]]: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key, code }));
      if (speech.start.mock.calls.length > 0) (started[name] ??= []).push(pressed);
    }
  }
  expect(started).toEqual(Object.fromEntries(usable.map((name) => [name, [name]])));
});

it("cancels a hold to talk on Escape and keeps the key from anything else", async () => {
  const speech = actions(true, "auto");
  const bound = { stop: vi.fn(async () => {}), cancel: vi.fn() };
  speech.bindRecording = () => bound;
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const unregister = registerCommands({}, { capture: true });
  using _commands = { [Symbol.dispose]: unregister };
  await using _screen = await render(
    <Probe keybindings={[rightOption]} speech={speech} editsWhileDictating />,
  );
  using _clock = fakeClock();
  optionDown();
  vi.advanceTimersByTime(500);
  expect(speech.start).toHaveBeenCalledOnce();
  expect(document.body.dispatchEvent(escape())).toBe(false);
  optionUp();
  await Promise.resolve();
  expect(bound.cancel).toHaveBeenCalledOnce();
  expect(bound.stop).not.toHaveBeenCalled();
});

it("keeps recording when Ctrl was held to zoom", async () => {
  const speech = recording();
  await using _screen = await render(
    <Probe keybindings={[dictateWith("left-ctrl")]} speech={speech} editsWhileDictating />,
  );
  const control = { key: "Control", code: "ControlLeft" };
  window.dispatchEvent(new KeyboardEvent("keydown", { ...control, ctrlKey: true }));
  window.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true }));
  window.dispatchEvent(new KeyboardEvent("keyup", control));
  expect(speech.stop).not.toHaveBeenCalled();
});

it.each([
  { name: "a click", interrupt: () => new PointerEvent("pointerdown") },
  { name: "zooming with the wheel", interrupt: () => new WheelEvent("wheel", { ctrlKey: true }) },
  // Cmd+Tab: the system takes Tab, so RuCode only loses the window.
  { name: "leaving the window", interrupt: () => new Event("blur") },
])("left Cmd does not dictate when it was held for $name", async ({ interrupt }) => {
  const speech = actions(true, "auto");
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  await using _screen = await render(
    <Probe keybindings={[dictateWith("left-cmd")]} speech={speech} editsWhileDictating />,
  );
  using _clock = fakeClock();
  const command = { key: "Meta", code: "MetaLeft" };
  window.dispatchEvent(new KeyboardEvent("keydown", { ...command, metaKey: true }));
  vi.advanceTimersByTime(200);
  window.dispatchEvent(interrupt());
  vi.advanceTimersByTime(2_000);
  window.dispatchEvent(new KeyboardEvent("keyup", command));
  expect(speech.start).not.toHaveBeenCalled();
});

it.each(["F5", "F13"])("dictates with %s alone and keeps it from the browser", async (key) => {
  const speech = actions(true, "auto");
  await using screen = await render(
    <Probe keybindings={[dictateWith(key.toLowerCase())]} speech={speech} />,
  );
  const tap = () => {
    const allowed = window.dispatchEvent(
      new KeyboardEvent("keydown", { key, code: key, cancelable: true }),
    );
    window.dispatchEvent(new KeyboardEvent("keyup", { key, code: key }));
    return allowed;
  };
  expect(tap()).toBe(false);
  expect(speech.start).toHaveBeenCalledOnce();
  await screen.rerender(
    <Probe
      keybindings={[dictateWith(key.toLowerCase())]}
      speech={{ ...speech, state: { ...speech.state, phase: "recording" } }}
    />,
  );
  tap();
  expect(speech.stop).toHaveBeenCalledOnce();
});

const escape = () =>
  new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true });

const recording = () => ({
  ...actions(true),
  state: { phase: "recording" as const, error: null, errorAction: null },
});

it("cancels the recording on Escape outside other shown dictation editors", async () => {
  const speech = recording();
  const reviewRef = createRef<HTMLTextAreaElement>();
  const commentRef = createRef<HTMLTextAreaElement>();
  await using screen = await render(
    <>
      <Probe speech={speech} targetRef={reviewRef} />
      <Probe speech={actions(true)} targetRef={commentRef} />
      <input aria-label="Search" />
      <div role="dialog" aria-label="Pull request">
        <textarea aria-label="Review" ref={reviewRef} />
        <div hidden>
          <textarea aria-label="Comment" ref={commentRef} />
        </div>
        <button type="button">Submit</button>
      </div>
    </>,
  );
  for (const control of [
    screen.getByRole("textbox", { name: "Search" }).element(),
    screen.getByRole("button", { name: "Submit" }).element(),
  ]) {
    if (!(control instanceof HTMLElement)) throw new Error("expected a focusable control");
    control.focus();
    control.dispatchEvent(escape());
  }
  expect(speech.cancel).toHaveBeenCalledTimes(2);
});

function StashComposer({ speech }: { speech: ShortcutInput["speech"] }) {
  const formRef = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(true);
  return (
    <>
      <Probe speech={speech} />
      <button type="button">Thread row</button>
      <form ref={formRef}>
        <textarea aria-label="Composer" />
        <button type="button">Stop voice input</button>
      </form>
      {open && (
        <ComposerStashMenu
          composerFormRef={formRef}
          entries={[]}
          stashShortcutLabel={null}
          onClose={() => setOpen(false)}
          onRestore={() => {}}
          onDelete={() => {}}
        />
      )}
    </>
  );
}

it.each([
  ["textbox", "Composer"],
  ["button", "Stop voice input"],
] as const)(
  "closes the open stash drawer on Escape from the %s %s before cancelling dictation",
  async (role, name) => {
    const speech = recording();
    await using screen = await render(<StashComposer speech={speech} />);
    const control = screen.getByRole(role, { name }).element() as HTMLElement;
    await act(async () => control.focus());
    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByRole("list", { name: "Stashed prompts" }))
      .not.toBeInTheDocument();
    expect(speech.cancel).not.toHaveBeenCalled();
    await act(async () => control.focus());
    await userEvent.keyboard("{Escape}");
    expect(speech.cancel).toHaveBeenCalledOnce();
  },
);

it("cancels dictation on Escape from a control the open stash drawer does not serve", async () => {
  const speech = recording();
  await using screen = await render(<StashComposer speech={speech} />);
  const row = screen.getByRole("button", { name: "Thread row" }).element() as HTMLElement;
  await act(async () => row.focus());
  await userEvent.keyboard("{Escape}");
  expect(speech.cancel).toHaveBeenCalledOnce();
  await expect.element(screen.getByRole("list", { name: "Stashed prompts" })).toBeInTheDocument();
});

it("leaves Escape to an open find bar unless the terminal has focus outside it", async () => {
  const speech = recording();
  await using screen = await render(
    <>
      <Probe speech={speech} />
      <div data-thread-find-bar>
        <input aria-label="Find in thread" />
      </div>
      <input aria-label="Thread row" />
      <div data-terminal-owner="drawer">
        <textarea aria-label="Terminal" />
        <div role="search">
          <input aria-label="Find in terminal" />
        </div>
      </div>
    </>,
  );
  for (const [name, cancels] of [
    ["Thread row", 0],
    ["Terminal", 1],
    ["Find in terminal", 1],
  ] as const) {
    const control = screen.getByLabelText(name).element() as HTMLElement;
    control.focus();
    control.dispatchEvent(escape());
    expect(speech.cancel).toHaveBeenCalledTimes(cancels);
  }
});

it("routes pop-out Escape to dictation and leaves Enter to the focused editor", async () => {
  const view = window.open("about:blank", "", "popup,width=480,height=320");
  if (!view) throw new Error("expected a pop-out window");
  using _popout = { [Symbol.dispose]: () => view.close() };
  const submit = vi.fn();
  const speech = recording();
  await using _screen = await render(
    <OwnerWindowContext value={view}>
      <Probe speech={speech} onSubmitKey={submit} />
    </OwnerWindowContext>,
  );
  const field = view.document.createElement("textarea");
  view.document.body.append(field);
  const Key = (view as typeof window).KeyboardEvent;
  view.document.body.dispatchEvent(new Key("keydown", { key: "Enter", bubbles: true }));
  expect(submit).toHaveBeenCalledTimes(1);
  field.focus();
  field.dispatchEvent(new Key("keydown", { key: "Enter", bubbles: true }));
  expect(submit).toHaveBeenCalledTimes(1);
  const cancel = new Key("keydown", { key: "Escape", bubbles: true, cancelable: true });
  expect(field.dispatchEvent(cancel)).toBe(false);
  expect(speech.cancel).toHaveBeenCalledOnce();
});
