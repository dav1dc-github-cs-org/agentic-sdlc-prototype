import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { Controller, RetryablePlatformError, type Comment, type Platform, type RecordState, type Run } from '../src/controller.ts';
import { costSchema, lifecycleSchema, migrateLifecycle, policySchema, type Change, type Cost, type FeedbackThread, type Intake,
  type Policy, type Report, type Verdict } from '../src/contracts.ts';
import type { CopilotThread, FeaturePull } from '../src/feedback.ts';
import { adoptControlRevision, createLifecycle, currentBaselineCoverage, type Job, type Lifecycle, type Task } from '../src/lifecycle.ts';
import { fileDigest } from '../src/dependencies.ts';

const policy = { ...policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8'))), preflight: false };
const baseSha = 'a'.repeat(40);

class FakePlatform implements Platform {
  raw?: string;
  version?: string;
  saveFailure?: unknown;
  input = { number: 123, title: 'Feature', body: 'Implement a feature', author: 'requester', open: true, labeled: true };
  messages: Comment[] = [];
  outputs = new Map<string, string>();
  dispatched: Job[] = [];
  dispatchFailure?: unknown;
  runs = new Map<string, Run>();
  reports = new Map<number, Report>();
  reportFailure?: unknown;
  cancelled: number[] = [];
  cancelFailure?: unknown;
  changed = 0;
  published = 0;
  closedTasks = 0;
  retired: number[] = [];
  baselineSha = baseSha;
  immutableTests: string[] = [];
  trustedChange = false;
  disposition: 'open' | 'closed' | 'merged' = 'open';
  head?: string;
  draft = false;
  owned = true;
  reviewPending = false;
  review: 'complete' | 'waiting' | 'pending' | 'unavailable' = 'complete';
  reviewFailure?: unknown;
  reviewRequests = 0;
  polls = 0;
  threads: CopilotThread[] = [];
  feedbackEvents: string[] = [];
  responses = new Map<string, string>();
  resolutions = new Set<string>();
  deletedThreads = new Set<string>();
  losePush = false;
  loseReply = false;
  // GitHub.comment() also reads the issue comments, so each call here is at least one comment read.
  calls = { issue: 0, comments: 0, comment: 0, pullRequest: 0, canWrite: 0 };
  commentFailure?: unknown;
  async issue() { this.calls.issue += 1; return this.input; }
  async comments() { this.calls.comments += 1; return this.messages; }
  async canWrite(actor: string) { this.calls.canWrite += 1; return actor === 'maintainer'; }
  async baseline() { return { branch: 'main', sha: this.baselineSha }; }
  async baselineTests() { return this.immutableTests; }
  async integration() { return 'e'.repeat(64); }
  integrations = 0;
  maintenancePublished = 0;
  async publishMaintenance() { this.maintenancePublished += 1; return 127; }
  async applyIntegration(_state: Lifecycle, _job: Job, expectedHash: string) {
    assert.equal(expectedHash, 'e'.repeat(64));
    this.integrations += 1;
    return 'f'.repeat(40);
  }
  async trustedPathsChanged(from: string, to: string) { return from !== to && this.trustedChange; }
  // Mirrors GitHub.save/GitHub.load exactly: raw JSON on write, schema-validated on read.
  async load() {
    if (this.raw === undefined) return undefined;
    const stored = JSON.parse(this.raw);
    const state = migrateLifecycle(stored);
    return { state, version: this.version, needsMigration: stored.schemaVersion !== state.schemaVersion };
  }
  async save(record: RecordState) {
    lifecycleSchema.parse(record.state);
    if (this.saveFailure) throw this.saveFailure;
    assert.equal(record.version, this.version, 'State write conflict');
    this.raw = JSON.stringify(record.state);
    this.version = `${Number(this.version ?? 0) + 1}`;
    record.version = this.version;
    delete record.needsMigration;
  }
  get stored(): { state: Lifecycle } | undefined {
    return this.raw === undefined ? undefined : { state: lifecycleSchema.parse(JSON.parse(this.raw)) };
  }
  patch(change: (state: Lifecycle) => void): void {
    const state = lifecycleSchema.parse(JSON.parse(this.raw!));
    change(state);
    this.raw = JSON.stringify(state);
  }
  async comment(_number: number, key: string, body: string) {
    this.calls.comment += 1;
    if (this.commentFailure) throw this.commentFailure;
    this.outputs.set(key, body);
  }
  async task(_state: Lifecycle, task: Task) { return task.id === 'first' ? 124 : 125; }
  linked = 0;
  async linkTasks() { this.linked += 1; }
  async dispatch(job: Job) {
    this.dispatched.push(structuredClone(job));
    if (this.dispatchFailure) throw this.dispatchFailure;
  }
  async findRun(job: Job) { return this.runs.get(job.id); }
  async cancelRun(runId: number) {
    this.cancelled.push(runId);
    if (this.cancelFailure) throw this.cancelFailure;
  }
  async report(run: Run) {
    if (this.reportFailure) throw this.reportFailure;
    return this.reports.get(run.id)!;
  }
  costs: (Cost & { runnerMs: number })[] = [];
  charged: number[] = [];
  costFailure?: unknown;
  async cost(run: Run) {
    this.charged.push(run.id);
    if (this.costFailure) throw this.costFailure;
    return this.costs.shift() ?? { runnerMs: 60_000, credits: 10, preempted: false };
  }
  async applyChanges(state: Lifecycle, _job: Job, _changes: Change[], beforePush?: (sha: string) => Promise<void>) {
    if (state.prFeedback?.pendingPush?.sha && this.head === state.prFeedback.pendingPush.sha) return this.head;
    this.changed += 1;
    const sha = this.changed.toString(16).padStart(40, '0');
    if (state.prFeedback) {
      assert.ok(this.draft);
      await beforePush!(sha);
      this.head = sha;
      this.feedbackEvents.push('push');
      if (this.losePush) throw new Error('Lost feedback push acknowledgement');
    }
    return sha;
  }
  async publish(state: Lifecycle) {
    this.published += 1;
    if (state.prFeedback) {
      assert.ok(this.draft);
      assert.equal(state.prNumber, 126);
      this.feedbackEvents.push('publish');
    }
    return 126;
  }
  async pullRequest() { this.calls.pullRequest += 1; return this.disposition; }
  async feedbackPull(state: Lifecycle) {
    return { disposition: await this.pullRequest(), headSha: this.head ?? state.headSha,
      id: 'PR_126', draft: this.draft, reviewPending: this.reviewPending, owned: this.owned };
  }
  async copilotReview(_state: Lifecycle, request: boolean) {
    this.polls += 1;
    if (this.reviewFailure) throw this.reviewFailure;
    if (this.review === 'complete') return this.review;
    if (!request || this.review === 'waiting') return 'waiting' as const;
    this.reviewRequests += 1;
    return this.review;
  }
  async *copilotThreads() { yield* this.threads; }
  async setDraft(pull: FeaturePull, draft: boolean) {
    assert.equal(pull.draft, this.draft);
    assert.notEqual(this.draft, draft);
    this.draft = draft;
    this.feedbackEvents.push(draft ? 'draft' : 'ready');
  }
  async retryReopen(_pull: FeaturePull, thread: FeedbackThread) {
    if (this.resolutions.delete(thread.id)) this.feedbackEvents.push(`reopen:${thread.id}`);
  }
  async respondToThread(state: Lifecycle, thread: FeedbackThread, body: string, resolve: boolean, _beforeReopen: () => Promise<void>) {
    assert.ok(!this.draft);
    if (this.deletedThreads.has(thread.id)) return { replied: false, resolved: false, skipped: true };
    const key = `${state.prFeedback!.round}:${thread.id}`;
    if (!this.responses.has(key)) {
      this.feedbackEvents.push(`reply:${thread.id}`);
      this.responses.set(key, body);
    }
    if (this.loseReply) throw new Error('Lost feedback reply acknowledgement');
    if (resolve) {
      this.feedbackEvents.push(`resolve:${thread.id}`);
      this.resolutions.add(thread.id);
    }
    return { replied: true, resolved: resolve };
  }
  async closeTasks() { this.closedTasks += 1; }
  async retireTasks(numbers: number[]) { this.retired.push(...numbers); }
  reply(body: string, actor = 'requester') {
    this.messages.push({ id: this.messages.length + 1, body, actor, human: true, createdAt: '2026-09-08T12:00:00Z' });
  }
  finish(extra: Partial<Report> = {}, conclusion = 'success') {
    const job = this.stored!.state.job!;
    const id = this.reports.size + 1;
    this.runs.set(job.id, { id, status: 'completed', conclusion, url: `https://github.com/owner/repo/actions/runs/${id}` });
    this.reports.set(id, { jobId: job.id, inputSha: job.inputSha, outcome: 'pass', summary: 'Checked successfully', changes: [], ...extra });
  }
}

function controllerProcessFixture(states: Record<string, unknown>, interruptWrite = false) {
  const directory = mkdtempSync(join(tmpdir(), 'sdlc-controller-migration-'));
  const store = join(directory, 'store.json');
  const preload = join(directory, 'mock-github.mjs');
  // The entry point reads configuration from its working directory; an empty registry keeps a deployment's targets out.
  mkdirSync(join(directory, '.github/sdlc'), { recursive: true });
  copyFileSync('.github/sdlc/policy.json', join(directory, '.github/sdlc/policy.json'));
  writeFileSync(join(directory, '.github/sdlc/targets.json'), JSON.stringify({ schemaVersion: 1, targets: [] }));
  writeFileSync(store, JSON.stringify({ states, comments: {}, requests: [], writes: [], interruptWrite }));
  writeFileSync(preload, String.raw`
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const filename = process.env.MOCK_STORE;
const sha = state => createHash('sha1').update(JSON.stringify(state)).digest('hex');
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const method = input instanceof Request ? input.method : init?.method || 'GET';
  const path = decodeURIComponent(url.pathname);
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  const store = JSON.parse(readFileSync(filename, 'utf8'));
  store.requests.push(method + ' ' + path);
  const respond = (data, status = 200) => {
    writeFileSync(filename, JSON.stringify(store));
    const response = new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: url.href });
    return response;
  };
  if (url.origin !== 'https://api.github.com') return respond({ message: 'Unexpected origin' }, 500);
  if (method === 'GET' && path === '/repos/owner/repo') return respond({ default_branch: 'main' });
  if (method === 'GET' && /^\/repos\/owner\/repo\/git\/ref\/heads\/(main|sdlc-state)$/.test(path)) {
    return respond({ object: { sha: 'a'.repeat(40) } });
  }
  if (method === 'GET' && path === '/repos/owner/repo/contents/issues') {
    return respond(Object.keys(store.states).map(number => ({ name: number + '.json', type: 'file' })));
  }
  if (method === 'GET' && path === '/repos/owner/repo/issues') return respond([]);
  const record = /^\/repos\/owner\/repo\/contents\/issues\/(\d+)\.json$/.exec(path);
  if (record) {
    const number = record[1];
    const state = store.states[number];
    if (method === 'GET') {
      const content = JSON.stringify(state);
      return respond({ type: 'file', sha: sha(state), size: Buffer.byteLength(content),
        content: Buffer.from(content).toString('base64') });
    }
    if (method === 'PUT' && body.branch === 'sdlc-state') {
      if (body.sha !== sha(state)) return respond({ message: 'State write conflict' }, 409);
      store.states[number] = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
      store.writes.push(method + ' ' + path);
      if (store.interruptWrite) {
        store.interruptWrite = false;
        writeFileSync(filename, JSON.stringify(store));
        throw new Error('Lost migration acknowledgement');
      }
      return respond({ content: { sha: sha(store.states[number]) } });
    }
  }
  const issue = /^\/repos\/owner\/repo\/issues\/(\d+)$/.exec(path);
  if (method === 'GET' && issue) {
    return respond({ number: Number(issue[1]), title: 'Feature', body: '',
      user: { login: 'requester' }, state: 'closed', labels: [] });
  }
  const comments = /^\/repos\/owner\/repo\/issues\/(\d+)\/comments$/.exec(path);
  if (comments) {
    const number = comments[1];
    if (method === 'GET') return respond(store.comments[number] || []);
    if (method === 'POST') {
      const comment = { id: Number(number), body: body.body, user: { login: 'sdlc[bot]', type: 'Bot' },
        created_at: '2026-09-11T12:00:00Z', updated_at: '2026-09-11T12:00:00Z' };
      (store.comments[number] ||= []).push(comment);
      store.writes.push(method + ' ' + path);
      return respond(comment);
    }
  }
  return respond({ message: 'Unexpected request: ' + method + ' ' + path }, 500);
};
`);
  const eventPath = join(directory, 'event.json');
  return {
    execute: (overrides: Record<string, string> = {}, event?: unknown) => {
      if (event !== undefined) writeFileSync(eventPath, JSON.stringify(event));
      return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, resolve('src/main.ts')], {
          cwd: directory, encoding: 'utf8', env: {
            GH_TOKEN: 'unused-fixture-token', GITHUB_REPOSITORY: 'owner/repo', SDLC_BOT_LOGIN: 'sdlc[bot]',
            GITHUB_SHA: baseSha, MOCK_STORE: store,
            ...(event === undefined ? {} : { GITHUB_EVENT_PATH: eventPath }),
            ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
            ...overrides,
          },
        });
    },
    read: () => JSON.parse(readFileSync(store, 'utf8')),
    dispose: () => rmSync(directory, { recursive: true, force: true }),
  };
}

function intake(platform: FakePlatform, actor = 'maintainer'): Intake {
  return { issueNumber: platform.input.number, actor, requester: platform.input.author,
    title: platform.input.title, body: platform.input.body };
}

async function planned() {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  platform.finish({ plan: 'Implement the feature with regression coverage.' });
  await controller.tick(123);
  return { platform, controller };
}

async function coding() {
  const context = await planned();
  context.platform.reply('/sdlc approve v1');
  await context.controller.tick(123);
  context.platform.finish({ tasks: [
    { id: 'second', title: 'Second task', description: 'Depends on first', acceptance: ['Works'], dependsOn: ['first'] },
    { id: 'first', title: 'First task', description: 'Independent', acceptance: ['Works'], dependsOn: [] },
  ] });
  await context.controller.tick(123);
  return context;
}

async function codingWithDecisionGrant() {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  platform.finish({ plan: 'Implement the feature using a compatible adapter.',
    planPolicy: { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [],
      decisionGrants: [{ id: 'DEC-001', question: 'Which compatible adapter should be used?',
        options: [{ id: 'adapter-a', description: 'Use the existing adapter' },
          { id: 'adapter-b', description: 'Use the fallback adapter' }],
        selectionCriteria: ['Prefer the adapter already used by adjacent code'] }] } });
  await controller.tick(123);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  platform.finish({ tasks: [{ id: 'feature', title: 'Feature', description: 'Implement the feature',
    acceptance: ['The adapter works'], dependsOn: [] }] });
  await controller.tick(123);
  return { platform, controller };
}

test('controller routes verified recovery and rejects unchanged retries without granting new authority', async () => {
  const { platform, controller } = await coding();
  const blocker = { category: 'baseline_defect' as const, scope: 'task' as const, paths: ['test/feature/new.test.ts'],
    constraint: 'A new feature test was mistaken for an immutable baseline', diagnostics: [], remedies: ['Repair the new test'] };
  platform.finish({ outcome: 'blocked', blocker });
  await controller.tick(123);
  assert.equal(platform.stored!.state.recoveries![0]!.action, 'repair');
  assert.equal(platform.stored!.state.phase, 'coding');
  assert.equal(platform.changed, 0);
  platform.finish({ outcome: 'blocked', blocker });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  const dispatched = platform.dispatched.length;
  platform.reply('/sdlc retry', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.dispatched.length, dispatched);
  assert.match(platform.outputs.get('comment:2')!, /retry cannot change its authority/);
  assert.equal(platform.stored!.state.recoveries![0]!.attempts, 1);
  assert.equal(platform.stored!.state.recoveries![0]!.status, 'exhausted');
  assert.match(platform.outputs.get('status')!, /^Controls: `\/sdlc amend <feedback>`, `\/sdlc revise <feedback>`, `\/sdlc cancel`\.$/m);
});

test('status controls list only the commands that the current state accepts', async () => {
  const controls = (platform: FakePlatform) => /^Controls: .*$/m.exec(platform.outputs.get('status')!)?.[0];
  const { platform, controller } = await planned();
  assert.equal(controls(platform), 'Controls: `/sdlc approve v1`, `/sdlc pause`, `/sdlc revise <feedback>`, `/sdlc cancel`.');
  platform.reply('/sdlc pause');
  await controller.tick(123);
  assert.equal(controls(platform), 'Controls: `/sdlc resume` (maintainer), `/sdlc revise <feedback>`, `/sdlc cancel`.');
  platform.reply('/sdlc pause');
  await controller.tick(123);
  assert.equal(platform.outputs.get(`comment:${platform.messages.at(-1)!.id}`),
    'Command rejected: Lifecycle is already paused. Controls: `/sdlc resume` (maintainer), `/sdlc revise <feedback>`, `/sdlc cancel`.');
  assert.equal(platform.stored!.state.resumePhase, 'awaiting_approval');
  const approved = await coding();
  approved.platform.patch(state => { state.phase = 'blocked'; state.resumePhase = 'coding'; });
  await approved.controller.tick(123);
  assert.equal(controls(approved.platform),
    'Controls: `/sdlc retry` (maintainer), `/sdlc amend <feedback>`, `/sdlc revise <feedback>`, `/sdlc cancel`.');
});

test('malformed commands get one recorded reply for authorized actors and none for other actors', async () => {
  const { platform, controller } = await planned();
  const plan = platform.stored!.state.plan;
  platform.reply('/sdlc revise');
  platform.reply('/sdlc approve 1', 'maintainer');
  platform.reply('/sdlc revise', 'stranger');
  platform.reply('/sdlc unknown', 'stranger');
  const lookups = platform.calls.canWrite;
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  assert.deepEqual(platform.stored!.state.plan, plan);
  assert.deepEqual(platform.stored!.state.processedEvents, ['comment:1', 'comment:2']);
  assert.match(platform.outputs.get('comment:1')!,
    /^Command rejected: `\/sdlc revise` needs feedback text\. .* Edited comments are not read, so post the corrected command in a new comment\.$/);
  assert.match(platform.outputs.get('comment:2')!, /^Command rejected: `\/sdlc approve` needs a plan version/);
  assert.equal(platform.outputs.has('comment:3'), false);
  assert.equal(platform.outputs.has('comment:4'), false);
  // The requester, the maintainer, and one lookup shared by both comments of the other actor.
  assert.equal(platform.calls.canWrite, lookups + 3);
  platform.outputs.delete('comment:1');
  platform.outputs.delete('comment:2');
  const version = platform.version;
  await controller.tick(123);
  assert.equal(platform.outputs.has('comment:1'), false);
  assert.equal(platform.outputs.has('comment:2'), false);
  assert.equal(platform.version, version);
  platform.reply('/sdlc revise Keep the existing API.');
  await controller.tick(123);
  assert.equal(platform.stored!.state.feedback, 'Keep the existing API.');
  assert.equal(platform.stored!.state.phase, 'researching');
});

test('a malformed command on an open feature PR gets the PR review rejection', async () => {
  const { platform, controller } = await planned();
  platform.patch(state => { state.phase = 'pr_open'; state.prNumber = 126; });
  platform.reply('/sdlc revise');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:1')!, /^Command rejected: The feature pull request #126 is open/);
});

test('controller accepts an exact approved decision, persists it, and resumes with old evidence invalidated', async () => {
  const { platform, controller } = await codingWithDecisionGrant();
  const job = platform.stored!.state.job!;
  assert.equal(job.stage, 'code');
  platform.patch(state => {
    state.evidence = [{ stage: 'scan', sha: state.headSha, jobId: 'older-job', runId: 99, summary: 'Previously passed' }];
  });
  platform.finish({ outcome: 'blocked', summary: 'Adapter selection is ambiguous',
    blocker: { category: 'decision_required', scope: 'task', paths: [], constraint: 'Choose an adapter',
      diagnostics: [], remedies: ['Select a compatible option'] },
    decision: { grantId: 'DEC-001', optionId: 'adapter-a', rationale: 'Adjacent code already uses this API',
      evidence: ['src/client.ts imports the same adapter'] } });
  await controller.tick(123);

  const state = platform.stored!.state;
  assert.equal(state.phase, 'coding');
  assert.equal(state.job!.stage, 'code');
  assert.equal(state.decisionHistory!.length, 1);
  assert.equal(state.decisionHistory![0]!.grantId, 'DEC-001');
  assert.equal(state.decisionHistory![0]!.optionId, 'adapter-a');
  assert.equal(state.decisionHistory![0]!.job.id, job.id);
  assert.equal(state.evidence.length, 0);
  assert.equal(platform.dispatched.at(-1)!.stage, 'code');
  assert.match(platform.outputs.get(`decision:${job.id}`)!, /Bound to plan/);
});

test('a review-stage decision reruns invalidated gates before publishing', async () => {
  const { platform, controller } = await codingWithDecisionGrant();
  platform.finish({ changes: [{ path: 'feature.txt', content: 'Implement the approved choice' }] });
  await controller.tick(123);
  for (const stage of ['scan', 'security', 'test', 'validate', 'document']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.job!.stage, 'review');

  platform.finish({ outcome: 'blocked', summary: 'Review needs the approved adapter choice',
    blocker: { category: 'decision_required', scope: 'task', paths: [], constraint: 'Select the approved adapter',
      diagnostics: [], remedies: ['Apply the granted adapter choice'] },
    decision: { grantId: 'DEC-001', optionId: 'adapter-a', rationale: 'Adjacent code uses the same adapter',
      evidence: ['src/client.ts imports the adapter'] } });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'review');

  platform.finish();
  await controller.tick(123);
  assert.equal(platform.dispatched.at(-1)?.stage, 'scan');
  assert.equal(platform.stored!.state.evidence.some(item => item.stage === 'review'), false);
  const rerun: string[] = [];
  for (const stage of ['scan', 'security', 'test', 'validate', 'document', 'review']) {
    assert.equal(platform.dispatched.at(-1)?.stage, stage);
    rerun.push(stage);
    platform.finish();
    await controller.tick(123);
    if (stage !== 'review') assert.equal(platform.published, 0);
  }
  assert.deepEqual(rerun, ['scan', 'security', 'test', 'validate', 'document', 'review']);
  assert.equal(platform.published, 1);
});

