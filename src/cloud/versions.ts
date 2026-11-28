/**
 * Named versions of a design in an account or a team (docs/ACCOUNTS.md, "Named versions"). A version a person names is kept here
 * first, always (src/core/library.ts, `nameVersion`), and for a design of a space also on the server, where the person's other
 * devices and the team see it: it is sent at once when it can be, else by sync (`sendNamedVersion`). The versions the app saves
 * by itself (every five minutes, before a restore ...) stay on the device that made them.
 *
 * Opening a version of the server fetches its design and the pictures and clips it uses; restoring it is an edit of the design,
 * as restoring a version of this device is, so it goes to the server (or the room) the way every edit goes.
 */
import { getSummary, type VersionRecord } from "@/core/library";
import { uid } from "@/core/ids";
import type { Design } from "@/core/types";
import * as api from "./api";
import { CloudError, type Conn } from "./api";
import { roleIn, useCloud, type Role } from "./state";
import { fetchAssets, fetchClips, newReport, requestSync, sendNamedVersion } from "./sync";
import type { SharedVersion } from "./validate";

export type { SharedVersion };

/** Where a design's named versions are shared: the server, the space, and what the person may do there. */
export interface SharedPlace {
  conn: Conn;
  space: string;
  role: Role;
  /** the person, to tell their versions from the others' */
  me: string;
}

/** The place of a design of a space the signed-in person is in; null for a design of this device only, or when signed out. */
export async function sharedPlace(designId: string): Promise<SharedPlace | null> {
  const session = useCloud.getState().session;
  if (!session) return null;
  const summary = await getSummary(designId);
  const role = roleIn(summary?.space, session);
  if (!summary?.space || !role) return null;
  return { conn: { server: session.server, token: session.token }, space: summary.space, role, me: session.user.id };
}

export const canWrite = (place: SharedPlace | null) => !place || place.role === "owner" || place.role === "editor";

/** The id a named version will have on the server, chosen here: what the server takes (16 to 64 of A-Z a-z 0-9 _ -). */
export const newShareId = () => `nv_${uid()}${uid()}`;

/** The named versions the server has of a design, newest first. Empty for a design the server has not got yet. */
export async function listShared(place: SharedPlace, designId: string): Promise<SharedVersion[]> {
  try {
    return await api.listNamed(place.conn, place.space, designId);
  } catch (error) {
    if (error instanceof CloudError && error.code === "not-found") return [];
    throw error;
  }
}

/** Sends a named version made here now; true when the server has it, false when sync will send it later (or never: see `sendNamedVersion`). */
export async function shareNow(place: SharedPlace, record: VersionRecord): Promise<boolean> {
  try {
    const sent = await sendNamedVersion(place.conn, place.space, record, newReport());
    if (sent === "later") requestSync();
    return sent === "sent";
  } catch {
    // offline, or the server is busy: sync sends it
    requestSync();
    return false;
  }
}

/** The design of a named version on the server, with the pictures and clips it uses fetched to this device. */
export async function openShared(place: SharedPlace, designId: string, version: string): Promise<SharedVersion & { design: Design }> {
  const got = await api.getNamed(place.conn, place.space, designId, version);
  const report = newReport();
  await fetchAssets(place.conn, place.space, got.design, report);
  await fetchClips(place.conn, place.space, got.design, report);
  return got;
}

export const renameShared = (place: SharedPlace, designId: string, version: string, name: string) => api.renameNamed(place.conn, place.space, designId, version, name);
export const deleteShared = (place: SharedPlace, designId: string, version: string) => api.deleteNamed(place.conn, place.space, designId, version);
