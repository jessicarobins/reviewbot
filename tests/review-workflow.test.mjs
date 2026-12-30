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
    new URL('../.github/workflows/review-job.yml', import.meta.url),
    'utf8',
  ),
);
const steps = workflow.jobs.review.steps;
const review = steps.find((step) => step.id === 'ocr');

test('only standard follow-up pushes wait before any review work', () => {
  const first = steps[0];
  assert.equal(
    first.if,
    "github.event.action == 'synchronize' && github.event_name == 'pull_request_target' && !inputs.slim_automatic_reviews",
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
  assert.doesNotMatch(JSON.stringify(steps), /--max-tokens-budget/);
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
    setFailed: (message) => {
      outputs.failure = message;
    },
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

test('only successful CI for one current, open, ready PR resolves review refs', async () => {
  const pr = {
    number: 4,
    state: 'open',
    draft: false,
    head: { sha: 'a'.repeat(40), ref: 'feature', repo: { id: 12 } },
    base: { ref: 'main' },
  };
  const run = {
    event: 'pull_request',
    conclusion: 'success',
    actor: { type: 'User' },
    head_sha: pr.head.sha,
    head_repository: pr.head.repo,
    head_branch: pr.head.ref,
    pull_requests: [pr],
  };
  const resolve = (changes = {}, live = pr) =>
    execute(
      'refs',
      {
        rest: {
          pulls: {
            get: async ({ pull_number }) => {
              assert.equal(pull_number, 4);
              return { data: live };
            },
          },
        },
      },
      {
        eventName: 'workflow_run',
        payload: { workflow_run: { ...run, ...changes } },
      },
      {},
    );
  assert.deepEqual(await resolve(), {
    number: 4,
    base: 'main',
    head: pr.head.sha,
  });
  for (const change of [
    { event: 'push' },
    { conclusion: 'failure' },
    { conclusion: 'cancelled' },
    { actor: { type: 'Bot' } },
    { pull_requests: [] },
    { pull_requests: [pr, pr] },
    { head_sha: 'b'.repeat(40) },
    { head_repository: { id: 44 } },
    { head_branch: 'other' },
  ])
    assert.deepEqual(await resolve(change), {});
  for (const change of [
    { state: 'closed' },
    { draft: true },
    { base: { ref: 'other' } },
    { head: { ...pr.head, sha: 'c'.repeat(40) } },
  ])
    assert.deepEqual(await resolve({}, { ...pr, ...change }), {});
  assert.match(review.if, /steps.range.outcome == 'success'/);
});

test('manual commands resolve the live PR and direct callers retain the event head', async () => {
  const pr = {
    number: 9,
    head: { sha: 'a'.repeat(40) },
    base: { ref: 'main' },
  };
  const expected = { number: 9, head: pr.head.sha, base: 'main' };
  const github = {
    rest: {
      pulls: {
        get: async ({ pull_number }) => {
          assert.equal(pull_number, 9);
          return { data: pr };
        },
      },
    },
  };
  assert.deepEqual(
    await execute(
      'refs',
      github,
      { eventName: 'issue_comment', issue: { number: 9 }, payload: {} },
      {},
    ),
    expected,
  );
  assert.deepEqual(
    await execute(
      'refs',
      {},
      { eventName: 'pull_request_target', payload: { pull_request: pr } },
      {},
    ),
    expected,
  );
});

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
          data: {
            state: 'open',
            draft: false,
            head: { sha: head },
            base: { ref: 'main' },
          },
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
    PR_NUMBER: '4',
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
  // workflow_run lacks context.issue.number. Check both the range and posting helper.
  context.eventName = 'workflow_run';
  context.payload.action = 'completed';
  delete context.issue;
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

test('failed reviews distinguish throttling and invalid credentials without exposing provider data', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'review-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (code, completed = []) => {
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
      ['-eo', 'pipefail', '-c', stepById('incomplete').run],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: root,
          GITHUB_STEP_SUMMARY: join(root, 'summary'),
          GITHUB_OUTPUT: join(root, 'output'),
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
  assert.match(run(402), /::error::.*credit limit/);
  assert.match(run(429), /::error::.*rate limited/);
  assert.match(run(401), /::error::.*authentication/);
  assert.match(run(403), /::error::.*HTTP 403.*no readable error body/);
  assert.match(run(503, [{}]), /::warning::Partial coverage/);
});

test('403 diagnostics expose only fixed hints in annotations, summaries and check outputs', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'review-forbidden-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const summary = join(root, 'summary');
  const output = join(root, 'output');
  const prefix =
    '[ocr] Subtask error for group "private.js": LLM completion error: POST "https://openrouter.ai/api/v1/chat/completions": 403 Forbidden ';
  const blocked =
    prefix +
    JSON.stringify({
      code: 403,
      message:
        'Request blocked: prompt injection patterns detected\n::error::private',
      metadata: { raw: 'sk-or-private', request_id: 'secret' },
    });
  writeFileSync(
    join(root, 'ocr-stderr.log'),
    [
      blocked,
      blocked,
      prefix + '{"error":{"message":"Restricted data region private"}}',
      prefix + ': <html>secret</html>',
      prefix + '{"message":"unexpected private detail"}',
      prefix + '{bad JSON private',
      prefix.replace('403 Forbidden', '400 Bad Request') +
        '{"message":"budget"}',
      'private.js: guardrail',
    ].join('\n'),
  );
  writeFileSync(
    join(root, 'ocr-result.json'),
    JSON.stringify({
      manifest: { coverage: { completed: [{}], reused: [] } },
      retry_report: { requests: [{ attempts: [{ status_code: 403 }] }] },
    }),
  );
  const stdout = execFileSync(
    'bash',
    ['-eo', 'pipefail', '-c', stepById('incomplete').run],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: root,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_OUTPUT: output,
      },
    },
  );
  assert.match(stdout, /^::warning::Partial coverage/);
  for (const text of [
    stdout,
    readFileSync(summary, 'utf8'),
    readFileSync(output, 'utf8'),
  ]) {
    assert.match(
      text,
      /HTTP 403.*HTML block page, prompt injection filter, region restriction, unrecognized provider message/,
    );
    assert.doesNotMatch(
      text,
      /private|secret|::error::|guardrail|budget|spending limit|openrouter.ai/i,
    );
    assert.equal(text.trim().split('\n').length, 1);
  }
});

