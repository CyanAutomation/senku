import { SOYUZ_RPC_ROLE } from "../../src/auth/permissions";

export interface SoyuzRpcCall {
  schemaVersion: "1";
  profileId: string;
  input: Record<string, unknown>;
  correlationId: string;
  deadlineAtMs: number;
}

const RPC_CALL_KEYS = ["schemaVersion", "profileId", "input", "correlationId", "deadlineAtMs"] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isSoyuzRpcCall(value: unknown): value is SoyuzRpcCall {
  return isPlainRecord(value)
    && Object.keys(value).length === RPC_CALL_KEYS.length
    && Object.keys(value).every((key) => (RPC_CALL_KEYS as readonly string[]).includes(key))
    && value.schemaVersion === "1"
    && typeof value.profileId === "string"
    && isPlainRecord(value.input)
    && typeof value.correlationId === "string"
    && typeof value.deadlineAtMs === "number"
    && Number.isSafeInteger(value.deadlineAtMs);
}

export function isSoyuzRpcProfileAllowed(profileId: string): boolean {
  return SOYUZ_RPC_ROLE.allowedProfiles.some((allowedProfile) => allowedProfile === profileId);
}
