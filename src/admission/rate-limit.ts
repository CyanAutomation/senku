import type { RateLimitBinding } from "../contracts/decisions";

export type RateLimitResult = "allowed" | "limited" | "unavailable";

export function rateLimitBindingIsUsable(binding: RateLimitBinding | undefined): binding is RateLimitBinding {
  return Boolean(binding && typeof binding.limit === "function");
}

export async function checkRateLimit(binding: RateLimitBinding | undefined, key: string): Promise<RateLimitResult> {
  if (!rateLimitBindingIsUsable(binding)) return "unavailable";
  try {
    const result = await binding.limit({ key });
    return result.success ? "allowed" : "limited";
  } catch {
    return "unavailable";
  }
}
