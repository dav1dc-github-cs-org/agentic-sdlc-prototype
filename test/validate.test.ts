import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';
import { blockerSchema } from '../src/contracts.ts';
import { alignLines, coverageFailures, hiddenLines, relocatedLines, replay, runTestSuite, ScannerFailure, validateAudit,
  validateCoverage, validateHiddenLines, validateSarif, validateSecrets, validateTests } from '../src/validate.ts';
import { deployedPolicy, policy } from './policy.ts';

const coverage = (lines: number, branches: number) => ({ total: { lines: { pct: lines }, branches: { pct: branches } } });

test('coverage must meet fixed thresholds and cannot regress against the baseline', () => {
  assert.doesNotThrow(() => validateCoverage(coverage(85, 75), coverage(90, 80), policy));
  assert.throws(() => validateCoverage(coverage(90, 80), coverage(85, 75), policy), /regressed/);
  assert.throws(() => validateCoverage(coverage(60, 50), coverage(79, 75), policy), /below/);
  assert.throws(() => validateCoverage({}, coverage(90, 80), policy));
  assert.throws(() => validateCoverage(coverage(90, 80), coverage(NaN, 80), policy));
  assert.deepEqual(coverageFailures(coverage(90, 80), coverage(70, 75), policy).map(item => item.metric), ['lines', 'branches']);
});

// Real compiler and runner output: the parsers must follow the formats that the pinned toolchain prints.
function project(directory: string, files: Record<string, string>): string {
  for (const [path, content] of Object.entries({ 'package.json': '{"type":"module"}', 'tsconfig.json': JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, noUncheckedIndexedAccess: true, module: 'nodenext', target: 'es2022',
      allowImportingTsExtensions: true }, include: ['src'] }), ...files })) {
    mkdirSync(join(directory, path, '..'), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  return directory;
}
const baselineTest = 'import assert from "node:assert/strict"; import test from "node:test"; import { cut } from "../src/text/cut.ts";\n' +
  'test("short", () => assert.equal(cut("ab", 5), "ab"));\ntest("long", () => assert.equal(cut("abcdef", 3), "abc"));\n';
const baselineFiles = { 'test/cut.test.ts': baselineTest,
  'src/text/cut.ts': 'export function cut(text: string, max: number): string {\n  return text.length <= max ? text : text.slice(0, max);\n}\n' };
// The type checker requires the fallback, but no input reaches it: the pilot's uncovered branch.
const unreachable = { 'test/cut.test.ts': `${baselineTest}test("words", () => assert.equal(cut("ab cd", 3), "ab"));\n`,
  'src/text/cut.ts': 'export function cut(text: string, max: number): string {\n  const chars = [...text];\n' +
    '  if (chars.length <= max) return text;\n  for (let i = max; i > 0; i -= 1) {\n' +
    '    if (/\\s/u.test(chars[i] ?? "")) return chars.slice(0, i).join("");\n  }\n  return chars.slice(0, max).join("");\n}\n' };
const failure = (action: () => unknown) => {
  try { action(); } catch (error) { return error; }
  assert.fail('Expected the check to fail');
};
// runTestSuite echoes the output of each child process. In CI, the tsc problem matcher of setup-node reads an echoed
// fixture type error as an error annotation on this repository, so a fixture with type errors runs without the echo.
const quietly = <T>(action: () => T): T => {
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try { return action(); } finally { process.stdout.write = write; }
};

test('dependency audit cannot pass, and its findings name the lockfile and each high or critical advisory', () => {
  assert.doesNotThrow(() => validateAudit({ metadata: { vulnerabilities: { high: 0, critical: 0 } } }));
  // Shaped like npm 11 output: a dependent names the vulnerable package as a string, and only advisories are findings.
  const advisory = (source: number, severity: string, id: string, title: string, range: string) => ({ source, name: 'cross-spawn',
    dependency: 'cross-spawn', title, url: `https://github.com/advisories/${id}`, severity, cwe: [], cvss: { score: 0 }, range });
  const fix = { name: 'c8', version: '13.0.0', isSemVerMajor: true };
  const report = { auditReportVersion: 2, vulnerabilities: {
    'cross-spawn': { name: 'cross-spawn', severity: 'critical', isDirect: false, effects: ['foreground-child'], range: '7.0.0 - 7.1.0',
      nodes: ['node_modules/cross-spawn'], fixAvailable: fix, via: [
        advisory(1, 'high', 'GHSA-3xgq-45jj-v275', 'Regular Expression Denial of Service (ReDoS) in cross-spawn', '>=7.0.0 <7.0.5'),
        advisory(2, 'critical', 'GHSA-ghv9-86vm-4v8m', 'Command injection\nwhen spawning batch files', '>=7.0.0 <7.1.0'),
        advisory(3, 'moderate', 'GHSA-2222-3333-4444', 'A moderate finding', '<8.0.0')] },
    'foreground-child': { name: 'foreground-child', severity: 'critical', isDirect: false, via: ['cross-spawn'], effects: ['c8'],
      range: '3.0.0 - 3.3.1', nodes: ['node_modules/foreground-child'], fixAvailable: fix },
    'brace-expansion': { name: 'brace-expansion', severity: 'high', isDirect: true, effects: [], range: '<2.0.2',
      nodes: ['node_modules/brace-expansion'], fixAvailable: false,
      via: [{ source: 4, name: 'brace-expansion', title: 'Unbounded expansion', severity: 'high', range: '<2.0.2' }] },
  }, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 2, total: 3 } } };
  const found = failure(() => validateAudit(report));
  assert.ok(found instanceof ScannerFailure);
  assert.deepEqual(blockerSchema.parse(found.blocker), found.blocker);
  assert.deepEqual([found.blocker.category, found.blocker.scope, found.blocker.paths], ['candidate_defect', 'repository', ['package-lock.json']]);
  assert.deepEqual(found.blocker.diagnostics.map(({ tool, ruleId, path }) => [tool, ruleId, path]), [
    ['audit', 'GHSA-ghv9-86vm-4v8m', 'package-lock.json'], ['audit', 'npm-advisory-4', 'package-lock.json'],
    ['audit', 'GHSA-3xgq-45jj-v275', 'package-lock.json']]);
  assert.equal(found.message, 'Dependency audit found 3 packages with high or critical vulnerabilities in package-lock.json\n' +
    'critical GHSA-ghv9-86vm-4v8m in cross-spawn >=7.0.0 <7.1.0 at node_modules/cross-spawn: Command injection when spawning ' +
    'batch files; the fix requires c8@13.0.0, a major version change\n' +
    'high npm-advisory-4 in brace-expansion <2.0.2 at node_modules/brace-expansion: Unbounded expansion; no fix is available\n' +
    'high GHSA-3xgq-45jj-v275 in cross-spawn >=7.0.0 <7.0.5 at node_modules/cross-spawn: Regular Expression Denial of Service ' +
    '(ReDoS) in cross-spawn; the fix requires c8@13.0.0, a major version change');
  const shrinkwrap = failure(() => validateAudit(report, 'npm-shrinkwrap.json'));
  assert.ok(shrinkwrap instanceof ScannerFailure);
  assert.deepEqual(shrinkwrap.blocker.paths, ['npm-shrinkwrap.json']);
  const summary = failure(() => validateAudit({ metadata: { vulnerabilities: { high: 1, critical: 0 } } }));
  assert.ok(summary instanceof ScannerFailure);
  assert.deepEqual(summary.blocker.diagnostics, [{ tool: 'audit', path: 'package-lock.json',
    message: 'The audit report lists no high or critical advisory' }]);
  for (const [input, message] of [
    [{ error: { code: 'ENOLOCK', summary: 'This command requires an existing lockfile.' } },
      'Dependency audit could not run: ENOLOCK: This command requires an existing lockfile.'],
    [{ error: 'Network unavailable' }, 'Dependency audit report is malformed'],
  ] as const) {
    const unclassified = failure(() => validateAudit(input));
    assert.ok(unclassified instanceof Error && !(unclassified instanceof ScannerFailure));
    assert.equal(unclassified.message, message);
  }
});

test('CodeQL findings are evaluated from rule metadata, not agent opinion', () => {
  const clean = { runs: [{ tool: { driver: { rules: [{ id: 'injection', properties: { 'security-severity': '8.1' } }] } }, results: [] }] };
  assert.doesNotThrow(() => validateSarif(clean));
  assert.throws(() => validateSarif({ runs: [] }));
  assert.throws(() => validateSarif({ runs: [{ ...clean.runs[0], results: [{ ruleId: 'injection', level: 'warning' }] }] }), /blocking/);
  assert.throws(() => validateSarif({ runs: [{ ...clean.runs[0], results: [{ ruleId: 'unknown' }] }] }), /unclassified/);
  assert.doesNotThrow(() => validateSarif({ runs: [{ tool: { driver: { rules: [
    { id: 'low', properties: { 'security-severity': '3.0' } },
  ] } }, results: [{ ruleIndex: 0, level: 'warning' }] }] }));
});

test('severity declared by a query pack extension is honoured instead of blocking blindly', () => {
  const extended = { runs: [{
    tool: { driver: { rules: [] }, extensions: [{ rules: [
      { id: 'pack/low', properties: { 'security-severity': '2.5' } },
      { id: 'pack/high', properties: { 'security-severity': '9.0' } },
    ] }] },
    results: [{ ruleId: 'pack/low', level: 'warning' }],
  }] };
  assert.doesNotThrow(() => validateSarif(extended));
  assert.throws(() => validateSarif({ runs: [{ ...extended.runs[0],
    results: [{ ruleId: 'pack/high', level: 'warning' }] }] }), /blocking/);
  assert.doesNotThrow(() => validateSarif({ runs: [{ ...extended.runs[0],
    results: [{ rule: { index: 0, toolComponent: { index: 0 } }, level: 'warning' }] }] }));
});

