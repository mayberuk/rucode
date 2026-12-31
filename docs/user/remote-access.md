# Remote access

On the host, [install and sign in to an agent](./install.md#providers) and keep the computer awake. Install the [mobile app](./install.md#mobile-app), use [app.t3.codes](https://app.t3.codes) or open RuCode on another desktop.

## T3 Connect

1. On the host, sign in under **Settings → Sharing & access** and enable **T3 Connect**. On a server run `t3 up` as your normal user, choose T3 Connect and follow the printed sign-in link on any device. Verify with `t3 status`.
2. Sign in to the same account on the other device. Check **Settings → Environments** for the host. If it fails, open [Details](./t3-connect-troubleshooting.md).
3. Keep the desktop app open or install the [background service](./background-service.md) for unattended use. On Windows and Linux with a system tray, **Settings → Labs → Keep running in tray** lets you close the last window.

### Add a machine without signing in on it

Run `t3 connect --for you@example.com` on the new host. **Verify the address first. Its owner can take control of this machine.** In your signed-in account menu → **T3 Connect**, compare the code with the terminal before choosing **Add machine**. Use `t3 connect request status` or `t3 connect request cancel`. Repeat if expired.

Rename a host in **Settings → Environments** or run `t3 environment name "Big Box"`.

### Approve new devices

By default any device signed into your account can connect. Enable **Require approval for new devices** in **Settings → Sharing & access**. Approve the code within ten minutes from an existing device or run `t3 auth connect-device approve <code>` on the host.

### More machines with T3 Chat

Free T3 Connect accounts can link up to **3 host machines** (phones and browsers don't count). Link a paid T3 Chat account from your account menu → **T3 Chat → Link T3 Chat** to raise the limit to **10** (Pro) or **100** (Premier).

## Pair over a LAN or private network

No account required. Only use plain HTTP on a trusted network. **Keep pairing links and codes private.**

1. On desktop enable **Settings → Sharing & access → Network access**, restart and create a one-time pairing link. On a CLI host use `t3 up --lan` or `t3 serve --lan` in the foreground, then `t3 pair`.
2. On the phone add an environment and choose **Scan QR code** or paste the link, then connect. On a computer open the pairing URL. For plain HTTP use the direct URL since [app.t3.codes](https://app.t3.codes) needs HTTPS.
3. After 30 days of inactivity, pair again. For a lost link, [revoke it and any unknown sessions](#manage-or-revoke-access) before making another.

### Reach one machine several ways

Desktop and mobile prefer direct LAN or Tailscale routes when reachable. **Even with T3 Connect, an automatic LAN route can use unencrypted HTTP.** On untrusted networks, turn off desktop **Network access** or [bind the background service to loopback](./background-service.md#local-network-access).

On a trusted network, allow RuCode through Windows Firewall if prompted. In **Settings → Environments**, use **Add route** or reorder routes. A route discovered through Connect still depends on that login. Choose **Pair directly** while connected for independent authentication. Signing out or switching accounts removes Connect routes from this device.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `t3 serve --tailscale-serve` or `t3 pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Put the web app on your phone's Home Screen

With Tailscale HTTPS on, your phone's browser can use the host without T3 Connect or an app store.

1. Install Tailscale on the phone and sign in to the same tailnet.
2. Open the host's `https://` address in the browser. On an iPhone, use Safari.
3. Add the page to the Home Screen: **Share → Add to Home Screen** on an iPhone, or **Install app** in the browser menu on Android.
4. Open RuCode from the new icon and pair there. On an iPhone, the icon doesn't share the browser's sign-in.

### Open the web app without a connection

A browser that has opened RuCode over HTTPS can open it again when the host is asleep, restarting or out of reach. You see your thread list and the chats that browser has already loaded, and RuCode reconnects by itself once the host answers. Messages can't be sent until then, and other pages, such as Settings, may need a connection.

If you lose a device, revoke it in **Settings → Sharing & access**. It can still show its saved chats until it next reaches the host. Then it asks to pair again and stops opening offline.

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

## Desktop-managed SSH

<<<<<<< ours
In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). RuCode downloads its runtime to `~/.t3/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically. If the host has the [background service](./background-service.md) running or set to start at login, the app waits for that service, and starts it if it stays stopped, instead of starting a server of its own. On a Mac, someone must be logged in there for the service to run.
||||||| base
In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). RuCode downloads its runtime to `~/.t3/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.
=======
Choose **Settings → Environments → Add environment → SSH** and enter a host or SSH alias. For Duo or 2FA on macOS/Linux enable SSH `ControlMaster` and connect from a terminal first.
>>>>>>> theirs

- On Linux x64/arm64 or Apple silicon macOS, the host downloads its runtime using `curl` or `wget` and `tar`. Without internet, preinstall the exact `t3` version requested on the host's `PATH` or use a previously cached matching release. Check `ssh user@host 'sh -lc "t3 --version; command -v claude codex"'`.
- Opening desktop on the host can replace the SSH server using the same RuCode home and interrupt work. Revoke sessions under **Sharing & access**.

## Browser on a remote environment

On desktop use **Servers** or **Forwarded ports** in the command palette to forward a remote port to localhost. On mobile long-press a localhost link or choose **Open on this device**. Turning off **Settings → Sharing & access → Preview tunnel** on the host disables both. Streamed tabs still work.

### Browser host setup

The first streamed tab downloads about 120 MB of Chromium. On minimal Linux or Ubuntu 23.10+, run `sudo t3 browser setup` once to install libraries, fonts and the sandbox profile. Run RuCode itself as a regular user.

## Link another environment

To let agents work across machines, open **Settings → Environments → Linked environments → Link** on the source. Select the target and access level. Links are one-way unless you choose **Also link … back**. They don't chain and expire after 30 idle days.

<<<<<<< ours
- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts. With **Full access**, linked agents can also read, write and edit notes, and create and comment on tracker issues. This includes **Full access** links you approved earlier.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.
- **A link that fails**: Ask an agent why a linked machine does not work. It can name the check that refused it.
- **Restarting a linked server**: An agent with Full access can restart it over a Full access link. The restart waits for running work to finish, and no new work starts there in the meantime. It gives up after 30 minutes unless you ask for longer (up to 4 hours), without stopping anything. To call it off, ask the agent that asked for it to cancel. If the machine being restarted is the one that agent runs on, it can do so only while its turn is still running: after that the machine takes no new messages until it has restarted or the wait has given up. To restart sooner, run `t3 service restart` on that machine, which stops running work. The other machine must run RuCode as a background service, which rules out Windows and a server run by the desktop app.
||||||| base
- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.
=======
The link and thread permissions both limit access. Below Full access, agents can modify only threads they start and skip project setup scripts. Prefer HTTPS or Tailscale. For a private LAN IP over plain HTTP, put the exact IP in `NO_PROXY` to keep credentials out of proxies. An encrypted link won't fall back to plain HTTP.
>>>>>>> theirs

### Read a linked machine's threads

Open a remote thread link to follow it read-only. Choose **Connect to interact** for files or actions.

### Continue a thread on another machine

<<<<<<< ours
A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files, plus the plan and brainstorm documents the agent keeps in the checkout's `.claude` folder. Running processes, such as terminals, dev servers and a provider session in progress, stay behind. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

A **No project** thread continues in its own new folder under **No project** on the other machine. Update RuCode on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.
||||||| base
A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

A **No project** thread continues in its own new folder under **No project** on the other machine. Update RuCode on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.
=======
Update both machines. Finish or stop subagents. On an idle thread choose **Continue on another machine** from the menu (long-press on mobile), select the destination and confirm. Choose **Add project and move** to clone a missing project.
>>>>>>> theirs

<<<<<<< ours
If the thread's branch is already checked out on the other machine at the same commit, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. A nested repository (a folder with its own Git history that is not a submodule) stays behind on the source machine, and the moved thread names it in a notice. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.
||||||| base
If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.
=======
The original becomes read-only. Recent messages travel with the thread. Recreate scheduled tasks on the destination.
>>>>>>> theirs

<<<<<<< ours
If the other machine has the thread's branch checked out at another commit, or that branch has commits of its own, the thread continues on a new branch named after it, such as `main-1a2b3c4d`, and the other machine's branch stays as it was. Outside **No project**, the thread's folder must be a Git repository with at least one commit.

A move is also refused while another thread or a dispatch run is working in the same checkout (a live run using the same worktree), while background subagents are still working, and for an archived thread. Let the work finish or stop it, then move the thread again.
||||||| base
If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. Outside **No project**, the thread's folder must be a Git repository with at least one commit.
=======
- **Git** needs a commit. A new worktree receives unpushed commits, edits and new files. Ignored files stay behind. Push first for transfers over 50 MB. An already checked-out branch gives you a detached checkout. A divergent destination branch can block the move.
- Commit and push submodule edits and changed Git LFS content first. Commit parent gitlink changes or avoid **Skip** on the destination. Stage LFS renames, copies and deletions. LFS files arrive as pointers and need Git LFS and a trusted endpoint. LFS inside submodules can't move.
- **No project** allows 10,000 entries and 50 MiB. Ignored files, `.env` variants and `node_modules` stay behind. Links, nested repositories, special files and incompatible names can block transfer.
- Subagent threads stay behind. Check the report for leftover work and `t3code/moved/…` branches. If limited by the link, open the destination and choose **Make it a normal thread** to lift those restrictions.
>>>>>>> theirs

<<<<<<< ours
Update RuCode on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Subagent threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.
||||||| base
Update RuCode on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.
=======
## Manage or revoke access
>>>>>>> theirs

In **Settings → Sharing & access** filter to the intended host first. Changes can affect every displayed environment. Revoke unused links and each session for a lost device. **Sign out all other clients** also ends unused pairing links and incoming machine links.

<<<<<<< ours
#### Return a thread

To bring a thread back to where it came from, move it back from the other machine the same way. The original thread opens again where it was left, with what was said since the move added to it, so only one copy is writable at a time. If the original checkout changed or its branch was rewritten in the meantime, the thread arrives in a new worktree instead, and RuCode shows why.

#### Personal and work servers on one machine

You can run two RuCode servers on the same computer, for example one for a personal account and one for a work account, and move threads between them. Link them by typing the other server's loopback address: in the link dialog choose **Another address…**, enter an address such as `http://127.0.0.1:<port>`, and paste a pairing code from that server. A machine picked from the list is never reached through a loopback address, because anything on this computer could answer as it.

A thread moved between the two arrives fenced when the link is below full access: its agent can change only what the other account started there and cannot use this server's links. Choose **Make it a normal thread** in the thread's notice to adopt it, and until you do the thread cannot be moved on.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.
||||||| base
Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.
=======
Use `t3 pair --scope orchestration:read` to limit access. Repeat `--scope` for additional permissions. Re-pair to change them. **Account → T3 Connect → Deregister** or `t3 connect unlink` removes the host from Connect. Separately paired devices retain access.
>>>>>>> theirs

For remote-only desktop use, disable **Settings → Environments → Local environment**.

## Guest links

Enable **Settings → Labs → Guest links** and T3 Connect on the online host. Choose **Share with guest** in the thread menu. The link works in one browser for 24 hours without sign-in.

**Guests see messages, files, reasoning and command output.** They can't browse the workspace or answer approvals. Review each proposed message and attachment before choosing **Send** (runs with the thread's permissions) or **Dismiss**. Choose **Stop sharing** in the thread or **Settings → Sharing & access → Shared threads** to revoke.

## Mobile notifications

Sign in to Connect on the phone and each host. Direct pairing alone doesn't deliver push alerts. Enable **Settings → Sharing & access → Publish agent activity** on each host (shares titles, models and status with the relay) and **Settings → Notifications → Device Notifications** on the phone.

Ordinary alerts are muted in the foreground. Android needs Google Play services. Reopen after a force-stop and check system **Agent alerts**. Enable **Live Activity Updates** on iOS, **Agent Live Updates** on Android 16+ or **Ongoing Agent Activity** on older Android.
