/**
 * Generates crates/vrl-check-core/src/introduced.json: which Vector release
 * first had each VRL function, for `vrl-tools.targetVectorVersion`.
 *
 * Nothing in it is read from documentation or source text. For every Vector
 * release that pins a `vrl` crate (see the map in CLAUDE.md), a throwaway
 * cargo project depends on that release's `vector-vrl-functions` and
 * `enrichment` at its git tag and on the exact `vrl` its Cargo.lock names, and
 * prints the identifiers of `vrl::stdlib::all()`, `vector_vrl_functions::all()`
 * and `enrichment::vrl_functions()` — the values the compiler resolves calls
 * against in that release. Their union is that release's set.
 *
 * Slow (a full build of each release's dependency tree, ~2 minutes each), so
 * it is not part of `npm run build`; the result is committed. A test in
 * vrl-check-core fails when the pinned release's set in the file is not what
 * the module compiles against, which is what forgetting to run this after
 * moving the pin looks like.
 *
 *   npm run gen:introduced
 */

import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUTPUT = path.join(ROOT, 'crates/vrl-check-core/src/introduced.json');

/**
 * Vector release -> the `vrl` crate its Cargo.lock pins, oldest first. Each
 * pair was read from Vector's Cargo.lock at the tag. 0.57.0 takes `vrl` from
 * git and has no crate version, so it is not built; it is given the set of
 * the release before it — between vrl 0.33.1 and 0.35.0 no function was added
 * or removed, so 0.56 and 0.58 bound it exactly.
 */
const PAIRS: readonly (readonly [string, string])[] = [
  ['0.52.0', '0.29.0'],
  ['0.53.0', '0.30.0'],
  ['0.54.0', '0.31.0'],
  ['0.55.0', '0.32.0'],
  ['0.56.0', '0.33.1'],
  ['0.58.0', '0.35.0'],
  ['0.59.0', '0.36.0'],
  ['0.60.0', '0.37.0'],
  ['0.61.0', '0.38.0'],
  ['0.62.0', '0.39.0'],
  ['0.63.0', '0.40.0'],
  ['0.64.0', '0.41.0'],
];
const UNBUILT: readonly (readonly [string, string])[] = [['0.57.0', '0.56.0']];

const VECTOR = 'https://github.com/vectordotdev/vector';

const MAIN = `
use std::collections::BTreeSet;

fn main() {
    let names: BTreeSet<&'static str> = vrl::stdlib::all()
        .iter()
        .chain(vector_vrl_functions::all().iter())
        .chain(enrichment::vrl_functions().iter())
        .map(|function| function.identifier())
        .collect();
    for name in names {
        println!("{name}");
    }
}
`;

function manifest(release: string, vrl: string): string {
  return `[package]
name = "introduced-${release.replaceAll('.', '-')}"
version = "0.0.0"
edition = "2021"
publish = false

# Not part of any workspace: this is built on its own, per release.
[workspace]

[dependencies]
vrl = { version = "=${vrl}", default-features = false, features = ["compiler", "value", "stdlib"] }
vector-vrl-functions = { git = "${VECTOR}", tag = "v${release}", default-features = false }
enrichment = { git = "${VECTOR}", tag = "v${release}" }
`;
}

function cargo(): string {
  const exe = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
  return path.join(process.env.CARGO_HOME ?? path.join(homedir(), '.cargo'), 'bin', exe);
}

async function targetDirectory(): Promise<string> {
  const { stdout } = await run(cargo(), ['metadata', '--format-version', '1', '--no-deps'], {
    cwd: ROOT,
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(stdout).target_directory as string;
}

async function functionsOf(release: string, vrl: string, base: string): Promise<string[]> {
  const project = path.join(base, release);
  // Each release's list is kept as soon as it is known, so a run that is
  // interrupted (they are long) resumes instead of starting over. The list is
  // a function of the release alone; delete the folder to rebuild it.
  const done = path.join(project, `functions-vrl-${vrl}.txt`);
  const kept = await readFile(done, 'utf8').catch(() => undefined);
  if (kept) {
    const names = kept.split(/\r?\n/).filter(Boolean);
    console.log(`  Vector ${release} (vrl ${vrl}) ... ${names.length} functions (kept)`);
    return names;
  }
  await mkdir(path.join(project, 'src'), { recursive: true });
  await writeFile(path.join(project, 'Cargo.toml'), manifest(release, vrl));
  await writeFile(path.join(project, 'src', 'main.rs'), MAIN);

  process.stdout.write(`  Vector ${release} (vrl ${vrl}) ... `);
  const { stdout } = await run(cargo(), ['run', '--quiet'], {
    cwd: project,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, CARGO_TARGET_DIR: path.join(base, 'target') },
  });
  const names = stdout.split(/\r?\n/).filter(Boolean);
  if (names.length < 150 || !names.includes('parse_json')) {
    throw new Error(`Vector ${release}: ${names.length} functions, which is not a real set`);
  }
  console.log(`${names.length} functions`);
  await writeFile(done, names.join('\n') + '\n');
  return names;
}

interface Introduced {
  readonly note: string;
  readonly releases: Record<string, string>;
  /** Function -> the first release in `releases` that has it. */
  readonly since: Record<string, string>;
  /** Function -> the first release that no longer has it, when one does not. */
  readonly removed: Record<string, string>;
}

async function main(): Promise<void> {
  const base = path.join(await targetDirectory(), 'introduced');
  const sets = new Map<string, Set<string>>();
  for (const [release, vrl] of PAIRS) {
    sets.set(release, new Set(await functionsOf(release, vrl, base)));
  }
  for (const [release, like] of UNBUILT) {
    sets.set(release, sets.get(like)!);
  }

  const releases = [...PAIRS, ...UNBUILT.map(([release]) => [release, 'git'] as const)].sort(
    ([a], [b]) => compare(a, b),
  );
  const since: Record<string, string> = {};
  const removed: Record<string, string> = {};
  let previous = new Set<string>();
  for (const [release] of releases) {
    const current = sets.get(release)!;
    for (const name of [...current].sort()) {
      since[name] ??= release;
    }
    for (const name of previous) {
      if (!current.has(name)) removed[name] ??= release;
    }
    previous = current;
  }

  const file: Introduced = {
    note: 'Generated by `npm run gen:introduced`. Do not edit.',
    releases: Object.fromEntries(releases),
    since: Object.fromEntries(Object.entries(since).sort(([a], [b]) => a.localeCompare(b))),
    removed: Object.fromEntries(Object.entries(removed).sort(([a], [b]) => a.localeCompare(b))),
  };
  const text = JSON.stringify(file, null, 2) + '\n';
  const before = await readFile(OUTPUT, 'utf8').catch(() => '');
  await writeFile(OUTPUT, text);

  const added = Object.entries(since).filter(([, release]) => release !== releases[0][0]);
  console.log(`Wrote ${path.relative(ROOT, OUTPUT)}${before === text ? ' (unchanged)' : ''}`);
  console.log(`  added after ${releases[0][0]}: ${added.map(([n, r]) => `${n} (${r})`).join(', ')}`);
  console.log(`  removed: ${Object.entries(removed).map(([n, r]) => `${n} (${r})`).join(', ') || 'none'}`);
}

function compare(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
