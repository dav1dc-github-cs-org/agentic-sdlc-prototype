import { z } from 'zod';
import type { Lifecycle } from './lifecycle.ts';

export const shaSchema = z.string().regex(/^[a-f0-9]{40}$/);
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const numberSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const repositorySchema = z.string().max(200).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
// Numeric repository IDs survive renames and transfers; the name is recorded so drift is detected, not followed.
export const targetRefSchema = z.object({ id: numberSchema, repository: repositorySchema }).strict();
const modelSelectorSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/)
  .refine(model => model.trim() === model);
const modelSchema = modelSelectorSchema.refine(model => !['auto', 'unknown'].includes(model.toLowerCase()));
// Validation must never rewrite stored text: persisted plan hashes are computed over the exact body.
const text = z.string().min(1).regex(/\S/);
const taskIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const dependencyFileSchema = z.object({
  path: text.max(240), archivePath: text.max(240), sha256: hashSchema,
  role: z.enum(['runtime', 'types', 'license']),
}).strict();
export const dependencySchema = z.object({
  id: taskIdSchema,
  package: z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/),
  license: text.max(100),
  variants: z.array(z.object({
    version: z.string().max(80).regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/),
    files: z.array(dependencyFileSchema).min(1).max(30),
  }).strict()).min(1).max(3),
}).strict();
export type Dependency = z.infer<typeof dependencySchema>;
export const integrationResolutionSchema = z.object({
  path: text.max(240), baseSha: shaSchema.nullable(), sourceSha: shaSchema.nullable(), targetSha: shaSchema.nullable(),
  content: z.string().max(16000).nullable(),
}).strict();
export type IntegrationResolution = z.infer<typeof integrationResolutionSchema>;
export const planPolicySchema = z.object({
  allowTaskSplits: z.boolean(),
  vendorSecurityPatches: z.array(text.max(240)).max(30),
  dependencies: z.array(dependencySchema).max(6),
  requirements: z.array(z.object({ id: z.string().regex(/^REQ-\d{3}$/), text: text.max(1000) }).strict()).max(100).optional(),
  decisionGrants: z.array(z.object({
    id: z.string().regex(/^DEC-\d{3}$/),
    question: text.max(1000),
    options: z.array(z.object({ id: taskIdSchema, description: text.max(1000) }).strict()).min(2).max(6),
    selectionCriteria: z.array(text.max(500)).min(1).max(6),
    requirementIds: z.array(z.string().regex(/^REQ-\d{3}$/)).max(20).optional(),
  }).strict()).max(10).optional(),
  integrationResolutions: z.array(integrationResolutionSchema).max(10).optional(),
}).strict().superRefine((policy, context) => {
  if (JSON.stringify(policy).length > 16000) context.addIssue({ code: 'custom', message: 'Plan permission budget exceeded' });
  const grants = policy.decisionGrants ?? [];
  if (new Set(grants.map(grant => grant.id)).size !== grants.length) {
    context.addIssue({ code: 'custom', path: ['decisionGrants'], message: 'Decision grant IDs must be unique' });
  }
  for (const [index, grant] of grants.entries()) {
    if (new Set(grant.options.map(option => option.id)).size !== grant.options.length) {
      context.addIssue({ code: 'custom', path: ['decisionGrants', index, 'options'], message: 'Decision option IDs must be unique' });
    }
    if (grant.requirementIds && (!policy.requirements ||
        grant.requirementIds.some(id => !policy.requirements!.some(requirement => requirement.id === id)))) {
      context.addIssue({ code: 'custom', path: ['decisionGrants', index, 'requirementIds'],
        message: 'Decision grants must reference declared requirements' });
    }
    if (grant.requirementIds && new Set(grant.requirementIds).size !== grant.requirementIds.length) {
      context.addIssue({ code: 'custom', path: ['decisionGrants', index, 'requirementIds'],
        message: 'Decision grant requirement IDs must be unique' });
    }
  }
});
export type PlanPolicy = z.infer<typeof planPolicySchema>;
export const planSchema = z.object({ version: numberSchema, body: text.max(24000), hash: hashSchema,
  policy: planPolicySchema.optional() }).strict();
