# Accounts

**Settings → Accounts** lists Claude and Codex subscription sign-ins across your connected machines. It excludes API-key logins, RuCode-managed ChatGPT sign-ins and Codex logins that send requests through a custom model provider or gateway. Each account has a name, an icon and a colour, so your personal and work logins are easy to tell apart. You can see each account's plan and where it is signed in. Email addresses and organization names are hidden on this screen, but Settings → Providers still shows each sign-in's email, and a device you pair with read-only access can see those emails and organization names too.

- **Needs attention** appears only when a login needs you. It lists those logins, most urgent first: a different account, expired, signed out, unknown, then expiring soon.
- **Machines** shows each connected machine, how many accounts it has, and which accounts it allows.
- **Pools** each get their own section listing the accounts in that pool.

## Add an account

1. In **Settings → Accounts**, choose **Add account**.
2. Pick Claude or Codex, then the machine to sign in on. Each machine signs in on its own, into a new folder, so the new login never mixes with your existing ones.
3. Sign in on the page that opens in your browser. For Claude, if the page shows a code, paste it into RuCode. For Codex on another machine, RuCode shows a code instead: enter it on the sign-in page. If the browser ends on a page that does not load (its address starts with `localhost`), copy that address from the address bar and paste it into RuCode.
4. Give the account a name, icon and colour, then confirm.

You can start **Add account** from the web or desktop app on another computer, or from a browser on your phone. The native mobile app starts it from **Usage → Accounts**; it has no **Settings → Accounts** canvas. The sign-in itself runs on the machine you chose, so that machine must be connected. RuCode only accepts a pasted address that belongs to this sign-in and refuses anything else.

## Sign in again

RuCode checks each login about every 15 minutes, and again when a sign-in finishes. An account shows **Sign in again** when its login has signed out or expired. Choose **Sign in again** and sign in on that machine with the same account. The account keeps its name, icon, colour and pool.

Claude logins that expire within 72 hours show as **expiring**, so you can sign in before they lapse. If RuCode cannot check a login at all, the account shows **unknown** and RuCode tries again on its own.

## A different account

If the login on a machine now belongs to a different account than the one registered there, the account shows **Signed in to a different account**. You have two ways out:

- **Sign in again** on that machine with the account you registered.
- **Use as a new account** to keep the new login as its own account, with its own name, icon and colour.

## Which accounts a machine accepts

Each machine accepts one of three sets: any accounts, personal accounts only, or work accounts only. Set it on that machine's row in **Settings → Accounts**. The default is any accounts.

Adding an account a machine does not accept is refused unless you override it after reading the risk:

