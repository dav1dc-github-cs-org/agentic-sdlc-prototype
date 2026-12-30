import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { isRepairableSourcePath, isSafePath } from './changes.ts';
import { maxFindingChars, maxFindings, policySchema, type Advisories, type Blocker, type Policy } from './contracts.ts';
import { collectCoverage, prepareSandbox, probeFile, readUntrusted, runSandboxed, sandboxDirectories, sandboxFromEnvironment,
  sandboxPath, shareOutputs, type ProbeSpec, type Sandbox, type SandboxRun } from './sandbox.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const percentage = z.number().finite().min(0).max(100);
const coverageSchema = z.object({ total: z.object({
  lines: z.object({ pct: percentage }), branches: z.object({ pct: percentage }),
}) });
export type Coverage = z.infer<typeof coverageSchema>;
type Diagnostic = Blocker['diagnostics'][number];
type Metric = 'lines' | 'branches';
export interface CoverageFailure { metric: Metric; message: string }

export class ScannerFailure extends Error {
  readonly blocker: Blocker;
  constructor(message: string, blocker: Blocker) {
    super(message);
    this.blocker = blocker;
  }
}

export function coverageFailures(baseline: unknown, candidate: unknown, policy: Policy): CoverageFailure[] {
  const before = coverageSchema.parse(baseline).total;
  const after = coverageSchema.parse(candidate).total;
  return (['lines', 'branches'] as const).flatMap(metric => {
    const [previous, current, minimum] = [before[metric].pct, after[metric].pct, policy.coverage[metric]];
    if (current < minimum) {
      return [{ metric, message: `${metric} coverage is ${current}%, below the minimum of ${minimum}% (baseline ${previous}%)` }];
    }
    if (previous - current > policy.coverage.maxDrop + 0.001) {
      return [{ metric, message: `${metric} coverage regressed from ${previous}% to ${current}% ` +
        `(maximum drop ${policy.coverage.maxDrop} points)` }];
    }
    return [];
  });
}

export function validateCoverage(baseline: unknown, candidate: unknown, policy: Policy): void {
  const failure = coverageFailures(baseline, candidate, policy)[0];
  if (failure) throw new Error(failure.message);
}

export function validateAudit(input: unknown, lockfile = 'package-lock.json'): void {
  const report = z.object({ metadata: z.object({ vulnerabilities: z.object({
    high: z.number().int().nonnegative(), critical: z.number().int().nonnegative(),
  }) }) }).safeParse(input);
  if (!report.success) {
    const failure = z.object({ error: z.object({ code: z.string().optional(), summary: z.string() }) }).safeParse(input);
    throw new Error(failure.success ? clean(`Dependency audit could not run: ${failure.data.error.code ?? 'error'}: ` +
      failure.data.error.summary, 1000) : 'Dependency audit report is malformed');
  }
  const { high, critical } = report.data.metadata.vulnerabilities;
  if (!high && !critical) return;
  const entries = z.object({ vulnerabilities: z.record(z.string(), z.unknown()) }).safeParse(input);
  const found = new Map<string, { rank: number; name: string; id: string; diagnostic: Diagnostic }>();
  for (const value of Object.values(entries.success ? entries.data.vulnerabilities : {})) {
    const entry = vulnerableSchema.safeParse(value);
    if (!entry.success) continue;
    const nodes = entry.data.nodes.slice(0, 3).join(', ');
    // A string names a vulnerable dependency with its own entry; only an advisory object describes a finding.
    for (const via of entry.data.via) {
      const advisory = advisorySchema.safeParse(via);
      if (!advisory.success) continue;
      const { severity, title = 'untitled advisory', url = '', source = 'unknown', range } = advisory.data;
      const name = advisory.data.name ?? entry.data.name;
      const id = /GHSA(?:-[0-9a-z]{4}){3}/i.exec(url)?.[0] ?? `npm-advisory-${source}`;
      found.set(`${id} ${name}`, { rank: severity === 'critical' ? 0 : 1, name, id, diagnostic: {
        tool: 'audit', ruleId: clean(id, 160), path: lockfile,
        message: clean(`${severity} ${id} in ${name}${range ? ` ${range}` : ''}${nodes ? ` at ${nodes}` : ''}: ${title}` +
          fixText(entry.data.fixAvailable), 1000) } });
    }
  }
  const diagnostics = [...found.values()].sort((first, second) => first.rank - second.rank ||
    first.name.localeCompare(second.name) || first.id.localeCompare(second.id)).map(item => item.diagnostic);
  if (!diagnostics.length) diagnostics.push({ tool: 'audit', path: lockfile, message: 'The audit report lists no high or critical advisory' });
  throw checkFailure(`Dependency audit found ${count(high + critical, 'package')} with high or critical vulnerabilities in ${lockfile}`,
    diagnostics, diagnostics.length, 'The dependency audit must find no high or critical vulnerabilities',
    ['Update the vulnerable packages in the lockfile to fixed versions and rerun the same audit policy']);
}

const loose = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
const advisorySchema = z.object({ severity: z.enum(['critical', 'high']), name: loose(z.string()), title: loose(z.string()),
  url: loose(z.string()), source: loose(z.union([z.number(), z.string()])), range: loose(z.string()) });
const vulnerableSchema = z.object({ name: z.string(), via: z.array(z.unknown()), nodes: z.array(z.string()).catch([]),
  fixAvailable: loose(z.union([z.boolean(), z.object({ name: z.string(), version: z.string(), isSemVerMajor: z.boolean().optional() })])) });

function fixText(fix: z.infer<typeof vulnerableSchema>['fixAvailable']): string {
  if (fix === true) return '; npm audit fix can update it within the declared ranges';
  if (fix === false) return '; no fix is available';
  return fix ? `; the fix requires ${fix.name}@${fix.version}${fix.isSemVerMajor ? ', a major version change' : ''}` : '';
}

