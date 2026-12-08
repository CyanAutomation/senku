# Soyuz integration testing

Senku keeps an offline Service Binding and named-entrypoint test for the Soyuz decision boundary. It runs the real Senku Worker in Wrangler's local Workers runtime and binds it to a test-only Soyuz dashboard/client simulator.

## Offline simulator

Run it with:

```sh
npm run test:soyuz-simulator
```

The simulator follows the current Soyuz integration shape: a dashboard decision request identifies an approved profile and a retained run; the caller projects a small, bounded input; it calls Senku's `POST /v1/profiles/{profileId}/evaluate` route over a `SENKU` Service Binding using `SENKU_SOYUZ_API_TOKEN`; and it returns only the resolved model and validated answers. Synthetic run records include a private task prompt to verify that Soyuz's projection does not send it to Senku or expose it in routine logs.

Its run fields, retry relationship checks, evidence projections, request envelope, and response mapping mirror the current Soyuz implementation in [`src/jev/analysis.ts`](https://github.com/CyanAutomation/soyuz/blob/main/src/jev/analysis.ts), [`src/jev/senku-client.ts`](https://github.com/CyanAutomation/soyuz/blob/main/src/jev/senku-client.ts), and [`src/jev/senku-response.ts`](https://github.com/CyanAutomation/soyuz/blob/main/src/jev/senku-response.ts). The fixture records are shaped after [`src/db/runs.ts`](https://github.com/CyanAutomation/soyuz/blob/main/src/db/runs.ts). It exercises all four Soyuz-owned profiles: run operations triage, both output review versions, and retry review.

The provider is simulated by the reusable [`createOpenRouterSimulator`](../test/helpers/openrouter-simulator.ts) fetch primitive first added for [Senku PR #59](https://github.com/CyanAutomation/senku/pull/59). It restricts outbound calls to the fixed OpenRouter URL and consumes one queued scenario per request. Scenarios can return synthetic HTTP statuses and headers, reject like a network failure, delay response headers or body chunks, interrupt a stream, or return arbitrary malformed bytes. The integration cases return a 503 and then a valid response on a separately submitted evaluation, and exercise the named-entrypoint retry path with timeout and invalid-output scenarios. No live inference credentials are used.

## Fixture-only named RPC prototype

The simulator also declares a local-only `SENKU_RPC` binding to `senku-soyuz-rpc-fixture` with the named entrypoint `SoyuzRoleEntrypoint`. The fixture method accepts only `schemaVersion`, `profileId`, bounded profile `input`, `correlationId`, and `deadlineAtMs`; it rejects extra identity fields. Its configured role is fixed to `soyuz` in Senku code. It reuses Senku's ordinary profile route after assigning that trusted identity in the fixture, so the four-profile allowlist, profile/input schemas, per-IP and per-caller quotas, provider configuration, deadline, response validation, and advisory result contract still apply.

`run_retry_review_v1` succeeds through this binding with `SENKU_SOYUZ_API_TOKEN` absent from the fixture Senku Worker. The simulator keeps its separate `SENKU` HTTP binding and synthetic current token for legacy-path and rollback checks; the RPC call itself sends no token. Direct public HTTP to the same fixture remains on the default bearer path and fails closed before inference. A missing RPC binding does not fall back to `SENKU` HTTP; disallowed profiles, timeout, invalid output, oversized output, and quota failures are rejected. The fixture's `soyuz_rpc_pilot` readiness mode omits only the required Soyuz current token; provider configuration, limiter bindings, timeout validation, token validity/distinctness, and the other required caller credential remain checked. Deployed readiness defaults to strict `legacy`. The production dashboard route does not call the RPC client function, and the production Senku Worker does not export this entrypoint.

The exact binding references are:

| State | Soyuz binding or secret | Senku binding or secret |
| --- | --- | --- |
| Current authenticated path | `wrangler.jsonc` binds `SENKU` → service `senku`; required secret `SENKU_SOYUZ_API_TOKEN` | Required bearer identity `SENKU_SOYUZ_API_TOKEN`; optional Senku-only next rotation slot `SENKU_SOYUZ_API_TOKEN_NEXT` |
| Local prototype only | `SENKU_RPC` → service `senku-soyuz-rpc-fixture`, entrypoint `SoyuzRoleEntrypoint` in `test/soyuz-simulator/wrangler.jsonc`; simulator retains legacy `SENKU` and a synthetic current token | `SoyuzRoleEntrypoint` in `test/soyuz-rpc-fixture/worker.ts`; the fixture Senku Worker has no Soyuz token secret |
| Possible later production candidate | `SENKU_RPC` → service `senku`, entrypoint `SoyuzRoleEntrypoint` | Not exported or configured in production by this change |

The production `SENKU` HTTP binding, current token, and Senku next-token rotation slot remain unchanged. The `SENKU_RPC` candidate is not present in either production Wrangler configuration, so merging these changes cannot activate the pilot.

## Deployment-principal evidence and blocker

A named entrypoint limits the methods exposed by a binding; it does not identify or restrict the principal that can attach or change that binding. The role is fixed by the service entrypoint configuration. A `callerId` field or HTTP header is caller data and is not an identity source.

On 8 December 2026, a read-only Cloudflare account-membership query for account `c40f3cb30efbf8c6d081cf9e50a61931` returned one accepted member with the `Super Administrator - All Privileges` role. Its permission record has `worker.read` and `worker.edit` enabled for the account resource group with object scope `*`; it is not scoped to a Worker or a binding. This evidence does not show a constrained deployment principal. A read-only script inventory listed production `senku` with named handler `createWorker` and `soyuz` with named handler `handleRequest`; production Senku does not currently export `SoyuzRoleEntrypoint`. No deployed binding settings or secret values were read. `GET /user/tokens/verify` returned HTTP 401 (`Invalid API Token`) for the connected credential, so Cloudflare API-token scopes could not be established from that identity.

Checked-in workflows show Senku deploys only on pushes to `main` using `CLOUDFLARE_API_TOKEN` from the GitHub `cloudflare` environment. Its Wrangler config sets `preview_urls: false`. Soyuz deploys only on pushes to `main`, after validation, production D1 preflight, and attestation, using the GitHub `production` environment; pull-request validation uses a Wrangler dry-run without the deploy token. The available read-only GitHub connection could not return environment protection or secret metadata, and Cloudflare could not establish the effective scope of either CI token. `preview_urls: false` does not establish the absence or isolation of Workers Preview/Build principals. No controlled isolated permission checks were run because those require separate approval.

Default-branch source search across `CyanAutomation` found Soyuz's runtime caller in `src/jev/analysis.ts` and one Kaseki-Agent contract-test fixture that uses a synthetic token; other matches are tests, configuration, and documentation. This is not a deployed-caller or traffic inventory. The available evidence therefore cannot prove that every principal able to change a binding is constrained to this Soyuz role.

**Caller isolation is unproven, so the authenticated token path remains required.** Do not bind or deploy the production candidate until read-only IAM evidence shows exactly which principals can update Soyuz and Senku Worker bindings, including CI and Preview, and proves those principals cannot broaden decision access. A method-limited entrypoint alone does not satisfy that check.

## Staged cutover and rollback plan

1. Keep the current `SENKU` HTTP binding and `SENKU_SOYUZ_API_TOKEN` on both Workers. Repair or verify production readiness only after separate approval.
2. Before any pilot, obtain read-only IAM evidence for the effective Cloudflare and GitHub deployment principals, including Preview and CI. Verify the Senku provider configuration, limiter bindings, four-profile permissions, and the retained token route. Confirm there are no other deployed callers; source search found Soyuz's runtime client and a synthetic Kaseki test fixture, but deployed bindings and traffic have not been verified.
3. In a separately approved isolated staging deployment, install Senku's named entrypoint first while retaining the old HTTP route and token. Verify old Soyuz → new Senku compatibility, then attach Soyuz's `SENKU_RPC` binding and explicitly select the RPC route. New Soyuz → old Senku is incompatible because the older Worker has no named method; deploy Senku first.
4. Never fall back automatically to anonymous HTTP or another identity. If the RPC path fails, explicitly restore Soyuz to the authenticated `SENKU` route while its token remains present. Only then may Senku be rolled back. Old Soyuz → new Senku remains compatible while the old route and token are retained.
5. Observe the pilot for at least 30 consecutive days with no legacy calls, after an approved start date. Use only bounded operational metadata. Keep the old authenticated path and token available throughout that window. Any later token retirement requires separate approval and confirmed zero callers.

This fixture-only patch performs no deployment, live inference, production IAM change, or token deletion.

The suite requires neither live credentials nor a Cloudflare account. It does not reproduce Soyuz's full OAuth implementation, D1 persistence, dashboard authorization, or run lifecycle. Its purpose is to test the Service Binding protocol and Senku's real profile routes with realistic evidence projections. Provider unit tests separately cover the full HTTP status classification, malformed JSON and UTF-8, content type, answer validation, response size limit, delayed headers, and body timeout.

## Full Soyuz cross-worker test

Soyuz also maintains a stronger integration test that runs its actual Worker, applies local D1 migrations, exchanges a synthetic OAuth fixture, creates a run, calls the real Senku Worker over the configured Service Binding, and checks that the analysis does not change the canonical run. Its OpenRouter call is mocked. From a Soyuz checkout with dependencies installed, run:

```sh
SENKU_WRANGLER_CONFIG=/absolute/path/to/senku/wrangler.jsonc npm run test:cross-worker
```

See [`scripts/senku-cross-worker.test.ts`](https://github.com/CyanAutomation/soyuz/blob/main/scripts/senku-cross-worker.test.ts). Running that test is the preferred full integration check when both repositories are available locally; the Senku simulator keeps the protocol and all profile contracts covered from Senku's CI without cloning or installing Soyuz.
