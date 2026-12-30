# Open Code Review reusable workflow

This repository provides an advisory GitHub Actions workflow around the pinned
`alibaba/open-code-review` CLI and its GitHub comment helper. It reads workflow settings, mandatory review
rules, skill metadata, skill files, and references from the calling
repository's trusted default branch. Pull request content is passed to OCR only
as review input.

## Review model routing

For both full and incremental reviews, the [workflow](.github/workflows/review-job.yml)
asks OpenRouter to try `openrouter/free` first. If a request fails, including
when the daily free allowance runs out, OpenRouter can route that request to
`mistralai/mistral-5-flash`. The fallback uses paid OpenRouter credits.
The reviewer continues in the same session. If both routes fail, check
the Actions summary and request another review with `/review`.

## Review ranges

The workflow fetches PR commits as Git objects and keeps the trusted base
checked out. It passes explicit `--from` and `--to` commits to the CLI.
After preparing the caller’s rules, a separate sparse `actions/checkout`
fetches only the helper and its package metadata from a pinned upstream
commit into `.reviewbot-ocr/`. Both checkouts disable persisted credentials.
The pinned GitHub helper checks the bot author and PR number before reading
a checkpoint from the review summary. It advances the saved commit only
after the CLI succeeds, coverage is complete and publication succeeds.
A newer push during review prevents publication of stale results.

- Initial reviews, reopened PRs, ready-for-review events and authorized
  manual commands cover the whole PR from its merge base.
- Follow-up pushes start at the last successfully reviewed commit. An
  unchanged head skips the model call and keeps the existing summary.
- A missing or invalid checkpoint, changed base or merge base, rewritten
  history or changed review policy triggers a full review.
- The policy fingerprint covers the CLI version, guidance and rules.
  Model routing is deliberately independent. Bump the policy version when
  changing other review semantics. Existing checkpoints from the old
  action trigger one full review on migration.

## Reviews after CI

Call the reusable workflow from a `workflow_run` completion event to let CI
absorb rapid pushes. Filter the caller by the CI workflow name and path,
successful `pull_request` runs, and a single associated PR matching the tested
head. Use `github.event.workflow_run.pull_requests[0].number` for concurrency.
Include `ready_for_review` in CI triggers so draft PRs get checked when ready.

Reviewbot compares the run with the live PR before checkout. Closed, draft,
superseded and ambiguous runs skip review. If GitHub omits the PR association
(for example on some forks), use an authorized `/review` command. CI-triggered
reviews use the last valid checkpoint, including on a rerun. Manual reviews
always request full coverage. Never load artifacts or execute PR code in this
privileged workflow.

### Showing review progress on the pull request

GitHub associates the workflow run with the default branch for both
`workflow_run` and `issue_comment`. To show a check on the actual PR commit,
call `jessicarobins/reviewbot/.github/workflows/review-job.yml@v1` with
`publish_check: true`. Grant the calling job only `contents: read`,
`pull-requests: write`, `issues: write` and `checks: write`. The job inherits
these permissions. The default `review.yml` wrapper keeps the original
permissions and does not create a check.

The check links to the specific run attempt. Success means the revision has
complete review coverage, even when there are findings. Partial coverage and
failures are red. Superseded reviews are cancelled. The check is advisory
unless explicitly required by branch rules.

## Review work and diagnostics

By default, on follow-up pushes, the workflow waits 180 seconds before calling OCR.
Keep the per-PR cancellation group in the caller below so a newer push cancels
the waiting job. The delay uses runner time but makes no model requests.
Opening a PR, marking it ready and requesting a manual review skip the delay.

Set `with: { slim_automatic_reviews: true }` on the calling job to run
automatic PR reviews immediately on `ubuntu-slim`. Keep per-PR cancellation
enabled. Rapid pushes can spend more model tokens because review can start
before the next push arrives. Slim jobs have a 15-minute limit. The review
step gets up to 14 minutes, with up to 13 minutes per group. Slow setup
reduces the available time so the CLI can collect results and the workflow
can publish findings and close the PR check. Request `/review` for a full
review on the standard runner if a large PR runs out of time.

The workflow requests low reasoning effort for both routes. Mistral rejects
requests that disable reasoning. OCR still plans
larger changes and runs one review pass. Up to four groups can run at once.
On standard runners each group gets 15 minutes for planning and review within the 37-minute
job deadline.

The planner and reviewer aim for eight context-gathering rounds per group,
batching independent reads together. The CLI enforces its minimum supported
limit of 50 tool rounds per subtask plus a final submission round. Mandatory
checks still apply. There is no aggregate token cap.

### Reading the Actions summary

Compare coverage, elapsed time, model requests, tool calls and tokens on PRs
of similar size. Cached reads are included in input tokens. A smaller token
count with more files timing out may indicate less coverage. The summary
reads numeric fields from the CLI's temporary report with `jq`.
It never uploads the report. Logs can include file paths and tool details.

