import type { Check, TopologyProgram, VrlDiagnostic, VrlRange } from './checker';

/**
 * A `.vrl` file as Vector sees it: inside the `remap` that loads it.
 *
 * A `remap` with `files = [...]` is one program. Vector reads the files in
 * order, appends a newline to each and compiles the result once
 * (`RemapConfig::compile_vrl_program`, `src/transforms/remap.rs`), so a
 * variable one file assigns is defined in the next and a block one file opens
 * can be closed by another. Checked on its own, such a file is a page torn out
 * of a book: on one real config, 1,394 errors that `vector validate` never
 * reports, and that hide the ones it does.
 *
 * This file answers the questions in between — which transforms load a file,
 * where each of its diagnostics belongs, whether the transforms agree, whether
 * a fix is safe in all of them — and nothing else. Which files a pipeline is,
 * reading them and compiling are done elsewhere; nothing here knows about
 * `vscode` or the wasm module, so `npm run test:context` can exercise it on
 * the corpus. Like `grouping.ts`, it is a place the extension decides
 * something the compiler cannot keep honest.
 */

/** How a `remap`'s files are put together. See `vector_topology::config::ProgramJoin`. */
export type Join = 'file' | 'files';

/** One transform loading a program from files. */
export interface ProgramContext {
  /** Unique across the workspace: the pipeline and the transform. */
  readonly id: string;
  readonly pipeline: { readonly key: string; readonly title: string };
  /** The `remap`'s name. */
  readonly component: string;
  /** The config file declaring it, as the pipeline names its files. */
  readonly config: string;
  readonly join: Join;
  /**
   * The files in the order the transform names them, a file named twice
   * included twice. `file` is the workspace file a path written for Vector's
   * machine was found to be, as the caller keys files; `undefined` when it is
   * not in the workspace.
   */
  readonly parts: readonly ContextPart[];
}

export interface ContextPart {
  /** As the config writes it. */
  readonly written: string;
  readonly file: string | undefined;
}

/**
 * Every `remap` of a pipeline that loads its program from files.
 *
 * `topology` is the pipeline as the wasm module read it, whose `programs`
 * lists each transform's files consecutively and in order; `resolve` finds
 * the workspace file a written path means, given the config that writes it.
 * A transform naming both `file` and `files`, which Vector refuses, has no
 * way to be joined and is left out.
 */
export function contextsOf(
  pipeline: { readonly key: string; readonly title: string },
  topology: { readonly programs: readonly TopologyProgram[]; readonly files: readonly string[] },
  resolve: (written: string, config: number) => string | undefined,
): ProgramContext[] {
  const contexts: ProgramContext[] = [];
  let current: { component: string; config: number; join: Join | null; parts: ContextPart[] } | undefined;

  const close = () => {
    if (current?.join) {
      contexts.push({
        id: `${pipeline.key}\u0000${current.component}`,
        pipeline: { key: pipeline.key, title: pipeline.title },
        component: current.component,
        config: topology.files[current.config] ?? '',
        join: current.join,
        parts: current.parts,
      });
    }
  };

  for (const program of topology.programs) {
    if (current?.component !== program.component) {
      close();
      current = { component: program.component, config: program.file, join: program.join ?? null, parts: [] };
    }
    current.parts.push({ written: program.path, file: resolve(program.path, program.file) });
  }
  close();
  return contexts;
}

/** Where `file` is in a context's program: one index per time it is named. */
export function occurrences(context: ProgramContext, file: string): number[] {
  return context.parts.flatMap((part, index) => (part.file === file ? [index] : []));
}

/** Whether every file of the program was found, so the program can be built. */
export function complete(context: ProgramContext): boolean {
  return context.parts.every((part) => part.file !== undefined);
}

/**
 * The contexts `file` is checked in, the one to show first.
 *
 * First is the remembered choice when it still exists; then a transform of
 * the pipeline chosen with *Choose pipeline*; then the first there is.
 */
export function ordered(
  contexts: readonly ProgramContext[],
  remembered: string | undefined,
  pipeline: string | undefined,
): ProgramContext[] {
  const rank = (context: ProgramContext) =>
    context.id === remembered ? 0 : context.pipeline.key === pipeline ? 1 : 2;
  return [...contexts].sort((a, b) => rank(a) - rank(b));
}

