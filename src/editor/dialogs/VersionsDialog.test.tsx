import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPage } from "@/core/factory";
import { listVersions, nameVersion, saveVersion, TooManyNamed } from "@/core/library";
import { dbPut } from "@/core/persistence";
import { useEditor } from "@/core/store";
import type { Design } from "@/core/types";
import { chromeDesign, clearToasts, renderChrome, storeDesign } from "@/test/chromeUtils";
import { clearLibrary, resetEditor } from "@/test/helpers";
import { VersionsDialog } from "./VersionsDialog";

// The real library, except that a test can make listing or saving fail or wait.
vi.mock("@/core/library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/core/library")>();
  return { ...actual, listVersions: vi.fn(actual.listVersions), saveVersion: vi.fn(actual.saveVersion), nameVersion: vi.fn(actual.nameVersion) };
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const stamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

beforeEach(async () => {
  resetEditor();
  await clearLibrary();
  vi.mocked(listVersions).mockClear();
  vi.mocked(saveVersion).mockClear();
  vi.mocked(nameVersion).mockClear();
});

afterEach(async () => {
  resetEditor();
  await clearToasts();
});

/** A version of `design` that was stored `age` ms ago, optionally with another title / size / pages. */
async function seed(design: Design, age: number, label?: string, snapshot: Partial<Design> = {}): Promise<number> {
  const createdAt = Date.now() - age;
  await dbPut("versions", { id: `${design.id}:${createdAt}`, designId: design.id, createdAt, label, design: { ...design, ...snapshot } });
  return createdAt;
}

const mount = (design: Design, onClose = vi.fn()) => renderChrome(<VersionsDialog open onClose={onClose} />, design);
const rows = () => within(screen.getByRole("listbox", { name: "Versions" })).getAllByRole("option");
const fact = (name: string) => screen.getByText(name, { selector: "dt" }).nextElementSibling!.textContent;

