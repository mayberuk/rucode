# Accounts

**Settings → Accounts** lists Claude and Codex subscription sign-ins across your connected machines. It excludes API-key logins, RuCode-managed ChatGPT sign-ins and Codex logins that send requests through a custom model provider or gateway. Each account has a name, an icon and a colour, so your personal and work logins are easy to tell apart. You can see each account's plan and where it is signed in. Email addresses and organization names are hidden on this screen, but Settings → Providers still shows each sign-in's email, and a device you pair with read-only access can see those emails and organization names too.

- **Pools** are the groups of accounts your threads run on. **Map** draws your machines and pools, with a line from each machine to the pool its new threads use; **List** shows the same as a list.
- **Machines** shows which accounts are on each connected machine, which accounts it allows and which pool it uses.
- **Needs attention** appears only when a login needs you.

Pools are created and changed in the web or desktop app, including from a browser on your phone. The native mobile apps show which account a thread uses, let you pin it and mark where it moved, but cannot change pools.

## Add an account

1. In **Settings → Accounts**, choose **Add**, then **Account**.
2. Pick Claude or Codex, type a name and tick the machines to sign in on. You can also choose a pool for the account. Then choose **Sign in**. Each machine signs in on its own, one after another, into a new folder, so the new login never mixes with your existing ones.
3. Sign in on the page that opens in your browser. For Claude, if the page shows a code, paste it into RuCode. For Codex on another machine, RuCode shows a code instead: enter it on the sign-in page. If the browser ends on a page that does not load (its address starts with `localhost`), copy that address from the address bar and paste it into RuCode.
4. RuCode saves the account as soon as the sign-in finishes. It asks first if the machine does not accept that account, if the account and the chosen pool have different owners, or if a later machine signs in to a different account. To change the name, icon or colour afterwards, open the account in one of its pools and choose **Edit name**.

You can add an account from the web or desktop app on another computer, or from a browser on your phone. The native mobile app starts it from **Usage → Accounts**; it has no **Settings → Accounts** page. The sign-in itself runs on the machine you chose, so that machine must be connected. RuCode only accepts a pasted address that belongs to this sign-in and refuses anything else.

## Sign in again

RuCode checks each login about every 15 minutes, and again when a sign-in finishes. An account shows **Sign in again** when its login has signed out or expired. Choose **Sign in again** and sign in on that machine with the same account. The account keeps its name, icon, colour and pools.

Claude logins that expire within 72 hours show as **expiring**, so you can sign in before they lapse. If RuCode cannot check a login at all, the account shows **unknown** and RuCode tries again on its own.

## A different account

If the login on a machine now belongs to a different account than the one registered there, the account shows **Signed in to a different account**. You have two ways out:

- **Sign in again** on that machine with the account you registered.
- **Use as a new account** to keep the new login as its own account, with its own name, icon and colour.

## Which accounts a machine accepts

Each machine accepts one of three sets: any accounts, personal accounts only, or work accounts only. Set it on that machine's details in **Settings → Accounts**. The default is any accounts.

Adding an account a machine does not accept is refused unless you override it after reading the risk:

- A **personal** account on a **work** machine: its login would sit on work machines, where your employer may be able to read it. Work threads still never use it, unless you put it in a work pool or pick it for one.
- A **work** account on a **personal** machine: its login would sit in your personal home folder. Personal threads still never use it, unless you put it in a personal pool or pick it for one.

To undo a machine override, sign out of that account on that machine.

## Pools

A pool is a list of accounts for one provider, Claude or Codex. You make the pools, and an account can be in several. Choose **Add**, then **New pool**.

A thread uses the first of these: the pool you chose for that thread, its parent thread's pool, the project's pool, then the machine's default pool.

- To set a machine's default, choose it in that machine's details.
- To give a project its own pool, set **Claude pool** or **Codex pool** in the project's settings. **Same as machine** follows the machine.

