import { authenticateBearer, machineTokenReadiness, type AuthenticationResult } from "./auth/bearer";
import { canEvaluateProfile, type ClientIdentity, type ReadinessMode } from "./auth/permissions";
import { ApiError, errorResponse } from "./api/errors";
import { apiDocsRedirectResponse, apiDocsResponse } from "./api/docs";
import { serializeOpenApiDocument } from "./api/openapi";
import { getPublicProfileContract, listPublicProfiles } from "./api/profile-contracts";
import { profileApiError, profileProviderDiagnostics } from "./api/profile-errors";
import type { ProviderCauseCode, ProviderErrorType, ProviderFetchFailureClass } from "./providers/openrouter/fetch-diagnostics";
import { BestEffortCircuitBreaker } from "./providers/openrouter/circuit-breaker";
import { serializeUtcpManual } from "./api/utcp";
import { LIMITS, type Environment } from "./contracts/decisions";
import { isPlainRecord } from "./contracts/records";
import { evaluateProfile } from "./decisions/profile-engine";
import { profileRegistry, type RegisteredProfileId } from "./decisions/profile-registry";
import {
  providerConfigurationIsValid,
  providerTimeoutMs,
  type ProviderDiagnosticCode,
} from "./providers/openrouter/decisions";
import { consoleLogger, safeLog, type Logger } from "./observability/log";
import { checkRateLimit, rateLimitBindingIsUsable } from "./admission/rate-limit";
import { correlationIdFromHeader } from "./http/correlation-id";
import { parseSenkuDeadlineMs } from "./http/deadline";

export interface WorkerDependencies {
  fetchImpl?: typeof fetch;
  logger?: Logger;
  /** Test seam for mapping manual-generation failures through the Worker error contract. */
  serializeUtcpManual?: typeof serializeUtcpManual;
  /** Trusted internal identity seam for future server-side callers; never populated from request data. */
  resolveIdentity?: (request: Request, env: Environment) => Promise<AuthenticationResult>;
  providerCircuitBreaker?: BestEffortCircuitBreaker;
  /** Explicit test seam; the deployed default always uses strict legacy readiness. */
  readinessMode?: ReadinessMode;
}

function jsonResponse(value: unknown, status = 200): Response {
  return serializedJsonResponse(JSON.stringify(value), status);
}

function serializedJsonResponse(value: string, status = 200): Response {
  return new Response(value, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function requestId(): string {
  return "dec-" + crypto.randomUUID();
}

function elapsedMs(started: number): number {
  return Math.max(0, Math.round(performance.now() - started));
}

type ReadinessFailureCode =
  | "readyz_machine_token_invalid"
  | "readyz_machine_tokens_not_distinct"
  | "readyz_provider_configuration_invalid"
  | "readyz_limiter_binding_missing"
  | "readyz_limiter_binding_invalid"
  | "readyz_provider_timeout_invalid";

function readinessFailureCodes(env: Environment, mode: ReadinessMode): ReadinessFailureCode[] {
  const failures: ReadinessFailureCode[] = [];
  const tokenReadiness = machineTokenReadiness(env, mode);
  if (tokenReadiness === "invalid") failures.push("readyz_machine_token_invalid");
  if (tokenReadiness === "not_distinct") failures.push("readyz_machine_tokens_not_distinct");
  if (!providerConfigurationIsValid(env)) failures.push("readyz_provider_configuration_invalid");
  const limiterBindings = [env.SENKU_RATE_LIMIT_IP, env.SENKU_RATE_LIMIT_KASEKI, env.SENKU_RATE_LIMIT_SOYUZ,
    env.SENKU_RATE_LIMIT_RUSTY_FOSSIL];
  if (limiterBindings.some((binding) => binding === undefined)) {
    failures.push("readyz_limiter_binding_missing");
  } else if (!limiterBindings.every(rateLimitBindingIsUsable)) {
    failures.push("readyz_limiter_binding_invalid");
  }
  if (providerTimeoutMs(env) === undefined) failures.push("readyz_provider_timeout_invalid");
  return failures;
}

function hasJsonContentType(request: Request): boolean {
  const contentType = request.headers.get("content-type");
  return Boolean(contentType && /^\s*application\/json(?:\s*;\s*charset=utf-8)?\s*$/i.test(contentType));
}

async function readBoundedRequest(request: Request): Promise<{ bytes: Uint8Array; size: number }> {
  const length = request.headers.get("content-length");
  if (length && /^\d+$/.test(length) && Number(length) > LIMITS.requestBytes) {
    throw new ApiError("PAYLOAD_TOO_LARGE");
  }
  if (!request.body) return { bytes: new Uint8Array(), size: 0 };

  const { chunks, size } = await readRequestChunks(request.body);
  return { bytes: joinRequestChunks(chunks, size), size };
}

async function readRequestChunks(body: ReadableStream<Uint8Array>): Promise<{ chunks: Uint8Array[]; size: number }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > LIMITS.requestBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ApiError("PAYLOAD_TOO_LARGE");
      }
      chunks.push(item.value);
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("INVALID_REQUEST");
  } finally {
    reader.releaseLock();
  }
  return { chunks, size };
}

