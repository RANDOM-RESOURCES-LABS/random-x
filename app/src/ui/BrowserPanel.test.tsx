import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserPanel } from "./BrowserPanel";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

describe("BrowserPanel", () => {
  it("loads localhost URL directly in iframe by default and restores 3-dot viewport picker", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(
      () => (
        <BrowserPanel
          launchServers={[{ name: "App", url: "http://localhost:5173" }]}
          customServers={[]}
          onStartServer={vi.fn()}
          onOpenTerminal={vi.fn()}
          onQuote={vi.fn()}
        />
      ),
      host,
    );

    const previewBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("Preview"));
    expect(previewBtn).toBeTruthy();
    previewBtn!.click();
    await Promise.resolve();

    const frame = host.querySelector("iframe.browser-frame") as HTMLIFrameElement | null;
    expect(frame).toBeTruthy();
    expect(frame!.getAttribute("src")).toBe("http://localhost:5173");
    expect(frame!.getAttribute("data-viewport")).toBe("responsive");

    const optionsBtn = host.querySelector('button[aria-label="Browser options"]') as HTMLButtonElement | null;
    expect(optionsBtn).toBeTruthy();
    optionsBtn!.click();
    await Promise.resolve();

    const mobileItem = Array.from(document.querySelectorAll('[role="menuitemradio"]')).find((el) =>
      el.textContent?.includes("Mobile 390×844"),
    ) as HTMLElement | undefined;
    expect(mobileItem).toBeTruthy();
    mobileItem!.click();
    await Promise.resolve();

    expect(frame!.getAttribute("data-viewport")).toBe("mobile");

    const input = host.querySelector('input[aria-label="Preview URL"]') as HTMLInputElement;
    input.value = "google.com";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    host
      .querySelector("form.browser-url-form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();

    expect(frame!.getAttribute("src")).toBe("https://google.com");
    expect(host.textContent).toContain("Open in isolated project window");

    optionsBtn!.click();
    await Promise.resolve();
    const forgetItem = Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes("Forget this project's browser"),
    );
    expect(forgetItem).toBeTruthy();
  });
});
