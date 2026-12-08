import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createTestHarness } from "wrangler";
import type { DecisionRequest } from "../src/contracts/decisions.ts";
import { providerResponse } from "../test/helpers/provider-response.ts";
import { createOpenRouterSimulator, type OpenRouterScenario } from "../test/helpers/openrouter-simulator.ts";
import { isSoyuzRpcCall } from "../test/soyuz-rpc-fixture/request.ts";
import soyuzSimulatorWorker from "../test/soyuz-simulator/worker.ts";

const SOYUZ_USER_TOKEN = "soyuz-simulator-user-token-0000000000000000";
const SOYUZ_MACHINE_TOKEN = "soyuz-simulator-machine-token-0000000000000000";
const KASEKI_MACHINE_TOKEN = "kaseki-simulator-machine-token-0000000000000000";
const OPENROUTER_API_KEY = "synthetic-openrouter-api-key";
const TASK_MARKER = "SYNTHETIC_SOYUZ_TASK_PROMPT_MUST_STAY_IN_SOYUZ";
const SOURCE_RUN_ID = "11111111-1111-4111-8111-111111111111";
const RETRY_RUN_ID = "22222222-2222-4222-8222-222222222222";
const INVALID_EXIT_CODE_RUN_ID = "44444444-4444-4444-8444-444444444444";

interface SimulatedProviderRequest {
  model: string;
  state: unknown;
  questions?: DecisionRequest["questions"];
}

const scenarios = [
  { profileId: "run_operations_triage_v1", runId: SOURCE_RUN_ID, answers: ["needs_followup", "likely_area", "severity"] },
  { profileId: "kaseki_output_review_v1", runId: RETRY_RUN_ID, answers: ["summary_specificity", "outcome_alignment", "evidence_strength"] },
  { profileId: "kaseki_output_review_v2", runId: RETRY_RUN_ID, answers: ["summary_specificity", "outcome_alignment", "evidence_strength", "recorded_outcome"] },
  { profileId: "kaseki_output_review_v2", runId: INVALID_EXIT_CODE_RUN_ID, answers: ["summary_specificity", "outcome_alignment", "evidence_strength", "recorded_outcome"] },
  { profileId: "run_retry_review_v1", runId: RETRY_RUN_ID, answers: ["recovery", "evidence_strength", "needs_followup"] },
] as const;

const harness = createTestHarness({
  root: process.cwd(),
  workers: [
    {
      configPath: "./test/soyuz-simulator/wrangler.jsonc",
      bindingOverrides: { SENKU: "senku" },
      secrets: {
        SOYUZ_SIMULATOR_USER_TOKEN: SOYUZ_USER_TOKEN,
        SENKU_SOYUZ_API_TOKEN: SOYUZ_MACHINE_TOKEN,
      },
    },
    {
      configPath: "./wrangler.jsonc",
      secrets: {
        OPENROUTER_API_KEY,
        SENKU_SOYUZ_API_TOKEN: SOYUZ_MACHINE_TOKEN,
        SENKU_KASEKI_API_TOKEN: KASEKI_MACHINE_TOKEN,
      },
    },
    {
      configPath: "./test/soyuz-rpc-fixture/wrangler.jsonc",
      secrets: {
        OPENROUTER_API_KEY,
        SENKU_KASEKI_API_TOKEN: KASEKI_MACHINE_TOKEN,
      },
    },
  ],
});

const openRouter = createOpenRouterSimulator();
let originalFetch: typeof fetch;

function successfulProviderScenario(): OpenRouterScenario {
  return {
    kind: "response",
    body: async (requestBody) => {
      const response = providerResponse(requestBody as DecisionRequest, { usage: { input_tokens: 10, output_tokens: 5 } });
      return response.text();
    },
  };
}

before(async () => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = openRouter.fetch;
  await harness.listen();
});

after(async () => {
  await harness.close();
  globalThis.fetch = originalFetch;
});

