# The coordinator

A coordinator runs the work in a workspace. It follows the threads it oversees, gives drivers work and records the calls it makes. [Chief](./chief.md) sets direction across workspaces and handles questions the coordinator passes on.

## Set up a coordinator

Open **Settings → Coordinators and machines** and choose **Create** on the server that will run it. Set its name, provider, model, scope and **Daily budget (USD)**. This becomes its daily limit. Each login can host one coordinator.

A scope matches repositories (for example, `github.com/owner/*`) or ticket keys in a thread's branch and title (for example, `MOBILE-*`). Turn on **Anything unmatched** to cover work outside the other coordinators' scopes. A matching pattern takes priority.

Use **Edit** to change the profile. **Start fresh** opens a new session on the next turn and keeps the chat. **Remove** releases the threads, closes open calls and settles the chat. Permissions and what the coordinator remembers stay with the login.

## Pause work and set the daily limit

In **Settings → Coordinators and machines**, turn off **Coordinate this workspace**. The coordinator stops starting work and pauses its own drivers. A running dispatch driver gets a request to finish its current step and then hold. Turn the switch back on to release those pauses when the workspace is within its limit.

An active **Daily limit** counts spending by the coordinator and its drivers. Reaching it pauses their work for the rest of the day unless you raise the limit above today's spend. If an older budget says it isn't stopping work, save it to make it an active limit.

Use **Use Chief** in **Settings → Chief and coordinators**, or **Switch off Chief** in the menu on the **Chief** row, to switch Chief off. Coordinators can still work and bring their questions to you directly.

## Follow drivers and decisions

Choose the coordinator in the sidebar, or search for it in the command palette. In its **Desk**, open a driver to see its status, planned time and cost, and how much is left when those figures are available. Expand **Done without asking** to review its calls and undo one when offered. The desk also shows today's spend and links to Settings. If a driver's source falls behind, its status can say **unknown since** the last reading.

Questions the coordinator passes up appear in [Chief](./chief.md#how-a-question-reaches-you). Answer calls that stay with the coordinator in the **Needs you** section of its desk. That's also where they go when Chief is off. Questions are shown inline there. Standing orders are under **What it remembers**, and permissions appear under **Without asking you, it may** and **Always asks first**. Both are in **Settings → Coordinators and machines**.

The coordinator records why approved work waits and when the wait ends. When another piece of your own work holds it up, the coordinator names what is missing or builds ahead on its own branch.

The coordinator is asked to say why something waits because approved work with nothing recorded for two hours otherwise counts as quiet in Chief's [list of promises](./chief.md#the-list-of-promises). The list finds a piece's work by a branch with the piece's name. If the work is in a branch with another name, have its pull request named in the ledger. A renamed or split piece stays in the list until the old one is marked dropped.

## Choose a model for a new chat

When Chief or a coordinator launches a Claude chat, it uses Sonnet to carry out a plan you've agreed to and Opus for analysis or decisions. Tell Chief or the coordinator if you want a particular model. Your choice wins. A saved delegate profile also supplies your choice of model when the agent uses it to start chats in a batch.

## See it on the map

Each coordinator has a card on the [live map](./chief.md#the-live-map), which you can open from the sidebar, from Chief's chat or from the command palette.

## Worktrees and full test runs

RuCode refuses attempts by Chief, coordinators, agent-started chats and helpers to delete a worktree through the Claude shell. It also refuses forced project deletion through the agent tool if the project has chats with worktrees. Archive or settle a chat to leave its worktree for cleanup, or remove it yourself in RuCode.

In the RuCode and cc-plugins repositories, agents using the Claude shell need a test slot for a full suite. They can run selected tests directly. See [where RuCode checks these rules](../internals/coordinator/coordinator.md#two-enforced-rules-for-agent-run-chats).

## Choose what it watches

Work launched by a coordinator or dispatch can join automatically. A chat you started, wrote in before it joined, or had an agent open for you to talk in stays in your list, and the coordinator only follows it. Choose **Coordinate this** from a thread's menu to hand it to the coordinator for that server. Choose **Stop coordinating** to bring the thread back to your own list, or to stop the coordinator following it. To hand over a chat it already follows, stop first, then choose **Coordinate this**.

On web and desktop, expand the coordinator's row in the workspace to see its drivers. Approvals, secrets and sign-ins can bring a thread back into your own list. For the rest of your threads, see [Working with threads](./thread-sidebar.md).

On [linked servers](./remote-access.md), coordinators can hand work to the matching coordinator on another server. The desk on the receiving server can show what the driver reports.

## Machines

Use **Machines** at the bottom of the sidebar to see load across machines. A dot means a machine is near its limit. **Settings → Coordinators and machines** lists the machines and their logins. If a login is marked **Found on this machine**, choose **Link** to connect it.
