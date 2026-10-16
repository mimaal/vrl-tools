//! A program as Vector builds it from the files a `remap` names.
//!
//! A `remap` transform takes its program from `source`, from `file`, or from
//! `files`. For `files`, Vector reads each one, appends a newline to it, and
//! compiles the concatenation as **one** program (`RemapConfig::compile_vrl_program`,
//! `src/transforms/remap.rs`):
//!
//! ```text
//! for path in paths {
//!     let content = Self::read_file(path)?;
//!     combined_source.push_str(&content);
//!     combined_source.push('\n');
//! }
//! ```
//!
//! So a variable one file assigns is defined in the next, a type one file
//! settles is settled in the next, and a block one file opens can be closed by
//! another. Compiling each file on its own reports all of that as errors that
//! Vector never sees, and hides the ones it does see among them.
//!
//! This module builds that same text, compiles it with the rest of the crate,
//! and maps every span back to the file and the line it was written on. Which
//! files, in which order, is the caller's to say: this crate opens no files.

use serde::{Deserialize, Serialize};
use vrl::compiler::CompileConfig;

use crate::{check_spans, functions, run::run_spans, sample, vector, Check, LineIndex, Range, Run};

/// How the files of one program are put together.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Join {
    /// `files = [...]`: every file followed by a newline, whether or not it
    /// already ends with one.
    Files,
    /// `file = "..."`: the one file, read as it is. Nothing is appended.
    File,
}

/// Where each joined file sits in the text the compiler was given.
pub(crate) struct Piece<'a> {
    /// Byte offset of the file's first byte in the joined text.
    start: usize,
    /// The file's length in bytes, the separator Vector adds not included.
    len: usize,
    index: LineIndex<'a>,
}

/// How a compiler span becomes a place someone can go to.
pub(crate) enum Spans<'a> {
    /// The source is what was written.
    One(LineIndex<'a>),
    /// The source is several files joined.
    Joined(Vec<Piece<'a>>),
}

impl Spans<'_> {
    /// The range a span covers, and which joined file it is in.
    ///
    /// A span that starts in one file and runs into the next — a block opened
    /// in one and closed in another — is cut at the end of the file it starts
    /// in: that is where it can be underlined. A span on the newline Vector
    /// appends, or at the very end of the program, belongs to the end of the
    /// file before it, which is where the person writing it would look.
    pub(crate) fn range(&self, span: std::ops::Range<usize>) -> (Option<usize>, Range) {
        match self {
            Self::One(index) => (None, index.range(span)),
            Self::Joined(pieces) => {
                let part = pieces
                    .iter()
                    .rposition(|piece| piece.start <= span.start)
                    .unwrap_or(0);
                let piece = &pieces[part];
                let start = (span.start - piece.start.min(span.start)).min(piece.len);
                let end = span.end.saturating_sub(piece.start).clamp(start, piece.len);
                (Some(part), piece.index.range(start..end))
            }
        }
    }

    /// Where a diagnostic with no span at all is put: the top of the first file.
    pub(crate) fn first_part(&self) -> Option<usize> {
        match self {
            Self::One(_) => None,
            Self::Joined(_) => Some(0),
        }
    }
}

/// The program Vector compiles from `parts`, and how its spans map back.
fn join<'a>(parts: &'a [String], how: Join) -> (String, Spans<'a>) {
    let mut text = String::with_capacity(parts.iter().map(|part| part.len() + 1).sum());
    let mut pieces = Vec::with_capacity(parts.len());
    for part in parts {
        pieces.push(Piece {
            start: text.len(),
            len: part.len(),
            index: LineIndex::new(part),
        });
        text.push_str(part);
        if how == Join::Files {
            text.push('\n');
        }
    }
    (text, Spans::Joined(pieces))
}

/// Compiles the program a `remap` builds from `parts`, in the order given.
///
/// Every diagnostic, and every label in it, carries the index of the part it
/// is in, with a range in that part's own lines. A file named twice is two
/// parts. The sample event, when there is one, types the event the first part
/// receives, which is the event the transform receives.
#[must_use]
pub fn check_program(
    parts: &[String],
    how: Join,
    sample_event: Option<&str>,
    enrichment_tables: &[String],
) -> Check {
    let (text, spans) = join(parts, how);
    check_spans(&text, &spans, sample_event, enrichment_tables)
}

/// [`check_program`] as JSON.
///
/// # Errors
///
/// Only if the answer fails to serialise, which would be a bug in this crate.
pub fn check_program_json(
    parts: &[String],
    how: Join,
    sample_event: Option<&str>,
    enrichment_tables: &[String],
) -> serde_json::Result<String> {
    serde_json::to_string(&check_program(parts, how, sample_event, enrichment_tables))
}

