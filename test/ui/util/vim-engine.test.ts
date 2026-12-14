import { describe, expect, test } from "bun:test";
import {
  getVimStatus,
  getVisualSelection,
  handleVimKey,
  initialVimState,
  type VimKeyEvent,
  type VimState,
} from "../../../src/ui/util/vim-engine";
import type { VimEditor } from "../../../src/ui/util/vim-editor";

class FixtureEditor implements VimEditor {
  private value: string;
  private offset: number;

  constructor(fixture: string) {
    const marker = fixture.indexOf("ˇ");
    if (marker === -1) throw new Error(`Missing cursor marker: ${fixture}`);
    this.value = fixture.slice(0, marker) + fixture.slice(marker + 1);
    this.offset = marker;
  }

  text(): string {
    return this.value;
  }

  cursor(): number {
    return this.offset;
  }

  setCursor(offset: number): void {
    this.offset = Math.max(0, Math.min(offset, this.value.length));
  }

  replaceRange(start: number, end: number, replacement: string): void {
    const rangeStart = Math.max(0, Math.min(start, end, this.value.length));
    const rangeEnd = Math.max(0, Math.min(Math.max(start, end), this.value.length));
    this.value = this.value.slice(0, rangeStart) + replacement + this.value.slice(rangeEnd);
    this.setCursor(rangeStart + replacement.length);
  }

  insert(text: string): void {
    this.value = this.value.slice(0, this.offset) + text + this.value.slice(this.offset);
    this.offset += text.length;
  }

  fixture(): string {
    return `${this.value.slice(0, this.offset)}ˇ${this.value.slice(this.offset)}`;
  }
}

function eventFor(input: string): VimKeyEvent {
  if (input === "Esc") return { name: "escape", sequence: "\u001b", preventDefault: () => {} };
  if (input === "Enter") return { name: "return", sequence: "\r", preventDefault: () => {} };
  if (input === "Left") return { name: "left", preventDefault: () => {} };
  if (input === "Right") return { name: "right", preventDefault: () => {} };
  if (input === "Up") return { name: "up", preventDefault: () => {} };
  if (input === "Down") return { name: "down", preventDefault: () => {} };
  return { name: input, sequence: input, preventDefault: () => {} };
}

function run(fixture: string, inputs: string[]): { editor: FixtureEditor; state: VimState } {
  const editor = new FixtureEditor(fixture);
  let state = initialVimState;
  for (const input of inputs) {
    const result = handleVimKey(editor, state, eventFor(input));
    state = result.state;
  }
  return { editor, state };
}

