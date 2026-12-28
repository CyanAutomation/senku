import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const count = value => Number.isSafeInteger(value) && value >= 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha = /^[0-9a-f]{40}$/;
const supportedVersions = new Set(['3.59.1', '4.0.1']);
const v4ComplexityRules = new Set([
  'high-cyclomatic-complexity', 'high-cognitive-complexity', 'high-crap-score', 'long-file',
]);

function matchesHead(value, head) {
  return typeof value === 'string' && /^[0-9a-f]{7,40}$/.test(value) && head.startsWith(value);
}

function objectList(value) {
  return Array.isArray(value) && value.every(record);
}

function diagnosticsList(value) {
  return Array.isArray(value) && value.every(diagnostic => record(diagnostic)
    && typeof diagnostic.kind === 'string');
}

function hasExpectedSchema(report, version) {
  if (version === '3.59.1') return report.version === version
    && report.schema_version === 15 && report.protocol_version === undefined;
  return report.version === version && report.protocol_version === 1 && report.schema_version === 1;
}

function hasV3DeadCode(section) {
  return [record(section), section?.schema_version === 13, count(section?.total_issues),
    record(section?.summary), diagnosticsList(section?.workspace_diagnostics)].every(Boolean);
}

function hasV3Complexity(section) {
  return [record(section), section?.schema_version === 14, objectList(section?.findings),
    record(section?.summary), record(section?.vital_signs)].every(Boolean);
}

function hasV3Duplication(section) {
  return [record(section), section?.schema_version === 10, objectList(section?.clone_groups),
    record(section?.stats)].every(Boolean);
}

function hasV3Sections(report) {
  return [hasV3DeadCode(report.dead_code), hasV3Complexity(report.complexity),
    hasV3Duplication(report.duplication)].every(Boolean);
}

function hasV4Section(section) {
  return record(section) && section.schema_version === 1 && objectList(section.findings)
    && record(section.summary) && section.summary.total_findings === section.findings.length;
}

function hasV4HealthSections(health) {
  return Array.isArray(health?.sections) && health.sections.includes('complexity')
    && health.sections.includes('vital-signs');
}

function hasV4StylingScope(health, stylingMode) {
  const hasCss = health.sections.includes('css');
  return (stylingMode === 'enabled' && hasCss) || (stylingMode === 'disabled' && !hasCss);
}

function hasV4Health(report, stylingMode) {
  const health = report.health;
  return hasV4Section(health) && hasV4HealthSections(health)
    && hasV4StylingScope(health, stylingMode);
}

function hasV4Summary(summary) {
  return [record(summary), count(summary?.total_findings), record(summary?.by_rule),
    summary?.dead_code_skipped !== true, summary?.complexity_skipped !== true,
    summary?.duplication_skipped !== true].every(Boolean);
}

function hasV4SkippedChecks(skipped) {
  return skipped === undefined || (Array.isArray(skipped) && skipped.length === 0);
}

function hasV4Sections(report, stylingMode) {
  return [
    hasV4Section(report.dead_code), hasV4Health(report, stylingMode),
    hasV4Section(report.duplication), hasV4Section(report.architecture),
    hasV4Summary(report.summary), report.base_snapshot_skipped !== true,
    hasV4SkippedChecks(report.skipped), diagnosticsList(report.workspace_diagnostics),
    Number.isSafeInteger(report.exit_code),
  ].every(Boolean);
}

function hasRequiredSections(report, version, stylingMode) {
  return version === '3.59.1' ? hasV3Sections(report) : hasV4Sections(report, stylingMode);
}

function isAudit(report, base, head, version, stylingMode) {
  if (!record(report) || !supportedVersions.has(version)) return false;
  return [
    report.kind === 'audit',
    report.command === 'audit',
    hasExpectedSchema(report, version),
    hasRequiredSections(report, version, stylingMode),
    ['pass', 'warn', 'fail'].includes(report.verdict),
    count(report.changed_files_count) && report.changed_files_count > 0,
    report.base_ref === base,
    matchesHead(report.head_sha, head),
    record(report.attribution) && report.attribution.gate === 'new-only',
  ].every(Boolean);
}

