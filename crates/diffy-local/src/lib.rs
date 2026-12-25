//! Shared core of the Diffy CLI and desktop app.
//!
//! - [`registry`]: the list of local repositories registered as projects.
//! - [`engine`]: runs a review by driving the TypeScript engine (`tools/local-run --json`).
//! - [`outcome`]: the review result as the engine prints it.

pub mod engine;
pub mod git;
pub mod github;
pub mod outcome;
mod process;
pub mod registry;

pub use engine::{Engine, ReviewRequest, ReviewerOption};
pub use outcome::{Authorship, Finding, ReviewOutcome, Severity};
pub use registry::{Project, Registry};
