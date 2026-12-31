import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { BirdIcon } from "lucide-react";

import { useMediaQuery } from "../../../hooks/useMediaQuery";
import { selectThreadPanelOpen, useRightPanelStore } from "../../../rightPanelStore";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { Toggle } from "../../ui/toggle";
import { closeBirdsEye, openBirdsEye, useBirdsEyeStore } from "./birdsEyeStore";

export function BirdsEyeButton({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const phone = useMediaQuery("max-sm");
  const key = scopedThreadKey(threadRef);
  const presentation = useBirdsEyeStore((state) => state.hosts[key]?.presentation);
  const large = useBirdsEyeStore((state) => state.largeFor === key);
  const panel = useRightPanelStore(
    (state) =>
      presentation !== undefined &&
      selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, presentation),
  );
  if (presentation === undefined) return null;
  const open = large || panel;
  const label = gt`Bird's-eye view`;

  return (
    <SharedTooltipTrigger render={<span className="flex shrink-0" />} label={label} side="bottom">
      <Toggle
        className="shrink-0 [-webkit-app-region:no-drag]"
        pressed={open}
        onPressedChange={() => {
          if (open) return closeBirdsEye(threadRef, presentation);
          // A phone has only the large place, so its button says nothing about the size liked.
          openBirdsEye(threadRef, presentation, phone ? "large" : useBirdsEyeStore.getState().size);
        }}
        aria-label={label}
        data-birds-eye-button
        variant="ghost"
        size="sm"
      >
        <BirdIcon aria-hidden className="size-4" />
        <span className="max-sm:hidden">{label}</span>
      </Toggle>
    </SharedTooltipTrigger>
  );
}
