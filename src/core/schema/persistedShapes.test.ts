/**
 * Tripwires for "a stored shape changed". They do not decide anything: they make a change to what Craftly stores impossible
 * to make by accident, and say what to do next (docs/MIGRATIONS.md has the reasons and the recipe).
 *
 *   1. the shape of a design the code writes, with every optional field set (`completeDesign`, which the compiler checks
 *      against the types), is compared with the frozen design of the current version: a field the code writes now and the
 *      frozen design does not have, or the other way round, has to be named below, on purpose
 *   2. the same for the records beside designs: summary, folder, brand kit, saved version, upload
 *   3. nobody opens the library's database, or writes a format version, anywhere but where the steps are
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import records from "@/test/fixtures/schema/records-v1.json";
import syncRecord from "@/test/fixtures/schema/sync-record-v2.json";
import { completeDesign, completeRecords } from "@/test/schema/complete";
import { CURRENT_DESIGN_VERSION } from "./design";

/** Every path of a document with the kinds of value found there ("$.pages[].elements[].fill: null|object"). Arrays are folded into `[]`. */
function shapeOf(value: unknown, skip: readonly string[] = []): string[] {
  const kinds = new Map<string, Set<string>>();
  const visit = (node: unknown, path: string) => {
    if (skip.includes(path)) return;
    const kind = node === null ? "null" : Array.isArray(node) ? "array" : typeof node;
    (kinds.get(path) ?? kinds.set(path, new Set()).get(path)!).add(kind);
    if (Array.isArray(node)) node.forEach((item) => visit(item, `${path}[]`));
    else if (kind === "object") for (const [key, child] of Object.entries(node as object)) visit(child, `${path}.${key}`);
  };
  visit(value, "$");
  return [...kinds].map(([path, set]) => `${path}: ${[...set].sort().join("|")}`).sort();
}

const difference = (a: string[], b: string[]) => a.filter((line) => !b.includes(line));

/**
 * What differs on purpose between the code and the frozen documents, and nothing else. Empty at the first version.
 * A line here is a decision for a review: a field that the code writes now and the frozen document lacks is optional for good
 * (older designs never get it), so everything that reads it needs a default; one that the code stopped writing may still be in
 * what is stored. Whatever is not optional is not a line here but a new version and a migration step.
 */
/** A line's `start` and `end` (2026-11-09, src/core/connectors.ts): the elements that an end is attached to. Optional for good: an older design has free ends. */
const LINE_ATTACHMENTS = [
  "$.pages[].elements[].children[].end.anchor: string",
  "$.pages[].elements[].children[].end.elementId: string",
  "$.pages[].elements[].children[].end: object",
  "$.pages[].elements[].children[].start.anchor: string",
  "$.pages[].elements[].children[].start.elementId: string",
  "$.pages[].elements[].children[].start: object",
  "$.pages[].elements[].children[].label: string",
  "$.pages[].elements[].children[].routing: string",
  "$.pages[].elements[].children[].route: array",
  "$.pages[].elements[].children[].route[].x: number",
  "$.pages[].elements[].children[].route[].y: number",
  "$.pages[].elements[].children[].route[]: object",
  "$.pages[].elements[].end.anchor: string",
  "$.pages[].elements[].end.elementId: string",
  "$.pages[].elements[].end: object",
  "$.pages[].elements[].start.anchor: string",
  "$.pages[].elements[].start.elementId: string",
  "$.pages[].elements[].start: object",
  "$.pages[].elements[].label: string",
  "$.pages[].elements[].routing: string",
  "$.pages[].elements[].route: array",
  "$.pages[].elements[].route[]: object",
  "$.pages[].elements[].route[].x: number",
  "$.pages[].elements[].route[].y: number",
];
/** An element's `blend` (2026-11-10, src/core/blend.ts): how it mixes with what is under it. Optional for good: an element with none is Normal. */
const BLEND = ["$.pages[].elements[].blend: string", "$.pages[].elements[].children[].blend: string"];
/** A design's `live` (2026-11-09, docs/COLLABORATION.md): where it is shared with other people, kept on this device only. Optional for good: a design that is not shared has none. `ownerKey` (2026-11-10) is the key that ends the sharing; a link without it only leaves the room on this device. */
const LIVE_LINK = [
  "$.live.key: string",
  "$.live.ownerKey: string",
  "$.live.role: string",
  "$.live.room: string",
  "$.live.server: string",
  "$.live.viewKey: string",
  "$.live: object",
];
/**
 * A design's `comments` (2026-11-14, src/core/comments.ts, docs/COLLABORATION.md "Comments"): notes pinned to places of the pages.
 * Optional for good: an older design has none, which every reader takes as an empty list, and an older release that reads a design
 * with them keeps the field as it is (a file's other fields pass through `portableDesign`) and draws nothing of it.
 */