describe("vim engine", () => {
  test("Escape enters visible normal mode without changing text", () => {
    const { editor, state } = run("helloˇ", ["Esc"]);

    expect(editor.fixture()).toBe("helloˇ");
    expect(getVimStatus(state)).toEqual({ mode: "normal", pending: "" });
  });

  test("normal-mode movement does not insert command characters", () => {
    const { editor, state } = run("heˇllo", ["Esc", "h"]);

    expect(editor.fixture()).toBe("hˇello");
    expect(getVimStatus(state)).toEqual({ mode: "normal", pending: "" });
  });

  test("operator delete word composes d with w", () => {
    const { editor, state } = run("one ˇtwo three", ["Esc", "d", "w"]);

    expect(editor.fixture()).toBe("one ˇthree");
    expect(getVimStatus(state).mode).toBe("normal");
  });

  test("linewise delete supports dd and counts", () => {
    const { editor } = run("one\nˇtwo\nthree\nfour", ["Esc", "2", "d", "d"]);

    expect(editor.fixture()).toBe("one\nˇfour");
  });

  test("change line enters insert mode", () => {
    const { editor, state } = run("one\nˇtwo\nthree", ["Esc", "c", "c"]);

    expect(editor.fixture()).toBe("one\nˇthree");
    expect(getVimStatus(state)).toEqual({ mode: "insert", pending: "" });
  });

  test("pending commands are visible and cancelable", () => {
    const editor = new FixtureEditor("one ˇtwo");
    const pending = handleVimKey(editor, { mode: "normal", pending: { type: "idle" } }, eventFor("d")).state;

    expect(getVimStatus(pending)).toEqual({ mode: "normal", pending: "d" });

    const cancelled = handleVimKey(editor, pending, eventFor("Esc")).state;

    expect(editor.fixture()).toBe("one ˇtwo");
    expect(getVimStatus(cancelled)).toEqual({ mode: "normal", pending: "" });
  });

  test("gg and G navigate buffer boundaries", () => {
    expect(run("one\ntwo\nthreeˇ", ["Esc", "g", "g"]).editor.fixture()).toBe("ˇone\ntwo\nthree");
    expect(run("ˇone\ntwo\nthree", ["Esc", "G"]).editor.fixture()).toBe("one\ntwo\nthreeˇ");
  });

  test("O opens a line above the current line and leaves the cursor on that new line", () => {
    const { editor, state } = run("one\nˇtwo", ["Esc", "O"]);

    expect(editor.fixture()).toBe("one\nˇ\ntwo");
    expect(getVimStatus(state)).toEqual({ mode: "insert", pending: "" });
  });

  test("normal mode does not handle unknown non-printable global keys", () => {
    const editor = new FixtureEditor("helloˇ");
    const result = handleVimKey(editor, { mode: "normal", pending: { type: "idle" } }, { name: "f2" });

    expect(result.handled).toBe(false);
    expect(editor.fixture()).toBe("helloˇ");
  });

  test("normal-mode Enter is not handled when no command is pending", () => {
    const editor = new FixtureEditor("helloˇ");
    const result = handleVimKey(editor, { mode: "normal", pending: { type: "idle" } }, eventFor("Enter"));

    expect(result.handled).toBe(false);
    expect(result.state.mode).toBe("normal");
  });

  test("Escape switches insert to normal even when the buffer is empty", () => {
    const editor = new FixtureEditor("ˇ");
    const result = handleVimKey(editor, initialVimState, eventFor("Esc"));

    expect(result.handled).toBe(true);
    expect(result.state.mode).toBe("normal");
    expect(editor.fixture()).toBe("ˇ");
  });

  test("Ctrl+[ behaves as Escape from insert mode", () => {
    const editor = new FixtureEditor("helloˇ");
    const result = handleVimKey(editor, initialVimState, {
      name: "[",
      sequence: "[",
      ctrl: true,
      preventDefault: () => {},
    });

    expect(result.handled).toBe(true);
    expect(result.state.mode).toBe("normal");
    expect(editor.fixture()).toBe("helloˇ");
  });

  test("i enters insert mode without leaving the letter behind even on empty buffer", () => {
    const editor = new FixtureEditor("ˇ");
    const afterEsc = handleVimKey(editor, initialVimState, eventFor("Esc"));
    expect(afterEsc.state.mode).toBe("normal");

    const result = handleVimKey(editor, afterEsc.state, eventFor("i"));

    expect(result.handled).toBe(true);
    expect(result.state.mode).toBe("insert");
    expect(editor.fixture()).toBe("ˇ");
  });

  test("visual mode anchors selection and d deletes the highlighted range", () => {
    const editor = new FixtureEditor("heˇllo world");
    const enterNormal = handleVimKey(editor, initialVimState, eventFor("Esc"));
    const enterVisual = handleVimKey(editor, enterNormal.state, eventFor("v"));
    expect(enterVisual.state.mode).toBe("visual");
    expect(enterVisual.state.anchor).toBe(editor.cursor());

    const extended = handleVimKey(editor, enterVisual.state, eventFor("l"));
    expect(extended.state.mode).toBe("visual");
    // selection now spans 'l' and 'l' inclusively
    const deleted = handleVimKey(editor, extended.state, eventFor("d"));

    expect(deleted.handled).toBe(true);
    expect(deleted.state.mode).toBe("normal");
    expect(editor.fixture()).toBe("heˇo world");
  });

  test("visual-line selects whole lines and c replaces them into insert mode", () => {
    const editor = new FixtureEditor("one\ntˇwo\nthree");
    const normal = handleVimKey(editor, initialVimState, eventFor("Esc"));
    const visualLine = handleVimKey(editor, normal.state, eventFor("V"));
    expect(visualLine.state.mode).toBe("visual-line");

    const changed = handleVimKey(editor, visualLine.state, eventFor("c"));

    expect(changed.state.mode).toBe("insert");
    expect(editor.fixture()).toBe("one\nˇthree");
  });

  test("Escape from visual mode returns to normal without modifying text", () => {
    const editor = new FixtureEditor("heˇllo");
    const normal = handleVimKey(editor, initialVimState, eventFor("Esc"));
    const visual = handleVimKey(editor, normal.state, eventFor("v"));
    const extended = handleVimKey(editor, visual.state, eventFor("l"));

    const escaped = handleVimKey(editor, extended.state, eventFor("Esc"));

    expect(escaped.state.mode).toBe("normal");
    expect(editor.fixture()).toBe("helˇlo");
  });

  test("getVimStatus reports visual modes for the status line", () => {
    expect(getVimStatus({ mode: "visual", pending: { type: "idle" }, anchor: 0 })).toEqual({
      mode: "visual",
      pending: "",
    });
    expect(getVimStatus({ mode: "visual-line", pending: { type: "idle" }, anchor: 0 })).toEqual({
      mode: "visual-line",
      pending: "",
    });
  });

  describe("word and WORD motions", () => {
    test("e and E move to end of word and WORD with counts", () => {
      expect(run("ˇone two three", ["Esc", "e"]).editor.fixture()).toBe("onˇe two three");
      expect(run("ˇone two three", ["Esc", "2", "e"]).editor.fixture()).toBe("one twˇo three");
      expect(run("ˇa bc def", ["Esc", "e"]).editor.fixture()).toBe("a bˇc def");
      expect(run("ˇfoo.bar baz", ["Esc", "e"]).editor.fixture()).toBe("foˇo.bar baz");
      expect(run("foˇo.bar baz", ["Esc", "e"]).editor.fixture()).toBe("fooˇ.bar baz");
      expect(run("fooˇ.bar baz", ["Esc", "e"]).editor.fixture()).toBe("foo.baˇr baz");
      expect(run("ˇfoo.bar baz", ["Esc", "E"]).editor.fixture()).toBe("foo.baˇr baz");
      expect(run("ˇfoo.bar baz", ["Esc", "2", "E"]).editor.fixture()).toBe("foo.bar baˇz");
    });

    test("w and b treat punctuation runs as separate words while W and B use whitespace", () => {
      expect(run("ˇfoo.bar baz", ["Esc", "w"]).editor.fixture()).toBe("fooˇ.bar baz");
      expect(run("fooˇ.bar baz", ["Esc", "w"]).editor.fixture()).toBe("foo.ˇbar baz");
      expect(run("ˇfoo...bar", ["Esc", "w"]).editor.fixture()).toBe("fooˇ...bar");
      expect(run("fooˇ...bar", ["Esc", "w"]).editor.fixture()).toBe("foo...ˇbar");
      expect(run("ˇfoo.bar baz", ["Esc", "W"]).editor.fixture()).toBe("foo.bar ˇbaz");

      expect(run("foo.baˇr", ["Esc", "b"]).editor.fixture()).toBe("foo.ˇbar");
      expect(run("foo.ˇbar", ["Esc", "b"]).editor.fixture()).toBe("fooˇ.bar");
      expect(run("fooˇ.bar", ["Esc", "b"]).editor.fixture()).toBe("ˇfoo.bar");
      expect(run("foo...ˇbar", ["Esc", "b"]).editor.fixture()).toBe("fooˇ...bar");
      expect(run("foo.baˇr", ["Esc", "B"]).editor.fixture()).toBe("ˇfoo.bar");
      expect(run("one two threeˇ", ["Esc", "b", "b"]).editor.fixture()).toBe("one ˇtwo three");
    });

    test("w and b stop on empty lines", () => {
      expect(run("ˇfoo\n\nbar", ["Esc", "w"]).editor.fixture()).toBe("foo\nˇ\nbar");
      expect(run("foo\nˇ\nbar", ["Esc", "w"]).editor.fixture()).toBe("foo\n\nˇbar");
      expect(run("foo\n\nˇbar", ["Esc", "b"]).editor.fixture()).toBe("foo\nˇ\nbar");
      expect(run("foo\nˇ\nbar", ["Esc", "b"]).editor.fixture()).toBe("ˇfoo\n\nbar");
    });

    test("ge and gE move backward to end of previous word or WORD", () => {
      expect(run("one tˇwo three", ["Esc", "g", "e"]).editor.fixture()).toBe("onˇe two three");
      expect(run("one ˇtwo three", ["Esc", "g", "e"]).editor.fixture()).toBe("onˇe two three");
      expect(run("foo.bˇar", ["Esc", "g", "e"]).editor.fixture()).toBe("fooˇ.bar");
      expect(run("fooˇ.bar", ["Esc", "g", "e"]).editor.fixture()).toBe("foˇo.bar");
      expect(run("foo.bar bˇaz", ["Esc", "g", "E"]).editor.fixture()).toBe("foo.baˇr baz");
      expect(run("one two tˇhree", ["Esc", "2", "g", "e"]).editor.fixture()).toBe("onˇe two three");
    });
  });

  describe("line boundaries, vertical movement, and counts", () => {
    test("0, ^, $, g_, and I respect line whitespace and counts", () => {
      expect(run("  helˇlo  ", ["Esc", "0"]).editor.fixture()).toBe("ˇ  hello  ");
      expect(run("  helˇlo  ", ["Esc", "^"]).editor.fixture()).toBe("  ˇhello  ");
      expect(run("  helˇlo  ", ["Esc", "$"]).editor.fixture()).toBe("  hello ˇ ");
      expect(run("  helˇlo  ", ["Esc", "g", "_"]).editor.fixture()).toBe("  hellˇo  ");
      expect(run("ˇone\ntwo\nthree", ["Esc", "2", "$"]).editor.fixture()).toBe("one\ntwˇo\nthree");
      expect(run("ˇone\ntwo  \nthree", ["Esc", "2", "g", "_"]).editor.fixture()).toBe("one\ntwˇo  \nthree");

      const inserted = run("  helˇlo", ["Esc", "I"]);
      expect(inserted.editor.fixture()).toBe("  ˇhello");
      expect(getVimStatus(inserted.state).mode).toBe("insert");
    });

    test("h and l stay within current line and j/k stay within buffer lines", () => {
      expect(run("abc\nˇdef", ["Esc", "h"]).editor.fixture()).toBe("abc\nˇdef");
      expect(run("abˇc\ndef", ["Esc", "l"]).editor.fixture()).toBe("abˇc\ndef");
      expect(run("one\ntˇwo", ["Esc", "j"]).editor.fixture()).toBe("one\ntˇwo");
      expect(run("oˇne\ntwo", ["Esc", "k"]).editor.fixture()).toBe("oˇne\ntwo");
      expect(run("hellˇo\nhi", ["Esc", "j"]).editor.fixture()).toBe("hello\nhˇi");
    });

    test("{count}G and {count}gg jump to 1-based line numbers", () => {
      expect(run("ˇone\n  two\nthree", ["Esc", "2", "G"]).editor.fixture()).toBe("one\n  ˇtwo\nthree");
      expect(run("one\n  two\nthreeˇ", ["Esc", "2", "g", "g"]).editor.fixture()).toBe("one\n  ˇtwo\nthree");
      expect(run("one\ntwo\nthreeˇ", ["Esc", "1", "G"]).editor.fixture()).toBe("ˇone\ntwo\nthree");
      expect(run("ˇone\ntwo", ["Esc", "9", "G"]).editor.fixture()).toBe("one\nˇtwo");
    });
  });

  describe("matching delimiter %", () => {
    test("jumps between matching (), [], and {} including nested and forward-on-line lookup", () => {
      expect(run("fooˇ(a + (b * c))", ["Esc", "%"]).editor.fixture()).toBe("foo(a + (b * c)ˇ)");
      expect(run("foo(a + (b * c)ˇ)", ["Esc", "%"]).editor.fixture()).toBe("fooˇ(a + (b * c))");
      expect(run("ˇfoo(bar)", ["Esc", "%"]).editor.fixture()).toBe("foo(barˇ)");
      expect(run("arrˇ[0][1]", ["Esc", "%"]).editor.fixture()).toBe("arr[0ˇ][1]");
      expect(run("fn() ˇ{\n  return 1;\n}", ["Esc", "%"]).editor.fixture()).toBe("fn() {\n  return 1;\nˇ}");
      expect(run("unmatched ˇ(abc", ["Esc", "%"]).editor.fixture()).toBe("unmatched ˇ(abc");
    });
  });

  describe("paragraph motions { and }", () => {
    test("moves forward and backward by blank-line paragraphs with counts", () => {
      const doc = "ˇone\ntwo\n\nthree\nfour\n\nfive";
      expect(run(doc, ["Esc", "}"]).editor.fixture()).toBe("one\ntwo\nˇ\nthree\nfour\n\nfive");
      expect(run(doc, ["Esc", "2", "}"]).editor.fixture()).toBe("one\ntwo\n\nthree\nfour\nˇ\nfive");
      expect(run("one\ntwo\n\nthree\nfoˇur\n\nfive", ["Esc", "{"]).editor.fixture()).toBe(
        "one\ntwo\nˇ\nthree\nfour\n\nfive",
      );
      expect(run("one\ntwo\n\nthree\nfoˇur\n\nfive", ["Esc", "2", "{"]).editor.fixture()).toBe(
        "ˇone\ntwo\n\nthree\nfour\n\nfive",
      );
    });
  });

  describe("operator range semantics", () => {
    test("inclusive motions include the target character (de, dE, dge, d$, dg_, d%)", () => {
      expect(run("one ˇtwo three", ["Esc", "d", "e"]).editor.fixture()).toBe("one ˇ three");
      expect(run("ˇfoo.bar baz", ["Esc", "d", "E"]).editor.fixture()).toBe("ˇ baz");
      expect(run("one ˇtwo", ["Esc", "d", "g", "e"]).editor.fixture()).toBe("onˇwo");
      expect(run("one ˇtwo\nthree", ["Esc", "d", "$"]).editor.fixture()).toBe("one ˇ\nthree");
      expect(run("one ˇtwo   \nthree", ["Esc", "d", "g", "_"]).editor.fixture()).toBe("one ˇ   \nthree");
      expect(run("fooˇ(bar) baz", ["Esc", "d", "%"]).editor.fixture()).toBe("fooˇ baz");
      expect(run("helloˇ", ["Esc", "d", "$"]).editor.fixture()).toBe("helloˇ");
      expect(run("one\nˇ\nthree", ["Esc", "d", "$"]).editor.fixture()).toBe("one\nˇ\nthree");
    });

    test("exclusive motions and special dw / cw rules match Vim", () => {
      expect(run("one ˇtwo\nthree", ["Esc", "d", "w"]).editor.fixture()).toBe("one ˇ\nthree");
      expect(run("one ˇtwo\nthree four", ["Esc", "d", "2", "w"]).editor.fixture()).toBe("one ˇfour");
      expect(run("hello ˇworld", ["Esc", "d", "0"]).editor.fixture()).toBe("ˇworld");
      expect(run("  hello ˇworld", ["Esc", "d", "^"]).editor.fixture()).toBe("  ˇworld");
      expect(run("abˇc\ndef", ["Esc", "d", "l"]).editor.fixture()).toBe("abˇ\ndef");

      const cwWord = run("one ˇtwo three", ["Esc", "c", "w"]);
      expect(cwWord.editor.fixture()).toBe("one ˇ three");
      expect(getVimStatus(cwWord.state).mode).toBe("insert");

      const cwSingle = run("ˇa two", ["Esc", "c", "w"]);
      expect(cwSingle.editor.fixture()).toBe("ˇ two");
      expect(getVimStatus(cwSingle.state).mode).toBe("insert");

      const cwEnd = run("onˇe two", ["Esc", "c", "w"]);
      expect(cwEnd.editor.fixture()).toBe("onˇ two");
      expect(getVimStatus(cwEnd.state).mode).toBe("insert");

      const cBigW = run("ˇfoo.bar baz", ["Esc", "c", "W"]);
      expect(cBigW.editor.fixture()).toBe("ˇ baz");
      expect(getVimStatus(cBigW.state).mode).toBe("insert");
    });

    test("linewise motions delete or change whole lines (dj, dk, dG, cG, dgg, d2gg, d2G)", () => {
      expect(run("one\nˇtwo\nthree\nfour", ["Esc", "d", "j"]).editor.fixture()).toBe("one\nˇfour");
      expect(run("one\ntwo\nˇthree\nfour", ["Esc", "d", "k"]).editor.fixture()).toBe("one\nˇfour");
      expect(run("one\nˇtwo\nthree", ["Esc", "d", "G"]).editor.fixture()).toBe("ˇone");
      expect(run("one\nˇtwo\nthree", ["Esc", "d", "g", "g"]).editor.fixture()).toBe("ˇthree");
      expect(run("one\ntwo\nˇthree", ["Esc", "d", "2", "g", "g"]).editor.fixture()).toBe("ˇone");
      expect(run("ˇone\ntwo\nthree", ["Esc", "d", "2", "G"]).editor.fixture()).toBe("ˇthree");
      expect(run("one\nˇtwo", ["Esc", "d", "d"]).editor.fixture()).toBe("ˇone");

      const changedToEnd = run("one\nˇtwo\nthree", ["Esc", "c", "G"]);
      expect(changedToEnd.editor.fixture()).toBe("one\nˇ");
      expect(getVimStatus(changedToEnd.state).mode).toBe("insert");
    });
  });

  describe("text objects", () => {
    test("word and WORD text objects (iw, aw, iW, aW)", () => {
      expect(run("one tˇwo three", ["Esc", "d", "i", "w"]).editor.fixture()).toBe("one ˇ three");
      expect(run("one tˇwo three", ["Esc", "d", "a", "w"]).editor.fixture()).toBe("one ˇthree");
      expect(run("one two thˇree", ["Esc", "d", "a", "w"]).editor.fixture()).toBe("one twoˇ");
      expect(run("foo.bˇar baz", ["Esc", "d", "i", "w"]).editor.fixture()).toBe("foo.ˇ baz");
      expect(run("foo.bˇar baz", ["Esc", "d", "i", "W"]).editor.fixture()).toBe("ˇ baz");
      expect(run("foo.bˇar baz", ["Esc", "d", "a", "W"]).editor.fixture()).toBe("ˇbaz");
    });

    test("quote text objects (i\", a\", i', a', i`, a`) including forward lookup and empty quotes", () => {
      const ciDouble = run('say "heˇllo" now', ["Esc", "c", "i", '"']);
      expect(ciDouble.editor.fixture()).toBe('say "ˇ" now');
      expect(getVimStatus(ciDouble.state).mode).toBe("insert");

      expect(run('say "heˇllo" now', ["Esc", "d", "a", '"']).editor.fixture()).toBe("say ˇ now");
      expect(run("ˇconst s = 'hello'", ["Esc", "d", "i", "'"]).editor.fixture()).toBe("const s = 'ˇ'");
      expect(run("run `bun ˇtest` now", ["Esc", "d", "a", "`"]).editor.fixture()).toBe("run ˇ now");
      expect(run('say "a \\"bˇ\\" c"', ["Esc", "d", "i", '"']).editor.fixture()).toBe('say "ˇ"');

      const emptyQuote = run('x = ˇ""', ["Esc", "c", "i", '"']);
      expect(emptyQuote.editor.fixture()).toBe('x = "ˇ"');
      expect(getVimStatus(emptyQuote.state).mode).toBe("insert");
    });

    test("delimiter text objects ((), [], {}, <>, b, B) including nesting, counts, and multi-line", () => {
      expect(run("fn(a, (bˇ + c))", ["Esc", "d", "i", "("]).editor.fixture()).toBe("fn(a, (ˇ))");
      expect(run("fn(a, (bˇ + c))", ["Esc", "d", "2", "i", "("]).editor.fixture()).toBe("fn(ˇ)");
      expect(run("fn(a, (bˇ + c))", ["Esc", "d", "a", "b"]).editor.fixture()).toBe("fn(a, ˇ)");
      expect(run("items[1, ˇ2, 3]", ["Esc", "d", "i", "["]).editor.fixture()).toBe("items[ˇ]");
      expect(run("items[1, ˇ2, 3]", ["Esc", "d", "a", "]"]).editor.fixture()).toBe("itemsˇ");
      expect(run("obj {\n  k: ˇ1\n}", ["Esc", "d", "i", "B"]).editor.fixture()).toBe("obj {ˇ}");
      expect(run("List<Strˇing>", ["Esc", "d", "i", "<"]).editor.fixture()).toBe("List<ˇ>");
      expect(run("ˇfn(arg)", ["Esc", "d", "i", "("]).editor.fixture()).toBe("fn(ˇ)");
    });

    test("paragraph text objects (ip, ap)", () => {
      expect(run("ˇone\ntwo\n\nthree", ["Esc", "d", "i", "p"]).editor.fixture()).toBe("ˇ\nthree");
      expect(run("ˇone\ntwo\n\nthree", ["Esc", "d", "a", "p"]).editor.fixture()).toBe("ˇthree");
      expect(run("one\n\ntˇwo\nthree", ["Esc", "d", "i", "p"]).editor.fixture()).toBe("one\n\nˇ");
      expect(run("one\n\ntˇwo\nthree", ["Esc", "d", "a", "p"]).editor.fixture()).toBe("ˇone");
    });

    test("pending labels show operator text-object and g-prefix states", () => {
      const editor = new FixtureEditor("one ˇtwo");
      const d = handleVimKey(editor, { mode: "normal", pending: { type: "idle" } }, eventFor("d")).state;
      const di = handleVimKey(editor, d, eventFor("i")).state;
      expect(getVimStatus(di)).toEqual({ mode: "normal", pending: "di" });

      const dg = handleVimKey(editor, d, eventFor("g")).state;
      expect(getVimStatus(dg)).toEqual({ mode: "normal", pending: "dg" });
    });
  });

  describe("visual mode counts, g-motions, text objects, and cursor swap", () => {
    test("visual mode supports counts and g-motions", () => {
      expect(run("ˇone two three", ["Esc", "v", "2", "e", "d"]).editor.fixture()).toBe("ˇ three");
      expect(run("one\ntwo\nthˇree", ["Esc", "v", "g", "g", "d"]).editor.fixture()).toBe("ˇee");
      expect(run("ˇone\ntwo\nthree", ["Esc", "V", "2", "G", "d"]).editor.fixture()).toBe("ˇthree");
    });

    test('visual mode supports text objects (viw, va", vi(, vip)', () => {
      expect(run("one tˇwo three", ["Esc", "v", "i", "w", "d"]).editor.fixture()).toBe("one ˇ three");
      expect(run('say "heˇllo" now', ["Esc", "v", "a", '"', "d"]).editor.fixture()).toBe("say ˇ now");
      expect(run("fn(a, ˇb)", ["Esc", "v", "i", "(", "d"]).editor.fixture()).toBe("fn(ˇ)");
      expect(run("ˇone\ntwo\n\nthree", ["Esc", "V", "i", "p", "d"]).editor.fixture()).toBe("ˇ\nthree");
    });

    test("o swaps anchor and cursor in visual and visual-line modes", () => {
      const editor = new FixtureEditor("heˇllo world");
      let state = handleVimKey(editor, initialVimState, eventFor("Esc")).state;
      state = handleVimKey(editor, state, eventFor("v")).state;
      state = handleVimKey(editor, state, eventFor("e")).state;
      expect(getVisualSelection(state, editor.text(), editor.cursor())).toEqual({ start: 2, end: 5 });

      // Swap to start of selection and extend left by 1 char.
      state = handleVimKey(editor, state, eventFor("o")).state;
      expect(editor.cursor()).toBe(2);
      expect(state.anchor).toBe(4);
      state = handleVimKey(editor, state, eventFor("h")).state;
      expect(getVisualSelection(state, editor.text(), editor.cursor())).toEqual({ start: 1, end: 5 });

      state = handleVimKey(editor, state, eventFor("d")).state;
      expect(editor.fixture()).toBe("hˇ world");
      expect(state.mode).toBe("normal");
    });
  });

  describe("display-line motions (gj, gk, g0, g^, g$)", () => {
    test("uses editor visual-line hooks when supported and falls back to logical lines otherwise", () => {
      // Fallback without visual-line hooks behaves like logical lines.
      expect(run("ˇone\ntwo\nthree", ["Esc", "g", "j"]).editor.fixture()).toBe("one\nˇtwo\nthree");
      expect(run("one\nˇtwo\nthree", ["Esc", "g", "k"]).editor.fixture()).toBe("ˇone\ntwo\nthree");
      expect(run("  helˇlo", ["Esc", "g", "0"]).editor.fixture()).toBe("ˇ  hello");
      expect(run("  helˇlo", ["Esc", "g", "^"]).editor.fixture()).toBe("  ˇhello");
      expect(run("  helˇlo", ["Esc", "g", "$"]).editor.fixture()).toBe("  hellˇo");

      // With visual-line hooks (simulating wrapped single logical line of width 6).
      class WrappedFixtureEditor extends FixtureEditor {
        private readonly wraps = [
          { start: 0, end: 6 }, // "hello "
          { start: 6, end: 12 }, // "world "
          { start: 12, end: 17 }, // "again"
        ];

        private rowFor(offset: number): number {
          for (let i = 0; i < this.wraps.length; i++) {
            if (offset < this.wraps[i].end || i === this.wraps.length - 1) return i;
          }
          return 0;
        }

        moveVisualLine(direction: -1 | 1, count: number): number {
          const cur = this.cursor();
          const row = this.rowFor(cur);
          const col = cur - this.wraps[row].start;
          const nextRow = Math.max(0, Math.min(this.wraps.length - 1, row + direction * count));
          const span = this.wraps[nextRow];
          const nextOffset = Math.min(span.end - 1, span.start + col);
          this.setCursor(nextOffset);
          return nextOffset;
        }

        visualLineBoundary(boundary: "start" | "end"): number {
          const span = this.wraps[this.rowFor(this.cursor())];
          return boundary === "start" ? span.start : span.end;
        }
      }

      const wrapped = new WrappedFixtureEditor("heˇllo world again");
      let state = handleVimKey(wrapped, initialVimState, eventFor("Esc")).state;
      state = handleVimKey(wrapped, state, eventFor("g")).state;
      state = handleVimKey(wrapped, state, eventFor("j")).state;
      expect(wrapped.fixture()).toBe("hello woˇrld again");

      state = handleVimKey(wrapped, state, eventFor("g")).state;
      state = handleVimKey(wrapped, state, eventFor("0")).state;
      expect(wrapped.fixture()).toBe("hello ˇworld again");

      state = handleVimKey(wrapped, state, eventFor("g")).state;
      state = handleVimKey(wrapped, state, eventFor("$")).state;
      expect(wrapped.fixture()).toBe("hello worldˇ again");

      state = handleVimKey(wrapped, state, eventFor("g")).state;
      state = handleVimKey(wrapped, state, eventFor("k")).state;
      expect(wrapped.fixture()).toBe("helloˇ world again");

      // Operator with display-line motion (dgj)
      const wrappedOp = new WrappedFixtureEditor("ˇhello world again");
      let opState = handleVimKey(wrappedOp, initialVimState, eventFor("Esc")).state;
      opState = handleVimKey(wrappedOp, opState, eventFor("d")).state;
      opState = handleVimKey(wrappedOp, opState, eventFor("g")).state;
      opState = handleVimKey(wrappedOp, opState, eventFor("j")).state;
      expect(wrappedOp.fixture()).toBe("ˇworld again");
      expect(opState.mode).toBe("normal");
    });
  });
});