export const stepSchema = z.object({ id: taskIdSchema, description: text.max(2000),
  acceptanceIndexes: z.array(z.number().int().min(0).max(11)).min(1).max(12) }).strict();
export const stageSchema = z.enum(['research', 'decompose', 'code', 'scan', 'security', 'test', 'validate', 'document', 'review', 'integrate', 'maintain']);
export const phaseSchema = z.enum([
  'researching', 'awaiting_approval', 'decomposing', 'coding', 'scanning', 'security',
  'testing', 'validating', 'documenting', 'reviewing', 'publishing', 'pr_open', 'merged', 'blocked', 'paused', 'cancelled',
  'amending', 'awaiting_amendment', 'integrating',
  'preflighting',
  'maintaining', 'triaging',
]);

export const taskSchema = z.object({
  id: taskIdSchema,
  title: text.max(160), description: text.max(6000),
  acceptance: z.array(text.max(1000)).min(1).max(12),
  dependsOn: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)).max(12),
  requirementIds: z.array(z.string().regex(/^REQ-\d{3}$/)).max(100).optional(),
}).strict();

export const changeSchema = z.object({
  path: text.max(240), content: z.string().max(512_000).nullable(),
}).strict();
export type Change = z.infer<typeof changeSchema>;

const tokenCountSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable();
const modelUsageSchema = z.object({
  model: modelSchema, requests: numberSchema.max(1_000_000),
  inputTokens: tokenCountSchema, outputTokens: tokenCountSchema,
  cacheReadTokens: tokenCountSchema, cacheWriteTokens: tokenCountSchema,
}).strict();
const tokenUsageSchema = z.object({
  status: z.enum(['available', 'partial', 'unavailable']),
  models: z.array(modelUsageSchema).max(20),
}).strict().refine(usage => new Set(usage.models.map(item => item.model)).size === usage.models.length,
  'Duplicate model token usage').refine(usage => usage.status === 'unavailable' ? usage.models.length === 0 : usage.models.length > 0,
  'Token availability does not match observations').refine(usage => usage.status !== 'available' || usage.models.every(model =>
    [model.inputTokens, model.outputTokens, model.cacheReadTokens, model.cacheWriteTokens].every(value => value !== null)),
  'Available token usage contains unknown counts');

// Written by a workflow post-step, not by the agent, so the agent cannot forge its own cost.
export const costSchema = z.object({
  credits: z.number().min(0).max(100_000).finite().nullable(),
  preempted: z.boolean().nullable(),
  creditLimit: numberSchema.max(10_000).optional(),
  models: z.array(modelSchema).max(20).optional(),
  requestedModel: modelSelectorSchema.optional(),
  tokenUsage: tokenUsageSchema.optional(),
}).strict();
export type Cost = z.infer<typeof costSchema>;

export const blockerSchema = z.object({
  category: z.enum(['transient', 'candidate_defect', 'incomplete_work', 'approval_conflict', 'decision_required',
    'capability_gap', 'baseline_defect', 'unsafe_output']),
  scope: z.enum(['task', 'repository']),
  paths: z.array(text.max(240)).max(30),
  constraint: text.max(2000),
  diagnostics: z.array(z.object({
    tool: z.enum(['codeql', 'tests', 'audit', 'secrets', 'platform', 'policy']),
    message: text.max(2000),
    ruleId: text.max(160).optional(),
    path: text.max(240).optional(),
    line: numberSchema.optional(),
  }).strict()).max(20),
  remedies: z.array(text.max(1000)).min(1).max(6),
}).strict();
export type Blocker = z.infer<typeof blockerSchema>;
export const delegatedDecisionSchema = z.object({
  grantId: z.string().regex(/^DEC-\d{3}$/),
  optionId: taskIdSchema,
  rationale: text.max(2000),
  evidence: z.array(text.max(1000)).min(1).max(6),
}).strict();
export type DelegatedDecision = z.infer<typeof delegatedDecisionSchema>;

export const coverageNumbersSchema = z.object({
  lines: z.number().finite().min(0).max(100), branches: z.number().finite().min(0).max(100),
}).strict();