const COMMENTS = [
  "$.comments: array",
  "$.comments[].anchor.dx: number",
  "$.comments[].anchor.dy: number",
  "$.comments[].anchor.elementId: string",
  "$.comments[].anchor.x: number",
  "$.comments[].anchor.y: number",
  "$.comments[].anchor: object",
  "$.comments[].author.colorIndex: number",
  "$.comments[].author.name: string",
  "$.comments[].author: object",
  "$.comments[].createdAt: number",
  "$.comments[].editedAt: number",
  "$.comments[].id: string",
  "$.comments[].pageId: string",
  "$.comments[].replies: array",
  "$.comments[].replies[].author.colorIndex: number",
  "$.comments[].replies[].author.name: string",
  "$.comments[].replies[].author: object",
  "$.comments[].replies[].createdAt: number",
  "$.comments[].replies[].editedAt: number",
  "$.comments[].replies[].id: string",
  "$.comments[].replies[].text: string",
  "$.comments[].replies[]: object",
  "$.comments[].resolved: boolean",
  "$.comments[].text: string",
  "$.comments[]: object",
];
/**
 * A summary's `revision` (2026-11-10, src/core/library.ts): a new one with every write of the design, so that a tab that holds an
 * older copy does not write over a newer one. Optional for good: a summary stored before it has none, which is read as `null`.
 */
const REVISION = ["$.revision: string"];
/**
 * The `space` of a summary, a folder and an upload (2026-11-17, database step 2, docs/ACCOUNTS.md): the space of an account
 * server that it belongs to. Optional for good: a record without one is on this device only, which every record before accounts is.
 */
const SPACE = ["$.space: string"];
/**
 * A chart's `stacked`, `valueAxisTitle` and `categoryAxisTitle` (2026-11-23, src/render/chartText.ts): series on top of each other,
 * and the words along the two axes. Optional for good: a chart without them is drawn side by side and without titles, as before.
 */
const CHART_EXTRAS = [
  "$.pages[].elements[].categoryAxisTitle: string",
  "$.pages[].elements[].percent: boolean",
  "$.pages[].elements[].stacked: boolean",
  "$.pages[].elements[].valueAxisTitle: string",
];
const TABLE_EXTRAS = [
  "$.pages[].elements[].cellStyles: object",
  "$.pages[].elements[].cellStyles.0:0: object",
  "$.pages[].elements[].cellStyles.0:0.align: string",
  "$.pages[].elements[].cellStyles.0:0.bold: boolean",
  "$.pages[].elements[].cellStyles.0:0.color: string",
  "$.pages[].elements[].cellStyles.0:0.fill: string",
  "$.pages[].elements[].merges: array",
  "$.pages[].elements[].merges[]: object",
  "$.pages[].elements[].merges[].col: number",
  "$.pages[].elements[].merges[].colSpan: number",
  "$.pages[].elements[].merges[].row: number",
  "$.pages[].elements[].merges[].rowSpan: number",
];
const FILTER_EXTRAS = ["curves", "highlights", "levels", "shadows", "sharpen", "tint"].map((key) => `$.pages[].elements[].filter.${key}: number`);
/** A run's numeric `weight` is optional: without it the run keeps using `bold` or the containing text box's weight. */
const RUN_WEIGHT = ["$.pages[].elements[].paragraphs[].runs[].weight: number", "$.pages[].elements[].children[].paragraphs[].runs[].weight: number"];
/**
 * The optional fields that were added to designs of version 1, each named above. The frozen designs of version 2 have them all
 * (version 2 came with the video element), so they are no longer a difference from the current frozen design; the test of version
 * 2 below checks that it is version 1 with these and the video element, and nothing else.
 */
