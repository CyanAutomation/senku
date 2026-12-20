import { describe, expect, it, vi } from "vitest";
import { buildOpenApiDocument } from "../src/api/openapi";
import { createWorker } from "../src/index";
import { makeTestEnvironment } from "./helpers/environment";

const env = makeTestEnvironment("docs");

type SubmitEventLike = { preventDefault(): void };
type SubmitListener = (event: SubmitEventLike) => void | Promise<void>;
type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

class MockElement {
  value = "";
  disabled = false;
  hidden = false;
  textContent = "";
  className = "";
  href = "";
  children: MockElement[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, SubmitListener[]>();

  addEventListener(type: string, listener: SubmitListener): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  appendChild(node: MockElement): MockElement {
    this.children.push(node);
    return node;
  }

  append(...nodes: MockElement[]): void {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: MockElement[]): void {
    this.children = [...nodes];
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
}

function createDocsHarness(html: string, fetchMock: FetchLike) {
  const elements = new Map<string, MockElement>();
  const getElementById = (id: string) => {
    let element = elements.get(id);
    if (!element) {
      element = new MockElement();
      elements.set(id, element);
    }
    return element;
  };
  const documentMock = {
    getElementById,
    createElement: (_tagName: string) => new MockElement(),
  };
  const timerCallbacks = new Map<number, () => void>();
  const setTimer = vi.fn((callback: () => void, _delayMs: number) => {
    const id = timerCallbacks.size + 1;
    timerCallbacks.set(id, callback);
    return id;
  });
  const clearTimer = vi.fn((id: number) => {
    timerCallbacks.delete(id);
  });
  const objectUrls = {
    createObjectURL: vi.fn(() => "blob:senku-docs-test"),
    revokeObjectURL: vi.fn(),
  };
  const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (!script) throw new Error("Docs page script was not found");

  const initialize = new Function(
    "document",
    "fetch",
    "AbortController",
    "setTimeout",
    "clearTimeout",
    "URL",
    "Blob",
    `${script}\nreturn { form, status, tokenInput, submitButton, documentation };`,
  ) as (
    document: typeof documentMock,
    fetch: FetchLike,
    abortController: typeof AbortController,
    setTimeout: typeof setTimer,
    clearTimeout: typeof clearTimer,
    url: typeof objectUrls,
    blob: typeof Blob,
  ) => { form: MockElement; status: MockElement; tokenInput: MockElement; submitButton: MockElement; documentation: MockElement };

  const ui = initialize(documentMock, fetchMock, AbortController, setTimer, clearTimer, objectUrls, Blob);
  const submit = () => {
    const listeners = [...(ui.form.listeners.get("submit") ?? [])];
    if (listeners.length === 0) throw new Error("Docs submit handler was not registered");
    const event = { preventDefault() {} };
    return Promise.all(listeners.map((listener) => listener(event))).then(() => undefined);
  };

  return {
    ...ui,
    submit,
    setTimer,
    fireTimeout: () => {
      const callback = [...timerCallbacks.values()][0];
      if (!callback) throw new Error("No pending timeout was registered");
      callback();
    },
    objectUrls,
  };
}

function openApiResponse(): Response {
  return new Response(JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Mock Senku API" },
    paths: {},
    components: { schemas: {}, securitySchemes: {} },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const channels = hex.match(/[0-9a-f]{2}/gi)?.map((channel) => parseInt(channel, 16) / 255);
    if (!channels || channels.length !== 3) throw new Error(`Expected a six-digit hex color: ${hex}`);
    const linear = channels.map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  };
  const first = luminance(foreground);
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function cssToken(block: string, name: string): string {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const value = new RegExp(`${escapedName}:\\s*(#[0-9a-f]{6})`, "i").exec(block)?.[1];
  if (!value) throw new Error(`CSS token ${name} was not found`);
  return value;
}

describe("HTML API documentation", () => {
  it("serves a self-contained shell that loads the caller-filtered OpenAPI document", async () => {
    const worker = createWorker({ logger: () => undefined });
    const response = await worker.fetch(new Request("https://senku.test/docs/"), {});
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/html; charset=utf-8$/);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const contentSecurityPolicy = response.headers.get("content-security-policy") ?? "";
    expect(contentSecurityPolicy).toMatch(/default-src 'none'/);
    const nonce = /<script nonce="([^"]+)">/.exec(html)?.[1];
    expect(nonce).toBeDefined();
    expect(contentSecurityPolicy).toContain(`script-src 'nonce-${nonce}'`);
    expect(contentSecurityPolicy).toContain(`style-src 'nonce-${nonce}'`);
    expect(html).toContain('id="bearer-token"');
    expect(html).toContain('type="password"');
    expect(html).toContain('aria-describedby="bearer-hint"');
    expect(html).toContain('id="bearer-hint"');
    expect(html).toContain('/openapi.json');
    expect(html).toContain("textContent");
    expect(html).toContain('credentials: "omit"');
    expect(html).not.toContain("localStorage");
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("task_admission_v1");
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/https?:\/\/(?!senku\.test)/i);
  });

