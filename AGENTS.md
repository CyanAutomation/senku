# Senku agent guidance

## Changed-code Fallow audit

- Install the locked dependencies with `npm ci` using the repository's CI Node version.
- After staging JavaScript or TypeScript changes and before committing or pushing, run `npm run fallow:staged` from the repository root. This uses the installed lockfile version and gates only introduced findings. Fix or explain introduced findings and report the result in the PR; tooling errors mean the audit is unverified, not passed.
- The separate PR audit is advisory, against the actual PR merge base. Do not broaden exclusions, suppress findings, or weaken tests to clear it. Check the existing architecture and runtime contracts before removing flagged code.