export function validateSarif(input: unknown, advisories: Advisories = { diagnostics: [], omitted: 0 }): Advisories {
  const component = z.object({ rules: z.array(z.object({
    id: z.string(), properties: z.record(z.string(), z.unknown()).optional(),
  })).default([]) });
  const sarif = z.object({ runs: z.array(z.object({
    tool: z.object({ driver: component, extensions: z.array(component).default([]) }),
    results: z.array(z.object({
      ruleId: z.string().optional(), ruleIndex: z.number().int().nonnegative().optional(),
      rule: z.object({
        index: z.number().int().nonnegative().optional(),
        toolComponent: z.object({ index: z.number().int().nonnegative().optional() }).optional(),
      }).optional(),
      level: z.string().optional(),
      message: loose(z.object({ text: z.string().optional(), markdown: z.string().optional() })),
      locations: z.array(z.object({ physicalLocation: z.object({
        artifactLocation: z.object({ uri: z.string().optional() }).optional(),
        region: z.object({ startLine: z.number().int().positive().optional() }).optional(),
      }).optional() })).default([]),
    })).default([]),
  })).min(1) }).parse(input);
  let blocking = 0;
  const details: string[] = [];
  const diagnostics: Blocker['diagnostics'] = [];
  for (const run of sarif.runs) {
    // Query packs declare their rules in tool.extensions, so the driver alone under-reports severity.
    const declared = new Map([run.tool.driver, ...run.tool.extensions]
      .flatMap(source => source.rules).map(rule => [rule.id, rule]));
    for (const result of run.results) {
      const owner = result.rule?.toolComponent?.index === undefined ? run.tool.driver :
        run.tool.extensions[result.rule.toolComponent.index];
      const index = result.rule?.index ?? result.ruleIndex;
      const rule = (result.ruleId === undefined ? undefined : declared.get(result.ruleId)) ??
        (index === undefined ? undefined : owner?.rules[index]);
      const severity = Number(rule?.properties?.['security-severity']);
      const location = result.locations[0]?.physicalLocation;
      const line = location?.region?.startLine;
      if (result.level === 'error' || !Number.isFinite(severity) || severity >= 7) {
        blocking += 1;
        if (details.length < 10) {
          const identifier = (result.ruleId ?? rule?.id ?? 'unknown rule').replace(/\s+/g, ' ').slice(0, 200);
          const path = (location?.artifactLocation?.uri ?? 'unknown location').replace(/\s+/g, ' ').slice(0, 300);
          details.push(`${identifier} at ${path}${line === undefined ? '' : `:${line}`} ` +
            `(security severity ${Number.isFinite(severity) ? severity : 'unclassified'})`);
          diagnostics.push({ tool: 'codeql', ruleId: identifier.slice(0, 160), path: path.slice(0, 240),
            ...(line === undefined ? {} : { line }), message: details[details.length - 1]! });
        }
      } else if (advisories.diagnostics.length < maxFindings) {
        const diagnostic = {
          ruleId: clean(result.ruleId ?? rule?.id ?? '', 160) || 'unknown rule',
          path: clean(location?.artifactLocation?.uri ?? '', 240) || 'unknown location',
          ...(line === undefined ? {} : { line }), level: clean(result.level ?? '', 32) || 'warning', securitySeverity: severity,
          message: clean(result.message?.text ?? result.message?.markdown ?? '', 2000) || 'No CodeQL message provided',
        };
        if (JSON.stringify([...advisories.diagnostics, diagnostic]).length <= maxFindingChars) advisories.diagnostics.push(diagnostic);
        else advisories.omitted += 1;
      } else {
        advisories.omitted += 1;
      }
    }
  }
  if (blocking) {
    const omitted = blocking > details.length ? `\n${blocking - details.length} additional findings omitted.` : '';
    throw new ScannerFailure(`CodeQL found ${blocking} blocking or unclassified findings\n${details.join('\n')}${omitted}`, {
      category: 'candidate_defect', scope: 'repository', paths: [...new Set(diagnostics.map(item => item.path!))],
      constraint: 'Required CodeQL findings policy', diagnostics, remedies: ['Repair the identified findings and rerun the same scanner policy'],
    });
  }
  return advisories;
}

const findingSchema = z.object({ RuleID: loose(z.string()), Description: loose(z.string()), File: loose(z.string()),
  StartLine: loose(z.number().int().positive()) });

export function validateSecrets(input: unknown, directory = '.'): void {
  const findings = z.array(z.unknown()).parse(input);
  if (!findings.length) return;
  // Only the rule, the location, and the configured description are read: the redacted match and secret stay in the report.
  const diagnostics = findings.map((item): Diagnostic => {
    const parsed = findingSchema.safeParse(item);
    const finding = parsed.success ? parsed.data : {};
    const rule = clean(finding.RuleID ?? '', 160) || 'unknown rule';
    const file = finding.File === undefined ? undefined : relativeTo(directory, resolve(finding.File));
    const line = finding.StartLine;
    return { tool: 'secrets', ruleId: rule,
      ...(file !== undefined && file.length <= 240 && isSafePath(file) ? { path: file, ...(line ? { line } : {}) } : {}),
      message: clean(`Potential ${rule} credential${file === undefined ? '' : ` at ${file}${line ? `:${line}` : ''}`}` +
        (finding.Description ? `: ${finding.Description}` : ''), 1000) };
  });
  throw checkFailure(`Secret scanning found ${count(findings.length, 'potential credential')}`, diagnostics, findings.length,
    'Secret scanning must find no credentials in the scanned source',
    ['Revoke or rotate each exposed credential, then remove it through a reviewed change',
      'Continue with /sdlc revise, or with /sdlc amend when an approved plan exists'], 'capability_gap',
    // A diagnostic without a path shows that the list does not place every finding, so no dependency route can apply.
    omitted => ({ tool: 'secrets', message: `${count(omitted, 'more potential credential')} not listed, so their files are not known` }));
}

