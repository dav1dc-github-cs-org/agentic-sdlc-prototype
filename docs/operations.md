# GitHub Setup and Operations

## Prerequisites

- A repository on GitHub.com with Actions enabled and permission to run the
  SHA-pinned actions used by the workflows.
- Copilot inference access. The agent workflow bills inference to an
  organization's Copilot subscription through the per-run Actions token, which
  requires an organization-owned repository with centralized Copilot billing.
  Step 2 describes the personal-account fallback. This implementation runs
  Copilot through Agentic Workflows, not issue assignment to the managed Copilot
  cloud agent.
- CodeQL availability. Private repositories need the appropriate GitHub Code
  Security entitlement. Missing scanner access is a blocking error, not an
  automatically waived security gate.
- Permission to configure repository variables, environments, and branch rules.
- A reviewed default-branch installation of the complete repository contents.

The built-in test harness targets Node.js/TypeScript, an npm lockfile, a
TypeScript configuration, and Node's test runner. Supporting a different stack
requires a reviewed validator and policy change before enabling agents.

The [Research agent](../.github/agents/research.agent.md) evaluates product-fit
technology separately from pipeline compatibility. Its plan must compare
credible approaches and state whether the recommendation is `supported`,
`requires maintainer changes`, or `unknown`. If implementation or required
validation is unsupported, its blocked summary lists the recommendation,
specific gaps, and decisions needed. Plan approval alone cannot authorize
protected-path edits or weaker gates. Maintainers must separately approve and
land prerequisite tooling or policy changes, then obtain a supported research
plan and fresh approval under the normal trusted-revision rules.

## 1. Create a Controller App

