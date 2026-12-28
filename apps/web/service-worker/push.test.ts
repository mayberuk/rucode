import { describe, expect, it, vi } from "vite-plus/test";

import { registerPushHandlers } from "./push";

const origin = "https://app.example";
const payload = {
  id: "card-1",
  title: "Review the plan",
  body: "Two choices",
  path: "/needs-you?question=local%3Acard-1",
};

function setup(windows: readonly unknown[] = []) {
  const showNotification = vi.fn(async (_title: string, _options: NotificationOptions) => {});
  const matchAll = vi.fn(
    async (_options: { type: string; includeUncontrolled: boolean }) => windows,
  );
  const openWindow = vi.fn(async (_path: string) => null);
  const worker = Object.assign(new EventTarget(), {
    location: new URL(origin),
    registration: { showNotification },
    clients: { matchAll, openWindow },
  });
  registerPushHandlers(
    worker as unknown as Parameters<typeof registerPushHandlers>[0],
    (path) => path === "/api" || path.startsWith("/api/"),
  );

  function dispatch(type: string, fields: Record<string, unknown>) {
    const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
    worker.dispatchEvent(Object.assign(new Event(type), fields, { waitUntil }));
    expect(waitUntil).toHaveBeenCalledTimes(1);
    return waitUntil.mock.calls[0]![0];
  }

  return {
    showNotification,
    matchAll,
    openWindow,
    push: (json?: () => unknown) => dispatch("push", { data: json ? { json } : null }),
    async click(data: unknown) {
      const close = vi.fn();
      await dispatch("notificationclick", { notification: { data, close } });
      expect(close).toHaveBeenCalledExactlyOnceWith();
    },
  };
}

