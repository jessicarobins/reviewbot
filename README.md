# Open Code Review reusable workflow

This repository provides an advisory GitHub Actions workflow around the pinned
`alibaba/open-code-review` action. It reads workflow settings, mandatory review
rules, skill metadata, skill files, and references from the calling
repository's trusted default branch. Pull request content is passed to OCR only
as review input.

## Review model routing

The [reusable workflow](.github/workflows/review.yml) sends an ordered
[model list](https://openrouter.ai/docs/guides/routing/model-fallbacks) to
OpenRouter. It tries `openrouter/free` first. If that route fails, including
on provider rate limits, OpenRouter can send the review to
`deepseek/deepseek-v4-flash`. The fallback uses the caller's existing API key
and can consume paid credits. Check that the key allows that model and has
a spending limit appropriate for the repository.

No dashboard preset is needed. Account-wide limits or insufficient credits
can still prevent a review. Check the coverage summary on the pull request
because incomplete reviews are advisory.

## Review work and diagnostics

On follow-up pushes, the workflow waits 90 seconds before calling OCR.
Keep the per-PR cancellation group in the caller below so a newer push cancels
the waiting job. The delay uses runner time but makes no model requests.
Opening a PR, marking it ready and requesting a manual review skip the delay.

The workflow requests one review pass and low reasoning effort. Both the
planner and reviewer receive a target of eight context-gathering rounds per
group, with independent reads batched together. This is guidance. The pinned
action does not expose the CLI's `--max-tools` flag, which has a minimum of
50 rounds. Mandatory checks still apply. The per-task timeout remains 15
minutes and there is no aggregate token cap.

### Reading the Actions summary

Compare coverage, elapsed time, model requests, tool calls and tokens on PRs
of similar size. Cached reads are included in input tokens. A smaller token
count with more files timing out may indicate less coverage. The summary
reads numeric fields from the pinned action's temporary report with `jq`.
It never uploads the report. Logs can include file paths and tool details.

A checkpoint represents a completed review of a commit range. A partial
first run leaves a summary without a checkpoint. OCR may report this as
`corrupt_checkpoint` on the next push. A partial later run can retain the
last valid checkpoint. Changing review guidance changes the configuration
fingerprint, so existing PRs can receive one full review after rollout.

The pinned action has no per-file checkpoint input. The CLI also requires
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
- Partial OCR failures are advisory and reported in the Actions summary.
- Incremental reviews, checkpoints, review concurrency, and outdated-thread
  resolution behavior match the source lineaday workflow.

## Local checks

Run `npm install`, `npm run lint`, `npm run format:check`, and `npm test`.
