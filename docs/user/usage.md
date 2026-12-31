# Usage and limits

<<<<<<< ours
See how long each subscription account lasts, what is using it, and the tokens and estimated API-equivalent cost behind it, across all connected environments.
||||||| base
Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.
=======
Open **Usage** (`mod+u`) and enable **Show in Usage** for each provider you want scanned under **Settings → Providers**. This allows reading local history and, for some providers, sign-in data. Costs estimate API prices and can differ from your bill. `/wrapped` shows your year.
>>>>>>> theirs

<<<<<<< ours
- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `L` (Accounts), `C` (Cost), `T` (Tokens), `mod+Shift+1/2/3/4` (24h / 7d / 30d / 90d), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

- **Cache savings** compare the price of cached input with the full input price. A provider can report the total charge even when those rates are missing. Usage then shows **Unavailable** for savings. A partial amount covers only the cached input with known rates.
- **Usage access**: RuCode reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent in **Settings → Providers → Usage access** (web/desktop). Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Text-generation runs**: RuCode's own Codex and Claude runs for titles, commits, PR text and review guides are counted from RuCode's record, with source **Text generation**, because those agents write no history file.
||||||| base
- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4` (24h / 7d / 30d / 90d), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

- **Cache savings** compare the price of cached input with the full input price. A provider can report the total charge even when those rates are missing. Usage then shows **Unavailable** for savings. A partial amount covers only the cached input with known rates.
- **Usage access**: RuCode reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent in **Settings → Providers → Usage access** (web/desktop). Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.
=======
Scanned history defaults to 92 days. Change `usageHistoryRetentionDays` in `userdata/settings.json`. Views cover up to 90 days.
>>>>>>> theirs

## Read usage from the CLI

Run these commands on the machine hosting your RuCode server. Each prints one JSON object for the running local environment. Use `--base-dir /path/to/t3-home` or `T3CODE_HOME` to select another local server.

```sh
t3 usage limits
t3 usage tokens
t3 usage cost --since 2026-09-01 --until 2026-09-26
```

`limits` reads cached quotas, counts duplicate accounts once, and reports remaining percentages, reset times, and when each account was checked. HTTP quotas appear under `quotaSources`. Check `notices` for failed readings. The command never refreshes providers or spends reset credits.

Dates are inclusive UTC. Check `unpricedRecords` for missing prices and `accessRequests` for providers awaiting permission.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<t3-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Accounts

**Usage → Accounts** groups your registered accounts into the pools you set up in **Settings → Accounts**, across every selected machine. An account signed in on several machines counts once. An account in several pools appears in each, and Backup accounts are marked.

<<<<<<< ours
- **Each account** gets one line: its plan, a meter for whichever window (5-hour or weekly) has the least left, when that window resets, and a short status such as **In use**, **Runs out ~15:10**, or **Lasts past reset**. Meters show % left; switch to % used with **Settings → General → Show usage consumed**. Click the account to see both windows, reset credits, what is running on it, and each machine's sign-in and last reading.
- **What runs next** for each pool is in **Settings → Accounts** (see [Accounts](./accounts.md#which-account-runs)). On a machine that has not moved to pools, each pool here also says whether its accounts cover you until the weekly reset or when a **Gap** starts and how long it lasts, names the agents that will wait and suggests a **Pause candidate**, and **Next 6 hours** shows every account's runs, waits and resets on one timeline.
- **Switching on this page**: **Recent switches** sits under **What's using your accounts** and lists the newest two moves of the last week, each with its time, thread and "from → to" accounts. **N more** opens the rest. Click an account's meter and **What used this window?** adds **Switches in this window** for that account. Group **Cost** by account and open an account to see **Switches this week** with its count and every move to or from it. None of these lists give the reason or the time saved; the reason is on the line in the thread (see [Accounts](./accounts.md#pick-or-pin-an-account)). On a machine that has not moved to pools, **Next** marks the account new threads start on, and the detail of an account with running threads says where they hand off.
- **Turn on switching**: On a machine that has not moved to pools, a pool with two or more accounts and switching off shows a **Turn on switching** button. It applies to every connected machine.
- **What used this window?** Click any meter to see how far the window moved and what used it, ranked: initiatives link to their cost, threads open the thread, and work RuCode cannot attribute gets its own row.
- **What's using your accounts** lists the biggest users of the current 5-hour windows with their cost per hour. **Show all** lists the rest, with threads outside initiatives folded into one row.
- **Sign-in problems**: When every sign-in for an account has expired, click **Sign in again**. Other sign-in problems link to **Settings → Accounts**.
- **Machines**: The page lists machines that did not answer with the time they last reported. If a refresh gets no answer within 30 seconds, the last readings stay on screen, marked with their time, and **Try again** reads them again.
- **Other limits**: Instances that are not registered as accounts, hubs, and HTTP quota sources still appear below the pools.
- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Expand an account to redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins).
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. The same Google account is not matched across environments, so it can appear once per environment.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.
||||||| base
- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins).
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. The same Google account is not matched across environments, so it can appear once per environment.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.
=======
Use `/usage-limits` for the current model. Pure API keys rarely report quotas. Antigravity can count the same Google account once per environment. **Use reset** spends banked Codex or Claude reset credits where supported.
>>>>>>> theirs

## Cost and tokens

**Cost** and **Tokens** chart the selected period. Use **Group by** to split it by account, model, machine, project, thread, initiative, source, or day, and click a group to open its detail.

## Count outside runs

Claude Code runs you start outside RuCode, such as in your own terminal, use the same accounts. To count them, run this on the machine running the RuCode server and add its output to the shell or environment that starts `claude`:

```sh
t3 usage otel-env
```

It prints the environment lines that send those runs' usage to this machine's RuCode server. Start the server first; the command says so if it has not started.

## Connect a CLIProxyAPI hub

<<<<<<< ours
Open **Settings → Providers → Usage providers → Add hub**, choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Accounts** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.
||||||| base
Open **Settings → Providers → Usage providers → Add hub**, choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.
=======
Open **Settings → Providers → Usage sources → Add source → CLIProxyAPI hub** (**Add usage source** on mobile), choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

If Claude threads run through the hub, also [set it up to keep Claude's prompt cache](./providers-claude.md#openrouter-and-local-routers).
>>>>>>> theirs

## Connect an HTTP quota source

Open **Settings → Providers → Usage sources → Add source → HTTP quota source** (**Add usage source** on mobile) with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.