  it("uses reusable color and control primitives with readable light, dark, and forced-color palettes", async () => {
    const worker = createWorker({ logger: () => undefined });
    const response = await worker.fetch(new Request("https://senku.test/docs/"), {});
    const html = await response.text();
    const style = /<style nonce="[^"]+">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
    const lightTokens = /:root\s*\{([^}]+)\}/.exec(style)?.[1] ?? "";
    const darkTokens = /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]+)\}/.exec(style)?.[1] ?? "";

    expect(style).toContain("color-scheme: light dark");
    expect(style).toContain("@media (forced-colors: active)");
    expect(style).toContain("CanvasText");
    expect(style).toContain("LinkText");
    expect(style).toContain(".ui-hint");
    expect(style).toContain(".ui-control");
    expect(html).toContain('class="ui-hint');
    expect(html).toContain('class="ui-button');

    for (const tokens of [lightTokens, darkTokens]) {
      const canvas = cssToken(tokens, "--color-canvas");
      const surface = cssToken(tokens, "--color-surface");
      for (const foreground of [cssToken(tokens, "--color-text"), cssToken(tokens, "--color-muted"), cssToken(tokens, "--color-link")]) {
        expect(contrastRatio(foreground, canvas)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(foreground, surface)).toBeGreaterThanOrEqual(4.5);
      }
      const border = cssToken(tokens, "--color-border");
      const focus = cssToken(tokens, "--color-focus");
      expect(contrastRatio(border, surface)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(focus, surface)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(cssToken(tokens, "--color-button-text"), cssToken(tokens, "--color-button-bg"))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("matches CSS token names literally when they contain regex metacharacters", () => {
    expect(() => cssToken("--colorXlink: #ffffff", "--color.link")).toThrow("CSS token --color.link was not found");
    expect(cssToken("--color.link: #123456", "--color.link")).toBe("#123456");
  });

  it("keeps the existing bearer request contract and clears the token after a successful mock response", async () => {
    const worker = createWorker({ logger: () => undefined });
    const response = await worker.fetch(new Request("https://senku.test/docs/"), {});
    const html = await response.text();
    const fetchMock = vi.fn<FetchLike>(async () => openApiResponse());
    const harness = createDocsHarness(html, fetchMock);
    harness.tokenInput.value = "mock-bearer-token";

    await harness.submit();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/openapi.json", {
      method: "GET",
      headers: { Authorization: "Bearer mock-bearer-token" },
      credentials: "omit",
      cache: "no-store",
      signal: expect.any(AbortSignal),
    });
    expect(harness.tokenInput.value).toBe("");
    expect(harness.documentation.hidden).toBe(false);
    expect(harness.submitButton.disabled).toBe(false);
    expect(harness.form.getAttribute("aria-busy")).toBe(null);
    expect(harness.status.textContent).toContain("Documentation loaded");
    expect(harness.setTimer.mock.calls[0]?.[1]).toBeGreaterThan(0);
  });

  it("dispatches all listeners registered for a submit event in the test harness", async () => {
    const worker = createWorker({ logger: () => undefined });
    const response = await worker.fetch(new Request("https://senku.test/docs/"), {});
    const html = await response.text();
    const fetchMock = vi.fn<FetchLike>(async () => openApiResponse());
    const harness = createDocsHarness(html, fetchMock);
    const additionalListener = vi.fn<SubmitListener>(() => undefined);
    harness.form.addEventListener("submit", additionalListener);
    harness.tokenInput.value = "mock-bearer-token";

    await harness.submit();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(additionalListener).toHaveBeenCalledTimes(1);
  });

  it("ignores duplicate submit events while permission-filtered docs are loading", async () => {
    const worker = createWorker({ logger: () => undefined });
    const response = await worker.fetch(new Request("https://senku.test/docs/"), {});
    const html = await response.text();
    let resolveResponse: (response: Response) => void = () => undefined;
    const pendingResponse = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });
    const fetchMock = vi.fn<FetchLike>(() => pendingResponse);
    const harness = createDocsHarness(html, fetchMock);
    harness.tokenInput.value = "mock-bearer-token";

    const firstSubmit = harness.submit();
    const duplicateSubmit = harness.submit();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(harness.submitButton.disabled).toBe(true);
    expect(harness.form.getAttribute("aria-busy")).toBe("true");
    resolveResponse(openApiResponse());
    await Promise.all([firstSubmit, duplicateSubmit]);

    expect(harness.submitButton.disabled).toBe(false);
    expect(harness.form.getAttribute("aria-busy")).toBe(null);
  });

  it("reports a timeout and leaves the form ready for a mock retry", async () => {
    const worker = createWorker({ logger: () => undefined });
    const response = await worker.fetch(new Request("https://senku.test/docs/"), {});
    const html = await response.text();
    let attempt = 0;
    const fetchMock = vi.fn<FetchLike>((_input, init) => {
      attempt += 1;
      if (attempt > 1) return Promise.resolve(openApiResponse());
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    const harness = createDocsHarness(html, fetchMock);
    harness.tokenInput.value = "mock-bearer-token";

    const timedOutSubmit = harness.submit();
    expect(harness.submitButton.disabled).toBe(true);
    harness.fireTimeout();
    await timedOutSubmit;

    expect(harness.status.textContent).toMatch(/timed out/i);
    expect(harness.submitButton.disabled).toBe(false);
    expect(harness.form.getAttribute("aria-busy")).toBe(null);
    harness.tokenInput.value = "retry-bearer-token";
    await harness.submit();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toEqual({ Authorization: "Bearer retry-bearer-token" });
    expect(harness.documentation.hidden).toBe(false);
  });

  it("keeps the OpenAPI document protected and supports only GET on the docs routes", async () => {
    const worker = createWorker({ logger: () => undefined });
    const openapi = await worker.fetch(new Request("https://senku.test/openapi.json"), env);
    const wrongMethod = await worker.fetch(new Request("https://senku.test/docs/", { method: "POST" }), env);
    const alias = await worker.fetch(new Request("https://senku.test/docs"), env);

    expect(openapi.status).toBe(401);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET");
    expect(alias.status).toBe(308);
    expect(alias.headers.get("location")).toBe("/docs/");
  });

  it("describes both documentation routes as public in each permission-filtered OpenAPI document", () => {
    for (const identity of ["kaseki", "soyuz"] as const) {
      const document = buildOpenApiDocument(identity) as {
        paths: Record<string, { get: { security: unknown[]; responses: Record<string, unknown> } }>;
      };

      expect(document.paths["/docs/"].get.security).toEqual([]);
      expect(document.paths["/docs/"].get.responses).toHaveProperty("200");
      expect(document.paths["/docs"].get.security).toEqual([]);
      expect(document.paths["/docs"].get.responses).toHaveProperty("308");
    }
  });
});
