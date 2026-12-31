# Connection runtime

- Only the [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) retries transport.
  Connect a better route before replacing a live one. Probe first on network changes.
  After suspension a socket can die silently, so a slow probe may race a replacement.
- Phone timers can stop at backgrounding. Send urgent updates on AppState changes.
  Suspend retries unless [background work](../../packages/client-runtime/src/connection/backgroundUse.ts)
  still needs the host.
- Keep connection health separate from subscription freshness. HTTP renewal failures and
  in-flight uploads are independent of sockets. Restore subscriptions on reconnect.
  Never replay mutations automatically.
- Disconnect preserves drafts, credentials and caches. Explicit removal clears them.
  Account changes must spare independent pairings. Only a listing authenticated as the
  current account may drop absent Connect routes. Preserve explicit removals across refresh.
- Exclude connecting or retrying `alwaysOn: false` machines from fleet waits when another host
  can connect. Keep explicit opens and blocked connections visible.
  Missing means always on for waits. Automatic downloads require explicit true.

## Replay and retention

Shell snapshots omit threads. Archive also emits `thread.removed`. Verify deletion before
destroying data or worktrees. Send ancestors before children or replace the chain with a snapshot.

Commit applied state, sequence and `eventLogId` together. Restores reuse sequence numbers.
Prevent cancelled or older scopes from overwriting newer data.

A subscription keeps a provider alive. [Background reads](../../packages/client-runtime/src/state/environmentThreads.ts)
use bounded HTTP. Skip active readers, wait for pending saves and check freshness at write time.
Preserve loaded history when refreshing the latest page.

## Opening the web app without its server

- [`sw.ts`](../../apps/web/service-worker/sw.ts) saves the page only while it installs, together with
  the files of the same build. Saving it from a navigation as well would pair one build's page with
  another build's files, and a missing file answers with the page and status 200.
- Navigations go to the network first. A saved page that came first would hold every browser one
  build behind the server it talks to.
- Being signed in is remembered, not proved, so
  [`auth.ts`](../../apps/web/src/environments/primary/auth.ts) asks again once the server answers,
  after opening and after every lost connection, because a dropped socket never says it was revoked.
  The memory is dropped as soon as the server says no: it is all that keeps saved chats from opening
  on a device whose access was revoked.
- Taking this feature out, or rolling back past it, needs a `/sw.js` that unregisters itself. A
  browser keeps its installed worker when the file is gone, and that worker keeps opening the build
  it saved whenever the server is down.
- The primary's environment id is not in the connection catalog, so
  [`platform.ts`](../../apps/web/src/connection/platform.ts) registers the last one it saw. If
  another environment answers, the page reloads. Swapping registrations in place would remove the
  old environment, and with it that environment's cached chats and drafts.