test('controller rejects a decision option that the approved grant did not authorize', async () => {
  const { platform, controller } = await codingWithDecisionGrant();
  const job = platform.stored!.state.job!;
  platform.finish({ outcome: 'blocked', summary: 'No approved option applies',
    blocker: { category: 'decision_required', scope: 'task', paths: [], constraint: 'Choose an adapter',
      diagnostics: [], remedies: ['Amend the approved plan'] },
    decision: { grantId: 'DEC-001', optionId: 'adapter-c', rationale: 'A third adapter appears useful',
      evidence: ['A new package was found'] } });
  await controller.tick(123);
  const state = platform.stored!.state;
  assert.equal(state.decisionHistory, undefined);
  assert.equal(state.phase, 'amending');
  assert.equal(state.job!.purpose, 'amendment');
  assert.ok(platform.outputs.get(`recovery:${state.recoveries![0]!.id}`));
  assert.equal(state.recoveries![0]!.blocker.category, 'decision_required');
  assert.equal(job.stage, 'code');
});

test('structured transient recovery waits with bounded backoff before dispatching again', async () => {
  const { platform } = await coding();
  let now = new Date('2026-09-17T12:00:00Z');
  const controller = new Controller(platform, policy, () => now);
  platform.finish({ outcome: 'blocked', blocker: { category: 'transient', scope: 'task', paths: [],
    constraint: 'Temporary service interruption', diagnostics: [{ tool: 'platform', message: 'Connection reset' }],
    remedies: ['Retry after backoff'] } });
  const dispatched = platform.dispatched.length;
  await controller.tick(123);
  assert.equal(platform.dispatched.length, dispatched);
  now = new Date('2026-09-17T12:00:30Z');
  await controller.tick(123);
  assert.equal(platform.dispatched.length, dispatched + 1);
  assert.equal(platform.stored!.state.retryAt, undefined);
});

test('approved amendments preserve source, require fresh authority, and integrate before revalidation', async () => {
  const { platform, controller } = await coding();
  platform.finish({ changes: [{ path: 'src/feature/new.ts', content: 'implemented' }] });
  await controller.tick(123);
  const preserved = platform.stored!.state.headSha;
  const originalBranch = platform.stored!.state.branch;
  platform.baselineSha = 'b'.repeat(40);
  platform.trustedChange = true;
  platform.reply('/sdlc amend Repair the baseline and retain the implemented feature.', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.headSha, preserved);
  assert.equal(platform.stored!.state.branch, originalBranch);
  assert.equal(platform.stored!.state.job!.purpose, 'amendment');
  platform.finish({ plan: 'Same feature with an approved baseline repair.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
  platform.reply('/sdlc approve-amendment v2');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
  platform.reply('/sdlc approve-amendment v2', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'integrate');
  assert.equal(platform.stored!.state.headSha, preserved);
  platform.finish({ integrationHash: 'e'.repeat(64) });
  await controller.tick(123);
  assert.equal(platform.integrations, 1);
  assert.equal(platform.stored!.state.baseSha, platform.baselineSha);
  assert.equal(platform.stored!.state.headSha, 'f'.repeat(40));
  assert.equal(platform.stored!.state.branch, 'agentic/epic-123-v2');
  assert.equal(platform.stored!.state.job!.stage, 'decompose');
  assert.deepEqual(platform.stored!.state.evidence, []);
  await controller.tick(123);
  assert.equal(platform.integrations, 1);
});

test('the status shows which completed tasks an integrated amendment kept and why it kept no other one', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  const permissions = { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [] };
  const requirements = [{ id: 'REQ-001', text: 'The first part works' }, { id: 'REQ-002', text: 'The second part works' }];
  platform.finish({ plan: 'Implement both parts.', planPolicy: { ...permissions, requirements } });
  await controller.tick(123);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  const first = { id: 'first', title: 'First part', description: 'Independent', acceptance: ['Works'], dependsOn: [],
    requirementIds: ['REQ-001'] };
  const second = { id: 'second', title: 'Second part', description: 'Also independent', acceptance: ['Works'], dependsOn: [],
    requirementIds: ['REQ-002'] };
  platform.finish({ tasks: [first, second] });
  await controller.tick(123);
  for (const path of ['src/feature/first.ts', 'src/feature/second.ts']) {
    platform.finish({ changes: [{ path, content: 'implemented' }] });
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.phase, 'scanning');
  platform.reply('/sdlc amend Add a third part.');
  await controller.tick(123);
  platform.finish({ plan: 'Implement three parts.', planPolicy: { ...permissions,
    requirements: [...requirements, { id: 'REQ-003', text: 'The third part works' }] } });
  await controller.tick(123);
  platform.reply('/sdlc approve-amendment v2');
  await controller.tick(123);
  platform.finish({ integrationHash: 'e'.repeat(64) });
  await controller.tick(123);
  platform.finish({ tasks: [first, { ...second, title: 'Second part, reworded' }, { id: 'third', title: 'Third part',
    description: 'New work', acceptance: ['Works'], dependsOn: [], requirementIds: ['REQ-003'] }] });
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.tasks.map(task => [task.id, task.completed]),
    [['first', true], ['second', false], ['third', false]]);
  assert.match(platform.outputs.get('status')!,
    /Tasks: 1\/3\.[^\n]*\n\nAmendment v2 kept 1 of 2 completed tasks: `first`\. Not kept: `second` \(different title\)\.\n\n/);

  // The record describes only the plan version that it was made for, and a full revision removes it.
  platform.patch(state => { state.retention!.version = 1; });
  await controller.tick(123);
  assert.doesNotMatch(platform.outputs.get('status')!, /completed tasks/);
  platform.patch(state => { state.retention!.version = 2; });
  platform.reply('/sdlc revise Start again with one part.');
  await controller.tick(123);
  assert.equal(platform.stored!.state.retention, undefined);
  assert.doesNotMatch(platform.outputs.get('status')!, /completed tasks/);
});

test('amendment proposals show the requirement diff and retention preview, and research keeps revision feedback', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  const permissions = { allowTaskSplits: false, vendorSecurityPatches: [], dependencies: [] };
  const requirements = [{ id: 'REQ-001', text: 'The CLI prints a summary' }, { id: 'REQ-002', text: 'The CLI accepts a --quiet flag' },
    { id: 'REQ-003', text: 'The CLI writes a log file' }];
  platform.finish({ plan: 'Implement the CLI.', planPolicy: { ...permissions,
    requirements: [requirements[0]!, { id: 'REQ-002', text: 'The CLI is silent' }, requirements[2]!] } });
  await controller.tick(123);
  platform.reply('/sdlc revise Use an explicit --quiet flag instead of silent output.');
  await controller.tick(123);
  const revision = { version: 2, feedback: 'Use an explicit --quiet flag instead of silent output.', actor: 'requester', commentId: 1,
    at: '2026-09-08T12:00:00Z' };
  assert.deepEqual(platform.stored!.state.revisions, [revision]);
  assert.equal(platform.stored!.state.branch, 'agentic/epic-123-v2');
  platform.finish({ plan: 'Implement the CLI with a quiet flag.', planPolicy: { ...permissions, requirements } });
  await controller.tick(123);
  platform.reply('/sdlc approve v2');
  await controller.tick(123);
  platform.finish({ tasks: [
    { id: 'first', title: 'Summary', description: 'Print the summary', acceptance: ['Works'], dependsOn: [], requirementIds: ['REQ-001'] },
    { id: 'second', title: 'Flag and log', description: 'Add the flag and the log', acceptance: ['Works'], dependsOn: [],
      requirementIds: ['REQ-002', 'REQ-003'] }] });
  await controller.tick(123);
  platform.finish({ changes: [{ path: 'src/feature/summary.ts', content: 'implemented' }] });
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.tasks.map(task => task.completed), [true, false]);

  platform.reply('/sdlc amend Print the summary as JSON, drop the log file, and add a --verbose flag.');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'amendment');
  assert.deepEqual(platform.stored!.state.revisions, [revision]);
  platform.finish({ plan: 'Implement the CLI with JSON output.', planPolicy: { ...permissions, allowTaskSplits: true, requirements: [
    { id: 'REQ-001', text: 'The CLI prints a JSON summary' }, requirements[1]!, { id: 'REQ-004', text: 'The CLI accepts a --verbose flag' }] } });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
  const proposal = platform.outputs.get('amendment:3')!;
  assert.ok(proposal.includes('\n```\n\n### Changes from approved plan v2\n\n' +
    'Requirement changes: added REQ-004; removed REQ-003; changed REQ-001.\n\n```diff\n' +
    '-REQ-001: "The CLI prints a summary"\n+REQ-001: "The CLI prints a JSON summary"\n-REQ-003: "The CLI writes a log file"\n' +
    '+REQ-004: "The CLI accepts a --verbose flag"\n```\n\n' +
    'Changed plan policy fields: `allowTaskSplits` (false to true). The permissions above show the proposed values.\n\n' +
    'If decomposition copies each completed task unchanged, the controller keeps 0 of 1 completed tasks. ' +
    'Not kept: `first` (requirements changed: REQ-001). Decomposition after integration decides, and the issue status then shows ' +
    'the result.\n\nRetained source: '), proposal);

  // A proposal that keeps the approved plan says so, and keeps the completed task with its work.
  platform.reply('/sdlc reject-amendment v3');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  platform.reply('/sdlc amend Keep the approved plan on the new baseline.');
  await controller.tick(123);
  platform.finish({ plan: 'Implement the CLI with a quiet flag.', planPolicy: { ...permissions, requirements } });
  await controller.tick(123);
  assert.match(platform.outputs.get('amendment:4')!, /### Changes from approved plan v2\n\nNo requirement changes\.\n\n/);
  assert.match(platform.outputs.get('amendment:4')!, /\n\nNo other plan policy changes\.\n\nIf decomposition copies each completed task unchanged, the controller keeps 1 of 1 completed tasks: `first`\. Decomposition/);
  assert.deepEqual(platform.stored!.state.revisions, [revision]);
});

test('amendment approvals reject a moved baseline and explicit rejection preserves the implementation', async () => {
  const { platform, controller } = await coding();
  platform.reply('/sdlc amend Retain the feature with a narrower dependency policy.');
  await controller.tick(123);
  platform.finish({ plan: 'A bounded replacement policy.' });
  await controller.tick(123);
  const source = platform.stored!.state.headSha;
  platform.baselineSha = 'b'.repeat(40);
  platform.reply('/sdlc approve-amendment v2', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
  assert.equal(platform.integrations, 0);
  platform.baselineSha = baseSha;
  platform.reply('/sdlc reject-amendment v2');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.headSha, source);
  assert.equal(platform.stored!.state.amendmentHistory![0]!.decision, 'rejected');
});

test('preflight scans the baseline before inference and never supplies candidate gate evidence', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, { ...policy, preflight: true });
  await controller.tick(123, intake(platform));
  assert.equal(platform.stored!.state.job!.purpose, 'baseline_preflight');
  assert.equal(platform.stored!.state.job!.probeSha, baseSha);
  assert.equal(platform.stored!.state.approval, undefined);
  platform.finish();
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'research');
  assert.deepEqual(platform.stored!.state.evidence, []);
});

test('preflight continuation resolves its blocker and full revision rechecks the new baseline', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, { ...policy, preflight: true });
  await controller.tick(123, intake(platform));
  platform.finish({ outcome: 'changes_requested', blocker: { category: 'incomplete_work', scope: 'repository', paths: [],
    constraint: 'Scanner service unavailable', diagnostics: [{ tool: 'platform', message: 'Scanner could not run' }], remedies: ['Retry'] } }, 'failure');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'baseline_preflight');
  platform.finish();
  await controller.tick(123);
  assert.equal(platform.stored!.state.recoveries![0]!.status, 'resolved');
  assert.equal(platform.stored!.state.job!.stage, 'research');
  platform.finish({ plan: 'An initial plan' });
  await controller.tick(123);
  platform.reply('/sdlc revise Changed approach.');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'baseline_preflight');
});

test('failed coding workflows retain bound drafts without accepted results or source publication', async () => {
  const { platform, controller } = await coding();
  const failedJob = platform.stored!.state.job!;
  platform.finish({ outcome: 'blocked', summary: 'Partial draft before timeout', changes: [{ path: 'apps/draft.js', content: 'draft' }],
    blocker: { category: 'incomplete_work', scope: 'task', paths: [], constraint: 'Time limit', diagnostics: [], remedies: ['Continue'] } }, 'failure');
  await controller.tick(123);
  assert.equal(platform.changed, 0);
  assert.notEqual(platform.stored!.state.job!.id, failedJob.id);
  assert.equal(platform.stored!.state.headSha, failedJob.inputSha);
  assert.deepEqual(platform.stored!.state.recoveries![0]!.checkpoint!.changes, [{ path: 'apps/draft.js', content: 'draft' }]);
  assert.equal(platform.stored!.state.usageHistory!.find(item => item.job.id === failedJob.id)!.acceptedResult, undefined);
});

test('baseline maintenance proposals require an exact patch hash and explicit maintainer publication', async () => {
  const { platform, controller } = await coding();
  platform.immutableTests = ['test/existing.test.ts'];
  platform.finish({ outcome: 'blocked', blocker: { category: 'candidate_defect', scope: 'repository', paths: platform.immutableTests,
    constraint: 'Scanner finding in baseline', diagnostics: [{ tool: 'codeql', path: platform.immutableTests[0]!, message: 'Finding' }],
    remedies: ['Prepare a baseline repair'] } });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'maintain');
  platform.finish({ maintenanceChanges: [{ path: platform.immutableTests[0]!, content: 'fixed assertion' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.changed, 0);
  assert.equal(platform.maintenancePublished, 0);
  const recovery = platform.stored!.state.recoveries![0]!;
  platform.reply(`/sdlc propose-maintenance ${recovery.id} ${recovery.maintenance!.hash}`);
  await controller.tick(123);
  assert.equal(platform.maintenancePublished, 0);
  platform.reply(`/sdlc propose-maintenance ${recovery.id} ${'f'.repeat(64)}`, 'maintainer');
  await controller.tick(123);
  assert.equal(platform.maintenancePublished, 0);
  platform.reply(`/sdlc propose-maintenance ${recovery.id} ${recovery.maintenance!.hash}`, 'maintainer');
  await controller.tick(123);
  assert.equal(platform.maintenancePublished, 1);
  await controller.tick(123);
  assert.equal(platform.maintenancePublished, 1);
  assert.equal(platform.stored!.state.recoveries![0]!.maintenancePr, 127);
});

test('dependency preflight can request approved repair but cannot start application code before rescanning', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, { ...policy, preflight: true });
  await controller.tick(123, intake(platform));
  platform.finish();
  await controller.tick(123);
  const vendorPath = 'apps/vendor/lib.js';
  platform.finish({ plan: 'Use the pinned dependency and allow security repairs', planPolicy: {
    allowTaskSplits: false, vendorSecurityPatches: [vendorPath], dependencies: [{ id: 'library', package: 'library', license: 'MIT', variants: [{
      version: '1.0.0', files: [
        { path: vendorPath, archivePath: 'package/lib.js', role: 'runtime', sha256: fileDigest('upstream') },
        { path: 'apps/vendor/LICENSE', archivePath: 'package/LICENSE', role: 'license', sha256: fileDigest('license') },
      ],
    }] }],
  } });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'dependency_preflight');
  platform.finish({ outcome: 'changes_requested', blocker: { category: 'candidate_defect', scope: 'repository', paths: [vendorPath],
    constraint: 'CodeQL finding', diagnostics: [{ tool: 'codeql', path: vendorPath, ruleId: 'js/incomplete-sanitization', message: 'Finding' }],
    remedies: ['Repair after approval'] } }, 'failure');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  assert.equal(platform.stored!.state.job, undefined);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'dependency_repair');
  platform.finish({ changes: [{ path: vendorPath, content: 'patched' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.preflight!.kind, 'installed');
  assert.equal(platform.stored!.state.job!.stage, 'scan');
  assert.equal(platform.stored!.state.dependencyPatches![0]!.patchedSha256, fileDigest('patched'));
  platform.finish();
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'decompose');
  assert.equal(platform.stored!.state.vendorRepair, undefined);
  assert.deepEqual(platform.stored!.state.evidence, []);
});