function hasValidAttribution(attribution, version, stylingMode) {
  if (!record(attribution)) return false;
  const coreCounts = ['dead_code', 'complexity', 'duplication'].every(key =>
    ['introduced', 'inherited'].every(suffix => count(attribution[key + '_' + suffix])));
  if (!coreCounts) return false;
  if (version === '3.59.1') return true;
  const migrationCounts = ['invalid_suppression_marker', 'invalid_threshold_override'].every(key =>
    ['introduced', 'inherited'].every(suffix => count(attribution[key + '_' + suffix])));
  const stylingCounts = stylingMode === 'disabled'
    || ['introduced', 'inherited'].every(suffix => count(attribution['styling_' + suffix]));
  return migrationCounts && stylingCounts;
}

function isGateOutcome(outcome) {
  return record(outcome) && ['pass', 'warn', 'fail', 'skipped'].includes(outcome.status)
    && typeof outcome.enforced === 'boolean';
}

function hasConsistentGates(report, status, version) {
  const gates = report.gate_outcomes;
  if (!record(gates) || !Object.values(gates).every(isGateOutcome)) return false;
  const verdictGate = gates['audit-verdict'];
  const additionalFailure = Object.entries(gates).some(([key, outcome]) =>
    key !== 'audit-verdict' && ['fail', 'skipped'].includes(outcome.status) && outcome.enforced);
  return [
    status === (report.verdict === 'fail' ? 1 : 0),
    version !== '4.0.1' || report.exit_code === status,
    verdictGate?.status === report.verdict,
    verdictGate?.enforced === true,
    !additionalFailure,
  ].every(Boolean);
}

export function classifyAudit(report, status, base, head, expectedVersion = '3.59.1', stylingMode = 'enabled') {
  const error = reason => ({ label: 'Audit execution error', reason, exit: 2 });
  if (status !== 0 && status !== 1) return error('Fallow exited with status ' + (Number.isSafeInteger(status) ? status : 'unknown') + '.');
  if (!sha.test(base) || !sha.test(head)) return error('Invalid comparison SHA.');
  if (!['enabled', 'disabled'].includes(stylingMode) || !isAudit(report, base, head, expectedVersion, stylingMode)) {
    return error('Invalid or incomplete changed-code audit JSON or unexpected Fallow version.');
  }
  if (!hasValidAttribution(report.attribution, expectedVersion, stylingMode)) return error('Missing or invalid finding attribution.');
  if (hasDegradedAnalysis(report, expectedVersion)) return error('Fallow reported degraded analysis; the audit is unverified.');
  if (!hasConsistentGates(report, status, expectedVersion)) return error('Fallow exit status or analysis gates disagree with the audit verdict.');
  return {
    label: { pass: 'Clean', warn: 'Warnings', fail: 'Introduced findings' }[report.verdict],
    reason: { pass: 'No counted findings in the audited scope.', warn: 'Advisory warnings require review.', fail: 'Introduced findings require review (advisory, not a merge gate).' }[report.verdict],
    exit: 0,
    report,
    version: expectedVersion,
    stylingMode,
  };
}

const list = value => Array.isArray(value) ? value : [];

function hasDegradedAnalysis(report, version) {
  const diagnostics = version === '4.0.1'
    ? report.workspace_diagnostics
    : report.dead_code?.workspace_diagnostics;
  return list(diagnostics)
    .some(diagnostic => diagnostic?.degrades_analysis === true);
}
const maxExamples = 10;
const maxArtifactFindings = 200;
const attributionCounts = [
  'dead_code_introduced', 'dead_code_inherited',
  'complexity_introduced', 'complexity_inherited', 'complexity_worsened',
  'duplication_introduced', 'duplication_inherited', 'duplication_demoted',
  'invalid_suppression_marker_introduced', 'invalid_suppression_marker_inherited',
  'invalid_threshold_override_introduced', 'invalid_threshold_override_inherited',
  'styling_introduced', 'styling_inherited', 'diff_risk_introduced',
];

