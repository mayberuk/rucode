# Needs you

**Needs you** is one list of the questions waiting for your answer and the work that is ready for
you to try. It works on web, desktop and mobile, across your connected machines.

## Set Chief

Chief is one ordinary thread per machine that you talk to about everything else. Open a thread's
menu and choose **Make this Chief**. Choose **Not Chief** in the same menu to undo it.

Without a Chief, everything on this page works except typing yes and answers that no other chat can
take.

## Open it

Choose **Needs you** at the top of the sidebar, or in the command palette. Its count is the one
number for everything that waits for you. **Ready to try** below it opens a list of its own.

## What counts

A question that is open, meant for you and can be answered now, and a thread that waits for you in
its own chat. A thread's line opens its chat, because only the chat can answer it.

Items are grouped by project. The first one is open, and the next opens when you answer. A question
that is about to be decided without you comes first and shows the time left. The others are newest
first. A question the coordinator passed on counts from that moment.

Each question says what happens if you leave it. A question whose time ran out still counts, because
your answer still does.

**Steps for later** at the end of the page holds steps that are planned but not due. They are not counted.
A step moves up by itself when it becomes due. **Answer it early** shows its answers.

Steps recorded by an older dispatch are not written for you to read, so the page shows only the work
they belong to and leads to its chat or board. They can't tell when they are due, so look there when you
finish a piece of work.

## Answer

Choose an answer, or press its number while the question has the focus. The next question opens by
itself, and takes numbers once you open it yourself, so a key pressed twice answers only one. **Suggested** marks the one the agent would pick. If the question asks you to judge something, open that first
with the button above the answers. Choose **Close without answering** if it no longer matters: nothing is picked, not even the answer it would have chosen by itself. An answer
goes to the thread that asked. For a thread a coordinator oversees, or a Codex thread, it is posted in Chief's
chat and passed on. While an answer is held, **Undo** shows the seconds left. A question whose answer can't be undone says so before you choose.
A coordinator acts on your answer at once. To say more than the answer does, write in the question's chat. Your last answer stays in
its place until you leave the page.

If the question was already closed with another answer, a short correction follows yours in the
chat.

### Questions only you can settle

Some questions, such as spending or a release, need your own decision. A chat message never approves
one: press its button. Your answer is recorded first, and the thread that asked hears of it after
that. If it is refused, nothing is posted, and the question shows why.

dispatch takes some of these answers only from a terminal. The question says so above its answers, and
choosing one shows the command to run.

### Type yes

In Chief's chat, send only `yes` to answer the newest question yes. Coordinator cards, questions you
already answered, steps for later and questions whose time ran out are left out. It works when Chief
has no question of its own open, and never for a question only you can settle.

The answer takes effect after 60 seconds, and you can **Undo** it until then. After that it goes to
the thread that asked. If your yes can't be used, the list says why, and you can use the buttons.

## Ready to try

A thread reports here once its work is merged and installed, with how to try it. A report is
refused while a linked pull request is still open.

**Installed** means the version was checked. **Should be** means only the thread's word.

Choose **It works** when you have tried it, and **Undo** to bring it back. Choose
**It doesn't work** to open the thread with a message started for you.

**Chats that finished overnight** lists what finished or stopped during quiet hours. They are not counted,
because there may be nothing to try: open one to read it, or choose **Clear** when you are done with them.
A chat that is not done is not listed: Chief, a coordinator, one that waits for your answer or for its
own background work, and one a coordinator oversees until its work is done.

An entry you took off the list moves to **Older** after one day, and any other after 14 days. Nothing
is deleted.

## When a thread settles

- No thread settles by itself while a question for you names it.
- A thread a coordinator oversees settles on merge only after it reports ready to try. If it never
  reports, it still settles after idling.
- Other threads [settle](./thread-sidebar.md#settlement-rules-and-hooks) as usual.

## Quiet hours

Phone alerts are held from 22:00 to 07:00 in the machine's time zone. Threads that finish
overnight send no alert. At 07:00 you are alerted about the threads that still wait for you, not
about the recorded questions on this page. Change the hours or turn them off in
**Settings → Notifications → Quiet hours on the phone**.

Phone alerts need [T3 Connect](./mobile-notifications.md).

## Chief's compaction

A Claude Chief compacts a long chat by itself, at least 30 minutes after your last exchange. Your
questions and **Ready to try** entries are kept outside the chat, so compacting removes none. It does
not compact while its chat has a question for you.

In any Claude thread, open a finished compaction line to read what it kept.
