# The Board

The Board is where you follow, triage and close the initiatives dispatch is working on.

With Chief on, look in [Chief](./chief.md#how-a-question-reaches-you) for questions passed on to it. With Chief off, open [Needs you](./needs-you.md) for questions recorded for you.

On web and desktop, select **Board** in the sidebar (or run **Open board** from the command
palette). The Board holds the initiatives you choose to keep on it across your connected
environments. Its columns are **Parked**, **Later**, **Next**, **Now** and **Done**. Use the
environment and project filters to narrow the view, or select a card to see its waves, parts, spend
and the decisions waiting on you.

The devbox summary at the top of the Board shows what needs you, how much of your weekly allowance
you've used and when it may run out, and which work you could pause. It comes from the connected
machine that keeps the summary. If the Board uses a cached copy, it shows the environment that
supplied it.

A card appears in **Next** when a chat starts planning an initiative. To bring an existing open
initiative onto the Board, choose **Add initiative**, find it and choose **Add to Next**. Use
**Remove from board** in a card's actions menu to take it off the Board without closing the
initiative.

Drag cards to put them in the order you want. To move a card with the keyboard, open its actions
menu and choose **Move to**. If the Board changed elsewhere while you were moving a card, RuCode
shows the latest placement. You can try the move again.

A card moves to **Done** when you close or drop the initiative, wherever you do it, and returns to
its previous column when you reopen it. The **Moved itself** line shows where a card came from only
when the move was triggered outside the Board.

In a narrow window, columns out of view fold into a row of column names with card counts. Select
a name to scroll to that column.

An initiative on an environment that is offline shows dimmed with an offline marker. You can still
open it, but you can't move or close it until the environment reconnects. Moving and closing are
also off on an environment whose board placements can't be read, and a note above the list says
when dispatch is missing or can't be read on an environment.

**Review open initiatives** lists every open initiative with its last activity, how many parts have
merged and a suggested way to close it, which is the quickest way to clear out old ones.

## Close an initiative

**Done** means the initiative is closed. When you drag a card to **Done**, RuCode opens the close
dialog. Choose **Cancel** to put the card back in its previous column. You can also choose
**Close…** or **Drop…** from the card's actions menu.

- Choose **Verified** if the result was used and write the evidence.
- Choose **Unverified** if the work finished and the result hasn't been used yet. Write the reason.
- Choose **Drop…** if you're abandoning the work and write the reason.

Cards leave **Done** after 7 days. To bring an initiative back while its card is in **Done**,
choose **Reopen…** from the card's actions menu, enter a reason and select **Reopen initiative**.

### When dp refuses to close

`dp` can refuse a close for its own reasons, and RuCode shows its message as written. The usual one
is a missing review (dp calls it a consult): dispatch wants the review done before it closes. Do the
review and close again, or use the **Skip the review check** box that appears and say why in at
least three words. A dropped initiative skips the review check on its own.

If RuCode can't confirm whether dispatch closed it, the card moves only when dispatch records the
close, so check the Board before trying again. If the initiative's checkout changed while the
dialog was open, close the dialog and review the refreshed card.

## Review a plan before starting

When a plan includes an estimate, its card can show the expected time, finish window and cost. Use the timeline to see which steps can overlap. A plan with several steps or parts can get a single time and cost check. Expand **Checked for time and cost** when it has details to see what changed and why the plan kept other parts as they were.

Make any choices the card needs and choose **Start** to approve the plan. If its check is in progress, the start waits for it. RuCode sends your approval and choices to the planning chat and uses the estimate to track the driver's time and cost. If the plan changes before it starts, review the new version before choosing **Start** again.

## Follow a run in the chat

A branch's plan is split into steps, and each step holds one or more tasks. When a chat starts a
step, a **Run** card appears in its timeline and updates while dispatch works.

| Element                                                                     | What it encodes                                                                                                                  |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Title: branch, step, "2 of 5 tasks"                                         | Which step this is and how many of its tasks are done                                                                            |
| Outcome at the top right                                                    | **Running**, **Passed**, **Failed** or **Aborted**, with the reason underneath once it has ended                                 |
| One row per task                                                            | A check for done, a dashed circle for running, an empty circle for waiting, a cross for failed, an alert sign for not responding |
| "no heartbeat" or "attempt 2" beside a task                                 | The agent has stopped reporting, or the task is on its second or later try                                                       |
| Indented rows under a task                                                  | The agents that worked on it: executor, reviewer, fixer or judge                                                                 |
| Dot before an agent: blue, grey, red with a cross, amber with an alert sign | Running, done or waiting, failed, not responding                                                                                 |
| Time at the end of an agent row                                             | How long it has run, or ran                                                                                                      |
| Copy button on an agent row                                                 | Copies the path of its transcript                                                                                                |
| "3 earlier agents" above a task's rows                                      | A task keeps its six newest agents; retries and reviewers beyond that are counted, not listed                                    |

Hover an agent row, or move to it with the keyboard, to see what it is doing now and how many turns
it has taken. A row with neither shows nothing extra.

## When a step has a fault

A step with a bug shows one card in the chat. It is headed by the name of the work, with **Step 2 of 5** beside it when the plan has more than one step. Below that come the bug in the reviewer's words, the tries so far, and last what is happening now. When dispatch cut the reviewer's text short, the card shows the sentences that are whole, or else the bug's short title. A card holds up to six recent bugs, with up to eight recent tries each.

A try can be **waiting its turn**, **fixing now**, **checking**, or **reviewer checking**. **Still there** means that try did not fix the bug. **Fixed** means it did.

When the tries end without a fix, the last line says who acts next:

- **Waiting for your answer** shows what's being asked. Select **Answer** to open the question in [Needs you](./needs-you.md) when Chief is off. With Chief on, the link opens Chief.
- **You chose: …**: your answer, followed by who does what with it: the fixer (the agent making the tries) or the main agent (the one running the whole job).
- **The fix is waiting for a decision** means the card can't tell who holds it. Check Chief or [Needs you](./needs-you.md) if the line stays.
- **The fix is stuck**: no question was raised. The main agent has to decide what happens next.
- **The fix stopped**: the main agent has to start it again.
- **Fixed, but … failed**: the bug is fixed, but the step's checks failed. The card names them where they were recorded, and the main agent looks into it.

If a run's record is damaged, one line says **This run's progress can't be read**. RuCode then can't tell whether the work goes on, so ask the main agent to check.

Once a step is fixed and its checks have not failed, the card folds into one line, such as **Ticket page · Step 3 of 7 · Fixed on the second try · 12 min**. A card with failed checks also folds when a newer run of the same branch passes that step or a later one. Open the line to see the tries and any earlier check failure.

This needs a dispatch version with the fix loop switched on. Without it, the ordinary run card stays.

## Send an instruction

On web and desktop, you can tell a run's driver thread to stop, wait or carry on. Choose
**Send instruction…** in the thread's menu, enter the run's name and pick **Stop**, **Hold**,
**Resume** or **Note**. A note needs text, and the other three can carry it too.

Choose **Review** to see exactly what will be sent, then **Send instruction**. Dispatch records the
instruction and the thread gets a message pointing to it. If dispatch refuses, the dialog says why.
If it was recorded but not delivered, choose **Deliver again**. The dialog also lists earlier
instructions and whether the driver accepted them.

## On the phone

In the Home Screen web app, tap **Answer** to follow the question from the run card, or tap the folded line to see the tries. The Board's column names help you jump between columns on a narrow screen.
