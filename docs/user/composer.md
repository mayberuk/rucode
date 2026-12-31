# Messages and context

Use the composer to send prompts, attach files, reference threads or pull requests, invoke skills, and steer or queue follow-ups.

## Limits and large pastes

- **Message length**: Up to 120,000 characters.
- **Large pastes**: Pasting 32 KiB+ of text (or any paste that would exceed the message limit) turns it into a text-file attachment so it doesn't bloat the prompt. Use `Cmd+Shift+V` (Apple) or `Ctrl+Shift+V` (Windows/Linux) to paste inline instead.

## Formatting

The composer renders Markdown live as you type and reveals raw markers when your cursor enters styled text. The agent receives the exact Markdown you typed.

- Disable live styling, list continuation and nesting, and wrapping of selected text in **Settings → Chat → Rich text composer**.
- Standard Markdown triggers (`- `, `1. `, `- [ ] `, `> `, `# `, `---`, and ` ``` ` + Enter) create lists, quotes, headings, rules, and code blocks.
- In lists/quotes, `Shift+Enter` continues (or exits on an empty line), and `Tab` / `Shift+Tab` indents or outdents.
- In code blocks, `Enter` keeps indentation, `Tab` / `Shift+Tab` indents selected lines, and closing ` ``` ` + Enter (or two blank lines) exits the block.

## Attach files

Attach up to **100 files** per message:

- **Images**: Up to 10 MiB each, 80 MiB total per message. HEIC/HEIF photos are converted to JPEG, and oversized photos are resized automatically.
- **Other files (including videos)**: Up to 50 MiB each (subject to environment limits). On web and desktop, you can attach files up to 2 GiB each on this computer or over a direct LAN or Tailscale connection. Video attachments pass a file path. Only [Antigravity](./providers-antigravity.md#skills-and-attachments) sends supported videos natively to Gemini models.

Files upload to the environment's machine as soon as you attach them, and all uploads must finish before sending. Provider and model limits still apply.

- **Web and desktop**: Drag or paste files, or use the paperclip to pick them. When the paperclip opens a menu, choose **Files…** for files, **Folder…** for a local folder on desktop, or **Note…** (also `Alt+Shift+N` on Windows and Linux or `⌥⇧N` on macOS) when notes are offered. Reloading before an upload finishes requires re-attaching.
- **Mobile**: Pick files, share into RuCode via the system share sheet, or drag images in Android split screen.

In the desktop app, when the thread's environment runs on this computer, drag a
folder onto the composer or choose **Folder…** from the attach button to add its
path. Nothing is uploaded, so there is no size limit; the agent reads the folder
in place.

See [images and videos](#images-and-videos-in-messages) for previewing and saving media.

## Send while the agent is working

Choose your default follow-up behavior in **Settings → Chat → Follow-up behavior** (per client):

- **Queue**: Holds the message on the server for the next turn.
- **Steer**: Injects the message into the running turn (when supported by the agent).

Shortcuts while a turn is running:

- **Opposite action**: `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) uses the non-default action. If your send shortcut already requires `Cmd/Ctrl+Enter`, add `Shift`. On mobile, long-press the send button or use `Cmd/Ctrl+Return` on a hardware keyboard.
- **Send oldest queued message now**: `Ctrl+Enter` sends the first queued message immediately outside the terminal and other text inputs (including while typing in the composer on macOS, or when the composer is empty on Windows/Linux). `Cmd+Shift+Enter` (macOS) or `Ctrl+Shift+Enter` (Windows/Linux) works from anywhere outside the terminal, including while typing in the composer. Remap `thread.steerQueuedMessage` in **Settings → Keybindings**.

- **Edit most recently queued message**: `Option+Up` (macOS) or `Alt+Up` (Windows/Linux) at the start of the composer (`thread.editQueuedMessage`).

Slash commands (such as `/compact` or `/context`) wait for the current turn to finish rather than steering into it. [Goal](#goals) commands are the exception.

## Queue messages offline on mobile

Mobile keeps local copies of draft attachments so you can preview them and queue messages offline. Uploads resume on reconnect, and drafts/queued messages survive app restarts and T3 Connect sign-out (restored when signing back into the same account).

## Custom models and defaults

- **Remembered defaults**: RuCode remembers your last provider, model, and options for new threads. A project's configured model overrides this. Leaving reasoning level or service tier unset uses the provider's default.
- **Custom models**: Add unlisted models in **Settings → Providers → Models** (web and desktop; not supported for Antigravity, which uses its account catalog).
- **Rename a built-in model across all clients**: Add an entry in the server's `userdata/settings.json`:

```json
{
  "providerInstances": {
    "codex": {
      "driver": "codex",
      "config": { "customModels": [{ "slug": "gpt-5.5", "name": "Team GPT" }] }
    }
  }
}
```

## Comment on an assistant response

**Web and desktop**

Select text within one assistant response or an expanded proposed plan. Press `C` or choose
**Comment**, type your comment, and press `Enter` to add it.
Use `Shift+Enter` for a new line.
Press `Esc` twice to discard an unsaved comment. To add the comment and send immediately,
press `Cmd+Enter` on macOS or `Ctrl+Enter` on Windows and Linux.

Comments gather above the composer, and each passage stays highlighted. When you send a message,
the agent receives your comments before any text you type. For each comment, the agent receives
the quoted passage, a reference to the original message, and then your comment.
The quoted text and comment count toward the message limit.

Choose **Ask in side chat** to start a separate conversation with the selected passage in its draft.
Select a quote in a sent message to return to its source. The saved quote stays readable
if its source is unavailable or has changed.

- **Mobile**: Long-press an assistant response or proposed plan, select text, and tap **Cite**. Tap a quote chip to edit its comment, remove it, or jump to the source message.

## Answer the agent's questions

On web and desktop, your answers stay with the question block while you write your message.
You can edit an option or add a note in the block. When you send your message, your answers
go with any text you type in the composer.

Text the agent wrote around a question shows under it. When it isn't clear which lines are
answers, you get a text field instead of buttons.

A thread shows **Input** until you answer the questions in its last reply, or until a newer
reply doesn't ask them. To set them aside without answering, choose **Dismiss question** from the thread's menu.

## Recall a sent prompt

On web and desktop, press `ArrowUp` in an empty composer to recall earlier prompts in the thread. Older prompts load as you reach them. Press `ArrowDown` to move forward. Recall restores prompt text along with thread and machine mentions. Editing a recalled prompt turns it into a normal draft.

## Suggested next prompt

After a turn completes, the empty composer shows a predicted next message (tab complete) for providers that support it. It is on by default. Turn it off in **Settings → Threads → Suggest next prompt** (web and desktop). Each environment keeps its own setting.

- Press `Tab` or `Right Arrow` to accept or `Escape` to dismiss. On mobile, type a space in the empty composer to accept.
- Each suggestion uses one cached request against your plan's usage. Predictions never run tools.
- Open threads may need a restart to pick up a change to the setting. Codex needs CLI version 0.165+ (update in **Settings → Providers**).

## Recap

On web and desktop, a recap card above the composer catches you up on a thread. It shows the thread's live state (whether it is running, uncommitted files, pull request and checks), and a short summary of what the thread is about, what was decided, what is still open, and your last ask and the agent's last reply.

RuCode offers a recap when you open a thread that has finished a run and that you haven't visited for an hour (change this in **Settings → Appearance → Offer a recap when you return after**, or turn it off). You can also ask for one at any time with **Recap** in the thread's menu or the command palette. To bind a key, assign one to `thread.recap` in **Settings → Keybindings**.

The summary is written only when you ask for it, with one small model call. The thread's agent is not involved and the thread is not changed. The default model is Haiku 5.5 when Claude is set up, otherwise your text generation model. Pick another in **Settings → Providers → Text generators → Recap model**. Long threads are summarized from the first message and the most recent ones, and the card says so.

The summary is a short note, not a record of what happened. Check the live state or the thread itself before relying on it. Choose **Write it again** to regenerate it; until the thread gets new messages, reopening it in the same session shows the same recap without another call.

When new messages arrive, the summary stays and the card says how many there are since it was written. Choose **Update** to rewrite it. If you choose **Recap** on a summary that is behind, the old one shows while RuCode updates it.

## Edit an earlier prompt

On web and desktop, select **Edit from here** under a sent message to rewind the conversation to before that message and return it to the composer:

- **Revert and keep changes**: Rewinds the conversation only.
- **Revert files too**: Restores workspace files to the checkpoint before that message (including your own edits). Only available for worktree threads when no other thread or active session shares that directory.

Rewinding removes later messages from the active thread and provider history (requires provider rewind support), but cannot undo external actions or separate provider memory.

## Prompt stash

On web and desktop, press `Cmd+S` (macOS) or `Ctrl+S` (Windows/Linux) to stash the current draft and its attachments (wait for uploads to finish first). Press the same shortcut in an empty composer to restore the stash (or open the stash menu if you have multiple).

- Holds up to 100 prompts in browser storage; stashes are never auto-deleted.
- Stashes with uploaded files must be restored in their original environment. Uploads expire after 24 hours; use **Attach again** or remove expired files before sending.

## Read replies aloud

Choose a speech provider in **Settings → Voice → Read aloud**, then use **Read aloud**
beside a completed assistant reply. Select it again to stop playback. Leaving the
thread stops it; on mobile, screens opened over the thread, such as a file preview, keep it
reading. Code blocks are skipped by default.

The paragraph and the word being read are highlighted, and the thread scrolls along until
you scroll away. ElevenLabs reports when each word is spoken. For Grok TTS, OpenRouter and local
models, the highlighted word is an estimate unless you download **Word timing** (about 200 MB) in
**Settings → Voice → Read aloud**. With it, your environment lines the reply's words up with the
audio, and reading picked up at a word starts right on it rather than at its sentence. Words not
written in the Latin alphabet are still estimated.

While a reply is read, a small player above the composer pauses, stops, and changes the speed,
and brings you back to the word being read after you scroll away. Click or tap any word in the
reply to continue reading from it. You can also select text in a reply and choose **Read from
here**.

System voices run on your device. Grok TTS, OpenRouter, and ElevenLabs send the reply text
through your selected environment and use API billing. They share the API keys saved for dictation. Choose a model and
voice, then use the preview to try it. For OpenRouter, you can choose **Sign in with OpenRouter**
instead of pasting a key: OpenRouter creates a key for your environment after you approve it. If
your environment isn't reachable over HTTPS or on this computer, OpenRouter shows a code to paste
back into RuCode instead.

**Local model** reads replies on your selected environment, so the text never leaves it.
Download a model once from the same settings page, where you can search models and filter them by
language. The list starts filtered to your language, so clear the filter to see every model.
Kokoro (about 220 MB) is the default, with natural English voices plus Spanish, French, Hindi,
Italian, and Portuguese. Qwen3-TTS 1.7B (about 2.8 GB) sounds the most natural and reads numbers
and units best in ten languages, but needs a GPU and about 7 GB of memory; Qwen3-TTS 0.6B (about
2 GB) is close behind and lighter. Tiny models such as Kale TTS, Piper, Kitten TTS Mini, and
Pocket TTS stay fast without a GPU, while the largest need a GPU and several gigabytes of memory.
Models with recorded voices imitate speakers from LibriTTS-R audiobook recordings. A few models
are licensed for non-commercial use only, and their descriptions say so. Like dictation models,
they reuse a copy already in the Hugging Face cache, and on web or desktop you can paste the path
of a copy elsewhere and choose **Use existing**. Local models use the GPU through Metal on Apple silicon Macs and Vulkan on Windows
and Linux, and run on macOS, Windows, and Linux with glibc 2.28 or newer.

On mobile, **Background playback** allows speech to continue while the app is in the background.

## Voice input

Dictate into the composer with the microphone button or `mod+shift+d` (web and desktop). Audio stays on-device or goes only to an environment/provider you explicitly choose in **Settings → Voice**. See [Voice input](./voice-input.md) for setup, mobile dictation, and microphone priority.

## Queued messages

Queued messages appear at the end of the thread (web/desktop) or above the composer (mobile). From a queued message you can:

- **Send now**: Injects it immediately into a running turn (or moves a slash command to the front of the queue).
- **Edit**: Opens the message and its attachments in the composer without losing your existing draft.
- **Remove**: Cancels the queued message.

If you stop the agent or the server restarts, queued messages pause in order. Click **Resume** in an empty composer (or send a new message) to continue. When the provider supports native continuation, **Resume** continues without sending a new prompt.

After a restart, a message that was on its way says **RuCode restarted. The agent may not have got this.** RuCode does not resend it, because the agent may already have it. Check the last reply, then choose **Send now**, edit it, or remove it. A message that was still waiting its turn cannot have arrived; a line above the queue says it waits until you send it.

A chat's first message that never reached the agent goes out by itself after an update or restart, with [Continue threads after restarts](./updating.md#continue-threads-after-restarts) on. After a crash it waits for you.

## Send later

On web and desktop, write a message in a chat and press the clock beside send, then choose when it goes. While the agent works you can also choose **When it's finished**, which queues it.

A scheduled message waits at the end of the thread, where you can send it now, edit it or cancel it. The server sends it, so the computer running RuCode has to be on. A message is held, and says why, when you stop the chat, archive it or that computer was off at the time. Turning off **Settings → Chat → Send later** holds everything waiting.

## Commands and skills

Type `/` for commands or `$` for skills from the selected environment and provider.

Type `:skill-name` to use the same skill picker as a text expander on web, desktop, or mobile. Choosing a local skill inserts its instructions into your draft, without the YAML metadata. Edit or remove the text before sending; the skill file stays available for reuse. Unreadable or truncated files leave your draft unchanged. Remote-only skills still use `$` invocation.

- Skills also appear in the `/` menu unless you disable **Settings → Chat → Show skills in slash menu** (under Advanced).
- Provider commands must start the message. `/model` and `$` skills work on any line.
- `/note` and `/flag` save the words after them to [Notes](./notes.md), with any attached images, and send nothing to the agent. Use `/flag` for something broken.
- `/fork` opens a new thread with the conversation through the last completed agent reply.
- `/compact` reduces context usage when supported by the provider.
- `/handoff` asks the agent to write a summary and [continue in a fresh thread](./thread-handoff.md).
- `/clear` starts a fresh provider session in the same thread (earlier messages and diffs stay visible above a **New session** divider).
- After adding or changing skills, plugins, or MCP servers, run **Restart agent session** from the command palette so your next message picks up the new config.
- Turn on **Settings → Appearance → Thread details → Context window** to view reported context usage. For automatic idle compaction on Claude, see [compact long conversations](./providers-claude.md#compact-long-conversations).

Each message in a long chat costs more, because the agent reads the whole conversation again. When such a chat is idle, a line above the composer offers **Continue in a fresh chat**, which does the same as `/handoff` and keeps what you have typed. Close the line and it stays closed for that chat on all your devices.

## Goals

With Codex, Claude, and OpenCode 2.2.5+, send `/goal <criteria>` (for example, `/goal all tests in packages/api pass`) so the agent keeps working across turns until the goal is met.

- `/goal` shows the current goal; `/goal clear` removes it.
- Codex and OpenCode support `/goal pause` and `/goal resume` (stopping pauses the goal).
- On Claude, stopping ends the current turn but keeps the goal active for your next message.
- Sending a new goal or `/goal resume` while working interrupts the current turn unless queued; `/goal clear` and `/goal pause` interrupt only when the agent is actively working on the goal.

## Context in your message

Attached context—files, terminal excerpts, diff/file review comments, preview annotations, pull requests, and threads—appears as inline chips at your cursor. Click a chip to inspect or open its source; copy/paste and [Prompt stash](#prompt-stash) preserve chips across drafts.

- **Pull requests (`#`)**: On web and desktop, type `#` to browse recent PRs in the current repository (linked PRs appear first), type digits to match by number, or type a word to search by text.
- **Threads (`@`)**: Type `@` and part of a thread title to reference a thread on the same server (or on a linked machine when Linked environments is enabled). You can also drag threads from the sidebar onto the composer, or paste a copied thread link. The prompt carries only a reference—the agent reads the thread on demand. Dropping a thread from an unlinked environment attaches a snapshot transcript file instead.
- **Notes (`@`)**: Type `@` to see today's open notes in the current project, or type words from the title to find a note to attach. See [Notes](./notes.md#attach-notes-to-a-message).
- **Projects (`@`)**: Type `@` and part of a project name to insert its folder path. Projects on the thread's machine appear with their full paths, even outside the current workspace. This references the project folder without changing the thread's workspace; the agent's file access permissions still apply.
- **Models (`@`)**: Type `@` and part of a model or provider name (e.g. `@opus` or `@opus:opencode`) to reference a model in your prompt (such as for delegation) without changing the thread's model.
- **Images vs. files**: Images keep a thumbnail shelf above the composer plus optional inline chips; files live only as inline chips (deleting the last chip removes the file).

A [Slack conversation](./slack.md) can be context too. Attach it with **Mention in composer**
and the agent can read the conversation live from Slack when the turn runs.

## Attached files

Select any file chip in a draft or sent message to preview it (syntax-highlighted code/JSON, rendered/raw Markdown/HTML/CSV/TSV, audio playback, and ZIP folder browsing). Select **Load anyway** when a remote attachment exceeds the preview download limit.

When a preview asks for a file password, enter it and select **Unlock**. RuCode uses the password on your device. Web and desktop can unlock supported PDF, ZIP, Office, and OpenDocument files. The mobile app can unlock ZIP attachments, and Android can unlock PDFs. Ebooks protected by DRM need a compatible reader.

## Images and videos in messages

Select an image or video attachment or link to preview it.

- **Web and desktop**: Right-click media to save it or copy its path/URL.
- **Desktop**: Right-click media or any file link and choose **Copy file** to paste the file itself into Finder, Explorer, or another app. A file on a remote environment is downloaded first. On Linux with Wayland, return to RuCode if you switched away during the download; the copy finishes then.
- **Mobile**: Long-press a thumbnail and choose **Save or share**.

File links point to the file on the environment's machine, so moving or deleting the original breaks the preview—save a copy if you need to keep it.

## Files outside the workspace

Following an agent's file link to a file outside the workspace opens it read-only. External HTML files cannot load neighboring scripts, styles, or images.

## HTML and PDF files in the file viewer

On web and desktop, HTML and PDF files open rendered (HTML previews are sandboxed from your RuCode session; line-specific HTML links open source view). On mobile, PDFs open in the native iOS viewer or an installed Android viewer.
