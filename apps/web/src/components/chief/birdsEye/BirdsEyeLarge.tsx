import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { type ReactNode, useLayoutEffect, useState } from "react";

import { useMediaQuery } from "../../../hooks/useMediaQuery";
import { observeResize } from "../../../lib/observeResize";
import { useOwnerWindow } from "../../../lib/ownerWindow";
import type { ThreadPanelPresentation } from "../../../rightPanelLayout";
import {
  chooseBirdsEyeSize,
  closeBirdsEye,
  useBirdsEyeLargeShown,
  useBirdsEyeStore,
} from "./birdsEyeStore";
import { BirdsEyeView } from "./BirdsEyeView";

/** Layers that take Escape for themselves. */
const OPEN_LAYERS =
  '[role="dialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]';

function Cover({
  threadRef,
  phone,
  presentation,
  onClose,
}: {
  threadRef: ScopedThreadRef;
  phone: boolean;
  presentation: ThreadPanelPresentation;
  onClose: () => void;
}) {
  const gt = useGT();
  const ownerDocument = useOwnerWindow().document;
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [bottom, setBottom] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the height of the message box, which this covers down to
  useLayoutEffect(() => {
    const composer = element?.parentElement?.parentElement?.querySelector<HTMLElement>(
      ":scope > [data-chat-composer-overlay]",
    );
    if (!composer) return;
    setBottom(composer.offsetHeight);
    return observeResize(composer, () => setBottom(composer.offsetHeight));
  }, [element]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape reaches the document from the message box too
  useLayoutEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      // Not `instanceof Element`: a thread pop-out's nodes belong to that window.
      if ((event.target as Element | null)?.closest?.(OPEN_LAYERS)) return;
      event.preventDefault();
      onClose();
      ownerDocument.querySelector<HTMLElement>("[data-birds-eye-button]")?.focus();
    };
    ownerDocument.addEventListener("keydown", onKeyDown);
    return () => ownerDocument.removeEventListener("keydown", onKeyDown);
  }, [ownerDocument, onClose]);

  return (
    <div
      ref={setElement}
      role="region"
      aria-label={gt`Bird's-eye view`}
      data-birds-eye-large
      className="absolute inset-x-0 top-0 z-10 overflow-y-auto"
      style={{ bottom }}
    >
      <div className="chat-composer-lane">
        <div className="mx-auto w-full max-w-(--chat-content-max-width)">
          <BirdsEyeView
            environmentId={threadRef.environmentId}
            threadId={threadRef.threadId}
            layout={phone ? "phone" : "large"}
            onLeave={phone ? onClose : () => {}}
            onAnswerHere={onClose}
            {...(phone
              ? {}
              : { onResize: () => chooseBirdsEyeSize(threadRef, presentation, "small") })}
          />
        </div>
      </div>
    </div>
  );
}

/** The view's large size over the messages, which stay mounted so they keep their scroll place. */
export function BirdsEyeLarge({
  threadRef,
  children,
}: {
  threadRef: ScopedThreadRef;
  children: ReactNode;
}) {
  const phone = useMediaQuery("max-sm");
  const key = scopedThreadKey(threadRef);
  const presentation = useBirdsEyeStore((state) => state.hosts[key]?.presentation);
  const shown = useBirdsEyeLargeShown(threadRef);

  return (
    <>
      <div className={shown ? "contents invisible" : "contents"}>{children}</div>
      {shown && presentation !== undefined ? (
        <Cover
          threadRef={threadRef}
          phone={phone}
          presentation={presentation}
          onClose={() => closeBirdsEye(threadRef, "popover")}
        />
      ) : null}
    </>
  );
}