test('stale amendment proposals can be replaced without reusing a version or losing source', async () => {
  const { platform, controller } = await coding();
  platform.reply('/sdlc amend First proposed repair.');
  await controller.tick(123);
  platform.finish({ plan: 'First proposed amendment.' });
  await controller.tick(123);
  const source = platform.stored!.state.headSha;
  platform.baselineSha = 'b'.repeat(40);
  platform.trustedChange = true;
  platform.reply('/sdlc amend Updated baseline with the same retained feature.', 'maintainer');
  await controller.tick(123);
  platform.finish({ plan: 'Replacement amendment.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.amendment!.version, 3);
  assert.equal(platform.stored!.state.amendment!.plan!.version, 3);
  assert.equal(platform.stored!.state.headSha, source);
  platform.reply('/sdlc approve-amendment v2', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
});

test('approval conflicts automatically prepare an amendment but never approve their own remedy', async () => {
  const { platform, controller } = await coding();
  const head = platform.stored!.state.headSha;
  const oldApproval = platform.stored!.state.approval;
  platform.finish({ outcome: 'blocked', blocker: { category: 'approval_conflict', scope: 'repository',
    paths: ['apps/vendor/library.js'], constraint: 'The approved dependency pin prevents the scanner fix', diagnostics: [],
    remedies: ['Ask for an exact vendor security-patch permission'] } });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'amendment');
  assert.equal(platform.stored!.state.headSha, head);
  assert.deepEqual(platform.stored!.state.approval, oldApproval);
  platform.finish({ plan: 'Proposed explicit security patch authority.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
  assert.equal(platform.integrations, 0);
  assert.deepEqual(platform.stored!.state.approval, oldApproval);
});

test('malformed recovery splits consume bounded failures instead of repeating collection forever', async () => {
  const { platform, controller } = await coding();
  for (let attempt = 0; attempt < policy.maxJobAttempts; attempt += 1) {
    platform.finish({ outcome: 'blocked', blocker: { category: 'incomplete_work', scope: 'task', paths: [],
      constraint: 'More work', diagnostics: [], remedies: ['Split'] }, split: [
      { id: 'one', description: 'First', acceptanceIndexes: [0] }, { id: 'two', description: 'Second', acceptanceIndexes: [0] },
    ] });
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.failures, policy.maxJobAttempts);
});

test('superseding a trusted-baseline amendment cannot remove its maintainer approval requirement', async () => {
  const { platform, controller } = await coding();
  platform.baselineSha = 'b'.repeat(40);
  platform.trustedChange = true;
  platform.reply('/sdlc amend Adopt the repaired trusted baseline.', 'maintainer');
  await controller.tick(123);
  platform.finish({ plan: 'Trusted-baseline amendment.' });
  await controller.tick(123);
  platform.reply('/sdlc amend Same baseline with different wording.');
  await controller.tick(123);
  assert.equal(platform.stored!.state.amendment!.version, 2);
  assert.equal(platform.stored!.state.amendment!.requiredMaintainer, true);
  platform.reply('/sdlc approve-amendment v2');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');
  platform.reply('/sdlc amend Replace the first proposal explicitly.', 'maintainer');
  await controller.tick(123);
  platform.finish({ plan: 'Replacement trusted-baseline amendment.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.amendment!.requiredMaintainer, true);
  platform.reply('/sdlc revise Start a fresh plan.', 'maintainer');
  await controller.tick(123);
  platform.finish({ plan: 'Fresh full-revision plan.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.plan!.version, 4);
  assert.equal(platform.stored!.state.branch, 'agentic/epic-123-v4');
});

test('authorized maintenance publication retries after a lost response without a second command', async () => {
  const { platform, controller } = await coding();
  platform.immutableTests = ['test/existing.test.ts'];
  platform.finish({ outcome: 'blocked', blocker: { category: 'baseline_defect', scope: 'repository', paths: platform.immutableTests,
    constraint: 'Immutable baseline', diagnostics: [], remedies: ['Propose repair'] } });
  await controller.tick(123);
  platform.finish({ maintenanceChanges: [{ path: platform.immutableTests[0]!, content: 'fixed' }] });
  await controller.tick(123);
  const recovery = platform.stored!.state.recoveries![0]!;
  platform.reply(`/sdlc propose-maintenance ${recovery.id} ${recovery.maintenance!.hash}`, 'maintainer');
  let calls = 0;
  platform.publishMaintenance = async () => {
    calls += 1;
    if (calls === 1) throw new Error('Lost publication response');
    return 127;
  };
  await assert.rejects(controller.tick(123), /Lost publication/);
  assert.equal(platform.stored!.state.recoveries![0]!.maintenanceAuthorization!.hash, recovery.maintenance!.hash);
  await controller.tick(123);
  assert.equal(platform.stored!.state.recoveries![0]!.maintenancePr, 127);
  await controller.tick(123);
  assert.equal(calls, 2);
});

test('approved execution splits run each step before marking the original task complete', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  platform.finish({ plan: 'Implement both accepted outcomes', planPolicy: {
    allowTaskSplits: true, vendorSecurityPatches: [], dependencies: [],
  } });
  await controller.tick(123);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  platform.finish({ tasks: [{ id: 'first', title: 'Feature', description: 'Implement feature',
    acceptance: ['Happy path works', 'Invalid input rejected'], dependsOn: [] }] });
  await controller.tick(123);
  platform.finish({ outcome: 'blocked', blocker: { category: 'incomplete_work', scope: 'task', paths: [],
    constraint: 'Task needs smaller execution steps', diagnostics: [], remedies: ['Split the same acceptance criteria'] }, split: [
    { id: 'happy-path', description: 'Implement happy path', acceptanceIndexes: [0] },
    { id: 'invalid-input', description: 'Implement invalid input rejection', acceptanceIndexes: [1] },
  ] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stepId, 'happy-path');
  platform.finish({ changes: [{ path: 'apps/feature.js', content: 'happy path' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.tasks[0]!.completed, false);
  assert.equal(platform.stored!.state.job!.stepId, 'invalid-input');
  platform.finish({ changes: [{ path: 'apps/feature.js', content: 'both paths' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.tasks[0]!.completed, true);
  assert.equal(platform.stored!.state.tasks.length, 1);
  assert.equal(platform.stored!.state.job!.stage, 'scan');
});

test('legacy waiting and terminal lifecycles are migrated once without restarting work', async () => {
  for (const phase of ['awaiting_approval', 'paused', 'pr_open', 'merged', 'cancelled'] as const) {
    const { platform, controller } = await planned();
    const state = platform.stored!.state;
    delete state.usageHistory;
    delete state.planVersion;
    state.phase = phase;
    if (phase === 'pr_open') state.prNumber = 126;
    platform.raw = JSON.stringify({ ...state, schemaVersion: 1, spend: undefined });
    const version = Number(platform.version);
    const dispatched = platform.dispatched.length;
    // A finished record also saves its quiescent mark once, after the final status write.
    const writes = phase === 'merged' || phase === 'cancelled' ? 2 : 1;
    await controller.tick(123);
    assert.deepEqual(platform.stored!.state, { ...state, spend: {
      runs: 0, runnerMs: 0, credits: 0, nearLimit: 0, preempted: 0, historyComplete: false,
    }, ...writes === 2 ? { quiescent: true } : {} });
    assert.match(platform.outputs.get('status')!, /Recorded cost \(earlier costs unavailable\)/);
    assert.equal(Number(platform.version), version + writes);
    await controller.tick(123);
    assert.equal(Number(platform.version), version + writes);
    assert.equal(platform.dispatched.length, dispatched);
    assert.equal(platform.published, 0);
  }
});

test('controller persists migration before PR effects and retries a failed state write', async () => {
  const { platform, controller } = await planned();
  const state = platform.stored!.state;
  delete state.usageHistory;
  delete state.planVersion;
  state.phase = 'pr_open';
  state.prNumber = 126;
  const legacy = JSON.stringify({ ...state, schemaVersion: 1, spend: undefined });
  platform.raw = legacy;
  platform.outputs.clear();
  let inspected = 0;
  platform.pullRequest = async () => { inspected += 1; return 'open'; };
  platform.saveFailure = new Error('Interrupted migration');
  await assert.rejects(controller.tick(123), /Interrupted migration/);
  assert.equal(platform.raw, legacy);
  assert.equal(inspected, 0);
  assert.equal(platform.outputs.size, 0);
  platform.saveFailure = undefined;
  await controller.tick(123);
  assert.equal(platform.stored!.state.schemaVersion, 2);
  assert.equal(inspected, 1);
  assert.equal(platform.published, 0);
});

test('migrating a legacy plan does not authorize an untrusted approval command', async () => {
  const { platform, controller } = await planned();
  const state = platform.stored!.state;
  delete state.usageHistory;
  delete state.planVersion;
  platform.raw = JSON.stringify({ ...state, schemaVersion: 1, spend: undefined });
  const dispatched = platform.dispatched.length;
  platform.reply('/sdlc approve v1', 'stranger');
  await controller.tick(123);
  assert.equal(platform.stored!.state.schemaVersion, 2);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  assert.equal(platform.stored!.state.approval, undefined);
  assert.deepEqual(platform.stored!.state.plan, state.plan);
  assert.equal(platform.dispatched.length, dispatched);
  assert.equal(platform.published, 0);
  assert.match(platform.outputs.get('comment:1')!, /only the requester or a repository maintainer/);
});

test('legacy migration cannot bypass the trusted-revision gate or accept an old job', async () => {
  const { platform, controller } = await coding();
  const state = platform.stored!.state;
  delete state.usageHistory;
  delete state.planVersion;
  const job = state.job!;
  platform.raw = JSON.stringify({ ...state, schemaVersion: 1, spend: undefined });
  platform.baselineSha = 'b'.repeat(40);
  platform.trustedChange = true;
  platform.runs.set(job.id, { id: 50, status: 'in_progress', conclusion: null, url: 'https://github.com/run/50' });
  const dispatched = platform.dispatched.length;
  await controller.tick(123);
  assert.equal(platform.stored!.state.schemaVersion, 2);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.job, undefined);
  assert.equal(platform.stored!.state.controlSha, state.controlSha);
  assert.deepEqual(platform.stored!.state.approval, state.approval);
  assert.deepEqual(platform.cancelled, [50]);
  assert.match(platform.stored!.state.error!, /trusted revision changed/);
  platform.runs.set(job.id, { id: 50, status: 'completed', conclusion: 'success', url: 'https://github.com/run/50' });
  platform.reports.set(50, { jobId: job.id, inputSha: job.inputSha, outcome: 'pass', summary: 'Late result',
    changes: [{ path: 'feature.txt', content: 'Must not be applied' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.dispatched.length, dispatched);
  assert.equal(platform.changed, 0);
  assert.equal(platform.published, 0);
  assert.equal(platform.charged.filter(runId => runId === 50).length, 1);
  assert.equal(platform.stored!.state.spend.historyComplete, false);
  assert.equal(platform.stored!.state.pendingCosts, undefined);
});

test('controller entry point isolates corrupt state and migrates closed issues idempotently', () => {
  const legacy = { ...createLifecycle(1, 'requester', 'Feature', baseSha), phase: 'cancelled', schemaVersion: 1, spend: null };
  const valid = { ...createLifecycle(2, 'requester', 'Feature', baseSha), phase: 'cancelled', schemaVersion: 1, spend: undefined };
  const current = { ...createLifecycle(3, 'requester', 'Feature', baseSha), phase: 'merged' };
  const fixture = controllerProcessFixture({ 1: legacy, 2: valid, 3: current });
  try {
    let requests = 0;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = fixture.execute();
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Issue #1:/);
      assert.match(result.stderr, /spend/);
      assert.doesNotMatch(result.stderr, /Unexpected|Issue #[23]:/);
      assert.match(result.stdout, /Reconciled issue #2/);
      assert.match(result.stdout, /Reconciled issue #3/);
      const saved = fixture.read();
      assert.deepEqual(saved.states['1'], legacy);
      assert.deepEqual(saved.states['2'], { ...migrateLifecycle(JSON.parse(JSON.stringify(valid))), quiescent: true });
      assert.deepEqual(saved.states['3'], { ...current, quiescent: true });
      assert.deepEqual(saved.writes, [
        'PUT /repos/owner/repo/contents/issues/2.json',
        'POST /repos/owner/repo/issues/2/comments', 'PUT /repos/owner/repo/contents/issues/2.json',
        'POST /repos/owner/repo/issues/3/comments', 'PUT /repos/owner/repo/contents/issues/3.json',
      ]);
      assert.match(saved.comments['2'][0].body, /earlier costs unavailable/);
      // A quiescent record costs one state read: no issue, comment, or PR request follows it.
      if (attempt === 1) {
        assert.deepEqual(saved.requests.slice(requests).filter((request: string) => /\/issues\/[23]\b/.test(request)), [
          'GET /repos/owner/repo/contents/issues/2.json', 'GET /repos/owner/repo/contents/issues/3.json',
        ]);
      }
      requests = saved.requests.length;
    }
    const selected = fixture.execute({ SDLC_ISSUE: '2' });
    assert.equal(selected.status, 0, selected.stderr);
    assert.equal(selected.stdout.trim(), 'Reconciled issue #2');
    assert.equal(fixture.read().writes.length, 5);
  } finally { fixture.dispose(); }
});

test('controller entry point recovers a committed migration after losing its acknowledgement', () => {
  const legacy = { ...createLifecycle(1, 'requester', 'Feature', baseSha), phase: 'cancelled', schemaVersion: 1, spend: undefined };
  const fixture = controllerProcessFixture({ 1: legacy }, true);
  try {
    const interrupted = fixture.execute();
    assert.equal(interrupted.status, 1);
    assert.match(interrupted.stderr, /Lost migration acknowledgement/);
    const saved = fixture.read();
    assert.deepEqual(saved.states['1'], migrateLifecycle(JSON.parse(JSON.stringify(legacy))));
    assert.deepEqual(saved.writes, ['PUT /repos/owner/repo/contents/issues/1.json']);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const recovered = fixture.execute();
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.deepEqual(fixture.read().states, { 1: { ...saved.states['1'], quiescent: true } });
      assert.deepEqual(fixture.read().writes, [
        'PUT /repos/owner/repo/contents/issues/1.json', 'POST /repos/owner/repo/issues/1/comments',
        'PUT /repos/owner/repo/contents/issues/1.json',
      ]);
    }
  } finally { fixture.dispose(); }
});

test('controller entry point rejects missing credentials and stale code before migration', () => {
  const legacy = { ...createLifecycle(1, 'requester', 'Feature', baseSha), phase: 'cancelled', schemaVersion: 1, spend: undefined };
  const fixture = controllerProcessFixture({ 1: legacy });
  try {
    const missing = fixture.execute({ GH_TOKEN: '' });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /scoped GitHub App token is required/);
    assert.deepEqual(fixture.read().requests, []);
    const stale = fixture.execute({ GITHUB_SHA: 'b'.repeat(40) });
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /Controller revision is stale/);
    assert.deepEqual(fixture.read().requests, ['GET /repos/owner/repo', 'GET /repos/owner/repo/git/ref/heads/main']);
    assert.deepEqual(fixture.read().writes, []);
    assert.deepEqual(fixture.read().states, JSON.parse(JSON.stringify({ 1: legacy })));
  } finally { fixture.dispose(); }
});

test('controller entry point selects only the issue named by each supported event', () => {
  const states = Object.fromEntries([1, 2].map(number => [number, {
    ...createLifecycle(number, 'requester', 'Feature', baseSha), phase: 'cancelled', schemaVersion: 1, spend: undefined,
  }]));
  for (const event of [
    { workflow_run: { display_title: 'SDLC 2-7' } },
    { issue: { number: 2 } },
    { action: 'labeled', label: { name: policy.label }, sender: { login: 'maintainer', type: 'User' },
      issue: { number: 2, title: 'Feature', body: '', user: { login: 'requester' } } },
  ]) {
    const fixture = controllerProcessFixture(states);
    try {
      const result = fixture.execute({}, event);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), 'Reconciled issue #2');
      assert.deepEqual(fixture.read().states['1'], JSON.parse(JSON.stringify(states['1'])));
      assert.equal(fixture.read().states['2'].schemaVersion, 2);
      assert.equal(fixture.read().states['2'].quiescent, true);
      assert.deepEqual(fixture.read().writes, [
        'PUT /repos/owner/repo/contents/issues/2.json', 'POST /repos/owner/repo/issues/2/comments',
        'PUT /repos/owner/repo/contents/issues/2.json',
      ]);
    } finally { fixture.dispose(); }
  }
});

test('controller entry point reads only the state of quiescent records and fully reconciles active ones', () => {
  const finished = (number: number, phase: 'merged' | 'cancelled') =>
    ({ ...createLifecycle(number, 'requester', 'Feature', baseSha), phase, quiescent: true });
  const active = { ...createLifecycle(3, 'requester', 'Feature', baseSha), phase: 'awaiting_approval' };
  const fixture = controllerProcessFixture({ 1: finished(1, 'merged'), 2: finished(2, 'cancelled'), 3: active });
  try {
    for (let scan = 0; scan < 3; scan += 1) {
      const result = fixture.execute();
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.stdout.trim().split('\n'), [1, 2, 3].map(number => `Reconciled issue #${number}`));
    }
    const saved = fixture.read();
    assert.deepEqual(saved.requests.filter((request: string) => /\/issues\/[12]\b/.test(request)), [
      'GET /repos/owner/repo/contents/issues/1.json', 'GET /repos/owner/repo/contents/issues/2.json',
      'GET /repos/owner/repo/contents/issues/1.json', 'GET /repos/owner/repo/contents/issues/2.json',
      'GET /repos/owner/repo/contents/issues/1.json', 'GET /repos/owner/repo/contents/issues/2.json',
    ]);
    // The closed issue cancels the active record; the next scan marks it quiescent, and the third reads only its state.
    assert.deepEqual(saved.writes, [
      'PUT /repos/owner/repo/contents/issues/3.json', 'POST /repos/owner/repo/issues/3/comments',
      'PUT /repos/owner/repo/contents/issues/3.json',
    ]);
    assert.deepEqual(saved.states['3'], { ...active, phase: 'cancelled', resumePhase: 'awaiting_approval', quiescent: true });
    assert.equal(saved.requests.filter((request: string) => request === 'GET /repos/owner/repo/issues/3').length, 2);
  } finally { fixture.dispose(); }
});

test('controller entry point ignores PR events before loading or migrating state', () => {
  const fixture = controllerProcessFixture({
    1: { ...createLifecycle(1, 'requester', 'Feature', baseSha), schemaVersion: 1, spend: undefined },
  });
  try {
    const result = fixture.execute({}, { issue: { number: 1, pull_request: {} } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.deepEqual(fixture.read().requests, ['GET /repos/owner/repo', 'GET /repos/owner/repo/git/ref/heads/main']);
    assert.deepEqual(fixture.read().writes, []);
    assert.equal(fixture.read().states['1'].schemaVersion, 1);
  } finally { fixture.dispose(); }
});

test('controller entry point never routes a target-qualified run to a control-repository issue', () => {
  const fixture = controllerProcessFixture({
    2: { ...createLifecycle(2, 'requester', 'Feature', baseSha), schemaVersion: 1, spend: undefined },
  });
  try {
    const result = fixture.execute({}, { workflow_run: { display_title: 'SDLC 42/2-7' } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.deepEqual(fixture.read().writes, []);
    assert.equal(fixture.read().states['2'].schemaVersion, 1);
  } finally { fixture.dispose(); }
});

test('controller entry point rejects invalid issue selections without touching saved records', () => {
  const fixture = controllerProcessFixture({
    1: { ...createLifecycle(1, 'requester', 'Feature', baseSha), schemaVersion: 1, spend: undefined },
  });
  try {
    for (const issue of ['0', '-1', 'not-a-number', '9007199254740992']) {
      const result = fixture.execute({ SDLC_ISSUE: issue });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Invalid issue number/);
      assert.deepEqual(fixture.read().writes, []);
      assert.equal(fixture.read().states['1'].schemaVersion, 1);
    }
  } finally { fixture.dispose(); }
});

test('label intake is authorized and duplicate events do not duplicate dispatch', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123);
  assert.equal(platform.stored, undefined);
  await controller.tick(123, intake(platform, 'stranger'));
  assert.equal(platform.stored, undefined);
  await controller.tick(123, intake(platform));
  await controller.tick(123);
  assert.equal(platform.dispatched.length, 1);
});

test('an issue edit after labeling cannot replace the authorized intake snapshot', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  const authorized = intake(platform);
  platform.input.body = 'Substituted scope';
  await controller.tick(123, authorized);
  assert.equal(platform.stored!.state.request, 'Feature\n\nImplement a feature');
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.dispatched.length, 0);
});

test('research stops for approval and only explicit authorized approval resumes', async () => {
  const { platform, controller } = await planned();
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  platform.reply('/sdlc approve v1', 'stranger');
  await controller.tick(123);
  assert.equal(platform.dispatched.length, 1);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'decompose');
  await controller.tick(123);
  assert.equal(platform.dispatched.length, 2);
});

test('revision invalidates approval and rejects approval of the old version', async () => {
  const { platform, controller } = await planned();
  platform.reply('/sdlc revise Prefer a smaller implementation');
  await controller.tick(123);
  platform.finish({ plan: 'A smaller revised plan.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.plan!.version, 2);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  assert.match(platform.outputs.get('comment:2')!, /stale/);
});

test('complete lifecycle rescans test changes and publishes exactly one final PR', async () => {
  const { platform, controller } = await coding();
  const firstJob = platform.stored!.state.job!;
  assert.equal(platform.stored!.state.job!.taskId, 'first');
  platform.finish({ changes: [{ path: 'feature.txt', content: 'First' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.taskId, 'second');
  const firstUsage = platform.stored!.state.usageHistory!.find(record => record.job.id === firstJob.id)!;
  assert.equal(firstUsage.job.inputSha, firstJob.inputSha);
  assert.equal(firstUsage.job.taskId, 'first');
  assert.deepEqual(firstUsage.acceptedResult, { outcome: 'pass', outputSha: platform.stored!.state.headSha });
  platform.finish({ changes: [{ path: 'feature.txt', content: 'Both tasks' }] });
  await controller.tick(123);
  for (const stage of ['scan', 'security']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.job!.stage, 'test');
  platform.finish({ changes: [{ path: 'test/feature.test.ts', content: 'A real regression test' }] });
  await controller.tick(123);
  for (const stage of ['scan', 'security', 'validate', 'document', 'review']) {
    assert.equal(platform.published, 0);
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.published, 1);
  assert.equal(platform.stored!.state.phase, 'pr_open');
  const history = platform.stored!.state.usageHistory!;
  assert.deepEqual(history.map(record => record.job.stage),
    ['research', 'decompose', 'code', 'code', 'scan', 'security', 'test', 'scan', 'security', 'validate', 'document', 'review']);
  assert.ok(history.every(record => record.acceptedResult?.outcome === 'pass'));
  assert.equal(history.find(record => record.job.stage === 'scan')!.persona, null);
  assert.deepEqual(history.find(record => record.job.id === firstJob.id), firstUsage);
  await controller.tick(123);
  assert.equal(platform.published, 1);
  platform.disposition = 'merged';
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'merged');
  assert.equal(platform.closedTasks, 1);
  await controller.tick(123);
  assert.equal(platform.closedTasks, 1);
});

test('replanning retires old tasks and checkpoints the new scope before starting another worker', async () => {
  const { platform, controller } = await coding();
  platform.reply('/sdlc revise Use the smaller alternative');
  await controller.tick(123);
  assert.deepEqual(platform.retired.sort(), [124, 125]);
  assert.equal(platform.stored!.state.approval, undefined);
  assert.deepEqual(platform.stored!.state.tasks, []);
  assert.equal(platform.stored!.state.branch, 'agentic/epic-123-v2');
  assert.equal(platform.stored!.state.job!.stage, 'research');
});

test('security findings return to coding with a bounded repair loop', async () => {
  const { platform, controller } = await coding();
  platform.finish(); await controller.tick(123);
  platform.finish({ changes: [{ path: 'feature.txt', content: 'Feature' }] }); await controller.tick(123);
  for (let attempt = 0; attempt <= policy.maxRepairs; attempt += 1) {
    platform.finish({ outcome: 'changes_requested', summary: 'Fix the vulnerable dependency' }, 'failure');
    await controller.tick(123);
    if (attempt < policy.maxRepairs) {
      assert.equal(platform.stored!.state.job!.stage, 'code');
      platform.finish(); await controller.tick(123);
    }
  }
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.published, 0);
});

test('a proven validate failure gets bounded coding repairs that see its file and line', async () => {
  const { platform, controller } = await coding();
  const validate = async () => {
    for (let step = 0; step < 6 && platform.stored!.state.job!.stage !== 'validate'; step += 1) {
      platform.finish();
      await controller.tick(123);
    }
    assert.equal(platform.stored!.state.job!.stage, 'validate');
  };
  platform.finish({ changes: [{ path: 'src/text/cut.ts', content: 'First' }] }); await controller.tick(123);
  platform.finish({ changes: [{ path: 'src/text/cut.ts', content: 'Both tasks' }] }); await controller.tick(123);
  await validate();
  const location = 'src/text/cut.ts:5 has branches coverage 87.5% (7 of 8); uncovered branches at lines 5';
  const blocker = { category: 'candidate_defect' as const, scope: 'repository' as const, paths: ['src/text/cut.ts'],
    constraint: 'Coverage policy', remedies: ['Add tests that run the uncovered branch'], diagnostics: [{ tool: 'tests' as const,
      ruleId: 'coverage.branches', path: 'src/text/cut.ts', line: 5, message: `branches coverage regressed. ${location}` }] };
  const summary = `Required checks failed or did not run: tests.\n\nTest diagnostics (untrusted check data):\n${location}`;
  platform.finish({ outcome: 'changes_requested', summary, blocker, inputSha: 'f'.repeat(40) }, 'failure');
  await controller.tick(123);
  assert.match(platform.stored!.state.error!, /Stale or unrecognized worker result/);
  assert.equal(platform.stored!.state.repairs, 0);
  await controller.tick(123);
  for (let repair = 1; repair <= policy.maxRepairs; repair += 1) {
    platform.finish({ outcome: 'changes_requested', summary, blocker }, 'failure');
    await controller.tick(123);
    const state = platform.stored!.state;
    assert.equal(state.job!.stage, 'code');
    assert.equal(state.repairs, repair);
    assert.ok(state.job!.feedback.includes(location));
    assert.match(platform.outputs.get(`recovery:${state.recoveries!.at(-1)!.id}`)!,
      /Category: \*\*candidate_defect\*\*\. Action: \*\*repair\*\*\. Status: \*\*active\*\*[\s\S]*src\/text\/cut\.ts:5 has branches/);
    platform.finish({ changes: [{ path: 'src/text/cut.ts', content: `Repair ${repair}` }] });
    await controller.tick(123);
    await validate();
  }
  platform.finish({ outcome: 'changes_requested', summary, blocker }, 'failure');
  await controller.tick(123);
  const state = platform.stored!.state;
  assert.equal(state.phase, 'blocked');
  assert.equal(state.repairs, policy.maxRepairs);
  assert.equal(state.recoveries!.at(-1)!.status, 'exhausted');
  assert.ok(state.error!.includes(location));
  assert.equal(platform.published, 0);
});

test('a failed audit asks for lockfile maintenance and a secret finding waits for a maintainer, never a rerun', async () => {
  const advisory = 'critical GHSA-ghv9-86vm-4v8m in cross-spawn >=7.0.0 <7.1.0 at node_modules/cross-spawn: Command injection';
  const audit = { category: 'candidate_defect' as const, scope: 'repository' as const, paths: ['package-lock.json'],
    constraint: 'The dependency audit must find no high or critical vulnerabilities', remedies: ['Update the vulnerable packages'],
    diagnostics: [{ tool: 'audit' as const, ruleId: 'GHSA-ghv9-86vm-4v8m', path: 'package-lock.json', message: advisory }] };
  const credential = 'Potential github-pat credential at src/config.ts:3';
  const secret = { category: 'capability_gap' as const, scope: 'repository' as const, paths: ['src/config.ts'],
    constraint: 'Secret scanning must find no credentials in the scanned source', remedies: ['Revoke or rotate each exposed credential'],
    diagnostics: [{ tool: 'secrets' as const, ruleId: 'github-pat', path: 'src/config.ts', line: 3, message: credential }] };
  const preflight = async () => {
    const platform = new FakePlatform();
    const controller = new Controller(platform, { ...policy, preflight: true });
    await controller.tick(123, intake(platform));
    return { platform, controller };
  };
  const scan = async () => {
    const started = await coding();
    started.platform.finish({ changes: [{ path: 'src/text/cut.ts', content: 'First' }] }); await started.controller.tick(123);
    started.platform.finish({ changes: [{ path: 'src/text/cut.ts', content: 'Both tasks' }] }); await started.controller.tick(123);
    assert.equal(started.platform.stored!.state.job!.stage, 'scan');
    return started;
  };
  // The pilot's baseline audit failure, then the same finding in a candidate scan: the lockfile is protected in both.
  for (const start of [preflight, scan]) {
    for (const [blocker, text] of [[audit, advisory], [secret, credential]] as const) {
      const { platform, controller } = await start();
      platform.finish({ outcome: 'changes_requested', blocker,
        summary: `Required checks failed or did not run: security.\n\nSecurity scan diagnostics (untrusted scanner data):\n${text}` }, 'failure');
      await controller.tick(123);
      const state = platform.stored!.state;
      const recovery = state.recoveries!.at(-1)!;
      assert.deepEqual([recovery.status, recovery.attempts, state.repairs], ['waiting_maintainer', 0, 0]);
      const comment = platform.outputs.get(`recovery:${recovery.id}`)!;
      assert.ok(comment.includes(text));
      if (blocker === audit) {
        assert.deepEqual([recovery.blocker.category, recovery.action, state.phase], ['baseline_defect', 'maintain', 'maintaining']);
        assert.equal(state.job!.stage, 'maintain');
        assert.ok(state.job!.feedback.includes('GHSA-ghv9-86vm-4v8m'));
        assert.match(comment, /Category: \*\*baseline_defect\*\*\. Action: \*\*maintain\*\*\. Status: \*\*waiting_maintainer\*\*/);
      } else {
        assert.deepEqual([recovery.blocker.category, recovery.action, state.phase], ['capability_gap', 'prerequisite', 'blocked']);
        assert.equal(state.job, undefined);
        assert.equal(state.maintenanceRecovery, undefined);
        platform.reply('/sdlc retry', 'maintainer');
        await controller.tick(123);
        assert.equal(platform.stored!.state.job, undefined);
        assert.equal(platform.stored!.state.phase, 'blocked');
      }
    }
  }
});

test('a secret finding in staged dependency files tries the next alternative and never becomes a vendor repair', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, { ...policy, preflight: true });
  await controller.tick(123, intake(platform));
  platform.finish();
  await controller.tick(123);
  const vendorPath = 'apps/vendor/lib.js';
  const variant = (version: string) => ({ version, files: [
    { path: vendorPath, archivePath: 'package/lib.js', role: 'runtime' as const, sha256: fileDigest(version) },
    { path: 'apps/vendor/LICENSE', archivePath: 'package/LICENSE', role: 'license' as const, sha256: fileDigest('license') },
  ] });
  // The patch permission names the file, but it covers only CodeQL findings.
  platform.finish({ plan: 'Use the pinned dependency', planPolicy: { allowTaskSplits: false, vendorSecurityPatches: [vendorPath],
    dependencies: [{ id: 'library', package: 'library', license: 'MIT', variants: [variant('1.0.0'), variant('1.0.1')] }] } });
  await controller.tick(123);
  const secret = { outcome: 'changes_requested' as const, blocker: { category: 'capability_gap' as const, scope: 'repository' as const,
    paths: [vendorPath], constraint: 'Secret scanning must find no credentials in the scanned source', remedies: ['Revoke or rotate'],
    diagnostics: [{ tool: 'secrets' as const, ruleId: 'generic-api-key', path: vendorPath, line: 3,
      message: `Potential generic-api-key credential at ${vendorPath}:3` }] } };
  platform.finish(secret, 'failure');
  await controller.tick(123);
  assert.equal(platform.stored!.state.dependencyChoices!.library, 1);
  assert.equal(platform.stored!.state.job!.purpose, 'dependency_preflight');
  platform.finish(secret, 'failure');
  await controller.tick(123);
  const state = platform.stored!.state;
  const recovery = state.recoveries!.at(-1)!;
  assert.deepEqual([recovery.blocker.category, recovery.action, recovery.status, state.phase],
    ['approval_conflict', 'amend', 'waiting_approval', 'blocked']);
  assert.deepEqual([state.vendorRepair, state.job, state.repairs], [undefined, undefined, 0]);
});

test('a secret report that names another file, or cannot place each finding, waits for a maintainer in a dependency preflight',
  async () => {
    const vendorPath = 'apps/vendor/lib.js';
    const variant = (version: string) => ({ version, files: [
      { path: vendorPath, archivePath: 'package/lib.js', role: 'runtime' as const, sha256: fileDigest(version) },
      { path: 'apps/vendor/LICENSE', archivePath: 'package/LICENSE', role: 'license' as const, sha256: fileDigest('license') },
    ] });
    const staged = { tool: 'secrets' as const, ruleId: 'generic-api-key', path: vendorPath, line: 3,
      message: `Potential generic-api-key credential at ${vendorPath}:3` };
    // An application credential next to a staged one, a finding outside the scanned directory, an unlisted finding,
    // a path that no diagnostic names, and a report without diagnostics.
    for (const [paths, diagnostics] of [
      [[vendorPath, 'src/config.ts'], [staged, { tool: 'secrets' as const, ruleId: 'github-pat', path: 'src/config.ts', line: 2,
        message: 'Potential github-pat credential at src/config.ts:2' }]],
      [[vendorPath], [staged, { tool: 'secrets' as const, ruleId: 'private-key', message: 'Potential private-key credential' }]],
      [[vendorPath], [staged, { tool: 'secrets' as const, message: '1 more potential credential not listed, so their files are not known' }]],
      [[vendorPath, 'src/config.ts'], [staged]],
      [[vendorPath], []],
    ] as const) {
      const platform = new FakePlatform();
      const controller = new Controller(platform, { ...policy, preflight: true });
      await controller.tick(123, intake(platform));
      platform.finish();
      await controller.tick(123);
      platform.finish({ plan: 'Use the pinned dependency', planPolicy: { allowTaskSplits: false, vendorSecurityPatches: [vendorPath],
        dependencies: [{ id: 'library', package: 'library', license: 'MIT', variants: [variant('1.0.0'), variant('1.0.1')] }] } });
      await controller.tick(123);
      platform.finish({ outcome: 'changes_requested', blocker: { category: 'capability_gap', scope: 'repository', paths: [...paths],
        constraint: 'Secret scanning must find no credentials in the scanned source', remedies: ['Revoke or rotate'],
        diagnostics: [...diagnostics] } }, 'failure');
      await controller.tick(123);
      const state = platform.stored!.state;
      const recovery = state.recoveries!.at(-1)!;
      const label = JSON.stringify([paths, diagnostics.length]);
      assert.equal(state.dependencyChoices?.library, undefined, label);
      assert.deepEqual([recovery.blocker.category, recovery.action, recovery.status, state.phase, state.job],
        ['capability_gap', 'prerequisite', 'waiting_maintainer', 'blocked', undefined], label);
    }
  });

test('the next dependency alternative is a new preflight input, so its unexplained failure reruns within the budget', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, { ...policy, preflight: true });
  await controller.tick(123, intake(platform));
  platform.finish();
  await controller.tick(123);
  const vendorPath = 'apps/vendor/lib.js';
  const variant = (version: string) => ({ version, files: [
    { path: vendorPath, archivePath: 'package/lib.js', role: 'runtime' as const, sha256: fileDigest(version) },
    { path: 'apps/vendor/LICENSE', archivePath: 'package/LICENSE', role: 'license' as const, sha256: fileDigest('license') },
  ] });
  platform.finish({ plan: 'Use the pinned dependency', planPolicy: { allowTaskSplits: false, vendorSecurityPatches: [],
    dependencies: [{ id: 'library', package: 'library', license: 'MIT', variants: [variant('1.0.0'), variant('1.0.1')] }] } });
  await controller.tick(123);
  const unexplained = { outcome: 'changes_requested' as const, blocker: { category: 'incomplete_work' as const,
    scope: 'repository' as const, paths: [], constraint: 'Required deterministic checks have not completed successfully',
    diagnostics: [{ tool: 'platform' as const, message: 'codeql: failure' }], remedies: ['Inspect the failed check'] } };
  const status = () => {
    const state = platform.stored!.state;
    const recovery = state.recoveries!.find(item => item.action === 'continue')!;
    return [state.dependencyChoices?.library ?? 0, recovery.status, recovery.attempts, state.phase, state.job?.purpose];
  };
  platform.finish(unexplained, 'failure');
  await controller.tick(123);
  assert.deepEqual(status(), [0, 'active', 1, 'preflighting', 'dependency_preflight']);
  // The rerun finds a defect in the staged file, so the controller selects the next alternative with the same source.
  platform.finish({ outcome: 'changes_requested', blocker: { category: 'candidate_defect', scope: 'repository', paths: [vendorPath],
    constraint: 'CodeQL finding', diagnostics: [{ tool: 'codeql', path: vendorPath, ruleId: 'js/incomplete-sanitization',
      message: 'Finding' }], remedies: ['Use the next alternative'] } }, 'failure');
  await controller.tick(123);
  assert.deepEqual(status(), [1, 'active', 1, 'preflighting', 'dependency_preflight']);
  platform.finish(unexplained, 'failure');
  await controller.tick(123);
  assert.deepEqual(status(), [1, 'active', 2, 'preflighting', 'dependency_preflight']);
  // An identical input, or the shared attempt budget, still stops the reruns.
  platform.finish(unexplained, 'failure');
  await controller.tick(123);
  assert.deepEqual(status(), [1, 'exhausted', 2, 'blocked', undefined]);
});

test('late review findings invalidate evidence and force every gate after a no-change repair', async () => {
  const { platform, controller } = await coding();
  platform.finish({ changes: [{ path: 'feature.txt', content: 'First' }] });
  await controller.tick(123);
  platform.finish({ changes: [{ path: 'feature.txt', content: 'Complete' }] });
  await controller.tick(123);
  for (const stage of ['scan', 'security', 'test', 'validate', 'document']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.job!.stage, 'review');
  assert.deepEqual(platform.stored!.state.evidence.map(item => item.stage),
    ['scan', 'security', 'test', 'validate', 'document']);
  platform.finish({ outcome: 'changes_requested', summary: 'Repair the late review finding' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'code');
  assert.deepEqual(platform.stored!.state.evidence, []);
  assert.equal(platform.published, 0);

  platform.finish();
  await controller.tick(123);
  const rerun: string[] = [];
  for (const stage of ['scan', 'security', 'test', 'validate', 'document', 'review']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    rerun.push(platform.stored!.state.job!.stage);
    platform.finish();
    await controller.tick(123);
    if (stage !== 'review') assert.equal(platform.published, 0);
  }
  assert.deepEqual(rerun, ['scan', 'security', 'test', 'validate', 'document', 'review']);
  assert.equal(platform.published, 1);
});

test('documentation changes invalidate gate evidence and re-verify before review', async () => {
  const { platform, controller } = await coding();
  platform.finish({ changes: [{ path: 'feature.txt', content: 'First' }] });
  await controller.tick(123);
  platform.finish({ changes: [{ path: 'feature.txt', content: 'Both tasks' }] });
  await controller.tick(123);
  for (const stage of ['scan', 'security', 'test', 'validate']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.job!.stage, 'document');
  platform.finish({ changes: [{ path: 'docs/architecture.md', content: 'Documented behaviour' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'scanning');
  assert.deepEqual(platform.stored!.state.evidence.map(item => item.stage), ['document']);
  for (const stage of ['scan', 'security', 'test', 'validate', 'document']) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    assert.equal(platform.published, 0);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.job!.stage, 'review');
  platform.finish();
  await controller.tick(123);
  assert.equal(platform.published, 1);
});

test('every completed run is charged once, including one the credit limiter pre-empted', async () => {
  const { platform, controller } = await coding();
  const before = platform.stored!.state.spend;
  assert.ok(before.runs > 0, 'earlier stages must already be charged');

  const nearLimitCredits = policy.maxJobCredits * 0.95;
  const preemptedCredits = policy.maxJobCredits + 5;
  platform.costs = [{ runnerMs: 120_000, credits: nearLimitCredits, preempted: false }];
  platform.finish({ changes: [{ path: 'feature.txt', content: 'First' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.spend.nearLimit, 1);
  assert.equal(platform.stored!.state.spend.preempted, 0);

  platform.costs = [{ runnerMs: 30_000, credits: preemptedCredits, preempted: true }];
  platform.finish({ changes: [{ path: 'feature.txt', content: 'Both' }] });
  await controller.tick(123);
  const spend = platform.stored!.state.spend;
  assert.equal(spend.preempted, 1);
  assert.equal(spend.nearLimit, 1, 'a pre-empted run must not also count as near the limit');
  assert.equal(spend.credits, before.credits + nearLimitCredits + preemptedCredits);
  assert.equal(spend.runnerMs, before.runnerMs + 150_000);

  const charged = platform.charged.length;
  await controller.tick(123);
  assert.equal(platform.charged.length, charged, 'a run is charged once, not once per tick');
  assert.doesNotMatch(platform.outputs.get('status')!, /earlier costs unavailable/);
});

test('cancelled, paused, and superseded jobs settle costs after reload without accepting their results', async () => {
  for (const command of ['/sdlc cancel', '/sdlc pause', '/sdlc revise Use a smaller plan']) {
    const { platform } = await coding();
    const before = platform.stored!.state;
    const job = before.job!;
    const run = { id: 40, status: 'in_progress', conclusion: null, url: 'https://github.com/owner/repo/actions/runs/40' };
    platform.runs.set(job.id, run);
    platform.reply(command);
    await new Controller(platform, policy).tick(123);
    const interrupted = platform.stored!.state;
    assert.notEqual(interrupted.job?.id, job.id);
    assert.equal(interrupted.pendingCosts!.length, 1);
    assert.equal(interrupted.pendingCosts![0]!.job.inputSha, job.inputSha);
    assert.equal(interrupted.pendingCosts![0]!.job.controlSha, job.controlSha);
    assert.equal(interrupted.pendingCosts![0]!.job.planHash, job.planHash);
    assert.match(platform.outputs.get('status')!, /Pending cost collection: 1 job\(s\), excluded from these totals/);
    platform.runs.set(job.id, { ...run, status: 'completed', conclusion: 'success' });
    platform.reports.set(run.id, { jobId: job.id, inputSha: job.inputSha, outcome: 'pass', summary: 'Old work',
      changes: [{ path: 'feature.txt', content: 'Must never be accepted' }] });
    platform.costs = [{ runnerMs: 120_000, credits: 42, preempted: false, models: ['claude-sonnet-4.6'] }];
    platform.report = async () => { throw new Error('Accounting must never read old results'); };
    await new Controller(platform, policy).tick(123);
    const settled = platform.stored!.state;
    assert.deepEqual(settled.spend, { ...before.spend, runs: before.spend.runs + 1,
      runnerMs: before.spend.runnerMs + 120_000, credits: before.spend.credits + 42, models: ['claude-sonnet-4.6'] });
    assert.match(platform.outputs.get('status')!, /Observed agent models: `claude-sonnet-4\.6`/);
    assert.equal(settled.pendingCosts, undefined);
    assert.equal(settled.phase, interrupted.phase);
    assert.deepEqual(settled.job, interrupted.job);
    assert.deepEqual(settled.approval, interrupted.approval);
    assert.deepEqual(settled.evidence, interrupted.evidence);
    assert.equal(platform.changed, 0);
    assert.equal(platform.published, 0);
    const usage = settled.usageHistory!.find(record => record.job.id === job.id)!;
    assert.deepEqual(usage.job, { id: job.id, stage: job.stage, taskId: job.taskId, attempt: job.attempt,
      inputSha: job.inputSha, controlSha: job.controlSha, planHash: job.planHash, createdAt: job.createdAt, runId: run.id });
    assert.equal(usage.persona, 'sdlc-code');
    assert.deepEqual(usage.observed?.models, ['claude-sonnet-4.6']);
    assert.equal(usage.acceptedResult, undefined);
    await new Controller(platform, policy).tick(123);
    assert.deepEqual(platform.stored!.state.spend, settled.spend);
    assert.deepEqual(platform.stored!.state.usageHistory, settled.usageHistory);
    assert.equal(platform.charged.filter(runId => runId === run.id).length, 1);
  }
});

test('late receipts recover after a stage advances or its result retries, with exactly one tally update', async () => {
  for (const retryResult of [false, true]) {
    const { platform } = await coding();
    const before = platform.stored!.state;
    const job = before.job!;
    platform.finish();
    const run = platform.runs.get(job.id)!;
    platform.costs = [{ runnerMs: 60_000, credits: null, preempted: null, models: ['gpt-5.4'] }];
    if (retryResult) platform.reportFailure = new RetryablePlatformError('Result is not yet visible');
    const first = new Controller(platform, policy).tick(123);
    if (retryResult) await assert.rejects(first, /Result is not yet visible/);
    else await first;
    assert.deepEqual(platform.stored!.state.spend, before.spend);
    assert.equal(platform.stored!.state.pendingCosts!.length, 1);
    assert.equal(platform.stored!.state.job?.costedRun, undefined);
    platform.reportFailure = undefined;
    platform.costs = [{ runnerMs: 120_000, credits: 42, preempted: false, creditLimit: 50 }];
    await new Controller(platform, policy).tick(123);
    const settled = platform.stored!.state;
    assert.deepEqual(settled.spend, { ...before.spend, runs: before.spend.runs + 1,
      runnerMs: before.spend.runnerMs + 120_000, credits: before.spend.credits + 42, nearLimit: before.spend.nearLimit + 1,
      models: ['gpt-5.4'] });
    assert.match(platform.outputs.get('status')!, /Observed agent models: `gpt-5\.4`/);
    assert.equal(settled.pendingCosts, undefined);
    assert.notEqual(settled.job?.id, job.id);
    const usage = settled.usageHistory!.find(record => record.job.id === job.id)!;
    assert.equal(usage.persona, 'sdlc-code');
    assert.equal(usage.job.runId, run.id);
    assert.deepEqual(usage.observed?.models, ['gpt-5.4']);
    assert.deepEqual(usage.acceptedResult, { outcome: 'pass', outputSha: job.inputSha });
    await new Controller(platform, policy).tick(123);
    assert.deepEqual(platform.stored!.state.spend, settled.spend);
    assert.deepEqual(platform.stored!.state.usageHistory, settled.usageHistory);
    assert.equal(platform.charged.filter(runId => runId === run.id).length, 2);
  }
});

test('partial receipts preserve known measurements and original caps without repairing earlier history', async () => {
  for (const historyComplete of [true, false]) {
    const { platform } = await coding();
    platform.patch(state => { state.spend.historyComplete = historyComplete; });
    const before = platform.stored!.state.spend;
    platform.finish();
    platform.costs = [{ runnerMs: 60_000, credits: 200, preempted: null, creditLimit: 250 }];
    await new Controller(platform, policy).tick(123);
    assert.deepEqual(platform.stored!.state.spend, before);
    platform.costs = [{ runnerMs: 30_000, credits: null, preempted: false }];
    await new Controller(platform, { ...policy, maxJobCredits: 500 }).tick(123);
    assert.deepEqual(platform.stored!.state.spend, { ...before, runs: before.runs + 1,
      runnerMs: before.runnerMs + 60_000, credits: before.credits + 200, nearLimit: before.nearLimit + 1 });
    assert.equal(platform.stored!.state.pendingCosts, undefined);
  }
});

test('incomplete receipts expire at a fixed deadline and record only observed values once', async () => {
  for (const retryResult of [false, true]) for (const credits of [null, 37]) {
    const platform = new FakePlatform();
    let time = new Date('2026-09-14T12:00:00Z');
    const tick = () => new Controller(platform, policy, () => time).tick(123);
    await new Controller(platform, policy, () => time).tick(123, intake(platform));
    const job = platform.stored!.state.job!;
    const cost = { runnerMs: 60_000, credits, preempted: null, creditLimit: 250 };
    platform.costs = [cost, cost, cost];
    platform.finish({ plan: 'Implement the feature.' });
    if (retryResult) platform.reportFailure = new RetryablePlatformError('Result not ready');
    if (retryResult) await assert.rejects(tick(), /Result not ready/);
    else await tick();
    const expiresAt = platform.stored!.state.pendingCosts![0]!.expiresAt;
    time = new Date(expiresAt);
    if (retryResult) await assert.rejects(tick(), /Result not ready/);
    else await tick();
    assert.equal(platform.stored!.state.pendingCosts![0]!.expiresAt, expiresAt);
    assert.equal(platform.stored!.state.spend.runs, 0);
    time = new Date(time.getTime() + 1);
    platform.reportFailure = undefined;
    await tick();
    const state = platform.stored!.state;
    assert.equal(state.phase, 'awaiting_approval');
    assert.equal(state.pendingCosts, undefined);
    assert.deepEqual(state.spend, { runs: 1, runnerMs: 60_000, credits: credits ?? 0,
      nearLimit: 0, preempted: 0, historyComplete: false });
    assert.match(platform.outputs.get(`accounting:${job.id}`)!, /collection deadline/);
    assert.match(platform.outputs.get(`accounting:${job.id}`)!, /Missing telemetry is not measured zero/);
    await tick();
    assert.deepEqual(platform.stored!.state.spend, state.spend);
    assert.equal(platform.charged.length, 3);
  }
});

test('abandoned run discovery is bounded even on a closed issue', async () => {
  const platform = new FakePlatform();
  let time = new Date('2026-09-14T12:00:00Z');
  await new Controller(platform, policy, () => time).tick(123, intake(platform));
  const job = platform.stored!.state.job!;
  platform.reply('/sdlc cancel');
  await new Controller(platform, policy, () => time).tick(123);
  platform.input.open = false;
  const pending = platform.stored!.state.pendingCosts![0]!;
  assert.equal(pending.job.runId, undefined);
  time = new Date(Date.parse(pending.expiresAt) + 1);
  await new Controller(platform, policy, () => time).tick(123);
  const state = platform.stored!.state;
  assert.equal(state.phase, 'cancelled');
  assert.equal(state.job, undefined);
  assert.equal(state.pendingCosts, undefined);
  assert.equal(state.spend.historyComplete, false);
  assert.equal(state.spend.runs, 0);
  assert.equal(state.spend.credits, 0);
  assert.equal(platform.charged.length, 0);
  assert.match(platform.outputs.get(`accounting:${job.id}`)!, /Run: not discovered/);
  await new Controller(platform, policy, () => time).tick(123);
  assert.deepEqual(platform.stored!.state.spend, state.spend);
  assert.equal(platform.dispatched.length, 1);
});

test('pending costs settle before terminal and closed-issue returns without starting new work', async () => {
  for (const phase of ['cancelled', 'merged', 'pr_open'] as const) {
    const { platform } = await coding();
    const before = platform.stored!.state;
    const job = before.job!;
    platform.reply('/sdlc cancel');
    await new Controller(platform, policy).tick(123);
    platform.patch(state => { state.phase = phase; if (phase !== 'cancelled') state.prNumber = 126; });
    platform.input.open = false;
    platform.runs.set(job.id, { id: 40, status: 'completed', conclusion: 'cancelled',
      url: 'https://github.com/owner/repo/actions/runs/40' });
    const dispatches = platform.dispatched.length;
    platform.costs = [{ runnerMs: 30_000, credits: 17, preempted: true, creditLimit: 15 }];
    await new Controller(platform, policy).tick(123);
    assert.equal(platform.stored!.state.pendingCosts, undefined);
    assert.deepEqual(platform.stored!.state.spend, { ...before.spend, runs: before.spend.runs + 1,
      runnerMs: before.spend.runnerMs + 30_000, credits: before.spend.credits + 17, preempted: before.spend.preempted + 1 });
    assert.deepEqual(platform.stored!.state.evidence, before.evidence);
    assert.equal(platform.stored!.state.job, undefined);
    assert.equal(platform.dispatched.length, dispatches);
    assert.equal(platform.changed, 0);
    assert.equal(platform.published, 0);
  }
});

test('pending receipt failures retry independently of new work and permanently rejected receipts stop', async () => {
  for (const recover of [false, true]) {
    const platform = new FakePlatform();
    await new Controller(platform, policy).tick(123, intake(platform));
    const job = platform.stored!.state.job!;
    platform.costs = [{ runnerMs: 60_000, credits: null, preempted: null }];
    platform.finish({ plan: 'Implement the feature.' });
    await new Controller(platform, policy).tick(123);
    platform.costFailure = Object.assign(new Error('Telemetry service unavailable'), { status: 503 });
    platform.reply('/sdlc approve v1');
    await new Controller(platform, policy).tick(123);
    assert.equal(platform.stored!.state.phase, 'decomposing');
    assert.equal(platform.stored!.state.pendingCosts![0]!.job.id, job.id);
    assert.equal(platform.stored!.state.failures, 0);
    const active = platform.stored!.state.job!;
    platform.costFailure = recover ? undefined : Object.assign(new Error('Receipt download denied'), { status: 403 });
    platform.costs = [{ runnerMs: 120_000, credits: 42, preempted: false }];
    await new Controller(platform, policy).tick(123);
    const state = platform.stored!.state;
    assert.deepEqual(state.job, active);
    assert.equal(state.pendingCosts, undefined);
    assert.equal(state.spend.runs, 1);
    assert.equal(state.spend.credits, recover ? 42 : 0);
    assert.equal(state.spend.historyComplete, recover);
    assert.equal(state.failures, 0);
    if (!recover) assert.match(platform.outputs.get(`accounting:${job.id}`)!, /Receipt download denied/);
    await new Controller(platform, policy).tick(123);
    assert.deepEqual(platform.stored!.state.spend, state.spend);
    assert.equal(platform.charged.length, 3);
  }
});

test('pending settlement survives rejected state writes and lost committed acknowledgements without double charging', async () => {
  for (const committed of [false, true]) {
    const platform = new FakePlatform();
    await new Controller(platform, policy).tick(123, intake(platform));
    platform.costs = [{ runnerMs: 60_000, credits: null, preempted: null }];
    platform.finish({ plan: 'Implement the feature.' });
    await new Controller(platform, policy).tick(123);
    const cost = { runnerMs: 120_000, credits: 42, preempted: false, creditLimit: 50, models: ['gpt-5.4'] };
    platform.costs = [cost, cost];
    const save = platform.save.bind(platform);
    let interrupted = false;
    platform.save = async record => {
      if (!interrupted && record.state.spend.runs === 1) {
        interrupted = true;
        if (committed) await save(record);
        throw Object.assign(new Error('Settlement write interrupted'), { status: committed ? 503 : 409 });
      }
      await save(record);
    };
    await assert.rejects(new Controller(platform, policy).tick(123), /Settlement write interrupted/);
    assert.equal(platform.stored!.state.spend.runs, committed ? 1 : 0);
    assert.equal(platform.stored!.state.pendingCosts?.length ?? 0, committed ? 0 : 1);
    assert.equal(platform.stored!.state.usageHistory?.length ?? 0, committed ? 1 : 0);
    await new Controller(platform, policy).tick(123);
    const state = platform.stored!.state;
    assert.equal(state.pendingCosts, undefined);
    assert.deepEqual(state.spend, { runs: 1, runnerMs: 120_000, credits: 42,
      nearLimit: 1, preempted: 0, historyComplete: true, models: ['gpt-5.4'] });
    assert.equal(state.usageHistory!.length, 1);
    assert.equal(state.usageHistory![0]!.persona, 'sdlc-research');
    assert.deepEqual(state.usageHistory![0]!.observed, cost);
    await new Controller(platform, policy).tick(123);
    assert.deepEqual(platform.stored!.state.spend, state.spend);
    assert.deepEqual(platform.stored!.state.usageHistory, state.usageHistory);
    assert.equal(platform.charged.length, committed ? 2 : 3);
  }
});

test('failed interruption saves retain active authority and retry before cancellation or accounting effects', async () => {
  const { platform } = await coding();
  const before = platform.stored!.state;
  const job = before.job!;
  const run = { id: 40, status: 'in_progress', conclusion: null, url: 'https://github.com/owner/repo/actions/runs/40' };
  platform.runs.set(job.id, run);
  platform.reply('/sdlc pause');
  platform.saveFailure = Object.assign(new Error('Interruption save conflict'), { status: 409 });
  await assert.rejects(new Controller(platform, policy).tick(123), /Interruption save conflict/);
  assert.deepEqual(platform.stored!.state, before);
  assert.deepEqual(platform.cancelled, []);
  platform.saveFailure = undefined;
  await new Controller(platform, policy).tick(123);
  assert.equal(platform.stored!.state.job, undefined);
  assert.equal(platform.stored!.state.pendingCosts![0]!.job.id, job.id);
  assert.deepEqual(platform.cancelled, [40]);
  platform.runs.set(job.id, { ...run, status: 'completed', conclusion: 'cancelled' });
  await new Controller(platform, policy).tick(123);
  assert.equal(platform.stored!.state.spend.runs, before.spend.runs + 1);
  assert.equal(platform.stored!.state.phase, 'paused');
});

test('near-limit accounting uses the run receipt even after the configured budget changes', async () => {
  const { platform, controller } = await coding();
  platform.costs = [{ runnerMs: 60_000, credits: 300, preempted: false, creditLimit: 500 }];
  platform.finish();
  await controller.tick(123);
  assert.equal(platform.stored!.state.spend.nearLimit, 0);
  platform.costs = [{ runnerMs: 60_000, credits: 80, preempted: false, creditLimit: 100 }];
  platform.finish();
  platform.reportFailure = new RetryablePlatformError('Try later');
  await assert.rejects(controller.tick(123), /Try later/);
  await assert.rejects(controller.tick(123), /Try later/);
  assert.equal(platform.stored!.state.spend.nearLimit, 1);
  assert.match(platform.outputs.get('status')!, /Current per-job limit: 250 AI credits/);
});

test('controller entry point resolves the credit override and rejects invalid limits before API calls', () => {
  const state = { ...createLifecycle(1, 'requester', 'Feature', baseSha), phase: 'merged' };
  for (const value of ['', '500', '0', '-1', '10001', 'not-a-number']) {
    const fixture = controllerProcessFixture({ 1: state });
    try {
      const result = fixture.execute({ SDLC_AIC_CREDIT_LIMIT: value });
      if (value === '' || value === '500') {
        assert.equal(result.status, 0, result.stderr);
        assert.ok(fixture.read().comments['1'][0].body.includes(`Current per-job limit: ${value || '250'} AI credits`));
      } else {
        assert.equal(result.status, 1);
        assert.match(result.stderr, /SDLC_AIC_CREDIT_LIMIT/);
        assert.deepEqual(fixture.read().requests, []);
      }
    } finally { fixture.dispose(); }
  }
});

test('failed Security attempts surface current checkpoints without accepting any review evidence', async () => {
  for (const outcome of ['blocked', 'pass'] as const) {
    const { platform, controller } = await coding();
    for (let completion = 0; completion < 3; completion += 1) { platform.finish(); await controller.tick(123); }
    const job = platform.stored!.state.job!;
    assert.equal(job.stage, 'security');
    platform.costs = [{ runnerMs: 60_000, credits: 252, preempted: true, creditLimit: 250 }];
    platform.finish({ outcome, summary: 'Injection checks reviewed. Authorization checks still pending.' }, 'failure');
    await controller.tick(123);
    const diagnostic = [...platform.outputs.values()].find(message => message.includes('### Worker attempt diagnostics'))!;
    assert.match(diagnostic, /Stage: \*\*security\*\*/);
    assert.ok(diagnostic.includes(job.inputSha));
    assert.ok(diagnostic.includes(job.controlSha));
    assert.ok(diagnostic.includes(job.planHash!));
    assert.match(diagnostic, /Measured usage: 252\.0 AI credits/);
    assert.match(diagnostic, /Pre-emption: reported by the workflow/);
    assert.match(diagnostic, /untrusted diagnostic only, not accepted evidence/);
    assert.match(diagnostic, /Authorization checks still pending/);
    assert.equal(platform.stored!.state.evidence.some(item => item.stage === 'security'), false);
    assert.equal(platform.stored!.state.phase, 'security');
    assert.equal(platform.published, 0);
  }
});

test('failed Security attempts discard stale checkpoints and identify unknown usage', async () => {
  for (const invalid of [
    { inputSha: 'f'.repeat(40) }, { jobId: '123-999' }, { changes: [{ path: 'feature.txt', content: 'Unauthorized' }] },
  ]) {
    const { platform, controller } = await coding();
    for (let completion = 0; completion < 3; completion += 1) { platform.finish(); await controller.tick(123); }
    const credits = platform.stored!.state.spend.credits;
    platform.costs = [{ runnerMs: 60_000, credits: null, preempted: null }];
    platform.finish({ ...invalid, summary: 'Invalid report must not be shown' }, 'failure');
    await controller.tick(123);
    const diagnostic = [...platform.outputs.values()].find(message => message.includes('### Worker attempt diagnostics'))!;
    assert.match(diagnostic, /Measured usage: unavailable/);
    assert.match(diagnostic, /Pre-emption: unknown/);
    assert.match(diagnostic, /No valid current-job Security checkpoint/);
    assert.doesNotMatch(diagnostic, /Invalid report must not be shown/);
    assert.equal(platform.stored!.state.spend.credits, credits);
    assert.equal(platform.stored!.state.pendingCosts!.length, 1);
    assert.equal(platform.stored!.state.spend.preempted, 0);
    assert.equal(platform.stored!.state.evidence.some(item => item.stage === 'security'), false);
    assert.equal(platform.changed, 0);
  }
});

test('retrying diagnostic publication never duplicates the attempt record or its cost', async () => {
  const { platform, controller } = await coding();
  for (let completion = 0; completion < 3; completion += 1) { platform.finish(); await controller.tick(123); }
  const before = platform.stored!.state.spend;
  const cost = { runnerMs: 60_000, credits: 252, preempted: true, creditLimit: 250 };
  platform.costs = [cost, cost];
  platform.finish({ outcome: 'blocked', summary: 'Authorization checks pending.' }, 'failure');
  const comment = platform.comment.bind(platform);
  let interrupted = true;
  platform.comment = async (number, key, body) => {
    await comment(number, key, body);
    if (key.startsWith('attempt:') && interrupted) { interrupted = false; throw new Error('Lost comment acknowledgement'); }
  };
  await assert.rejects(controller.tick(123), /Lost comment acknowledgement/);
  assert.deepEqual(platform.stored!.state.spend, before);
  await controller.tick(123);
  assert.equal(platform.stored!.state.spend.runs, before.runs + 1);
  assert.equal(platform.stored!.state.spend.credits, before.credits + 252);
  assert.equal(platform.stored!.state.spend.preempted, before.preempted + 1);
  assert.equal([...platform.outputs.keys()].filter(key => key.startsWith('attempt:')).length, 1);
  assert.equal(platform.stored!.state.evidence.some(item => item.stage === 'security'), false);
});

test('an unfinished Security checkpoint blocks even when its workflow concludes successfully', async () => {
  const { platform, controller } = await coding();
  for (let completion = 0; completion < 3; completion += 1) { platform.finish(); await controller.tick(123); }
  const evidence = platform.stored!.state.evidence;
  platform.finish({ outcome: 'blocked', summary: 'Security review incomplete. Authorization checks pending.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.resumePhase, 'security');
  assert.deepEqual(platform.stored!.state.evidence, evidence);
  assert.match(platform.outputs.get('status')!, /Security review incomplete/);
  assert.equal(platform.published, 0);
});

test('missing pre-emption signals do not classify a run as confirmed near-limit', async () => {
  const { platform, controller } = await coding();
  platform.costs = [{ runnerMs: 60_000, credits: 249, preempted: null, creditLimit: 250 }];
  platform.finish();
  await controller.tick(123);
  assert.equal(platform.stored!.state.spend.nearLimit, 0);
  assert.equal(platform.stored!.state.spend.preempted, 0);
  assert.match([...platform.outputs.values()].find(message => message.includes('### Worker attempt diagnostics'))!,
    /Pre-emption: unknown/);
});

test('migrated in-flight jobs preserve cost history and charge each run only once across retries', async () => {
  for (const measured of [false, true]) {
    const { platform, controller } = await coding();
    const charged = platform.charged.length;
    platform.costs = [{ runnerMs: 45_000, credits: 33, preempted: false }];
    platform.finish();
    platform.reportFailure = new RetryablePlatformError('Artifact not yet available');
    if (measured) await assert.rejects(controller.tick(123), error => error === platform.reportFailure);
    const state = platform.stored!.state;
    platform.raw = JSON.stringify({ ...state, schemaVersion: 1, usageHistory: undefined, planVersion: undefined,
      spend: measured ? { ...state.spend, historyComplete: undefined } : undefined });
    const expected = measured ? state.spend : {
      runs: 1, runnerMs: 45_000, credits: 33, nearLimit: 0, preempted: 0, historyComplete: false,
    };
    await assert.rejects(controller.tick(123), error => error === platform.reportFailure);
    await assert.rejects(controller.tick(123), error => error === platform.reportFailure);
    assert.deepEqual(platform.stored!.state.spend, expected);
    assert.equal(platform.charged.length, charged + 1);
    assert.equal(platform.outputs.get('status')!.includes('earlier costs unavailable'), !measured);
    platform.reportFailure = undefined;
    await controller.tick(123);
    assert.deepEqual(platform.stored!.state.spend, expected);
    assert.equal(platform.charged.length, charged + 1);
    platform.reply('/sdlc revise Prefer a smaller change');
    await controller.tick(123);
    assert.deepEqual(platform.stored!.state.spend, expected);
  }
});

test('a rejected result still consumes budget', async () => {
  const { platform, controller } = await coding();
  const before = platform.stored!.state.spend.credits;
  platform.costs = [{ runnerMs: 45_000, credits: 33, preempted: false }];
  platform.finish({ jobId: '123-999' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.spend.credits, before + 33);
  assert.equal(platform.stored!.state.usageHistory!.at(-1)!.acceptedResult, undefined);
});

test('pause discards in-flight results; only a maintainer can resume', async () => {
  const { platform, controller } = await coding();
  const job = platform.stored!.state.job!;
  platform.runs.set(job.id, { id: 20, status: 'in_progress', conclusion: null, url: 'https://github.com/run/20' });
  platform.reply('/sdlc pause');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job, undefined);
  assert.deepEqual(platform.cancelled, [20]);
  platform.reply('/sdlc resume'); await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'paused');
  platform.reply('/sdlc resume', 'maintainer'); await controller.tick(123);
  assert.notEqual(platform.stored!.state.job!.id, job.id);
});

test('pause and resume cannot restart a blocked lifecycle that retry refuses', async () => {
  const credential = 'Potential github-pat credential at src/config.ts:3';
  const secret = { category: 'capability_gap' as const, scope: 'repository' as const, paths: ['src/config.ts'],
    constraint: 'Secret scanning must find no credentials in the scanned source', remedies: ['Revoke or rotate each exposed credential'],
    diagnostics: [{ tool: 'secrets' as const, ruleId: 'github-pat', path: 'src/config.ts', line: 3, message: credential }] };
  const blockedRecovery = async (status?: 'waiting_approval' | 'exhausted' | 'rejected') => {
    const context = await coding();
    context.platform.finish({ changes: [{ path: 'src/text/cut.ts', content: 'First' }] }); await context.controller.tick(123);
    context.platform.finish({ changes: [{ path: 'src/text/cut.ts', content: 'Both tasks' }] }); await context.controller.tick(123);
    context.platform.finish({ outcome: 'changes_requested', blocker: secret,
      summary: `Required checks failed or did not run: security.\n\nSecurity scan diagnostics (untrusted scanner data):\n${credential}` }, 'failure');
    await context.controller.tick(123);
    if (status) context.platform.patch(state => { state.recoveries![0]!.status = status; });
    return context;
  };
  const recoveryRefusal = 'Command rejected: Recovery requires a changed remedy or an approved amendment; retry cannot change its authority';
  const cases = [
    { reason: 'waiting_maintainer', setup: () => blockedRecovery(), retry: recoveryRefusal },
    { reason: 'waiting_approval', setup: () => blockedRecovery('waiting_approval'), retry: recoveryRefusal },
    { reason: 'exhausted', setup: () => blockedRecovery('exhausted'), retry: recoveryRefusal },
    { reason: 'rejected', setup: () => blockedRecovery('rejected'), retry: recoveryRefusal },
    { reason: 'pending amendment', retry: 'Command rejected: An amendment must complete before execution can resume', setup: async () => {
      const context = await coding();
      context.platform.reply('/sdlc amend Add a third part.');
      await context.controller.tick(123);
      context.platform.patch(state => { state.phase = 'blocked'; state.resumePhase = 'amending'; state.job = undefined; });
      return context;
    } },
  ];
  for (const { reason, setup, retry } of cases) {
    const { platform, controller } = await setup();
    const before = platform.stored!.state;
    assert.equal(before.phase, 'blocked', reason);
    const dispatched = platform.dispatched.length;
    platform.reply('/sdlc retry', 'maintainer');
    platform.reply('/sdlc pause');
    platform.reply('/sdlc resume', 'maintainer');
    await controller.tick(123);
    const after = platform.stored!.state;
    assert.equal(after.phase, 'blocked', reason);
    assert.equal(after.resumePhase, before.resumePhase, reason);
    assert.equal(after.job, undefined, reason);
    assert.equal(platform.dispatched.length, dispatched, reason);
    const replies = platform.messages.slice(-3).map(message => platform.outputs.get(`comment:${message.id}`));
    assert.deepEqual(replies, [retry,
      'Command rejected: A blocked lifecycle has no active work to pause. Controls: `/sdlc amend <feedback>`, `/sdlc revise <feedback>`, `/sdlc cancel`.',
      'Command rejected: Lifecycle is not paused'], reason);
  }
});

test('pause and resume keep unrelated ready work running while a task-local recovery waits', async () => {
  const { platform, controller } = await planned();
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  platform.finish({ tasks: [
    { id: 'first', title: 'First task', description: 'Independent', acceptance: ['Works'], dependsOn: [] },
    { id: 'second', title: 'Second task', description: 'Also independent', acceptance: ['Works'], dependsOn: [] },
  ] });
  await controller.tick(123);
  const stuck = platform.stored!.state.job!.taskId;
  const blocker = { category: 'baseline_defect' as const, scope: 'task' as const, paths: ['test/feature/new.test.ts'],
    constraint: 'A new feature test was mistaken for an immutable baseline', diagnostics: [], remedies: ['Repair the new test'] };
  platform.finish({ outcome: 'blocked', blocker });
  await controller.tick(123);
  platform.finish({ outcome: 'blocked', blocker });
  await controller.tick(123);
  const waiting = platform.stored!.state;
  assert.equal(waiting.phase, 'coding');
  assert.equal(waiting.recoveries![0]!.status, 'exhausted');
  assert.ok(waiting.job && waiting.job.taskId !== stuck);
  platform.reply('/sdlc pause');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'paused');
  const dispatched = platform.dispatched.length;
  platform.reply('/sdlc resume', 'maintainer');
  await controller.tick(123);
  const resumed = platform.stored!.state;
  assert.equal(resumed.phase, 'coding');
  assert.equal(platform.dispatched.length, dispatched + 1);
  assert.equal(resumed.job!.taskId, waiting.job.taskId);
  assert.equal(resumed.recoveries![0]!.status, 'exhausted');
});

test('issue edits and trusted revision drift stop execution until replanning', async () => {
  const first = await coding();
  first.platform.input.body = 'Changed scope';
  await first.controller.tick(123);
  assert.equal(first.platform.stored!.state.phase, 'blocked');
  const second = await coding();
  second.platform.baselineSha = 'f'.repeat(40);
  second.platform.trustedChange = true;
  await second.controller.tick(123);
  assert.equal(second.platform.stored!.state.phase, 'blocked');
});

test('default branch movement outside trusted paths is adopted instead of blocking', async () => {
  const { platform, controller } = await coding();
  const moved = 'f'.repeat(40);
  platform.baselineSha = moved;
  platform.finish({ changes: [{ path: 'feature.txt', content: 'First' }] });
  await controller.tick(123);
  const state = platform.stored!.state;
  assert.notEqual(state.phase, 'blocked');
  assert.equal(state.controlSha, moved);
  assert.equal(state.job!.controlSha, moved);
});

test('approval pins the plan to the revision it is approved against', async () => {
  const moved = 'f'.repeat(40);
  const adopted = await planned();
  adopted.platform.baselineSha = moved;
  adopted.platform.reply('/sdlc approve v1');
  await adopted.controller.tick(123);
  const state = adopted.platform.stored!.state;
  assert.equal(state.phase, 'decomposing');
  assert.equal(state.baseSha, moved);
  assert.equal(state.headSha, moved);
  assert.equal(state.controlSha, moved);

  const rejected = await planned();
  rejected.platform.baselineSha = moved;
  rejected.platform.trustedChange = true;
  rejected.platform.reply('/sdlc approve v1');
  await rejected.controller.tick(123);
  assert.equal(rejected.platform.stored!.state.phase, 'awaiting_approval');
  assert.match([...rejected.platform.outputs.values()].join('\n'), /trusted revision changed/);
});

class ForeignPlatform extends FakePlatform {
  readonly target = { id: 42, repository: 'octo/app' };
  controlHead = 'c'.repeat(40);
  compared: [string, string][] = [];
  override async baseline() { return { branch: 'main', sha: this.baselineSha, controlSha: this.controlHead }; }
  override async trustedPathsChanged(from: string, to: string) {
    this.compared.push([from, to]);
    return super.trustedPathsChanged(from, to);
  }
}

async function foreignCoding() {
  const platform = new ForeignPlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  platform.finish({ plan: 'Implement the feature with regression coverage.' });
  await controller.tick(123);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  platform.finish({ tasks: [{ id: 'first', title: 'First task', description: 'Independent', acceptance: ['Works'], dependsOn: [] }] });
  await controller.tick(123);
  return { platform, controller };
}

test('foreign lifecycles pin the control revision separately from the target baseline', async () => {
  const platform = new ForeignPlatform();
  const controller = new Controller(platform, policy);
  await controller.tick(123, intake(platform));
  let state = platform.stored!.state;
  assert.deepEqual(state.target, platform.target);
  assert.equal(state.baseSha, baseSha);
  assert.equal(state.controlSha, platform.controlHead);
  assert.equal(platform.dispatched[0]!.controlSha, platform.controlHead);
  assert.equal(platform.dispatched[0]!.inputSha, baseSha);

  platform.finish({ plan: 'Implement the feature with regression coverage.' });
  await controller.tick(123);
  const movedTarget = 'f'.repeat(40);
  const movedControl = 'd'.repeat(40);
  platform.baselineSha = movedTarget;
  platform.controlHead = movedControl;
  platform.compared = [];
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.phase, 'decomposing');
  assert.equal(state.baseSha, movedTarget);
  assert.equal(state.headSha, movedTarget);
  assert.equal(state.controlSha, movedControl);
  assert.ok(platform.compared.length > 0);
  for (const pair of platform.compared) assert.ok(!pair.includes(movedTarget) && !pair.includes(baseSha), 'target SHAs are never compared as control revisions');
});

test('foreign target movement never adopts a target SHA as the trusted control revision', async () => {
  const { platform, controller } = await foreignCoding();
  const pinned = platform.stored!.state.controlSha;
  platform.baselineSha = 'f'.repeat(40);
  platform.finish({ changes: [{ path: 'src/feature/new.ts', content: 'First' }] });
  await controller.tick(123);
  let state = platform.stored!.state;
  assert.notEqual(state.phase, 'blocked');
  assert.equal(state.controlSha, pinned);
  assert.equal(state.baseSha, baseSha);

  platform.controlHead = 'd'.repeat(40);
  platform.finish({ changes: [] });
  await controller.tick(123);
  state = platform.stored!.state;
  assert.notEqual(state.phase, 'blocked');
  assert.equal(state.controlSha, 'd'.repeat(40));

  platform.controlHead = 'e'.repeat(40);
  platform.trustedChange = true;
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
});

test('foreign amendments bind both the target baseline and the control revision', async () => {
  const { platform, controller } = await foreignCoding();
  const pinned = platform.stored!.state.controlSha;
  platform.baselineSha = 'f'.repeat(40);
  platform.controlHead = 'd'.repeat(40);
  platform.trustedChange = true;
  platform.compared = [];
  platform.reply('/sdlc amend Adopt the updated control policy and retain the implemented feature.', 'maintainer');
  await controller.tick(123);
  let state = platform.stored!.state;
  assert.deepEqual(platform.compared[0], [pinned, 'd'.repeat(40)]);
  assert.equal(state.amendment!.targetSha, 'f'.repeat(40));
  assert.equal(state.amendment!.controlSha, 'd'.repeat(40));
  assert.equal(state.controlSha, 'd'.repeat(40));
  platform.finish({ plan: 'Same feature under the updated control policy.' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_amendment');

  platform.controlHead = 'e'.repeat(40);
  platform.reply('/sdlc approve-amendment v2', 'maintainer');
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.phase, 'awaiting_amendment');
  assert.equal(platform.integrations, 0);

  platform.controlHead = 'd'.repeat(40);
  platform.reply('/sdlc approve-amendment v2', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'integrate');
});

test('baseline coverage comes only from a baseline preflight and follows only an unchanged base and harness', async () => {
  const platform = new ForeignPlatform();
  const controller = new Controller(platform, { ...policy, preflight: true });
  await controller.tick(123, intake(platform));
  const numbers = { lines: 97.5, branches: 90 };
  platform.finish({ baselineCoverage: numbers });
  await controller.tick(123);
  let state = platform.stored!.state;
  assert.equal(state.job!.stage, 'research');
  assert.deepEqual(state.baselineCoverage, { ...numbers, baseSha, controlSha: platform.controlHead });
  assert.deepEqual(currentBaselineCoverage(state), { ...numbers, sha: baseSha });

  // Any other job that reports numbers is rejected, and the measured numbers stay.
  platform.finish({ plan: 'Implement the feature.', baselineCoverage: { lines: 1, branches: 1 } });
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.error, 'Worker output rejected: Only a registered baseline preflight may report baseline coverage');
  assert.deepEqual(state.baselineCoverage, { ...numbers, baseSha, controlSha: platform.controlHead });

  // A control revision without protected-path changes keeps the numbers: at approval and between jobs.
  platform.finish({ plan: 'Implement the feature.' });
  await controller.tick(123);
  platform.controlHead = 'd'.repeat(40);
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.controlSha, 'd'.repeat(40));
  assert.deepEqual(currentBaselineCoverage(state), { ...numbers, sha: baseSha });
  platform.controlHead = 'e'.repeat(40);
  platform.finish({ tasks: [{ id: 'first', title: 'First task', description: 'Independent', acceptance: ['Works'], dependsOn: [] }] });
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.job!.controlSha, 'e'.repeat(40));
  assert.deepEqual(currentBaselineCoverage(state, state.job!.controlSha), { ...numbers, sha: baseSha });

  // A protected-path change or a new base makes them stale until a baseline preflight measures again.
  platform.controlHead = 'b'.repeat(40);
  platform.trustedChange = true;
  platform.reply('/sdlc amend Adopt the updated control policy.', 'maintainer');
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.controlSha, 'b'.repeat(40));
  assert.equal(currentBaselineCoverage(state), undefined);
  assert.equal(currentBaselineCoverage({ ...state, controlSha: 'e'.repeat(40), baseSha: 'f'.repeat(40) }), undefined);
  // A later adoption does not revive numbers that an older harness measured.
  const adopted = structuredClone(state);
  adoptControlRevision(adopted, 'c'.repeat(40));
  assert.equal(adopted.controlSha, 'c'.repeat(40));
  assert.equal(currentBaselineCoverage(adopted), undefined);
  platform.reply('/sdlc revise Start again on the current baseline.', 'maintainer');
  await controller.tick(123);
  state = platform.stored!.state;
  assert.equal(state.job!.purpose, 'baseline_preflight');
  assert.equal(currentBaselineCoverage(state), undefined);
  platform.finish({ baselineCoverage: { lines: 95, branches: 85 } });
  await controller.tick(123);
  assert.deepEqual(currentBaselineCoverage(platform.stored!.state), { lines: 95, branches: 85, sha: baseSha });
});

test('untrusted worker output cannot publish policy changes or skip stages', async () => {
  const { platform, controller } = await coding();
  platform.finish({ changes: [{ path: '.github/workflows/ci.yml', content: 'skip tests' }] });
  await controller.tick(123);
  assert.equal(platform.changed, 0);
  assert.equal(platform.stored!.state.job!.stage, 'code');
  platform.finish({ jobId: '123-999' }); await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
});

test('cancelling or removing the intake label stops future work', async () => {
  const { platform, controller } = await coding();
  platform.input.labeled = false;
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'cancelled');
  assert.equal(platform.stored!.state.job, undefined);
});

test('job budget prevents an endless run even after successful agents', async () => {
  const { platform } = await planned();
  platform.reply('/sdlc approve v1');
  await new Controller(platform, { ...policy, maxJobs: 1 }).tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
});

test('closing the feature PR persists cancellation without marking tasks complete', async () => {
  const { platform, controller } = await planned();
  platform.patch(state => { state.phase = 'pr_open'; state.prNumber = 126; });
  platform.disposition = 'closed';
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'cancelled');
  assert.equal(platform.closedTasks, 0);
  assert.match(platform.outputs.get('status')!, /cancelled/);
});

test('finished lifecycles become quiescent, and later scans, relabels, and receipts read only state', async () => {
  for (const phase of ['merged', 'cancelled'] as const) {
    const { platform, controller } = await planned();
    platform.patch(state => { state.phase = phase; });
    const version = Number(platform.version);
    const dispatched = platform.dispatched.length;
    await controller.tick(123);
    const state = platform.stored!.state;
    assert.equal(state.quiescent, true);
    assert.equal(Number(platform.version), version + 1);
    assert.match(platform.outputs.get('status')!, new RegExp(`State: \\*\\*${phase}\\*\\*`));
    const calls = { ...platform.calls };
    platform.input.labeled = false;
    await controller.tick(123);
    platform.input.labeled = true;
    await controller.tick(123, intake(platform));
    assert.deepEqual(platform.calls, calls);
    assert.deepEqual(platform.stored!.state, state);
    assert.equal(Number(platform.version), version + 1);
    assert.equal(platform.dispatched.length, dispatched);
  }
});

test('a finished lifecycle stays in the full scan until its pending costs settle', async () => {
  const { platform } = await coding();
  const job = platform.stored!.state.job!;
  platform.reply('/sdlc cancel');
  await new Controller(platform, policy).tick(123);
  platform.patch(state => { state.phase = 'merged'; state.prNumber = 126; });
  platform.runs.set(job.id, { id: 40, status: 'completed', conclusion: 'cancelled',
    url: 'https://github.com/owner/repo/actions/runs/40' });
  platform.costFailure = Object.assign(new Error('Telemetry service unavailable'), { status: 503 });
  const charged = platform.charged.length;
  for (let scan = 0; scan < 2; scan += 1) {
    const issueReads = platform.calls.issue;
    await new Controller(platform, policy).tick(123);
    assert.equal(platform.calls.issue, issueReads + 1);
    assert.equal(platform.stored!.state.pendingCosts?.[0]?.job.id, job.id);
    assert.equal(platform.stored!.state.quiescent, undefined);
  }
  platform.costFailure = undefined;
  await new Controller(platform, policy).tick(123);
  assert.equal(platform.stored!.state.pendingCosts, undefined);
  assert.equal(platform.stored!.state.quiescent, true);
  assert.match(platform.outputs.get('status')!, /State: \*\*merged\*\*/);
  assert.equal(platform.charged.length, charged + 3);
  const calls = { ...platform.calls };
  await new Controller(platform, policy).tick(123);
  assert.deepEqual(platform.calls, calls);
});

test('a cancelled lifecycle with a feature PR keeps checking it, and a later merge closes tasks before quiescence', async () => {
  const { platform, controller } = await planned();
  platform.patch(state => { state.phase = 'pr_open'; state.prNumber = 126; });
  platform.disposition = 'closed';
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'cancelled');
  for (let scan = 0; scan < 2; scan += 1) {
    const calls = { ...platform.calls };
    await controller.tick(123);
    assert.equal(platform.calls.issue, calls.issue + 1);
    assert.equal(platform.calls.pullRequest, calls.pullRequest + 1);
    assert.equal(platform.stored!.state.quiescent, undefined);
  }
  platform.disposition = 'merged';
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'merged');
  assert.equal(platform.closedTasks, 1);
  await controller.tick(123);
  assert.equal(platform.stored!.state.quiescent, true);
  const calls = { ...platform.calls };
  await controller.tick(123);
  assert.deepEqual(platform.calls, calls);
  assert.equal(platform.closedTasks, 1);
});

test('a failed final status or quiescent write leaves the record in the full scan for a retry', async () => {
  const { platform, controller } = await planned();
  platform.patch(state => { state.phase = 'merged'; });
  const version = platform.version;
  const unavailable = Object.assign(new Error('Comment service unavailable'), { status: 503 });
  platform.commentFailure = unavailable;
  await assert.rejects(controller.tick(123), error => error === unavailable);
  assert.equal(platform.version, version);
  assert.equal(platform.stored!.state.quiescent, undefined);
  platform.commentFailure = undefined;
  const conflict = new Error('State write conflict');
  platform.saveFailure = conflict;
  await assert.rejects(controller.tick(123), error => error === conflict);
  assert.match(platform.outputs.get('status')!, /State: \*\*merged\*\*/);
  assert.equal(platform.stored!.state.quiescent, undefined);
  platform.saveFailure = undefined;
  const issueReads = platform.calls.issue;
  await controller.tick(123);
  assert.equal(platform.calls.issue, issueReads + 1);
  assert.equal(platform.stored!.state.quiescent, true);
  assert.equal(Number(platform.version), Number(version) + 1);
  const calls = { ...platform.calls };
  await controller.tick(123);
  assert.deepEqual(platform.calls, calls);
});

test('lost dispatches reuse their job identity and stop after bounded attempts', async () => {
  const platform = new FakePlatform();
  let time = new Date('2026-09-08T12:00:00Z');
  const controller = new Controller(platform, policy, () => time);
  await controller.tick(123, intake(platform));
  const first = platform.stored!.state.job!.id;
  time = new Date(time.getTime() + policy.dispatchGraceMinutes * 60_000 + 1);
  await controller.tick(123);
  assert.equal(platform.dispatched.length, 2);
  assert.equal(platform.dispatched[1]!.id, first);
  time = new Date(time.getTime() + policy.dispatchGraceMinutes * 60_000 + 1);
  await controller.tick(123);
  assert.notEqual(platform.stored!.state.job!.id, first);
  time = new Date(time.getTime() + policy.dispatchGraceMinutes * 60_000 + 1);
  await controller.tick(123);
  time = new Date(time.getTime() + policy.dispatchGraceMinutes * 60_000 + 1);
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.dispatched.length, 4);
});

test('a lost dispatch response recovers the remote run without dispatching again', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  const failure = Object.assign(new Error('Dispatch response lost'), { status: 503 });
  platform.dispatchFailure = failure;
  await assert.rejects(controller.tick(123, intake(platform)), error => error === failure);
  const job = platform.stored!.state.job!;
  assert.ok(job.dispatchedAt);
  assert.equal(platform.dispatched.length, 1);

  platform.dispatchFailure = undefined;
  platform.runs.set(job.id, { id: 42, status: 'in_progress', conclusion: null,
    url: 'https://github.com/owner/repo/actions/runs/42' });
  await controller.tick(123);
  assert.equal(platform.dispatched.length, 1);
  assert.equal(platform.stored!.state.job!.id, job.id);
  assert.equal(platform.stored!.state.job!.runId, 42);
});

test('timed-out workers are cancelled and replaced within the infrastructure budget', async () => {
  const platform = new FakePlatform();
  let time = new Date('2026-09-08T12:00:00Z');
  const controller = new Controller(platform, policy, () => time);
  await controller.tick(123, intake(platform));
  const first = platform.stored!.state.job!.id;
  platform.runs.set(first, { id: 20, status: 'in_progress', conclusion: null, url: 'https://github.com/run/20' });
  time = new Date(time.getTime() + policy.jobTimeoutMinutes * 60_000 + 1);
  await controller.tick(123);
  assert.deepEqual(platform.cancelled, [20]);
  assert.notEqual(platform.stored!.state.job!.id, first);
  assert.equal(platform.stored!.state.failures, 1);
});

test('failed cancellation cannot revive a durably interrupted job', async () => {
  const { platform, controller } = await coding();
  const job = platform.stored!.state.job!;
  platform.runs.set(job.id, { id: 20, status: 'in_progress', conclusion: null,
    url: 'https://github.com/owner/repo/actions/runs/20' });
  const failure = Object.assign(new Error('Cancellation unavailable'), { status: 503 });
  platform.cancelFailure = failure;
  platform.reply('/sdlc pause');
  await assert.rejects(controller.tick(123), error => error === failure);
  assert.equal(platform.stored!.state.phase, 'paused');
  assert.equal(platform.stored!.state.job, undefined);
  assert.deepEqual(platform.cancelled, [20]);

  platform.cancelFailure = undefined;
  platform.runs.set(job.id, { id: 20, status: 'completed', conclusion: 'success',
    url: 'https://github.com/owner/repo/actions/runs/20' });
  const dispatches = platform.dispatched.length;
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'paused');
  assert.equal(platform.stored!.state.job, undefined);
  assert.equal(platform.dispatched.length, dispatches);
});

test('invalid cost receipts and denied downloads exhaust bounded attempts without accepting results', async () => {
  const invalid = costSchema.safeParse({ credits: -1, preempted: false });
  assert.ok(!invalid.success);
  for (const failure of [invalid.error, Object.assign(new Error('Cost download denied'), { status: 403 })]) {
    const { platform, controller } = await coding();
    for (let completion = 0; completion < 3; completion += 1) { platform.finish(); await controller.tick(123); }
    const before = platform.stored!.state;
    assert.equal(before.job!.stage, 'security');
    platform.costFailure = failure;
    let reportReads = 0;
    platform.report = async () => { reportReads += 1; throw new Error('Result must not be read'); };
    for (let attempt = 1; attempt <= policy.maxJobAttempts; attempt += 1) {
      const job = platform.stored!.state.job!;
      platform.finish({ outcome: 'pass', summary: 'Review claims success' });
      const run = platform.runs.get(job.id)!;
      await controller.tick(123);
      const state = platform.stored!.state;
      assert.equal(state.failures, attempt);
      assert.notEqual(state.job?.id, job.id);
      assert.deepEqual(state.spend, { ...before.spend, historyComplete: false });
      assert.deepEqual(state.evidence, before.evidence);
      assert.deepEqual(state.approval, before.approval);
      assert.equal(state.repairs, before.repairs);
      assert.ok(state.error!.includes(`Cost receipt for security job ${job.id} was rejected`));
      assert.ok(state.error!.includes(run.url));
      assert.match(state.error!, /credits|Cost download denied/);
    }
    const state = platform.stored!.state;
    assert.equal(state.phase, 'blocked');
    assert.equal(state.resumePhase, 'security');
    assert.equal(state.job, undefined);
    const requests = platform.charged.length;
    await controller.tick(123);
    assert.equal(platform.charged.length, requests);
    assert.equal(platform.stored!.state.failures, policy.maxJobAttempts);
    assert.match(platform.outputs.get('status')!, /Cost receipt for security job/);
    assert.equal(reportReads, 0);
    assert.equal(platform.changed, 0);
    assert.equal(platform.published, 0);
  }
});

test('transient cost errors preserve the registered job and recover without double charging', async () => {
  for (const failure of [
    new RetryablePlatformError('Cost artifact not yet available'),
    Object.assign(new Error('Cost artifact not ready'), { status: 404 }),
    Object.assign(new Error('Cost service unavailable'), { status: 503 }),
    Object.assign(new Error('Cost rate limited'), { status: 403, response: { headers: { 'retry-after': '60' } } }),
    Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' }),
  ]) {
    const platform = new FakePlatform();
    const controller = new Controller(platform, policy, () => new Date('2026-09-14T12:00:00Z'));
    await controller.tick(123, intake(platform));
    platform.finish({ plan: 'Implement the feature.' });
    const job = platform.stored!.state.job!;
    const before = platform.stored!.state.spend;
    platform.costFailure = failure;
    await assert.rejects(controller.tick(123), error => error === failure);
    assert.equal(platform.stored!.state.job!.id, job.id);
    assert.equal(platform.stored!.state.job!.costedRun, undefined);
    assert.equal(platform.stored!.state.failures, 0);
    assert.deepEqual(platform.stored!.state.spend, before);
    platform.costFailure = undefined;
    platform.costs = [{ runnerMs: 120_000, credits: 42, preempted: false, creditLimit: 250 }];
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'awaiting_approval');
    assert.deepEqual(platform.stored!.state.spend, {
      runs: 1, runnerMs: 120_000, credits: 42, nearLimit: 0, preempted: 0, historyComplete: true,
    });
    const requests = platform.charged.length;
    await controller.tick(123);
    assert.equal(platform.charged.length, requests);
    assert.equal(platform.stored!.state.spend.runs, 1);
  }
});

test('persistent cost errors consume bounded failures after the job deadline', async () => {
  const platform = new FakePlatform();
  let time = new Date('2026-09-14T12:00:00Z');
  const controller = new Controller(platform, policy, () => time);
  await controller.tick(123, intake(platform));
  const failure = Object.assign(new Error('Cost service unavailable'), { status: 503 });
  platform.costFailure = failure;
  for (let attempt = 1; attempt <= policy.maxJobAttempts; attempt += 1) {
    const job = platform.stored!.state.job!;
    platform.finish({ plan: 'Must not be accepted without the cost receipt.' });
    time = new Date(Date.parse(job.createdAt) + policy.jobTimeoutMinutes * 60_000);
    await assert.rejects(controller.tick(123), error => error === failure);
    assert.equal(platform.stored!.state.job!.id, job.id);
    assert.equal(platform.stored!.state.failures, attempt - 1);
    time = new Date(time.getTime() + 1);
    await controller.tick(123);
    assert.notEqual(platform.stored!.state.job?.id, job.id);
    assert.equal(platform.stored!.state.failures, attempt);
    assert.match(platform.stored!.state.error!, /Cost receipt for research job .* remained unavailable past the job timeout/);
    assert.equal(platform.stored!.state.plan, undefined);
    assert.equal(platform.stored!.state.spend.runs, 0);
    assert.equal(platform.stored!.state.spend.historyComplete, false);
  }
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.resumePhase, 'researching');
  assert.equal(platform.stored!.state.job, undefined);
});

test('transient artifact errors preserve the completed job for a later retry', async () => {
  const failures = [
    new RetryablePlatformError('Artifact not visible yet'),
    Object.assign(new Error('Artifact not ready'), { status: 404 }),
    Object.assign(new Error('Request timeout'), { status: 408 }),
    Object.assign(new Error('Rate limited'), { status: 429 }),
    Object.assign(new Error('Secondary rate limit'), { status: 403,
      response: { headers: { 'retry-after': '60' } } }),
    Object.assign(new Error('Artifact service unavailable'), { status: 503 }),
    Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' }),
  ];
  for (const failure of failures) {
    const platform = new FakePlatform();
    const controller = new Controller(platform, policy);
    await controller.tick(123, intake(platform));
    platform.finish({ plan: 'Implement the feature.' });
    const jobId = platform.stored!.state.job!.id;
    platform.reportFailure = failure;
    await assert.rejects(controller.tick(123), error => error === failure);
    assert.equal(platform.stored!.state.job!.id, jobId);
    assert.equal(platform.stored!.state.failures, 0);
    platform.reportFailure = undefined;
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  }
});

test('persistent artifact errors consume one infrastructure failure after the job timeout', async () => {
  const platform = new FakePlatform();
  let time = new Date('2026-09-08T12:00:00Z');
  const controller = new Controller(platform, policy, () => time);
  await controller.tick(123, intake(platform));
  platform.finish({ plan: 'Implement the feature.' });
  const jobId = platform.stored!.state.job!.id;
  platform.reportFailure = Object.assign(new Error('Artifact service unavailable'), { status: 503 });
  time = new Date(time.getTime() + policy.jobTimeoutMinutes * 60_000 + 1);
  await controller.tick(123);
  assert.notEqual(platform.stored!.state.job!.id, jobId);
  assert.equal(platform.stored!.state.failures, 1);
});

test('surrounding whitespace in the issue and plan survives persistence', async () => {
  const platform = new FakePlatform();
  const controller = new Controller(platform, policy);
  platform.input.body = 'Implement a feature\n';
  await controller.tick(123, intake(platform));
  platform.finish({ plan: '## Plan\n\nImplement the feature with regression coverage.\n' });
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
  platform.reply('/sdlc approve v1');
  await controller.tick(123);
  assert.equal(platform.outputs.get('comment:1'), undefined);
  assert.equal(platform.stored!.state.phase, 'decomposing');
});

test('rejected commands always explain themselves to the commenter', async () => {
  const { platform, controller } = await planned();
  platform.reply('/sdlc approve v1', 'stranger');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:1')!, /only the requester or a repository maintainer/);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
});

test('an open feature PR rejects further commands instead of ignoring them', async () => {
  const { platform, controller } = await planned();
  platform.patch(state => { state.phase = 'pr_open'; state.prNumber = 126; });
  platform.reply('/sdlc cancel');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:1')!, /pull request #126 is open/);
  assert.match(platform.outputs.get('status')!, /no longer accepts/);
  assert.equal(platform.stored!.state.phase, 'pr_open');
});

const gates = ['scan', 'security', 'test', 'validate', 'document', 'review'] as const;
const advisory = { ruleId: 'js/advisory', path: 'apps/feature.ts', line: 10, level: 'warning',
  securitySeverity: 4.2, message: 'Scanner observation' };

function thread(id: number, text = `Observation ${id}`): CopilotThread {
  return { thread: { id: `T${id}`, commentId: id }, path: 'apps/feature.ts', line: id, text };
}

function verdict(id: string, verdict: Verdict['verdict'], duplicateOf?: string): Verdict {
  return { id, verdict, rationale: `Reason for ${id}`, evidence: [`Evidence for ${id}`], duplicateOf };
}

async function beforePublication(options: Partial<NonNullable<Policy['prFeedback']>> = {}, diagnostics: typeof advisory[] = []) {
  const { platform } = await coding();
  let time = Date.parse('2026-09-08T12:00:00Z');
  const enabled: Policy = { ...policy, prFeedback: { autoRound: true, sources: ['copilot_review', 'pipeline_codeql'],
    maxRounds: 3, settleMinutes: 60, resolveFixedBotThreads: true, ...options } };
  const controller = new Controller(platform, enabled, () => new Date(time));
  for (const content of ['First', 'Second']) {
    platform.finish({ changes: [{ path: 'apps/feature.ts', content }] });
    await controller.tick(123);
  }
  for (const stage of gates) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish(stage === 'scan' ? { advisories: { diagnostics, omitted: 0 } } : {});
    if (stage !== 'review') await controller.tick(123);
  }
  const triage = (verdicts: Verdict[], extra: Partial<Report> = {}) =>
    platform.finish({ verdicts, findingsHash: platform.stored!.state.job!.findingsHash, ...extra });
  return { platform, controller, triage, advance: (minutes: number) => { time += minutes * 60_000; } };
}

test('one feedback round groups repeated threads, isolates fixes and publishes only after all six new gates', async () => {
  const { platform, controller, triage } = await beforePublication({}, [advisory]);
  const original = platform.stored!.state;
  platform.threads = [thread(1), thread(2), thread(3), thread(4), { ...thread(1), thread: thread(5).thread }];
  await controller.tick(123);
  const triaging = platform.stored!.state;
  assert.equal(triaging.phase, 'triaging');
  assert.equal(triaging.prFeedback!.round, 1);
  assert.equal(triaging.prFeedback!.trigger, 'auto');
  assert.equal(triaging.job!.purpose, 'pr_feedback');
  assert.equal(triaging.job!.stage, 'review');
  assert.equal(triaging.job!.findingsHash, triaging.prFeedback!.findingsHash);
  assert.equal(triaging.prFeedback!.triageJobId, triaging.job!.id);
  assert.equal(triaging.prFeedback!.findings.length, 5);
  const scan = original.evidence.find(item => item.stage === 'scan')!;
  const finding = triaging.prFeedback!.findings[4]!;
  assert.ok(finding.source === 'pipeline_codeql');
  assert.deepEqual([finding.scanJobId, finding.runId], [scan.jobId, scan.runId]);
  assert.ok(!platform.draft);
  triage([verdict('F4', 'duplicate', 'F1'), verdict('F1', 'fix'), verdict('F2', 'decline'),
    verdict('F3', 'out_of_scope'), verdict('F5', 'fix')]);
  await controller.tick(123);
  const repairing = platform.stored!.state;
  assert.deepEqual(platform.feedbackEvents, ['draft']);
  assert.equal(repairing.job!.stage, 'code');
  assert.equal(repairing.job!.taskId, null);
  assert.equal(repairing.repairs, original.repairs);
  assert.deepEqual(repairing.evidence, []);
  assert.match(repairing.job!.feedback, /untrusted data[\s\S]+Observation 1.+Reason for F1.+Scanner observation/);
  assert.doesNotMatch(repairing.job!.feedback, /Observation [234]|Reason for F[234]/);
  platform.finish({ changes: [{ path: 'apps/feature.ts', content: 'Repaired' }] });
  await controller.tick(123);
  const repaired = platform.stored!.state.headSha;
  assert.notEqual(repaired, original.headSha);
  for (const stage of gates) {
    assert.ok(platform.draft);
    assert.equal(platform.responses.size, 0);
    assert.equal(platform.published, 1);
    const job = platform.stored!.state.job!;
    assert.deepEqual([job.stage, job.inputSha, job.purpose], [stage, repaired, undefined]);
    platform.finish(stage === 'scan' ? { advisories: { diagnostics: [], omitted: 0 } } : {});
    await controller.tick(123);
  }
  const done = platform.stored!.state;
  assert.equal(done.phase, 'pr_open');
  assert.equal(done.prNumber, 126);
  assert.equal(done.prFeedback!.repairedSha, repaired);
  assert.equal(done.prFeedback!.status, 'done');
  assert.equal(done.sequence, original.sequence + 8);
  assert.equal(done.usageHistory!.find(entry => entry.job.id === triaging.job!.id)!.persona, 'sdlc-review');
  assert.deepEqual(done.evidence.map(item => [item.stage, item.sha]), gates.map(stage => [stage, repaired]));
  assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready',
    'reply:T1', 'resolve:T1', 'reply:T5', 'resolve:T5', 'reply:T2', 'reply:T3', 'reply:T4', 'resolve:T4']);
  assert.deepEqual(done.prFeedback!.resolvedThreadIds, ['T1', 'T5', 'T4']);
  assert.match(platform.responses.get('1:T1')!, new RegExp(`${repaired}.+${repairing.job!.id}`));
  assert.match(platform.responses.get('1:T2')!, /Reason for F2[\s\S]+Evidence for F2/);
  assert.match(platform.responses.get('1:T3')!, /Reason for F3[\s\S]+separate issue/);
  assert.doesNotMatch(platform.responses.get('1:T3')!, /amend/);
  assert.match(platform.responses.get('1:T4')!, /Same as F1/);
  assert.match(platform.outputs.get('status')!, /address r2/);
  platform.threads = [thread(2), thread(6)];
  await controller.tick(123);
  await controller.tick(123);
  assert.equal(platform.polls, 1);
  assert.equal(platform.stored!.state.sequence, done.sequence);
  platform.reply('/sdlc address r2');
  await controller.tick(123);
  const second = platform.stored!.state;
  assert.equal(second.job!.inputSha, repaired);
  assert.deepEqual(second.prFeedback!.findings.map(item => item.text), ['Observation 6']);
  assert.match(platform.outputs.get('status')!, /1 already addressed in r1/);
  triage([verdict('F1', 'decline')]);
  await controller.tick(123);
  assert.equal(platform.published, 2);
  assert.equal(platform.responses.size, 6);
  assert.ok(platform.responses.has('2:T6'));
  platform.reply('/sdlc address r3', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.prFeedback!.status, 'done');
  assert.match(platform.outputs.get('status')!, /No new findings/);
  assert.doesNotMatch(platform.outputs.get('status')!, /address r4/);
  platform.reply('/sdlc address r4');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:4')!, /limit/);
});

