use crate::db::{ChatRow, Registry};
use crate::model::{Handoff, HandoffPage, HandoffPreview, is_unicode_control_or_format};
use anyhow::{Result, bail};
use rusqlite::{OptionalExtension, params};
use uuid::Uuid;

pub const HANDOFF_LIMIT: usize = 1500;

pub fn handoff_text(text: &str) -> Result<String> {
    let raw = text.replace("\r\n", "\n").replace('\r', "\n");
    let cleaned: Vec<String> = raw
        .split('\n')
        .map(|part| {
            part.chars()
                .map(|c| {
                    if is_unicode_control_or_format(c) {
                        ' '
                    } else {
                        c
                    }
                })
                .collect::<String>()
        })
        .collect();
    let note = cleaned.join("\n").trim().to_string();
    if note.is_empty() {
        bail!("Write a handoff message.");
    }
    if note.chars().count() > HANDOFF_LIMIT {
        bail!("Keep the handoff to {HANDOFF_LIMIT} characters.");
    }
    Ok(note)
}

#[derive(Debug, Clone)]
pub struct HandoffRequest {
    pub sender: String,
    pub owner: String,
    pub project: Option<String>,
    pub reply_to: Option<String>,
    pub note: String,
    pub key: Option<String>,
}

fn map_handoff(r: &rusqlite::Row<'_>) -> rusqlite::Result<Handoff> {
    let read_at: Option<i64> = r.get(10)?;
    Ok(Handoff {
        id: r.get(0)?,
        sender: r.get(1)?,
        sender_project: r.get(2)?,
        sender_title: r.get(3)?,
        recipient: r.get(4)?,
        recipient_project: r.get(5)?,
        recipient_title: r.get(6)?,
        note: r.get(7)?,
        reply_to: r.get(8)?,
        sent_at: r.get(9)?,
        read: read_at.is_some(),
    })
}

impl Registry {
    fn owned_chat(&self, id: &str, owner: &str) -> Result<ChatRow> {
        let chat = self.chat_row(id)?;
        match chat {
            Some(c) if c.owner.as_deref() == Some(owner) => Ok(c),
            _ => bail!("This attachment no longer owns the chat."),
        }
    }

    fn resolve_handoff(
        &self,
        spec: &HandoffRequest,
    ) -> Result<(ChatRow, ChatRow, Option<String>, String)> {
        let sender = self.owned_chat(&spec.sender, &spec.owner)?;
        if spec.project.is_some() == spec.reply_to.is_some() {
            bail!("Choose either a project or an incoming handoff to reply to.");
        }
        let note = handoff_text(&spec.note)?;
        let (reply_to, recipient) = if let Some(ref reply_prefix) = spec.reply_to {
            let prefix = reply_prefix.to_ascii_lowercase();
            if !(8..=36).contains(&prefix.len())
                || !prefix.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
            {
                bail!("Use the handoff ID shown in the inbox.");
            }
            let mut stmt = self.conn.prepare(
                "SELECT id, sender FROM handoffs WHERE recipient=? AND substr(id, 1, ?)=? LIMIT 2",
            )?;
            let replies: Vec<(String, String)> = stmt
                .query_map(params![sender.id, prefix.len() as i64, prefix], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            if replies.len() != 1 {
                bail!("No single incoming handoff matches that ID.");
            }
            let (orig_id, orig_sender) = replies.into_iter().next().unwrap();
            (Some(orig_id), self.chat_row(&orig_sender)?)
        } else {
            let proj_name = spec.project.as_deref().unwrap();
            let destination = self
                .project(proj_name)?
                .ok_or_else(|| anyhow::anyhow!("No project named {proj_name}."))?;
            let recipient = self.chat_row(&destination.coordinator)?;
            if let Some(ref rec) = recipient
                && rec.heartbeat.is_none()
                && self.launch_pending(rec, self.now())
            {
                bail!(
                    "The destination coordinator has an unconfirmed launch. Retry after the coordinator opens."
                );
            }
            (None, recipient)
        };
        let Some(recipient) = recipient else {
            bail!("The destination chat is no longer registered.");
        };
        if let Some(ref proj) = recipient.project
            && self.project(proj)?.and_then(|p| p.archived_at).is_some()
        {
            bail!("The destination project is archived.");
        }
        if recipient.id == sender.id {
            bail!("You can't send a handoff to the same chat.");
        }
        Ok((sender, recipient, reply_to, note))
    }

    pub fn handoff_preview(&self, spec: &HandoffRequest) -> Result<HandoffPreview> {
        let (_, recipient, _, note) = self.resolve_handoff(spec)?;
        let label = match recipient.project {
            Some(ref p) => format!("{p} / {}", recipient.title),
            None => recipient.title.clone(),
        };
        Ok(HandoffPreview {
            recipient: recipient.id,
            label,
            note,
        })
    }

    pub fn handoff_send(
        &self,
        spec: &HandoffRequest,
        expected_recipient: Option<&str>,
    ) -> Result<Handoff> {
        self.tx(|reg| {
            let (sender, recipient, reply_to, note) = reg.resolve_handoff(spec)?;
            if let Some(exp) = expected_recipient
                && recipient.id != exp
            {
                bail!("The destination changed. Confirm a new handoff.");
            }
            let request = spec
                .key
                .as_ref()
                .map(|k| serde_json::to_string(&(&sender.id, k)).unwrap());
            if let Some(ref req_key) = request {
                let prev: Option<Handoff> = reg
                    .conn
                    .query_row(
                        "SELECT id, sender, sender_project, sender_title, recipient, recipient_project, recipient_title, note, reply_to, sent_at, read_at
                         FROM handoffs WHERE request=?",
                        params![req_key],
                        map_handoff,
                    )
                    .optional()?;
                if let Some(prev) = prev {
                    if prev.recipient != recipient.id
                        || prev.reply_to != reply_to
                        || prev.note != note
                    {
                        bail!("This tool call already sent a different handoff.");
                    }
                    return Ok(prev);
                }
            }
            let id = Uuid::new_v4().to_string();
            reg.conn.execute(
                "INSERT INTO handoffs
                  (id, sender, sender_project, sender_title, recipient, recipient_project, recipient_title, note, reply_to, sent_at, request)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    id,
                    sender.id,
                    sender.project,
                    sender.title,
                    recipient.id,
                    recipient.project,
                    recipient.title,
                    note,
                    reply_to,
                    reg.now(),
                    request
                ],
            )?;
            let row = reg.conn.query_row(
                "SELECT id, sender, sender_project, sender_title, recipient, recipient_project, recipient_title, note, reply_to, sent_at, read_at
                 FROM handoffs WHERE id=?",
                params![id],
                map_handoff,
            )?;
            Ok(row)
        })
    }

