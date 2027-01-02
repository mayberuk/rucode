# Messages and context

## Attach files

Drag or paste up to 100 files, or use the paperclip to pick them. When the paperclip opens a menu, choose **Files…** for files, **Folder…** for a local folder on desktop, or **Note…** (also `Alt+Shift+N` on Windows and Linux or `⌥⇧N` on macOS) when notes are offered. Mobile also accepts shares from other apps. Uploads start immediately on the thread's machine. Wait for them to finish before sending or reloading.

- Images allow 10 MiB each and 80 MiB total. Other files allow 50 MiB each, up to 2 GiB on web and desktop for local or direct LAN/Tailscale connections. Provider limits still apply. Most agents get a video path. [Antigravity](./providers-antigravity.md#skills-and-attachments) can send video to Gemini.
- On local desktop, **Folder…** gives the agent a path without uploading.
- When answering an agent's **question**, choose **Attach files**, paste an image or tap the mobile attachment button. Only custom answers support files. The 100-file limit covers the entire set of answers. The agent gets saved paths.
- Messages allow 120,000 characters. Pastes of 32 KiB or more become files. `Cmd/Ctrl+Shift+V` pastes inline and **skips [secret detection](./secrets.md)**.

Open a file chip to preview. **Unlock** uses the password on your device. Save a copy before the host file moves or disappears. Right-click media or long-press on mobile for save options. Pause a video for **Copy video frame**.

## Reference work

- Quote reply or plan text to [comment on it](#comment-on-an-assistant-response). Change live formatting in **Settings → Chat → Rich text composer**.
- Type `@` to see today's open notes in the current project, or type words from a title to find a note. See [Notes](./notes.md#attach-notes-to-a-message).
- To give the agent a [Slack conversation](./slack.md), use **Mention in composer**. The agent reads it live from Slack when the turn runs.
- Type `@` for a thread, project path, model, computer, or Slack person or channel. A mention leaves the workspace and model unchanged. Agents read referenced threads on demand. Dragging a thread from an unlinked environment attaches a transcript instead.
- On web and desktop, type `#` and a PR number or search term.

### Labels for links and names

On web and desktop, what you write or paste turns into a short label: GitLab merge requests and pipelines with their state, GitHub pull requests, commits, connected computers, tickets from a tracker you are signed in to, and Slack people and channels. The agent still gets the full link. Press `Backspace` right after a label to turn it back into text. Text in code stays as it is.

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

## Send while the agent is working

Choose **Settings → Chat → Follow-up behavior → Queue** for the next turn or **Steer** to change the current one where supported. For the opposite action, press `Cmd/Ctrl+Enter` (add Shift if that's your send shortcut) or long-press Send on mobile.

Find queued messages below the conversation or above the mobile composer. **Edit** preserves your draft. **Remove** cancels. **Send now** steers immediately, except for slash commands that must wait. On web and desktop, `Option/Alt+Up` at the start of the draft edits the newest queued message.

After a stop or restart, choose **Resume** in an empty composer to release paused messages. Mobile queues offline and resumes uploads on reconnect.

After a restart, a message that was on its way says **RuCode restarted. The agent may not have got this.** RuCode does not resend it, because the agent may already have it. Check the last reply, then choose **Send now**, edit it, or remove it. A message that was still waiting its turn cannot have arrived; a line above the queue says it waits until you send it.

A chat's first message that never reached the agent goes out by itself after an update or restart, with [Continue threads after restarts](./updating.md#continue-threads-after-restarts) on. After a crash it waits for you.

## Send later

On web and desktop, write a message in a chat and press the clock beside send, then choose when it goes. While the agent works you can also choose **When it's finished**, which queues it.

A scheduled message waits at the end of the thread, where you can send it now, edit it or cancel it. The server sends it, so the computer running RuCode has to be on. A message is held, and says why, when you stop the chat, archive it or that computer was off at the time. Turning off **Settings → Chat → Send later** holds everything waiting.

## Prompt stash

On web and desktop, `Cmd/Ctrl+S` stashes a draft after uploads finish. Press it in an empty composer to restore. Uploaded files require the original environment and expire after 24 hours. Choose **Attach again** if needed. Use Up and Down in an empty composer to recall sent prompts.

## Recap

On web and desktop, a recap card above the composer catches you up on a thread. It shows the thread's live state (whether it is running, uncommitted files, pull request and checks), and a short summary of what the thread is about, what was decided, what is still open, and your last ask and the agent's last reply.

RuCode offers a recap when you open a thread that has finished a run and that you haven't visited for an hour (change this in **Settings → Appearance → Offer a recap when you return after**, or turn it off). You can also ask for one at any time with **Recap** in the thread's menu or the command palette. To bind a key, assign one to `thread.recap` in **Settings → Keybindings**.

The summary is written only when you ask for it, with one small model call. The thread's agent is not involved and the thread is not changed. The default model is Haiku 5.5 when Claude is set up, otherwise your text generation model. Pick another in **Settings → Providers → Text generators → Recap model**. Long threads are summarized from the first message and the most recent ones, and the card says so.

The summary is a short note, not a record of what happened. Check the live state or the thread itself before relying on it. Choose **Write it again** to regenerate it; until the thread gets new messages, reopening it in the same session shows the same recap without another call.

When new messages arrive, the summary stays and the card says how many there are since it was written. Choose **Update** to rewrite it. If you choose **Recap** on a summary that is behind, the old one shows while RuCode updates it.

## Edit an earlier prompt

Choose **Edit from here** on web or desktop. **Revert and keep changes** rewinds the conversation and preserves files. **Revert files too** restores the checkpoint, **discarding your own later edits**. It requires an unshared worktree. Rewind needs provider support and can't undo external actions.

## Commands and skills

Type `/` for commands or `$` for [skills](./tools.md). Use `:skill-name` to insert editable local instructions. Start provider commands at the beginning of a message.

- `/compact` reduces context where supported. `/clear` starts a new session with earlier messages still visible.
- `/note` and `/flag` save the words after them to [Notes](./notes.md), with any attached images, and send nothing to the agent. Use `/flag` for something broken.
- `/handoff` asks the agent to write a summary and [continue in a fresh thread](./thread-handoff.md).
- `/fork` starts another thread through the last completed reply. Use [side chats](./thread-sidebar.md#side-chats) for a quick question.
- If a tool change hasn't applied, run **Restart agent session** from the command palette.

Each message in a long chat costs more, because the agent reads the whole conversation again. When such a chat is idle, a line above the composer offers **Continue in a fresh chat**, which does the same as `/handoff` and keeps what you have typed. Close the line and it stays closed for that chat on all your devices.

## Goals

With Codex, Claude, and OpenCode 2.2.5+, send `/goal <criteria>` (for example, `/goal all tests in packages/api pass`) so the agent keeps working across turns until the goal is met.

- `/goal` shows the current goal; `/goal clear` removes it.
- Codex and OpenCode support `/goal pause` and `/goal resume` (stopping pauses the goal).
- On Claude, stopping ends the current turn but keeps the goal active for your next message.
- Sending a new goal or `/goal resume` while working interrupts the current turn unless queued; `/goal clear` and `/goal pause` interrupt only when the agent is actively working on the goal.

## Custom models and defaults

Choose a default in **Settings → Threads** on web or desktop. A project's available default takes priority over the environment's. Without either, RuCode tries your last selection. Add unlisted models in the provider’s **Models** section under **Settings → Providers** except for Antigravity.

Use Tab or Right Arrow to accept a suggested prompt (space on mobile) or Escape to dismiss. Suggestions use your plan. Disable **Settings → Threads → Suggest next prompt** to stop requests.

## Switch providers

When switching providers or resuming a fork without native history, repeat essential constraints and reattach files. The new session gets selected history, prioritizing the original request and recent turns. It can retrieve older messages. Attachments and reasoning traces don't transfer. Set `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP` on the server to change the initial allowance (default 16,000 tokens, range 1,024–64,000).

## Activity log

Expand a step to inspect commands and output or **Open diff**. Under **Settings → Chat → Tool calls in chat** (**Appearance** on mobile), hide successful calls or select **Zen** to hide intermediate messages too. Approvals, questions and errors remain visible.

On web and desktop, **Settings → Chat → Screen reader announcements** reads progress. **Screen reader window title** exposes thread and project names on shared screens.

## Read replies aloud

In **Settings → Voice → Read aloud**, choose a device voice, download a model on the environment or select a paid provider. Cloud voices send reply text through your environment to that provider. Check local model licenses before commercial use. Choose **Read aloud** beside a reply to start or stop, or select text → **Read from here**. For dictation see [Voice input](./voice-input.md).
