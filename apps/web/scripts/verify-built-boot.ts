// oxlint-disable effecttsgo/node-builtin-import -- plain Node script CI runs against the built client.
// Boots the built web client in headless Chromium and fails if it reaches showBootError, then opens
// it again from its service worker with the server stopped.
// Source-level browser tests never run the production chunk graph, where boot breaks hide.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { type Browser, chromium } from "playwright";

const distDir = NodeURL.fileURLToPath(new URL("../dist/", import.meta.url));
const origin = "http://t3-boot.test";
const timeoutMs = 60_000;

if (!NodeFS.existsSync(NodePath.join(distDir, "index.html"))) {
  console.error(`No web build at ${distDir}. Run the web build first.`);
  process.exit(1);
}

// Static files with an SPA fallback, as the server serves them, and no API.
function distFile(pathname: string): string | undefined {
  if (pathname.startsWith("/api/") || pathname.startsWith("/.well-known/")) return undefined;
  const file = NodePath.join(distDir, decodeURIComponent(pathname));
  const isAsset =
    file.startsWith(distDir) && NodeFS.statSync(file, { throwIfNoEntry: false })?.isFile();
  return isAsset ? file : NodePath.join(distDir, "index.html");
}

/** Installs the worker from a real server on loopback, stops that server and opens the app. */
async function opensWithoutServer(browser: Browser): Promise<boolean> {
  const types: Record<string, string> = { ".css": "text/css", ".html": "text/html" };
  const server = NodeHttp.createServer((request, response) => {
    const file = distFile(new URL(request.url ?? "/", origin).pathname);
    if (file === undefined) return response.writeHead(503).end();
    const type = types[NodePath.extname(file)] ?? "text/javascript";
    return response.writeHead(200, { "Content-Type": type }).end(NodeFS.readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  const context = await browser.newContext({ baseURL: `http://127.0.0.1:${port}` });
  const page = await context.newPage();
  await page.goto("/third-party-licenses.json");
  await page.evaluate(async () => {
    const environment = { environmentId: "00000000-0000-4000-8000-000000000000", label: "Boot" };
    localStorage.setItem("t3code:primary-signed-in:v1", "true");
    localStorage.setItem("t3code:primary-environment:v1", JSON.stringify(environment));
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
  });
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));

  const missing: string[] = [];
  page.on("requestfailed", (request) => {
    if (request.resourceType() === "script") missing.push(new URL(request.url()).pathname);
  });
  await page.goto("/");
  await page.waitForSelector("#root > :not(#boot-shell), #boot-error-reload", {
    timeout: timeoutMs,
  });
  const opened = (await page.locator("#boot-error-reload").count()) === 0 && missing.length === 0;
  if (!opened) console.error("The built web client did not open without a server.", missing);
  return opened;
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
<<<<<<< ours
    const file = distFile(url.pathname);
    return file === undefined ? route.fulfill({ status: 503 }) : route.fulfill({ path: file });
||||||| base
    const file = NodePath.join(distDir, decodeURIComponent(url.pathname));
    const isAsset =
      file.startsWith(distDir) && NodeFS.statSync(file, { throwIfNoEntry: false })?.isFile();
    if (isAsset) return route.fulfill({ path: file });
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/.well-known/")) {
      return route.fulfill({ status: 503 });
    }
    return route.fulfill({ path: NodePath.join(distDir, "index.html") });
=======
    const file = NodePath.join(distDir, decodeURIComponent(url.pathname));
    const isAsset =
      file.startsWith(distDir) && NodeFS.statSync(file, { throwIfNoEntry: false })?.isFile();
    if (isAsset) return route.fulfill({ path: file });
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/.well-known/")) {
      // A 503 makes the client retry for 15 seconds. This fixture never has a server.
      return route.fulfill({ status: 500 });
    }
    return route.fulfill({ path: NodePath.join(distDir, "index.html") });
>>>>>>> theirs
  });

  await page.goto(`${origin}/`);
  // React replaces the static #boot-shell splash when it mounts; showBootError fills it instead.
  const settled = await page.waitForSelector("#root > :not(#boot-shell), #boot-error-reload", {
    timeout: timeoutMs,
  });

  if (await settled.evaluate((node) => node.id === "boot-error-reload")) {
    console.error("The built web client failed to boot:");
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    console.log("The built web client booted and mounted React.");
    if (await opensWithoutServer(browser)) {
      console.log("The built web client opened again without a server.");
    } else {
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}
