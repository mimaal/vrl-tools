//! Environment variables in a config, substituted the way the Vector it
//! runs on does — which depends on the release and on a flag.
//!
//! Three readings, [`Interpolation`]:
//!
//! - **Before parsing, the text** ([`Interpolation::Text`]). Vector up to
//!   0.56 always, and 0.57 to 0.61 when started with
//!   `--dangerously-allow-env-var-interpolation`, reads a config file as
//!   text, replaces `$NAME`, `${NAME}` and their `${NAME:-default}` family,
//!   and only then parses the result (`prepare_input`,
//!   `src/config/loading/mod.rs` in 0.58). A file written for that —
//!   `max_size = ${BUFFER_SIZE_BYTES}`, unquoted — is not TOML until the
//!   variable is replaced, and reading it without doing the same loses every
//!   component in it.
//! - **After parsing, in string values** ([`Interpolation::Strings`]). Since
//!   0.62 Vector parses first and substitutes only inside strings, and only
//!   with the flag (`ConfigNode::interpolate`, `src/config/loading/merge.rs`);
//!   keys are never substituted, and a bare `${X}` in TOML is a syntax error.
//! - **Not at all** ([`Interpolation::Off`]): 0.57 and later without the
//!   flag, the default. `${X}` is the four characters it is written with.
//!
//! What the variables hold is on the machine Vector runs on, not the one the
//! editor runs on, so their values are not looked up. A default is used, as
//! Vector would when the variable is unset. Anything else keeps its written
//! form — `${ENV}_logs` stays that, in the component that declares it and in
//! the input that names it, so the two still meet — except where the written
//! form would not parse when reading the text: a bare TOML value, which is
//! given quotes. `$$` is a literal `$`, as in Vector.
//!
//! Replacing text moves everything after it, and the spans the parsers report
//! are in the replaced text. [`Interpolated::original`] takes an offset back
//! to the file as written, which is where a finding has to point.

/// How the Vector a config is written for substitutes its variables. See the
/// module docs; the extension derives it from the targeted release and
/// whether Vector is started with `--dangerously-allow-env-var-interpolation`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Interpolation {
    /// Not at all: Vector 0.57 and later, without the flag. The default,
    /// because it is the pinned release's.
    #[default]
    Off,
    /// In string values, after parsing: 0.62 and later, with the flag.
    Strings,
    /// In the text, before parsing: up to 0.56, and 0.57–0.61 with the flag.
    Text,
}

impl Interpolation {
    /// How Vector `release` substitutes, started with
    /// `--dangerously-allow-env-var-interpolation` or not.
    ///
    /// 0.57 introduced the flag, off by default (`src/cli.rs` has no such
    /// flag at 0.56.0 and has it, `default_value = "false"`, at 0.57.0); 0.62
    /// moved substitution after parsing (`ConfigNode::interpolate`). A release
    /// that does not read as one is taken to be recent.
    #[must_use]
    pub fn of(release: &str, allowed: bool) -> Self {
        let mut parts = release.trim().split('.').map(|part| part.parse::<u32>().ok());
        let version = (parts.next().flatten(), parts.next().flatten());
        match version {
            (Some(0), Some(minor)) if minor <= 56 => Self::Text,
            (Some(0), Some(minor)) if minor <= 61 => {
                if allowed {
                    Self::Text
                } else {
                    Self::Off
                }
            }
            _ if allowed => Self::Strings,
            _ => Self::Off,
        }
    }
}

/// Which grammar the text is in, for telling where a bare value can be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Syntax {
    Yaml,
    Toml,
}

/// A config with its variables replaced, and the way back to the original.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Interpolated {
    pub text: String,
    edits: Vec<Edit>,
}

/// One replacement: `old` bytes at `original` became `new` bytes at `at`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Edit {
    at: usize,
    new: usize,
    original: usize,
    old: usize,
}

impl Interpolated {
    /// The offset in the file as written of an offset in [`Self::text`].
    ///
    /// An offset inside a replacement maps to the start of what it replaced,
    /// or to its end when it is the replacement's end, so a span covering a
    /// variable covers the variable as written.
    pub fn original(&self, offset: usize) -> usize {
        let before = self.edits.partition_point(|edit| edit.at <= offset);
        let Some(edit) = before.checked_sub(1).map(|index| self.edits[index]) else {
            return offset;
        };
        let end = edit.at + edit.new;
        if offset >= end {
            offset - end + edit.original + edit.old
        } else if offset == edit.at {
            edit.original
        } else {
            edit.original + edit.old
        }
    }
}

