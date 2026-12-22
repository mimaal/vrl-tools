import * as path from 'node:path';

/**
 * The answer `vrl-check-core` produces, mirrored on this side of the wasm
 * boundary. Ranges are already zero-based lines with UTF-16 columns, which is
 * what `vscode.Range` means by a position, so nothing here recomputes offsets.
 */
export interface Check {
  readonly compiled: boolean;
  readonly vrlVersion: string;
  readonly diagnostics: readonly VrlDiagnostic[];
  /** `true` when a sample event was supplied and used to type the program. */
  readonly typedWithSample: boolean;
  /** Why the sample was ignored, when one was supplied and unusable. */
  readonly sampleError: string | null;
}

/** What happened when a program ran against a sample event. */
export interface Run {
  readonly compiled: boolean;
  readonly vrlVersion: string;
  readonly diagnostics: readonly VrlDiagnostic[];
  /** The event after the program, which is what Vector would emit. */
  readonly event: unknown;
  /** The event's metadata after the program. */
  readonly metadata: unknown;
  /** The value the program itself returned. */
  readonly output: unknown;
  /** The runtime error, if the program stopped. */
  readonly error: string | null;
  /** `true` when the program called `abort`: Vector would drop the event. */
  readonly aborted: boolean;
  readonly sampleError: string | null;
}

export interface VrlDiagnostic {
  readonly severity: 'bug' | 'error' | 'warning' | 'note';
  readonly code: number;
  readonly message: string;
  readonly range: VrlRange;
  readonly labels: readonly VrlLabel[];
  readonly notes: readonly string[];
  readonly documentationUrl: string | null;
  /** `true` when a sample made this unnecessary error handling, and only a warning. */
  readonly relaxedBySample?: boolean;
  /**
   * For a program joined from several files, which of them `range` is in,
   * in the order they were joined. Absent for a single source.
   */
  readonly part?: number;
}

export interface VrlLabel {
  readonly message: string;
  readonly primary: boolean;
  readonly range: VrlRange;
  /** Which joined file `range` is in; a label can be in another file than its diagnostic. */
  readonly part?: number;
}

/** What the files before one leave behind. Mirrors `vrl_check_core::EntryTypes`. */
export interface EntryTypes {
  /** `false` when the files before do not compile on their own. */
  readonly known: boolean;
  /** One per name asked about: its type, or null when it is not defined there. */
  readonly types: readonly (string | null)[];
}

export interface VrlRange {
  readonly start: VrlPosition;
  readonly end: VrlPosition;
}

export interface VrlPosition {
  readonly line: number;
  readonly character: number;
}

/**
 * The standard library, as `vrl-check-core` describes it. Every field here
 * comes from the compiler: the parameters from `vrl::stdlib::all()`, the
 * return type and fallibility from compiling a probe call.
 */
export interface Stdlib {
  readonly vrlVersion: string;
  readonly functions: readonly StdlibFunction[];
}

export interface StdlibFunction {
  readonly name: string;
  readonly summary: string;
  readonly usage: string;
  readonly parameters: readonly StdlibParameter[];
  /** Present when the function takes a closure, e.g. `for_each`. */
  readonly closure: { readonly variables: readonly string[] } | null;
  /** What a call returns, or null when the probe did not compile. */
  readonly returns: string | null;
  /** Whether a call can fail, or null when the probe did not compile. */
  readonly fallible: boolean | null;
  readonly examples: readonly StdlibExample[];
  /**
   * The first Vector release that has it. The table starts at 0.52.0, so
   * that one means "0.52.0 or earlier".
   */
  readonly since: string | null;
}

/** The oldest release `StdlibFunction.since` can say. */
export const EARLIEST_TRACKED_RELEASE = '0.52.0';

/** Whether release `a` is `b` or later. Both are `major.minor.patch`. */
export function releaseAtLeast(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return true;
}

export interface StdlibParameter {
  readonly keyword: string;
  readonly kind: string;
  readonly required: boolean;
}

export interface StdlibExample {
  readonly title: string;
  readonly source: string;
  /** `Ok` for an example that returns a value, `Err` for one that fails. */
  readonly result: { readonly Ok: string } | { readonly Err: string };
}

