# Senku agent guidance

## Changed-code Fallow audit

- Install the locked dependencies with `npm ci` using the repository's CI Node version.
- After staging JavaScript or TypeScript changes and before committing or pushing, run `npm run fallow:staged` from the repository root. This uses the installed lockfile version and gates only introduced findings. Fix or explain introduced findings and report the result in the PR; tooling errors mean the audit is unverified, not passed.
- Before pushing or declaring a PR complete, fetch the target branch (`git fetch origin main` for main) and run `base="$(git merge-base HEAD origin/main)" && npm run fallow:audit -- --base "$base" --gate new-only` from the repository root (substitute the actual PR target if different). The staged check alone does not cover earlier commits in the branch. Report clean, warnings, introduced findings, or execution error honestly; fix or explain introduced findings and review warnings. If the merge base or audit is unavailable, report unverified rather than a pass.
- The separate PR audit is advisory, against the actual PR merge base. Do not broaden exclusions, suppress findings, or weaken tests to clear it. Check the existing architecture and runtime contracts before removing flagged code.
