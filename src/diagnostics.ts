/**
 * On-save diagnostics via `gon check --json` (Diagnostic Protocol v1).
 *
 * Lifecycle:
 *   save → generation++ → kill previous → spawn gon check --json <package dir>
 *        → if generation still current → validate schema → map → collection.set
 *
 * The saved file's directory is checked as one package, because a contract can
 * be declared in a sibling file; the result replaces the diagnostics of every
 * file of that package. A file that is never part of the package is checked alone.
 *
 * Exit 0/1 → parse + render, with the Go errors from stderr
 * Exit 2/3 → tooling failure (ignore stdout content), preserve previous diagnostics
 * Stale generation → discard
 *
 * No semantic Gon parser in TypeScript. No LSP.
 */

import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { Edit, shiftRange, TextRange } from "./edits";
import { GoError, parseGoErrors } from "./goerrors";
import { parseProtocolJson, ProtocolDiagnostic, ProtocolRange } from "./protocol";
import { protocolPosToVsCode } from "./range";

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Diagnostics by file path. */
type FileDiagnostics = Map<string, vscode.Diagnostic[]>;

const GOOS =
  "aix|android|darwin|dragonfly|freebsd|illumos|ios|js|linux|netbsd|openbsd|plan9|solaris|wasip1|windows";
const GOARCH =
  "386|amd64|arm|arm64|loong64|mips|mips64|mips64le|mipsle|ppc64|ppc64le|riscv64|s390x|wasm";
const PLATFORM_SUFFIX = new RegExp(`_(${GOOS}|${GOARCH})\\.gon$`);