/**
 * A Vector configuration, read and resolved.
 *
 * The graph is not inferred: every transform and sink declares the `inputs`
 * feeding it. Resolving what they name is the work, because an input can be a
 * wildcard and it can name one output of a transform rather than the transform
 * itself.
 */
export interface Topology {
  /** The Markdown document, Mermaid diagram included, ready to open. */
  readonly document: string;
  readonly components: readonly TopologyComponent[];
  readonly edges: readonly TopologyEdge[];
  readonly findings: readonly TopologyFinding[];
  /** The files read; a component's or a finding's `file` indexes this. */
  readonly files: readonly string[];
  /** The component the graph is narrowed to, when it is. */
  readonly focus: string | null;
  /** Files that did not parse; their components are missing from the graph. */
  readonly unreadable: readonly {
    readonly file: number;
    readonly message: string;
    readonly range: VrlRange | null;
  }[];
  /**
   * Every enrichment table of the pipeline and who reads it, whatever the
   * graph is narrowed to. Tables nothing flows through are in `components`
   * and not in `layout`: they are listed, not drawn.
   */
  readonly tables: readonly TopologyTable[];
  /** The lookups drawn, when the tables were asked for: a table and a reader of it. */
  readonly lookups: readonly { readonly table: string; readonly reader: string }[];
  /**
   * The VRL programs the pipeline's `remap`s read from files, and whether
   * each was handed over. One that was not leaves its component's lookups
   * unknown, not empty.
   */
  readonly programs: readonly TopologyProgram[];
  /** The components with a lookup whose table only the compiler can name. */
  readonly opaqueLookups: readonly string[];
  /** The outputs nothing reads that are marked as ending on purpose, as written. */
  readonly terminal: readonly string[];
  /** The outputs nothing reads that are not, each with its finding and where a mark would go. */
  readonly unread: readonly TopologyUnread[];
  /** Where each drawn component goes, and the lanes long arrows take. */
  readonly layout: {
    readonly components: readonly TopologyPlacement[];
    /**
     * The parts of the graph no arrow joins, the main one first, each named
     * for its sources. Columns and rows are counted within each.
     */
    readonly clusters: readonly { readonly title: string; readonly components: readonly number[] }[];
    readonly routes: readonly {
      readonly from: number;
      readonly to: number;
      readonly cluster: number;
      readonly via: readonly { readonly column: number; readonly row: number }[];
    }[];
  };
}

/** One enrichment table. See `vector_topology::tables`. */
export interface TopologyTable {
  readonly id: string;
  readonly type: string;
  /** Which of `Topology.files` declares it, and where. */
  readonly file: number;
  readonly range: VrlRange;
  /** Where its data is, as the config writes it: a path on Vector's machine. */
  readonly path: string | null;
  /** Whether a `file` table's first CSV line is a header rather than a row. */
  readonly csvHeaders: boolean;
  /** The components whose VRL looks it up by a literal name. */
  readonly readers: readonly string[];
}

/** An output nothing reads, and where the comment accepting that goes. */
export interface TopologyUnread {
  /** As an input would name it. */
  readonly output: string;
  /** Index into `Topology.findings`. */
  readonly finding: number;
  readonly mark: {
    readonly file: number;
    readonly line: number;
    /** The name to write after the marker, when the line does not say which output. */
    readonly name: string | null;
  };
}

/** A VRL program a `remap` reads from a file. */
export interface TopologyProgram {
  readonly component: string;
  /** As written in the config. */
  readonly path: string;
  /** The config file naming it, an index into `Topology.files`. */
  readonly file: number;
  readonly read: boolean;
  /**
   * How the component's files are joined into the one program Vector
   * compiles; null when it names both `file` and `files`. A component's
   * entries are consecutive, in the order it names them. Optional because a
   * module older than 0.9.0 does not send it.
   */
  readonly join?: 'file' | 'files' | null;
}

/** How to read a pipeline. Mirrors `vector_topology::Options`. */
export interface PipelineOptions {
  /** Narrow the graph to the paths through this component. */
  readonly focus?: string;
  /** Draw the tables the components on screen read. */
  readonly showTables?: boolean;
  /** The VRL programs the config names by path, read by the caller. */
  readonly programs?: readonly { readonly path: string; readonly source: string }[];
  /** Outputs that end on purpose: patterns over `component.output` or `component`. */
  readonly terminalOutputs?: readonly string[];
  /** A regular expression component names should match, by component type. */
  readonly componentNamePattern?: Readonly<Record<string, string>>;
}

