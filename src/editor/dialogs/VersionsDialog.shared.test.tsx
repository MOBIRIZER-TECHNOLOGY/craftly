/**
 * <VersionsDialog> for a design of a team: the team's named versions among this device's, who made each, a version that waits to
 * be sent, a server that cannot be reached, deleting one for everybody, and a viewer who reads and compares only. The calls to the
 * server are stood in for (src/cloud/versions.ts is tested against a real server in versions.dom.test.ts).
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPage } from "@/core/factory";
import { listVersions, nameVersion, updateVersion } from "@/core/library";
import { dbPut } from "@/core/persistence";
import type { Design } from "@/core/types";
import { chromeDesign, clearToasts, renderChrome, storeDesign } from "@/test/chromeUtils";
import { clearLibrary, resetEditor } from "@/test/helpers";
import * as shared from "@/cloud/versions";
import { VersionsDialog } from "./VersionsDialog";

vi.mock("@/cloud/versions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/cloud/versions")>();
  return {
    ...actual,
    sharedPlace: vi.fn(),
    listShared: vi.fn(),
    openShared: vi.fn(),
    shareNow: vi.fn(),
    renameShared: vi.fn(),
    deleteShared: vi.fn(),
  };
});

const ME = "user_meeeeeeeeeeeeeeeee";
const TEAM = "team_aaaaaaaaaaaaaaaaaa";
const place = (role: "owner" | "editor" | "viewer" = "editor"): shared.SharedPlace => ({ conn: { server: "https://x.test", token: "t" }, space: TEAM, role, me: ME });
const HOUR = 3_600_000;
const theirs = { id: "nv_theirs_aaaaaaaaaaaa", name: "Bo's layout", at: Date.now() - HOUR, by: "user_boooooooooooooooo", byName: "Bo" };

beforeEach(async () => {
  resetEditor();
  await clearLibrary();
  vi.mocked(shared.sharedPlace).mockResolvedValue(place());
  vi.mocked(shared.listShared).mockResolvedValue([theirs]);
  vi.mocked(shared.shareNow).mockResolvedValue(true);
  vi.mocked(shared.renameShared).mockResolvedValue({});
  vi.mocked(shared.deleteShared).mockResolvedValue({});
});

afterEach(async () => {
  resetEditor();
  await clearToasts();
  vi.clearAllMocks();
});

const mount = (design: Design) => renderChrome(<VersionsDialog open onClose={vi.fn()} />, design);
const rows = () => within(screen.getByRole("listbox", { name: "Versions" })).getAllByRole("option");
const fact = (name: string) => screen.getByText(name, { selector: "dt" }).nextElementSibling!.textContent;

describe("<VersionsDialog> for a design of a team", () => {
  it("lists the team's named versions with who made them, and opens one from the server", async () => {
    const design = chromeDesign("Team design");
    vi.mocked(shared.openShared).mockResolvedValue({ ...theirs, design: { ...design, title: "Bo's title", pages: [createPage()] } });
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    expect(screen.getByText("Named versions are shared with the team. Automatic ones stay on this device.")).toBeTruthy();
    const [row] = rows();
    expect(row.textContent).toContain("Bo's layout");
    expect(row.querySelector(".cf-versions__meta")?.textContent).toContain("Bo - 1 hour ago");
    expect(within(row).getByText("Shared with the team")).toBeTruthy();
    await waitFor(() => expect(fact("Title")).toBe("Bo's title"));
    expect(shared.openShared).toHaveBeenCalledWith(place(), design.id, theirs.id);
  });

  it("names a version for the team and sends it at once", async () => {
    const design = chromeDesign("Team naming");
    vi.mocked(shared.listShared).mockResolvedValue([]);
    await mount(design);
    await screen.findByText("No saved versions yet.");
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole("button", { name: "Name the design as it is now" }));
    await user.type(screen.getByLabelText("Version name"), "Ours{Enter}");
    await screen.findByText('Saved as "Ours"');
    const [kept] = await listVersions(design.id);
    expect(kept.share?.id).toMatch(/^nv_[a-z0-9]{20}$/);
    expect(shared.shareNow).toHaveBeenCalledWith(place(), expect.objectContaining({ id: kept.id, name: "Ours" }));
  });

  it("shows one line for a version that is both here and on the server, and marks one that waits to be sent", async () => {
    const design = chromeDesign("Both");
    const sent = await nameVersion(design, "Old name", "nv_sent_aaaaaaaaaaaaaa");
    await dbPut("versions", { ...(await import("@/core/library").then((l) => l.getVersion(sent.id)))!, share: { id: "nv_sent_aaaaaaaaaaaaaa", sent: true } });
    await nameVersion({ ...design, title: "Later" }, "Not yet", "nv_wait_aaaaaaaaaaaaaa");
    vi.mocked(shared.listShared).mockResolvedValue([{ ...theirs, id: "nv_sent_aaaaaaaaaaaaaa", name: "Renamed elsewhere", by: ME, byName: "Me" }]);
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    expect(rows()).toHaveLength(2);
    // the server's name wins: it may have been renamed on another device
    expect(rows().map((r) => r.querySelector(".cf-versions__name")?.textContent)).toEqual(["Not yet", "Renamed elsewhere"]);
    expect(within(rows()[0]).getByText(/It goes to your account when Craftly can reach it/)).toBeTruthy();
    expect(within(rows()[1]).getByText("Shared with the team")).toBeTruthy();
  });

  it("says so when the server cannot be reached, and still lists this device's versions", async () => {
    const design = chromeDesign("Offline");
    await nameVersion(design, "Here", "nv_here_aaaaaaaaaaaaaa");
    vi.mocked(shared.listShared).mockRejectedValue(new Error("offline"));
    await mount(design);
    expect(await screen.findByText("Couldn't reach your account, so only the versions on this device are shown.")).toBeTruthy();
    expect(rows()).toHaveLength(1);
  });

  it("renames a version it sent on the server too, even when the list could not be read", async () => {
    const design = chromeDesign("Rename offline list");
    const made = await nameVersion(design, "Old", "nv_sent_bbbbbbbbbbbbbb");
    await updateVersion(made.id, { sent: true });
    vi.mocked(shared.listShared).mockRejectedValue(new Error("offline"));
    await mount(design);
    await screen.findByText("Couldn't reach your account, so only the versions on this device are shown.");
    await waitFor(() => expect(fact("Version name")).toBe("Old"));
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole("button", { name: "Rename" }));
    const field = screen.getByLabelText("Version name");
    await user.clear(field);
    await user.type(field, "New{Enter}");
    await screen.findByText("Version renamed");
    expect(shared.renameShared).toHaveBeenCalledWith(place(), design.id, "nv_sent_bbbbbbbbbbbbbb", "New");
    // and when the server refuses, the name here stays what it was
    vi.mocked(shared.renameShared).mockRejectedValueOnce(new Error("offline"));
    await user.click(screen.getByRole("button", { name: "Rename" }));
    await user.type(screen.getByLabelText("Version name"), " again{Enter}");
    expect(await screen.findByText(/Couldn't rename this version/)).toBeTruthy();
    expect((await listVersions(design.id))[0].name).toBe("New");
  });

  it("deletes a version of the team for everybody, asking first, and keeps it when the server refuses", async () => {
    const design = chromeDesign("Delete for all");
    vi.mocked(shared.openShared).mockResolvedValue({ ...theirs, design });
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    const user = userEvent.setup({ delay: null });
    await waitFor(() => expect(fact("Version name")).toBe("Bo's layout"));
    vi.mocked(shared.deleteShared).mockRejectedValueOnce(new Error("offline"));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    let ask = await screen.findByRole("dialog", { name: "Delete this version?" });
    expect(ask.textContent).toContain(`"Bo's layout" is deleted for everybody in the team`);
    await user.click(within(ask).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText(/Couldn't delete this version/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete this version?" })).toBeNull());
    vi.mocked(shared.listShared).mockResolvedValue([]);
    await user.click(screen.getByRole("button", { name: "Delete" }));
    ask = await screen.findByRole("dialog", { name: "Delete this version?" });
    await user.click(within(ask).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Version deleted")).toBeTruthy();
    expect(shared.deleteShared).toHaveBeenLastCalledWith(place(), design.id, theirs.id);
  });

  it("restores a version of the team as an edit of the design", async () => {
    const design = chromeDesign("Restore theirs");
    vi.mocked(shared.openShared).mockResolvedValue({ ...theirs, design: { ...design, pages: [createPage({ name: "Bo's page" })] } });
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    const user = userEvent.setup({ delay: null });
    await waitFor(() => expect((screen.getByRole("button", { name: "Restore this version" }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole("button", { name: "Restore this version" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Restore this version?" })).getByRole("button", { name: "Restore" }));
    await screen.findByText("Version restored");
    expect(storeDesign().pages.map((p) => p.name)).toEqual(["Bo's page"]);
  });

  it("lets a viewer read and compare, and nothing else", async () => {
    vi.mocked(shared.sharedPlace).mockResolvedValue(place("viewer"));
    const design = chromeDesign("Viewer");
    vi.mocked(shared.openShared).mockResolvedValue({ ...theirs, design });
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    await waitFor(() => expect(fact("Version name")).toBe("Bo's layout"));
    expect((screen.getByRole("button", { name: "Name the design as it is now" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Restore this version" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Rename" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    await act(async () => {
      await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Compare with now" }));
    });
    expect(await screen.findByText("These two are the same.")).toBeTruthy();
  });
});
