/**
 * Tokenizes with the engine VS Code uses.
 */

import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as oniguruma from "vscode-oniguruma";
import * as textmate from "vscode-textmate";

const GRAMMAR = path.join(__dirname, "..", "syntaxes", "gon.tmLanguage.json");

/** Per line, the [text, innermost scope] of every token. */
async function tokenizer(): Promise<(lines: string[]) => [string, string][][]> {
  const wasm = fs.readFileSync(require.resolve("vscode-oniguruma/release/onig.wasm"));
  await oniguruma.loadWASM(new Uint8Array(wasm).buffer);
  const registry = new textmate.Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (patterns: string[]) => new oniguruma.OnigScanner(patterns),
      createOnigString: (s: string) => new oniguruma.OnigString(s),
    }),
    loadGrammar: async () =>
      textmate.parseRawGrammar(fs.readFileSync(GRAMMAR, "utf8"), GRAMMAR),
  });
  const grammar = await registry.loadGrammar("source.gon");
  assert.ok(grammar);
  return (lines) => {
    let state = textmate.INITIAL;
    return lines.map((line) => {
      const result = grammar.tokenizeLine(line, state);
      state = result.ruleStack;
      return result.tokens.map((t): [string, string] => [
        line.slice(t.startIndex, t.endIndex),
        t.scopes[t.scopes.length - 1],
      ]);
    });
  };
}

export async function run(): Promise<void> {
  const tokenize = await tokenizer();
  const has = (line: [string, string][], text: string, scope: string): void =>
    assert.ok(
      line.some(([t, s]) => t === text && s === scope),
      `no ${text} as ${scope} in ${JSON.stringify(line)}`
    );

  for (const rune of [`'"'`, "'`'", "'a'", "'\\''", "'\\\\'", "'\\n'", "'\\x41'", "'\\u00e9'", "'\\101'", "'é'"]) {
    const [first, second] = tokenize([`r := ${rune}`, "return nil"]);
    has(first, rune, "string.quoted.single.gon");
    has(second, "return", "keyword.control.gon");
    has(second, "nil", "constant.language.gon");
    console.log(`ok  - rune ${rune} ends on its line`);
  }

  const [ops] = tokenize(["if a != b && c == d || e <= f {"]);
  for (const op of ["!=", "==", "<="]) {
    has(ops, op, "keyword.operator.comparison.gon");
  }
  console.log("ok  - comparison operators are one token");

  const [decl, not] = tokenize(["var p !*T = q", "ok := !done"]);
  has(decl, "!", "keyword.operator.nonnil.gon");
  has(decl, "=", "keyword.operator.assignment.gon");
  has(not, ":=", "keyword.operator.assignment.gon");
  console.log("ok  - the ! mark and assignments keep their scopes");

  const [raw, inside] = tokenize(["s := `a", "it's \" raw`"]);
  has(raw, "`", "string.quoted.raw.gon");
  assert.ok(inside.every(([, s]) => s === "string.quoted.raw.gon"));
  console.log("ok  - quotes inside a raw string stay in it");
  console.log("grammar tests done");
}