function joinRequestChunks(chunks: Uint8Array[], size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new ApiError("INVALID_REQUEST");
  }
}

function logFailure(
  logger: Logger,
  details: {
    requestId: string;
    correlationId?: string;
    clientId?: string;
    error: ApiError;
    method: string;
    path: string;
    requestBytes?: number;
    questionCount?: number;
    workerDurationMs: number;
    providerDurationMs?: number;
    attemptCount?: number;
    profileId?: string;
    providerDiagnosticCode?: ProviderDiagnosticCode;
    providerHttpStatus?: number;
    providerRetryable?: boolean;
    providerFetchFailureClass?: ProviderFetchFailureClass;
    providerErrorType?: ProviderErrorType;
    providerCauseDepth?: number;
    providerCauseCode?: ProviderCauseCode;
    providerRetryAfterSeconds?: number;
    event?: string;
  },
): void {
  safeLog(logger, {
    event: details.event ?? "decision.request_failed",
    requestId: details.requestId,
    correlationId: details.correlationId,
    clientId: details.clientId ?? "unknown",
    status: details.error.code,
    errorCode: details.error.code,
    method: details.method,
    path: details.path,
    requestBytes: details.requestBytes,
    questionCount: details.questionCount,
    providerDurationMs: details.providerDurationMs,
    providerDiagnosticCode: details.providerDiagnosticCode,
    providerHttpStatus: details.providerHttpStatus,
    providerRetryable: details.providerRetryable,
    providerFetchFailureClass: details.providerFetchFailureClass,
    providerErrorType: details.providerErrorType,
    providerCauseDepth: details.providerCauseDepth,
    providerCauseCode: details.providerCauseCode,
    providerRetryAfterSeconds: details.providerRetryAfterSeconds,
    workerDurationMs: details.workerDurationMs,
    attemptCount: details.attemptCount ?? 0,
    profileId: details.profileId,
  });
}

function internalRouteFailure(
  logger: Logger,
  details: {
    requestId: string;
    correlationId: string;
    clientId: ClientIdentity;
    request: Request;
    path: string;
    started: number;
  },
): Response {
  const error = new ApiError("INTERNAL_ERROR");
  logFailure(logger, {
    requestId: details.requestId,
    correlationId: details.correlationId,
    clientId: details.clientId,
    error,
    method: details.request.method,
    path: details.path,
    workerDurationMs: elapsedMs(details.started),
    event: "profile.request_failed",
  });
  return errorResponse(error, details.requestId);
}

function profileIdFromPath(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value);
    return /^[a-z][a-z0-9_]{0,63}$/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function profileInputFromEnvelope(value: unknown): unknown {
  if (!isPlainRecord(value)) throw new ApiError("INVALID_REQUEST");
  if (typeof value.schemaVersion === "string" && value.schemaVersion !== "1") {
    throw new ApiError("UNSUPPORTED_SCHEMA_VERSION");
  }
  if (value.schemaVersion !== "1" || !Object.hasOwn(value, "input")
    || Object.keys(value).some((key) => key !== "schemaVersion" && key !== "input")) {
    throw new ApiError("INVALID_REQUEST");
  }
  return value.input;
}

function authError(authentication: Exclude<AuthenticationResult, { authenticated: true }>): ApiError {
  return new ApiError(authentication.reason === "not_configured" ? "NOT_CONFIGURED" : "UNAUTHENTICATED");
}

