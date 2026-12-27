import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { onTestFinished, vi } from "vite-plus/test";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { environmentShell } from "~/state/shell";
import { ENVIRONMENT_ID } from "./fakeEnvironment";
import { render } from "./render";

type AppRouter = ReturnType<typeof getRouter>;

// Loaded while the test file imports: a cold load can outlast a test's time limit, which does not
// cover imports. Any file can be the first of a run to load a route, so none has to ask for it.
const allRoutes = getRouter(createMemoryHistory());
await Promise.all(
  Object.values(allRoutes.routesById).map((route) => allRoutes.loadRouteChunk(route)),
);

/**
 * Keeps the next test from starting until the returned function is called. A timed-out test keeps
 * running, and if its app closes while the next one opens, their act() calls overlap and React
 * stops rendering for the rest of the file.
 */
function holdTestOpen() {
  const { promise, resolve } = Promise.withResolvers<void>();
  onTestFinished(() => promise);
  return resolve;
}

/** Holds the test open until `stack` is disposed. Call it before adding anything to `stack`. */
export function finishTestAfter(stack: AsyncDisposableStack) {
  stack.defer(holdTestOpen());
}

/**
 * Boots the whole app at `path`, with onboarding done. Install the fake environment first.
 * `beforeRender` gets the loaded router, for a test that watches where the first render goes.
 * Returns once the environment has a thread list or refuses to connect: a file's first connection
 * can outlast the one second that vi.waitFor allows. The test does not end until the result is
 * disposed; `unmount` alone is not enough.
 */
export async function openApp(path: string, beforeRender?: (router: AppRouter) => void) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  beforeRender?.(router);
  // AppRoot brings its own router.
  const screen = stack.use(await render(<AppRoot router={router} />, { router: false }));
  await vi.waitUntil(
    () =>
      appAtomRegistry.get(environmentShell.hasSnapshotAtom(ENVIRONMENT_ID)) ||
      appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(ENVIRONMENT_ID)) === "error",
    { timeout: 10_000, message: "The environment never sent its thread list" },
  );
  const owned = stack.move();
  return { ...screen, router, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}
