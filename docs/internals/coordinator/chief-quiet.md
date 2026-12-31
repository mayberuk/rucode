# How Chief handles quiet wakes

A wake is a turn that starts in Chief's chat. Its cause, the visibility of its reply and the delivery of the incoming message are separate decisions. A `chief-wake` record ties the cause and class to a run and its opening message. The optional snapshot field `wakes` carries the latest 400 agent wakes. Older turns remain visible. [Wake contracts](../../../packages/contracts/src/chief/wake.ts)

## Wake cause

`ChiefWakeCause` is `person` or `agent`. A person's message, a schedule they created, their action on a card or an awaited reply on their behalf gets `person`. Other agent messages, agent schedules, due reminders and cards answered by Chief or by a timeout get `agent`. The server follows continuation and helper links, including helper results steered into a running turn. It checks again at the end, so a person's steer can upgrade an agent wake. An origin it cannot establish is treated as `person` so the reply stays visible.

In `readWakeOrigin`, `cause` controls visibility. `ownAct` lets Chief mark a chat as awaited on the person's behalf. It stays false for an awaited reply alone. `typed` is reserved for a direct message through a client, excluding scheduled and continuation turns. `tellKey` comes from the opening origin, even when a later steer changes the cause. Only a typed prompt can carry kept notices, and a native slash command leaves them waiting for a prompt that can carry them. [Wake origin reader](../../../apps/server/src/chief/wakeCause.ts)

## Reply class and notices

[`classifyChiefText`](../../../apps/server/src/chief/wakeText.ts) picks the first matching `ChiefWakeClass` in this order.

| Class          | When it applies                                               |
| -------------- | ------------------------------------------------------------- |
| `answer`       | The cause is `person`.                                        |
| `failed`       | The agent turn ended without completing.                      |
| `question`     | A card was raised or the reply asks the person for something. |
| `ready-to-try` | Chief marked work ready.                                      |
| `due-reminder` | A due reminder woke Chief and it answered with text.          |
| `short-notice` | A notice was shown.                                           |
| `muted`        | Everything else.                                              |

`textAsks` errs on the side of showing the reply. It looks for a question mark anywhere, a written question or phrases such as “please confirm”. While a turn is running its class is null. A run cut by a server restart can keep that null class in history. The timeline folds routine agent replies and keeps questions, ready work, due reminders, failed replies and notices visible. An unfinished class folds only while the turn is live.

`ChiefWakes` gives quiet agent turns six short notices per local calendar day, with a 300-character limit per message sent as a notice, including questions or due reminders sent that way. Questions and due reminders bypass the daily count. A `person` turn or a turn with quiet mode off bypasses both limits. An awaited chat may have one extra notice. The daily count, the extra notice and the saved overflow survive a restart. Overflow is saved as `chief-notice` records with status `kept` and offered in order on a later typed prompt. The records become `given` when the turn carrying them completes. If that turn fails or stops, the notices can be offered again. [Notice handling](../../../apps/server/src/chief/ChiefWakes.ts)

## Held messages and awaited chats

`ChiefHold` holds ordinary agent sends to a quiet Chief that is on, including sends from linked servers. Each message gets its own latest time from its report: one minute when its chat has stopped, five when the person waits for it, ten for another question or a message without a report, an hour for the rest. The first one due takes everything waiting along, most urgent chat first. Replaying a real day of messages gave these numbers: a shorter wait for questions cost more turns, and a shorter hour saved nothing. If Chief is busy, the batch waits for Chief to finish, up to ten more minutes before it is queued. Work Chief left running in the background does not hold back an urgent message. The sender sees the latest delivery time. The person's messages, Chief's sends to itself, sends with attachments and scheduled or system wakes bypass the hold. [Hold service](../../../apps/server/src/chief/ChiefHold.ts)

A `chief-awaited` record names a chat and server. When Chief contacts a chat during the person's turn, the record is marked `person`. When Chief asks a question on an agent turn, the mark is `chief`. The first message within 24 hours uses the mark, even if it is only an acknowledgment. A report of kind `note` leaves the mark alone, and a `question` carries it without using it up, because the answer is still to come. Only `person` changes the wake's cause to `person` and can leave an extra notice available for a later reply within the same window.

The `chief-held` record keys a send by message ID. Each send is `held`, `riding` with a turn, `released` or `passed` through to the queue. The pending `ChiefHold` batch uses `reply-for-person:` when a person mark was used, and `held:` otherwise. It is saved before dispatch, so retries reuse the same batch and a move to another Chief checks the old chat's receipt first. Batches split at 48,000 rendered characters. A single message over that cutoff is queued whole after older batches have been accepted. Turning quiet mode off releases pending messages. Turning Chief off pauses the backlog. New sends from a chat with a backlog wait behind it, while unrelated chats can still send directly to the chat itself.

Held messages also ride along with any turn of Chief's that starts, as context entries. The `chief-ride` record keeps which run took which messages. They count as delivered only when the run completes and its last start took them along; any other end puts them back in the queue. A run can start again with a prompt or provider that carries no context, so its completion alone proves nothing. Messages the person waits for ride only on the person's own turn, since only a turn with cause `person` shows its reply. A ride needs a provider that puts context entries in the prompt, which only Claude and Codex are trusted to do. A slash command, a resumed turn and a turn Claude starts itself send no context either, so none of them takes a ride. That is judged by the prompt that is sent, not the stored message, because resuming a command that never left sends the command again. Clients get the latest 100 rides, since the list goes to every client again on each change; older turns keep Chief's reply but lose the line for what rode along. [Turn context](../../../apps/server/src/chief/ChiefTurnContext.ts)

A report's fields and main text always reach Chief. Details over 2,000 characters in all are named with their size and an id, and Chief opens them with `chief_open_details` within the same turn. Reports use one text format for Chief, for chats without an inbox and for linked servers that don't know reports, and the web app reads that text back into fields. A sender's own line that looks like a message header or a detail is quoted, so a message can't pose as another chat's. [Message format](../../../packages/shared/src/chief/mail.ts)

## Messages that tag Chief

A person's message that tags Chief is copied to Chief as the person's own message, permissions included. That is why the tag is the one user action agents deliberately cannot perform: an agent that could write it could speak to Chief as the person. For the same reason `t3_queue` refuses to edit any waiting message Chief will read as the person's words: one with the tag, a copy, and in Chief's own chat everything not marked as an agent's. The sending server decides from the stored message whether it is a person's act, never from the text, and the receiving tools accept only linked servers. A tag in an agent's, scheduled or guest message stays a plain link. [Tagged messages](../../../apps/server/src/chief/ChiefCopies.ts)

The two halves share one path even when both chats are on one server. `chief-copy` on the server the message was typed on holds the state the person sees. `chief-copy-received` on Chief's server follows Chief's run, through restarts and usage limits, for up to 24 hours. Chief's message ID comes from the original's, so a lost reply can be retried without Chief getting the message twice.

The chat's notes are an ordinary `t3_thread_send` to Chief, caught before it is sent. A new tool would have cost every chat context for something few use. Notes are quoted under a line that says they give no permission. If the chat's turn ends without notes, the copy leaves at once with what RuCode collected.

A copy goes ahead of agents' queued messages and behind the person's own, and never interrupts Chief. It counts as a `person` wake, so its reply is shown. The answer goes back as Chief's message, and work it starts in the chat is not counted as Chief's.

If the server stops between accepting the person's message and saving the `chief-copy` record, that copy is lost and no line shows it.
