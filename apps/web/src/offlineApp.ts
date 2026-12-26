import { isElectron } from "./env";
import { isLoopbackHostname } from "./environments/primary/target";

// Installing saves about 180 files. They come from the browser's cache once the page has them.
const REGISTER_DELAY_MS = 5_000;

let requested = false;

/** Saves the app in this browser, so it opens when its server can't be reached. */
export function saveAppForOffline(): void {
  if (
    requested ||
    !import.meta.env.PROD ||
    isElectron ||
    // Absent on plain HTTP, except on loopback, where the server is this machine.
    !("serviceWorker" in navigator) ||
    isLoopbackHostname(window.location.hostname)
  ) {
    return;
  }
  requested = true;
  const { serviceWorker } = navigator;
  // A new build's worker starts without the files the previous one saved.
  serviceWorker.addEventListener("controllerchange", () => {
    serviceWorker.controller?.postMessage({
      loadedFiles: performance
        .getEntriesByType("resource")
        .map(({ name }) => name)
        .filter((name) => name.startsWith(`${window.location.origin}/assets/`)),
    });
  });
  setTimeout(() => {
    serviceWorker.register("/sw.js").catch(() => undefined);
  }, REGISTER_DELAY_MS);
}
