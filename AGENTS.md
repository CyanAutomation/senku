# Senku agent guidance

## Programmatic capability parity

- For each meaningful user-visible data read or domain action, provide a documented, typed, tested programmatic equivalent where appropriate. Share domain logic, validation, and authorization across callers. Do not weaken authorization, expose privileged operations outside existing authorization/trust boundaries, or add endpoints for presentation-only behavior. New features should demonstrate parity or document a concise rationale.
- This repository is an evaluation API and UTCP service; keep profile-evaluation contracts and tests aligned across HTTP and discovery surfaces.

## Changed-code Fallow audit

- Install locked dependencies with Node 26 from `.nvmrc` and `npm ci`. Use the lockfile-installed Fallow `4.0.1`; do not use a global or unpinned copy.
- After staging JavaScript or TypeScript changes, run `npm run fallow:staged` from the repository root. It gates only introduced findings. Fix or explain introduced findings and report the result in the PR; tooling errors mean the audit is unverified, not passed.
- Before pushing or declaring a PR complete, set `TARGET_BRANCH` to the actual PR target branch, fetch it, resolve `target_sha="$(git rev-parse --verify 'FETCH_HEAD^{commit}')"`, then resolve `base="$(bash scripts/resolve-fallow-merge-base.sh "$target_sha")"`. Resolve the full head with `git rev-parse --verify 'HEAD^{commit}'`. Run `npm run fallow:audit -- --base "$base" --gate new-only --format json`. The helper uses `git merge-base --all` and rejects missing, invalid, or ambiguous comparisons. The staged check alone does not cover earlier commits in the branch. Report the raw verdict and counts honestly; fix or explain introduced findings and review warnings. If the target, merge base, or audit is unavailable, report unverified rather than a pass.
- The PR audit remains advisory for valid `pass`, `warn`, and `fail` reports. CI checks the exact CLI and package version, validates the raw Fallow `4.0.1` report and its required analysis sections, and retains a bounded sanitized artifact for seven days. V3 schema `15` remains covered by a genuine compatibility fixture. The default CI audit keeps styling enabled; if that changes, update the reporter's expected styling mode and workflow together. Execution errors and incomplete comparisons fail visibly.
- Fallow 4 lowered several default rule severities and changed duplication's default test-file scope. `.fallowrc.json` was migrated with `--preserve-v3-defaults` to retain Senku's v3 severities and duplication file set. Do not broaden exclusions, suppress findings, or weaken tests to clear an audit. Check the existing architecture and runtime contracts before removing flagged code.
