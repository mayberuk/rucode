import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ComponentProps } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { useMediaQuery } from "../../../hooks/useMediaQuery";
import { resolveStorage } from "../../../lib/storage";
import type { ThreadPanelPresentation } from "../../../rightPanelLayout";
import { selectThreadPanelOpen, useRightPanelStore } from "../../../rightPanelStore";
import type { ThreadDetailsCard } from "../../chat/ThreadDetailsCard";

type BirdsEyeSize = "small" | "large";

/** Where a chat that has the view draws its small size. */
interface BirdsEyeHost {
  readonly presentation: ThreadPanelPresentation;
  readonly handle: ComponentProps<typeof ThreadDetailsCard>["handle"];
}

interface BirdsEyeStore {
  /** The size used last. */
  readonly size: BirdsEyeSize;
  readonly largeFor: string | null;
  readonly hosts: Readonly<Record<string, BirdsEyeHost>>;
  /** The question lines on screen, so each keeps its place in either size. */
  readonly shown: ReadonlyArray<string>;
}

export const useBirdsEyeStore = create<BirdsEyeStore>()(
  persist((): BirdsEyeStore => ({ size: "small", largeFor: null, hosts: {}, shown: [] }), {
    name: "t3code:birds-eye:v1",
    storage: createJSONStorage(() => resolveStorage(window.localStorage)),
    partialize: ({ size }) => ({ size }),
  }),
);

export function setBirdsEyeHost(ref: ScopedThreadRef, host: BirdsEyeHost | null) {
  const key = scopedThreadKey(ref);
  useBirdsEyeStore.setState(({ hosts }) => {
    const { [key]: _previous, ...others } = hosts;
    return { hosts: host === null ? others : { ...others, [key]: host } };
  });
}

/** Whether the large size is over this chat's messages. */
export function useBirdsEyeLargeShown(ref: ScopedThreadRef | null): boolean {
  const phone = useMediaQuery("max-sm");
  const key = ref === null ? "" : scopedThreadKey(ref);
  const hosted = useBirdsEyeStore((state) => state.hosts[key] !== undefined);
  const chosen = useBirdsEyeStore((state) => state.largeFor === key);
  const popover = useRightPanelStore(
    (state) =>
      ref !== null && selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, ref, "popover"),
  );
  // On a phone the panel's shortcut has no small size to open, so it opens this one.
  return hosted && (chosen || (phone && popover));
}

/** Opens one size and leaves the other closed. */
export function openBirdsEye(
  ref: ScopedThreadRef,
  presentation: ThreadPanelPresentation,
  size: BirdsEyeSize,
) {
  const panels = useRightPanelStore.getState();
  if (size === "small") {
    useBirdsEyeStore.setState({ largeFor: null });
    panels.setThreadPanelOpen(ref, presentation, true);
    return;
  }
  for (const each of ["inline", "popover"] as const) {
    if (selectThreadPanelOpen(panels.threadPanelVisibilityByThreadKey, ref, each)) {
      panels.setThreadPanelOpen(ref, each, false);
    }
  }
  useBirdsEyeStore.setState({ largeFor: scopedThreadKey(ref) });
}

export function chooseBirdsEyeSize(
  ref: ScopedThreadRef,
  presentation: ThreadPanelPresentation,
  size: BirdsEyeSize,
) {
  useBirdsEyeStore.setState({ size });
  openBirdsEye(ref, presentation, size);
}

export function closeBirdsEye(ref: ScopedThreadRef, presentation: ThreadPanelPresentation) {
  useBirdsEyeStore.setState({ largeFor: null });
  const panels = useRightPanelStore.getState();
  for (const each of new Set([presentation, "popover" as const])) {
    if (selectThreadPanelOpen(panels.threadPanelVisibilityByThreadKey, ref, each)) {
      panels.setThreadPanelOpen(ref, each, false);
    }
  }
}
