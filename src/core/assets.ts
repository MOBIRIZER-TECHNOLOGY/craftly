/**
 * Uploaded media (the "Uploads" tab). Files are stored as Blobs in IndexedDB
 * and referenced from documents as `asset:<id>`.
 */
import { m } from "@/i18n";
import { uid } from "./ids";
import { dbDelete, dbGet, dbGetAll, dbPut, dbPutMany, openDb, wrap, writeTransaction } from "./persistence";
import { parseViewBox } from "./svg";
import { svgProblem } from "./svgSafety";
import type { Asset } from "./types";

const listeners = new Set<() => void>();
export const subscribeAssets = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
const emit = () => listeners.forEach((l) => l());

const urlCache = new Map<string, string>();

export const ACCEPTED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml", "image/avif", "image/bmp"];

/**
 * The clips an upload may be (src/render/videos.ts plays them): the formats browsers play. A clip is stored under its own type, so
 * that a blob: address of it is a video and nothing else.
 */
export const ACCEPTED_VIDEO_TYPES = ["video/mp4", "video/webm", "video/ogg"];
const VIDEO_EXTENSIONS: Record<string, string> = { mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", ogv: "video/ogg" };
/** The largest clip that is kept, in bytes: it stays in this browser's storage, whole. */
export const MAX_VIDEO_BYTES = 250 * 1024 * 1024;

/** The type a clip is stored under, from its own type or (with no type, or a vague one) its name; null for anything that is not one of ACCEPTED_VIDEO_TYPES. */
export function videoType(blob: Blob, name = ""): string | null {
  const own = blob.type.toLowerCase().split(";")[0].trim();
  if (ACCEPTED_VIDEO_TYPES.includes(own)) return own;
  if (own && own !== "application/octet-stream") return null;
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  return VIDEO_EXTENSIONS[ext] ?? null;
}

export function isAcceptedVideo(file: File): boolean {
  return videoType(file, file.name) !== null;
}

/** The size and the length of a clip, read by the browser from its first bytes; null when it cannot play it. */
export function videoInfo(blob: Blob, timeoutMs = 15_000): Promise<{ width: number; height: number; duration: number } | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const video = document.createElement("video");
    let done = false;
    const finish = (info: { width: number; height: number; duration: number } | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      resolve(info);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    video.muted = true;
    video.preload = "metadata";
    video.onerror = () => finish(null);
    const read = () => {
      const { videoWidth: width, videoHeight: height, duration } = video;
      finish(width > 0 && height > 0 ? { width, height, duration: Number.isFinite(duration) && duration > 0 ? duration : 0 } : null);
    };
    video.onloadedmetadata = () => {
      if (Number.isFinite(video.duration)) return read();
      // a recording made in a browser (MediaRecorder) says Infinity until it has been read to the end: a seek far past it makes the
      // browser find the end, and the length is known then (or read as unknown, 0, when it is not)
      video.ondurationchange = () => {
        if (Number.isFinite(video.duration)) read();
      };
      video.onseeked = read;
      video.currentTime = 1e101;
    };
    video.src = url;
  });
}

/**
 * The sounds an upload may be (music or a voice for the timeline: src/core/audioTracks.ts): the formats browsers play. A sound is
 * stored under one of these types, so that a blob: address of it is a sound and nothing else.
 */
export const ACCEPTED_AUDIO_TYPES = ["audio/mpeg", "audio/mp4", "audio/aac", "audio/wav", "audio/ogg", "audio/webm", "audio/flac"];
/** Other names browsers and systems give the same formats. */
const AUDIO_ALIASES: Record<string, string> = {
  "audio/mp3": "audio/mpeg",
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/x-aac": "audio/aac",
  "audio/wave": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/x-flac": "audio/flac",
  "audio/opus": "audio/ogg",
};
const AUDIO_EXTENSIONS: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  weba: "audio/webm",
  flac: "audio/flac",
};
/** The largest sound that is kept, in bytes (as large as a clip). */
export const MAX_AUDIO_BYTES = MAX_VIDEO_BYTES;

/** The type a sound is stored under, from its own type or (with no type, or a vague one) its name; null for anything that is not one of ACCEPTED_AUDIO_TYPES. */
export function audioType(blob: Blob, name = ""): string | null {
  const raw = blob.type.toLowerCase().split(";")[0].trim();
  const own = AUDIO_ALIASES[raw] ?? raw;
  if (ACCEPTED_AUDIO_TYPES.includes(own)) return own;
  if (own && own !== "application/octet-stream") return null;
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  return AUDIO_EXTENSIONS[ext] ?? null;
}

