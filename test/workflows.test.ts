import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { costSchema, policySchema, resolvePolicy } from '../src/contracts.ts';
import { bundleFile } from '../src/source.ts';
import { collectChanges } from '../src/worker.ts';

const read = (name: string) => parse(readFileSync(`.github/workflows/${name}`, 'utf8'));

test('controller listens for intake, new commands, completion, and recovery events', () => {
  const workflow = read('sdlc-controller.yml');
  assert.deepEqual(workflow.on.issue_comment.types, ['created']);
  assert.ok(workflow.on.issues.types.includes('labeled'));
  assert.ok(workflow.on.schedule.length);
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.equal(workflow.jobs.reconcile.environment, 'sdlc-controller');
  assert.match(workflow.jobs.reconcile.if, /SDLC_ENABLED/);
  assert.match(workflow.jobs.reconcile.if, /default_branch/);
});

test('controller fails loudly when the worker actor gate cannot match the App', () => {
  const steps = read('sdlc-controller.yml').jobs.reconcile.steps as { run?: string; env?: Record<string, string> }[];
  const guard = steps.find(step => step.env?.expected === '${{ vars.SDLC_APP_SLUG }}');
  assert.ok(guard, 'the controller must compare SDLC_APP_SLUG against the minted App slug');
  assert.equal(guard.env?.actual, '${{ steps.app.outputs.app-slug }}');
  assert.match(guard.run ?? '', /exit 1/);
  assert.ok(steps.indexOf(guard) < steps.findIndex(step => step.run?.includes('src/main.ts')));
});

test('controller receives the App private key only while a foreign target is enabled', () => {
  const workflow = read('sdlc-controller.yml');
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.target, {
    description: 'Registered target repository ID from .github/sdlc/targets.json; leave empty for this repository',
    required: false, type: 'string',
  });
  const steps = workflow.jobs.reconcile.steps as { id?: string; run?: string; env?: Record<string, string> }[];
  const detect = steps.findIndex(step => step.id === 'targets');
  const main = steps.findIndex(step => step.run === 'node src/main.ts');
  assert.ok(detect >= 0 && detect < main);
  assert.match(steps[detect]!.run!, /\.enabled == true/);
  assert.equal(steps[detect]!.env, undefined);
  assert.equal(steps[main]!.env!.SDLC_TARGET, '${{ inputs.target }}');
  assert.equal(steps[main]!.env!.SDLC_APP_ID, '${{ vars.SDLC_APP_ID }}');
  assert.equal(steps[main]!.env!.SDLC_APP_PRIVATE_KEY,
    "${{ steps.targets.outputs.enabled == 'true' && secrets.SDLC_APP_PRIVATE_KEY || '' }}");
  // No other step may read the key; the token action already holds it for the control-scoped token.
  const readers = steps.filter(step => JSON.stringify(step).includes('secrets.SDLC_APP_PRIVATE_KEY'));
  assert.equal(readers.length, 2);
});