export interface TopologyPlacement {
  /** Index into `components`. */
  readonly component: number;
  /** Index into `layout.clusters`. */
  readonly cluster: number;
  readonly column: number;
  readonly row: number;
}

export interface TopologyComponent {
  readonly id: string;
  readonly role: 'source' | 'transform' | 'sink' | 'table';
  readonly type: string;
  /** `file` is usually the component's, but a piece of it written in another file adds its own. */
  readonly inputs: readonly { readonly text: string; readonly range: VrlRange; readonly file: number }[];
  /** Where the component is declared, for going to it from the graph. */
  readonly range: VrlRange;
  /** The outputs it offers besides its default one: a route's routes, `dropped`, a source's ports. */
  readonly namedOutputs: readonly string[];
  /**
   * Where each of `namedOutputs` was added, in the same order: for a router
   * written across files, the file that added the route. Optional because a
   * module older than 0.7.2 does not send it; the component's own place is
   * the fallback.
   */
  readonly outputOrigins?: readonly TopologyOrigin[];
  /** Whether an input can name the component itself. `false` for a router. */
  readonly defaultOutput: boolean;
  /** Which of `Topology.files` has its `type`. */
  readonly file: number;
  /** Every entry it was merged from, in merge order. */
  readonly pieces?: readonly TopologyOrigin[];
}

/** A place in one of `Topology.files`. */
export interface TopologyOrigin {
  readonly file: number;
  readonly range: VrlRange;
}

/** Where `output` of `component` comes from: the file that added it, or the component. */
export function originOf(component: TopologyComponent, output: string): TopologyOrigin {
  const index = component.namedOutputs.indexOf(output);
  return (
    component.outputOrigins?.[index] ?? { file: component.file, range: component.range }
  );
}

export interface TopologyEdge {
  readonly from: string;
  /** The named output the events leave by, or `null` for the default one. */
  readonly output: string | null;
  readonly to: string;
  /** The `inputs` entry that declared this edge. */
  readonly range: VrlRange;
}

export interface TopologyFinding {
  /**
   * `info` is something the editor cannot know — an input taken from an
   * environment variable — rather than something wrong.
   */
  readonly severity: 'error' | 'warning' | 'info';
  readonly message: string;
  readonly range: VrlRange;
  /** Which of `Topology.files` `range` is in. */
  readonly file: number;
}

/** A config that did not parse at all. */
export interface TopologyError {
  readonly error: {
    readonly message: string;
    readonly range: VrlRange | null;
  };
}

interface WasmModule {
  check(source: string, sampleEventJson?: string, enrichmentTables?: string[]): string;
  check_program(parts: string[], join: string, sampleEventJson?: string, enrichmentTables?: string[]): string;
  run(source: string, eventJson: string, enrichmentTables?: string[]): string;
  run_program(parts: string[], join: string, eventJson: string, enrichmentTables?: string[]): string;
  types_on_entry(
    before: string[],
    sampleEventJson: string | undefined,
    enrichmentTables: string[] | undefined,
    names: string[],
  ): string;
  stdlib(): string;
  topology(source: string, fileName: string): string;
  topology_files(filesJson: string, title: string, focus?: string): string;
  pipeline(filesJson: string, title: string, optionsJson: string): string;
  enrichment_tables(source: string, fileName: string): string[] | undefined;
  vrl_version(): string;
  vector_release(): string;
  set_target(release: string | undefined, allowEnvVarInterpolation: boolean): string | undefined;
  target_releases(): string[];
}

/** Which Vector the workspace runs, as `VrlChecker.setTarget` takes it. */
interface Target {
  readonly release?: string;
  readonly allowEnvVarInterpolation: boolean;
}

/**
 * The real VRL compiler, compiled to WebAssembly.
 *
 * One module is loaded per session and reused; instantiating wasm is the
 * expensive part, compiling a program with it is not.
 */
export class VrlChecker {
  private cachedStdlib?: Stdlib;
  private target: Target = { allowEnvVarInterpolation: false };