export function isAcceptedAudio(file: File): boolean {
  return audioType(file, file.name) !== null;
}

/** The length of a sound in seconds, read by the browser from its first bytes; null when it cannot play it. */
export function audioInfo(blob: Blob, timeoutMs = 15_000): Promise<{ duration: number } | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const audio = document.createElement("audio");
    let done = false;
    const finish = (info: { duration: number } | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      audio.removeAttribute("src");
      audio.load();
      URL.revokeObjectURL(url);
      resolve(info);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    audio.preload = "metadata";
    audio.onerror = () => finish(null);
    const read = () => finish(Number.isFinite(audio.duration) && audio.duration > 0 ? { duration: audio.duration } : null);
    audio.onloadedmetadata = () => {
      if (Number.isFinite(audio.duration)) return read();
      // a browser's own recording says Infinity until it has been read to the end (as for a clip, in videoInfo)
      audio.ondurationchange = () => {
        if (Number.isFinite(audio.duration)) read();
      };
      audio.onseeked = read;
      audio.currentTime = 1e101;
    };
    audio.src = url;
  });
}

/** A sound this browser cannot play is refused with these words. */
export const UNPLAYABLE_AUDIO_MESSAGE = m.core.unplayableAudio;
/** A sound over MAX_AUDIO_BYTES is refused with these words. */
export const AUDIO_TOO_BIG_MESSAGE = m.core.audioTooBig(MAX_AUDIO_BYTES / (1024 * 1024));

/** A clip this browser cannot play is refused with these words. */
export const UNPLAYABLE_VIDEO_MESSAGE = m.core.unplayableVideo;
/** A clip over MAX_VIDEO_BYTES is refused with these words. */
export const VIDEO_TOO_BIG_MESSAGE = m.core.videoTooBig(MAX_VIDEO_BYTES / (1024 * 1024));

/** An SVG that could not be kept and could not be drawn either is refused with these words. */
export const UNDRAWABLE_SVG_MESSAGE = m.core.undrawableSvg;

const SVG_TYPE = "image/svg+xml";
/** The longest side, in pixels, of the picture an SVG is drawn as: twice its own size, but not under the first and not over the second. */
const DRAWN_MIN = 1024;
const DRAWN_MAX = 2048;

const flattenedListeners = new Set<() => void>();
/** Called each time an SVG was stored as a picture because it was more than plain drawing (src/uploadNotices.ts tells the person). */
export const subscribeFlattenedSvg = (cb: () => void) => {
  flattenedListeners.add(cb);
  return () => flattenedListeners.delete(cb);
};

async function decoded<T>(blob: Blob, read: (img: HTMLImageElement) => T | Promise<T>): Promise<T> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return await read(img);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function measure(blob: Blob, markup?: string): Promise<{ width: number; height: number }> {
  const vb = markup === undefined ? null : parseViewBox(markup);
  if (vb) return { width: vb.w, height: vb.h };
  return decoded(blob, (img) => ({ width: img.naturalWidth || 800, height: img.naturalHeight || 600 }));
}

/**
 * The SVG as a PNG. An image element runs no script and asks no other computer for anything, whatever the markup says, and what
 * it shows is painted on a canvas and read back as pixels: the result is a picture and nothing else. A browser that will not draw
 * it, or will not hand the pixels out, leaves nothing to keep.
 */
