# Remote environments

Verify environment identity before sending credentials. Routes and repository matches are hints.
Never downgrade HTTPS or fall back to loopback;
[same-machine links](#same-machine-links) need proof first. Changing the route set revokes PR routing trust.
Reordering preserves it. Keep [identity repair state](../../apps/server/src/environment/ServerEnvironment.ts)
across competing initializers.

## Peer links

- [Peer calls](../../apps/server/src/peer/PeerLinks.ts) intersect `T3-Mode-Limit` with the target's grant.
  Namespace retry keys by caller because callers share one target session.
- Below Full access, preserve [linkOrigin](../../apps/server/src/mcp/linkOrigin.ts) through forks,
  children and spawns. Only same-origin threads may be changed. No project, settings, schedule
  or link changes. Skip setup and layout commands. Refuse launches requiring a layout.
  Even Full access needs [layout approval](04_environment-auth.md#non-standard-principals).
- Keep thread relay read-only. Only Full access can mint client pairing on the target.
  Enforce it there. Keep pairing human-triggered and check every delegated scope for new links.
- **Usage reads answer per machine, with no hub.** `POST /api/links/usage/read` returns one
  machine's usage ledger and limit readings. It is read-only and admitted through the same checks
  as the link thread routes: the link's own bearer, a link session, and the Linked environments
  setting on. A fleet view asks each linked peer directly and merges the answers, so no single
  machine has to be on for the others to be seen. A peer that does not answer is listed as offline
  with the time the link was last reached, instead of failing the whole view.

## Same-machine links

Two logins on one machine are two environments that can reach each other only on loopback, which
is otherwise never a route to another environment. Linking over it is allowed on proof:

- The public descriptor carries a
  [machine key](../../apps/server/src/environment/MachineKey.ts), a hash of the operating system's
  machine id that every login computes alike.
  [Discovery](../../apps/server/src/peer/SameMachineDiscovery.ts) probes loopback ports, sends no
  credential, and ignores development servers.
- The key is public, so anything on the machine can echo it. A link picked from discovery or from
  a link card must also find the shown login owning the port, and then has that login confirmed
  over the new link, or removes it.
- An address typed by hand has no shown login. It pins whichever login owns the port and whatever
  machine key the peer reports, which also keeps SSH port forwards working.
- The pins are stored with the link's token and checked again before the token is sent. macOS does
  not report a port's owner, so the machine key is the only check there.
- The login name is in authenticated server configuration only. The public descriptor reaches the
  LAN and the relay.

A linked server's environment id is the one it claimed at pairing. See
[SECURITY.md](../../SECURITY.md).

## Route traps

- Hosted pairing keeps the secret in the fragment and strips it from history.
- Chromium ignores PAC for loopback. Remote previews need fixed SOCKS5, renderer-issued media
  tickets per connection and no direct fallback. Tunnel loopback only, never link-local.
  Both listeners must verify the local OS user on Linux and macOS. Windows lacks that check.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops only servers it launched.
  Negotiate capabilities across versions. See [updates](07_server-updates.md).