type ProtectedRoute =
  | { kind: "profile-list"; expectedMethod: "GET"; logPath: "/v1/profiles" }
  | { kind: "profile-detail"; expectedMethod: "GET"; logPath: "/v1/profiles/{profileId}"; profileId: string }
  | { kind: "profile-evaluation"; expectedMethod: "POST"; logPath: "/v1/profiles/{profileId}/evaluate"; profileId: string }
  | { kind: "openapi"; expectedMethod: "GET"; logPath: "/openapi.json" }
  | { kind: "utcp"; expectedMethod: "GET"; logPath: "/utcp" };

interface WorkerRuntime {
  fetchImpl: typeof fetch;
  logger: Logger;
  serializeManual: typeof serializeUtcpManual;
  resolveIdentity: (request: Request, env: Environment) => Promise<AuthenticationResult>;
  providerCircuitBreaker: BestEffortCircuitBreaker;
  readinessMode: ReadinessMode;
}

interface RequestContext extends WorkerRuntime {
  request: Request;
  env: Environment;
  id: string;
  correlationId: string;
  started: number;
}

function methodNotAllowed(id: string, expectedMethod: string): Response {
  const response = errorResponse(new ApiError("INVALID_REQUEST", false, 405), id);
  response.headers.set("allow", expectedMethod);
  return response;
}

function healthRouteResponse(
  path: string,
  request: Request,
  env: Environment,
  id: string,
  logger: Logger,
  readinessMode: ReadinessMode,
): Response | null {
  if (path !== "/healthz" && path !== "/readyz") return null;
  if (request.method !== "GET") return methodNotAllowed(id, "GET");
  if (path === "/healthz") return jsonResponse({ status: "ok" });
  const failures = readinessFailureCodes(env, readinessMode);
  for (const code of failures) safeLog(logger, { code });
  const isReady = failures.length === 0;
  return jsonResponse({ status: isReady ? "ready" : "not_ready" }, isReady ? 200 : 503);
}

function matchProtectedRoute(path: string): ProtectedRoute | null {
  if (path === "/v1/profiles") return { kind: "profile-list", expectedMethod: "GET", logPath: "/v1/profiles" };
  if (path === "/openapi.json") return { kind: "openapi", expectedMethod: "GET", logPath: "/openapi.json" };
  if (path === "/utcp") return { kind: "utcp", expectedMethod: "GET", logPath: "/utcp" };

  const evaluationMatch = /^\/v1\/profiles\/([^/]+)\/evaluate$/.exec(path);
  if (evaluationMatch) {
    return {
      kind: "profile-evaluation",
      expectedMethod: "POST",
      logPath: "/v1/profiles/{profileId}/evaluate",
      profileId: evaluationMatch[1],
    };
  }
  const detailMatch = /^\/v1\/profiles\/([^/]+)$/.exec(path);
  if (detailMatch) {
    return {
      kind: "profile-detail",
      expectedMethod: "GET",
      logPath: "/v1/profiles/{profileId}",
      profileId: detailMatch[1],
    };
  }
  return null;
}

function logProfileRequestFailure(
  context: RequestContext,
  clientId: ClientIdentity,
  error: ApiError,
  path: string,
): Response {
  logFailure(context.logger, {
    requestId: context.id,
    correlationId: context.correlationId,
    clientId,
    error,
    method: context.request.method,
    path,
    workerDurationMs: elapsedMs(context.started),
    event: "profile.request_failed",
  });
  return errorResponse(error, context.id);
}

function profileEvaluationFailure(
  context: RequestContext,
  clientId: ClientIdentity,
  error: ApiError,
  details: { profileId: string; path: string; requestBytes?: number; questionCount?: number; attemptCount?: number; cause?: unknown },
): Response {
  logFailure(context.logger, {
    requestId: context.id,
    correlationId: context.correlationId,
    clientId,
    error,
    method: context.request.method,
    path: details.path,
    requestBytes: details.requestBytes,
    questionCount: details.questionCount,
    attemptCount: details.attemptCount,
    profileId: details.profileId,
    workerDurationMs: elapsedMs(context.started),
    event: "profile.evaluation_failed",
    ...profileProviderDiagnostics(details.cause),
  });
  return errorResponse(error, context.id);
}

