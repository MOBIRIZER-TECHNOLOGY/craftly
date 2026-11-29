import { describe, expect, it } from "vitest";
import { createPage, createShape, createText } from "./factory";
import type { Design, Page } from "./types";
import { compareDesigns, nothingChanged } from "./versionCompare";

const shape = (id: string, x = 10) => createShape("rect", { id, x, y: 20, width: 100, height: 50 });
const page = (id: string, ...elements: ReturnType<typeof shape>[]): Page => createPage({ id, elements });
const design = (...pages: Page[]): Pick<Design, "width" | "height" | "pages"> => ({ width: 800, height: 600, pages });

describe("comparing two versions", () => {
  it("finds nothing between a design and itself, or a copy of it", () => {
    const d = design(page("p1", shape("a"), shape("b")), page("p2"));
    expect(nothingChanged(compareDesigns(d, d))).toBe(true);
    const copy = JSON.parse(JSON.stringify(d)) as typeof d;
    const c = compareDesigns(d, copy);
    expect(nothingChanged(c)).toBe(true);
    expect(c.pages.map((p) => p.change)).toEqual(["same", "same"]);
    expect(c.counts).toEqual({ pagesAdded: 0, pagesRemoved: 0, pagesChanged: 0, added: 0, removed: 0, changed: 0 });
  });

  it("names the elements added, removed and changed on a page, with their boxes", () => {
    const before = design(page("p1", shape("a"), shape("b"), shape("c")));
    const after = design(page("p1", shape("a"), shape("b", 300), shape("d")));
    const c = compareDesigns(before, after);
    expect(c.pages).toHaveLength(1);
    expect(c.pages[0].change).toBe("changed");
    expect(c.pages[0].elements).toEqual([
      { id: "b", change: "changed", box: { x: 300, y: 20, width: 100, height: 50 }, was: { x: 10, y: 20, width: 100, height: 50 } },
      { id: "d", change: "added", box: { x: 10, y: 20, width: 100, height: 50 } },
      { id: "c", change: "removed", box: { x: 10, y: 20, width: 100, height: 50 } },
    ]);
    expect(c.counts).toMatchObject({ pagesChanged: 1, added: 1, removed: 1, changed: 1 });
  });

  it("counts a change of text, colour or order as a change, and an absent field as the same as undefined", () => {
    const text = createText({ id: "t", text: "Hello" });
    const edited = { ...text, paragraphs: [{ ...text.paragraphs[0], runs: [{ ...text.paragraphs[0].runs[0], text: "Hello there" }] }] };
    expect(compareDesigns(design(createPage({ id: "p", elements: [text] })), design(createPage({ id: "p", elements: [edited] }))).pages[0].elements[0].change).toBe("changed");
    // a field set to undefined is a field that is not there, as when it is stored
    const a = shape("a");
    expect(nothingChanged(compareDesigns(design(page("p", a)), design(page("p", { ...a, blend: undefined }))))).toBe(true);
    expect(nothingChanged(compareDesigns(design(page("p", a)), design(page("p", { ...a, opacity: 0.5 }))))).toBe(false);
    // the order of the elements is the order they are painted in
    const c = compareDesigns(design(page("p", shape("a"), shape("b"))), design(page("p", shape("b"), shape("a"))));
    expect(c.pages[0].change).toBe("same");
  });

  it("puts a removed page back where it was, counts an added one, and tells a page that only moved", () => {
    const before = design(page("p1"), page("p2", shape("x")), page("p3"));
    const after = design(page("p3"), page("p1"), page("p4", shape("y")));
    const c = compareDesigns(before, after);
    expect(c.pages.map((p) => `${p.id}:${p.change}`)).toEqual(["p3:changed", "p1:changed", "p2:removed", "p4:added"]);
    expect(c.pages[0].moved).toBe(true);
    expect(c.pages[1].moved).toBe(true);
    expect(c.pages[2].elements).toEqual([expect.objectContaining({ id: "x", change: "removed" })]);
    expect(c.counts).toMatchObject({ pagesAdded: 1, pagesRemoved: 1, pagesChanged: 2, added: 0, removed: 0 });
    // the first page removed goes first
    const first = compareDesigns(design(page("p1"), page("p2")), design(page("p2")));
    expect(first.pages.map((p) => `${p.id}:${p.change}`)).toEqual(["p1:removed", "p2:same"]);
  });

  it("tells a change of the page itself and of the design's size", () => {
    const p = page("p1");
    const c = compareDesigns(design(p), { ...design({ ...p, background: { type: "solid", color: "#ff0000" } }), width: 1080 });
    expect(c.pages[0]).toMatchObject({ change: "changed", pageChanged: true, elements: [] });
    expect(c.resized).toBe(true);
    expect(nothingChanged(c)).toBe(false);
  });
});