/// Replaces the variables in `source` as described in the module docs.
pub(crate) fn interpolate(source: &str, syntax: Syntax) -> Interpolated {
    let bytes = source.as_bytes();
    let bare = match syntax {
        Syntax::Toml => toml_bare(source),
        Syntax::Yaml => Vec::new(),
    };

    let mut text = String::with_capacity(source.len());
    let mut edits = Vec::new();
    let mut copied = 0;
    let mut position = 0;

    while let Some(found) = source[position..].find('$') {
        let start = position + found;
        let Some((end, replacement)) = reference(bytes, start, bare.get(start) == Some(&true))
        else {
            position = start + 1;
            continue;
        };
        position = end;

        let Some(replacement) = replacement else {
            continue;
        };
        text.push_str(&source[copied..start]);
        edits.push(Edit {
            at: text.len(),
            new: replacement.len(),
            original: start,
            old: end - start,
        });
        text.push_str(&replacement);
        copied = end;
    }
    text.push_str(&source[copied..]);

    Interpolated { text, edits }
}

/// The text the parser is given, under `mode`.
pub(crate) fn prepare(source: &str, syntax: Syntax, mode: Interpolation) -> Interpolated {
    match mode {
        Interpolation::Text => interpolate(source, syntax),
        Interpolation::Off | Interpolation::Strings => Interpolated {
            text: source.to_owned(),
            edits: Vec::new(),
        },
    }
}

/// One string value as [`Interpolation::Strings`] leaves it: defaults used,
/// `$$` a `$`, every other reference as written.
pub(crate) fn in_string(value: &str) -> String {
    if value.contains('$') {
        interpolate(value, Syntax::Yaml).text
    } else {
        value.to_owned()
    }
}

/// The variable a TOML parse failed on, when it failed at one written as a
/// bare value — the shape a config for an older Vector has, and the one a
/// newer Vector refuses for the same reason this parser does.
pub(crate) fn bare_toml_variable(source: &str, offset: usize) -> Option<String> {
    let offset = offset.min(source.len());
    let line_start = source[..offset].rfind('\n').map_or(0, |at| at + 1);
    let line_end = source[offset..].find('\n').map_or(source.len(), |at| offset + at);
    let bare = toml_bare(source);
    (line_start..line_end)
        .filter(|&at| source.as_bytes()[at] == b'$' && bare[at])
        .find_map(|at| reference(source.as_bytes(), at, true).map(|(end, _)| &source[at..end]))
        .map(str::to_owned)
}

/// `source` with each of `spans` wrapped in double quotes, and the way back
/// to the file as written. For reading a YAML file whose placeholders sit
/// unquoted in a flow collection, the way the person would fix it.
pub(crate) fn quoted(source: &str, spans: &[std::ops::Range<usize>]) -> Interpolated {
    let mut spans = spans.to_vec();
    spans.sort_by_key(|span| span.start);
    let mut text = String::with_capacity(source.len() + 2 * spans.len());
    let mut edits = Vec::with_capacity(spans.len());
    let mut copied = 0;
    for span in spans {
        text.push_str(&source[copied..span.start]);
        edits.push(Edit {
            at: text.len(),
            new: span.len() + 2,
            original: span.start,
            old: span.len(),
        });
        text.push('"');
        text.push_str(&source[span.clone()]);
        text.push('"');
        copied = span.end;
    }
    text.push_str(&source[copied..]);
    Interpolated { text, edits }
}

/// Every variable written as a bare TOML value, outside strings and
/// comments, as byte ranges of `source`.
pub(crate) fn bare_toml_variables(source: &str) -> Vec<std::ops::Range<usize>> {
    let bare = toml_bare(source);
    let bytes = source.as_bytes();
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(next) = source[at..].find('$') {
        let start = at + next;
        match reference(bytes, start, true).filter(|_| bare[start]) {
            Some((end, _)) if bytes.get(start + 1) != Some(&b'$') => {
                found.push(start..end);
                at = end;
            }
            _ => at = start + 1,
        }
    }
    found
}

/// The variables written on line `line` (zero-based), as byte ranges.
pub(crate) fn variables_on_line(source: &str, line: usize) -> Vec<std::ops::Range<usize>> {
    let Some(start) = (if line == 0 {
        Some(0)
    } else {
        source.match_indices('\n').nth(line - 1).map(|(at, _)| at + 1)
    }) else {
        return Vec::new();
    };
    let end = source[start..].find('\n').map_or(source.len(), |at| start + at);
    let bytes = source.as_bytes();
    let mut found = Vec::new();
    let mut at = start;
    while let Some(next) = source[at..end].find('$') {
        let from = at + next;
        match reference(bytes, from, false) {
            Some((to, _)) if bytes.get(from + 1) != Some(&b'$') && to <= end => {
                found.push(from..to);
                at = to;
            }
            _ => at = from + 1,
        }
    }
    found
}

