import { beforeEach, vi } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";
import type { StoreApi } from "zustand";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    /** Defined in vite.config.ts. Moves Playwright's mouse off the page. */
    resetPointer: () => Promise<void>;
    /** Defined in vite.config.ts. Presses the primary button where the mouse is, without releasing. */
    pointerDown: () => Promise<void>;
    /** Defined in vite.config.ts. Releases the primary button. */
    pointerUp: () => Promise<void>;
  }
}

// Files in one browser session share an origin, so storage a previous file persisted (a collapsed
// sidebar folder, say, or a cached server config) would seed this file's stores when they load.
// Setup runs before those imports.
localStorage.clear();
sessionStorage.clear();
// GT keeps the chosen language in a cookie, so one file's German reaches the next.
for (const cookie of document.cookie.split("; ")) {
  document.cookie = `${cookie.split("=")[0]}=; max-age=0; path=/`;
}
await Promise.all(
  (await indexedDB.databases()).map(
    ({ name }) =>
      new Promise<void>((resolve, reject) => {
        if (name === undefined) return resolve();
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      }),
  ),
);

// A file's tests share one module graph, so the app atom registry, the zustand stores and web
// storage keep what the last test put there. Random order then changes what each test starts with.
// Each is registered when a test file imports it: importing here would beat that file's vi.mock.
const storeResets = vi.hoisted(() => new Set<() => void>());
const atomResets = vi.hoisted(() => new Set<() => void>());
vi.mock("../src/rpc/atomRegistry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/rpc/atomRegistry")>();
  atomResets.add(() => actual.appAtomRegistry.reset());
  return actual;
});
vi.mock("zustand", async (importOriginal) => {
  const actual = await importOriginal<typeof import("zustand")>();
  type Store = Pick<StoreApi<unknown>, "setState" | "getInitialState">;
  // `create(init)` and the curried `create<T>()(init)` both end in one call with an initializer.
  const tracked = (make: (initializer: never) => Store) =>
    function build(initializer?: never): unknown {
      if (initializer === undefined) return build;
      const store = make(initializer);
      storeResets.add(() => store.setState(store.getInitialState(), true));
      return store;
    };
  return {
    ...actual,
    create: tracked(actual.create as never),
    createStore: tracked(actual.createStore as never),
  };
});

beforeEach(() => {
  for (const reset of atomResets) reset();
  for (const reset of storeResets) reset();
  // After the stores: a persisted one writes to storage when it is reset.
  localStorage.clear();
  sessionStorage.clear();
});

// Playwright's mouse outlives each test and each file, so whatever the next test mounts
// under its last position starts hovered. Registered here rather than in render() so tests
// that mount without it are covered too. Before each test, not after: a timed-out test keeps
// running and can move the mouse after its own afterEach.
beforeEach(async () => {
  await commands.resetPointer();
});

// The app initializes GT at startup; components using its hooks need the same here.
await import("../src/i18n/initializeI18n");
