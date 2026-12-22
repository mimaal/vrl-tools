/**
 * A `.vrl` file checked inside the transform that loads it, from the disk to
 * the diagnostics, against what Vector itself says.
 *
 * The fixtures are `test-corpus/remap-context/` and
 * `test-corpus/remap-context-errors/`. Each is walked the way the extension
 * walks a workspace folder — guessed, grouped, read by the wasm module —
 * then every path a `remap` writes is looked for with `candidates`, the
 * contexts are built with `context.ts`, and each program is compiled joined.
 * Nothing is handed over that the extension would have had to find.
 *
 * What it holds the result to:
 *
 * - `remap-context/` passes `vector validate` 0.58.0, and each of its files
 *   has errors on its own: in context, none may remain.
 * - `remap-context-errors/` does not, and `vector-validate.txt` beside it is
 *   what Vector 0.58.0 printed. Its line numbers are lines of the joined
 *   program; this file maps them back to a file and a line on its own,
 *   by counting, and the editor's in-context errors must be exactly those.
 * - The quick fix for an unnecessary `??` is offered only where it is right
 *   in every transform loading the file.
 *
 * With `VECTOR` set to a `vector` binary of the pinned release, both fixtures
 * are validated again live, and the recorded output is compared with what it
 * prints now.
 *
 * Run with: npm run test:context (after npm run build:wasm)
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

import {
  coalescingRemoval,
  fallibleAssignmentFixes,
  contextsOf,
  disagreement,
  inFile,
  ordered,
  safeEverywhere,
  UNHANDLED_FALLIBLE_ASSIGNMENT,
  UNNECESSARY_COALESCING,
  verdict,
} from '../editors/vscode/src/context.js';
import type { ProgramContext } from '../editors/vscode/src/context.js';
import type { VrlDiagnostic, VrlRange } from '../editors/vscode/src/checker.js';
import { declaresVectorSection, EMPTY, group, pipelinesOnly, shapeOf } from '../editors/vscode/src/grouping.js';
import type { Shape } from '../editors/vscode/src/grouping.js';
import { candidates } from '../editors/vscode/src/tablefiles.js';
import { check, checkProgram, pipeline, runProgram, topology, typesOnEntry } from './checker-harness.js';
import { ROOT } from './grammar-harness.js';

let failed = 0;

function expect(what: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a === b) {
    console.log(`ok    ${what}`);
    return;
  }
  console.error(`FAIL  ${what}\n      expected: ${b}\n      actual:   ${a}`);
  failed++;
}

const FIXTURES = ['remap-context', 'remap-context-errors'];

interface File {
  readonly name: string;
  readonly source: string;
}

/** A fixture's files, named from the repository root as a workspace folder would. */
function filesOf(fixture: string): File[] {
  const dir = path.join(ROOT, 'test-corpus', fixture);
  return readdirSync(dir)
    .sort()
    .map((entry) => ({
      name: `test-corpus/${fixture}/${entry}`,
      source: readFileSync(path.join(dir, entry), 'utf8'),
    }));
}

const read = (name: string) => readFileSync(path.join(ROOT, name), 'utf8');

/** What `locate` does, on the disk: the first candidate that is a file. */
function resolve(written: string, config: string): string | undefined {
  return candidates(written, config).find((candidate) => existsSync(path.join(ROOT, candidate)));
}

/** The guess, the grouping and the reading: the contexts the extension would find. */
function contextsIn(fixture: string): ProgramContext[] {
  const files = filesOf(fixture);
  const guessed = files.filter((file) => /\.(ya?ml|toml)$/.test(file.name) && declaresVectorSection(file.source));
  const shapeOfFile = (file: File): Shape => {
    const result = topology(file.source, file.name);
    return 'error' in result ? EMPTY : shapeOf(result.components);
  };
  return pipelinesOnly(group(guessed, fixture, shapeOfFile), shapeOfFile).flatMap((found) => {
    const read = pipeline(
      found.files.map((file) => ({ name: file.name, source: file.source, standalone: false })),
      found.title,
    );
    return contextsOf(found, read as never, (written, config) => resolve(written, read.files[config]));
  });
}

function compile(context: ProgramContext) {
  return checkProgram(
    context.parts.map((part) => read(part.file ?? '')),
    context.join,
  );
}

const isError = (d: VrlDiagnostic) => d.severity === 'error' || d.severity === 'bug';
const base = (file: string | undefined) => (file ?? '?').split('/').pop();

// ------------------------------------------------------------ remap-context

const clean = contextsIn('remap-context');
expect(
  'the transform is found, its five files resolved through ${VECTOR_CONFIG_DIR} and in order',
  clean.map((c) => [c.component, c.join, c.parts.map((p) => base(p.file))]),
  [['t', 'files', ['a.vrl', 'b.vrl', 'c.vrl', 'd.vrl', 'b.vrl']]],
);

const standalone = (file: string) =>
  check(read(`test-corpus/remap-context/${file}`)).diagnostics.filter(isError).map((d) => `E${d.code}`);