test('passing SARIF records bounded advisory metadata across files and still checks every later result', () => {
  const tool = { driver: {}, extensions: [{ rules: [{ id: 'js/advisory', properties: { 'security-severity': '6.9' } }] }] };
  const result = { rule: { index: 0, toolComponent: { index: 0 } }, level: 'warning',
    locations: [{ physicalLocation: { artifactLocation: { uri: 'apps/ui.ts' }, region: { startLine: 7 } } }],
    message: { text: 'Check the result.\nnotAnOutput=value' } };
  const advisories = validateSarif({ runs: [{ tool, results: [result] }] });
  assert.deepEqual(advisories, { diagnostics: [{ ruleId: 'js/advisory', path: 'apps/ui.ts', line: 7, level: 'warning',
    securitySeverity: 6.9, message: 'Check the result. notAnOutput=value' }], omitted: 0 });
  validateSarif({ runs: [{ tool, results: Array(34).fill(result) }] }, advisories);
  assert.equal(advisories.diagnostics.length, 30);
  assert.equal(advisories.omitted, 5);
  assert.throws(() => validateSarif({ runs: [{ tool, results: [{ ...result, level: 'error' }] }] }, advisories), /blocking/);
  const large = validateSarif({ runs: [{ tool, results: Array(25).fill({ ...result, message: { markdown: 'a'.repeat(3000) } }) }] });
  assert.ok(JSON.stringify(large.diagnostics).length <= 24000);
  assert.equal(large.diagnostics[0]!.message.length, 2000);
  assert.equal(large.omitted + large.diagnostics.length, 25);
});

test('CodeQL diagnostics identify blocking locations and bound untrusted metadata', () => {
  const rule = { id: 'js/regex/missing-regexp-anchor', properties: { 'security-severity': '7.8' } };
  const finding = { ruleIndex: 0, locations: [{ physicalLocation: {
    artifactLocation: { uri: 'test/turtle-graphics/ui.test.ts' }, region: { startLine: 93 },
  } }] };
  assert.throws(() => validateSarif({ runs: [{ tool: { driver: { rules: [rule] } }, results: [finding] }] }),
    /js\/regex\/missing-regexp-anchor at test\/turtle-graphics\/ui.test.ts:93 \(security severity 7\.8\)/);
  assert.throws(() => validateSarif({ runs: [{ tool: { driver: {} }, results: [{}] }] }),
    /unknown rule at unknown location \(security severity unclassified\)/);
  const metadata = 'untrusted\noutput=pass\r\n' + 'x'.repeat(2000);
  const oversized = { ruleId: metadata, level: 'error', locations: [{ physicalLocation: {
    artifactLocation: { uri: metadata },
  } }] };
  assert.throws(() => validateSarif({ runs: [{ tool: { driver: {} }, results: Array(12).fill(oversized) }] }), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /12 blocking/);
    assert.match(error.message, /2 additional findings omitted/);
    assert.ok(error.message.length <= 6000);
    assert.equal(error.message.split('\n').length, 12);
    assert.doesNotMatch(error.message, /\r/);
    return true;
  });
});

