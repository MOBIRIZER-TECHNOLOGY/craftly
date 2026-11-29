/**
 * Named versions of a design in a space, through the real server over real HTTP: made under the id the browser chose (a retry
 * makes nothing twice), listed newest first with who made them, read back, renamed, deleted; refused when they cannot be; kept
 * apart from the 10 revisions, counted in the quota, not refused while the design is open live, and gone with the design when it
 * is purged. A viewer of a team reads them and makes none.
 */
import { afterEach, describe, expect, it } from "vitest";
import { boot, call, closeAll, DAY, design, signUp, type Booted } from "./testServer";
import { MAX_NAMED } from "./spaces";

afterEach(closeAll);

const V1 = "nv_aaaaaaaaaaaaaaaaaaaa";
const V2 = "nv_bbbbbbbbbbbbbbbbbbbb";

async function person(b: Booted, name = "Ann") {
  const { token, user } = await signUp(b, { name });
  const space = `/api/spaces/${user.id}`;
  return {
    token,
    user,
    space,
    put: (id: string, baseRev: number | null, d: unknown = design(id)) => call(b, "PUT", `${space}/designs/${id}`, { token, body: { baseRev, design: d } }),
    name: (version: string, name: string, d: unknown = design("d1")) => call(b, "PUT", `${space}/designs/d1/versions/${version}`, { token, body: { name, design: d } }),
    get: (path: string) => call(b, "GET", `${space}${path}`, { token }),
    send: (method: string, path: string, body?: unknown) => call(b, method, `${space}${path}`, { token, body }),
  };
}

