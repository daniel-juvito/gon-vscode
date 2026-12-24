/**
 * Go errors that `gon check --json` reports on stderr.
 *
 * Protocol v1 has no entry for a Go parse, type or package error: the run is
 * exit 1 and stderr explains it (docs/diagnostic-protocol-v1.md §7). The forms:
 *
 *   gon: Go type error: /abs/pkg/a.go:4:2: undefined: zz      (a.go is a.gon)
 *   gon: Go type error: -: found packages a (x.go) and b (y.go) in /abs/pkg
 *   gon: parse error: parse error: /abs/pkg/a.gon:3:18: missing parameter type
 *   gon: invalid build constraint in /abs/pkg/a.gon: missing close paren
 *
 * Only the line is used. The column counts in the Go text that Gon checked,
 * where the contract `!` marks are removed, so it is not a .gon column.
 */

export interface GoError {
  kind: "parse" | "type" | "constraint";
  /** Path as printed; undefined when the error has no position. */
  file?: string;
  /** Zero-based line; undefined when the error has no line. */
  line?: number;
  message: string;
}

const PREFIXES: [string, GoError["kind"]][] = [
  ["gon: Go type error: ", "type"],
  ["gon: parse error: parse error: ", "parse"],
  ["gon: parse error: ", "parse"],
];
const CONSTRAINT = /^gon: invalid build constraint in (.+?\.gon): (.*)$/;
const POSITION = /^(.+?):(\d+)(?::\d+)?: (.*)$/s;

export function parseGoErrors(stderr: string): GoError[] {
  const out: GoError[] = [];
  let last: GoError | undefined;
  for (const text of stderr.split(/\r?\n/)) {
    const constraint = CONSTRAINT.exec(text);
    if (constraint) {
      last = { kind: "constraint", file: constraint[1], message: constraint[2] };
      out.push(last);
      continue;
    }
    const prefix = PREFIXES.find(([p]) => text.startsWith(p));
    if (prefix) {
      const body = text.slice(prefix[0].length);
      const pos = POSITION.exec(body);
      last = pos
        ? {
            kind: prefix[1],
            file: pos[1],
            line: Math.max(0, Number(pos[2]) - 1),
            message: pos[3].trim(),
          }
        : { kind: prefix[1], message: body.replace(/^-: /, "").trim() };
      out.push(last);
      continue;
    }
    if (text.startsWith("gon: ")) {
      last = undefined;
    } else if (last && text.trim()) {
      // A Go message can span lines.
      last.message += `\n${text.trim()}`;
    }
  }
  return out;
}