For a failed review with HTTP 403 attempts, the workflow checks the pinned
CLI’s temporary stderr for OpenRouter error responses. The Actions summary,
annotation and PR check show fixed hints such as a spending limit, region
restriction, content filter or HTML block page. These are clues inferred
from the response, not confirmed root causes. An unrecognized message or
missing body leaves the cause unknown. The diagnostic never copies provider
text, headers, identifiers, prompts or file paths into those outputs. HTTP
402, 429 and 401 retain priority when several statuses occur together.

A checkpoint represents a completed review of a commit range. A partial
first run leaves a summary without a checkpoint. OCR may report this as
`corrupt_checkpoint` on the next push. A partial later run can retain the
last valid checkpoint. Changing review guidance changes the configuration
fingerprint, so existing PRs can receive one full review after rollout.

The checkpoint covers the entire selected range. The CLI also requires
the same base and head commits to resume a session. Reusing a file result
after another commit would require checking related changes, such as a
modified caller of an unchanged function. Keep the last complete checkpoint
until the reviewer can safely invalidate dependent results.

## Adoption

1. Add the caller workflow below and use the moving `@v1` channel. Configure
   `OPENROUTER_API_KEY` in the caller repository. The `v1` branch advances to
   `main` only after CI passes, so projects switch once and receive later
   reviewbot updates without changing their workflow file. This managed channel
   follows reviewed changes merged to `main`; use a full commit SHA instead if
   you need an immutable pin and want to update it manually.
2. Keep the project's mandatory rules in its own `AGENTS.md` and
   `.github/skills/code-review/SKILL.md`. Add skills under
   `.agents/skills/<name>/SKILL.md`; each file must start with YAML frontmatter
   containing `name` and `description`.
3. Add repository-specific code review policy and secret settings independently
   in each project. Nothing project-specific is built into this shared selector.

```yaml
name: Open Code Review

on:
  pull_request_target:
    types: [opened, reopened, ready_for_review, synchronize]
  issue_comment:
    types: [created]

permissions:
  contents: read

jobs:
  review:
    if: >-
      github.event.sender.type != 'Bot' &&
      (
        (github.event_name == 'pull_request_target' && !github.event.pull_request.draft) ||
        (
          github.event_name == 'issue_comment' &&
          github.event.issue.pull_request &&
          contains(fromJSON('["OWNER", "MEMBER", "COLLABORATOR"]'), github.event.comment.author_association) &&
          (github.event.comment.body == '/review' || github.event.comment.body == '/open-code-review')
        )
      )
    concurrency:
      group: open-code-review-${{ github.event.pull_request.number || github.event.issue.number }}
      cancel-in-progress: true
    permissions:
      contents: write
      pull-requests: write
      issues: write
    uses: jessicarobins/reviewbot/.github/workflows/review.yml@v1
    secrets:
      OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
```

## Skill selection

The trusted base checkout supplies a name/description catalog for every
`SKILL.md` outside ignored dependency/build directories. The review rule asks OCR to shortlist using
those descriptions, then inspect each candidate against the PR diff and
relevant surrounding code, including imports and call sites. OCR reads the
selected skill and only relevant references on demand in the same pass. Empty
catalogs are supported. Keep skill content and project keywords out of this
repository.

The generated OCR rules require the caller's root `AGENTS.md` and
`.github/skills/code-review/SKILL.md` by default. Projects with a different set
of mandatory paths can pass `mandatory_rule_paths` to the reusable workflow.
Before reporting a failure, the reviewer checks whether imports, aliases,
SDK contracts, guards or mock defaults disprove it. A finding needs a reachable
trigger and impact or a specific conflict with a mandatory project rule.
Personal style preferences and speculative future changes are out of scope.

The reviewer groups examples with the same cause and fix under one accurate
changed-line anchor. Independent failures stay separate. A verified issue
without an inline anchor goes in the summary with its location and reason.
Missing evidence for a required check is a coverage gap.

These instructions apply within each review task. Separate tasks can still
report the same problem. OCR's incremental posting check handles overlapping
line ranges, so similar findings on different lines can still appear.

Vendored skill documents under `.agents/skills/**` and
`**/vendor/**/SKILL.md` are excluded as review targets even though markdown
inclusion is enabled. Guidance can still be loaded from those trusted
base-branch paths.

## Behavior retained

- PR reviews and authorized `/review` or `/open-code-review` requests.
- Trusted default-branch checkout; PR code is read as a diff, never executed.
- Partial reviews with coverage remain advisory. A failed review covering
  zero files fails the check. The summary counts failed HTTP attempts
  without publishing raw provider messages.
- Inline comments are deduplicated. Follow-up pushes leave review threads
  open for human resolution.

## Local checks

Run `npm install`, `npm run lint`, `npm run format:check`, and `npm test`.
Workflow tests use Git, Bash and jq. They reproduce the pinned sparse
checkout from GitHub and exercise the helper against a synthetic
Git history and a mock GitHub API. No provider key is needed.
