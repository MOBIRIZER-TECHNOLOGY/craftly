import { afterEach, describe, expect, it, vi } from "vitest";
import { PresenterWindow, presenterWindowHtml, type PresenterWindowState } from "./presenterWindow";

const state: PresenterWindowState = { index: 1, count: 3, notes: "Say this", nextName: "Page 3", nextImage: "data:image/jpeg;base64,AAAA" };

describe("presenter window", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("has notes, a next-page preview and previous/next controls", () => {
    const html = presenterWindowHtml();
    expect(html).toContain('id="notes"');
    expect(html).toContain('id="next-image"');
    expect(html).toContain('id="previous"');
    expect(html).toContain('new BroadcastChannel("craftly-presenter")');
  });

  it("opens, publishes state, receives commands and closes", () => {
    const popup = { closed: false, focus: vi.fn(), close: vi.fn(), document: { write: vi.fn(), close: vi.fn() } };
    const open = vi.fn(() => popup);
    vi.stubGlobal("window", { open });
    const channel = { onmessage: null as null | ((event: { data: string }) => void), postMessage: vi.fn(), close: vi.fn() };
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        constructor() {
          return channel;
        }
      },
    );
    const presenter = new PresenterWindow();
    const command = vi.fn();
    expect(presenter.open(command)).toBe(true);
    expect(popup.document.write).toHaveBeenCalledWith(presenterWindowHtml(presenter.name));
    expect(open).toHaveBeenCalledWith("", presenter.name, expect.any(String));
    presenter.post(state);
    expect(channel.postMessage).toHaveBeenCalledWith(state);
    channel.onmessage?.({ data: "next" });
    expect(command).toHaveBeenCalledWith("next");
    presenter.close();
    expect(channel.close).toHaveBeenCalled();
    expect(popup.close).toHaveBeenCalled();
  });

  /** Popups and channels standing in for the browser's: every channel made is kept, so a test can see which were closed. */
  function stubBrowser() {
    const popups: Array<{
      closed: boolean;
      focus: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      document: { write: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
    }> = [];
    vi.stubGlobal("window", {
      open: vi.fn(() => {
        const popup = { closed: false, focus: vi.fn(), close: vi.fn(), document: { write: vi.fn(), close: vi.fn() } };
        popups.push(popup);
        return popup;
      }),
    });
    const channels: Array<{ onmessage: null | ((event: { data: unknown }) => void); postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        constructor() {
          const channel = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
          channels.push(channel);
          return channel;
        }
      },
    );
    return { popups, channels };
  }

  it("closes the old channel when a closed window is opened again, so the two never hear each other", () => {
    const { popups, channels } = stubBrowser();
    const presenter = new PresenterWindow();
    const command = vi.fn();
    presenter.open(command);
    popups[0].closed = true; // the presenter closed the window
    presenter.open(command);
    expect(channels).toHaveLength(2);
    expect(channels[0].close).toHaveBeenCalled();
    expect(channels[1].close).not.toHaveBeenCalled();
    presenter.post(state);
    expect(channels[1].postMessage).toHaveBeenCalledWith(state);
    expect(channels[0].postMessage).not.toHaveBeenCalled();
  });

  it("turns pages only for the window's commands, not for the state another show posts", () => {
    const { channels } = stubBrowser();
    const presenter = new PresenterWindow();
    const command = vi.fn();
    presenter.open(command);
    // another tab presenting posts its state on the same channel name
    channels[0].onmessage?.({ data: state });
    channels[0].onmessage?.({ data: "something else" });
    channels[0].onmessage?.({ data: null });
    expect(command).not.toHaveBeenCalled();
    channels[0].onmessage?.({ data: "previous" });
    channels[0].onmessage?.({ data: "next" });
    expect(command.mock.calls).toEqual([["previous"], ["next"]]);
  });

  it("shows a window opened mid-show the page the show is on at once", () => {
    const { popups, channels } = stubBrowser();
    const presenter = new PresenterWindow();
    // posted before there is a window: nothing to send it to yet, but it is kept
    presenter.post(state);
    presenter.open(vi.fn());
    expect(channels[0].postMessage).toHaveBeenCalledWith(state);
    // and again for a window opened once more after it was closed
    const later = { ...state, index: 2 };
    presenter.post(later);
    popups[0].closed = true;
    presenter.open(vi.fn());
    expect(channels[1].postMessage).toHaveBeenCalledWith(later);
  });

  it("reports a blocked popup and posts nothing", () => {
    vi.stubGlobal("window", { open: vi.fn(() => null) });
    const presenter = new PresenterWindow();
    expect(presenter.open(vi.fn())).toBe(false);
    expect(() => presenter.post(state)).not.toThrow();
  });
});

describe("two shows at once", () => {
  it("have a channel and a window of their own, so the buttons of one never turn the pages of the other", () => {
    const a = new PresenterWindow();
    const b = new PresenterWindow();
    expect(a.name).not.toBe(b.name);
    expect(a.name).toMatch(/^craftly-presenter-[a-z0-9]+$/);
    expect(presenterWindowHtml(a.name)).toContain(`new BroadcastChannel("${a.name}")`);
  });
});
