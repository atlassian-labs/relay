import { applyTextareaTextUpdate, getCursorOffset } from "./paste-textarea";

export interface VimEditor {
  text(): string;
  cursor(): number;
  setCursor(offset: number): void;
  replaceRange(start: number, end: number, replacement: string): void;
  insert(text: string): void;
  moveVisualLine?(direction: -1 | 1, count: number): number | null;
  visualLineBoundary?(boundary: "start" | "end"): number | null;
}

interface TextareaEditBuffer {
  getText?: () => string;
  replaceText?: (text: string) => void;
  setCursorByOffset?: (offset: number) => void;
}

interface TextareaEditorView {
  moveUpVisual?: () => void;
  moveDownVisual?: () => void;
  getVisualCursor?: () => { offset: number };
  getVisualSOL?: () => { offset: number };
  getVisualEOL?: () => { offset: number };
  setCursorByOffset?: (offset: number) => void;
}

export interface VimTextareaRef {
  plainText?: string;
  cursorOffset?: number;
  editBuffer?: TextareaEditBuffer;
  editorView?: TextareaEditorView;
  moveCursorUp?: (options?: { select?: boolean }) => boolean;
  moveCursorDown?: (options?: { select?: boolean }) => boolean;
  requestRender?: () => unknown;
  setText?: (text: string) => void;
  insertText?: (text: string) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

export function createTextareaVimEditor(ref: VimTextareaRef): VimEditor {
  const readText = () => ref.plainText ?? ref.editBuffer?.getText?.() ?? "";

  const readCursor = () => {
    const text = readText();
    return clamp(ref.cursorOffset ?? getCursorOffset(ref, text), 0, text.length);
  };

  const setCursor = (offset: number) => {
    const text = readText();
    const clamped = clamp(offset, 0, text.length);
    try {
      ref.editBuffer?.setCursorByOffset?.(clamped);
    } catch {}
    try {
      ref.cursorOffset = clamped;
    } catch {}
  };

  return {
    text: readText,
    cursor: readCursor,
    setCursor,
    replaceRange: (start: number, end: number, replacement: string) => {
      const text = readText();
      const rangeStart = clamp(Math.min(start, end), 0, text.length);
      const rangeEnd = clamp(Math.max(start, end), 0, text.length);
      const nextText = text.slice(0, rangeStart) + replacement + text.slice(rangeEnd);
      applyTextareaTextUpdate(ref, nextText, rangeStart + replacement.length);
    },
    insert: (insertedText: string) => {
      const text = readText();
      const cursor = readCursor();
      if (typeof ref.insertText === "function") {
        ref.insertText(insertedText);
        return;
      }
      applyTextareaTextUpdate(
        ref,
        text.slice(0, cursor) + insertedText + text.slice(cursor),
        cursor + insertedText.length,
      );
    },
    moveVisualLine: (direction: -1 | 1, count: number) => {
      const view = ref.editorView;
      const step =
        direction < 0
          ? typeof view?.moveUpVisual === "function"
            ? () => view.moveUpVisual?.()
            : typeof ref.moveCursorUp === "function"
              ? () => ref.moveCursorUp?.({ select: false })
              : null
          : typeof view?.moveDownVisual === "function"
            ? () => view.moveDownVisual?.()
            : typeof ref.moveCursorDown === "function"
              ? () => ref.moveCursorDown?.({ select: false })
              : null;
      if (!step) return null;
      try {
        for (let i = 0; i < count; i++) step();
        ref.requestRender?.();
        const text = readText();
        const visualOffset = view?.getVisualCursor?.().offset;
        return clamp(typeof visualOffset === "number" ? visualOffset : readCursor(), 0, text.length);
      } catch {
        return null;
      }
    },
    visualLineBoundary: (boundary: "start" | "end") => {
      const view = ref.editorView;
      const getter = boundary === "start" ? view?.getVisualSOL : view?.getVisualEOL;
      if (typeof getter !== "function") return null;
      try {
        const text = readText();
        const result = getter.call(view);
        return typeof result?.offset === "number" ? clamp(result.offset, 0, text.length) : null;
      } catch {
        return null;
      }
    },
  };
}
