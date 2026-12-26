# Needs you

**Needs you** is one list of the questions waiting for your answer and the work that is ready for
you to try. It works on web, desktop and mobile, across your connected machines.

## Set Chief

Chief is one ordinary thread per machine that you talk to about everything else. Open a thread's
menu and choose **Make this Chief**. Choose **Not Chief** in the same menu to undo it.

Chief's row in the sidebar shows two counts: **Needs you** and **Ready to try**. Either one opens
the list. You can also open it with **Needs you** in the command palette.

## What counts

A recorded question that is still open and meant for you, and a coordinator card that waits for
you. A question a thread asks in its own chat stays in that chat. The page says how many questions
are with the coordinator or between agents and so are not counted.

Questions whose time ran out are folded under **Ran out of time**.

## Answer

Choose an answer on the question, or **Not needed** if it no longer matters. An answer goes to the
thread that asked. For a thread a coordinator oversees, or a Codex thread, it is posted in Chief's
chat and passed on. While an answer is held, **Undo** shows the seconds left.

### Type yes

In Chief's chat, send only `yes` to answer the newest question yes. It works when Chief has no
question of its own open. The answer takes effect after 60 seconds, and you can **Undo** it until
then. If your yes can't be used, the list says why, and you can use the buttons.

## Ready to try

A thread reports here once its work is merged and installed, with how to try it. A report is
refused while a linked pull request is still open.

- **Installed** means the version was checked.
- **Says it's installed** means only the thread's word.

Threads that finish during quiet hours appear too, as **Finished overnight** or
**Failed overnight**.

Choose **Done** when you have tried it, and **Undo** to bring it back. After 14 days an entry moves
to **Older**. Nothing is deleted.

## When a thread settles

- No thread settles by itself while a question for you names it.
- A thread a coordinator oversees settles on merge only after it reports ready to try. If it never
  reports, it still settles after idling.
- Other threads [settle](./thread-sidebar.md#settlement-rules-and-hooks) as usual.

## Quiet hours

Phone alerts are held from 22:00 to 07:00 in the machine's time zone. Threads that finish
overnight send no alert. At 07:00 you are alerted about what still waits for you. Change the hours
or turn them off in **Settings → Notifications → Quiet hours on the phone**.

Phone alerts need [T3 Connect](./mobile-notifications.md).

## Chief's compaction

A Claude Chief compacts a long chat by itself, at least 30 minutes after your last exchange. Your
questions and **Ready to try** entries are kept outside the chat, so compacting removes none.

In any Claude thread, open a finished compaction line to read what it kept.
