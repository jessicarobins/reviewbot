import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.equal(first.run, 'sleep 180');
  assert.match(review.run, /--from "\$RANGE_FROM" --to "\$RANGE_TO"/);
});

test('the free router gets a bounded investigation target without sacrificing required checks', () => {
  assert.equal(workflow.jobs.review.env.OCR_MODEL, 'openrouter/free');
  assert.match(
    workflow.jobs.review.env.REVIEW_GUIDANCE,
    /8 context-gathering rounds/,
  );
  assert.match(
    workflow.jobs.review.env.REVIEW_GUIDANCE,
    /every assigned file is covered/,
  );
  assert.doesNotMatch(JSON.stringify(steps), /deepseek|--max-tokens-budget/);
});

const summarize = (t, report, env = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'review-summary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = join(root, 'summary.md');
  if (report)
    writeFileSync(join(root, 'ocr-result.json'), JSON.stringify(report));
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

// Execute the actual workflow scripts against a synthetic PR and the pinned
// posting helper. Only the pinned Git checkout needs network access.
const stepById = (id) => steps.find((step) => step.id === id);
const execute = async (id, github, context, env) => {
  const outputs = {};
  const core = {
    info: () => {},
    warning: () => {},
    setOutput: (key, value) => {
      outputs[key] = value;
    },
  };
  const script = stepById(id).with.script;
  const { runInNewContext } = await import('node:vm');
  const { createRequire } = await import('node:module');
  await runInNewContext('(async () => {' + script + '})()', {
    github,
    context,
    core,
    process: { env },
    require: createRequire(import.meta.url),
  });
  return outputs;
};

test('the last fully published SHA survives partial reviews and model changes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'review-flow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const helper = stepById('helper');
  assert.match(helper.uses, /^actions\/checkout@[a-f0-9]{40}$/);
  const { repository, ref, path } = helper.with;
  assert.equal(repository, 'alibaba/open-code-review');
  assert.match(ref, /^[a-f0-9]{40}$/);
  assert.equal(helper.with['persist-credentials'], false);
  assert.equal(helper.with['sparse-checkout-cone-mode'], false);
  // Reproduce an ESM caller with its own package boundary.
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  const checkout = join(root, path);
  const upstream = (...args) =>
    execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', checkout]);
  upstream('remote', 'add', 'origin', `https://github.com/${repository}.git`);
  upstream(
    'sparse-checkout',
    'set',
    '--no-cone',
    ...helper.with['sparse-checkout'].trim().split('\n'),
  );
  upstream('fetch', '-q', '--depth=1', '--no-tags', 'origin', ref);
  upstream('checkout', '-q', '--detach', 'FETCH_HEAD');
  assert.equal(upstream('rev-parse', 'HEAD'), ref);
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  let index = 0;
  const commit = () => {
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '-qm',
      'test-' + index++,
      '--allow-empty',
    );
    return git('rev-parse', 'HEAD');
  };
  const base = commit();
  const first = commit();
  const second = commit();
  const latest = commit();
  git('checkout', '-q', '--detach', base);
  const rewritten = commit();
  let head = first;
  let comment;
  const save = async ({ body }) => {
    comment = {
      body,
      id: 1,
      html_url: 'https://example.org/1',
      user: { type: 'Bot', login: 'github-actions[bot]' },
    };
    return { data: comment };
  };
  const github = {
    rest: {
      pulls: {
        get: async () => ({
          data: { head: { sha: head }, base: { ref: 'main' } },
        }),
      },
      issues: {
        listComments: async () => ({ data: comment ? [comment] : [] }),
        createComment: save,
        updateComment: save,
      },
    },
  };
  const context = {
    repo: { owner: 'org', repo: 'test' },
    issue: { number: 4 },
    runId: 42,
    runAttempt: 1,
    eventName: 'pull_request_target',
    payload: { action: 'synchronize' },
  };
  const env = {
    ...workflow.jobs.review.env,
    GITHUB_WORKSPACE: root,
    RUNNER_TEMP: root,
    BASE_REF: 'main',
    MERGE_BASE: base,
    RULES_PATH: join(root, 'rules.json'),
  };
  writeFileSync(env.RULES_PATH, '{}');
  const range = () =>
    execute('range', github, context, { ...env, HEAD_SHA: head });
  const post = async (scope, terminal, outcome = 'success', to = head) => {
    const manifest = {
      input: { resolved_head: to, resolved_base: scope.from },
      terminal_state: terminal,
      coverage: {
        selected: [{ path: 'test.js' }],
        completed: terminal === 'complete' ? [{ path: 'test.js' }] : [],
        failed:
          terminal === 'complete'
            ? []
            : [{ path: 'test.js', classification: 'timeout' }],
        reused: [],
      },
    };
    writeFileSync(
      join(root, 'ocr-result.json'),
      JSON.stringify({ comments: [], manifest }),
    );
    return execute('post', github, context, {
      ...env,
      RANGE_FROM: scope.from,
      RANGE_TO: to,
      RANGE_MODE: scope.mode,
      CARRY: scope.carry,
      FINGERPRINT: scope.fingerprint,
      OUTCOME: outcome,
    });
  };
  // GitHub's scripts run in the caller repository. Use the temporary git
  // repository for ancestor checks without changing the test process cwd.
  const original = process.env.GIT_DIR;
  process.env.GIT_DIR = join(root, '.git');
  t.after(() => {
    if (original === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = original;
  });
  const initial = await range();
  assert.equal(initial.from, base);
  await post(initial, 'partial', 'failure');
  assert.equal((await range()).from, base);
  assert.equal((await post(initial, 'complete')).checkpoint_after, first);
  assert.equal((await range()).reason, 'same_head_noop');
  env.BASE_REF = 'another-base';
  assert.equal((await range()).reason, 'base_changed');
  env.BASE_REF = 'main';
  comment.user = { type: 'User', login: 'untrusted' };
  assert.equal((await range()).reason, 'author_unverified');
  comment.user = { type: 'Bot', login: 'github-actions[bot]' };
  head = second;
  env.OCR_MODEL = 'different-test-model';
  const delta = await range();
  assert.equal(delta.from, first);
  assert.equal((await post(delta, 'partial', 'failure')).checkpoint_after, '');
  assert.equal((await post(delta, 'partial')).checkpoint_after, '');
  assert.equal((await post(delta, 'complete', 'failure')).checkpoint_after, '');
  head = latest;
  const prior = comment.body;
  await post(delta, 'complete', 'success', second);
  assert.equal(comment.body, prior);
  const recovery = await range();
  assert.equal(recovery.from, first);
  assert.equal((await post(recovery, 'complete')).checkpoint_after, latest);
  context.eventName = 'issue_comment';
  assert.equal((await range()).from, base);
  context.eventName = 'pull_request_target';
  head = rewritten;
  assert.equal((await range()).reason, 'not_ancestor');
  writeFileSync(env.RULES_PATH, '{"rules":[]}');
  assert.equal((await range()).reason, 'config_changed');
});