async function evaluateProfileRequest(
  context: RequestContext,
  clientId: ClientIdentity,
  route: Extract<ProtectedRoute, { kind: "profile-evaluation" }>,
  profileId: string,
  profile: ReturnType<typeof profileRegistry.getProfile>,
): Promise<Response> {
  if (!hasJsonContentType(context.request)) {
    return profileEvaluationFailure(context, clientId, new ApiError("INVALID_REQUEST", false, 415), {
      profileId, path: route.logPath,
    });
  }

  let requestBytes = 0;
  let providerAttempts = 0;
  const deadlineAtMs = parseSenkuDeadlineMs(context.request.headers.get("x-senku-deadline-ms"));
  if (deadlineAtMs === null) {
    return profileEvaluationFailure(context, clientId, new ApiError("INVALID_REQUEST"), {
      profileId, path: route.logPath,
    });
  }
  const questionCount = profile.maxQuestionCount ?? Object.keys(profile.questions).length;
  const trackedFetch: typeof fetch = (input, init) => {
    providerAttempts += 1;
    const fetchImpl = context.fetchImpl;
    return fetchImpl(input, init);
  };
  try {
    const input = await readBoundedRequest(context.request);
    requestBytes = input.size;
    const profileInput = profileInputFromEnvelope(parseJson(input.bytes));
    const result = await evaluateProfile(route.profileId as RegisteredProfileId, profileInput, {
      clientIdentity: clientId,
    }, {
      env: context.env,
      fetchImpl: trackedFetch,
      deadlineAtMs,
      providerCircuitBreaker: context.providerCircuitBreaker,
    });
    const response = {
      schemaVersion: "1",
      requestId: context.id,
      status: "completed",
      profileId: result.profileId,
      profileVersion: result.profileVersion,
      provider: "jev",
      model: result.model,
      answers: result.answers,
      result: result.result,
      ...(result.metadata.usage ? { usage: result.metadata.usage } : {}),
      durationMs: result.metadata.providerDurationMs,
      attemptCount: result.metadata.attemptCount,
    };
    safeLog(context.logger, {
      event: "profile.evaluation_completed",
      requestId: context.id,
      correlationId: context.correlationId,
      clientId,
      profileId: result.profileId,
      profileVersion: result.profileVersion,
      status: "completed",
      method: context.request.method,
      path: route.logPath,
      model: result.model,
      questionCount: result.metadata.questionCount,
      evidenceBytes: result.metadata.evidenceBytes,
      requestBytes,
      providerDurationMs: result.metadata.providerDurationMs,
      workerDurationMs: elapsedMs(context.started),
      attemptCount: result.metadata.attemptCount,
      ...(result.metadata.usage ? { usage: result.metadata.usage } : {}),
    });
    return jsonResponse(response);
  } catch (error) {
    return profileEvaluationFailure(context, clientId, profileApiError(error), {
      profileId,
      path: route.logPath,
      requestBytes,
      questionCount,
      attemptCount: providerAttempts,
      cause: error,
    });
  }
}

async function handleProfileResource(
  context: RequestContext,
  clientId: ClientIdentity,
  route: Extract<ProtectedRoute, { kind: "profile-detail" | "profile-evaluation" }>,
): Promise<Response> {
  const profileId = profileIdFromPath(route.profileId);
  if (!profileId) return logProfileRequestFailure(context, clientId, new ApiError("INVALID_REQUEST"), route.logPath);
  if (!canEvaluateProfile(profileId, clientId)) {
    return logProfileRequestFailure(context, clientId, new ApiError("FORBIDDEN"), route.logPath);
  }

  let profile: ReturnType<typeof profileRegistry.getProfile>;
  try {
    profile = profileRegistry.getProfile(profileId);
  } catch (error) {
    return logProfileRequestFailure(context, clientId, profileApiError(error), route.logPath);
  }

  if (route.kind === "profile-detail") return jsonResponse(getPublicProfileContract(profileId));
  return evaluateProfileRequest(context, clientId, route, profileId, profile);
}

function identityRateLimit(env: Environment, clientId: ClientIdentity) {
  switch (clientId) {
    case "kaseki": return env.SENKU_RATE_LIMIT_KASEKI;
    case "soyuz": return env.SENKU_RATE_LIMIT_SOYUZ;
    case "rusty_fossil": return env.SENKU_RATE_LIMIT_RUSTY_FOSSIL;
  }
}

function requestIpKey(request: Request): string {
  const address = request.headers.get("cf-connecting-ip")?.trim();
  return address && /^[\da-f:.]{1,64}$/i.test(address) ? `ip:${address}` : "ip:unknown";
}

