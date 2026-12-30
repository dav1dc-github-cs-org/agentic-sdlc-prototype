import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { approvePlan, digest, makePlan } from '../src/domain.ts';
import { lifecycleSchema, policySchema, type Cost, type PlanPolicy } from '../src/contracts.ts';
import { acceptTriage, beginFeedback, collectFindings } from '../src/feedback.ts';
import { beginAmendment, describeAmendment, recordRevision, requirementChange, resolveBlocker, retainCompletedTasks, routeRecovery, splitTask,
  validateRequirementCoverage } from '../src/recovery.ts';
import {
  acceptDelegatedDecision, activeDecisions, assertCurrentResult, assertPublishable, createLifecycle, deferCost, executionHash, forgetCost, formatObservedModels, nextTask, observeCost, recordChange, recordSpend,
  recordUsageResult, requestRepair, settleCost, startJob, validateTasks, type Task,
} from '../src/lifecycle.ts';

const at = '2026-09-08T12:00:00Z';
const policy = policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')));
const baseSha = 'a'.repeat(40);
const finalSha = 'b'.repeat(40);
const tasks: Task[] = [
  { id: 'api', title: 'API', description: 'Implement API', acceptance: ['Works'], dependsOn: ['model'], completed: false },
  { id: 'model', title: 'Model', description: 'Implement model', acceptance: ['Works'], dependsOn: [], completed: false },
];

function approvedState() {
  const state = createLifecycle(123, 'requester', 'Add a feature', baseSha);
  state.plan = makePlan('An agreed implementation plan', 0);
  state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1,
    authorized: true, actor: 'requester', commentId: 1, at });
  state.tasks = structuredClone(tasks);
  return state;
}

test('feedback binds both the reviewed findings and the accepted fixes to the registered execution', async () => {
  const state = approvedState();
  state.phase = 'pr_open';
  state.headSha = finalSha;
  state.prNumber = 126;
  for (const task of state.tasks) task.completed = true;
  const enabled = policySchema.parse({ ...policy, prFeedback: { autoRound: true, sources: ['copilot_review'],
    maxRounds: 2, resolveFixedBotThreads: false } });
  beginFeedback(state, enabled, 1, 'auto', at);
  const round = state.prFeedback!;
  await collectFindings(round, (async function* () {
    for (let line = 1; line <= 30; line += 1) {
      yield { thread: { id: `thread-${line}`, commentId: line }, text: 'Review text', path: 'apps/feature.ts', line };
    }
  })());
  state.phase = 'triaging';
  const triage = startJob(state, 'review', at);
  triage.runId = 11;
  assert.equal(assertCurrentResult(state, triage.id, finalSha, 11), triage);
  const stale = structuredClone(state);
  stale.prFeedback!.findings[0]!.text = 'Changed';
  stale.job!.findingsHash = stale.prFeedback!.findingsHash = digest(stale.prFeedback!.findings);
  assert.throws(() => assertCurrentResult(stale, triage.id, finalSha, 11), /Execution breakdown changed/);
  state.job = undefined;
  acceptTriage(state, round.findings.map(item => ({ id: item.id, verdict: 'fix', rationale: 'x'.repeat(1000), evidence: ['test'] })));
  const job = startJob(state, 'code', at);
  job.runId = 12;
  assert.equal(job.taskId, null);
  assert.ok(job.feedback.length <= 24000);
  assert.match(job.feedback, /"id":"F30"/);
  const stored = lifecycleSchema.parse(JSON.parse(JSON.stringify(state)));
  assert.equal(assertCurrentResult(stored, job.id, finalSha, 12), stored.job);
  stored.prFeedback!.verdicts[0]!.verdict = 'decline';
  assert.throws(() => assertCurrentResult(stored, job.id, finalSha, 12), /Execution breakdown changed/);
  state.phase = 'reviewing';
  assert.throws(() => assertCurrentResult(state, job.id, finalSha, 12), /Invalid PR feedback repair/);
  state.job = undefined;
  state.phase = 'publishing';
  assert.throws(() => assertPublishable(state), /feedback repair/);
  state.phase = 'pr_open';
  round.status = 'done';
  assert.throws(() => beginFeedback(state, enabled, 2, 'auto', at), /not authorized/);
});

test('structured recovery verifies baseline ownership and stops identical deterministic repairs', () => {
  const state = approvedState();
  state.phase = 'coding';
  const blocker = { category: 'baseline_defect' as const, scope: 'task' as const, paths: ['test/feature/new.test.ts'],
    constraint: 'Agent incorrectly considers every existing file immutable', diagnostics: [], remedies: ['Repair the assertion'] };
  assert.equal(resolveBlocker(blocker, policy, ['test/existing.test.ts']).category, 'candidate_defect');
  assert.equal(resolveBlocker({ ...blocker, paths: ['test/existing.test.ts'] }, policy,
    ['test/existing.test.ts']).scope, 'repository');
  assert.equal(resolveBlocker({ ...blocker, paths: ['../escape'] }, policy, []).category, 'unsafe_output');
  const job = startJob(state, 'code', at);
  const report = { jobId: job.id, inputSha: baseSha, outcome: 'blocked' as const, summary: 'Repair needed', changes: [], blocker };
  const recovery = routeRecovery(state, job, report, policy, [], at);
  assert.equal(recovery.action, 'repair');
  assert.equal(state.phase, 'coding');
  assert.equal(state.repairs, 1);
  const retry = startJob(state, 'code', at);
  routeRecovery(state, retry, { ...report, jobId: retry.id }, policy, [], at);
  assert.equal(state.phase, 'blocked');
  assert.equal(state.recoveries!.length, 1);
  assert.equal(state.recoveries![0]!.status, 'exhausted');
  assert.equal(state.repairs, 1);
  assert.deepEqual(lifecycleSchema.parse(JSON.parse(JSON.stringify(state))), JSON.parse(JSON.stringify(state)));
});