function dashboardRequest(profileId: string, runId: string, userToken = SOYUZ_USER_TOKEN): { url: string; init: RequestInit } {
  return {
    url: "https://soyuz.test/dashboard/api/analysis/decisions",
    init: {
      method: "POST",
      headers: {
        authorization: `Bearer ${userToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ profileId, runId }),
    },
  };
}

test("simulates Soyuz dashboard decisions over a real Senku Worker Service Binding", async () => {
  openRouter.reset(...scenarios.map(() => successfulProviderScenario()));
  const soyuz = harness.getWorker("soyuz-simulator");

  for (const [index, scenario] of scenarios.entries()) {
    const input = dashboardRequest(scenario.profileId, scenario.runId);
    const response = await soyuz.fetch(input.url, input.init);
    const body = await response.json() as { data?: { model?: string; answers?: Record<string, unknown> } };
    assert.equal(response.status, 200, `${scenario.profileId}: ${JSON.stringify(body)}`);
    assert.deepEqual(Object.keys(body.data ?? {}).sort(), ["answers", "model"]);
    assert.equal(body.data?.model, "typesafe/jev-1.14-20261014");
    assert.deepEqual(Object.keys(body.data?.answers ?? {}).sort(), [...scenario.answers].sort());

    const providerRequest = openRouter.requests[index]?.body as SimulatedProviderRequest | undefined;
    assert.ok(providerRequest, `expected a provider call for ${scenario.profileId}`);
    assert.equal(providerRequest.model, "~typesafe/jev-latest");
    assert.equal(JSON.stringify(providerRequest).includes(TASK_MARKER), false, "raw task prompts stay inside Soyuz");

    const state = JSON.parse(String(providerRequest.state)) as Record<string, unknown>;
    if (scenario.profileId === "run_operations_triage_v1") {
      // Assert Senku's provider-facing projection, which adds its own source marker to the Soyuz input.
      assert.deepEqual(Object.keys(state).sort(), ["run", "source"]);
      assert.equal((state.run as Record<string, unknown>).status, "failed");
      assert.deepEqual(Object.keys(state.run as Record<string, unknown>).sort(), [
        "completedAt", "createdAt", "failureClass", "lastHeartbeatAt", "operationalHealth",
        "queuedAt", "stage", "startedAt", "status",
      ]);
    } else if (scenario.profileId === "run_retry_review_v1") {
      assert.deepEqual(Object.keys(state).sort(), ["note", "retryComparison", "source"]);
      const comparison = state.retryComparison as Record<string, Record<string, unknown>>;
      assert.equal(comparison.source.status, "failed");
      assert.equal(comparison.retry.status, "completed");
      assert.deepEqual(Object.keys(comparison.source).sort(), [
        "changedFileCount", "exitCode", "failureClass", "status", "summary",
      ]);
    } else {
      assert.deepEqual(Object.keys(state).sort(), ["canonicalRun", "kasekiAgentOutput", "note", "source"]);
      assert.equal((state.canonicalRun as Record<string, unknown>).status, "completed");
      const expectedSummary = scenario.runId === INVALID_EXIT_CODE_RUN_ID
        ? "The exit code is malformed in this retained record."
        : "Synthetic Testacoda outcome: validation passed.";
      assert.equal((state.kasekiAgentOutput as Record<string, unknown>).summary, expectedSummary);
      if (scenario.runId === INVALID_EXIT_CODE_RUN_ID) {
        assert.equal((state.canonicalRun as Record<string, unknown>).exitCode, null);
      }
      if (scenario.profileId === "kaseki_output_review_v2") {
        assert.ok(providerRequest.questions?.recorded_outcome, "v2 adds the recorded outcome assessment");
      }
    }
  }

  assert.equal(openRouter.callCount, scenarios.length, "each profile evaluation makes exactly one provider attempt");
  assert.equal(openRouter.pendingScenarioCount, 0);
  const logs = harness.getLogs();
  assert.equal(JSON.stringify(logs).includes(SOYUZ_MACHINE_TOKEN), false, "machine credentials stay out of Worker logs");
  assert.equal(JSON.stringify(logs).includes(OPENROUTER_API_KEY), false, "provider credentials stay out of Worker logs");
  assert.equal(JSON.stringify(logs).includes(TASK_MARKER), false, "raw task prompts stay out of Worker logs");
});

test("evaluates the retry profile through the named Soyuz RPC role without a token", async () => {
  openRouter.reset(successfulProviderScenario());
  const soyuz = harness.getWorker("soyuz-simulator");
  const input = dashboardRequest("run_retry_review_v1", RETRY_RUN_ID);
  const response = await soyuz.fetch("https://soyuz.test/dashboard/api/analysis/decisions-rpc", {
    ...input.init,
    headers: { ...(input.init.headers as Record<string, string>), "x-senku-caller": "kaseki" },
  });
  const body = await response.json() as { data?: { model?: string; answers?: Record<string, unknown> } };

  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(Object.keys(body.data ?? {}).sort(), ["answers", "model"]);
  assert.equal(body.data?.answers && Object.keys(body.data.answers).length, 3);
  assert.equal(openRouter.callCount, 1, "the named entrypoint uses the existing mock provider fixture");
  const providerRequest = openRouter.requests[0]?.body as SimulatedProviderRequest | undefined;
  assert.ok(providerRequest);
  assert.equal(JSON.stringify(providerRequest).includes(TASK_MARKER), false);
  assert.equal(Object.hasOwn(body, "status"), false, "RPC output is advisory and cannot replace the Testacoda result");

  const senku = harness.getWorker("senku-soyuz-rpc-fixture");
  const publicHttp = await senku.fetch("https://senku.test/v1/profiles/run_retry_review_v1/evaluate", {
    method: "POST",
    headers: { "content-type": "application/json", "x-senku-caller": "soyuz" },
    body: JSON.stringify({ schemaVersion: "1", input: {} }),
  });
  assert.equal(publicHttp.status, 503, "public HTTP keeps strict legacy readiness and cannot use the tokenless role");
  assert.equal(openRouter.callCount, 1, "unauthenticated HTTP never reaches provider evaluation");
});

test("keeps public HTTP and the other machine identity outside the Soyuz role", async () => {
  openRouter.reset();
  const senku = harness.getWorker("senku");

  const kasekiProfiles = await senku.fetch("https://senku.test/v1/profiles", {
    headers: { authorization: `Bearer ${KASEKI_MACHINE_TOKEN}` },
  });
  const kasekiProfileList = await kasekiProfiles.json() as { profiles?: Array<{ id?: string }> };
  assert.equal(kasekiProfiles.status, 200);
  assert.ok(kasekiProfileList.profiles?.some(({ id }) => id === "task_admission_v1"));
  assert.equal(kasekiProfileList.profiles?.some(({ id }) => id === "run_retry_review_v1"), false);

  const crossIdentity = await senku.fetch("https://senku.test/v1/profiles/run_retry_review_v1", {
    headers: { authorization: `Bearer ${KASEKI_MACHINE_TOKEN}` },
  });
  assert.equal(crossIdentity.status, 403, "Kaseki cannot borrow the Soyuz profile allowlist");

  const spoofedHttp = await senku.fetch("https://senku.test/v1/profiles/run_retry_review_v1/evaluate", {
    method: "POST",
    headers: { "content-type": "application/json", "x-senku-caller": "soyuz" },
    body: JSON.stringify({ schemaVersion: "1", input: {} }),
  });
  assert.equal(spoofedHttp.status, 401, "a public caller header is not an authenticated identity");
  assert.equal(openRouter.callCount, 0, "neither public HTTP request reaches provider evaluation");
});

test("rejects unauthorized and disallowed RPC requests before inference", async () => {
  openRouter.reset();
  const soyuz = harness.getWorker("soyuz-simulator");
  const unauthorized = dashboardRequest("run_retry_review_v1", RETRY_RUN_ID, "wrong-user-token");
  const unauthorizedResponse = await soyuz.fetch("https://soyuz.test/dashboard/api/analysis/decisions-rpc", unauthorized.init);
  const disallowed = dashboardRequest("task_admission_v1", RETRY_RUN_ID);
  const disallowedResponse = await soyuz.fetch("https://soyuz.test/dashboard/api/analysis/decisions-rpc", disallowed.init);

  assert.equal(unauthorizedResponse.status, 401);
  assert.equal(disallowedResponse.status, 400);
  assert.equal(openRouter.callCount, 0);
});

test("rejects identity fields rather than treating a callerId or header as the RPC identity", () => {
  const request = {
    schemaVersion: "1",
    profileId: "run_retry_review_v1",
    input: {},
    correlationId: "dec-00000000-0000-4000-8000-000000000003",
    deadlineAtMs: Date.now() + 10_000,
  };
  assert.equal(isSoyuzRpcCall(request), true);
  assert.equal(isSoyuzRpcCall({ ...request, callerId: "soyuz" }), false);
  assert.equal(isSoyuzRpcCall({ ...request, headers: { "x-senku-caller": "soyuz" } }), false);
});

test("maps RPC provider timeout and invalid output to safe caller errors", async () => {
  const soyuz = harness.getWorker("soyuz-simulator");
  const input = dashboardRequest("run_retry_review_v1", RETRY_RUN_ID);
  openRouter.reset({
    kind: "response",
    headersDelayMs: 1_500,
    body: async (requestBody) => (await providerResponse(requestBody as DecisionRequest)).text(),
  });
  const timeout = await soyuz.fetch("https://soyuz.test/dashboard/api/analysis/decisions-rpc", input.init);
  const timeoutBody = await timeout.text();
  assert.equal(timeout.status, 504);
  assert.match(timeoutBody, /JEV_PROVIDER_TIMEOUT/);
  assert.equal(timeoutBody.includes("synthetic"), false);
  assert.equal(openRouter.callCount, 1);

  openRouter.reset({
    kind: "response",
    body: async (requestBody) => (await providerResponse(requestBody as DecisionRequest, { invalid: true })).text(),
  });
  const invalid = await soyuz.fetch("https://soyuz.test/dashboard/api/analysis/decisions-rpc", input.init);
  const invalidBody = await invalid.text();
  assert.equal(invalid.status, 502);
  assert.match(invalidBody, /JEV_RESPONSE_INVALID/);
  assert.equal(invalidBody.includes(TASK_MARKER), false);
  assert.equal(openRouter.callCount, 1);
});

test("does not fall back to authenticated HTTP when the named RPC binding is missing", async () => {
  openRouter.reset();
  let legacyCalls = 0;
  const response = await soyuzSimulatorWorker.fetch(
    new Request("https://soyuz.test/dashboard/api/analysis/decisions-rpc", {
      method: "POST",
      headers: {
        authorization: `Bearer ${SOYUZ_USER_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ profileId: "run_retry_review_v1", runId: RETRY_RUN_ID }),
    }),
    {
      SENKU: { fetch: async () => { legacyCalls += 1; throw new Error("legacy HTTP fallback must remain unused"); } },
      SENKU_RPC: undefined,
      SENKU_SOYUZ_API_TOKEN: SOYUZ_MACHINE_TOKEN,
      SOYUZ_SIMULATOR_USER_TOKEN: SOYUZ_USER_TOKEN,
    },
  );

  assert.equal(response.status, 503);
  assert.equal(legacyCalls, 0);
  assert.equal(openRouter.callCount, 0);
});