test('feedback commands require the requester or a writer, a new comment, the exact round and an idle open PR', async () => {
  const { platform, controller, triage } = await beforePublication({ autoRound: false });
  platform.reply('/sdlc address r1');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:2')!, /open feature PR/);
  assert.match(platform.outputs.get('status')!, /address r1/);
  assert.equal(platform.polls, 0);
  platform.reply('/sdlc address r1', 'stranger');
  platform.reply('/sdlc address r2');
  platform.reply('/sdlc address r1');
  platform.messages.at(-1)!.human = false;
  platform.reply('/sdlc address');
  platform.reply('/sdlc amend Add scope');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:3')!, /only the requester/);
  assert.match(platform.outputs.get('comment:4')!, /address r1/);
  assert.equal(platform.outputs.has('comment:5'), false);
  assert.match(platform.outputs.get('comment:6')!, /round.+new comment/);
  assert.match(platform.outputs.get('comment:7')!, /manage this change through PR review/);
  assert.equal(platform.polls, 0);
  platform.threads = [thread(1)];
  platform.reply('/sdlc address r1', 'maintainer');
  platform.reply('/sdlc address r2');
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.prFeedback!.trigger,
    { actor: 'maintainer', commentId: 8, at: platform.messages.at(-2)!.createdAt });
  assert.match(platform.outputs.get('comment:9')!, /already active/);
  platform.reply('/sdlc address r2');
  platform.reply('/sdlc revise Make another PR');
  triage([verdict('F1', 'decline')]);
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:10')!, /already active/);
  assert.match(platform.outputs.get('comment:11')!, /cannot replace/);
  assert.deepEqual(platform.feedbackEvents, ['reply:T1']);
  assert.equal(platform.stored!.state.prFeedback!.round, 1);
  assert.match(platform.outputs.get('status')!, /address r2/);
});