export class GonDiagnostics implements vscode.Disposable {
  private readonly collection: vscode.DiagnosticCollection;
  private readonly output: vscode.OutputChannel;
  /** Generations, processes and published files, by checked path (directory or file). */
  private readonly generations = new Map<string, number>();
  private readonly processes = new Map<string, cp.ChildProcess>();
  private readonly published = new Map<string, Set<string>>();
  /** Edits since the last save, by file path: what separates disk from editor. */
  private readonly edits = new Map<string, Edit[]>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    this.collection = vscode.languages.createDiagnosticCollection("gon");
    this.output = vscode.window.createOutputChannel("Gon");
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.languageId === "gon") {
          this.edits.delete(doc.uri.fsPath);
          void this.runForDocument(doc);
        }
      }),
      vscode.workspace.onDidChangeTextDocument((e) => this.recordEdits(e)),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        this.edits.delete(doc.uri.fsPath);
      })
    );
  }

  private recordEdits(e: vscode.TextDocumentChangeEvent): void {
    if (e.document.languageId !== "gon" || e.document.uri.scheme !== "file") {
      return;
    }
    const file = e.document.uri.fsPath;
    if (e.contentChanges.length === 0) {
      // Only the dirty state changed. Clean: saved or reverted.
      if (!e.document.isDirty) {
        this.edits.delete(file);
      }
      return;
    }
    // VS Code reports the first edit of a saved document before it marks the
    // document dirty, so a clean document here means the edits start now.
    const list = e.document.isDirty ? (this.edits.get(file) ?? []) : [];
    // The changes of one event do not overlap and share the coordinates of the
    // text before it: from the bottom up, each one leaves the others in place.
    const changes = [...e.contentChanges].sort((a, b) => b.rangeOffset - a.rangeOffset);
    for (const c of changes) {
      list.push({ range: c.range, text: c.text });
    }
    this.edits.set(file, list);
  }

  /** What separates the text on disk from the text in the editor. */
  private editsSinceSave(file: string): readonly Edit[] {
    const doc = vscode.workspace.textDocuments.find(
      (d) => d.uri.scheme === "file" && d.uri.fsPath === file
    );
    // Clean with edits: the document was reloaded from disk.
    return doc?.isDirty ? (this.edits.get(file) ?? []) : [];
  }

  /** Check the package of a saved document. */
  async runForDocument(doc: vscode.TextDocument): Promise<void> {
    if (doc.uri.scheme !== "file") {
      return;
    }
    const file = doc.uri.fsPath;
    const cwd = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
    const base = path.basename(file);
    // Package mode never includes these files.
    if (base.endsWith("_test.gon") || base.startsWith("_") || base.startsWith(".")) {
      await this.check(file, file, cwd);
      return;
    }
    const constrained = /^\/\/go:build /m.test(doc.getText()) || PLATFORM_SUFFIX.test(base);
    const reported = await this.check(path.dirname(file), file, cwd, !constrained);
    // A file with a build constraint may be excluded from the package here, and
    // gon does not say so when other files remain. Check it alone then.
    if (constrained && reported === "nothing") {
      await this.check(file, file, cwd);
    }
  }

  /**
   * Check `target` (a package directory or one file) and publish the result.
   * "nothing" means the run says nothing about `savedFile`.
   */
  private async check(
    target: string,
    savedFile: string,
    cwd: string | undefined,
    reportFailure = true
  ): Promise<"reported" | "nothing" | "discarded"> {
    const result = await this.run(target, cwd);
    if (!result) {
      return "discarded";
    }
    const { exitCode, stdout, stderr } = result;

    // Exit 2 / 3 → tooling failure. Preserve the most recent diagnostics (do
    // not clear the Problems panel) and report the failure separately.
    if (exitCode !== 0 && exitCode !== 1) {
      if (reportFailure || !stderr.includes("build constraints exclude all")) {
        this.output.appendLine(
          `[gon] tooling failure for ${target} (exit ${exitCode}); preserving previous diagnostics\n${stderr}`
        );
      }
      return "nothing";
    }

    if (stderr.trim()) {
      this.output.appendLine(`[gon] ${target} (exit ${exitCode})\n${stderr}`);
    }
    const alone = target === savedFile;
    let goErrors = parseGoErrors(stderr);
    // The one exit 1 without an envelope: a file checked alone does not parse.
    const parseFailure = exitCode === 1 && goErrors.some((e) => e.kind === "parse");
    let items: ProtocolDiagnostic[] = [];
    if (stdout.trim() || !parseFailure) {
      const parsed = parseProtocolJson(stdout);
      if (!parsed.ok) {
        this.output.appendLine(
          `[gon] protocol error for ${target}: ${parsed.reason}\nstdout:\n${stdout}`
        );
        return "nothing";
      }
      items = parsed.envelope.diagnostics;
    }
    if (alone) {
      // Go cannot see the sibling files here, so its type errors are not reliable.
      goErrors = goErrors.filter((e) => e.kind !== "type");
    }

    const dir = path.dirname(savedFile);
    const byFile = this.mapResult(items, goErrors, dir, savedFile);
    this.publish(target, savedFile, byFile);
    return byFile.has(savedFile) ? "reported" : "nothing";
  }

  /** Run gon on `target`; undefined when a newer run replaced this one. */
  private async run(target: string, cwd: string | undefined): Promise<RunResult | undefined> {
    const generation = (this.generations.get(target) ?? 0) + 1;
    this.generations.set(target, generation);

    // Kill the previous process for this target (optimization/cancellation).
    const prev = this.processes.get(target);
    if (prev && !prev.killed) {
      try {
        prev.kill();
      } catch {
        /* ignore */
      }
    }

    const gonPath =
      vscode.workspace.getConfiguration("gon").get<string>("path") || "gon";
    const child = cp.spawn(gonPath, ["check", "--json", target], { cwd });
    this.processes.set(target, child);

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

    const exitCode: number = await new Promise((resolve) => {
      child.on("error", (err) => {
        this.output.appendLine(`[gon] spawn error: ${err.message}`);
        resolve(2);
      });
      child.on("close", (code) => {
        resolve(code ?? 2);
      });
    });

    // Stale result: a newer save already started.
    if (this.generations.get(target) !== generation) {
      return undefined;
    }
    this.processes.delete(target);
    return {
      exitCode,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
    };
  }

  /** Replace what earlier runs of `target` showed. Never a global clear. */
  private publish(target: string, savedFile: string, byFile: FileDiagnostics): void {
    // `savedFile` may have been checked alone before; this result replaces that.
    for (const key of [target, savedFile]) {
      for (const file of this.published.get(key) ?? []) {
        if (!byFile.has(file)) {
          this.collection.delete(vscode.Uri.file(file));
        }
      }
      this.published.delete(key);
    }
    for (const [file, diags] of byFile) {
      this.collection.set(vscode.Uri.file(file), diags);
    }
    this.published.set(target, new Set(byFile.keys()));
  }

  private mapResult(
    items: ProtocolDiagnostic[],
    goErrors: GoError[],
    dir: string,
    savedFile: string
  ): FileDiagnostics {
    // Positions refer to the text gon read, which is the text on disk.
    const texts = new Map<string, string[]>();
    const linesOf = (file: string): string[] => {
      let lines = texts.get(file);
      if (!lines) {
        try {
          lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
        } catch {
          lines = [];
        }
        texts.set(file, lines);
      }
      return lines;
    };
    const byFile: FileDiagnostics = new Map();
    const add = (
      file: string,
      saved: TextRange,
      message: string,
      severity: vscode.DiagnosticSeverity
    ): vscode.Diagnostic | undefined => {
      const range = shiftRange(saved, this.editsSinceSave(file));
      if (!range) {
        return undefined; // the reported text was edited since the save
      }
      const diag = new vscode.Diagnostic(toVsRange(range), message, severity);
      const list = byFile.get(file) ?? [];
      list.push(diag);
      byFile.set(file, list);
      return diag;
    };
    const protocolRange = (file: string, r: ProtocolRange): TextRange => {
      const lineText = (line: number): string => linesOf(file)[line] ?? "";
      return {
        start: protocolPosToVsCode(r.start, lineText),
        end: protocolPosToVsCode(r.end, lineText),
      };
    };

    // items are already strict-validated by parseProtocolJson; no repair here.
    for (const item of items) {
      const diag = add(
        item.file,
        protocolRange(item.file, item.range),
        item.message,
        item.severity === "warning"
          ? vscode.DiagnosticSeverity.Warning
          : vscode.DiagnosticSeverity.Error
      );
      if (!diag) {
        continue;
      }
      diag.source = item.source;
      diag.code = item.code;
      if (item.relatedInformation && item.relatedInformation.length > 0) {
        diag.relatedInformation = item.relatedInformation.map(
          (ri) =>
            new vscode.DiagnosticRelatedInformation(
              new vscode.Location(
                vscode.Uri.file(ri.location.file),
                toVsRange(protocolRange(ri.location.file, ri.location.range))
              ),
              ri.message
            )
        );
      }
    }

    const seen = new Set<string>();
    for (const e of goErrors) {
      const file = e.file === undefined ? savedFile : sourceFile(e.file, dir);
      const lines = linesOf(file);
      const line =
        e.line ??
        (e.kind === "constraint"
          ? Math.max(0, lines.findIndex((l) => l.startsWith("//go:build")))
          : 0);
      const key = `${file}:${line}:${e.message}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      // The whole line: a Go error has no reliable .gon column.
      const text = lines[line] ?? "";
      const indent = text.length - text.trimStart().length;
      const diag = add(
        file,
        {
          start: { line, character: indent },
          end: { line, character: Math.max(indent, text.trimEnd().length) },
        },
        e.message,
        vscode.DiagnosticSeverity.Error
      );
      if (diag) {
        diag.source = "go";
      }
    }
    return byFile;
  }

  dispose(): void {
    for (const child of this.processes.values()) {
      try {
        if (!child.killed) {
          child.kill();
        }
      } catch {
        /* ignore */
      }
    }
    this.processes.clear();
    this.generations.clear();
    this.published.clear();
    this.edits.clear();
    this.collection.dispose();
    this.output.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

/** The file a Go error is about: gon names a.gon as the a.go it stands for. */
function sourceFile(printed: string, dir: string): string {
  const file = path.resolve(dir, printed);
  const gon = file.replace(/\.go$/, ".gon");
  return gon !== file && fs.existsSync(gon) ? gon : file;
}

function toVsRange(r: TextRange): vscode.Range {
  return new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character);
}
