import { promises as fs } from 'node:fs';

import * as vscode from 'vscode';

import type { VrlChecker } from './checker';
import { complete, contextsOf, ordered } from './context';
import type { ProgramContext } from './context';
import { affectsPipeline, allPipelines, CONFIG_GLOB, sameFile } from './pipeline';
import type { PipelineChoice } from './pipeline';
import { locate } from './reading';
import { componentNames } from './topology';

/** How long a config edit is left to settle before the transforms are read again. */
const SETTLE_MS = 500;

/** The command that picks which transform a `.vrl` file is checked in. */
export const CHOOSE_TRANSFORM_COMMAND = 'vrl-tools.chooseTransform';

/**
 * Which transforms load each `.vrl` file of the workspace.
 *
 * Read from the pipelines the graph reads — the same discovery, the same
 * settings, the same wasm reading of each config — so a file is checked in
 * the transforms the graph draws. Rebuilt when a config, the settings or the
 * chosen pipeline changes, never on a keystroke in a program: a `.vrl` file
 * does not say which transforms load it, so editing one cannot change that.
 *
 * Paths in a config are written for Vector's machine, so each is looked for
 * in the workspace the way a table's CSV is (`locate`): a transform whose
 * files are not all found cannot be built, and is listed but not used.
 */
export class ProgramContexts implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  private readonly disposables: vscode.Disposable[] = [];
  /** By file key: the transforms loading the file. */
  private byFile = new Map<string, ProgramContext[]>();
  private uris = new Map<string, vscode.Uri>();
  private pending: NodeJS.Timeout | undefined;
  private generation = 0;
  /** Settles once the first reading is in. */
  ready: Promise<void>;

  /** Fired when which transforms load which files, or which is chosen, changes. */
  readonly onDidChange = this.emitter.event;

  constructor(
    private readonly checker: VrlChecker,
    private readonly choice: PipelineChoice,
    private readonly state: vscode.Memento,
    private readonly output: vscode.OutputChannel,
  ) {
    const configs = vscode.workspace.createFileSystemWatcher(CONFIG_GLOB);
    // A program appearing or going away decides whether a path resolves.
    const programs = vscode.workspace.createFileSystemWatcher('**/*.vrl', false, true, false);
    const later = () => this.schedule();
    this.disposables.push(
      configs,
      programs,
      configs.onDidCreate(later),
      configs.onDidChange(later),
      configs.onDidDelete(later),
      programs.onDidCreate(later),
      programs.onDidDelete(later),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (/\.(ya?ml|toml|json)$/i.test(event.document.uri.path) && event.contentChanges.length > 0) {
          this.schedule();
        }
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (affectsPipeline(event)) {
          this.schedule();
        }
      }),
      choice.onDidChange(() => this.emitter.fire()),
    );
    this.ready = this.rebuild();
  }

  /** The transforms loading `uri`, the one to check it in first. */
  of(uri: vscode.Uri): ProgramContext[] {
    const key = fileKey(uri);
    return ordered(this.byFile.get(key) ?? [], this.remembered()[key], this.choice.key);
  }

  /** The workspace file a context part names. */
  uriOf(file: string): vscode.Uri | undefined {
    return this.uris.get(file);
  }

  /** Remembers which transform `uri` is checked in. */
  choose(uri: vscode.Uri, context: string): void {
    const remembered = { ...this.remembered(), [fileKey(uri)]: context };
    void this.state.update(ProgramContexts.KEY, remembered);
    this.emitter.fire();
  }

  /**
   * The contents of a context's files, in order: the editor's copy of an open
   * file, unsaved edits included, and the disk's otherwise. `undefined` when
   * one cannot be read.
   */
  async texts(context: ProgramContext): Promise<string[] | undefined> {
    if (!complete(context)) {
      return undefined;
    }
    const texts: string[] = [];
    for (const part of context.parts) {
      const uri = part.file === undefined ? undefined : this.uris.get(part.file);
      const text = uri && (await textOf(uri));
      if (text === undefined) {
        return undefined;
      }
      texts.push(text);
    }
    return texts;
  }

  /** Whether `a` and `b` are in some program together, so editing one changes the other. */
  related(a: vscode.Uri, b: vscode.Uri): boolean {
    const other = fileKey(b);
    return (this.byFile.get(fileKey(a)) ?? []).some((context) =>
      context.parts.some((part) => part.file === other),
    );
  }

  private static readonly KEY = 'vrl-tools.transformByFile';

  private remembered(): Record<string, string> {
    return this.state.get<Record<string, string>>(ProgramContexts.KEY, {});
  }

  private schedule(): void {
    clearTimeout(this.pending);
    this.pending = setTimeout(() => {
      this.ready = this.rebuild();
    }, SETTLE_MS);
  }

  private async rebuild(): Promise<void> {
    const generation = ++this.generation;
    const started = Date.now();
    const byFile = new Map<string, ProgramContext[]>();
    const uris = new Map<string, vscode.Uri>();

    try {
      for (const pipeline of await allPipelines(componentNames(this.checker))) {
        const files = pipeline.files.map(({ name, source, standalone }) => ({ name, source, standalone }));
        const topology = this.checker.pipeline(files, pipeline.title, {});
        if (topology.programs.length === 0) {
          continue;
        }

        // `locate` looks on the disk, so every distinct path is looked for
        // once, before the synchronous grouping.
        const found = new Map<string, string | undefined>();
        for (const program of topology.programs) {
          const at = `${program.file}\u0000${program.path}`;
          if (!found.has(at)) {
            const uri = await locate(pipeline, program.path, program.file);
            const key = uri && fileKey(uri);
            if (uri && key) {
              uris.set(key, uri);
            }
            found.set(at, key);
          }
        }

        const contexts = contextsOf(pipeline, topology, (path, file) => found.get(`${file}\u0000${path}`));
        for (const context of contexts) {
          for (const part of new Set(context.parts.map((p) => p.file))) {
            if (part !== undefined) {
              byFile.set(part, [...(byFile.get(part) ?? []), context]);
            }
          }
        }
      }
    } catch (error) {
      this.output.appendLine(`Reading which transforms load which programs failed: ${String(error)}`);
      return;
    }

    if (generation !== this.generation) {
      return;
    }
    this.byFile = byFile;
    this.uris = uris;
    const loaded = [...byFile.values()].reduce((sum, contexts) => sum + contexts.length, 0);
    if (loaded > 0) {
      this.output.appendLine(
        `${byFile.size} program file${byFile.size === 1 ? '' : 's'} loaded by transforms (${loaded} loads), read in ${Date.now() - started} ms.`,
      );
    }
    this.emitter.fire();
  }

  dispose(): void {
    clearTimeout(this.pending);
    this.emitter.dispose();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }
}

