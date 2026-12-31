# Codex

Choose **Set up** on the Welcome page or **Settings → Providers → Codex → Sign in**. For another device, enable device code sign-in in ChatGPT security settings and enter the displayed code on the linked page. Alternatively choose **Use API key** or run `codex login` on the host.

## Use multiple accounts

<<<<<<< ours
To add a second Codex account, choose **Add** in **Settings → Accounts** ([Accounts](./accounts.md#add-an-account)). It gives the new account its own folder for its sign-in and keeps sessions shared with your existing Codex setup.

To do it by hand, configure multiple CLI logins with a **shadow home** so work and personal accounts share one Codex setup:
||||||| base
Configure multiple CLI logins with a **shadow home** so work and personal accounts can continue the same threads:
=======
Choose **Settings → Providers → Add provider → Codex** for a second CLI login. Sign in on the host using a fresh directory.
>>>>>>> theirs

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | Config folder | Account folder      |
| -------------- | ------------- | ------------------- |
| Codex Work     | `~/.codex`    | _(leave empty)_     |
| Codex Personal | `~/.codex`    | `~/.codex_personal` |

![Settings → Providers with a Codex instance selected; its Config folder and Account folder fields are highlighted](./images/provider-instance-card.webp)

- Both instances must share the same **Config folder**. Keep the account folder fresh—don't copy your full Codex home into it.
- The second account needs file-based credential storage (`auth.json`); see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).
- Use a separate **Config folder** (no account folder) if you want completely isolated sessions.

<<<<<<< ours
To switch accounts mid-thread, [pick an account](./accounts.md#pick-or-pin-an-account) in the composer, or pick another compatible Codex instance sharing the same **CODEX_HOME path** from the model picker. The new account continues from a summary of the conversation.
||||||| base
To switch accounts mid-thread, pick another compatible Codex instance sharing the same **CODEX_HOME path** from the model picker.
=======
To switch accounts mid-thread, pick another compatible Codex instance sharing the same **Config folder** from the model picker.
>>>>>>> theirs

## Connect a ChatGPT account

**Add provider → Codex → Connect a ChatGPT account instead** (**ChatGPT** on mobile) runs a separate copy without CLI features such as image generation, subagents and usage windows. If remote sign-in stalls, paste the full localhost redirect into the sign-in panel.

On web or desktop finish work before **Switch to Codex CLI → Switch**. Switching stops running threads and resumes from summaries. Check the CLI login first, especially on the main instance. **Switch back** reverses the choice.

## Features and options

- **Persistent** reasoning can consume limits faster. RuCode overrides `model_reasoning_effort` when you explicitly select a level.
- For supported accounts enable image generation in new sessions with `-c features.image_generation=true` in **Launch arguments**. For audio install and enable Sound and type `$sound`.
- For MCP OAuth select **Settings → Tools → Sign in**, approve in your browser and paste the redirect into **Finish sign-in**.
- `/feedback <description>` uploads the conversation and Codex logs to OpenAI.

## OpenAI Chrome extension

Using your signed-in Chrome profile via [OpenAI's Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) requires a browser connection for the Codex thread. For remote environments, forward the remote page's port or use a reachable URL—RuCode's built-in preview browser uses its own separate session.