/// Runs the program a `remap` builds from `parts` against `event_json`, so
/// that what runs is what was checked. See [`crate::run`].
#[must_use]
pub fn run_program(
    parts: &[String],
    how: Join,
    event_json: &str,
    enrichment_tables: &[String],
) -> Run {
    let (text, spans) = join(parts, how);
    run_spans(&text, &spans, event_json, enrichment_tables)
}

/// [`run_program`] as JSON.
///
/// # Errors
///
/// Only if the answer fails to serialise, which would be a bug in this crate.
pub fn run_program_json(
    parts: &[String],
    how: Join,
    event_json: &str,
    enrichment_tables: &[String],
) -> serde_json::Result<String> {
    serde_json::to_string(&run_program(parts, how, event_json, enrichment_tables))
}

/// What the files before one know: the type of each of `names` when the
/// program reaches the file after `before`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EntryTypes {
    /// `false` when the files before do not compile on their own — a block
    /// they open is closed later — so nothing can be said about what they
    /// leave behind.
    pub known: bool,
    /// One per name asked about, in the same order: the type, as the compiler
    /// writes it ("string", "boolean or null"), or `None` for a variable that
    /// is not defined at that point.
    pub types: Vec<Option<String>>,
}

/// The types of `names` — variables like `flag`, paths like `.kind` or
/// `%meta` — at the point where the program has run `before` and is about to
/// run the next file.
///
/// Asked of the compiler, not worked out here: the files before are joined as
/// Vector joins them, the name is written on a line of its own after them, and
/// the type of that last expression is the answer. A variable that is not
/// defined yet does not compile, and that is the answer too. Only names and
/// paths are accepted, since the text is compiled.
#[must_use]
pub fn types_on_entry(
    before: &[String],
    sample_event: Option<&str>,
    enrichment_tables: &[String],
    names: &[String],
) -> EntryTypes {
    let external = match sample_event.map(sample::event_from_json) {
        Some(Ok(event)) => sample::external_env(&event),
        _ => sample::unknown_env(),
    };
    let (prefix, _) = join(before, Join::Files);

    let compile = |probe: &str| {
        vrl::compiler::compile_with_external(
            &format!("{prefix}{probe}\n"),
            functions(),
            &external,
            config(enrichment_tables),
        )
    };

    // The files before have to compile by themselves, or no answer is one.
    let known = before.is_empty() || compile("null").is_ok();
    if !known {
        return EntryTypes {
            known,
            types: vec![None; names.len()],
        };
    }

    let types = names
        .iter()
        .map(|name| {
            if !is_name_or_path(name) {
                return None;
            }
            let program = compile(name).ok()?.program;
            Some(program.final_type_info().result.kind().to_string())
        })
        .collect();

    EntryTypes { known, types }
}

/// [`types_on_entry`] as JSON.
///
/// # Errors
///
/// Only if the answer fails to serialise, which would be a bug in this crate.
pub fn types_on_entry_json(
    before: &[String],
    sample_event: Option<&str>,
    enrichment_tables: &[String],
    names: &[String],
) -> serde_json::Result<String> {
    serde_json::to_string(&types_on_entry(
        before,
        sample_event,
        enrichment_tables,
        names,
    ))
}

fn config(enrichment_tables: &[String]) -> CompileConfig {
    vector::compile_config(enrichment_tables)
}