Deleting a pool asks for a replacement: another pool for the same provider with the same owner, personal or the same organization. Its threads, projects and machines move there. If there is no such pool, make one first. Before you can remove an account, sign out of it on every machine. A machine that is offline keeps using it until it connects.

### Which account runs

In a pool set to **Automatic**, RuCode picks the account whose week resets soonest, so that allowance is not lost. Among accounts of one owner, weeks that reset within a day of the soonest count as the same, and the account with the most left goes first. A running thread is not moved to an account with less than 10% left above its kept amount while another account of the same owner has more. **Backup** accounts run only when no other account can, in the order you give them, and RuCode leaves a Backup account as soon as another can run again.

RuCode skips an account that is at its limit, down to the amount it keeps, signed out or signed in to a different account on that machine, not allowed on that machine, or unable to use the thread's model.

**Keep at least** is the amount RuCode leaves on an account, 2% unless you change it. Set it for a pool, or for one account in a pool. A work account added to a personal pool starts in Backup and keeps 30%. When only the kept amount is left, you can choose to use it.

A thread on **Automatic** chooses again only at the start of a turn, when:

- its account cannot take the turn,
- it is on a Backup account that you did not pick and another account can run, or
- it is a Claude thread that has been idle for over an hour, so moving costs nothing extra.

A thread waiting on background work from its last turn stays where it is. If you pin a Claude thread to another account meanwhile, your next message waits until that work ends, then runs on the pinned account; unpin the thread to send it without waiting. If a turn hits a limit partway, RuCode continues it once on another account, then waits.

With **Switch automatically** off for a pool, a new thread starts on the pool's best account outside Backup and then stays there. You can still pick another account yourself.

### Pick or pin an account

Open the account menu in the composer.

- **Pick an account** to use it now. When it reaches the amount it keeps, hits its limit, signs out or leaves the pool, the thread goes back to **Automatic**.
- **Pin to** an account to use only that one. A pinned thread uses all of its allowance and then waits for it. **Unpin** returns the thread to Automatic.
- **Pool** changes which pool the thread uses.
- Accounts outside the pool are listed under **Outside** the pool's name.

A pinned thread's own turns run only on that account and in its pool, or wait and say why. Its agent cannot choose another account, pool or sign-in of the same provider with RuCode's tools. A task it delegates on this machine, or a fresh thread that continues its work here, keeps the pin and the pool; any other thread it starts is Automatic unless it names an account. A pin does not reach another machine: the agent can start work there, but not choose the account. A pin does not stop an agent from running `t3 thread start` in a shell.

Each move leaves a line in the thread, such as which account ran down and which one took over. Select it to see why the thread moved.

### Waiting

When no account can take a turn, your message waits in the queue and the composer says why, such as **Sends when an account is back** with a time. The sidebar shows which account the thread waits for. RuCode sends the message when an account can take it, unless the thread is settled or is waiting for your answer to an approval or question. You can also delete it.

Before you go back to an earlier version of RuCode, send or delete any waiting message: earlier versions do not know about waiting.

