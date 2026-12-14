# Send a handoff

Use a handoff when another project needs your question or result, but
there's no reason to move or link the chat. You can send from a saved Pi
chat in another project or from a saved standalone chat. A new handoff goes
to the named project's coordinator; a reply goes to the original sender.
To find a project slug, open `/projects` and use **s** to switch projects.
Handoffs are local to the ordinary registry and never enter a verified
worker launch.

```text
/projects send release The staging health check disagrees with the checklist. Which should we use?
```

Open `/projects inbox`, or choose **Actions → My handoffs** in `/projects` for **this chat’s**
inbox, regardless of which row is selected. **Enter** reads, **PgUp/PgDn**
page through long messages, and **Tab** switches between Inbox and Sent.
**r** opens a reply to the original sender; submitting the editor sends
it and returns to the message. **Esc** backs out to the inbox, then to
where you opened it. You can also use `/projects reply <id> <message>`.

You can ask Pi to draft and send a handoff. It shows the recipient and
message for approval before sending.

Handoffs stay in the local inbox even if the recipient is closed. The next
prompt in that chat includes up to eight new handoffs; later prompts pick
up the rest. Delivery is tracked per conversation branch. Opening a
handoff in Inbox clears its unread badge; it still reaches the conversation.
Sending one doesn't wake the recipient, grant permission, or share either
chat's transcript. Read and reply in Pi.

Nothing is moved to a new coordinator. If rotation or attachment reports
unread project handoffs, open the previous coordinator and check its inbox.
Replies still go to the original sender, even when another chat coordinates
the project.