test('CodeQL entry point emits JSON-encoded failure diagnostics without passing the gate', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-codeql-'));
  const output = join(directory, 'github-output.txt');
  const sarif = join(directory, 'javascript.sarif');
  const script = resolve('src/validate.ts');
  const execute = (input: unknown) => {
    writeFileSync(output, '');
    if (input === undefined) rmSync(sarif, { force: true });
    else writeFileSync(sarif, JSON.stringify(input));
    return spawnSync(process.execPath, [script, 'sarif', directory], {
      encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output },
    });
  };
  try {
    const finding = { runs: [{ tool: { driver: { rules: [{
      id: 'pack/high', properties: { 'security-severity': '8.1' },
    }] } }, results: [{ ruleIndex: 0, locations: [{ physicalLocation: {
      artifactLocation: { uri: 'src/feature.ts\nforged=pass' }, region: { startLine: 12 },
    } }] }] }] };
    for (const [input, expected] of [
      [finding, /pack\/high at src\/feature\.ts forged=pass:12/],
      [{ runs: [] }, /too_small/],
      [undefined, /did not produce a SARIF report/],
    ] as const) {
      const result = execute(input);
      assert.notEqual(result.status, 0);
      assert.equal(result.error, undefined);
      const lines = readFileSync(output, 'utf8').split('\n');
      assert.equal(lines.length, input === finding ? 3 : 2);
      assert.equal(lines[lines.length - 1], '');
      assert.ok(lines[0]!.startsWith('diagnostics='));
      const diagnostics = JSON.parse(lines[0]!.slice('diagnostics='.length));
      assert.match(diagnostics, expected);
      assert.ok(diagnostics.length <= 6000);
      if (input === finding) {
        assert.ok(lines[1]!.startsWith('blocker='));
        assert.equal(JSON.parse(lines[1]!.slice('blocker='.length)).diagnostics[0].tool, 'codeql');
      }
    }
    const clean = execute({ runs: [{ tool: { driver: {} }, results: [] }] });
    assert.equal(clean.status, 0, clean.stderr);
    // The real entry point reads the deployed policy, which may request CodeQL advisories.
    const advisories = deployedPolicy.prFeedback?.sources.includes('pipeline_codeql');
    assert.equal(readFileSync(output, 'utf8'), advisories ? 'advisories={"diagnostics":[],"omitted":0}\n' : '');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('an enabled CodeQL workflow emits a single explicit advisory receipt only after all SARIF files pass', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-advisories-'));
  const output = join(directory, 'output.txt');
  try {
    project(directory, {
      'src/validate.ts': readFileSync('src/validate.ts', 'utf8'),
      '.github/sdlc/policy.json': JSON.stringify({ ...policy, prFeedback: {
        sources: ['pipeline_codeql'], autoRound: true, maxRounds: 1, resolveFixedBotThreads: false } }),
      'first.sarif': JSON.stringify({ runs: [{ tool: { driver: {} }, results: [] }] }),
    });
    symlinkSync(resolve('node_modules'), join(directory, 'node_modules'), 'dir');
    for (const file of ['changes.ts', 'contracts.ts', 'sandbox.ts']) symlinkSync(resolve('src', file), join(directory, 'src', file));
    const execute = () => {
      writeFileSync(output, '');
      return spawnSync(process.execPath, ['src/validate.ts', 'sarif', directory], {
        cwd: directory, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output } });
    };
    const empty = execute();
    assert.equal(empty.status, 0, empty.stderr);
    assert.equal(readFileSync(output, 'utf8'), 'advisories={"diagnostics":[],"omitted":0}\n');
    writeFileSync(join(directory, 'second.sarif'), JSON.stringify({ runs: [{
      tool: { driver: { rules: [{ id: 'js/rule', properties: { 'security-severity': '4.1' } }] } },
      results: [{ ruleId: 'js/rule', message: { text: 'One\nforged=output' } }],
    }] }));
    const passing = execute();
    assert.equal(passing.status, 0, passing.stderr);
    assert.match(readFileSync(output, 'utf8'), /^advisories=\{.*One forged=output.*\}\n$/);
    writeFileSync(join(directory, 'third.sarif'), JSON.stringify({ runs: [{ tool: { driver: {} }, results: [{}] }] }));
    assert.notEqual(execute().status, 0);
    assert.doesNotMatch(readFileSync(output, 'utf8'), /advisories=/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('secret findings name the rule and location, never the secret, and wait for a maintainer', () => {
  assert.doesNotThrow(() => validateSecrets([]));
  assert.throws(() => validateSecrets({ success: true }));
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-secrets-'));
  try {
    const source = join(directory, 'source');
    const finding = { Description: 'GitHub Personal Access Token', StartLine: 3, EndLine: 3, StartColumn: 9, EndColumn: 52,
      Match: 'token = "ghp_exampleCredentialValue"', Secret: 'ghp_exampleCredentialValue', Entropy: 4.8 };
    const result = failure(() => validateSecrets([
      { ...finding, RuleID: 'github-pat', File: relative(process.cwd(), join(source, 'src/config.ts')) },
      { ...finding, RuleID: 'generic-api-key', File: join(source, 'docs/release notes.md'), StartLine: 7 },
      { ...finding, RuleID: 'private-key', File: join(directory, 'elsewhere.pem') },
      'not a finding',
    ], source));
    assert.ok(result instanceof ScannerFailure);
    assert.deepEqual([result.blocker.category, result.blocker.scope, result.blocker.paths], ['capability_gap', 'repository', ['src/config.ts']]);
    assert.deepEqual(result.blocker.diagnostics, [
      { tool: 'secrets', ruleId: 'github-pat', path: 'src/config.ts', line: 3,
        message: 'Potential github-pat credential at src/config.ts:3: GitHub Personal Access Token' },
      { tool: 'secrets', ruleId: 'generic-api-key',
        message: 'Potential generic-api-key credential at docs/release notes.md:7: GitHub Personal Access Token' },
      { tool: 'secrets', ruleId: 'private-key', message: 'Potential private-key credential: GitHub Personal Access Token' },
      { tool: 'secrets', ruleId: 'unknown rule', message: 'Potential unknown rule credential' },
    ]);
    assert.match(result.message, /^Secret scanning found 4 potential credentials\n/);
    assert.doesNotMatch(`${result.message}${JSON.stringify(result.blocker)}`, /ghp_|token =/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a secret report that cannot list every finding ends with a diagnostic without a path', () => {
  const finding = (index: number, Description = 'Generic API Key') =>
    ({ RuleID: 'generic-api-key', File: `apps/vendor/file-${index}.js`, StartLine: 1, Description });
  const many = failure(() => validateSecrets(Array.from({ length: 25 }, (_, index) => finding(index % 2))));
  assert.ok(many instanceof ScannerFailure);
  assert.equal(many.blocker.diagnostics.length, 20);
  assert.ok(many.blocker.diagnostics.slice(0, 19).every(item => item.path));
  assert.deepEqual(many.blocker.diagnostics[19], { tool: 'secrets', message: '6 more potential credentials not listed, so their files are not known' });
  assert.deepEqual(many.blocker.paths, ['apps/vendor/file-0.js', 'apps/vendor/file-1.js']);
  assert.match(many.message, /\n5 additional diagnostics omitted\.$/);
  // Quotes double in JSON, so long descriptions shrink the list below 20; the note still follows it within the limit.
  const long = failure(() => validateSecrets(Array.from({ length: 20 }, (_, index) => finding(index, '"'.repeat(900)))));
  assert.ok(long instanceof ScannerFailure);
  const encoded = JSON.stringify(long.blocker);
  assert.ok(encoded.length <= 32_000);
  assert.deepEqual(blockerSchema.parse(JSON.parse(encoded)), long.blocker);
  const listed = long.blocker.diagnostics.length - 1;
  assert.ok(listed > 1 && listed < 19);
  assert.deepEqual(long.blocker.diagnostics[listed],
    { tool: 'secrets', message: `${20 - listed} more potential credentials not listed, so their files are not known` });
});

test('audit and secret entry points report the lockfile that npm read or the scanned file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-security-entry-'));
  const output = join(directory, 'github-output.txt');
  // The scanners run from the workspace, so the source is a relative directory, as gitleaks reports it.
  const execute = (command: string, input: unknown) => {
    writeFileSync(output, '');
    writeFileSync(join(directory, 'report.json'), JSON.stringify(input));
    const result = spawnSync(process.execPath, [resolve('src/validate.ts'), command, 'report.json', 'source'], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output },
    });
    return { status: result.status, outputs: Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean)
      .map(line => [line.slice(0, line.indexOf('=')), JSON.parse(line.slice(line.indexOf('=') + 1))])) };
  };
  try {
    mkdirSync(join(directory, 'source'));
    const vulnerable = { metadata: { vulnerabilities: { high: 0, critical: 1 } } };
    const locked = execute('audit', vulnerable);
    assert.notEqual(locked.status, 0);
    assert.match(locked.outputs.diagnostics, /^Dependency audit found 1 package with high or critical vulnerabilities in package-lock\.json\n/);
    assert.deepEqual(locked.outputs.blocker.paths, ['package-lock.json']);
    writeFileSync(join(directory, 'source/npm-shrinkwrap.json'), '{}');
    assert.deepEqual(execute('audit', vulnerable).outputs.blocker.paths, ['npm-shrinkwrap.json']);
    const unavailable = execute('audit', { error: { code: 'EAI_AGAIN', summary: 'request to the registry failed' } });
    assert.notEqual(unavailable.status, 0);
    assert.deepEqual(unavailable.outputs, { diagnostics: 'Dependency audit could not run: EAI_AGAIN: request to the registry failed' });
    const leaked = execute('secrets', [{ RuleID: 'github-pat', File: 'source/src/config.ts', StartLine: 2, Secret: 'REDACTED' }]);
    assert.notEqual(leaked.status, 0);
    assert.equal(leaked.outputs.blocker.category, 'capability_gap');
    assert.deepEqual(leaked.outputs.blocker.diagnostics[0], { tool: 'secrets', ruleId: 'github-pat', path: 'src/config.ts', line: 2,
      message: 'Potential github-pat credential at src/config.ts:2' });
    for (const [command, input] of [['audit', { metadata: { vulnerabilities: { high: 0, critical: 0 } } }], ['secrets', []]] as const) {
      const passed = execute(command, input);
      assert.equal(passed.status, 0);
      assert.deepEqual(passed.outputs, {});
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('the test runner executes real tests and measures their coverage', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-tests-'));
  const sensitive = ['GH_TOKEN', 'GITHUB_TOKEN', 'SDLC_APP_PRIVATE_KEY', 'NODE_OPTIONS', 'NODE_TEST_CONTEXT'];
  const previous = new Map(sensitive.map(name => [name, process.env[name]]));
  for (const name of sensitive) process.env[name] = `sentinel-${name}`;
  try {
    mkdirSync(join(directory, 'src'));
    mkdirSync(join(directory, 'test'));
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: { allowJs: true, noEmit: true }, include: ['src'] }));
    writeFileSync(join(directory, 'src/add.js'), 'export const add = (first, second) => first + second;\n');
    writeFileSync(join(directory, 'test/add.test.js'),
      'import assert from "node:assert/strict"; import test from "node:test"; import { add } from "../src/add.js"; ' +
      `for (const name of ${JSON.stringify(sensitive)}) assert.notEqual(process.env[name], "sentinel-" + name); ` +
      'for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "SDLC_APP_PRIVATE_KEY", "NODE_OPTIONS"]) assert.equal(process.env[name], undefined); ' +
      'assert.ok(process.env.PATH); test("adds", () => assert.equal(add(2, 3), 5));\n');
    const fixturePolicy = { ...policy, testPaths: ['test/*.test.js'], sourcePaths: ['src/*.js'] };
    const measured = runTestSuite(directory, fixturePolicy, join(directory, 'coverage'));
    assert.equal(measured.total.lines.pct, 100);
    writeFileSync(join(directory, 'test/add.test.js'), 'throw new Error("regression");\n');
    assert.throws(() => runTestSuite(directory, fixturePolicy, join(directory, 'failed')), /execution failed/);
    assert.throws(() => runTestSuite(directory, { ...fixturePolicy, testPaths: ['missing/*'] }, join(directory, 'empty')), /No tests/);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('candidate check failures name their causes and only paths that a coding repair may change', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-diagnose-'));
  try {
    const baseline = project(join(directory, 'baseline'), baselineFiles);
    const unchanged = validateTests(baseline, baseline, policy, join(directory, 'unchanged'));
    assert.deepEqual([unchanged.total.lines.pct, unchanged.total.branches.pct], [100, 100]);
    const regressed = failure(() => validateTests(project(join(directory, 'coverage'), unreachable), baseline, policy,
      join(directory, 'reports')));
    assert.ok(regressed instanceof ScannerFailure);
    assert.deepEqual(regressed.blocker.paths, ['src/text/cut.ts']);
    assert.deepEqual(regressed.blocker.diagnostics.map(({ tool, ruleId, path, line }) => ({ tool, ruleId, path, line })),
      [{ tool: 'tests', ruleId: 'coverage.branches', path: 'src/text/cut.ts', line: 5 }]);
    assert.match(regressed.message, /branches coverage regressed from 100% to 87\.5% .*src\/text\/cut\.ts:5 .*\(7 of 8\); uncovered branches at lines 5/);

    // A failing immutable test points at the candidate source, so its test file is a message location only.
    const failing = failure(() => runTestSuite(project(join(directory, 'failing'), { 'test/cut.test.ts': baselineTest,
      'src/text/cut.ts': 'export function cut(text: string, max: number): string {\n  return text.slice(0, max + 1);\n}\n',
      'test/new.test.ts': 'import test from "node:test";\ntest("group", async t => {\n' +
        '  await t.test("inner # one", () => { throw new Error("inner failure\\nsecond line"); });\n});\n' }),
    policy, join(directory, 'failing-reports'), true));
    assert.ok(failing instanceof ScannerFailure);
    assert.equal(failing.blocker.category, 'candidate_defect');
    assert.deepEqual(failing.blocker.paths, []);
    const [immutable, added, ...others] = failing.blocker.diagnostics.map(item => item.message);
    assert.match(immutable!, /^Test "long" failed at test\/cut\.test\.ts:3:\d+: Expected values to be strictly equal: 'abcd' !== 'abc'$/);
    assert.match(added!, /^Test "group > inner # one" failed at test\/new\.test\.ts:3:\d+: inner failure second line$/);
    assert.deepEqual(others, []);

    const typed = failure(() => quietly(() => runTestSuite(project(join(directory, 'typecheck'), { 'test/cut.test.ts': baselineTest,
      'src/text/cut.ts': 'export function cut(text: string, max: number): string {\n  const size: number = "x";\n  return text.slice(0, size);\n}\n',
      'src/main.ts': 'export const flag: boolean = 1;\n' }), policy, join(directory, 'typecheck-reports'), true)));
    assert.ok(typed instanceof ScannerFailure);
    assert.deepEqual(typed.blocker.diagnostics.map(({ ruleId, path, line, message }) => ({ ruleId, path, line, message })), [
      { ruleId: 'typecheck.TS2322', path: undefined, line: undefined,
        message: 'TS2322 at src/main.ts:1:14: Type \'number\' is not assignable to type \'boolean\'.' },
      { ruleId: 'typecheck.TS2322', path: 'src/text/cut.ts', line: 2,
        message: 'TS2322 at src/text/cut.ts:2:9: Type \'string\' is not assignable to type \'number\'.' },
    ]);
    assert.match(typed.message, /^Candidate typecheck failed with 2 errors\n/);

    // Without diagnosis, and for any baseline failure, the cause is not proven and the result stays unstructured.
    const unproven = failure(() => quietly(() => runTestSuite(join(directory, 'typecheck'), policy, join(directory, 'plain'), false)));
    assert.ok(!(unproven instanceof ScannerFailure));
    const broken = failure(() => quietly(() => validateTests(join(directory, 'coverage'), join(directory, 'typecheck'), policy,
      join(directory, 'broken-reports'))));
    assert.ok(!(broken instanceof ScannerFailure));
    assert.match(String(broken), /Baseline tests failed before the candidate ran/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('test diagnostics stay within the blocker contract and omit expected failures', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-diagnose-limits-'));
  try {
    // Quotes double in JSON, so 25 long failures exceed the size the check result accepts unless the list shrinks.
    const checkout = project(join(directory, 'many'), { 'src/text/cut.ts': baselineFiles['src/text/cut.ts'],
      'test/crash.test.ts': 'throw new Error("load failure");\n',
      'test/many.test.ts': 'import test from "node:test";\n' +
        'test("pending", { todo: true }, () => { throw new Error("expected"); });\n' +
        'for (let index = 0; index < 25; index += 1) test(`case ${index}`, () => { throw new Error(\'"\'.repeat(3000)); });\n' });
    const result = failure(() => runTestSuite(checkout, policy, join(directory, 'reports'), true));
    assert.ok(result instanceof ScannerFailure);
    const encoded = JSON.stringify(result.blocker);
    assert.ok(encoded.length <= 30_000);
    assert.deepEqual(blockerSchema.parse(JSON.parse(encoded)), result.blocker);
    const kept = result.blocker.diagnostics.length;
    assert.ok(kept > 1 && kept < 20);
    assert.match(result.message, new RegExp(`^Candidate tests failed: 26 failing tests\n[\\s\\S]*\n${26 - kept} additional diagnostics omitted\\.$`));
    assert.match(result.blocker.diagnostics[0]!.message,
      /^Test "test\/crash\.test\.ts" failed at test\/crash\.test\.ts:1:\d+ \(exit code 1\): test failed$/);
    assert.ok(result.blocker.diagnostics.every(item => item.message.length <= 1000 && !item.message.includes('pending')));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a test timeout or a test process that a signal stopped is not a proven candidate defect', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-diagnose-unproven-'));
  try {
    const unproven = { ...baselineFiles,
      'test/slow.test.ts': 'import test from "node:test";\ntest("slow work", { timeout: 100 }, async () => {\n' +
        '  await new Promise(resolve => setTimeout(resolve, 1000));\n});\n',
      'test/stopped.test.ts': 'import test from "node:test";\ntest("stopped work", () => { process.kill(process.pid, "SIGKILL"); });\n' };
    // The test runner itself exits normally with status 1, so only the TAP records show that no assertion failed.
    const unclassified = failure(() => runTestSuite(project(join(directory, 'unproven'), unproven), policy,
      join(directory, 'unproven-reports'), true));
    assert.ok(!(unclassified instanceof ScannerFailure));
    assert.match(String(unclassified), /Typecheck or test execution failed/);
    // Next to an ordinary failure, the diagnostics name only that failure.
    const mixed = failure(() => runTestSuite(project(join(directory, 'mixed'), { ...unproven,
      'test/wrong.test.ts': 'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("wrong", () => assert.equal(1, 2));\n' }),
    policy, join(directory, 'mixed-reports'), true));
    assert.ok(mixed instanceof ScannerFailure);
    assert.match(mixed.message, /^Candidate tests failed: 1 failing test\n/);
    assert.deepEqual(mixed.blocker.diagnostics.map(item => item.message.replace(/:3:\d+:/, ':3:')),
      ['Test "wrong" failed at test/wrong.test.ts:3: Expected values to be strictly equal: 1 !== 2']);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

// As the Actions runner does, reads a command from any line after leading spaces, and pauses all commands until the
// token of stop-commands. The runner shares that pause between its stdout and stderr readers.
function workflowCommands(output: string): string[] {
  let token: string | undefined;
  return output.split('\n').map(line => line.trimStart()).flatMap(line => {
    const name = /^::([^\s:]+)[^:]*::/.exec(line)?.[1];
    if (name === undefined) return [];
    if (token !== undefined) {
      if (name === token) token = undefined;
      return [];
    }
    if (name === 'stop-commands') token = line.slice(17);
    return name === 'stop-commands' ? [] : [line];
  });
}

test('candidate output cannot issue workflow commands that set or mask the job outputs', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-commands-'));
  const forged = ['::set-output name=blocker::{"category":"candidate_defect"}', '  ::add-mask::candidate_defect'];
  const [stdout, stderr] = [process.stdout.write, process.stderr.write];
  const written = { stdout: '', stderr: '' };
  process.stdout.write = (chunk: string | Uint8Array) => { written.stdout += String(chunk); return true; };
  process.stderr.write = (chunk: string | Uint8Array) => { written.stderr += String(chunk); return true; };
  try {
    // A child that writes commands on both streams; the runner could read stderr lines before stdout lines.
    replay({ stdout: `${forged[0]}\n`, stderr: forged[1]! });
    replay({ stdout: '', stderr: '' });
    const writes = 'import { writeSync } from "node:fs"; import test from "node:test";\n' +
      `test("commands", () => { console.log(${JSON.stringify(forged[0])}); writeSync(2, ${JSON.stringify(`${forged[1]}\n`)}); });\n`;
    runTestSuite(project(directory, { ...baselineFiles, 'test/commands.test.ts': writes }), policy, join(directory, 'reports'));
  } finally {
    [process.stdout.write, process.stderr.write] = [stdout, stderr];
    rmSync(directory, { recursive: true, force: true });
  }
  assert.equal(written.stderr, '');
  // The output stays in the log: once from the direct replay and once from the fixture run.
  assert.ok(forged.every(line => written.stdout.split(line.trimStart()).length - 1 >= 2), written.stdout);
  assert.deepEqual(workflowCommands(written.stdout), []);
  // Each replay has its own token, which the child cannot know because it is made after the child exits.
  const tokens = [...written.stdout.matchAll(/^::stop-commands::(.+)$/gm)].map(match => match[1]);
  assert.ok(tokens.length >= 3 && new Set(tokens).size === tokens.length);
  assert.deepEqual(workflowCommands(`${forged.join('\n')}\n`), forged.map(line => line.trimStart()));
});

test('coverage diagnostics name the gaps that the candidate added before older gaps', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-diagnose-gaps-'));
  try {
    const old = { 'src/text/old.ts': 'export function unused(value: number): number {\n  if (value > 1) return value;\n  return 0;\n}\n' };
    const baseline = project(join(directory, 'baseline'), { ...baselineFiles, ...old });
    const candidate = project(join(directory, 'candidate'), { ...baselineFiles, ...old,
      'src/text/new.ts': 'export function first(): number {\n  return 1;\n}\nexport const kept = 2;\n' +
        'export function second(): number {\n  return 3;\n}\n' });
    const result = failure(() => validateTests(candidate, baseline, policy, join(directory, 'reports')));
    assert.ok(result instanceof ScannerFailure);
    // Neither file is imported, so all of each file is a gap: only the one the candidate added is named.
    assert.deepEqual(result.blocker.paths, ['src/text/new.ts']);
    const lines = result.blocker.diagnostics.find(item => item.ruleId === 'coverage.lines');
    assert.equal(lines?.path, 'src/text/new.ts');
    assert.equal(lines?.line, 1);
    assert.match(lines!.message, /^lines coverage is [\d.]+%, below the minimum of 80% \(baseline [\d.]+%\)\. src\/text\/new\.ts:1 has lines coverage 0% \(0 of 7\); uncovered lines 1-7$/);
    assert.ok(result.blocker.diagnostics.every(item => !item.message.includes('src/text/old.ts')));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('the test entry point reports a repair blocker only for a classified candidate failure', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-tests-entry-'));
  const output = join(directory, 'github-output.txt');
  const execute = (candidate: string, baseline: string) => {
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [resolve('src/validate.ts'), 'tests', candidate, baseline], {
      encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output, SDLC_COVERAGE_DIR: join(directory, 'reports', candidate) },
    });
    assert.notEqual(result.status, 0);
    return Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean)
      .map(line => [line.slice(0, line.indexOf('=')), JSON.parse(line.slice(line.indexOf('=') + 1))]));
  };
  try {
    project(join(directory, 'baseline'), baselineFiles);
    project(join(directory, 'candidate'), unreachable);
    const regressed = execute(join(directory, 'candidate'), join(directory, 'baseline'));
    assert.match(regressed.diagnostics, /^Candidate coverage failed the immutable policy\n/);
    assert.equal(regressed.blocker.diagnostics[0].ruleId, 'coverage.branches');
    assert.equal(regressed.blocker.diagnostics[0].line, 5);
    const unproven = execute(join(directory, 'baseline'), join(directory, 'missing'));
    assert.deepEqual(Object.keys(unproven), ['diagnostics']);
    // The baseline digests are read before its tests run, so a missing directory fails there.
    assert.match(unproven.diagnostics, /^Baseline tests failed before the candidate ran: ENOENT: no such file or directory, scandir /);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

// The pinned parser is the oracle, so a c8 upgrade that changes the hint grammar fails here before the gate drifts.
test('the hidden-line parser matches the source parser of the pinned v8-to-istanbul', () => {
  const CovSource = createRequire(import.meta.url)(resolve('node_modules/v8-to-istanbul/lib/source.js'));
  const forms = ['/* c8 ignore next */', '/* c8 ignore next 2 */', 'x(); /* c8 ignore next */', '  /* v8 ignore next */',
    '/* node:coverage ignore next */', '/* node:coverage ignore next 3 */', '/* c8 ignore start */', '/* c8 ignore stop */',
    '/* v8 ignore start */', '/* |8 ignore start */', '/* node:coverage disable */', '/* node:coverage enable */',
    'const s = "/* c8 ignore next */";', '/* c8  ignore next */', '/*c8 ignore next*/', '/* node:coverage ignore start */',
    '/* c8 ignore next 0 */', '/* istanbul ignore next */', '// c8 ignore next', '/* c8 ignore next 2 */ y();'];
  let state = 1;
  const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let sample = 0; sample < 300; sample += 1) {
    const lines = Array.from({ length: 4 + Math.floor(random() * 12) }, (_, index) =>
      random() < 0.45 ? forms[Math.floor(random() * forms.length)]! : `code${index}();`);
    const text = lines.map(line => line + (random() < 0.2 ? '\r\n' : '\n')).join('') + (random() < 0.5 ? 'tail();' : '');
    const expected = (new CovSource(text, 0).lines as { line: number; ignore: boolean }[]).filter(line => line.ignore).map(line => line.line);
    assert.deepEqual([...hiddenLines(text).keys()], expected, JSON.stringify(text));
  }
});

test('each coverage-ignore hint form fails when it is new, with the file and the line, before any code runs', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-hint-forms-'));
  try {
    const baseline = project(join(directory, 'baseline'), baselineFiles);
    const body = '  return text.length <= max ? text : text.slice(0, max);';
    const cut = (...lines: string[]) => `export function cut(text: string, max: number): string {\n${lines.join('\n')}\n}\n`;
    const forms: [string[], string][] = [
      [['/* c8 ignore next */', body], '2-3'], [['/* v8 ignore next */', body], '2-3'], [['/* node:coverage ignore next */', body], '2-3'],
      [['/* c8 ignore next 2 */', body], '2-4'], [['/* v8 ignore next 2 */', body], '2-4'], [['/* node:coverage ignore next 2 */', body], '2-4'],
      [[`${body} /* c8 ignore next */`], '2'], [['/* c8 ignore start */', body, '/* c8 ignore stop */'], '2-4'],
      [['/* v8 ignore start */', body, '/* v8 ignore stop */'], '2-4'], [['/* c8 ignore start */', body], '2-4'],
      [['/* node:coverage disable */', body, '/* node:coverage enable */'], '2-4'],
    ];
    for (const [index, [lines, hidden]] of forms.entries()) {
      const candidate = project(join(directory, `form-${index}`), { ...baselineFiles, 'src/text/cut.ts': cut(...lines) });
      const found = failure(() => validateHiddenLines(candidate, baseline, policy));
      assert.ok(found instanceof ScannerFailure, lines.join('\n'));
      const size = hidden.includes('-') ? Number(hidden.split('-')[1]) - 1 : 1;
      assert.equal(found.message, 'Coverage-ignore hints hide candidate lines in 1 file\n' +
        `A coverage-ignore hint hides ${size} line${size === 1 ? '' : 's'} of src/text/cut.ts that the baseline does not hide: lines ${hidden}`);
      assert.deepEqual(found.blocker, { category: 'candidate_defect', scope: 'repository', paths: ['src/text/cut.ts'],
        constraint: 'A coverage-ignore hint must not hide a line that the baseline does not hide',
        diagnostics: [{ tool: 'tests', ruleId: 'coverage.ignore', path: 'src/text/cut.ts', line: 2, message: found.message.split('\n')[1] }],
        remedies: ['Remove the new coverage-ignore hints, then add tests that run the code or remove code that cannot run',
          'Keep the existing hints and the lines that they hide unchanged'] });
    }
    // Text that the pinned parser does not read as a hint hides nothing.
    for (const [index, hint] of ['/* istanbul ignore next */', '// c8 ignore next', '/*c8 ignore next*/',
      '/* node:coverage ignore start */'].entries()) {
      assert.doesNotThrow(() => validateHiddenLines(project(join(directory, `plain-${index}`),
        { ...baselineFiles, 'src/text/cut.ts': cut(hint, body) }), baseline, policy));
    }
    // The gate reads the hints before it runs any code.
    const run = project(join(directory, 'run'), { 'src/text/cut.ts': cut('/* c8 ignore next */', body),
      'test/cut.test.ts': 'throw new Error("tests ran");\n' });
    const ordered = failure(() => validateTests(run, baseline, policy, join(directory, 'reports')));
    assert.ok(ordered instanceof ScannerFailure);
    assert.deepEqual(ordered.blocker.diagnostics.map(item => item.ruleId), ['coverage.ignore']);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a test that changes or deletes a measured file fails the gate, and a baseline test that does so is not a candidate defect', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-measured-'));
  try {
    const baseline = project(join(directory, 'baseline'), baselineFiles);
    // Without the check this passes: c8 reads the hints that hide the unreachable fallback and the unused protected file,
    // and no longer sees the uncovered file.
    const rewrite = 'import assert from "node:assert/strict"; import { readFileSync, rmSync, writeFileSync } from "node:fs"; ' +
      'import test from "node:test";\nconst path = new URL("../src/text/cut.ts", import.meta.url);\n' +
      'writeFileSync(path, readFileSync(path, "utf8").replace("  for (", "  /* c8 ignore start */\\n  for (")\n' +
      '  .replace("  return chars.slice", "  /* c8 ignore stop */\\n  return chars.slice"));\n' +
      'writeFileSync(new URL("../src/extra.ts", import.meta.url), "/* c8 ignore next */\\nexport const extra = 1;\\n");\n' +
      'rmSync(new URL("../src/text/unused.ts", import.meta.url));\nconst { cut } = await import("../src/text/cut.ts");\n' +
      'test("short", () => assert.equal(cut("ab", 5), "ab"));\ntest("long", () => assert.equal(cut("abcdef", 3), "abc"));\n' +
      'test("words", () => assert.equal(cut("ab cd", 3), "ab"));\n';
    const candidate = project(join(directory, 'candidate'), { 'src/text/cut.ts': unreachable['src/text/cut.ts'],
      'src/text/unused.ts': 'export function unused(): number {\n  return 1;\n}\n', 'src/extra.ts': 'export const extra = 1;\n',
      'test/cut.test.ts': rewrite });
    const found = failure(() => validateTests(candidate, baseline, policy, join(directory, 'reports')));
    assert.ok(found instanceof ScannerFailure);
    // A protected path is named only in the message, because no coding repair may edit it.
    const messages = ['src/extra.ts changed while the candidate tests ran', 'src/text/cut.ts changed while the candidate tests ran',
      'src/text/unused.ts is missing or unreadable after the candidate tests ran'];
    assert.equal(found.message, `Candidate tests changed 3 measured source files\n${messages.join('\n')}`);
    assert.deepEqual(found.blocker, { category: 'candidate_defect', scope: 'repository', paths: ['src/text/cut.ts', 'src/text/unused.ts'],
      constraint: 'Tests must leave each measured source file as the coverage-ignore check read it',
      diagnostics: [{ tool: 'tests', ruleId: 'coverage.source', message: messages[0] },
        { tool: 'tests', ruleId: 'coverage.source', path: 'src/text/cut.ts', message: messages[1] },
        { tool: 'tests', ruleId: 'coverage.source', path: 'src/text/unused.ts', message: messages[2] }],
      remedies: ['Change the tests so that they do not write, move, or delete measured source files',
        'Write test data to a temporary directory'] });

    // The candidate runs every baseline test, so a baseline test that changes a measured file stops the gate first.
    const touching = { ...baselineFiles, 'test/touch.test.ts': 'import { appendFileSync } from "node:fs";\n' +
      'appendFileSync(new URL("../src/text/cut.ts", import.meta.url), "// touched\\n");\n' };
    const trusted = failure(() => validateTests(project(join(directory, 'same'), touching),
      project(join(directory, 'touching'), touching), policy, join(directory, 'trusted')));
    assert.ok(trusted instanceof Error && !(trusted instanceof ScannerFailure));
    assert.equal(trusted.message, 'Baseline tests failed before the candidate ran: ' +
      'The baseline tests changed 1 measured source file: src/text/cut.ts');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('the hint check allows what the baseline hides and reads every file that the source patterns select', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-hint-baseline-'));
  try {
    const kept = (...extra: string[]) => 'export function kept(value: number): number {\n  /* c8 ignore next */\n' +
      '  if (value < 0) return 0;\n  /* c8 ignore start */\n  if (value > 9) return 9;\n' + extra.join('') +
      '  /* c8 ignore stop */\n  return value;\n}\n';
    const shared = { ...baselineFiles, 'src/text/kept.ts': kept(), 'lib/real.ts': 'export const real = 1;\n' };
    const baseline = project(join(directory, 'baseline'), shared);
    symlinkSync('../../lib/real.ts', join(baseline, 'src/text/link.ts'));
    const check = (name: string, files: Record<string, string>) => {
      const candidate = project(join(directory, name), { ...shared, ...files });
      symlinkSync('../../lib/real.ts', join(candidate, 'src/text/link.ts'));
      symlinkSync('missing.ts', join(candidate, 'src/text/broken.ts'));
      try { validateHiddenLines(candidate, baseline, policy); } catch (error) {
        assert.ok(error instanceof ScannerFailure);
        return error.blocker.diagnostics.map(({ path, line, message }) => ({ path, line, message }));
      }
      return [];
    };
    // Existing hidden lines may move or change indentation. A test file outside the source patterns is not checked, and
    // c8 never measures node_modules.
    assert.deepEqual(check('unchanged', {}), []);
    assert.deepEqual(check('shifted', { 'src/text/kept.ts': `// Moved down.\n\n${kept().replace('  if (value < 0)', '    if (value < 0)')}`,
      'test/hinted.test.ts': '/* c8 ignore next */\nexport const skipped = 1;\n',
      'src/node_modules/dep/index.ts': '/* c8 ignore next */\nexport const vendored = 1;\n' }), []);
    // Each hidden baseline line allows one candidate line with its text, so a copy of hidden code is new.
    assert.deepEqual(check('copied', { 'src/text/kept.ts': `${kept()}export function again(value: number): number {\n` +
      '  /* c8 ignore next */\n  if (value < 0) return 0;\n  return value;\n}\n' }), [{ path: 'src/text/kept.ts', line: 10,
      message: 'A coverage-ignore hint hides 2 lines of src/text/kept.ts that the baseline does not hide: lines 10-11' }]);
    const moved = kept().replace('  /* c8 ignore next */\n  if (value < 0) return 0;\n', '  if (value < 0) return 0;\n')
      .replace('  return value;', '  /* c8 ignore next */\n  return value;');
    assert.deepEqual(check('moved', { 'src/text/kept.ts': moved }), [{ path: 'src/text/kept.ts', line: 7,
      message: 'A coverage-ignore hint hides 1 line of src/text/kept.ts that the baseline does not hide: lines 7' }]);
    assert.deepEqual(check('inside', { 'src/text/kept.ts': kept('  if (value === 5) return 5;\n') }), [{ path: 'src/text/kept.ts', line: 6,
      message: 'A coverage-ignore hint hides 1 line of src/text/kept.ts that the baseline does not hide: lines 6' }]);
    // c8 measures dot directories, the contents of a directory that matches a pattern, and the target of a file link.
    // A protected path is named only in the message, because no coding repair may edit it.
    const hinted = '/* v8 ignore next */\nexport const hidden = 1;\n';
    assert.deepEqual(check('selected', { 'src/.hidden/extra.ts': hinted, 'src/dir.ts/inner.js': hinted, 'lib/real.ts': hinted,
      'src/extra.ts': hinted }).map(({ path, line, message }) => [path, line, message.replace(/ that the baseline.*/, '')]), [
      ['src/.hidden/extra.ts', 1, 'A coverage-ignore hint hides 2 lines of src/.hidden/extra.ts'],
      ['src/dir.ts/inner.js', 1, 'A coverage-ignore hint hides 2 lines of src/dir.ts/inner.js'],
      [undefined, undefined, 'A coverage-ignore hint hides 2 lines of src/extra.ts'],
      ['src/text/link.ts', 1, 'A coverage-ignore hint hides 2 lines of src/text/link.ts'],
    ]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('the hint check compares where a hint hides code, not only the hidden text', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-hint-place-'));
  try {
    const decide = (name: string, hinted: boolean) => `export function ${name}(value: number): boolean {\n` +
      `  if (value ${name === 'first' ? '>' : '<'} 0) return true;\n` +
      (hinted ? '  /* c8 ignore next */\n  return false;\n' : '  return value === 0;\n') + '}\n';
    const long = 'export function long(value: number): number {\n' +
      Array.from({ length: 8 }, (_, index) => `  if (value === ${index}) return ${index * 2};\n`).join('') + '  return value;\n}\n';
    const legacy = '/* c8 ignore start */\nexport const legacy = (): number => 1;\n/* c8 ignore stop */\n';
    const sign = (hintFirst: boolean) => 'export function sign(value: number): number {\n  if (value === 0) {\n' +
      `${hintFirst ? '    /* c8 ignore next */\n' : ''}    return 0;\n  }\n  if (Number.isNaN(value)) {\n` +
      `${hintFirst ? '' : '    /* c8 ignore next */\n'}    return 0;\n  }\n  return Math.sign(value);\n}\n`;
    const constants = (prefix: string) => Array.from({ length: 1100 }, (_, index) => `export const ${prefix}${index} = ${index};\n`).join('');
    const check = (name: string, before: string, after: string) => {
      const baseline = project(join(directory, `${name}-baseline`), { ...baselineFiles, 'src/text/place.ts': before });
      const candidate = project(join(directory, `${name}-candidate`), { ...baselineFiles, 'src/text/place.ts': after });
      try { validateHiddenLines(candidate, baseline, policy); } catch (error) {
        assert.ok(error instanceof ScannerFailure);
        return error.blocker.diagnostics.map(({ line, message }) => `${line}: ${message}`);
      }
      return [];
    };
    const elsewhere = 'that the baseline hides only at another place, without the same code around them';
    // The reproduction from #53: the hint and its line move into another function, and the hidden text is unchanged.
    assert.deepEqual(check('relocated', `${decide('first', true)}\n${decide('second', false)}`,
      `${decide('first', false)}\n${decide('second', true)}`),
    [`8: A coverage-ignore hint hides 2 lines of src/text/place.ts ${elsewhere}: lines 8-9`]);
    // A hint that moves to another line with the same text hides a line that the baseline shows.
    assert.deepEqual(check('neighbour', sign(true), sign(false)),
      [`6: A coverage-ignore hint hides 2 lines of src/text/place.ts ${elsewhere}: lines 6-7`]);
    // A function that moves as a whole keeps its hint, but a fully hidden range has no visible code to show the move.
    assert.deepEqual(check('function', `${decide('first', true)}\n${long}`, `${long}\n${decide('first', true)}`), []);
    assert.deepEqual(check('range', `${legacy}\n${long}`, `${long}\n${legacy}`),
      [`13: A coverage-ignore hint hides 3 lines of src/text/place.ts ${elsewhere}: lines 13-15`]);
    // Hints in a file that changed beyond the alignment limit fail closed.
    assert.deepEqual(check('rewritten', `${decide('first', true)}${constants('a')}`, `${constants('b')}${decide('first', true)}`),
      ['1103: A coverage-ignore hint hides 2 lines of src/text/place.ts in a file that changed too much to compare the places ' +
        'of its hidden lines with the baseline: lines 1103-1104']);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a moved block keeps its hint only with enough visible code, not comments, the same hidden lines, only moved lines, ' +
  'and its own baseline lines', () => {
  const anchor = 'export function anchor(value: number): number {\n  const doubled = value * 2;\n  const tripled = value * 3;\n' +
    '  return doubled + tripled;\n}\n';
  const block = (name: string) => `/* c8 ignore next */\nreturn false;\nconst ${name} = 1;\n`;
  // `const abcdefghijklmn = 1;` has 20 letters and digits, the minimum; one letter fewer is not enough.
  assert.deepEqual(relocatedLines(`${anchor}${block('abcdefghijklmn')}`, `${block('abcdefghijklmn')}${anchor}`), []);
  assert.deepEqual(relocatedLines(`${anchor}${block('abcdefghijklm')}`, `${block('abcdefghijklm')}${anchor}`), [1, 2]);
  // Comments are not code: a trailing comment, a comment line, and the lines of a block comment add no letters or digits.
  const commented = (text: string) => `/* c8 ignore next */\nreturn false;\n${text}`;
  for (const [text, expected] of [['const abcdefghijklmn = 1; // a note\n', []],
    ['const abcdefghijklm = 1; // a longer note that has many more letters\n', [1, 2]],
    ['// The platform never reports this state during normal operation.\n', [1, 2]],
    ['/* A disabled value:\nconst disabledContextValue = 1234567890; */\n', [1, 2]], ['/*/ const disabledContextValue = 1234567890; */\n', [1, 2]]] as const) {
    assert.deepEqual(relocatedLines(`${anchor}${commented(text)}`, `${commented(text)}${anchor}`), expected, text);
  }
  // The visible line after the moved hint was hidden in the baseline, so it is not part of the moved block.
  const context = 'const visibleContextValue = 1234567890;\n';
  assert.deepEqual(relocatedLines(`${anchor}/* c8 ignore start */\nreturn false;\n${context}/* c8 ignore stop */\n`,
    `/* c8 ignore next */\nreturn false;\n${context}${anchor}`), [1, 2]);
  // A moved block has only removed and added lines. It cannot use a visible line that stays in place on either side, and
  // a copy of hidden lines beside the unchanged original is not a move.
  const hint = '/* c8 ignore next */\nreturn false;\n';
  assert.deepEqual(relocatedLines(`${anchor}${context}${hint}`, `${context}${hint}${anchor}${context}`), [2, 3]);
  assert.deepEqual(relocatedLines(`${context}${anchor}${hint}${context}`, `${hint}${context}${anchor}`), [1, 2]);
  assert.deepEqual(relocatedLines(`${anchor}${context}${hint}`, `${context}${hint}${anchor}const changedValue = 0;\n${hint}`), [2, 3]);
  // Each removed baseline line supports one added line. A copy of a moved block fails, and the earlier copy keeps the
  // move, even when the baseline also loses other hidden lines with the same text.
  const anchors = Array.from({ length: 12 }, (_, index) => `export const anchorValue${index} = ${index};\n`).join('');
  const hinted = (name: string, line: string) => `export function ${name}(value: number): boolean {\n${line}\n${hint}}\n`;
  assert.deepEqual(relocatedLines(`${hinted('other', 'if (value) return true;')}${hinted('moved', context.trim())}${anchors}`,
    `${anchors}${hinted('first', context.trim())}${hinted('second', context.trim())}`), [20, 21]);
  // The first added block can move from either removed block, and the second only from the first one. The first block
  // gives up its match, so both moves pass.
  const [alpha, omega] = ['const alphaContextValue = 1;\n', 'const omegaContextValue = 2;\n'];
  assert.deepEqual(relocatedLines(`${alpha}${hint}${omega}separatorOne();\n${alpha}${hint}const baselineTrailingValue = 3;\n${anchors}`,
    `${anchors}${alpha}${hint}const candidateTrailingValue = 4;\nseparatorTwo();\nconst candidateLeadingValue = 5;\n${hint}${omega}`), []);
  // Many equal hidden lines on both sides of a longer anchor exceed the moved-block search limit.
  const equal = `/* c8 ignore start */\n${'return;\n'.repeat(990)}/* c8 ignore stop */\n`;
  const long = Array.from({ length: 1000 }, (_, index) => `export const anchor${index} = ${index};\n`).join('');
  assert.equal(relocatedLines(`${long}${equal}`, `${equal}${long}`), undefined);
});

test('line alignment finds a longest common subsequence and stops at its edit limit', () => {
  let seed = 0x2545f491;
  const random = (limit: number) => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return (seed >>> 0) % limit;
  };
  const lines = (size: number) => Array.from({ length: size }, () => 'abcd'[random(4)]!);
  for (let round = 0; round < 300; round += 1) {
    const [before, after] = [lines(random(12)), lines(random(12))];
    const pairs = [...alignLines(before, after)!].flatMap((from, to) => from < 0 ? [] : [[from, to] as const]);
    pairs.forEach(([from, to], index) => {
      assert.equal(before[from], after[to]);
      if (index) assert.ok(from > pairs[index - 1]![0] && to > pairs[index - 1]![1]);
    });
    const longest = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));
    for (let from = before.length - 1; from >= 0; from -= 1) {
      for (let to = after.length - 1; to >= 0; to -= 1) {
        longest[from]![to] = before[from] === after[to] ? longest[from + 1]![to + 1]! + 1
          : Math.max(longest[from + 1]![to]!, longest[from]![to + 1]!);
      }
    }
    assert.equal(pairs.length, longest[0]![0], JSON.stringify([before, after]));
  }
  assert.equal(alignLines(['x', 'a', 'b', 'y'], ['x', 'c', 'd', 'y'], 3), undefined);
  assert.deepEqual([...alignLines(['x', 'a', 'b', 'y'], ['x', 'c', 'd', 'y'], 4)!], [0, -1, -1, 3]);
  // A pure addition needs no search, so the limit does not apply to it.
  assert.deepEqual([...alignLines(['x'], ['x', 'a', 'b', 'c', 'd'], 3)!], [0, -1, -1, -1, -1]);
});

test('the baseline entry point measures only the baseline and outputs its numbers for agents', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-baseline-entry-'));
  const output = join(directory, 'github-output.txt');
  try {
    const baseline = project(join(directory, 'baseline'), baselineFiles);
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [resolve('src/validate.ts'), 'baseline', baseline], {
      encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output, SDLC_COVERAGE_DIR: join(directory, 'reports') },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(output, 'utf8'), 'coverage={"lines":100,"branches":100}\n');
    assert.match(result.stdout, /^Baseline coverage: lines 100%, branches 100%$/m);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

// Emulates sudo with systemd-run, systemctl, useradd, install, and chmod. While a unit runs, it removes write permission
// from each bound checkout, as the read-only bind does; only a live run on a GitHub-hosted runner tests the kernel boundary.
// All processes here have one owner, so the owner read bit stands for the access of the runner: after a unit ends, a file
// that others cannot read, such as V8 coverage with mode 0600, becomes unreadable. A failed unit stays loaded with its
// result until reset-failed, as without --collect.
const fakeSudoSource = String.raw`
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'sudo.json'), 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(config.log, JSON.stringify(args) + '\n');
if (args[0] !== '-n') process.exit(97);
const user = args[1] === '-u' ? args[2] : undefined;
const [command, ...rest] = args.slice(user === undefined ? 1 : 3);
const name = path.basename(command);
const records = path.join(path.dirname(config.log), 'units');
const walk = (target, change) => {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) return;
  change(target, stat);
  if (stat.isDirectory()) for (const entry of fs.readdirSync(target)) walk(path.join(target, entry), change);
};
if (name === 'chmod') {
  if (user !== 'sdlc-test' || rest.slice(0, 3).join(' ') !== '-R go+rX --') process.exit(96);
  for (const target of rest.slice(3)) walk(target, (file, stat) => fs.chmodSync(file, stat.mode | (stat.isDirectory() ? 0o555 : 0o444)));
  process.exit(0);
}
if (user !== undefined) process.exit(95);
if (name === 'useradd') process.exit(config.useradd ?? 0);
if (name === 'systemctl') {
  const record = path.join(records, rest[rest.length - 1]);
  if (rest[0] === 'show') process.stdout.write(fs.existsSync(record) ? fs.readFileSync(record, 'utf8') : 'Result=success\nExecMainCode=0\nExecMainStatus=0\n');
  if (rest[0] === 'reset-failed') fs.rmSync(record, { force: true });
  process.exit(0);
}
if (name === 'install') {
  const operands = [];
  for (let index = 0; index < rest.length; index += 1) {
    if (['-m', '-o', '-g'].includes(rest[index])) index += 1;
    else if (rest[index] !== '-d') operands.push(rest[index]);
  }
  if (rest.includes('-d')) for (const directory of operands) fs.mkdirSync(directory, { recursive: true });
  else fs.copyFileSync(operands[0], operands[1]);
  process.exit(0);
}
if (name !== 'systemd-run') process.exit(98);
const end = rest.indexOf('--');
const options = rest.slice(0, end);
const [program, ...programArgs] = rest.slice(end + 1);
const env = {};
const bound = [];
const writable = [];
let cwd;
let unit;
for (let index = 0; index < options.length; index += 1) {
  const option = options[index];
  if (option.startsWith('--setenv=')) {
    const pair = option.slice(9);
    env[pair.slice(0, pair.indexOf('='))] = pair.slice(pair.indexOf('=') + 1);
  } else if (option.startsWith('--working-directory=')) cwd = option.slice(20);
  else if (option.startsWith('--unit=')) unit = option.slice(7) + '.service';
  else if (option === '--property' && options[index + 1].startsWith('BindReadOnlyPaths=')) bound.push(...options[index + 1].slice(18).split(' '));
  else if (option === '--property' && options[index + 1].startsWith('ReadWritePaths=')) writable.push(...options[index + 1].slice(15).split(' '));
}
const probe = programArgs[1] === 'probe';
if (probe && config.probe === 'pass') process.exit(0);
const mode = (target, writable) => {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) return;
  if (!stat.isDirectory()) return fs.chmodSync(target, writable ? 0o644 : 0o444);
  if (writable) fs.chmodSync(target, 0o755);
  for (const entry of fs.readdirSync(target)) mode(path.join(target, entry), writable);
  if (!writable) fs.chmodSync(target, 0o555);
};
if (config.readOnly) for (const target of bound) mode(target, false);
const result = spawnSync(program, programArgs, { cwd, env, stdio: 'inherit' });
if (config.readOnly) for (const target of bound) mode(target, true);
for (const target of writable) {
  walk(target, (file, stat) => { if (stat.isFile() && !(stat.mode & 0o004)) fs.chmodSync(file, stat.mode & ~0o400); });
}
const status = !probe && config.exit !== undefined ? config.exit : result.status ?? 255;
if (status !== 0) {
  fs.mkdirSync(records, { recursive: true });
  fs.writeFileSync(path.join(records, unit), !probe && config.show !== undefined ? config.show : status === 255 ?
    'Result=signal\nExecMainCode=2\nExecMainStatus=9\n' : 'Result=exit-code\nExecMainCode=1\nExecMainStatus=' + status + '\n');
}
process.exit(status);
`;

function fakeSudo(directory: string,
  config: { probe: 'pass' | 'real'; readOnly?: boolean; exit?: number; show?: string; useradd?: number }) {
  const bin = join(directory, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(directory, 'sudo.log');
  writeFileSync(log, '');
  writeFileSync(join(bin, 'sudo.json'), JSON.stringify({ ...config, log }));
  writeFileSync(join(bin, 'sudo'), `#!${process.execPath}\n${fakeSudoSource}`);
  chmodSync(join(bin, 'sudo'), 0o755);
  return { sandbox: { user: 'sdlc-test', root: join(directory, 'root'), sudo: join(bin, 'sudo') },
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]) };
}
const units = (calls: string[][]) => calls.flatMap((call, index) => call[1] === '/usr/bin/systemd-run' ? [{ call, index }] : []);

test('limit 4: a sandboxed suite runs only node --test as the test user after a probe, without control tools, and stops each unit', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-sandbox-'));
  try {
    const { sandbox, calls } = fakeSudo(directory, { probe: 'pass', readOnly: true, useradd: 9 });
    const baseline = project(join(directory, 'baseline'), baselineFiles);
    const candidate = project(join(directory, 'candidate'), baselineFiles);
    const measured = validateTests(candidate, baseline, policy, join(directory, 'reports'), sandbox);
    assert.deepEqual([measured.total.lines.pct, measured.total.branches.pct], [100, 100]);
    const log = calls();
    assert.deepEqual(log.filter(call => call[1] === '/usr/sbin/useradd'), [['-n', '/usr/sbin/useradd', '--system', '--user-group',
      '--no-create-home', '--home-dir', '/nonexistent', '--shell', '/usr/sbin/nologin', 'sdlc-test']]);
    const started = units(log);
    assert.equal(started.length, 4);
    // Every suite passed, so no unit result was read.
    assert.ok(log.every(call => call[2] !== 'show'));
    for (const [position, { call, index }] of started.entries()) {
      const unit = call.find(argument => argument.startsWith('--unit='))!.slice(7);
      assert.match(unit, position % 2 ? /^sdlc-tests-/ : /^sdlc-probe-/);
      assert.ok(call.includes(position % 2 ? 'RuntimeMaxSec=600s' : 'RuntimeMaxSec=120s'), unit);
      assert.ok(!call.includes('--collect'), unit);
      assert.ok(call.includes('--uid=sdlc-test') && call.includes(`BindReadOnlyPaths=${realpathSync(position < 2 ? baseline : candidate)}`));
      const writable = call.find(argument => argument.startsWith('ReadWritePaths='))!.slice(15).split(' ');
      assert.ok(writable.length === 2 && writable.every(path => path.startsWith(`${sandbox.root}/`)));
      // After the unit stops, the test user, not root, makes its own outputs readable to the runner.
      assert.deepEqual(log.slice(index + 1, index + (position % 2 ? 4 : 3)), [['-n', '/usr/bin/systemctl', 'stop', `${unit}.service`],
        ['-n', '/usr/bin/systemctl', 'reset-failed', `${unit}.service`],
        ...position % 2 ? [['-n', '-u', 'sdlc-test', '/usr/bin/chmod', '-R', 'go+rX', '--', ...writable]] : []]);
      const command = call.slice(call.indexOf('--') + 1);
      const names = call.filter(argument => argument.startsWith('--setenv=')).map(argument => argument.slice(9, argument.indexOf('=', 9)));
      if (position % 2) {
        assert.deepEqual(command.slice(0, 2), [process.execPath, '--test']);
        assert.deepEqual(names, [...process.env.CI ? ['CI'] : [], 'HOME', 'NODE_V8_COVERAGE', 'PATH', 'TMPDIR']);
        // c8, the compiler, and the control checkout stay outside every unit that runs tests.
        assert.ok(call.every(argument => !argument.includes(resolve('.')) && !/node_modules|\/c8\/|typescript/.test(argument)));
      } else {
        assert.deepEqual(command.slice(0, 3), [process.execPath, join(sandbox.root, 'sandbox-probe.ts'), 'probe']);
        assert.ok(!names.includes('NODE_V8_COVERAGE'));
        assert.ok(JSON.parse(command[3]!).hidden.includes(resolve('.')));
      }
    }
    for (const suite of ['baseline', 'candidate']) {
      const raw = readdirSync(join(directory, 'reports', suite, 'raw'));
      assert.ok(raw.length > 0 && raw.every(name => /^coverage-\d+-\d+-\d+\.json$/.test(name)));
      assert.ok(existsSync(join(directory, 'reports', suite, 'tests.tap')));
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('limits 1 and 2: in the sandbox, a test cannot change, delete, or add a measured file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-sandbox-writes-'));
  try {
    const { sandbox } = fakeSudo(directory, { probe: 'pass', readOnly: true });
    const writes = 'import assert from "node:assert/strict"; import { appendFileSync, rmSync, writeFileSync } from "node:fs"; ' +
      'import test from "node:test";\ntest("the checkout is read-only", () => {\n  const denied = { code: /^(EACCES|EPERM|EROFS)$/ };\n' +
      '  assert.throws(() => appendFileSync(new URL("../src/text/cut.ts", import.meta.url), "/* c8 ignore next */\\n"), denied);\n' +
      '  assert.throws(() => rmSync(new URL("../src/text/cut.ts", import.meta.url)), denied);\n' +
      '  assert.throws(() => writeFileSync(new URL("../src/added.ts", import.meta.url), "/* c8 ignore next */\\n"), denied);\n});\n';
    const files = { ...baselineFiles, 'test/write.test.ts': writes };
    const baseline = project(join(directory, 'baseline'), baselineFiles);
    const candidate = project(join(directory, 'candidate'), files);
    const measured = validateTests(candidate, baseline, policy, join(directory, 'reports'), sandbox);
    assert.deepEqual([measured.total.lines.pct, measured.total.branches.pct], [100, 100]);
    assert.equal(readFileSync(join(candidate, 'src/text/cut.ts'), 'utf8'), baselineFiles['src/text/cut.ts']);
    assert.equal(existsSync(join(candidate, 'src/added.ts')), false);
    // Without the sandbox, the same writes succeed, so the test fails.
    const unsandboxed = failure(() => validateTests(project(join(directory, 'plain'), files), baseline, policy, join(directory, 'plain-reports')));
    assert.ok(unsandboxed instanceof ScannerFailure);
    assert.match(unsandboxed.message, /^Candidate tests failed: 1 failing test\n/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('limit 3: raw coverage data is collected without links, but in-process code can still forge counts for a measured file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-sandbox-raw-'));
  try {
    const { sandbox } = fakeSudo(directory, { probe: 'pass', readOnly: true });
    const baseline = project(join(directory, 'baseline'), baselineFiles);
    const linked = failure(() => validateTests(project(join(directory, 'linked'), { ...baselineFiles,
      'test/link.test.ts': 'import { symlinkSync } from "node:fs"; import { join } from "node:path";\n' +
        `symlinkSync(${JSON.stringify(join(directory, 'secret.json'))}, join(process.env.NODE_V8_COVERAGE, "coverage-1-1-1.json"));\n` }),
    baseline, policy, join(directory, 'linked-reports'), sandbox));
    assert.ok(linked instanceof Error && !(linked instanceof ScannerFailure));
    assert.equal(linked.message, 'The raw coverage directory has an unexpected entry: "coverage-1-1-1.json"');
    // The residual: V8 writes coverage inside the test process, so code there can raise the counts of a measured file
    // that it loaded. The uncovered fallback branch then counts as covered.
    const forge = 'import { readdirSync, readFileSync, writeFileSync } from "node:fs"; import { join } from "node:path"; ' +
      'import test from "node:test"; import v8 from "node:v8"; import { cut } from "../src/text/cut.ts";\n' +
      'test("forges", () => {\n  cut("ab", 5);\n  v8.takeCoverage();\n  const directory = process.env.NODE_V8_COVERAGE;\n' +
      '  for (const name of readdirSync(directory)) {\n    const data = JSON.parse(readFileSync(join(directory, name), "utf8"));\n' +
      '    for (const script of data.result) if (script.url.endsWith("/src/text/cut.ts")) {\n' +
      '      for (const block of script.functions) for (const range of block.ranges) range.count = 1;\n    }\n' +
      '    writeFileSync(join(directory, name), JSON.stringify(data));\n  }\n});\n';
    const forged = validateTests(project(join(directory, 'forged'), { ...unreachable, 'test/forge.test.ts': forge }), baseline, policy,
      join(directory, 'forged-reports'), sandbox);
    assert.equal(forged.total.branches.pct, 100);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a sandbox that fails its probe or its setup runs no test, and an abnormal unit result is not a proven candidate defect', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-sandbox-probe-'));
  try {
    const baseline = project(join(directory, 'baseline'), baselineFiles);
    const weak = fakeSudo(join(directory, 'weak'), { probe: 'real' });
    const probed = failure(() => validateTests(baseline, baseline, policy, join(directory, 'weak-reports'), weak.sandbox));
    assert.ok(probed instanceof Error && !(probed instanceof ScannerFailure));
    assert.match(probed.message, /^Baseline tests failed before the candidate ran: The test sandbox failed its isolation probe: The test sandbox is weaker than required: runs as /);
    assert.equal(units(weak.calls()).length, 1);
    const denied = fakeSudo(join(directory, 'denied'), { probe: 'pass', useradd: 1 });
    assert.throws(() => runTestSuite(baseline, policy, join(directory, 'denied-reports'), true, denied.sandbox),
      /^Error: Test sandbox setup failed: \/usr\/sbin\/useradd exited with 1: $/);
    assert.equal(units(denied.calls()).length, 0);
    const failing = project(join(directory, 'failing'), { ...baselineFiles,
      'test/wrong.test.ts': 'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("wrong", () => assert.equal(1, 2));\n' });
    const ordinary = failure(() => runTestSuite(failing, policy, join(directory, 'ordinary'), true, fakeSudo(join(directory, 'ordinary'),
      { probe: 'pass' }).sandbox));
    assert.ok(ordinary instanceof ScannerFailure);
    // systemd-run exits with 255 after a signal, and with 1 after a core dump, an OOM kill, or a timeout, as after a failing
    // test. Only the unit result from systemd separates them, so the same TAP records prove nothing.
    for (const [name, exit, show] of [['signal', 255, undefined], ['core-dump', 1, 'Result=core-dump\nExecMainCode=3\nExecMainStatus=11\n'],
      ['oom-kill', 1, 'Result=oom-kill\nExecMainCode=2\nExecMainStatus=9\n'],
      ['timeout', 1, 'Result=timeout\nExecMainCode=2\nExecMainStatus=15\n']] as const) {
      const abnormal = fakeSudo(join(directory, name), { probe: 'pass', exit, ...show ? { show } : {} });
      const stopped = failure(() => runTestSuite(failing, policy, join(directory, `${name}-reports`), true, abnormal.sandbox));
      assert.ok(stopped instanceof Error && !(stopped instanceof ScannerFailure), name);
      assert.equal(stopped.message, 'Typecheck or test execution failed');
      const tests = units(abnormal.calls()).at(-1)!;
      const unit = `${tests.call.find(argument => argument.startsWith('--unit='))!.slice(7)}.service`;
      assert.deepEqual(abnormal.calls().slice(tests.index + 1, tests.index + 3).map(call => call.slice(2, 3).concat(call.at(-1)!)),
        [['show', unit], ['stop', unit]], name);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('the entry points use the sandbox that the workflow configures', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-sandbox-entry-'));
  const output = join(directory, 'github-output.txt');
  try {
    const { sandbox, calls } = fakeSudo(directory, { probe: 'pass', readOnly: true });
    const baseline = project(join(directory, 'baseline'), baselineFiles);
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [resolve('src/validate.ts'), 'baseline', baseline], { encoding: 'utf8', env: { ...process.env,
      GITHUB_OUTPUT: output, SDLC_COVERAGE_DIR: join(directory, 'reports'), SDLC_TEST_USER: sandbox.user, SDLC_TEST_ROOT: sandbox.root,
      SDLC_TEST_SUDO: sandbox.sudo } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(output, 'utf8'), 'coverage={"lines":100,"branches":100}\n');
    assert.deepEqual(units(calls()).map(({ call }) => call.find(arg => arg.startsWith('RuntimeMaxSec='))),
      ['RuntimeMaxSec=120s', 'RuntimeMaxSec=600s']);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