test('the receipt callee and caller template stay credential-free and pinned', () => {
  const callee = readFileSync('.github/workflows/sdlc-intake-receipt.yml', 'utf8');
  assert.equal(/\$\{\{\s*secrets|github\.token|id-token|actions\/checkout/.test(callee), false);
  const workflow = parse(callee);
  assert.deepEqual(workflow.on, { workflow_call: {} });
  assert.deepEqual(workflow.permissions, {});
  for (const job of Object.values(workflow.jobs) as { permissions?: unknown }[]) assert.deepEqual(job.permissions, {});
  const caller = parse(readFileSync('.github/sdlc/templates/sdlc-intake.yml', 'utf8'));
  assert.deepEqual(caller.permissions, {});
  assert.equal(caller.jobs.receipt.secrets, undefined);
  assert.match(caller.jobs.receipt.uses, /^__CONTROL_REPOSITORY__\/\.github\/workflows\/sdlc-intake-receipt\.yml@__RECEIPT_REF__$/);
});

test('generated agents have no publishing credentials or direct write permissions', () => {
  const source = readFileSync('.github/workflows/sdlc-agent.md', 'utf8');
  const frontmatter = parse(source.split('---')[1]!);
  assert.equal(frontmatter.permissions.contents, 'read');
  assert.equal(frontmatter.permissions.issues, 'read');
  assert.equal(frontmatter.permissions['pull-requests'], 'read');
  assert.equal(frontmatter.checkout[0].ref, '${{ github.sha }}');
  assert.equal(frontmatter.engine.env.GH_AW_MAX_AI_CREDITS, '${{ needs.budget.outputs.credit_limit }}');
  assert.equal(frontmatter['safe-outputs']['report-failure-as-issue'], false);
  assert.equal(frontmatter['safe-outputs']['report-failed-jobs'], false);
  assert.equal(frontmatter['safe-outputs']['missing-tool'], false);
  assert.equal(frontmatter['safe-outputs']['missing-data'], false);
  assert.equal(frontmatter['safe-outputs']['report-incomplete']['create-issue'], false);
  assert.equal(source.includes('SDLC_APP_PRIVATE_KEY'), false);
  assert.equal(source.includes('create-github-app-token'), false);
  assert.equal(source.includes('create-pull-request:'), false);
  assert.match(source, /plan\.policy\.decisionGrants/);
  assert.match(source, /capability_gap/);
  const compiled = read('sdlc-agent.lock.yml');
  assert.equal(compiled.jobs.agent.permissions.contents, 'read');
  const mutationScopes = ['contents', 'issues', 'pull-requests', 'checks', 'deployments', 'packages', 'security-events'];
  for (const job of Object.values(compiled.jobs) as { permissions?: Record<string, string> }[]) {
    for (const scope of mutationScopes) assert.notEqual(job.permissions?.[scope], 'write');
  }
  const serialized = JSON.stringify(compiled);
  assert.equal(serialized.includes('"GH_AW_REPORT_INCOMPLETE_CREATE_ISSUE":"true"'), false);
  assert.equal(serialized.includes('"GH_AW_REPORT_INCOMPLETE_CREATE_ISSUE":"false"'), true);
});

test('agents use the repository model with an auto fallback for inference and metadata', () => {
  const source = readFileSync('.github/workflows/sdlc-agent.md', 'utf8');
  const frontmatter = parse(source.split('---')[1]!);
  const model = "${{ vars.SDLC_MODEL || 'auto' }}";
  assert.equal(frontmatter.engine.id, 'copilot');
  assert.equal(frontmatter.engine.model, model);
  const compiled = read('sdlc-agent.lock.yml');
  for (const [job, variable] of [
    ['activation', 'GH_AW_INFO_MODEL'],
    ['agent', 'COPILOT_MODEL'],
    ['detection', 'COPILOT_MODEL'],
  ] as const) {
    const steps = compiled.jobs[job].steps as { env?: Record<string, string> }[];
    const modelSteps = steps.filter(step => step.env?.[variable] !== undefined);
    assert.ok(modelSteps.length > 0, `${job} must explicitly select its model`);
    for (const step of modelSteps) assert.equal(step.env?.[variable], model);
  }
  const controller = read('sdlc-controller.yml').jobs.reconcile.steps.find((step: { run?: string }) => step.run === 'node src/main.ts');
  assert.equal(controller.env.SDLC_MODEL, model);
});

test('checks cannot pass by silently skipping a required stage', () => {
  const workflow = read('sdlc-checks.yml');
  assert.deepEqual(workflow.jobs.result.needs, ['source', 'prepare', 'codeql', 'security', 'coverage', 'tests', 'integration']);
  assert.match(workflow.jobs.result.if, /always\(\)/);
  assert.equal(workflow.permissions.contents, 'read');
  assert.equal(workflow.jobs.tests.permissions, undefined);
  assert.equal(JSON.stringify(workflow.jobs.tests).includes('secrets.'), false);
  // Only a baseline preflight measures the probed baseline for agents: no credentials, and never candidate code.
  const coverage = workflow.jobs.coverage;
  assert.equal(workflow.jobs.prepare.outputs.measure_baseline, '${{ steps.context.outputs.measure_baseline }}');
  assert.match(coverage.if, / && inputs\.stage == 'scan' &&\s+needs\.prepare\.outputs\.measure_baseline == 'true'$/);
  assert.equal(coverage.permissions, undefined);
  assert.equal(JSON.stringify(coverage).includes('secrets.'), false);
  assert.equal(JSON.stringify(coverage).includes('inputs.source_sha'), false);
  assert.deepEqual(coverage.outputs, { coverage: '${{ steps.measure.outputs.coverage }}' });
  const measure = coverage.steps.find((step: { id?: string }) => step.id === 'measure');
  assert.equal(measure.run, 'node control/src/validate.ts baseline baseline');
  // Each job that runs tests runs them in the test sandbox and uploads only the reports that the trusted side wrote.
  assert.equal(measure.env.SDLC_TEST_USER, 'sdlc-test');
  assert.equal(coverage.steps.find((step: { with?: { path?: string } }) => step.with?.path === 'baseline').with.ref,
    '${{ needs.prepare.outputs.scan_sha }}');
  assert.equal(workflow.jobs.codeql.steps.find((step: { uses?: string }) => step.uses?.includes('/init@')).with['build-mode'], 'none');
  assert.equal(workflow.jobs.codeql.outputs.diagnostics, '${{ steps.findings.outputs.diagnostics }}');
  assert.equal(workflow.jobs.codeql.outputs.advisories, '${{ steps.findings.outputs.advisories }}');
  const gate = workflow.jobs.codeql.steps.find((step: { id?: string }) => step.id === 'findings');
  assert.match(gate.run, /validate\.ts sarif/);
  assert.equal(gate['continue-on-error'], undefined);
  assert.deepEqual(workflow.jobs.tests.outputs, {
    diagnostics: '${{ steps.suite.outputs.diagnostics }}', blocker: '${{ steps.suite.outputs.blocker }}' });
  const suite = workflow.jobs.tests.steps.find((step: { id?: string }) => step.id === 'suite');
  assert.equal(suite.run, 'node control/src/validate.ts tests source baseline');
  assert.equal(suite.env.SDLC_TEST_USER, 'sdlc-test');
  assert.equal(workflow.jobs.tests.steps.find((step: { with?: { name?: string } }) => step.with?.name === 'sdlc-coverage').with.path,
    suite.env.SDLC_COVERAGE_DIR);
  assert.equal(suite['continue-on-error'], undefined);
  assert.deepEqual(workflow.jobs.security.outputs, {
    diagnostics: '${{ steps.audit.outputs.diagnostics || steps.secrets.outputs.diagnostics }}',
    blocker: '${{ steps.audit.outputs.blocker || steps.secrets.outputs.blocker }}' });
  const [audit, secrets] = ['audit', 'secrets'].map(id => workflow.jobs.security.steps.find((step: { id?: string }) => step.id === id));
  assert.match(audit.run, /validate\.ts audit "\$RUNNER_TEMP\/audit\.json" source$/m);
  // The validator classifies findings before the scanner's own exit status fails the step.
  assert.match(secrets.run, /--report-path "\$RUNNER_TEMP\/secrets\.json" \|\| status=\$\?\n[\s\S]*validate\.ts secrets "\$RUNNER_TEMP\/secrets\.json" source\nexit "\$status"\n$/);
  assert.match(secrets.run, /--redact/);
  for (const step of [audit, secrets]) assert.equal(step['continue-on-error'], undefined);
  const result = workflow.jobs.result.steps.find((step: { env?: Record<string, string> }) => step.env?.SDLC_CHECK_RESULTS);
  assert.equal(result.env.SDLC_CHECK_RESULTS, '${{ toJSON(needs) }}');
});

test('preflight and integration workflows retain read-only credentials and the required scanner policy', () => {
  const checks = read('sdlc-checks.yml');
  assert.equal(checks.jobs.prepare.outputs.scan_sha, '${{ steps.context.outputs.scan_sha }}');
  assert.equal(checks.jobs.codeql.outputs.blocker, '${{ steps.findings.outputs.blocker }}');
  for (const name of ['codeql', 'security']) {
    assert.ok(checks.jobs[name].steps.some((step: { run?: string }) => step.run === 'node control/src/worker.ts dependencies'));
    const source = checks.jobs[name].steps.find((step: { with?: { path?: string } }) => step.with?.path === 'source');
    assert.equal(source.with.ref, '${{ needs.prepare.outputs.scan_sha }}');
  }
  assert.equal(checks.jobs.integration.outputs.integration_hash, '${{ steps.merge.outputs.integration_hash }}');
  assert.equal(JSON.stringify(checks.jobs.integration).includes('SDLC_APP_PRIVATE_KEY'), false);
  const ci = read('ci.yml').jobs.codeql;
  assert.equal(ci.permissions.contents, 'read');
  assert.equal(ci.steps.find((step: { uses?: string }) => step.uses?.includes('/init@')).with.queries, 'security-extended');
  const gate = ci.steps.find((step: { run?: string }) => step.run?.includes('validate.ts sarif'));
  assert.ok(gate);
  assert.equal(gate['continue-on-error'], undefined);
});

test('manual workflows pin actions to immutable commits and never persist git credentials', () => {
  for (const name of ['ci.yml', 'sdlc-controller.yml', 'sdlc-checks.yml', 'sdlc-intake-receipt.yml', 'sdlc-source.yml']) {
    for (const job of Object.values(read(name).jobs) as { uses?: string; steps?: { uses?: string; with?: Record<string, unknown> }[] }[]) {
      // Reusable jobs must stay in this repository so they run at the same trusted revision.
      if (job.uses) assert.match(job.uses, /^\.\/\.github\/workflows\/[a-z-]+\.yml$/);
      for (const step of job.steps ?? []) {
        if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
        if (step.uses?.startsWith('actions/checkout@')) assert.equal(step.with?.['persist-credentials'], false);
      }
    }
  }
});

test('target read access stays in the Reader-zone source job and never reaches candidate code', () => {
  const sourceText = readFileSync('.github/workflows/sdlc-source.yml', 'utf8');
  const workflow = parse(sourceText);
  assert.deepEqual(Object.keys(workflow.on), ['workflow_call']);
  assert.deepEqual(workflow.on.workflow_call.secrets, { SDLC_READER_PRIVATE_KEY: { required: true } });
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const job = workflow.jobs.source;
  assert.equal(job.environment, 'sdlc-reader');
  assert.deepEqual(job.permissions, { contents: 'read' });
  for (const guard of ['SDLC_ENABLED', 'default_branch', 'SDLC_APP_SLUG', 'github.sha == inputs.control_sha', "inputs.target_id != ''"]) {
    assert.ok(job.if.includes(guard), guard);
  }
  const steps = job.steps as { uses?: string; run?: string; with?: Record<string, string>; env?: Record<string, string> }[];
  // Only trusted controller code runs here: one control checkout, no target install, build, or test.
  const checkouts = steps.filter(step => step.uses?.startsWith('actions/checkout@'));
  assert.deepEqual(checkouts.map(step => step.with), [{ ref: '${{ github.sha }}', 'persist-credentials': false }]);
  assert.deepEqual(steps.filter(step => step.run).map(step => step.run), ['npm ci --ignore-scripts', 'node src/worker.ts source']);
  const token = steps.find(step => step.uses?.startsWith('actions/create-github-app-token@'))!;
  assert.deepEqual(token.with, { 'app-id': '${{ vars.SDLC_READER_APP_ID }}', 'private-key': '${{ secrets.SDLC_READER_PRIVATE_KEY }}',
    owner: '${{ inputs.target_owner }}', repositories: '${{ inputs.target_name }}', 'permission-contents': 'read' });
  const worker = steps.find(step => step.run === 'node src/worker.ts source')!;
  assert.equal(worker.env!.SDLC_READER_TOKEN, '${{ steps.reader.outputs.token }}');
  assert.ok(steps.indexOf(token) < steps.indexOf(worker));
  assert.equal(steps.at(-1)!.with!.name, 'sdlc-source');
  // Declared once for callers and read once, by the token action.
  assert.equal((sourceText.match(/SDLC_READER_PRIVATE_KEY/g) ?? []).length, 2);
  assert.equal(sourceText.includes('SDLC_APP_PRIVATE_KEY'), false);

  const checks = read('sdlc-checks.yml');
  const agent = parse(readFileSync('.github/workflows/sdlc-agent.md', 'utf8').split('---')[1]!);
  const compiled = read('sdlc-agent.lock.yml');
  for (const caller of [checks.jobs.source, agent.jobs.source, compiled.jobs.source]) {
    assert.equal(caller.uses, './.github/workflows/sdlc-source.yml');
    assert.equal(caller.if, "inputs.target_id != ''");
    assert.deepEqual(caller.permissions, { contents: 'read' });
    // GitHub passes a called workflow no secret its caller does not name, even an environment secret,
    // and an unpassed one silently resolves to an empty string. Callers name only the reader key.
    assert.deepEqual(caller.secrets, { SDLC_READER_PRIVATE_KEY: '${{ secrets.SDLC_READER_PRIVATE_KEY }}' });
    assert.deepEqual(Object.keys(caller.with).sort(), Object.keys(workflow.on.workflow_call.inputs).sort());
  }
  // The controller dispatches these keys for target lifecycles; GitHub rejects undeclared inputs.
  for (const inputs of [checks.on.workflow_dispatch.inputs, compiled.on.workflow_dispatch.inputs]) {
    for (const name of ['target_id', 'target_owner', 'target_name']) {
      assert.deepEqual([inputs[name].required, inputs[name].default, inputs[name].type], [false, '', 'string']);
    }
  }
  const runName = "SDLC ${{ inputs.target_id && format('{0}/{1}', inputs.target_id, inputs.job) || inputs.job }}";
  assert.equal(checks['run-name'], runName);
  assert.equal(compiled['run-name'], runName);
  // Outside the source workflow, the reader key may appear only as the callers' named pass-through.
  const passThrough = 'SDLC_READER_PRIVATE_KEY: ${{ secrets.SDLC_READER_PRIVATE_KEY }}';
  for (const name of ['ci.yml', 'sdlc-controller.yml', 'sdlc-checks.yml', 'sdlc-intake-receipt.yml', 'sdlc-agent.lock.yml']) {
    const references = readFileSync(`.github/workflows/${name}`, 'utf8').split('\n')
      .filter(line => /SDLC_READER_(PRIVATE_KEY|APP_ID|TOKEN)/.test(line) && !line.trimStart().startsWith('#'))
      .map(line => line.trim());
    assert.deepEqual(references, ['sdlc-checks.yml', 'sdlc-agent.lock.yml'].includes(name) ? [passThrough] : [], name);
  }

  // A skipped source ancestor must not skip this repository's own runs, and a failed one must stop target runs.
  for (const name of ['codeql', 'security', 'coverage', 'tests', 'integration']) {
    assert.match(checks.jobs[name].if, /^!cancelled\(\) && needs\.prepare\.result == 'success' && /);
  }
  assert.match(checks.jobs.integration.if, /inputs\.target_id == ''/);
  for (const guard of [checks.jobs.prepare.if, compiled.jobs.agent.if]) {
    assert.ok(guard.includes('!cancelled()'));
    assert.match(guard, /inputs\.target_id == '' && needs\.source\.result == 'skipped' \|\|\s+inputs\.target_id != '' && needs\.source\.result == 'success'/);
  }
  assert.ok(compiled.jobs.agent.needs.includes('source'));

  // Candidate jobs restore target code only from the verified artifact, before any target code is installed or run.
  type Step = { id?: string; name?: string; uses?: string; run?: string; if?: string; with?: Record<string, string>; env?: Record<string, string> };
  const materialized = (steps: Step[], expected: Record<string, string>, conditionalCheckouts = true) => {
    const download = steps.findIndex(step => step.uses?.startsWith('actions/download-artifact@') && step.with?.name === 'sdlc-source');
    const restore = steps.findIndex(step => step.run?.includes('worker.ts materialize'));
    assert.ok(download >= 0 && download < restore);
    for (const index of [download, restore]) assert.equal(steps[index]!.if, "inputs.target_id != ''");
    assert.deepEqual(steps[restore]!.env, expected);
    if (conditionalCheckouts) for (const step of steps) if (step.uses?.startsWith('actions/checkout@') && step.with?.path !== 'control') {
      assert.equal(step.if, "inputs.target_id == ''");
    }
    return restore;
  };
  for (const name of ['codeql', 'security']) {
    const steps = checks.jobs[name].steps as Step[];
    const restore = materialized(steps, { SCAN_SHA: '${{ needs.prepare.outputs.scan_sha }}' });
    assert.ok(restore < steps.findIndex(step => step.run === 'node control/src/worker.ts dependencies'));
  }
  const tests = checks.jobs.tests.steps as Step[];
  const restore = materialized(tests, { BASE_SHA: '${{ needs.prepare.outputs.base_sha }}', SOURCE_SHA: '${{ inputs.source_sha }}' });
  assert.ok(restore < tests.findIndex(step => step.run?.includes('npm ci --ignore-scripts --prefix source')));
  const measured = checks.jobs.coverage.steps as Step[];
  assert.ok(materialized(measured, { SCAN_SHA: '${{ needs.prepare.outputs.scan_sha }}' }) <
    measured.findIndex(step => step.run === 'npm ci --ignore-scripts --prefix baseline'));
  const prepare = checks.jobs.prepare.steps as Step[];
  assert.ok(prepare.findIndex(step => step.with?.name === 'sdlc-source') < prepare.findIndex(step => step.id === 'context'));
  const agentSteps = compiled.jobs.agent.steps as Step[];
  // gh-aw checkouts cannot be conditional, so a target run checks out the control revision and replaces it.
  const agentRestore = materialized(agentSteps, { SOURCE_SHA: '${{ inputs.source_sha }}' }, false);
  const agentSource = agentSteps.findIndex(step => step.uses?.startsWith('actions/checkout@') && step.with?.path === 'source');
  const prepareStep = agentSteps.findIndex(step => step.run?.includes('src/worker.ts prepare'));
  assert.ok(agentSource < agentRestore && agentRestore < prepareStep);
  // gh-aw re-points origin at this repository; the target checkout must regain its offline bundle before the agent runs.
  const download = agentSteps.find(step => step.uses?.startsWith('actions/download-artifact@') && step.with?.name === 'sdlc-source');
  const credentials = agentSteps.findIndex(step => step.name === 'Configure Git credentials');
  const origin = agentSteps.findIndex(step => step.run?.includes('remote set-url origin'));
  const execution = agentSteps.findIndex(step => step.env?.COPILOT_MODEL);
  assert.ok(prepareStep < credentials && credentials < origin && origin < execution);
  assert.equal(agentSteps[origin]!.if, "inputs.target_id != ''");
  assert.equal(agentSteps[origin]!.run,
    `git -C source remote set-url origin "$GITHUB_WORKSPACE/${download!.with!.path}/${bundleFile}"`);
  assert.ok(!agentSteps.slice(origin + 1, execution).some(step => step.name === 'Configure Git credentials'));
  // The agent firewall admits no npm registry but registry.npmjs.org, so both modes install source dependencies
  // before it starts and before prepare restores checkpoints, without secrets or lifecycle scripts.
  const install = agentSteps.findIndex(step => step.name === 'Install source dependencies without lifecycle scripts');
  assert.ok(agentRestore < install && install < prepareStep && prepareStep < execution);
  assert.equal(agentSteps[install]!.if, undefined);
  assert.equal(agentSteps[install]!.env, undefined);
  assert.equal(agentSteps[install]!.run!.includes('${{'), false);
  assert.equal(agentSteps[install]!.run!.trim().split('\n').at(-1), 'npm ci --ignore-scripts --prefix source');
  for (const env of [checks.jobs.prepare.steps.find((step: { id?: string }) => step.id === 'context').env, agentSteps[prepareStep]!.env!]) {
    assert.equal(env.SDLC_TARGET_ID, '${{ inputs.target_id }}');
    assert.equal(env.SDLC_TARGET_OWNER, '${{ inputs.target_owner }}');
    assert.equal(env.SDLC_TARGET_NAME, '${{ inputs.target_name }}');
  }
  assert.equal(agent.checkout[1].ref, "${{ inputs.target_id == '' && inputs.source_sha || github.sha }}");
});

test('agent dependency install stays out of the collected worker result', () => {
  const policy = policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')));
  const step = (read('sdlc-agent.lock.yml').jobs.agent.steps as { name?: string; run?: string }[])
    .find(item => item.name === 'Install source dependencies without lifecycle scripts')!;
  const workspace = mkdtempSync(join(tmpdir(), 'sdlc-install-'));
  try {
    const source = join(workspace, 'source');
    const bin = join(workspace, 'bin');
    mkdirSync(source);
    mkdirSync(bin);
    const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(source, 'package.json'), '{}\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'fixture');
    const sha = git('rev-parse', 'HEAD');
    // Stands in for npm: accepts only the scripted install and leaves an untracked dependency tree, with no .gitignore.
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\n[ "$*" = "ci --ignore-scripts --prefix source" ] || exit 64\n' +
      'mkdir -p source/node_modules/dependency && echo "module.exports = 1;" > source/node_modules/dependency/index.js\n',
    { mode: 0o755 });
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run!],
      { cwd: workspace, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(result.status, 0, result.stderr);
    writeFileSync(join(source, 'feature.ts'), 'export const feature = 1;\n');
    assert.deepEqual(collectChanges(source, sha, 'code', policy), [{ path: 'feature.ts', content: 'export const feature = 1;\n' }]);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

test('the agent firewall admits one npm registry, as the prompt and docs state', () => {
  const source = readFileSync('.github/workflows/sdlc-agent.md', 'utf8');
  assert.deepEqual(parse(source.split('---')[1]!).network.allowed, ['defaults', 'github', 'registry.npmjs.org', 'github.github.io']);
  const lists: string[][] = [];
  for (const job of Object.values(read('sdlc-agent.lock.yml').jobs) as { steps?: { run?: string; env?: Record<string, string> }[] }[]) {
    for (const step of job.steps ?? []) {
      if (step.env?.GH_AW_ALLOWED_DOMAINS) lists.push(step.env.GH_AW_ALLOWED_DOMAINS.split(','));
      const firewall = /\\"allowDomains\\":\[([^\]]*)\]/.exec(step.run ?? '');
      if (firewall) lists.push(JSON.parse(`[${firewall[1]!.replaceAll('\\"', '"')}]`) as string[]);
    }
  }
  // The agent firewall, and the link redaction of the agent output and of the safe outputs.
  assert.equal(lists.length, 3);
  for (const domains of lists) {
    assert.deepEqual(domains.filter(domain => /npm|yarn|bower|jsr\.io|deno|esm\.sh|jsdelivr|unpkg|bun\.sh|nodejs|nodesource/.test(domain)),
      ['registry.npmjs.org']);
  }
  for (const file of ['.github/workflows/sdlc-agent.md', 'README.md', 'docs/architecture.md', 'docs/operations.md']) {
    const text = readFileSync(file, 'utf8').replace(/\s+/g, ' ');
    assert.ok(text.includes('`registry.npmjs.org`'), `${file} must name the admitted registry`);
    assert.doesNotMatch(text, /cannot reach (a |the )?(package )?regist|blocks the registry|without registry access/, file);
  }
});

test('each variable with a secret that reaches a firewall container is in the credential record', () => {
  const compiled = read('sdlc-agent.lock.yml');
  const reaching = new Set<string>();
  let containers = 0;
  for (const job of Object.values(compiled.jobs) as { env?: Record<string, string>; steps?: { run?: string; env?: Record<string, string> }[] }[]) {
    for (const step of job.steps ?? []) {
      if (!/\bawf\b[^\n]*--env-all/.test(step.run ?? '')) continue;
      containers += 1;
      const excluded = new Set([...step.run!.matchAll(/--exclude-env ([A-Z0-9_]+)/g)].map(match => match[1]!));
      for (const [name, value] of Object.entries({ ...compiled.env, ...job.env, ...step.env })) {
        if (/secrets\.|github\.token/.test(String(value)) && !excluded.has(name)) reaching.add(name);
      }
    }
  }
  // The agent and the threat detector. A compiler change that passes another secret into them must be reviewed.
  assert.equal(containers, 2);
  assert.deepEqual([...reaching].sort(), ['GH_AW_OTLP_ENDPOINTS', 'OTEL_EXPORTER_OTLP_HEADERS']);
  const record = readFileSync('docs/architecture.md', 'utf8');
  for (const name of reaching) assert.ok(record.includes(`\`${name}\``), `docs/architecture.md must name ${name}`);
});

test('cost accounting stays bound to the compiler and policy it measures', () => {
  const compiled = readFileSync('.github/workflows/sdlc-agent.lock.yml', 'utf8');
  // A renamed gh-aw step would silently report every run as never pre-empted.
  assert.ok(compiled.includes('id: parse-mcp-gateway'), 'the gh-aw gateway parser step must still exist');
  assert.match(compiled, /PREEMPTED: \$\{\{ steps\.parse-mcp-gateway\.outputs\.ai_credits_rate_limit_error \}\}/);
  const workflow = parse(compiled);
  const limit = '${{ needs.budget.outputs.credit_limit }}';
  assert.equal(workflow.jobs.budget.permissions.contents, undefined);
  assert.equal(workflow.jobs.budget.outputs.credit_limit, '${{ steps.limit.outputs.credit_limit }}');
  for (const name of ['agent', 'detection']) {
    assert.ok(workflow.jobs[name].needs.includes('budget'));
    const execution = workflow.jobs[name].steps.find((step: { env?: Record<string, string> }) => step.env?.COPILOT_MODEL);
    assert.equal(execution.env.GH_AW_MAX_AI_CREDITS, limit);
    assert.ok(/\\"maxAiCredits\\":\$\{GH_AW_MAX_AI_CREDITS\}/.test(execution.run));
  }
  const prepare = workflow.jobs.agent.steps.find((step: { run?: string }) => step.run?.includes('src/worker.ts prepare'));
  assert.equal(prepare.env.SDLC_AIC_CREDIT_LIMIT, limit);
  const receipt = workflow.jobs.agent.steps.find((step: { env?: Record<string, string> }) => step.env?.CREDIT_LIMIT);
  assert.equal(receipt.env.CREDIT_LIMIT, limit);
  assert.equal(receipt.env.TOKEN_USAGE_PATH, '/tmp/gh-aw/sandbox/firewall/logs/api-proxy-logs/token-usage.jsonl');
  const source = parse(readFileSync('.github/workflows/sdlc-agent.md', 'utf8').split('---')[1]!);
  assert.equal(receipt.run, source['post-steps'].find((step: { env?: Record<string, string> }) => step.env?.CREDIT_LIMIT).run);
  const controller = read('sdlc-controller.yml').jobs.reconcile.steps.find((step: { run?: string }) => step.run === 'node src/main.ts');
  assert.equal(controller.env.SDLC_AIC_CREDIT_LIMIT, "${{ vars.SDLC_AIC_CREDIT_LIMIT || '250' }}");
});

test('credit limit validation accepts bounded integers and rejects unsafe runtime values', () => {
  const source = parse(readFileSync('.github/workflows/sdlc-agent.md', 'utf8').split('---')[1]!);
  const step = source.jobs.budget.steps[0];
  assert.equal(step.env.SDLC_AIC_CREDIT_LIMIT, "${{ vars.SDLC_AIC_CREDIT_LIMIT || '250' }}");
  assert.equal(source['max-ai-credits'], undefined);
  const policy = JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8'));
  assert.equal(policy.maxJobCredits, 250);
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-credit-limit-'));
  try {
    for (const [index, value] of ['250', '1', '500', '10000', '0', '-1', '1.5', '10001', 'NaN',
      'auto', '1e3', '001', ' 250 ', '250\n', '1\n2', '1;exit 0', ''].entries()) {
      const output = join(directory, `${index}.txt`);
      const result = spawnSync('bash', ['-e', '-c', step.run], { encoding: 'utf8',
        env: { SDLC_AIC_CREDIT_LIMIT: value, GITHUB_OUTPUT: output } });
      if (index < 4) {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(output, 'utf8'), `credit_limit=${value}\n`);
        assert.equal(resolvePolicy(policy, value).maxJobCredits, Number(value));
      } else {
        assert.equal(result.status, 1, value);
        assert.match(result.stdout, /SDLC_AIC_CREDIT_LIMIT must be a whole number/);
        assert.throws(() => readFileSync(output), /ENOENT/);
        if (value !== '') assert.throws(() => resolvePolicy(policy, value), /SDLC_AIC_CREDIT_LIMIT/);
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('generated firewall configurations enforce the chosen limit instead of a compiler default', () => {
  const workflow = read('sdlc-agent.lock.yml');
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-firewall-budget-'));
  mkdirSync(join(directory, 'gh-aw'));
  try {
    for (const name of ['agent', 'detection']) {
      const execution = workflow.jobs[name].steps.find((step: { env?: Record<string, string> }) => step.env?.COPILOT_MODEL);
      const writeConfig = execution.run.split('\n').find((line: string) => line.startsWith("printf '%s\\n' ") && line.includes('awf-config.json'));
      assert.ok(writeConfig, 'the compiler must expose the runtime firewall configuration');
      for (const limit of [250, 575]) {
        const result = spawnSync('bash', ['-e', '-c', writeConfig], { encoding: 'utf8', env: {
          GH_AW_MAX_AI_CREDITS: String(limit), RUNNER_TEMP: directory,
        } });
        assert.equal(result.status, 0, result.stderr);
        const config = JSON.parse(readFileSync(join(directory, 'gh-aw/awf-config.json'), 'utf8'));
        assert.equal(config.apiProxy.maxAiCredits, limit);
        assert.equal(config.apiProxy.enabled, true);
        assert.equal(config.apiProxy.enableTokenSteering, true);
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('cost receipts accept observed model IDs without inventing them for legacy runs', () => {
  const receipt = { credits: 12, preempted: false, creditLimit: 250 };
  assert.deepEqual(costSchema.parse(receipt), receipt);
  assert.deepEqual(costSchema.parse({ ...receipt, models: ['claude-sonnet-4.6', 'gpt-5.4'] }),
    { ...receipt, models: ['claude-sonnet-4.6', 'gpt-5.4'] });
  for (const models of [['auto'], ['AUTO'], ['unknown'], ['auto\n'], ['unknown\r'], ['model\n'],
    ['model\u2028'], [''], ['model\n## forged heading'], Array(21).fill('model')]) {
    assert.equal(costSchema.safeParse({ ...receipt, models }).success, false);
  }
});

test('workflow-written cost receipt includes the exact limit used by the inference jobs', () => {
  const source = parse(readFileSync('.github/workflows/sdlc-agent.md', 'utf8').split('---')[1]!);
  const step = source['post-steps'].find((step: { env?: Record<string, string> }) => step.env?.CREDIT_LIMIT);
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-cost-receipt-'));
  try {
    const summary = join(directory, 'summary.md');
    const result = spawnSync('bash', ['-e', '-c', step.run], { cwd: directory, encoding: 'utf8', env: {
      PATH: process.env.PATH, CREDITS: '401.5', PREEMPTED: 'true', CREDIT_LIMIT: '400', GITHUB_STEP_SUMMARY: summary,
    } });
    assert.equal(result.status, 0, result.stderr);
    const cost = costSchema.parse(JSON.parse(readFileSync(join(directory, '.sdlc-cost/cost.json'), 'utf8')));
    assert.deepEqual(cost, { credits: 401.5, preempted: true, creditLimit: 400, models: [],
      tokenUsage: { status: 'unavailable', models: [] } });
    assert.match(readFileSync(summary, 'utf8'), /400 AI credits/);
    assert.match(readFileSync(summary, 'utf8'), /Observed agent models: unavailable/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('workflow cost receipts capture concrete usage models and tolerate unavailable telemetry', () => {
  const source = parse(readFileSync('.github/workflows/sdlc-agent.md', 'utf8').split('---')[1]!);
  const step = source['post-steps'].find((step: { env?: Record<string, string> }) => step.env?.CREDIT_LIMIT);
  assert.equal(step.env.TOKEN_USAGE_PATH, '/tmp/gh-aw/sandbox/firewall/logs/api-proxy-logs/token-usage.jsonl');
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-model-usage-'));
  try {
    const telemetry = join(directory, 'token-usage.jsonl');
    const linked = join(directory, 'linked.jsonl');
    symlinkSync(telemetry, linked);
    const entries = [
      { event: 'token_usage', model: 'gpt-5.4', input_tokens: 20, output_tokens: 5 },
      { model: 'claude-sonnet-4.6', input_tokens: 40, output_tokens: 10 },
      { model: 'gpt-5.4' }, { model: 'auto' }, { model: 'AUTO' }, { model: 'unknown' },
      { model: 'auto\n' }, { model: 'unknown\r' }, { model: 'model\n' }, { model: 'model\u2028' },
      { model: 'bad\n## heading' }, { model: {} }, { model: 'a'.repeat(129) },
      { event: 'request', model: 'unobserved-model' }, { requested_model: 'configured-model' }, null,
    ].map(entry => JSON.stringify(entry)).join('\n') + '\n{"model":';
    for (const [content, path, expected] of [
      [entries, telemetry, ['claude-sonnet-4.6', 'gpt-5.4']],
      ['', telemetry, []], ['invalid\nnull\n[]', telemetry, []],
      [entries, join(directory, 'missing'), []], [entries, linked, []], [entries, directory, []],
      [' '.repeat(5_000_001) + entries, telemetry, []],
      [Array.from({ length: 21 }, (_, index) => JSON.stringify({ model: `model-${index}` })).join('\n'),
        telemetry, Array.from({ length: 21 }, (_, index) => `model-${index}`).sort().slice(0, 20)],
    ] as const) {
      writeFileSync(telemetry, content);
      const summary = join(directory, 'summary.md');
      const result = spawnSync('bash', ['-e', '-c', step.run], { cwd: directory, encoding: 'utf8', env: {
        PATH: process.env.PATH, CREDITS: '12', PREEMPTED: 'true', CREDIT_LIMIT: '250',
        TOKEN_USAGE_PATH: path, GITHUB_STEP_SUMMARY: summary,
      } });
      assert.equal(result.status, 0, result.stderr);
      const cost = costSchema.parse(JSON.parse(readFileSync(join(directory, '.sdlc-cost/cost.json'), 'utf8')));
      assert.deepEqual({ ...cost, tokenUsage: undefined },
        { credits: 12, preempted: true, creditLimit: 250, models: expected, tokenUsage: undefined });
      assert.equal(cost.tokenUsage!.status, expected.length ? 'partial' : 'unavailable');
      assert.deepEqual(cost.tokenUsage!.models.map(usage => usage.model), expected);
      assert.ok(readFileSync(summary, 'utf8').includes(`Observed agent models: ${expected.length ? expected.join(', ') : 'unavailable'}.`));
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('model token receipts snapshot the selector and count each request once without inventing missing tokens', () => {
  const source = parse(readFileSync('.github/workflows/sdlc-agent.md', 'utf8').split('---')[1]!);
  const step = source['post-steps'].find((step: { env?: Record<string, string> }) => step.env?.CREDIT_LIMIT);
  assert.equal(step.env.REQUESTED_MODEL, source.engine.model);
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-attributed-tokens-'));
  try {
    const telemetry = join(directory, 'token-usage.jsonl');
    const first = { event: 'token_usage', request_id: 'first', model: 'gpt-5.4',
      input_tokens: 100, output_tokens: 20, cache_read_tokens: 40, cache_write_tokens: 0 };
    const second = { ...first, request_id: 'second', input_tokens: 80, output_tokens: 30, cache_read_tokens: 20 };
    const third = { ...first, request_id: 'third', model: 'claude-sonnet-4.6', input_tokens: 10 };
    const execute = (entries: unknown[], requestedModel = 'auto') => {
      writeFileSync(telemetry, entries.map(entry => JSON.stringify(entry)).join('\n'));
      const result = spawnSync('bash', ['-e', '-c', step.run], { cwd: directory, encoding: 'utf8', env: {
        PATH: process.env.PATH, CREDITS: '12', PREEMPTED: 'false', CREDIT_LIMIT: '250',
        REQUESTED_MODEL: requestedModel, TOKEN_USAGE_PATH: telemetry, GITHUB_STEP_SUMMARY: join(directory, 'summary.md'),
      } });
      assert.equal(result.status, 0, result.stderr);
      const raw = readFileSync(join(directory, '.sdlc-cost/cost.json'), 'utf8');
      assert.ok(Buffer.byteLength(raw) <= 10_000, 'enriched receipts must fit the existing artifact bound');
      return costSchema.parse(JSON.parse(raw));
    };
    const cost = execute([first, first, second, third]);
    assert.equal(cost.requestedModel, 'auto');
    assert.equal(cost.credits, 12);
    assert.deepEqual(cost.tokenUsage, { status: 'available', models: [
      { model: 'claude-sonnet-4.6', requests: 1, inputTokens: 10, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0 },
      { model: 'gpt-5.4', requests: 2, inputTokens: 180, outputTokens: 50, cacheReadTokens: 60, cacheWriteTokens: 0 },
    ] });
    for (const value of [undefined, null, -1, 0.5, '100', {}, { toString: null, valueOf: null }, Number.MAX_SAFE_INTEGER + 1]) {
      const partial = execute([first, { ...second, input_tokens: value }], 'claude-sonnet-4.6');
      assert.equal(partial.requestedModel, 'claude-sonnet-4.6');
      assert.equal(partial.tokenUsage!.status, 'partial');
      assert.deepEqual(partial.tokenUsage!.models, [
        { model: 'gpt-5.4', requests: 2, inputTokens: null, outputTokens: 50, cacheReadTokens: 60, cacheWriteTokens: 0 },
      ]);
    }
    assert.equal(execute([first], 'auto\n').requestedModel, undefined);
    assert.equal(execute([{ ...first, input_tokens: Number.MAX_SAFE_INTEGER }, second]).tokenUsage!.models[0]!.inputTokens, null);
    const maximum = execute(Array.from({ length: 20 }, (_, index) => ({ model: `m${index}`.padEnd(128, 'a'),
      input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: Number.MAX_SAFE_INTEGER,
      cache_read_tokens: Number.MAX_SAFE_INTEGER, cache_write_tokens: Number.MAX_SAFE_INTEGER })), 'm'.repeat(128));
    assert.equal(maximum.models!.length, 20);
    assert.equal(maximum.tokenUsage!.status, 'available');
    for (const field of ['jobId', 'persona', 'stage', 'inputSha', 'planHash', 'approved']) {
      assert.equal(costSchema.safeParse({ ...cost, [field]: 'forged' }).success, false);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('workflow cost receipts distinguish missing signals from measured zero and false', () => {
  const source = parse(readFileSync('.github/workflows/sdlc-agent.md', 'utf8').split('---')[1]!);
  const step = source['post-steps'].find((step: { env?: Record<string, string> }) => step.env?.CREDIT_LIMIT);
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-missing-cost-'));
  try {
    for (const [credits, preempted, expectedCredits, expectedPreempted] of [
      ['', '', null, null], ['invalid', 'invalid', null, null], ['..', 'false', null, false],
      ['-1', 'false', null, false], ['Infinity', 'true', null, true],
      ['100001', 'true', null, true], ['0', 'false', 0, false], ['249', '', 249, null],
    ] as const) {
      const result = spawnSync('bash', ['-e', '-c', step.run], { cwd: directory, encoding: 'utf8', env: {
        PATH: process.env.PATH, CREDITS: credits, PREEMPTED: preempted, CREDIT_LIMIT: '250',
        GITHUB_STEP_SUMMARY: join(directory, 'summary.md'),
      } });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(costSchema.parse(JSON.parse(readFileSync(join(directory, '.sdlc-cost/cost.json'), 'utf8'))),
        { credits: expectedCredits, preempted: expectedPreempted, creditLimit: 250, models: [],
          tokenUsage: { status: 'unavailable', models: [] } });
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('shared worker instructions agree with the Documentation role on permitted edits', () => {
  const role = readFileSync('.github/agents/document.agent.md', 'utf8');
  assert.match(role, /Update only paths in `policy\.docsPaths`/);
  const instructions = readFileSync('.github/workflows/sdlc-agent.md', 'utf8').replace(/\s+/g, ' ');
  assert.match(instructions, /Only `code`, `test`, and `document` stages may propose file changes/);
  assert.match(instructions, /The `test` stage may change only paths in `policy\.testPaths`/);
  assert.match(instructions, /the `document` stage may change only paths in `policy\.docsPaths`/);
  assert.match(instructions, /do not override protected-path restrictions/);
  assert.match(instructions, /Existing baseline tests are immutable/);
  assert.match(instructions, /All other stages must leave the source checkout unchanged/);
  assert.doesNotMatch(instructions, /Only code and test stages may propose file changes/);
  const prompt = read('sdlc-agent.lock.yml').jobs.activation.steps.find(
    (step: { env?: Record<string, string> }) => step.env?.GH_AW_PROMPT_CONFIG);
  assert.ok(prompt);
  const config = JSON.parse(prompt.env.GH_AW_PROMPT_CONFIG);
  assert.ok(config.items.some((item: { content_env?: string }) => item.content_env &&
    prompt.env[item.content_env]?.trim() === '{{#runtime-import .github/workflows/sdlc-agent.md}}'));
});

test('agents learn the trusted coverage gate and may not hide lines from it', () => {
  const instructions = readFileSync('.github/workflows/sdlc-agent.md', 'utf8').replace(/\s+/g, ' ');
  assert.match(instructions, /For research, coding, and testing, know the coverage gate/);
  assert.match(instructions, /trusted c8 configuration in `control\/`, not with the scripts of `source\/`/);
  for (const rule of ['policy.sourcePaths', 'policy.coverage.lines', 'policy.coverage.branches', 'policy.coverage.maxDrop',
    'capabilities.coverage']) assert.ok(instructions.includes(`\`${rule}\``), rule);
  assert.match(instructions, /the gate measures again and does not use these numbers/);
  assert.match(instructions, /a passing `npm run verify` does not prove that the gate passes/);
  assert.match(instructions, /use a form with no runtime branch/);
  assert.match(instructions, /Do not add coverage-ignore hints such as `\/\* c8 ignore next \*\/`/);
  assert.match(instructions, /rejects a hint that hides a line that the baseline does not hide/);
  assert.match(instructions, /Tests must not write, move, or delete a file that `policy\.sourcePaths` selects; the gate also rejects a test run that changes one\./);
  assert.match(instructions, /the whole checkout, including `node_modules`, is read-only, and only loopback is available/);
  assert.match(instructions, /Write test data to `os\.tmpdir\(\)`, and replace network calls with local fixtures or a loopback server/);
  assert.match(instructions, /Research states these rules in the plan's verification approach/);
  assert.match(instructions, /reports `changes_requested` with a `candidate_defect` blocker that names the file and the line/);
});

test('decomposition after an amendment copies completed tasks so the controller can keep their work', () => {
  const instructions = readFileSync('.github/workflows/sdlc-agent.md', 'utf8').replace(/\s+/g, ' ');
  assert.match(instructions, /For decomposition after an integrated amendment, `state\.amendment\.status` is `integrated`/);
  assert.match(instructions, /Copy each of them that has `completed: true` with its `id`, `title`, `description`, `acceptance`, `dependsOn`, and `requirementIds` byte-for-byte/);
  assert.match(instructions, /only for an exact copy whose dependencies stay complete and whose requirements keep their text/);
  assert.match(instructions, /In `summary`, name each completed task that you did not copy, with the reason/);
  assert.match(instructions, /each applicable task also has `requirementIds`, and the tasks together name every approved requirement ID exactly/);
  const profile = readFileSync('.github/agents/decompose.agent.md', 'utf8').replace(/\s+/g, ' ');
  assert.match(profile, /copy each completed task of `state\.amendment\.tasks` with its ID, title, description, acceptance criteria, dependencies, and requirement IDs unchanged/);
});

test('amendment research keeps accepted revision decisions over the original issue text, and the approved plan over both', () => {
  const instructions = readFileSync('.github/workflows/sdlc-agent.md', 'utf8').replace(/\s+/g, ' ');
  assert.match(instructions, /`state\.amendment\.previousPlan`, takes precedence over the issue text in `state\.amendment\.request`/);
  assert.match(instructions, /The previous approved plan is newer than all of that feedback and keeps the decisions of approved amendments, which `state\.revisions` does not record, so where they conflict, keep the plan\./);
  assert.match(instructions, /Change only the requirements that the amendment feedback names, and keep every other requirement ID and text byte-for-byte/);
  assert.match(instructions, /In `summary`, list each changed, added, or removed requirement ID, or state that no requirement changed/);
  assert.match(instructions, /`state\.revisions` lists the feedback of each accepted `\/sdlc revise`, oldest first, with the plan version that it requested\. Keep the decisions of earlier feedback unless newer feedback or the amendment request changes them\. For an amendment, the previous approved plan takes precedence over all of that feedback\./);
  const profile = readFileSync('.github/agents/research.agent.md', 'utf8').replace(/\s+/g, ' ');
  assert.match(profile, /`state\.revisions` keeps the feedback of each accepted revision; keep its decisions unless newer feedback changes them\. For an amendment, the previous approved plan takes precedence over all of that feedback\./);
  assert.match(profile, /the previous approved plan takes precedence over the original issue text, which does not include the decisions of accepted revisions, and over `state\.revisions`, which does not include the decisions of approved amendments\./);
});

test('research requires a product-fit architecture decision and blocks unsupported execution', () => {
  const source = readFileSync('.github/agents/research.agent.md', 'utf8');
  const profile = parse(source.split('---')[1]!);
  assert.equal(profile.name, 'sdlc-research');
  assert.deepEqual(profile.tools, ['read', 'search', 'execute']);
  assert.match(source, /## Technology and Architecture Decision/);
  for (const section of ['Application baseline', 'Product requirements', 'Options and tradeoffs',
    'Recommendation', 'Pipeline compatibility', 'Prerequisites']) {
    assert.ok(source.includes(`**${section}**`), `Research must address ${section}`);
  }
  const instructions = source.replace(/\s+/g, ' ');
  assert.match(instructions, /controller's implementation language does not dictate the application stack/);
  assert.match(instructions, /`supported`, `requires maintainer changes`, or `unknown`/);
  assert.match(instructions, /return `blocked`.*report's `summary`, not only in `plan`/);
  assert.match(instructions, /Plan approval does not authorize protected-path changes or weaker gates/);
});

test('coding requires scoped acceptance evidence, diagnostic repairs, and incomplete checkpoints', () => {
  const source = readFileSync('.github/agents/code.agent.md', 'utf8');
  const profile = parse(source.split('---')[1]!);
  assert.equal(profile.name, 'sdlc-code');
  assert.deepEqual(profile.tools, ['read', 'search', 'edit', 'execute']);
  for (const heading of ['Before Editing', 'Implementation and Verification', 'Before Returning']) {
    assert.ok(source.includes(`## ${heading}`));
  }
  for (const section of ['Scope and changes', 'Acceptance and evidence', 'Outstanding work', 'Stop reason and handoff']) {
    assert.ok(source.includes(`**${section}**`));
  }
  const instructions = source.replace(/\s+/g, ' ');
  assert.match(instructions, /Map each assigned acceptance criterion to an observable expected result/);
  assert.match(instructions, /exact worked examples.*boundaries, invalid inputs, no-ops, and deterministic replay/);
  assert.match(instructions, /Coverage percentage is not requirements coverage/);
  assert.match(instructions, /candidate regression, pre-existing or protected defect, or infrastructure\/tooling failure/);
  assert.match(instructions, /actual diagnostic for the registered source commit/);
  assert.match(instructions, /rule identifier, path, and line where available/);
  assert.match(instructions, /report the required maintainer action/);
  assert.match(instructions, /smallest coherent change, then immediately run the focused check/);
  assert.match(instructions, /without modifying baseline test files/);
  assert.match(instructions, /Treat test code as scanned source/);
  assert.match(instructions, /recheck the actual rule with approved available tooling/);
  assert.match(instructions, /consumer entry point.*working directory, server root, or package exports/);
  assert.match(instructions, /Static markup, CSS, or DOM-mock assertions do not prove browser rendering/);
  assert.match(instructions, /Do not add unapproved tooling/);
  assert.match(instructions, /Record exact commands, working directories, exit statuses/);
  assert.match(instructions, /`npm run verify` does not imply CodeQL ran/);
  assert.match(instructions, /outcome: "blocked"/);
  assert.match(instructions, /Coding work incomplete/);
  assert.match(instructions, /node control\/src\/worker\.ts collect/);
  assert.match(instructions, /Never leave a provisional `pass` on disk/);
  assert.match(instructions, /Do not estimate remaining credits/);
  assert.match(instructions, /runner termination can prevent upload/);
  assert.match(instructions, /untrusted diagnostics, not accepted changes or evidence/);
  assert.match(instructions, /Return `pass` only when the assigned work and required coding checks are complete/);
  assert.match(instructions, /Return `blocked` for unfinished work/);
  assert.match(instructions, /Downstream gates remain independent/);
});

test('security requires explicit completeness and non-passing review checkpoints', () => {
  const source = readFileSync('.github/agents/security.agent.md', 'utf8');
  const profile = parse(source.split('---')[1]!);
  assert.equal(profile.name, 'sdlc-security');
  assert.deepEqual(profile.tools, ['read', 'search', 'execute']);
  for (const heading of ['Risk-first Review', 'Checkpoints and Budget', 'Result Decision', 'Required Summary']) {
    assert.ok(source.includes(`## ${heading}`));
  }
  const instructions = source.replace(/\s+/g, ' ');
  for (const section of ['Scope and evidence', 'Review coverage', 'Findings', 'Outstanding work', 'Stop reason and handoff']) {
    assert.ok(source.includes(`**${section}**`));
  }
  assert.match(instructions, /outcome: "blocked"/);
  assert.match(instructions, /node control\/src\/worker\.ts collect/);
  assert.match(instructions, /Never leave a provisional `pass` on disk/);
  assert.match(instructions, /Return `blocked` if required review is unfinished/);
  assert.match(instructions, /do not equate it to remaining credits/);
  assert.match(instructions, /failed runs are untrusted diagnostics, never passing evidence/);
});

test('testing derives coverage from approved behavior and reports ambiguity and execution gaps', () => {
  const source = readFileSync('.github/agents/test.agent.md', 'utf8');
  const profile = parse(source.split('---')[1]!);
  assert.equal(profile.name, 'sdlc-test');
  assert.deepEqual(profile.tools, ['read', 'search', 'edit', 'execute']);
  for (const heading of ['Derive the Test Plan', 'Assertions and Execution', 'Scope and Result Decision', 'Required Summary']) {
    assert.ok(source.includes(`## ${heading}`));
  }
  for (const section of ['Expected behavior', 'Coverage map', 'Derived cases', 'Risk and order',
    'Test level and tooling', 'Ambiguity and gaps', 'Execution evidence', 'Defects and questions', 'Remaining work']) {
    assert.ok(source.includes(`**${section}**`));
  }
  const instructions = source.replace(/\s+/g, ' ');
  assert.match(instructions, /Fill missing test details, not missing product decisions/);
  assert.match(instructions, /Run every new or changed test/);
  assert.match(instructions, /Node or DOM-mock tests do not prove browser rendering/);
  assert.match(instructions, /Return `blocked` for ambiguous expected behavior/);
  assert.match(instructions, /Existing baseline test files are immutable/);
  assert.match(instructions, /proposed test changes are not published.*`changes_requested` report/);
});

test('every agent stage has a valid repository-scoped role profile', () => {
  const files = readdirSync('.github/agents');
  for (const stage of ['research', 'decompose', 'code', 'security', 'test', 'document', 'review']) {
    assert.ok(files.includes(`${stage}.agent.md`));
    const profile = parse(readFileSync(`.github/agents/${stage}.agent.md`, 'utf8').split('---')[1]!);
    assert.ok(profile.description.length > 30);
    assert.ok(profile.tools.length);
  }
});