async function drawAsPicture(markup: string): Promise<{ blob: Blob; width: number; height: number }> {
  try {
    return await decoded(new Blob([markup], { type: SVG_TYPE }), async (img) => {
      const stated = parseViewBox(markup);
      const w = stated?.w ?? img.naturalWidth;
      const h = stated?.h ?? img.naturalHeight;
      if (!(w > 0 && h > 0)) throw new Error("no size");
      const longest = Math.max(w, h);
      const scale = Math.min(DRAWN_MAX, Math.max(DRAWN_MIN, longest * 2)) / longest;
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      (canvas.getContext("2d") as CanvasRenderingContext2D).drawImage(img, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("no picture");
      return { blob, width: canvas.width, height: canvas.height };
    });
  } catch {
    throw new Error(UNDRAWABLE_SVG_MESSAGE);
  }
}

export interface CheckedUpload {
  /** what is stored: its type is always `mime` */
  blob: Blob;
  kind: Asset["kind"];
  mime: string;
  /** the markup, when it is kept as an SVG */
  markup?: string;
  /** the size in pixels, when an SVG was drawn as a picture */
  drawn?: { width: number; height: number };
}

const typed = (blob: Blob, mime: string) => (blob.type === mime ? blob : new Blob([blob], { type: mime }));

/**
 * What may be stored of a picture that came from outside: an upload, a project file, a backup, somebody else in a shared design.
 * Every one of them goes through here, because a stored upload is shown through a blob: address, and a browser that is sent to
 * such an address ("Open image in new tab") runs what it finds there as a page of this site.
 *   - An SVG that is plain drawing (`svgProblem`) is kept as it is.
 *   - Any other SVG (a style sheet, a comment, a script, a link, a picture from the web) is not kept as an SVG: it is drawn and
 *     stored as a PNG, and `subscribeFlattenedSvg` is told. One that cannot be drawn is refused (`UNDRAWABLE_SVG_MESSAGE`).
 *   - A clip of ACCEPTED_VIDEO_TYPES (by its type, or by its name when it has none) is kept under that type, and so is a sound of
 *     ACCEPTED_AUDIO_TYPES (under the usual name of its type: "audio/x-wav" is kept as "audio/wav").
 *   - Anything else is stored under its own type only when that is a picture type, and as a PNG otherwise, so that nothing is
 *     ever stored as a page.
 * An SVG is known by its type or by the name it came with. The size of the picture is not measured here.
 */
export async function checkUpload(blob: Blob, name = ""): Promise<CheckedUpload> {
  const video = videoType(blob, name);
  if (video) return { blob: typed(blob, video), kind: "video", mime: video };
  const audio = audioType(blob, name);
  if (audio) return { blob: typed(blob, audio), kind: "audio", mime: audio };
  if (!/svg/i.test(blob.type) && !/\.svg$/i.test(name)) {
    const mime = blob.type.startsWith("image/") ? blob.type : "image/png";
    return { blob: typed(blob, mime), kind: "image", mime };
  }
  const markup = await blob.text();
  if (svgProblem(markup) === null) return { blob: typed(blob, SVG_TYPE), kind: "svg", mime: SVG_TYPE, markup };
  const drawn = await drawAsPicture(markup);
  flattenedListeners.forEach((l) => l());
  return { blob: drawn.blob, kind: "image", mime: "image/png", drawn: { width: drawn.width, height: drawn.height } };
}

/**
 * The bytes of an upload as they are stored by a browser whose database will not keep a Blob: WebKit in a private window (and
 * Playwright's WebKit) refuses one with "Error preparing Blob/File data to be stored in object store", but keeps an ArrayBuffer.
 */
interface StoredBytes {
  bytes: ArrayBuffer;
  type: string;
}
/** An upload as it is in the "assets" store: with a Blob, or with its bytes (`StoredBytes`). */
export type StoredAsset = Omit<Asset, "blob"> & { blob: Blob | StoredBytes };

const PROBE_ID = "\u0000blob-probe";
let blobsKept: Promise<boolean> | null = null;

/**
 * Whether this browser's database keeps a Blob, asked once by writing one and taking the write back (the transaction is given
 * up either way, so nothing of it is ever stored).
 */
function databaseKeepsBlobs(): Promise<boolean> {
  blobsKept ??= openDb()
    .then(
      (db) =>
        new Promise<boolean>((resolve) => {
          const tx = db.transaction("assets", "readwrite");
          const settle = (kept: boolean) => {
            resolve(kept);
            try {
              tx.abort();
            } catch {
              // the transaction has already ended
            }
          };
          try {
            const request = tx.objectStore("assets").put({ id: PROBE_ID, blob: new Blob(["probe"]) });
            request.onsuccess = () => settle(true);
            request.onerror = (event) => {
              event.preventDefault();
              settle(false);
            };
          } catch {
            settle(false);
          }
        }),
    )
    .catch(() => {
      blobsKept = null;
      return true;
    });
  return blobsKept;
}

/** The upload as it can be stored here: as it is, or with its bytes in place of the Blob when the database will not keep one. */
export async function storableAsset(asset: Asset): Promise<StoredAsset> {
  if (await databaseKeepsBlobs()) return asset;
  return { ...asset, blob: { bytes: await asset.blob.arrayBuffer(), type: asset.blob.type || asset.mime } };
}

/** The upload as it was stored, with a Blob again. */
export function storedAsset(stored: StoredAsset): Asset {
  const { blob } = stored;
  if (blob instanceof Blob || !blob || typeof blob !== "object" || !("bytes" in blob)) return stored as Asset;
  return { ...stored, blob: new Blob([blob.bytes], { type: blob.type || stored.mime }) };
}

export function isAcceptedImage(file: File): boolean {
  return file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|svg|avif|bmp)$/i.test(file.name);
}

