import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts/ipc";
import type { ReactNode } from "react";
import { useThreadPopoutStore } from "./threadPopoutStore";


type ConfirmDialogRequestOptions = ConfirmDialogOptions & {
  /** Scrolls between the question and the buttons. */
  readonly details?: ReactNode;
};

type Confirmation = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
<<<<<<< ours
  readonly confirmLabel: ConfirmDialogOptions["confirmLabel"];
  readonly otherLabel?: string | undefined;
||||||| base
=======
  readonly details: ReactNode;
>>>>>>> theirs
};

/** `"other"` is the destructive second choice of `requestChoiceDialog`. */
type ConfirmDialogAnswer = boolean | "other";

type ConfirmDialogState =
  | { readonly status: "idle" }
  | (Confirmation & { readonly status: "confirming" | "closing" });

const idleState: ConfirmDialogState = { status: "idle" };

function createConfirmDialogQueue() {
  let state: ConfirmDialogState = idleState;
  const pending: Array<Confirmation & { resolve: (answer: ConfirmDialogAnswer) => void }> = [];
  const listeners = new Set<() => void>();

  function publish(next: ConfirmDialogState) {
    state = next;
    for (const listener of listeners) listener();
  }

  function showNext() {
    const next = pending[0];
    if (!next) return publish(idleState);
<<<<<<< ours
    const { resolve: _resolve, ...confirmation } = next;
    publish({ status: "confirming", ...confirmation });
||||||| base
    const { message, variant, initialFocus } = next;
    publish({ status: "confirming", message, variant, initialFocus });
=======
    const { message, variant, initialFocus, details } = next;
    publish({ status: "confirming", message, variant, initialFocus, details });
>>>>>>> theirs
  }

  function reset() {
    listeners.clear();
    for (const confirmation of pending.splice(0)) confirmation.resolve(false);
    state = idleState;
  }

  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) reset();
      };
    },
<<<<<<< ours
    request(message: string, options?: ConfirmDialogOptions & { readonly otherLabel?: string }) {
||||||| base
    request(message: string, options?: ConfirmDialogOptions) {
=======
    request(message: string, options?: ConfirmDialogRequestOptions) {
>>>>>>> theirs
      if (listeners.size === 0) return undefined;
      return new Promise<ConfirmDialogAnswer>((resolve) => {
        pending.push({
          message,
          variant: options?.variant ?? "default",
          initialFocus: options?.initialFocus,
<<<<<<< ours
          confirmLabel: options?.confirmLabel,
          otherLabel: options?.otherLabel,
||||||| base
=======
          details: options?.details,
>>>>>>> theirs
          resolve,
        });
        if (state.status === "idle") showNext();
      });
    },
    // A late click or animation callback must never answer the next question.
    respond(shown: ConfirmDialogState, answer: ConfirmDialogAnswer) {
      if (state !== shown || state.status !== "confirming") return;
      pending.shift()?.resolve(answer);
      publish({ ...state, status: "closing" });
    },
    completeClose(shown: ConfirmDialogState) {
      if (state === shown && state.status === "closing") showNext();
    },
    reset,
  };
}

const mainQueue = createConfirmDialogQueue();
const popoutQueues = new WeakMap<Window, typeof mainQueue>();

/** Each window mounts its own host. Unmounting cancels its active and queued questions. */
export function confirmDialogsFor(view: Window) {
  if (view === globalThis.window) return mainQueue;
  let queue = popoutQueues.get(view);
  if (!queue) {
    queue = createConfirmDialogQueue();
    popoutQueues.set(view, queue);
  }
  return queue;
}

function workingWindow() {
  const { popouts, workingKey } = useThreadPopoutStore.getState();
  return popouts.find((popout) => popout.key === workingKey)?.window ?? globalThis.window;
}

/** Undefined means no themed host is available. */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogRequestOptions,
  view = workingWindow(),
): Promise<boolean> | undefined {
  if (view?.closed) return undefined;
  return confirmDialogsFor(view)
    .request(message, options)
    ?.then((answer) => answer === true);
}

/** Two ways forward beside Cancel: the focused default, and a destructive one (`"other"`). */
export function requestChoiceDialog(
  message: string,
  labels: { readonly confirmLabel: string; readonly otherLabel: string },
): Promise<ConfirmDialogAnswer> | undefined {
  const view = workingWindow();
  if (view?.closed) return undefined;
  return confirmDialogsFor(view).request(message, { ...labels, initialFocus: "confirm" });
}

export function isConfirmDialogActive(): boolean {
  return confirmDialogsFor(workingWindow()).read().status !== "idle";
}

export const resetConfirmDialogForTests = mainQueue.reset;
