# The coordinator

The coordinator is a thread that watches the other threads you hand it. It keeps a board of their stages, makes small calls on your behalf within limits you set, and asks you about anything that needs a person. Every call it makes is recorded, so you can review it later and undo it if it was wrong.

You can have a coordinator and still work in threads as usual. Threads you don't hand over are never watched.

## Set the coordinator

Open a thread's menu and choose **Make coordinator**. That thread becomes the coordinator, and the coordinator panel starts listing what it oversees.

To undo it, open the same menu on the coordinator thread and choose **Stop being coordinator**. The thread goes back to being an ordinary thread.

These menu items show only while RuCode is connected to the server's coordinator feed. If you don't see them, check the connection to the server.

## Coordinate a thread

A thread joins the coordinator in three ways:

- The coordinator starts it.
- [Dispatch](./dispatch-pairs.md), the tool that runs work for you, runs it.
- You choose **Coordinate this** in its menu.

To release a thread, open its menu and choose **Stop coordinating**. The coordinator stops watching it. To put it back, choose **Coordinate this** again.

## Read the panel

The coordinator panel has four tabs:

- **Threads** lists everything the coordinator oversees, with each thread's stage and when it last reported.
- **Calls** lists the decisions the coordinator made or needs from you. See [Calls](#calls-what-waits-for-you).
- **Rules** lists standing orders and watches, and when each one last fired.
- **What I may do** lists what the coordinator is allowed to do without asking. See [What it may do](#what-it-may-do-without-asking).

**Open board** opens the full board, which lays out the same threads for the machine the coordinator runs on. See [The board and machine lines](#the-board-and-machine-lines).

## Unknown since

A thread's stage shows **unknown since** followed by a time when the coordinator hasn't heard from the thread's source since then. Hover over the signal icon to see which source has gone quiet.

This does not mean the thread failed. It means the coordinator doesn't know its current stage, so the stage track stays empty instead of showing the last stage it saw. Check the thread directly if the time is old.

## Calls: what waits for you

The **Calls** tab sorts the coordinator's decisions into two groups.

**Waits for you** holds decisions the coordinator can't make alone. Choose one option, then:

- **Approve** sends your choice to the coordinator.
- **Not now** declines the call. It leaves **Waits for you** and shows as **Declined**.

**To review** holds decisions the coordinator already made. Each one has three actions:

- **Keep** accepts the call. It moves to **Kept**.
- **Reverse** undoes the call. It moves to **Reversed**.
- **Ask why** opens a box for a question. The coordinator answers on the card. The call itself doesn't change.

Every call shows an undo chip:

- **undo** means the call can be undone, and no cost estimate is given.
- **undo ≈ {estimate}** means the call can be undone, with a rough cost on the chip.
- **can't undo** means the call can't be reversed.

Hover over any chip to read what undoing would involve.

When you have nothing left to review, the tab shows **Nothing to review**. **Reviewed today** counts the calls you have already handled.

Each call also has a status:

| Status            | Meaning                                                          |
| ----------------- | ---------------------------------------------------------------- |
| **Waits for you** | The coordinator needs your choice.                               |
| **To review**     | The coordinator made the call. You can still keep or reverse it. |
| **Logged**        | Recorded without a decision from you.                            |
| **Approved**      | You approved the coordinator's choice.                           |
| **Declined**      | You chose not to approve it.                                     |
| **Kept**          | You accepted the call.                                           |
| **Reversed**      | The call was undone.                                             |
| **Superseded**    | A later call replaced it.                                        |

## What it may do without asking

The **What I may do** tab has two sections:

- **Without asking** lists what the coordinator is allowed to do on its own, with how many times it used each today.
- **Still yours** lists what always needs you, such as merging, publishing, using secrets, and posting in your name. Nothing in this section changes unless you change it.

You set these lists. Agents can read them but can't change them.

## The board and machine lines

The board groups every thread the coordinator oversees:

- **Needs you** holds threads waiting on a decision.
- **Watching** holds threads the coordinator is following.
- **On track** holds threads progressing normally.
- **Paused** and **Done** hold the rest.

Each machine has a line in the sidebar showing how many of its CPU threads are busy and how much memory it uses. The host line, in the panel and on the board, adds the disk usage of the machine the coordinator runs on. The line turns to a warning as the machine gets busy, and to a stronger warning when it is nearly full. If the coordinator can't reach a machine, its line says **unreachable**.

Open the board from the panel's **Open board** control whenever you want the full picture.