test('a disabled policy does not poll, start triage or authorize address on an open PR', async () => {
  const { platform, controller: enabled } = await beforePublication();
  const controller = new Controller(platform, policy);
  await controller.tick(123);
  platform.reply('/sdlc address r1');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:2')!, /disabled/);
  assert.doesNotMatch(platform.outputs.get('status')!, /address/);
  assert.equal(platform.stored!.state.phase, 'pr_open');
  assert.equal(platform.stored!.state.prFeedback, undefined);
  await enabled.tick(123);
  assert.equal(platform.stored!.state.prFeedback, undefined);
  assert.match(platform.outputs.get('status')!, /address r1/);
  assert.equal(platform.polls, 0);
});

test('disabling feedback interrupts an active job only once and cannot post replies', async () => {
  const { platform, controller } = await beforePublication();
  platform.threads = [thread(1)];
  await controller.tick(123);
  const job = platform.stored!.state.job!;
  const run = { id: 99, status: 'in_progress', conclusion: null, url: 'run' };
  platform.runs.set(job.id, run);
  const disabled = new Controller(platform, policy, controller.clock);
  await disabled.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.job, undefined);
  assert.match(platform.outputs.get('status')!, /no longer enabled/);
  platform.runs.set(job.id, { ...run, status: 'completed', conclusion: 'cancelled' });
  await disabled.tick(123);
  assert.equal(platform.stored!.state.pendingCosts, undefined);
  const version = platform.version;
  await disabled.tick(123);
  assert.equal(platform.version, version);
  assert.deepEqual(platform.cancelled, [run.id]);
  assert.deepEqual(platform.feedbackEvents, []);
});

