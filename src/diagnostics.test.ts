/**
 * GonDiagnostics with a stand-in for the vscode module and a scripted gon.
 * With GON=<path of a gon binary> the cases marked "real gon" run too.
 */

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type * as vscode from "vscode";
import type { GonDiagnostics } from "./diagnostics";

type Listener<T> = (e: T) => void;

const shown = new Map<string, vscode.Diagnostic[]>();
let output = "";
let gonPath = "";
let onSave: Listener<unknown> = () => {};
let onChange: Listener<unknown> = () => {};
let onClose: Listener<unknown> = () => {};

const uri = (p: string) => ({ scheme: "file", fsPath: p, toString: () => `file://${p}` });
const listen = (set: (f: Listener<unknown>) => void) => (f: Listener<unknown>) => {
  set(f);
  return { dispose() {} };
};

const fakeVscode = {
  Range: class {
    start: { line: number; character: number };
    end: { line: number; character: number };
    constructor(l1: number, c1: number, l2: number, c2: number) {
      this.start = { line: l1, character: c1 };
      this.end = { line: l2, character: c2 };
    }
  },
  Diagnostic: class {
    constructor(public range: unknown, public message: string, public severity: number) {}
  },
  DiagnosticSeverity: { Error: 0, Warning: 1 },
  DiagnosticRelatedInformation: class {
    constructor(public location: unknown, public message: string) {}
  },
  Location: class {
    constructor(public uri: unknown, public range: unknown) {}
  },
  Uri: { file: uri },
  languages: {
    createDiagnosticCollection: () => ({
      set: (u: vscode.Uri, d: vscode.Diagnostic[]) => shown.set(u.fsPath, d),
      delete: (u: vscode.Uri) => shown.delete(u.fsPath),
      dispose: () => shown.clear(),
    }),
  },
  window: {
    createOutputChannel: () => ({
      appendLine: (s: string) => {
        output += `${s}\n`;
      },
      dispose() {},
    }),
  },
  workspace: {
    onDidSaveTextDocument: listen((f) => (onSave = f)),
    onDidChangeTextDocument: listen((f) => (onChange = f)),
    onDidCloseTextDocument: listen((f) => (onClose = f)),
    getConfiguration: () => ({ get: () => gonPath }),
    getWorkspaceFolder: () => undefined,
    textDocuments: [] as unknown[],
  },
};

function load(): typeof GonDiagnostics {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Module = require("module");
  const original = Module._load;
  Module._load = function (name: string, ...rest: unknown[]) {
    return name === "vscode" ? fakeVscode : original.call(this, name, ...rest);
  };
  try {
    return require("./diagnostics").GonDiagnostics;
  } finally {
    Module._load = original;
  }
}

