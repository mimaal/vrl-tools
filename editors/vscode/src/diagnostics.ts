import { createHash } from 'node:crypto';

import * as vscode from 'vscode';

import type { Check, VrlDiagnostic, VrlRange } from './checker';
import { VrlChecker } from './checker';
import {
  coalescingRemoval,
  fallibleAssignmentFixes,
  complete,
  disagreement,
  inFile,
  occurrences,
  safeEverywhere,
  verdict,
} from './context';
import type { InFile, ProgramContext, ProposedFix } from './context';
import { CHOOSE_TRANSFORM_COMMAND, fileKey } from './contexts';
import type { ProgramContexts } from './contexts';
import { isSample, programFor, SampleStore } from './sample';
import type { StatusBar } from './status';
import { affectsTarget } from './pipeline';
import type { EnrichmentTables } from './tables';

/** How long to wait after a keystroke before recompiling. */
const DEBOUNCE_MS = 300;

/** The setting that turns sample-typed diagnostics off. */
const USE_SAMPLE = 'useSampleEventForDiagnostics';

/**
 * How long typing has to stop before the other transforms loading a file are
 * compiled. The chosen one is compiled at once; a file shared by 22
 * transforms of 15 files each takes about half a second for all of them, which
 * is fine once and not on every keystroke.
 */
const OTHERS_MS = 1500;

/** How many compiled answers are kept, by transform and contents. */
const CACHE_LIMIT = 500;

/** A fix the runner worked out for a diagnostic, and whether it is safe to offer. */
export interface Fix {
  /** Where the diagnostic is, to match it against the one VS Code hands back. */
  readonly range: vscode.Range;
  readonly title: string;
  readonly edits: readonly { readonly range: vscode.Range; readonly newText: string }[];
  readonly preferred: boolean;
  /** Why it is not offered, when it is not. */
  readonly withheld?: string;
}

/** Where and how a file was last checked, for the status bar, the code lens and run. */
export type Checked =
  | { readonly kind: 'alone' }
  | { readonly kind: 'unusable'; readonly contexts: readonly ProgramContext[] }
  | {
      readonly kind: 'context';
      readonly context: ProgramContext;
      /** Every transform loading the file, the one checked in first. */
      readonly contexts: readonly ProgramContext[];
    };

/**
 * Keeps the diagnostic collection in step with every open VRL document.
 *
 * A file that a `remap` loads with `files = [...]` is checked as Vector checks
 * it: inside the program the transform builds, with the files before it
 * defining its variables and settling its types. Each diagnostic is put back
 * on the file and line it is in. The transform chosen for the file — see
 * `ProgramContexts` — gives the squiggles; every other transform loading it
 * is compiled too, so that a file clean in one and broken in another says so,
 * and so that a fix is offered only when it is right in all of them. A file
 * no transform loads is checked on its own, as it always was.
 *
 * VRL compiles in well under a millisecond per file, and a transform's
 * answer is kept by the contents of its files, so typing in one file
 * recompiles only the programs it is part of.
 */
