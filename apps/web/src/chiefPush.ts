import { browserClientOs } from "./connection/clientMetadata";
import { base64Bytes } from "./lib/base64";

interface ChiefPushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

function encodeKey(buffer: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function waitForActivation(worker: ServiceWorker): Promise<boolean> {
  return new Promise((resolve) => {
    function stateChanged() {
      const { state } = worker;
      if (state !== "activated" && state !== "redundant") return;
      worker.removeEventListener("statechange", stateChanged);
      resolve(state === "activated");
    }
    worker.addEventListener("statechange", stateChanged);
    stateChanged();
  });
}

export function pushAvailability() {
  if (typeof navigator === "undefined") return "unsupported";
  const { standalone } = navigator as Navigator & { standalone?: boolean };
  if (
    browserClientOs(navigator) === "iOS" &&
    !standalone &&
    !globalThis.matchMedia?.("(display-mode: standalone)").matches
  ) {
    return "not-installed";
  }

  if (
    !navigator.serviceWorker ||
    typeof PushManager === "undefined" ||
    typeof Notification === "undefined"
  ) {
    return "unsupported";
  }

  return "available";
}

export async function subscribeToPush(input: {
  fetchKey: () => Promise<string>;
  save: (subscription: ChiefPushSubscription) => Promise<void>;
}): Promise<"subscribed" | "denied" | "not-installed" | "unsupported"> {
  const availability = pushAvailability();
  if (availability !== "available") return availability;
  let permission = Notification.permission;
  if (permission === "default") {
    if (navigator.userActivation?.isActive === false) return "denied";
    permission = await Notification.requestPermission();
  }
  if (permission !== "granted") return "denied";

  // The offline app defers installing this worker, so an early press must register it too.
  const registration = await navigator.serviceWorker.register("/sw.js").catch(() => null);
  if (!registration) return "unsupported";
  const worker = registration.active ?? registration.waiting ?? registration.installing;
  if (!worker || !(await waitForActivation(worker))) return "unsupported";

  const publicKey = (await input.fetchKey()).replaceAll("-", "+").replaceAll("_", "/");
  const applicationServerKey = base64Bytes(publicKey);
  const options = { applicationServerKey, userVisibleOnly: true };
  const { pushManager } = registration;
  const subscription = await pushManager.subscribe(options).catch(async (error: unknown) => {
    if (!(error instanceof DOMException) || error.name !== "InvalidStateError") throw error;

    const existing = await pushManager.getSubscription();
    if (!existing) throw error;
    const existingKey = existing.options.applicationServerKey;
    if (
      existingKey &&
      existingKey.byteLength === applicationServerKey.byteLength &&
      new Uint8Array(existingKey).every((byte, index) => byte === applicationServerKey[index])
    ) {
      throw error;
    }

    await existing.unsubscribe();
    return pushManager.subscribe(options);
  });
  const p256dh = subscription.getKey("p256dh");
  const auth = subscription.getKey("auth");
  if (!p256dh || !auth) throw new Error("Push subscription is missing encryption keys");

  await input.save({
    endpoint: subscription.endpoint,
    p256dh: encodeKey(p256dh),
    auth: encodeKey(auth),
  });
  return "subscribed";
}