const clean = (value: string, limit: number) => value.replace(/\s+/g, ' ').trim().slice(0, limit);
const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? '' : 's'}`;

// Runner output names absolute paths; a diagnostic keeps only a path inside the checked directory.
function relativeTo(directory: string, path: string): string | undefined {
  if (!isAbsolute(path)) return path.replaceAll('\\', '/');
  const bases = new Set([resolve(directory)]);
  try { bases.add(realpathSync(directory)); } catch { /* An unresolvable directory has no real path to compare. */ }
  for (const base of bases) if (path.startsWith(`${base}${sep}`)) return path.slice(base.length + 1).split(sep).join('/');
  return undefined;
}

function checkFailure(header: string, found: Diagnostic[], total: number, constraint: string, remedies: string[],
  category: Blocker['category'] = 'candidate_defect', unlisted?: (omitted: number) => Diagnostic): ScannerFailure {
  const diagnostics = found.slice(0, 20);
  const blocker = (): Blocker => ({ category, scope: 'repository',
    paths: [...new Set(diagnostics.flatMap(item => item.path ? [item.path] : []))].sort(), constraint, diagnostics, remedies });
  // The check result discards an encoded blocker above 32,000 characters, so the list shrinks instead.
  while (diagnostics.length > 1 && JSON.stringify(blocker()).length > 30_000) diagnostics.pop();
  const omitted = total - diagnostics.length;
  const message = `${header}\n${diagnostics.map(item => item.message).join('\n')}` +
    (omitted > 0 ? `\n${omitted} additional diagnostics omitted.` : '');
  if (unlisted && omitted > 0) {
    if (diagnostics.length === 20) diagnostics.pop();
    diagnostics.push(unlisted(total - diagnostics.length));
  }
  return new ScannerFailure(message, blocker());
}

function typecheckFailure(output: string, policy: Policy): ScannerFailure | undefined {
  const errors = output.split(/\r?\n/).flatMap((line): { code: string; text: string; path?: string; line?: number; column?: string }[] => {
    const located = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(line);
    if (located) return [{ path: located[1]!.replaceAll('\\', '/'), line: Number(located[2]), column: located[3]!,
      code: located[4]!, text: located[5]! }];
    const global = /^error (TS\d+): (.*)$/.exec(line);
    return global ? [{ code: global[1]!, text: global[2]! }] : [];
  });
  if (!errors.length) return undefined;
  const diagnostics = errors.slice(0, 20).map((error): Diagnostic => ({ tool: 'tests', ruleId: `typecheck.${error.code}`,
    ...(error.path && error.line && isRepairableSourcePath(error.path, policy) ? { path: error.path, line: error.line } : {}),
    message: clean(`${error.code}${error.path ? ` at ${error.path}:${error.line}:${error.column}` : ''}: ${error.text}`, 1000) }));
  return checkFailure(`Candidate typecheck failed with ${count(errors.length, 'error')}`, diagnostics, errors.length,
    'The candidate must pass the TypeScript typecheck of its approved configuration',
    ['Repair the reported type errors in the candidate source']);
}

const unquote = (value: string) => /^'(.*)'$/s.exec(value)?.[1]!.replaceAll("''", "'") ?? (value === '~' ? '' : value);
const unescape = (value: string) => value.replace(/\\([\\#nrtbfv])/g, (_, character: string) => '\\#'.includes(character) ? character : ' ');

function testFailure(tap: string, directory: string, policy: Policy): ScannerFailure | undefined {
  const lines = tap.split(/\r?\n/);
  const parents: string[] = [];
  const diagnostics: Diagnostic[] = [];
  let total = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const subtest = /^(\s*)# Subtest: (.*)$/.exec(lines[index]!);
    if (subtest) {
      parents.length = Math.floor(subtest[1]!.length / 4);
      parents.push(unescape(subtest[2]!));
      continue;
    }
    const heading = /^(\s*)not ok \d+ - (.*)$/.exec(lines[index]!);
    if (!heading) continue;
    const indent = `${heading[1]!}  `;
    const fields = new Map<string, string>();
    if (lines[index + 1] === `${indent}---`) {
      let key = '';
      // The cursor skips the whole block, so failure text that resembles TAP is never read as a result.
      for (index += 2; index < lines.length && lines[index] !== `${indent}...`; index += 1) {
        const line = lines[index]!;
        const field = line.startsWith(indent) ? /^([A-Za-z]+): ?(.*)$/.exec(line.slice(indent.length)) : null;
        if (field) fields.set(key = field[1]!, field[2]!);
        else if (key && line.startsWith(`${indent}  `)) fields.set(key, `${fields.get(key)}\n${line.slice(indent.length + 2)}`);
      }
    }
    // Node reports a parent of failed subtests, and a test cancelled with its parent, in addition to the cause. A test
    // timeout and a test process that a signal stopped do not prove a candidate defect, even when c8 exits normally.
    if (/ # TODO\b/i.test(heading[2]!) || unquote(fields.get('signal') ?? '') ||
        ['subtestsFailed', 'cancelledByParent', 'testTimeoutFailure'].includes(unquote(fields.get('failureType') ?? ''))) continue;
    total += 1;
    if (diagnostics.length >= 20) continue;
    const name = [...parents.slice(0, Math.floor(heading[1]!.length / 4)), unescape(heading[2]!)].join(' > ');
    let location = unquote(fields.get('location') ?? '');
    if (location.startsWith('file:')) {
      try { location = fileURLToPath(location); } catch { location = ''; }
    }
    const at = /^(.*):(\d+):(\d+)$/.exec(location);
    const path = at ? relativeTo(directory, at[1]!) : undefined;
    const [first = '', ...rest] = (fields.get('error') ?? '').split('\n');
    const error = (/^[|>][-+]?$/.test(first.trim()) ? rest : [unquote(first), ...rest])
      .map(line => line.trim()).filter(Boolean).slice(0, 3).join(' ') || 'no error message';
    const exit = unquote(fields.get('exitCode') ?? '');
    diagnostics.push({ tool: 'tests', ruleId: 'test.failure',
      ...(at && path && isRepairableSourcePath(path, policy) ? { path, line: Number(at[2]) } : {}),
      message: clean(`Test "${name}" failed${at && path ? ` at ${path}:${at[2]}:${at[3]}` : ''}` +
        `${/^[1-9]\d*$/.test(exit) ? ` (exit code ${exit})` : ''}: ${error}`, 1000) });
  }
  if (!total) return undefined;
  return checkFailure(`Candidate tests failed: ${count(total, 'failing test')}`, diagnostics, total,
    'Every baseline and candidate test must pass', ['Repair the candidate so that the failing tests pass',
      'Keep existing baseline tests unchanged']);
}

interface FileGaps { lines: number[]; branches: number[]; found: Record<Metric, number>; hit: Record<Metric, number> }

function coverageGaps(file: string, directory: string): Map<string, FileGaps> {
  const files = new Map<string, FileGaps>();
  let content = '';
  try { content = readFileSync(file, 'utf8'); } catch { return files; }
  let current: FileGaps | undefined;
  for (const line of content.split(/\r?\n/)) {
    const source = /^SF:(.+)$/.exec(line);
    if (source) {
      const path = relativeTo(directory, source[1]!);
      current = path === undefined ? undefined :
        { lines: [], branches: [], found: { lines: 0, branches: 0 }, hit: { lines: 0, branches: 0 } };
      if (path !== undefined) files.set(path, current!);
      continue;
    }
    const entry = current && /^(DA|BRDA|LF|LH|BRF|BRH):(.*)$/.exec(line);
    if (line === 'end_of_record') current = undefined;
    if (!current || !entry) continue;
    const values = entry[2]!.split(',');
    // DA:<line>,<hits> and BRDA:<line>,<block>,<branch>,<taken>; "-" marks a branch whose block never ran.
    if (entry[1] === 'DA' && values[1] === '0') current.lines.push(Number(values[0]));
    else if (entry[1] === 'BRDA' && ['0', '-'].includes(values[3] ?? '')) current.branches.push(Number(values[0]));
    else if (entry[1] === 'LF' || entry[1] === 'BRF') current.found[entry[1] === 'LF' ? 'lines' : 'branches'] = Number(values[0]);
    else if (entry[1] === 'LH' || entry[1] === 'BRH') current.hit[entry[1] === 'LH' ? 'lines' : 'branches'] = Number(values[0]);
  }
  for (const gaps of files.values()) {
    for (const metric of ['lines', 'branches'] as const) {
      gaps[metric] = [...new Set(gaps[metric])].filter(line => Number.isInteger(line) && line > 0).sort((first, second) => first - second);
    }
  }
  return files;
}

function ranges(lines: number[]): string {
  const parts: string[] = [];
  for (let start = 0; start < lines.length;) {
    let end = start;
    while (end + 1 < lines.length && lines[end + 1] === lines[end]! + 1) end += 1;
    parts.push(start === end ? `${lines[start]}` : `${lines[start]}-${lines[end]}`);
    start = end + 1;
  }
  return parts.length > 12 ? `${parts.slice(0, 12).join(', ')} and ${parts.length - 12} more ranges` : parts.join(', ');
}

function coverageFailure(failures: CoverageFailure[], candidate: string, baseline: string, reports: string,
  policy: Policy): ScannerFailure {
  const after = coverageGaps(join(reports, 'candidate', 'lcov.info'), candidate);
  const before = coverageGaps(join(reports, 'baseline', 'lcov.info'), baseline);
  const share = Math.floor(20 / failures.length);
  const diagnostics: Diagnostic[] = [];
  let total = 0;
  for (const { metric, message } of failures) {
    const gaps = [...after].filter(([, file]) => file[metric].length);
    // Gaps the candidate added come first: a gap that the baseline already had does not explain a regression.
    const added = gaps.filter(([path, file]) => file[metric].length > (before.get(path)?.[metric].length ?? 0));
    const selected = (added.length ? added : gaps).sort(([first, a], [second, b]) =>
      b[metric].length - a[metric].length || first.localeCompare(second));
    total += Math.max(selected.length, 1);
    if (!selected.length) diagnostics.push({ tool: 'tests', ruleId: `coverage.${metric}`, message: clean(message, 1000) });
    for (const [path, file] of selected.slice(0, share)) {
      const [line, found, hit] = [file[metric][0]!, file.found[metric], file.hit[metric]];
      diagnostics.push({ tool: 'tests', ruleId: `coverage.${metric}`, ...(isRepairableSourcePath(path, policy) ? { path, line } : {}),
        message: clean(`${message}. ${path}:${line} has ${metric} coverage ${found ? Math.round(hit / found * 10_000) / 100 : 100}% ` +
          `(${hit} of ${found}); uncovered ${metric === 'lines' ? 'lines' : 'branches at lines'} ${ranges(file[metric])}`, 1000) });
    }
  }
  const { lines, branches, maxDrop } = policy.coverage;
  return checkFailure('Candidate coverage failed the immutable policy', diagnostics, total,
    `Coverage must stay at or above ${lines}% of lines and ${branches}% of branches, and drop at most ${maxDrop} points from the baseline`,
    ['Add tests that run the uncovered lines and branches, or remove code that cannot run',
      'Keep the coverage policy and thresholds unchanged']);
}

// Mirrors Source._parseIgnore of v8-to-istanbul 9.3.0, which c8 uses: `[c|v]8` is its own character class.
function ignoreToken(line: string): { count?: number; start?: boolean } | undefined {
  const next = /^\W*\/\* (?:[cv]8|node:coverage) ignore next (?<count>[0-9]+)/.exec(line);
  if (next) return { count: Number(next.groups!.count) };
  if (/^\W*\/\* (?:[cv]8|node:coverage) ignore next/.test(line)) return { count: 1 };
  if (/\/\* (?:[cv]8|node:coverage) ignore next/.test(line)) return { count: 0 };
  const range = /\/\* [c|v]8 ignore (start|stop)/.exec(line) ?? /\/\* node:coverage (disable|enable)/.exec(line);
  return range ? { start: ['start', 'disable'].includes(range[1]!) } : undefined;
}

// Mirrors Source._buildLines: the trimmed text of each line that a coverage-ignore hint hides, by line number.
export function hiddenLines(content: string): Map<number, string> {
  const hidden = new Map<number, string>();
  let remaining = 0;
  let all = false;
  for (const [index, line] of content.split(/(?<=\r?\n)/u).entries()) {
    let ignored = remaining > 0 || all;
    if (remaining > 0) remaining -= 1;
    const token = ignoreToken(line);
    if (token) {
      ignored = true;
      if (token.count !== undefined) remaining = token.count;
      if (token.start !== undefined) [all, remaining] = [token.start, 0];
    }
    if (ignored) hidden.set(index + 1, line.trim());
  }
  return hidden;
}

// c8 selects sources with minimatch and dot: true, but Node's matcher skips path segments that start with a dot.
const undot = (value: string) => value.split('/').map(part => part.startsWith('.') ? `\u{E000}${part.slice(1)}` : part).join('/');

// test-exclude 8, which c8 uses, also lets each include pattern match the contents of a directory with its name, and
// c8 reads a symbolic link to a file. The walk reads every such file: a superset of the files that c8 can measure.
function measuredSources(checkout: string, policy: Policy): string[] {
  const patterns = policy.sourcePaths.flatMap(pattern => [pattern, `${pattern.replace(/\/$/, '')}/**`]).map(undot);
  const files: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(join(checkout, directory), { withFileTypes: true })) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!['.git', 'node_modules'].includes(entry.name)) visit(path);
        continue;
      }
      let file = entry.isFile();
      if (entry.isSymbolicLink()) try { file = statSync(join(checkout, path)).isFile(); } catch { /* A broken link has no source. */ }
      if (file && patterns.some(pattern => posix.matchesGlob(undot(path), pattern))) files.push(path);
      if (files.length > 10_000) throw new Error('Source-file limit exceeded');
    }
  };
  visit('');
  return files.sort();
}

