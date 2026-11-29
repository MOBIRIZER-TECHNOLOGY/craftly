/** Opening a PowerPoint file from the dashboard: the design is kept and opened, and pictures that were left out are said. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDesign } from "@/core/factory";
import { saveDesign } from "@/core/library";
import { importPptx } from "@/export/pptxImport";
import { toast } from "@/ui";
import { importPptxAndOpen } from "./openFile";

vi.mock("@/export/pptxImport", () => ({ importPptx: vi.fn() }));
vi.mock("@/core/library", () => ({ saveDesign: vi.fn(async () => undefined) }));
vi.mock("@/router", () => ({ navigate: vi.fn(), designPath: (id: string) => `/design/${id}` }));
vi.mock("@/ui", () => ({ toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const file = new File(["x"], "deck.pptx");

beforeEach(() => vi.clearAllMocks());

describe("importPptxAndOpen", () => {
  it("says how many pictures were left out", async () => {
    const design = createDesign({ title: "Deck", width: 1280, height: 720 });
    vi.mocked(importPptx).mockImplementation(async (_file, report) => {
      if (report) report.pictures = 2;
      return design;
    });
    await importPptxAndOpen(file);
    expect(saveDesign).toHaveBeenCalledWith(design);
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/^2 pictures/));
  });

  it("says nothing more when every picture came in", async () => {
    vi.mocked(importPptx).mockResolvedValue(createDesign({ title: "Deck", width: 1280, height: 720 }));
    await importPptxAndOpen(file);
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.info).not.toHaveBeenCalled();
  });
});
