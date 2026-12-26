import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { onTestFinished } from "vite-plus/test";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { render } from "./render";

type AppRouter = ReturnType<typeof getRouter>;

/**
 * Loads the code of the routes at `paths`. Await it at the top of a test file: a cold load can
 * outlast a test's time limit, which does not cover imports.
 */
export async function loadRoutes(...paths: ReadonlyArray<string>) {
  const router = getRouter(createMemoryHistory());
  const routes = new Set(paths.flatMap((path) => router.getMatchedRoutes(path).matchedRoutes));
  await Promise.all([...routes].map((route) => router.loadRouteChunk(route)));
}

/**
 * Keeps the next test from starting until `stack` is disposed. A timed-out test keeps running, and
 * if its app closes while the next one opens, their act() calls overlap and React stops rendering
 * for the rest of the file. Call it before adding anything to `stack`.
 */
export function finishTestAfter(stack: AsyncDisposableStack) {
  const { promise, resolve } = Promise.withResolvers<void>();
  stack.defer(resolve);
  onTestFinished(() => promise);
}

/**
 * Boots the whole app at `path`, with onboarding done. Install the fake environment first.
 * `beforeRender` gets the loaded router, for a test that watches where the first render goes.
 */
export async function openApp(path: string, beforeRender?: (router: AppRouter) => void) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  beforeRender?.(router);
  // AppRoot brings its own router.
  return { ...(await render(<AppRoot router={router} />, { router: false })), router };
}
