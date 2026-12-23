# Senku agent guidance

## Changed-code Fallow audit

- Install the locked dependencies with `npm ci` using the repository's CI Node version.
- After staging JavaScript or TypeScript changes and before committing or pushing, run `npm run fallow:staged` from the repository root. This uses the installed lockfile version and gates only introduced findings. Fix or explain introduced findings and report the result in the PR; tooling errors mean the audit is unverified, not passed.
- Before pushing or declaring a PR complete, set `TARGET_BRANCH` to the actual PR target branch (for example, `main`) and run `test -n "${TARGET_BRANCH:-}" && git fetch --no-tags origin "refs/heads/$TARGET_BRANCH" && base="$(git merge-base HEAD FETCH_HEAD)" && npm run fallow:audit -- --base "$base" --gate new-only` from the repository root. This must use the successfully fetched target branch; the staged check alone does not cover earlier commits in the branch. Report clean, warnings, introduced findings, or execution error honestly; fix or explain introduced findings and review warnings. If the target branch, merge base, or audit is unavailable, report unverified rather than a pass.
- The separate PR audit is advisory, against the actual PR merge base. Do not broaden exclusions, suppress findings, or weaken tests to clear it. Check the existing architecture and runtime contracts before removing flagged code.
