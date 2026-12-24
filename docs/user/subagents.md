# Subagents and delegation

RuCode supports running parallel agents—either spawned natively by a provider or delegated through RuCode's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Two kinds of subagents

| Type                         | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, Antigravity, fx, or Pi                                                                                              | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Pick a model by name or role

Give a provider instance a **delegate profile** and an agent can delegate to it by name, or just by the kind of work. Add `delegateProfile` to the instance in `<t3-home>/userdata/settings.json` on the server that runs the thread:

```json
{
  "providerInstances": {
    "claudeAgent": {
      "driver": "claudeAgent",
      "delegateProfile": {
        "name": "reviewer",
        "roles": ["review", "design"],
        "model": "claude-opus-5-6",
        "options": [{ "id": "effort", "value": "high" }]
      }
    }
  }
}
```

If the instance is already listed, add only `delegateProfile` and keep its other fields.

Agents see the configured profiles before they delegate. When one covers the work they use it; otherwise they name a model. Profiles apply to delegated tasks (`delegate_task`) and threads created in a batch, not to a provider's own subagents.

- **By name**: Ask for the profile ("have the reviewer check this"). This works for delegated tasks and for new threads an agent creates in a batch.
- **By role**: A delegated task whose role is in `roles`, and that names no provider, model, or profile, uses the profile. Roles are `implementation`, `research`, `review`, `design`, `test`, and `general`. `roles` and `options` are optional.
- **What wins**: A provider and model named in the request always win. Naming another model with a profile keeps the profile's provider and drops its options.
- **One owner per name and role**: If two enabled instances claim the same one, or the profile's provider is off or signed out, the launch is refused instead of picking another.
- **Linked machines**: Profiles apply only on the server that has them. To delegate to a [linked machine](./remote-access.md#link-another-environment), name the model.

## Follow and manage subagents

- Expand the work duration and select a subagent to see its timeline. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list. On mobile, tap the agent count beside the collapsed duration to open **Agents**.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).