  private constructor(
    private wasm: WasmModule,
    private readonly entry: string,
    readonly vrlVersion: string,
    /** The Vector release that ships exactly `vrlVersion`. */
    readonly vectorRelease: string,
  ) {}

  /**
   * Loads the module that `npm run build:wasm` produced.
   *
   * Built with `wasm-pack --target nodejs`, so this is a plain CommonJS module
   * that reads the `.wasm` next to it. That rules out vscode.dev for now, which
   * would need a `--target web` build and an async init.
   */
  static load(extensionPath: string): VrlChecker {
    const entry = path.join(extensionPath, 'wasm', 'vrl_check_wasm.js');
    const wasm = instantiate(entry);

    // Read once and kept: they are the only two answers that must survive the
    // module being replaced under `call`.
    return new VrlChecker(wasm, entry, wasm.vrl_version(), wasm.vector_release());
  }

  /**
   * Calls into the module, replacing it if the call traps.
   *
   * A wasm trap is not an exception the module recovers from: the instance is
   * finished, and every later call into it — `check`, `stdlib`, even
   * `vrl_version` — throws the same `memory access out of bounds`. One module
   * is loaded per session, so without this a single trap would end
   * diagnostics, hover and completion for as long as the window stays open,
   * and the only sign of it would be a line in an output channel nobody has
   * open.
   *
   * It takes very little to get there. Around 800 nested brackets overflows
   * the stack inside the parser, which is not something a person types but is
   * well within what a generated file or a paste can hold.
   *
   * Instantiating is cheap next to losing the feature: `require` is dropped
   * from the cache so the wrapper re-reads the bytes and builds a fresh
   * `WebAssembly.Instance` with its own memory. The retry is single: if the
   * new instance trips on the same input, the caller gets the error and
   * decides, which for the diagnostics runner means leaving the file
   * unchecked rather than looping.
   */
  private call<T>(into: (wasm: WasmModule) => T): T {
    try {
      return into(this.wasm);
    } catch {
      this.wasm = instantiate(this.entry);
      this.cachedStdlib = undefined;
      // The target lives in the instance, and the new one starts at the pin.
      this.wasm.set_target(this.target.release, this.target.allowEnvVarInterpolation);
      return into(this.wasm);
    }
  }

  /**
   * Checks programs and reads configs as Vector `release` does — `undefined`
   * for the pinned release — started with
   * `--dangerously-allow-env-var-interpolation` or not. Programs are compiled
   * against only the functions that release has; configs have their
   * variables substituted the way it substitutes them.
   *
   * Returns why `release` was refused, in which case the target is the pin.
   */
  setTarget(release: string | undefined, allowEnvVarInterpolation: boolean): string | undefined {
    const wanted = release?.trim() || undefined;
    const refused = this.call((wasm) => wasm.set_target(wanted, allowEnvVarInterpolation));
    this.target = { release: refused ? undefined : wanted, allowEnvVarInterpolation };
    if (refused) {
      this.call((wasm) => wasm.set_target(undefined, allowEnvVarInterpolation));
    }
    return refused;
  }

  /** The targeted release, or the pinned one. */
  get targetRelease(): string {
    return this.target.release ?? this.vectorRelease;
  }

  /** The releases `setTarget` takes, oldest first, the pinned one last. */
  targetReleases(): string[] {
    return this.call((wasm) => wasm.target_releases());
  }

  /**
   * Compiles `source`. `enrichmentTables` are the table names the Vector
   * config declares, which enrichment lookups are checked against; none
   * declared means every lookup is rejected, as `vector validate` would.
   */
  check(source: string, sampleEventJson?: string, enrichmentTables: readonly string[] = []): Check {
    return JSON.parse(
      this.call((wasm) => wasm.check(source, sampleEventJson, [...enrichmentTables])),
    ) as Check;
  }

  /**
   * Compiles the program a `remap` builds from `parts`, the files' contents
   * in the order it names them. Every diagnostic and label says which part
   * it is in. The sample types the event the first part receives.
   */
  checkProgram(
    parts: readonly string[],
    join: 'file' | 'files',
    sampleEventJson?: string,
    enrichmentTables: readonly string[] = [],
  ): Check {
    return JSON.parse(
      this.call((wasm) =>
        wasm.check_program([...parts], join, sampleEventJson, [...enrichmentTables]),
      ),
    ) as Check;
  }