export class DiagnosticRunner implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection('vrl');
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly generations = new Map<string, number>();
  private readonly disposables: vscode.Disposable[] = [];
  /** Last sample problem reported per document, so it is logged once. */
  private readonly reportedSampleErrors = new Map<string, string>();
  private readonly cache = new Map<string, Check>();
  private readonly fixes = new Map<string, Fix[]>();
  private readonly checked = new Map<string, Checked>();
  private readonly checkedEmitter = new vscode.EventEmitter<vscode.Uri>();

  /** Fired when a document has been checked, with where. */
  readonly onDidCheck = this.checkedEmitter.event;

  constructor(
    private readonly checker: VrlChecker,
    private readonly samples: SampleStore,
    private readonly tables: EnrichmentTables,
    private readonly contexts: ProgramContexts,
    private readonly status: StatusBar,
    private readonly output: vscode.OutputChannel,
  ) {
    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument((document) => this.schedule(document, 0)),
      vscode.workspace.onDidChangeTextDocument((event) => this.schedule(event.document, DEBOUNCE_MS)),
      vscode.workspace.onDidCloseTextDocument((document) => this.forget(document)),
      // Turning the setting on or off changes what every open file is checked
      // against, so every open file has to be checked again.
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`vrl-tools.${USE_SAMPLE}`) || affectsTarget(event)) {
          this.recheckAll();
        }
      }),
      contexts.onDidChange(() => this.recheckAll()),
      this.checkedEmitter,
    );

    this.recheckAll();
  }

  /** Re-checks the program a sample belongs to, and every file it is joined with. */
  recheck(program: vscode.Uri): void {
    for (const document of vscode.workspace.textDocuments) {
      if (sameKey(document.uri, program) || this.contexts.related(document.uri, program)) {
        this.schedule(document, 0, false);
      }
    }
  }

  /** Re-checks every open program, when what they are checked against moved. */
  recheckAll(): void {
    for (const document of vscode.workspace.textDocuments) {
      this.schedule(document, 0, false);
    }
  }

  /** The fixes worked out for `uri` in its last check. */
  fixesFor(uri: vscode.Uri): readonly Fix[] {
    return this.fixes.get(uri.toString()) ?? [];
  }

  /** Where `uri` was last checked. */
  checkedIn(uri: vscode.Uri): Checked | undefined {
    return this.checked.get(uri.toString());
  }

  /**
   * The context `uri` is checked in, with its files' contents and where the
   * file is in it, for hover, completion and run.
   */
  async program(
    uri: vscode.Uri,
  ): Promise<InContext | undefined> {
    await this.contexts.ready;
    const context = this.contexts.of(uri).find(complete);
    const texts = context && (await this.contexts.texts(context));
    const first = context?.parts[0]?.file;
    const firstUri = first === undefined ? undefined : this.contexts.uriOf(first);
    if (!context || !texts || !firstUri) {
      return undefined;
    }
    return {
      context,
      texts,
      at: occurrences(context, fileKey(uri)),
      first: firstUri,
      sample: this.sampleOf(context),
      tables: this.tables.names(),
    };
  }

  private schedule(document: vscode.TextDocument, delay: number, dependents = true): void {
    // A sample being edited changes the answer for the program beside it.
    if (isSample(document.uri)) {
      this.recheck(programFor(document.uri));
      return;
    }

    if (document.languageId !== 'vrl') {
      return;
    }

    this.queue(document, delay);

    // A file earlier in a transform defines what the files after it see, so
    // editing it changes their answer too, saved or not.
    if (dependents) {
      for (const other of vscode.workspace.textDocuments) {
        if (other !== document && other.languageId === 'vrl' && this.contexts.related(other.uri, document.uri)) {
          this.queue(other, delay);
        }
      }
    }
  }

  private queue(document: vscode.TextDocument, delay: number, everywhere = false): void {
    const key = document.uri.toString();
    const slot = everywhere ? `${key}#everywhere` : key;
    clearTimeout(this.pending.get(slot));
    if (!everywhere) {
      // A new keystroke makes the wider check pending again.
      clearTimeout(this.pending.get(`${key}#everywhere`));
      this.pending.delete(`${key}#everywhere`);
    }
    this.pending.set(
      slot,
      setTimeout(() => {
        this.pending.delete(slot);
        void this.run(document, everywhere);
      }, delay),
    );
  }

  /**
   * Checks `document` in the transform it is checked in and, once typing has
   * stopped (`everywhere`), in every other transform loading it as well:
   * that is what says whether they disagree and whether a fix is safe.
   */
  private async run(document: vscode.TextDocument, everywhere = false): Promise<void> {
    if (document.isClosed) {
      return;
    }
    const key = document.uri.toString();
    const generation = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, generation);

    let outcome: Outcome;
    try {
      outcome = await this.inContexts(document, everywhere);
    } catch (error) {
      // A panic inside the wasm module would otherwise leave stale squiggles on
      // screen with no explanation.
      this.output.appendLine(`Checking ${document.uri.fsPath} failed: ${String(error)}`);
      this.collection.delete(document.uri);
      return;
    }
    if (document.isClosed || this.generations.get(key) !== generation) {
      return;
    }

    // A sample that cannot be read is not a small problem: the file is being
    // checked against an unknown event while its author believes otherwise.
    // It goes to the status bar, and to the output channel once per change.
    //
    // Two things can make it unusable and they meet here: the compiler
    // rejecting its contents, and this side declining to read it at all.
    const { sample, result } = outcome;
    const sampleError = sample?.unusable ?? result.sampleError;

    if (sampleError && sampleError !== this.reportedSampleErrors.get(key)) {
      this.reportedSampleErrors.set(key, sampleError);
      this.output.appendLine(`${document.uri.fsPath}: the sample event was ignored — ${sampleError}`);
    } else if (!sampleError) {
      this.reportedSampleErrors.delete(key);
    }

    this.status.report(document.uri, {
      typedWithSample: result.typedWithSample,
      sampleError,
      sampleName: sample ? sample.uri.path.split('/').pop() : undefined,
    });

    this.collection.set(document.uri, outcome.diagnostics);
    this.fixes.set(key, outcome.fixes);
    this.checked.set(key, outcome.checked);
    this.status.reportContext(document.uri, outcome.checked);
    this.checkedEmitter.fire(document.uri);

    if (outcome.others) {
      this.queue(document, OTHERS_MS, true);
    }
  }

  /** Checks `document` in its transform, every transform loading it, or on its own. */
  private async inContexts(document: vscode.TextDocument, everywhere: boolean): Promise<Outcome> {
    await this.contexts.ready;
    const uri = document.uri;
    const all = this.contexts.of(uri);
    const loading = all.filter(complete);
    const usable = everywhere ? loading : loading.slice(0, 1);
    const others = !everywhere && loading.length > 1;
    const tables = this.tables.names();

    if (usable.length === 0) {
      const sample = this.sampleEnabled() ? this.samples.read(uri) : undefined;
      const result = this.checker.check(document.getText(), sample?.json, tables);
      const standalone = inFile(result, ALONE, ALONE_FILE);
      const diagnostics = result.diagnostics.map((d) => toVsCode(d, uri, () => uri));
      if (all.length > 0) {
        diagnostics.push(notice(unusableMessage(all)));
      }
      return {
        result,
        sample,
        diagnostics,
        fixes: fixesOf(standalone, [standalone]),
        checked: all.length > 0 ? { kind: 'unusable', contexts: all } : { kind: 'alone' },
      };
    }

    const file = fileKey(uri);
    const results: { context: ProgramContext; check: Check; here: InFile }[] = [];
    for (const context of usable) {
      const texts = await this.contexts.texts(context);
      if (!texts) {
        continue;
      }
      const check = this.compile(context, texts, tables);
      results.push({ context, check, here: inFile(check, context, file) });
      // Each compile is a few milliseconds; between them the extension host
      // gets to do anything else it has waiting.
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (results.length === 0) {
      throw new Error('none of the transforms loading it could be read');
    }

    const [chosen] = results;
    const where = (part: number | undefined) => {
      const named = part === undefined ? undefined : chosen.context.parts[part]?.file;
      return (named !== undefined && this.contexts.uriOf(named)) || uri;
    };
    // Until every transform has been asked, no fix is known to be safe.
    const fixes = others ? [] : fixesOf(chosen.here, results.map((r) => r.here), results.map((r) => r.context));
    const count = chosen.here.count;
    const diagnostics = chosen.here.here.map(({ diagnostic, at }) => {
      const shown = toVsCode(diagnostic, uri, where);
      if (at.length < count) {
        shown.message += ` (only where \`${chosen.context.component}\` loads this file ${ordinals(at, count)})`;
      }
      const withheld = fixes.find((fix) => fix.range.isEqual(shown.range) && fix.withheld)?.withheld;
      if (withheld) {
        shown.relatedInformation = [
          ...(shown.relatedInformation ?? []),
          new vscode.DiagnosticRelatedInformation(new vscode.Location(uri, shown.range), withheld),
        ];
      }
      return shown;
    });

    if (chosen.here.elsewhere.length > 0) {
      diagnostics.push(elsewhereNotice(chosen.context, chosen.here.elsewhere, where));
    }
    const verdicts = results.map((r) => verdict(r.here, r.context));
    const disagree = disagreement(verdicts);
    if (disagree) {
      diagnostics.push(notice(disagree));
    }

    return {
      result: chosen.check,
      sample: this.sampleOf(chosen.context),
      diagnostics,
      fixes,
      checked: { kind: 'context', context: chosen.context, contexts: all },
      others,
    };
  }

  /** The sample that types a context: the one beside its first file, the transform's input. */
  private sampleOf(context: ProgramContext): ReturnType<SampleStore['read']> {
    const first = context.parts[0]?.file;
    const uri = first === undefined ? undefined : this.contexts.uriOf(first);
    return uri && this.sampleEnabled() ? this.samples.read(uri) : undefined;
  }

  /** Compiles a context, or hands back the answer for the same contents. */
  private compile(context: ProgramContext, texts: readonly string[], tables: readonly string[]): Check {
    const sample = this.sampleOf(context)?.json;
    const hash = createHash('sha1');
    for (const part of [context.id, context.join, sample ?? '', ...tables, ...texts]) {
      hash.update(part).update('\u0000');
    }
    const key = hash.digest('hex');
    const known = this.cache.get(key);
    if (known) {
      return known;
    }
    const check = this.checker.checkProgram(texts, context.join, sample, tables);
    if (this.cache.size >= CACHE_LIMIT) {
      this.cache.clear();
    }
    this.cache.set(key, check);
    return check;
  }

  /**
   * Sample-typed diagnostics can be turned off. They are strictly more
   * informed, but they are also a claim about production data, and someone
   * whose sample has drifted from reality would rather have the pessimistic
   * answer than a confident wrong one.
   */
  private sampleEnabled(): boolean {
    return vscode.workspace.getConfiguration('vrl-tools').get<boolean>(USE_SAMPLE, true);
  }

  private forget(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    for (const slot of [key, `${key}#everywhere`]) {
      clearTimeout(this.pending.get(slot));
      this.pending.delete(slot);
    }
    this.reportedSampleErrors.delete(key);
    this.fixes.delete(key);
    this.checked.delete(key);
    this.status.forget(document.uri);
    this.collection.delete(document.uri);
  }

  dispose(): void {
    for (const timeout of this.pending.values()) {
      clearTimeout(timeout);
    }
    this.pending.clear();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.collection.dispose();
  }
}

