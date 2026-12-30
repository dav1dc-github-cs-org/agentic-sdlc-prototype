# Agentic SDLC Prototype

A GitHub-native, approval-gated delivery pipeline. Label an issue
`agentic-SDLC`; the controller preflights the baseline, then agents research it,
propose a plan and bounded repair permissions, implement tasks,
assess security, add tests, and review the integrated feature. A deterministic
controller creates the final PR only after every required gate passes.

**Automation is disabled until configured. Nothing here automatically merges
code.** This is a single-repository, sequential prototype for Node.js/TypeScript
projects, not a production-ready guarantee of correct or secure AI output.

## Lifecycle

```mermaid
flowchart TD
  issue[Trusted issue label] --> preflight[Baseline scanner preflight and coverage measurement]
  preflight --> research[Research and proposed plan]
  research --> dependencies[Preflight declared dependencies when needed]
  dependencies --> approval{Requester approval}
  approval -->|Full revision| preflight
  approval -->|Approve exact version| vendor[Approved vendor repair and rescan when needed]
  vendor --> tasks[Native sub-issues and dependencies]
  tasks -->|"Ready tasks remain"| coding[Sequential coding jobs]
  tasks -->|"All tasks retained complete"| scans[CodeQL, dependency audit, secret scan]
  coding -->|"More ready tasks or steps"| coding
  coding -->|"All tasks complete"| scans
  coding -->|"Small reversible ambiguity with an approved grant"| delegated[Record granted decision and resume stage]
  delegated -->|"Invalidate old evidence"| coding
  scans --> security[Independent security agent]
  security --> testing[Independent testing agent]
  testing -->|Tests changed| scans
  testing -->|No changes| validation[Check coverage hints, execute sandboxed tests, and compare coverage]
  security -->|Tests already prepared| validation
  validation --> documentation[Documentation agent]
  documentation -->|Docs changed| scans
  documentation -->|No changes| review[Independent review agent]
  review --> publication[Publish the gated head, advisory review, and completion check]
  publication -->|First publication| pr[Open feature PR]
  pr --> human[Human review and merge]
  pr -->|"Optional: once at creation or by explicit round command"| wait[Wait for enabled Copilot and CodeQL sources]
  wait -->|No new findings| pr
  wait -->|New findings| triage[Read-only feedback triage]
  triage -->|No fixes| replies[Report verdicts and reply to Copilot threads]
  triage -->|Accepted fixes| draft[Convert the same PR to draft]
  draft --> coding
  publication -->|Gated repair on the same PR| ready[Mark ready for review]
  ready --> replies --> pr
  scans -->|Blocking findings| recovery[Classify and bound recovery]
  security -->|Findings| recovery
  testing -->|Findings| recovery
  validation -->|Failures| recovery
  documentation -->|Findings| recovery
  review -->|Findings| recovery
  coding -->|Incomplete work or conflict| recovery
  preflight -->|Baseline defect| maintenance[Prepare a maintainer repair proposal]
  preflight -->|"Secret finding or other prerequisite"| blocked
  recovery -->|"Permitted coding repair"| coding
  recovery -->|"Permitted retry or continuation"| continuation[Resume the registered stage]
  recovery -->|"Eligible approval conflict before PR publication"| amendment[Propose scoped amendment]
  recovery -->|"No authorized recovery or budget exhausted"| blocked[Wait for a human decision]
  amendment --> decision{Explicit human approval}
  decision -->|Approved| integrate[Integrate retained work and invalidate old evidence]
  decision -->|Rejected| blocked
  integrate --> tasks
  recovery -->|Baseline defect before PR publication| maintenance
  maintenance --> maintainer[Explicit draft publication and human review]
  maintainer -->|"Merged, approved plan: request amendment"| amendment
  maintainer -->|"Merged, no approval or restart intended: request revision"| preflight
```

