import { describe, expect, test } from "bun:test";
import { EditBuffer, EditorView } from "@opentui/core";
import { createTextareaVimEditor, type VimTextareaRef } from "../../../src/ui/util/vim-editor";
import { handleVimKey, initialVimState } from "../../../src/ui/util/vim-engine";

class FakeEditBuffer {
  cursor = { line: 0, column: 0 };

  constructor(private ref: VimTextareaRef & { plainText: string }) {}

  getText(): string {
    return this.ref.plainText;
  }

  replaceText(text: string): void {
    this.ref.plainText = text;
  }

  setCursorByOffset(offset: number): void {
    this.ref.cursorOffset = Math.max(0, Math.min(offset, this.ref.plainText.length));
  }
}

describe("textarea vim editor adapter", () => {
  test("replaces clamped ranges and positions the cursor after replacement", () => {
    const ref: VimTextareaRef & { plainText: string } = { plainText: "hello world", cursorOffset: 5 };
    ref.editBuffer = new FakeEditBuffer(ref);
    const editor = createTextareaVimEditor(ref);

    editor.replaceRange(6, 99, "Relay");

    expect(ref.plainText).toBe("hello Relay");
    expect(ref.cursorOffset).toBe(11);
  });

  test("reads logical cursor when cursorOffset is unavailable", () => {
    const ref = { plainText: "one\ntwo", editBuffer: undefined as FakeEditBuffer | undefined };
    ref.editBuffer = new FakeEditBuffer(ref);
    ref.editBuffer.cursor = { line: 1, column: 1 };
    const editor = createTextareaVimEditor(ref);

    expect(editor.cursor()).toBe(5);
  });

  test("supports OpenTUI EditorView display-line motions on wrapped lines (gj, gk, g0, g$)", () => {
    const editBuffer = EditBuffer.create("wcwidth");
    const editorView = EditorView.create(editBuffer, 10, 5);
    try {
      editBuffer.setText("hello world foo bar baz");
      editorView.setWrapMode("word");
      editorView.setCursorByOffset(1); // 'e' on visual line 0 ("hello")

      const ref: VimTextareaRef = {
        get plainText() {
          return editBuffer.getText();
        },
        get cursorOffset() {
          return editorView.getVisualCursor().offset;
        },
        set cursorOffset(offset: number) {
          editorView.setCursorByOffset(offset);
        },
        editBuffer,
        editorView,
      };

      const editor = createTextareaVimEditor(ref);
      let state = handleVimKey(editor, initialVimState, { name: "escape", sequence: "\u001b" }).state;

      // gj moves from visual line 0 ("hello") down to visual line 1 ("world foo")
      state = handleVimKey(editor, state, { name: "g", sequence: "g" }).state;
      state = handleVimKey(editor, state, { name: "j", sequence: "j" }).state;
      expect(editor.cursor()).toBe(7); // 'o' in "world"

      // g0 moves to start of visual line 1
      state = handleVimKey(editor, state, { name: "g", sequence: "g" }).state;
      state = handleVimKey(editor, state, { name: "0", sequence: "0" }).state;
      expect(editor.cursor()).toBe(6); // 'w' in "world"

      // g$ moves to last character of visual line 1
      state = handleVimKey(editor, state, { name: "g", sequence: "g" }).state;
      state = handleVimKey(editor, state, { name: "$", sequence: "$" }).state;
      expect(editor.cursor()).toBe(14); // 'o' in "foo"

      // gk moves back up to visual line 0
      state = handleVimKey(editor, state, { name: "g", sequence: "g" }).state;
      state = handleVimKey(editor, state, { name: "k", sequence: "k" }).state;
      expect(editor.cursor()).toBeLessThan(6);
    } finally {
      editorView.destroy();
      editBuffer.destroy();
    }
  });
});