export async function run(): Promise<void> {
  const Gon = load();
  // realpath: the temporary directory is a symlink on macOS.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gon-vscode-")));
  let gon: GonDiagnostics;
  let dir = "";
  let n = 0;

  const file = (name: string): string => path.join(dir, name);
  const write = (name: string, text: string): void => fs.writeFileSync(file(name), text);
  const doc = (name: string) => ({
    uri: uri(file(name)),
    languageId: "gon",
    isDirty: false,
    getText: () => fs.readFileSync(file(name), "utf8"),
  });
  const save = (name: string): Promise<void> =>
    gon.runForDocument(doc(name) as unknown as vscode.TextDocument);
  /** The open document with this name, as VS Code keeps it. */
  const opened = (name: string) => {
    const docs = fakeVscode.workspace.textDocuments as ReturnType<typeof doc>[];
    let d = docs.find((x) => x.uri.fsPath === file(name));
    if (!d) {
      docs.push((d = doc(name)));
    }
    return d;
  };
  const setDirty = (name: string, isDirty: boolean): void => {
    const document = opened(name);
    if (document.isDirty !== isDirty) {
      document.isDirty = isDirty;
      onChange({ document, contentChanges: [] });
    }
  };
  /** As VS Code does: the text changes first, then the dirty state. */
  const insert = (
    name: string,
    line: number,
    character: number,
    text: string,
    becomesDirty = true
  ): void => {
    const pos = { line, character };
    onChange({
      document: opened(name),
      contentChanges: [{ range: { start: pos, end: pos }, rangeOffset: 0, text }],
    });
    if (becomesDirty) {
      setDirty(name, true);
    }
  };
  /** "file:line:start-end source message", zero-based. */
  const problems = (): string[] =>
    [...shown].flatMap(([f, ds]) =>
      ds.map(
        (d) =>
          `${path.relative(dir, f)}:${d.range.start.line}:${d.range.start.character}-${d.range.end.character} ${d.source} ${d.code ?? d.message}`
      )
    );
  const diag = (name: string, line: number, column: number, extra: object = {}): object => ({
    code: "GN001",
    severity: "error",
    message: "m",
    source: "gon-check",
    file: file(name),
    range: { start: { line, column }, end: { line, column: column + 1 } },
    ...extra,
  });
  const envelope = (...diagnostics: object[]): string =>
    JSON.stringify({ schemaVersion: 1, diagnostics });
  /** A gon that answers by operand (a base name); `body` sees `args` and `reply`. */
  const script = (body: string): void => {
    gonPath = path.join(root, `gon-${n}-${Math.random().toString(36).slice(2)}`);
    fs.writeFileSync(
      gonPath,
      `#!${process.execPath}
const args = process.argv.slice(2), base = require("path").basename(args[2]);
const reply = (code, out, err) => { process.stdout.write(out || ""); process.stderr.write(err || ""); process.exitCode = code; };
${body}`,
      { mode: 0o755 }
    );
  };
  const reply = (code: number, out: string, err = ""): string =>
    `reply(${code}, ${JSON.stringify(out)}, ${JSON.stringify(err)});`;

  const test = async (name: string, fn: () => Promise<void>): Promise<void> => {
    dir = path.join(root, `p${n++}`);
    fs.mkdirSync(dir);
    shown.clear();
    fakeVscode.workspace.textDocuments = [];
    output = "";
    gon = new Gon();
    try {
      await fn();
      console.log(`ok  - ${name}`);
    } catch (e) {
      console.error(`FAIL - ${name}`);
      throw e;
    } finally {
      gon.dispose();
    }
  };

  try {
    await test("a save checks the directory and shows every file of the package", async () => {
      write("a.gon", "package p\n");
      write("b.gon", "package p\n");
      script(
        `if (args.join(" ") !== ${JSON.stringify(`check --json ${dir}`)}) reply(2); else ${reply(1, envelope(diag("b.gon", 0, 2)))}`
      );
      await save("a.gon");
      assert.deepStrictEqual(problems(), ["b.gon:0:2-3 gon-check GN001"]);
      script(reply(0, envelope()));
      await save("a.gon");
      assert.deepStrictEqual(problems(), []);
    });

    await test("diagnostics of another package stay", async () => {
      write("a.gon", "package p\n");
      fs.mkdirSync(file("sub"));
      write("sub/b.gon", "package sub\n");
      script(reply(1, envelope(diag("sub/b.gon", 0, 0))));
      await save("sub/b.gon");
      script(reply(0, envelope()));
      await save("a.gon");
      assert.deepStrictEqual(problems(), ["sub/b.gon:0:0-1 gon-check GN001"]);
    });

    await test("Go errors go on the whole line of the .gon file, once", async () => {
      write("a.gon", "package p\n\nfunc f() {\n\tzz()  \n}\n");
      const e = `gon: Go type error: ${file("a.go")}:4:2: undefined: zz\n`;
      script(reply(1, envelope(), e + e));
      await save("a.gon");
      assert.deepStrictEqual(problems(), ["a.gon:3:1-5 go undefined: zz"]);
      assert.ok(output.includes("undefined: zz"));
    });

    await test("Go errors: a plain .go file, no position, a build constraint", async () => {
      write("a.gon", "package p\n");
      write("b.go", "package p\nvar x = y\n");
      write("c.gon", "// c\n\n//go:build (linux\n\npackage p\n");
      script(
        reply(
          1,
          envelope(),
          `gon: Go type error: ${file("b.go")}:2:9: undefined: y\n` +
            "gon: Go type error: -: no position\n" +
            `gon: invalid build constraint in ${file("c.gon")}: missing close paren\n`
        )
      );
      await save("a.gon");
      assert.deepStrictEqual(problems(), [
        "b.go:1:0-9 go undefined: y",
        "a.gon:0:0-9 go no position",
        "c.gon:2:0-17 go missing close paren",
      ]);
    });

    await test("exit 2 and malformed output keep the diagnostics", async () => {
      write("a.gon", "package p\n");
      script(reply(1, envelope(diag("a.gon", 0, 0))));
      await save("a.gon");
      const before = problems();
      assert.strictEqual(before.length, 1);
      for (const r of [reply(2, "", "gon: invalid go.mod: x\n"), reply(1, ""), reply(0, "{")]) {
        script(r);
        await save("a.gon");
        assert.deepStrictEqual(problems(), before);
      }
      gonPath = path.join(root, "missing");
      await save("a.gon");
      assert.deepStrictEqual(problems(), before);
      assert.ok(output.includes("invalid go.mod: x"));
      assert.ok(output.includes("spawn error"));
    });

    await test("edits made while gon runs move the diagnostics", async () => {
      write("a.gon", "package p\n\nvar p !*int = nil\n");
      write("b.gon", "package p\n\nvar q !*int = nil\n");
      script(
        `setTimeout(() => { ${reply(1, envelope(diag("a.gon", 2, 14), diag("b.gon", 2, 14)))} }, 100);`
      );
      insert("b.gon", 0, 0, "// b, unsaved before the run\n\n");
      const done = save("a.gon");
      insert("a.gon", 1, 0, "\n");
      insert("a.gon", 3, 0, "  ");
      await done;
      assert.deepStrictEqual(problems(), [
        "a.gon:3:16-17 gon-check GN001",
        "b.gon:4:14-15 gon-check GN001",
      ]);
      setDirty("b.gon", false); // the editor and the disk agree again
      onSave(opened("b.gon"));
      await save("a.gon");
      assert.deepStrictEqual(problems()[1], "b.gon:2:14-15 gon-check GN001");
    });

    await test("a revert, a reload or a close forgets the edits", async () => {
      write("a.gon", "package p\n\nvar p !*int = nil\n");
      script(reply(1, envelope(diag("a.gon", 2, 14))));
      insert("a.gon", 0, 0, "\n");
      setDirty("a.gon", false);
      await save("a.gon");
      assert.deepStrictEqual(problems(), ["a.gon:2:14-15 gon-check GN001"]);
      insert("a.gon", 0, 0, "\n", false); // reloaded from disk: it stays clean
      await save("a.gon");
      assert.deepStrictEqual(problems(), ["a.gon:2:14-15 gon-check GN001"]);
      insert("a.gon", 0, 0, "// 1\n\n"); // only this edit is not on disk
      await save("a.gon");
      assert.deepStrictEqual(problems(), ["a.gon:4:14-15 gon-check GN001"]);
      setDirty("a.gon", false);
      insert("a.gon", 0, 0, "\n");
      onClose(doc("a.gon"));
      await save("a.gon");
      assert.deepStrictEqual(problems(), ["a.gon:2:14-15 gon-check GN001"]);
    });

    await test("a newer save of the same package wins", async () => {
      write("a.gon", "package p\n");
      write("b.gon", "package p\n");
      script(`setTimeout(() => { ${reply(1, envelope(diag("a.gon", 0, 0)))} }, 5000);`);
      const first = save("a.gon");
      script(reply(1, envelope(diag("b.gon", 0, 0))));
      await Promise.all([first, save("b.gon")]);
      assert.deepStrictEqual(problems(), ["b.gon:0:0-1 gon-check GN001"]);
    });

    await test("a test file is checked alone, without unreliable type errors", async () => {
      write("a_test.gon", "package p\n\nfunc f() {}\n");
      script(
        `if (base !== "a_test.gon") reply(2); else ${reply(1, envelope(diag("a_test.gon", 2, 0)), "gon: Go type error: /x/check.go:3:1: undefined: T\n")}`
      );
      await save("a_test.gon");
      assert.deepStrictEqual(problems(), ["a_test.gon:2:0-1 gon-check GN001"]);
      script(reply(1, "", `gon: parse error: parse error: ${file("a_test.gon")}:3:1: bad\n`));
      await save("a_test.gon");
      assert.deepStrictEqual(problems(), ["a_test.gon:2:0-11 go bad"]);
    });

    await test("a file outside the build is checked alone", async () => {
      const alone = reply(1, envelope(diag("a_windows.gon", 0, 0)));
      write("a_windows.gon", "package p\n");
      for (const pkg of [
        reply(0, envelope()),
        reply(2, "", "gon: build constraints exclude all Go files in p\n"),
      ]) {
        script(`if (base === "a_windows.gon") { ${alone} } else { ${pkg} }`);
        await save("a_windows.gon");
        assert.deepStrictEqual(problems(), ["a_windows.gon:0:0-1 gon-check GN001"]);
      }
      assert.strictEqual(output, "");
    });

    if (process.env.GON) {
      await test("real gon: a contract in a sibling file, a syntax error, the fix", async () => {
        gonPath = process.env.GON as string;
        write("go.mod", "module x\n\ngo 1.21\n");
        write("decl.gon", "package p\n\nfunc Need(p !*int) {}\n");
        write("use.gon", "package p\n\nfunc f() {\n\tNeed(nil)\n}\n");
        await save("use.gon");
        assert.deepStrictEqual(problems(), ["use.gon:3:6-7 gon-check GN001"]);
        write("decl.gon", "package p\n\nfunc Need(p *int) {}\n");
        await save("decl.gon");
        assert.deepStrictEqual(problems(), []);
        write("use.gon", "package p\n\nfunc f() {\n\tNeed(\n}\n");
        await save("use.gon");
        assert.ok(problems().length > 0);
        assert.ok(problems().every((p) => /^use\.gon:\d+:\d+-\d+ go /.test(p)), problems().join("\n"));
        write("use.gon", "package p\n\nfunc f() {\n\tNeed(nil)\n}\n");
        await save("use.gon");
        assert.deepStrictEqual(problems(), []);
      });
    }
    console.log("diagnostics tests done");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