expect('a.vrl is fine on its own', standalone('a.vrl'), []);
expect('b.vrl on its own: `.kind` could be anything and `flag` is undefined', standalone('b.vrl'), ['E103', 'E701']);
expect('c.vrl on its own opens a block it never closes', standalone('c.vrl').length > 0, true);
expect('d.vrl on its own closes a block it never opened', standalone('d.vrl').length > 0, true);

const [t] = clean;
const inT = compile(t);
expect('in transform `t`, which `vector validate` accepts, nothing is an error', inT.diagnostics.filter(isError), []);
for (const file of ['a.vrl', 'b.vrl', 'c.vrl', 'd.vrl']) {
  const key = `test-corpus/remap-context/${file}`;
  const result = inFile(inT, t, key);
  expect(`${file} in context: no error, and no error elsewhere`, [
    result.here.filter((p) => isError(p.diagnostic)).length,
    result.elsewhere.length,
  ], [0, 0]);
}
expect('b.vrl is named twice: two places in the program', inFile(inT, t, 'test-corpus/remap-context/b.vrl').count, 2);

const entry = typesOnEntry([read('test-corpus/remap-context/a.vrl')], ['flag', '.kind', 'k']);
expect('on entry to b.vrl, `flag` and `.kind` are what a.vrl left, and `k` is not yet', entry, {
  known: true,
  types: ['boolean', 'string', null],
});
expect(
  'nothing is known on entry to d.vrl, since the files before it do not compile alone',
  typesOnEntry(['a.vrl', 'b.vrl', 'c.vrl'].map((f) => read(`test-corpus/remap-context/${f}`)), ['flag']).known,
  false,
);

const ran = runProgram(t.parts.map((part) => read(part.file ?? '')), 'files', '{"message":"hi"}');
expect('running runs the joined program', [ran.compiled, (ran.event as Record<string, unknown>)?.seen], [true, true]);

// ---------------------------------------------------- remap-context-errors

const errors = contextsIn('remap-context-errors');
const named = new Map(errors.map((c) => [c.component, c]));
expect(
  'four transforms, the same files in different company',
  errors.map((c) => [c.component, c.parts.map((p) => base(p.file))]),
  [
    ['alone', ['a.vrl', 'f.vrl']],
    ['broken', ['a.vrl', 'g.vrl']],
    ['typed', ['a.vrl', 'e.vrl']],
    ['untyped', ['b.vrl', 'e.vrl']],
  ],
);

/**
 * `vector validate`'s output, back on the files: `x Transform "name":`, then
 * `error[E651]: …`, then `┌─ :6:6`, a line and column of the joined program.
 * The join is counted here, independently of the module: each file's lines,
 * then the newline Vector appends after it.
 */
function vectorSays(fixture: string, output: string): string[] {
  const config = read(`test-corpus/${fixture}/config.toml`);
  const said: string[] = [];
  let transform = '';
  let code = '';
  for (const line of output.split(/\r?\n/)) {
    const named = /^x Transform "([^"]+)"/.exec(line);
    const error = /^error\[(E\d+)\]/.exec(line);
    const at = /┌─ :(\d+):(\d+)/.exec(line);
    if (named) {
      transform = named[1];
    } else if (error) {
      code = error[1];
    } else if (at && transform && code) {
      const files = filesOfTransform(config, transform);
      let line = Number(at[1]) - 1;
      for (const file of files) {
        const lines = (read(`test-corpus/${fixture}/${file}`) + '\n').split('\n').length - 1;
        if (line < lines) {
          said.push(`${transform} ${code} ${file}:${line + 1}`);
          break;
        }
        line -= lines;
      }
      code = '';
    }
  }
  return said.sort();
}

/** The files a transform of a fixture config names, by reading the TOML line. */
function filesOfTransform(config: string, transform: string): string[] {
  const block = config.split(`[transforms.${transform}]`)[1] ?? '';
  const list = /files = \[([^\]]*)\]/s.exec(block)?.[1] ?? '';
  return [...list.matchAll(/"\$\{VECTOR_CONFIG_DIR\}\/([^"]+)"/g)].map((m) => m[1]);
}

const editorSays = errors
  .flatMap((context) =>
    compile(context)
      .diagnostics.filter(isError)
      .map((d) => `${context.component} E${d.code} ${base(context.parts[d.part ?? 0].file)}:${d.range.start.line + 1}`),
  )
  .sort();
const recorded = read('test-corpus/remap-context-errors/vector-validate.txt');
expect(
  'the in-context errors are the ones `vector validate` 0.58.0 reports, file and line included',
  editorSays,
  vectorSays('remap-context-errors', recorded),
);
expect('and there are some: the fixture is not vacuous', editorSays.length, 5);

// --------------------------------------------------- which one, and agreement

