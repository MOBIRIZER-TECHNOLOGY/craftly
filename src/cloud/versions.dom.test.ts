/**
 * Named versions of a design in an account or a team, against a real account server on a port of its own, with the library in a
 * fake IndexedDB: sent at once or by sync after the design, with the pictures they use; listed, opened, renamed and deleted from
 * another device; kept on this device only when the server will never have them; and never sent by a viewer.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addAssetFromFile, getAsset } from "@/core/assets";
import { createDesign, createImage, createPage, createShape } from "@/core/factory";
import { getSummary, listVersions, nameVersion, saveDesign, saveVersion, updateVersion } from "@/core/library";
import { dbPut } from "@/core/persistence";
import type { Design } from "@/core/types";
import { boot, call, closeAll, PASSWORD, PNG, signUp, type Booted } from "@/server/accounts/testServer";
import { wipeDatabase } from "@/test/logicDb";
import { signOutAccount } from "./account";
import { holdLock, SYNC_LOCK } from "./locks";
import { saveSession, type CloudSession } from "./state";
import { countWaiting, stopSync, syncOnce, waitingDesigns } from "./sync";
import { canWrite, deleteShared, listShared, newShareId, openShared, renameShared, shareNow, sharedPlace } from "./versions";

let b: Booted;
let person: Awaited<ReturnType<typeof signUp>>;
/** the same person on another device */
let other: string;

async function signedIn(extra: Partial<CloudSession> = {}) {
  await saveSession({ server: b.base, token: person.token, user: person.user, device: "Test laptop", teams: [], activeSpace: person.user.id, ...extra });
}

const space = () => person.user.id;
const namedThere = async (id: string, token = other, sp = space()) => (await call(b, "GET", `/api/spaces/${sp}/designs/${id}/versions`, { token })).body.named;

async function local(title: string, extra: Partial<Design> = {}): Promise<Design> {
  const design = { ...createDesign({ title, width: 300, height: 200, pages: [createPage({ elements: [createShape("rect")] })] }), ...extra };
  await saveDesign(design);
  return design;
}

const run = async () => {
  const report = await syncOnce();
  if (!report) throw new Error("sync did not run");
  return report;
};

/** Names `design` here as the dialog does: kept, then sent at once. */
async function name(design: Design, title: string) {
  const place = await sharedPlace(design.id);
  const record = await nameVersion(design, title, place && canWrite(place) ? newShareId() : undefined);
  const sent = place ? await shareNow(place, record) : false;
  return { record, sent, place };
}

async function localPicture() {
  const bytes = Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0));
  const asset = await addAssetFromFile(new File([bytes], "dot.png", { type: "image/png" }));
  await dbPut("assets", { ...asset, blob: { bytes: bytes.buffer, type: "image/png" } });
  return asset;
}

beforeEach(async () => {
  await wipeDatabase();
  b = await boot();
  person = await signUp(b, { name: "Ann" });
  const second = await call(b, "POST", "/api/auth/signin", { body: { email: person.email, password: PASSWORD, device: "Phone" } });
  other = second.body.token;
  await signedIn();
});

afterEach(async () => {
  stopSync();
  await saveSession(null);
  await closeAll();
});

