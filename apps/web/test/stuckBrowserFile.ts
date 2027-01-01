// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vitest reporters run outside any Effect runtime.
import * as NodeFS from "node:fs";
import type { Browser, Page } from "playwright";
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

const read = (path: string) => NodeFS.readFileSync(`/proc/${path}`, "utf8");
const freeMemory = () => /MemAvailable:\s+(\d+ kB)/.exec(read("meminfo"))?.[1];

/** CI logs are public, and arguments carry paths: print only Chromium's `--type`. */
function describeProcesses() {
  try {
    const stats = new Map(
      NodeFS.readdirSync("/proc").flatMap((pid) => {
        try {
          const [, name, rest] = /\((.*)\) (.*)/s.exec(read(`${pid}/stat`))!;
          return [[Number(pid), { name: name!, fields: rest!.split(" ") }] as const];
        } catch {
          return [];
        }
      }),
    );
    const isOurs = (pid: number): boolean =>
      pid === process.pid || (pid > 1 && isOurs(Number(stats.get(pid)?.fields[1])));
    const lines = [...stats].flatMap(([pid, { name, fields }]) => {
      if (!/chrom|headless/.test(name) || !isOurs(pid)) return [];
      try {
        const args = read(`${pid}/cmdline`);
        const type = /--type=([a-z-]+)/.exec(args)?.[1] ?? (args ? "browser" : "unknown");
        // /proc counts CPU time in hundredths of a second.
        const cpu = (Number(fields[11]) + Number(fields[12])) / 100;
        const memory = /VmRSS:\s+(\d+ kB)/.exec(read(`${pid}/status`))?.[1] ?? "none";
        return [`  ${type}: state ${fields[0]}, CPU ${cpu} s, memory ${memory}`];
      } catch {
        return [];
      }
    });
    return [`Free memory ${freeMemory()}. Browser processes:`, ...lines].join("\n");
  } catch {
    return "Browser processes: unavailable.";
  }
}

async function endStuckFile(module: TestModule, lastSeen: string) {
  const processes = describeProcesses();
  const page = pageRunning(module);
  const answers =
    page &&
    (await within(
      page.evaluate(() => true as const).catch((error) => String(error).split("\n")[0]!.trim()),
    ));
  const state =
    page === undefined
      ? "No open page is running it."
      : answers === true
        ? "Its page still answers, so it is waiting for something."
        : answers
          ? `Its page fails with "${answers}".`
          : "Its page does not answer, so its code is probably looping.";
  console.error(
    `Stuck: ${module.relativeModuleId} has reported nothing for ${SILENCE_LIMIT_MS / 1000} s. Last seen ${lastSeen}. ${state}\n${processes}`,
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
  const timers = new Map<string, { file: string; timer: NodeJS.Timeout }>();
  const lastFiles = new WeakMap<Page, string>();
  const browsers = new WeakSet<Browser>();
  // Vitest closes the browser after the run ends, which can leave files unfinished.
  let runEnded = false;
  const browserEnded = () => {
    if (runEnded || timers.size === 0) return;
    const files = [...timers.values()].map(({ file }) => file).join(", ");
    let free: string | undefined;
    try {
      free = freeMemory();
    } catch {
      free = "unknown";
    }
    console.error(`The browser process ended while running ${files}. Free memory ${free}.`);
  };
  const watchForCrash = (module: TestModule) => {
    try {
      const page = pageRunning(module);
      if (!page) return;
      if (!lastFiles.has(page)) {
        page.on("crash", () =>
          console.error(`Page crashed. Last file seen on it: ${lastFiles.get(page)}.`),
        );
      }
      lastFiles.set(page, module.relativeModuleId);
      const browser = page.context().browser();
      if (browser && !browsers.has(browser)) {
        browsers.add(browser);
        browser.on("disconnected", browserEnded);
      }
    } catch {
      // A reporter that throws fails the run, and this is only a log line.
    }
  };
  const progress = (module: TestModule, lastSeen: string) => {
    if (!module.project.config.browser.enabled) return;
    clearTimeout(timers.get(module.id)?.timer);
    timers.set(module.id, {
      file: module.relativeModuleId,
      timer: setTimeout(() => void endStuckFile(module, lastSeen), SILENCE_LIMIT_MS).unref(),
    });
    watchForCrash(module);
  };

  return {
    onTestRunStart: () => {
      runEnded = false;
    },
    onTestRunEnd: () => {
      runEnded = true;
    },
    onTestModuleQueued: (module) => progress(module, "importing"),
    onTestModuleCollected: (module) => progress(module, "before its first test"),
    onTestCaseReady: (test) => progress(test.module, `starting "${test.fullName}"`),
    onTestCaseResult: (test) => progress(test.module, `finishing "${test.fullName}"`),
    onTestModuleEnd: (module) => {
      clearTimeout(timers.get(module.id)?.timer);
      timers.delete(module.id);
    },
  };
}
