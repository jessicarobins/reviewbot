import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { URL } from 'node:url';
import { load } from 'js-yaml';

const workflow = load(
  readFileSync(
    new URL('../.github/workflows/review.yml', import.meta.url),
    'utf8',
  ),
);
const steps = workflow.jobs.review.steps;
const review = steps.find((step) => step.id === 'ocr');

test('only follow-up pushes wait before any review work', () => {
  const first = steps[0];
  assert.equal(
    first.if,
    "github.event_name == 'pull_request_target' && github.event.action == 'synchronize'",
  );
  assert.equal(first.run, 'sleep 90');
  assert.equal(review.with.checkpoint_range, 'true');
  assert.match(review.with.full_review, /issue_comment/);
});

test('the free router gets a bounded investigation target without sacrificing required checks', () => {
  assert.equal(review.with.llm_model, 'openrouter/free');
  assert.match(review.with.background, /8 context-gathering rounds/);
  assert.match(review.with.background, /every assigned file is covered/);
  assert.equal(review.with.max_tokens_budget, undefined);
});

const summarize = (t, report, env = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'review-summary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'ocr-review.ABC12345');
  mkdirSync(dir);
  const output = join(root, 'summary.md');
  if (report)
    writeFileSync(join(dir, 'ocr-result.json'), JSON.stringify(report));
  const step = steps.find(
    (step) => step.name === 'Summarize review coverage and usage',
  );
  execFileSync('bash', ['-eo', 'pipefail', '-c', step.run], {
    env: {
      PATH: process.env.PATH,
      RUNNER_TEMP: root,
      GITHUB_STEP_SUMMARY: output,
      RANGE_MODE: 'full',
      RANGE_REASON: 'corrupt_checkpoint',
      CHECKPOINT_AFTER: '',
      ...env,
    },
  });
  return readFileSync(output, 'utf8');
};

test('partial reviews report actual coverage and usage without leaking findings or file names', (t) => {
  const result = summarize(t, {
    summary: {
      files_reviewed: 3,
      input_tokens: 500,
      cache_read_tokens: 300,
      output_tokens: 50,
    },
    manifest: {
      coverage: {
        selected: [{}, {}, {}],
        completed: [{}],
        reused: [{}],
        failed: [{ path: 'private-path', classification: 'timeout' }],
      },
    },
    retry_report: { total_requests: 4 },
    tool_calls: { total: 7 },
    comments: ['private-comment'],
  });
  assert.match(result, /full \(corrupt_checkpoint\)/);
  assert.match(result, /did not advance/);
  assert.match(result, /2\/3 files, 1 timed out/);
  assert.match(result, /4, tool calls — 7/);
  assert.match(result, /500, including 300 cached/);
  assert.match(result, /Output tokens — 50/);
  assert.doesNotMatch(result, /private-/);
});

test('reports checkpoint success, missing metrics and a no-op separately', (t) => {
  assert.match(
    summarize(
      t,
      { manifest: { coverage: { selected: [{}], completed: [{}] } } },
      { CHECKPOINT_AFTER: 'abc', RANGE_REASON: 'ok', RANGE_MODE: 'checkpoint' },
    ),
    /Checkpoint advanced/,
  );
  assert.match(summarize(t), /Usage report unavailable/);
  assert.match(
    summarize(t, undefined, { RANGE_REASON: 'same_head_noop' }),
    /already reviewed/,
  );
});