const ADDED_TO_V1 = [
  ...COMMENTS,
  ...LIVE_LINK,
  ...BLEND,
  ...LINE_ATTACHMENTS,
  ...CHART_EXTRAS,
  ...TABLE_EXTRAS,
  ...FILTER_EXTRAS,
  ...RUN_WEIGHT,
  "$.margin: number",
  "$.gridSize: number",
  "$.pages[].elements[].maskPath: string",
  "$.pages[].elements[].crop.rotation: number",
].sort();
/** What a video element (version 2, src/core/types.ts) has that no element of version 1 had. */
const VIDEO = [
  "$.pages[].elements[].duration: number",
  "$.pages[].elements[].muted: boolean",
  "$.pages[].elements[].speed: number",
  "$.pages[].elements[].trimEnd: number",
  "$.pages[].elements[].trimStart: number",
];
/** A clip's volume and fades (2026-11-25): optional, read with defaults (clipVolume and clipFades in src/core/animation.ts). */
const CLIP_SOUND = ["$.pages[].elements[].fadeIn: number", "$.pages[].elements[].fadeOut: number", "$.pages[].elements[].volume: number"];
/** A clip that plays once (2026-11-25): optional, absent means over and over as before. */
const CLIP_ONCE = ["$.pages[].elements[].once: boolean"];
/** When a clip starts on its page (2026-11-25): optional, absent means at once as before. */
const CLIP_START = ["$.pages[].elements[].startAt: number"];
/** A clip's typed captions (2026-11-25): optional, cleaned where they are read (clipCaptions in src/core/animation.ts). */
const CLIP_CAPTIONS = [
  "$.pages[].elements[].captions: array",
  "$.pages[].elements[].captions[].end: number",
  "$.pages[].elements[].captions[].start: number",
  "$.pages[].elements[].captions[].text: string",
  "$.pages[].elements[].captions[]: object",
];
/** How a clip's captions look (2026-11-26): optional, cleaned where it is read (clipCaptionStyle in src/core/animation.ts). */
const CLIP_CAPTION_STYLE = [
  "$.pages[].elements[].captionStyle: object",
  "$.pages[].elements[].captionStyle.band: string",
  "$.pages[].elements[].captionStyle.color: string",
  "$.pages[].elements[].captionStyle.family: string",
  "$.pages[].elements[].captionStyle.font: string",
  "$.pages[].elements[].captionStyle.place: string",
  "$.pages[].elements[].captionStyle.size: string",
];
/** Where a loop carried on from a split page begins its first play (2026-11-26): optional, cleaned where it is read (clipLoopFrom). */
const CLIP_LOOP_FROM = ["$.pages[].elements[].loopFrom: number"];

/** The optional fields of clips added to version 2: the frozen designs of version 3 have them all (version 3 came with the sounds). */
const ADDED_TO_V2 = [...CLIP_SOUND, ...CLIP_ONCE, ...CLIP_START, ...CLIP_CAPTIONS, ...CLIP_CAPTION_STYLE, ...CLIP_LOOP_FROM].sort();
/** What the sounds of a design (version 3, AudioTrack in src/core/types.ts) brought. */
const AUDIO = [
  "$.audio: array",
  "$.audio[]: object",
  "$.audio[].duration: number",
  "$.audio[].fadeIn: number",
  "$.audio[].fadeOut: number",
  "$.audio[].id: string",
  "$.audio[].loop: boolean",
  "$.audio[].name: string",
  "$.audio[].src: string",
  "$.audio[].startAt: number",
  "$.audio[].trimEnd: number",
  "$.audio[].trimStart: number",
  "$.audio[].volume: number",
];

/** How many pages after its own a clip runs on under (2026-11-27): optional, absent means its own page only (clipRunsOn in src/core/carriedClips.ts). */
const CLIP_RUNS_ON = ["$.pages[].elements[].runsOn: number"];

/** A version's name and where it is shared (2026-11-29): optional, absent means a version without a name, kept on this device only. */
const NAMED_VERSION = ["$.name: string", "$.share.id: string", "$.share.sent: boolean", "$.share: object"];

const ADDED: Record<string, string[]> = {
  // in the order the shapes are listed: by path
  design: [...CLIP_RUNS_ON],
  summary: [...REVISION, ...SPACE],
  folder: SPACE,
  brandKit: [],
  version: NAMED_VERSION,
  upload: SPACE,
};
const DROPPED: Record<string, string[]> = { design: [], summary: [], folder: [], brandKit: [], version: [], upload: [] };

const WHAT_NEXT =
  "\nIf the field is optional and every reader copes without it, name it in ADDED / DROPPED (src/core/schema/persistedShapes.test.ts).\n" +
  "If it is required, was renamed, or means something else, raise the version and add a migration step, with frozen documents of the new version (docs/MIGRATIONS.md).";