const sha256 = (content: Uint8Array) => createHash('sha256').update(content).digest('hex');

const lineTexts = (content: string) => content.split(/(?<=\r?\n)/u).map(line => line.trim());

// The text of each line without `//` and `/* */` comments, so a comment cannot count as the code around a moved hint.
// Strings are not parsed: a comment marker in a string removes more text, which can only make the check stricter.
function codeTexts(content: string): string[] {
  let comment = false;
  return content.split(/(?<=\r?\n)/u).map(line => {
    let code = '';
    for (let index = 0; index < line.length; index += 1) {
      if (comment) {
        if (line.startsWith('*/', index)) [comment, index] = [false, index + 1];
      } else if (line.startsWith('/*', index)) [comment, index] = [true, index + 1];
      else if (line.startsWith('//', index)) break;
      else code += line[index];
    }
    return code;
  });
}

// Myers' O(ND) diff, as git diff uses. It returns the baseline index that each candidate line aligns with, or -1. It
// returns undefined when the changed lines need more than `limit` additions and removals, so the caller fails closed.
export function alignLines(baseline: string[], candidate: string[], limit = 2000): Int32Array | undefined {
  const aligned = new Int32Array(candidate.length).fill(-1);
  let start = 0;
  while (start < baseline.length && start < candidate.length && baseline[start] === candidate[start]) {
    aligned[start] = start;
    start += 1;
  }
  let [endBaseline, endCandidate] = [baseline.length, candidate.length];
  while (endBaseline > start && endCandidate > start && baseline[endBaseline - 1] === candidate[endCandidate - 1]) {
    endBaseline -= 1;
    endCandidate -= 1;
    aligned[endCandidate] = endBaseline;
  }
  const [n, m] = [endBaseline - start, endCandidate - start];
  if (!n || !m) return aligned;
  const bound = Math.min(n + m, limit);
  const offset = bound + 1;
  const furthest = new Int32Array(2 * bound + 3);
  // Each step keeps only the diagonals that the next step can read, so memory grows with the square of the edits only.
  const trace: Int32Array[] = [];
  for (let edits = 0; edits <= bound; edits += 1) {
    trace.push(furthest.slice(offset - edits - 1, offset + edits + 2));
    for (let k = -edits; k <= edits; k += 2) {
      let x = k === -edits || (k !== edits && furthest[offset + k - 1]! < furthest[offset + k + 1]!)
        ? furthest[offset + k + 1]! : furthest[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && baseline[start + x] === candidate[start + y]) {
        x += 1;
        y += 1;
      }
      furthest[offset + k] = x;
      if (x < n || y < m) continue;
      for (let step = edits; step >= 0; step -= 1) {
        const window = trace[step]!;
        const at = (diagonal: number) => window[diagonal + step + 1]!;
        const diagonal = x - y;
        const previous = diagonal === -step || (diagonal !== step && at(diagonal - 1) < at(diagonal + 1)) ? diagonal + 1 : diagonal - 1;
        const [previousX, previousY] = [at(previous), at(previous) - previous];
        while (x > previousX && y > previousY) {
          x -= 1;
          y -= 1;
          aligned[start + y] = start + x;
        }
        [x, y] = [previousX, previousY];
      }
      return aligned;
    }
  }
  return undefined;
}