const ids = (list: ProgramContext[]) => list.map((c) => c.component);
const pipelineKey = errors[0].pipeline.key;
expect('with nothing chosen, transforms come in flow order', ids(ordered(errors, undefined, undefined)), [
  'alone',
  'broken',
  'typed',
  'untyped',
]);
expect(
  'the transform remembered for the file comes first',
  ids(ordered(errors, named.get('untyped')?.id, pipelineKey))[0],
  'untyped',
);
expect(
  'a transform of the chosen pipeline before one of another pipeline',
  ids(ordered([...clean, ...errors], undefined, pipelineKey))[0],
  'alone',
);
expect(
  'a remembered transform that no longer exists is no choice',
  ids(ordered(errors, 'gone\u0000x', undefined))[0],
  'alone',
);
const eVerdicts = ['typed', 'untyped'].map((id) => {
  const context = named.get(id) as ProgramContext;
  return verdict(inFile(compile(context), context, 'test-corpus/remap-context-errors/e.vrl'), context);
});
expect(
  'e.vrl: the transforms disagree, and it is said which',
  disagreement(eVerdicts),
  'Transforms loading this file disagree about it: clean in 1 transform (`untyped`), errors in 1 transform (`typed`).',
);
expect('when they agree, nothing is said', disagreement([eVerdicts[0]]), undefined);

// ------------------------------------------------------------------- fixes

const results = (file: string) =>
  errors
    .filter((context) => context.parts.some((part) => part.file === `test-corpus/remap-context-errors/${file}`))
    .map((context) => ({ context, here: inFile(compile(context), context, `test-corpus/remap-context-errors/${file}`) }));
const coalescing = (r: ReturnType<typeof results>[number]) =>
  r.here.here.map((p) => p.diagnostic).find((d) => d.code === UNNECESSARY_COALESCING && isError(d));

const e = results('e.vrl');
const inTyped = e.find((r) => r.context.component === 'typed');
const inUntyped = e.find((r) => r.context.component === 'untyped');
const eTyped = inTyped && coalescing(inTyped);
expect('e.vrl: the `??` is unnecessary in `typed`, and needed in `untyped`', [!!eTyped, !!(inUntyped && coalescing(inUntyped))], [true, false]);
expect(
  'so removing it is not offered: it would break `untyped`',
  eTyped && safeEverywhere(eTyped, e.map((r) => r.here)),
  false,
);

const f = results('f.vrl');
const fAlone = f[0] && coalescing(f[0]);
expect('f.vrl: only `alone` loads it, and there the `??` is unnecessary', [f.length, !!fAlone], [1, true]);
expect('so removing it is offered', fAlone && safeEverywhere(fAlone, f.map((r) => r.here)), true);

const removal = fAlone && coalescingRemoval(fAlone);
const fixed = removal && remove(read('test-corpus/remap-context-errors/f.vrl'), removal);
expect('the fix deletes the `??` and its default, and nothing else', fixed?.split(/\r?\n/)[1], '.z = to_string(.kind)');
if (fixed) {
  const after = checkProgram([read('test-corpus/remap-context-errors/a.vrl'), fixed], 'files');
  expect('and with it applied, `alone` compiles', after.diagnostics.filter(isError), []);
}

function remove(text: string, range: VrlRange): string {
  return replace(text, range, '');
}

function replace(text: string, range: VrlRange, newText: string): string {
  const lines = text.split('\n');
  const offset = (p: VrlRange['start']) =>
    lines.slice(0, p.line).reduce((sum, line) => sum + line.length + 1, 0) + p.character;
  return text.slice(0, offset(range.start)) + newText + text.slice(offset(range.end));
}

// ------------------------------------------------- unhandled fallible (E103)

// The two fixes are the compiler's own text, and each one, applied, makes the
// program compile: that is the whole claim, so it is what is tested.
for (const program of ['.parsed = parse_json(.message)\n', 'x = 1\n.ts = parse_timestamp(.when, "%s")\n']) {
  const unhandled = check(program).diagnostics.find((d) => d.code === UNHANDLED_FALLIBLE_ASSIGNMENT);
  const fixes = unhandled ? fallibleAssignmentFixes(unhandled) : [];
  expect(`E103 in ${JSON.stringify(program.trim())} has two fixes`, fixes.map((f) => f.title.split(':')[0]), [
    'Abort on error',
    'Handle the error',
  ]);
  for (const fix of fixes) {
    const fixed = fix.edits.reduce((text, edit) => replace(text, edit.range, edit.newText), program);
    expect(`  "${fix.title}" compiles`, check(fixed).diagnostics.filter(isError), []);
  }
}

// ------------------------------------------------------------- live Vector

const vector = process.env.VECTOR;
if (vector) {
  for (const fixture of FIXTURES) {
    const dir = path.join(ROOT, 'test-corpus', fixture).split(path.sep).join('/');
    const run = spawnSync(vector, ['--color', 'never', 'validate', '--no-environment', '--config-dir', dir], {
      env: { ...process.env, VECTOR_CONFIG_DIR: dir, VECTOR_DANGEROUSLY_ALLOW_ENV_VAR_INTERPOLATION: 'true' },
      encoding: 'utf8',
    });
    const output = `${run.stdout}${run.stderr}`;
    if (fixture === 'remap-context') {
      expect(`${fixture}: vector validate accepts it`, run.status, 0);
    } else {
      expect(`${fixture}: vector validate reports what is recorded`, vectorSays(fixture, output), vectorSays(fixture, recorded));
    }
  }
} else {
  console.log('skip  VECTOR is not set, so the recorded `vector validate` output is not re-checked live');
}

console.log(`\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
