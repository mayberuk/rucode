# The Board

The Board is where you follow, triage and close the initiatives dispatch is working on.

Questions recorded for you are also listed in [Needs you](./needs-you.md), where you can answer them.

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

## Follow a wave in the chat

When a chat launches a wave of an initiative's part, a **Run** card appears in its timeline and
updates while dp works.

| Element                                                                     | What it encodes                                                                                                                  |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Title: part, wave, "2 of 5 phases", cost                                    | Which wave this is, how many of its phases are done, and what the run has spent                                                  |
| Outcome at the top right                                                    | **Running**, **Passed**, **Failed** or **Aborted**, with the reason underneath once it has ended                                 |
| One row per phase                                                           | A check for done, a dashed circle for running, an empty circle for waiting, a cross for failed, an alert sign for not responding |
| "no heartbeat" or "attempt 2" beside a phase                                | The agent has stopped reporting, or the phase is on its second or later try                                                      |
| Indented rows under a phase                                                 | The agents that worked on it: executor, reviewer, fixer or judge, with engine and model                                          |
| Dot before an agent: blue, grey, red with a cross, amber with an alert sign | Running, done or waiting, failed, not responding                                                                                 |
| Time and cost at the end of an agent row                                    | How long it has run, or ran, and what it cost                                                                                    |
| Copy button on an agent row                                                 | Copies the path of its transcript                                                                                                |
| "3 earlier agents" above a phase's rows                                     | A phase keeps its six newest agents; retries and reviewers beyond that are counted, not listed                                   |

Hover an agent row, or move to it with the keyboard, to see what it is doing now and how many turns
it has taken. A row with neither shows nothing extra.

## When a step has a fault

A step with a bug shows one card in the chat. It is headed by the name of the work, with **Step 2 of 5** beside it when the plan has more than one step. Below that come the bug in the reviewer's words, the tries so far, and last what is happening now. When dispatch cut the reviewer's text short, the card shows the sentences that are whole, or else the bug's short title. A card holds up to six recent bugs, with up to eight recent tries each.

A try can be **waiting its turn**, **fixing now**, **checking**, or **reviewer checking**. **Still there** means that try did not fix the bug. **Fixed** means it did.

When the tries end without a fix, the last line says who acts next:

- **Waiting for your answer: …**: the line ends with what is being asked. Select **Answer** to open that question in [Needs you](./needs-you.md). It is answered there, not on the card.
- **You chose: …**: your answer, followed by who does what with it: the fixer (the agent making the tries) or the main agent (the one running the whole job).
- **Another agent is deciding what to do next**: you have nothing to do. That agent decides, or passes the question to you.
- **The fix is waiting for a decision**: RuCode has not read your list of questions, so it can't say who holds this one. Check [Needs you](./needs-you.md) if the line stays.
- **The fix is stuck**: no question was raised. The main agent has to decide what happens next.
- **The fix stopped**: the main agent has to start it again.
- **Fixed, but … failed**: the bug is fixed, but the step's checks failed. The card names them where they were recorded, and the main agent looks into it.

If a run's record is damaged, one line says **This run's progress can't be read**. RuCode then can't tell whether the work goes on, so ask the main agent to check.

Once a step is fixed and its checks have not failed, the card folds into one line, such as **Ticket page · Step 3 of 7 · Fixed on the second try · 12 min**. A card with failed checks also folds when a newer run of the same part passes that step or a later one. Open the line to see the tries and any earlier check failure.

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

The web app on a phone shows the same card. Tap **Answer** to open the question, or the folded line to see the tries. The native apps do not show the card. The Board has no phone version yet, so triage and close initiatives on a computer.