// Encode punctuation/control characters rather than letting PR-controlled
// identifiers inject Markdown or workflow commands.
function displayIdentifier(value) {
  if (typeof value !== 'string' || !value) return 'unknown';
  return value.slice(0, 160).replace(/[^A-Za-z0-9_./ -]/gu,
    character => '\\u{' + character.codePointAt(0).toString(16) + '}');
}

function location(file, line) {
  return { path: displayIdentifier(file), line: count(line) ? line : null };
}

function formatLocation({ path, line }) {
  return '`' + path + (line === null ? '' : ':' + line) + '`';
}

function* v3ComplexityIdentities(report) {
  for (const finding of list(report.complexity?.findings)) {
    if (finding?.introduced === true || finding?.attribution === 'worsened') {
      yield {
        kind: 'complexity',
        attribution: finding.attribution === 'worsened' ? 'worsened' : 'introduced',
        name: displayIdentifier(finding.name),
        ...location(finding.path, finding.line),
      };
    }
  }
}

function* v3DuplicationIdentities(report) {
  for (const group of list(report.duplication?.clone_groups)) {
    if (group?.introduced !== true) continue;
    const locations = list(group.instances).filter(instance => typeof instance?.file === 'string').slice(0, 2);
    if (locations.length) {
      yield { kind: 'duplication', attribution: 'introduced', locations: locations.map(instance =>
        location(instance.file, instance.start_line)) };
    }
  }
}

function* v3DeadCodeIdentities(report) {
  for (const [rule, issues] of Object.entries(record(report.dead_code) ? report.dead_code : {})) {
    for (const issue of list(issues)) {
      if (issue?.introduced !== true || typeof (issue.path ?? issue.file) !== 'string') continue;
      yield {
        kind: 'dead_code', attribution: 'introduced', rule: displayIdentifier(rule),
        ...location(issue.path ?? issue.file, issue.line),
      };
    }
  }
}

function v4Details(finding) {
  return record(finding?.details) ? finding.details : {};
}

function v4FindingLocation(finding, details) {
  const value = record(finding?.location) ? finding.location : {};
  return location(value.path ?? details.path, value.line ?? details.line);
}

function v4Severity(finding, details) {
  return typeof finding?.severity === 'string' ? displayIdentifier(finding.severity)
    : typeof details.effective_severity === 'string' ? displayIdentifier(details.effective_severity)
      : null;
}

function* v4ComplexityIdentities(report) {
  for (const finding of list(report.health?.findings)) {
    const details = v4Details(finding);
    const attribution = details.attribution === 'worsened' ? 'worsened'
      : details.introduced === true ? 'introduced' : null;
    if (!v4ComplexityRules.has(finding?.rule) || attribution === null) continue;
    yield {
      kind: 'complexity', attribution,
      rule: displayIdentifier(finding.rule),
      name: displayIdentifier(details.name ?? finding.rule),
      ...v4FindingLocation(finding, details),
      severity: v4Severity(finding, details),
    };
  }
}

function* v4DuplicationIdentities(report) {
  for (const finding of list(report.duplication?.findings)) {
    const details = v4Details(finding);
    if (finding?.rule !== 'code-duplication' || details.introduced !== true) continue;
    const locations = list(details.instances).filter(instance => record(instance)
      && typeof instance.file === 'string').slice(0, 2).map(instance => location(instance.file, instance.start_line));
    if (locations.length) {
      yield { kind: 'duplication', attribution: 'introduced', locations, severity: v4Severity(finding, details) };
    }
  }
}

function v4CodeIdentity(finding, kind) {
  const details = v4Details(finding);
  const reportedLocation = record(finding?.location) ? finding.location.path : undefined;
  const path = reportedLocation ?? details.path;
  const introduced = finding?.introduced === true || details.introduced === true;
  const validIdentity = [introduced, typeof finding?.rule === 'string', typeof path === 'string'];
  if (!validIdentity.every(Boolean)) return null;
  return {
    kind, attribution: 'introduced', rule: displayIdentifier(finding.rule),
    ...v4FindingLocation(finding, details), severity: v4Severity(finding, details),
  };
}