test('an unexplained check failure reruns once and never repeats an identical input', () => {
  const state = approvedState();
  state.phase = 'validating';
  const blocker = { category: 'incomplete_work' as const, scope: 'repository' as const, paths: [],
    constraint: 'Required deterministic checks have not completed successfully',
    diagnostics: [{ tool: 'platform' as const, message: 'tests: failure' }], remedies: ['Inspect the failed check'] };
  const first = startJob(state, 'validate', at);
  const report = { jobId: first.id, inputSha: baseSha, outcome: 'changes_requested' as const, summary: 'Checks failed', changes: [], blocker };
  const recovery = routeRecovery(state, first, report, policy, [], at);
  assert.equal(recovery.action, 'continue');
  assert.equal(recovery.status, 'active');
  assert.equal(state.phase, 'validating');
  const rerun = startJob(state, 'validate', at);
  routeRecovery(state, rerun, { ...report, jobId: rerun.id }, policy, [], at);
  assert.equal(recovery.status, 'exhausted');
  assert.equal(recovery.attempts, 1);
  assert.equal(state.phase, 'blocked');

  // Other stages keep their attempt budget: an agent can make progress with the same input.
  const coding = approvedState();
  coding.phase = 'coding';
  for (let attempt = 1; attempt <= policy.maxJobAttempts; attempt += 1) {
    const job = startJob(coding, 'code', at);
    routeRecovery(coding, job, { ...report, jobId: job.id, blocker: { ...blocker, scope: 'task' } }, policy, [], at);
    assert.equal(coding.recoveries![0]!.status, 'active');
    assert.equal(coding.recoveries![0]!.attempts, attempt);
  }
});

test('capability gaps remain prerequisite blockers even when they mention immutable files', () => {
  const state = approvedState();
  state.tasks.push({ id: 'independent', title: 'Independent', description: 'Separate work',
    acceptance: ['Works'], dependsOn: [], completed: false });
  state.phase = 'coding';
  const job = startJob(state, 'code', at);
  const blocker = { category: 'capability_gap' as const, scope: 'task' as const, paths: ['src/controller.ts'],
    constraint: 'The required tool is unavailable', diagnostics: [], remedies: ['Install the approved tool'] };
  const resolved = resolveBlocker(blocker, policy, ['test/existing.test.ts']);
  assert.equal(resolved.category, 'capability_gap');
  assert.equal(resolved.scope, 'task');

  const recovery = routeRecovery(state, job, { jobId: job.id, inputSha: baseSha,
    outcome: 'blocked', summary: 'The prerequisite is unavailable', changes: [], blocker }, policy,
  ['test/existing.test.ts'], at);
  assert.equal(recovery.action, 'prerequisite');
  assert.equal(recovery.status, 'waiting_maintainer');
  assert.equal(state.phase, 'coding');
  assert.equal(nextTask(state)!.id, 'independent');
  assert.equal(state.maintenanceRecovery, undefined);

  const preflight = approvedState();
  preflight.phase = 'preflighting';
  preflight.preflight = { kind: 'baseline', sourceSha: baseSha, resumePhase: 'researching' };
  const scan = startJob(preflight, 'scan', at);
  const preflightRecovery = routeRecovery(preflight, scan, { jobId: scan.id, inputSha: baseSha,
    outcome: 'blocked', summary: 'Scanner capability unavailable', changes: [],
    blocker: { ...blocker, scope: 'repository', paths: ['.github/workflows/ci.yml'] } }, policy, [], at);
  assert.equal(preflightRecovery.blocker.category, 'capability_gap');
  assert.equal(preflightRecovery.action, 'prerequisite');
  assert.equal(preflight.maintenanceRecovery, undefined);
});

test('delegated decisions require an exact grant and remain bound to their approved plan', () => {
  const state = approvedState();
  state.plan = makePlan('Approved adapter choice', 0, { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [],
    requirements: [{ id: 'REQ-001', text: 'Keep the adapter compatible' }],
    decisionGrants: [{ id: 'DEC-001', question: 'Select an adapter',
      options: [{ id: 'adapter-a', description: 'Existing adapter' }, { id: 'adapter-b', description: 'Fallback adapter' }],
      selectionCriteria: ['Prefer existing use'], requirementIds: ['REQ-001'] }] });
  state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 1,
    authorized: true, actor: 'requester', commentId: 2, at });
  state.tasks[1]!.requirementIds = ['REQ-001'];
  state.phase = 'coding';
  const job = startJob(state, 'code', at);
  job.runId = 44;
  const proposal = { grantId: 'DEC-001', optionId: 'adapter-a', rationale: 'Existing code uses it',
    evidence: ['src/client.ts imports adapter-a'] };
  const before = executionHash(state);
  const approval = state.approval;
  state.approval = undefined;
  assert.deepEqual(acceptDelegatedDecision(state, job, 44, proposal, at),
    { accepted: false, reason: 'No intact approved plan authorizes delegated decisions' });
  state.approval = approval;
  assert.deepEqual(acceptDelegatedDecision(state, { ...job, inputSha: 'd'.repeat(40) }, 44, proposal, at),
    { accepted: false, reason: 'The registered stage or plan does not authorize this decision' });
  assert.deepEqual(acceptDelegatedDecision(state, { ...job, purpose: 'dependency_repair' }, 44, proposal, at),
    { accepted: false, reason: 'The registered stage or plan does not authorize this decision' });
  const planHash = job.planHash;
  job.planHash = 'c'.repeat(64);
  assert.deepEqual(acceptDelegatedDecision(state, job, 44, proposal, at),
    { accepted: false, reason: 'The registered stage or plan does not authorize this decision' });
  job.planHash = planHash;
  job.taskId = 'api';
  assert.deepEqual(acceptDelegatedDecision(state, job, 44, proposal, at),
    { accepted: false, reason: 'Decision grant DEC-001 does not apply to the registered task' });
  job.taskId = 'model';
  assert.deepEqual(acceptDelegatedDecision(state, job, 44, proposal, at), { accepted: true });
  assert.notEqual(executionHash(state), before);
  assert.equal(activeDecisions(state).length, 1);
  const retry = startJob(state, 'code', at);
  retry.runId = 45;
  assert.deepEqual(acceptDelegatedDecision(state, retry, 45, proposal, at),
    { accepted: false, reason: 'Decision grant DEC-001 was already resolved for this plan' });

  state.plan = makePlan('Revised plan', 1);
  assert.equal(activeDecisions(state).length, 0);
  assert.equal(executionHash(state), before);
});

