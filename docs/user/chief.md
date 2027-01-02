# Chief and your coordinators

**Chief decides what matters and whether it's going well. A coordinator decides how to get it done.**

Talk to **Chief** above the workspace switcher. One Chief looks after your work across all your workspaces and linked machines. Tell it what you want, change a priority or ask what's ready to try.

Update every linked machine first. To set Chief up, open it and choose the machine it runs on. If that machine has a chat called Chief, Chief continues it. Otherwise it starts a new one. A machine set to work accounts, or in the Work workspace made for you, offers only company accounts.

**Bird's-eye view** shows where everything stands without asking Chief: what waits for you, what isn't moving, what is running, what is coming up, what is done and how much usage is left. It updates by itself, so an answered question or finished work leaves without a press.

Open it with **Bird's-eye view** at the top of Chief's chat. It has a small size beside the chat and a large size for reading it all, and opens in the size you used last. A phone-sized window has one. Press a question to open the chat it is about and answer there. Press something under **Done** to try it and say whether it works.

A running or stuck line that belongs to something you asked for shows the name Chief gave the request instead of the chat's title. **Not moving** also lists a project folder with automatic updates on that has not been updated for more than a day, with what is in the way; select it to start a new chat in that project. Turn either off with **Show chats by request name** and **List projects that stopped updating** in **Settings → Chief and coordinators**.

When you write in that chat, Chief checks whether the question is settled. When you press a button there instead, such as an approval, the question stays until you tell Chief. A question marked **Checking if it's still needed** may no longer stand. If a machine can't be reached, its lines are left out and you see since when. Questions Chief asks in its own chat are not listed here; answer them in that chat. The **Chief** row still counts them.

To go back to the earlier panel, which lists questions and things to try, turn off **Bird's-eye view** in **Settings → Chief and coordinators**.

Open a workspace's **coordinator** to see how the work is going. Each workspace has one. It chooses the order, the drivers and the models, checks the results and merges work where you allow it. If you change the goal in that chat, the coordinator passes it to Chief.

## Choose, change or switch off Chief

On web and desktop, **Chief** shows **Set up** until you have one. Pick an existing Claude chat and choose **Use this chat**, or start a new one. A chat your coordinator watches can be picked too: the coordinator stops watching it.

The menu on the **Chief** row has these two choices and **Copy link**. Chief's chat has them in its own menu too.

- **Use another chat** picks a different one. The current chat stays Chief until you do.
- **Switch off Chief** keeps the chat. Switch it on again in **Settings → Chief and coordinators**.

When you choose another chat or switch Chief off, a chat the coordinator was watching before goes back to being watched. Switch Chief on again and the watch ends again.

## Bring Chief into any chat

Type `@Chief` anywhere in a message and pick **Chief**, or type the name in full. Your message goes to the chat as usual and Chief gets a copy. It counts exactly like a message you typed in Chief's chat, including any permission you give in it.

Chief gets your exact words, the files you attached and a short background from the chat, marked as the chat's words and not yours. The chat's agent writes the background. If it writes none, RuCode takes the chat's last reply, project, branch and pull requests. The chat carries on with its own part and doesn't wait for Chief unless you tell it to.

Chief's answer comes back into the same chat in Chief's own words, and the chat's agent reads it too. If several of your messages to Chief were open at once, each answer quotes the one it is for. The line under your message shows where it is.

- **Next in line:** Chief starts it as soon as it is free, before anything agents sent. **Don't send** takes it back until Chief starts.
- **Working…:** **Open** goes to Chief's chat, where you can stop it.
- **Not sent:** the line says why, such as Chief being off or its computer being offline, and offers a button when there is something to press.

If Chief is on another linked machine, both machines need this version of RuCode. In Chief's chat the message says which chat it came from. Open that line to read the background or go to the chat.

Only a message you type can carry the tag. An agent, a scheduled prompt or a guest who writes `@Chief` sends nothing to Chief.

## How work gets done

A goal like “Redesign the extension” is an **initiative**. Chief gives the goal to a coordinator. The coordinator gives each piece to a **driver**, an agent that sees it through from start to finish. The driver writes the code and reports back.

If a thread belongs to another workspace, the coordinator passes the thread to the coordinator responsible for that workspace. It saves lasting rules as **standing orders** so they still apply when a new session starts.

Each time Chief wakes, it checks every initiative.

- **Is someone on it?** Chief gets the coordinator to start approved work that's ready.
- **What is it waiting for?** Chief answers what it can and keeps other work moving.
- **Is it going in circles or costing too much?** Chief asks the coordinator to change course and fix what keeps going wrong.
- **Is it good enough to show?** Chief sends unfinished work back. Anything marked **Ready to try** is something you can see or use yourself, with a picture, a plain name and the first step. It also says **Worked for an agent on** a product and version, while that version is still the one installed, or **No agent could try it** and why. To turn this off, use **Have an agent try finished work first** in Chief's settings.
- **What can start next?** Work that can start now doesn't have to wait for the rest.

