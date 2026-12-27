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

The workflow requests one OCR review pass and low reasoning effort from
models that support it. Within a pass the reviewer can make multiple calls.
The trusted rules ask it to reuse evidence, limit follow-up searches to open
questions, and finish after covering the assigned changes and required checks.
There is no aggregate token cap. The per-task timeout remains 15 minutes.

The review step streams OCR progress into the Actions log. Treat logs as
repository data because they can include file paths, task labels and error
details. Review artifact uploads remain disabled.

For the next few runs compare coverage, elapsed time, tool calls and output
tokens for similarly sized changes. Cached reads are already included in
OpenRouter prompt tokens. Check for skipped groups before interpreting a drop
in usage as an improvement.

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
