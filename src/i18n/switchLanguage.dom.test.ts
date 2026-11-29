/** Changing the language: the open design is saved first, and the page is loaded again only when it was. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { settleSaves } from "@/settleSaves";
import { lang, switchLanguage } from "./index";

vi.mock("@/settleSaves", () => ({ settleSaves: vi.fn(async () => "saved") }));

const other = lang === "en" ? "hi" : "en";

afterEach(() => {
  vi.mocked(settleSaves).mockReset();
  localStorage.clear();
});

describe("switchLanguage", () => {
  it("saves, keeps the choice and loads the page again", async () => {
    vi.mocked(settleSaves).mockResolvedValue("saved");
    const reload = vi.fn();
    expect(await switchLanguage(other, reload)).toBe("switched");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(Object.values({ ...localStorage })).toContain(other);
  });

  it("stays on the page, and keeps no choice, when the open design could not be saved or the save took too long", async () => {
    for (const result of ["error", "timeout"] as const) {
      vi.mocked(settleSaves).mockResolvedValue(result);
      const reload = vi.fn();
      expect(await switchLanguage(other, reload)).toBe("unsaved");
      expect(reload).not.toHaveBeenCalled();
      expect(Object.values({ ...localStorage })).not.toContain(other);
    }
  });

  it("does nothing for the language in use", async () => {
    const reload = vi.fn();
    expect(await switchLanguage(lang, reload)).toBe("same");
    expect(settleSaves).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });
});
