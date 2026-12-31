import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { withAssistantCitationComment } from "@t3tools/shared/assistantCitations";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../../../lib/storage";
import { randomUUID } from "../../../lib/utils";
import type { HeldComment } from "./heldComments.logic";

interface HeldCommentsState {
  readonly byThread: Readonly<Record<string, ReadonlyArray<HeldComment>>>;
  add(threadKey: string, citation: AssistantCitation): string;
  update(threadKey: string, id: string, comment: string): void;
  remove(threadKey: string, id: string): void;
  move(threadKey: string, id: string, toIndex: number): void;
  clear(threadKey: string): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// localStorage is user-editable and survives schema drift; a malformed entry must not crash the next store action.
function sanitizePersistedByThread(persisted: unknown): HeldCommentsState["byThread"] {
  if (!isRecord(persisted) || !isRecord(persisted.byThread)) return {};
  const byThread: Record<string, ReadonlyArray<HeldComment>> = {};
  for (const [threadKey, entries] of Object.entries(persisted.byThread)) {
    if (!Array.isArray(entries)) continue;
    const valid = entries.filter(
      (entry): entry is HeldComment =>
        isRecord(entry) && typeof entry.id === "string" && isRecord(entry.citation),
    );
    if (valid.length > 0) byThread[threadKey] = valid;
  }
  return byThread;
}

export const useHeldCommentsStore = create<HeldCommentsState>()(
  persist(
    (set) => {
      function editThread(
        threadKey: string,
        edit: (comments: ReadonlyArray<HeldComment>) => ReadonlyArray<HeldComment>,
      ) {
        set((state) => {
          const comments = Object.hasOwn(state.byThread, threadKey)
            ? state.byThread[threadKey]!
            : [];
          const next = edit(comments);
          if (next === comments) return state;
          if (next.length > 0) return { byThread: { ...state.byThread, [threadKey]: next } };
          const { [threadKey]: _removed, ...byThread } = state.byThread;
          return { byThread };
        });
      }

      return {
        byThread: {},
        add(threadKey, citation) {
          // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- The tray returns draft IDs synchronously outside the Effect runtime.
          const id = globalThis.crypto.randomUUID?.() ?? randomUUID();
          editThread(threadKey, (comments) => [...comments, { id, citation }]);
          return id;
        },
        update(threadKey, id, comment) {
          editThread(threadKey, (comments) => {
            const index = comments.findIndex((entry) => entry.id === id);
            const entry = comments[index];
            if (!entry) return comments;
            return comments.with(index, {
              ...entry,
              citation: withAssistantCitationComment(entry.citation, comment),
            });
          });
        },
        remove(threadKey, id) {
          editThread(threadKey, (comments) => {
            const index = comments.findIndex((entry) => entry.id === id);
            return index === -1 ? comments : comments.toSpliced(index, 1);
          });
        },
        move(threadKey, id, toIndex) {
          editThread(threadKey, (comments) => {
            if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex >= comments.length) {
              return comments;
            }
            const fromIndex = comments.findIndex((entry) => entry.id === id);
            const entry = comments[fromIndex];
            if (!entry || fromIndex === toIndex) return comments;
            const next = comments.slice();
            next.splice(fromIndex, 1);
            next.splice(toIndex, 0, entry);
            return next;
          });
        },
        clear(threadKey) {
          editThread(threadKey, (comments) => (comments.length === 0 ? comments : []));
        },
      };
    },
    {
      name: "t3code:held-comments:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({ byThread: state.byThread }),
      merge: (persisted, current) => ({
        ...current,
        byThread: sanitizePersistedByThread(persisted),
      }),
    },
  ),
);