Retry and continuation return to the registered stage: for example, an incomplete
Security review resumes Security, not coding. Task-local decisions may leave
unrelated ready work running; the recovery box summarizes these routes rather
than repeating every stage connection. A scoped amendment requires an existing
approved plan. Before approval, a repaired baseline needs a full `/sdlc revise`.

The original issue remains the epic. Task issues stay open until the final PR
merges; the controller's issue status comment records implementation progress.
A full revision starts over from the current default branch. A scoped amendment
instead retains implemented source, integrates an explicitly approved baseline,
and retains the completion of each task that decomposition copies unchanged and
whose own requirements keep their text. Its proposal comment shows each
requirement change against the approved plan and previews which completed tasks
keep their work. The issue status lists the kept tasks
and why each other completed task runs again. Both paths invalidate old gate
evidence and retain cost history.

## Start Here

1. Run the local checks below.
2. Follow [GitHub setup and operations](docs/operations.md) to install a scoped
  GitHub App, configure environments, enable Copilot inference, and protect
  branches.
3. Commit and push the reviewed files to the default branch yourself. Both the
  Markdown agent workflow and its generated lockfile must be present there.
4. Set `SDLC_ENABLED` to `true` only after setup is complete.
5. Create a small issue with clear acceptance criteria, then have a repository
  writer apply the `agentic-SDLC` label.
6. Optionally, serve other repositories from this control plane by following
  [Target Repository Setup](docs/target-setup.md).

To select the inference model for all SDLC agents, set the repository Actions
variable `SDLC_MODEL` to a supported Copilot model ID. Unset or empty values
default to `auto`. Updating this variable affects subsequent workflow runs
without editing or recompiling workflows.

Set the optional repository Actions variable `SDLC_AIC_CREDIT_LIMIT` to change
the AI credit cap for each agent and threat-detection inference job. Unset or
empty values default to `250`; accepted values are whole numbers from 1 to
10,000. The limit is validated and captured once per agent workflow, so changing
the variable affects subsequent runs without editing or recompiling workflows.

Initial state is created only from that authorized human `labeled` event. The
controller binds the request to the event's title and body; scheduled and manual
reconciliation cannot authorize an issue that was already labeled. If the label
was applied while automation was disabled, remove it and have a writer reapply
it after enabling the controller.

Research includes a **Technology and Architecture Decision**: application context,
product requirements, credible alternatives, a recommendation, pipeline support,
and any maintainer prerequisites. It must distinguish the application's needs
from the controller's stack. Unsupported recommendations are reported as blocked
with concrete prerequisites, not silently replaced with the controller's stack.
This guidance does not add new language support or weaken validation gates.

The controller posts a supported research plan with a version and stops. The
requester or a repository writer can approve that exact version with a new comment:

```text
/sdlc approve v1
```

Research may include up to ten `plan.policy.decisionGrants` in the proposed
plan. Each grant names a bounded question, two to six options, selection
criteria, and optionally the requirement IDs it applies to. Approval binds
those grants to the plan hash. A worker may select an exact option only for a
small, reversible ambiguity; the controller records its rationale and evidence,
binds the decision to the registered job and plan, invalidates prior gate
evidence, and resumes that stage. After it passes, the controller schedules any
missing current-commit gates in order; Review is repeated last when needed.
Requirement-scoped grants are accepted only for a registered task covering
those requirements. A hard-requirement conflict, missing grant, or already-used
grant still needs a human amendment or revision.

To change the approach, post a new comment:

```text
/sdlc revise Keep the existing API and implement only the read-only view.
```

Only standalone commands in new, unedited human comments are accepted.
When the requester or a writer posts a comment that starts with `/sdlc` but
matches no command form, the controller replies once with the correct form and
records the comment. Edited comments are not read, so post the corrected command
as a new comment. A malformed command from any other account gets no reply. The
status comment's `Controls:` line lists only the commands that the current state
accepts.
Ordinary discussion does not grant approval. An approval binds to the stored
plan hash, not an editable issue comment. Editing the original issue after
planning stops execution until the request is replanned.