  /** `run`, for the program `checkProgram` checks. */
  runProgram(
    parts: readonly string[],
    join: 'file' | 'files',
    eventJson: string,
    enrichmentTables: readonly string[] = [],
  ): Run {
    return JSON.parse(
      this.call((wasm) => wasm.run_program([...parts], join, eventJson, [...enrichmentTables])),
    ) as Run;
  }

  /**
   * The types of `names` — variables, or paths like `.kind` — once the files
   * `before` have run: what a file after them starts from.
   */
  typesOnEntry(
    before: readonly string[],
    names: readonly string[],
    sampleEventJson?: string,
    enrichmentTables: readonly string[] = [],
  ): EntryTypes {
    return JSON.parse(
      this.call((wasm) =>
        wasm.types_on_entry([...before], sampleEventJson, [...enrichmentTables], [...names]),
      ),
    ) as EntryTypes;
  }

  /**
   * Compiles `source` against `eventJson` and runs it.
   *
   * This executes the user's program. It runs in the same wasm sandbox as the
   * checker, with no filesystem and no network to reach.
   */
  run(source: string, eventJson: string, enrichmentTables: readonly string[] = []): Run {
    return JSON.parse(
      this.call((wasm) => wasm.run(source, eventJson, [...enrichmentTables])),
    ) as Run;
  }

  /**
   * The enrichment table names a Vector config declares, read with the same
   * parsers as the graph. `undefined` when the file does not parse, which for
   * a config being edited is most of the time.
   */
  enrichmentTables(source: string, fileName: string): string[] | undefined {
    return this.call((wasm) => wasm.enrichment_tables(source, fileName));
  }

  /**
   * The topology of a Vector configuration.
   *
   * `fileName` chooses the parser and titles the document: a Vector config
   * carries no marker saying whether it is YAML or TOML.
   *
   * A file that does not parse comes back as a `TopologyError` rather than by
   * throwing, because a config being written does not parse most of the time
   * and that is not exceptional.
   */
  topology(source: string, fileName: string): Topology | TopologyError {
    return JSON.parse(this.call((wasm) => wasm.topology(source, fileName))) as
      | Topology
      | TopologyError;
  }

  /**
   * The topology of a pipeline split across several files, each a complete
   * config the way Vector reads the files given to `--config`. A file that
   * does not parse is listed in `unreadable` and the rest are still read.
   *
   * With `focus`, the graph is narrowed to the paths through that component
   * and laid out on its own; a name that no longer exists shows everything.
   */
  topologyFiles(
    files: readonly { name: string; source: string; standalone: boolean }[],
    title: string,
    focus?: string,
  ): Topology {
    return JSON.parse(
      this.call((wasm) => wasm.topology_files(JSON.stringify(files), title, focus)),
    ) as Topology;
  }

  /**
   * `topologyFiles`, read the way `options` says. The wasm module opens no
   * files, so the programs a `remap` keeps in files are handed over here;
   * `Topology.programs` says which ones it wanted.
   */
  pipeline(
    files: readonly { name: string; source: string; standalone: boolean }[],
    title: string,
    options: PipelineOptions = {},
  ): Topology {
    return JSON.parse(
      this.call((wasm) => wasm.pipeline(JSON.stringify(files), title, JSON.stringify(options))),
    ) as Topology;
  }

  /**
   * The standard library this module compiles against.
   *
   * Building it walks every function and compiles a probe call for each, so it
   * is asked for once and kept.
   */
  stdlib(): Stdlib {
    this.cachedStdlib ??= JSON.parse(this.call((wasm) => wasm.stdlib())) as Stdlib;
    return this.cachedStdlib;
  }
}

/**
 * Loads the module, bypassing the `require` cache.
 *
 * `wasm-pack --target nodejs` emits a CommonJS wrapper that reads the `.wasm`
 * and builds its `WebAssembly.Instance` at module scope, so dropping the cache
 * entry and requiring again is what produces a new instance with new memory.
 * Requiring without dropping it would hand back the same dead one.
 */
function instantiate(entry: string): WasmModule {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  delete require.cache[require.resolve(entry)];
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require(entry) as WasmModule;
}
