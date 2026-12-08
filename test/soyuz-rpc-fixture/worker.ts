import { WorkerEntrypoint } from "cloudflare:workers";
import { SOYUZ_RPC_ROLE } from "../../src/auth/permissions";
import type { Environment } from "../../src/contracts/decisions";
import { createWorker } from "../../src/index";
import { isSoyuzRpcCall, isSoyuzRpcProfileAllowed } from "./request";

const publicWorker = createWorker();
const soyuzRoleWorker = createWorker({
  resolveIdentity: async () => ({ authenticated: true, clientId: SOYUZ_RPC_ROLE.clientIdentity }),
  readinessMode: "soyuz_rpc_pilot",
});

function invalidCall(): { status: number; body: unknown } {
  return { status: 400, body: { error: { code: "INVALID_REQUEST", message: "RPC request is invalid." } } };
}

export class SoyuzRoleEntrypoint extends WorkerEntrypoint<Environment> {
  async evaluateProfile(call: unknown): Promise<unknown> {
    if (!isSoyuzRpcCall(call)) {
      return invalidCall();
    }
    if (!isSoyuzRpcProfileAllowed(call.profileId)) {
      return { status: 403, body: { error: { code: "FORBIDDEN", message: "Profile is not permitted for the Soyuz role." } } };
    }

    const request = new Request(`https://senku.internal/v1/profiles/${encodeURIComponent(call.profileId)}/evaluate`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-correlation-id": call.correlationId,
        "x-senku-deadline-ms": String(call.deadlineAtMs),
      },
      body: JSON.stringify({ schemaVersion: "1", input: call.input }),
    });

    try {
      const response = await soyuzRoleWorker.fetch(request, this.env);
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return { status: 502, body: { error: { code: "INVALID_PROVIDER_RESPONSE", message: "Senku returned an invalid response." } } };
      }
      const retryAfter = response.headers.get("retry-after");
      const retryAfterSeconds = retryAfter && /^\d{1,5}$/.test(retryAfter) && Number(retryAfter) <= 86_400
        ? Number(retryAfter)
        : undefined;
      return { status: response.status, body, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) };
    } catch {
      return { status: 502, body: { error: { code: "PROVIDER_UNAVAILABLE", message: "Senku RPC evaluation is unavailable." } } };
    }
  }
}

export default {
  fetch(request: Request, env: Environment): Promise<Response> {
    return publicWorker.fetch(request, env);
  },
};
