import { describe, expect, it, vi } from "vitest";
import { LIMITS, type DecisionRequest } from "../src/contracts/decisions";
import { DEFAULT_JEV_MODEL, ProviderError, requestOpenRouterDecision, resolveProviderConfig, type ProviderConfig } from "../src/providers/openrouter/decisions";
import { runOperationsTriageProfile } from "../src/profiles/soyuz/run-operations-triage";
import { kasekiRequest } from "./fixtures/kaseki-request";
import { createOpenRouterSimulator } from "./helpers/openrouter-simulator";

// Contract: docs/PHASE-1-DECISIONS.md, provider response normalization and metadata policy.
// This suite covers the full request adapter; helper normalization and diagnostic codes live in provider-response.test.ts.
const request = kasekiRequest as unknown as DecisionRequest;
const config: ProviderConfig & { ok: true } = {
  ok: true,
  requestUrl: "https://provider.example.invalid/api/v1/decisions",
  authorizationHeader: "TestCredential test-provider-credential",
  model: "~typesafe/jev-latest",
  timeoutMs: 1_000,
};

function providerBody(overrides: Record<string, unknown> = {}) {
  return {
    model: "typesafe/jev-1.14-20261014",
    answers: {
      failure_cause: {
        type: "choice",
        choice: "transient",
        probabilities: { transient: 0.94, code_defect: 0.04, unknown: 0.02 },
        confidence: 0.94,
      },
      safe_to_retry: { type: "noul", noul: 0.91 },
      completion_score: {
        type: "score",
        score: 1.9,
        legend: { "0": "not complete", "1": "partially complete", "2": "complete" },
        probabilities: { "0": 0.01, "1": 0.08, "2": 0.91 },
        confidence: 0.91,
      },
    },
    usage: { input_tokens: 420, output_tokens: 30, cost: 0.0001 },
    id: "provider-request-1",
    provider: "TypeSafe",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function expectProviderError(
  promise: Promise<unknown>,
  code: ProviderError["code"],
  retryable: boolean,
  diagnosticCode?: ProviderError["diagnosticCode"],
  upstreamStatus?: number,
) {
  try {
    await promise;
    throw new Error("Expected provider request to fail.");
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).code).toBe(code);
    expect((error as ProviderError).retryable).toBe(retryable);
    if (diagnosticCode) expect((error as ProviderError).diagnosticCode).toBe(diagnosticCode);
    if (upstreamStatus !== undefined) expect((error as ProviderError).upstreamStatus).toBe(upstreamStatus);
    expect((error as ProviderError).providerDurationMs).toEqual(expect.any(Number));
    expect((error as ProviderError).providerDurationMs).toBeGreaterThanOrEqual(0);
  }
}

