import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, describe, expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";

const native = vi.hoisted(() => {
  const created: Array<{
    readonly options: unknown;
    readonly listeners: Map<string, (details?: unknown) => void>;
    readonly show: ReturnType<typeof vi.fn>;
    readonly close: ReturnType<typeof vi.fn>;
  }> = [];
  return {
    created,
    isSupported: vi.fn(() => true),
    createFromDataURL: vi.fn((url: string) => ({ url })),
  };
});
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Electron needs a running desktop app; only its notification calls matter here.
vi.mock("electron", () => ({
  Notification: class {
    static isSupported = native.isSupported;
    readonly listeners = new Map<string, (details?: unknown) => void>();
    readonly show = vi.fn();
    readonly close = vi.fn();
    readonly options: unknown;
    constructor(options: unknown) {
      this.options = options;
      native.created.push(this);
    }
    on(event: string, listener: (details?: unknown) => void) {
      this.listeners.set(event, listener);
    }
  },
  nativeImage: { createFromDataURL: native.createFromDataURL },
}));

import type * as Electron from "electron";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { DesktopWindow } from "../../window/DesktopWindow.ts";
import { installNotices, isKeptOpenForNotices } from "./notices.ts";

const input = {
  id: "card-1",
  title: "Shop",
  body: "Bill monthly?",
  actions: [
    { key: "monthly", label: "Monthly" },
    { key: "yearly", label: "Yearly" },
  ],
  replyPlaceholder: "Reply",
};

const send = vi.fn();
const reveal = vi.fn();
const mainWindow = {
  isDestroyed: () => false,
  webContents: { send, isLoadingMainFrame: () => false, isCrashed: () => false },
} as unknown as Electron.BrowserWindow;

type Call = (channel: string, payload: unknown) => Promise<unknown>;

function withNotices(
  platform: NodeJS.Platform,
  body: (call: Call) => Effect.Effect<void>,
  windows: {
    readonly main: Effect.Effect<Option.Option<Electron.BrowserWindow>>;
    readonly createMainIfBackendReady: Effect.Effect<void>;
  } = { main: Effect.succeedSome(mainWindow), createMainIfBackendReady: Effect.void },
) {
  const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
  const call: Call = async (channel, payload) =>
    handlers.get(channel)!({ sender: { id: 1 } }, payload);
  return Effect.scoped(
    Effect.gen(function* () {
      yield* installNotices();
      yield* body(call);
    }),
  ).pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provide(
      Layer.mergeAll(
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the real service drives native windows; only which window is sent to and revealed matters here.
        Layer.mock(ElectronWindow.ElectronWindow)({
          main: windows.main,
        }),
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Reopening needs a native window; DesktopWindow.test.ts covers its lifecycle.
        Layer.mock(DesktopWindow)({
          createMainIfBackendReady: windows.createMainIfBackendReady,
          revealOrCreateMain: Effect.sync(() => {
            reveal(mainWindow);
            return mainWindow;
          }),
        }),
        DesktopIpc.layerTest({
          handle: (channel, handler) => {
            handlers.set(channel, handler);
          },
          removeHandler: (channel) => {
            handlers.delete(channel);
          },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        }),
      ),
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  native.created.length = 0;
  native.isSupported.mockReturnValue(true);
});

