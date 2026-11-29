/**
 * What changed between two versions of a design, as the version history shows it: page by page, which elements were added, removed
 * or changed, with the box each one takes on its page (to be outlined on a picture of the page).
 *
 * Pages and elements are matched by their ids, which stay the same through every edit of a design (a page or an element that is
 * duplicated gets a new id, and so counts as added). An element is changed when anything of it differs (its place, its colour,
 * its text ...); a group is one element, changed when anything inside it is. Comments are not compared: they are a conversation
 * about the design, not the design.
 */
import type { Design, DesignElement, Page } from "./types";

export type Change = "added" | "removed" | "changed";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ElementChange {
  id: string;
  change: Change;
  /** on its page, in the design's units: where it is after, or where it was for one that was removed */
  box: Box;
  /** the box it had before, for one that changed */
  was?: Box;
}

export interface PageComparison {
  /** the page's id */
  id: string;
  before: Page | null;
  after: Page | null;
  change: Change | "same";
  /** the page itself (its background, name, notes, length, transition) differs, besides its elements */
  pageChanged: boolean;
  /** moved to another place among the pages that are in both */
  moved: boolean;
  elements: ElementChange[];
}

export interface Comparison {
  /** the pages of both, in the order of the later one, with a removed page where it was */
  pages: PageComparison[];
  /** the size of the design differs */
  resized: boolean;
  counts: { pagesAdded: number; pagesRemoved: number; pagesChanged: number; added: number; removed: number; changed: number };
}

/** Equal as stored: the same JSON, keys in any order. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((item, i) => same(item, other[i]));
  }
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

const boxOf = (el: DesignElement): Box => ({ x: el.x, y: el.y, width: Math.max(1, el.width), height: Math.max(1, el.height) });

function compareElements(before: readonly DesignElement[], after: readonly DesignElement[]): ElementChange[] {
  const old = new Map(before.map((el) => [el.id, el]));
  const now = new Set(after.map((el) => el.id));
  const out: ElementChange[] = [];
  for (const el of after) {
    const was = old.get(el.id);
    if (!was) out.push({ id: el.id, change: "added", box: boxOf(el) });
    else if (!same(was, el)) out.push({ id: el.id, change: "changed", box: boxOf(el), was: boxOf(was) });
  }
  for (const el of before) if (!now.has(el.id)) out.push({ id: el.id, change: "removed", box: boxOf(el) });
  return out;
}

/** The page without its elements, to tell a change of the page itself. */
const pageItself = ({ elements: _elements, ...rest }: Page) => rest;

export function compareDesigns(before: Pick<Design, "width" | "height" | "pages">, after: Pick<Design, "width" | "height" | "pages">): Comparison {
  const oldPages = new Map(before.pages.map((p, i) => [p.id, { page: p, index: i }]));
  const newIds = new Set(after.pages.map((p) => p.id));
  const counts = { pagesAdded: 0, pagesRemoved: 0, pagesChanged: 0, added: 0, removed: 0, changed: 0 };

  // the order of the pages that are in both, before and after, to tell one that moved
  const keptBefore = before.pages.filter((p) => newIds.has(p.id)).map((p) => p.id);
  const keptAfter = after.pages.filter((p) => oldPages.has(p.id)).map((p) => p.id);
  const rankBefore = new Map(keptBefore.map((id, i) => [id, i]));

  const compared = new Map<string, PageComparison>();
  for (const page of after.pages) {
    const was = oldPages.get(page.id)?.page ?? null;
    if (!was) {
      const elements = page.elements.map((el): ElementChange => ({ id: el.id, change: "added", box: boxOf(el) }));
      compared.set(page.id, { id: page.id, before: null, after: page, change: "added", pageChanged: false, moved: false, elements });
      counts.pagesAdded++;
      continue;
    }
    const elements = compareElements(was.elements, page.elements);
    const pageChanged = !same(pageItself(was), pageItself(page));
    const moved = rankBefore.get(page.id) !== keptAfter.indexOf(page.id);
    const change = elements.length || pageChanged || moved ? "changed" : "same";
    if (change === "changed") counts.pagesChanged++;
    compared.set(page.id, { id: page.id, before: was, after: page, change, pageChanged, moved, elements });
  }

  // the removed pages go back where they were: after the page that was before them and is still there
  const pages: PageComparison[] = after.pages.map((p) => compared.get(p.id)!);
  for (let i = 0; i < before.pages.length; i++) {
    const page = before.pages[i];
    if (newIds.has(page.id)) continue;
    counts.pagesRemoved++;
    const elements = page.elements.map((el): ElementChange => ({ id: el.id, change: "removed", box: boxOf(el) }));
    const removed: PageComparison = { id: page.id, before: page, after: null, change: "removed", pageChanged: false, moved: false, elements };
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const prev = pages.findIndex((c) => c.id === before.pages[j].id);
      if (prev >= 0) {
        at = prev + 1;
        break;
      }
    }
    pages.splice(at, 0, removed);
  }

  for (const page of pages) {
    if (page.change === "added" || page.change === "removed") continue;
    for (const el of page.elements) counts[el.change]++;
  }
  return { pages, resized: before.width !== after.width || before.height !== after.height, counts };
}

/** True when nothing differs that the comparison shows. */
export const nothingChanged = (c: Comparison) => !c.resized && c.pages.every((p) => p.change === "same");
