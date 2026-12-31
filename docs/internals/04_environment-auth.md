# Environment authentication

[The environment](../../SECURITY.md) owns authorization. Neither a [relay](06_t3-connect.md)
login nor a socket handshake authorizes an RPC. Check each method in
[RpcAuthorization](../../apps/server/src/auth/RpcAuthorization.ts).

## Scoped sessions and delegation

- Exchange can only narrow grants. Ignore retired scopes, reject empty results before consuming
  a link and never expand stored grants on upgrade. Preserve legacy scopes alongside exact permissions.
- Issuing credentials requires `access:write` **and every delegated scope**, including guest reads.
  Revocation and Connect device approval need only `access:write`. Execution scopes already confer
  OS-user authority. Return raw credentials only on creation.
- Device keys group listings across environments but prove nothing about another host.
  Revoke only on confirmed hosts, covering all sessions bound to that key there.
- Invalid DPoP proofs never fall back to bearer. Keep RPC tickets proof-bound. Never put
  long-lived credentials in URLs. Only send upgrade headers on verified direct routes when
  pending connections can be cancelled on network change. Start ticket fallback concurrently.
  Plain pairings renew in place. CLI and Connect sessions cannot self-renew.
- Saving or using a secret reference requires `providers:manage` in addition to the method grant.
  Hide the picker without it. Plain typed answers need only the method grant.
- Saving project scripts requires both `settings:write` and
  `orchestration:operate` on every path. A scheduled task's gate script is a host command too:
  MCP `schedule_task` lets an agent set one only from a chat with full access, because the script
  runs unsandboxed as the server's user, and each timed run checks the access of the task and its
  bound chat, and the administrator's ceiling, again.
- **Same-machine links are the loopback exception.** A peer link may use a loopback address only
  when the server there proves it is on this machine and, where the operating system says, its
  port belongs to the expected login ([same-machine links](./05_remote.md#same-machine-links)).
  Finding servers sends no credential, and linking still spends a pairing code.
- **A linked environment id is claimed, not proven.** A peer link's client id binds the id the
  linking server sent at registration. Status reports are accepted only for that id, so the check
  is only as strong as the person's approval of the link.
- **`requests:answer` is answer-only and implicit nowhere.** It has no legacy parent, so a session
  holding only it never looks like `orchestration:operate` to an older client, and it is in neither
  the standard client scopes nor the MCP sets: the owner issues it on purpose
  (`t3 auth session issue --scope requests:answer`), and full clients already answer through
  `orchestration:operate`. No RPC accepts it. Its two HTTP endpoints take an option the prompt
  offers, or accept and decline for an approval, and refuse everything else: a typed answer is a
  message to the agent, which this credential must not be able to send. When two answers race, the
  loser is refused because the decider re-checks that the request is still pending under the
  per-thread lock, in the same transaction that commits the winner. The endpoint then re-reads the
  request's terminal status and reports it as already answered rather than parsing the error text.
  The panel listener is its own router, not a path filter or a reverse proxy in front of the main
  one. A filter exposes the app on the first route it misses, and a proxy makes every LAN peer
  arrive from loopback, which [`auth/utils.ts`](../../apps/server/src/auth/utils.ts) trusts as a
  local reverse proxy for forwarded headers. See [`PanelListener.ts`](../../apps/server/src/panel/PanelListener.ts).

## Non-standard principals

- [Guest shares](../../apps/server/src/guest/GuestShareService.ts) never authorize sessions, RPC,
  sockets or MCP. Require the active share and a hostname still served by Connect.
  Closing, replacing or archiving invalidates every token.
- [Outside MCP](../../apps/server/src/auth/McpOAuth.ts) uses PKCE and stateless registration.
  Reject this audience outside `/mcp` except dedicated [peer routes](05_remote.md#peer-links).
  Declare [tool access](../../apps/server/src/mcp/McpToolAccess.ts) and enforce thread-only access
  in handlers. Workflows choose their own modes, so mutations and webhook paths require the
  highest mode allowed here. Narrower callers may read runs.
- Local MCP credentials belong to one current provider session. Worktrees share discovery files.
  Never write credentials, arguments or environment settings there.
- `pull_request_create` pushes only from a repository someone added here. Its `checkout` must
  share a Git directory with a project of this environment, since the push uses the server's
  credentials.
- [Layout commands](../../apps/server/src/workspace/TaskFolders.ts) require human approval of
  exact text per project via a `terminal:operate` client. Recheck caller, policy, file and approval
  after waiting. Never run cleanup for a refused creation. Below Full access, agents get neither
  layout nor setup scripts. Missing threads and modes above the administrative ceiling fail closed.
- Below Full access keep Git hooks disabled throughout PR creation except for a human-approved
  push. Cover configured and file hooks, including known shim inputs. Recheck the digest immediately
  before push. Ask again on changes and fail on unreadable inputs. Isolate approved launchers outside
  checkouts and verify executability where supported. Approval covers named inputs only.
- [Elicitation](../../apps/server/src/mcp/McpClientInput.ts) can restart a sessionless tool.
  Consume the reply before side effects. Decline or cancellation always stops the push.
  Where the app asks the person, require their recorded one-use answer for that exact request
  and state. Never accept an adapter's substitute. Without elicitation keep hooks off.

### Desktop frontend selection

Only the [native picker](../../apps/desktop/src/window/DesktopFrontendPicker.ts) may grant bridge access
to a new source. Pin a canonical folder or origin plus worktree key. A port can change hands.
[Verify fresh proofs](../../apps/desktop/src/electron/FrontendServer.ts) for connections and assets.
Keep signing keys outside the served tree. The renderer may restore the bundled frontend.

### Reusable dev credential

The [dev token](../operations/00_development.md#reusable-dev-credential) grants admin access on
web dev servers only. Keep signing and revocation independent per host. Never fall back to it
after another credential fails.

## The environment is the filesystem boundary

`filesystem:read` covers the OS user's readable files. [Writes](../../apps/server/src/workspace/WorkspaceFileSystem.ts)
must stay under the workspace root after resolving symlinks.

[Signed assets](../../apps/server/src/assets/AssetAccess.ts) remain valid until expiry after revocation.
Recheck canonical file identity on serve. Only workspace HTML may load additional files beneath
its folder. Exclude hidden paths and links escaping the folder.