const jobIdSchema = z.string().regex(/^\d+-\d+$/);
const feedbackSourceSchema = z.enum(['copilot_review', 'pipeline_codeql']);
const roundSchema = numberSchema.max(10);
export const maxFindings = 30;
export const maxFindingChars = 24_000;
const prFeedbackPolicySchema = z.object({
  autoRound: z.boolean(),
  sources: z.array(feedbackSourceSchema).min(1).max(2).refine(sources => new Set(sources).size === sources.length,
    'Feedback sources must be unique'),
  maxRounds: roundSchema, settleMinutes: numberSchema.max(1440).default(60), resolveFixedBotThreads: z.boolean(),
}).strict();

const location = { path: text.max(240), line: numberSchema.optional() };
const advisoryFields = {
  ruleId: text.max(160), level: text.max(32).refine(value => value !== 'error'), securitySeverity: z.number().finite().lt(7),
};
export const advisoriesSchema = z.object({
  diagnostics: z.array(z.object({ ...location, ...advisoryFields, message: text.max(2000) }).strict()).max(maxFindings),
  omitted: z.number().int().nonnegative(),
}).strict().refine(value => JSON.stringify(value.diagnostics).length <= maxFindingChars, 'Advisory budget exceeded');
export type Advisories = z.infer<typeof advisoriesSchema>;

const threadIdSchema = z.string().regex(/^[A-Za-z0-9_=-]{1,200}$/);
const threadSchema = z.object({ id: threadIdSchema, commentId: numberSchema }).strict();
export type FeedbackThread = z.infer<typeof threadSchema>;
const findingIdSchema = z.string().regex(/^F([1-9]|[12]\d|30)$/);
const findingFields = { id: findingIdSchema, fingerprint: hashSchema, ...location, text: text.max(4000) };
export const findingSchema = z.discriminatedUnion('source', [
  z.object({ ...findingFields, source: z.literal('copilot_review'), threads: z.array(threadSchema).min(1).max(maxFindings) }).strict(),
  z.object({ ...findingFields, source: z.literal('pipeline_codeql'), ...advisoryFields,
    scanJobId: jobIdSchema, runId: numberSchema }).strict(),
]);
export type Finding = z.infer<typeof findingSchema>;
const verdictSchema = z.object({
  id: findingIdSchema, verdict: z.enum(['fix', 'decline', 'out_of_scope', 'duplicate']),
  rationale: text.max(1000), evidence: z.array(text.max(1000)).min(1).max(4), duplicateOf: findingIdSchema.optional(),
}).strict().refine(item => (item.verdict === 'duplicate') === (item.duplicateOf !== undefined),
  'Only duplicate verdicts require a reference');
export type Verdict = z.infer<typeof verdictSchema>;

const prFeedbackSchema = z.object({
  round: roundSchema, status: z.enum(['waiting', 'triaging', 'repairing', 'replying', 'done']),
  headSha: shaSchema, planHash: hashSchema, startedAt: z.iso.datetime(),
  trigger: z.union([z.literal('auto'), z.object({ actor: text.max(100), commentId: numberSchema, at: z.iso.datetime() }).strict()]),
  reviewRequest: z.enum(['pending', 'unavailable']).optional(),
  missingSources: z.array(feedbackSourceSchema).max(2),
  omitted: z.number().int().nonnegative(),
  alreadyAddressed: z.array(z.object({ round: roundSchema, count: numberSchema }).strict()).max(10),
  findings: z.array(findingSchema).max(maxFindings).refine(items => JSON.stringify(items).length <= maxFindingChars &&
    items.reduce((n, item) => n + (item.source === 'copilot_review' ? item.threads.length : 1), 0) <= maxFindings,
  'Feedback finding budget exceeded'),
  findingsHash: hashSchema.optional(), verdicts: z.array(verdictSchema).max(maxFindings),
  triageJobId: jobIdSchema.optional(), repairJobId: jobIdSchema.optional(), repairedSha: shaSchema.optional(),
  pendingPush: z.object({ jobId: jobIdSchema, sha: shaSchema }).strict().optional(),
  pendingReady: z.object({ pullId: text.max(200), sha: shaSchema }).strict().optional(),
  pendingReopen: threadSchema.optional(),
  repliedThreadIds: z.array(threadIdSchema).max(maxFindings), resolvedThreadIds: z.array(threadIdSchema).max(maxFindings),
  skippedThreadIds: z.array(threadIdSchema).max(maxFindings).optional(),
  fingerprints: z.array(z.object({ fingerprint: hashSchema, round: roundSchema }).strict()).max(10 * maxFindings),
}).strict();
export type PrFeedback = z.infer<typeof prFeedbackSchema>;