Chief makes at most five look-ups per turn and hands longer jobs to a coordinator or a small helper. Chief's own tools, chats, helpers, tool searches and notes don't count. Calls a helper makes don't count either. RuCode stops Chief at that limit. Where it can only stop Chief's use of RuCode's tools, Chief counts its own commands and file reads. Chief keeps just the helper's answer. When planning, small helpers do the reading and the chat keeps only their answers.

Chief edits files only in its own folder. It never writes code, runs a driver, investigates a fault itself or merges work. It never suggests splitting work across accounts.

## The list of promises

Ask where things stand and Chief gives you the list as it is, including the last line showing when each login was read. The list shows what waits for you, what is running, what finished since you last looked, what is not moving and who has to act, and anything RuCode could not read. Chief tracks each thing you ask to build, change or remove and replies with Tracked and its name. Tell Chief when you drop or park work, set a date, say it works or take a decision back. Chief tells you what it recorded.

With the list On, Chief goes through it on every wake, starting with what is not moving. Chief opens its overview when it needs more detail. Chief says no more than the list does: merged work may not be installed yet.

RuCode warns Chief when an agreed piece has gone two hours without anything recorded or a reason for waiting. Chief checks the current list before acting on a warning. If there is still nothing recorded, Chief reads the approval and asks the coordinator to go on or record why it is waiting. Chief tells you in one line that it asked. Chief says work started once the list shows something recorded after it asked.

On Trial, Chief can show the list and record your asks and decisions. Chief only uses the list for those things on Trial.

### What to ask and what a line means

Ask “where do things stand?”, ask for all of it, for one thing in full or for one initiative's pieces. On Trial, you can also ask for the trial page: the warnings it wrote down.

The short list names chats, questions and your tracked asks. Ask for all of it to also get one line per unfinished plan and everything the short list only counts.

- **Due** gives the planned finish time, and **was** the earlier one when it moved. **Late** means the time has passed.
- **On hold on purpose** counts work that was paused with a reason. A hold that waits for you is listed under what waits for you, if the coordinator marked it so.
- **No recent record** does not mean nobody is working. It means no commit, pull request change or other record was seen.
- A line saying **can't tell since** a time means a source could not be read. The line shows what was last known.
- **Tracked** means your ask is on the list. It does not mean work has started.

Only you can drop, park or date something, or take that back. Parking one piece parks no other.

### The three settings

Choose **List of promises** in **Settings → Chief and coordinators**.

- **Off:** nothing is read, checked or sent.
- **Trial** (the default): Chief answers when you ask, and warnings are only written down.
- **On:** Chief also gets the list and its warnings.

With Chiefs on several linked servers, the list runs on the server whose Chief was made first. The setting on the others does nothing; ask that Chief instead.

### The live view

Unless the list is Off, a chat called **List of promises: live view** gets a post at most every half hour: what changed since the last one and the list now. On Trial it also holds new warnings marked “NOT sent”, which means they were only written down. Archive the chat to stop the posts and unarchive it to start them again. Ask Chief any questions; the posts are only for reading.

## The live map

The map shows Chief, your coordinators and your chats as linked cards, so you can see how the work fits together. Open it from the button beside **Chief** in the sidebar, from the same button in Chief's chat header, or with **Open map** in the command palette.

Chief is at the top. Solid lines lead to what it runs, dotted lines to what it only follows. Each helper has its own card with its model's icon and its state. A phone draws no lines and lists the helpers at the bottom.

With several machines, each has a button along the bottom. Point at one to see what runs there, or choose it to keep the rest faded. On a phone, choosing one shows only its cards.

Search finds cards by name, project and machine. **Needs you** narrows the map to cards with a question waiting for you. A machine that drops out keeps its cards, which show **Reconnecting** in place of a status and, after a minute, **Offline** with how long it has been gone.

## Time and cost

When a plan has an estimate and several steps or parts, a fresh helper checks the time and cost once. The chat that wrote the plan makes changes or explains why it kept the plan. Choose **Start** to hand the plan, hours and dollars to the coordinator.

Every driver gets a finish time and a spending limit before it starts. RuCode refuses a chat that Chief or a coordinator starts without a limit. The limit counts the chat's helpers. A coordinator can raise it by a quarter in total. Anything beyond that comes to you. Before a driver starts, the coordinator compares its order of work, finish time and brief with the plan. It corrects a finish more than twice the plan's longest estimate, or a part that waits for another without needing it, or writes down why. A request from Chief or the planning chat is not a reason. A plan above $50 that never had a time and cost check waits until one small helper has done it. No other plan gets another check. Chief never sets the order of work without giving the reason.

Each time the coordinator wakes, it checks every driver.

- Is the driver waiting for something the coordinator can settle now?
- Is approved work ready with nobody on it?
- Has the same check failed twice in a row?
- Is the model bigger than needed?
- Is the driver past its finish time or spending faster than it progresses?

