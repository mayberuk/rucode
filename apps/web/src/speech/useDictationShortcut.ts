import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { useEffect, useRef, type RefObject } from "react";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import {
  ESCAPE_LAYER_SELECTOR,
  threadFindTakesEscape,
} from "../components/chat/composerFocusRedirect";
import { stashDrawerTakesEscape } from "../components/chat/ComposerStashMenu";
import { useClientSettings } from "../hooks/useSettings";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../keybindings";
import { isElementOfAnyWindow, useOwnerWindow } from "../lib/ownerWindow";
import { isPreviewFocused } from "../lib/previewFocus";
import { getTerminalFocusOwner } from "../lib/terminalFocus";
import { backgroundVoiceInput } from "./voiceInputSession";
import { loneModifierPress } from "@t3tools/shared/keybindings";
import { watchKeydowns } from "../shortcuts/keydownWatchers";


const HOLD_THRESHOLD_MS = 300;
/** Another key or a click this soon after a lone modifier means a chord, such as Cmd+click. */
const LONE_MODIFIER_CHORD_MS = 1_000;

function shouldFinishDictationOnRelease(mode: "auto" | "hold" | "toggle", elapsedMs: number) {
  return mode === "hold" || (mode === "auto" && elapsedMs >= HOLD_THRESHOLD_MS);
}

type SpeechActions = {
  available: boolean;
  state: VoiceInputState;
  start(): Promise<void>;
  stop(): Promise<void>;
  bindRecording(): { stop(): Promise<void>; cancel(): void };
  cancel(): void;
};

export type DictationKeyHandlers = {
  keydown(event: KeyboardEvent): void;
  keyup(event: KeyboardEvent): void;
  blur(): void;
};

type ShortcutInput = {
  keybindings: ResolvedKeybindingsConfig;
  speech: SpeechActions;
  disabled: boolean;
  terminalOpen: boolean;
<<<<<<< ours
  modelPickerOpen: boolean;
  /** Typing goes on while this editor dictates; other editors lock, which would eat a chord's key. */
  editsWhileDictating?: boolean;
||||||| base
  modelPickerOpen: boolean;
=======
  isModelPickerOpen?: () => boolean;
>>>>>>> theirs
  menuOpen?: boolean;
  /** Resolve the chord as if the preview had focus; the keys arrive relayed from its guest. */
  previewFocus?: boolean;
  /** When set, the chord targets this editor only while it has focus. */
  targetRef?: RefObject<HTMLElement | null>;
  /** An editor outside this document reports whether it holds the keyboard. */
  ownsFocus?: () => boolean;
  /** Receives handlers that replay keys an outside editor relayed, as if typed here. */
  subscribeKeys?: (handlers: DictationKeyHandlers) => () => void;
};

// Several editors can bind the chord; the busy one, then the focused one, then the untargeted one wins.
type ShortcutTargets = Map<symbol, () => ShortcutInput>;
const targetsByWindow = new WeakMap<Window, ShortcutTargets>();

function ownsShortcut(targets: ShortcutTargets, id: symbol, view: Window) {
  const entries = [...targets];
  const busy = entries.find(([, read]) => {
    const phase = read().speech.state.phase;
    return phase !== "idle" && phase !== "error";
  });
  if (busy) return busy[0] === id;
  const focused =
    entries.find(([, read]) => read().ownsFocus?.()) ??
    entries.find(([, read]) => read().targetRef?.current?.contains(view.document.activeElement));
  if (focused) return focused[0] === id;
  return entries.find(([, read]) => !read().targetRef && !read().ownsFocus)?.[0] === id;
}

const targetScope = (field: HTMLElement | null | undefined) =>
  field?.closest('[role="dialog"]') ?? field;

// Keys an outside editor (the preview guest) relays arrive on window, so remember their editor.
const relayedFrom = new WeakMap<Event, symbol>();

