import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { answerRpc } from "./fakeEnvironment";

/** The server's upload slots, and the bytes arriving at them. */
export function takeUploads() {
  const requested = vi.fn();
  let slots = 0;
  const slot = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, ({ name }: { name: string }) => {
    requested(name);
    slots += 1;
    return Effect.succeed({
      attachmentId: `pending-file-${slots}`,
      relativeUrl: "/api/attachments/upload/token",
      expiresAt: 4_102_444_800_000,
    });
  });
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    Object.defineProperty(this, "status", { value: 204 });
    this.dispatchEvent(new ProgressEvent("load"));
  });
  return {
    requested,
    [Symbol.dispose]: () => {
      send.mockRestore();
      slot[Symbol.dispose]();
    },
  };
}
