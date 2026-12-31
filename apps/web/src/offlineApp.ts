import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "./state/presentation";
import { isElectron } from "./env";
import { confirmPrimarySession } from "./environments/primary";
import { isLoopbackHostname } from "./environments/primary/target";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "./state/primaryEnvironment";

// Most files to save come from the browser's own cache once the page has loaded them.
const REGISTER_DELAY_MS = 5_000;

const primaryConnectedAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  return (
    environmentId !== null &&
    get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected"
  );
});

let requested = false;

/** Saves the app in this browser, so it opens when its server can't be reached. */
export function saveAppForOffline(): void {
  if (
    requested ||
    !import.meta.env.PROD ||
    // `dev --share --built` rebuilds on every change.
    import.meta.env.VITE_RELEASE_CHANNEL === "dev" ||
    isElectron ||
    // Absent on plain HTTP, except on loopback, where the server is this machine.
    !("serviceWorker" in navigator) ||
    isLoopbackHostname(window.location.hostname)
  ) {
    return;
  }
  requested = true;
  appAtomRegistry.subscribe(
    primaryConnectedAtom,
    (connected) => {
      if (!connected) confirmPrimarySession();
    },
    { immediate: true },
  );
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
