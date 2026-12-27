# The coordinator

A coordinator watches the threads you hand it. It keeps track of where each one stands, makes small calls on your behalf within limits you set, and asks you about anything that needs a person. Every call it makes is recorded, so you can review it later and undo it if it was wrong.

A coordinator is its own place, not one of your threads. It has one row in the sidebar and never needs closing. Threads it doesn't cover are never watched.

## Create a coordinator

Open **Settings → Coordinators and machines** and choose **Create**. Give it:

- a **name**, such as Personal or Work
- a **provider** and **model**
- a **scope**: which work it covers
- a **daily budget** in US dollars

Each login has one coordinator, so two coordinators take two logins or two machines.

**Edit** changes the name, scope or budget. If you had a coordinator thread before coordinators had their own page, it appears as **Coordinator**, covering anything unmatched.

## Scope

A scope is a list of patterns:

- a repository pattern such as `github.com/owner/*`
- a ticket key such as `MOBILE-*`, matched against a thread's branch and title

Turn on **Anything unmatched** to also cover work that no other coordinator's patterns claim. A matching pattern always wins over **Anything unmatched**.

## Start fresh or remove

- **Start fresh** makes the coordinator's next turn open a new session. The chat stays.
- **Remove** releases its threads, closes its open calls and moves its chat to **Settled**. Your permissions and rules stay, and you can create a coordinator again at any time.

You don't have to start fresh to keep a long conversation cheap. RuCode moves the coordinator to a fresh session by itself as the conversation grows, carries over what it is tracking, and marks the spot in the chat.

## Which threads it watches

A thread joins by itself when the coordinator starts it or dispatch, the tool that runs work for you, runs it. The scopes decide which coordinator gets it.

You can also choose **Coordinate this** in a thread's menu to give it to that server's coordinator, whatever the scope says. **Stop coordinating** releases it.

While a coordinator holds a thread, the thread is snoozed until the hold ends. Once a watched thread's pull requests are all merged or closed, with at least one merged, and it has been quiet for a while, it is settled. You can unsettle it.

Threads the coordinator starts, and the ones dispatch starts for it, are folded under the coordinator and don't notify you. To list them:

- **Web and desktop**: Choose the arrow at the end of the coordinator's row in the sidebar.
- **Mobile**: Tap **Coordinator** in the thread list.

They stay folded until you open them, and each device remembers your choice. The thread you have open stays visible. Settled ones leave the list; find those on the coordinator's desk and board, in search or in the command palette. A thread moves to your own list while it needs an approval, a secret or a sign-in from you, and **Stop coordinating** brings it back for good.

## The desk

Choose the coordinator in the sidebar, or **Open … coordinator** in the command palette, to see its chat with the desk beside it.

| Group               | What is in it                                                      |
| ------------------- | ------------------------------------------------------------------ |
| **Needs you**       | Calls the coordinator can't make alone.                            |
| **Decided for you** | Calls it made that you can still review.                           |
| **Shipping**        | Open pull requests, each with its stage and what it is waiting on. |
| **Building**        | Work in progress without an open pull request.                     |
| **Parked**          | Paused, blocked or held work.                                      |
| **Done today**      | Runs that finished or were settled today.                          |

A thread you settle or archive leaves the working groups and the sidebar's run count. It comes back when you reopen it, though an unarchived thread that had reported done stays out until you write to it or it reports new work.

Helper threads are listed under the run that started them; expand the run to see them. A helper with no open run above it, such as one the coordinator started itself, has its own row.

The bottom of the desk shows today's spend against the daily budget, with links to **Rules**, **Permissions** and the **Board**.

A thread's stage shows **unknown since** a time when the coordinator hasn't heard from the thread's source since then. It doesn't mean the thread failed. Check the thread directly if the time is old.

## Calls

For a call that needs you, choose an option, then **Approve**, or choose **Not now** to decline it. You can also just answer in the chat, and the coordinator closes the call. The coordinator shows as waiting for you until you do. A call that no longer matters closes by itself, and stays under **Reviewed today** on the desk with the reason. Asking the same question again adds to the open call instead of making another.

For a call the coordinator already made:

- **Keep** accepts it.
- **Reverse** undoes it.
- **Ask why** opens a box for a question. The coordinator answers on the card.

Each call says whether it can be undone, sometimes with a rough cost. Hover over that chip to read what undoing would involve.

## When work stops moving

RuCode tells the coordinator when work it oversees goes quiet, when a decision is left waiting, or when the same check keeps failing. The coordinator answers what your permissions cover, gets the work going again, or pauses the thread and records why.

A stuck fix loop asks the coordinator first. If the coordinator passes the question to you, the run card says it is waiting for your answer, and its **Answer** button opens the question in [Needs you](./needs-you.md).

You hear about it only when something is yours to decide or do. When a piece of work has steps only you can take, they come on one card.

## Messages from agents

What you type reaches the coordinator at once. Messages from agents are held and delivered together at its next wake, or right after your own message, and the sender is told when that is. An agent that is blocked raises a question instead.

The exception is a coordinator on a linked machine that sends with `steer`: that message reaches
your coordinator at once, starting a turn if it is idle. If the running turn is waiting on a
question, it comes right after that turn, except with a provider that can only steer by restarting
the turn. Its `restart`, and a send that asks for a fresh session or a structured result, are held
like any other agent message. Both machines need a RuCode version with this.

## Rules and permissions

Under **Settings → Coordinators and machines**:

- **Rules** lists standing orders and watches, and when each one last fired. Rules also wake the coordinator when a thread's spend passes $50 and each doubling after that, when it nears the ceiling the thread gave, when the machine stays overloaded, and when work [stops moving](#when-work-stops-moving).
- **Permissions** lists what the coordinator may do without asking, and what is still yours, such as merging, publishing, using secrets and posting in your name.

You set these. Agents can read them but can't change them.

A thread sees its standing orders at the start of each turn, but only so much fits. Yours go in before the coordinator's own, newest first, including the ones the coordinator recorded for you, which **Rules** marks that way. When some are left out, the thread is told how many and gets the text of those still left out with its next status report, and the coordinator is told which order stopped fitting when it adds one.

## Coordinators across servers

With [linked environments](./remote-access.md) on, a coordinator on one server can cover work on another. An agent on a linked server reports to the coordinator whose scope matches its thread, and that report shows on the coordinator's desk. The coordinator knows only what the agent reports; its rules and permissions don't reach across.

Coordinators on linked servers see each other's name and scope, and can message each other to hand work over. If no coordinator can be reached, the agent is told so.

## Machines

The **Machines** button at the bottom of the sidebar shows or hides each machine's load. A dot on the button means a machine is near its limit. A machine the coordinator can't reach says **unreachable**.

**Settings → Coordinators and machines** lists your machines and the logins on each. When two logins share a machine, RuCode names each as machine · login. Temporary dev servers are tucked behind a count.

A login that RuCode finds on the same computer shows **Found on this machine**. Choose **Link** to link the two, with no address to type. If you're signed in to both, one click links them both ways. Otherwise RuCode asks for a pairing code from the other login.