test('the controller waits for Copilot, requests once and handles unavailable, empty and late reviews', async () => {
  for (const review of ['pending', 'unavailable'] as const) {
    const { platform, controller, advance } = await beforePublication();
    const sequence = platform.stored!.state.sequence;
    platform.review = review;
    await controller.tick(123);
    await controller.tick(123);
    assert.equal(platform.reviewRequests, 1);
    assert.equal(platform.stored!.state.prFeedback!.status, 'waiting');
    assert.equal(platform.stored!.state.job, undefined);
    assert.doesNotMatch(platform.outputs.get('status')!, /address r2/);
    if (review === 'unavailable') {
      assert.match(platform.outputs.get('status')!, /refused.+Request a review/);
      platform.review = 'complete';
    } else advance(60);
    await controller.tick(123);
    assert.equal(platform.stored!.state.prFeedback!.status, 'done');
    assert.match(platform.outputs.get('status')!, /No new findings/);
    if (review === 'pending') assert.match(platform.outputs.get('status')!, /Incomplete: copilot_review/);
    platform.review = 'complete';
    platform.threads = [thread(1)];
    await controller.tick(123);
    assert.equal(platform.stored!.state.sequence, sequence);
    assert.equal(platform.polls, 3);
  }
});

test('the settle limit admits only complete sources and reports unthreaded CodeQL verdicts without another push', async () => {
  const { platform, controller, advance, triage } = await beforePublication({}, [advisory]);
  platform.review = 'waiting';
  platform.threads = [thread(1)];
  await controller.tick(123);
  advance(59);
  await controller.tick(123);
  assert.equal(platform.stored!.state.job, undefined);
  advance(1);
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.prFeedback!.findings.map(item => item.source), ['pipeline_codeql']);
  triage([verdict('F1', 'decline')]);
  await controller.tick(123);
  assert.match(platform.outputs.get('feedback:r1')!, /js\/advisory.+Scanner observation.+decline.+Reason for F1/);
  assert.match(platform.outputs.get('status')!, /Incomplete: copilot_review/);
  assert.deepEqual(platform.feedbackEvents, []);
});