The coordinator starts only approved work, clears delays, changes course after a second failure and uses the smallest model that can do the job. It answers for what its threads cost. If costs rise, Codex gets too little of the work or the machine gets busy, it checks your standing orders. It corrects waste with a cheaper model, Codex or fewer jobs at once, and sends nothing when the work already follows your orders. It tells Chief if the work needs more than you agreed to.

When a driver finishes, the coordinator reports one line comparing actual time and cost against the plan. Chief asks the coordinator for any missing figures.

## What else a coordinator does

RuCode wakes a coordinator with a short summary of what changed. It acts on the summary and replies in one short line. It looks up the current state of the work instead of relying on memory, and calls work done, merged or passed only when that record shows it. Done means a part or pull request has merged. Ready to merge means its checks have passed. A claim without proof is never reported as done or passed.

It sends messages to the threads it oversees: an answer, a change to make now, a note for the next step, or a stop or pause with its reason. It asks the thread that owns the code to change it and never edits another thread's files itself. It hands searches, log reading and test runs to helpers and reads only the results.

Before it merges, publishes, restarts, stops a process, deletes, raises spending or starts a driver, it checks your permissions and records the check. It judges what your permissions cover, waivers included, without asking you, and logs each decision about direction. That entry names the permission it relies on, or says why none fits.

It never raises the same question twice. It closes a question you answered in chat and drops a question that already has an answer. It never asks you to tidy up and never hands you a command to run.

Putting a thread on hold snoozes it. Only a thread with at least one merged pull request and none open settles on its own.

RuCode gives it a fresh session when needed, so it never hands over just because a chat got long. It can still leave a note for the next session. It reports anything in RuCode that got in its way.

## How a question reaches you

1. A driver asks its coordinator. The coordinator answers what your permissions allow. If it can't decide, it sends the question to Chief. At the start of each part, it groups steps only you can do into one request for Chief.
2. Chief remembers your decisions and preferences. Within those limits, Chief decides what it can undo. Chief acts first, then tells you what it chose.
3. Only questions you alone can answer reach you, and only when the answer is needed now. Chief leaves out internal names and tells you when waiting is the only safe choice. Even after a day away, you can see what the question is about, why it matters, what happens without an answer and when.

The answer goes back through the coordinator to the driver. Chief checks the work again before repeating a question. It keeps the question only if it's still open and needed. Otherwise it withdraws it and tells you in one line. While Chief is on, a coordinator never asks you directly.

A question Chief takes over leaves the chat that asked it. It doesn't count as answered, and the chat is told so and can ask again.

**You decide what can't be undone, production changes, spending beyond an agreed limit, messages to other people and matters of taste.** For production or anything you can't undo, Chief waits for your yes and tells you when it will ask again. It never sets a default or offers **Always** for these decisions.

Messages from other chats wait and reach Chief together, so several cost one turn. Chief hears within a minute from a chat that has stopped for an answer, within five minutes from one whose answer you're waiting for, within ten about any other question and within an hour about the rest. When one is due, everything waiting goes with it. If Chief is busy, that can take a little longer. On Claude and Codex, whatever is waiting comes along when you write to Chief, and Chief answers you first.

In Chief's chat, each message from another chat is one line. Open it to read the message and its details or to go to the chat that sent it. Your own messages go through as usual. Turn off **Hold agents' messages** in **Settings → Chief and coordinators** to release the batch and see replies as they come.

When another chat or an agent's schedule wakes Chief, routine replies fold into one line. You can open it to read everything. Questions stay visible, along with due reminders, work ready to try and failures. Folding is on web and desktop only: the phone apps show routine replies in full. Chief can send you up to six short notices a day about what it did or decided, each up to 300 characters. Questions and due reminders are outside that count. Chief saves any extra notices for the next time you write a message it can answer.

When Chief contacts a chat for you, its first reply within a day counts as the answer you're waiting for. News on the way and questions back don't count, as long as the chat marks them that way. If the answer comes later in those 24 hours, Chief can pass it on in one extra notice that doesn't count toward the six.

Chief drafts messages for you. Nothing goes out until you press **Send**.

Every promise becomes a reminder under **Coming up**, and Chief ends it once it is dealt with. Chief gets the open questions as one list and doesn't reply to it. With no decision needed from you now, nothing ready to try and no reminder due, Chief doesn't write to you and keeps the details in its notes.

You can let Chief change settings and connections on linked machines. On its own, Chief makes only changes it can undo to keep work moving. It waits for your approval before granting access or buying anything. Turn that permission off and Chief shows you where to make the change yourself.

## Without Chief

If you haven't set up Chief or you switch it off, each coordinator asks you on its own page. At the start of each part, it puts every step only you can do into one request. Only Chief can mark new work **Ready to try**. Other agents can report what finished and how to try it. Existing ready items are still available in **Ready to try**.

Your chat with Chief stays put. Any messages already held for Chief wait until you switch it back on.

Questions from **your own chats** always stay in those chats, even with Chief on.
