import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const config = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const varsExample = await readFile(new URL("../.dev.vars.example", import.meta.url), "utf8");
const permissionsSource = await readFile(new URL("../src/auth/permissions.ts", import.meta.url), "utf8");
const providerCanaryWorkflow = await readFile(new URL("../.github/workflows/provider-canary.yml", import.meta.url), "utf8");
const defaultWorkerVarNames = new Set(Object.keys(config.vars ?? {}));

function namesFromVarsExample(contents) {
  return new Set(contents.split(/\r?\n/)
    .map((line) => line.match(/^\s*([A-Z][A-Z0-9_]*)=/)?.[1])
    .filter(Boolean));
}

function requiredClientTokenNames(source) {
  return [...source.matchAll(/^\s{2}[a-z_]+: \{([\s\S]*?)^\s{2}\},/gm)]
    .filter(([, body]) => /\brequired:\s*true\b/.test(body))
    .map(([, body]) => {
      const name = body.match(/\btokenEnv:\s*"([A-Z][A-Z0-9_]*)"/)?.[1];
      if (!name) throw new Error("required client block is missing a valid tokenEnv");
      return name;
    });
}

const varsExampleNames = namesFromVarsExample(varsExample);

test("required client token names reject missing and malformed tokenEnv fields", () => {
  for (const tokenEnvField of ["", 'tokenEnv: "bad-name",']) {
    assert.throws(
      () => requiredClientTokenNames(`  kaseki: {\n    required: true,\n    ${tokenEnvField}\n  },`),
      /required client block is missing a valid tokenEnv/,
    );
  }
});

test("production Wrangler config keeps Worker Preview URLs disabled", () => {
  assert.equal(config.preview_urls, false);
});

test("production Wrangler config preserves Worker invocation logs", () => {
  assert.equal(config.observability?.logs?.invocation_logs, true);
  assert.equal(config.observability?.logs?.head_sampling_rate, 1);
});

test("production Wrangler config binds per-IP and per-client admission limits", () => {
  assert.deepEqual(new Set((config.ratelimits ?? []).map(({ name }) => name)), new Set([
    "SENKU_RATE_LIMIT_IP",
    "SENKU_RATE_LIMIT_KASEKI",
    "SENKU_RATE_LIMIT_SOYUZ",
    "SENKU_RATE_LIMIT_RUSTY_FOSSIL",
  ]));
  assert.ok((config.ratelimits ?? []).every(({ simple }) => [10, 60].includes(simple.period)));
});

test("local vars example names required runtime credentials without bootstrapping optional paths", () => {
  const missingRequiredNames = requiredClientTokenNames(permissionsSource)
    .filter((name) => !varsExampleNames.has(name));

  assert.deepEqual(missingRequiredNames, [], "required client credential names are missing from .dev.vars.example");
  assert.ok(varsExampleNames.has("OPENROUTER_API_KEY"), "default OpenRouter route credential name is missing from .dev.vars.example");
  for (const optionalName of [
    "SENKU_PROVIDER_REQUEST_URL",
    "SENKU_PROVIDER_AUTHORIZATION",
    "SENKU_CANARY_PROVIDER_AUTHORIZATION",
    "SENKU_RUSTY_FOSSIL_API_TOKEN",
    "SENKU_RUSTY_FOSSIL_API_TOKEN_NEXT",
    "SENKU_KASEKI_API_TOKEN_NEXT",
    "SENKU_SOYUZ_API_TOKEN_NEXT",
  ]) {
    assert.equal(varsExampleNames.has(optionalName), false, `${optionalName} must stay out of the default local bootstrap`);
    assert.equal(defaultWorkerVarNames.has(optionalName), false, `${optionalName} must stay out of default Worker vars`);
  }
});

test("provider canary keeps its URL in configuration and supplies route authorization conditionally", () => {
  assert.ok(
    providerCanaryWorkflow.includes("SENKU_PROVIDER_REQUEST_URL: ${{ vars.SENKU_PROVIDER_REQUEST_URL }}"),
    "provider URL must come from a repository variable",
  );
  assert.equal(
    providerCanaryWorkflow.includes("SENKU_PROVIDER_REQUEST_URL: ${{ secrets."),
    false,
    "provider URL must not be treated as a secret",
  );
  assert.ok(
    providerCanaryWorkflow.includes(
      "SENKU_PROVIDER_AUTHORIZATION: ${{ vars.SENKU_PROVIDER_REQUEST_URL == 'https://openrouter.ai/api/alpha/decisions' && secrets.SENKU_CANARY_PROVIDER_AUTHORIZATION || '' }}",
    ),
    "route authorization must be supplied only when the selected URL requires it",
  );
});