describe("named versions", () => {
  it("are made under the browser's id, listed newest first with who made them, read back, renamed and deleted", async () => {
    const b = await boot();
    const p = await person(b);
    await p.put("d1", null, design("d1", "Now"));
    const made = await p.name(V1, "  First draft ", design("d1", "Draft", { width: 640 }));
    expect(made.status).toBe(201);
    expect(made.body).toEqual({ id: V1, at: b.clock.now() });
    b.clock.advance(60_000);
    expect((await p.name(V2, "Sent to client")).status).toBe(201);

    const list = await p.get("/designs/d1/versions");
    expect(list.body.named).toEqual([
      { id: V2, name: "Sent to client", at: b.clock.now(), by: p.user.id, byName: "Ann" },
      { id: V1, name: "First draft", at: b.clock.now() - 60_000, by: p.user.id, byName: "Ann" },
    ]);
    // the revisions are what they were
    expect(list.body.versions).toHaveLength(1);

    const read = await p.get(`/designs/d1/versions/${V1}`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ id: V1, name: "First draft", byName: "Ann", design: { id: "d1", width: 640 } });
    expect(read.body.bytes).toBeUndefined();

    expect((await p.send("PATCH", `/designs/d1/versions/${V1}`, { name: "Draft A" })).status).toBe(200);
    expect((await p.get(`/designs/d1/versions/${V1}`)).body.name).toBe("Draft A");

    expect((await p.send("DELETE", `/designs/d1/versions/${V1}`)).status).toBe(200);
    expect((await p.send("DELETE", `/designs/d1/versions/${V1}`)).status).toBe(200);
    expect((await p.get(`/designs/d1/versions/${V1}`)).status).toBe(404);
    expect((await p.get("/designs/d1/versions")).body.named.map((v: { id: string }) => v.id)).toEqual([V2]);
    // and the feed never carries them
    expect((await p.get("/changes")).body.designs[0].named).toBeUndefined();
  });

  it("answer a retry with the version that was made, whatever it says, and make nothing twice", async () => {
    const b = await boot();
    const p = await person(b);
    await p.put("d1", null);
    const first = await p.name(V1, "One");
    b.clock.advance(5000);
    const again = await p.name(V1, "Other", design("d1", "Other"));
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect((await p.get("/designs/d1/versions")).body.named).toHaveLength(1);
    expect((await p.get(`/designs/d1/versions/${V1}`)).body).toMatchObject({ name: "One", design: { title: "Poster" } });
  });

  it("refuse what they cannot be", async () => {
    const b = await boot();
    const p = await person(b);
    await p.put("d1", null);
    for (const [what, body] of [
      ["no name", { design: design("d1") }],
      ["an empty name", { name: "   ", design: design("d1") }],
      ["a name too long", { name: "x".repeat(101), design: design("d1") }],
      ["a name with a line break", { name: "a\nb", design: design("d1") }],
      ["a name that is no text", { name: 5, design: design("d1") }],
      ["another design's id", { name: "x", design: design("d2") }],
      ["a design that is no design", { name: "x", design: { ...design("d1"), pages: [] } }],
      ["more", { name: "x", design: design("d1"), extra: 1 }],
    ] as const) {
      expect((await p.send("PUT", `/designs/d1/versions/${V1}`, body)).status, what).toBe(400);
    }
    expect((await p.send("PUT", "/designs/d1/versions/short", { name: "x", design: design("d1") })).status).toBe(400);
    expect((await p.send("PUT", "/designs/d1/versions/has.a.dot.in.it.here", { name: "x", design: design("d1") })).status).toBe(400);
    expect((await call(b, "PUT", `${p.space}/designs/d9/versions/${V1}`, { token: p.token, body: { name: "x", design: design("d9") } })).status).toBe(404);
    expect((await p.get(`/designs/d1/versions/${V2}`)).status).toBe(404);
    expect((await p.send("PATCH", `/designs/d1/versions/${V2}`, { name: "x" })).status).toBe(404);
    await p.name(V1, "One");
    expect((await p.send("PATCH", `/designs/d1/versions/${V1}`, { name: "" })).status).toBe(400);
    expect((await p.send("PATCH", `/designs/d1/versions/${V1}`, { name: "x", more: 1 })).status).toBe(400);
  });

  it("are 50 at most to a design, and count in the space's quota", async () => {
    const b = await boot();
    const p = await person(b);
    await p.put("d1", null);
    for (let i = 0; i < MAX_NAMED; i++) expect((await p.name(`nv_${String(i).padStart(20, "0")}`, `v${i}`)).status).toBe(201);
    const over = await p.name(V1, "one more");
    expect(over.status).toBe(409);
    expect(over.body.code).toBe("too-many");

    const small = await boot({ spaceQuotaBytes: 6000 });
    const q = await person(small);
    await q.put("d1", null);
    let full = -1;
    for (let i = 0; i < 20 && full < 0; i++) {
      const answer = await q.name(`nv_${String(i).padStart(20, "0")}`, `v${i}`);
      if (answer.status === 413) full = i;
      else expect(answer.status).toBe(201);
    }
    expect(full).toBeGreaterThan(0);
    // and a change of the design is refused too, once they fill it
    expect((await q.put("d1", 1, design("d1", "x".repeat(200)))).status).toBe(413);
  });

  it("are refused for a deleted design, and purged with it", async () => {
    const b = await boot();
    const p = await person(b);
    await p.put("d1", null);
    await p.name(V1, "Kept");
    await p.send("DELETE", "/designs/d1");
    const late = await p.name(V2, "Late");
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("deleted");
    // still there to be read while the design can be restored
    expect((await p.get(`/designs/d1/versions/${V1}`)).status).toBe(200);
    for (let day = 0; day < 90; day += 18) {
      b.clock.advance(18 * DAY);
      await p.get("/designs/d1/versions");
    }
    await p.put("d2", null);
    expect((await p.get(`/designs/d1/versions/${V1}`)).status).toBe(404);
    expect(await b.storage.loadNamed(p.user.id, "d1", V1)).toBeNull();
  });

  it("are not refused while the design is open live", async () => {
    const b = await boot();
    const p = await person(b);
    await p.put("d1", null);
    const live = await p.send("POST", "/designs/d1/live", {});
    expect(live.status).toBe(200);
    expect((await p.put("d1", 1, design("d1", "x"))).status).toBe(409);
    expect((await p.name(V1, "During the call")).status).toBe(201);
  });

  it("are read by a team's viewer, who makes, renames and deletes none; an editor names them with their own name", async () => {
    const b = await boot();
    const owner = await person(b, "Ann");
    const team = (await call(b, "POST", "/api/teams", { token: owner.token, body: { name: "Team" } })).body.team;
    const space = `/api/spaces/${team.id}`;
    const join = async (role: string, name: string) => {
      const invite = (await call(b, "POST", `/api/teams/${team.id}/invites`, { token: owner.token, body: { role, uses: 1, hours: 24 } })).body;
      const someone = await signUp(b, { name });
      await call(b, "POST", "/api/invites/redeem", { token: someone.token, body: { code: invite.code } });
      return someone.token;
    };
    const viewer = await join("viewer", "Vic");
    const editor = await join("editor", "Eve");
    await call(b, "PUT", `${space}/designs/d1`, { token: owner.token, body: { baseRev: null, design: design("d1") } });
    expect((await call(b, "PUT", `${space}/designs/d1/versions/${V1}`, { token: editor, body: { name: "Eve's", design: design("d1") } })).status).toBe(201);
    expect((await call(b, "GET", `${space}/designs/d1/versions`, { token: viewer })).body.named).toMatchObject([{ id: V1, byName: "Eve" }]);
    expect((await call(b, "GET", `${space}/designs/d1/versions/${V1}`, { token: viewer })).status).toBe(200);
    expect((await call(b, "PUT", `${space}/designs/d1/versions/${V2}`, { token: viewer, body: { name: "x", design: design("d1") } })).status).toBe(403);
    expect((await call(b, "PATCH", `${space}/designs/d1/versions/${V1}`, { token: viewer, body: { name: "x" } })).status).toBe(403);
    expect((await call(b, "DELETE", `${space}/designs/d1/versions/${V1}`, { token: viewer })).status).toBe(403);
    // somebody else's version is the team's: an editor may rename and delete it
    expect((await call(b, "PATCH", `${space}/designs/d1/versions/${V1}`, { token: owner.token, body: { name: "Final" } })).status).toBe(200);
  });
});
