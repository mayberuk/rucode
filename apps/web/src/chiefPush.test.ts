import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { subscribeToPush } from "./chiefPush";

const iPhone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15";
const endpoint = "https://push.example/subscription";
const applicationServerKey =
  "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";

function setup({
  userAgent = "Desktop",
  standalone = false,
  displayMode = false,
  hasPush = true,
  isActive = true,
  permission = "default",
  requestedPermission = "granted",
  workerState = "activated",
}: {
  userAgent?: string;
  standalone?: boolean;
  displayMode?: boolean;
  hasPush?: boolean;
  isActive?: boolean;
  permission?: NotificationPermission;
  requestedPermission?: NotificationPermission;
  workerState?: ServiceWorkerState;
} = {}) {
  const requestPermission = vi.fn(async () => requestedPermission);
  const getKey = vi.fn((name: PushEncryptionKeyName): ArrayBuffer | null => {
    switch (name) {
      case "p256dh":
        return Uint8Array.of(4, 251, 255).buffer;
      case "auth":
        return Uint8Array.of(255).buffer;
    }
  });
  const subscribe = vi.fn(async (_options: PushSubscriptionOptionsInit) => ({ endpoint, getKey }));
  const worker = Object.assign(new EventTarget(), { state: workerState });
  const registration = {
    active: workerState === "activated" ? worker : null,
    installing: workerState === "installing" ? worker : null,
    waiting: null,
    pushManager: { subscribe },
  };
  const register = vi.fn(async (_scriptURL: string) => registration);
  const matchMedia = vi.fn((query: string) => {
    expect(query).toBe("(display-mode: standalone)");
    return { matches: displayMode };
  });
  vi.stubGlobal("navigator", {
    userAgent,
    standalone,
    userActivation: { isActive },
    serviceWorker: { register },
  });
  vi.stubGlobal("matchMedia", matchMedia);
  vi.stubGlobal("Notification", { permission, requestPermission });
  vi.stubGlobal("PushManager", hasPush ? vi.fn() : undefined);
  const input = {
    fetchKey: vi.fn(async () => applicationServerKey),
    save: vi.fn<(value: { endpoint: string; p256dh: string; auth: string }) => Promise<void>>(
      async () => {},
    ),
  };
  return { input, requestPermission, subscribe, getKey, register, worker };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("subscribeToPush", () => {
  it.each([true, false])(
    "refuses an iPhone tab without prompting (push exposed: %s)",
    async (hasPush) => {
      const { input, requestPermission, register, subscribe } = setup({
        userAgent: iPhone,
        hasPush,
      });
      expect(await subscribeToPush(input)).toBe("not-installed");
      expect(requestPermission).not.toHaveBeenCalled();
      expect(register).not.toHaveBeenCalled();
      expect(subscribe).not.toHaveBeenCalled();
      expect(input.fetchKey).not.toHaveBeenCalled();
      expect(input.save).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: "iPhone Home Screen flag", userAgent: iPhone, standalone: true },
    { name: "standalone display mode", userAgent: iPhone, displayMode: true },
    { name: "desktop browser", userAgent: "Desktop" },
  ])("subscribes after a press in a $name", async ({ name: _name, ...platform }) => {
    const { input, requestPermission, register, subscribe, getKey } = setup(platform);

    const result = subscribeToPush(input);
    expect(requestPermission).toHaveBeenCalledExactlyOnceWith();
    expect(input.fetchKey).not.toHaveBeenCalled();
    expect(await result).toBe("subscribed");
    expect(register).toHaveBeenCalledExactlyOnceWith("/sw.js");
    expect(input.fetchKey).toHaveBeenCalledExactlyOnceWith();
    expect(subscribe).toHaveBeenCalledExactlyOnceWith({
      userVisibleOnly: true,
      applicationServerKey: Uint8Array.from(Buffer.from(applicationServerKey, "base64url")),
    });
    expect(getKey.mock.calls).toEqual([["p256dh"], ["auth"]]);
    expect(input.save).toHaveBeenCalledExactlyOnceWith({ endpoint, p256dh: "BPv_", auth: "_w" });
  });

  it.each([
    {
      name: "unsupported browser",
      settings: { hasPush: false },
      result: "unsupported",
      prompts: 0,
    },
    { name: "no press", settings: { isActive: false }, result: "denied", prompts: 0 },
    {
      name: "blocked permission",
      settings: { permission: "denied" as const },
      result: "denied",
      prompts: 0,
    },
    {
      name: "rejected prompt",
      settings: { requestedPermission: "denied" as const },
      result: "denied",
      prompts: 1,
    },
    {
      name: "dismissed prompt",
      settings: { requestedPermission: "default" as const },
      result: "denied",
      prompts: 1,
    },
  ])("returns $result for $name", async ({ settings, result, prompts }) => {
    const { input, requestPermission, register, subscribe } = setup(settings);
    expect(await subscribeToPush(input)).toBe(result);
    expect(requestPermission.mock.calls).toEqual(prompts === 0 ? [] : [[]]);
    expect(register).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
    expect(input.fetchKey).not.toHaveBeenCalled();
    expect(input.save).not.toHaveBeenCalled();
  });

  it("reuses granted permission", async () => {
    const { input, requestPermission } = setup({ permission: "granted" });
    expect(await subscribeToPush(input)).toBe("subscribed");
    expect(requestPermission).not.toHaveBeenCalled();
    expect(input.save).toHaveBeenCalledExactlyOnceWith({ endpoint, p256dh: "BPv_", auth: "_w" });
  });

  it("reports a missing service worker as unsupported", async () => {
    const { input, register, subscribe } = setup({ permission: "granted" });
    register.mockRejectedValueOnce(new Error("Worker script unavailable"));
    expect(await subscribeToPush(input)).toBe("unsupported");
    expect(register).toHaveBeenCalledExactlyOnceWith("/sw.js");
    expect(subscribe).not.toHaveBeenCalled();
    expect(input.fetchKey).not.toHaveBeenCalled();
    expect(input.save).not.toHaveBeenCalled();
  });

  it.each([
    { state: "activated" as const, result: "subscribed" },
    { state: "redundant" as const, result: "unsupported" },
  ])("returns $result when installation ends in $state", async ({ state, result }) => {
    const { input, register, subscribe, worker } = setup({
      permission: "granted",
      workerState: "installing",
    });
    const listening = Promise.withResolvers<void>();
    const addEventListener = worker.addEventListener.bind(worker);
    vi.spyOn(worker, "addEventListener").mockImplementation((type, listener, options) => {
      expect(type).toBe("statechange");
      addEventListener(type, listener, options);
      listening.resolve();
    });
    const subscription = subscribeToPush(input);
    await listening.promise;
    expect(input.fetchKey).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();

    worker.state = state;
    worker.dispatchEvent(new Event("statechange"));

    expect(await subscription).toBe(result);
    expect(register).toHaveBeenCalledExactlyOnceWith("/sw.js");
    if (state === "activated") {
      expect(input.save).toHaveBeenCalledExactlyOnceWith({ endpoint, p256dh: "BPv_", auth: "_w" });
    } else {
      expect(input.fetchKey).not.toHaveBeenCalled();
      expect(subscribe).not.toHaveBeenCalled();
      expect(input.save).not.toHaveBeenCalled();
    }
  });

  it.each(["p256dh", "auth"] as const)("does not save without the %s key", async (key) => {
    const { input, getKey } = setup({ permission: "granted" });
    const getDefaultKey = getKey.getMockImplementation();
    getKey.mockImplementation((name) => (name === key ? null : (getDefaultKey?.(name) ?? null)));
    await expect(subscribeToPush(input)).rejects.toThrow(
      "Push subscription is missing encryption keys",
    );
    expect(getKey.mock.calls).toEqual([["p256dh"], ["auth"]]);
    expect(input.save).not.toHaveBeenCalled();
  });

  it("leaves a failed save visible to the caller", async () => {
    const { input } = setup({ permission: "granted" });
    const error = new Error("Could not save subscription");
    input.save.mockRejectedValueOnce(error);
    await expect(subscribeToPush(input)).rejects.toBe(error);
    expect(input.save).toHaveBeenCalledExactlyOnceWith({ endpoint, p256dh: "BPv_", auth: "_w" });
  });
});