/** A file as part of the program of the transform it is checked in. */
export interface InContext {
  readonly context: ProgramContext;
  /** The contents of the transform's files, in order. */
  readonly texts: readonly string[];
  /** Where the file is among them: one index per time it is named. */
  readonly at: readonly number[];
  /** The transform's first file, whose sample is the transform's input. */
  readonly first: vscode.Uri;
  readonly sample: ReturnType<SampleStore['read']>;
  readonly tables: readonly string[];
}

interface Outcome {
  readonly result: Check;
  readonly sample: ReturnType<SampleStore['read']>;
  readonly diagnostics: vscode.Diagnostic[];
  readonly fixes: Fix[];
  readonly checked: Checked;
  /** Whether other transforms load the file and are still to be asked. */
  readonly others?: boolean;
}

/** A file checked on its own is a program of one part. */
const ALONE_FILE = '';
const ALONE: ProgramContext = {
  id: '',
  pipeline: { key: '', title: '' },
  component: '',
  config: '',
  join: 'file',
  parts: [{ written: '', file: ALONE_FILE }],
};

function sameKey(a: vscode.Uri, b: vscode.Uri): boolean {
  return fileKey(a) === fileKey(b);
}

/**
 * The fixes for a file's diagnostics, each offered only when every place
 * the file runs agrees with it. See `safeEverywhere`.
 */