/** A diagnostic of one file, with which of its occurrences raised it. */
export interface Placed {
  readonly diagnostic: VrlDiagnostic;
  /** Indexes into `occurrences(context, file)` of those that raised it. */
  readonly at: readonly number[];
}

/** What one check of a context says about one of its files. */
export interface InFile {
  /** The diagnostics in the file, once each however often it is named. */
  readonly here: readonly Placed[];
  /** The errors that are in the transform's other files. */
  readonly elsewhere: readonly { readonly part: number; readonly diagnostic: VrlDiagnostic }[];
  /** How many times the transform names the file. */
  readonly count: number;
}

/**
 * Splits a context's diagnostics into the file's own and the rest.
 *
 * A file named twice is two places in the program, and both are checked: a
 * diagnostic raised at both is shown once, one raised at only one says which
 * (`at`). A diagnostic with no part — a single source — is the file's.
 */
export function inFile(check: Pick<Check, 'diagnostics'>, context: ProgramContext, file: string): InFile {
  const mine = occurrences(context, file);
  const here = new Map<string, { diagnostic: VrlDiagnostic; at: number[] }>();
  const elsewhere: { part: number; diagnostic: VrlDiagnostic }[] = [];

  for (const diagnostic of check.diagnostics) {
    const part = diagnostic.part ?? mine[0] ?? 0;
    const occurrence = mine.indexOf(part);
    if (occurrence < 0) {
      if (diagnostic.severity === 'error' || diagnostic.severity === 'bug') {
        elsewhere.push({ part, diagnostic });
      }
      continue;
    }
    const key = sameKey(diagnostic);
    const known = here.get(key);
    if (known) {
      known.at.push(occurrence);
    } else {
      here.set(key, { diagnostic, at: [occurrence] });
    }
  }

  return { here: [...here.values()], elsewhere, count: Math.max(mine.length, 1) };
}

/** Two diagnostics are one when they say the same thing at the same place. */
function sameKey(diagnostic: VrlDiagnostic): string {
  const { start, end } = diagnostic.range;
  return `${diagnostic.severity}|${diagnostic.code}|${start.line}:${start.character}-${end.line}:${end.character}|${diagnostic.message}`;
}

function isError(diagnostic: VrlDiagnostic): boolean {
  return diagnostic.severity === 'error' || diagnostic.severity === 'bug';
}

/** How many errors one context finds in the file. */
export interface Verdict {
  readonly context: ProgramContext;
  readonly errors: number;
}

export function verdict(result: InFile, context: ProgramContext): Verdict {
  return { context, errors: result.here.filter((placed) => isError(placed.diagnostic)).length };
}

/**
 * What to say when the transforms loading a file disagree about it, or
 * `undefined` when they agree: "clean in 22 transforms, errors in `y`".
 */
export function disagreement(verdicts: readonly Verdict[]): string | undefined {
  const clean = verdicts.filter((v) => v.errors === 0);
  const failing = verdicts.filter((v) => v.errors > 0);
  if (clean.length === 0 || failing.length === 0) {
    return undefined;
  }
  return `Transforms loading this file disagree about it: clean in ${counted(clean)}, errors in ${counted(failing)}.`;
}

function counted(verdicts: readonly Verdict[]): string {
  const names = verdicts.map((v) => `\`${v.context.component}\``);
  const shown = names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
  return `${verdicts.length} transform${verdicts.length === 1 ? '' : 's'} (${shown})`;
}

/** `unnecessary error coalescing operation`. */
export const UNNECESSARY_COALESCING = 651;

/**
 * What removing an unnecessary `??` deletes: from the end of the expression
 * that cannot fail to the end of the default nobody reaches.
 *
 * Read off the compiler's own labels, not the text. It puts the primary label
 * on the expression ("this expression can't fail") and another on the
 * default ("this expression never resolves"), which ends furthest along.
 */
export function coalescingRemoval(diagnostic: VrlDiagnostic): VrlRange | undefined {
  if (diagnostic.code !== UNNECESSARY_COALESCING || !isError(diagnostic)) {
    return undefined;
  }
  const primary = diagnostic.labels.find((label) => label.primary);
  if (!primary) {
    return undefined;
  }
  const sameFile = diagnostic.labels.filter((label) => (label.part ?? null) === (primary.part ?? null));
  const last = sameFile.reduce((furthest, label) =>
    before(furthest.range.end, label.range.end) ? label : furthest,
  );
  if (last === primary) {
    return undefined;
  }
  return { start: primary.range.end, end: last.range.end };
}

