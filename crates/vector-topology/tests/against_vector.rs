//! Re-reads `src/outputs.rs`'s claims from Vector's own source.
//!
//! The outputs table is the one thing in this crate that cannot be generated:
//! knowing that an `opentelemetry` source has a `logs` port means compiling
//! Vector, which is not something a test suite for an editor extension is
//! going to do. So it is written down — and checked here against the source it
//! was written down from, whenever that source happens to be on the machine.
//!
//! It is there more often than not. The workspace takes `vector-vrl-functions`
//! as a git dependency on Vector at the pinned tag, so building anything in
//! this repo leaves a full checkout under `CARGO_HOME/git/checkouts`, CI
//! included. When it is not there — a fresh clone, an offline machine — the
//! test skips rather than fails: it is a check on a claim, not a build
//! dependency.
//!
//! What it checks is the *names*. A port being renamed or dropped is both the
//! likeliest way for the table to go stale and the one with the worst
//! symptom — an input that resolves to nothing, on a config Vector runs
//! happily. Whether a component still has a default output is prose in
//! `outputs.rs`, next to the function it comes from.

use std::path::{Path, PathBuf};

use vector_topology::outputs::{
    APM_STATS, DROPPED, EXPIRED, LLMOBS, LOGS, METRICS, TRACES, UNMATCHED,
};

/// The tag the workspace pins Vector at, read from the manifest so the two
/// cannot drift.
fn pinned_tag() -> String {
    let manifest = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../Cargo.toml"),
    )
    .expect("the workspace manifest reads");

    let tag = manifest
        .split("tag = \"v")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .expect("the workspace pins Vector at a tag");
    tag.to_owned()
}

/// A checkout of Vector at the pinned release, if cargo has one.
///
/// The directory under `checkouts` is named for a hash of the repository URL
/// and its subdirectories for commits, so neither can be predicted; the
/// version in the manifest is what says a checkout is the right one.
fn vector_source() -> Option<PathBuf> {
    let home = std::env::var_os("CARGO_HOME").map_or_else(
        || {
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .map(|home| PathBuf::from(home).join(".cargo"))
        },
        |home| Some(PathBuf::from(home)),
    )?;

    let wanted = format!("version = \"{}\"", pinned_tag());
    let repositories = std::fs::read_dir(home.join("git/checkouts")).ok()?;
    for repository in repositories.flatten() {
        if !repository.file_name().to_string_lossy().starts_with("vector-") {
            continue;
        }
        for commit in std::fs::read_dir(repository.path()).ok()?.flatten() {
            let root = commit.path();
            let manifest = match std::fs::read_to_string(root.join("Cargo.toml")) {
                Ok(manifest) => manifest,
                Err(_) => continue,
            };
            if manifest.lines().any(|line| line.trim() == wanted) {
                return Some(root);
            }
        }
    }
    None
}

/// Every port name this crate claims, and the declaration in Vector it was
/// read from.
fn claims() -> Vec<(&'static str, &'static str, String)> {
    vec![
        (
            "src/transforms/route.rs",
            UNMATCHED,
            format!("const UNMATCHED_ROUTE: &str = \"{UNMATCHED}\";"),
        ),
        (
            "src/transforms/exclusive_route/config.rs",
            UNMATCHED,
            "UNMATCHED_ROUTE".to_owned(),
        ),
        (
            "src/transforms/remap.rs",
            DROPPED,
            format!("const DROPPED: &str = \"{DROPPED}\";"),
        ),
        (
            "src/enrichment_tables/memory/source.rs",
            EXPIRED,
            format!("const EXPIRED_ROUTE: &str = \"{EXPIRED}\";"),
        ),
        (
            "src/sources/opentelemetry/config.rs",
            LOGS,
            format!("pub const LOGS: &str = \"{LOGS}\";"),
        ),
        (
            "src/sources/opentelemetry/config.rs",
            METRICS,
            format!("pub const METRICS: &str = \"{METRICS}\";"),
        ),
        (
            "src/sources/opentelemetry/config.rs",
            TRACES,
            format!("pub const TRACES: &str = \"{TRACES}\";"),
        ),
        (
            "src/sources/datadog_agent/mod.rs",
            LOGS,
            format!("pub const LOGS: &str = \"{LOGS}\";"),
        ),
        (
            "src/sources/datadog_agent/mod.rs",
            METRICS,
            format!("pub const METRICS: &str = \"{METRICS}\";"),
        ),
        (
            "src/sources/datadog_agent/mod.rs",
            TRACES,
            format!("pub const TRACES: &str = \"{TRACES}\";"),
        ),
        (
            "src/sources/datadog_agent/mod.rs",
            LLMOBS,
            format!("pub const LLMOBS: &str = \"{LLMOBS}\";"),
        ),
        (
            "src/sources/datadog_agent/mod.rs",
            APM_STATS,
            format!("pub const APM_STATS: &str = \"{APM_STATS}\";"),
        ),
    ]
}