- A **personal** account on a **work** machine: its login would sit on work machines, where your employer may be able to read it. Work threads still never use it, unless you also put it in a work pool (see [Pools](#pools)).
- A **work** account on a **personal** machine: its login would sit in your personal home folder. Personal threads still never use it, unless you also put it in a personal pool (see [Pools](#pools)).

To undo a machine override, sign out of that account on that machine.

## Pools

Accounts are grouped into pools. An individual plan goes in your personal pool for that provider, and each organization gets its own work pool. You can rename a pool. Pools have no order.

An account is in the pool that matches its plan. Putting it in a pool of the other kind is a pool override, and RuCode asks you to confirm first, stating the risk:

- A **work** account in a **personal** pool: personal threads could then move onto this work account, bringing their conversation with them.
- A **personal** account in a **work** pool: work threads could then move onto this personal account, bringing their conversation with them.

Moving the account back to its own pool removes the override.

## Switching between accounts

Automatic switching applies to Codex and Claude accounts. Anthropic's terms do not say whether software may choose among your own subscriptions for you. To choose yourself, turn **Switch automatically** off in **Settings → Accounts → Switching rules**, or pin the thread.

RuCode moves a thread only to another account in the same pool. Pools follow each account's plan, so a work thread stays among work accounts and a personal thread among personal ones, unless you put an account in a pool of the other kind. That override is what lets threads cross (see [Pools](#pools)). A pool switches automatically only when it holds at least two accounts and **Switch automatically** is on.

- **New threads.** The provider instance you start a thread with tells RuCode which pool to use. With switching on, RuCode then picks the account in that pool. It leaves out accounts that are at a limit, signed out on that machine, or already at their move point, and takes the one whose weekly allowance would otherwise go unused, falling back to the most 5-hour room. A thread you pin to an account uses that account instead. With switching off, the thread uses the instance you chose.
- **Presets.** If you keep several instances with different launch settings, such as launch arguments, an auto-compact size or environment variables, a Claude thread keeps its settings when RuCode moves it: it runs on the other account's sign-in with the settings it started with. You need each preset only once. If the preset signs in on its own, for example with an API key in its environment variables, that sign-in stays behind and the rest still applies. If you delete the preset, the thread uses the settings of the account it is on. Picking another instance in the model picker uses that instance's settings. A new Codex thread only starts on an account that has an instance with the same settings, and a running one prefers such an instance but moves to another rather than stop.
- **Running threads** move only between turns, never in the middle of one. A thread moves when its account gets low: by default, at 5% left in the 5-hour window, 2% left in the weekly window, or 10% left in the tighter window of a thread that has been idle for an hour. It moves only to an account with at least 15 points more left in that window. If that window resets within 15 minutes, the thread stays and the reset comes first. A turn that background work starts on its own, such as a finished background command reporting back, runs on the account the thread is on, even when the thread is pinned elsewhere or due to move.
- **Moving early.** A thread can move one turn early when its account, at its current pace, would run out during that turn, so the turn starts on an account with room. Turn this off with **Move early when a turn would run out** in **Settings → Accounts → Switching rules**; the thresholds above still apply.
- **Compaction first.** When a turn finishes and RuCode already expects the next one to move, it compacts a conversation over 200,000 tokens (the default size) on the old account, but only while that account is signed in, has room left and its prompt cache is still warm. It does not compact the coordinator, subagents, side chats or workflow steps, archived, settled or snoozed threads, or threads waiting on you or on background work. A move that happens at a limit is not preceded by a compaction.
- **Lost sign-ins.** If the account a thread is on has signed out or expired on that machine, or the login there now belongs to a different account, the next turn moves to another signed-in account in the pool. A pinned thread does not move: a turn on a login that belongs to a different account is refused instead of started.
- **Resuming.** A Claude thread continues with its whole conversation. RuCode makes this possible by letting the accounts of a pool on one machine share their saved conversations, and by giving accounts you added in RuCode the instructions, settings, skills and plugins of your main Claude folder. A settings file that signs in on its own, for example with an API key, is not shared. Anything such an account's folder already held is kept there in a folder whose name starts with `set-aside`. If you set up a second Claude folder yourself and it already has conversations, RuCode leaves it alone and moves there use a summary. Codex threads always continue from a summary. See [Thread handoff](./thread-handoff.md).

### When a thread hits a usage limit

A thread whose account has run out of allowance either moves to another account in the pool or waits on its own account. RuCode decides this at the start of a turn and again when it finds a thread that stopped at a limit.

- **It moves** when the limit does not lift within the next 15 minutes (or RuCode does not know when) and another account in the pool is signed in on that machine, is not at its own limit and has at least 15 points left in its tighter window. When a turn stopped at a limit, RuCode retries it on that account with "Continue where you left off." This happens even if **Resume after usage limits** is off. It happens at most once for each failed turn, and only within a day of the failure. A turn you send to a limited account moves the same way.
- **It stays** when the limit lifts within 15 minutes, when no other account has room, when the thread is pinned, snoozed or archived, when you stopped the turn, or when the turn was a compaction. A retry that itself hits a limit on the new account waits there; it does not move again.
- **It resumes by itself** only if **Resume after usage limits** is on in **Settings → Threads**. At the reset time RuCode then sends "Continue where you left off." on the account the thread is on. With it off, the thread stays **Limited** until you resume it. **Snooze until limits reset** snoozes a limited thread until its reset, and an automatic resume waits for the snooze to end. See [Usage limits](./thread-sidebar.md#usage-limits-subagents-and-thread-details).

Each move leaves a divider in the thread. Select it to see the reason, the two accounts and how long until the old window would have reset. The account chip shows which account the thread is on. The native mobile app shows the chip, the banner and the divider too, with one gap: a move made only on a forecast, before the account reaches its move point, shows no banner there. The chip then names the new account and the divider says the old one was on pace to run out. The banner above the composer says when the next turn will move: "Next turn moves to Spare" when it moves now, or "Moves to Spare at 5% left" when a move point is within 3 points.

**Pin to an account** keeps a thread on that account until you choose **Automatic** again, and it works for Claude and Codex threads alike. Open the account chip in the composer and choose **Pin to** an account, or use **Pin to** in the banner or on a divider. A pin to another account takes effect on the thread's next turn. A pinned thread never moves on its own: at a limit it stays on its account and follows the resume settings above.

**Return to an account at a time** is offered only on the divider of an automatic move, while the reset that caused the move is still ahead. Select the divider and choose to return to the old account at the reset time. The thread goes back to that account once the time passes, if the account is no longer at a limit, then returns to automatic. The chip's menu shows "Returns to Spare at 14:45" in the meantime, and choosing **Automatic** there cancels it. Until then the thread follows the automatic rules.

### Switching rules

**Settings → Accounts → Switching rules** holds the thresholds above, the idle time, the wait window, the room rule and the compaction size. The rules sync to all your connected machines, and each machine applies them to its own threads.

The **Switch automatically** toggle is a kill switch for every pool. When it is off, RuCode makes no automatic moves and picks no account for new threads. Pins and a chosen return still apply, because you chose them.

### Canvas

**Settings → Accounts** has a Canvas view of your machines, pools and accounts. It shows where each account is signed in, and the moves RuCode expects to make. Use the Canvas/List toggle to switch to a plain list.

You always choose the provider instance when you start a thread; with switching on, it decides the pool and RuCode picks the account within it. See [Claude](./providers-claude.md#multiple-accounts-and-presets) and [Codex](./providers-codex.md#use-multiple-accounts).
