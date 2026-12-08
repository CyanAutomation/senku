import { describe, expect, it } from "vitest";
import { isSoyuzRpcCall, isSoyuzRpcProfileAllowed } from "./request";

describe("Soyuz RPC fixture request contract", () => {
  it("accepts only the exact profile and input fields without identity claims", () => {
    const request = {
      schemaVersion: "1",
      profileId: "run_retry_review_v1",
      input: { retryComparison: {} },
      correlationId: "dec-00000000-0000-4000-8000-000000000003",
      deadlineAtMs: Date.now() + 10_000,
    };
    expect(isSoyuzRpcCall(request)).toBe(true);
    expect(isSoyuzRpcCall({ ...request, callerId: "soyuz" })).toBe(false);
    expect(isSoyuzRpcCall({ ...request, headers: { "x-senku-caller": "soyuz" } })).toBe(false);
  });

  it("accepts exactly Senku's existing four Soyuz profiles", () => {
    expect(isSoyuzRpcProfileAllowed("run_operations_triage_v1")).toBe(true);
    expect(isSoyuzRpcProfileAllowed("kaseki_output_review_v1")).toBe(true);
    expect(isSoyuzRpcProfileAllowed("kaseki_output_review_v2")).toBe(true);
    expect(isSoyuzRpcProfileAllowed("run_retry_review_v1")).toBe(true);
    expect(isSoyuzRpcProfileAllowed("task_admission_v1")).toBe(false);
    expect(isSoyuzRpcProfileAllowed("kaseki_goal_check_v1")).toBe(false);
  });
});