test('task-local approval conflicts leave unrelated tasks available without authorizing the blocked task', () => {
  const state = approvedState();
  state.tasks.push({ id: 'independent', title: 'Independent', description: 'Separate work',
    acceptance: ['Works'], dependsOn: [], completed: false });
  state.phase = 'coding';
  const job = startJob(state, 'code', at);
  routeRecovery(state, job, { jobId: job.id, inputSha: baseSha, outcome: 'blocked', summary: 'Dependency decision required',
    changes: [], blocker: { category: 'approval_conflict', scope: 'task', paths: ['apps/vendor/library.js'],
      constraint: 'Approved pin does not permit a patch', diagnostics: [], remedies: ['Approve a bounded patch'] } }, policy, [], at);
  assert.equal(state.phase, 'coding');
  assert.equal(nextTask(state)!.id, 'independent');
  assert.equal(state.tasks.find(task => task.id === 'model')!.blockedBy, job.id);
  assert.equal(state.approval!.planHash, state.plan!.hash);
});

test('approved task splits preserve acceptance and invalidate an older execution breakdown', () => {
  const state = approvedState();
  state.plan = makePlan('Same outcomes with execution flexibility', 1, {
    allowTaskSplits: true, vendorSecurityPatches: [], dependencies: [], requirements: [{ id: 'REQ-001', text: 'Works' }],
  });
  state.approval = approvePlan({ phase: 'awaiting_approval', plan: state.plan, version: 2,
    authorized: true, actor: 'requester', commentId: 2, at });
  state.tasks[1]!.acceptance.push('Invalid inputs are rejected');
  state.tasks[1]!.requirementIds = ['REQ-001'];
  assert.doesNotThrow(() => validateRequirementCoverage(state.tasks, state));
  assert.throws(() => validateRequirementCoverage([], state), /requirement identifiers/);
  state.phase = 'coding';
  const job = startJob(state, 'code', at);
  job.runId = 1;
  assert.throws(() => splitTask(state, job, [
    { id: 'one', description: 'First step', acceptanceIndexes: [0] },
    { id: 'two', description: 'Second step', acceptanceIndexes: [0] },
  ]), /every original/);
  splitTask(state, job, [
    { id: 'one', description: 'First step', acceptanceIndexes: [0] },
    { id: 'two', description: 'Second step', acceptanceIndexes: [1] },
  ]);
  assert.throws(() => assertCurrentResult(state, job.id, baseSha, 1), /breakdown changed/);
  state.job = undefined;
  assert.equal(startJob(state, 'code', at).stepId, 'one');
  assert.deepEqual(lifecycleSchema.parse(JSON.parse(JSON.stringify(state))), JSON.parse(JSON.stringify(state)));
});

test('amendments retain only identical completed tasks whose original requirements and dependencies remain intact', () => {
  for (const changed of ['none', 'dependency', 'requirements', 'legacy'] as const) {
    const state = approvedState();
    const permissions = { allowTaskSplits: true, vendorSecurityPatches: [], dependencies: [],
      requirements: [{ id: 'REQ-001', text: 'Original requirement' }] };
    state.plan = makePlan('Original plan', 0, changed === 'legacy' ? undefined : permissions);
    state.approval!.planHash = state.plan.hash;
    state.tasks = state.tasks.map((task, index) => ({ ...task, completed: true, issueNumber: 124 + index, requirementIds: ['REQ-001'] }));
    beginAmendment(state, { branch: 'main', sha: baseSha }, state.request, 'Retain completed work', true, false);
    state.amendment!.status = 'integrated';
    state.plan = makePlan('Amended plan', 1, changed === 'requirements' ? {
      ...permissions, requirements: [{ id: 'REQ-001', text: 'Changed requirement' }],
    } : permissions);
    const proposed = state.tasks.map(task => ({ id: task.id, title: task.title, description: task.description,
      acceptance: [...task.acceptance], dependsOn: [...task.dependsOn], requirementIds: task.requirementIds, completed: false }));
    if (changed === 'dependency') proposed.find(task => task.id === 'model')!.acceptance.push('New criterion');
    const retained = retainCompletedTasks(state, proposed);
    assert.equal(retained.every(task => task.completed), changed === 'none');
    if (changed !== 'none') assert.equal(retained.some(task => task.completed), false);
    if (changed === 'legacy') {
      assert.deepEqual(state.retention!.dropped.map(item => item.reasons), [['no structured requirements to compare'],
        ['no structured requirements to compare']]);
    }
    assert.equal(state.amendment, undefined);
  }
});

