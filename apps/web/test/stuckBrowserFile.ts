import type { Page } from "playwright";
import type { Reporter, TestModule } from "vite-plus/test/node";

/** Longer than any healthy silence: a test and each of its hooks stop at 15 s. */
const SILENCE_LIMIT_MS = 180_000;
const REPLY_LIMIT_MS = 5_000;

const within = <T>(work: Promise<T>) =>
  Promise.race([
    work.catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(resolve, REPLY_LIMIT_MS, undefined)),
  ]);

/** Vitest loads each test file in an iframe whose address carries the file's path. */
function pageRunning(module: TestModule) {
  const provider = module.project.browser?.provider as { pages?: Map<string, Page> } | undefined;
  return [...(provider?.pages?.values() ?? [])].find(
    (page) =>
      !page.isClosed() &&
      page
        .frames()
        .some((frame) => URL.parse(frame.url())?.searchParams.get("iframeId") === module.moduleId),
  );
}

async function endStuckFile(module: TestModule, lastSeen: string) {
  const page = pageRunning(module);
  const answers = page && (await within(page.evaluate(() => true)));
  const state =
    page === undefined
      ? "No open page is running it."
      : answers
        ? "Its page still answers, so it is waiting for something."
        : "Its page does not answer, so its code is probably looping.";
  console.error(
    `Stuck: ${module.relativeModuleId} has reported nothing for ${SILENCE_LIMIT_MS / 1000} s. Last seen ${lastSeen}. ${state}`,
  );
  if (page) await within(page.close());
}

/**
 * Names a browser test file that stops reporting and ends the run. Test timeouts cannot: they run
 * inside the page, so an endless loop stops them too, and none covers a file still importing.
 *
 * Do not attach a debugger for a call stack: a page keeps every finished file's scripts while one
 * is on, which ran CI out of time.
 */
export function stuckBrowserFileReporter(): Reporter {
  const timers = new Map<string, NodeJS.Timeout>();
  const progress = (module: TestModule, lastSeen: string) => {
    if (!module.project.config.browser.enabled) return;
    clearTimeout(timers.get(module.id));
    timers.set(
      module.id,
      setTimeout(() => void endStuckFile(module, lastSeen), SILENCE_LIMIT_MS).unref(),
    );
  };

  return {
    onTestModuleQueued: (module) => progress(module, "importing"),
    onTestModuleCollected: (module) => progress(module, "before its first test"),
    onTestCaseReady: (test) => progress(test.module, `starting "${test.fullName}"`),
    onTestCaseResult: (test) => progress(test.module, `finishing "${test.fullName}"`),
    onTestModuleEnd: (module) => {
      clearTimeout(timers.get(module.id));
      timers.delete(module.id);
    },
  };
}