const reportObjectSchema = z.object({
  jobId: jobIdSchema,
  inputSha: shaSchema,
  outcome: z.enum(['pass', 'changes_requested', 'blocked']),
  summary: text.max(12000),
  blocker: blockerSchema.optional(),
  decision: delegatedDecisionSchema.optional(),
  plan: text.max(24000).optional(),
  planPolicy: planPolicySchema.optional(),
  split: z.array(stepSchema).min(2).max(12).optional(),
  integrationHash: hashSchema.optional(),
  baselineCoverage: coverageNumbersSchema.optional(),
  advisories: advisoriesSchema.optional(),
  findingsHash: hashSchema.optional(),
  verdicts: z.array(verdictSchema).min(1).max(maxFindings).optional(),
  maintenanceChanges: z.array(changeSchema).min(1).max(30).optional(),
  tasks: z.array(taskSchema).max(12).optional(),
  changes: z.array(changeSchema).max(60).default([]),
}).strict();
// Only the deterministic check result measures a baseline; an agent cannot report numbers for its successors.
export const workerReportSchema = reportObjectSchema.omit({
  jobId: true, inputSha: true, changes: true, baselineCoverage: true, advisories: true, findingsHash: true,
});
export const reportSchema = reportObjectSchema.refine(report => report.outcome !== 'pass' || report.blocker === undefined,
  'Passing reports cannot contain unresolved blockers').refine(report => report.split === undefined ||
    report.outcome === 'blocked' && report.blocker?.category === 'incomplete_work', 'Splits require an incomplete-work blocker')
  .refine(report => report.baselineCoverage === undefined || report.outcome === 'pass',
    'Baseline coverage requires a passing check result')
  .refine(report => report.decision === undefined ||
    report.outcome === 'blocked' && report.blocker?.category === 'decision_required',
  'Delegated decisions require a blocked report with a decision-required blocker')
  .refine(report => report.decision === undefined || report.changes.length === 0,
    'Delegated decisions cannot include code or test changes');
export type Report = z.infer<typeof reportSchema>;

export const policySchema = z.object({
  label: z.literal('agentic-SDLC'),
  stateBranch: z.literal('sdlc-state'),
  maxTasks: numberSchema.max(12), maxRepairs: z.number().int().min(0).max(5),
  maxJobAttempts: numberSchema.max(3), maxJobs: numberSchema.max(100),
  jobTimeoutMinutes: numberSchema.max(180), dispatchGraceMinutes: numberSchema.max(30),
  maxFiles: numberSchema.max(60), maxChangeBytes: numberSchema.max(1_000_000),
  maxJobCredits: numberSchema.max(10_000),
  preflight: z.boolean().optional(),
  prFeedback: prFeedbackPolicySchema.optional(),
  protectedPaths: z.array(text).min(1), testPaths: z.array(text).min(1),
  sourcePaths: z.array(text).min(1), docsPaths: z.array(text).min(1),
  coverage: z.object({
    lines: z.number().min(1).max(100), branches: z.number().min(1).max(100),
    maxDrop: z.number().min(0).max(5),
  }).strict(),
}).strict();
export type Policy = z.infer<typeof policySchema>;

export function resolvePolicy(input: unknown, creditLimit?: string): Policy {
  const policy = policySchema.parse(input);
  if (creditLimit === undefined || creditLimit === '') return policy;
  const maxJobCredits = policySchema.shape.maxJobCredits.safeParse(Number(creditLimit));
  if (!maxJobCredits.success || String(maxJobCredits.data) !== creditLimit) {
    throw new Error('SDLC_AIC_CREDIT_LIMIT must be a whole number between 1 and 10000');
  }
  return { ...policy, maxJobCredits: maxJobCredits.data };
}

