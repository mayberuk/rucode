import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../../../lib/storage";
import type { ConfirmQuestion, HeldAnswers } from "./confirmBlock.logic";

interface HeldAnswersState {
  readonly byThread: Readonly<
    Record<
      string,
      {
        readonly messageId: string;
        readonly questions: ReadonlyArray<ConfirmQuestion>;
        readonly answers: HeldAnswers;
      }
    >
  >;
  update(
    threadKey: string,
    messageId: string,
    questions: ReadonlyArray<ConfirmQuestion>,
    change: (held: HeldAnswers) => HeldAnswers,
  ): void;
  clear(threadKey: string): void;
  heldFor(threadKey: string, messageId: string): HeldAnswers;
  requestSend(threadKey: string): boolean;
  registerSend(threadKey: string, send: () => boolean): () => void;
}

const EMPTY_ANSWERS: HeldAnswers = {};
const sendRegistrations = new Map<string, { readonly send: () => boolean }>();

export const useHeldAnswersStore = create<HeldAnswersState>()(
  persist(
    (set, get) => ({
      byThread: {},
      update: (threadKey, messageId, questions, change) =>
        set((state) => ({
          byThread: {
            ...state.byThread,
            [threadKey]: {
              messageId,
              questions,
              answers: change(state.heldFor(threadKey, messageId)),
            },
          },
        })),
      clear: (threadKey) =>
        set((state) => {
          if (!Object.hasOwn(state.byThread, threadKey)) return state;
          const { [threadKey]: _removed, ...byThread } = state.byThread;
          return { byThread };
        }),
      heldFor: (threadKey, messageId) => {
        const held = get().byThread[threadKey];
        return held?.messageId === messageId ? held.answers : EMPTY_ANSWERS;
      },
      requestSend: (threadKey) => sendRegistrations.get(threadKey)?.send() ?? false,
      registerSend: (threadKey, send) => {
        const registration = { send };
        sendRegistrations.set(threadKey, registration);
        return () => {
          if (sendRegistrations.get(threadKey) === registration)
            sendRegistrations.delete(threadKey);
        };
      },
    }),
    {
      name: "t3code:held-answers:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: ({ byThread }) => ({ byThread }),
    },
  ),
);
