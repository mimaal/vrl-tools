import * as vscode from 'vscode';

import { VrlChecker } from './checker';
import { chooseTransform, CHOOSE_TRANSFORM_COMMAND, ProgramContexts } from './contexts';
import { CoalescingFixes, ContextLens, DiagnosticRunner } from './diagnostics';
import { registerFindings } from './findings';
import { registerLanguageFeatures } from './language';
import { registerRun } from './run';
import { SampleStore } from './sample';
import { affectsTarget, INTERPOLATION_SETTING, PipelineChoice, TARGET_SETTING } from './pipeline';
import { registerSidebar } from './sidebar';
import { StatusBar } from './status';
import { EnrichmentTables } from './tables';
import { registerTopology } from './topology';

/**
 * Diagnostics, hover, completion and signature help all come from the real VRL
 * compiler, compiled to WebAssembly. If that module fails to load there is
 * nothing to fall back to — a regex approximation of a type checker, or a
 * hand-written list of functions, would be worse than nothing at all — so the
 * extension says so plainly and leaves highlighting and snippets working.
 */
export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('VRL Tools');
  context.subscriptions.push(output);

  let checker: VrlChecker;
  try {
    checker = VrlChecker.load(context.extensionPath);
  } catch (error) {
    output.appendLine(`Failed to load the VRL compiler module: ${String(error)}`);
    output.appendLine('Highlighting and snippets still work; diagnostics are unavailable.');
    void vscode.window.showErrorMessage(
      'VRL Tools could not load the VRL compiler. Diagnostics, hover and completion are unavailable — see the VRL Tools output channel.',
    );
    return;
  }

  output.appendLine(`VRL Tools activated, compiling against vrl ${checker.vrlVersion}.`);

  const status = new StatusBar(checker, checker.vrlVersion, checker.vectorRelease);
  context.subscriptions.push(status);

  // Which Vector the workspace runs. Applied before anything else reads a
  // program or a config, and registered first so that, when it changes, the
  // module has the new target before the other listeners re-read.
  const applyTarget = (): void => {
    const settings = vscode.workspace.getConfiguration('vrl-tools');
    const release = settings.get<string>(TARGET_SETTING, '');
    const refused = checker.setTarget(release, settings.get<boolean>(INTERPOLATION_SETTING, false));
    if (refused) {
      output.appendLine(`vrl-tools.${TARGET_SETTING}: ${refused}`);
      void vscode.window.showWarningMessage(
        `vrl-tools.${TARGET_SETTING} is "${release}", which VRL Tools cannot check for: ${refused}. Checking for Vector ${checker.vectorRelease}.`,
      );
    } else {
      output.appendLine(`Checking programs and configs for Vector ${checker.targetRelease}.`);
    }
    status.refreshTarget();
  };
  applyTarget();
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (affectsTarget(event)) applyTarget();
    }),
  );

  // The store is created before the runner and told about it afterwards: a
  // sample changing has to re-check the program next to it, and the runner is
  // what knows how to do that.
  let runner: DiagnosticRunner | undefined;
  const samples = new SampleStore((program) => runner?.recheck(program));
  context.subscriptions.push(samples);

  // Same arrangement: a config declaring a table changes the answer for every
  // program that looks one up.
  const tables = new EnrichmentTables(checker, output, () => runner?.recheckAll());
  context.subscriptions.push(tables);

  // Shared by the graph, the sidebar and the diagnostics, so a workspace with
  // more than one pipeline in it never has them showing different ones.
  const choice = new PipelineChoice(context.workspaceState);
  context.subscriptions.push(choice);

  // Which transforms load each .vrl file, so a file is checked inside the
  // program Vector builds from it rather than on its own.
  const programs = new ProgramContexts(checker, choice, context.workspaceState, output);
  context.subscriptions.push(programs);

  runner = new DiagnosticRunner(checker, samples, tables, programs, status, output);
  context.subscriptions.push(runner);
  context.subscriptions.push(
    vscode.commands.registerCommand(CHOOSE_TRANSFORM_COMMAND, (uri?: vscode.Uri) =>
      chooseTransform(programs, uri),
    ),
    vscode.languages.registerCodeActionsProvider({ language: 'vrl' }, new CoalescingFixes(runner), {
      providedCodeActionKinds: CoalescingFixes.kinds,
    }),
    vscode.languages.registerCodeLensProvider({ language: 'vrl' }, new ContextLens(runner)),
  );

  context.subscriptions.push(...registerLanguageFeatures(checker, runner, output));
  context.subscriptions.push(...registerRun(checker, samples, tables, runner, output));

  // Vector configs, not .vrl files: the graph is the one thing here that
  // works on a YAML, TOML or JSON document.

  context.subscriptions.push(...registerTopology(checker, output, context.extensionUri, choice));

  // The same findings where the config is written: under the text, and in
  // the Problems panel, with a fix for the one that can be intended.
  context.subscriptions.push(...registerFindings(checker, output));

  // And the way in that does not depend on which file is in front, which is
  // usually the .vrl program rather than the config.
  context.subscriptions.push(...registerSidebar(checker, output, choice));
}

export function deactivate(): void {
  // The disposables registered above are enough.
}