/// The variable reference starting at the `$` at `start`, if one does: where
/// it ends, and what replaces it (`None` for "leave it as written").
///
/// The same three alternatives, in the same order, as Vector's
/// `ENVIRONMENT_VARIABLE_INTERPOLATION_REGEX`:
/// `\$\$ | \$([[:word:].]+) | \$\{([[:word:].]+)(?:(:?-|:?\?)([^}]*))?\}`.
fn reference(bytes: &[u8], start: usize, bare: bool) -> Option<(usize, Option<String>)> {
    let name_end = |from: usize| {
        let mut end = from;
        while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'_' | b'.')) {
            end += 1;
        }
        end
    };
    let unknown = |name: &[u8]| {
        bare.then(|| format!("\"${{{}}}\"", String::from_utf8_lossy(name)))
    };

    match bytes.get(start + 1)? {
        b'$' => Some((start + 2, Some("$".to_owned()))),
        b'{' => {
            let name_start = start + 2;
            let end = name_end(name_start);
            if end == name_start {
                return None;
            }
            let name = &bytes[name_start..end];
            match bytes.get(end)? {
                b'}' => Some((end + 1, unknown(name))),
                b':' | b'-' | b'?' => {
                    let flag_end = match (bytes[end], bytes.get(end + 1)) {
                        (b':', Some(b'-' | b'?')) => end + 2,
                        (b':', _) => return None,
                        _ => end + 1,
                    };
                    let close = flag_end + bytes[flag_end..].iter().position(|&b| b == b'}')?;
                    let default = bytes[end..flag_end].ends_with(b"-");
                    let replacement = if default {
                        Some(String::from_utf8_lossy(&bytes[flag_end..close]).into_owned())
                    } else {
                        unknown(name)
                    };
                    Some((close + 1, replacement))
                }
                _ => None,
            }
        }
        _ => {
            let end = name_end(start + 1);
            (end > start + 1).then(|| (end, unknown(&bytes[start + 1..end])))
        }
    }
}

/// For each byte of a TOML document, whether it is outside every string and
/// comment — where a `$` can only be the start of a bare value.
///
/// A lexer of four string forms and comments, nothing more. `$` is never
/// valid TOML outside a string, so this is only asked where the file would
/// not parse as written anyway.
fn toml_bare(source: &str) -> Vec<bool> {
    #[derive(Clone, Copy, PartialEq)]
    enum State {
        Bare,
        Comment,
        Basic,
        Literal,
        MultiBasic,
        MultiLiteral,
    }

    let bytes = source.as_bytes();
    let mut bare = vec![false; bytes.len()];
    let mut state = State::Bare;
    let mut index = 0;
    let at = |index: usize, text: &[u8]| bytes[index..].starts_with(text);

    while index < bytes.len() {
        let byte = bytes[index];
        match state {
            State::Bare => {
                bare[index] = true;
                if byte == b'#' {
                    state = State::Comment;
                } else if at(index, b"\"\"\"") {
                    state = State::MultiBasic;
                    index += 3;
                    continue;
                } else if at(index, b"'''") {
                    state = State::MultiLiteral;
                    index += 3;
                    continue;
                } else if byte == b'"' {
                    state = State::Basic;
                } else if byte == b'\'' {
                    state = State::Literal;
                }
            }
            State::Comment => {
                if byte == b'\n' {
                    state = State::Bare;
                }
            }
            State::Basic | State::MultiBasic if byte == b'\\' => {
                index += 2;
                continue;
            }
            State::Basic => {
                if byte == b'"' || byte == b'\n' {
                    state = State::Bare;
                }
            }
            State::Literal => {
                if byte == b'\'' || byte == b'\n' {
                    state = State::Bare;
                }
            }
            State::MultiBasic => {
                if at(index, b"\"\"\"") {
                    state = State::Bare;
                    index += 3;
                    continue;
                }
            }
            State::MultiLiteral => {
                if at(index, b"'''") {
                    state = State::Bare;
                    index += 3;
                    continue;
                }
            }
        }
        index += 1;
    }
    bare
}

#[cfg(test)]
mod tests {
    use super::{interpolate, Syntax};

    fn yaml(source: &str) -> String {
        interpolate(source, Syntax::Yaml).text
    }

    fn toml(source: &str) -> String {
        interpolate(source, Syntax::Toml).text
    }