test('the reviewer configures free-first request fallback for both review ranges', () => {
  const install = steps.find((step) => step.name === 'Install pinned reviewer');
  const config = execFileSync(
    'bash',
    [
      '-eo',
      'pipefail',
      '-c',
      `
    npm() { :; }
    ocr() {
      if [[ "$1" == version ]]; then
        echo "open-code-review v$OCR_VERSION test"
      elif [[ "$3" == llm.extra_body ]]; then
        echo "$4"
      elif [[ "$3" == llm.model ]]; then
        [[ "$4" == openrouter/free ]]
      fi
    }
    ${install.run}`,
    ],
    {
      env: { PATH: process.env.PATH, ...workflow.jobs.review.env },
      encoding: 'utf8',
    },
  );
  assert.deepEqual(JSON.parse(config.trim().split('\n').at(-1)), {
    models: [workflow.jobs.review.env.OCR_MODEL, 'mistralai/mistral-5-flash'],
    reasoning_effort: 'low',
  });
  assert.doesNotMatch(review.run, /kill |free-models-per-day/);
});

test('four review groups share the same job deadline and retain their individual timeouts', () => {
  assert.equal(
    workflow.on.workflow_call.inputs.slim_automatic_reviews.default,
    false,
  );
  const automatic =
    "inputs.slim_automatic_reviews && github.event_name != 'issue_comment'";
  assert.equal(
    workflow.jobs.review['runs-on'],
    `\${{ ${automatic} && 'ubuntu-slim' || 'ubuntu-latest' }}`,
  );
  assert.equal(
    workflow.jobs.review['timeout-minutes'],
    `\${{ ${automatic} && 15 || 37 }}`,
  );
  assert.equal(review['timeout-minutes'], `\${{ ${automatic} && 14 || 34 }}`);
  assert.equal(review.env.GROUP_TIMEOUT, `\${{ ${automatic} && 13 || 15 }}`);
  assert.match(review.run, /--concurrency 4\b/);
  assert.match(review.run, /--timeout "\$GROUP_TIMEOUT"/);
  assert.match(review.run, /--effort low\b/);
});

