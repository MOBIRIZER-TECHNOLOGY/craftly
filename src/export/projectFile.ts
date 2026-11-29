/**
 * Portable `.craftly` project files: the design JSON with every uploaded image embedded, so a design can be
 * moved between browsers or shared without a server. The JSON shape, validation and id rewriting live in
 * `projectFormat.ts` (pure, unit tested); this file adds IndexedDB access for the uploaded images. The uploaded fonts
 * a design uses travel in the same file (`projectFonts.ts`).
 */
import { getAsset, prepareAssetFromFile } from "@/core/assets";
import { uid } from "@/core/ids";
import { saveDesign } from "@/core/library";
import type { Asset, Design } from "@/core/types";
import { m } from "@/i18n";
import { ExportError } from "./errors";
import { bytesToBase64 } from "./encoding";
import { collectProjectFonts, readProjectFonts, storeProjectFonts } from "./projectFonts";
import {
  buildProjectFile,
  collectAssetIds,
  dataUrlToBytes,
  extensionForMime,
  mimeOfDataUrl,
  parseProjectFile,
  prepareImportedDesign,
  remapAssetSources,
  type ProjectAsset,
  ProjectFileError,
  type ImportReport,
} from "./projectFormat";

export { PROJECT_FILE_EXTENSION, projectFileName, ProjectFileError, NOT_A_PROJECT_MESSAGE } from "./projectFormat";

/** Bytes read and encoded at a time: a multiple of 3, so the pieces of base64 join without padding in between. */
export const BASE64_CHUNK_BYTES = 3 * 1024 * 1024;

/** A blob as the pieces of a base64 `data:` URL, as FileReader writes it, without one string holding it all. */
export async function dataUrlParts(blob: Blob, chunk = BASE64_CHUNK_BYTES): Promise<string[]> {
  const parts = [`data:${blob.type || "application/octet-stream"};base64,`];
  for (let start = 0; start < blob.size; start += chunk) {
    parts.push(bytesToBase64(new Uint8Array(await blob.slice(start, start + chunk).arrayBuffer())));
  }
  return parts;
}

/**
 * A portable .craftly file: design JSON with its uploaded images, and the uploaded fonts it uses, embedded as data URLs.
 * The file is the JSON it always was, built in pieces: a long clip as one string would be longer than a browser can hold.
 */
export async function exportProjectFile(design: Design): Promise<Blob> {
  try {
    const { assets: _none, ...envelope } = buildProjectFile(design, {});
    const head = JSON.stringify(envelope);
    const parts: BlobPart[] = [`${head.slice(0, -1)},"assets":{`];
    let first = true;
    for (const id of collectAssetIds(design)) {
      const asset = await getAsset(id);
      if (!asset) throw new ExportError("invalid-design", m.exporting.project.imageMissing);
      const fields: Omit<ProjectAsset, "dataUrl"> = { name: asset.name, mime: asset.mime, width: asset.width, height: asset.height };
      const json = JSON.stringify(fields);
      // each piece of base64 becomes a part of its own, so none of them is held twice
      parts.push(`${first ? "" : ","}${JSON.stringify(id)}:${json.slice(0, -1)},"dataUrl":"`, ...(await dataUrlParts(asset.blob)).map((part) => new Blob([part])), '"}');
      first = false;
    }
    const fonts = await collectProjectFonts(design);
    // the list of fonts is only there when the design uses an uploaded font: every other file is as it always was
    parts.push(fonts.length ? `},"fonts":${JSON.stringify(fonts)}}` : "}}");
    return new Blob(parts, { type: "application/json" });
  } catch (error) {
    if (error instanceof ExportError) throw error;
    // the browser could not hold the file: say so, not "something went wrong"
    if (error instanceof RangeError || (error instanceof DOMException && error.name === "NotReadableError")) {
      throw new ExportError("too-large", m.exporting.project.tooLarge, { cause: error });
    }
    throw error;
  }
}

/**
 * Reads a .craftly file, stores its images as new assets, saves the design under a new id and returns it. The uploaded
 * fonts the file carries are stored too, each checked as an upload is; one that is refused is left out and the design
 * says which font is missing.
 * Throws `ProjectFileError` ("That does not look like a Craftly project file") for anything else, and for images of the file
 * that cannot be read; any other error is a failure to store the design. `report`, when given, is told what was left out.
 */
export async function importProjectFile(file: File, report?: ImportReport): Promise<Design> {
  const text = await file.text();
  const project = parseProjectFile(text, report);

  const idMap: Record<string, string> = Object.create(null);
  const uploads: Asset[] = [];
  const failed: string[] = [];
  for (const oldId of collectAssetIds(project.design)) {
    const asset = Object.hasOwn(project.assets, oldId) ? project.assets[oldId] : undefined;
    const decoded = asset && dataUrlToBytes(asset.dataUrl);
    if (!asset || !decoded) {
      failed.push(asset?.name ?? m.exporting.project.unnamedImage);
      continue;
    }
    const mime = mimeOfDataUrl(asset.dataUrl) || asset.mime;
    const upload = new File([decoded.bytes as BlobPart], `${asset.name}.${extensionForMime(mime)}`, { type: mime });
    try {
      const prepared = await prepareAssetFromFile(upload);
      uploads.push(prepared);
      idMap[oldId] = prepared.id;
    } catch {
      failed.push(asset.name);
    }
  }
  if (failed.length) {
    throw new ProjectFileError(m.exporting.project.unreadImages(failed.length, failed.slice(0, 3)));
  }

  const design = prepareImportedDesign(remapAssetSources(project.design, idMap), uid("d"));
  await saveDesign(design, undefined, undefined, uploads);
  // after the design: a file that is refused for its pictures leaves no font behind either
  await storeProjectFonts(readProjectFonts(text));
  return design;
}
