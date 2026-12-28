import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { artifactReport, classifyAudit, summarize } from './fallow-ci-report.mjs';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const sample = verdict => ({
  kind: 'audit', command: 'audit', version: '3.59.1', schema_version: 15, verdict,
  changed_files_count: 2, base_ref: base, head_sha: head.slice(0, 7),
  dead_code: { schema_version: 13, total_issues: 0, summary: {}, workspace_diagnostics: [] },
  complexity: { schema_version: 14, findings: [], summary: {}, vital_signs: {} },
  duplication: { schema_version: 10, clone_groups: [], stats: {} },
  attribution: {
    gate: 'new-only',
    dead_code_introduced: 0, dead_code_inherited: 12,
    complexity_introduced: 0, complexity_inherited: 3,
    duplication_introduced: 0, duplication_inherited: 5,
    complexity_worsened: 1, diff_risk_introduced: 0,
  },
  gate_outcomes: { 'audit-verdict': { status: verdict, enforced: true } },
});

const realFixture = name => JSON.parse(readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8'));

test('version-matched real Fallow v3 and v4 audit reports pass the correct adapter', () => {
  for (const [name, expectedVersion] of [
    ['fallow-v3-audit.json', '3.59.1'],
    ['fallow-v4-audit.json', '4.0.1'],
  ]) {
    const fixture = realFixture(name);
    const result = classifyAudit(fixture.report, fixture.process_status, fixture.expected_base_sha,
      fixture.expected_head_sha, expectedVersion, 'enabled');
    assert.equal(result.label, 'Clean', name);
    assert.equal(result.exit, 0, name);
    assert.equal(result.report.version, expectedVersion, name);
  }
});

test('the v4 adapter rejects the wrong version, schema, styling scope, baseline and required evidence', () => {
  const fixture = realFixture('fallow-v4-audit.json');
  const invalidReports = [
    report => { report.version = '4.0.2'; },
    report => { report.protocol_version = 2; },
    report => { report.schema_version = 15; },
    report => { report.base_snapshot_skipped = true; },
    report => { report.attribution.gate = 'all'; },
    report => { delete report.health; },
    report => { report.health.sections = ['complexity', 'vital-signs']; },
    report => { delete report.health.findings; },
    report => { report.workspace_diagnostics = [{ degrades_analysis: true }]; },
    report => { report.workspace_diagnostics = [null]; },
    report => { report.exit_code = 1; },
  ];
  for (const mutate of invalidReports) {
    const report = structuredClone(fixture.report);
    mutate(report);
    const result = classifyAudit(report, fixture.process_status, fixture.expected_base_sha,
      fixture.expected_head_sha, '4.0.1', 'enabled');
    assert.equal(result.exit, 2);
    assert.equal(result.label, 'Audit execution error');
  }
  assert.equal(classifyAudit(null, 0, fixture.expected_base_sha, fixture.expected_head_sha,
    '4.0.1', 'enabled').exit, 2);
});

test('clean, warnings and introduced findings are distinct advisory outcomes', () => {
  for (const [verdict, status, label] of [['pass', 0, 'Clean'], ['warn', 0, 'Warnings'], ['fail', 1, 'Introduced findings']]) {
    const result = classifyAudit(sample(verdict), status, base, head);
    assert.equal(result.label, label);
    assert.equal(result.exit, 0);
    assert.match(summarize(result), /Dead code \| 0 \| 12/);
  }
});

test('runner errors, malformed/missing reports and mismatched verdicts fail visibly', () => {
  for (const [report, status, actualBase, actualHead] of [
    [sample('pass'), 2, base, head],
    [sample('pass'), 127, base, head],
    [undefined, 0, base, head],
    [{ verdict: 'pass' }, 0, base, head],
    [{ ...sample('pass'), schema_version: 16 }, 0, base, head],
    [sample('pass'), 1, base, head],
    [sample('fail'), 0, base, head],
    [sample('pass'), 0, 'c'.repeat(40), head],
    [sample('pass'), 0, base, 'c'.repeat(40)],
    [{ ...sample('pass'), attribution: { gate: 'all' } }, 0, base, head],
    [{ ...sample('pass'), attribution: { gate: 'new-only' } }, 0, base, head],
    [{ ...sample('pass'), attribution: undefined }, 0, base, head],
    [{ ...sample('pass'), attribution: null }, 0, base, head],
    [{ ...sample('pass'), attribution: [] }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: [] }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: null }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: null } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: {} } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: { status: 'mystery', enforced: true } } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: { status: 'pass', enforced: 'false' } } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, parse: { status: 'fail', enforced: true } } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, parse: { status: 'skipped', enforced: true } } }, 0, base, head],
  ]) {
    const result = classifyAudit(report, status, actualBase, actualHead);
    assert.equal(result.exit, 2);
    assert.equal(result.label, 'Audit execution error');
  }
});

