//! Decision gates: questions the engine (or the agent through `ask_user`) puts to the person, and waits on.
//! Shaped like the engine forms the UI already renders (`form.created` / `form.replied` / `form.cancelled`),
//! so a single-choice question shows as a decision card with its "(Recommended)" option first.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use tokio::sync::oneshot;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct QuestionOption {
    pub value: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingQuestion {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session_id: String,
    pub title: String,
    /// Engine form fields (one `multiselect` field for a decision card, or a free `string` field).
    pub fields: Vec<Value>,
    pub metadata: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub enum QuestionAnswer {
    Answered(serde_json::Map<String, Value>),
    Cancelled(Option<String>),
}

#[derive(Default)]
pub struct QuestionBroker {
    pending: Mutex<HashMap<String, (PendingQuestion, oneshot::Sender<QuestionAnswer>)>>,
}

pub const ANSWER_KEY: &str = "answer";

impl QuestionBroker {
    pub fn new() -> Self {
        Self::default()
    }

    /// A single question with choices (multiple = checkboxes) and an optional free-text "Other".
    pub fn ask(
        &self,
        session_id: &str,
        question: &str,
        options: &[QuestionOption],
        multiple: bool,
        allow_other: bool,
        metadata: Value,
    ) -> (PendingQuestion, oneshot::Receiver<QuestionAnswer>) {
        let id = format!("form_{}", uuid::Uuid::new_v4().simple());
        let field = if options.is_empty() {
            json!({ "key": ANSWER_KEY, "title": question, "type": "string", "required": true })
        } else {
            json!({
                "key": ANSWER_KEY,
                "title": question,
                "type": "multiselect",
                "options": options,
                "minItems": 1,
                "maxItems": if multiple { options.len() } else { 1 },
                "custom": allow_other,
                "required": true
            })
        };
        let q = PendingQuestion {
            id: id.clone(),
            session_id: session_id.into(),
            title: question.into(),
            fields: vec![field],
            metadata,
        };
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, (q.clone(), tx));
        (q, rx)
    }

    pub fn reply(&self, id: &str, answer: QuestionAnswer) -> Option<PendingQuestion> {
        let (q, tx) = self.pending.lock().unwrap().remove(id)?;
        let _ = tx.send(answer);
        Some(q)
    }

    pub fn list(&self, session_id: Option<&str>) -> Vec<PendingQuestion> {
        self.pending
            .lock()
            .unwrap()
            .values()
            .filter(|(q, _)| session_id.is_none_or(|s| q.session_id == s))
            .map(|(q, _)| q.clone())
            .collect()
    }

    /// Cancel every open question of a session (interrupt / session removed).
    pub fn cancel_session(&self, session_id: &str) -> Vec<String> {
        let mut map = self.pending.lock().unwrap();
        let ids: Vec<String> = map
            .iter()
            .filter(|(_, (q, _))| q.session_id == session_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &ids {
            if let Some((_, tx)) = map.remove(id) {
                let _ = tx.send(QuestionAnswer::Cancelled(Some("Interrupted.".into())));
            }
        }
        ids
    }
}

/// Plain-text summary of an answer for the agent's transcript.
pub fn answer_text(answer: &QuestionAnswer) -> String {
    match answer {
        QuestionAnswer::Cancelled(msg) => format!(
            "The person dismissed the question{}.",
            msg.as_deref().map(|m| format!(": {m}")).unwrap_or_default()
        ),
        QuestionAnswer::Answered(map) => match map.get(ANSWER_KEY) {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Array(a)) => a
                .iter()
                .filter_map(|v| v.as_str())
                .collect::<Vec<_>>()
                .join(", "),
            Some(other) => other.to_string(),
            None => Value::Object(map.clone()).to_string(),
        },
    }
}

/// The chosen option values (single or multiple).
pub fn chosen_values(answer: &QuestionAnswer) -> Vec<String> {
    match answer {
        QuestionAnswer::Answered(map) => match map.get(ANSWER_KEY) {
            Some(Value::String(s)) => vec![s.clone()],
            Some(Value::Array(a)) => a
                .iter()
                .filter_map(|v| v.as_str().map(ToString::to_string))
                .collect(),
            _ => Vec::new(),
        },
        QuestionAnswer::Cancelled(_) => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ask_reply_and_cancel_by_session() {
        let b = QuestionBroker::new();
        let opts = vec![
            QuestionOption {
                value: "revert".into(),
                label: "Keep it reverted (Recommended)".into(),
                description: None,
            },
            QuestionOption {
                value: "retry".into(),
                label: "Try a different approach".into(),
                description: None,
            },
        ];
        let (q, rx) = b.ask("s1", "What next?", &opts, false, true, json!({}));
        assert_eq!(q.fields[0]["type"], "multiselect");
        assert_eq!(q.fields[0]["maxItems"], 1);
        assert_eq!(b.list(Some("s1")).len(), 1);
        let mut m = serde_json::Map::new();
        m.insert(ANSWER_KEY.into(), json!(["retry"]));
        b.reply(&q.id, QuestionAnswer::Answered(m));
        let got = rx.await.unwrap();
        assert_eq!(chosen_values(&got), vec!["retry".to_string()]);
        assert_eq!(answer_text(&got), "retry");

        let (_q2, rx2) = b.ask("s2", "Name?", &[], false, false, json!({}));
        assert_eq!(b.cancel_session("s2").len(), 1);
        assert!(matches!(rx2.await.unwrap(), QuestionAnswer::Cancelled(_)));
        assert!(b.list(None).is_empty());
    }
}
