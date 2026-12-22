# Accounts

**Settings → Accounts** lists Claude and Codex subscription sign-ins across your connected machines. It excludes API-key logins and RuCode-managed ChatGPT sign-ins. Each account has a name, an icon and a colour, so your personal and work logins are easy to tell apart. You can see each account's plan and where it is signed in. Email addresses and organization names are hidden on this screen, but Settings → Providers still shows each sign-in's email, and a device you pair with read-only access can see those emails and organization names too.

- **Needs attention** appears only when a login needs you. It lists those logins, most urgent first: a different account, expired, signed out, unknown, then expiring soon.
- **Machines** shows each connected machine, how many accounts it has, and which accounts it allows.
- **Pools** each get their own section listing the accounts in that pool.

## Add an account

1. In **Settings → Accounts**, choose **Add account**.
2. Pick Claude or Codex, then the machine to sign in on. Each machine signs in on its own, into a new folder, so the new login never mixes with your existing ones.
3. Sign in on the page that opens in your browser. If the page shows a code, paste it into RuCode. If the browser ends on a page that does not load (its address starts with `localhost`), copy that address from the address bar and paste it into RuCode.
4. Give the account a name, icon and colour, then confirm.

You can start **Add account** from the web or desktop app on another computer, or from a browser on your phone. **Settings → Accounts** and **Add account** are unavailable in the native mobile app. The sign-in itself runs on the machine you chose, so that machine must be connected. RuCode only accepts a pasted address that belongs to this sign-in and refuses anything else.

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

- A **personal** account on a **work** machine: its login would sit on work machines, where your employer may be able to read it. Work threads still never use it.
- A **work** account on a **personal** machine: its login would sit in your personal home folder. Personal threads still never use it.

To undo a machine override, sign out of that account on that machine.

## Pools

Accounts are grouped into pools. An individual plan goes in your personal pool for that provider, and each organization gets its own work pool. You can rename a pool. Pools have no order.

An account is in the pool that matches its plan. Putting it in a pool of the other kind is a pool override, and RuCode asks you to confirm first, stating the risk:

- A **work** account in a **personal** pool: personal threads could then move onto this work account, taking their history with them.
- A **personal** account in a **work** pool: work threads could then move onto this personal account, taking their history with them.

Moving the account back to its own pool removes the override.

RuCode does not switch accounts for you. When you start a thread, you still pick the provider instance that uses the account you want. See [Claude](./providers-claude.md#multiple-accounts-and-presets) and [Codex](./providers-codex.md#use-multiple-accounts).