describe("a named version of a design of the account", () => {
  it("is sent at once when the server has the design, and the other device lists it and opens it", async () => {
    const design = await local("Poster");
    await run();
    const { record, sent } = await name({ ...design, title: "Named state" }, "For the client");
    expect(sent).toBe(true);
    expect((await listVersions(design.id))[0].share).toEqual({ id: record.share!.id, sent: true });
    expect(await namedThere(design.id)).toEqual([expect.objectContaining({ id: record.share!.id, name: "For the client", byName: "Ann" })]);
    const read = await call(b, "GET", `/api/spaces/${space()}/designs/${design.id}/versions/${record.share!.id}`, { token: other });
    expect(read.body.design.title).toBe("Named state");
  });

  it("waits for a design the server has not got yet, and goes with the next sync after it", async () => {
    const design = await local("Not sent yet");
    const { sent } = await name(design, "Early");
    expect(sent).toBe(false);
    expect(await call(b, "GET", `/api/spaces/${space()}/designs/${design.id}/versions`, { token: other })).toMatchObject({ status: 404 });
    await run();
    expect(await namedThere(design.id)).toEqual([expect.objectContaining({ name: "Early" })]);
    expect((await listVersions(design.id))[0].share?.sent).toBe(true);
    // and a second run sends nothing again
    await run();
    expect(await namedThere(design.id)).toHaveLength(1);
  });

  it("is sent by sync when the server could not be reached at the moment it was named", async () => {
    const design = await local("Offline");
    await run();
    const place = (await sharedPlace(design.id))!;
    const record = await nameVersion(design, "On the train", newShareId());
    const unreachable = await shareNow({ ...place, conn: { ...place.conn, fetch: async () => Promise.reject(new TypeError("fetch failed")) } }, record);
    expect(unreachable).toBe(false);
    expect(await namedThere(design.id)).toEqual([]);
    await run();
    expect(await namedThere(design.id)).toEqual([expect.objectContaining({ name: "On the train" })]);
  });

  it("sends a picture that only the version uses, before the version", async () => {
    const picture = await localPicture();
    const design = await local("With a picture");
    await run();
    const withPicture = { ...design, pages: [createPage({ elements: [createImage({ src: `asset:${picture.id}` })] })] };
    expect((await name(withPicture, "With the photo")).sent).toBe(true);
    expect((await call(b, "GET", `/api/spaces/${space()}/assets/${picture.id}`, { token: other })).status).toBe(200);
  });

  it("stays on this device when the server deleted the design", async () => {
    const design = await local("Deleted there");
    await run();
    await call(b, "DELETE", `/api/spaces/${space()}/designs/${design.id}`, { token: other });
    const { record, sent } = await name(design, "Too late");
    expect(sent).toBe(false);
    const [kept] = await listVersions(design.id);
    expect(kept).toMatchObject({ id: record.id, name: "Too late" });
    expect(kept.share).toBeUndefined();
  });

  it("named offline waits to be sent, and signing out keeps it and its design on this device", async () => {
    const design = await local("Named offline");
    await run();
    const record = await nameVersion(design, "Before the meeting", newShareId());
    expect(await countWaiting()).toBe(1);
    expect(await waitingDesigns()).toEqual(new Set([design.id]));
    // another tab syncs, so nothing is sent before signing out
    const release = holdLock(SYNC_LOCK);
    try {
      expect(await signOutAccount({ keepCopies: false })).toEqual({ kept: 1 });
    } finally {
      release();
    }
    expect((await getSummary(design.id))?.space).toBeUndefined();
    expect((await listVersions(design.id)).map((v) => v.id)).toEqual([record.id]);
  });

  it("is not sent, nor are the app's own versions", async () => {
    const design = await local("Autosaves");
    await run();
    await saveVersion(design);
    await saveVersion(design, "Saved by you");
    await run();
    expect(await namedThere(design.id)).toEqual([]);
  });

  it("of a design of this device only is never shared", async () => {
    await saveSession(null);
    const design = await local("Mine only");
    expect(await sharedPlace(design.id)).toBeNull();
    const { record } = await name(design, "Kept here");
    expect(record.share).toBeUndefined();
  });

  it("named later from an autosave is shared then", async () => {
    const design = await local("Later");
    await run();
    await saveVersion(design);
    const [autosave] = await listVersions(design.id);
    const place = (await sharedPlace(design.id))!;
    const record = (await updateVersion(autosave.id, { name: "Good one", shareId: newShareId() }))!;
    expect(await shareNow(place, record)).toBe(true);
    expect(await namedThere(design.id)).toEqual([expect.objectContaining({ name: "Good one" })]);
  });
});