// A hidden candidate line keeps its place when it aligns with a hidden baseline line. Otherwise it can only move in a
// block: added lines that equal removed baseline lines, hide the same lines, and keep at least 20 letters and digits of
// code, not comments, on their visible lines, the minimum of git diff --color-moved. Each removed baseline line can
// support one added line, so a copy of a moved block fails. Returns every other hidden line, or undefined when the files
// differ too much to compare.
export function relocatedLines(baseline: string, candidate: string): number[] | undefined {
  const [before, after] = [lineTexts(baseline), lineTexts(candidate)];
  const [hiddenBefore, hiddenAfter] = [hiddenLines(baseline), hiddenLines(candidate)];
  const aligned = alignLines(before, after);
  if (!aligned) return undefined;
  const code = codeTexts(candidate);
  const kept = new Uint8Array(before.length);
  for (const index of aligned) if (index >= 0) kept[index] = 1;
  const removed = new Map<string, number[]>();
  for (const [line, text] of hiddenBefore) {
    if (kept[line - 1]) continue;
    const lines = removed.get(text);
    if (lines) lines.push(line - 1);
    else removed.set(text, [line - 1]);
  }
  let work = 0;
  const pair = (from: number, to: number) => {
    work += 1;
    return work <= 1_000_000 && from >= 0 && to >= 0 && from < before.length && to < after.length && !kept[from] &&
      aligned[to]! < 0 && before[from] === after[to] && hiddenBefore.has(from + 1) === hiddenAfter.has(to + 1);
  };
  const moved = (from: number, to: number) => {
    let [first, last] = [0, 0];
    while (pair(from - first - 1, to - first - 1)) first += 1;
    while (pair(from + last + 1, to + last + 1)) last += 1;
    let context = 0;
    for (let index = to - first; index <= to + last; index += 1) {
      if (!hiddenAfter.has(index + 1)) context += code[index]!.replace(/[^\p{L}\p{N}]/gu, '').length;
    }
    return context >= 20;
  };
  const known = new Map<number, boolean>();
  const movable = (from: number, to: number) => {
    const key = from * after.length + to;
    if (!known.has(key)) known.set(key, moved(from, to));
    return known.get(key)!;
  };
  // Augmenting paths match each added hidden line to its own removed baseline line: an earlier line can take another
  // match so that a later line gets one. A line keeps its match, so when lines compete, the later lines fail.
  const owner = new Map<number, number>();
  const match = (to: number, tried: Set<number>): boolean => {
    for (const from of removed.get(after[to]!) ?? []) {
      work += 1;
      if (work > 1_000_000) return false;
      if (tried.has(from) || !movable(from, to)) continue;
      tried.add(from);
      const other = owner.get(from);
      if (other === undefined || match(other, tried)) {
        owner.set(from, to);
        return true;
      }
    }
    return false;
  };
  const relocated = [...hiddenAfter.keys()].filter(line => {
    const found = aligned[line - 1]!;
    if (found >= 0) return !hiddenBefore.has(found + 1);
    return !match(line - 1, new Set());
  });
  // Many equal lines can make the search quadratic in each direction; past the limit, the result is not trusted.
  return work > 1_000_000 ? undefined : relocated;
}

