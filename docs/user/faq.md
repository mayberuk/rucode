# FAQ

## What do I pay for?

RuCode is free. Use your existing Claude Code subscription or another [provider account](./install.md#providers). T3 Connect includes [three host machines](./remote-access.md#more-machines-with-t3-chat). A phone or browser controls a host and doesn't count toward this limit.

## Can I add a bunch of accounts for one provider?

Yes. Put them in a [pool](./accounts.md#pools) and RuCode picks which one a thread runs on, and another one when that account cannot take the next turn. You can also pick or pin an account yourself. A Claude thread usually keeps its whole conversation, and a Codex thread continues from a summary. RuCode only runs each account's own unmodified `claude` or `codex` CLI under that account's own sign-in. It does not route requests through a proxy, does not handle or copy login files, and does not move a thread out of its pool on its own. To make every choice yourself, turn **Switch automatically** off for a pool, or pin the thread.

To add a separate work or personal account, choose **Add** in **Settings → Accounts** ([Accounts](./accounts.md#add-an-account)). You can also set up each account by hand ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), RuCode can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use local models or an API key?

See [Claude routers](./providers-claude.md#openrouter-and-local-routers) and [text generation](./text-generation.md) for titles and summaries. Chat requires a configured agent.

## Where does my code go?

Your host runs the agent, which sends context to its provider. [T3 Connect](./remote-access.md) routes remote sessions through a Cloudflare tunnel when a direct route isn't available. RuCode sends no usage events unless you opt in; see [telemetry and mobile diagnostics](./telemetry.md).

## Why is my provider missing?

Check the CLI and sign-in on the host. Set its [Command](./install.md#providers) if the server uses a different `PATH`. For connection failures check [environment diagnostics](./t3-connect-troubleshooting.md).

## Open source licenses

Open **Settings → About → Legal → Open source licenses → View licenses** or **Settings → About RuCode → Open source licenses** on mobile. The [MIT license](https://github.com/pingdotgg/t3code/blob/main/LICENSE) covers source code. Public forks need [their own branding](https://github.com/pingdotgg/t3code/blob/main/TRADEMARK.md).
