import * as vscode from 'vscode';

import type { VrlChecker } from './checker';
import { CHOOSE_TRANSFORM_COMMAND } from './contexts';
import type { Checked } from './diagnostics';
import { RUN_COMMAND } from './run';

/** What the last check made of the sample event for a document. */
export interface SampleState {
  readonly typedWithSample: boolean;
  readonly sampleError: string | null;
  readonly sampleName?: string;
}

/**
 * The status bar item.
 *
 * It carries two facts, both of which change what the diagnostics mean:
 *
 * - the `vrl` version being compiled against, because when that disagrees with
 *   the Vector running in production, the editor and the deployment disagree
 *   too, and that is the first thing to check;
 * - whether a sample event was used, because a program checked against a known
 *   event and the same program checked against an unknown one get different
 *   answers, and a person should never have to guess which they are reading.
 */
export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  );
  private readonly states = new Map<string, SampleState>();
  /**
   * Which transform the file is checked in: a second item, since it is a
   * second fact, and clicking it picks another transform rather than running.
   */
  private readonly context = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  private readonly contexts = new Map<string, Checked>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly checker: VrlChecker,
    private readonly vrlVersion: string,
    private readonly vectorRelease: string,
  ) {
    this.item.command = RUN_COMMAND;
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
      this.item,
      this.context,
    );
    this.context.command = CHOOSE_TRANSFORM_COMMAND;
    this.refresh();
  }

  /** Records what a check found, and refreshes if it was the visible file. */
  report(uri: vscode.Uri, state: SampleState): void {
    this.states.set(uri.toString(), state);
    if (vscode.window.activeTextEditor?.document.uri.toString() === uri.toString()) {
      this.refresh();
    }
  }

  /** Records where a check compiled the file. */
  reportContext(uri: vscode.Uri, checked: Checked): void {
    this.contexts.set(uri.toString(), checked);
    if (vscode.window.activeTextEditor?.document.uri.toString() === uri.toString()) {
      this.refresh();
    }
  }

  forget(uri: vscode.Uri): void {
    this.states.delete(uri.toString());
    this.contexts.delete(uri.toString());
  }

  private refreshContext(uri: vscode.Uri): void {
    const checked = this.contexts.get(uri.toString());
    if (!checked) {
      this.context.hide();
      return;
    }
    switch (checked.kind) {
      case 'alone':
        this.context.text = '$(circle-slash) not loaded by any transform';
        this.context.tooltip =
          'No `remap` in the workspace loads this file with `file` or `files`, so it is checked on its own.';
        break;
      case 'unusable':
        this.context.text = '$(warning) checked on its own';
        this.context.tooltip =
          'A transform loads this file, but not all of its files are in the workspace, so the program cannot be built. Click to see which.';
        break;
      case 'context': {
        const { context, contexts } = checked;
        this.context.text = `$(link) ${context.component}${contexts.length > 1 ? ` (+${contexts.length - 1})` : ''}`;
        this.context.tooltip = [
          `Checked inside transform \`${context.component}\` of ${context.pipeline.title} (${context.config}),`,
          `as Vector compiles it: ${context.parts.map((part) => part.written.split('/').pop()).join(' → ')}.`,
          contexts.length > 1 ? `${contexts.length} transforms load this file. Click to check it in another.` : '',
        ]
          .filter((line) => line !== '')
          .join('\n');
        break;
      }
    }
    this.context.show();
  }

  private refresh(): void {
    const document = vscode.window.activeTextEditor?.document;
    if (document?.languageId !== 'vrl') {
      this.item.hide();
      this.context.hide();
      return;
    }
    this.refreshContext(document.uri);

    const state = this.states.get(document.uri.toString());
    const target = this.checker.targetRelease;
    const older = target !== this.vectorRelease;
    const tooltip = [
      `Diagnostics come from the vrl crate ${this.vrlVersion}, the version Vector ${this.vectorRelease} ships.`,
      older
        ? `vrl-tools.targetVectorVersion is ${target}: a function Vector ${target} does not have is an error. ` +
          'Signatures and type checks are still those of the pinned release.'
        : 'A different Vector in production may disagree: set vrl-tools.targetVectorVersion to yours.',
      '',
    ];

    if (state?.sampleError) {
      this.item.text = `$(warning) VRL ${this.vrlVersion} · sample ignored`;
      tooltip.push(`The sample event could not be used: ${state.sampleError}`);
      tooltip.push('This file is being checked against an event of unknown shape.');
    } else if (state?.typedWithSample) {
      this.item.text = `VRL ${this.vrlVersion} · sample`;
      tooltip.push(
        `Typed against ${state.sampleName ?? 'the sample event'}: fields have the types the sample gives them.`,
      );
      tooltip.push('Click to run this program on it.');
    } else {
      this.item.text = `VRL ${this.vrlVersion}`;
      tooltip.push('No sample event, so `.` is of unknown shape and every field could be anything.');
      tooltip.push('Click to create one and run this program on it.');
    }

    if (older) {
      this.item.text += ` → Vector ${target}`;
    }
    this.item.tooltip = tooltip.join('\n');
    this.item.show();
  }

  /** Shows a new `vrl-tools.targetVectorVersion`. */
  refreshTarget(): void {
    this.refresh();
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.states.clear();
    this.contexts.clear();
  }
}