// A static check before any code runs. A candidate line that a hint hides must have the text of a line that the baseline
// hides, and it must keep its place or move with the code around it; any other hidden line hides candidate code from
// the gate. It returns the digest of each file that it read.
export function validateHiddenLines(candidate: string, baseline: string, policy: Policy): Map<string, string> {
  const diagnostics: Diagnostic[] = [];
  const digests = new Map<string, string>();
  for (const path of measuredSources(candidate, policy)) {
    const content = readFileSync(join(candidate, path));
    digests.set(path, sha256(content));
    const text = content.toString('utf8');
    const hidden = hiddenLines(text);
    if (!hidden.size) continue;
    let previous = '';
    try { previous = readFileSync(join(baseline, path), 'utf8'); } catch { /* A file that the baseline lacks hides no allowed line. */ }
    const allowed = new Map<string, number>();
    for (const line of hiddenLines(previous).values()) allowed.set(line, (allowed.get(line) ?? 0) + 1);
    const added = [...hidden].filter(([, line]) => {
      const available = allowed.get(line) ?? 0;
      allowed.set(line, available - 1);
      return available < 1;
    }).map(([line]) => line);
    const relocated = added.length || text === previous ? [] : relocatedLines(previous, text);
    const lines = added.length ? added : relocated ?? [...hidden.keys()];
    if (!lines.length) continue;
    diagnostics.push({ tool: 'tests', ruleId: 'coverage.ignore', ...(isRepairableSourcePath(path, policy) ? { path, line: lines[0]! } : {}),
      message: clean(`A coverage-ignore hint hides ${count(lines.length, 'line')} of ${path} ` + (added.length
        ? 'that the baseline does not hide'
        : relocated ? 'that the baseline hides only at another place, without the same code around them'
          : 'in a file that changed too much to compare the places of its hidden lines with the baseline') +
        `: lines ${ranges(lines)}`, 1000) });
  }
  if (diagnostics.length) throw checkFailure(`Coverage-ignore hints hide candidate lines in ${count(diagnostics.length, 'file')}`,
    diagnostics, diagnostics.length, 'A coverage-ignore hint must not hide a line that the baseline does not hide',
    ['Remove the new coverage-ignore hints, then add tests that run the code or remove code that cannot run',
      'Keep the existing hints and the lines that they hide unchanged']);
  return digests;
}

// Outside the sandbox, the tests run in the checkout after the check and c8 reads the files after the tests, so a test
// could add a hint or delete an uncovered file. Each file that the check read must keep its bytes. In the sandbox, the
// checkout is read-only to the tests, and this check stays as a fast first check. Files that a test adds are not checked.
function changedSources(checkout: string, digests: Map<string, string>): { path: string; missing: boolean }[] {
  return [...digests].flatMap(([path, expected]) => {
    let actual: string | undefined;
    try { actual = sha256(readFileSync(join(checkout, path))); } catch { /* A missing or unreadable file has no digest. */ }
    return actual === expected ? [] : [{ path, missing: actual === undefined }];
  });
}

