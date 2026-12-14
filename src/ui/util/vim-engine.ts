import type { VimEditor } from "./vim-editor";

export type VimMode = "insert" | "normal" | "visual" | "visual-line";

type Operator = "delete" | "change";
type TextObjectModifier = "i" | "a";
type MotionKind = "exclusive" | "inclusive" | "linewise";
type CharClass = "space" | "word" | "punct";

interface MotionResult {
  target: number;
  kind: MotionKind;
  alreadyMoved?: boolean;
  /** True when the motion is a no-op on an empty line (e.g. $ / g_ / g$). */
  emptyLineNoop?: boolean;
}

interface TextObjectRange {
  start: number;
  end: number;
  /** For `ap` at EOF with leading blank lines, delete can trim the preceding newline. */
  trimPrecedingNewlineOnDeleteAtEof?: boolean;
}

interface LineSpan {
  start: number;
  end: number;
  fullEnd: number;
  blank: boolean;
}

type PendingCommand =
  | { type: "idle" }
  | { type: "count"; digits: string }
  | { type: "operator"; operator: Operator; count: number; hasCount: boolean; digits: string }
  | {
      type: "operator-g";
      operator: Operator;
      count: number;
      hasExplicitCount: boolean;
      label: string;
    }
  | {
      type: "operator-text-object";
      operator: Operator;
      count: number;
      modifier: TextObjectModifier;
      label: string;
    }
  | { type: "g"; count: number; hasExplicitCount: boolean }
  | { type: "text-object"; count: number; modifier: TextObjectModifier; hasExplicitCount: boolean };

export interface VimState {
  mode: VimMode;
  pending: PendingCommand;
  /** Anchor offset for visual selections. Always defined while mode is visual or visual-line. */
  anchor?: number;
}

export interface VimKeyEvent {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  option?: boolean;
  shift?: boolean;
  preventDefault?: () => void;
}

export interface VimStatus {
  mode: VimMode;
  pending: string;
}

export const initialVimState: VimState = { mode: "insert", pending: { type: "idle" } };

const idle: PendingCommand = { type: "idle" };

const OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
};

const CLOSE_TO_OPEN: Readonly<Record<string, string>> = {
  ")": "(",
  "]": "[",
  "}": "{",
};

const DELIMITER_TEXT_OBJECTS: Readonly<Record<string, readonly [string, string]>> = {
  "(": ["(", ")"],
  ")": ["(", ")"],
  b: ["(", ")"],
  "[": ["[", "]"],
  "]": ["[", "]"],
  "{": ["{", "}"],
  "}": ["{", "}"],
  B: ["{", "}"],
  "<": ["<", ">"],
  ">": ["<", ">"],
};

function state(mode: VimMode, pending: PendingCommand = idle, anchor?: number): VimState {
  return anchor === undefined ? { mode, pending } : { mode, pending, anchor };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

function keyValue(event: VimKeyEvent): string {
  if (event.sequence && event.sequence.length === 1 && event.sequence >= " ") return event.sequence;
  return event.name ?? "";
}

function isDigit(key: string): boolean {
  return key >= "0" && key <= "9";
}

function isPrintableKey(key: string): boolean {
  return key.length === 1 && key >= " ";
}

function isWhitespace(ch: string): boolean {
  return /\s/.test(ch);
}

function isHorizontalSpace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

function charClass(ch: string, bigWord: boolean): CharClass {
  if (isWhitespace(ch)) return "space";
  if (bigWord) return "word";
  return /\w/.test(ch) ? "word" : "punct";
}

/**
 * True when the event should be interpreted as Escape: the literal Escape key,
 * or Ctrl+[ (the canonical Vim alias that terminals also emit as ESC).
 */
function isEscapeEvent(event: VimKeyEvent): boolean {
  if (event.name === "escape") return true;
  if (event.ctrl && (event.name === "[" || event.sequence === "\u001b")) return true;
  return false;
}

function countFromDigits(digits: string): number {
  const parsed = Number.parseInt(digits, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function lineStart(text: string, offset: number): number {
  return text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
}

function lineEnd(text: string, offset: number): number {
  const end = text.indexOf("\n", offset);
  return end === -1 ? text.length : end;
}

function nextLineStart(text: string, offset: number): number {
  const end = text.indexOf("\n", offset);
  return end === -1 ? text.length : end + 1;
}

function firstNonBlank(text: string, offset: number): number {
  const start = lineStart(text, offset);
  const end = lineEnd(text, offset);
  let pos = start;
  while (pos < end && isHorizontalSpace(text[pos])) pos++;
  if (pos < end) return pos;
  return end > start ? end - 1 : start;
}

function firstNonBlankForInsert(text: string, offset: number): number {
  const start = lineStart(text, offset);
  const end = lineEnd(text, offset);
  let pos = start;
  while (pos < end && isHorizontalSpace(text[pos])) pos++;
  return pos;
}

function lastNonBlank(text: string, offset: number): number {
  const start = lineStart(text, offset);
  const end = lineEnd(text, offset);
  if (end <= start) return start;
  let pos = end - 1;
  while (pos > start && isHorizontalSpace(text[pos])) pos--;
  return pos;
}

function lineStartByNumber(text: string, lineNumber: number): number {
  const targetLine = Math.max(1, lineNumber);
  let line = 1;
  let offset = 0;
  while (line < targetLine) {
    const nl = text.indexOf("\n", offset);
    if (nl === -1) break;
    offset = nl + 1;
    line++;
  }
  return offset;
}

function advanceLineStart(text: string, offset: number, delta: number): number {
  let current = lineStart(text, clamp(offset, 0, text.length));
  for (let i = 0; i < delta; i++) {
    const nl = text.indexOf("\n", current);
    if (nl === -1) break;
    current = nl + 1;
  }
  return current;
}

function getLines(text: string): LineSpan[] {
  const lines: LineSpan[] = [];
  let start = 0;
  while (true) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) {
      lines.push({ start, end: text.length, fullEnd: text.length, blank: start === text.length });
      break;
    }
    lines.push({ start, end: nl, fullEnd: nl + 1, blank: start === nl });
    start = nl + 1;
  }
  return lines;
}

function lineIndexAt(lines: readonly LineSpan[], offset: number): number {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (offset <= line.end || i === lines.length - 1) return i;
  }
  return 0;
}

