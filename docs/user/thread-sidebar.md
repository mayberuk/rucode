# Working with threads

## Start a thread

Choose **New thread** and a project. On web or desktop, Shift-click to use the current project. Mobile reuses the last project unless you turn off **Settings → General → Use last project**.

Threads in one checkout share files and a branch. Choose **New worktree** for isolation, or **New thread in this worktree** in the branch toolbar to share one. On web and desktop, Shift-click several models in a new Git thread to give each the same prompt in its own worktree.

Press `Cmd/Ctrl+Enter` to send and open another draft or, from an idle thread, advance to the next thread. Add Shift if that's already your send shortcut.

### Start without a project

Pick **No project** (`mod+alt+n` on web or desktop). **Turn into project** keeps the scratch folder in place. Use [Git actions](./source-control.md#show-git-actions) → **Initialize Git** for version control. Deleting the thread leaves its folder under `~/.t3/scratch`. Scratch threads aren't available inside a Git-managed RuCode data directory.

## Move or repair a thread

Choose **Move to project…** on an idle thread. The conversation and link follow you. Files stay behind. [Moving between machines](./remote-access.md#continue-a-thread-on-another-machine) can transfer files too.

For a missing workspace, restore it and choose **Check again**, **Choose folder** for a worktree, or **Continue without project** for an empty folder. **Change project folder** affects every thread using that project folder.

## Find and organize work

- Search by title, branch, PR, project or message with `Cmd/Ctrl+K` or mobile thread search. Quote an exact phrase. Missing results? On web or desktop check **Projects → All environments** beside Search. Drag the left window edge to restore a hidden sidebar.
- **Copy reference** prefers the PR. Use **Copy link** (**Copy thread** on mobile) for the conversation or **Copy other → Thread ID** for scripts.
- Pin or drag threads to reorder them. On mobile use **Arrange threads**. **Settings → General → Working section** (per device, off by default on web and desktop, on by default on mobile) moves busy threads out of Active until they finish or need you. **Boring sidebar (group by project)** disables this and manual thread ordering.
- Enable **Settings → Labs → Thread groups** on each machine. From the thread menu choose **Add to group**, **Move to group** or **Remove from group** (long-press → **More** on mobile). Use the group menu to start a thread, edit or ungroup. Reopen a settled member to find a fully settled group. Joining an entirely snoozed group can snooze the new member too.

### Group projects

By default the sidebar keeps every project separate, so a repository open in several checkouts or on several environments appears once for each. To merge them, choose a grouping from the sidebar header's **Project grouping** menu (web/desktop), or switch **Settings → General → Sidebar → Project grouping** on or off:

- **Keep separate** (default): one entry per checkout.
- **Group by repository**: checkouts of the same repository share one entry, across environments.
- **Group by repository path**: like repository grouping, but different folders inside one repository stay apart.

The header menu and the Settings switch change the same setting. The switch turns grouping on in the mode you last used, or **Group by repository** if you have not chosen one.

Project grouping is separate from **Boring sidebar (group by project)**: it decides what counts as one project.

### See what is waiting for you

Open [Chief](./chief.md) from the row above the workspace switcher to see the questions it has for you or what's ready to try. Its row shows how many questions wait for you, or else how many things you can try. Work on its way is listed on Chief's page only.

When Chief is off, open [Needs you](./needs-you.md) from the **…** menu at the bottom of the sidebar for questions and work ready to try. Your own threads still show what they need, including approvals, [guest requests](./remote-access.md#guest-links) and failures you have yet to open. A subagent's approval or question also appears on its parent thread. Provider limits appear on the thread and stay out of the waiting count because they clear on their own.

**Message held** means a restart left a message in that thread unsent or unconfirmed. Open the thread to [send, edit, or remove it](./composer.md#send-while-the-agent-is-working).

### Open the Board

On web and desktop, select **Board** in the sidebar to see open dispatch initiatives and their progress. Select an initiative to open its board.

## Workspaces

Workspaces split the sidebar into groups such as **Personal** and **Work**. Each can have its own look, coordinator and machines. Use the switcher to change workspaces and expand the coordinator row to see the drivers it oversees. Workspaces are available on web, desktop and the web app installed on a phone. The native iPhone and Android apps keep a single thread list.

- **Set up** (web/desktop): Open **Settings → General → Sidebar → Workspaces** and choose **Set up workspaces**. RuCode makes **Personal** for your primary machine and the logins that match it, and **Work** for the rest. Your primary machine must be connected first. You can have up to 8 workspaces; the first one is the default.
- **Change one**: In the switcher, press the open workspace (the one with the arrow), or right-click any workspace. You can also choose **Edit workspace** on the settings page. Change its name, icon, or look there.
- **Count**: A number beside each workspace's name counts the threads in it that ask you something: a question, an approval, a request, a decision, a failure, or a possible question. A possible question, which may be an agent asking you something, counts until you answer it, choose **Dismiss question** from the thread's menu, or a later reply no longer ends in a question. A thread is counted once, in one workspace.
- **Waiting rows**: A thread that waits for you shows one small icon after its title, one kind for a question and another for an approval. Hover it for the kind and how many wait. Click the row to open the chat at the question. On a phone, press and hold a row for its menu.
- **Where a new chat goes**: A new chat goes into the workspace that is open when you press send. If none is open, RuCode files it by its machine's login when exactly one workspace lists that login, and otherwise in the first workspace.
- **Move a thread** (web/desktop): Open the thread's menu, choose **Move to workspace**, then pick the workspace. The option is hidden when there is only one workspace. It is also hidden for a workspace's coordinator, which stays in the workspace that chose it.
- **As of**: When RuCode loses contact with a login, the workspace's switcher entry shows a clock. An entry that is not open also shows the time it was lost, and the open one gives that time in its tooltip. The coordinator's line says **as of** that time if it runs on that login. Quiet threads on that login show the time in place of their age or status, except inside project folders and thread groups. The time replaces the count in the switcher; its tooltip still gives the count, with that login's threads counted as they stood then.
- **Back to one list**: Open **Settings → General → Sidebar → Workspaces** and choose **Remove** on each workspace. Its threads move to the workspaces that remain, and nothing is deleted. Removing the last workspace puts the sidebar back to one list.

## Settle, snooze, and archive

Use the thread menu. On web and desktop, **Undo** is available for about five seconds in the sidebar footer after unpinning, settling, snoozing, archiving, or discarding a draft. You can also press `mod+z`.

- **Snooze** until a preset time, **Custom…** or **Indefinitely**. Work continues. Input requests, errors and messages can wake it early. Expand **Snoozed** in the sidebar and choose **Wake thread**. Edit presets in **Settings → Threads → Snooze options**.
- **Settle** keeps the thread searchable. Reopen from **Settled** or send a message. Idle terminals close and [settle actions](./t3-json.md) can run. Check [worktree cleanup](./project-settings.md#storage-cleanup) before leaving uncommitted work.
- **Archive** removes it from search and blocks messages, including scheduled tasks. Restore in **Settings → Archive**.

A planning thread that agents run by themselves can sleep while its driver works. It goes to sleep once the driver has started, and wakes at the time the job should be done, or earlier if the driver is settled or archived. With several drivers, it wakes after the last one. A thread you started or wrote in stays in your list, and a snooze you set yourself is never changed.

Settling a thread marks its [linked notes](./notes.md#finish-linked-notes-when-you-settle-a-thread) done, except during automatic settlement.

On web and desktop, drag from **Settle**, **Un-settle** or **Wake** across several rows. Press `Esc` to cancel.

![Dragging down from one thread's Settle button selects the threads below it; releasing settles all of them and the Settled count goes up](./images/drag-to-settle.webp)

## Link a pull request

Open PRs matching the branch link automatically. Right-click a PR link on web or desktop to link or unlink it. By default, seven idle days or a merged or closed PR can settle a thread. Other open linked PRs prevent PR-based settlement. Active work and pending input block automatic settlement.

Change the rules in **Settings → Threads → Auto-settle** (per environment or **All environments**): **Auto-settle inactive threads** turns inactivity settling on or off and sets the days (1–90), **Auto-settle merged threads** controls settling on merge, and **Keep threads with a PR** exempts threads that have a pull request from inactivity settling. Environments settle threads even while your apps are closed. To exempt one thread, open its menu → **Auto-settle behavior → Never**.

- **Waiting on you**: A thread does not settle by itself while a question for you names it, and a thread a coordinator oversees waits for its ready report before settling on merge. See [Needs you](./needs-you.md#when-a-thread-settles).
- **Threads that agents create**: These settle after 24 idle hours, whatever the inactivity setting says and even when it is off, and wait for 10 quiet minutes before settling on a merged or closed pull request. An open pull request holds off the idle settle. An idle settle of this kind leaves terminals open and runs no settle script. Pin the thread or choose **Never** (below) to keep it.

See [PR watching](./source-control.md#linked-pull-requests-and-watching).

## Resume after a usage limit

Choose **Resume** in an empty composer after reset. If the provider gives a reset time, choose **Resume at reset** or **Snooze until reset**. Set defaults in **Settings → Threads**. Choose **Cancel auto-resume** to stop retries.

- **Delegated work** can wait up to five minutes for a known quota reset. For longer waits, the parent receives the limit and reset time. Settling or archiving the parent prevents automatic retries of its local subagents. A **Resume at reset** choice on the child still applies. Cancel a task you’ve replaced so it stays stopped.
- **Workflow steps** follow the workflow’s retry policy. You can still choose **Resume at reset** on a specific step.

## Side chats

On web or desktop send `/side <question>` or `/btw <question>`, or select reply text and choose **Ask in side chat**. The side chat shares the parent's folder, permissions and starting context. Find it under **Side chats** in thread details or above the mobile composer. Choose **Add to chat** to bring back results. Deleting or archiving the parent also affects its side chats.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

Side chats and [subagents](./subagents.md) open beside the thread. Cmd/Ctrl-click to open in the main view. Change the default in **Settings → Chat**. For a separate desktop window enable **Settings → Labs → Thread pop-out windows** and choose **Pop out into window** from the thread menu.
