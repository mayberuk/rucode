import type { CDPSession, Page } from "playwright";
import type { Reporter, TestModule } from "vite-plus/test/node";

/** Longer than any healthy silence: a test and each of its hooks stop at 15 s. */
const SILENCE_LIMIT_MS = 180_000;
const REPLY_LIMIT_MS = 5_000;

const within = <T>(work: Promise<T>) =>
  Promise.race([
    work.catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(resolve, REPLY_LIMIT_MS, undefined)),
  ]);

interface PageDebugger {
  readonly session: CDPSession;
  readonly scripts: Map<string, string>;
}

/** Attached before a file runs: a page already in an endless loop cannot turn its debugger on. */
async function attachDebugger(page: Page): Promise<PageDebugger> {
  const session = await page.context().newCDPSession(page);
  const scripts = new Map<string, string>();
  session.on("Debugger.scriptParsed", ({ scriptId, url }) => {
    scripts.set(scriptId, url.replace(/^https?:\/\/[^/]+|\?.*$/g, ""));
  });
  await session.send("Debugger.enable");
  return { session, scripts };
}

function callStack({ session, scripts }: PageDebugger) {
  return new Promise<string>((resolve, reject) => {
    session.once("Debugger.paused", ({ callFrames }) =>
      resolve(
        callFrames
          .slice(0, 30)
          .map(
            ({ functionName, location }) =>
              `    at ${functionName || "(anonymous)"} (${scripts.get(location.scriptId)}:${location.lineNumber + 1})`,
          )
          .join("\n"),
      ),
    );
    session.send("Debugger.pause").catch(reject);
  });
}

/**
 * Names a browser test file that stops reporting, prints what its page is running and ends the
 * run. Test timeouts cannot: they run inside the page, so an endless loop stops them too, and
 * none covers a file that is still importing.
 */
export function stuckBrowserFileReporter(): Reporter {
  const timers = new Map<string, NodeJS.Timeout>();
  const debuggers = new Map<Page, Promise<PageDebugger>>();

  const pagesOf = (module: TestModule) => {
    const provider = module.project.browser?.provider as { pages?: Map<string, Page> } | undefined;
    return [...(provider?.pages?.values() ?? [])];
  };
  const report = async (module: TestModule, lastSeen: string) => {
    const pages = pagesOf(module);
    const answers = await Promise.all(pages.map((page) => within(page.evaluate(() => true))));
    const frozen = pages.filter((_, index) => answers[index] !== true);
    const stacks = await Promise.all(
      frozen.map((page) =>
        within(Promise.resolve(debuggers.get(page)).then((it) => callStack(it!))),
      ),
    );
    console.error(
      [
        `Stuck: ${module.relativeModuleId} has reported nothing for ${SILENCE_LIMIT_MS / 1000} s. Last seen ${lastSeen}.`,
        `${frozen.length} of ${pages.length} test pages do not answer.`,
        ...stacks.map((stack) => stack ?? "    (no call stack)"),
      ].join("\n"),
    );
    await Promise.all((frozen.length > 0 ? frozen : pages).map((page) => within(page.close())));
  };
  const progress = (module: TestModule, lastSeen: string) => {
    if (!module.project.config.browser.enabled) return;
    clearTimeout(timers.get(module.id));
    timers.set(
      module.id,
      setTimeout(() => void report(module, lastSeen), SILENCE_LIMIT_MS),
    );
  };

  return {
    onTestModuleQueued: (module) => {
      progress(module, "importing");
      for (const page of pagesOf(module)) {
        if (debuggers.has(page)) continue;
        const attached = attachDebugger(page);
        attached.catch(() => {});
        debuggers.set(page, attached);
      }
    },
    onTestModuleCollected: (module) => progress(module, "before its first test"),
    onTestCaseReady: (test) => progress(test.module, `starting "${test.fullName}"`),
    onTestCaseResult: (test) => progress(test.module, `finishing "${test.fullName}"`),
    onTestModuleEnd: (module) => {
      clearTimeout(timers.get(module.id));
      timers.delete(module.id);
    },
  };
}