test('only explicitly retained current scan evidence counts, including an empty scan', async () => {
  for (const complete of [true, false]) {
    const { platform, controller, advance } = await beforePublication({ sources: ['pipeline_codeql'] });
    if (!complete) platform.patch(state => {
      delete state.evidence.find(item => item.stage === 'scan')!.advisories;
      state.evidence.push({ stage: 'scan', sha: baseSha, jobId: '123-1', runId: 1, summary: 'Older',
        advisories: { diagnostics: [advisory], omitted: 0 } });
    });
    await controller.tick(123);
    if (!complete) {
      assert.equal(platform.stored!.state.prFeedback!.status, 'waiting');
      advance(61);
      await controller.tick(123);
      assert.match(platform.outputs.get('status')!, /Incomplete: pipeline_codeql/);
    }
    assert.equal(platform.polls, 0);
    assert.equal(platform.stored!.state.prFeedback!.status, 'done');
    assert.equal(platform.stored!.state.job, undefined);
  }
});

test('feedback collection bounds the count and the complete serialized findings independently', async () => {
  for (const size of [1, 4000]) {
    const { platform, controller } = await beforePublication({ sources: ['copilot_review'] });
    platform.threads = Array.from({ length: 35 }, (_, index) => thread(index + 1, 'x'.repeat(size)));
    await controller.tick(123);
    const round = platform.stored!.state.prFeedback!;
    assert.ok(JSON.stringify(round.findings).length <= 24000);
    if (size === 1) assert.equal(round.findings.length, 30);
    else assert.ok(round.findings.length < 6 && round.findings.length > 0);
    assert.equal(round.omitted, 35 - round.findings.length);
    assert.match(platform.outputs.get('status')!, new RegExp(`limits: ${round.omitted}`));
  }
});

test('malformed thread IDs, empty review bodies and oversized paths do not invalidate other findings', async () => {
  const { platform, controller } = await beforePublication();
  platform.threads = [thread(1, '  '), { ...thread(2), path: 'x'.repeat(241) },
    { ...thread(3), thread: { id: 'T3', commentId: 0 } }, thread(4)];
  await controller.tick(123);
  const round = platform.stored!.state.prFeedback!;
  assert.equal(round.omitted, 3);
  assert.deepEqual(round.findings.map(item => [item.id, item.text]), [['F1', 'Observation 4']]);
  assert.match(platform.outputs.get('status')!, /invalid data or limits: 3/);
});

test('invalid triage never becomes a repair, a gate pass, or a thread reply', async () => {
  const { platform, controller, triage } = await beforePublication();
  platform.threads = [thread(1), thread(2)];
  await controller.tick(123);
  const snapshot = platform.raw!;
  const one = verdict('F1', 'fix');
  const two = verdict('F2', 'decline');
  const wrong: Partial<Report>[] = [
    { verdicts: [one] }, { verdicts: [one, one] }, { verdicts: [one, verdict('F3', 'decline')] },
    { verdicts: [one, verdict('F2', 'duplicate', 'F2')] }, { verdicts: [one, verdict('F2', 'duplicate', 'F3')] },
    { verdicts: [one, { ...two, evidence: [] }] }, { verdicts: [one, { ...two, rationale: 'x'.repeat(1001) }] },
    { changes: [{ path: 'apps/feature.ts', content: 'Not allowed' }] },
    { inputSha: baseSha }, { jobId: '123-1' }, { findingsHash: '0'.repeat(64) }, { findingsHash: undefined },
    { outcome: 'changes_requested' }, { advisories: { diagnostics: [advisory], omitted: 0 } },
  ];
  const stale: ((state: Lifecycle) => void)[] = [
    state => { state.job!.controlSha = 'b'.repeat(40); },
    state => { state.job!.planHash = '0'.repeat(64); },
    state => { state.job!.executionHash = undefined; },
    state => { state.prFeedback!.findings[0]!.text = 'Replacement'; },
    state => { state.prFeedback!.findingsHash = '1'.repeat(64); },
    state => { state.prFeedback!.headSha = baseSha; },
    state => { state.job!.purpose = undefined; },
  ];
  for (const change of [...wrong, ...stale]) {
    platform.raw = snapshot;
    if (typeof change === 'function') platform.patch(change);
    triage([one, two], typeof change === 'function' ? {} : change);
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, 'blocked');
    assert.match(platform.stored!.state.error!, /Worker output rejected/);
    assert.equal(platform.stored!.state.evidence.filter(item => item.stage === 'review').length, 1);
    assert.deepEqual(platform.feedbackEvents, []);
  }
});

test('triage cannot authorize a protected or immutable repair, even with a valid report binding', async () => {
  for (const path of ['.github/workflows/ci.yml', 'test/immutable.test.ts']) {
    const { platform, controller, triage } = await beforePublication();
    platform.immutableTests.push('test/immutable.test.ts');
    platform.threads = [{ ...thread(1), path }];
    await controller.tick(123);
    triage([verdict('F1', 'fix')]);
    await controller.tick(123);
    assert.match(platform.stored!.state.error!, /Protected file|immutable/);
    assert.deepEqual(platform.feedbackEvents, []);
  }
});