const intakeEventSchema = z.object({
  action: z.literal('labeled'),
  label: z.object({ name: z.string() }).passthrough(),
  sender: z.object({ login: text.max(100), type: z.literal('User') }).passthrough(),
  issue: z.object({
    number: numberSchema, title: text.max(256), body: z.string().max(65536).nullable(),
    user: z.object({ login: text.max(100) }).passthrough(),
  }).passthrough(),
}).passthrough();

export interface Intake {
  issueNumber: number;
  actor: string;
  requester: string;
  title: string;
  body: string;
}

export function parseIntakeEvent(input: unknown, label: string): Intake | undefined {
  const parsed = intakeEventSchema.safeParse(input);
  if (!parsed.success || parsed.data.label.name !== label) return undefined;
  return {
    issueNumber: parsed.data.issue.number,
    actor: parsed.data.sender.login,
    requester: parsed.data.issue.user.login,
    title: parsed.data.issue.title,
    body: parsed.data.issue.body ?? '',
  };
}

const jobSchema = z.object({
  id: jobIdSchema, stage: stageSchema,
  inputSha: shaSchema, controlSha: shaSchema, planHash: hashSchema.nullable(),
  taskId: z.string().nullable(), feedback: z.string().max(24000),
  attempt: numberSchema.max(3), createdAt: z.iso.datetime(),
  dispatchedAt: z.iso.datetime().optional(), runId: numberSchema.optional(),
  costedRun: numberSchema.optional(),
  stepId: taskIdSchema.optional(), executionHash: hashSchema.optional(),
  purpose: z.enum(['amendment', 'baseline_preflight', 'dependency_preflight', 'dependency_repair', 'pr_feedback']).optional(),
  findingsHash: hashSchema.optional(),
  probeSha: shaSchema.optional(),
}).strict();

const jobIdentitySchema = jobSchema.pick({ id: true, stage: true, inputSha: true, controlSha: true,
  planHash: true, createdAt: true, runId: true }).extend({
  taskId: jobSchema.shape.taskId.optional(), attempt: jobSchema.shape.attempt.optional(),
});
export const recoverySchema = z.object({
  id: jobSchema.shape.id, fingerprint: hashSchema, job: jobIdentitySchema,
  blocker: blockerSchema,
  action: z.enum(['retry', 'repair', 'continue', 'split', 'amend', 'maintain', 'prerequisite', 'reject']),
  status: z.enum(['active', 'waiting_approval', 'waiting_maintainer', 'exhausted', 'rejected', 'resolved']),
  resumePhase: phaseSchema,
  attempts: z.number().int().min(0).max(100),
  attemptedKeys: z.array(hashSchema).max(100),
  maintenancePr: numberSchema.optional(),
  maintenanceBase: shaSchema.optional(),
  maintenance: z.object({ changes: z.array(changeSchema).min(1).max(30), hash: hashSchema, summary: text.max(12000) }).strict().optional(),
  maintenanceAuthorization: z.object({ actor: text.max(100), commentId: numberSchema, hash: hashSchema, at: z.iso.datetime() }).strict().optional(),
  checkpoint: z.object({ job: jobIdentitySchema.extend({ stepId: jobSchema.shape.stepId, executionHash: jobSchema.shape.executionHash }),
    changes: z.array(changeSchema).max(60), summary: text.max(12000) }).strict().optional(),
}).strict();
export type Recovery = z.infer<typeof recoverySchema>;
const observedCostSchema = costSchema.extend({ runnerMs: z.number().min(0).finite() });
const acceptedUsageResultSchema = z.object({ outcome: reportSchema.shape.outcome, outputSha: shaSchema }).strict();

const spendSchema = z.object({
  runs: z.number().int().min(0), runnerMs: z.number().min(0).finite(),
  credits: z.number().min(0).finite(), nearLimit: z.number().int().min(0),
  preempted: z.number().int().min(0),
  models: z.array(modelSchema).max(2000).optional(),
}).strict();