    pub fn handoff_page(
        &self,
        id: &str,
        owner: &str,
        sent: bool,
        before: Option<i64>,
    ) -> Result<HandoffPage> {
        self.owned_chat(id, owner)?;
        const LIMIT: usize = 30;
        let column = if sent { "sender" } else { "recipient" };
        let rows: Vec<(i64, Handoff)> = if let Some(b) = before {
            let sql = format!(
                "SELECT id, sender, sender_project, sender_title, recipient, recipient_project, recipient_title, note, reply_to, sent_at, read_at, rowid
                 FROM handoffs WHERE {column}=? AND rowid<? ORDER BY rowid DESC LIMIT ?"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            stmt.query_map(params![id, b, (LIMIT + 1) as i64], |r| {
                Ok((r.get(11)?, map_handoff(r)?))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?
        } else {
            let sql = format!(
                "SELECT id, sender, sender_project, sender_title, recipient, recipient_project, recipient_title, note, reply_to, sent_at, read_at, rowid
                 FROM handoffs WHERE {column}=? ORDER BY rowid DESC LIMIT ?"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            stmt.query_map(params![id, (LIMIT + 1) as i64], |r| {
                Ok((r.get(11)?, map_handoff(r)?))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?
        };
        let older = if rows.len() > LIMIT {
            Some(rows[LIMIT - 1].0)
        } else {
            None
        };
        let page_rows = rows.into_iter().take(LIMIT).map(|(_, h)| h).collect();
        Ok(HandoffPage {
            rows: page_rows,
            older,
        })
    }

    pub fn handoff_pending(
        &self,
        id: &str,
        owner: &str,
        receipts: &[String],
    ) -> Result<Vec<Handoff>> {
        self.owned_chat(id, owner)?;
        let receipts_json = serde_json::to_string(receipts)?;
        let mut stmt = self.conn.prepare(
            "SELECT id, sender, sender_project, sender_title, recipient, recipient_project, recipient_title, note, reply_to, sent_at, read_at
             FROM handoffs WHERE recipient=? AND id NOT IN (SELECT value FROM json_each(?))
             ORDER BY rowid LIMIT 8",
        )?;
        let rows = stmt
            .query_map(params![id, receipts_json], map_handoff)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn handoff_mark_read(&self, id: &str, owner: &str, handoff_id: &str) -> Result<bool> {
        let changes = self.conn.execute(
            "UPDATE handoffs SET read_at=? WHERE id=? AND recipient=? AND read_at IS NULL
             AND EXISTS (SELECT 1 FROM chats WHERE id=? AND owner=?)",
            params![self.now(), handoff_id, id, id, owner],
        )?;
        Ok(changes == 1)
    }
}