describe("Chief push worker", () => {
  it("shows once per push and keeps the same replacement tag across updates", async () => {
    const worker = setup();
    await worker.push(() => payload);
    await worker.push(() => ({ ...payload, body: "One choice left" }));
    await worker.push(() => ({ ...payload, id: "card-2" }));

    expect(worker.showNotification.mock.calls).toEqual([
      ["Review the plan", { tag: "card-1", body: "Two choices", data: { path: payload.path } }],
      ["Review the plan", { tag: "card-1", body: "One choice left", data: { path: payload.path } }],
      ["Review the plan", { tag: "card-2", body: "Two choices", data: { path: payload.path } }],
    ]);
  });

  it("keeps the push event alive until the notification is shown", async () => {
    const worker = setup();
    let show!: () => void;
    const delivery = new Promise<void>((resolve) => {
      show = resolve;
    });
    worker.showNotification.mockReturnValueOnce(delivery);

    const work = worker.push(() => payload);
    expect(await Promise.race([work, Promise.resolve("pending")])).toBe("pending");
    show();
    await expect(work).resolves.toBeUndefined();
  });

  it.each([
    { name: "absent data", json: undefined },
    {
      name: "unparseable data",
      json: () => {
        throw new SyntaxError("Invalid JSON");
      },
    },
    { name: "non-object JSON", json: () => null },
  ])("shows Chief and opens home for $name", async ({ json }) => {
    const worker = setup();
    await worker.push(json);
    expect(worker.showNotification).toHaveBeenCalledExactlyOnceWith("Chief", {
      data: { path: "/" },
    });
    await worker.click(worker.showNotification.mock.calls[0]?.[1].data);
    expect(worker.openWindow).toHaveBeenCalledExactlyOnceWith("/");
  });

  it("shows Chief and opens home when the title is whitespace", async () => {
    const worker = setup();
    await worker.push(() => ({ ...payload, title: "   " }));
    expect(worker.showNotification).toHaveBeenCalledExactlyOnceWith("Chief", {
      tag: "card-1",
      body: "Two choices",
      data: { path: "/" },
    });
    await worker.click(worker.showNotification.mock.calls[0]?.[1].data);
    expect(worker.openWindow).toHaveBeenCalledExactlyOnceWith("/");
  });

  it("keeps a readable title and id when the payload is incomplete", async () => {
    const worker = setup();
    await worker.push(() => ({ ...payload, body: null }));
    expect(worker.showNotification).toHaveBeenCalledExactlyOnceWith("Review the plan", {
      tag: "card-1",
      data: { path: "/" },
    });
  });

  it.each([
    ["absolute URL", "https://app.example/needs-you"],
    ["relative URL", "needs-you"],
    ["network-path reference", "//outside.example/needs-you"],
    ["backslash", "/\\outside.example/needs-you"],
    ["embedded control", "/\t/outside.example"],
    ["server path", "/api/chief"],
    ["invalid path type", 42],
  ])("keeps the title and opens home for a %s", async (_name, path) => {
    const worker = setup();
    await worker.push(() => ({ ...payload, path }));
    expect(worker.showNotification).toHaveBeenCalledExactlyOnceWith("Review the plan", {
      tag: "card-1",
      body: "Two choices",
      data: { path: "/" },
    });
    await worker.click(worker.showNotification.mock.calls[0]?.[1].data);
    expect(worker.openWindow).toHaveBeenCalledExactlyOnceWith("/");
  });

  it("shows the question and opens its Chief chat from the server push payload", async () => {
    const worker = setup();
    const path = "/local/chief";
    await worker.push(() => ({
      id: "card-1",
      workspace: "workspace",
      question: "Merge now?",
      path,
    }));
    expect(worker.showNotification).toHaveBeenCalledExactlyOnceWith("Chief", {
      tag: "card-1",
      body: "Merge now?",
      data: { path },
    });
    await worker.click(worker.showNotification.mock.calls[0]?.[1].data);
    expect(worker.openWindow).toHaveBeenCalledExactlyOnceWith(path);
  });

  it("opens the notification route when there is no open app window", async () => {
    const worker = setup();
    await worker.click({ path: payload.path });
    expect(worker.matchAll).toHaveBeenCalledExactlyOnceWith({
      type: "window",
      includeUncontrolled: true,
    });
    expect(worker.openWindow).toHaveBeenCalledExactlyOnceWith(payload.path);
  });

  it.each([
    { name: "still on another page", loadedPath: "/", shownPath: "/" },
    { name: "still on the requested page", loadedPath: payload.path, shownPath: payload.path },
    { name: "moved away in-app", loadedPath: payload.path, shownPath: "/local/thread-1" },
  ])("focuses and navigates an existing window $name", async ({ loadedPath, shownPath }) => {
    // Like WindowClient, url keeps the loaded address while in-app routing changes what is shown.
    const window = {
      url: origin + loadedPath,
      shownPath,
      focus: vi.fn(async () => window),
      navigate: vi.fn(async (path: string) => {
        window.url = origin + path;
        window.shownPath = path;
        return window;
      }),
    };
    const worker = setup([window]);
    await worker.click({ path: payload.path });
    expect(window.focus).toHaveBeenCalledExactlyOnceWith();
    expect(window.navigate).toHaveBeenCalledExactlyOnceWith(payload.path);
    expect(window.shownPath).toBe(payload.path);
    expect(worker.openWindow).not.toHaveBeenCalled();
  });

  it("opens the route if navigating the existing window gives no window back", async () => {
    const window = {
      url: origin + "/",
      focus: vi.fn(async () => window),
      navigate: vi.fn(async (_path: string) => null),
    };
    const worker = setup([window]);
    await worker.click({ path: payload.path });
    expect(window.navigate).toHaveBeenCalledExactlyOnceWith(payload.path);
    expect(worker.openWindow).toHaveBeenCalledExactlyOnceWith(payload.path);
  });

  it.each(["focus", "navigate"] as const)(
    "opens the route if the existing window cannot %s",
    async (operation) => {
      const window = {
        url: origin + "/",
        focus: vi.fn(async () => window),
        navigate: vi.fn(async (_path: string) => window),
      };
      window[operation].mockRejectedValueOnce(new Error("Window closed"));
      const worker = setup([window]);
      await worker.click({ path: payload.path });
      expect(window.focus).toHaveBeenCalledExactlyOnceWith();
      expect(window.navigate.mock.calls).toEqual(operation === "navigate" ? [[payload.path]] : []);
      expect(worker.openWindow).toHaveBeenCalledExactlyOnceWith(payload.path);
    },
  );

  it("validates a previously stored click target before opening it", async () => {
    const worker = setup();
    await worker.click({ path: "//outside.example/needs-you" });
    expect(worker.openWindow).toHaveBeenCalledExactlyOnceWith("/");
  });
});