#[test]
fn every_port_name_is_still_the_one_vector_declares() {
    let Some(root) = vector_source() else {
        eprintln!(
            "skipped: no checkout of Vector v{} under CARGO_HOME/git/checkouts",
            pinned_tag(),
        );
        return;
    };

    for (file, port, declaration) in claims() {
        let source = std::fs::read_to_string(root.join(file))
            .unwrap_or_else(|error| panic!("{file}: {error}"));
        assert!(
            source.contains(&declaration),
            "`{port}` is claimed as an output of {file}, but Vector v{} no longer declares it \
             ({declaration}). Re-read `fn outputs` there and update crates/vector-topology/src/outputs.rs.",
            pinned_tag(),
        );
    }
}

/// The two flag names the table reads to decide a `datadog_agent`'s and a
/// `route`'s outputs. A renamed flag is read as absent, which silently brings
/// back the wrong shape.
#[test]
fn every_flag_the_table_reads_still_exists() {
    let Some(root) = vector_source() else {
        return;
    };

    for (file, flags) in [
        (
            "src/sources/datadog_agent/mod.rs",
            &[
                "multiple_outputs",
                "disable_logs",
                "disable_metrics",
                "disable_traces",
                "disable_llmobs",
                "enabled_data_types",
            ][..],
        ),
        ("src/transforms/route.rs", &["reroute_unmatched"][..]),
        ("src/transforms/remap.rs", &["reroute_dropped"][..]),
        (
            "src/enrichment_tables/memory/config.rs",
            &["source_key", "export_expired_items"][..],
        ),
    ] {
        let source = std::fs::read_to_string(root.join(file))
            .unwrap_or_else(|error| panic!("{file}: {error}"));
        for flag in flags {
            assert!(
                source.contains(&format!("{flag}:")),
                "crates/vector-topology/src/outputs.rs reads `{flag}`, which {file} no longer has",
            );
        }
    }

    // Without `enabled_data_types`, every data type but `apm_stats` is on.
    let agent = std::fs::read_to_string(root.join("src/sources/datadog_agent/mod.rs"))
        .expect("datadog_agent reads");
    assert!(
        agent.contains("!matches!(self, Self::ApmStats)"),
        "datadog_agent's defaults changed; re-read `enabled_by_default` and update outputs.rs",
    );
}

/// `reroute_dropped` is `remap`'s alone, which is why the table keys it on the
/// type. If another transform grows one, the table has to grow with it.
#[test]
fn reroute_dropped_is_still_only_remaps() {
    let Some(root) = vector_source() else {
        return;
    };

    let transforms = std::fs::read_dir(root.join("src/transforms")).expect("transforms read");
    for entry in transforms.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let source = if path.is_dir() {
            std::fs::read_to_string(path.join("config.rs")).unwrap_or_default()
        } else {
            std::fs::read_to_string(&path).unwrap_or_default()
        };

        if name.starts_with("remap") {
            continue;
        }
        assert!(
            !source.contains("pub reroute_dropped") && !source.contains("    reroute_dropped:"),
            "{name} has grown a `reroute_dropped`, so it has a `dropped` output that \
             crates/vector-topology/src/outputs.rs does not know about",
        );
    }
}