test('outside pushes discard feedback before collection or while a job is active', async () => {
  for (const when of ['before', 'triage', 'repair']) {
    const { platform, controller, triage } = await beforePublication();
    platform.threads = [thread(1)];
    if (when !== 'before') {
      await controller.tick(123);
      if (when === 'repair') {
        triage([verdict('F1', 'fix')]);
        await controller.tick(123);
      }
      platform.runs.set(platform.stored!.state.job!.id, { id: 50, status: 'in_progress', conclusion: null, url: 'run' });
    }
    platform.head = 'd'.repeat(40);
    await controller.tick(123);
    const stopped = platform.stored!.state;
    assert.equal(stopped.phase, 'pr_open');
    assert.deepEqual(stopped.prFeedback!.findings, []);
    assert.deepEqual(stopped.prFeedback!.verdicts, []);
    assert.equal(stopped.feedback, '');
    assert.equal(stopped.job, undefined);
    assert.match(platform.outputs.get('status')!, /head changed.+discarded/);
    assert.deepEqual(platform.cancelled, when === 'before' ? [] : [50]);
    assert.equal(platform.responses.size, 0);
    assert.equal(platform.changed, 2);
    assert.doesNotMatch(platform.outputs.get('status')!, /address r2/);
    platform.reply('/sdlc address r2');
    await controller.tick(123);
    assert.match(platform.outputs.get('comment:2')!, /head changed/);
    assert.equal(platform.stored!.state.prFeedback!.round, 1);
  }
});

test('an outside push before a manual round is visible in status and consumes no round', async () => {
  const { platform, controller } = await beforePublication({ autoRound: false });
  await controller.tick(123);
  platform.head = 'd'.repeat(40);
  platform.reply('/sdlc address r1');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:2')!, /head changed/);
  assert.match(platform.outputs.get('status')!, /head changed/);
  assert.doesNotMatch(platform.outputs.get('status')!, /address r1/);
  assert.equal(platform.stored!.state.prFeedback, undefined);
  assert.equal(platform.polls, 0);
});

test('a PR that changes during source collection cannot start a stale triage job', async () => {
  const { platform, controller } = await beforePublication();
  const sequence = platform.stored!.state.sequence;
  platform.copilotThreads = async function* () {
    yield thread(1);
    platform.head = 'd'.repeat(40);
  };
  await controller.tick(123);
  assert.equal(platform.stored!.state.sequence, sequence);
  assert.equal(platform.stored!.state.job, undefined);
  assert.deepEqual(platform.stored!.state.prFeedback!.findings, []);
  assert.match(platform.outputs.get('status')!, /head changed/);
  assert.doesNotMatch(platform.outputs.get('status')!, /address r2/);
});

test('a PR that changes while the triage result is being read gets no draft transition or replies', async () => {
  for (const result of ['fix', 'decline'] as const) {
    const { platform, controller, triage } = await beforePublication();
    platform.threads = [thread(1)];
    await controller.tick(123);
    triage([verdict('F1', result)]);
    const read = platform.report.bind(platform);
    platform.report = async run => {
      platform.head = 'd'.repeat(40);
      return read(run);
    };
    await controller.tick(123);
    assert.deepEqual(platform.feedbackEvents, []);
    assert.equal(platform.outputs.has('feedback:r1'), false);
    assert.match(platform.outputs.get('status')!, /head changed/);
    assert.equal(platform.stored!.state.phase, 'pr_open');
    assert.equal(platform.stored!.state.job, undefined);
  }
});

test('closed and merged PRs and a changed trusted revision interrupt a feedback job before collection', async () => {
  for (const phase of ['cancelled', 'merged', 'blocked']) {
    const { platform, controller } = await beforePublication();
    platform.threads = [thread(1)];
    await controller.tick(123);
    const job = platform.stored!.state.job!;
    platform.runs.set(job.id, { id: 99, status: 'in_progress', conclusion: null, url: 'run' });
    if (phase === 'blocked') {
      platform.trustedChange = true;
      platform.baselineSha = 'b'.repeat(40);
    } else platform.disposition = phase === 'merged' ? 'merged' : 'closed';
    await controller.tick(123);
    assert.equal(platform.stored!.state.phase, phase);
    assert.equal(platform.stored!.state.job, undefined);
    assert.equal(platform.stored!.state.pendingCosts![0]!.job.id, job.id);
    assert.deepEqual(platform.cancelled, [99]);
    assert.deepEqual(platform.feedbackEvents, []);
    assert.doesNotMatch(platform.outputs.get('status')!, /\/sdlc (amend|revise)/);
  }
});

async function beforeFeedbackReady() {
  const { platform, controller, triage } = await beforePublication();
  platform.threads = [thread(1)];
  await controller.tick(123);
  triage([verdict('F1', 'fix')]);
  await controller.tick(123);
  platform.finish({ changes: [{ path: 'apps/feature.ts', content: 'Fixed' }] });
  await controller.tick(123);
  for (const stage of gates) {
    platform.finish();
    if (stage !== 'review') await controller.tick(123);
  }
  return { platform, controller };
}

test('an interrupted ready rollback must restore the draft before discarding the round', async () => {
  const { platform, controller } = await beforeFeedbackReady();
  const setDraft = platform.setDraft.bind(platform);
  platform.setDraft = async (pull, draft) => {
    assert.equal(draft, false);
    await setDraft(pull, draft);
    platform.head = 'd'.repeat(40);
    throw new RetryablePlatformError('Draft rollback unavailable');
  };
  await assert.rejects(controller.tick(123), /Draft rollback unavailable/);
  assert.equal(platform.draft, false);
  const restart = new Controller(platform, controller.policy, controller.clock);
  platform.patch(state => { state.prFeedback!.pendingReady!.pullId = 'PR_other'; });
  await assert.rejects(restart.tick(123), /does not match the repaired PR/);
  platform.patch(state => { state.prFeedback!.pendingReady!.pullId = 'PR_126'; });
  platform.setDraft = async () => { throw new RetryablePlatformError('Still unavailable'); };
  await assert.rejects(restart.tick(123), /Still unavailable/);
  assert.equal(platform.stored!.state.prFeedback!.status, 'replying');
  assert.equal(platform.stored!.state.prFeedback!.findings.length, 1);
  platform.setDraft = async () => {};
  await assert.rejects(restart.tick(123), /draft rollback was not confirmed/);
  platform.setDraft = setDraft;
  await restart.tick(123);
  await restart.tick(123);
  assert.equal(platform.draft, true);
  assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready', 'draft']);
  assert.equal(platform.stored!.state.prFeedback!.status, 'done');
  assert.deepEqual(platform.stored!.state.prFeedback!.findings, []);
  assert.match(platform.outputs.get('status')!, /head changed.+discarded/);
});

test('an outside push after confirmed readiness does not roll back a completed transition', async () => {
  const { platform, controller } = await beforeFeedbackReady();
  platform.loseReply = true;
  await assert.rejects(controller.tick(123), /Lost feedback reply/);
  platform.head = 'd'.repeat(40);
  await controller.tick(123);
  assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready', 'reply:T1']);
  assert.equal(platform.stored!.state.prFeedback!.status, 'done');
});

test('a lost ready response on the gated commit does not repeat the transition', async () => {
  const { platform, controller } = await beforeFeedbackReady();
  const setDraft = platform.setDraft.bind(platform);
  platform.setDraft = async (pull, draft) => {
    await setDraft(pull, draft);
    throw new RetryablePlatformError('Lost ready response');
  };
  await assert.rejects(controller.tick(123), /Lost ready response/);
  await controller.tick(123);
  assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready', 'reply:T1', 'resolve:T1']);
  assert.equal(platform.stored!.state.prFeedback!.pendingReady, undefined);
});

test('a failed reopen after a push during resolution is retried before discard, without another reply', async () => {
  const { platform, controller } = await beforeFeedbackReady();
  const respond = platform.respondToThread.bind(platform);
  platform.respondToThread = async (state, thread, body, resolve, beforeReopen) => {
    await respond(state, thread, body, resolve, beforeReopen);
    platform.head = 'd'.repeat(40);
    await beforeReopen();
    throw new RetryablePlatformError('Reopen unavailable');
  };
  await assert.rejects(controller.tick(123), /Reopen unavailable/);
  assert.ok(platform.resolutions.has('T1'));
  platform.patch(state => { state.prFeedback!.pendingReopen!.commentId = 2; });
  await assert.rejects(controller.tick(123), /does not belong to this feedback round/);
  platform.patch(state => { state.prFeedback!.pendingReopen!.commentId = 1; });
  await controller.tick(123);
  await controller.tick(123);
  assert.equal(platform.resolutions.size, 0);
  assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready', 'reply:T1', 'resolve:T1', 'reopen:T1']);
  assert.equal(platform.stored!.state.prFeedback!.status, 'done');
  assert.equal(platform.stored!.state.prFeedback!.pendingReopen, undefined);
});

test('a lost push and reply acknowledgement resume the same gated round without repeating mutations', async () => {
  const { platform, controller, triage } = await beforePublication();
  platform.threads = [thread(1), thread(2)];
  await controller.tick(123);
  triage([verdict('F1', 'fix'), verdict('F2', 'decline')]);
  await controller.tick(123);
  platform.finish({ changes: [{ path: 'apps/feature.ts', content: 'Fixed' }] });
  platform.losePush = true;
  await assert.rejects(controller.tick(123), /Lost feedback push/);
  assert.equal(platform.stored!.state.prFeedback!.pendingPush!.sha, platform.head);
  await controller.tick(123);
  assert.equal(platform.stored!.state.prFeedback!.pendingPush, undefined);
  for (const stage of gates) {
    platform.finish();
    if (stage !== 'review') await controller.tick(123);
  }
  platform.loseReply = true;
  await assert.rejects(controller.tick(123), /Lost feedback reply/);
  assert.equal(platform.stored!.state.prFeedback!.status, 'replying');
  platform.loseReply = false;
  await controller.tick(123);
  await controller.tick(123);
  assert.deepEqual(platform.feedbackEvents, ['draft', 'push', 'publish', 'ready', 'reply:T1', 'resolve:T1', 'reply:T2']);
  assert.equal(platform.stored!.state.prFeedback!.status, 'done');
  assert.equal(platform.stored!.state.prFeedback!.fingerprints.length, 2);
});

test('a structured gate repair uses the remaining repair budget, then requires a writer and all six gates again', async () => {
  const { platform, controller, triage } = await beforePublication({ resolveFixedBotThreads: false });
  controller.policy.maxRepairs = 1;
  platform.threads = [thread(1), thread(2)];
  await controller.tick(123);
  triage([verdict('F1', 'fix'), verdict('F2', 'duplicate', 'F1')]);
  await controller.tick(123);
  const repair = async (content: string) => {
    assert.equal(platform.stored!.state.job!.stage, 'code');
    platform.finish({ changes: [{ path: 'apps/feature.ts', content }] });
    await controller.tick(123);
  };
  const reject = async () => {
    assert.equal(platform.stored!.state.job!.stage, 'scan');
    platform.finish({ outcome: 'changes_requested', summary: 'Repair the candidate', blocker: {
      category: 'candidate_defect', scope: 'repository', paths: ['apps/feature.ts'], constraint: 'Scan failed',
      diagnostics: [{ tool: 'codeql', message: 'Line 12' }], remedies: ['Correct the feature'] } }, 'failure');
    await controller.tick(123);
  };
  await repair('Triage repair');
  await reject();
  assert.equal(platform.stored!.state.repairs, 1);
  await repair('Gate repair');
  await reject();
  assert.equal(platform.stored!.state.phase, 'blocked');
  assert.equal(platform.stored!.state.resumePhase, 'coding');
  assert.ok(platform.draft);
  assert.equal(platform.published, 1);
  assert.equal(platform.responses.size, 0);
  assert.match(platform.outputs.get('status')!, /retry/);
  platform.reply('/sdlc retry');
  await controller.tick(123);
  assert.equal(platform.stored!.state.phase, 'blocked');
  platform.reply('/sdlc retry', 'maintainer');
  await controller.tick(123);
  assert.match(platform.stored!.state.job!.feedback, /Line 12/);
  await repair('Writer-authorized repair');
  for (const stage of gates) {
    assert.equal(platform.stored!.state.job!.stage, stage);
    platform.finish();
    await controller.tick(123);
  }
  assert.equal(platform.stored!.state.recoveries!.at(-1)!.status, 'resolved');
  assert.equal(platform.stored!.state.phase, 'pr_open');
  assert.equal(platform.published, 2);
  assert.equal(platform.responses.size, 2);
  assert.equal(platform.resolutions.size, 0);
  assert.equal(platform.feedbackEvents.filter(event => event === 'draft').length, 1);
});

test('a structured blocker cannot start baseline maintenance or amend the approved plan during a round', async () => {
  for (const category of ['candidate_defect', 'approval_conflict', 'capability_gap'] as const) {
    const { platform, controller, triage } = await beforePublication();
    platform.threads = [thread(1)];
    await controller.tick(123);
    triage([verdict('F1', 'fix')]);
    await controller.tick(123);
    platform.finish({ changes: [{ path: 'apps/feature.ts', content: 'Repair' }] });
    await controller.tick(123);
    platform.finish({ outcome: 'changes_requested', blocker: { category, scope: 'repository',
      paths: ['package-lock.json'], constraint: 'Cannot change a protected dependency',
      diagnostics: [], remedies: ['Handle separately'] } }, 'failure');
    await controller.tick(123);
    platform.reply('/sdlc retry', 'maintainer');
    await controller.tick(123);
    assert.match(platform.outputs.get('comment:2')!, /cannot change its authority/);
    assert.equal(platform.stored!.state.phase, 'blocked');
    assert.equal(platform.stored!.state.amendment, undefined);
    assert.equal(platform.stored!.state.job, undefined);
    assert.deepEqual(platform.feedbackEvents, ['draft', 'push']);
  }
});

test('an empty repair and exhausted job or gate budgets cannot complete feedback or send replies', async () => {
  for (const budget of ['empty', 'jobs', 'repairs']) {
    const { platform, controller, triage } = await beforePublication();
    platform.threads = [thread(1)];
    if (budget === 'jobs') controller.policy.maxJobs = platform.stored!.state.sequence;
    await controller.tick(123);
    if (budget !== 'jobs') {
      triage([verdict('F1', 'fix')]);
      await controller.tick(123);
      platform.finish({ changes: budget === 'empty' ? [] : [{ path: 'apps/feature.ts', content: 'Proposed fix' }] });
      await controller.tick(123);
      if (budget === 'repairs') {
        controller.policy.maxRepairs = 0;
        platform.finish({ outcome: 'changes_requested', summary: 'Needs another repair' });
        await controller.tick(123);
        assert.equal(platform.stored!.state.resumePhase, 'coding');
        assert.equal(platform.stored!.state.repairs, 1);
      }
      assert.ok(platform.draft);
    }
    assert.equal(platform.stored!.state.phase, 'blocked');
    assert.equal(platform.published, 1);
    assert.equal(platform.responses.size, 0);
    if (budget === 'repairs') {
      platform.reply('/sdlc retry', 'maintainer');
      await controller.tick(123);
      assert.equal(platform.stored!.state.job!.feedback, 'Needs another repair');
    }
  }
});

test('a PR that loses controller ownership refuses address while idle and blocks an active round until a writer retries', async () => {
  const { platform, controller, triage } = await beforePublication({ autoRound: false });
  await controller.tick(123);
  platform.owned = false;
  await controller.tick(123);
  assert.match(platform.outputs.get('status')!, /original controller-owned feature PR/);
  assert.doesNotMatch(platform.outputs.get('status')!, /address r1/);
  platform.reply('/sdlc address r1');
  await controller.tick(123);
  assert.match(platform.outputs.get('comment:2')!, /original controller-owned feature PR/);
  assert.equal(platform.stored!.state.prFeedback, undefined);
  assert.equal(platform.polls, 0);
  platform.owned = true;
  platform.threads = [thread(1)];
  platform.reply('/sdlc address r1');
  await controller.tick(123);
  const job = platform.stored!.state.job!;
  const run = { id: 99, status: 'in_progress', conclusion: null, url: 'run' };
  platform.runs.set(job.id, run);
  platform.owned = false;
  await controller.tick(123);
  const blocked = platform.stored!.state;
  assert.deepEqual([blocked.phase, blocked.resumePhase, blocked.job], ['blocked', 'triaging', undefined]);
  assert.equal(blocked.prFeedback!.findings.length, 1);
  assert.deepEqual(platform.cancelled, [run.id]);
  assert.match(platform.outputs.get('status')!, /controller-owned[\s\S]+\/sdlc retry/);
  platform.runs.set(job.id, { ...run, status: 'completed', conclusion: 'cancelled' });
  await controller.tick(123);
  const version = platform.version;
  await controller.tick(123);
  assert.equal(platform.version, version);
  platform.owned = true;
  platform.reply('/sdlc retry', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.purpose, 'pr_feedback');
  triage([verdict('F1', 'decline')]);
  await controller.tick(123);
  assert.equal(platform.stored!.state.prFeedback!.status, 'done');
  assert.deepEqual(platform.feedbackEvents, ['reply:T1']);
});

test('a pending Copilot review request keeps an earlier review of the same head from completing the round', async () => {
  for (const settles of [true, false]) {
    const { platform, controller, advance } = await beforePublication({ sources: ['copilot_review'] });
    platform.reviewPending = true;
    platform.threads = [thread(1)];
    await controller.tick(123);
    assert.equal(platform.stored!.state.prFeedback!.status, 'waiting');
    assert.equal(platform.reviewRequests, 0);
    if (settles) platform.reviewPending = false;
    else advance(60);
    await controller.tick(123);
    const round = platform.stored!.state.prFeedback!;
    assert.equal(round.findings.length, settles ? 1 : 0);
    assert.deepEqual(round.missingSources, settles ? [] : ['copilot_review']);
    assert.equal(round.status, settles ? 'triaging' : 'done');
  }
});

test('a Copilot polling failure waits for the deadline, then leaves only that source incomplete', async () => {
  const { platform, controller, advance } = await beforePublication({}, [advisory]);
  platform.reviewFailure = Object.assign(new Error('Service unavailable'), { status: 503 });
  await assert.rejects(controller.tick(123), /Service unavailable/);
  assert.equal(platform.stored!.state.prFeedback!.status, 'waiting');
  advance(60);
  platform.reviewFailure = new TypeError('Unexpected defect');
  await assert.rejects(controller.tick(123), /Unexpected defect/);
  platform.reviewFailure = Object.assign(new Error('Service unavailable'), { status: 503 });
  await controller.tick(123);
  const round = platform.stored!.state.prFeedback!;
  assert.deepEqual(round.missingSources, ['copilot_review']);
  assert.deepEqual(round.findings.map(item => item.source), ['pipeline_codeql']);
  assert.equal(platform.stored!.state.phase, 'triaging');
});

test('a deleted or changed Copilot thread is skipped so the other replies finish the round', async () => {
  const { platform, controller, triage } = await beforePublication();
  platform.threads = [thread(1), thread(2)];
  await controller.tick(123);
  platform.deletedThreads.add('T1');
  triage([verdict('F1', 'decline'), verdict('F2', 'decline')]);
  await controller.tick(123);
  const round = platform.stored!.state.prFeedback!;
  assert.equal(round.status, 'done');
  assert.deepEqual([round.skippedThreadIds, round.repliedThreadIds], [['T1'], ['T2']]);
  assert.deepEqual(platform.feedbackEvents, ['reply:T2']);
  assert.match(platform.outputs.get('status')!, /1 Copilot thread\(s\) that were deleted or changed/);
});

test('a feedback gate repair exhausted by the attempt limit is still a writer-retryable coding step', async () => {
  const { platform, controller, triage } = await beforePublication();
  controller.policy.maxRepairs = 3;
  platform.threads = [thread(1)];
  await controller.tick(123);
  triage([verdict('F1', 'fix')]);
  await controller.tick(123);
  for (const content of ['Triage repair', 'First gate repair', 'Second gate repair']) {
    assert.equal(platform.stored!.state.job!.stage, 'code');
    platform.finish({ changes: [{ path: 'apps/feature.ts', content }] });
    await controller.tick(123);
    platform.finish({ outcome: 'changes_requested', summary: 'Repair the candidate', blocker: {
      category: 'candidate_defect', scope: 'repository', paths: ['apps/feature.ts'], constraint: 'Scan failed',
      diagnostics: [{ tool: 'codeql', message: 'Line 12' }], remedies: ['Correct the feature'] } }, 'failure');
    await controller.tick(123);
  }
  const blocked = platform.stored!.state;
  assert.equal(blocked.recoveries!.at(-1)!.status, 'exhausted');
  assert.ok(blocked.repairs < controller.policy.maxRepairs);
  assert.deepEqual([blocked.phase, blocked.resumePhase], ['blocked', 'coding']);
  assert.match(platform.outputs.get('status')!, /\/sdlc retry/);
  platform.reply('/sdlc retry', 'maintainer');
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.stage, 'code');
  assert.equal(platform.published, 1);
});

test('processed command events do not accumulate beyond the surviving comments', async () => {
  const { platform, controller } = await planned();
  platform.reply('/sdlc pause');
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.processedEvents, ['comment:1']);
  platform.messages = [{ id: 7, body: '/sdlc resume', actor: 'maintainer', human: true, createdAt: '2026-09-08T12:00:00Z' }];
  await controller.tick(123);
  assert.deepEqual(platform.stored!.state.processedEvents, ['comment:7']);
  assert.equal(platform.stored!.state.phase, 'awaiting_approval');
});

test('task issues are linked once rather than on every reconciliation', async () => {
  const { platform, controller } = await coding();
  assert.equal(platform.linked, 1);
  assert.equal(platform.stored!.state.tasksLinked, true);
  platform.finish({ changes: [{ path: 'feature.txt', content: 'First' }] });
  await controller.tick(123);
  assert.equal(platform.stored!.state.job!.taskId, 'second');
  assert.equal(platform.linked, 1);
});