function fixesOf(chosen: InFile, everywhere: readonly InFile[], contexts: readonly ProgramContext[] = []): Fix[] {
  const fixes: Fix[] = [];
  for (const { diagnostic } of chosen.here) {
    const removal = coalescingRemoval(diagnostic);
    const proposed: ProposedFix[] = removal
      ? [
          {
            title: 'Remove the unnecessary `??` and its default',
            edits: [{ range: removal, newText: '' }],
            preferred: true,
          },
        ]
      : fallibleAssignmentFixes(diagnostic);
    if (proposed.length === 0) {
      continue;
    }
    // Both kinds are claims about types, and the file's types are whatever
    // each transform loading it makes them: a `!` where another transform
    // can prove the call infallible is an error there.
    const safe = safeEverywhere(diagnostic, everywhere);
    const breaks = contexts
      .filter((_, index) => !safeEverywhere(diagnostic, [everywhere[index]]))
      .map((context) => `\`${context.component}\``);
    const loads = `which also load${breaks.length === 1 ? 's' : ''} this file`;
    const withheld = safe
      ? undefined
      : removal
        ? `No quick fix: in ${breaks.join(', ')}, ${loads}, the \`??\` is still needed.`
        : `No quick fix: in ${breaks.join(', ')}, ${loads}, this assignment cannot fail.`;
    for (const fix of proposed) {
      fixes.push({
        range: toRange(diagnostic.range),
        title: fix.title,
        edits: fix.edits.map((edit) => ({ range: toRange(edit.range), newText: edit.newText })),
        preferred: fix.preferred,
        withheld,
      });
    }
  }
  return fixes;
}

