# Needs you

When [Chief](./chief.md) is on, open **Chief** above the workspace switcher for questions it has passed to you and work that's **Ready to try**. Answer a card above the message box, or pick a question from the list there. Your own chats still show their own questions and approvals. On web and desktop, the **Ready to try** list still opens from the command palette. In the native iOS and Android apps, find **Needs you** and **Ready to try** in the thread list.

## When Chief is off

On web and desktop, open the **…** menu at the bottom of the sidebar and choose **Needs you**, or find it in the command palette. It gathers questions that can be answered now and threads that wait in their own chat, across your connected machines. **Ready to try** is its own list: find it in the command palette, or choose **See what is ready to try** on the **Needs you** page. A workspace coordinator can also show questions in its [desk](./coordinator.md#follow-drivers-and-decisions).

## What counts

A question that is open, meant for you and can be answered now, and a thread that waits for you in
its own chat. A thread with a question on the list is counted once.

An agent that asks for an [account only you may choose](./accounts.md#when-an-agent-asks-for-an-account)
adds a question with **Allow** and **No**.

A decision dispatch waits on you for is listed even when no thread or project is in its folder. One
that is two weeks old, from work untouched as long, goes to your coordinator first, which asks you if
it still matters.

When Chief, or the coordinator that runs a thread, takes over a question the thread wrote, it leaves
that thread. It doesn't count as answered, and the thread is told so and can ask again.

**Chats waiting for you**, below the questions, lists every thread that waits for you, also when one of
its questions is on the list above or you settled it. Settling a thread sets its own questions aside, so
a settled one is listed only when something else waits, such as a guest's message. A snoozed thread is
left off until it wakes. A thread a coordinator runs is listed only when it waits for you: an approval, a
direct request for your input, or a coordinator record that says so.
Each line says what the thread waits for, or that its question is in the list above. A question can be in both
places in other words. Choose a line to
answer in its chat. A thread under a tag you hid is left out.

Questions are grouped by project. The first one is open, and the next opens when you answer. A question
that is about to be decided without you comes first and shows the time left. The others are newest
first. A question the coordinator passed on counts from that moment.

Each question says what happens if you leave it. A question whose time ran out still counts, because
your answer still does. When the time runs out, or the piece of work it belongs to starts or merges, the chat
that asked is asked once whether it is still needed. That work can close it as not needed, never as an answer
for you.

**Steps for later** at the end of the page holds steps that are planned but not due. They are not counted.
A step moves up by itself when it becomes due. **Answer it early** shows its answers.

Steps recorded by an older dispatch are not written for you to read, so the page shows only the work
they belong to and leads to its chat or board. They can't tell when they are due, so look there when you
finish a piece of work.

When a machine goes offline, what was last seen there stays on both lists and in the counts. You can
answer again once it is back.

## Answer

Choose an answer, or press its number while the question has the focus. The next question opens by
itself, and takes numbers once you open it yourself, so a key pressed twice answers only one. **Suggested** marks the one the agent would pick. If the question asks you to judge something, open that first
with the button above the answers. When offered, **Close without answering** clears a question without picking an answer. While an answer is held, **Undo** shows the seconds left. A question whose answer can't be undone says so before you choose.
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

## Ready to try

A thread reports here once its work is merged and installed, with how to try it. A report is
refused while a linked pull request is still open.

In Chief, **Ready to try** offers at most three things, each with its first step. Press one to open it, then choose **It works** after trying it, or **Not quite** to say what went wrong. **Open** leads to the rest of the work. Everything else is under **More to try**. In the separate **Ready to try** list, **It doesn't work** opens the thread with a message started for you. **It works** hides the entry there. Use **Undo** to bring it back or open **Older** to find past reports.

## When a thread settles

- No thread settles by itself while a question for you names it.
- A thread a coordinator oversees settles on merge only after it reports ready to try. If it never
  reports, it still settles after idling.
- Other threads [settle](./thread-sidebar.md#settle-snooze-and-archive) as usual.

## Quiet hours

Change **Quiet hours** in **Settings → Chief**, or **Quiet hours on the phone** in **Settings → Notifications**. See [Mobile notifications](./remote-access.md#mobile-notifications) for the iPhone setup and native app settings.