test('amendments keep each exact completed copy whose own requirements keep their text and record why others are not kept', () => {
  const requirements = [{ id: 'REQ-001', text: 'The model works' }, { id: 'REQ-002', text: 'The API works' }];
  const permissions = { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [] };
  const documented = { id: 'REQ-003', text: 'The API is documented' };
  const setup = (bound: Record<string, string[]>, amended: typeof requirements) => {
    const state = approvedState();
    state.plan = makePlan('Original plan', 0, { ...permissions, requirements });
    state.approval!.planHash = state.plan.hash;
    state.tasks = state.tasks.map((task, index) => ({ ...task, completed: true, issueNumber: 124 + index,
      ...(bound[task.id] ? { requirementIds: bound[task.id]! } : {}) }));
    beginAmendment(state, { branch: 'main', sha: baseSha }, state.request, 'Amend the plan', true, false);
    state.amendment!.status = 'integrated';
    state.plan = makePlan('Amended plan', 1, { ...permissions, requirements: amended });
    const copies: Task[] = state.tasks.map(task => ({ id: task.id, title: task.title, description: task.description,
      acceptance: [...task.acceptance], dependsOn: [...task.dependsOn],
      ...(task.requirementIds ? { requirementIds: [...task.requirementIds] } : {}), completed: false }));
    return { state, copies };
  };
  const bound = { api: ['REQ-002'], model: ['REQ-001'] };
  const extra: Task = { id: 'docs', title: 'Docs', description: 'Document the API', acceptance: ['Documented'], dependsOn: [],
    requirementIds: ['REQ-003'], completed: false };

  // A new requirement on a new task keeps the exact copies with their task issues.
  let { state, copies } = setup(bound, [...requirements, documented]);
  const retained = retainCompletedTasks(state, [...copies, extra]);
  assert.deepEqual(retained.map(task => [task.id, task.completed, task.issueNumber]),
    [['api', true, 124], ['model', true, 125], ['docs', false, undefined]]);
  assert.deepEqual(state.retention, { version: 2, kept: ['api', 'model'], dropped: [] });
  assert.deepEqual(state.retiredTasks, []);

  // A changed requirement drops only the tasks that name it, and a dependent task whose dependency runs again.
  ({ state, copies } = setup(bound, [requirements[0]!, { id: 'REQ-002', text: 'The API rejects invalid input' }]));
  assert.deepEqual(retainCompletedTasks(state, copies).map(task => task.completed), [false, true]);
  assert.deepEqual(state.retention, { version: 2, kept: ['model'],
    dropped: [{ id: 'api', reasons: ['requirements changed: REQ-002'] }] });
  assert.deepEqual(state.retiredTasks, [124]);
  assert.deepEqual(lifecycleSchema.parse(JSON.parse(JSON.stringify(state))), JSON.parse(JSON.stringify(state)));
  ({ state, copies } = setup(bound, [{ id: 'REQ-001', text: 'The model validates input' }, requirements[1]!]));
  retainCompletedTasks(state, copies);
  assert.deepEqual(state.retention, { version: 2, kept: [], dropped: [
    { id: 'api', reasons: ['dependency model is not complete'] }, { id: 'model', reasons: ['requirements changed: REQ-001'] }] });

  // A reworded copy is not kept, and the record names the fields that differ.
  ({ state, copies } = setup(bound, requirements));
  copies[1]!.title = 'Model layer';
  copies[1]!.acceptance = ['The model stores items'];
  retainCompletedTasks(state, copies);
  assert.deepEqual(state.retention!.dropped, [{ id: 'api', reasons: ['dependency model is not complete'] },
    { id: 'model', reasons: ['different title, acceptance'] }]);
  for (const [field, value] of [['title', 'Model layer'], ['description', 'Store items'], ['acceptance', ['Stores items']],
    ['dependsOn', ['api']], ['requirementIds', ['REQ-001', 'REQ-002']]] as const) {
    ({ state, copies } = setup(bound, requirements));
    Object.assign(copies[1]!, { [field]: value });
    retainCompletedTasks(state, copies);
    assert.deepEqual(state.retention!.dropped.find(item => item.id === 'model'), { id: 'model', reasons: [`different ${field}`] }, field);
  }
  assert.equal(requirementChange({ ...tasks[1]!, requirementIds: ['REQ-009'] }, state.plan, state.plan),
    'requirements changed: REQ-009');
  ({ state, copies } = setup(bound, [{ id: 'REQ-001', text: 'The model validates input' }, requirements[1]!]));
  copies[1]!.requirementIds = ['REQ-001', 'REQ-002'];
  retainCompletedTasks(state, [copies[1]!, { ...extra, id: 'endpoint', requirementIds: ['REQ-002'] }]);
  assert.deepEqual(state.retention!.dropped, [{ id: 'api', reasons: ['no task with this ID'] },
    { id: 'model', reasons: ['different requirementIds', 'requirements changed: REQ-001'] }]);
  assert.deepEqual(state.retiredTasks, [124, 125]);

  // A task that names no requirement keeps its work only while the whole requirement set is unchanged.
  ({ state, copies } = setup({ api: ['REQ-001', 'REQ-002'] }, requirements));
  retainCompletedTasks(state, copies);
  assert.deepEqual(state.retention, { version: 2, kept: ['api', 'model'], dropped: [] });
  const added = Array.from({ length: 12 }, (_, index) => ({ id: `REQ-${String(index + 3).padStart(3, '0')}`, text: 'Added' }));
  ({ state, copies } = setup({ api: ['REQ-001', 'REQ-002'] }, [...requirements, ...added]));
  retainCompletedTasks(state, copies);
  assert.deepEqual(state.retention!.dropped, [{ id: 'api', reasons: ['dependency model is not complete'] }, { id: 'model',
    reasons: ['requirements changed: REQ-003, REQ-004, REQ-005, REQ-006, REQ-007, REQ-008, REQ-009, REQ-010, REQ-011, REQ-012 and 2 more'] }]);

  // Without completed work there is nothing to report, and an older record is removed.
  ({ state, copies } = setup(bound, requirements));
  for (const task of state.amendment!.tasks) task.completed = false;
  state.retention = { version: 1, kept: [], dropped: [{ id: 'api', reasons: ['different title'] }] };
  retainCompletedTasks(state, copies);
  assert.equal(state.retention, undefined);
});

