import { describe, expect, it, vi } from "vitest";
import { createWorker } from "../src/index";
import { makeTestEnvironment } from "./helpers/environment";

const env = makeTestEnvironment("worker");

describe("Worker routes", () => {
  it("keeps the Soyuz identity's per-caller quota on the trusted role path", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const limit = vi.fn(async ({ key }: { key: string }) => ({ success: key !== "client:soyuz" }));
    const worker = createWorker({
      fetchImpl,
      resolveIdentity: async () => ({ authenticated: true, clientId: "soyuz" }),
      readinessMode: "soyuz_rpc_pilot",
    });
    const response = await worker.fetch(new Request("https://senku.test/v1/profiles/run_retry_review_v1/evaluate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ schemaVersion: "1", input: {} }),
    }), {
      ...env,
      SENKU_SOYUZ_API_TOKEN: undefined,
      SENKU_RATE_LIMIT_SOYUZ: { limit },
    });

    expect(response.status).toBe(429);
    expect(limit).toHaveBeenCalledWith({ key: "client:soyuz" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps legacy readiness strict and pilot readiness omits only the Soyuz current-token requirement", async () => {
    const tokenless = { ...env, SENKU_SOYUZ_API_TOKEN: undefined };
    const legacy = createWorker({ logger: () => undefined });
    const pilot = createWorker({ readinessMode: "soyuz_rpc_pilot", logger: () => undefined });

    const legacyReady = await legacy.fetch(new Request("https://senku.test/readyz"), tokenless);
    const pilotReady = await pilot.fetch(new Request("https://senku.test/readyz"), tokenless);
    const noProvider = await pilot.fetch(new Request("https://senku.test/readyz"), {
      ...tokenless,
      OPENROUTER_API_KEY: undefined,
    });
    const noOtherCaller = await pilot.fetch(new Request("https://senku.test/readyz"), {
      ...tokenless,
      SENKU_KASEKI_API_TOKEN: undefined,
    });
    const invalidNext = await pilot.fetch(new Request("https://senku.test/readyz"), {
      ...tokenless,
      SENKU_SOYUZ_API_TOKEN_NEXT: "short",
    });
    const unpairedNext = await pilot.fetch(new Request("https://senku.test/readyz"), {
      ...tokenless,
      SENKU_SOYUZ_API_TOKEN_NEXT: "senku-soyuz-next-token-0123456789abcdef",
    });

    expect(legacyReady.status).toBe(503);
    expect(pilotReady.status).toBe(200);
    expect(noProvider.status).toBe(503);
    expect(noOtherCaller.status).toBe(503);
    expect(invalidNext.status).toBe(503);
    expect(unpairedNext.status).toBe(503);
  });

  it("keeps liveness and readiness checks independent of provider calls", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const worker = createWorker({ fetchImpl, logger: () => undefined });
    const health = await worker.fetch(new Request("https://senku.test/healthz"), {});
    const ready = await worker.fetch(new Request("https://senku.test/readyz"), env);
    const notReady = await worker.fetch(new Request("https://senku.test/readyz"), {
      ...env,
      SENKU_PROVIDER_TIMEOUT_MS: "30001",
    });
    const evaluationReadyWithoutDiscoveryUrl = await worker.fetch(new Request("https://service.example.invalid/readyz"), {
      ...env,
      SENKU_PUBLIC_BASE_URL: undefined,
    });

    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready" });
    expect(notReady.status).toBe(503);
    expect(await notReady.json()).toEqual({ status: "not_ready" });
    expect(evaluationReadyWithoutDiscoveryUrl.status).toBe(200);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("is ready with the OpenRouter key and no provider URL or auth override", async () => {
    const worker = createWorker({ logger: () => undefined });
    const ready = await worker.fetch(new Request("https://senku.test/readyz"), env);
    const missingKey = await worker.fetch(new Request("https://senku.test/readyz"), {
      ...env,
      OPENROUTER_API_KEY: undefined,
    });

    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready" });
    expect(missingKey.status).toBe(503);
  });

  it("logs one stable readiness category for each isolated configuration failure", async () => {
    const valid = makeTestEnvironment("readiness-fixture");
    const cases = [
      {
        name: "invalid machine token",
        env: { ...valid, SENKU_KASEKI_API_TOKEN: "short" },
        code: "readyz_machine_token_invalid",
      },
      {
        name: "duplicate machine tokens",
        env: { ...valid, SENKU_SOYUZ_API_TOKEN: valid.SENKU_KASEKI_API_TOKEN },
        code: "readyz_machine_tokens_not_distinct",
      },
      {
        name: "invalid provider configuration",
        env: { ...valid, OPENROUTER_API_KEY: undefined },
        code: "readyz_provider_configuration_invalid",
      },
      {
        name: "missing limiter binding",
        env: { ...valid, SENKU_RATE_LIMIT_SOYUZ: undefined },
        code: "readyz_limiter_binding_missing",
      },
      {
        name: "present but unusable limiter binding",
        env: { ...valid, SENKU_RATE_LIMIT_SOYUZ: {} as NonNullable<typeof valid.SENKU_RATE_LIMIT_SOYUZ> },
        code: "readyz_limiter_binding_invalid",
      },
      {
        name: "invalid timeout shape",
        env: { ...valid, SENKU_PROVIDER_TIMEOUT_MS: "15seconds" },
        code: "readyz_provider_timeout_invalid",
      },
    ];

    for (const fixture of cases) {
      const records: Array<Record<string, unknown>> = [];
      const worker = createWorker({ logger: (record) => records.push(record) });
      const response = await worker.fetch(new Request("https://senku.test/readyz"), fixture.env);

      expect(response.status, fixture.name).toBe(503);
      expect(await response.json(), fixture.name).toEqual({ status: "not_ready" });
      expect(records, fixture.name).toEqual([{ code: fixture.code }]);
      expect(JSON.stringify(records), fixture.name).not.toContain("readiness-fixture");
    }
  });

  it("advertises GET for unsupported health and readiness methods", async () => {
    const worker = createWorker({ logger: () => undefined });
    for (const path of ["/healthz", "/readyz"]) {
      const response = await worker.fetch(new Request(`https://senku.test${path}`, { method: "POST" }), env);
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
    }
  });
});