/** How a file is told apart from another: case-folded where the file system folds case. */
export function fileKey(uri: vscode.Uri): string {
  return process.platform === 'win32' ? uri.fsPath.toLowerCase() : uri.fsPath;
}

/** What is cached of a file on disk: its text, while its size and time stand still. */
const DISK = new Map<string, { stamp: string; text: string }>();

async function textOf(uri: vscode.Uri): Promise<string | undefined> {
  const open = vscode.workspace.textDocuments.find((d) => !d.isClosed && sameFile(d.uri, uri));
  if (open) {
    return open.getText();
  }
  try {
    const stat = await fs.stat(uri.fsPath);
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    const known = DISK.get(uri.fsPath);
    if (known?.stamp === stamp) {
      return known.text;
    }
    const text = await fs.readFile(uri.fsPath, 'utf8');
    DISK.set(uri.fsPath, { stamp, text });
    return text;
  } catch {
    return undefined;
  }
}

/** Offers the transforms loading the active file and remembers the answer. */
export async function chooseTransform(contexts: ProgramContexts, uri?: vscode.Uri): Promise<void> {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!target) {
    return;
  }
  await contexts.ready;
  const all = contexts.of(target);
  if (all.length === 0) {
    void vscode.window.showInformationMessage(
      'No `remap` transform in the workspace loads this file with `file` or `files`, so it is checked on its own.',
    );
    return;
  }
  const picked = await vscode.window.showQuickPick(
    all.map((context, index) => ({
      label: `${index === 0 ? '$(check) ' : ''}${context.component}`,
      description: `${context.pipeline.title} · ${context.config}`,
      detail: complete(context)
        ? context.parts.map((part) => part.written.split('/').pop()).join(' → ')
        : `Not usable: ${context.parts.filter((part) => part.file === undefined).map((part) => part.written).join(', ')} is not in the workspace`,
      id: context.id,
    })),
    { title: 'Check this file in which transform?', placeHolder: 'The file is compiled together with the files the transform loads before it' },
  );
  if (picked) {
    contexts.choose(target, picked.id);
  }
}
