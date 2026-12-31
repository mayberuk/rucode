# Claude

Choose **Set up** on Welcome or **Settings → Providers → Claude Code**. Choose **Claude subscription** or **Anthropic Console** and sign in at claude.ai. For a remote host paste the returned code into RuCode. Alternatively run `claude auth login` there.

## Multiple accounts and presets

To add a second Claude account, choose **Add** in **Settings → Accounts** ([Accounts](./accounts.md#add-an-account)). It signs in to its own folder for you.

To do it by hand, or to isolate router presets, use a distinct `CLAUDE_CONFIG_DIR` directory:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add a second Claude instance with **Add provider** in **Settings → Providers**, pointing **Config folder** to `~/.claude_personal` (leave empty for the default directory). Always use `CLAUDE_CONFIG_DIR` rather than `HOME` so system keychain paths stay intact.

- A thread runs on one of the accounts in its pool and keeps its launch settings when that account changes. You can pin it to one. See [Accounts](./accounts.md#which-account-runs).
- Put API keys and endpoint overrides in **Environment variables** (not **Launch arguments**).
- Paths in `--settings` and `--append-system-prompt-file` expand `~` to the server's home directory; other relative paths resolve from the thread's workspace.

## Compact long conversations

Send `/compact` in chat. RuCode compacts your own chats at 400,000 tokens. To compact later, set **Auto-compact after** in the instance settings to a higher value, up to 1,000,000 tokens. Agent-run chats compact at the threshold for their role. You can still turn off auto-compaction in Claude. For threads over 200k tokens use **Settings → Providers → Advanced → Compact idle threads**. Choose **Keep** at send time for full history, or **Never** to disable idle and scheduled compaction. **Settings → Labs → Background compaction** lets RuCode prepare a summary on a copy of the conversation as it nears Claude's limit, and continue from it at your next message once the summary is ready. If one long turn reaches the limit first, Claude compacts in place and pauses. While the agent has background work, a scheduled wakeup, or a running server such as a dev server or a database, the summary waits, because switching to the copy would stop that work. Each summary uses tokens, even if you never use it. Set `"precomputeCompactionEnabled": false` in Claude settings to skip them.

## Long tasks and limits

- **Steering**: When you steer, RuCode immediately asks Claude to move eligible shell commands and subagents to the background. Claude can then read your message while the work continues. Other tools may need to finish first. If Claude exits or drops the message, RuCode queues it for the next turn.
- **Usage limits**: Mid-turn limit hits display the window and reset time; the thread then continues once on another account in the pool. With no such account, it waits: resume it yourself, or turn on **Resume after usage limits** to continue at the reset. See [Accounts](./accounts.md#waiting).
- **Threads an agent runs**: The coordinator, the threads it runs and delegated tasks start without your `claude.ai` connectors, so they use less context. Your own chats keep them. To keep connectors in those threads for one instance, add `ENABLE_CLAUDEAI_MCP_SERVERS=true` in its **Environment → Variables**.

## Skills and MCP sign-in

Use `$` for skills from `<CLAUDE_CONFIG_DIR>/skills`, project `.claude/skills` or plugins. The config directory wins name conflicts. Send `disable-model-invocation` skills one per message. Claude expands only the last skill you mention.

For connectors added on claude.ai, sign in on claude.ai. For MCP servers in **Settings → Tools**, choose **Sign in**, approve in the browser and paste the redirect into **Finish sign-in**.

## Claude in Chrome

Install [Claude in Chrome](https://code.claude.com/docs/en/chrome) on the host and sign in to the same direct Anthropic account. New sessions can use your signed-in browser. API keys, setup tokens, Bedrock, Vertex, WSL and some organizations don't support it.

If detection fails add `--chrome` to **Launch arguments**. To disable, replace it with `--no-chrome` and restart the session. **Agent browser access** only controls automatic enablement.

## OpenRouter and local routers

Create a separate Claude instance with its own config directory (e.g. `~/.claude_openrouter`, after running `/logout` if it had a cached Anthropic login) and set **Environment variables**:

| Variable               | Value                                    |
| ---------------------- | ---------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`              |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key (mark Sensitive) |
| `ANTHROPIC_API_KEY`    | Explicitly empty                         |

Add unlisted OpenRouter models via **Add custom model** in the instance settings. See the [OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration) or [Claude Code Router](https://github.com/musistudio/claude-code-router) for local router setup.

**CLIProxyAPI**: To keep Claude's prompt cache working through a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) hub:

1. Add `t3-code` to `upstream.claude.header-defaults.native-entrypoints` in the hub's config. Without it, the hub rewrites RuCode's requests, and a thread can write most of its conversation to the cache again.
2. Then add `ENABLE_PROMPT_CACHING_1H=1` to the Claude instance's **Environment variables**. Without it, the cache lasts 5 minutes instead of 1 hour.
