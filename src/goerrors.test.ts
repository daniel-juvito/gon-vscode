/**
 * Go errors on stderr. The texts are what gon v1.33.0 prints.
 */

import * as assert from "assert";
import { parseGoErrors } from "./goerrors";

function test(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`ok  - ${name}`);
  } catch (e) {
    console.error(`FAIL - ${name}`);
    throw e;
  }
}

test("Go type error with a position", () => {
  assert.deepStrictEqual(
    parseGoErrors("gon: Go type error: /p/v.go:4:2: undefined: zz\n"),
    [{ kind: "type", file: "/p/v.go", line: 3, message: "undefined: zz" }]
  );
});

test("Go type error without a position", () => {
  assert.deepStrictEqual(
    parseGoErrors("gon: Go type error: -: found packages a (t.go) and b (v.go) in /p\n"),
    [{ kind: "type", message: "found packages a (t.go) and b (v.go) in /p" }]
  );
});

test("parse error of a file checked alone", () => {
  assert.deepStrictEqual(
    parseGoErrors(
      "gon: parse error: parse error: /p/v.gon:3:18: missing parameter type (and 5 more errors)\n"
    ),
    [
      {
        kind: "parse",
        file: "/p/v.gon",
        line: 2,
        message: "missing parameter type (and 5 more errors)",
      },
    ]
  );
});

test("malformed build constraint", () => {
  assert.deepStrictEqual(
    parseGoErrors(
      "gon: invalid build constraint in /p/v.gon: parsing //go:build line: missing close paren\n"
    ),
    [
      {
        kind: "constraint",
        file: "/p/v.gon",
        message: "parsing //go:build line: missing close paren",
      },
    ]
  );
});

test("Windows path", () => {
  const [e] = parseGoErrors("gon: Go type error: C:\\p\\v.go:4:2: undefined: zz\r\n");
  assert.strictEqual(e.file, "C:\\p\\v.go");
  assert.strictEqual(e.line, 3);
});

test("continuation lines belong to the error before them", () => {
  const errors = parseGoErrors(
    "gon: Go type error: /p/v.go:4:2: not enough arguments\n\thave ()\n\twant (*int)\ngon: warning: x\n\tother\n"
  );
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0].message, "not enough arguments\nhave ()\nwant (*int)");
});

test("other output is not a Go error", () => {
  assert.deepStrictEqual(parseGoErrors(""), []);
  assert.deepStrictEqual(parseGoErrors("gon: invalid go.mod: x\n"), []);
});

console.log("goerrors tests done");
