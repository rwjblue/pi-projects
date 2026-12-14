# Use the Projects board

A project keeps the goal, plan, tasks, and verification together as you
work across Pi chats. Use the coordinator to plan or build, and `/projects`
to see where the work stands.

## Build a feature

1. **Describe the goal.** Start Pi in your checkout with a model configured.
   Run `/projects new csv-export` to open the coordinator (or use the project
   you already created). Give it a goal in plain language:

   > Plan a CSV export for search results. Track implementation and tests,
   > and save a draft in the Project Library. Don't change code yet.

   Open `/projects` to see the implementation and test cards in **Tasks**.
2. **Review the plan.** Press **2** for **Library**, then **Enter** to read
   the draft (`csv-export-plan.md` in the demo). Open **Actions → Accept
   this revision…** and review the exact saved draft before confirming.
   Accepting it records your decision; it doesn't start implementation.
3. **Ask Pi to build it.** Close the board and prompt the coordinator:

   > Implement the accepted plan and run the tests. If they pass, move the
   > completed cards to Done and record the test command and result on them.

   Reopen **Tasks**, select the **Done** lane with Left/Right, and press
   **Enter** to expand it if it's folded. Open a card to see its
   **Verification** field and history. Test output doesn't update the board
   on its own: the coordinator records it, or you can enter it yourself when
   moving a card to Done. To delegate work to parallel subagents with scoped
   autonomy profiles, see [delegation, autonomy, and rotation](workers.md).

## Find the chat that needs you

When a question or result lives in another chat, you don't have to reopen
the whole transcript just to see what needs attention. In the active
coordinator, `/projects` opens **Tasks**. From other chats it opens **Workers**
across active projects. Use `/projects open csv-export` to browse the
project from above without resuming its coordinator. Substitute your
project's name if you're following along with a different one.

1. Use Pi's `/resume` to switch to a second **saved** chat, then run
   `/projects join csv-export`. A fresh blank chat without a transcript
   can't join in ordinary Pi. Run `/projects needs Should the export include hidden columns?`
   to leave a question for your future self or the coordinator. For a
   result, use `/projects done <result>` instead. Neither command prompts
   another chat.
2. Open `/projects` from that chat, or press **3** on the `csv-export` board.
   **Enter** reads the selected question or result. From a different chat,
   press **o** to resume a saved chat or focus its Rex tab. If the chat is
   already open in another ordinary terminal, switch to that terminal. Use
   **Actions → Mark result read…** to acknowledge a result without opening
   the chat.
3. To tie the question or result to a card, return to the coordinator and
   open an unfinished card. If the previous exercise left both cards Done,
   add a new one with `/projects task Decide which columns to export` before
   opening the board. Choose **Actions → Link an ordinary chat…** and select
   the joined chat. New questions and results appear on linked work without
   moving the card. From the question details, press **l** and open the
   task link to see what's blocked. To reply to an addressed message, use the
   [handoff inbox](handoffs.md).

## Track the outcome in Tasks

Press **1**. Left/Right moves between lanes; **Enter** opens the selected
card and its history. In the coordinator, press **n** to make a card or use
**Actions → Move task…** on a selected card. A Blocked card needs a reason and an
unblock action. Done needs verification and any linked work to be settled.
Moving a card does not start a chat or dispatch a worker.

## Save the plan you agreed to in Library

You can ask the coordinator, “Save a short Markdown draft in the Project
Library for how we'll verify CSV fields with quotes and line breaks. Don't
change checkout files or run commands.” This is a normal Pi model turn,
not a tool restriction.
The coordinator saves the file locally and gives you an exact revision
reference. No one else is notified just because it was saved.

Press **2** for Library and **Enter** to read the saved file, or use the exact
`/projects open csv-export --document <id>@<revision>` command returned by the
coordinator. Choose **Actions → Accept this revision…** on a draft when you've
reviewed it. You can replace an earlier accepted plan without losing the old
revision. **o** opens the same saved copy [in Leaf when available](rex.md#open-a-saved-library-file-in-leaf).

## Find, switch, and reopen

| Do this | Press or run |
| --- | --- |
| Choose a project (including archived ones) | **s** |
| Jump to a blocker | **b** |
| Search records, including folded ones | **/**, then **Enter** to keep the filter |
| Follow links from a record | **l** in details or the reader |
| Show available actions or keys | **m** or **?** |
| Move focus between the list and preview in wide Library or Workers views | **Tab** |
| Move a card or change priority in its lane | **Shift+Left/Right** or **Shift+Up/Down** in Tasks |
| Go back or close the board | **Esc** |

Pi's key remaps take precedence. Use **Actions** if a shortcut is taken.

- **Attach / Resume:** `/projects attach csv-export` makes your current saved
  chat the coordinator (when no other coordinator is live);
  `/projects coordinator csv-export` opens or focuses an existing coordinator.
- **Rotate:** `/projects rotate` opens a fresh coordinator chat for the same
  project, carrying over tasks, Library, `current.md`, and `project:<slug>` PR
  watches.
- **Profile, Park, Digest:** `/projects profile [level]` views or changes the
  autonomy profile; `/projects park <idea>` captures a tangent; `/projects digest`
  (or `pi-projects digest [slug]` from a shell) shows `current.md`.
- **Archive:** Quit the other project chats first, then run `/projects close`
  in the coordinator. This archives the project and quits that chat. Read
  saved records with `/projects --archived` or `/projects open csv-export`.
- **Restore:** `/projects reopen csv-export` makes the project active again
  and opens the saved coordinator.

For scoped worker delegation via `pi-subagents`, autonomy ceilings, and
chat rotation, see [delegation, autonomy, and rotation](workers.md).