describe("<VersionsDialog>: the list", () => {
  it("explains when there are no versions yet", async () => {
    await mount(chromeDesign("No versions"));
    expect(await screen.findByText("No saved versions yet.")).toBeTruthy();
    expect(screen.getByText(/Craftly saves a version about every five minutes/)).toBeTruthy();
    expect(screen.getByText("Versions you save show up here.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Restore this version" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows placeholders while the versions are loading", async () => {
    vi.mocked(listVersions).mockReturnValueOnce(new Promise(() => undefined));
    await mount(chromeDesign("Loading"));
    expect(document.querySelector(".cf-versions__skeleton")?.children).toHaveLength(3);
    expect(screen.queryByRole("listbox", { name: "Versions" })).toBeNull();
    expect(screen.queryByText("No saved versions yet.")).toBeNull();
  });

  it("falls back to the empty state when the versions cannot be read", async () => {
    vi.mocked(listVersions).mockRejectedValueOnce(new Error("blocked"));
    await mount(chromeDesign("Unreadable"));
    expect(await screen.findByText("No saved versions yet.")).toBeTruthy();
  });

  it("lists the versions of this design, newest first, with their age and label", async () => {
    const design = chromeDesign("Many versions");
    const other = chromeDesign("Somebody else's");
    const a = await seed(design, 10_000, "Saved by you");
    const b = await seed(design, 5 * MINUTE);
    const c = await seed(design, 3 * HOUR, "Before restoring");
    const d = await seed(design, 1 * DAY);
    const e = await seed(design, 2 * DAY + HOUR);
    await seed(other, 1000, "Not this design");
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    const items = rows();
    expect(items).toHaveLength(5);
    expect(items.map((r) => r.querySelector(".cf-versions__when")?.textContent)).toEqual([a, b, c, d, e].map((t) => stamp.format(t)));
    expect(items.map((r) => r.querySelector(".cf-versions__meta")?.textContent)).toEqual([
      "Saved by you - just now",
      "Autosave - 5 minutes ago",
      "Before restoring - 3 hours ago",
      "Autosave - yesterday",
      "Autosave - 2 days ago",
    ]);
    expect(screen.queryByText("Not this design")).toBeNull();
  });

  it("selects the newest version and previews it", async () => {
    const design = chromeDesign("Preview");
    const newest = await seed(design, MINUTE, undefined, { title: "Newer title", width: 800, height: 600, pages: [createPage(), createPage()] });
    await seed(design, HOUR, undefined, { title: "Older title" });
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    expect(rows()[0].getAttribute("aria-selected")).toBe("true");
    expect(rows()[1].getAttribute("aria-selected")).toBe("false");
    await waitFor(() => expect(fact("Title")).toBe("Newer title"));
    expect(fact("Saved")).toBe(stamp.format(newest));
    expect(fact("Size")).toBe("800 × 600 px");
    expect(fact("Pages")).toBe("2");
    await waitFor(() => expect(document.querySelector(".cf-versions__thumb canvas")).toBeTruthy());
  });

  it("previews another version when it is clicked", async () => {
    const design = chromeDesign("Pick one");
    await seed(design, MINUTE, undefined, { title: "Newer title" });
    await seed(design, HOUR, undefined, { title: "Older title" });
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    await userEvent.setup({ delay: null }).click(rows()[1]);
    expect(rows()[1].getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(fact("Title")).toBe("Older title"));
  });
});

describe("<VersionsDialog>: naming a version", () => {
  const nameNow = async (name: string) => {
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole("button", { name: "Name the design as it is now" }));
    const field = screen.getByLabelText("Version name");
    await user.type(field, name);
    return { user, field };
  };

  it("keeps the open design as a version with the name typed, and shows it", async () => {
    const design = chromeDesign("Name a version");
    await mount(design);
    await screen.findByText("No saved versions yet.");
    act(() => useEditor.getState().actions.setTitle("Edited before naming"));
    const { user } = await nameNow("  Sent to the client ");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText('Saved as "Sent to the client"')).toBeTruthy();
    const items = await screen.findAllByRole("option");
    expect(items).toHaveLength(1);
    expect(items[0].querySelector(".cf-versions__when")?.textContent).toContain("Sent to the client");
    expect(items[0].querySelector(".cf-versions__meta")?.textContent).toContain("you - just now");
    await waitFor(() => expect(fact("Title")).toBe("Edited before naming"));
    expect(fact("Version name")).toBe("Sent to the client");
    const [kept] = await listVersions(design.id);
    expect(kept).toMatchObject({ name: "Sent to the client" });
    // a design of this device only is not shared anywhere
    expect(kept.share).toBeUndefined();
  });

  it("saves with Enter, closes the form with Escape without closing the dialog, and saves no empty name", async () => {
    const onClose = vi.fn();
    await mount(chromeDesign("Keys"), onClose);
    await screen.findByText("No saved versions yet.");
    const { user, field } = await nameNow("   ");
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    await user.type(field, "{Escape}");
    expect(screen.queryByLabelText("Version name")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await nameNow("First{Enter}");
    expect(await screen.findByText('Saved as "First"')).toBeTruthy();
  });

  it("selects the new version and keeps it selected", async () => {
    const design = chromeDesign("Keep selection");
    await seed(design, 10 * MINUTE, undefined, { title: "Second" });
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    const { user } = await nameNow("Mine");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows().map((r) => r.getAttribute("aria-selected"))).toEqual(["true", "false"]);
  });

  it("names a version the app saved, and keeps it when the 25 without a name go", async () => {
    const design = chromeDesign("Name an autosave");
    await seed(design, 2 * DAY, undefined, { title: "The old one" });
    for (let i = 0; i < 24; i++) await seed(design, HOUR - i * MINUTE);
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    const user = userEvent.setup({ delay: null });
    await user.click(rows()[24]);
    await waitFor(() => expect(fact("Title")).toBe("The old one"));
    await user.click(screen.getByRole("button", { name: "Name this version" }));
    await user.type(screen.getByLabelText("Version name"), "Keep me{Enter}");
    expect(await screen.findByText('Saved as "Keep me"')).toBeTruthy();
    // two more saved by the app: the oldest without a name goes, the named one stays
    await saveVersion(design);
    await saveVersion({ ...design, title: "newest" });
    const all = await listVersions(design.id);
    expect(all.filter((v) => !v.name)).toHaveLength(25);
    expect(all.find((v) => v.name === "Keep me")).toBeTruthy();
  });

  it("renames and deletes a named version, asking first", async () => {
    const design = chromeDesign("Rename");
    await mount(design);
    await screen.findByText("No saved versions yet.");
    const { user } = await nameNow("Draft{Enter}");
    await screen.findByText('Saved as "Draft"');
    await waitFor(() => expect(fact("Version name")).toBe("Draft"));
    await user.click(screen.getByRole("button", { name: "Rename" }));
    const field = screen.getByLabelText("Version name") as HTMLInputElement;
    expect(field.value).toBe("Draft");
    await user.clear(field);
    await user.type(field, "Final{Enter}");
    expect(await screen.findByText("Version renamed")).toBeTruthy();
    expect((await listVersions(design.id))[0].name).toBe("Final");

    await user.click(screen.getByRole("button", { name: "Delete" }));
    const ask = await screen.findByRole("dialog", { name: "Delete this version?" });
    expect(ask.textContent).toContain('"Final" is deleted from this device');
    await user.click(within(ask).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Version deleted")).toBeTruthy();
    expect(await listVersions(design.id)).toHaveLength(0);
  });

  it("shows only the named ones when asked", async () => {
    const design = chromeDesign("Filter");
    await seed(design, HOUR);
    await seed(design, 2 * HOUR);
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    expect(screen.queryByRole("radiogroup", { name: "Show" })).toBeNull();
    await nameNow("Named one{Enter}");
    await screen.findByText('Saved as "Named one"');
    const user = userEvent.setup({ delay: null });
    await user.click(within(screen.getByRole("radiogroup", { name: "Show" })).getByRole("radio", { name: "Named" }));
    expect(rows()).toHaveLength(1);
    await user.click(within(screen.getByRole("radiogroup", { name: "Show" })).getByRole("radio", { name: "All" }));
    expect(rows()).toHaveLength(3);
  });

  it("explains when the version could not be kept, and when a design has 50 named versions", async () => {
    vi.mocked(nameVersion).mockRejectedValueOnce(new Error("quota"));
    await mount(chromeDesign("Cannot name"));
    await screen.findByText("No saved versions yet.");
    const { user } = await nameNow("One{Enter}");
    expect(await screen.findByText(/Couldn't name this version/)).toBeTruthy();
    // the form stays, with what was typed
    expect((screen.getByLabelText("Version name") as HTMLInputElement).value).toBe("One");
    vi.mocked(nameVersion).mockRejectedValueOnce(new TooManyNamed());
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/This design has 50 named versions/)).toBeTruthy();
  });

  it("names nothing without an open design", async () => {
    await mount(chromeDesign("Closed underneath"));
    await screen.findByText("No saved versions yet.");
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole("button", { name: "Name the design as it is now" }));
    await user.type(screen.getByLabelText("Version name"), "x");
    act(() => useEditor.getState().actions.closeDesign());
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(nameVersion).not.toHaveBeenCalled();
  });

  it("cannot name, rename, delete or restore while the design is only being viewed", async () => {
    const design = chromeDesign("Viewing versions");
    await seed(design, MINUTE);
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    act(() => useEditor.getState().actions.setMode("view"));
    expect((screen.getByRole("button", { name: "Name the design as it is now" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Restore this version" }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(fact("Title")).toBe("Viewing versions"));
    expect(screen.queryByRole("button", { name: "Name this version" })).toBeNull();
    // comparing is reading: it stays
    expect(screen.getByRole("button", { name: "Compare with now" })).toBeTruthy();
  });
});

describe("<VersionsDialog>: comparing", () => {
  it("compares a version with the open design, page by page, and with another version", async () => {
    const design = chromeDesign("Compare");
    const [intro, middle] = design.pages;
    // an hour ago: the intro had one element less, and there was no last page
    await seed(design, HOUR, undefined, { pages: [{ ...intro, elements: intro.elements.slice(0, 1) }, middle] });
    // a day ago: the middle page was blue
    await seed(design, DAY, undefined, {
      pages: [
        { ...intro, elements: intro.elements.slice(0, 1) },
        { ...middle, background: { type: "solid", color: "#2563eb" } },
      ],
    });
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    const user = userEvent.setup({ delay: null });
    await waitFor(() => expect(fact("Pages")).toBe("2"));
    await user.click(screen.getByRole("button", { name: "Compare with now" }));
    expect(await screen.findByText("1 page changed, 1 page added")).toBeTruthy();
    const pages = () => [...document.querySelectorAll(".cf-versions__page")].map((p) => p.querySelector(".cf-versions__page-head")!.textContent);
    expect(pages()).toEqual(["Page 1" + "1 added", "Page 2" + "No changes", "Page 3" + "Added"]);
    // the shape that was added is outlined on the page after, not on the page before
    expect(screen.getByLabelText("Page 1 after").querySelectorAll(".cf-versions__mark.is-added")).toHaveLength(1);
    expect(screen.getByLabelText("Page 1 before").querySelectorAll(".cf-versions__mark")).toHaveLength(0);
    // the older of the two: the middle page changed too
    await user.click(rows()[1]);
    expect(await screen.findByText("2 pages changed, 1 page added")).toBeTruthy();
    expect(pages()[1]).toBe("Page 2" + "Background or notes changed");
    // the two versions with each other
    await user.click(screen.getByRole("combobox", { name: "Newer" }));
    const picker = screen.getAllByRole("listbox").find((list) => list.getAttribute("aria-label") !== "Versions")!;
    // Now, the version of an hour ago, the one of a day ago
    await user.click(within(picker).getAllByRole("option")[1]);
    expect(await screen.findByText("1 page changed")).toBeTruthy();
    // back to the preview, with the restore button again
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("button", { name: "Restore this version" })).toBeTruthy();
  });

  it("says so when the two are the same", async () => {
    const design = chromeDesign("Same");
    await seed(design, HOUR);
    await mount(design);
    await screen.findByRole("listbox", { name: "Versions" });
    await waitFor(() => expect(fact("Title")).toBe("Same"));
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Compare with now" }));
    expect(await screen.findByText("These two are the same.")).toBeTruthy();
  });
});

describe("<VersionsDialog>: restoring a version", () => {
  const oldPages = () => [createPage({ name: "Old only" })];

  it("asks first, keeps the current design as a version, goes back and closes", async () => {
    const design = chromeDesign("Restore me");
    const when = await seed(design, HOUR, undefined, { width: 640, height: 480, pages: oldPages() });
    const onClose = vi.fn();
    await mount(design, onClose);
    await screen.findByRole("listbox", { name: "Versions" });
    const user = userEvent.setup({ delay: null });
    await waitFor(() => expect((screen.getByRole("button", { name: "Restore this version" }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole("button", { name: "Restore this version" }));
    const confirmDialog = await screen.findByRole("dialog", { name: "Restore this version?" });
    expect(confirmDialog.textContent).toContain(stamp.format(when));
    expect(confirmDialog.textContent).toContain("you can also undo with Ctrl+Z");
    await user.click(within(confirmDialog).getByRole("button", { name: "Restore" }));
    expect(await screen.findByText("Version restored")).toBeTruthy();
    expect(onClose).toHaveBeenCalledTimes(1);
    const restored = storeDesign();
    expect(restored.pages).toHaveLength(1);
    expect(restored.pages[0].name).toBe("Old only");
    expect([restored.width, restored.height]).toEqual([640, 480]);
    expect(useEditor.getState().activePageId).toBe(restored.pages[0].id);
    // the design as it was before is kept as a version, and Ctrl+Z goes back to it
    expect(saveVersion).toHaveBeenCalledWith(expect.objectContaining({ id: design.id }), "Before restoring");
    const versions = await listVersions(design.id);
    expect(versions.map((v) => v.label)).toContain("Before restoring");
    act(() => useEditor.getState().actions.undo());
    expect(storeDesign().pages).toHaveLength(3);
  });

  it("explains itself when the design disappears while the question is open", async () => {
    const design = chromeDesign("Gone");
    await seed(design, HOUR, undefined, { pages: oldPages() });
    const onClose = vi.fn();
    await mount(design, onClose);
    await screen.findByRole("listbox", { name: "Versions" });
    const user = userEvent.setup({ delay: null });
    await waitFor(() => expect((screen.getByRole("button", { name: "Restore this version" }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole("button", { name: "Restore this version" }));
    const confirmDialog = await screen.findByRole("dialog", { name: "Restore this version?" });
    act(() => useEditor.getState().actions.closeDesign());
    await user.click(within(confirmDialog).getByRole("button", { name: "Restore" }));
    expect(await screen.findByText("Couldn't restore that version. Try again.")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("changes nothing when the person says no", async () => {
    const design = chromeDesign("Do not restore");
    await seed(design, HOUR, undefined, { pages: oldPages() });
    const onClose = vi.fn();
    await mount(design, onClose);
    await screen.findByRole("listbox", { name: "Versions" });
    const user = userEvent.setup({ delay: null });
    await waitFor(() => expect((screen.getByRole("button", { name: "Restore this version" }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole("button", { name: "Restore this version" }));
    const confirmDialog = await screen.findByRole("dialog", { name: "Restore this version?" });
    await user.click(within(confirmDialog).getByRole("button", { name: "Cancel" }));
    expect(storeDesign().pages).toHaveLength(3);
    expect(onClose).not.toHaveBeenCalled();
    expect(saveVersion).not.toHaveBeenCalled();
  });

  it("explains when the version could not be restored and stays open", async () => {
    const design = chromeDesign("Restore fails");
    await seed(design, HOUR, undefined, { pages: oldPages() });
    const onClose = vi.fn();
    await mount(design, onClose);
    await screen.findByRole("listbox", { name: "Versions" });
    const user = userEvent.setup({ delay: null });
    await waitFor(() => expect((screen.getByRole("button", { name: "Restore this version" }) as HTMLButtonElement).disabled).toBe(false));
    vi.mocked(saveVersion).mockRejectedValueOnce(new Error("quota"));
    await user.click(screen.getByRole("button", { name: "Restore this version" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Restore this version?" })).getByRole("button", { name: "Restore" }));
    expect(await screen.findByText("Couldn't restore that version. Try again.")).toBeTruthy();
    expect(storeDesign().pages).toHaveLength(3);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes with the Close button of its footer and with the corner button", async () => {
    const onClose = vi.fn();
    await mount(chromeDesign("Close versions"), onClose);
    const user = userEvent.setup({ delay: null });
    const [footer, corner] = screen.getAllByRole("button", { name: "Close" });
    await user.click(footer);
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(corner);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
