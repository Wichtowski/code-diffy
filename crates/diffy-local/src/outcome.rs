//! Mirror of `ReviewOutcome` in `packages/core/src/pipeline.ts`.
//! Only what the CLI and app show is typed; unknown fields are ignored, so the engine can grow
//! without breaking this side.

use std::collections::BTreeMap;

use serde::Deserialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Critical,
    Major,
    Minor,
    Trivial,
    Cosmetic,
}

impl Severity {
    pub fn label(self) -> &'static str {
        match self {
            Severity::Critical => "Critical",
            Severity::Major => "Major",
            Severity::Minor => "Minor",
            Severity::Trivial => "Trivial",
            Severity::Cosmetic => "Cosmetic",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Layer {
    Line,
    Concept,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Finding {
    pub layer: Layer,
    pub severity: Severity,
    pub file: String,
    pub line: Option<u32>,
    pub title: String,
    pub body: String,
    pub skill: Option<String>,
}

impl Finding {
    pub fn location(&self) -> String {
        match self.line {
            Some(l) => format!("{}:{l}", self.file),
            None => self.file.clone(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct PlanUnit {
    pub id: String,
    pub tier: String,
    pub question: String,
    #[serde(default)]
    pub skills: Vec<String>,
    pub ok: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Plan {
    pub mode: String,
    pub rationale: String,
    #[serde(default)]
    pub units: Vec<PlanUnit>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub model: String,
    #[serde(default)]
    pub cost_usd: f64,
    /// "subscription" for calls through a local CLI; absent for API calls.
    pub billing: Option<String>,
}

/// Which CLI and model family reviewed (local runs with a CLI reviewer).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reviewer {
    pub cli: String,
    pub family: String,
    #[serde(default)]
    pub models: BTreeMap<String, String>,
    pub same_family: bool,
    pub authors_known: bool,
}

impl Reviewer {
    pub fn label(&self) -> &str {
        match self.cli.as_str() {
            "claude-code" => "Claude Code",
            "codex" => "Codex",
            "copilot" => "Copilot",
            "devin" => "Devin",
            other => other,
        }
    }
}

/// Who wrote the change, and how Diffy knows.
#[derive(Debug, Clone, Deserialize)]
pub struct Authorship {
    #[serde(default)]
    pub families: Vec<String>,
    /// "detected" | "project" | "picked" | "unknown"
    pub source: String,
    #[serde(default)]
    pub evidence: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewOutcome {
    /// "posted" | "incomplete" | "skipped"
    pub status: String,
    #[serde(default)]
    pub findings: Vec<Finding>,
    #[serde(default)]
    pub not_reviewed: Vec<String>,
    pub note: Option<String>,
    pub plan: Option<Plan>,
    #[serde(default)]
    pub skills_used: Vec<String>,
    #[serde(default)]
    pub usage: Vec<Usage>,
    #[serde(default)]
    pub duration_ms: u64,
    pub head_sha: Option<String>,
    pub reviewer: Option<Reviewer>,
    pub authorship: Option<Authorship>,
}

impl ReviewOutcome {
    pub fn cost_usd(&self) -> f64 {
        // fold from +0.0: `sum()` of no f64s is -0.0, which prints as "$-0.00".
        self.usage.iter().fold(0.0, |acc, u| acc + u.cost_usd)
    }

    /// "$1.23", "subscription" when every call ran on a CLI subscription, or "$0.40 + subscription".
    pub fn cost_label(&self) -> String {
        let dollars = format!("${:.2}", self.cost_usd());
        let subs = self.usage.iter().filter(|u| u.billing.as_deref() == Some("subscription")).count();
        match subs {
            0 => dollars,
            n if n == self.usage.len() => "subscription".into(),
            _ => format!("{dollars} + subscription"),
        }
    }

    /// Same line local-run prints: "reviewed by Codex (openai gpt-6.2-astra) · code by anthropic (detected: 2 markers)".
    pub fn reviewed_by(&self) -> Option<String> {
        let r = self.reviewer.as_ref()?;
        let large = r.models.get("large").map(String::as_str).unwrap_or("?");
        let by = format!("reviewed by {} ({} {large})", r.label(), r.family);
        if !r.authors_known {
            return Some(format!("{by} · author unknown"));
        }
        let a = self.authorship.as_ref()?;
        let why = match a.source.as_str() {
            "detected" => format!("detected: {} marker{}", a.evidence.len(), if a.evidence.len() == 1 { "" } else { "s" }),
            other => other.to_string(),
        };
        let same = if r.same_family { " · same family" } else { "" };
        Some(format!("{by} · code by {} ({why}){same}", a.families.join(" + ")))
    }

    /// Findings, most severe first, approach-level ("concept") before line-level within a severity.
    pub fn sorted_findings(&self) -> Vec<&Finding> {
        let mut fs: Vec<&Finding> = self.findings.iter().collect();
        fs.sort_by_key(|f| (f.severity, f.layer != Layer::Concept));
        fs
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with_reviewer(same_family: bool, authors_known: bool) -> ReviewOutcome {
        let json = format!(
            r#"{{"status":"posted","findings":[],
              "usage":[{{"provider":"codex","model":"gpt-6-luna","role":"r","inputTokens":1,"cachedInputTokens":0,"outputTokens":1,"costUsd":0,"billing":"subscription"}}],
              "reviewer":{{"cli":"codex","family":"openai","models":{{"small":"gpt-6-luna","medium":"gpt-6.2-sol","large":"gpt-6.2-astra"}},"sameFamily":{same_family},"authorsKnown":{authors_known}}},
              "authorship":{{"families":["anthropic"],"models":[],"source":"detected","evidence":["a","b"]}}}}"#
        );
        serde_json::from_str(&json).unwrap()
    }

    #[test]
    fn reviewed_by_names_reviewer_authors_and_source() {
        assert_eq!(
            with_reviewer(false, true).reviewed_by().as_deref(),
            Some("reviewed by Codex (openai gpt-6.2-astra) · code by anthropic (detected: 2 markers)")
        );
        assert!(with_reviewer(true, true).reviewed_by().unwrap().ends_with(" · same family"));
        assert!(with_reviewer(false, false).reviewed_by().unwrap().ends_with(" · author unknown"));
        let api: ReviewOutcome = serde_json::from_str(r#"{"status":"posted"}"#).unwrap();
        assert_eq!(api.reviewed_by(), None);
    }

    #[test]
    fn cost_label_says_subscription_for_cli_runs() {
        assert_eq!(with_reviewer(false, true).cost_label(), "subscription");
        let api: ReviewOutcome =
            serde_json::from_str(r#"{"status":"posted","usage":[{"model":"m","costUsd":0.25},{"model":"m","costUsd":0.5}]}"#).unwrap();
        assert_eq!(api.cost_label(), "$0.75");
        let mixed: ReviewOutcome = serde_json::from_str(
            r#"{"status":"posted","usage":[{"model":"m","costUsd":0.4},{"model":"x","costUsd":0,"billing":"subscription"}]}"#,
        )
        .unwrap();
        assert_eq!(mixed.cost_label(), "$0.40 + subscription");
    }

    #[test]
    fn parses_engine_json_and_ignores_unknown_fields() {
        let json = r#"{
          "status": "posted",
          "findings": [
            {"id":"a","layer":"line","severity":"minor","file":"src/a.ts","line":3,"title":"t1","body":"b","evidence":[]},
            {"id":"b","layer":"concept","severity":"critical","file":"src/b.ts","title":"t2","body":"b","evidence":[],"skill":"sql"}
          ],
          "notReviewed": [], "ignored": [], "skillsUsed": ["sql"], "skillNotes": [], "dropped": [],
          "usage": [{"provider":"openai","model":"m","role":"r","inputTokens":1,"cachedInputTokens":0,"outputTokens":1,"costUsd":0.25},
                    {"provider":"openai","model":"m","role":"r","inputTokens":1,"cachedInputTokens":0,"outputTokens":1,"costUsd":0.5}],
          "configErrors": [], "durationMs": 1234, "headSha": "abc", "somethingNew": true
        }"#;
        let o: ReviewOutcome = serde_json::from_str(json).unwrap();
        assert_eq!(o.findings.len(), 2);
        assert!((o.cost_usd() - 0.75).abs() < 1e-9);
        let sorted = o.sorted_findings();
        assert_eq!(sorted[0].title, "t2");
        assert_eq!(sorted[1].location(), "src/a.ts:3");
    }
}