/// A variable, or a path into the event or its metadata, and nothing that
/// could be a statement of its own.
fn is_name_or_path(text: &str) -> bool {
    let mut chars = text.chars();
    match chars.next() {
        Some('.' | '%') => text.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '.' | '%' | '_' | '-' | '@' | '"' | '[' | ']')
        }),
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {
            chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Position, Severity};

    fn parts(texts: &[&str]) -> Vec<String> {
        texts.iter().map(|text| (*text).to_owned()).collect()
    }

    fn errors(check: &Check) -> Vec<(usize, usize, u32)> {
        check
            .diagnostics
            .iter()
            .filter(|d| matches!(d.severity, Severity::Error | Severity::Bug))
            .map(|d| {
                (
                    d.code,
                    d.part.expect("a joined program has parts"),
                    d.range.start.line,
                )
            })
            .collect()
    }

    const A: &str = "flag = false\n.kind = \"x\"\n";
    const B: &str = "if !flag {\n  k = to_string(.kind)\n  .k = k\n}\n";

    #[test]
    fn a_variable_from_an_earlier_file_is_defined() {
        let alone = check_program(&parts(&[B]), Join::Files, None, &[]);
        assert!(
            errors(&alone).iter().any(|(code, _, _)| *code == 701),
            "{alone:?}"
        );

        let joined = check_program(&parts(&[A, B]), Join::Files, None, &[]);
        assert_eq!(errors(&joined), vec![], "{joined:?}");
    }

    #[test]
    fn a_block_can_open_in_one_file_and_close_in_another() {
        let joined = check_program(
            &parts(&[A, "if .kind == \"x\" {\n", "  .seen = true\n}"]),
            Join::Files,
            None,
            &[],
        );
        assert_eq!(errors(&joined), vec![], "{joined:?}");
    }

    /// Vector appends a newline to every file, so a file without a final
    /// newline does not run into the next one. Without the separator, the
    /// `}` and the `.after` below would be one line, which does not parse.
    #[test]
    fn every_file_is_followed_by_a_newline_whether_it_has_one_or_not() {
        let program = parts(&["if true {\n  .x = 1\n}", ".after = 2"]);
        assert_eq!(
            errors(&check_program(&program, Join::Files, None, &[])),
            vec![]
        );

        let pasted = program.concat();
        assert!(
            !crate::check(&pasted, None, &[]).compiled,
            "the separator is what makes it parse"
        );
    }

    #[test]
    fn a_diagnostic_is_on_the_line_of_the_file_it_is_in() {
        // The undefined function is on the second line of the third file, and
        // the same file is named twice: both occurrences are reported.
        let program = parts(&[
            A,
            "\n\n",
            "# comment\n.w = uppercase(.kind)\n",
            "",
            "# comment\n.w = uppercase(.kind)\n",
        ]);
        let check = check_program(&program, Join::Files, None, &[]);
        let found = errors(&check);

        assert_eq!(found, vec![(105, 2, 1), (105, 4, 1)], "{check:?}");
        let first = &check.diagnostics[0];
        assert_eq!(first.range.start, Position::new(1, 5));
        assert!(first.labels.iter().all(|label| label.part == Some(2)));
    }

    #[test]
    fn columns_are_utf16_within_each_file() {
        let program = parts(&[
            ".mensaje = \"café con leña\"\n",
            ".a = \"ñ\"; .y = uppercase(.mensaje)",
        ]);
        let check = check_program(&program, Join::Files, None, &[]);
        let error = check
            .diagnostics
            .iter()
            .find(|d| d.code == 105)
            .expect("an error");

        assert_eq!(error.part, Some(1));
        assert_eq!(error.range.start, Position::new(0, 15));
    }

    #[test]
    fn an_error_at_the_end_of_the_program_is_at_the_end_of_the_last_file() {
        let check = check_program(
            &parts(&[A, "if true {\n  .x = 1\n"]),
            Join::Files,
            None,
            &[],
        );
        let error = check
            .diagnostics
            .iter()
            .find(|d| d.severity == Severity::Error)
            .expect("unclosed block");

        assert_eq!(error.part, Some(1));
        assert!(error.range.start.line <= 2, "{error:?}");
    }

    #[test]
    fn redundant_error_handling_is_judged_in_context() {
        let e = ".y = to_string(.kind) ?? \"\"\n";

        let alone = check_program(&parts(&[e]), Join::Files, None, &[]);
        assert!(
            alone.compiled,
            "on its own `.kind` could be anything: {alone:?}"
        );

        let joined = check_program(&parts(&[A, e]), Join::Files, None, &[]);
        assert_eq!(errors(&joined), vec![(651, 1, 0)], "{joined:?}");
    }

    #[test]
    fn a_file_is_read_as_it_is() {
        // `file = "..."` appends nothing: one part, and the same answer as
        // checking the text on its own.
        let alone = crate::check(B, None, &[]);
        let as_file = check_program(&parts(&[B]), Join::File, None, &[]);

        assert_eq!(alone.compiled, as_file.compiled);
        assert_eq!(alone.diagnostics.len(), as_file.diagnostics.len());
        assert!(as_file.diagnostics.iter().all(|d| d.part == Some(0)));
    }

    #[test]
    fn running_runs_the_joined_program() {
        let run = run_program(&parts(&[A, B]), Join::Files, "{}", &[]);

        assert!(run.compiled, "{run:?}");
        let event = run.event.expect("an event");
        assert_eq!(event["k"], "x");
        assert_eq!(event["kind"], "x");
    }

    #[test]
    fn the_types_on_entry_are_what_the_files_before_left() {
        let before = parts(&[A]);
        let names = parts(&["flag", ".kind", "k", ".other", "x; abort"]);
        let entry = types_on_entry(&before, None, &[], &names);

        assert!(entry.known);
        assert_eq!(
            entry.types,
            vec![
                Some("boolean".to_owned()),
                Some("string".to_owned()),
                None,
                Some("any".to_owned()),
                None,
            ],
        );
    }

    #[test]
    fn nothing_is_known_on_entry_when_the_files_before_do_not_compile_alone() {
        let entry = types_on_entry(&parts(&[A, "if true {\n"]), None, &[], &parts(&["flag"]));

        assert!(!entry.known);
        assert_eq!(entry.types, vec![None]);
    }
}
