import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { DesktopNoticeEvent } from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import {
  DesktopWindow,
  keepOpenForNotices,
  sendRendererEvent,
} from "../../window/DesktopWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  KEEP_OPEN_FOR_NOTICES_CHANNEL,
  NOTICE_EVENT_CHANNEL,
  REMOVE_NOTICE_CHANNEL,
  SHOW_NOTICE_CHANNEL,
} from "../channels.ts";

export { isKeptOpenForNotices, keepOpenForNotices } from "../../window/DesktopWindow.ts";

// Ids, keys and body match the Chief card limits in the contracts; the image limit is 1 MB.
const Id = Schema.String.check(Schema.isMaxLength(256));
const Line = Schema.String.check(Schema.isMaxLength(256));

const NoticeInput = Schema.Struct({
  id: Id,
  title: Line,
  subtitle: Schema.optional(Line),
  body: Schema.String.check(Schema.isMaxLength(2_000)),
  actions: Schema.Array(Schema.Struct({ key: Id, label: Line })).check(Schema.isMaxLength(3)),
  replyPlaceholder: Schema.optional(Line),
  imageDataUrl: Schema.optional(
    Schema.String.check(
      Schema.isMaxLength(1_048_576),
      Schema.isPattern(/^data:image\/(png|jpeg);base64,[a-z0-9+/]+={0,2}$/i),
    ),
  ),
});

function makeNotification(
  platform: NodeJS.Platform,
  input: typeof NoticeInput.Type,
): Electron.Notification {
  const { title, body, subtitle, actions, replyPlaceholder, imageDataUrl } = input;
  if (platform !== "darwin") return new Electron.Notification({ title, body });
  return new Electron.Notification({
    title,
    body,
    ...(subtitle === undefined ? {} : { subtitle }),
    ...(imageDataUrl === undefined
      ? {}
      : { icon: Electron.nativeImage.createFromDataURL(imageDataUrl) }),
    actions: actions.map(({ label }) => ({ type: "button" as const, text: label })),
    hasReply: replyPlaceholder !== undefined,
    ...(replyPlaceholder === undefined ? {} : { replyPlaceholder }),
  });
}

export const installNotices = Effect.fn("desktop.ipc.installNotices")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const desktopWindow = yield* DesktopWindow;
  const platform = yield* HostProcess.Platform;
  const runFork = yield* FiberSet.makeRuntime<never>();
  // A Notification that is garbage collected stops delivering its events.
  const notices = new Map<string, Electron.Notification>();

  const remove = (id: string) => {
    const notice = notices.get(id);
    notices.delete(id);
    notice?.close();
  };

  const forward = (event: DesktopNoticeEvent) => {
    runFork(
      Effect.gen(function* () {
        let window = yield* electronWindow.main;
        // No window opens while the local backend restarts, so hold the event until one can.
        while (Option.isNone(window)) {
          yield* desktopWindow.createMainIfBackendReady;
          window = yield* electronWindow.main;
          if (Option.isNone(window)) yield* Effect.sleep("1 second");
        }
        yield* sendRendererEvent(
          window.value,
          NOTICE_EVENT_CHANNEL,
          event,
          event.kind === "open"
            ? desktopWindow.revealOrCreateMain.pipe(Effect.ignoreCause)
            : Effect.void,
        );
      }).pipe(
        Effect.catch((error) => Effect.logWarning("Could not open window for notice", error)),
      ),
    );
  };

  const show = (input: typeof NoticeInput.Type): boolean => {
    if (!Electron.Notification.isSupported()) return false;
    const { id, actions } = input;
    remove(id);
    const notice = makeNotification(platform, input);
    notice.on("click", () => forward({ id, kind: "open" }));
    notice.on("action", (details) => {
      const action = actions[details.actionIndex];
      if (action) forward({ id, kind: "action", key: action.key });
    });
    notice.on("reply", (details) => forward({ id, kind: "reply", text: details.reply }));
    notices.set(id, notice);
    notice.show();
    return true;
  };

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SHOW_NOTICE_CHANNEL,
      payload: NoticeInput,
      result: Schema.Boolean,
      handler: (input) => Effect.sync(() => show(input)),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: REMOVE_NOTICE_CHANNEL,
      payload: Id,
      result: Schema.Void,
      handler: (id) => Effect.sync(() => remove(id)),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: KEEP_OPEN_FOR_NOTICES_CHANNEL,
      payload: Schema.Boolean,
      result: Schema.Void,
      handler: (on) =>
        electronWindow.main.pipe(
          Effect.map((window) => {
            if (Option.isSome(window)) keepOpenForNotices(window.value, on);
          }),
        ),
    }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const id of notices.keys()) remove(id);
    }),
  );
});