test('existing callers keep the same permissions and do not publish checks', () => {
  const wrapper = load(
    readFileSync(
      new URL('../.github/workflows/review.yml', import.meta.url),
      'utf8',
    ),
  );
  const job = wrapper.jobs.review;
  assert.equal(job.uses, './.github/workflows/review-job.yml');
  assert.equal(job.permissions.checks, undefined);
  assert.equal(job.with.publish_check, undefined);
  assert.equal(workflow.on.workflow_call.inputs.publish_check.default, false);
  assert.equal(
    stepById('start_check').if,
    "inputs.publish_check && steps.refs.outputs.number != ''",
  );
  assert.equal(
    stepById('finish_check').if,
    "always() && steps.start_check.outputs.id != ''",
  );
});

test('checks target the verified PR head and link to the exact workflow attempt', async () => {
  const head = 'a'.repeat(40);
  const context = { repo: { owner: 'org', repo: 'test' }, sha: 'b'.repeat(40) };
  const env = {
    HEAD_SHA: head,
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_REPOSITORY: 'org/test',
    GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '2',
  };
  let updated;
  const github = {
    rest: {
      checks: {
        create: async (check) => {
          assert.equal(check.head_sha, head);
          assert.equal(check.name, 'Open Code Review');
          assert.equal(check.status, 'in_progress');
          assert.equal(
            check.details_url,
            'https://github.com/org/test/actions/runs/123/attempts/2',
          );
          return { data: { id: 99 } };
        },
        update: async (check) => {
          updated = check;
        },
      },
    },
  };
  const start = await execute('start_check', github, context, env);
  for (const [expected, changes] of [
    ['success', { CHECKPOINT: head }],
    ['success', { ALREADY_REVIEWED: 'true' }],
    ['failure', { CHECKPOINT: '' }],
    ['failure', { CHECKPOINT: context.sha }],
    ['failure', { JOB_STATUS: 'failure', CHECKPOINT: head }],
    ['failure', { MESSAGE: 'HTTP 402' }],
    ['cancelled', { SUPERSEDED: 'true' }],
    ['cancelled', { JOB_STATUS: 'cancelled' }],
  ]) {
    updated = undefined;
    const result = await execute('finish_check', github, context, {
      ...env,
      CHECK_ID: String(start.id),
      JOB_STATUS: 'success',
      ...changes,
    });
    assert.equal(updated.check_run_id, 99);
    assert.equal(updated.status, 'completed');
    assert.equal(updated.conclusion, expected);
    assert.equal(Boolean(result.failure), expected === 'failure');
    if (changes.MESSAGE) assert.equal(updated.output.summary, changes.MESSAGE);
  }
});

test('Slim accounts for setup time while manual reviews keep their full budget', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'review-clock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (elapsed, slim = true) =>
    spawnSync(
      'bash',
      [
        '-eo',
        'pipefail',
        '-c',
        `
    date() { echo 1000; }
    if [[ "$SLIM" == yes ]]; then
      ${stepById('deadline').run}
      SLIM_DEADLINE=$(cut -d= -f2 "$GITHUB_OUTPUT")
    fi
    date() { echo $((1000 + ELAPSED)); }
    timeout() { echo "$2" >&3; shift 2; "$@"; }
    ocr() { echo "$*" >&3; }
    exec 3>&1
    ${review.run}
  `,
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: root,
          GITHUB_OUTPUT: join(root, 'output-' + elapsed),
          SLIM: slim ? 'yes' : 'no',
          ELAPSED: String(elapsed),
          GROUP_TIMEOUT: slim ? '13' : '15',
        },
      },
    );
  assert.match(run(20).stdout, /^850s\nreview .*--timeout 13 /);
  assert.match(run(55).stdout, /^815s\nreview .*--timeout 13 /);
  assert.match(run(100).stdout, /^770s\nreview .*--timeout 12 /);
  assert.equal(run(800).status, 1);
  assert.match(run(20, false).stdout, /^review .*--timeout 15 /);
});