export async function prepareAssetFromFile(file: File, id = uid("a")): Promise<Asset> {
  const checked = await checkUpload(file, file.name);
  let size: { width: number; height: number };
  if (checked.kind === "video") {
    if (checked.blob.size > MAX_VIDEO_BYTES) throw new Error(VIDEO_TOO_BIG_MESSAGE);
    const info = await videoInfo(checked.blob);
    if (!info) throw new Error(UNPLAYABLE_VIDEO_MESSAGE);
    size = info;
  } else if (checked.kind === "audio") {
    if (checked.blob.size > MAX_AUDIO_BYTES) throw new Error(AUDIO_TOO_BIG_MESSAGE);
    if (!(await audioInfo(checked.blob))) throw new Error(UNPLAYABLE_AUDIO_MESSAGE);
    // a sound has no picture: no size
    size = { width: 0, height: 0 };
  } else size = checked.drawn ?? (await measure(checked.blob, checked.markup));
  return {
    id,
    name: file.name.replace(/\.[^.]+$/, "") || "Upload",
    kind: checked.kind,
    mime: checked.mime,
    size: checked.blob.size,
    width: size.width,
    height: size.height,
    createdAt: Date.now(),
    blob: checked.blob,
  };
}

export async function addAssetFromFile(file: File): Promise<Asset> {
  const asset = await prepareAssetFromFile(file);
  await dbPut("assets", await storableAsset(asset));
  emit();
  return asset;
}

/** Stores uploads from a backup as they are (ids kept) in one transaction and tells subscribers once. */
export async function restoreAssets(assets: Asset[]): Promise<void> {
  if (!assets.length) return;
  const stored = await Promise.all(assets.map(storableAsset));
  await dbPutMany(stored.map((value) => ({ store: "assets" as const, value })));
  emit();
}

/** Cache a collaborator's image without replacing a local upload with the same id. */
export async function cacheSharedAsset(asset: Asset): Promise<void> {
  const stored = await storableAsset(asset);
  const added = await writeTransaction(["assets"], async (tx) => {
    const store = tx.objectStore("assets");
    if ((await wrap(store.getKey(asset.id))) !== undefined) return false;
    store.add(stored);
    return true;
  });
  if (added) emit();
}

export async function listAssets(): Promise<Asset[]> {
  return (await dbGetAll<StoredAsset>("assets")).map(storedAsset).sort((a, b) => b.createdAt - a.createdAt);
}

export const getAsset = (id: string) => dbGet<StoredAsset>("assets", id).then((a) => (a ? storedAsset(a) : null));

export async function renameAsset(id: string, name: string): Promise<void> {
  const a = await getAsset(id);
  if (!a) return;
  await dbPut("assets", await storableAsset({ ...a, name: name.trim() || a.name }));
  emit();
}

export async function deleteAsset(id: string): Promise<void> {
  await dbDelete("assets", id);
  // a lookup still reading it makes no address for it now (getAssetUrl checks that it is still the one asked for)
  pendingUrls.delete(id);
  const url = urlCache.get(id);
  if (url) {
    URL.revokeObjectURL(url);
    urlCache.delete(id);
  }
  emit();
}

/** getAssetUrl lookups still reading the asset: a second call for the same id waits for the first, so one object URL is made, not two (the extra one never revoked). */
const pendingUrls = new Map<string, Promise<string | null>>();

/** Object URL for an asset (cached for the life of the page). */
export function getAssetUrl(id: string): Promise<string | null> {
  const hit = urlCache.get(id);
  if (hit) return Promise.resolve(hit);
  const running = pendingUrls.get(id);
  if (running) return running;
  // (the lookup checks that it is still the one asked for, so it needs to know itself once it is running)
  const self: { job?: Promise<string | null> } = {};
  const job = (async () => {
    try {
      const asset = await getAsset(id);
      // deleted while it was being read: no address that nothing would revoke
      if (!asset || pendingUrls.get(id) !== self.job) return null;
      const url = URL.createObjectURL(asset.blob);
      urlCache.set(id, url);
      return url;
    } finally {
      // settled: from now on the cache answers (or, for an asset that was not there, the next call looks again)
      if (pendingUrls.get(id) === self.job) pendingUrls.delete(id);
    }
  })();
  self.job = job;
  pendingUrls.set(id, job);
  return job;
}

export const assetSrc = (id: string) => `asset:${id}`;

/** Reads any image blob (e.g. from the clipboard or a drop) into the library. */
export async function addAssetFromBlob(blob: Blob, name = m.core.pastedImage): Promise<Asset> {
  const ext = blob.type.split("/")[1]?.replace("svg+xml", "svg") || "png";
  return addAssetFromFile(new File([blob], `${name}.${ext}`, { type: blob.type }));
}