const stateTaskSchema = taskSchema.extend({ issueNumber: numberSchema.optional(), completed: z.boolean(),
  blockedBy: jobSchema.shape.id.optional(), steps: z.array(stepSchema.extend({ completed: z.boolean() })).min(2).max(12).optional() });
const approvalSchema = z.object({ actor: text.max(100), commentId: numberSchema, planHash: hashSchema, at: z.iso.datetime() }).strict();
export const amendmentSchema = z.object({
  version: numberSchema, baseSha: shaSchema, sourceSha: shaSchema, targetSha: shaSchema, controlSha: shaSchema,
  request: text.max(60000), feedback: text.max(24000), previousPlan: planSchema, previousApproval: approvalSchema,
  tasks: z.array(stateTaskSchema).max(12), requiredMaintainer: z.boolean(),
  status: z.enum(['researching', 'awaiting_approval', 'approved', 'integrated']),
  plan: planSchema.optional(), approval: approvalSchema.optional(),
}).strict();
export type Amendment = z.infer<typeof amendmentSchema>;
const amendmentDecisionSchema = z.object({ version: numberSchema, sourceSha: shaSchema, targetSha: shaSchema,
  controlSha: shaSchema, planHash: hashSchema.optional(), decision: z.enum(['approved', 'rejected']),
  actor: text.max(100), commentId: numberSchema, at: z.iso.datetime() }).strict();
export type AmendmentDecision = z.infer<typeof amendmentDecisionSchema>;
const delegatedDecisionRecordSchema = z.object({
  grantId: z.string().regex(/^DEC-\d{3}$/), optionId: taskIdSchema,
  rationale: text.max(2000), evidence: z.array(text.max(1000)).min(1).max(6),
  job: jobIdentitySchema, decidedAt: z.iso.datetime(),
}).strict().refine(record => record.job.planHash !== null, 'Delegated decisions require an approved plan binding');