function sourceFailure(changed: { path: string; missing: boolean }[], policy: Policy): ScannerFailure {
  const diagnostics = changed.map(({ path, missing }): Diagnostic => ({ tool: 'tests', ruleId: 'coverage.source',
    ...(isRepairableSourcePath(path, policy) ? { path } : {}),
    message: clean(missing ? `${path} is missing or unreadable after the candidate tests ran` :
      `${path} changed while the candidate tests ran`, 1000) }));
  return checkFailure(`Candidate tests changed ${count(changed.length, 'measured source file')}`, diagnostics, changed.length,
    'Tests must leave each measured source file as the coverage-ignore check read it',
    ['Change the tests so that they do not write, move, or delete measured source files', 'Write test data to a temporary directory']);
}

// The runner reads workflow commands on both streams, and candidate code controls this output. One stream with a token that
// is made after the child exits stops command processing, because the runner shares that state across its stream readers.
export function replay(result: Pick<SpawnSyncReturns<string>, 'stdout' | 'stderr'>): void {
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (!output) return;
  const token = randomUUID();
  process.stdout.write(`::stop-commands::${token}\n${output}${output.endsWith('\n') ? '' : '\n'}::${token}::\n`);
}

export function runTestSuite(checkout: string, policy: Policy, reports: string, diagnose = false, sandbox?: Sandbox): Coverage {
  const files = globSync(policy.testPaths, { cwd: checkout }).sort();
  if (!files.length || files.length > 1000) throw new Error('No tests discovered or test-file limit exceeded');
  // The compiler prints paths relative to the real working directory, so a symbolic link in the path must not differ.
  const directory = realpathSync(checkout);
  mkdirSync(reports, { recursive: true });
  const environment = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'CI']
    .flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
  // Only trusted tools run here: the compiler reads the candidate, and c8 reads the collected coverage data.
  const execute = (args: string[], failed: string, classify?: (stdout: string) => ScannerFailure | undefined) => {
    const result = spawnSync(process.execPath, args, {
      cwd: directory, encoding: 'utf8', timeout: 600_000, maxBuffer: 64_000_000,
      env: environment,
    });
    replay(result);
    if (result.error) throw new Error(`Typecheck or test execution could not complete: ${result.error.message}`);
    if (result.status !== 0) throw (diagnose && result.signal === null ? classify?.(result.stdout ?? '') : undefined) ?? new Error(failed);
  };
  execute([join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--pretty', 'false', '--project', join(directory, 'tsconfig.json')],
    'Typecheck or test execution failed', output => typecheckFailure(output, policy));
  const suite = openSuite(directory, files[0]!, environment, reports, sandbox);
  try {
    const result = suite.run([process.execPath, '--test', '--test-reporter=spec', '--test-reporter-destination=stdout',
      '--test-reporter=tap', `--test-reporter-destination=${join(suite.tap, 'tests.tap')}`, ...files]);
    replay(result);
    if (result.error) throw new Error(`Typecheck or test execution could not complete: ${result.error.message}`);
    const report = readUntrusted(join(suite.tap, 'tests.tap'), 64 * 1024 * 1024)?.toString('utf8');
    if (report !== undefined) writeFileSync(join(reports, 'tests.tap'), report);
    // Only a normal failing exit with parsed evidence proves a candidate defect; a signal or unparsed output does not.
    if (result.status !== 0) {
      throw (diagnose && !result.abnormal && report !== undefined ? testFailure(report, directory, policy) : undefined) ??
        new Error('Typecheck or test execution failed');
    }
    collectCoverage(suite.raw, join(reports, 'raw'));
  } finally { suite.close(); }
  execute([join(root, 'node_modules/c8/bin/c8.js'), 'report', '--config', join(root, '.github/sdlc/coverage.json'),
    '--reports-dir', reports, '--temp-directory', join(reports, 'raw'), ...policy.sourcePaths.map(pattern => `--include=${pattern}`)],
  'Coverage report failed');
  return coverageSchema.parse(JSON.parse(readFileSync(join(reports, 'coverage-summary.json'), 'utf8')));
}

interface Suite { raw: string; tap: string; run(command: string[]): SandboxRun; close(): void }

// Tests write raw V8 coverage and TAP only to these directories; c8 never runs in a test process. In the sandbox, the
// tests run as the test user in a unit that sees the checkout read-only, after a probe in the same unit checks that.
function openSuite(directory: string, testFile: string, environment: Record<string, string>, reports: string,
  sandbox?: Sandbox): Suite {
  if (!sandbox) {
    const work = mkdtempSync(join(tmpdir(), 'sdlc-suite-'));
    const [raw, tap] = [join(work, 'raw'), join(work, 'tap')];
    mkdirSync(raw);
    mkdirSync(tap);
    return { raw, tap, close: () => rmSync(work, { recursive: true, force: true }),
      run: ([command, ...args]) => {
        const result = spawnSync(command!, args, { cwd: directory, encoding: 'utf8', timeout: 600_000,
          maxBuffer: 64_000_000, env: { ...environment, NODE_V8_COVERAGE: raw } });
        return { ...result, abnormal: result.signal !== null };
      } };
  }
  prepareSandbox(sandbox);
  const { raw, tap } = sandboxDirectories(sandbox, ['raw', 'tap']) as { raw: string; tap: string };
  const base = { PATH: sandboxPath(process.execPath), HOME: '/tmp', TMPDIR: '/tmp', ...process.env.CI ? { CI: process.env.CI } : {} };
  const plan = (unit: string, extra: Record<string, string> = {}) => ({ unit, cwd: directory, readOnly: [directory],
    writable: [raw, tap], environment: { ...base, ...extra } });
  const spec: ProbeSpec = { user: sandbox.user, runner: process.getuid?.() ?? -1,
    readOnlyFiles: [join(directory, testFile), process.execPath, probeFile(sandbox)],
    readOnlyDirectories: [directory, dirname(process.execPath), '/usr/local/bin', '/opt', sandbox.root],
    hidden: [root, reports], writable: [raw, tap] };
  const probe = runSandboxed(sandbox, plan(`sdlc-probe-${randomUUID()}`),
    [process.execPath, probeFile(sandbox), 'probe', JSON.stringify(spec)], 120_000);
  if (probe.error || probe.status !== 0) {
    throw new Error(`The test sandbox failed its isolation probe: ${
      clean(`${probe.stdout ?? ''} ${probe.stderr ?? ''}`, 2000) || probe.error?.message || `exit ${probe.status}`}`);
  }
  process.stdout.write(probe.stdout ?? '');
  return { raw, tap, close: () => undefined, run: command => {
    const result = runSandboxed(sandbox, plan(`sdlc-tests-${randomUUID()}`, { NODE_V8_COVERAGE: raw }), command, 600_000);
    shareOutputs(sandbox, [raw, tap]);
    return result;
  } };
}

