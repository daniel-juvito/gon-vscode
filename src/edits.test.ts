/**
 * Ranges on the saved text, moved by the edits made since the save.
 */

import * as assert from "assert";
import { Edit, shiftRange, TextRange } from "./edits";

function test(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`ok  - ${name}`);
  } catch (e) {
    console.error(`FAIL - ${name}`);
    throw e;
  }
}

function range(l1: number, c1: number, l2: number, c2: number): TextRange {
  return { start: { line: l1, character: c1 }, end: { line: l2, character: c2 } };
}

function edit(l1: number, c1: number, l2: number, c2: number, text: string): Edit {
  return { range: range(l1, c1, l2, c2), text };
}

const target = range(3, 10, 3, 13);

test("no edits", () => {
  assert.deepStrictEqual(shiftRange(target, []), target);
});

test("lines inserted and deleted above", () => {
  assert.deepStrictEqual(shiftRange(target, [edit(0, 0, 0, 0, "a\nb\n")]), range(5, 10, 5, 13));
  assert.deepStrictEqual(shiftRange(target, [edit(0, 0, 0, 0, "a\r\nb\r\n")]), range(5, 10, 5, 13));
  assert.deepStrictEqual(shiftRange(target, [edit(0, 0, 2, 0, "")]), range(1, 10, 1, 13));
});

test("text changed earlier on the same line", () => {
  assert.deepStrictEqual(shiftRange(target, [edit(3, 2, 3, 4, "abcde")]), range(3, 13, 3, 16));
  assert.deepStrictEqual(shiftRange(target, [edit(3, 4, 3, 4, "\n  ")]), range(4, 8, 4, 11));
  assert.deepStrictEqual(shiftRange(target, [edit(3, 10, 3, 10, "xy")]), range(3, 12, 3, 15));
});

test("edits after the range leave it", () => {
  assert.deepStrictEqual(shiftRange(target, [edit(3, 13, 3, 13, "x\n")]), target);
  assert.deepStrictEqual(shiftRange(target, [edit(7, 0, 9, 0, "")]), target);
});

test("an edit of the range itself drops it", () => {
  assert.strictEqual(shiftRange(target, [edit(3, 11, 3, 12, "z")]), undefined);
  assert.strictEqual(shiftRange(target, [edit(3, 11, 3, 11, "z")]), undefined);
  assert.strictEqual(shiftRange(target, [edit(0, 0, 9, 0, "")]), undefined);
});

test("edits apply in order", () => {
  assert.deepStrictEqual(
    shiftRange(target, [edit(0, 0, 0, 0, "\n"), edit(4, 0, 4, 1, "")]),
    range(4, 9, 4, 12)
  );
});

console.log("edits tests done");
