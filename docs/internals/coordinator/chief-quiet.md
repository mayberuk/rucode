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

`ChiefHold` holds ordinary agent sends to a quiet Chief that is on, including sends from linked servers. The first held message starts a five-minute window. If Chief is busy when it ends, the batch waits for Chief to finish, up to ten more minutes before it is queued. A batch carries the full text in arrival order and identifies each chat and server. The sender sees an estimated delivery time. The person's messages, Chief's sends to itself, sends with attachments and scheduled or system wakes bypass the hold. [Hold service](../../../apps/server/src/chief/ChiefHold.ts)

A `chief-awaited` record names a chat and server. When Chief contacts a chat during the person's turn, the record is marked `person`. When Chief asks a question on an agent turn, the mark is `chief`. The first message within 24 hours uses the mark, even if it is only an acknowledgment. It queues a wake immediately with any earlier held messages from that same chat. Other chats keep their place in the ordinary batch. Only `person` changes the wake's cause to `person` and can leave an extra notice available for a later reply within the same window.

The `chief-held` record keys a send by message ID. Each send is `held`, `released` or `passed` through to the queue. The pending `ChiefHold` batch uses `reply-for-person:` when a person mark was used, and `held:` otherwise. It is saved before dispatch, so retries reuse the same batch and a move to another Chief checks the old chat's receipt first. Batches split at 48,000 rendered characters. A single message over that cutoff is queued whole after older batches have been accepted. Turning quiet mode off releases pending messages. Turning Chief off pauses the backlog. New sends from a chat with a backlog wait behind it, while unrelated chats can still send directly to the chat itself.
