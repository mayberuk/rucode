export interface PushPayload {
  id: string;
  workspace: string | null;
  question: string;
  path: string;
}

type PushWorker = Pick<
  ServiceWorkerGlobalScope,
  "addEventListener" | "clients" | "location" | "registration"
>;

function readData(
  data: PushMessageData | null,
): Partial<Record<keyof PushPayload | "title" | "body", unknown>> {
  try {
    const value: unknown = data?.json();
    return value !== null && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

export function registerPushHandlers(
  worker: PushWorker,
  isServerPath: (path: string) => boolean,
): void {
  const { origin } = worker.location;
  function appPath(value: unknown): string {
    if (
      typeof value !== "string" ||
      !value.startsWith("/") ||
      value.startsWith("//") ||
      value.includes("\\") ||
      /[\t\n\r]/.test(value)
    ) {
      return "/";
    }
    const url = new URL(value, origin);
    return url.origin === origin && !isServerPath(url.pathname) ? value : "/";
  }

  async function openApp(path: string) {
    const windows = await worker.clients.matchAll({ type: "window", includeUncontrolled: true });
    const window = windows.find((client) => {
      const url = new URL(client.url);
      return url.origin === origin && !isServerPath(url.pathname);
    });
    if (window) {
      try {
        const focused = await window.focus();
        if (await focused.navigate(path)) return;
      } catch {
        // The window can close between listing it and bringing it to the foreground.
      }
    }
    await worker.clients.openWindow(path);
  }

  worker.addEventListener("push", (event) => {
    const { id, title, body, question, path } = readData(event.data);
    const tag = typeof id === "string" && id.trim() ? id : undefined;
    const heading = typeof title === "string" && title.trim() ? title : undefined;
    const text =
      typeof question === "string" ? question : typeof body === "string" ? body : undefined;
    const target =
      tag && (typeof question === "string" || (heading && text !== undefined))
        ? appPath(path)
        : "/";
    event.waitUntil(
      worker.registration.showNotification(heading ?? "Chief", {
        ...(tag === undefined ? {} : { tag }),
        ...(text === undefined ? {} : { body: text }),
        data: { path: target },
      }),
    );
  });

  worker.addEventListener("notificationclick", (event) => {
    const data: unknown = event.notification.data;
    const path =
      data !== null && typeof data === "object" && "path" in data ? data.path : undefined;
    event.notification.close();
    event.waitUntil(openApp(appPath(path)));
  });
}