// Candidate code runs in this job and writes the test report that its outputs come from, so the check result accepts
// only the narrow repair shape.
export function validateTests(candidate: string, baseline: string, policy: Policy, reports: string, sandbox?: Sandbox): Coverage {
  const measured = validateHiddenLines(candidate, baseline, policy);
  let before: Coverage;
  try {
    const trusted = new Map(measuredSources(baseline, policy).map(path => [path, sha256(readFileSync(join(baseline, path)))]));
    before = runTestSuite(baseline, policy, join(reports, 'baseline'), false, sandbox);
    // The candidate runs the same tests, so a baseline test that changes a measured file is not a candidate defect.
    const changed = changedSources(baseline, trusted).map(item => item.path);
    if (changed.length) {
      throw new Error(clean(`The baseline tests changed ${count(changed.length, 'measured source file')}: ` +
        `${changed.slice(0, 10).join(', ')}${changed.length > 10 ? ` and ${changed.length - 10} more` : ''}`, 2000));
    }
  } catch (error) {
    throw new Error(`Baseline tests failed before the candidate ran: ${error instanceof Error ? error.message : String(error)}`);
  }
  const after = runTestSuite(candidate, policy, join(reports, 'candidate'), true, sandbox);
  const changed = changedSources(candidate, measured);
  if (changed.length) throw sourceFailure(changed, policy);
  const failures = coverageFailures(before, after, policy);
  if (failures.length) throw coverageFailure(failures, candidate, baseline, reports, policy);
  return after;
}

function reportFailure(check: () => void, fallback: string): void {
  try {
    check();
  } catch (error) {
    if (process.env.GITHUB_OUTPUT) {
      const diagnostics = error instanceof Error ? error.message.slice(0, 6000) : fallback;
      appendFileSync(process.env.GITHUB_OUTPUT, `diagnostics=${JSON.stringify(diagnostics)}\n`);
      if (error instanceof ScannerFailure) appendFileSync(process.env.GITHUB_OUTPUT, `blocker=${JSON.stringify(error.blocker)}\n`);
    }
    throw error;
  }
}

if (import.meta.main) {
  const policy = policySchema.parse(JSON.parse(readFileSync(join(root, '.github/sdlc/policy.json'), 'utf8')));
  const command = process.argv[2];
  if (command === 'tests') {
    const candidate = resolve(process.argv[3] ?? 'source');
    const baseline = resolve(process.argv[4] ?? 'baseline');
    const reports = resolve(process.env.SDLC_COVERAGE_DIR ?? '.sdlc-output/coverage');
    reportFailure(() => {
      const after = validateTests(candidate, baseline, policy, reports, sandboxFromEnvironment());
      console.log(`Coverage passed: lines ${after.total.lines.pct}%, branches ${after.total.branches.pct}%`);
    }, 'Test validation failed');
  } else if (command === 'baseline') {
    // Only the trusted baseline runs here. Its numbers are context for agents, never gate evidence.
    const measured = runTestSuite(resolve(process.argv[3] ?? 'baseline'), policy,
      resolve(process.env.SDLC_COVERAGE_DIR ?? '.sdlc-output/coverage'), false, sandboxFromEnvironment());
    const coverage = { lines: measured.total.lines.pct, branches: measured.total.branches.pct };
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `coverage=${JSON.stringify(coverage)}\n`);
    console.log(`Baseline coverage: lines ${coverage.lines}%, branches ${coverage.branches}%`);
  } else if (command === 'sarif') {
    reportFailure(() => {
      const directory = process.argv[3]!;
      const files = readdirSync(directory).filter(file => file.endsWith('.sarif')).sort();
      if (!files.length) throw new Error('CodeQL did not produce a SARIF report');
      const advisories: Advisories = { diagnostics: [], omitted: 0 };
      for (const file of files) validateSarif(JSON.parse(readFileSync(join(directory, file), 'utf8')), advisories);
      if (process.env.GITHUB_OUTPUT && policy.prFeedback?.sources.includes('pipeline_codeql')) {
        appendFileSync(process.env.GITHUB_OUTPUT, `advisories=${JSON.stringify(advisories)}\n`);
      }
    }, 'CodeQL validation failed');
  } else if (command === 'audit') {
    // npm audits the shrinkwrap file when the source has one, so the diagnostics name the file that npm read.
    const source = process.argv[4];
    const lockfile = source && existsSync(join(source, 'npm-shrinkwrap.json')) ? 'npm-shrinkwrap.json' : 'package-lock.json';
    reportFailure(() => validateAudit(JSON.parse(readFileSync(process.argv[3]!, 'utf8')), lockfile), 'Dependency audit validation failed');
  } else if (command === 'secrets') {
    reportFailure(() => validateSecrets(JSON.parse(readFileSync(process.argv[3]!, 'utf8')), process.argv[4]),
      'Secret scan validation failed');
  } else throw new Error('Expected tests, baseline, sarif, audit, or secrets');
}