function moveVertical(text: string, offset: number, direction: -1 | 1, count: number): number {
  const clamped = clamp(offset, 0, text.length);
  let currentStart = lineStart(text, clamped);
  const desiredColumn = clamped - currentStart;
  let moved = false;

  for (let i = 0; i < count; i++) {
    if (direction < 0) {
      if (currentStart === 0) break;
      currentStart = lineStart(text, currentStart - 1);
      moved = true;
    } else {
      const nl = text.indexOf("\n", currentStart);
      if (nl === -1) break;
      currentStart = nl + 1;
      moved = true;
    }
  }

  if (!moved) return clamped;
  const targetEnd = lineEnd(text, currentStart);
  const maxCol = targetEnd > currentStart ? targetEnd - currentStart - 1 : 0;
  return currentStart + Math.min(desiredColumn, maxCol);
}

function moveHorizontal(text: string, offset: number, direction: -1 | 1, count: number, forOperator: boolean): number {
  const clamped = clamp(offset, 0, text.length);
  const start = lineStart(text, clamped);
  const end = lineEnd(text, clamped);
  if (direction < 0) {
    return Math.max(start, clamped - count);
  }
  if (forOperator) {
    return Math.min(end, clamped + count);
  }
  const maxPos = Math.max(clamped, end > start ? end - 1 : start);
  return Math.min(maxPos, clamped + count);
}

function moveWordForward(text: string, offset: number, count: number, bigWord: boolean): number {
  let cursor = clamp(offset, 0, text.length);
  for (let i = 0; i < count; i++) {
    if (cursor >= text.length) break;
    const cls = charClass(text[cursor], bigWord);
    if (cls !== "space") {
      while (cursor < text.length && charClass(text[cursor], bigWord) === cls) cursor++;
    }
    let crossedNewline = false;
    while (cursor < text.length && isWhitespace(text[cursor])) {
      if (text[cursor] === "\n") {
        if (crossedNewline) break;
        crossedNewline = true;
      }
      cursor++;
    }
  }
  return cursor;
}

function moveWordForwardForDelete(text: string, offset: number, count: number, bigWord: boolean): number {
  let cursor = clamp(offset, 0, text.length);
  for (let i = 0; i < count; i++) {
    if (cursor >= text.length) break;
    const isLastStep = i === count - 1;
    const cls = charClass(text[cursor], bigWord);
    if (cls !== "space") {
      while (cursor < text.length && charClass(text[cursor], bigWord) === cls) cursor++;
    }
    const afterWord = cursor;
    let crossedNewline = false;
    while (cursor < text.length && isWhitespace(text[cursor])) {
      if (text[cursor] === "\n") {
        if (isLastStep && cls !== "space") {
          return lineEnd(text, afterWord);
        }
        if (crossedNewline) break;
        crossedNewline = true;
      }
      cursor++;
    }
  }
  return cursor;
}

function moveWordBackward(text: string, offset: number, count: number, bigWord: boolean): number {
  let cursor = clamp(offset, 0, text.length);
  for (let i = 0; i < count; i++) {
    if (cursor <= 0) break;
    cursor--;
    while (cursor > 0 && isWhitespace(text[cursor])) {
      if (text[cursor] === "\n" && text[cursor - 1] === "\n") break;
      cursor--;
    }
    if (!isWhitespace(text[cursor])) {
      const cls = charClass(text[cursor], bigWord);
      while (cursor > 0 && charClass(text[cursor - 1], bigWord) === cls) cursor--;
    }
  }
  return cursor;
}

function moveWordEndForward(text: string, offset: number, count: number, bigWord: boolean): number {
  if (text.length === 0) return 0;
  const initial = clamp(offset, 0, text.length);
  let cursor = initial;
  for (let i = 0; i < count; i++) {
    if (cursor >= text.length - 1) break;
    cursor++;
    while (cursor < text.length && isWhitespace(text[cursor])) cursor++;
    if (cursor >= text.length) {
      cursor = Math.max(initial, text.length - 1);
      break;
    }
    const cls = charClass(text[cursor], bigWord);
    while (cursor + 1 < text.length && charClass(text[cursor + 1], bigWord) === cls) cursor++;
  }
  return cursor;
}

function moveWordEndForChange(text: string, offset: number, count: number, bigWord: boolean): number {
  let cursor = clamp(offset, 0, text.length - 1);
  const cls = charClass(text[cursor], bigWord);
  while (cursor + 1 < text.length && charClass(text[cursor + 1], bigWord) === cls) cursor++;
  if (count > 1) {
    return moveWordEndForward(text, cursor, count - 1, bigWord);
  }
  return cursor;
}

function moveWordEndBackward(text: string, offset: number, count: number, bigWord: boolean): number {
  let cursor = clamp(offset, 0, text.length);
  for (let i = 0; i < count; i++) {
    if (cursor <= 0) break;
    if (cursor >= text.length) {
      cursor = text.length - 1;
    } else {
      const cls = charClass(text[cursor], bigWord);
      if (cls !== "space") {
        while (cursor >= 0 && charClass(text[cursor], bigWord) === cls) cursor--;
      }
    }
    while (cursor >= 0 && isWhitespace(text[cursor])) cursor--;
    if (cursor < 0) {
      cursor = 0;
      break;
    }
  }
  return cursor;
}