// Escape belongs first to an open layer outside this editor, then to another shown dictation
// editor or the dialog hosting it, then to any other dialog, so those close before dictation
// cancels. The editor is checked before dialogs, since one dialog can host several editors.
function inOtherShortcutTarget(targets: ShortcutTargets, id: symbol, event: Event) {
  const source = relayedFrom.get(event);
  if (source) return source !== id;
  const target = event.target;
  if (!isElementOfAnyWindow(target)) return false;
  const input = targets.get(id)?.();
  const own = input?.targetRef?.current;
  const others = [...targets]
    .filter(([other]) => other !== id)
    .map(([, read]) => read().targetRef?.current)
    .filter((field): field is HTMLElement => !!field?.getClientRects().length);
  if (openLayerOutside(target, own, input?.isModelPickerOpen?.() ?? false)) return true;
  for (const scope of [(field?: HTMLElement | null) => field, targetScope]) {
    if (scope(own)?.contains(target)) return false;
    if (others.some((field) => scope(field)?.contains(target))) return true;
  }
  const dialog = target.closest('[role="dialog"]');
  return !!dialog && !dialog.contains(own ?? null);
}

// An open drawer, menu or find bar that does not host this editor dismisses on Escape first.
// Every find bar takes Escape from inside it; the thread find bar also takes it from its own
// chat pane and focus context, as useChatShortcuts does, and the stash drawer only from the
// targets it handles.
function openLayerOutside(
  target: Element,
  own: HTMLElement | null | undefined,
  modelPickerOpen: boolean,
) {
  if (target.closest('[role="search"]')) return true;
  const doc = target.ownerDocument;
  const pane = target.closest("[data-side-chat-pane]");
  const findTakesEscape = threadFindTakesEscape({
    terminalFocus: getTerminalFocusOwner(doc) !== null,
    previewFocus: isPreviewFocused(doc),
    modelPickerOpen,
  });
  return [...doc.querySelectorAll(`${ESCAPE_LAYER_SELECTOR},[data-thread-find-bar]`)].some(
    (layer) =>
      !layer.contains(own ?? null) &&
      !layer.closest("[inert]") &&
      (!layer.matches("[data-thread-find-bar]") ||
        (findTakesEscape && layer.closest("[data-side-chat-pane]") === pane)) &&
      (!layer.matches('[data-composer-stash-drawer="true"]') ||
        stashDrawerTakesEscape(layer, target)),
  );
}

type HoldPress = {
  view: Window;
  generation: number;
  code: string;
  modifiers: string[];
  startedAt: number;
  mode: "auto" | "hold" | "toggle";
  /** A modifier pressed by itself can still turn into a chord, so it acts on release or once held. */
  lone: "start" | "finish" | null;
  /** Null until a lone modifier starts recording. */
  started: {
    ready: Promise<void>;
    recording: ReturnType<SpeechActions["bindRecording"]>;
  } | null;
  start(): HoldPress["started"];
  /** How long a lone modifier is held before it starts; null when only its release starts. */
  startAfterMs: number | null;
  timer?: number;
};

// The held chord outlives the editor that started it: switching threads can unmount that editor.
let held: HoldPress | null = null;
let holdGeneration = 0;

function releaseHold(event: KeyboardEvent | null) {
  const press = held;
  if (!press) return;
  // macOS can omit the letter keyup while Command is held; releasing a chord modifier ends it too.
  if (event && (event.code || event.key) !== press.code && !press.modifiers.includes(event.key))
    return;
  endHold();
  const { started } = press;
  if (!started) {
    // A tap in hold mode records nothing, but it still retries a failed transcription.
    if (event && (press.mode !== "hold" || press.startAfterMs === null)) press.start();
    return;
  }
  if (press.lone === "finish") {
    if (event) void started.recording.stop();
    return;
  }
  if (
    press.lone ||
    shouldFinishDictationOnRelease(press.mode, performance.now() - press.startedAt)
  ) {
    void started.ready.then(() => {
      if (holdGeneration === press.generation) return started.recording.stop();
    });
  }
}