test('optional styling is shown as not reported, independently of a measured zero', () => {
  const report = sample('pass');
  assert.match(summarize(classifyAudit(report, 0, base, head)), /Styling \| Not reported \| Not reported/);
  report.attribution.styling_introduced = 0;
  assert.match(summarize(classifyAudit(report, 0, base, head)), /Styling \| 0 \| Not reported/);
});

test('known optional gate statuses permit explicitly unenforced or skipped outcomes', () => {
  const report = sample('pass');
  report.gate_outcomes.extra = { status: 'fail', enforced: false };
  report.gate_outcomes.skipped = { status: 'skipped', enforced: false };
  assert.equal(classifyAudit(report, 0, base, head).label, 'Clean');
});

test('degrading analysis diagnostics fail closed without blocking informational diagnostics', () => {
  const report = sample('pass');
  report.dead_code.workspace_diagnostics.push({ kind: 'boundaries-not-configured' });
  assert.equal(classifyAudit(report, 0, base, head).exit, 0);
  report.dead_code.workspace_diagnostics.push({ kind: 'source-parse-degraded', degrades_analysis: true });
  assert.equal(classifyAudit(report, 0, base, head).exit, 2);
});

test('CLI keeps verdict on summary write failure and isolates raw JSON from workflow commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-report-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  try {
    // Real checkout, so the abbreviated SHA must uniquely resolve.
    const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const path = join(dir, 'audit.json');
    const report = { ...sample('pass'), base_ref: currentHead, head_sha: currentHead.slice(0, 7),
      details: '##[error]untrusted diagnostic\n::error::untrusted diagnostic' };
    writeFileSync(path, JSON.stringify(report));
    // A directory cannot be appended to as a file, reliably including as root.
    const run = spawnSync(process.execPath, [script, path, '0', currentHead, currentHead], {
      encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /## Fallow: Clean/);
    assert.match(run.stdout, /::warning::Could not write Fallow job summary/);
    const stop = run.stdout.match(/::stop-commands::([0-9a-f-]+)\n/);
    assert.ok(stop);
    const jsonStart = stop.index + stop[0].length;
    const resume = run.stdout.indexOf('\n::' + stop[1] + '::', jsonStart);
    assert.ok(resume > jsonStart);
    assert.match(run.stdout.slice(jsonStart, resume), /untrusted diagnostic/);

    const error = spawnSync(process.execPath, [script, path, '2', currentHead, currentHead], {
      encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir },
    });
    assert.equal(error.status, 2, error.stderr);
    assert.match(error.stdout, /## Fallow: Audit execution error/);
    assert.match(error.stdout, /::error::Fallow exited with status 2/);

    // A matching prefix for a fictitious commit must not be considered valid.
    report.base_ref = base;
    report.head_sha = head.slice(0, 7);
    writeFileSync(path, JSON.stringify(report));
    const unresolved = spawnSync(process.execPath, [script, path, '0', base, head], { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir } });
    assert.equal(unresolved.status, 2);
    assert.match(unresolved.stdout, /does not uniquely resolve/);

    report.base_ref = currentHead;
    report.head_sha = currentHead.slice(0, 7);
    for (const [index, contents] of ['', '{', JSON.stringify(report).slice(0, -1)].entries()) {
      const invalid = join(dir, 'invalid-' + index + '.json');
      const artifact = join(dir, 'invalid-artifact-' + index + '.json');
      writeFileSync(invalid, contents);
      const run = spawnSync(process.execPath, [script, invalid, '0', currentHead, currentHead, artifact], {
        encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir },
      });
      assert.equal(run.status, 2, run.stderr);
      assert.match(run.stdout, /Audit execution error/);
      assert.equal(existsSync(artifact), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('CLI logs captured tool diagnostics with workflow commands disabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-diag-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const input = join(dir, 'audit.json');
  const output = join(dir, 'artifact.json');
  const diagnostics = join(dir, 'stderr.txt');
  const env = { ...process.env, GITHUB_STEP_SUMMARY: join(dir, 'test-summary.md') };
  try {
    writeFileSync(input, JSON.stringify({ ...sample('pass'), base_ref: currentHead, head_sha: currentHead.slice(0, 7) }));
    writeFileSync(diagnostics, 'some message\n::error::untrusted diagnostic\n');
    const run = spawnSync(process.execPath, [script, input, '0', currentHead, currentHead, output, diagnostics], { encoding: 'utf8', env });
    assert.equal(run.status, 0);
    const stop = run.stdout.match(/::stop-commands::([0-9a-f-]+)\n/);
    assert.ok(stop);
    const diagStart = stop.index + stop[0].length;
    const resume = run.stdout.indexOf('\n::' + stop[1] + '::', diagStart);
    assert.ok(resume > diagStart);
    assert.match(run.stdout.slice(diagStart, resume), /::error::untrusted diagnostic/);
    assert.doesNotMatch(run.stdout.slice(0, stop.index), /::error::untrusted diagnostic/);
    assert.doesNotMatch(run.stdout.slice(resume), /::error::untrusted diagnostic/);
    const missing = spawnSync(process.execPath, [script, input, '0', currentHead, currentHead, join(dir, 'missing-output.json'), join(dir, 'missing-stderr')], { encoding: 'utf8', env });
    assert.equal(missing.status, 2);
    assert.equal(existsSync(join(dir, 'missing-output.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('structured artifact and examples are bounded, attributed, and command-safe', () => {
  const report = sample('warn');
  report.version = '3.59.1';
  report.complexity = { ...report.complexity, findings: [
    { introduced: false, attribution: 'inherited', path: 'src/inherited.js', name: 'inherited' },
    { introduced: false, attribution: 'worsened', path: 'src/a.js', line: 4, name: 'f\n::error::bad`', raw: 'SECRET_FRAGMENT' },
    ...Array.from({ length: 210 }, (_, i) => ({ introduced: true, path: 'src/b.js', line: i + 1, name: 'newFn' + i })),
  ] };
  report.duplication = { ...report.duplication, clone_groups: [{ introduced: true, instances: [{ file: 'src/c.js', start_line: 3, fragment: 'SECRET_FRAGMENT' }] }] };
  report.dead_code = { ...report.dead_code, unused_files: [{ introduced: true, path: 'src/unused.js', actions: ['SECRET_FRAGMENT'] }] };
  const result = classifyAudit(report, 0, base, head);
  const artifact = artifactReport(result, base, head);
  assert.equal(artifact.head_sha, head);
  assert.equal(artifact.fallow_version, '3.59.1');
  assert.equal(artifact.verdict, 'warn');
  assert.equal(artifact.findings.length, 200);
  assert.equal(artifact.findings_truncated, true);
  assert.equal(artifact.findings[0].attribution, 'worsened');
  assert.equal(artifact.findings[0].path, 'src/a.js');
  assert.doesNotMatch(JSON.stringify(artifact), /SECRET_FRAGMENT|::error::|src\/inherited/);
  const summary = summarize(result);
  assert.equal(summary.match(/^- (?:Worsened|Introduced) complexity:/gm).length, 10);
  assert.doesNotMatch(summary, /SECRET_FRAGMENT|::error::|src\/inherited/);
});

test('v4 identity projection includes introduced architecture findings and skips invalid identities', () => {
  const fixture = realFixture('fallow-v4-audit.json');
  const report = structuredClone(fixture.report);
  report.architecture.findings = [
    { rule: 'boundary-violation', introduced: true, location: { path: 'src/a.js', line: 3 } },
    { rule: 'circular-dependency', details: { introduced: true, path: 'src/b.js', line: 8 } },
    { rule: 'inherited-rule', introduced: false, location: { path: 'src/c.js', line: 2 } },
    { rule: 'missing-path', introduced: true },
    { rule: 7, introduced: true, location: { path: 'src/d.js', line: 4 } },
  ];
  report.architecture.summary.total_findings = report.architecture.findings.length;
  report.summary.total_findings = report.architecture.findings.length;
  const result = classifyAudit(report, fixture.process_status, fixture.expected_base_sha,
    fixture.expected_head_sha, '4.0.1', 'enabled');
  assert.equal(result.exit, 0);
  const artifact = artifactReport(result, fixture.expected_base_sha, fixture.expected_head_sha);
  assert.deepEqual(artifact.findings.map(finding => [finding.kind, finding.rule, finding.path]), [
    ['architecture', 'boundary-violation', 'src/a.js'],
    ['architecture', 'circular-dependency', 'src/b.js'],
  ]);
  assert.equal(artifact.attribution.architecture_introduced, 4);
  assert.equal(artifact.attribution.architecture_inherited, 1);
});

function addFixtureCaseFiles(context, fixture) {
  if (fixture.orphan) writeFileSync(context.path('src/unused.js'), 'export const unused = 1;\n');
  for (const [file, source] of Object.entries(fixture.extraFiles ?? {})) {
    mkdirSync(join(context.dir, file.slice(0, file.lastIndexOf('/'))), { recursive: true });
    writeFileSync(context.path(file), source);
  }
}

function assertFixtureSpecificIdentities(fixture, retained, report) {
  if (fixture.label === 'architecture') {
    assert.ok(report.architecture.findings.some(finding => finding.rule === 'circular-dependency'));
    assert.ok(retained.findings.some(finding => finding.kind === 'architecture' && finding.rule === 'circular-dependency'));
  }
  if (fixture.label === 'fail') {
    assert.ok(retained.findings.some(finding => finding.kind === 'dead_code' && finding.path === 'src/unused.js'));
  }
  if (fixture.expected === 'warn') {
    assert.ok(retained.findings.some(finding => finding.attribution === 'worsened' && finding.name === 'choose'));
  }
}

function runFixtureCase(context, baseRef, fixture) {
  context.git('checkout', '--detach', baseRef);
  addFixtureCaseFiles(context, fixture);
  const headRef = context.commit(fixture.label, fixture.source);
  const run = context.audit(baseRef);
  assert.equal(run.status, fixture.status, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.verdict, fixture.expected);
  assert.equal(report.version, context.expectedVersion);

  const input = context.path(fixture.label + '.json');
  const output = context.path(fixture.label + '-artifact.json');
  writeFileSync(input, run.stdout);
  const classified = context.runReporter(input, run.status, baseRef, headRef, output);
  assert.equal(classified.status, 0, classified.stderr);
  const retained = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(retained.schema_version, 2);
  assert.equal(retained.verdict, fixture.expected);
  assert.equal(retained.base_ref, baseRef);
  assert.equal(retained.head_sha, headRef);
  assertFixtureSpecificIdentities(fixture, retained, report);
  // Retention errors fail even when the underlying audit is valid.
  assert.equal(context.runReporter(input, run.status, baseRef, headRef, output).status, 2);
}

function verifyMalformedFixtureReport(context, baseRef) {
  const invalid = context.audit('not-a-valid-ref');
  assert.equal(invalid.status, 2);
  const malformed = context.path('malformed.json');
  const invalidArtifact = context.path('invalid-artifact.json');
  const headRef = context.git('rev-parse', 'HEAD');
  writeFileSync(malformed, '{broken');
  assert.equal(context.runReporter(malformed, 0, baseRef, headRef, invalidArtifact).status, 2);
  assert.equal(context.runReporter(malformed, invalid.status, baseRef, headRef, invalidArtifact).status, 2);
  assert.equal(existsSync(invalidArtifact), false);
}

function createRealFixtureContext({ dir, script, fallow, expectedVersion }) {
  const path = name => join(dir, name);
  const diagnostics = path('diagnostics.txt');
  const env = { ...process.env, GITHUB_STEP_SUMMARY: path('summary.md') };
  const git = (...args) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const commit = (name, source) => {
    writeFileSync(path('src/index.js'), source);
    git('add', 'src');
    git('commit', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  const audit = ref => spawnSync(process.execPath,
    [fallow, 'audit', '--base', ref, '--gate', 'new-only', '--format', 'json'],
    { cwd: dir, encoding: 'utf8', env });
  const runReporter = (input, status, baseRef, headRef, artifact) =>
    spawnSync(process.execPath, [script, input, String(status), baseRef, headRef, artifact,
      diagnostics, expectedVersion, 'enabled'], { cwd: dir, encoding: 'utf8', env });
  return { dir, path, git, commit, audit, runReporter, diagnostics, expectedVersion };
}

test('real locked Fallow audits verify clean, warnings, findings and execution errors in a disposable Git fixture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-real-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  const fallow = fileURLToPath(new URL('../node_modules/fallow/bin/fallow', import.meta.url));
  const expectedVersion = JSON.parse(readFileSync(new URL('../node_modules/fallow/package.json', import.meta.url), 'utf8')).version;
  const context = createRealFixtureContext({ dir, script, fallow, expectedVersion });
  const existing = [
    'function choose(x) {',
    ...Array.from({ length: 4 }, (_, i) => '  if (x === ' + i + ') return ' + i + ';'),
    '  return -1;',
    '}',
    'console.log(choose(Number(process.argv[2])));',
    '',
  ].join('\n');
  try {
    context.git('init', '-q');
    context.git('config', 'user.email', 'test@example.test');
    context.git('config', 'user.name', 'Fallow fixture');
    mkdirSync(context.path('src'));
    mkdirSync(context.path('node_modules')); // no fixture dependencies
    writeFileSync(context.path('package.json'), JSON.stringify({ name: 'audit-fixture', private: true, type: 'module', main: 'src/index.js' }));
    writeFileSync(context.path('.fallowrc.json'), JSON.stringify({ entry: ['src/index.js'], health: { maxCognitive: 3, maxCyclomatic: 3 } }));
    writeFileSync(context.diagnostics, '');
    context.git('add', 'package.json', '.fallowrc.json');
    const baseRef = context.commit('base', existing);

    const cases = [
      { label: 'clean', expected: 'pass', status: 0, source: existing.replace('console.log', 'console.info') },
      { label: 'warn', expected: 'warn', status: 0, source: existing.replace('  return -1;', '  if (x === 4) return 4;\n  return -1;') },
      { label: 'fail', expected: 'fail', status: 1, source: existing, orphan: true },
      { label: 'architecture', expected: 'fail', status: 1,
        source: 'import { a } from "./a.js";\nconsole.log(a());\n',
        extraFiles: { 'src/a.js': 'import { b } from "./b.js"; export const a = () => b();\n',
          'src/b.js': 'import { a } from "./a.js"; export const b = () => a();\n' } },
    ];
    for (const fixture of cases) runFixtureCase(context, baseRef, fixture);
    verifyMalformedFixtureReport(context, baseRef);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