function* v4CodeIdentities(report, section, kind) {
  for (const finding of list(report[section]?.findings)) {
    const identity = v4CodeIdentity(finding, kind);
    if (identity) yield identity;
  }
}

function architectureCounts(report) {
  const findings = list(report.architecture?.findings).filter(record);
  return {
    introduced: findings.filter(finding => finding.introduced === true
      || v4Details(finding).introduced === true).length,
    inherited: findings.filter(finding => finding.introduced === false
      || v4Details(finding).introduced === false).length,
  };
}

function* findingIdentities(report, version) {
  if (version === '3.59.1') {
    yield* v3ComplexityIdentities(report);
    yield* v3DuplicationIdentities(report);
    yield* v3DeadCodeIdentities(report);
    return;
  }
  yield* v4ComplexityIdentities(report);
  yield* v4DuplicationIdentities(report);
  yield* v4CodeIdentities(report, 'dead_code', 'dead_code');
  yield* v4CodeIdentities(report, 'architecture', 'architecture');
}

function formatFinding(finding) {
  switch (finding.kind) {
    case 'complexity':
      return (finding.attribution === 'worsened' ? 'Worsened' : 'Introduced')
        + ' complexity: ' + formatLocation(finding) + ' — `' + finding.name + '`';
    case 'duplication':
      return 'Introduced duplication: ' + finding.locations.map(formatLocation).join(' and ');
    case 'dead_code':
      return 'Introduced dead code (`' + finding.rule + '`): ' + formatLocation(finding);
    case 'architecture':
      return 'Introduced architecture finding (`' + finding.rule + '`): ' + formatLocation(finding);
  }
}

// Retain a bounded structured projection rather than copying source fragments,
// arbitrary diagnostics or suggested commands into a downloadable artifact.
export function artifactReport(result, base, head) {
  const { report } = result;
  if (!report) throw new Error('Cannot retain an invalid audit.');
  const findings = [];
  let truncated = false;
  for (const finding of findingIdentities(report, result.version ?? report.version)) {
    if (findings.length === maxArtifactFindings) {
      truncated = true;
      break;
    }
    findings.push(finding);
  }
  const attribution = Object.fromEntries(attributionCounts.filter(key => count(report.attribution[key]))
    .map(key => [key, report.attribution[key]]));
  if (result.version === '4.0.1') {
    const architecture = architectureCounts(report);
    attribution.architecture_introduced = architecture.introduced;
    attribution.architecture_inherited = architecture.inherited;
  }
  return {
    kind: 'fallow-ci-audit-summary', schema_version: 2,
    adapter: result.version === '3.59.1' ? 'fallow-3.59.1-schema-15' : 'fallow-4.0.1-protocol-1-schema-1',
    source_protocol_version: report.protocol_version ?? null,
    source_schema_version: report.schema_version,
    styling_mode: result.version === '4.0.1' ? result.stylingMode : null,
    fallow_version: report.version,
    verdict: report.verdict, base_ref: base, head_sha: head,
    changed_files_count: report.changed_files_count,
    attribution,
    findings, findings_truncated: truncated,
  };
}

function formatMeasured(attribution, key, suffix) {
  const value = attribution[key + '_' + suffix];
  return count(value) ? value : 'Not reported';
}

function appendAnalysisTable(lines, result) {
  const { attribution } = result.report;
  const analyses = [['dead_code', 'Dead code'], ['complexity', 'Complexity'],
    ['duplication', 'Duplication'], ['styling', 'Styling']];
  lines.push('', '| Analysis | Introduced | Inherited |', '| --- | ---: | ---: |');
  for (const [key, label] of analyses) {
    lines.push('| ' + label + ' | ' + formatMeasured(attribution, key, 'introduced')
      + ' | ' + formatMeasured(attribution, key, 'inherited') + ' |');
  }
  if (result.version === '4.0.1') {
    const architecture = architectureCounts(result.report);
    lines.push('| Architecture | ' + architecture.introduced + ' | ' + architecture.inherited + ' |');
  }
}