test('amendment proposals show each requirement and policy change and preview which exact copies keep their work', () => {
  const permissions = { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [] };
  const describe = (before?: PlanPolicy, after?: PlanPolicy, bound: Record<string, string[]> = {}, completed = true) => {
    const state = approvedState();
    state.plan = makePlan('Original plan', 0, before);
    state.approval!.planHash = state.plan.hash;
    state.tasks = state.tasks.map(task => ({ ...task, completed, ...(bound[task.id] ? { requirementIds: bound[task.id]! } : {}) }));
    beginAmendment(state, { branch: 'main', sha: baseSha }, state.request, 'Amend the plan', true, false);
    state.amendment!.plan = makePlan('Amended plan', 1, after);
    return describeAmendment(state.amendment!);
  };

  assert.equal(describe(), '### Changes from approved plan v1\n\nNeither plan has structured requirements.\n\n' +
    'No other plan policy changes.\n\nIf decomposition copies each completed task unchanged, the controller keeps 0 of 2 completed ' +
    'tasks. Not kept: `api` (no structured requirements to compare), `model` (no structured requirements to compare). ' +
    'Decomposition after integration decides, and the issue status then shows the result.');
  const requirements = [{ id: 'REQ-001', text: 'The model works' }, { id: 'REQ-002', text: 'The API works' }];
  const bound = { api: ['REQ-002'], model: ['REQ-001'] };
  assert.equal(describe({ ...permissions, requirements }, { ...permissions, requirements }, bound),
    '### Changes from approved plan v1\n\nNo requirement changes.\n\nNo other plan policy changes.\n\nIf decomposition copies each ' +
    'completed task unchanged, the controller keeps 2 of 2 completed tasks: `api`, `model`. Decomposition after integration ' +
    'decides, and the issue status then shows the result.');
  assert.match(describe({ ...permissions, requirements }, { ...permissions, requirements }, bound, false),
    /No other plan policy changes\.\n\nNo task is complete, so each task runs after integration\.$/);

  // Each list is sorted by ID, a scalar shows both values, and a list field shows only its name.
  const changed = describe({ ...permissions, requirements: [...requirements, { id: 'REQ-003', text: 'Removed' }] },
    { ...permissions, allowTaskSplits: true, vendorSecurityPatches: ['GHSA-aaaa-bbbb-cccc'],
      requirements: [{ id: 'REQ-004', text: 'Added' }, { id: 'REQ-001', text: 'The model\n+REQ-009: forged\tvalidates' },
        requirements[1]!] }, bound);
  assert.match(changed, /\n\nRequirement changes: added REQ-004; removed REQ-003; changed REQ-001\.\n\n```diff\n-REQ-001: "The model works"\n/);
  assert.match(changed, /\n\+REQ-001: "The model\\n\+REQ-009: forged\\tvalidates"\n-REQ-003: "Removed"\n\+REQ-004: "Added"\n```\n\n/);
  assert.doesNotMatch(changed, /REQ-002|^\+REQ-009/m);
  assert.match(changed, /\n\nChanged plan policy fields: `allowTaskSplits` \(false to true\), `vendorSecurityPatches`\. The permissions above show the proposed values\.\n\n/);
  assert.match(changed, /keeps 0 of 2 completed tasks\. Not kept: `api` \(dependency model is not complete\), `model` \(requirements changed: REQ-001\)\./);
  assert.match(describe(undefined, permissions), /Changed plan policy fields: `allowTaskSplits` \(absent to false\), `dependencies`, `vendorSecurityPatches`\./);
  assert.match(describe(undefined, { ...permissions, requirements }, bound), /\n\nRequirement changes: added REQ-001, REQ-002\.\n\n```diff\n\+REQ-001: "The model works"\n\+REQ-002: "The API works"\n```\n\n[^\n]*\n\nIf decomposition copies each completed task unchanged, the controller keeps 0 of 2 completed tasks\. Not kept: `api` \(no structured requirements to compare\), `model` \(no structured requirements to compare\)\./);

  // The diff shows a sorted prefix within its budget, and its fence is longer than any backtick run in the text.
  const long = (id: string, text: string) => ({ id, text: text.repeat(1000) });
  const capped = describe({ ...permissions, requirements: [long('REQ-001', 'a'), long('REQ-002', 'b'), long('REQ-003', 'c'),
    long('REQ-004', 'd'), { id: 'REQ-005', text: 'Old' }] }, { ...permissions, requirements: [long('REQ-001', 'e'),
    long('REQ-002', 'f'), long('REQ-003', 'g'), long('REQ-004', 'h'), { id: 'REQ-005', text: 'New' }] });
  assert.match(capped, /\n\nRequirement changes: changed REQ-001, REQ-002, REQ-003, REQ-004, REQ-005\.\n\n/);
  assert.match(capped, /\n\+REQ-003: "g{1000}"\n```\n\n2 more changed requirements are not shown\.\n\n/);
  assert.doesNotMatch(capped, /REQ-004:|REQ-005:/);
  assert.ok(capped.length < 9000);
  const fenced = describe({ ...permissions, requirements: [{ id: 'REQ-001', text: 'Use ````code```` here' }] },
    { ...permissions, requirements: [{ id: 'REQ-001', text: 'Use `code` here' }] });
  assert.match(fenced, /\n`````diff\n-REQ-001: "Use ````code```` here"\n\+REQ-001: "Use `code` here"\n`````\n\n/);

  // Each text is a JSON string with each invisible character escaped, so a whitespace change shows and a line or
  // paragraph separator cannot start a forged line.
  const spaced = describe({ ...permissions, requirements: [{ id: 'REQ-001', text: 'Reject "a  b" ' },
    { id: 'REQ-002', text: 'a b' }, { id: 'REQ-003', text: 'ab' }] }, { ...permissions, requirements: [
    { id: 'REQ-001', text: 'Reject "a b"' }, { id: 'REQ-002', text: 'a\u00a0b' },
    { id: 'REQ-003', text: 'a\u034fb\u0085\u2028+REQ-009: forged\u{E0001}' }] });
  assert.match(spaced, /```diff\n-REQ-001: "Reject \\"a {2}b\\" "\n\+REQ-001: "Reject \\"a b\\""\n-REQ-002: "a b"\n\+REQ-002: "a\\u00a0b"\n/);
  assert.match(spaced, /\n-REQ-003: "ab"\n\+REQ-003: "a\\u034fb\\u0085\\u2028\+REQ-009: forged\\udb40\\udc01"\n```\n\n/);
  assert.doesNotMatch(spaced, /[\u00a0\u034f\u0085\u2028]|^\+REQ-009/mu);

  // When escapes make the first change longer than the budget, no empty diff is shown.
  const hidden = '\u200b'.repeat(700);
  const unseen = describe({ ...permissions, requirements: [{ id: 'REQ-001', text: `a${hidden}` }] },
    { ...permissions, requirements: [{ id: 'REQ-001', text: `b${hidden}` }] });
  assert.match(unseen, /\n\nRequirement changes: changed REQ-001\.\n\n1 changed requirement is not shown\.\n\n/);
  assert.doesNotMatch(unseen, /```/);
});