// The system takes the second key of a chord such as Cmd+Tab, so only the lost focus shows it.
function releaseHoldOnBlur() {
  interruptLoneModifier();
  releaseHold(null);
}

function interruptLoneModifier(event?: KeyboardEvent | MouseEvent) {
  const press = held;
  if (!press?.lone) return;
  if (event && "code" in event && (event.code || event.key) === press.code) return;
  // The hook cancels on Escape and keeps the key from closing anything else.
  if (event && "code" in event && event.key === "Escape" && press.started) return;
  if (press.lone === "finish" || !press.started) endHold();
  else if (performance.now() - press.startedAt < LONE_MODIFIER_CHORD_MS) cancelHold();
}

// Ctrl+wheel zooms and Shift+wheel scrolls sideways. Neither ends a hold to talk.
function interruptOnWheel(event: WheelEvent) {
  const talking = held?.lone === "start" && held.started;
  if ((event.ctrlKey || event.shiftKey) && !talking) interruptLoneModifier(event);
}

// The app's own shortcuts stop the keys they take, so the dispatcher reports them first.
watchKeydowns(interruptLoneModifier);

function endHold() {
  held?.view.clearTimeout(held.timer);
  held?.view.removeEventListener("wheel", interruptOnWheel, true);
  held?.view.removeEventListener("keyup", releaseHold, true);
  held?.view.removeEventListener("blur", releaseHoldOnBlur);
  held?.view.removeEventListener("keydown", interruptLoneModifier, true);
  held?.view.removeEventListener("pointerdown", interruptLoneModifier, true);
  held = null;
}

// Outside the hook on purpose: the React Compiler inlines a local copy of `held` in the
// hook's handlers, so the copy would read null once endHold() ran.
function cancelHold() {
  const press = held;
  endHold();
  holdGeneration += 1;
  press?.started?.recording.cancel();
}

function beginHold(press: HoldPress) {
  endHold();
  held = press;
  press.view.addEventListener("keyup", releaseHold, true);
  press.view.addEventListener("blur", releaseHoldOnBlur);
  if (!press.lone) return;
  press.view.addEventListener("keydown", interruptLoneModifier, true);
  press.view.addEventListener("pointerdown", interruptLoneModifier, true);
  press.view.addEventListener("wheel", interruptOnWheel, { capture: true, passive: true });
  if (press.started || press.startAfterMs === null) return;
  press.timer = press.view.setTimeout(() => {
    press.started = press.start();
  }, press.startAfterMs);
}