export const lifecycleSchema = z.object({
  schemaVersion: z.literal(2), issueNumber: numberSchema, target: targetRefSchema.optional(),
  requester: text.max(100), request: text.max(60000), phase: phaseSchema,
  baseSha: shaSchema, headSha: shaSchema, controlSha: shaSchema,
  baseBranch: text.max(200), branch: z.string().regex(/^agentic\/epic-\d+-v\d+$/),
  plan: planSchema.optional(),
  approval: approvalSchema.optional(),
  tasks: z.array(stateTaskSchema).max(12),
  tasksLinked: z.boolean().optional(),
  retiredTasks: z.array(numberSchema).max(120),
  job: jobSchema.optional(),
  evidence: z.array(z.object({
    stage: stageSchema, sha: shaSchema, jobId: text, runId: numberSchema, summary: text.max(12000),
    advisories: advisoriesSchema.optional(),
  }).strict()).max(100),
  processedEvents: z.array(z.string()).max(10000),
  sequence: z.number().int().min(0), repairs: z.number().int().min(0), failures: z.number().int().min(0),
  spend: spendSchema.extend({ historyComplete: z.boolean() }),
  pendingCosts: z.array(z.object({
    job: jobIdentitySchema,
    expiresAt: z.iso.datetime(),
    observed: observedCostSchema.optional(),
    acceptedResult: acceptedUsageResultSchema.optional(),
  }).strict()).max(100).refine(items => new Set(items.map(item => item.job.id)).size === items.length,
    'Duplicate pending cost job').optional(),
  usageHistory: z.array(z.object({
    job: jobIdentitySchema,
    persona: z.string().nullable(),
    observed: observedCostSchema.optional(),
    acceptedResult: acceptedUsageResultSchema.optional(),
  }).strict().refine(record => record.persona ===
    (['scan', 'validate', 'integrate'].includes(record.job.stage) ? null : `sdlc-${record.job.stage}`),
  'Usage persona does not match registered stage')).max(100)
    .refine(items => new Set(items.map(item => item.job.id)).size === items.length, 'Duplicate usage job')
    .refine(items => {
      const runs = items.flatMap(item => item.job.runId === undefined ? [] : [item.job.runId]);
      return new Set(runs).size === runs.length;
    }, 'Duplicate usage run').optional(),
  recoveries: z.array(recoverySchema).max(40).refine(items =>
    new Set(items.map(item => item.id)).size === items.length &&
    new Set(items.map(item => item.fingerprint)).size === items.length, 'Duplicate recovery record').optional(),
  retryAt: z.iso.datetime().optional(),
  dependencyChoices: z.record(taskIdSchema, z.number().int().min(0).max(2)).optional(),
  dependencyPatches: z.array(z.object({ dependencyId: taskIdSchema, path: text.max(240), upstreamSha256: hashSchema,
    patchedSha256: hashSchema, planHash: hashSchema, jobId: jobSchema.shape.id, inputSha: shaSchema, outputSha: shaSchema }).strict()).max(30).optional(),
  amendment: amendmentSchema.optional(),
  amendmentHistory: z.array(amendmentDecisionSchema).max(40).optional(),
  retention: z.object({ version: numberSchema, kept: z.array(taskIdSchema).max(12),
    dropped: z.array(z.object({ id: taskIdSchema, reasons: z.array(text.max(300)).min(1).max(4) }).strict()).max(12) }).strict().optional(),
  revisions: z.array(z.object({ version: numberSchema, feedback: text.max(24000), actor: text.max(100), commentId: numberSchema,
    at: z.iso.datetime() }).strict()).max(20).refine(items => items.reduce((total, item) => total + item.feedback.length, 0) <= 24000,
  'Revision history exceeds its size budget').optional(),
  decisionHistory: z.array(delegatedDecisionRecordSchema).max(100).refine(items =>
    new Set(items.map(item => `${item.job.planHash}:${item.grantId}`)).size === items.length,
  'Duplicate delegated decision for plan grant').optional(),
  decisionRecovery: z.boolean().optional(),
  planVersion: numberSchema.optional(),
  preflight: z.object({ kind: z.enum(['baseline', 'dependencies', 'installed']), sourceSha: shaSchema,
    resumePhase: z.enum(['researching', 'awaiting_approval', 'awaiting_amendment', 'decomposing']) }).strict().optional(),
  baselineCoverage: coverageNumbersSchema.extend({ baseSha: shaSchema, controlSha: shaSchema }).strict().optional(),
  vendorRepair: jobSchema.shape.id.optional(),
  maintenanceRecovery: jobSchema.shape.id.optional(),
  feedback: z.string().max(24000), resumePhase: phaseSchema.optional(), error: z.string().max(12000).optional(),
  prNumber: numberSchema.optional(),
  prFeedback: prFeedbackSchema.optional(),
  quiescent: z.literal(true).optional(),
}).strict() satisfies z.ZodType<Lifecycle>;

const storedLifecycleSchema = z.discriminatedUnion('schemaVersion', [
  lifecycleSchema,
  lifecycleSchema.extend({ schemaVersion: z.literal(1), target: z.never().optional(), spend: spendSchema.optional(), pendingCosts: z.never().optional(),
    usageHistory: z.never().optional(), recoveries: z.never().optional(), retryAt: z.never().optional(),
    dependencyChoices: z.never().optional(), dependencyPatches: z.never().optional(),
    amendment: z.never().optional(), amendmentHistory: z.never().optional(), retention: z.never().optional(), revisions: z.never().optional(),
    decisionHistory: z.never().optional(),
    preflight: z.never().optional(), baselineCoverage: z.never().optional(), vendorRepair: z.never().optional(),
    maintenanceRecovery: z.never().optional(), planVersion: z.never().optional(), quiescent: z.never().optional(),
    prFeedback: z.never().optional() }),
]);

export function migrateLifecycle(input: unknown): Lifecycle {
  const state = storedLifecycleSchema.parse(input);
  if (state.schemaVersion === 2) return state;
  return {
    ...state,
    schemaVersion: 2,
    spend: state.spend ? { ...state.spend, historyComplete: true } : {
      runs: 0, runnerMs: 0, credits: 0, nearLimit: 0, preempted: 0, historyComplete: false,
    },
  };
}