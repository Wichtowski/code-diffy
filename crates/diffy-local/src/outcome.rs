//! Mirror of `ReviewOutcome` in `packages/core/src/pipeline.ts`.
//! Only what the CLI and app show is typed; unknown fields are ignored, so the engine can grow
//! without breaking this side.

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
    #[serde(default)]
    pub cost_usd: f64,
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
    /// Display strings from the engine are shared by both CLIs, the app and the dashboard.
    pub reviewed_by: Option<String>,
    pub cost_label: Option<String>,
}

impl ReviewOutcome {
    pub fn cost_usd(&self) -> f64 {
        // fold from +0.0: `sum()` of no f64s is -0.0, which prints as "$-0.00".
        self.usage.iter().fold(0.0, |acc, u| acc + u.cost_usd)
    }

    /// Older engines may only send the numeric API cost.
    pub fn cost_label(&self) -> String {
        self.cost_label.clone().unwrap_or_else(|| format!("${:.2}", self.cost_usd()))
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

    #[test]
    fn uses_engine_labels_without_reinterpreting_the_reviewer_or_billing() {
        let o: ReviewOutcome = serde_json::from_str(
            r#"{"status":"posted","reviewedBy":"reviewed by Codex · author unknown","costLabel":"$0.40 + subscription",
                "usage":[{"model":"m","costUsd":0.4},{"model":"x","costUsd":0,"billing":"subscription"}]}"#,
        )
        .unwrap();
        assert_eq!(o.reviewed_by.as_deref(), Some("reviewed by Codex · author unknown"));
        assert_eq!(o.cost_label(), "$0.40 + subscription");
        assert!((o.cost_usd() - 0.4).abs() < 1e-9);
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
        assert_eq!(o.cost_label(), "$0.75");
        assert!(o.reviewed_by.is_none());
        assert!((o.cost_usd() - 0.75).abs() < 1e-9);
        let sorted = o.sorted_findings();
        assert_eq!(sorted[0].title, "t2");
        assert_eq!(sorted[1].location(), "src/a.ts:3");
    }
}