export function useDictationShortcut(input: ShortcutInput) {
  const view = useOwnerWindow();
  const id = useRef(Symbol("dictation-target"));
  const subscribeKeys = input.subscribeKeys;
  const mode = useClientSettings((settings) => settings.voiceShortcutMode);
  const current = useRef(input);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed actions to the window keyboard listener and shortcut registry
  useEffect(() => {
    current.current = input;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the window keyboard listeners and dictation target registry entry
  useEffect(() => {
    const targets = targetsByWindow.get(view) ?? new Map<symbol, () => ShortcutInput>();
    targetsByWindow.set(view, targets);
    targets.set(id.current, () => current.current);

    let composingIn: EventTarget | null = null;
    const onCompositionStart = (event: CompositionEvent) => {
      composingIn = event.target;
    };
    const onCompositionEnd = () => {
      composingIn = null;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!ownsShortcut(targets, id.current, view)) return;
      if (event.isComposing || event.keyCode === 229) return;
      const { speech } = current.current;
      if (
        event.defaultPrevented ||
        isCommandPaletteOpen(view) ||
        (isElementOfAnyWindow(event.target) && event.target.closest("[data-keybinding-capture]"))
      )
        return;
      if (
        event.key === "Escape" &&
        !current.current.menuOpen &&
        !inOtherShortcutTarget(targets, id.current, event)
      ) {
        // Switching routes can unmount the composer while its recording stays in the global pill.
        const recording =
          held !== null || (speech.state.phase !== "idle" && speech.state.phase !== "error")
            ? speech
            : backgroundVoiceInput();
        if (!recording) return;
        event.stopImmediatePropagation();
        // Some browsers drop isComposing on an Escape the input method still owns.
        if (event.target === composingIn) return;
        event.preventDefault();
        recording.cancel();
        cancelHold();
        return;
      }
<<<<<<< ours
      const { keybindings, terminalOpen, modelPickerOpen, disabled, editsWhileDictating } =
        current.current;
||||||| base
      const { keybindings, terminalOpen, modelPickerOpen, disabled } = current.current;
=======
      const { keybindings, terminalOpen, isModelPickerOpen, disabled } = current.current;
>>>>>>> theirs
      const previewFocus = current.current.previewFocus ?? false;
      const lone = loneModifierPress(event, view.navigator.platform);
      const pressed = lone ? { ...lone, target: event.target } : event;
      const command = resolveShortcutCommand(pressed, keybindings, {
        matchCommand: (candidate) => candidate === "composer.dictation",
        readContext: () => ({
          terminalFocus: getTerminalFocusOwner(view.document) !== null,
          terminalOpen,
          modelPickerOpen: isModelPickerOpen?.() ?? false,
          previewFocus,
          previewOpen: previewFocus,
          ...(previewFocus ? { editableFocus: true } : {}),
        }),
      });
      if (command !== "composer.dictation") return;
      const canStart = speech.state.phase === "idle" || speech.state.phase === "error";
      if (canStart && (!speech.available || disabled)) return;
      // A modifier may still become a chord, so everything else that tracks it has to see it too.
      if (!lone) {
        event.preventDefault();
        event.stopPropagation();
      }
      if (event.repeat || (!canStart && speech.state.phase !== "recording")) return;
      // macOS may omit the previous non-modifier keyup while Command is held.
      endHold();
      holdGeneration += 1;
      const finishing = speech.state.phase === "recording";
      if (finishing && !lone) {
        void speech.stop();
        return;
      }
      beginHold({
        view,
        generation: holdGeneration,
        code: event.code || event.key,
        modifiers: lone
          ? []
          : ["Alt", "Control", "Meta", "Shift"].filter((key) => event.getModifierState(key)),
        startedAt: performance.now(),
        mode,
        lone: lone ? (finishing ? "finish" : "start") : null,
        started: finishing
          ? { ready: Promise.resolve(), recording: speech.bindRecording() }
          : lone
            ? null
            : { ready: speech.start(), recording: speech.bindRecording() },
        start: () => {
          const { speech: latest, disabled: blocked } = current.current;
          const { phase } = latest.state;
          if (!targets.has(id.current) || !latest.available || blocked) return null;
          if (phase !== "idle" && phase !== "error") return null;
          return { ready: latest.start(), recording: latest.bindRecording() };
        },
        // A chord during a retry would delete the kept recording, so only a clean release retries.
        startAfterMs:
          mode === "toggle" || speech.state.keepsRecording
            ? null
            : editsWhileDictating
              ? HOLD_THRESHOLD_MS
              : LONE_MODIFIER_CHORD_MS,
      });
    };
    const relay = (event: KeyboardEvent) => {
      relayedFrom.set(event, id.current);
      view.dispatchEvent(event);
    };
    const unsubscribe = subscribeKeys?.({
      keydown: relay,
      keyup: relay,
      blur: releaseHoldOnBlur,
    });
    view.addEventListener("compositionstart", onCompositionStart, true);
    view.addEventListener("compositionend", onCompositionEnd, true);
    view.addEventListener("keydown", onKeyDown, true);
    return () => {
      targets.delete(id.current);
      unsubscribe?.();
      view.removeEventListener("compositionstart", onCompositionStart, true);
      view.removeEventListener("compositionend", onCompositionEnd, true);
      view.removeEventListener("keydown", onKeyDown, true);
    };
  }, [mode, subscribeKeys, view]);

  return shortcutLabelForCommand(input.keybindings, "composer.dictation", {
    context: { terminalFocus: false, terminalOpen: input.terminalOpen },
  });
}