async function handleProtectedRoute(context: RequestContext, route: ProtectedRoute): Promise<Response> {
  if (context.request.method !== route.expectedMethod) return methodNotAllowed(context.id, route.expectedMethod);
  const ipAdmission = await checkRateLimit(context.env.SENKU_RATE_LIMIT_IP, requestIpKey(context.request));
  if (ipAdmission !== "allowed") {
    const error = ipAdmission === "limited"
      ? new ApiError("RATE_LIMITED", true, undefined, 60)
      : new ApiError("RATE_LIMIT_UNAVAILABLE", true);
    return errorResponse(error, context.id);
  }
  const authentication = await context.resolveIdentity(context.request, context.env);
  if (!authentication.authenticated) {
    const error = authError(authentication);
    logFailure(context.logger, {
      requestId: context.id,
      correlationId: context.correlationId,
      error,
      method: context.request.method,
      path: route.logPath,
      workerDurationMs: elapsedMs(context.started),
      event: "profile.request_failed",
    });
    return errorResponse(error, context.id);
  }

  const identityLimit = await checkRateLimit(
    identityRateLimit(context.env, authentication.clientId),
    `client:${authentication.clientId}`,
  );
  if (identityLimit !== "allowed") {
    const error = identityLimit === "limited"
      ? new ApiError("RATE_LIMITED", true, undefined, 60)
      : new ApiError("RATE_LIMIT_UNAVAILABLE", true);
    return errorResponse(error, context.id);
  }

  if (route.kind === "profile-list") {
    return jsonResponse({ schemaVersion: "1", profiles: listPublicProfiles(authentication.clientId) });
  }
  if (route.kind === "openapi") {
    try {
      return serializedJsonResponse(serializeOpenApiDocument(authentication.clientId));
    } catch {
      return internalRouteFailure(context.logger, {
        requestId: context.id,
        correlationId: context.correlationId,
        clientId: authentication.clientId,
        request: context.request,
        path: route.logPath,
        started: context.started,
      });
    }
  }
  if (route.kind === "utcp") {
    try {
      const manual = context.serializeManual(authentication.clientId, context.env.SENKU_PUBLIC_BASE_URL);
      return manual ? serializedJsonResponse(manual) : errorResponse(new ApiError("NOT_CONFIGURED"), context.id);
    } catch {
      return internalRouteFailure(context.logger, {
        requestId: context.id,
        correlationId: context.correlationId,
        clientId: authentication.clientId,
        request: context.request,
        path: route.logPath,
        started: context.started,
      });
    }
  }
  return handleProfileResource(context, authentication.clientId, route);
}

export function createWorker(dependencies: WorkerDependencies = {}): {
  fetch(request: Request, env: Environment): Promise<Response>;
} {
  const readinessMode = dependencies.readinessMode ?? "legacy";
  const runtime: WorkerRuntime = {
    fetchImpl: dependencies.fetchImpl ?? fetch,
    logger: dependencies.logger ?? consoleLogger,
    serializeManual: dependencies.serializeUtcpManual ?? serializeUtcpManual,
    resolveIdentity: dependencies.resolveIdentity
      ?? ((request, env) => authenticateBearer(request.headers.get("authorization"), env, readinessMode)),
    providerCircuitBreaker: dependencies.providerCircuitBreaker ?? new BestEffortCircuitBreaker(),
    readinessMode,
  };

  return {
    async fetch(request: Request, env: Environment): Promise<Response> {
      const started = performance.now();
      const id = requestId();
      const path = new URL(request.url).pathname;
      if (path === "/docs" || path === "/docs/") {
        if (request.method !== "GET") return methodNotAllowed(id, "GET");
        return path === "/docs" ? apiDocsRedirectResponse() : apiDocsResponse();
      }
      const healthResponse = healthRouteResponse(path, request, env, id, runtime.logger, runtime.readinessMode);
      if (healthResponse) return healthResponse;

      const route = matchProtectedRoute(path);
      if (route) {
        const correlationId = correlationIdFromHeader(request.headers.get("x-correlation-id"), id);
        if (correlationId === null) return errorResponse(new ApiError("INVALID_REQUEST"), id);
        const context: RequestContext = { ...runtime, request, env, id, correlationId, started };
        return handleProtectedRoute(context, route);
      }
      return errorResponse(new ApiError("NOT_FOUND"), id);
    },
  };
}

export default createWorker();