A turn stopped by a limit follows the same rules. **Resume after usage limits** and **Snooze until limits reset** work as described in [Usage limits](./thread-sidebar.md#resume-after-a-usage-limit).

## Work and personal accounts

RuCode knows whether each account and pool is personal or belongs to an organization. It warns you, and asks once, before you add an account to a pool of another owner, pick an account from outside the thread's pool that has another owner, or move a thread to another owner's pool. It does not block you. A machine can also be set to stop personal work from reaching work accounts by itself, as below.

- A **work** account in a **personal** pool: its admins may be able to read conversations that move to it, and the pool's project memory. The account may also get usage records for that work.
- A **personal** account in a **work** pool: that work can run on your personal plan.

Agents cannot answer this question for you.

### Keep personal chats off work accounts

RuCode checks every agent session before it starts. Only an account on a personal plan is open to every chat. Any other account, including a Cursor or API key sign-in, counts as a work account: a personal chat, or a chat whose owner RuCode can't tell, may use it only if you picked that account in that chat yourself. Picking a pool doesn't count, and a pick does not carry over to helpers, forks or handoffs.

- A chat you start is a work chat when it first ran on a work account outside a personal pool. A Codex chat is a work chat when its project uses a work Claude pool.
- A helper, fork, handoff or scheduled task is personal if any chat behind it is personal or unknown.
- Chats and scheduled tasks from before this check count as personal.
- Chats launched or moved here from a linked machine count as personal until you pick an account in them.
- All work organizations count as one owner.

By default RuCode only logs the sessions it would stop. To stop them, add this to the server's `settings.json`:

```json
"accountOwnerCheck": { "mode": "refuse" }
```

- `sharedCodexAccount`: the id of one Codex account that any chat may use.
- `personChatsAreWork`: `true` on a machine used only for work, so every chat a person starts there is a work chat.

With `refuse` on, RuCode first confirms which account a sign-in is using, which can add a few seconds after a restart. If it can't confirm it, as with an API key sign-in, a personal chat doesn't start there.

With `refuse` on, a personal chat does not move to a work account in **Backup**, and a helper that keeps your pin does not start on a pinned work account. It stops and names the chat and the account. In that chat, pick the account, or choose another one. If RuCode can't read `settings.json`, the last mode it read stays.

The check does not cover titles and summaries, or a message sent to a chat that already belongs to another owner. An agent with a shell on your machine can act as you.

### When an agent asks for an account

When an agent asks to start a chat or a helper on an account that needs your choice, RuCode asks you instead of only refusing. A card appears in that chat and on **Needs you**, with the account, what the agent wrote about the work and the spending limit, if it gave one. The agent carries on with other work while it waits.

- **Allow** starts that one request on that account. The next request asks again.
- **No** tells the agent, with your reason if you write one.

The card goes away when you stop, archive or delete the chat, when the agent withdraws the request, or when the account is removed. A pool moving a thread between its own accounts never asks. Moving an existing thread to another account, and starting work on a linked machine, are refused as before.

The card is a question, not a lock. An agent that can click in your browser, or has a shell on your machine, can answer it for you.

## What moves with a thread

A thread stays the same thread when its account changes.

- A **Claude** thread usually keeps its whole conversation. A **Codex** thread continues from a summary.
- A conversation that moves between a personal and a work account moves as a summary for now.
- Accounts you add in RuCode use the instructions, rules, settings, skills, commands, agents and plugins of your main Claude folder. A work account's admins may therefore see your shared rules.
- MCP servers you added in Claude Code, and folders you trusted there, do not follow a move.
- A Claude pool's project memory follows the pool.
- A Claude account in one pool shares that pool's saved conversations. One in several pools keeps its own, so moves to or from it use a summary. An account that changes pool gets a conversation it ran itself back when you continue it.

A settings file that signs in on its own, for example with an API key, is not shared. Anything an account's folder already held is kept there in a folder whose name starts with `set-aside`. See [Thread handoff](./thread-handoff.md).

## When your accounts became pools

The first time a machine starts this version, it turns the pools RuCode made for you into pools you can edit. Nothing is signed out, and existing pools keep their names. A work account you had moved into a personal pool stays in that pool's Backup and keeps 30%. Your old switching amounts become the **Keep at least** amounts.

The line **Your accounts are now in pools. Nothing was signed out.** offers **Undo** until you dismiss it. Undo restores the earlier setup and keeps accounts you added since. Restart RuCode afterwards to restore your Claude folders. **Move into pools** brings the pools back.

A machine where you chose Undo groups accounts one pool per plan again and shows the earlier account chip and banner. A machine you have not updated works as before.

RuCode only runs each account's own `claude` or `codex` program under that account's own sign-in. Anthropic's terms do not say whether software may choose among your own subscriptions for you. To choose yourself, turn **Switch automatically** off for a pool, or pin the thread. See [Claude](./providers-claude.md#multiple-accounts-and-presets) and [Codex](./providers-codex.md#use-multiple-accounts).