| Command | Who | Effect |
| --- | --- | --- |
| `/sdlc approve vN` | Requester or writer | Approve the current plan |
| `/sdlc revise <feedback>` | Requester or writer | Replan; require approval |
| `/sdlc amend <feedback>` | Requester or writer; writer for trusted-baseline changes or unresolved maintainer prerequisites | Propose a source-preserving amendment to an already approved plan |
| `/sdlc approve-amendment vN` | Requester or writer; writer when specified | Approve the exact amendment and integration |
| `/sdlc reject-amendment vN` | Same required authority | Reject without discarding source |
| `/sdlc propose-maintenance JOB HASH` | Repository writer | Explicitly publish the exact baseline repair as a draft PR |
| `/sdlc address rN` | Requester or writer | Start the next enabled feedback round on the open feature PR |
| `/sdlc pause` | Requester or writer | Invalidate active work and pause; rejected for a blocked or paused lifecycle |
| `/sdlc resume` | Repository writer | Resume with a new job |
| `/sdlc retry` | Repository writer | Retry an eligible block, including an exhausted PR feedback gate repair or a restored feature PR; cannot override a decision |
| `/sdlc cancel` | Requester or writer | Stop the lifecycle permanently |

Closing the issue or removing the intake label also cancels execution.
In `pr_open`, the only possible command is `/sdlc address rN`. Use normal PR
review for human feedback. Open a separate issue for work outside the approved
plan. Neither `/sdlc amend` nor `/sdlc revise` can change the published plan.

## PR Feedback Rounds