function appendReportMetrics(lines, attribution) {
  if (count(attribution.complexity_worsened)) {
    lines.push('', 'Worsened complexity: ' + attribution.complexity_worsened);
  }
  if (count(attribution.diff_risk_introduced)) {
    lines.push('', 'Introduced diff risks: ' + attribution.diff_risk_introduced);
  }
}

function appendFindingExamples(lines, result) {
  const examples = [];
  const version = result.version ?? result.report.version;
  for (const finding of findingIdentities(result.report, version)) {
    if (examples.length === maxExamples) break;
    examples.push('- ' + formatFinding(finding));
  }
  if (examples.length) lines.push('', 'Examples of introduced or worsened findings (up to 10):', '', ...examples);
}

export function summarize(result) {
  const lines = ['## Fallow: ' + result.label, '', result.reason];
  if (!result.report) return lines.join('\n') + '\n';
  const { attribution, changed_files_count } = result.report;
  lines.push('', 'Changed files: ' + changed_files_count);
  appendAnalysisTable(lines, result);
  appendReportMetrics(lines, attribution);
  appendFindingExamples(lines, result);
  lines.push('', 'See the audit log for all findings and the CI artifact for bounded structured finding identities; inherited debt is not a merge gate.');
  return lines.join('\n') + '\n';
}

function hasUniqueHead(prefix, expected) {
  try {
    // Both supported report versions may abbreviate the SHA. Require it to
    // identify exactly the checked-out commit, not merely share a prefix.
    const matches = execFileSync('git', ['rev-parse', '--disambiguate=' + prefix],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return matches === expected;
  } catch {
    return false;
  }
}

function logSummary(summary) {
  console.log(summary);
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  try {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  } catch {
    console.log('::warning::Could not write Fallow job summary; verdict preserved in the audit log.');
  }
}

function logProtected(value) {
  // Disable workflow commands for PR-controlled paths/messages in raw output.
  const token = randomUUID();
  console.log('::stop-commands::' + token);
  try {
    console.log(value);
  } finally {
    console.log('::' + token + '::');
  }
}

function validatedResult(file, status, base, head, expectedVersion, stylingMode) {
  let report;
  try { report = JSON.parse(readFileSync(file, 'utf8')); } catch { /* classify incomplete output */ }
  const result = classifyAudit(report, /^\d+$/.test(status ?? '') ? Number(status) : 2,
    base, head, expectedVersion, stylingMode);
  if (result.report && !hasUniqueHead(result.report.head_sha, head)) {
    return { label: 'Audit execution error', reason: 'Reported head SHA does not uniquely resolve to the expected commit.', exit: 2 };
  }
  return result;
}

function retainArtifact(result, artifact, base, head) {
  if (!result.report || !artifact) return result;
  try {
    // Only validated, exact-head reports are retained. An existing path is
    // not overwritten, since it might contain stale or untrusted content.
    writeFileSync(artifact, JSON.stringify(artifactReport(result, base, head), null, 2) + '\n', {
      mode: 0o600, flag: 'wx',
    });
    return result;
  } catch {
    return { label: 'Audit execution error', reason: 'Cannot retain validated audit report.', exit: 2 };
  }
}

function logDiagnostics(file) {
  if (!file) return true;
  try {
    const diagnostics = readFileSync(file, 'utf8');
    if (diagnostics) logProtected(diagnostics);
    return true;
  } catch {
    return false;
  }
}

function main() {
  const [file, status, base, head, artifact, diagnostics, expectedVersion = '3.59.1', stylingMode = 'enabled'] = process.argv.slice(2);
  const result = logDiagnostics(diagnostics)
    ? retainArtifact(validatedResult(file, status, base, head, expectedVersion, stylingMode), artifact, base, head)
    : { label: 'Audit execution error', reason: 'Cannot read audit diagnostics.', exit: 2 };
  logSummary(summarize(result));
  if (result.report) logProtected(JSON.stringify(result.report, null, 2));
  if (result.exit) console.log('::error::' + result.reason);
  else if (result.label !== 'Clean') console.log('::warning::Fallow ' + result.label + '. Review the audit report.');
  process.exitCode = result.exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