describe("desktop notices", () => {
  it.effect("replaces an earlier notice with the same id and removes it on request", () =>
    withNotices("darwin", (call) =>
      Effect.promise(async () => {
        expect(await call("desktop:show-notice", input)).toBe(true);
        expect(await call("desktop:show-notice", { ...input, body: "Still monthly?" })).toBe(true);
        const [first, second] = native.created;
        expect(first!.close).toHaveBeenCalledTimes(1);
        expect(second!.show).toHaveBeenCalledTimes(1);
        expect(second!.close).not.toHaveBeenCalled();
        await call("desktop:remove-notice", "card-1");
        expect(second!.close).toHaveBeenCalledTimes(1);
      }),
    ),
  );

  it.effect("sends the notice id with the pressed button, the reply or the click", () =>
    withNotices("darwin", (call) =>
      Effect.promise(async () => {
        await call("desktop:show-notice", input);
        const [notice] = native.created;
        expect(notice!.options).toMatchObject({
          actions: [
            { type: "button", text: "Monthly" },
            { type: "button", text: "Yearly" },
          ],
          hasReply: true,
          replyPlaceholder: "Reply",
        });
        notice!.listeners.get("action")!({ actionIndex: 1 });
        expect(send).toHaveBeenLastCalledWith("desktop:notice-event", {
          id: "card-1",
          kind: "action",
          key: "yearly",
        });
        notice!.listeners.get("reply")!({ reply: "quarterly" });
        expect(send).toHaveBeenLastCalledWith("desktop:notice-event", {
          id: "card-1",
          kind: "reply",
          text: "quarterly",
        });
        expect(reveal).not.toHaveBeenCalled();
        notice!.listeners.get("click")!();
        expect(send).toHaveBeenLastCalledWith("desktop:notice-event", {
          id: "card-1",
          kind: "open",
        });
        expect(reveal).toHaveBeenCalledWith(mainWindow);
      }),
    ),
  );

  it.effect("holds a reply until the backend is ready to open a window", () => {
    let backendReady = false;
    let window = Option.none<Electron.BrowserWindow>();
    return withNotices(
      "darwin",
      (call) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => call("desktop:show-notice", input));
          native.created[0]!.listeners.get("reply")!({ reply: "quarterly" });
          yield* TestClock.adjust("1 minute");
          expect(send).not.toHaveBeenCalled();
          backendReady = true;
          yield* TestClock.adjust("1 second");
          expect(send.mock.calls).toEqual([
            ["desktop:notice-event", { id: "card-1", kind: "reply", text: "quarterly" }],
          ]);
        }),
      {
        main: Effect.sync(() => window),
        createMainIfBackendReady: Effect.sync(() => {
          if (backendReady) window = Option.some(mainWindow);
        }),
      },
    );
  });

  it.effect.each(["win32", "linux"] as const)("shows only the title and body on %s", (platform) =>
    withNotices(platform, (call) =>
      Effect.promise(async () => {
        expect(await call("desktop:show-notice", input)).toBe(true);
        expect(native.created[0]!.options).toEqual({ title: "Shop", body: "Bill monthly?" });
      }),
    ),
  );

  it.effect("returns false when notifications are not supported", () =>
    withNotices("darwin", (call) =>
      Effect.promise(async () => {
        native.isSupported.mockReturnValue(false);
        expect(await call("desktop:show-notice", input)).toBe(false);
        expect(native.created).toHaveLength(0);
      }),
    ),
  );

  it.effect("takes up to three actions and a 1 MB PNG or JPEG image, and refuses the rest", () =>
    withNotices("darwin", (call) =>
      Effect.promise(async () => {
        const action = { key: "a", label: "A" };
        const prefix = "data:image/png;base64,";
        const largest = prefix + "a".repeat(1_048_576 - prefix.length);
        for (const invalid of [
          { ...input, actions: [action, action, action, action] },
          { ...input, imageDataUrl: "https://example.com/shot.png" },
          { ...input, imageDataUrl: "data:image/svg+xml;base64,aGVsbG8=" },
          { ...input, imageDataUrl: `${largest}a` },
        ]) {
          await expect(call("desktop:show-notice", invalid)).rejects.toBeDefined();
        }
        expect(native.created).toHaveLength(0);
        const full = { ...input, actions: [action, action, action], imageDataUrl: largest };
        expect(await call("desktop:show-notice", full)).toBe(true);
        for (const type of ["png", "jpeg"]) {
          const imageDataUrl = `data:image/${type};base64,aGVsbG8=`;
          expect(await call("desktop:show-notice", { ...input, imageDataUrl })).toBe(true);
          expect(native.createFromDataURL).toHaveBeenLastCalledWith(imageDataUrl);
        }
      }),
    ),
  );

  it.effect("keeps the main window open only while the page asks for it", () =>
    withNotices("darwin", (call) =>
      Effect.promise(async () => {
        expect(isKeptOpenForNotices(mainWindow)).toBe(false);
        await call("desktop:keep-open-for-notices", true);
        expect(isKeptOpenForNotices(mainWindow)).toBe(true);
        await call("desktop:keep-open-for-notices", false);
        expect(isKeptOpenForNotices(mainWindow)).toBe(false);
      }),
    ),
  );
});
