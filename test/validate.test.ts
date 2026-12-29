import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { blockerSchema, policySchema } from '../src/contracts.ts';
import { coverageFailures, runTestSuite, ScannerFailure, validateAudit, validateCoverage, validateSarif, validateSecrets, validateTests } from '../src/validate.ts';

const policy = policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')));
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

test('dependency audit cannot pass with missing data or high-severity vulnerabilities', () => {
  assert.doesNotThrow(() => validateAudit({ metadata: { vulnerabilities: { high: 0, critical: 0 } } }));
  assert.throws(() => validateAudit({ metadata: { vulnerabilities: { high: 1, critical: 0 } } }), /vulnerabilities/);
  assert.throws(() => validateAudit({ error: 'Network unavailable' }));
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
    assert.equal(readFileSync(output, 'utf8'), '');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('secret findings and malformed scanner output block the gate', () => {
  assert.doesNotThrow(() => validateSecrets([]));
  assert.throws(() => validateSecrets([{ RuleID: 'credential' }]), /potential credentials/);
  assert.throws(() => validateSecrets({ success: true }));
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

    const typed = failure(() => runTestSuite(project(join(directory, 'typecheck'), { 'test/cut.test.ts': baselineTest,
      'src/text/cut.ts': 'export function cut(text: string, max: number): string {\n  const size: number = "x";\n  return text.slice(0, size);\n}\n',
      'src/main.ts': 'export const flag: boolean = 1;\n' }), policy, join(directory, 'typecheck-reports'), true));
    assert.ok(typed instanceof ScannerFailure);
    assert.deepEqual(typed.blocker.diagnostics.map(({ ruleId, path, line, message }) => ({ ruleId, path, line, message })), [
      { ruleId: 'typecheck.TS2322', path: undefined, line: undefined,
        message: 'TS2322 at src/main.ts:1:14: Type \'number\' is not assignable to type \'boolean\'.' },
      { ruleId: 'typecheck.TS2322', path: 'src/text/cut.ts', line: 2,
        message: 'TS2322 at src/text/cut.ts:2:9: Type \'string\' is not assignable to type \'number\'.' },
    ]);
    assert.match(typed.message, /^Candidate typecheck failed with 2 errors\n/);

    // Without diagnosis, and for any baseline failure, the cause is not proven and the result stays unstructured.
    const unproven = failure(() => runTestSuite(join(directory, 'typecheck'), policy, join(directory, 'plain'), false));
    assert.ok(!(unproven instanceof ScannerFailure));
    const broken = failure(() => validateTests(join(directory, 'coverage'), join(directory, 'typecheck'), policy,
      join(directory, 'broken-reports')));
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
    assert.match(unproven.diagnostics, /^Baseline tests failed before the candidate ran: No tests discovered/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