function moveMatchingDelimiter(text: string, offset: number): number | null {
  if (text.length === 0) return null;
  const clamped = clamp(offset, 0, text.length);
  const end = lineEnd(text, clamped);
  let pos = -1;

  for (let i = clamped; i < end; i++) {
    const ch = text[i];
    if (ch in OPEN_TO_CLOSE || ch in CLOSE_TO_OPEN) {
      pos = i;
      break;
    }
  }
  if (pos === -1) return null;

  const ch = text[pos];
  if (ch in OPEN_TO_CLOSE) {
    const closeChar = OPEN_TO_CLOSE[ch];
    let depth = 1;
    for (let i = pos + 1; i < text.length; i++) {
      if (text[i] === ch) depth++;
      else if (text[i] === closeChar) {
        depth--;
        if (depth === 0) return i;
      }
    }
    return null;
  }

  const openChar = CLOSE_TO_OPEN[ch];
  let depth = 1;
  for (let i = pos - 1; i >= 0; i--) {
    if (text[i] === ch) depth++;
    else if (text[i] === openChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return null;
}

function moveParagraphForward(text: string, offset: number, count: number): number {
  if (text.length === 0) return 0;
  const lines = getLines(text);
  let lineIdx = lineIndexAt(lines, clamp(offset, 0, text.length));

  for (let step = 0; step < count; step++) {
    while (lineIdx < lines.length && lines[lineIdx].blank) lineIdx++;
    while (lineIdx < lines.length && !lines[lineIdx].blank) lineIdx++;
    if (lineIdx >= lines.length) return text.length;
  }
  return lines[lineIdx].start;
}

function moveParagraphBackward(text: string, offset: number, count: number): number {
  if (text.length === 0) return 0;
  const lines = getLines(text);
  let lineIdx = lineIndexAt(lines, clamp(offset, 0, text.length));

  for (let step = 0; step < count; step++) {
    if (lineIdx === 0) return 0;
    if (lines[lineIdx].blank) {
      while (lineIdx > 0 && lines[lineIdx].blank) lineIdx--;
      while (lineIdx > 0 && !lines[lineIdx].blank) lineIdx--;
    } else {
      lineIdx--;
      if (!lines[lineIdx].blank) {
        while (lineIdx > 0 && !lines[lineIdx].blank) lineIdx--;
      }
    }
    if (lineIdx === 0 && !lines[0].blank) return 0;
  }
  return lines[lineIdx].start;
}

function resolveWordTextObject(
  text: string,
  offset: number,
  modifier: TextObjectModifier,
  count: number,
  bigWord: boolean,
): TextObjectRange | null {
  if (text.length === 0) return null;
  const pos = clamp(offset, 0, text.length - 1);
  const cls = charClass(text[pos], bigWord);
  let start = pos;
  let end = pos + 1;

  if (cls === "space") {
    if (text[pos] === "\n") {
      return { start: pos, end: pos + 1 };
    }
    while (start > 0 && isHorizontalSpace(text[start - 1])) start--;
    while (end < text.length && isHorizontalSpace(text[end])) end++;
    if (modifier === "a") {
      if (end < text.length && !isWhitespace(text[end])) {
        const nextCls = charClass(text[end], bigWord);
        while (end < text.length && charClass(text[end], bigWord) === nextCls) end++;
      }
    }
  } else {
    while (start > 0 && charClass(text[start - 1], bigWord) === cls) start--;
    while (end < text.length && charClass(text[end], bigWord) === cls) end++;
    if (modifier === "a") {
      const lStart = lineStart(text, start);
      if (end < text.length && isHorizontalSpace(text[end])) {
        while (end < text.length && isHorizontalSpace(text[end])) end++;
      } else if (start > lStart && isHorizontalSpace(text[start - 1])) {
        while (start > lStart && isHorizontalSpace(text[start - 1])) start--;
      }
    }
  }

  for (let i = 1; i < count && end < text.length; i++) {
    if (modifier === "i") {
      const nextCls = charClass(text[end], bigWord);
      if (nextCls === "space") {
        if (text[end] === "\n") {
          end++;
        } else {
          while (end < text.length && isHorizontalSpace(text[end])) end++;
        }
      } else {
        while (end < text.length && charClass(text[end], bigWord) === nextCls) end++;
      }
    } else {
      while (end < text.length && isHorizontalSpace(text[end])) end++;
      if (end < text.length && !isWhitespace(text[end])) {
        const nextCls = charClass(text[end], bigWord);
        while (end < text.length && charClass(text[end], bigWord) === nextCls) end++;
        while (end < text.length && isHorizontalSpace(text[end])) end++;
      }
    }
  }

  return { start, end };
}

function isEscaped(text: string, lineStartOffset: number, pos: number): boolean {
  let slashes = 0;
  for (let i = pos - 1; i >= lineStartOffset && text[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

function resolveQuoteTextObject(
  text: string,
  offset: number,
  quote: string,
  modifier: TextObjectModifier,
): TextObjectRange | null {
  const clamped = clamp(offset, 0, text.length);
  const lStart = lineStart(text, clamped);
  const lEnd = lineEnd(text, clamped);
  const positions: number[] = [];

  for (let i = lStart; i < lEnd; i++) {
    if (text[i] === quote && !isEscaped(text, lStart, i)) {
      positions.push(i);
    }
  }
  if (positions.length < 2) return null;

  let chosen: readonly [number, number] | null = null;
  for (let i = 0; i + 1 < positions.length; i += 2) {
    const open = positions[i];
    const close = positions[i + 1];
    if (open <= clamped && clamped <= close) {
      chosen = [open, close];
      break;
    }
  }
  if (!chosen) {
    for (let i = 0; i + 1 < positions.length; i += 2) {
      const open = positions[i];
      const close = positions[i + 1];
      if (open > clamped) {
        chosen = [open, close];
        break;
      }
    }
  }
  if (!chosen) return null;

  const [open, close] = chosen;
  return modifier === "i" ? { start: open + 1, end: close } : { start: open, end: close + 1 };
}

function resolveDelimiterTextObject(
  text: string,
  offset: number,
  openChar: string,
  closeChar: string,
  modifier: TextObjectModifier,
  count: number,
): TextObjectRange | null {
  const clamped = clamp(offset, 0, text.length);
  const pairs: Array<{ open: number; close: number }> = [];
  const stack: number[] = [];

  for (let i = 0; i < text.length; i++) {
    if (text[i] === openChar) {
      stack.push(i);
    } else if (text[i] === closeChar && stack.length > 0) {
      const open = stack.pop();
      if (open !== undefined) pairs.push({ open, close: i });
    }
  }

  const enclosing = pairs
    .filter((pair) => pair.open <= clamped && clamped <= pair.close)
    .sort((a, b) => a.close - a.open - (b.close - b.open));

  let target = enclosing[count - 1];
  if (!target && enclosing.length === 0 && count === 1) {
    const lEnd = lineEnd(text, clamped);
    target = pairs.filter((pair) => pair.open > clamped && pair.open < lEnd).sort((a, b) => a.open - b.open)[0];
  }
  if (!target) return null;

  return modifier === "i"
    ? { start: target.open + 1, end: target.close }
    : { start: target.open, end: target.close + 1 };
}

function resolveParagraphTextObject(
  text: string,
  offset: number,
  modifier: TextObjectModifier,
  count: number,
): TextObjectRange | null {
  if (text.length === 0) return null;
  const lines = getLines(text);
  const current = lineIndexAt(lines, clamp(offset, 0, text.length));
  const isBlank = lines[current].blank;

  let first = current;
  let last = current;
  while (first > 0 && lines[first - 1].blank === isBlank) first--;
  while (last + 1 < lines.length && lines[last + 1].blank === isBlank) last++;

  for (let step = 1; step < count && last + 1 < lines.length; step++) {
    last++;
    const nextBlank = lines[last].blank;
    while (last + 1 < lines.length && lines[last + 1].blank === nextBlank) last++;
  }

  let trimPrecedingNewlineOnDeleteAtEof = false;
  if (modifier === "a") {
    if (!isBlank) {
      if (last + 1 < lines.length && lines[last + 1].blank) {
        while (last + 1 < lines.length && lines[last + 1].blank) last++;
      } else if (first > 0 && lines[first - 1].blank) {
        while (first > 0 && lines[first - 1].blank) first--;
        trimPrecedingNewlineOnDeleteAtEof = true;
      }
    } else if (last + 1 < lines.length) {
      while (last + 1 < lines.length && !lines[last + 1].blank) last++;
    }
  }

  return {
    start: lines[first].start,
    end: lines[last].fullEnd,
    trimPrecedingNewlineOnDeleteAtEof,
  };
}

function resolveTextObject(
  text: string,
  offset: number,
  modifier: TextObjectModifier,
  objectKey: string,
  count: number,
): TextObjectRange | null {
  if (objectKey === "w") return resolveWordTextObject(text, offset, modifier, count, false);
  if (objectKey === "W") return resolveWordTextObject(text, offset, modifier, count, true);
  if (objectKey === '"' || objectKey === "'" || objectKey === "`") {
    return resolveQuoteTextObject(text, offset, objectKey, modifier);
  }
  const delim = DELIMITER_TEXT_OBJECTS[objectKey];
  if (delim) {
    return resolveDelimiterTextObject(text, offset, delim[0], delim[1], modifier, count);
  }
  if (objectKey === "p") {
    return resolveParagraphTextObject(text, offset, modifier, count);
  }
  return null;
}

function resolveMotion(
  editor: VimEditor,
  text: string,
  cursor: number,
  motion: string,
  count: number,
  hasExplicitCount: boolean,
  forOperator: boolean,
): MotionResult | null {
  switch (motion) {
    case "h":
    case "left":
      return { target: moveHorizontal(text, cursor, -1, count, forOperator), kind: "exclusive" };
    case "l":
    case "right":
      return { target: moveHorizontal(text, cursor, 1, count, forOperator), kind: "exclusive" };
    case "j":
    case "down":
      return { target: moveVertical(text, cursor, 1, count), kind: "linewise" };
    case "k":
    case "up":
      return { target: moveVertical(text, cursor, -1, count), kind: "linewise" };
    case "w":
      return { target: moveWordForward(text, cursor, count, false), kind: "exclusive" };
    case "W":
      return { target: moveWordForward(text, cursor, count, true), kind: "exclusive" };
    case "b":
      return { target: moveWordBackward(text, cursor, count, false), kind: "exclusive" };
    case "B":
      return { target: moveWordBackward(text, cursor, count, true), kind: "exclusive" };
    case "e":
      return { target: moveWordEndForward(text, cursor, count, false), kind: "inclusive" };
    case "E":
      return { target: moveWordEndForward(text, cursor, count, true), kind: "inclusive" };
    case "0":
      return { target: lineStart(text, cursor), kind: "exclusive" };
    case "^":
      return { target: firstNonBlank(text, cursor), kind: "exclusive" };
    case "$": {
      const targetLineStart = advanceLineStart(text, cursor, count - 1);
      const targetLineEnd = lineEnd(text, targetLineStart);
      const empty = targetLineEnd === targetLineStart;
      const atLineEnd = count === 1 && cursor >= targetLineEnd;
      return {
        target: empty ? targetLineStart : targetLineEnd - 1,
        kind: "inclusive",
        emptyLineNoop: (count === 1 && empty) || (forOperator && atLineEnd),
      };
    }
    case "G":
      if (hasExplicitCount) {
        return { target: firstNonBlank(text, lineStartByNumber(text, count)), kind: "linewise" };
      }
      return { target: text.length, kind: "linewise" };
    case "%": {
      const target = moveMatchingDelimiter(text, cursor);
      return target === null ? null : { target, kind: "inclusive" };
    }
    case "{":
      return { target: moveParagraphBackward(text, cursor, count), kind: "exclusive" };
    case "}":
      return { target: moveParagraphForward(text, cursor, count), kind: "exclusive" };
    default:
      return null;
  }
}

function resolveGMotion(
  editor: VimEditor,
  text: string,
  cursor: number,
  key: string,
  count: number,
  hasExplicitCount: boolean,
  forOperator: boolean,
): MotionResult | null {
  switch (key) {
    case "g":
      return {
        target: firstNonBlank(text, hasExplicitCount ? lineStartByNumber(text, count) : 0),
        kind: "linewise",
      };
    case "e":
      return { target: moveWordEndBackward(text, cursor, count, false), kind: "inclusive" };
    case "E":
      return { target: moveWordEndBackward(text, cursor, count, true), kind: "inclusive" };
    case "_": {
      const targetLineStart = advanceLineStart(text, cursor, count - 1);
      const targetLineEnd = lineEnd(text, targetLineStart);
      const empty = targetLineEnd === targetLineStart;
      return {
        target: lastNonBlank(text, targetLineStart),
        kind: "inclusive",
        emptyLineNoop: count === 1 && empty,
      };
    }
    case "j":
    case "down": {
      const visualTarget = editor.moveVisualLine?.(1, count);
      if (visualTarget !== null && visualTarget !== undefined) {
        return { target: visualTarget, kind: "exclusive", alreadyMoved: true };
      }
      return { target: moveVertical(text, cursor, 1, count), kind: "exclusive" };
    }
    case "k":
    case "up": {
      const visualTarget = editor.moveVisualLine?.(-1, count);
      if (visualTarget !== null && visualTarget !== undefined) {
        return { target: visualTarget, kind: "exclusive", alreadyMoved: true };
      }
      return { target: moveVertical(text, cursor, -1, count), kind: "exclusive" };
    }
    case "0": {
      const sol = editor.visualLineBoundary?.("start");
      return {
        target: sol !== null && sol !== undefined ? sol : lineStart(text, cursor),
        kind: "exclusive",
      };
    }
    case "^": {
      const sol = editor.visualLineBoundary?.("start");
      const eol = editor.visualLineBoundary?.("end");
      if (sol !== null && sol !== undefined && eol !== null && eol !== undefined) {
        let pos = sol;
        while (pos < eol && isHorizontalSpace(text[pos])) pos++;
        return { target: pos < eol ? pos : eol > sol ? eol - 1 : sol, kind: "exclusive" };
      }
      return { target: firstNonBlank(text, cursor), kind: "exclusive" };
    }
    case "$": {
      let alreadyMoved = false;
      if (count > 1) {
        const moved = editor.moveVisualLine?.(1, count - 1);
        if (moved !== null && moved !== undefined) {
          alreadyMoved = true;
        }
      }
      const sol = editor.visualLineBoundary?.("start");
      const eol = editor.visualLineBoundary?.("end");
      if (sol !== null && sol !== undefined && eol !== null && eol !== undefined) {
        const empty = eol <= sol;
        const atLineEnd = !alreadyMoved && cursor >= eol;
        return {
          target: empty ? sol : eol - 1,
          kind: "inclusive",
          emptyLineNoop: (!alreadyMoved && empty) || (forOperator && atLineEnd),
        };
      }
      const targetLineStart = advanceLineStart(text, cursor, count - 1);
      const targetLineEnd = lineEnd(text, targetLineStart);
      const empty = targetLineEnd === targetLineStart;
      const atLineEnd = count === 1 && cursor >= targetLineEnd;
      return {
        target: empty ? targetLineStart : targetLineEnd - 1,
        kind: "inclusive",
        emptyLineNoop: (count === 1 && empty) || (forOperator && atLineEnd),
      };
    }
    default:
      return null;
  }
}

function lineRange(text: string, offset: number, count: number): { start: number; end: number; cursor: number } {
  const start = lineStart(text, offset);
  let end = start;
  for (let i = 0; i < count; i++) {
    if (end >= text.length) {
      end = text.length;
      break;
    }
    const next = text.indexOf("\n", end);
    end = next === -1 ? text.length : next + 1;
  }
  return { start, end, cursor: Math.min(start, Math.max(0, text.length - (end - start))) };
}

function applyLineOperator(editor: VimEditor, operator: Operator, count: number): VimState {
  const text = editor.text();
  const range = lineRange(text, editor.cursor(), count);
  if (operator === "delete" && range.end === text.length && range.start > 0) {
    editor.replaceRange(range.start - 1, range.end, "");
    const nextText = editor.text();
    editor.setCursor(firstNonBlank(nextText, lineStart(nextText, nextText.length)));
    return state("normal");
  }
  editor.replaceRange(range.start, range.end, "");
  editor.setCursor(range.cursor);
  return state(operator === "change" ? "insert" : "normal");
}

function applyLinewiseMotionOperator(
  editor: VimEditor,
  operator: Operator,
  text: string,
  cursor: number,
  target: number,
): VimState {
  const lowLineStart = lineStart(text, Math.min(cursor, target));
  const highLineStart = lineStart(text, Math.max(cursor, target));
  const highLineEnd = lineEnd(text, highLineStart);

  if (highLineEnd < text.length) {
    editor.replaceRange(lowLineStart, highLineEnd + 1, "");
    editor.setCursor(lowLineStart);
    return state(operator === "change" ? "insert" : "normal");
  }

  if (operator === "delete" && lowLineStart > 0) {
    editor.replaceRange(lowLineStart - 1, text.length, "");
    const nextText = editor.text();
    editor.setCursor(firstNonBlank(nextText, lineStart(nextText, nextText.length)));
    return state("normal");
  }

  editor.replaceRange(lowLineStart, text.length, "");
  editor.setCursor(lowLineStart);
  return state(operator === "change" ? "insert" : "normal");
}

function applyMotionOperatorResult(
  editor: VimEditor,
  operator: Operator,
  text: string,
  cursor: number,
  motionResult: MotionResult,
): VimState {
  if (motionResult.kind === "linewise") {
    return applyLinewiseMotionOperator(editor, operator, text, cursor, motionResult.target);
  }

  if (motionResult.emptyLineNoop) {
    editor.setCursor(cursor);
    return state(operator === "change" ? "insert" : "normal");
  }

  let start = Math.min(cursor, motionResult.target);
  let end = Math.max(cursor, motionResult.target);
  if (motionResult.kind === "inclusive" && text.length > 0 && end < text.length) {
    end = Math.min(text.length, end + 1);
  }

  if (start !== end) {
    editor.replaceRange(start, end, "");
  }
  editor.setCursor(start);
  return state(operator === "change" ? "insert" : "normal");
}

function applyOperator(
  editor: VimEditor,
  operator: Operator,
  motion: string,
  operatorCount: number,
  motionCount: number,
  hasExplicitCount: boolean,
): VimState {
  const text = editor.text();
  const cursor = editor.cursor();
  const count = operatorCount * motionCount;
  if (motion === "d" && operator === "delete") return applyLineOperator(editor, operator, count);
  if (motion === "c" && operator === "change") return applyLineOperator(editor, operator, count);

  // Vim cw/cW on non-whitespace behaves like ce/cE (preserves trailing whitespace),
  // staying on the current word even if the cursor is on a 1-char word or word end.
  if (
    operator === "change" &&
    (motion === "w" || motion === "W") &&
    cursor < text.length &&
    !isWhitespace(text[cursor])
  ) {
    const target = moveWordEndForChange(text, cursor, count, motion === "W");
    return applyMotionOperatorResult(editor, operator, text, cursor, { target, kind: "inclusive" });
  }

  // Vim dw/dW on the last word of a line stops at end-of-line instead of eating '\n'.
  if (operator === "delete" && (motion === "w" || motion === "W")) {
    const target = moveWordForwardForDelete(text, cursor, count, motion === "W");
    return applyMotionOperatorResult(editor, operator, text, cursor, { target, kind: "exclusive" });
  }

  const motionResult = resolveMotion(editor, text, cursor, motion, count, hasExplicitCount, true);
  if (motionResult === null) return state("normal");
  return applyMotionOperatorResult(editor, operator, text, cursor, motionResult);
}

function applyTextObjectOperator(
  editor: VimEditor,
  operator: Operator,
  modifier: TextObjectModifier,
  objectKey: string,
  count: number,
): VimState {
  const text = editor.text();
  const cursor = editor.cursor();
  const range = resolveTextObject(text, cursor, modifier, objectKey, count);
  if (!range) return state("normal");

  if (
    operator === "delete" &&
    range.trimPrecedingNewlineOnDeleteAtEof &&
    range.end === text.length &&
    range.start > 0
  ) {
    editor.replaceRange(range.start - 1, range.end, "");
    const nextText = editor.text();
    editor.setCursor(firstNonBlank(nextText, lineStart(nextText, nextText.length)));
    return state("normal");
  }

  if (range.end > range.start) {
    editor.replaceRange(range.start, range.end, "");
  }
  editor.setCursor(range.start);
  return state(operator === "change" ? "insert" : "normal");
}

function insertModeAt(editor: VimEditor, offset: number): VimState {
  editor.setCursor(offset);
  return state("insert");
}

function operatorPrefixLabel(operator: Operator, count: number, digits: string): string {
  return `${count > 1 ? count : ""}${operator === "delete" ? "d" : "c"}${digits}`;
}

function pendingLabel(pending: PendingCommand): string {
  switch (pending.type) {
    case "idle":
      return "";
    case "count":
      return pending.digits;
    case "operator":
      return operatorPrefixLabel(pending.operator, pending.count, pending.digits);
    case "operator-g":
      return `${pending.label}g`;
    case "operator-text-object":
      return `${pending.label}${pending.modifier}`;
    case "g":
      return `${pending.hasExplicitCount ? pending.count : ""}g`;
    case "text-object":
      return `${pending.hasExplicitCount ? pending.count : ""}${pending.modifier}`;
  }
}

export function getVimStatus(vimState: VimState): VimStatus {
  return { mode: vimState.mode, pending: pendingLabel(vimState.pending) };
}

export function shouldVimHandleEnter(vimState: VimState): boolean {
  if (vimState.mode === "visual" || vimState.mode === "visual-line") return true;
  return vimState.mode === "normal" && vimState.pending.type !== "idle";
}

/**
 * Inclusive character range for the current visual selection, or null if not in visual mode.
 * For visual-line mode, the range expands to whole lines covering both anchor and cursor.
 */
export function getVisualSelection(
  vimState: VimState,
  text: string,
  cursor: number,
): { start: number; end: number } | null {
  if (vimState.mode !== "visual" && vimState.mode !== "visual-line") return null;
  if (vimState.anchor === undefined) return null;
  const anchor = clamp(vimState.anchor, 0, text.length);
  const head = clamp(cursor, 0, text.length);
  if (vimState.mode === "visual") {
    const start = Math.min(anchor, head);
    // Visual is inclusive of the cursor character — extend end by one when text exists.
    const end = Math.min(text.length, Math.max(anchor, head) + 1);
    return { start, end };
  }
  // visual-line: expand to whole lines covering both endpoints
  const low = Math.min(anchor, head);
  const high = Math.max(anchor, head);
  return { start: lineStart(text, low), end: nextLineStart(text, high) };
}

function deleteVisualSelection(editor: VimEditor, vimState: VimState): VimState {
  const text = editor.text();
  const selection = getVisualSelection(vimState, text, editor.cursor());
  if (selection && selection.end > selection.start) {
    editor.replaceRange(selection.start, selection.end, "");
    editor.setCursor(selection.start);
  }
  return state("normal");
}

function changeVisualSelection(editor: VimEditor, vimState: VimState): VimState {
  const text = editor.text();
  const selection = getVisualSelection(vimState, text, editor.cursor());
  if (selection && selection.end > selection.start) {
    editor.replaceRange(selection.start, selection.end, "");
    editor.setCursor(selection.start);
  }
  return state("insert");
}

export function handleVimKey(
  editor: VimEditor,
  vimState: VimState,
  event: VimKeyEvent,
): { handled: boolean; state: VimState } {
  // Ctrl+[ is the classic Vim alias for Escape — accept it before the modifier bail-out.
  if (isEscapeEvent(event)) {
    if (vimState.mode === "insert") {
      event.preventDefault?.();
      return { handled: true, state: state("normal") };
    }
    if (vimState.mode === "visual" || vimState.mode === "visual-line") {
      event.preventDefault?.();
      return { handled: true, state: state("normal") };
    }
    // normal mode: cancel pending command
    event.preventDefault?.();
    return { handled: true, state: state("normal") };
  }

  if (event.ctrl || event.meta || event.option) return { handled: false, state: vimState };

  const text = editor.text();
  const key = keyValue(event);

  if (vimState.mode === "insert") {
    // Esc was already handled above. Let the textarea handle all other insert-mode input.
    return { handled: false, state: vimState };
  }

  // Visual / visual-line mode dispatch
  if (vimState.mode === "visual" || vimState.mode === "visual-line") {
    return handleVisualKey(editor, vimState, event, key, text);
  }

  // ---- Normal mode below ----

  // Pass-through non-printable global keys that vim does not own (e.g. F-keys).
  if (vimState.pending.type === "idle" && !isPrintableKey(key)) {
    if (key !== "left" && key !== "right" && key !== "up" && key !== "down" && key !== "return") {
      return { handled: false, state: vimState };
    }
  }

  if (event.name === "return") {
    if (vimState.pending.type === "idle") return { handled: false, state: vimState };
    event.preventDefault?.();
    return { handled: true, state: state("normal") };
  }

  let nextState: VimState;
  const pending = vimState.pending;

  if (pending.type === "operator") {
    if (isDigit(key) && !(key === "0" && pending.digits === "")) {
      nextState = state("normal", { ...pending, digits: pending.digits + key });
    } else if (key === "g") {
      const motionCount = countFromDigits(pending.digits);
      nextState = state("normal", {
        type: "operator-g",
        operator: pending.operator,
        count: pending.count * motionCount,
        hasExplicitCount: pending.hasCount || pending.digits.length > 0,
        label: operatorPrefixLabel(pending.operator, pending.count, pending.digits),
      });
    } else if (key === "i" || key === "a") {
      const motionCount = countFromDigits(pending.digits);
      nextState = state("normal", {
        type: "operator-text-object",
        operator: pending.operator,
        count: pending.count * motionCount,
        modifier: key,
        label: operatorPrefixLabel(pending.operator, pending.count, pending.digits),
      });
    } else {
      const hasExplicitCount = pending.hasCount || pending.digits.length > 0;
      nextState = applyOperator(
        editor,
        pending.operator,
        key,
        pending.count,
        countFromDigits(pending.digits),
        hasExplicitCount,
      );
    }
    event.preventDefault?.();
    return { handled: true, state: nextState };
  }

  if (pending.type === "operator-g") {
    const cursor = editor.cursor();
    const motionResult = resolveGMotion(editor, text, cursor, key, pending.count, pending.hasExplicitCount, true);
    nextState =
      motionResult === null
        ? state("normal")
        : applyMotionOperatorResult(editor, pending.operator, text, cursor, motionResult);
    event.preventDefault?.();
    return { handled: true, state: nextState };
  }

  if (pending.type === "operator-text-object") {
    nextState = applyTextObjectOperator(editor, pending.operator, pending.modifier, key, pending.count);
    event.preventDefault?.();
    return { handled: true, state: nextState };
  }

  if (pending.type === "g") {
    const cursor = editor.cursor();
    const motionResult = resolveGMotion(editor, text, cursor, key, pending.count, pending.hasExplicitCount, false);
    if (motionResult !== null && !motionResult.alreadyMoved) {
      editor.setCursor(motionResult.target);
    }
    event.preventDefault?.();
    return { handled: true, state: state("normal") };
  }

  const hasExplicitCount = pending.type === "count";
  const prefixCount = hasExplicitCount ? countFromDigits(pending.digits) : 1;

  if (isDigit(key) && !(key === "0" && pending.type === "idle")) {
    const digits = pending.type === "count" ? pending.digits + key : key;
    event.preventDefault?.();
    return { handled: true, state: state("normal", { type: "count", digits }) };
  }

  switch (key) {
    case "i":
      nextState = insertModeAt(editor, editor.cursor());
      break;
    case "a":
      nextState = insertModeAt(editor, Math.min(editor.cursor() + 1, text.length));
      break;
    case "I":
      nextState = insertModeAt(editor, firstNonBlankForInsert(text, editor.cursor()));
      break;
    case "A":
      nextState = insertModeAt(editor, lineEnd(text, editor.cursor()));
      break;
    case "o":
      editor.setCursor(lineEnd(text, editor.cursor()));
      editor.insert("\n");
      nextState = state("insert");
      break;
    case "O": {
      const start = lineStart(text, editor.cursor());
      editor.setCursor(start);
      editor.insert("\n");
      editor.setCursor(start);
      nextState = state("insert");
      break;
    }
    case "v":
      nextState = state("visual", idle, editor.cursor());
      break;
    case "V":
      nextState = state("visual-line", idle, editor.cursor());
      break;
    case "d":
      nextState = state("normal", {
        type: "operator",
        operator: "delete",
        count: prefixCount,
        hasCount: hasExplicitCount,
        digits: "",
      });
      break;
    case "c":
      nextState = state("normal", {
        type: "operator",
        operator: "change",
        count: prefixCount,
        hasCount: hasExplicitCount,
        digits: "",
      });
      break;
    case "x": {
      const cursor = editor.cursor();
      const lEnd = lineEnd(text, cursor);
      editor.replaceRange(cursor, Math.min(cursor + prefixCount, lEnd), "");
      nextState = state("normal");
      break;
    }
    case "X": {
      const cursor = editor.cursor();
      const lStart = lineStart(text, cursor);
      editor.replaceRange(Math.max(lStart, cursor - prefixCount), cursor, "");
      nextState = state("normal");
      break;
    }
    case "D":
      editor.replaceRange(editor.cursor(), lineEnd(text, editor.cursor()), "");
      nextState = state("normal");
      break;
    case "C":
      editor.replaceRange(editor.cursor(), lineEnd(text, editor.cursor()), "");
      nextState = state("insert");
      break;
    case "g":
      nextState = state("normal", { type: "g", count: prefixCount, hasExplicitCount });
      break;
    default: {
      const motionResult = resolveMotion(editor, text, editor.cursor(), key, prefixCount, hasExplicitCount, false);
      if (motionResult !== null && !motionResult.alreadyMoved) {
        editor.setCursor(motionResult.target);
      }
      nextState = state("normal");
      break;
    }
  }

  event.preventDefault?.();
  return { handled: true, state: nextState };
}

function applyVisualTextObject(
  editor: VimEditor,
  vimState: VimState,
  text: string,
  modifier: TextObjectModifier,
  objectKey: string,
  count: number,
): VimState {
  const anchor = vimState.anchor ?? editor.cursor();
  const range = resolveTextObject(text, editor.cursor(), modifier, objectKey, count);
  if (!range || range.end <= range.start) {
    return state(vimState.mode, idle, anchor);
  }

  let head = range.end - 1;
  if (vimState.mode === "visual-line" && text[head] === "\n" && head > range.start) {
    head--;
  }
  editor.setCursor(head);
  return state(vimState.mode, idle, range.start);
}

function handleVisualKey(
  editor: VimEditor,
  vimState: VimState,
  event: VimKeyEvent,
  key: string,
  text: string,
): { handled: boolean; state: VimState } {
  const anchor = vimState.anchor ?? editor.cursor();
  const pending = vimState.pending;

  if (pending.type === "g") {
    const motionResult = resolveGMotion(
      editor,
      text,
      editor.cursor(),
      key,
      pending.count,
      pending.hasExplicitCount,
      false,
    );
    if (motionResult !== null && !motionResult.alreadyMoved) {
      editor.setCursor(motionResult.target);
    }
    event.preventDefault?.();
    return { handled: true, state: state(vimState.mode, idle, anchor) };
  }

  if (pending.type === "text-object") {
    const next = applyVisualTextObject(editor, vimState, text, pending.modifier, key, pending.count);
    event.preventDefault?.();
    return { handled: true, state: next };
  }

  // 'v' / 'V' toggle off when re-pressed in the same visual mode; switch when different.
  if (key === "v") {
    event.preventDefault?.();
    if (vimState.mode === "visual") return { handled: true, state: state("normal") };
    return { handled: true, state: state("visual", idle, anchor) };
  }
  if (key === "V") {
    event.preventDefault?.();
    if (vimState.mode === "visual-line") return { handled: true, state: state("normal") };
    return { handled: true, state: state("visual-line", idle, anchor) };
  }

  // Swap anchor and active cursor end of the visual selection.
  if (key === "o") {
    const currentCursor = editor.cursor();
    editor.setCursor(anchor);
    event.preventDefault?.();
    return { handled: true, state: state(vimState.mode, idle, currentCursor) };
  }

  // Prefix counts in visual mode (e.g. v3w, v2e, v2j, v2gg, v2i().
  if (isDigit(key) && !(key === "0" && pending.type === "idle")) {
    const digits = pending.type === "count" ? pending.digits + key : key;
    event.preventDefault?.();
    return { handled: true, state: state(vimState.mode, { type: "count", digits }, anchor) };
  }

  const hasExplicitCount = pending.type === "count";
  const prefixCount = hasExplicitCount ? countFromDigits(pending.digits) : 1;

  // Text object prefix in visual mode (viw, vaw, vi", vi(, vip, ...).
  if (key === "i" || key === "a") {
    event.preventDefault?.();
    return {
      handled: true,
      state: state(vimState.mode, { type: "text-object", count: prefixCount, modifier: key, hasExplicitCount }, anchor),
    };
  }

  // g-prefix motions in visual mode (vgg, vge, vgE, vg_, vgj, vgk, vg0, vg^, vg$).
  if (key === "g") {
    event.preventDefault?.();
    return {
      handled: true,
      state: state(vimState.mode, { type: "g", count: prefixCount, hasExplicitCount }, anchor),
    };
  }

  // Operations on the selection
  if (key === "d" || key === "x") {
    event.preventDefault?.();
    return { handled: true, state: deleteVisualSelection(editor, vimState) };
  }
  if (key === "c" || key === "s") {
    event.preventDefault?.();
    return { handled: true, state: changeVisualSelection(editor, vimState) };
  }

  // Movement extends the selection by moving the cursor; anchor is preserved.
  const motionResult = resolveMotion(editor, text, editor.cursor(), key, prefixCount, hasExplicitCount, false);
  if (motionResult !== null) {
    if (!motionResult.alreadyMoved) {
      editor.setCursor(motionResult.target);
    }
    event.preventDefault?.();
    return { handled: true, state: state(vimState.mode, idle, anchor) };
  }

  // Unknown printable key in visual mode: swallow to avoid accidental typing.
  if (isPrintableKey(key)) {
    event.preventDefault?.();
    return { handled: true, state: state(vimState.mode, idle, anchor) };
  }

  return { handled: false, state: vimState };
}