test('failed reviews distinguish quota, temporary throttling and invalid credentials without exposing provider data', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'review-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (code, daily, completed = []) => {
    const report = {
      manifest: { coverage: { selected: [{}, {}], completed, reused: [] } },
      retry_report: {
        requests: [
          { attempts: [{ status_code: code, request_id: 'private-id' }] },
        ],
      },
    };
    writeFileSync(join(root, 'ocr-result.json'), JSON.stringify(report));
    const { status, stdout } = spawnSync(
      'bash',
      ['-eo', 'pipefail', '-c', steps.at(-1).run],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: root,
          GITHUB_STEP_SUMMARY: join(root, 'summary'),
          DAILY_LIMIT: String(daily),
        },
      },
    );
    assert.equal(status, completed.length ? 0 : 1);
    assert.doesNotMatch(stdout, /private-id/);
    const summary = summarize(t, report);
    assert.match(summary, new RegExp('HTTP ' + code + ' failed attempts — 1'));
    assert.doesNotMatch(summary, /private-id/);
    return stdout;
  };
  assert.match(run(429, true), /::error::.*daily free quota/);
  assert.match(run(429, false), /::error::.*rate limited/);
  assert.match(run(401, false), /::error::.*authentication/);
  assert.match(run(503, false, [{}]), /::warning::Partial coverage/);
});

test('only daily exhaustion interrupts the reviewer and allows it to flush results', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'review-stop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = join(root, 'outputs');
  writeFileSync(output, '');
  const run = (reason) =>
    spawnSync(
      'bash',
      [
        '-eo',
        'pipefail',
        '-c',
        `
    ocr() {
      trap 'echo flushed; exit 1' TERM
      echo '429 Too Many Requests {"message":"Rate limit exceeded: '"$REASON"'."}' >&2
      sleep 2
      echo finished
    }
    ${review.run}`,
      ],
      {
        timeout: 8000,
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: root,
          GITHUB_OUTPUT: output,
          REASON: reason,
        },
      },
    ).status;
  const report = () =>
    readFileSync(join(root, 'ocr-result.json'), 'utf8').trim();
  assert.equal(run('free-models-per-minute'), 0);
  assert.equal(report(), 'finished');
  assert.equal(readFileSync(output, 'utf8'), '');
  assert.equal(run('free-models-per-day-high-balance'), 1);
  assert.equal(report(), 'flushed');
  assert.equal(readFileSync(output, 'utf8'), 'daily_limit=true\n');
});
