import { expect, it, vi } from "vitest";
import { createWorker } from "../src/index";
import { LIMITS, type DecisionRequest } from "../src/contracts/decisions";
import { makeTestEnvironment } from "./helpers/environment";
import { createOpenRouterSimulator } from "./helpers/openrouter-simulator";
import { providerResponse } from "./helpers/provider-response";
import { profileEvaluationResponseSchema } from "../src/api/profile-contracts";
import { profileRegistry } from "../src/decisions/profile-registry";
import type { JsonSchema } from "../src/contracts/profiles";

const env = makeTestEnvironment("profile-route");
const KASEKI_TOKEN = env.SENKU_KASEKI_API_TOKEN!;
const SOYUZ_TOKEN = env.SENKU_SOYUZ_API_TOKEN!;

it("publishes an additive evaluation envelope and a positive attempt count", () => {
  const rawSchema = profileEvaluationResponseSchema(profileRegistry.getProfile("task_admission_v1"));
  expect(typeof rawSchema).toBe("object");
  const schema = rawSchema as Exclude<JsonSchema, boolean>;
  expect(schema.additionalProperties).toBe(true);
  expect(schema.properties?.attemptCount).toMatchObject({ type: "integer", minimum: 1 });
});

function request(path: string, options: {
  method?: string;
  token?: string;
  body?: unknown;
  contentType?: string;
  clientIdentityHeader?: string;
  correlationId?: string;
  deadlineAtMs?: number;
} = {}): Request {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.contentType !== undefined) headers.set("content-type", options.contentType);
  if (options.clientIdentityHeader) headers.set("x-senku-client", options.clientIdentityHeader);
  if (options.correlationId) headers.set("x-correlation-id", options.correlationId);
  if (options.deadlineAtMs !== undefined) headers.set("x-senku-deadline-ms", String(options.deadlineAtMs));
  return new Request(`https://senku.test${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined || options.method === "GET" ? undefined : JSON.stringify(options.body),
  });
}

it("applies admission controls before evaluation and reports bounded rate limits", async () => {
  const fetchImpl = vi.fn(async () => providerResponse({} as DecisionRequest));
  const response = await createWorker({ fetchImpl, logger: () => undefined }).fetch(request(
    "/v1/profiles/task_admission_v1/evaluate",
    { method: "POST", token: KASEKI_TOKEN, body: { schemaVersion: "1", input: { repoUrl: "https://service.example.invalid/repo" } }, contentType: "application/json" },
  ), {
    ...env,
    SENKU_RATE_LIMIT_IP: { limit: async () => ({ success: true }) },
    SENKU_RATE_LIMIT_KASEKI: { limit: async () => ({ success: false }) },
  });
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("60");
  expect(await response.json()).toMatchObject({ error: { code: "RATE_LIMITED", retryable: true } });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("correlates caller logs and stops expired deadlines before provider inference", async () => {
  const fetchImpl = vi.fn(async () => providerResponse({} as DecisionRequest));
  const logs: Array<Record<string, unknown>> = [];
  const response = await createWorker({ fetchImpl, logger: (record) => logs.push(record as Record<string, unknown>) }).fetch(request(
    "/v1/profiles/task_admission_v1/evaluate",
    {
      method: "POST", token: KASEKI_TOKEN,
      body: { schemaVersion: "1", input: { repoUrl: "https://service.example.invalid/repo" } }, contentType: "application/json",
      correlationId: "kaseki-request-42", deadlineAtMs: Date.now() - 1,
    },
  ), env);
  expect(response.status).toBe(504);
  expect(await response.json()).toMatchObject({ error: { code: "PROVIDER_TIMEOUT", retryable: true } });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(logs.at(-1)).toMatchObject({ correlationId: "kaseki-request-42", errorCode: "PROVIDER_TIMEOUT", attemptCount: 0 });
});

it("rejects malformed caller correlation IDs before identity or provider work", async () => {
  const fetchImpl = vi.fn(async () => providerResponse({} as DecisionRequest));
  const response = await createWorker({ fetchImpl, logger: () => undefined }).fetch(new Request(
    "https://service.example.invalid/v1/profiles/task_admission_v1/evaluate",
    { method: "POST", headers: { "x-correlation-id": "x".repeat(129) }, body: "{}" },
  ), env);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
  expect(fetchImpl).not.toHaveBeenCalled();
});

const scenarios = [
  { id: "run_operations_triage_v1", token: SOYUZ_TOKEN, input: { run: {
    status: "failed", stage: "validation", operationalHealth: "suspect_stalled", failureClass: "provider_failure",
    createdAt: "2026-11-08T12:00:00.000Z", queuedAt: "2026-11-08T12:00:01.000Z", startedAt: "2026-11-08T12:00:02.000Z",
    completedAt: "2026-11-08T12:00:03.000Z", lastHeartbeatAt: "2026-11-08T12:00:02.500Z",
  } } },
  { id: "kaseki_output_review_v1", token: SOYUZ_TOKEN, input: { canonicalRun: { status: "completed", failureClass: null, exitCode: 0, changedFileCount: 3 }, summary: "Implemented and validated." } },
  { id: "kaseki_output_review_v2", token: SOYUZ_TOKEN, input: { canonicalRun: { status: "completed", failureClass: null, exitCode: 0, changedFileCount: 3 }, summary: "Implemented and validated." } },
  { id: "run_retry_review_v1", token: SOYUZ_TOKEN, input: { retryComparison: {
    source: { status: "failed", failureClass: "validation_failure", exitCode: 1, changedFileCount: 2, summary: "The original checks failed." },
    retry: { status: "completed", failureClass: null, exitCode: 0, changedFileCount: 3, summary: "The retry passed the checks." },
  } } },
  { id: "task_admission_v1", token: KASEKI_TOKEN, input: { repoUrl: "https://code.example.invalid/org/repository", taskPrompt: "Add the authenticated profile REST API." } },
  { id: "kaseki_goal_check_v1", token: KASEKI_TOKEN, input: { state: { diff: "updated src/worker.ts" }, criteria: [{ id: "criterion_1", criterion: "The worker handles cancellation." }] } },
  { id: "kaseki_run_evaluation_v1", token: KASEKI_TOKEN, input: { state: { validation: "npm test passed" }, includeFailureDiagnosis: false } },
  { id: "kaseki_context_routing_v1", token: KASEKI_TOKEN, input: { mode: "tool_output", evidence: { phase: "coding", toolName: "bash", resultKind: "command_output", isError: false, characters: 1, bytes: 1, approximateTokens: 1, lineCount: 1, consecutiveDuplicateLineRatio: 0, hasReadRange: false } } },
  { id: "validation_recovery_v1", token: KASEKI_TOKEN, input: { command: "npm test", exitCode: 1, output: "Assertion failed." } },
] as const;

  it("evaluates each registered profile through the HTTP envelope with one provider attempt", async () => {
    for (const scenario of scenarios) {
      const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        providerResponse(JSON.parse(String(init?.body)) as DecisionRequest, {
          noul: 0.91,
          score: 1,
          scoreProbabilityIndex: 1,
          usage: { input_tokens: 120 },
        }));
      const response = await createWorker({ fetchImpl, logger: () => undefined }).fetch(
        request(`/v1/profiles/${scenario.id}/evaluate`, {
          method: "POST", token: scenario.token, body: { schemaVersion: "1", input: scenario.input }, contentType: "application/json",
        }),
        env,
      );
      const body = await response.json() as Record<string, unknown>;
      expect(response.status).toBe(200);
      expect(body).toMatchObject({
        schemaVersion: "1", status: "completed", profileId: scenario.id,
        profileVersion: scenario.id === "kaseki_output_review_v2" ? "2" : "1",
        provider: "jev", model: "typesafe/jev-1.14-20261014", attemptCount: 1,
        usage: { input_tokens: 120 },
      });
      expect(body.requestId).toMatch(/^dec-/);
      expect(body.durationMs).toEqual(expect.any(Number));
      expect(body.answers).toEqual(body.result);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it("invokes the provider fetch without binding it to the request context", async () => {
    let receiver: unknown = "not called";
    const fetchImpl: typeof fetch = async function (this: unknown, _input, init) {
      receiver = this;
      return providerResponse(JSON.parse(String(init?.body)) as DecisionRequest);
    };
    const response = await createWorker({ fetchImpl, logger: () => undefined }).fetch(
      request("/v1/profiles/run_operations_triage_v1/evaluate", {
        method: "POST", token: SOYUZ_TOKEN,
        body: { schemaVersion: "1", input: scenarios[0].input }, contentType: "application/json",
      }), env,
    );
    expect(response.status).toBe(200);
    expect(receiver).toBeUndefined();
  });

  it("authenticates discovery and hides profiles outside the caller's permissions", async () => {
    const worker = createWorker({ fetchImpl: vi.fn(async () => providerResponse({} as DecisionRequest)), logger: () => undefined });
    const unauthenticated = await worker.fetch(request("/v1/profiles"), env);
    expect(unauthenticated.status).toBe(401);

    const kaseki = await worker.fetch(request("/v1/profiles", { token: KASEKI_TOKEN }), env);
    const kasekiBody = await kaseki.json() as { profiles: Array<{ id: string }> };
    expect(kaseki.status).toBe(200);
    expect(kaseki.headers.get("cache-control")).toBe("no-store");
    expect(kasekiBody.profiles.map((profile) => profile.id)).toEqual([
      "task_admission_v1", "kaseki_goal_check_v1", "kaseki_run_evaluation_v1", "kaseki_context_routing_v1", "validation_recovery_v1",
    ]);

    const soyuz = await worker.fetch(request("/v1/profiles", { token: SOYUZ_TOKEN }), env);
    const soyuzBody = await soyuz.json() as { profiles: Array<{ id: string }> };
    expect(soyuzBody.profiles.map((profile) => profile.id)).toEqual([
      "run_operations_triage_v1", "kaseki_output_review_v1", "kaseki_output_review_v2", "run_retry_review_v1",
    ]);
    expect(JSON.stringify(soyuzBody)).not.toContain("instructions");
    expect(JSON.stringify(soyuzBody)).not.toContain("allowedClients");
  });

  it("returns a public profile contract and consistently forbids another client's profile", async () => {
    const worker = createWorker({ logger: () => undefined });
    const allowed = await worker.fetch(request("/v1/profiles/run_operations_triage_v1", { token: SOYUZ_TOKEN }), env);
    const contract = await allowed.json() as Record<string, unknown>;
    expect(allowed.status).toBe(200);
    expect(contract).toMatchObject({
      schemaVersion: "1", id: "run_operations_triage_v1", version: "1", owner: "soyuz",
      operations: ["evaluate"], evaluationEndpoint: "/v1/profiles/{profileId}/evaluate",
    });
    expect(contract.inputSchema).toBeDefined();
    expect(contract.outputSchema).toBeDefined();
    expect(contract.limits).toMatchObject({ requestBytes: 128 * 1024, maxEvidenceBytes: 12 * 1024 });
    expect(contract).not.toHaveProperty("questions");

    const forbidden = await worker.fetch(request("/v1/profiles/task_admission_v1", { token: SOYUZ_TOKEN }), env);
    expect(forbidden.status).toBe(403);
    expect(JSON.stringify(await forbidden.json())).not.toContain("task_admission_v1");
  });

  // Contract: docs/CONTRACT.md#retired-generic-decisions-endpoint and #machine-identity-and-permission-matrix.
  it("retires the generic decision route for both identities and ignores caller-supplied identity", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => providerResponse(JSON.parse(String(init?.body)) as DecisionRequest));
    const worker = createWorker({ fetchImpl, logger: () => undefined });
    const genericBody = { schemaVersion: "1", state: { facts: ["bounded"] }, questions: {
      q: { type: "noul", instructions: "Is this likely?" },
    } };
    for (const token of [KASEKI_TOKEN, SOYUZ_TOKEN]) {
      const generic = await worker.fetch(request("/v1/decisions", {
        method: "POST", token, body: genericBody, contentType: "application/json",
      }), env);
      expect(generic.status).toBe(404);
    }

    const forgedIdentity = await worker.fetch(request("/v1/profiles/run_operations_triage_v1/evaluate", {
      method: "POST", token: KASEKI_TOKEN, clientIdentityHeader: "soyuz",
      body: { schemaVersion: "1", clientId: "soyuz", input: scenarios[0].input }, contentType: "application/json",
    }), env);
    expect(forgedIdentity.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects malformed profile ids, unsupported envelopes, and invalid evidence without inference", async () => {
    const fetchImpl = vi.fn(async () => providerResponse({} as DecisionRequest));
    const worker = createWorker({ fetchImpl, logger: () => undefined });
    const cases = [
      { path: "/v1/profiles/unknown_profile/evaluate", body: { schemaVersion: "1", input: {} }, status: 403, code: "FORBIDDEN" },
      { path: "/v1/profiles/Run-Operations/evaluate", body: { schemaVersion: "1", input: {} }, status: 400, code: "INVALID_REQUEST" },
      { path: "/v1/profiles/task_admission_v1/evaluate", body: { schemaVersion: "2", input: {} }, status: 400, code: "UNSUPPORTED_SCHEMA_VERSION" },
      { path: "/v1/profiles/task_admission_v1/evaluate", body: { schemaVersion: "1", input: { repoUrl: "file:///tmp/repo" } }, status: 400, code: "INVALID_REQUEST" },
    ];
    for (const item of cases) {
      const response = await worker.fetch(request(item.path, {
        method: "POST", token: item.path.includes("task_admission") ? KASEKI_TOKEN : SOYUZ_TOKEN,
        body: item.body, contentType: "application/json",
      }), env);
      expect(response.status).toBe(item.status);
      expect((await response.json() as { error: { code: string } }).error.code).toBe(item.code);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps projected profile evidence over its profile cap to 413 before provider invocation", async () => {
    const fetchImpl = vi.fn(async () => providerResponse({} as DecisionRequest));
    const oversizedInput = {
      repoUrl: "https://code.example.invalid/org/repository",
      taskPrompt: "t".repeat(16_000),
      validationCommands: Array.from({ length: 32 }, () => "c".repeat(512)),
      changedFilesAllowlist: Array.from({ length: 64 }, () => "f".repeat(512)),
    };
    const response = await createWorker({ fetchImpl, logger: () => undefined }).fetch(request("/v1/profiles/task_admission_v1/evaluate", {
      method: "POST", token: KASEKI_TOKEN,
      body: { schemaVersion: "1", input: oversizedInput }, contentType: "application/json",
    }), env);

    expect(response.status).toBe(413);
    expect((await response.json() as { error: { code: string } }).error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("rejects requests over the streamed body limit before parsing or provider inference", async () => {
    const fetchImpl = vi.fn(async () => providerResponse({} as DecisionRequest));
    const worker = createWorker({ fetchImpl, logger: () => undefined });
    const response = await worker.fetch(new Request("https://senku.test/v1/profiles/task_admission_v1/evaluate", {
      method: "POST",
      headers: {
        authorization: `Bearer ${KASEKI_TOKEN}`,
        "content-type": "application/json",
        "content-length": "1",
      },
      body: "x".repeat(LIMITS.requestBytes + 1),
    }), env);

    expect(response.status).toBe(413);
    expect((await response.json() as { error: { code: string } }).error.code).toBe("PAYLOAD_TOO_LARGE");

    const declaredOversize = await worker.fetch(new Request("https://senku.test/v1/profiles/task_admission_v1/evaluate", {
      method: "POST",
      headers: {
        authorization: `Bearer ${KASEKI_TOKEN}`,
        "content-type": "application/json",
        "content-length": String(LIMITS.requestBytes + 1),
      },
      body: "{}",
    }), env);
    expect(declaredOversize.status).toBe(413);
    expect((await declaredOversize.json() as { error: { code: string } }).error.code).toBe("PAYLOAD_TOO_LARGE");

    const failedStream = new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new Error("synthetic stream failure")); },
    });
    const streamFailure = await worker.fetch(new Request("https://senku.test/v1/profiles/task_admission_v1/evaluate", {
      method: "POST",
      headers: {
        authorization: `Bearer ${KASEKI_TOKEN}`,
        "content-type": "application/json",
      },
      body: failedStream,
    }), env);
    expect(streamFailure.status).toBe(400);
    expect((await streamFailure.json() as { error: { code: string } }).error.code).toBe("INVALID_REQUEST");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps provider failures and invalid results to safe errors without returning an assessment", async () => {
    const evidenceMarker = "private-evidence-marker";
    const failureLogs: Array<Record<string, unknown>> = [];
    const failure = await createWorker({
      fetchImpl: async () => new Response("upstream private response", { status: 503 }),
      logger: (record) => failureLogs.push(record as Record<string, unknown>),
    }).fetch(request("/v1/profiles/validation_recovery_v1/evaluate", {
      method: "POST", token: KASEKI_TOKEN,
      body: { schemaVersion: "1", input: { command: "npm test", exitCode: 1, output: evidenceMarker } }, contentType: "application/json",
    }), env);
    expect(failure.status).toBe(502);
    const failureBody = await failure.json() as { error: { code: string; retryable: boolean; requestId: string } };
    expect(failureBody.error).toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });
    expect(failureBody.error.requestId).toMatch(/^dec-/);
    expect(JSON.stringify(failureBody)).not.toContain(evidenceMarker);
    expect(JSON.stringify(failureBody)).not.toContain("upstream private response");
    expect(JSON.stringify(failureLogs)).not.toContain("upstream private response");
    expect(JSON.stringify(failureLogs)).not.toContain("test-openrouter-key");
    expect(failureBody).not.toHaveProperty("result");
    expect(failureLogs.at(-1)).toMatchObject({
      event: "profile.evaluation_failed",
      attemptCount: 1,
      providerDiagnosticCode: "provider_http_error",
      providerHttpStatus: 503,
      providerRetryable: true,
      providerDurationMs: expect.any(Number),
    });

    const invalidOutputLogs: Array<Record<string, unknown>> = [];
    const invalidOutputEvidence = "private-invalid-output-evidence-marker";
    const invalidOutput = await createWorker({
      fetchImpl: async (_input, init) => providerResponse(JSON.parse(String(init?.body)) as DecisionRequest, { invalid: true }),
      logger: (record) => invalidOutputLogs.push(record as Record<string, unknown>),
    }).fetch(request("/v1/profiles/validation_recovery_v1/evaluate", {
      method: "POST", token: KASEKI_TOKEN,
      body: { schemaVersion: "1", input: { command: "npm test", exitCode: 1, output: invalidOutputEvidence } }, contentType: "application/json",
    }), env);
    expect(invalidOutput.status).toBe(502);
    const invalidOutputBody = await invalidOutput.json() as { error: { code: string } };
    expect(invalidOutputBody.error.code).toBe("INVALID_PROVIDER_RESPONSE");
    expect(invalidOutputBody).not.toHaveProperty("result");
    expect(JSON.stringify(invalidOutputBody)).not.toContain(invalidOutputEvidence);
    expect(JSON.stringify(invalidOutputBody)).not.toContain("test-openrouter-key");
    expect(invalidOutputLogs.at(-1)).toMatchObject({
      event: "profile.evaluation_failed",
      errorCode: "INVALID_PROVIDER_RESPONSE",
      providerDiagnosticCode: "response_answer_set_mismatch",
    });
    expect(JSON.stringify(invalidOutputLogs)).not.toContain("upstream private response");
    expect(JSON.stringify(invalidOutputLogs)).not.toContain(invalidOutputEvidence);
    expect(JSON.stringify(invalidOutputLogs)).not.toContain("test-openrouter-key");
  });

  it("logs a bounded fetch failure class without exposing the low-level cause", async () => {
    const privateCause = "private socket detail";
    const failureLogs: Array<Record<string, unknown>> = [];
    const response = await createWorker({
      fetchImpl: async () => { throw new Error(privateCause, { cause: { code: "ECONNREFUSED" } }); },
      logger: (record) => failureLogs.push(record as Record<string, unknown>),
    }).fetch(request("/v1/profiles/validation_recovery_v1/evaluate", {
      method: "POST", token: KASEKI_TOKEN,
      body: { schemaVersion: "1", input: { command: "npm test", exitCode: 1, output: "safe" } }, contentType: "application/json",
    }), env);

    expect(response.status).toBe(502);
    expect(failureLogs.at(-1)).toMatchObject({
      event: "profile.evaluation_failed",
      providerDiagnosticCode: "provider_fetch_failed",
      providerFetchFailureClass: "connection",
      providerErrorType: "error",
      providerCauseDepth: 1,
      providerCauseCode: "recognized",
      providerRetryable: true,
    });
    expect(failureLogs.at(-1)?.providerHttpStatus).toBeUndefined();
    expect(JSON.stringify(failureLogs)).not.toContain(privateCause);
    expect(JSON.stringify(failureLogs)).not.toContain("ECONNREFUSED");
  });

  it("returns a safe timeout and bounded diagnostics when the response body stalls", async () => {
    const timeoutLogs: Array<Record<string, unknown>> = [];
    const simulator = createOpenRouterSimulator([{
      kind: "response",
      bodyChunks: ["{"],
      chunkDelayMs: 2_000,
    }]);
    const response = await createWorker({
      fetchImpl: simulator.fetch,
      logger: (record) => timeoutLogs.push(record as Record<string, unknown>),
    }).fetch(request("/v1/profiles/validation_recovery_v1/evaluate", {
      method: "POST", token: KASEKI_TOKEN,
      body: { schemaVersion: "1", input: { command: "npm test", exitCode: 1, output: "safe" } }, contentType: "application/json",
    }), { ...env, SENKU_PROVIDER_TIMEOUT_MS: "1000" });

    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ error: { code: "PROVIDER_TIMEOUT", retryable: true } });
    expect(simulator.callCount).toBe(1);
    expect(timeoutLogs.at(-1)).toMatchObject({
      event: "profile.evaluation_failed",
      errorCode: "PROVIDER_TIMEOUT",
      providerHttpStatus: 200,
      providerFetchFailureClass: "timeout",
      providerRetryable: true,
      attemptCount: 1,
      providerDurationMs: expect.any(Number),
    });
    expect(JSON.stringify(timeoutLogs)).not.toContain("simulated_response_stream_reset");
    expect(JSON.stringify(timeoutLogs)).not.toContain("test-openrouter-key");
  });

  it("forwards only a valid bounded Retry-After hint for retryable provider failures", async () => {
    const makeInput = () => request("/v1/profiles/validation_recovery_v1/evaluate", {
      method: "POST", token: KASEKI_TOKEN,
      body: { schemaVersion: "1", input: { command: "npm test", exitCode: 1, output: "safe" } }, contentType: "application/json",
    });
    const retryAfterLogs: Array<Record<string, unknown>> = [];
    const rateLimited = await createWorker({
      fetchImpl: createOpenRouterSimulator([{
        kind: "response", status: 429, headers: { "retry-after": "7" }, body: "private upstream detail",
      }]).fetch,
      logger: (record) => retryAfterLogs.push(record as Record<string, unknown>),
    }).fetch(makeInput(), env);
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get("retry-after")).toBe("7");
    expect(await rateLimited.json()).toMatchObject({ error: { code: "PROVIDER_RATE_LIMITED", retryable: true } });
    expect(retryAfterLogs.at(-1)).toMatchObject({ providerRetryAfterSeconds: 7, providerHttpStatus: 429 });

    const dateHint = new Date(Date.now() + 5_000).toUTCString();
    const dateRateLimit = await createWorker({
      fetchImpl: createOpenRouterSimulator([{
        kind: "response", status: 429, headers: { "retry-after": dateHint }, body: "private upstream detail",
      }]).fetch,
      logger: () => undefined,
    }).fetch(makeInput(), env);
    const dateDelay = Number(dateRateLimit.headers.get("retry-after"));
    expect(dateRateLimit.status).toBe(429);
    expect(Number.isInteger(dateDelay) && dateDelay >= 0 && dateDelay <= 5).toBe(true);

    const permanentFailure = await createWorker({
      fetchImpl: createOpenRouterSimulator([{
        kind: "response", status: 402, headers: { "retry-after": "7" }, body: "private upstream detail",
      }]).fetch,
      logger: () => undefined,
    }).fetch(makeInput(), env);
    expect(permanentFailure.status).toBe(502);
    expect(permanentFailure.headers.has("retry-after")).toBe(false);

    const malformedHint = await createWorker({
      fetchImpl: createOpenRouterSimulator([{
        kind: "response", status: 503, headers: { "retry-after": "-7" }, body: "private upstream detail",
      }]).fetch,
      logger: () => undefined,
    }).fetch(makeInput(), env);
    expect(malformedHint.status).toBe(502);
    expect(malformedHint.headers.has("retry-after")).toBe(false);

    const excessiveHint = await createWorker({
      fetchImpl: createOpenRouterSimulator([{
        kind: "response", status: 503, headers: { "retry-after": "86401" }, body: "private upstream detail",
      }]).fetch,
      logger: () => undefined,
    }).fetch(makeInput(), env);
    expect(excessiveHint.status).toBe(502);
    expect(excessiveHint.headers.has("retry-after")).toBe(false);
  });

  it("keeps caller evidence out of provider-visible logs", async () => {
    const evidenceMarker = "synthetic-password-do-not-log";
    const logs: Array<Record<string, unknown>> = [];
    let providerBody = "";
    const worker = createWorker({
      fetchImpl: async (_input, init) => {
        providerBody = String(init?.body);
        return providerResponse(JSON.parse(providerBody) as DecisionRequest);
      },
      logger: (record) => logs.push(record as Record<string, unknown>),
    });
    const response = await worker.fetch(request("/v1/profiles/validation_recovery_v1/evaluate", {
      method: "POST", token: KASEKI_TOKEN,
      body: { schemaVersion: "1", input: { command: "npm test", exitCode: 1, output: `password=${evidenceMarker}` } },
      contentType: "application/json",
    }), env);

    expect(response.status).toBe(200);
    expect(providerBody).not.toContain(evidenceMarker);
    expect(providerBody).toContain("[REDACTED_SECRET]");
    expect(JSON.stringify(logs)).not.toContain(evidenceMarker);
    expect(JSON.stringify(logs)).not.toContain("password=");
    expect(logs.at(-1)).toMatchObject({ event: "profile.evaluation_completed", attemptCount: 1 });

    const pathMarker = "synthetic_bearer_token_0123456789abcdef";
    const unknownProfile = await worker.fetch(request(`/v1/profiles/${pathMarker}`, { token: KASEKI_TOKEN }), env);
    expect(unknownProfile.status).toBe(403);
    expect(JSON.stringify(logs)).not.toContain(pathMarker);
    expect(logs.at(-1)).toMatchObject({ path: "/v1/profiles/{profileId}", errorCode: "FORBIDDEN" });
  });

  it("fails closed for duplicate or missing machine credentials", async () => {
    const worker = createWorker({ logger: () => undefined });
    const duplicate = await worker.fetch(request("/v1/profiles", { token: KASEKI_TOKEN }), {
      ...env, SENKU_SOYUZ_API_TOKEN: KASEKI_TOKEN,
    });
    expect(duplicate.status).toBe(503);
    const missing = await worker.fetch(request("/v1/profiles", { token: SOYUZ_TOKEN }), {
      ...env, SENKU_KASEKI_API_TOKEN: undefined,
    });
    expect(missing.status).toBe(503);
  });