test("keeps a contradictory retry assessment advisory to the synthetic Testacoda outcome", async () => {
  openRouter.reset({
    kind: "response",
    body: async (requestBody) => (await providerResponse(requestBody as DecisionRequest, { choice: "not_recovered" })).text(),
  });
  const soyuz = harness.getWorker("soyuz-simulator");
  const input = dashboardRequest("run_retry_review_v1", RETRY_RUN_ID);
  const response = await soyuz.fetch(input.url, input.init);
  const body = await response.json() as {
    data?: { model?: string; answers?: Record<string, Record<string, unknown>> };
  };

  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(body).sort(), ["data"]);
  assert.deepEqual(Object.keys(body.data ?? {}).sort(), ["answers", "model"]);
  assert.equal(body.data?.answers?.recovery?.choice, "not_recovered");

  const providerRequest = openRouter.requests[0]?.body as SimulatedProviderRequest | undefined;
  assert.ok(providerRequest);
  const state = JSON.parse(String(providerRequest.state)) as Record<string, unknown>;
  const comparison = state.retryComparison as Record<string, Record<string, unknown>>;
  assert.equal(comparison.retry.status, "completed");
  assert.equal(comparison.retry.exitCode, 0);
  assert.equal(comparison.retry.summary, "Synthetic Testacoda outcome: validation passed.");
  assert.equal(JSON.stringify(providerRequest).includes(TASK_MARKER), false);
  assert.equal(/publication|authorize/i.test(JSON.stringify(body)), false);
  assert.equal(Object.hasOwn(body, "status"), false);

  openRouter.enqueue(successfulProviderScenario());
  const repeated = await soyuz.fetch(input.url, input.init);
  assert.equal(repeated.status, 200);
  const repeatedProviderRequest = openRouter.requests[1]?.body as SimulatedProviderRequest | undefined;
  assert.ok(repeatedProviderRequest);
  const repeatedState = JSON.parse(String(repeatedProviderRequest.state)) as Record<string, unknown>;
  assert.deepEqual(repeatedState.retryComparison, comparison, "an advisory answer leaves the deterministic Testacoda outcome unchanged");
  assert.equal(openRouter.callCount, 2);
  assert.equal(openRouter.pendingScenarioCount, 0);
});