describe("OpenRouter provider", () => {
  it("sends one configured provider request and normalizes validated answers", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse(providerBody()));
    const result = await requestOpenRouterDecision(request, config, fetcher);
    const call = fetcher.mock.calls[0];
    expect(String(call[0])).toBe("https://provider.example.invalid/api/v1/decisions");
    expect(call[1]?.method).toBe("POST");
    expect(call[1]?.redirect).toBe("manual");
    expect(new Headers(call[1]?.headers).get("authorization")).toBe("TestCredential test-provider-credential");
    const sent = JSON.parse(String(call[1]?.body));
    expect(sent.model).toBe("~typesafe/jev-latest");
    expect(sent.state).toEqual(request.state);
    expect(sent.questions).toEqual(request.questions);

    expect(result.model).toBe("typesafe/jev-1.14-20261014");
    expect(result.answers.safe_to_retry).toMatchObject({
      type: "noul",
      noul: 0.91,
      probabilities: { true: 0.91 },
      confidence: null,
    });
    expect((result.answers.safe_to_retry as { probabilities: { false: number } }).probabilities.false).toBeCloseTo(0.09, 12);
    expect(result.answers.failure_cause).toMatchObject({ type: "choice", confidence: 0.94 });
    expect(result.answers.completion_score).toMatchObject({ type: "score", score: 1.9 });
    expect(result.usage).toEqual({ input_tokens: 420, output_tokens: 30, cost: 0.0001 });
  });

  it("classifies fetch rejections without retaining raw causes or response status", async () => {
    const simulator = createOpenRouterSimulator([{ kind: "network-error", message: "private network detail", causeCode: "ECONNREFUSED" }]);
    try {
      await requestOpenRouterDecision(request, config, simulator.fetch);
      throw new Error("Expected provider request to fail.");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({
        code: "PROVIDER_UNAVAILABLE",
        diagnosticCode: "provider_fetch_failed",
        providerFetchFailureClass: "connection",
        providerDurationMs: expect.any(Number),
      });
      expect((error as ProviderError).upstreamStatus).toBeUndefined();
      expect(JSON.stringify(error)).not.toContain("private network detail");
    }
    expect(simulator.callCount).toBe(1);
  });

  it("blocks unexpected outbound URLs in the reusable provider simulator", async () => {
    const simulator = createOpenRouterSimulator();
    await expect(simulator.fetch("https://example.test/api", { method: "POST", body: "{}" }))
      .rejects.toThrow("simulator_blocked_unexpected_outbound_request");
    expect(simulator.callCount).toBe(0);
  });

  it("distinguishes serialization failure from a fetch failure", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const fetcher = vi.fn();
    const badRequest = { ...request, state: circular } as unknown as DecisionRequest;
    await expect(requestOpenRouterDecision(badRequest, config, fetcher)).rejects.toMatchObject({
      diagnosticCode: "provider_request_serialization_failed",
      retryable: false,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("classifies invalid provider headers before attempting fetch without exposing their value", async () => {
    const fetcher = vi.fn();
    const invalidAuthorization = "private\nvalue";
    try {
      await requestOpenRouterDecision(request, { ...config, authorizationHeader: invalidAuthorization }, fetcher);
      throw new Error("Expected failure");
    } catch (error) {
      expect(error).toMatchObject({ diagnosticCode: "provider_request_construction_failed", retryable: false });
      expect(JSON.stringify(error)).not.toContain("private");
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("records a bounded fingerprint for a generic fetch TypeError", async () => {
    try {
      await requestOpenRouterDecision(request, config, async () => { throw new TypeError("secret detail", { cause: { code: "SECRET_CODE" } }); });
      throw new Error("Expected failure");
    } catch (error) {
      expect(error).toMatchObject({ providerErrorType: "type_error", providerCauseDepth: 1, providerCauseCode: "unrecognized" });
      expect(JSON.stringify(error)).not.toContain("SECRET_CODE");
      expect(JSON.stringify(error)).not.toContain("secret detail");
    }
  });

  it("allows missing optional confidence and usage without making up metadata", async () => {
    const body = providerBody();
    delete (body.answers.failure_cause as Record<string, unknown>).confidence;
    delete (body.answers.completion_score as Record<string, unknown>).confidence;
    delete (body as Record<string, unknown>).usage;
    const result = await requestOpenRouterDecision(request, config, async () => jsonResponse(body));
    expect(result.answers.failure_cause).toMatchObject({ confidence: null });
    expect(result.answers.completion_score).toMatchObject({ confidence: null });
    expect(result.usage).toBeUndefined();
  });

  it("normalizes explicit null confidence for choice and score answers", async () => {
    const body = providerBody();
    (body.answers.failure_cause as Record<string, unknown>).confidence = null;
    (body.answers.completion_score as Record<string, unknown>).confidence = null;
    const result = await requestOpenRouterDecision(request, config, async () => jsonResponse(body));
    expect(result.answers.failure_cause).toMatchObject({ confidence: null });
    expect(result.answers.completion_score).toMatchObject({ confidence: null });
  });

  it("rejects malformed confidence values for choice and score answers", async () => {
    for (const invalid of ["0.5", {}, -0.01, 1.01]) {
      const choice = providerBody();
      (choice.answers.failure_cause as Record<string, unknown>).confidence = invalid;
      await expectProviderError(requestOpenRouterDecision(request, config, async () => jsonResponse(choice)), "INVALID_PROVIDER_RESPONSE", false);

      const score = providerBody();
      (score.answers.completion_score as Record<string, unknown>).confidence = invalid;
      await expectProviderError(requestOpenRouterDecision(request, config, async () => jsonResponse(score)), "INVALID_PROVIDER_RESPONSE", false);
    }
  });

  it("keeps validated answers and recognized usage while dropping provider-only metadata", async () => {
    const body = providerBody({
      annotations: [{ url: "https://example.test/source", title: "Source", excerpt: "provider-only context" }],
      provider: { name: "TypeSafe", route: "new-provider-metadata" },
      future_response_field: { nested: [1, 2, 3] },
      usage: {
        input_tokens: 420,
        output_tokens: 30,
        cost: 0.0001,
        prompt_tokens: 419,
        cost_details: { upstream_inference_cost: 0.00008 },
      },
    });
    const result = await requestOpenRouterDecision(request, config, async () => jsonResponse(body));
    expect(result.model).toBe(body.model);
    expect(result.answers.safe_to_retry).toMatchObject({ type: "noul", noul: 0.91 });
    expect(result.usage).toEqual({ input_tokens: 420, output_tokens: 30, cost: 0.0001 });
    expect(result).not.toHaveProperty("annotations");
    expect(result).not.toHaveProperty("provider");
    expect(result).not.toHaveProperty("future_response_field");
  });

  it("omits malformed optional usage metadata without rejecting validated answers", async () => {
    const body = providerBody({ usage: { input_tokens: 420, output_tokens: "unknown", cost: -1 } });
    const result = await requestOpenRouterDecision(request, config, async () => jsonResponse(body));
    expect(result.answers.safe_to_retry).toMatchObject({ type: "noul", noul: 0.91 });
    expect(result.usage).toEqual({ input_tokens: 420 });
  });

  it("accepts the supplied Soyuz triage answer shape and keeps profile output validation", async () => {
    const triageRequest: DecisionRequest = { ...request, questions: runOperationsTriageProfile.questions };
    const body = {
      model: "typesafe/jev-1.14-20261014",
      answers: {
        needs_followup: { type: "noul", noul: 0.96 },
        likely_area: {
          type: "choice",
          choice: "execution",
          probabilities: { execution: 0.87, control_plane: 0.1, unknown: 0.03 },
          confidence: 0.8,
        },
        severity: {
          type: "score",
          score: 1.48,
          legend: { "0": "Routine", "1": "Needs review", "2": "Urgent" },
          probabilities: { "0": 0.01, "1": 0.51, "2": 0.48 },
          confidence: 0.26,
        },
      },
    };
    const result = await requestOpenRouterDecision(triageRequest, config, async () => jsonResponse(body));
    const triageInput = runOperationsTriageProfile.validateInput({ run: {
      status: "failed", stage: "validation", operationalHealth: "healthy", failureClass: null,
      createdAt: "2026-11-08T12:00:00.000Z", queuedAt: null, startedAt: null, completedAt: null, lastHeartbeatAt: null,
    } });
    expect(() => runOperationsTriageProfile.validateOutput(result.answers, triageInput)).not.toThrow();
    expect(result.answers.severity).toMatchObject({ type: "score", score: 1.48 });
  });

  it("normalizes stream-read failures without leaking provider details or making retries", async () => {
    const simulator = createOpenRouterSimulator([{
      kind: "response",
      bodyChunks: ["{"],
      failAfterChunks: 1,
    }]);
    await expectProviderError(requestOpenRouterDecision(request, config, simulator.fetch), "PROVIDER_UNAVAILABLE", true, "response_body_read_failed");
    expect(simulator.callCount).toBe(1);
  });

  it("requires a secure configured provider origin and opaque authorization value", () => {
    const base = {
      SENKU_PROVIDER_REQUEST_URL: "https://provider.example.invalid/api/v1/decisions",
      SENKU_PROVIDER_AUTHORIZATION: "TestCredential test-provider-credential",
    };
    expect(resolveProviderConfig(base)).toMatchObject({
      ok: true,
      requestUrl: "https://provider.example.invalid/api/v1/decisions",
      authorizationHeader: "TestCredential test-provider-credential",
    });
    for (const SENKU_PROVIDER_REQUEST_URL of [
      "http://provider.example.invalid/api/v1",
      "https://provider.example.invalid/api/v1?debug=true",
      "https://provider.example.invalid/api/v1#fragment",
      "not-a-url",
    ]) {
      expect(resolveProviderConfig({ ...base, SENKU_PROVIDER_REQUEST_URL })).toEqual({ ok: false });
    }
    expect(resolveProviderConfig({ ...base, SENKU_PROVIDER_AUTHORIZATION: "" })).toEqual({ ok: false });
  });

  it("uses the existing OpenRouter secret as Bearer authorization when no override is configured", () => {
    const base = {
      SENKU_PROVIDER_REQUEST_URL: "https://provider.example.invalid/api/v1/decisions",
    };

    expect(resolveProviderConfig({ ...base, OPENROUTER_API_KEY: "synthetic-openrouter-key" })).toMatchObject({
      ok: true,
      authorizationHeader: "Bearer synthetic-openrouter-key",
    });
    expect(resolveProviderConfig({ ...base, OPENROUTER_API_KEY: "" })).toEqual({ ok: false });
    expect(resolveProviderConfig({
      ...base,
      OPENROUTER_API_KEY: "synthetic-openrouter-key",
      SENKU_PROVIDER_AUTHORIZATION: "TestCredential explicit-override",
    })).toMatchObject({ ok: true, authorizationHeader: "TestCredential explicit-override" });
    expect(resolveProviderConfig({
      ...base,
      OPENROUTER_API_KEY: "synthetic-openrouter-key",
      SENKU_PROVIDER_AUTHORIZATION: "",
    })).toEqual({ ok: false });
  });

  it("constrains configuration to the exact selected model alias", () => {
    expect(DEFAULT_JEV_MODEL).toBe("~typesafe/jev-latest");
    const base = {
      SENKU_PROVIDER_REQUEST_URL: "https://provider.example.invalid/api/v1/decisions",
      SENKU_PROVIDER_AUTHORIZATION: "TestCredential test-provider-credential",
    };
    expect(resolveProviderConfig(base)).toMatchObject({ ok: true, model: DEFAULT_JEV_MODEL });
    expect(resolveProviderConfig({ ...base, JEV_MODEL: DEFAULT_JEV_MODEL })).toMatchObject({ ok: true, model: DEFAULT_JEV_MODEL });
    expect(resolveProviderConfig({ ...base, JEV_MODEL: "typesafe/jev-1.14-20261014" }))
      .toMatchObject({ ok: true, model: "typesafe/jev-1.14-20261014" });
    for (const JEV_MODEL of ["typesafe/jev-latest", "typesafe/jev-1.13", "typesafe/jev-1.14-unknown", "~typesafe/jev-1.14", " ~typesafe/jev-latest"]) {
      expect(resolveProviderConfig({ ...base, JEV_MODEL })).toEqual({ ok: false });
    }
  });

  it("reconstructs a missing score legend from the declared scale", async () => {
    const body = providerBody();
    delete (body.answers.completion_score as Record<string, unknown>).legend;
    const result = await requestOpenRouterDecision(request, config, async () => jsonResponse(body));
    expect(result.answers.completion_score).toMatchObject({
      legend: { "0": "not complete", "1": "partially complete", "2": "complete" },
    });
  });

  it("rejects non-2xx responses with safe status diagnostics and without returning the upstream body", async () => {
    const failures = [[400, false], [401, false], [402, false], [408, true], [425, true], [429, true], [500, true], [503, true], [504, true]] as const;
    const simulator = createOpenRouterSimulator(failures.map(([status]) => ({
      kind: "response" as const,
      status,
      body: "secret upstream diagnostic",
    })));
    for (const [status, retryable] of failures) {
      await expectProviderError(
        requestOpenRouterDecision(request, config, simulator.fetch),
        status === 429 ? "PROVIDER_RATE_LIMITED" : "PROVIDER_UNAVAILABLE",
        retryable,
        "provider_http_error",
        status,
      );
    }
    expect(simulator.callCount).toBe(failures.length);
    expect(simulator.pendingScenarioCount).toBe(0);
  });

  it("retries one short provider 429 inside the request deadline and reports attempts", async () => {
    const simulator = createOpenRouterSimulator([
      { kind: "response", status: 429, headers: { "retry-after": "0" }, body: "busy" },
      { kind: "response", body: JSON.stringify(providerBody()) },
    ]);
    const result = await requestOpenRouterDecision(request, { ...config, timeoutMs: 2_000 }, simulator.fetch);
    expect(result.attemptCount).toBe(2);
    expect(simulator.callCount).toBe(2);
  });

  it("classifies network failures and timeouts as retryable with safe diagnostics and without retrying", async () => {
    await expectProviderError(
      requestOpenRouterDecision(request, config, async () => { throw new Error("private network detail"); }),
      "PROVIDER_UNAVAILABLE",
      true,
      "provider_fetch_failed",
    );

    const quickTimeoutConfig = { ...config, timeoutMs: 10 };
    const hangingFetcher: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    await expectProviderError(
      requestOpenRouterDecision(request, quickTimeoutConfig, hangingFetcher),
      "PROVIDER_TIMEOUT",
      true,
    );
  });

  it("classifies a response body stall as a provider timeout", async () => {
    const quickTimeoutConfig = { ...config, timeoutMs: 20 };
    const simulator = createOpenRouterSimulator([{
      kind: "response",
      body: JSON.stringify(providerBody()),
      chunkDelayMs: 100,
    }]);

    await expectProviderError(
      requestOpenRouterDecision(request, quickTimeoutConfig, simulator.fetch),
      "PROVIDER_TIMEOUT",
      true,
    );
    expect(simulator.callCount).toBe(1);
  });

  it("classifies a delayed response header as a provider timeout", async () => {
    const quickTimeoutConfig = { ...config, timeoutMs: 20 };
    const simulator = createOpenRouterSimulator([{
      kind: "response",
      headersDelayMs: 100,
      body: JSON.stringify(providerBody()),
    }]);

    await expectProviderError(
      requestOpenRouterDecision(request, quickTimeoutConfig, simulator.fetch),
      "PROVIDER_TIMEOUT",
      true,
    );
    expect(simulator.callCount).toBe(1);
  });

  it("classifies unexpected response-processing failures separately from provider failures", async () => {
    const responseWithBrokenHeaders = {
      ok: true,
      status: 200,
      headers: { get: () => { throw new Error("private response-processing detail"); } },
    } as unknown as Response;

    await expectProviderError(
      requestOpenRouterDecision(request, config, async () => responseWithBrokenHeaders),
      "PROVIDER_UNAVAILABLE",
      true,
      "response_processing_failed",
      200,
    );
  });

  it("maps content-type, invalid JSON, and oversized provider bodies to safe errors", async () => {
    await expectProviderError(requestOpenRouterDecision(request, config, async () => new Response("")), "INVALID_PROVIDER_RESPONSE", false, "response_content_type_unsupported");
    await expectProviderError(requestOpenRouterDecision(request, config, async () => new Response("{", {
      headers: { "content-type": "application/json" },
    })), "INVALID_PROVIDER_RESPONSE", false, "response_body_invalid_json");
    const invalidUtf8 = createOpenRouterSimulator([{
      kind: "response",
      bodyChunks: [new Uint8Array([0xc3, 0x28])],
    }]);
    await expectProviderError(
      requestOpenRouterDecision(request, config, invalidUtf8.fetch),
      "INVALID_PROVIDER_RESPONSE",
      false,
      "response_body_invalid_json",
    );

    const largeResponse = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(LIMITS.providerResponseBytes + 1));
        controller.close();
      },
    }));
    await expectProviderError(requestOpenRouterDecision(request, config, async () => largeResponse), "INVALID_PROVIDER_RESPONSE", false, "response_body_too_large");
  });

  it("retains the HTTP status when an otherwise successful provider response is invalid", async () => {
    await expectProviderError(
      requestOpenRouterDecision(request, config, async () => jsonResponse(providerBody({ model: null }))),
      "INVALID_PROVIDER_RESPONSE",
      false,
      "response_model_invalid",
      200,
    );
  });

  it("maps answer-set mismatch, wrong types, and nested fields to safe errors", async () => {
    const missing = providerBody();
    delete (missing.answers as Record<string, unknown>).safe_to_retry;
    await expectProviderError(requestOpenRouterDecision(request, config, async () => jsonResponse(missing)), "INVALID_PROVIDER_RESPONSE", false, "response_answer_set_mismatch");

    const wrongType = providerBody();
    (wrongType.answers as Record<string, Record<string, unknown>>).safe_to_retry.type = "choice";
    await expectProviderError(requestOpenRouterDecision(request, config, async () => jsonResponse(wrongType)), "INVALID_PROVIDER_RESPONSE", false);

    const extraField = providerBody();
    (extraField.answers.safe_to_retry as Record<string, unknown>).debug = "not allowed";
    await expectProviderError(requestOpenRouterDecision(request, config, async () => jsonResponse(extraField)), "INVALID_PROVIDER_RESPONSE", false);
  });

  it("rejects invalid NouL probabilities and choice selections/distributions", async () => {
    const badNoul = providerBody();
    (badNoul.answers.safe_to_retry as Record<string, unknown>).noul = 1.1;
    await expectProviderError(requestOpenRouterDecision(request, config, async () => jsonResponse(badNoul)), "INVALID_PROVIDER_RESPONSE", false);

    const badLabel = providerBody();
    (badLabel.answers.failure_cause as Record<string, unknown>).choice = "execute";
    await expectProviderError(requestOpenRouterDecision(request, config, async () => jsonResponse(badLabel)), "INVALID_PROVIDER_RESPONSE", false);

    const badDistribution = providerBody();
    (badDistribution.answers.failure_cause as Record<string, unknown>).probabilities = {
      transient: 0.8,
      code_defect: 0.1,
      unknown: 0.1,
      extra: 0,
    };
    await expectProviderError(requestOpenRouterDecision(request, config, async () => jsonResponse(badDistribution)), "INVALID_PROVIDER_RESPONSE", false);

    const badSum = providerBody();
    (badSum.answers.failure_cause as Record<string, unknown>).probabilities = {
      transient: 0.8,
      code_defect: 0.1,
      unknown: 0.05,
    };
    await expectProviderError(requestOpenRouterDecision(request, config, async () => jsonResponse(badSum)), "INVALID_PROVIDER_RESPONSE", false);
  });

  it("rejects score values, probability keys, or legends outside the declared scale", async () => {
    const badScore = providerBody();
    (badScore.answers.completion_score as Record<string, unknown>).score = 3;
    await expectProviderError(requestOpenRouterDecision(request, config, async () => jsonResponse(badScore)), "INVALID_PROVIDER_RESPONSE", false);

    const badKeys = providerBody();
    (badKeys.answers.completion_score as Record<string, unknown>).probabilities = { "0": 0.5, "2": 0.5 };
    await expectProviderError(requestOpenRouterDecision(request, config, async () => jsonResponse(badKeys)), "INVALID_PROVIDER_RESPONSE", false);

    const badLegend = providerBody();
    (badLegend.answers.completion_score as Record<string, unknown>).legend = {
      "0": "not complete",
      "1": "wrong legend",
      "2": "complete",
    };
    await expectProviderError(requestOpenRouterDecision(request, config, async () => jsonResponse(badLegend)), "INVALID_PROVIDER_RESPONSE", false);
  });
});