Create a GitHub App with webhooks disabled and install it on this repository
alone until you register a [target](#registered-targets). No separately hosted
App server is required. Register the App under the same account that owns the
repository: a private App can only be installed on its owner's account, so
transferring either the App or the repository later uninstalls it and every
controller run then fails to mint a token. A target owned by a different account
needs the App made public. Give it these repository permissions:

| Permission | Access | Purpose |
| --- | --- | --- |
| Contents | Read and write | State branch and approved feature commits |
| Issues | Read and write | Intake, comments, task links, closure |
| Pull requests | Read and write | Feature PR, advisory review, and optional review requests, draft changes, replies and thread resolution |
| Actions | Read and write | Dispatch, cancel, and inspect registered workers |
| Checks | Read and write | Commit-bound completion check and optional Copilot review check polling |
| Metadata | Read | Repository identity and permission queries |

Do not grant Administration permission. Do not give this App a bypass on the
default branch. Generate an App private key and enter it directly into GitHub's
secret configuration, never into an issue, prompt, committed file, or chat.

Create repository variables:

| Variable | Value |
| --- | --- |
| `SDLC_APP_ID` | Numeric App ID |
| `SDLC_APP_SLUG` | App slug, without the `[bot]` suffix |
| `SDLC_ENABLED` | `false` until all setup and checks are complete |
| `SDLC_MODEL` | Optional Copilot inference model ID; defaults to `auto` when unset or empty |
| `SDLC_AIC_CREDIT_LIMIT` | Optional per-inference-job AI credit cap, a whole number from 1 to 10,000; defaults to `250` when unset or empty |

The App slug is used to authenticate worker runs. It must match the App that
mints the controller token; it is not the App's human-readable display name.
The controller compares this variable against the slug of the App it
authenticates as and fails the run when they differ. Without that check a stale
value leaves every dispatched worker skipping its own actor gate, stalling the
lifecycle with no failed run to investigate.

Configure `SDLC_MODEL` under **Settings > Secrets and variables > Actions >
Variables** with a model identifier supported by the Copilot runtime and enabled
for your organization. It applies to all eight SDLC agent stages and gh-aw's
threat-detection pass. Changes apply to subsequent workflow runs without editing
or recompiling workflows; remove the variable or leave it empty to restore `auto`.

### AI Credit Limit

Create `SDLC_AIC_CREDIT_LIMIT` in the same repository **Variables** tab, not as
a secret. For example, `500` permits each inference job to consume up to that
configured budget. Delete the variable or leave it empty to restore `250`.
Use plain decimal digits with no leading zeros or surrounding whitespace.
Zero, negative values, fractions, non-numeric values, and values above 10,000
are rejected before inference rather than disabling the limit.

The agent workflow's credential-free `budget` job validates and captures the
value after the normal activation gates. Both the primary agent and the
threat-detection job use that captured value, with a separate budget for each
job. This is not a combined workflow or lifecycle spending cap. Actions minutes
and organization billing limits are separate. Once this workflow update is
deployed, changing the variable requires no source changes or recompilation.

The worker context and controller status use the resolved limit. New
`sdlc-cost` receipts also record the primary agent's `creditLimit`, so near-limit
classification uses the cap that applied to that run even if the repository
variable changes before reconciliation. Older receipts without `creditLimit`
remain readable and use the controller's resolved limit as a fallback. Already
recorded totals are not recalculated. The existing receipt measures primary-agent
inference; threat-detection usage remains in gh-aw's separate diagnostics.

Missing or malformed usage/stop-signal outputs are recorded as `null`, separately
from a measured zero or explicit `false`. Missing, expired, duplicate, or oversized
agent cost artifacts also mean unavailable telemetry. Malformed artifact content
still fails validation. Deterministic `scan` and `validate` jobs have known zero
inference usage. Unavailable telemetry is kept pending for bounded retry, not
immediately marked costed. If collection cannot recover it, cost history is
marked incomplete and only observed values are recorded. Near-limit
classification requires measured usage and an explicit non-pre-emption signal.

The pinned gh-aw v0.88.7 compiler only supports literals in `max-ai-credits`.
This workflow instead uses its supported `engine.env.GH_AW_MAX_AI_CREDITS`
override. Do not add a literal cap or edit the generated workflow manually.
The compiler's generic failure handler still carries its own `1000`-credit
default; it is not the effective inference limit. Use the explicit
"Per-inference-job credit limit" step summary, the receipt's `creditLimit`,
and the archived firewall configuration when investigating budget errors.

### Final PR Cost

New feature PRs include the controller's resolved `SDLC_MODEL` and
`SDLC_AIC_CREDIT_LIMIT` settings in the Cost section, alongside existing cost
totals and warnings. Unset or empty settings appear as `auto` and `250`.
The values are labeled as configuration at PR creation, not settings measured
for every earlier run. In particular, `auto` does not identify the concrete
model chosen by the inference service. The credit limit is per inference job,
not per model turn. Publication retries reuse the existing PR without rewriting
its configuration snapshot. No additional repository variables or permissions
are required.

**Observed agent models** separately lists the distinct concrete model IDs
reported in available primary-agent token-usage records. The workflow post-step
reads the `model` field from
`/tmp/gh-aw/sandbox/firewall/logs/api-proxy-logs/token-usage.jsonl`, the same
structured source used by the
[pinned gh-aw usage parser](https://github.com/github/gh-aw/blob/v0.88.7/actions/setup/js/parse_mcp_gateway_log.cjs).
The workflow summary and `sdlc-cost` receipt include up to 20 unique IDs per run.
The controller retains them during partial cost recovery and accumulates them
when costs settle, including retries, failed runs, and superseded plans. This
does not change credit totals, limits, or result acceptance.
PR and status displays show at most 20 model IDs plus a remaining count; the
complete captured set stays in `spend.models`.

`auto` and `unknown` are not concrete model IDs. Missing, unreadable, oversized,
or invalid model telemetry yields no model observation and cannot turn measured
credits into an accounting failure. The report says `unavailable` when no
concrete model is recorded. Legacy receipts remain readable but are not
backfilled. An observed list is informational, not a complete per-run history or
a per-model billing breakdown: missing/legacy runs and separate threat-detection
inference are outside its coverage. Models may vary with automatic selection;
the configuration snapshot must not be interpreted as one resolved model for
every stage.

The totals are also a snapshot at PR creation. Any pending cost entries are
explicitly counted and excluded from those totals, not represented as free runs.
Publication does not wait for them. Follow the linked epic's lifecycle status
for later settlement and observed models, including after PR closure or merge;
an existing PR body is not rewritten when receipts recover.

The generated PR body has a 60,000-byte safety budget below GitHub's body limit.
Long approved plans, delegated-decision details, and stage summaries are shortened
in the PR body with links to the issue timeline or the corresponding Actions run,
where the full records remain available. This bounds presentation only; the
authoritative lifecycle history and gate evidence are not truncated.

### Retained Model Usage

Settled attribution is stored in the lifecycle's optional `usageHistory` array
on `sdlc-state`, not just in the aggregate Cost display or expiring Actions
artifacts. There is at most one entry per registered job, bounded to 100 entries
by the supported job budget. The controller binds identity from its registered
job; the receipt cannot supply a stage, persona, task, plan, or approval.

| Field | Collected meaning |
| --- | --- |
| `job.id`, `job.stage`, `persona` | Original job, assigned stage, and `sdlc-<stage>` role; `persona: null` for deterministic `scan` and `validate` |
| `job.taskId`, `job.attempt` | Original task and dispatch-attempt counter when known; old pending records may omit them |
| `job.runId`, `job.createdAt` | Matched Actions run, when discovered, and original job creation time; only first-attempt Actions runs are eligible |
| `job.inputSha`, `job.controlSha`, `job.planHash` | Original source, trusted workflow revision, and registered plan hash, which can be null before planning |
| `observed.requestedModel` | Workflow-time configured selector, such as `auto`, distinct from the PR-time configuration snapshot |
| `observed.models` | Available concrete model IDs, including multiple models within one primary-agent run |
| `observed.tokenUsage` | Telemetry status and per-model request, input, output, cache-read, and cache-write token counts |
| `observed.credits`, `observed.runnerMs` | Existing measured primary-agent credits and workflow runner time, not per-model billing allocations |
| `acceptedResult.outcome`, `acceptedResult.outputSha` | Controller-accepted report outcome and resulting commit; absent when no acceptance was recorded |

Token telemetry is `available`, `partial`, or `unavailable`. Counts are summed
from structured usage records per model, deduplicating repeated nonempty request
IDs. Without an ID, each record is counted. Missing or invalid token fields
make that model's corresponding total `null`, not zero. Malformed records and
the 20-model capture cap make usable telemetry partial. Counts preserve runtime
semantics; input and cache counts can overlap and must not be naively added or
converted into charges. The existing credit calculation is unchanged.

Partial cost recovery retains the first observed requested selector and the
best single token snapshot, preferring available over partial telemetry, then
more observed requests. Repeated snapshots are never summed together. Empty or
degraded reads cannot erase better telemetry. A missing model/token field does
not extend cost collection or block an otherwise valid result.

Settlement saves the ledger entry, cost tally, and pending-entry removal or
active cost marker in the same SHA-checked update. Interrupted writes and lost
acknowledgements cannot duplicate attribution or charges. Expired or permanently
unavailable accounting retains the known job identity even with no observations.
Accepted-result metadata is kept with pending costs when result acceptance
precedes settlement. Failed workflows and stale results never acquire accepted
metadata merely because they consumed tokens.

This is historical accounting, not active gate evidence or proof that the
persona instructions were followed. It survives source changes and replanning
but cannot authorize work or resurrect old evidence. No adversarial selection,
cross-lab policy, or originating-lab catalog is implemented. Inference still
uses the existing `SDLC_MODEL` setting. Separate threat-detection inference and
fine-grained tool/subagent attribution remain outside this primary-agent scope.

Older receipts and state load unchanged. Old aggregate model lists cannot be
reconstructed into job attribution, and already-costed runs are not reread for
backfill. Missing history or absent token fields must not be treated as zero
usage or proof of model diversity. `spend.historyComplete` describes credit
accounting, not model/token-history completeness. Deploy the controller and
generated workflow together after draining old runs, and preserve these optional
fields in rollbacks because older strict readers reject them.

## 2. Configure Environments

Create all three environments before enabling the controller. Limit deployment
branches to this repository's default branch. Do not add a required reviewer
unless you intentionally want a human checkpoint on every job.

Each environment takes two calls: one to enable custom branch policies, one to
name the branch. Substitute your repository and default branch.

```sh
repo=OWNER/REPO
for environment in sdlc-controller sdlc-agent sdlc-reader; do
  gh api -X PUT "/repos/$repo/environments/$environment" --input - <<'JSON'
{ "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true } }
JSON
  gh api -X POST "/repos/$repo/environments/$environment/deployment-branch-policies" \
    -f name=main -f type=branch
done
```

### sdlc-controller

Store `SDLC_APP_PRIVATE_KEY` as an environment secret. Only the trusted
controller references this environment. Do not also store this key as a
repository-wide secret: candidate workflows must not be able to request it.
The controller's Node step receives the key only while a
[registered target](#registered-targets) is enabled.

### sdlc-agent

This environment holds no secrets. The [agent source](../.github/workflows/sdlc-agent.md)
sets `permissions.copilot-requests` to `write`, so inference uses the per-run
Actions token and bills through the organization's Copilot subscription. No
personal access token is created, stored, or rotated. The environment still
exists to restrict agent runs to the default branch.

This mode requires an organization-owned repository whose organization has a
Copilot subscription with centralized billing enabled. Confirm the organization's
Copilot policies permit it before enabling the controller.

If inference fails with `403`, inspect the `agent` artifact and its proxy usage
before changing credentials. The status alone does not establish missing
Copilot access, especially after successful requests near the configured credit cap.
See [Blocked Scan Repairs](#blocked-scan-repairs). If diagnostics confirm that
organization inference access is unavailable, a fallback is to set
`permissions.copilot-requests` to `none`,
recompile with the pinned compiler, and store `COPILOT_GITHUB_TOKEN` as an
environment secret here. That fallback needs a fine-grained token owned by a user
account rather than an organization, with Account permissions then Copilot
Requests set to read, following the
[Copilot engine authentication guide](https://github.github.io/gh-aw/engines/copilot/).
Read-only repository access uses the workflow token in either mode.

Do not set a secret named `GH_AW_DEFAULT_OTLP_HEADERS` for the organization,
the repository, or this environment. gh-aw reads that secret for its default
telemetry and passes it in `OTEL_EXPORTER_OTLP_HEADERS` and
`GH_AW_OTLP_ENDPOINTS` into the agent and threat-detection containers, so code
in the sandbox can read it. If you must export telemetry, use a key that can
only write telemetry and that you can rotate. See
[Trust Boundaries and Scope](architecture.md#trust-boundaries-and-scope).

The generated workflow uses sandbox containers on GitHub-hosted runners. Before
the sandbox starts, a step installs the source's locked dependencies with
`npm ci --ignore-scripts`, outside the agent firewall, so the agent can run the
source's checks. The firewall admits GitHub hosts and one npm registry,
`registry.npmjs.org`, so the agent can download code. The root `node_modules/`
stays out of every result, but code that the agent copies or installs at
another path is part of its result, so review it like other code; see
[Trust Boundaries and Scope](architecture.md#trust-boundaries-and-scope). Docker
is not a local development requirement. Do not run untrusted candidate tests
on a persistent runner with organization credentials or access to production.
The [test sandbox](architecture.md#test-sandbox) needs a GitHub-hosted Linux
runner with systemd 254 or newer and passwordless `sudo`, also to run `chmod`
as the test user; `ubuntu-latest` provides both.

### sdlc-reader

This environment holds the [Reader App](#reader-app) credentials used only for
[registered targets](#registered-targets): `SDLC_READER_PRIVATE_KEY` as an
environment secret and `SDLC_READER_APP_ID` as an environment variable. Only the
[source workflow](../.github/workflows/sdlc-source.yml) references it, and only
for a target job. Leave it empty until you register a target, but create it
anyway: a job that references a missing environment creates one without the
default-branch restriction.

The agent and check workflows pass `SDLC_READER_PRIVATE_KEY` to the source
workflow by name. GitHub gives a [called workflow](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows)
only the secrets its caller names, even one stored in the called job's
environment, and an unnamed secret resolves to an empty string without an error.
None of the callers' own jobs declares this environment, so the value resolves
only inside the source job. The source workflow declares the secret as required,
so GitHub rejects a caller that omits it instead of running the job with an empty
key.

## 3. Protect Branches

Every command below assumes these two values. For `Integration` bypass actors,
`actor_id` is the numeric App ID, not the installation ID.

```sh
repo=OWNER/REPO
app=$(gh api "/repos/$repo/actions/variables/SDLC_APP_ID" --jq .value)
```

Create both `sdlc-state` rulesets before the branch's first creation, because
`creation` is only evaluated when the branch does not yet exist. The state
branch needs two rulesets rather than one: bypass is granted per ruleset, not
per rule, so a single ruleset would also hand the App the deletion and
force-push rights it must never hold. Rules aggregate across rulesets, so the
split leaves the App able to create and push state commits while staying bound
by the locks. The controller initializes this branch with an isolated root
commit and maintains an auditable JSON history; it never deletes or rewrites it.

```sh
gh api -X POST "/repos/$repo/rulesets" --input - <<JSON
{
  "name": "sdlc-state controller writes",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [{ "actor_id": $app, "actor_type": "Integration", "bypass_mode": "always" }],
  "conditions": { "ref_name": { "include": ["refs/heads/sdlc-state"], "exclude": [] } },
  "rules": [{ "type": "creation" }, { "type": "update" }]
}
JSON
```

```sh
gh api -X POST "/repos/$repo/rulesets" --input - <<'JSON'
{
  "name": "sdlc-state immutable history",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": { "ref_name": { "include": ["refs/heads/sdlc-state"], "exclude": [] } },
  "rules": [{ "type": "deletion" }, { "type": "non_fast_forward" }]
}
JSON
```

Do not require a PR for state updates, and do not require signed commits on
either ruleset. The isolated root commit carries no signature, so a signing rule
in the unbypassed ruleset permanently blocks branch creation.

For the default branch, require pull requests, `CI / Verify`, `CI / CodeQL`, and human review.
Protect automation and policy changes with code-owner or designated maintainer
review. Do not permit the controller App to bypass these requirements.

```sh
gh api -X POST "/repos/$repo/rulesets" --input - <<'JSON'
{
  "name": "default branch protection",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "pull_request", "parameters": {
        "required_approving_review_count": 1,
        "dismiss_stale_reviews_on_push": true,
        "require_code_owner_review": true,
        "require_last_push_approval": true,
        "required_review_thread_resolution": false } },
    { "type": "required_status_checks", "parameters": {
        "strict_required_status_checks_policy": true,
        "required_status_checks": [{ "context": "CI / Verify" }, { "context": "CI / CodeQL" }] } }
  ]
}
JSON
```

Code-owner review only takes effect once the repository has a `CODEOWNERS` file.
The included [.github/CODEOWNERS](../.github/CODEOWNERS) covers `.github/`,
top-level controller modules, tests, and the root dependency manifests and
TypeScript configuration. It covers only part of the protected paths in
[policy.json](../.github/sdlc/policy.json): `.agents/**`, `.vscode/**`, nested
manifests, instruction files outside `.github/`, and several other protected
configuration patterns have no matching ownership entry. Those paths remain
blocked to agents, but code-owner review is not automatically required for them.
Review ownership coverage separately from agent path restrictions before enabling
the pipeline; broader coverage requires a reviewed maintainer change.

Replace the owner handle with a maintainer or team in your own account, then
confirm GitHub resolves it:
`gh api "/repos/$repo/codeowners/errors"` reports unknown owners and owners
without write access, and an unresolvable owner silently disables the rule.

In a dedicated pipeline-only sandbox, also require `SDLC / Complete` and select
the controller App as its expected source after the first pilot check appears.
This check is deliberately absent on unprocessed commits. Requiring it for all
PRs also blocks manually authored maintenance PRs; handle those through an
explicit human governance policy, never an automatic App bypass.

Restrict updates to `agentic/epic-*` branches to the controller where practical.
Changes made outside a registered job stop automatic integration. Changes after
the final PR is published do not inherit evidence from its old head commit.

```sh
gh api -X POST "/repos/$repo/rulesets" --input - <<JSON
{
  "name": "agentic epic branches",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [{ "actor_id": $app, "actor_type": "Integration", "bypass_mode": "always" }],
  "conditions": { "ref_name": { "include": ["refs/heads/agentic/epic-*"], "exclude": [] } },
  "rules": [{ "type": "creation" }, { "type": "update" }]
}
JSON
```

Do not lock deletions on that pattern. A new plan version starts a new branch and
preserves the previous one, so superseded branches accumulate and need cleanup.

Confirm the result with `gh api "/repos/$repo/rulesets"`. On an organization-owned
repository, organization rulesets layer on top of these and repository admins
cannot bypass them; check the organization's rules for conflicting targets.

Disable automatic merge. Feature PRs are published only after all required gates;
separate maintenance draft PRs need an explicit writer command and normal review.
The prototype does not decide whether humans should merge either kind of PR.

> [!WARNING]
> With [PR feedback](#pr-feedback-rounds), the controller can resolve a fixed
> Copilot thread. That can satisfy `required_review_thread_resolution` without
> a human. Set `resolveFixedBotThreads` to `false` if humans must resolve the
> threads. Keep `require_last_push_approval` on for human approval after the
> last push. Also keep stale-review dismissal and strict required checks on.

## 4. Install and Enable

Run the local verification in the [README](../README.md). Review the Markdown
workflow and generated lockfile, then commit and push them to the default branch.
The controller and worker workflows must all exist on that branch before
dispatch can work. If the default branch is not `main`, update the push filter
in [CI](../.github/workflows/ci.yml) as part of installation.

Create the `agentic-SDLC` label in the repository. Optionally use the included
[issue form](../.github/ISSUE_TEMPLATE/agentic-feature.yml); automatic labels on
the form still require the label to exist and the labeler to have write access.

```sh
gh label create agentic-SDLC --repo "$repo" --color B60205 \
  --description "Approval-gated agentic delivery pipeline"
```

Harden the repository's Actions defaults. Every workflow here declares explicit
permissions, so nothing depends on the repository default, but a newly added or
contributed workflow would otherwise inherit write access and be able to approve
a pull request.

```sh
gh api -X PUT "/repos/$repo/actions/permissions/workflow" \
  -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false
```

On a public repository, require approval before a fork pull request can run any
workflow. Approving such a run executes contributed code on your runner. The
token is read-only and environment secrets stay unreachable, but the compute is
yours, so read the diff first.

```sh
gh api -X PUT "/repos/$repo/actions/permissions/fork-pr-contributor-approval" \
  -f approval_policy=all_external_contributors
```

Set Actions and inference spending limits. Set `SDLC_ENABLED` to `true` only
after the environments, App installation, label, and permissions are ready.
The editor may show unknown-context warnings for the variables and environments
until those GitHub settings exist.

### Verify before enabling

Scan the baseline with CodeQL and fix what it reports first. `CI / CodeQL` now
enforces the same whole-tree security-extended policy as SDLC; `CI / Verify`
still covers typecheck, tests, and build separately. New lifecycles also preflight
the baseline before inference. Findings at security severity 7 or above, errors,
and unclassified findings remain blockers. A protected-file defect can produce
a maintainer repair proposal, not an automatic feature-stage edit or waiver.
For existing installations, add `CI / CodeQL` to required checks only after the
reviewed workflow is deployed and the check has appeared. This is a separate
maintainer settings action, not performed by the controller or local tests.

Then confirm the configuration reports what you expect:

```sh
gh api "/repos/$repo/actions/variables" --jq '.variables[] | "\(.name)=\(.value)"'
gh api "/repos/$repo/actions/secrets" --jq '.secrets[].name'
gh api "/repos/$repo/environments" --jq '.environments[].name'
gh api "/repos/$repo/environments/sdlc-agent/secrets" --jq '.secrets | length'
gh api "/repos/$repo/environments/sdlc-reader/secrets" --jq '.secrets[].name'
gh api "/repos/$repo/rulesets" --jq '.[].name'
gh api "/repos/$repo/codeowners/errors" --jq '.errors | length'
gh api "/repos/$repo/labels" --jq '[.[].name] | index("agentic-SDLC")'
gh api "/repos/$repo/contents/.github/workflows?ref=main" --jq '.[].name'
```

Neither `SDLC_APP_PRIVATE_KEY` nor `SDLC_READER_PRIVATE_KEY` may appear in the
repository secret list, and the `sdlc-agent` environment must hold zero secrets.
`sdlc-reader` holds only `SDLC_READER_PRIVATE_KEY`, and only once a target is
registered. Candidate workflows can request repository secrets; they cannot
request another environment's. The controller, agent, check, source, and receipt
workflows must already exist on the default branch, and the codeowners and
label checks must return `0` and a non-null index respectively.

First intake requires an `issues:labeled` event sent by a human with current
write access. Schedules and manual dispatches reconcile durable state but do not
create a lifecycle from a pre-existing label. If an issue was labeled while the
controller was disabled, remove the label and have a writer reapply it.

## 5. Run a Bounded Pilot

Use a small change with explicit acceptance criteria in an allowed application
path. For this repository, a documentation-only change or a new independently
tested module under a subdirectory is a suitable first pilot; the controller
source and existing baseline tests are protected.

1. Have a repository writer apply `agentic-SDLC` to the issue.
2. Confirm the issue receives a status comment and a proposed plan.
3. Request one revision with a new `/sdlc revise ...` comment.
4. Confirm that approving the old version is rejected.
5. Approve the current version with a new `/sdlc approve vN` comment.
6. Observe native sub-issues, sequential coding, scans, security review, testing,
   coverage comparison, and independent review.
7. In the `validate` run of `SDLC Checks`, open the `tests` job. Confirm that
   its validator step shows `The test sandbox passed its isolation probe` before
   the baseline suite and before the candidate suite.
8. Confirm no feature PR exists before all gates pass.
9. Inspect the final PR's plan hash, current-commit evidence, advisory review,
   and `SDLC / Complete` check. If enabled, complete the
   [feedback pilot](#feedback-pilot) first. Review and merge the final head yourself.
10. Confirm the epic and child tasks close after merge.

Also test pausing an in-flight job and a deliberately failing test on a disposable
pilot. On the same pilot, a test that writes a file in its checkout must fail
with `EROFS` or `EACCES`, and a test that connects to a public IP address must
fail with `ENETUNREACH`. A test that prints `::set-output name=blocker::x` must
not change the outputs of the `tests` job. Do not treat local mocks as evidence
that live credentials, billing, network policies, CodeQL licensing, or Copilot
behavior work in your organization.

## PR Feedback Rounds

Feedback is off when `prFeedback` is absent. To enable it, add this member
to the existing [control policy](../.github/sdlc/policy.json) through a
reviewed change. Do not replace the rest of the policy. The setting applies
to this repository and all registered targets. The tests do not depend on
this setting, so `npm run verify` passes with feedback on or off.

```json
{
  "prFeedback": {
    "autoRound": true,
    "sources": ["copilot_review", "pipeline_codeql"],
    "maxRounds": 3,
    "settleMinutes": 60,
    "resolveFixedBotThreads": true
  }
}
```

Select one or both sources, without duplicates. `maxRounds` is 1 to 10,
including the automatic round and any rounds with no findings. `settleMinutes`
is 1 to 1,440 and defaults to 60. No new App permission or webhook is needed.
Copilot code review requires access in the PR repository. Review requests
can use the actor's Copilot quota or AI credits. See
[target setup](target-setup.md#copilot-code-review).

With `autoRound: true`, the controller registers round 1 when it publishes
the feature PR. It polls on the normal reconciliation schedule, not on a
dedicated runner. A new review, push, or change from draft to ready cannot
authorize another round. With `autoRound: false`, the first round also
requires a command.

Use the exact command shown in `Controls:` on the **parent issue**. For
example, after round 1, the requester or a maintainer with repository write
access can post this new, unedited comment:

```text
/sdlc address r2
```

Use `r1` for a manual first round. The command requires `pr_open`, the next
number within the limit, no active round or job, and the controller's head
commit. PR comments are not commands. No other `/sdlc` command works in
`pr_open`. For work outside the plan, open a separate issue, not an amendment.

### What to Expect

The controller waits for the selected sources on the published commit.
Copilot needs a bot review and a completed `copilot-pull-request-reviewer`
check there. The controller requests a review if none exists or is pending.
While a Copilot review request is pending, an earlier review of the same
commit does not complete the source.
Pipeline CodeQL uses the advisory list from that commit's passing scan,
not GitHub code scanning alerts or AI Scan. Errors, unclassified findings
and security severity 7 or higher still block publication.

At the deadline the controller uses only completed sources. A source that
cannot be read at the deadline is incomplete. The issue status
names incomplete sources, omitted entries, and findings already addressed
in earlier rounds. A round accepts up to 30 entries within 24,000 serialized
characters, including separate thread references. It ignores human, resolved,
outdated and other-commit threads. It does not process the review overview.

No new findings means no jobs. Otherwise a read-only `review` job triages
each finding. A round with no fixes costs one job and posts its summary on
the issue. A typical repair costs eight jobs: triage, coding, `scan`,
`security`, `test`, `validate`, `document`, and `review`. Changes from tests
or documentation and further repairs can add jobs. All count toward the
same `maxJobs` limit (40 here). The initial feedback repair does not use
`maxRepairs`. Further repairs requested by gates do.

The controller makes the original PR a draft before pushing fixes. The
new head needs all six gates, a new advisory review with the round summary,
and `SDLC / Complete` before the controller marks the PR ready. It checks the
head again immediately before the ready change. If a push lands during that
change, the controller restores draft status. If the request fails or its
result is unknown, the next run checks the same PR. It retries the rollback
if the changed head is still ready. The PR body
still describes the commit and costs at creation. Read the new review for
CodeQL verdicts, which have no thread. Check the issue for current costs.

After successful processing the controller replies once per collected open
thread. A `fix` reply names the job and gated commit. A `decline` explains
the evidence. An `out_of_scope` reply suggests a separate issue. A `duplicate`
refers to its primary finding. Only fixed Copilot threads and duplicates of
fixed and resolved Copilot findings qualify for automatic resolution.
If a push lands during a resolution, the controller reopens the thread.
On retry it checks the original thread and skips a later human resolution.
A thread deleted or changed after collection gets no reply. The status
counts it, and the other replies continue.
No verdict dismisses an alert or suppresses a scanner result.

### Feedback Troubleshooting

| Observation | Action |
| --- | --- |
| Waiting for Copilot | Check the review commit and check run. HTTP `409` means a request is pending. A requested review that has not finished keeps the source incomplete. For a `403`, `404` or `422` refusal, request a Copilot review on the PR manually before the deadline. |
| `pipeline_codeql` incomplete | Inspect the registered scan's `advisories` output. A missing receipt is not a confirmed empty list. Do not substitute an unrelated scan. |
| No next command | Check `pr_open`, the active round, `maxRounds`, and the PR head. A new review does not restart the controller. |
| Not the original controller-owned PR | The PR author, feature marker at the start of the body, branch or base changed. The controller refuses `/sdlc address` and blocks an active round. Restore the PR, then a writer can use `/sdlc retry`. |
| Outside push | The controller completes any pending rollback before it discards the findings. If GitHub cannot confirm the rollback, let the next run retry. Do not merge the new head on the strength of the old check. |
| Copilot threads with no reply | The status counts threads deleted or changed after collection. The controller does not reply to them. |
| Blocked while the PR is a draft | Inspect the gate and remaining budgets. If the attempt or repair limit exhausts a gate repair, a writer can use `/sdlc retry` to resume `coding` with the same scope. The new head has no completion check. Do not mark the PR ready to bypass the gates. |
| Changed scope, trusted paths, or required baseline repair | Handle the prerequisite separately. Feedback cannot amend the published plan or change the baseline. Retry cannot override these checks. |
| Interrupted publication or reply | Let the next reconciliation resume from the saved round and check the original PR, commit and reply markers. Do not rerun a worker or edit state. |

### Feedback Pilot

1. Confirm the App can request a Copilot review on a disposable PR it created.
   Record any `403`, `404` or `422` response and try the human request path.
2. If using a `copilot_code_review` ruleset, check whether it runs for an
   App-authored PR. Measure the delay until the review and check both finish.
   Compare that delay and the polling interval with the 60-minute default.
3. Confirm the issue shows the correct source head and any missing sources.
   Check that a zero-finding round uses no jobs.
4. For an accepted fix, confirm the PR becomes a draft before the push.
   Verify all six gates, the review, and the completion check on the new
   head before the PR becomes ready. Inspect each reply and resolution.
5. Check whether the draft or ready transition requests another review.
   Confirm no second round starts until the authorized issue command.
   Check that a stale round number is rejected and human approval is still
   required after the last push.

## Registered Targets

This repository can act as a control plane for other repositories. A registered
target receives only a secret-free caller workflow; state, workers, and both App
keys stay here. A writer applies the intake label to a target issue, and the
requester and writers post `/sdlc` commands as comments on that same issue. The
feature branch, final PR, and `SDLC / Complete` check are published in the
target. See [Cross-Repository Intake](architecture.md#cross-repository-intake)
for the receipt checks and [Target Execution](architecture.md#target-execution)
for source handoff and publication.

Targets have not yet completed a live pilot. Register one disposable target
first and run the [bounded pilot](#5-run-a-bounded-pilot) against it; local tests
cannot prove the live Apps, artifact handoff, or target permissions.

### Transition from a same-repository controller

Cross-repository support is additive: the control repository remains its own
implicit target, keeps its existing `issues/<number>.json` state paths, and can
continue handling its own issues while serving registered targets. No registry
entry is needed for the control repository itself.

Moving a repository that runs its own controller to a different control plane is
a cutover, not a state migration. The old controller's state remains on that
repository's `sdlc-state` branch under `issues/`; the new control plane creates
separate state under `targets/<repository-id>/` on its own `sdlc-state` branch.
There is no automatic import or conversion. Keep the old branch for reference;
do not copy issue state between controllers or delete it as part of onboarding.

For each repository being moved:

1. Inventory its active lifecycles and pending jobs. Stop starting new work on
   the old controller and let active lifecycles finish, or pause them using that
   installation's documented recovery procedure. Do not have both controllers
   process the same issue.
2. Deploy and verify the new control plane with the target registered but
   disabled. Complete the target setup, caller and registry reviews, App
   installation, and permission checks before switching intake.
3. Disable the old controller in the target repository, then enable the target
   in the new control plane. Keep this order to avoid overlapping controllers.
   Have a writer apply the intake label to a fresh canary issue after enabling;
   a label event from before activation is not replayed.
4. Verify the canary's status comment, plan approval, checks, and final PR in
   the target repository before moving additional work. Existing open issues
   are not imported as active lifecycles; finish them on the old controller or
   deliberately re-intake them as new work after the cutover.
5. Repeat one target at a time, retaining the old state branch and controller
   configuration until the new path has been verified.

To roll back new intake, disable the target in the control-plane registry and
stop its caller workflow. Do not switch controllers in the middle of an active
lifecycle or delete either state branch. If work must return to the old
controller, first resolve the new controller's active jobs and GitHub artifacts
manually; its state is not visible to the old controller.

Follow [Target Repository Setup](target-setup.md) to register a target. Its
[setup](../scripts/sdlc-target-setup.sh) and
[verify](../scripts/sdlc-target-verify.sh) scripts check every requirement in
this section, render the caller, open the target pull request, and edit the
registry; they dry-run unless given `--apply`.

The intake pieces are:

| Piece | Location | Purpose |
| --- | --- | --- |
| Registry | [`.github/sdlc/targets.json`](../.github/sdlc/targets.json) | Target ID, name, enabled flag, activation time, receipt pin |
| Receipt workflow | [`.github/workflows/sdlc-intake-receipt.yml`](../.github/workflows/sdlc-intake-receipt.yml) | Callee that snapshots the label event into an artifact |
| Caller template | [`.github/sdlc/templates/sdlc-intake.yml`](../.github/sdlc/templates/sdlc-intake.yml) | Rendered into the target as `.github/workflows/sdlc-intake.yml` |
| Cursor | `targets/<id>/intake.json` on `sdlc-state` | Scan window and decided receipt runs |

A registry entry has this shape:

```json
{
  "id": 123456789,
  "repository": "octo-org/app",
  "enabled": false,
  "activatedAt": "2026-09-01T00:00:00Z",
  "intake": {
    "workflow": ".github/workflows/sdlc-intake.yml",
    "receiptRef": "<40-character commit SHA on this repository's default branch>"
  }
}
```

Use the numeric repository ID, not only the name, so a renamed or recreated
repository cannot inherit the registration. `activatedAt` excludes earlier runs.
`receiptRef` must be a commit on this repository's default branch that contains
the receipt workflow; the controller refuses receipts when it is not.

Render the caller by replacing `__CONTROL_REPOSITORY__` with this repository's
`owner/name`, `__RECEIPT_REF__` with `receiptRef`, and `__LABEL__` with the policy
label. Commit the result unchanged to the target's default branch: any edit,
including whitespace other than line endings, makes every receipt fail
authentication. Changing `receiptRef` requires re-rendering the caller in the
same change window.

Install the controller App on each target, with the same App permissions listed
in [Create a Controller App](#1-create-a-controller-app). A target owned by a
different account needs the App made public, because a private App installs only
on its owner's account. The controller requests only Actions read and Checks,
Contents, Issues, and Pull requests write for a target, scoped to its repository
ID, and refuses a token that differs. While any target is enabled, the
controller's Node step receives `SDLC_APP_PRIVATE_KEY` to mint those tokens;
with no enabled target, it does not.

A target must have the same visibility as this repository; see
[Exposure and Trust Domains](#exposure-and-trust-domains). If this repository is
private or internal, raise its access level under **Settings > Actions >
General > Access** so the target can call the receipt workflow: `organization`
for targets in the same organization, `enterprise` for other organizations in
the same enterprise, or `user` for a user-owned private repository's other
private repositories. The target's own Actions policy must allow GitHub-authored
actions. Receipt artifacts contain the issue title and body and are visible to
anyone who can read the target's Actions runs.

### Reader App

Workers never use the controller App to read target source. Create a second
GitHub App with webhooks disabled and one repository permission, Contents read;
Metadata read is added automatically. Install it under **Only select
repositories** on target repositories alone; it needs no installation here. Like
the controller App, it must be public to install on another account's targets.
Store its private key and numeric App ID in the [`sdlc-reader`](#sdlc-reader)
environment, never as repository secrets or variables.

A read-scoped token minted with the controller App's key would not reduce that
key's authority, and fetching parses untrusted Git data, so the fetching job
holds no publishing key. For each target job, the source job mints a token for
that one repository with Contents read only. It checks the target's identity and
exposure, then fetches the registered commits into a bare repository with hooks,
submodules, LFS, and credential helpers disabled, and uploads a Git bundle and
manifest. It runs only this repository's code, installed with
`npm ci --ignore-scripts`, and never checks out or runs target code.

Agent and check jobs download that artifact, verify the manifest against their
registered job and the bundle's SHA-256 digest, and restore the registered
commits offline. They receive neither App credential. The agent and test jobs
then install the target's locked dependencies with `npm ci --ignore-scripts`;
see [Target Requirements](#target-requirements). The restored repository's
`origin` is the local bundle, and an agent's GitHub tools address this
repository, so agents see the target issue only through lifecycle state.

### Target Requirements

- **Stack:** deterministic checks are the same as here: an npm lockfile,
  `npm ci` and `npm audit`, TypeScript, Node's test runner with c8 coverage, and
  CodeQL for JavaScript and TypeScript. Other stacks are blocked, not waived.
- **Registry:** every package in the target's lockfile must download from
  GitHub-hosted runners without credentials. The agent and test jobs install
  the target's dependencies there, before the agent firewall starts, and no job
  passes a registry token. While the agent runs, the firewall admits one npm
  registry, `registry.npmjs.org`. The agent runs the target's checks with the
  installed packages. The checks install only the committed lockfile, so a
  package that the agent adds never reaches them, but code that the agent
  copies into the target is part of its result.
- **Ignored output:** the target's `.gitignore` must ignore the output of its
  checks, such as `coverage/` and build directories. Agents run those checks,
  and the worker treats every untracked file that Git does not ignore as a
  proposed change. The agent job excludes `node_modules/` itself.
- **Coverage gate:** `validate` measures coverage with this repository's trusted
  c8 configuration, [coverage.json](../.github/sdlc/coverage.json), over the
  files that `policy.sourcePaths` selects. It does not use the target's scripts
  or c8 options, so a target `npm run verify` with weaker thresholds can pass
  while the gate fails. A coverage-ignore hint, such as `/* c8 ignore next */`,
  that hides a line that the baseline does not hide fails the gate. Hints that
  are already on the target's default branch stay allowed while they keep their
  place or move with their whole function. A test that changes
  or deletes a file that `policy.sourcePaths` selects also fails the gate.
- **Test sandbox:** the tests of both suites run in the
  [test sandbox](architecture.md#test-sandbox) as the unprivileged user
  `sdlc-test`. The whole checkout, including `node_modules`, is read-only, and
  `HOME` and `TMPDIR` are a private `/tmp`. Only loopback is available, so a
  target test cannot use the network. A target test that
  writes into its checkout, for example to a fixture or a cache under
  `node_modules`, fails with `EROFS` or `EACCES`. Write test data to
  `os.tmpdir()`. Code in a test process can still change its own coverage
  counts, so review target tests as code that can change the coverage result.
- **Policy:** this repository's [policy](../.github/sdlc/policy.json) applies to
  every target, including source, test, docs, and protected path patterns,
  thresholds, and budgets. Lay the target out to match, or use a separate
  control plane.
- **Size:** the bundle carries the full history of the registered commits and
  is limited to 256 MiB. A larger target fails its source job; history is never
  silently truncated.
- **CodeQL:** CodeQL scans target code in this repository's Actions. Confirm the
  Code Security entitlement covers that use; a public control repository is not
  a licensing workaround.

### Exposure and Trust Domains

Anyone who can read this repository can read what the pipeline mirrors from a
target: issue text, plans and collected feedback in state, worker logs, source bundles, and other
Actions artifacts. Before each source fetch and each reconciliation, the
controller refuses a target whose repository ID or name no longer matches the
registry, or that is less visible than this repository, ranked private,
internal, then public.

That check is necessary but not sufficient: two private repositories can have
different readers. Register a target only after confirming that everyone who
can read this repository may read the target, and use a separate control plane
for a target with a narrower audience.

GitHub adds the opposite constraint: a repository can call a reusable workflow
in a private or internal repository only when the caller is no more visible
than the callee. A public target cannot call this repository's receipt workflow
if this repository is private or internal, and an internal target cannot if it
is private. Together the two rules mean a target must have exactly this
repository's visibility. This prototype repository is public, so it can serve
only public targets.

### Target CI

The controller App pushes intermediate feature branches and opens the final PR
in the target. Those events can trigger the target's own workflows, which then
run generated code with whatever secrets and token permissions the target
grants. Review the target's workflows before registering it: keep `push` and
`pull_request` CI low-privilege, keep deployment credentials behind protected
environments, and never run candidate code from `pull_request_target`.

### Manual Target Runs

Run the controller manually with the `target` input set to a repository ID to
scan that target immediately, optionally with `issue` for one target issue.
Receipts and target comment commands are otherwise read every 10 minutes.
Receipts older than 24 hours are not accepted: after a longer controller outage,
remove and reapply the label. Disabling a target freezes its lifecycles in place;
re-enabling it resumes them. A manual run whose `target` input names a disabled
or unregistered target fails with
`Target <id> is not an enabled registered target`; scheduled runs and manual
runs without inputs skip disabled targets.

## Coding and Repair Evidence

The [Coding profile](../.github/agents/code.agent.md) maps each assigned criterion
and relevant worked example to an observable result and check before editing.
It adds regression coverage within permitted paths, treats test code as scanned
source, and verifies the actual consumer entry point, including build output,
module or asset resolution, and the launch working directory or server root.
Checks use approved available tools; static markup or DOM-mock assertions do
not establish browser behavior. Only manual follow-up explicitly permitted by
the approved plan may remain pending without blocking required validation.

Repairs start from the current diagnostic's checker or command, rule, path, and
line where available, not an earlier agent's explanation. The agent distinguishes
candidate regressions from pre-existing or protected defects and infrastructure
failures. It uses a bounded reproduction and focused checks; missing evidence or
protected-file repairs require an actionable `blocked` report, not a blind search
or weaker gate. Final evidence records commands, working directories, exit
statuses, and limitations. `npm run verify` runs typecheck, coverage tests, and
build; it is not CodeQL execution or proof of browser behavior.

Before expensive investigation and after meaningful progress, the coding agent
writes a provisional `blocked` report beginning `Coding work incomplete` and
packages it with `node control/src/worker.ts collect`. Trusted preparation seeds
both coding and Security with an initial incomplete-work blocker. The final
upload attempts to retain the last packaged result, but runner termination can
prevent capture. A valid structured `incomplete_work` report from the current
job can retain a bounded draft for a registered successor. Failed workflows
still cannot supply accepted results or gate evidence. Source, approved plan,
trusted workflow revision, task, execution breakdown, and step must all match
before restoration. The successor inspects and validates the draft afresh.

The summary includes scope and changes, acceptance and evidence, outstanding
work, and the stop reason and handoff. `pass` requires completed assigned work
and required coding checks; later independent gates are not self-approved.
The structured recovery contract does not prove semantic completeness, but does
enforce bounded routing and authority. Workers can query the shared permission
checker, including the exact immutable baseline test list, before proposing edits.

## Test Design and Coverage

The [Testing agent](../.github/agents/test.agent.md) derives a starting test plan
from the approved behavior, request, and established public contracts. Sparse
test instructions alone are not a blocker. Its summary maps criteria to inputs,
actions, independently justified expectations, risk, tests, and execution status.
Relevant positive, negative, boundary, repeated-operation, state-transition,
failure-recovery, and regression cases fill gaps without inventing product rules.

An undefined expected outcome requires a precise question, ideally resolved in
Research before implementation. Testing returns `blocked` for such ambiguity,
unavailable required validation, or unfinished testing. A demonstrated production
defect returns `changes_requested` with the reproduction and failing command in
the summary: that outcome does not publish proposed test changes. The subsequent
attempt must re-establish the tests at its registered commit, not assume an
unaccepted test patch was preserved on the branch.

Only permitted test paths may change, and tests present at `state.baseSha` remain
immutable. The agent runs new or changed tests and relevant regressions, reports
actual exit codes and counts, and distinguishes its results from the controller's
later full-suite and coverage checks. Browser rendering, touch behavior, and
visual accessibility remain unverified by Node or DOM-mock tests. Later human
checks explicitly assigned by the approved plan stay pending; they cannot
silently replace required automated validation.

This is guidance for test design and honest reporting. The report schema does
not independently prove the coverage map is complete. Test-only permissions,
immutable baseline tests, deterministic validation, and coverage gates remain
unchanged.

The shared worker instructions tell research, coding, and testing the coverage
gate. The trusted c8 configuration measures the files that `policy.sourcePaths`
selects. Candidate coverage must meet `policy.coverage.lines` and
`policy.coverage.branches` and must not drop more than `policy.coverage.maxDrop`
points below the baseline. A passing `npm run verify` in the source does not
prove that the gate passes. Agents remove a branch that no input can reach or
add a test that reaches it, and they do not add coverage-ignore hints. A test
job that finds a new branch that no test can reach reports
`changes_requested` with a `candidate_defect` that names the file and line, so
a coding repair runs before `validate`.

`capabilities.coverage` in `.sdlc-context.json` gives these rules. Its
`baseline` gives the line and branch percentages of the current base commit
when a baseline preflight measured them under the current trusted harness. The
optional `coverage` job of that preflight runs the baseline suite without
credentials. The numbers are context for agents, never gate evidence: the
`validate` stage measures both suites again. They are absent when
`policy.preflight` is off and until a baseline preflight passes. The
controller keeps them when it adopts a trusted revision that changes no
protected path, at approval or between jobs. A new base commit, such as after
an amendment integration, and the new trusted revision of `/sdlc amend` remove
them. Intake, approval against a moved base, and `/sdlc revise` run a baseline
preflight that measures them again.

## Documentation Edits

The shared worker instructions and the [Documentation profile](../.github/agents/document.agent.md)
permit the `document` stage to propose changes only within `policy.docsPaths`.
The `test` stage remains limited to `policy.testPaths`, and only `code`, `test`,
and `document` may propose file changes. Protected paths and existing baseline
tests remain immutable regardless of these path allowances. Other agent stages
must leave the source checkout unchanged.

Documentation proposals use the existing report and collect contract. The
controller validates and publishes accepted changes; agents receive no direct
GitHub write authority. Accepted doc changes invalidate older gate evidence and
return the lifecycle to scanning before final review. No-change documentation
results continue directly to review.

## Incomplete Security Reviews

The [Security profile](../.github/agents/security.agent.md) reviews the full
integrated diff, prioritizing scanner diagnostics and changed trust boundaries.
It must list reviewed, not-applicable, and pending areas, distinguish confirmed
defects from suspicions, identify protected-path blockers, and record the exact
remaining work. It must not return `pass` while required review is unfinished.
Those completeness instructions guide the model; they are not a semantic
validator of its claims.

After validating a registered Security job, trusted preparation seeds
`.sdlc-output/result.json` with an initial `blocked` result stating that review
has not started. The agent updates its provisional report and runs the existing
collect command after meaningful progress. Checkpoints stay `blocked` until a
final outcome is justified. The fixed `always()` upload step attempts to retain
the last packaged result even when inference fails. Checkpoints are local until
that upload succeeds; runner termination can still prevent capture entirely.

When collecting a failed worker workflow, the controller posts a stable
**Worker attempt diagnostics** comment before recording its cost. It includes
the registered stage, job, source and trusted revision, plan hash, run link,
measured or unavailable usage, applied cap (or labeled fallback), and reported
or unknown pre-emption signal. For failed Security runs, it also includes up to
6000 characters of the last available checkpoint/result, after validating the
job, commit, plan, and read-only change policy. Missing or invalid checkpoints
are labeled unavailable, never treated as completed work. A failed run cannot
provide passing evidence even if its uploaded report claims `pass`.

Successful worker workflows with unavailable telemetry or reported pre-emption
also receive diagnostic warnings. Diagnostic comments are idempotent by job and
run, separate from accepted evidence, and remain visible after a retry starts.
Comment retries cannot double-charge the run. Failed-stage retry budgets,
human commands, and current-commit acceptance checks remain unchanged. An
explicit legacy `blocked` report still blocks. A structured `incomplete_work`
checkpoint uses bounded continuation; an approval conflict requests a decision.

For an interrupted review:

1. Read the attempt comment and linked `sdlc-result`, `sdlc-cost`, and `agent`
  artifacts. Distinguish missing progress from an actual list of finished
  checks. The checkpoint excerpt is untrusted context, not proof or authority.
2. Compare the captured cap with measured usage and proxy errors. The model
  cannot infer remaining credits from the configured limit, and neither
  proximity to the cap nor HTTP 403 alone proves exhaustion.
3. Resolve the cause before a manual retry. A replacement Security job must
  revalidate previous observations at its registered commit. Protected-path
  findings require maintainer changes, not a waiver or a blind repair loop.

Automatic rejection based solely on `preempted` remains deferred. A successful
workflow with a valid `pass` report can still advance despite a telemetry
warning. Before adding that gate, conduct a separately authorized experiment
on a disposable lifecycle: compare a deliberately constrained run with a normal
run, inspect actual proxy-stop evidence, verify `true` versus `false`/unknown
outputs, and confirm incomplete reviews cannot publish. Do not lower a shared
repository cap while unrelated work is active. No such live experiment is run
by the local test suite.

Deploy the controller and generated workflow together after draining older
runs. Older code may reject the new nullable cost fields. Existing numeric
receipts remain readable and persisted lifecycle state stays at version 2;
this change adds no new required state fields or permissions.

## State Upgrades

The controller writes `schemaVersion: 2`. Its shared loader accepts valid
version-1 records with or without `spend`, validates their complete structure,
and upgrades them in memory. Workers only read; the controller persists upgrades
using the original state-file SHA before processing commands, PR disposition, or
terminal-state early returns. Scheduled reconciliation includes all stored issue
records, even when their issues or PRs are closed. For a quiescent finished
record, it reads only the state file, as described below.

Existing cost totals and `job.costedRun` receipts are preserved. Records without
`spend` start a new recorded-cost tally with `spend.historyComplete: false`.
Issue status and newly created PR summaries label these totals "earlier costs
unavailable"; they are not the full historical lifecycle cost. Later runs add to
the tally without clearing that warning. This migration does not reconstruct
past costs or rewrite existing PR descriptions. Version-1 records that already
have cost totals retain them with `historyComplete: true`.

Deferred accounting adds optional `pendingCosts` to version 2. Existing records
without it remain valid; no counters or approvals are reset. New entries preserve
an unsettled job's original identity, deadline, and any observed measurements
across interruptions. Empty queues are omitted. The extension cannot reconstruct
jobs already discarded by older code or safely retry receipts already marked
`job.costedRun`; existing totals and history flags are preserved, not backfilled.
Older strict version-2 readers reject this field, so drain older runs before
deployment and retain `pendingCosts` support in any rollback.

Observed-model reporting adds optional `models` arrays to cost receipts,
pending observations, and `spend`, without changing the state version. Records
without them load unchanged; model history is not inferred or backfilled.
Deploy the controller and recompiled agent workflow together after draining
older runs, and preserve these fields in any rollback because older strict
readers reject them. Model availability does not change `historyComplete`,
which describes cost accounting, not completeness of the model list.

The collection-only attribution extension adds optional `usageHistory`,
`requestedModel`, `tokenUsage`, and accepted-result metadata, plus optional task
and dispatch-attempt fields on retained identities. Version 2 remains unchanged;
legacy records are not backfilled. All of these fields require upgraded readers
on the controller and workers, including during rollback.

Recovery adds optional version-2 fields: `recoveries`, `retryAt`, `amendment`,
`amendmentHistory`, `planVersion`, `preflight`, `vendorRepair`, `maintenanceRecovery`,
`dependencyChoices`, and `dependencyPatches`. Plans may carry hashed `policy`;
tasks may carry requirement IDs, block references and execution steps; new jobs
bind an `executionHash`, optional `stepId`, preflight purpose and probe SHA.
Old states and report payloads load without these fields. New permissions are
never inferred from old prose, and new preflight is not backfilled as evidence.
Older strict readers cannot load the new fields or phases. Drain old runs and
deploy controller, worker, policy, profiles, Markdown workflow and generated
lockfile together. Preserve these readers in any rollback.

PR feedback adds optional `prFeedback`, scan evidence `advisories`, the
`triaging` phase, and job purpose `pr_feedback` with `findingsHash` to version 2.
The optional `pendingReady` and `pendingReopen` fields are part of that round.
Version 1 rejects `prFeedback`. Records without it load unchanged. Enabling
the policy does not start automatic rounds on existing PRs or reconstruct
old advisory receipts. Drain old runs before deploying the controller,
worker, review profile, checks workflow, agent Markdown and generated lockfile
together. Retain support for these records in any rollback.

Quiescent finished records add optional `quiescent: true` to version 2. The
controller sets it on a `merged` lifecycle, or a `cancelled` lifecycle without
a feature PR, after its pending costs settle and its final status comment write
succeeds. Later reconciliations read the state file, persist any migration, and
return before they read the issue, its comments, or the PR. A failed status or
state write leaves the field unset, so the next scan tries again. A `cancelled`
lifecycle with a feature PR stays in the full scan, because a reopened PR can
still merge. A relabel or a new receipt still finds the stored record, so it
cannot start a second lifecycle. The first scan after deployment writes the
field once for each finished record; no counters, approvals, or costs change.
Older strict version-2 readers reject the field, so drain older runs before
deployment and retain `quiescent` support in any rollback.

Baseline coverage adds optional `baselineCoverage` to version 2: the line and
branch percentages of the last baseline preflight that measured them, with the
measured `baseSha` and the trusted `controlSha`. Records without it load
unchanged, and agents get no baseline numbers until the next baseline preflight
passes; the numbers are never backfilled. Older strict readers reject the
field, so drain older runs, deploy the controller, worker, and checks workflow
together, and retain the field in any rollback.

Amendment retention adds optional `retention` to version 2: the completed task
IDs that the last decomposition after an integrated amendment kept, and the
reasons for each other one. Records without it load unchanged; it is not
backfilled for earlier amendments. It is display only and grants no completion.
Older strict readers reject it, so drain older runs before deployment and
retain the field in any rollback.

Revision history adds optional `revisions` to version 2: the feedback of each
accepted `/sdlc revise`, with the plan version that it requested, the actor, the
comment ID, and the time. Records without it load unchanged. Earlier revisions
are not backfilled, so an amendment of such a lifecycle has only the previous
approved plan and its own feedback. Older strict readers, including workers of
the older revision, reject it, so drain older runs before deployment and retain
the field in any rollback.

Structured scan blockers add the diagnostic `tool` values `audit` and `secrets`
to version 2. A recovery for a failed dependency audit or a secret finding
stores them in its blocker. Records without them load unchanged. Older strict
readers reject a record that has them, so drain older runs before deployment
and retain both values in any rollback.

The attempted-action keys of a recovery now also bind each job's
`executionHash` and probe SHA. The keys stay opaque strings, so no field
changes and no record is rewritten. A key stored before the upgrade does not
match a new key, so a recovery that is active during the upgrade can get one
more automatic attempt. The `maxJobAttempts` and `maxRepairs` budgets still
apply.

The controller now rejects `/sdlc pause` for a blocked or paused lifecycle.
This rule adds no field, so no record changes. A record that a pause moved from
`blocked` before the upgrade has no marker, and a writer's `/sdlc resume` can
still return it to its stored stage one time without the retry checks. Before
you resume a paused lifecycle after the upgrade, read the issue. If the
lifecycle was blocked before the pause and its status comment lists a recovery
in `waiting_approval`, `waiting_maintainer`, `exhausted`, or `rejected`, do not
resume it. A paused status comment does not show a pending amendment, so also
read the issue's record on the `sdlc-state` branch: `issues/<number>.json`, or
`targets/<id>/issues/<number>.json` for a registered target. If the record has
an `amendment` field, do not resume the lifecycle either. Use
`/sdlc amend <feedback>`, `/sdlc revise <feedback>`, or `/sdlc cancel` instead.

For an existing installation:

1. Set `SDLC_ENABLED=false`. Wait for running controller and worker jobs to
  finish, or cancel them in Actions, and cancel queued runs of the old revision.
  The variable alone does not stop jobs already running.
2. Deploy the reviewed upgrade to the default branch while disabled. Do not
  edit or delete state records on `sdlc-state`, close issues or PRs, or relabel
  issues to work around the old missing-`spend` validation error.
3. Set `SDLC_ENABLED=true` and start a new controller run on the default branch,
  leaving its optional issue input empty to reconcile all stored records, or
  let the next scheduled run do so. Do not rerun an old failed workflow revision.
4. Check that the controller succeeds, records now have `schemaVersion: 2`, and
  affected issue summaries qualify their cost history. If an active lifecycle
  reports a changed trusted revision, use a maintainer-requested
  `/sdlc amend <feedback>` to retain source, or `/sdlc revise <feedback>` to start
  over, then approve the new proposal. Migration does not bypass that gate. A lifecycle with
  an open feature PR remains managed through PR review.

A failed or conflicting migration write stops that issue's reconciliation before
other effects. The next run reloads state: if the write never committed, it retries
the migration; if the response was lost after the commit, it reads version 2 and
does not migrate again. Malformed costs, invalid authority fields, and unknown
schema versions still fail validation rather than being defaulted or discarded.

Once version-2 records exist, older code that only understands version 1 is not
a compatible rollback. Any rollback must retain version-2 read/write support;
restoring old state can lose accepted work and cost receipts.

## Recovery

Controller runs are serialized. Actions may coalesce pending events; every
10 minutes the schedule rereads durable state and issue commands. It can also
be run manually from the Actions tab, optionally for one issue, one
[registered target](#registered-targets), or one issue in a registered target.

- A lost dispatch is rediscovered by job identity, actor, and workflow revision,
  then retried within policy if no run appears.
- A transient `404`, `408`, `429`, rate-limited `403`, or `5xx` while retrieving
  a completed worker artifact, or a successful listing where that artifact is
  not visible yet, preserves the registered job for another reconciliation. If
  retrieval remains unavailable past the job timeout, it consumes one
  infrastructure failure.
- A transient failure after a branch write can recover the matching commit.
  Do not manually rewrite the state file to work around a failed run.
- Structured failures are classified using path policy and diagnostic evidence.
  Legacy repair feedback retains its bounded coding path; missing or malformed
  results consume infrastructure attempts.
- Use `/sdlc retry` only for eligible infrastructure or legacy blocks, or the
  [feedback gate repair](#feedback-troubleshooting) described above.
  Structured approval, maintenance, unsafe-output and other exhausted
  recoveries reject unchanged retries. Do not use GitHub's rerun button on
  worker jobs: rerun attempts are deliberately excluded from trusted results.
- The status comment's `Controls:` line lists only the commands that the
  current state accepts. For example, it omits `/sdlc retry` while a recovery
  record rejects it, and lists `/sdlc amend <feedback>` only after a plan approval.
- `/sdlc pause` stops active work only. The controller rejects it for a blocked
  or paused lifecycle, and the reply lists the commands that the state accepts.
  Thus a pause and a resume cannot restart a stage that `/sdlc retry` rejects.
  A pause still works while a task-local recovery waits and other ready work runs.
- A comment from the requester or a writer that starts with `/sdlc` but matches
  no command form gets one `Command rejected:` reply with the correct form. The
  controller records the comment and does not read edited comments, so post the
  corrected command as a new comment. The same comment from any other account
  stays an ordinary comment, with no reply and no state write.
- Before PR publication, if the default branch name changes, use full `/sdlc revise ...`. For scope or
  protected-path changes, choose a scoped amendment or full revision and approve
  the new plan. A trusted-baseline amendment requires a maintainer. Movement outside
  protected paths is adopted as the trusted workflow revision between jobs;
  it does not automatically rebase the candidate branch. Earlier branches remain
  available for inspection. Changes limited to the target registry, the receipt
  workflow, or intake templates do not stop running lifecycles unless they change
  that lifecycle's own target binding.
- Cancellation saves any unsettled accounting identity while invalidating
  in-flight results, before requesting cancellation of the worker run. A late
  receipt can update costs; a late result cannot restart the lifecycle.

`SDLC_ENABLED=false` prevents new controller transitions and worker starts.
For an immediate emergency stop, also cancel in-progress controller and worker
runs in Actions. Removing the label or closing the issue cancels that lifecycle.

Logs and artifacts are retained according to Actions policy; worker evidence
artifacts request 14-day retention. Durable state and issue/PR summaries retain
the links, not perpetual copies of expiring artifacts. Adjust retention for
your audit needs through a reviewed workflow change.

### Structured Recovery

The amendment and baseline maintenance routes below apply before publication.
During PR feedback, these requirements block the round instead. See
[Feedback Troubleshooting](#feedback-troubleshooting).

Workers report `blocker.category`, `scope`, affected `paths`, the conflicting
`constraint`, structured `diagnostics`, and proposed `remedies`. The controller
does not treat these claims as authorization. It checks baseline ownership and
protected paths, binds records to the original job and commits, and persists
attempt fingerprints before another job is dispatched.

| Category | Recovery |
| --- | --- |
| `transient` | Bounded retry with an earliest retry time of 30 seconds, then exponential backoff |
| `candidate_defect` | Targeted coding repair within both repair and attempt budgets; a failed test check reports one only for a proven candidate cause, see [Blocked Validation Repairs](#blocked-validation-repairs) |
| `incomplete_work` | Continue the original registered stage, or execute an explicitly permitted acceptance-preserving coding split; a deterministic check stage reruns an identical input only once |
| `approval_conflict` | Prepare an amendment only for an already approved plan when no ready work or pending amendment prevents it and the trusted head is current; otherwise wait for a decision |
| `decision_required` | Use an exact unused option only when the approved plan contains a matching grant; otherwise use the human amendment path |
| `capability_gap` | Wait for a maintainer prerequisite; do not treat protected paths or missing tools as baseline defects or dispatch maintenance; a secret-scan finding uses this route unless every finding names only staged dependency files |
| `baseline_defect` | Prepare a separate maintainer patch for the exact diagnosed files; a failed dependency audit uses this route because the policy protects lockfiles |
| `unsafe_output` | Reject without applying changes or bypassing a gate |

The scheduled reconciler runs every ten minutes, so backoff is an earliest
retry time, not a promise of a 30-second restart. Artifact and cost retrieval
retain their existing same-job, timeout-bounded recollection behavior.
Recovery attempt counts are separate from the global 40-job and two-repair
budgets, which never reset merely because a worker changes its explanation.
Identical deterministic repair keys stop early. A continuation of a `scan`,
`validate`, or `integrate` check also stops when its input was already rerun:
the same commit, revision, and plan give the same result. Stage/task/step
fingerprints avoid sharing one retry counter between unrelated work. History has at most
40 recovery records and 40 amendment decisions. Only one current draft is kept,
limited to 300 KB of serialized changes; lifecycle writes are capped at 1 MB.

A task-local blocker or exhausted automatic recovery marks that task unavailable
and allows another dependency-ready task to run. Its dependents stay unavailable.
Automatic retries and incomplete-work continuations resume their registered stage,
not always coding. Repository-wide trust or baseline failures stop feature work.
No unresolved recovery can satisfy final publication.
Worker permission queries use `node control/src/worker.ts check <path>...` and
the same validator as publication. This is a path-policy check, not authorization
for a new feature or a guarantee the complete patch is publishable.

Baseline-test immutability is separate from protected-path drift. Tests present at
`state.baseSha` cannot be edited by feature workers, whether or not they match
`isProtectedPath`. An upstream change to an unprotected baseline test does not
alone trigger trusted-revision blocking. Adopting that workflow revision between
jobs does not incorporate the change into the feature or replace its baseline.

### Bounded Delegated Decisions

Research may propose up to ten `plan.policy.decisionGrants` in a plan. Each grant
defines a question, two to six exact option IDs, selection criteria, and optional
requirement IDs. The requester or a repository writer must approve the plan
before any grant is usable. Grants authorize only the listed choice, not code
changes, scope expansion, plan approval, or gate waivers.

A worker can return a decision only with a `decision_required` blocker, an exact
grant ID and option ID, a rationale, and observable evidence. The controller
accepts it only from a registered post-approval job bound to the still-current
plan; when requirement IDs are specified, the job's task must cover all of them.
Each grant can be resolved once per plan. The controller persists the decision
with its source, workflow, plan, run, and job identity, invalidates all prior gate
evidence, and resumes the same stage with current-plan decisions in context.
The final PR records the choice, rationale, evidence, and run link. A revised
plan does not inherit old decisions.

This route is for small, reversible ambiguity, not contradictory hard
requirements or missing authorization. An ungranted, invalid, or already-used
choice follows the normal amendment path; before the first plan approval, use
`/sdlc revise`. A `capability_gap` is different: the controller waits for a
maintainer to supply the required tooling, permission, or protected-path access.
It is never reclassified as a baseline defect based on its paths and never
enables the maintenance worker. After the prerequisite is available, explicitly
amend or revise the plan to restart affected work. When the gap is a missing
package or a check that the agent could not run, first open the agent run and
confirm that the `Install source dependencies without lifecycle scripts` step
passed. The agent is told not to install packages, and the checks install only
the committed lockfile, so a fix belongs in the source's protected manifests or
in the registry access described in
[Target Requirements](#target-requirements).

### Scoped Amendments

Use a new standalone `/sdlc amend <specific changed constraint and remedy>`
comment only when a plan is already approved. Before the first approval, use
`/sdlc revise` to change the plan or recheck a repaired baseline. Eligible approval
conflicts can prepare an amendment automatically after unrelated ready work
finishes, provided no amendment is already pending and the trusted head is current.
The controller retains the source commit and task history, snapshots the target
default-branch commit and issue text, and asks Research for a versioned amendment.
Research cannot approve it. The displayed plan includes structured requirements,
repair permissions, dependency declarations, and a hash covering all of them.

Below the plan, the amendment comment has a section "Changes from approved plan
vN". It lists the added, removed, and changed requirement IDs and shows a diff of
their text, one line for each requirement, in ID order. Each text is a JSON
string. Spaces show as typed, and line breaks, tabs, and other invisible
characters show as escapes such as `\n` or `\u00a0`, so a change in whitespace
is visible. Characters that only look alike, such as letters from different
scripts, are not marked. The diff is limited to 8000 characters, escapes
included: a note gives the number of changes that it does not show, and the
JSON block above has every requirement. The section names each other
plan-policy field that changed, with the old and new values of a scalar field
such as `allowTaskSplits`. It ends with a preview of the completed tasks that
the controller keeps if decomposition copies each completed task unchanged, and
the reason for each other one. Decomposition after integration decides, so the
result in the issue status can differ. The section is display only; approval
still binds the plan hash.

Research gets the amendment request, the previous approved plan, and
`state.revisions`, the feedback of each accepted `/sdlc revise`. The issue text
in the request does not include the decisions of those revisions, so the
previous approved plan takes precedence over it. The plan also takes precedence
over `state.revisions`: it is newer than each revision, and it keeps the
decisions of approved amendments, which `state.revisions` does not record.
Research changes only the requirements that the amendment feedback names, and
its summary lists each changed requirement ID.
Before you approve, compare the requirement changes with the amendment feedback.
If the proposal changes a requirement that the feedback does not name, for
example when a revision decision goes back to the issue text, or an amendment
decision goes back to earlier revision feedback, reject it and
amend again with more specific feedback. `state.revisions` keeps the newest
accepted revisions, at most 20 and at most 24000 characters of feedback in
total, each with the plan version that it requested, the actor, the comment ID,
and the time. A later `/sdlc revise` adds to it and does not clear it. Amendment
feedback is not added: the approved amendment plan carries its decisions into
the next amendment.

Approve with `/sdlc approve-amendment vN`, or reject with
`/sdlc reject-amendment vN`. The requester or a writer may decide ordinary scope
changes. A writer is required for a trusted-baseline change, a baseline-repair
recovery, an unresolved maintainer prerequisite, or an explicit integration
resolution. Approval checks the exact source, target baseline, workflow revision,
issue snapshot, and proposal version.
A moved baseline or changed issue needs a fresh `/sdlc amend ...`; this replaces
the stale proposal with a higher version without losing source. Rejection does
not reset budgets or grant a legacy retry path.

A credential-limited `integrate` job computes a deterministic three-way tree
merge without executing candidate code. The controller independently recomputes
its hash and publishes only that tree to a new versioned feature branch without
force. An identical published commit is recovered after a lost acknowledgement.
Conflicting edits are not silently chosen. Research may propose at most ten
`planPolicy.integrationResolutions` with exact base/source/target blob SHAs and
replacement content. These require maintainer approval and may only resolve
actual conflicts in unprotected application files. Baseline tests, protected
paths, symlinks and unrelated edits are rejected. The entire plan-policy payload
is bounded to 16 KB, so larger conflicts require separate maintainer work.

After integration, decomposition revalidates the task graph and requirement-ID
coverage. The decomposition agent copies each completed task of the earlier
breakdown with its ID, title, description, acceptance criteria, dependencies,
and requirement IDs unchanged, unless the amendment changes the scope of that
task, and adds new tasks for new work. The controller keeps a completed task
only for such an exact copy whose own requirements keep their text in the
approved amendment and whose dependencies stay complete. A new requirement thus
keeps the unchanged completed tasks when it goes to a new task, and a changed
requirement runs again each task that names it. A task that names no
requirement keeps its work only when the whole requirement set is unchanged.
Legacy plans without structured requirements retain code but revalidate task
completion through new jobs. The issue status then shows
"Amendment vN kept K of M completed tasks", followed by each completed task that
runs again and why: the fields that differ, the changed requirements, a missing
task ID, or a dependency that is not complete. If every task is retained
complete, decomposition proceeds directly to scanning without another coding
job. Every required final gate runs on the new commit;
preflight, old passing evidence, and a successful integration are not substitutes.

A looser match, for example on only the ID, the acceptance criteria, and the
requirement IDs, would keep more work after a reworded decomposition. It is not
used, because a title or a description can define scope. Change this rule only
through a reviewed maintainer decision that records that tradeoff.

### Dependency Preflight

`policy.preflight` is enabled in this repository. New intake and full revisions
scan the current baseline before research. A baseline preflight also measures
the baseline's coverage for agents; see
[Test Design and Coverage](#test-design-and-coverage). Newly declared vendored dependencies
are staged in disposable scanner workspaces before feature implementation.
Only exact public npm package versions and `package/` archive members are
supported. Each file has an approved path, SHA-256 and runtime/types/license
role. Package scripts are disabled, subprocess credentials are not forwarded,
compressed input is bounded to 20 MB, individual extracted files to 512 KB, and
the normal aggregate change budget still applies.

CodeQL and secret scanning inspect the staged bytes with the normal policy.
The manifest audit still audits the lockfile; it does not pretend to inventory
vendored files. Up to three explicitly proposed dependency variants may be
preflighted in order. Human approval binds the alternatives and their pins.
If all fail and no patch permission was proposed, a new decision is required.
A secret finding in staged bytes also selects the next alternative, but only
when every finding of the scan names a staged dependency file. A report that
also names another file, or that cannot name the file of each finding, waits
for a maintainer instead. Patch permission never covers a secret finding, so if
all alternatives fail, a new decision is required. A failed check without a
structured cause reruns the same alternative once. The next alternative is a
new input, so the same failure can rerun it too. All alternatives share one
`maxJobAttempts` budget.

An explicit `vendorSecurityPatches` list can permit fixes only to named pinned
non-license files with a registered CodeQL finding. Before approval, the controller
holds the repair at the approval gate. After approval it registers a dependency-only
repair, records upstream and patched hashes, and requires an installed-byte rescan
before decomposition. Every later candidate scan verifies the original bytes or
current-plan patch provenance. Licenses, protected manifests and scanner policy
remain unchanged. This is bounded public-npm vendoring support, not permission
to fetch arbitrary URLs, install packages, omit a declaration, or waive findings.

### Baseline Maintenance

The `maintain` agent leaves the feature checkout unchanged and returns proposed
file replacements separately as `maintenanceChanges`. It cannot execute a modified
harness or create a PR. The controller displays a patch hash and bounded preview.
Review the full result artifact, not just a truncated preview, before issuing
`/sdlc propose-maintenance JOB HASH` as a repository writer.

That exact command durably authorizes only draft publication. The controller
verifies the baseline, hash, file ownership and regular-file types, then creates
or reuses `agentic/maintenance-JOB-HASHPREFIX` and its draft PR. It does not modify
the feature branch, approve reviews, change settings, or merge. Branch and PR
retries reuse the same identity after lost responses. Maintainers must inspect
the diff and required CI, then merge through normal rules. Some protected
workflow changes may exceed the App's permissions and require a direct maintainer
change instead; the system does not elevate credentials.

After merge, use a maintainer-requested scoped amendment to retain feature work.
If the defect was found before any approved plan exists, use full `/sdlc revise`
to recheck the repaired baseline and begin research. Existing issue #28 is not
automatically resumed by deploying these changes; its current scope and new
trusted revision still require the appropriate explicit decision.

### Cost Receipt Failures

A completed workflow can still have an unreadable or invalid `sdlc-cost`
receipt. Cost retrieval errors use the same retry classification as result
retrieval: transient errors retain the registered job until its
`jobTimeoutMinutes` deadline (90 minutes from job creation by default).
Recovered retrieval is charged once and continues normal result validation.

Malformed receipts and non-retryable download failures consume one worker
failure immediately; transient failures still occurring after the deadline do
the same. The controller clears that attempt without accepting its result and
registers a replacement in the same stage while the failure budget remains.
At `maxJobAttempts` consecutive failures (two by default), the lifecycle becomes
`blocked` instead of repeatedly reading the same bad receipt. The issue status
identifies the stage, job, bounded error detail, and run link.

Known totals are preserved and `spend.historyComplete` is set to `false` when
active-job cost collection is abandoned. Previously observed pending values are
settled once; no missing duration or credits are invented. This bounded worker
failure path handles thrown retrieval and validation errors. Explicit `null`
telemetry and costs of abandoned jobs use the independent path below.

Inspect the linked run and correct the cause before a manual `/sdlc retry`.
Do not rewrite the receipt as zero, lower validation gates, or use GitHub's
worker rerun button. Changes to protected controller code still require the
normal trusted-revision recovery process.

### Deferred Cost Collection

Before pause, cancellation, replanning, or replacement drops a dispatched,
uncosted job, the controller saves its compact identity in `pendingCosts` in
the same state write. Failed cancellation or a lost response cannot erase that
identity. Incomplete receipts are also retained there when an active stage
continues or advances. Pending values are excluded from aggregate totals and
shown as pending in status, not charged again on every read.

Scheduled, completion-event, and manual reconciliation use the job's original
workflow, actor, trusted revision, and first-attempt run ID, even after the
current plan changes. Abandoned running jobs receive cancellation retries.
Accounting runs before paused, blocked, cancelled, merged, and closed-issue
returns. It reads costs only, never old worker results, and cannot authorize
changes or satisfy a gate. Transient accounting API failures do not stop a
newer job or consume its infrastructure-failure budget.

The collection deadline is fixed at first deferral plus `jobTimeoutMinutes`
(90 minutes by default). Retries, resume, and revision do not extend it. A
complete receipt settles once; partial reads retain known credits, stop signals,
the largest observed runner duration, and an available original cap. Tally
updates and queue removal are one compare-and-swap state write. Failed writes
retry from persisted state; a committed write with a lost response is not charged
again on reload.

If telemetry is still incomplete after the deadline, or a lookup or receipt
fails permanently, automatic collection stops with an **Incomplete cost
accounting** comment. Only observed values are added and
`spend.historyComplete` becomes `false`; unavailable is never measured zero.
The comment retains the original job, commit, plan, and any run reference.
Check those records manually if further accounting is needed. Recovering another
receipt never clears an earlier incomplete-history warning. Turning
`SDLC_ENABLED` off also stops these reconciliation attempts until re-enabled.

### Blocked Scan Repairs

1. Read the stored failure and repair feedback, not just the most recent
  controller conclusion. A successful scheduled controller run can correctly
  leave an issue blocked after two consecutive worker failures.
2. For CodeQL, start with the rule, file, line, and severity in the repair
  feedback. If they are unavailable, inspect the linked scan's validator step
  and `sdlc-codeql` SARIF artifact. A missing report is not a clean scan. Test
  files are scanned too, so a newly added test can trigger a repair even when
  the preceding source-only scan passed. Fix the reported code without
  suppressing rules or lowering thresholds.
3. For a dependency audit, read the "Security scan diagnostics" section. It
  names `package-lock.json` or `npm-shrinkwrap.json`, and gives each high or
  critical advisory with its GHSA ID, package, range, installed locations, and
  fix. The lockfile is a protected path, so the controller requests baseline
  maintenance in a preflight and in a candidate scan, and does not rerun the
  audit. Review the maintenance proposal and publish it with the exact
  `/sdlc propose-maintenance` command, or fix the lockfile through an ordinary
  reviewed PR. After the merge, continue with `/sdlc amend` or `/sdlc revise`.
  Do not lower the audit level. If npm could not run the audit, the section
  shows the npm error, and the check reruns once.
4. For a secret finding, the section names the rule, the file, and the line,
  never the secret. The `sdlc-security` artifact keeps the redacted Gitleaks
  report. Revoke or rotate the credential first: removal from the source does
  not make an exposed credential safe. Then remove it through a reviewed
  change, and continue with `/sdlc revise`, or with `/sdlc amend` when an
  approved plan exists. The controller never sends a secret finding to a coding
  repair or a maintenance proposal. In a dependency preflight, a finding only
  in staged dependency files selects the next approved alternative instead; see
  [Dependency Preflight](#dependency-preflight). A report that also names
  another file, or that has a diagnostic without a path, still waits for a
  maintainer.
5. If the repair worker failed without a result, inspect its `agent` and
  `sdlc-cost` artifacts. Compare recorded inference usage and proxy failures
  with the per-run cap before changing authentication or billing. The compiler
  can report HTTP 403 as authentication failure without setting the
  pre-emption flag. Do not raise limits or repeatedly retry without a diagnosis.
6. For a legacy or eligible infrastructure block, when the cause is resolved under the same approved scope and trusted revision,
  a writer can post a new standalone `/sdlc retry` comment. This resumes the
  stored phase with the same feedback, clears consecutive worker failures, and
  retains job and repair counters. Ordinary comments do not update job feedback,
  and GitHub's worker rerun button does not create an acceptable replacement.
7. If the fix changes protected controller code or workflows, deploy it through
  human review, then use a maintainer `/sdlc amend <specific findings and recovery scope>`
  and approve the exact amendment to retain source. Full `/sdlc revise` remains
  available when starting over is intended. Retry
  cannot bypass the trusted-revision check or automatically refresh old feedback.

### Blocked Validation Repairs

The `validate` stage first compares coverage-ignore hints, before any code
runs. It then runs the baseline suite and then the candidate suite. After each
suite, it confirms that each measured source file keeps the bytes that it read
before that suite. The
trusted test validator classifies only a candidate failure that it can prove: a
new hidden line, TypeScript errors, failing tests, a measured file that the
candidate tests changed or deleted, or coverage below the policy
minimum or below the baseline. It reports the failure as a `candidate_defect`
with `tests` diagnostics. The controller then requests a targeted coding repair
within the repair and attempt budgets. A repair makes a new candidate commit, so
every gate runs again.

1. Read the recovery comment. Its "Test diagnostics (untrusted check data)"
  section names the new or moved hidden lines, the type errors, the failing tests with
  their locations and first error lines, or the files with uncovered lines and
  branches and the baseline and candidate percentages. Coverage gaps that the
  candidate added come first.
2. A `coverage.ignore` diagnostic lists the lines that a candidate hint hides
  and the baseline does not hide at the same place. These include a new hint, a
  hint that moves to hide other text, a copy of hidden code, new code in an
  existing `ignore start` range, and a hint that moves with its line into other
  code. Remove the new hints, then add
  tests that run the code or remove code that cannot run. Leave the baseline's
  hints and the lines that they hide in place. A hint can move only in a block
  of moved lines that hides the same lines and has at least 20 letters and
  digits of code, not comments, on its visible lines, such as a whole function.
  Each removed baseline line supports one moved line, so a copy of a moved
  block fails. A moved `ignore start` range with no visible lines, a move that
  also changes the code next to the hint, and a file that changed too much to
  align also fail. To keep such a
  move, merge it to the default branch in a reviewed PR first, and then use
  `/sdlc amend <feedback>`.
  A `coverage.source` diagnostic names a measured file that the candidate
  tests changed or deleted after this check, for example to add a hint or to
  remove an uncovered file. Change the tests so that they leave measured files
  unchanged. In the test sandbox, the checkout is read-only, so such a test
  fails first with `EROFS` or `EACCES` in its failure text. Write test data to
  `os.tmpdir()`.
3. A diagnostic sets `path` only when a coding repair may change that file.
  Protected files and test files appear only in the message text. Thus a
  failing immutable test asks for a source repair, never for baseline
  maintenance.
4. If the section is missing, inspect the linked run's validator step and the
  `sdlc-coverage` artifact. It keeps the `lcov.info` and `tests.tap` reports and
  the collected raw coverage data of both suites. The validator wrote these
  copies; the sandbox directories are not uploaded.
5. A baseline failure, a timeout, a signal, or output that the validator cannot
  parse has no structured cause. Node reports a test timeout, and a test file
  that a signal stopped, as a failed test; the validator ignores those records.
  A baseline test that changes or deletes a measured file is a baseline
  failure. A test sandbox that fails its probe, an unexpected entry in the raw
  coverage directory, and a unit that a signal, a core dump, an out-of-memory
  kill, or a time limit stopped also have no structured cause. The validator
  reads that unit result from `systemctl show`, because `systemd-run` returns 1
  for some of these results, as for a failing test. The validator and systemd
  each allow 2 minutes for the isolation probe and 10 minutes for each test
  suite. If the probe reports a missing isolation property, check that the job
  runs on `ubuntu-latest`. Do not weaken the unit.
  An unexpected raw coverage entry, such as a symbolic link, means that a test
  wrote into `NODE_V8_COVERAGE`; review that test. `Test sandbox output
  collection failed` means that the test user could not make its output
  directories readable; a test may have changed their permissions.
  The check reports `incomplete_work`, which
  reruns the same input once and then blocks. Repair the baseline or the
  environment through a reviewed change, then continue as in
  [Blocked Scan Repairs](#blocked-scan-repairs).
6. The tests job runs candidate code in the test sandbox. That code cannot
  change the control tools or the job's files, or write its outputs directly.
  The validator prints its output between `::stop-commands::` markers, so it
  cannot send workflow commands such as `set-output` or `add-mask`.
  It writes the TAP report that the diagnostics come from and its own raw
  coverage data. The
  result job accepts a test blocker only when the tests job failed, and only
  for a repository-wide `candidate_defect` whose diagnostics all come from
  `tests` and whose paths a coding repair may change. Other output falls back to
  the generic failed-check blocker.
7. Repair the code or add tests. Do not lower thresholds, change the coverage
  policy, add coverage-ignore hints, or remove existing tests.