/// The merge `config::assemble` reproduces: the top-level files of a
/// `--config-dir` read as one value before any component is built, with
/// `ConfigNode::merge`'s rules (`src/config/loading/merge.rs`, since Vector
/// 0.62) — lists concatenated, a scalar replaced by the later one, two
/// non-strings of different kinds refused, and a string against another
/// scalar left to the field's schema: `resolve_scalar_history` converts the
/// string with `parse_bool` / `parse_integer` / `parse_number`, and refuses a
/// number that would have to become a string. That is `Value::merges_with`.
///
/// And the one place the crate knowingly differs: it merges in file-name
/// order, where Vector merges in the order `read_dir` lists the directory,
/// and nothing sorts. If Vector starts sorting, the difference is gone and
/// the doc on `config::merge` is wrong.
#[test]
fn the_merge_is_still_vectors() {
    let Some(root) = vector_source() else {
        return;
    };
    let read = |file: &str| {
        std::fs::read_to_string(root.join(file))
            .unwrap_or_else(|error| panic!("{file}: {error}"))
            .replace("\r\n", "\n")
    };

    let merge = read("src/config/loading/merge.rs");
    for rule in [
        "values.extend(other);",
        "if !previous.is_string() && !next.is_string() && kind(previous) != kind(next) {",
        "|| (!original.is_string() && converted.is_string())",
        "|| kind(&converted) != kind(resolved)",
        "Value::Number(number) if number.is_i64() || number.is_u64() => \"integer\",",
        "Incompatible types at path",
    ] {
        assert!(
            merge.contains(rule),
            "ConfigNode's merge no longer has `{rule}`; re-read src/config/loading/merge.rs and \
             update Value::merges_with in crates/vector-topology/src/config.rs",
        );
    }

    let coercion = read("src/config/loading/schema_coercion.rs");
    for rule in [
        "\"true\" | \"True\" | \"TRUE\" => Some(true),",
        "\"false\" | \"False\" | \"FALSE\" => Some(false),",
        "matches!(input, \"\" | \"~\") || input.eq_ignore_ascii_case(\"null\")",
        "if let Some(num) = parse_integer(input) {",
    ] {
        assert!(
            coercion.contains(rule),
            "schema coercion no longer has `{rule}`; update Value::merges_with",
        );
    }
    assert!(
        read("src/serde.rs").contains("[(\"0x\", 16), (\"0o\", 8), (\"0b\", 2)]"),
        "parse_integer changed its radix prefixes; update reads_as_integer",
    );

    let loader = read("src/config/loading/loader.rs");
    assert!(
        loader.contains("for file in files.into_fields().into_values() {\n                                    root.merge(file)?;"),
        "a --config-dir no longer merges its top-level files into one value",
    );
    let read_directory = loader
        .split("fn read_directory")
        .nth(1)
        .expect("read_directory is still there");
    assert!(
        !read_directory.contains("sort"),
        "Vector now sorts a config directory; config::merge's doc says it does not",
    );
}

/// `src/routes.rs` calls a route dead when an earlier one always matches
/// first. That is only true while an `exclusive_route` stops at the first
/// route whose condition holds.
#[test]
fn an_exclusive_route_still_takes_the_first_match() {
    let Some(root) = vector_source() else {
        return;
    };
    let source = std::fs::read_to_string(root.join("src/transforms/exclusive_route/transform.rs"))
        .expect("the transform reads");
    let transform = source
        .split("fn transform(")
        .nth(1)
        .expect("ExclusiveRoute still has a transform");

    let tried = transform.find("for route in &self.routes").expect("it walks the routes in order");
    let taken = transform.find("output.push(Some(&route.name), event);").expect("it emits to the route");
    let stops = transform[taken..].find("return;").expect("and stops there");
    let unmatched = transform.find("output.push(Some(UNMATCHED_ROUTE), event);").expect("or to _unmatched");
    assert!(tried < taken && taken + stops < unmatched, "the first match no longer wins");
}

