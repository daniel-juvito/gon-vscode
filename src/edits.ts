/**
 * Moves a range computed on the saved text to where that text is now, after
 * the edits made since the save. VS Code moves diagnostics that are already
 * shown, but not ones that arrive after the edit.
 */

export interface Pos {
  line: number;
  character: number;
}

export interface TextRange {
  start: Pos;
  end: Pos;
}

/** One replacement, in the coordinates of the text just before it. */
export interface Edit {
  range: TextRange;
  text: string;
}

function before(a: Pos, b: Pos): boolean {
  return a.line < b.line || (a.line === b.line && a.character < b.character);
}

function shiftPos(pos: Pos, edit: Edit): Pos {
  const { end } = edit.range;
  const lines = edit.text.split(/\r\n|\r|\n/);
  const lastLen = lines[lines.length - 1].length;
  const endLine = edit.range.start.line + lines.length - 1;
  const endChar =
    lines.length === 1 ? edit.range.start.character + lastLen : lastLen;
  return pos.line === end.line
    ? { line: endLine, character: endChar + pos.character - end.character }
    : { line: pos.line + endLine - end.line, character: pos.character };
}

/** The range after `edits` in order, or undefined when an edit changed its text. */
export function shiftRange(
  range: TextRange,
  edits: readonly Edit[]
): TextRange | undefined {
  let { start, end } = range;
  for (const edit of edits) {
    if (!before(edit.range.start, end)) {
      continue; // at or after the end
    }
    if (before(start, edit.range.end)) {
      return undefined; // overlaps
    }
    if (before(start, edit.range.start)) {
      return undefined; // inserted inside
    }
    start = shiftPos(start, edit);
    end = shiftPos(end, edit);
  }
  return { start, end };
}