test('revision history keeps the newest accepted feedback within its count and size budgets', () => {
  const revision = (version: number, feedback = `Feedback ${version}`) => ({ version, feedback, actor: 'requester', commentId: version, at });
  const first = [revision(2)];
  let history = recordRevision(first, revision(3));
  assert.deepEqual(first, [revision(2)]);
  for (let version = 4; version <= 22; version += 1) history = recordRevision(history, revision(version));
  assert.deepEqual(history.map(item => item.version), Array.from({ length: 20 }, (_, index) => index + 3));
  history = recordRevision(undefined, revision(2, 'a'.repeat(12000)));
  history = recordRevision(history, revision(3, 'b'.repeat(12000)));
  assert.deepEqual(history.map(item => item.version), [2, 3]);
  history = recordRevision(history, revision(4));
  assert.deepEqual(history.map(item => item.version), [3, 4]);
  history = recordRevision(history, revision(5, 'c'.repeat(24000)));
  assert.deepEqual(history.map(item => item.version), [5]);
  const state = approvedState();
  state.revisions = history;
  assert.deepEqual(lifecycleSchema.parse(JSON.parse(JSON.stringify(state))).revisions, history);
});

test('deferred costs preserve original job identity across interruption and serialization', () => {
  const state = approvedState();
  state.phase = 'coding';
  const job = startJob(state, 'code', at);
  const expiresAt = '2026-09-08T14:00:00Z';
  deferCost(state, job, expiresAt);
  assert.equal(state.pendingCosts, undefined);
  job.dispatchedAt = at;
  deferCost(state, job, expiresAt);
  job.runId = 10;
  deferCost(state, job, '2026-09-08T15:00:00Z', { runnerMs: 60_000, credits: null, preempted: null });
  state.job = undefined;
  state.phase = 'cancelled';
  const restored = lifecycleSchema.parse(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(restored, JSON.parse(JSON.stringify(state)));
  assert.equal(restored.pendingCosts!.length, 1);
  assert.equal(restored.pendingCosts![0]!.expiresAt, expiresAt);
  assert.deepEqual(restored.pendingCosts![0]!.job, {
    id: job.id, stage: 'code', inputSha: job.inputSha, controlSha: job.controlSha,
    planHash: job.planHash, createdAt: at, runId: 10, taskId: job.taskId, attempt: 1,
  });
  assert.deepEqual(restored.pendingCosts![0]!.observed, { runnerMs: 60_000, credits: null, preempted: null });
  job.feedback = 'Later changes cannot rewrite retained identity';
  job.controlSha = finalSha;
  assert.equal(restored.pendingCosts![0]!.job.controlSha, baseSha);
  forgetCost(restored, job.id);
  assert.equal(restored.pendingCosts, undefined);
  forgetCost(restored, job.id);
  job.costedRun = 10;
  deferCost(restored, job, expiresAt);
  assert.equal(restored.pendingCosts, undefined);
});

test('model observations survive partial receipts and accumulate independently of credit totals', () => {
  const state = approvedState();
  state.phase = 'coding';
  const job = startJob(state, 'code', at);
  job.runId = 10;
  const pending = deferCost(state, job, '2026-09-08T14:00:00Z', {
    runnerMs: 60_000, credits: null, preempted: null, models: ['gpt-5.4'],
  })!;
  observeCost(pending, { runnerMs: 120_000, credits: 12, preempted: false, models: ['claude-sonnet-4.6', 'gpt-5.4'] });
  observeCost(pending, { runnerMs: 60_000, credits: null, preempted: null, models: [] });
  observeCost(pending, { runnerMs: 0, credits: null, preempted: null });
  const restored = lifecycleSchema.parse(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(restored.pendingCosts![0]!.observed, {
    runnerMs: 120_000, credits: 12, preempted: false, models: ['claude-sonnet-4.6', 'gpt-5.4'],
  });
  recordSpend(restored, restored.pendingCosts![0]!.observed!, 250);
  recordSpend(restored, { runnerMs: 60_000, credits: 2, preempted: false, models: ['gpt-5.4'] }, 250);
  recordSpend(restored, { runnerMs: 60_000, credits: 0, preempted: false }, 250);
  assert.deepEqual(lifecycleSchema.parse(JSON.parse(JSON.stringify(restored))).spend, {
    runs: 3, runnerMs: 240_000, credits: 14, nearLimit: 0, preempted: 0, historyComplete: true,
    models: ['claude-sonnet-4.6', 'gpt-5.4'],
  });
});

test('settlement retains model attribution after pending cleanup and charges a registered job once', () => {
  const state = approvedState();
  state.phase = 'coding';
  const job = startJob(state, 'code', at);
  job.runId = 10;
  const pending = deferCost(state, job, '2026-09-08T14:00:00Z', {
    runnerMs: 60_000, credits: 12, preempted: false, models: ['gpt-5.4'],
  })!;
  settleCost(state, pending, 250);
  forgetCost(state, job.id);
  state.job = undefined;
  recordChange(state, finalSha);
  const restored = lifecycleSchema.parse(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(restored.usageHistory, [{
    job: pending.job, persona: 'sdlc-code', observed: pending.observed,
  }]);
  assert.equal(restored.pendingCosts, undefined);
  assert.equal(restored.usageHistory![0]!.job.inputSha, baseSha);
  const before = structuredClone(restored.spend);
  settleCost(restored, pending, 250);
  assert.deepEqual(restored.spend, before);
  assert.equal(restored.usageHistory!.length, 1);
  for (const changed of [{ runId: 11 }, { controlSha: finalSha }, { inputSha: finalSha },
    { planHash: null }, { taskId: 'different' }, { attempt: 2 }]) {
    assert.throws(() => settleCost(restored, { ...pending, job: { ...pending.job, ...changed } }, 250), /identity changed/);
  }
  assert.throws(() => settleCost(restored, { ...pending, job: { ...pending.job, id: '123-2' } }, 250),
    /already belongs to another job/);
  assert.deepEqual(restored.spend, before);
});

test('usage history marks missing observations without inventing a persona for deterministic jobs', () => {
  const state = approvedState();
  const job = startJob(state, 'research', at);
  const before = structuredClone(state.spend);
  for (const [index, stage] of ['research', 'decompose', 'code', 'scan', 'security', 'test', 'validate', 'document', 'review'].entries()) {
    const pending = { job: { id: `123-${index + 1}`, stage: stage as typeof job.stage, inputSha: baseSha,
      controlSha: baseSha, planHash: job.planHash, createdAt: at }, expiresAt: '2026-09-08T14:00:00Z' };
    settleCost(state, pending, 250);
    assert.equal(state.usageHistory![index]!.persona, ['scan', 'validate'].includes(stage) ? null : `sdlc-${stage}`);
    assert.equal(state.usageHistory![index]!.observed, undefined);
  }
  const restored = lifecycleSchema.parse(JSON.parse(JSON.stringify(state)));
  assert.equal(restored.usageHistory!.length, 9);
  assert.deepEqual(restored.spend, before);
  assert.equal(restored.usageHistory![0]!.job.taskId, undefined);
  assert.equal(restored.usageHistory![0]!.job.attempt, undefined);
  const record = restored.usageHistory![0]!;
  for (const usageHistory of [[record, record], [{ ...record, persona: 'sdlc-review' }],
    [{ ...record, approved: true }], [{ ...record, observed: { runnerMs: -1, credits: null, preempted: null } }],
    [{ ...record, job: { ...record.job, runId: 1 } }, { ...record, job: { ...record.job, id: '123-2', runId: 1 } }]]) {
    assert.equal(lifecycleSchema.safeParse({ ...restored, usageHistory }).success, false);
  }
});

test('token snapshots and configured selectors survive retries without summing repeated observations', () => {
  const state = approvedState();
  const job = startJob(state, 'research', at);
  job.runId = 10;
  const usage: NonNullable<Cost['tokenUsage']> = { status: 'available', models: [{
    model: 'gpt-5.4', requests: 2, inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0,
  }] };
  const missing: Cost = { credits: null, preempted: null };
  const observed = { ...missing, runnerMs: 60_000, requestedModel: 'auto', models: ['gpt-5.4'], tokenUsage: usage };
  const pending = deferCost(state, job, '2026-09-08T14:00:00Z', observed)!;
  for (const cost of [observed, { ...missing, runnerMs: 0 },
    { ...observed, requestedModel: 'later-selector', tokenUsage: { status: 'unavailable' as const, models: [] } },
    { ...observed, tokenUsage: { status: 'partial' as const, models: [{ ...usage.models[0]!, requests: 3, inputTokens: null }] } }]) {
    observeCost(pending, cost);
  }
  assert.equal(pending.observed!.requestedModel, 'auto');
  assert.deepEqual(pending.observed!.tokenUsage, usage);
  const newer = { ...usage, models: [{ ...usage.models[0]!, requests: 3, inputTokens: 150 }] };
  observeCost(pending, { ...observed, tokenUsage: newer, credits: 12, preempted: false });
  settleCost(state, pending, 250);
  forgetCost(state, job.id);
  const restored = lifecycleSchema.parse(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(restored.usageHistory![0]!.observed!.tokenUsage, newer);
  assert.equal(restored.usageHistory![0]!.observed!.requestedModel, 'auto');
  assert.equal(restored.spend.credits, 12);
});

test('accepted usage results attach only to existing bound accounting and never become gate evidence', () => {
  const state = approvedState();
  const job = startJob(state, 'research', at);
  job.runId = 10;
  recordUsageResult(state, job, 'pass', baseSha);
  assert.equal(state.usageHistory, undefined);
  const pending = deferCost(state, job, '2026-09-08T14:00:00Z')!;
  recordUsageResult(state, { ...job, runId: 11 }, 'pass', finalSha);
  recordUsageResult(state, { ...job, inputSha: finalSha }, 'pass', finalSha);
  assert.equal(pending.acceptedResult, undefined);
  recordUsageResult(state, job, 'blocked', baseSha);
  settleCost(state, pending, 250);
  forgetCost(state, job.id);
  assert.deepEqual(state.usageHistory![0]!.acceptedResult, { outcome: 'blocked', outputSha: baseSha });
  assert.deepEqual(state.evidence, []);
  assert.deepEqual(lifecycleSchema.parse(JSON.parse(JSON.stringify(state))).usageHistory, state.usageHistory);
});

test('missing model telemetry never invents models or invalidates measured credit history', () => {
  const state = lifecycleSchema.parse(JSON.parse(JSON.stringify(approvedState())));
  assert.equal(state.spend.models, undefined);
  recordSpend(state, { runnerMs: 60_000, credits: 10, preempted: false }, 250);
  recordSpend(state, { runnerMs: 60_000, credits: 10, preempted: false, models: [] }, 250);
  assert.equal(state.spend.models, undefined);
  assert.equal(state.spend.historyComplete, true);
  assert.equal(state.spend.credits, 20);
});

test('model reporting bounds display size without discarding stored observations', () => {
  assert.equal(formatObservedModels(), 'unavailable');
  assert.equal(formatObservedModels([]), 'unavailable');
  assert.equal(formatObservedModels(['gpt-5.4']), '`gpt-5.4`');
  const models = Array.from({ length: 2000 }, (_, index) => `model-${index}`);
  const original = [...models];
  assert.equal(formatObservedModels(models),
    models.slice(0, 20).map(model => `\`${model}\``).join(', ') + ' (+1980 more recorded)');
  assert.deepEqual(models, original);
});

test('pending-cost schema rejects duplicates, malformed observations, and extra authority', () => {
  const state = approvedState();
  state.phase = 'coding';
  const job = startJob(state, 'code', at);
  job.dispatchedAt = at;
  deferCost(state, job, '2026-09-08T14:00:00Z');
  const pending = state.pendingCosts![0]!;
  for (const pendingCosts of [
    [pending, pending],
    [{ ...pending, expiresAt: 'invalid' }],
    [{ ...pending, job: { ...pending.job, approved: true } }],
    [{ ...pending, observed: { runnerMs: -1, credits: null, preempted: null } }],
  ]) assert.throws(() => lifecycleSchema.parse({ ...state, pendingCosts }));
});

test('task ordering follows dependencies rather than list order', () => {
  const state = approvedState();
  validateTasks(state.tasks, 5);
  assert.equal(nextTask(state)?.id, 'model');
  state.tasks[1]!.completed = true;
  assert.equal(nextTask(state)?.id, 'api');
});

test('task graphs reject cycles, duplicates, missing dependencies, and excess tasks', () => {
  assert.throws(() => validateTasks([tasks[0]!], 5), /Unknown/);
  assert.throws(() => validateTasks([tasks[1]!, tasks[1]!], 5), /Duplicate/);
  assert.throws(() => validateTasks(tasks, 1), /count/);
  assert.throws(() => validateTasks([tasks[0]!, { ...tasks[1]!, dependsOn: ['api'] }], 5), /Cyclic/);
});

test('coding cannot start without approval or in the wrong phase', () => {
  const state = approvedState();
  assert.throws(() => startJob(state, 'code', at), /phase/);
  state.phase = 'coding';
  state.approval = undefined;
  assert.throws(() => startJob(state, 'code', at), /approved plan/);
});

test('worker results must match the exact job, run, plan, and input commit', () => {
  const state = approvedState();
  state.phase = 'coding';
  const job = startJob(state, 'code', at);
  job.runId = 10;
  assert.equal(assertCurrentResult(state, job.id, baseSha, 10), job);
  assert.throws(() => assertCurrentResult(state, job.id, baseSha, 11), /Stale/);
  recordChange(state, finalSha);
  assert.throws(() => assertCurrentResult(state, job.id, baseSha, 10), /Stale/);
});

test('paused lifecycles reject in-flight output', () => {
  const state = approvedState();
  state.phase = 'coding';
  const job = startJob(state, 'code', at);
  job.runId = 10;
  state.phase = 'paused';
  assert.throws(() => assertCurrentResult(state, job.id, baseSha, 10), /not running/);
});

test('new code invalidates all prior gate evidence', () => {
  const state = approvedState();
  state.evidence = [{ stage: 'security', sha: baseSha, jobId: '123-1', runId: 1, summary: 'Pass' }];
  recordChange(state, finalSha);
  assert.deepEqual(state.evidence, []);
});

test('repair attempts stop at the configured budget', () => {
  const state = approvedState();
  requestRepair(state, 'Fix the regression', 1);
  assert.equal(state.phase, 'coding');
  requestRepair(state, 'Still failing', 1);
  assert.equal(state.phase, 'blocked');
});

test('publication requires every task and all gate evidence on the final commit', () => {
  const state = approvedState();
  state.phase = 'publishing';
  state.headSha = finalSha;
  state.tasks.forEach(task => { task.completed = true; });
  assert.throws(() => assertPublishable(state), /scan/);
  state.evidence = ['scan', 'security', 'test', 'validate', 'document', 'review'].map(stage => ({
    stage: stage as 'scan' | 'security' | 'test' | 'validate' | 'document' | 'review', sha: finalSha,
    jobId: `123-${stage}`, runId: 1, summary: 'Pass',
  }));
  assert.doesNotThrow(() => assertPublishable(state));
  state.evidence[0]!.sha = 'old';
  assert.throws(() => assertPublishable(state), /scan/);
});