/** `unhandled fallible assignment`. */
export const UNHANDLED_FALLIBLE_ASSIGNMENT = 103;

/** One change a quick fix makes. */
export interface TextEdit {
  readonly range: VrlRange;
  readonly newText: string;
}

/** A quick fix, before anything decides whether it is safe to offer. */
export interface ProposedFix {
  readonly title: string;
  readonly edits: readonly TextEdit[];
  readonly preferred: boolean;
}

/**
 * The fixes the compiler itself spells out for `unhandled fallible
 * assignment`, and nothing it does not.
 *
 * Its labels carry the corrected text: "update the expression to be
 * infallible by adding a `!`: `parse_json!(.message)`" on the expression, and
 * `.x, err = parse_json(.message)` on the whole assignment (`labels` in
 * `src/compiler/expression/assignment.rs`). Each fix replaces the label's
 * range with that text. Neither is preferred: asserting turns a handled error
 * into an aborted event, and which of the two is right is the author's call —
 * the reason completion does not insert the `!` either. A default with `??`
 * is not offered, because the compiler does not say what the default should
 * be and nothing here can.
 */
export function fallibleAssignmentFixes(diagnostic: VrlDiagnostic): ProposedFix[] {
  if (diagnostic.code !== UNHANDLED_FALLIBLE_ASSIGNMENT || !isError(diagnostic)) {
    return [];
  }
  const part = diagnostic.part ?? null;
  const here = diagnostic.labels.filter((label) => (label.part ?? null) === part);
  const fixes: ProposedFix[] = [];

  const ASSERT = 'update the expression to be infallible by adding a `!`: `';
  const assert = here.find((label) => label.message.startsWith(ASSERT) && label.message.endsWith('`'));
  if (assert) {
    const fixed = assert.message.slice(ASSERT.length, -1);
    fixes.push({
      title: `Abort on error: \`${fixed}\``,
      edits: [{ range: assert.range, newText: fixed }],
      preferred: false,
    });
  }

  const intro = here.findIndex((label) => label.message === 'or change this to an infallible assignment:');
  const handled = intro >= 0 ? here[intro + 1] : undefined;
  // The label sits on the assignment's `target =` alone; the text it offers
  // is the whole statement, so it replaces through the end of the expression,
  // which the primary label covers.
  const expression = here.find((label) => label.primary);
  if (handled && expression && sameRange(handled.range, here[intro].range) && handled.message.includes(', err = ')) {
    const end = before(handled.range.end, expression.range.end) ? expression.range.end : handled.range.end;
    fixes.push({
      title: `Handle the error: \`${handled.message}\``,
      edits: [{ range: { start: handled.range.start, end }, newText: handled.message }],
      preferred: false,
    });
  }
  return fixes;
}

function sameRange(a: VrlRange, b: VrlRange): boolean {
  return (
    a.start.line === b.start.line &&
    a.start.character === b.start.character &&
    a.end.line === b.end.line &&
    a.end.character === b.end.character
  );
}

function before(a: VrlRange['start'], b: VrlRange['start']): boolean {
  return a.line < b.line || (a.line === b.line && a.character < b.character);
}

/**
 * Whether a fix to `diagnostic` is right everywhere the file runs.
 *
 * A fix computed from types is a claim about the program around the file,
 * and the file is in as many programs as there are places it is loaded.
 * Removing a `??` the chosen transform does not need breaks a transform where
 * the expression can still fail, so the fix is offered only when every place
 * — every transform, every occurrence in each — reports the same diagnostic
 * at the same range. `everywhere` holds, per context, what `inFile` found.
 */
export function safeEverywhere(diagnostic: VrlDiagnostic, everywhere: readonly InFile[]): boolean {
  const key = sameKey(diagnostic);
  return everywhere.every((result) => {
    const found = result.here.find((placed) => sameKey(placed.diagnostic) === key);
    return found !== undefined && found.at.length === result.count;
  });
}