describe("the shape of a design", () => {
  const fixtures = import.meta.glob<Record<string, unknown>>("../../test/fixtures/schema/design-v*-full.json", { eager: true, import: "default" });
  const frozen = fixtures[`../../test/fixtures/schema/design-v${CURRENT_DESIGN_VERSION}-full.json`];
  const written = shapeOf(completeDesign());

  it("has a frozen design with every field for the current version", () => {
    expect(frozen, `raising CURRENT_DESIGN_VERSION needs src/test/fixtures/schema/design-v${CURRENT_DESIGN_VERSION}-full.json (src/test/fixtures/schema/README.md)`).toBeDefined();
  });

  it("is the shape the frozen design has, apart from what is named as added on purpose", () => {
    expect(difference(written, shapeOf(frozen)), `a design is now written with something the frozen design does not have:${WHAT_NEXT}`).toEqual(ADDED.design);
  });

  it("keeps everything the frozen design has, apart from what is named as dropped on purpose", () => {
    expect(difference(shapeOf(frozen), written), `a design is no longer written with something the frozen design has:${WHAT_NEXT}`).toEqual(DROPPED.design);
  });

  it("is at version 2 version 1 with the fields added to it and the video element, and nothing else", () => {
    const v1 = fixtures["../../test/fixtures/schema/design-v1-full.json"];
    const v2 = fixtures["../../test/fixtures/schema/design-v2-full.json"];
    expect(difference(shapeOf(v2), shapeOf(v1)).sort()).toEqual([...ADDED_TO_V1, ...VIDEO].sort());
    expect(difference(shapeOf(v1), shapeOf(v2))).toEqual([]);
  });

  it("is at version 3 version 2 with the fields added to its clips and the sounds of the design, and nothing else", () => {
    const v2 = fixtures["../../test/fixtures/schema/design-v2-full.json"];
    const v3 = fixtures["../../test/fixtures/schema/design-v3-full.json"];
    expect(difference(shapeOf(v3), shapeOf(v2)).sort()).toEqual([...ADDED_TO_V2, ...AUDIO].sort());
    expect(difference(shapeOf(v2), shapeOf(v3))).toEqual([]);
  });

  it("covers every kind of element, of page background and of fill", () => {
    const text = JSON.stringify(completeDesign());
    for (const type of ["text", "shape", "line", "image", "graphic", "group", "table", "chart", "video"]) expect(text).toContain(`"type":"${type}"`);
    for (const type of ["solid", "linear", "radial", "pattern", "image"]) expect(text).toContain(`"type":"${type}"`);
  });
});

describe("the shape of the records beside designs", () => {
  const written = completeRecords();
  // the upload's picture is not JSON, and a saved version holds a design, which the tests above cover
  const { blob: _blob, ...uploadFields } = written.asset;

  it.each([
    ["summary", written.summary, records.summary, []],
    ["folder", written.folder, records.folder, []],
    ["brandKit", written.brandKit, records.brandKit, []],
    ["version", written.version, records.version, ["$.design"]],
    ["upload", uploadFields, records.asset, []],
  ])("%s is what the frozen record is, apart from what is named on purpose", (name, now, frozen, skip) => {
    const code = shapeOf(now, skip as string[]);
    const stored = shapeOf(frozen, skip as string[]);
    expect(difference(code, stored), `a ${name} record is now written with something the frozen one does not have:${WHAT_NEXT}`).toEqual(ADDED[name]);
    expect(difference(stored, code), `a ${name} record is no longer written with something the frozen one has:${WHAT_NEXT}`).toEqual(DROPPED[name]);
  });

  it("a record of the sync store (database step 2) is what the frozen one is", () => {
    // the store came with step 2, so its record has a frozen file of its own; it belongs to the device and is in no backup
    expect(shapeOf(written.sync), `a sync record is now written in another shape:${WHAT_NEXT}`).toEqual(shapeOf(syncRecord));
  });
});

describe("where formats and the database are touched", () => {
  /** Every source file that ships: not tests, not the test helpers, not the development pages. */
  function sources(directory: string): string[] {
    return readdirSync(directory).flatMap((entry) => {
      const path = join(directory, entry);
      if (statSync(path).isDirectory()) return entry === "test" || entry === "dev" ? [] : sources(path);
      return /\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry) && !entry.endsWith(".d.ts") ? [path] : [];
    });
  }
  const code = (path: string) =>
    readFileSync(path, "utf8")
      .split(/\r?\n/)
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line));
  const files = sources(join(process.cwd(), "src"));
  const here = (path: string) => relative(join(process.cwd(), "src"), path).split(sep).join("/");

  it("keeps the number of a format in one place: nothing else writes `version: <n>`, `craftly: <n>` or `craftlyBackup: <n>`", () => {
    const hardCoded = files.flatMap((path) =>
      code(path)
        .filter((line) => /\b(version|craftly|craftlyBackup):\s*\d/.test(line))
        .map((line) => `${here(path)}: ${line.trim()}`),
    );
    expect(hardCoded).toEqual([]);
  });

  it("opens the library's database in one place, the one that runs its steps (the model cache has its own database and is rebuilt from the network)", () => {
    const opening = files.filter((path) => code(path).some((line) => /indexedDB\.open\(/.test(line))).map(here);
    expect(opening.sort()).toEqual(["core/schema/database.ts", "ml/modelStore.ts"]);
  });
});