describe("a named version made on another device", () => {
  it("is listed, opened with the pictures it uses, renamed and deleted from here", async () => {
    const design = await local("From the phone");
    await run();
    const assetId = "a_phonepic";
    expect((await call(b, "PUT", `/api/spaces/${space()}/assets/${assetId}`, { token: other, body: { mime: "image/png", base64: PNG } })).status).toBe(201);
    const version = "nv_fromthephone_000001";
    const phoneDesign = { ...design, pages: [createPage({ elements: [createImage({ src: `asset:${assetId}` })] })] };
    expect(
      (await call(b, "PUT", `/api/spaces/${space()}/designs/${design.id}/versions/${version}`, { token: other, body: { name: "Phone draft", design: phoneDesign } })).status,
    ).toBe(201);

    const place = (await sharedPlace(design.id))!;
    expect(await listShared(place, design.id)).toEqual([expect.objectContaining({ id: version, name: "Phone draft", by: person.user.id })]);
    expect(await getAsset(assetId)).toBeFalsy();
    const opened = await openShared(place, design.id, version);
    expect(opened.design.pages[0].elements[0]).toMatchObject({ type: "image", src: `asset:${assetId}` });
    expect(await getAsset(assetId)).toBeTruthy();

    await renameShared(place, design.id, version, "Phone final");
    expect((await namedThere(design.id))[0].name).toBe("Phone final");
    await deleteShared(place, design.id, version);
    expect(await namedThere(design.id)).toEqual([]);
  });

  it("is listed as none for a design the server does not have", async () => {
    const design = await local("Not there");
    const place = (await sharedPlace(design.id))!;
    expect(await listShared(place, design.id)).toEqual([]);
  });
});

describe("in a team", () => {
  async function inTeam(role: "editor" | "viewer") {
    const owner = await signUp(b, { name: "Owner" });
    const team = (await call(b, "POST", "/api/teams", { token: owner.token, body: { name: "Studio" } })).body.team.id as string;
    const code = (await call(b, "POST", `/api/teams/${team}/invites`, { token: owner.token, body: { role, uses: 1, hours: 1 } })).body.code;
    expect((await call(b, "POST", "/api/invites/redeem", { token: person.token, body: { code } })).status).toBe(200);
    const shared = createDesign({ title: "Team flyer", width: 100, height: 100, pages: [createPage({ elements: [createShape("rect")] })] });
    expect((await call(b, "PUT", `/api/spaces/${team}/designs/${shared.id}`, { token: owner.token, body: { baseRev: null, design: shared } })).status).toBe(201);
    await signedIn({ teams: [{ id: team, name: "Studio", role }] });
    await run();
    expect((await getSummary(shared.id))?.space).toBe(team);
    return { team, owner: owner.token, shared };
  }

  it("an editor's named version is the team's, with the editor's name", async () => {
    const { team, owner, shared } = await inTeam("editor");
    const { sent, place } = await name(shared, "Ann's take");
    expect(place).toMatchObject({ space: team, role: "editor" });
    expect(sent).toBe(true);
    expect(await namedThere(shared.id, owner, team)).toEqual([expect.objectContaining({ name: "Ann's take", byName: "Ann" })]);
  });

  it("a viewer sees the team's named versions and sends none", async () => {
    const { team, owner, shared } = await inTeam("viewer");
    const version = "nv_owners_version_0001";
    await call(b, "PUT", `/api/spaces/${team}/designs/${shared.id}/versions/${version}`, { token: owner, body: { name: "Owner's", design: shared } });
    const place = (await sharedPlace(shared.id))!;
    expect(canWrite(place)).toBe(false);
    expect(await listShared(place, shared.id)).toEqual([expect.objectContaining({ name: "Owner's", byName: "Owner" })]);
    // a version a viewer named here (the editor does not let them) is never sent
    await nameVersion(shared, "Viewer's", newShareId());
    await run();
    expect(await namedThere(shared.id, owner, team)).toHaveLength(1);
  });
});