    /// The cases of Vector's own `vars::tests::interpolation` that do not
    /// depend on a variable being set, with Vector's answers.
    #[test]
    fn the_syntax_is_vectors() {
        assert_eq!(yaml("$$FOO"), "$FOO");
        assert_eq!(yaml("$ x"), "$ x");
        assert_eq!(yaml("${FOO x"), "${FOO x");
        assert_eq!(yaml("${}"), "${}");
        assert_eq!(yaml("${:-cats}"), "${:-cats}");
        assert_eq!(yaml("${NOT:-dogcats}"), "dogcats");
        assert_eq!(yaml("${NOT:-dogs and cats}"), "dogs and cats");
        assert_eq!(yaml("${NOT:-}"), "");
        assert_eq!(yaml("${NOT-cats}"), "cats");
    }

    /// Unset is all this can assume, and an unset variable with no default is
    /// not something Vector would start with; its written form is the most
    /// honest thing to show.
    #[test]
    fn a_variable_without_a_default_keeps_its_written_form() {
        assert_eq!(yaml("path: ${LOG_DIR}/app.log"), "path: ${LOG_DIR}/app.log");
        assert_eq!(yaml("x: $FOO.BAR"), "x: $FOO.BAR");
        assert_eq!(toml("path = \"${LOG_DIR}/a\""), "path = \"${LOG_DIR}/a\"");
        assert_eq!(toml("x = \"${A:?required}\""), "x = \"${A:?required}\"");
        assert_eq!(toml("# ${A}\n"), "# ${A}\n");
    }

    #[test]
    fn a_bare_toml_value_is_quoted_so_it_parses() {
        assert_eq!(
            toml("max_size = ${BUFFER_SIZE_BYTES}\n"),
            "max_size = \"${BUFFER_SIZE_BYTES}\"\n"
        );
        assert_eq!(toml("port = $PORT"), "port = \"${PORT}\"");
        assert_eq!(toml("x = ${A:?nope}"), "x = \"${A}\"");
        assert_eq!(toml("x = ${A:-1024}"), "x = 1024");
        assert_eq!(toml("s = '''\n${A}\n'''\nn = ${B}"), "s = '''\n${A}\n'''\nn = \"${B}\"");
        assert_eq!(toml("s = \"a\\\"${A}\""), "s = \"a\\\"${A}\"");
    }

    #[test]
    fn each_release_substitutes_its_own_way() {
        use super::Interpolation::{Off, Strings, Text};
        use super::Interpolation;
        assert_eq!(Interpolation::of("0.55.0", false), Text);
        assert_eq!(Interpolation::of("0.56.0", false), Text);
        assert_eq!(Interpolation::of("0.57.0", false), Off);
        assert_eq!(Interpolation::of("0.58.0", true), Text);
        assert_eq!(Interpolation::of("0.61.0", true), Text);
        assert_eq!(Interpolation::of("0.62.0", true), Strings);
        assert_eq!(Interpolation::of("0.64.0", false), Off);
    }

    #[test]
    fn a_bare_variable_is_found_on_the_line_a_parse_failed_at() {
        let source = "a = \"$X\"\nmax = ${BYTES} # $Y\n";
        let bare = source.find("${").unwrap()..source.find(" #").unwrap();
        assert_eq!(super::bare_toml_variables(source), vec![bare]);
        assert_eq!(super::variables_on_line("a: 1\nb: [${X}, $Y]\n", 1), [9..13, 15..17]);
        let at = source.find("max").unwrap();
        assert_eq!(super::bare_toml_variable(source, at).as_deref(), Some("${BYTES}"));
        assert_eq!(super::bare_toml_variable(source, 0), None, "a string is not bare");
        assert_eq!(super::in_string("${A:-x}/$$/${B}"), "x/$/${B}");
    }

    #[test]
    fn offsets_map_back_to_the_file_as_written() {
        let source = "a = ${LONG_NAME:-1}\nb = 2";
        let read = interpolate(source, Syntax::Toml);
        assert_eq!(read.text, "a = 1\nb = 2");

        let b = read.text.find('b').unwrap();
        assert_eq!(&source[read.original(b)..], "b = 2");
        assert_eq!(read.original(4), 4, "the start of a replacement is the variable's");
        assert_eq!(read.original(5), source.find('\n').unwrap(), "its end is the variable's end");
        assert_eq!(read.original(2), 2, "nothing before an edit moves");
    }

    #[test]
    fn quoting_moves_offsets_too() {
        let source = "x = ${A}\ny = 1";
        let read = interpolate(source, Syntax::Toml);
        let y = read.text.find('y').unwrap();
        assert_eq!(read.original(y), source.find('y').unwrap());
    }
}