/// What `src/lookups.rs` and `src/tables.rs` take for granted about how a
/// table is read: the two functions, the table as their first parameter and a
/// compile-time constant, the three places a `remap` keeps its program, where
/// a table's data file is written, and that Vector warns about the outputs of
/// sources and transforms and nothing else — so an unread table is no warning.
#[test]
fn the_lookups_are_still_how_a_table_is_read() {
    let Some(root) = vector_source() else {
        return;
    };
    let read = |file: &str| {
        std::fs::read_to_string(root.join(file)).unwrap_or_else(|error| panic!("{file}: {error}"))
    };

    for function in vector_topology::lookups::FUNCTIONS {
        let source = read(&format!("lib/vector-vrl/enrichment/src/{function}.rs"));
        assert!(source.contains(&format!("\"{function}\"")), "{function} was renamed");
        assert!(
            source.contains(".required_enum(\"table\", &tables, state)"),
            "{function} no longer takes its table as a constant among the declared ones",
        );
        let parameters = source
            .split("const PARAMETERS: &[Parameter] = &[")
            .nth(1)
            .expect("the parameters are still declared");
        assert!(
            parameters.trim_start().starts_with("Parameter::required(\n        \"table\","),
            "`table` is no longer the first parameter of {function}",
        );
    }

    let remap = read("src/transforms/remap.rs");
    for field in [
        "pub source: Option<String>",
        "pub file: Option<PathBuf>",
        "pub files: Option<Vec<PathBuf>>",
    ] {
        assert!(remap.contains(field), "a remap no longer has `{field}`");
    }

    for (file, field) in [
        ("src/enrichment_tables/file.rs", "pub path: PathBuf"),
        ("src/enrichment_tables/geoip.rs", "pub path: PathBuf"),
        ("src/enrichment_tables/mmdb.rs", "pub path: PathBuf"),
    ] {
        assert!(read(file).contains(field), "{file} no longer has `{field}`");
    }
    assert!(
        read("src/enrichment_tables/file.rs").contains("pub file: FileSettings"),
        "a file table's path is no longer under `file`",
    );

    assert!(
        read("src/config/validation.rs")
            .contains("for (input_type, id) in transform_ids.chain(source_ids)"),
        "validation::warnings walks something other than source and transform outputs; \
         re-read it before saying an unread table is not a warning",
    );
    assert!(
        read("src/conditions/mod.rs").contains("vrl_config.build(enrichment_tables, metrics_storage)"),
        "a string condition is no longer VRL compiled against the tables",
    );
}

/// What `vars::Interpolation::of` says of the pinned release: variables are
/// substituted only with `--dangerously-allow-env-var-interpolation`, off by
/// default, and then after parsing, in string values only — keys never
/// (`ConfigNode::interpolate` visits the values of an object, not its keys).
#[test]
fn interpolation_is_still_opt_in_and_after_parsing() {
    let Some(root) = vector_source() else {
        return;
    };
    let read = |file: &str| {
        std::fs::read_to_string(root.join(file))
            .unwrap_or_else(|error| panic!("{file}: {error}"))
            .replace("\r\n", "\n")
    };

    let cli = read("src/cli.rs");
    let flag = cli
        .split("pub dangerously_allow_env_var_interpolation: bool")
        .next()
        .and_then(|before| before.rsplit("#[arg(").next())
        .expect("the flag is still declared");
    assert!(
        flag.contains("default_value = \"false\""),
        "--dangerously-allow-env-var-interpolation is no longer off by default; \
         Interpolation::of in crates/vector-topology/src/vars.rs says it is",
    );

    let merge = read("src/config/loading/merge.rs");
    let interpolate = merge
        .split("pub(super) fn interpolate(")
        .nth(1)
        .expect("ConfigNode::interpolate is still there");
    assert!(
        interpolate.contains(".values_mut()") && interpolate.contains("if let Value::String(value) = value"),
        "ConfigNode::interpolate no longer substitutes string values only; re-read it and \
         update vars::Interpolation::Strings",
    );
    assert!(
        read("src/config/loading/loader.rs").contains("if enabled {"),
        "the environment is interpolated unconditionally again",
    );
}