function ordinals(at: readonly number[], count: number): string {
  const nth = (n: number) => ['first', 'second', 'third'][n] ?? `${n + 1}th`;
  return `the ${at.map(nth).join(' and ')} of ${count} times`;
}

function unusableMessage(contexts: readonly ProgramContext[]): string {
  const missing = new Set(
    contexts.flatMap((context) => context.parts.filter((part) => part.file === undefined).map((part) => part.written)),
  );
  return (
    `Checked on its own: ${contexts.map((c) => `\`${c.component}\``).join(', ')} load${contexts.length === 1 ? 's' : ''} this file, ` +
    `but ${[...missing].join(', ')} ${missing.size === 1 ? 'is' : 'are'} not in the workspace.`
  );
}

/** One line at the top of the file: something about it rather than in it. */
function notice(message: string): vscode.Diagnostic {
  const diagnostic = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 0), message, vscode.DiagnosticSeverity.Information);
  diagnostic.source = 'vrl';
  return diagnostic;
}

/** "2 errors in other files of transform `t`", each one a click away. */
function elsewhereNotice(
  context: ProgramContext,
  elsewhere: InFile['elsewhere'],
  where: (part: number | undefined) => vscode.Uri,
): vscode.Diagnostic {
  const files = new Set(elsewhere.map((e) => context.parts[e.part]?.written.split('/').pop()));
  const diagnostic = notice(
    `${elsewhere.length} error${elsewhere.length === 1 ? '' : 's'} in other files of transform \`${context.component}\` (${[...files].join(', ')}).`,
  );
  diagnostic.relatedInformation = elsewhere.map(
    ({ part, diagnostic: other }) =>
      new vscode.DiagnosticRelatedInformation(
        new vscode.Location(where(part), toRange(other.range)),
        `E${other.code}: ${other.message}`,
      ),
  );
  return diagnostic;
}