Feedback is **off by default**. The optional
[`prFeedback` policy](docs/operations.md#pr-feedback-rounds) selects Copilot
review threads, non-blocking pipeline CodeQL findings, or both. With
`autoRound: true`, the controller starts one round at initial PR publication.
It waits for the selected sources on that commit, normally up to 60 minutes.
No new findings means no jobs. Otherwise `triaging` uses a read-only `review`
job to check each finding against the approved plan.

Only `fix` findings go to `coding`. The controller makes the same PR a draft
before any repair push. It runs all six gates again and publishes the advisory
review and `SDLC / Complete` on the new head before marking the PR ready.
It then replies to the collected Copilot threads and can resolve fixed ones.
If a push changes the head during either the ready change or thread
resolution, the controller retries any failed rollback before discarding
the round.
The PR body remains a snapshot at creation. A human must still review and merge.

A later review or push never starts another round. In `pr_open`, use the exact
command in the parent issue's `Controls:` line, for example `/sdlc address r2`.
With `autoRound: false`, start with `/sdlc address r1`. Use a new, unedited
comment on the issue, not the PR.

## Recovery

Structured blockers distinguish temporary failures, candidate defects, incomplete
work, approval conflicts, baseline defects, capability gaps, decision requests,
and unsafe output. The controller verifies path authority, records attempted
remedies, and uses bounded backoff, targeted repair, checkpoint continuation,
an approved delegated decision, or an explicit human approval path. Unrelated
ready tasks can continue after a task-local block, but not a repository-wide
trust failure. Repeated identical deterministic repairs and check reruns stop
spending budget.

A `capability_gap` means a required tool, permission, or protected-path access
is unavailable. It remains a maintainer prerequisite even if the report names
protected files; it is never converted into a trusted-baseline repair. After a
maintainer supplies the prerequisite, use `/sdlc amend ...` or `/sdlc revise ...`
as appropriate. This avoids asking an agent to repair the controller or its
trusted harness. A secret-scan finding is also a `capability_gap`, unless every
finding of the scan is only in staged dependency files. No agent receives it as
a repair.

Workers use the same path checker as publication. Their context names the actual
immutable baseline tests, and `node control/src/worker.ts check <path>...` checks
proposed paths. Approved task splitting preserves every original acceptance
criterion; it cannot add scope or evade total job limits.

Newly declared public npm vendor files are hash-verified and scanned before
implementation. Explicitly approved alternatives and exact security-patch paths
permit bounded recovery. Original and patched hashes are retained, licenses stay
unchanged, and the full security gate still must pass. This is not a general
package manager, scanner waiver, or permission to change protected manifests.

Approval conflicts can automatically produce a scoped amendment proposal, but
never an approval. Baseline defects produce a separate proposed patch, which
requires an explicit maintainer hash command before a draft PR is published.
Human review and merge remain mandatory. See [Recovery](docs/operations.md#recovery)
for commands, bounds, deployment, and retained-work recovery.

## Local Development

Use Node.js 24.8 or newer and npm. Docker is not required locally. The hosted
Agentic Workflow uses GitHub's sandboxing on Actions runners. Before the sandbox
starts, the agent job installs the source's locked dependencies with lifecycle
scripts disabled, so agents can run the source's checks. The sandbox firewall
admits GitHub hosts, gh-aw's default hosts, and one npm registry,
`registry.npmjs.org`, so agents can download and run code. The checks install
only the committed lockfile, but code that an agent copies or installs outside
the root `node_modules/` is part of its result, so review it like other code;
see [Trust Boundaries and Scope](docs/architecture.md#trust-boundaries-and-scope).

```sh
npm ci --ignore-scripts
npm run verify
```

Verification runs TypeScript checking, tests with coverage enforcement, and a
build. Tests use local fixtures and mocked GitHub responses, not live writes.
Ordinary CI also runs `CI / CodeQL` with the same security-extended findings
policy as SDLC. Local `npm run verify` does not run CodeQL.
Some negative fixtures deliberately run failing child tests; the outer test
runner must still finish successfully. Locally, the test validator runs tests
without the test sandbox. A fake `sudo` lets the fixtures exercise the sandbox
path, and only a GitHub-hosted run tests the systemd isolation itself.

The agent workflow is compiled with GitHub CLI and the pinned extension:

```sh
gh extension install github/gh-aw --pin v0.88.7
npm run workflows:compile
gh aw compile sdlc-agent --actionlint
```

If the extension is already installed, verify its version before compiling.
Review and commit generated changes alongside the Markdown source. Do not edit
the generated lockfile manually. GitHub Agentic Workflows is in public preview;
compiler upgrades require deliberate review and validation.

## Implementation

| Component | Responsibility |
| --- | --- |
| [Controller](src/controller.ts) | Approval commands, state transitions, cost reconciliation, retries, publication gates |
| [PR feedback](src/feedback.ts) | Round limits, finding collection, triage validation, repair input and replies |
| [Lifecycle model](src/lifecycle.ts) | Approved-plan integrity, commit-bound evidence, pending cost records |
| [Recovery](src/recovery.ts) | Blocker routing, amendments, permission-bound task splitting and retained work |
| [Dependencies](src/dependencies.ts) | Pinned artifact preflight, alternatives, integrity and patch provenance |
| [GitHub adapter](src/github.ts) | Compare-and-swap state, task links, authenticated run discovery, restricted publishing |
| [Worker](src/worker.ts) | Validate registered jobs and package bounded proposals |
| [Validation](src/validate.ts) | Actual tests, coverage comparison, coverage-ignore hint check, baseline coverage measurement, scanner-result enforcement, proven-failure diagnostics |
| [Sandbox](src/sandbox.ts) | Test runs as an unprivileged user in a probed, read-only systemd unit, and safe collection of their output |
| [Policy](.github/sdlc/policy.json) | File restrictions, test discovery, thresholds, and execution budgets |
| [Targets](src/targets.ts) | Foreign target registry, binding checks, and target-qualified run identity |
| [Reconcile](src/reconcile.ts) | Issue and target selection, per-target failure isolation, stale-run rejection |
| [Receipts](src/receipts.ts) | Authenticated intake receipts from registered targets and the scan cursor |
| [Installation](src/installation.ts) | Per-target App tokens scoped by repository ID with exact permissions |
| [Source](src/source.ts) | Target source fetched without execution into a digest-bound bundle, restored offline |
| [Agent workflow](.github/workflows/sdlc-agent.md) | Fresh Copilot execution for each specialized role |
| [Check workflow](.github/workflows/sdlc-checks.yml) | Deterministic security and testing jobs |
| [Receipt workflow](.github/workflows/sdlc-intake-receipt.yml) | Credential-free event snapshot called by registered targets |
| [Source workflow](.github/workflows/sdlc-source.yml) | Reader-zone fetch of a target's registered commits for agent and check jobs |
| [Target scripts](scripts/sdlc-target-setup.sh) | Operator-run checks and dry-run-by-default setup, verification, enabling, and disabling of a target |

Authoritative JSON state is stored on `sdlc-state`. Writes use the previous
content SHA to reject conflicting updates. The controller is serialized;
scheduled reconciliation recovers established lifecycles after events are
coalesced by Actions concurrency or callbacks are missed. Initial intake still
requires a live authorized label event, or for a registered target an
authenticated receipt of one. Jobs are persisted before dispatch and accepted only from the
configured App, trusted workflow revision, expected job, and exact source SHA.

Registered target repositories can request work without holding any controller
credential: a pinned, permission-free caller workflow records the label event,
and the controller authenticates that receipt with a token scoped to the
target's repository ID. Commands are comments on the target issue. Workers run
here: a separate `sdlc-reader` job uses a read-only Reader App to fetch the
target's registered commits without executing them, and hands agent and check
jobs a digest-bound Git bundle that they restore offline. Agent and test jobs
then install the target's locked dependencies with lifecycle scripts disabled,
so every locked package must download from GitHub-hosted runners without
credentials. Neither App credential reaches candidate code. The controller
publishes the feature branch, final PR, and completion check in the target.
Anyone who can read this repository can read
mirrored target content, so register only targets in the same trust domain; a
target must also have exactly this repository's visibility. See
[Registered Targets](docs/operations.md#registered-targets), and register a target
with the scripts in [Target Repository Setup](docs/target-setup.md). Targets have not yet
completed a live pilot.

State uses `schemaVersion: 2`. Valid version-1 records, with or without cost
accounting, are upgraded automatically by the controller without resetting plans,
approvals, tasks, or evidence. Missing historical costs are marked as unavailable,
not reported as a zero-cost lifecycle. Follow [State Upgrades](docs/operations.md#state-upgrades)
before deploying to an existing installation; older controller and worker runs
must be stopped before version-2 state is written.

The optional `pendingCosts` queue preserves unsettled accounting independently
of the active job. Existing version-2 records load without it and keep their
totals unchanged. Older strict readers cannot load records containing this
extension, so deployment and rollback must retain support for it.

Recovery adds optional version-2 records for blockers, drafts, amendments,
delegated decisions, preflight, dependency choices and patches, and execution-step
bindings. Existing records load without retroactive permissions or backfill.
Deploy all controller, worker, policy, profile, and generated workflow changes
together after draining old runs. Older strict readers cannot read these
extensions. No live state or repository settings are changed by local
implementation or tests.

Workers receive read-only repository credentials. They return reports and text
changes as artifacts. The separate controller validates paths, sizes, stage
permissions, regular-file types, baseline tests, and branch history before
writing through the Git Data API. It never executes candidate code or artifact
scripts. A replay after a branch write can recover the already-published commit.

Coding maps acceptance criteria to checks, diagnoses repairs from current
scanner or test evidence, and verifies the changed consumer entry point with
approved tooling. Reports distinguish static checks, runtime execution, and
scanner results. Trusted preparation seeds incomplete coding and Security reports.
Valid, bounded `incomplete_work` checkpoints can seed a registered successor only
for the same source, plan, workflow revision, task, and execution step. The draft
is not published or accepted evidence; the successor must verify it. See
[Coding and Repair Evidence](docs/operations.md#coding-and-repair-evidence).

Security reviews keep provisional `blocked` checkpoints with reviewed areas,
findings, and outstanding work. Failed attempts receive diagnostic comments
with their job, commit, usage, stop signal, and any valid Security checkpoint.
Missing usage is reported as unavailable, not measured zero. Partial reports
from failed runs never supply passing evidence; see
[Incomplete Security Reviews](docs/operations.md#incomplete-security-reviews).
Budget telemetry does not yet independently gate acceptance.

Active-job cost-receipt errors cannot leave reconciliation retrying indefinitely.
Transient retrieval errors retry until the registered job timeout; invalid
receipts or exhausted retrieval retries consume the existing worker-failure
budget and mark cost history incomplete. The affected result is not accepted.
See [Cost Receipt Failures](docs/operations.md#cost-receipt-failures).

Cancellation, pause, timeout, and replanning retain unsettled job identities
before clearing active work. Missing telemetry is retried even after a stage
advances or the lifecycle ends, without accepting old results. Pending values
are excluded from totals until complete or until their fixed collection window
expires (90 minutes from first deferral by default). Settlement adds observed
values once; unavailable data is explicitly marked incomplete. This does not
reconstruct job identities already discarded by older controllers. See
[Deferred Cost Collection](docs/operations.md#deferred-cost-collection).

Testing derives a risk-based coverage map from approved behavior even when the
issue gives few test details. It must not invent missing product decisions or
use the implementation itself as the test oracle. Reports identify executed
tests, defects, and remaining checks; ambiguous behavior or unavailable required
validation is blocked. See [Test Design and Coverage](docs/operations.md#test-design-and-coverage).

Documentation may propose edits only within `policy.docsPaths`, with protected
paths and baseline tests still off limits. Accepted documentation changes trigger
renewed validation before final review; see [Documentation Edits](docs/operations.md#documentation-edits).

Every source change invalidates earlier gate evidence. Test additions trigger
new deterministic scans and a new security-agent review before validation and
final review. The final PR includes the approved plan, task context, workflow
evidence, and an advisory `COMMENT` review. `SDLC / Complete` is attached to the
reviewed commit, not to a mutable branch name.
The PR's Cost section also records `SDLC_MODEL` and `SDLC_AIC_CREDIT_LIMIT` as
configured at PR creation, defaulting to `auto` and `250`. These are not a
per-run settings history: `auto` is a model selector, and the cap applies to
each inference job rather than each turn. **Observed agent models** lists
concrete model IDs captured from primary-agent token-usage telemetry, separately
from that selector. Multiple models may appear; absent telemetry is shown as
unavailable, never inferred from `auto`. This covers available settled receipts,
not missing/legacy runs or separate threat-detection inference, and is not a
per-model billing breakdown. Model observations survive retries and replanning;
older records are not backfilled. Deploy controller and workflow together after
draining older runs; strict older readers reject the new optional model fields.
Existing PR descriptions are not rewritten when configuration, models, or costs
change. Cost totals are a creation-time
snapshot with any pending jobs explicitly excluded; the linked issue status
reflects later settlement.

The optional `usageHistory` ledger retains attribution after costs settle:
registered stage and persona, task and job/run IDs, original source and trusted
revisions, plan hash, requested model selector, observed models, and available
per-model request/input/output/cache-token counts. Accepted report outcomes and
resulting commits are recorded separately from mere usage. Missing telemetry
stays explicit, and retries do not sum the same token snapshot twice. Records
survive replanning and artifact expiration. This is collection only: no model
routing, lab classification, or new acceptance gates. See
[Retained Model Usage](docs/operations.md#retained-model-usage) for fields and limits.

Failed CodeQL gates include bounded rule, file, line, and severity diagnostics
in repair feedback when available, alongside the workflow evidence link. These
diagnostics are untrusted context, not permission to suppress a finding or pass
a failed check. See [Blocked Scan Repairs](docs/operations.md#blocked-scan-repairs)
before retrying a blocked lifecycle. A failed dependency audit names the
lockfile and each high or critical advisory. The policy protects lockfiles, so
the controller asks for baseline maintenance and does not rerun the audit. A
secret finding names the rule, file, and line, never the secret, and waits for a
maintainer. A failed `validate` gate reports the candidate's type errors,
failing tests, or uncovered files, lines, and percentages in the same way, as a
coding repair request. A baseline failure,
timeout, or unexplained failure is not classified and reruns the same input only
once. See [Blocked Validation Repairs](docs/operations.md#blocked-validation-repairs).
Agent-authored plan and evidence text has GitHub closing keywords neutralized
before publication, so only the controller-authored epic reference can close an
issue when the PR merges.

## Bounds and Limitations

- Six tasks, up to twelve approved execution steps per task, two automatic
 repair rounds, two attempts per recovery category and task/step (one rerun
 of an identical check input), and
 forty total jobs per lifecycle by default. Manual retry does not reset the
 total job budget.
- Optional PR feedback has a separate `maxRounds` limit. A repair typically
  needs eight of those forty jobs. Only further repairs requested by the gates
  use `maxRepairs`. Each round accepts at most 30 findings within 24,000
  serialized characters.
- Each agent execution has a 30-minute timeout. The per-inference-job AI credit
 cap is `SDLC_AIC_CREDIT_LIMIT` (default `250`), applied separately to agent and
 threat-detection jobs, not to their combined usage. Actions minutes are
 additional. Configure organization spending controls as well.
- Coverage must reach 80% lines and 70% branches, with no drop from the baseline.
 Coverage is a minimum signal, not a substitute for meaningful assertions.
 A coverage-ignore hint that hides a line that the baseline does not hide, or
 that moves without the code around it, fails validation. The tests run in a
 [test sandbox](docs/architecture.md#test-sandbox) as an unprivileged user,
 with a read-only checkout and only loopback networking. Systemd limits each
 isolation probe to 2 minutes and each test suite to 10 minutes. Tests cannot
 change a measured file or the gate's tools. They can affect job outputs only
 through the test report. Code in a test process can still change its own
 coverage counts, so review the tests.
 Agents receive these gate rules, and the baseline percentages when
 a baseline preflight measured them, as context only; `validate` measures again.
- Existing baseline test files and automation policy are immutable to agents.
 In this repository, top-level controller source files are also protected.
 To adapt the pipeline to an application, review the source/test paths and
 protections in the trusted policy through a human-controlled change.
- Text changes only, with bounded file count and bytes. No binaries, symlinks,
 submodules, cross-repository tasks, or parallel integration. Scoped amendments
 use deterministic three-way tree integration. Overlapping application changes
 need exact maintainer-approved resolutions; protected paths and baseline tests
 cannot be resolved through that mechanism.
- Default-branch movement that touches a protected path requires replanning
  or a maintainer-approved scoped amendment against the new revision. Movement
 elsewhere is adopted between jobs. Recovery never grants itself new authority.
- Security scans are full candidate scans. Existing blocking vulnerabilities
 also prevent publication. CodeQL SARIF is retained as an artifact; it is not
 uploaded under the controller workflow's unrelated default-branch SHA.
- Agentic Workflows, scanner access, billing, and the first live issue-to-PR run
 must be verified in the configured GitHub repository. Local tests cannot
 establish those service-side permissions or entitlements.

## References

- [Experiment observations](docs/experiment-observations.md): measured learnings,
  risks, and unverified assumptions from the runs so far.

- [GitHub Agentic Workflows](https://docs.github.com/en/copilot/concepts/agents/about-github-agentic-workflows)
- [Agentic Workflow security](https://github.github.io/gh-aw/introduction/architecture/)
- [Workflow triggers and token behavior](https://docs.github.com/en/actions/how-tos/writing-workflows/choosing-when-your-workflow-runs/triggering-a-workflow)
- [Native sub-issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues)
- [Repository rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