test("rejects the literal undefined bearer value when the dashboard token is absent", async () => {
  openRouter.reset();
  const response = await soyuzSimulatorWorker.fetch(
    new Request("https://soyuz.test/dashboard/api/analysis/decisions", {
      method: "POST",
      headers: { authorization: "Bearer undefined", "content-type": "application/json" },
      body: JSON.stringify({ profileId: "run_operations_triage_v1", runId: SOURCE_RUN_ID }),
    }),
    {
      SENKU: { fetch: async () => { throw new Error("unauthorized request reached Senku"); } },
      SENKU_SOYUZ_API_TOKEN: SOYUZ_MACHINE_TOKEN,
    },
  );

  assert.equal(response.status, 401);
  assert.match(await response.text(), /UNAUTHENTICATED/);
});

test("keeps Soyuz dashboard and Senku provider failures bounded and private", async () => {
  openRouter.reset({
    kind: "response",
    status: 503,
    body: "synthetic private provider detail",
  });
  const soyuz = harness.getWorker("soyuz-simulator");
  const input = dashboardRequest("run_retry_review_v1", RETRY_RUN_ID);
  const response = await soyuz.fetch(input.url, input.init);
  const body = await response.text();

  assert.equal(response.status, 502);
  assert.match(body, /JEV_PROVIDER_UNAVAILABLE/);
  assert.equal(body.includes("synthetic private provider detail"), false);
  assert.equal(body.includes(SOYUZ_MACHINE_TOKEN), false);
  assert.equal(openRouter.callCount, 1, "a failed provider response still consumes one provider attempt");
  assert.equal(openRouter.pendingScenarioCount, 0);
  assert.equal(JSON.stringify(harness.getLogs()).includes("synthetic private provider detail"), false);

  openRouter.enqueue(successfulProviderScenario());
  const recovered = await soyuz.fetch(input.url, input.init);
  const recoveredBody = await recovered.json() as { data?: { answers?: Record<string, unknown> } };
  assert.equal(recovered.status, 200, "a new evaluation succeeds after the provider recovers");
  assert.ok(recoveredBody.data?.answers);
  assert.equal(openRouter.callCount, 2, "recovery is a caller initiated request, not a hidden provider retry");
  assert.equal(openRouter.pendingScenarioCount, 0);

  openRouter.enqueue({
    kind: "response",
    body: async (requestBody) => (await providerResponse(requestBody as DecisionRequest, { invalid: true })).text(),
  });
  const invalid = await soyuz.fetch(input.url, input.init);
  const invalidBody = await invalid.text();
  assert.equal(invalid.status, 502);
  assert.match(invalidBody, /JEV_RESPONSE_INVALID/);
  assert.equal(invalidBody.includes(SOYUZ_MACHINE_TOKEN), false);
  assert.equal(invalidBody.includes("Synthetic Testacoda outcome"), false);
  assert.equal(openRouter.callCount, 3, "invalid provider output consumes one bounded evaluation attempt");
  assert.equal(openRouter.pendingScenarioCount, 0);
});

test("rejects unauthorized and unsupported Soyuz dashboard requests before inference", async () => {
  openRouter.reset();
  const soyuz = harness.getWorker("soyuz-simulator");

  const unauthorizedRequest = dashboardRequest("run_operations_triage_v1", SOURCE_RUN_ID, "wrong-user-token");
  const unauthorized = await soyuz.fetch(unauthorizedRequest.url, unauthorizedRequest.init);
  assert.equal(unauthorized.status, 401);

  const unsupportedRequest = dashboardRequest("task_admission_v1", SOURCE_RUN_ID);
  const unsupportedProfile = await soyuz.fetch(unsupportedRequest.url, unsupportedRequest.init);
  assert.equal(unsupportedProfile.status, 400);

  const missingRunRequest = dashboardRequest("run_operations_triage_v1", "33333333-3333-4333-8333-333333333333");
  const missingRun = await soyuz.fetch(missingRunRequest.url, missingRunRequest.init);
  assert.equal(missingRun.status, 404);
  assert.equal(openRouter.callCount, 0);
});