function toVsCode(
  diagnostic: VrlDiagnostic,
  uri: vscode.Uri,
  where: (part: number | undefined) => vscode.Uri,
): vscode.Diagnostic {
  const range = toRange(diagnostic.range);
  const result = new vscode.Diagnostic(range, diagnostic.message, toSeverity(diagnostic.severity));

  result.source = 'vrl';
  result.code = diagnostic.documentationUrl
    ? { value: `E${diagnostic.code}`, target: vscode.Uri.parse(diagnostic.documentationUrl) }
    : `E${diagnostic.code}`;

  // The compiler's context labels and notes carry most of the explanation.
  // Keeping them as related information leaves the message itself short enough
  // to read in the hover, and gives the labels a clickable position — in the
  // file they are in, which in a joined program can be another one.
  const related: vscode.DiagnosticRelatedInformation[] = [];

  for (const label of diagnostic.labels) {
    if (label.primary && label.message === diagnostic.message) {
      continue;
    }
    const at = label.part === undefined || label.part === diagnostic.part ? uri : where(label.part);
    related.push(new vscode.DiagnosticRelatedInformation(new vscode.Location(at, toRange(label.range)), label.message));
  }

  for (const note of diagnostic.notes) {
    related.push(new vscode.DiagnosticRelatedInformation(new vscode.Location(uri, range), note));
  }

  result.relatedInformation = related;
  return result;
}

function toRange(range: VrlRange): vscode.Range {
  return new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character);
}

function toSeverity(severity: VrlDiagnostic['severity']): vscode.DiagnosticSeverity {
  switch (severity) {
    case 'bug':
    case 'error':
      return vscode.DiagnosticSeverity.Error;
    case 'warning':
      return vscode.DiagnosticSeverity.Warning;
    case 'note':
      return vscode.DiagnosticSeverity.Information;
  }
}

/**
 * The quick fix for an unnecessary `??`, offered only where the runner found
 * it safe: in every transform loading the file, the `??` is unnecessary.
 */
export class CoalescingFixes implements vscode.CodeActionProvider {
  static readonly kinds = [vscode.CodeActionKind.QuickFix];

  constructor(private readonly runner: DiagnosticRunner) {}

  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    const fixes = this.runner.fixesFor(document.uri);
    const actions: vscode.CodeAction[] = [];
    for (const diagnostic of context.diagnostics) {
      if (diagnostic.source !== 'vrl') {
        continue;
      }
      for (const fix of fixes.filter((f) => f.range.isEqual(diagnostic.range) && !f.withheld)) {
        const action = new vscode.CodeAction(fix.title, vscode.CodeActionKind.QuickFix);
        action.edit = new vscode.WorkspaceEdit();
        for (const edit of fix.edits) {
          action.edit.replace(document.uri, edit.range, edit.newText);
        }
        action.diagnostics = [diagnostic];
        action.isPreferred = fix.preferred;
        actions.push(action);
      }
    }
    return actions;
  }
}

/** The line at the top of a `.vrl` file saying which transform it is checked in. */
export class ContextLens implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;

  constructor(private readonly runner: DiagnosticRunner) {
    runner.onDidCheck(() => this.emitter.fire());
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const checked = this.runner.checkedIn(document.uri);
    if (!checked) {
      return [];
    }
    const top = new vscode.Range(0, 0, 0, 0);
    const choose = (title: string) =>
      new vscode.CodeLens(top, { title, command: CHOOSE_TRANSFORM_COMMAND, arguments: [document.uri] });
    switch (checked.kind) {
      case 'alone':
        return [new vscode.CodeLens(top, { title: 'Not loaded by any transform: checked on its own', command: '' })];
      case 'unusable':
        return [choose('Loaded by a transform whose files are not all in the workspace: checked on its own')];
      case 'context': {
        const others = checked.contexts.length - 1;
        return [
          choose(
            `Checked in transform \`${checked.context.component}\` (${checked.context.config})` +
              (others > 0 ? ` · ${others} more transform${others === 1 ? '' : 's'} load${others === 1 ? 's' : ''} it — change` : ''),
          ),
        ];
      }
    }
  }
}
