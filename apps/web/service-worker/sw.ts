import { registerPushHandlers } from "./push";

// Opens the app from this device when its server can't be reached. Served as /sw.js, with
// OFFLINE_BUILD filled in by vite/offlineApp.ts.
declare const OFFLINE_BUILD: {
  readonly id: string;
  readonly entry: string;
  readonly files: ReadonlyArray<string>;
  readonly serverPaths: ReadonlyArray<string>;
};

const { id, entry, files, serverPaths } = OFFLINE_BUILD;
const worker = self as unknown as ServiceWorkerGlobalScope;
const CACHE_PREFIX = "t3code-app-";
const CACHE = CACHE_PREFIX + id;
const APP_PAGE = "/";
const SPLASH_LOGO = "/icon-192x192.png";
const PAGE_TIMEOUT_MS = 2_000;
const FILE_DESTINATIONS = new Set(["font", "script", "style", "worker"]);

const findSaved = (url: string, cacheName?: string) =>
  caches.match(url, { ignoreVary: true, ...(cacheName === undefined ? {} : { cacheName }) });

// A missing file comes back as the app page with status 200, so ok alone proves nothing. Only the
// hashed files of a build are served as immutable.
const isBuildFile = (response: Response) =>
  response.ok && (response.headers.get("Cache-Control") ?? "").includes("immutable");

const isAppFile = (response: Response) =>
  response.ok && !(response.headers.get("Content-Type") ?? "").startsWith("text/html");

async function saveFile(cache: Cache, url: string, accepts: (response: Response) => boolean) {
  const response = (await findSaved(url)) ?? (await fetch(url));
  if (!accepts(response)) throw new Error(`${url} is not on the server.`);
  await cache.put(url, response);
}

async function install() {
  const cache = await caches.open(CACHE);
  // The page is saved here and nowhere else, so it always matches the files saved with it.
  const page = await fetch(APP_PAGE, { cache: "no-store" });
  if (!page.ok || !(await page.clone().text()).includes(entry)) {
    throw new Error("The server has another build of the app.");
  }
  await cache.add(new Request(SPLASH_LOGO, { cache: "no-cache" }));
  await Promise.all(files.map((file) => saveFile(cache, file, isAppFile)));
  await cache.put(APP_PAGE, page);
  await worker.skipWaiting();
}

async function activate() {
  const names = await caches.keys();
  await Promise.all(
    names
      .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE)
      .map((name) => caches.delete(name)),
  );
  await worker.clients.claim();
}

async function openPage(request: Request) {
  const network = fetch(request);
  const timeout = new Promise<undefined>((resolve) => setTimeout(resolve, PAGE_TIMEOUT_MS));
  const response = await Promise.race([network, timeout]).catch(() => undefined);
  // A proxy such as Tailscale Serve answers 502 while the server behind it is down.
  if (response === undefined || response.status > 500) {
    return (await findSaved(APP_PAGE, CACHE)) ?? network;
  }
  return response;
}

async function loadFile(event: FetchEvent) {
  const { request } = event;
  const saved = await findSaved(request.url, CACHE);
  if (saved !== undefined) return saved;
  const response = await fetch(request);
  if (isBuildFile(response)) {
    const copy = response.clone();
    event.waitUntil(
      caches
        .open(CACHE)
        .then((cache) => cache.put(request.url, copy))
        .catch(() => undefined),
    );
  }
  return response;
}

const isServerPath = (pathname: string) =>
  serverPaths.some((path) => pathname === path || pathname.startsWith(`${path}/`));

registerPushHandlers(worker, isServerPath);

worker.addEventListener("install", (event) => event.waitUntil(install()));
worker.addEventListener("activate", (event) => event.waitUntil(activate()));

worker.addEventListener("fetch", (event) => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  if (request.method !== "GET" || origin !== worker.location.origin) return;
  if (request.mode === "navigate") {
    if (request.destination === "document" && !isServerPath(pathname)) {
      event.respondWith(openPage(request));
    }
  } else if (
    pathname === SPLASH_LOGO ||
    (pathname.startsWith("/assets/") && FILE_DESTINATIONS.has(request.destination))
  ) {
    event.respondWith(loadFile(event));
  }
});

// Files the page loaded before this worker took over never passed through it.
worker.addEventListener("message", (event) => {
  const urls: unknown = event.data?.loadedFiles;
  if (!Array.isArray(urls)) return;
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) =>
        Promise.allSettled(urls.map((url) => saveFile(cache, String(url), isBuildFile))),
      ),
  );
});
