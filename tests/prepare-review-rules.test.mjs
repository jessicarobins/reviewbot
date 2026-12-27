import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  discoverSkills,
  prepareReviewRules,
} from '../scripts/prepare-review-rules.mjs';

function project(t, { skill } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ocr-project-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.github/skills/code-review'), { recursive: true });
  writeFileSync(
    join(root, 'AGENTS.md'),
    'Keep personal media and coordinates local.',
  );
  writeFileSync(
    join(root, '.github/skills/code-review/SKILL.md'),
    'Require evidence for each actionable finding.',
  );
  if (skill) {
    const path = join(root, '.agents/skills', skill.directory ?? skill.name);
    mkdirSync(path, { recursive: true });
    writeFileSync(
      join(path, 'SKILL.md'),
      `---\nname: ${skill.name}\ndescription: >-\n  ${skill.description}\n---\n\nInstructions.\n`,
    );
    if (skill.reference) {
      mkdirSync(join(path, 'references'), { recursive: true });
      writeFileSync(join(path, 'references/rule.md'), 'Reference guidance.');
    }
  }
  return root;
}

test('family-yearbook archive importer change uses mandatory rules with no skills', (t) => {
  const root = project(t);
  mkdirSync(join(root, 'src/sources'), { recursive: true });
  writeFileSync(
    join(root, 'src/sources/importer.ts'),
    'export async function importArchives() {}',
  );
  const config = prepareReviewRules(root, [
    'AGENTS.md',
    '.github/skills/code-review/SKILL.md',
  ]);

  assert.deepEqual(config.skills, []);
  assert.match(
    config.rules[0].rule,
    /Keep personal media and coordinates local/,
  );
  assert.match(
    config.rules[0].rule,
    /Require evidence for each actionable finding/,
  );
  assert.match(config.rules[0].rule, /No project skills are present/);
  const guidance = config.rules[0].rule;
  assert.match(guidance, /Cover every assigned file/);
  assert.match(guidance, /Reuse prior results/);
  assert.match(guidance, /Stop investigating a lead/);
  assert.match(guidance, /exact changed lines.*current diff hunk/);
  assert.match(guidance, /even when there are no findings/);
  assert.ok(config.include.includes('**/*.md'));
  assert.ok(config.exclude.includes('.agents/skills/**'));
  assert.ok(config.exclude.includes('**/vendor/**/SKILL.md'));
});

test('reviewers check counterevidence before reporting an API or test failure', (t) => {
  const { rules } = prepareReviewRules(project(t), [
    'AGENTS.md',
    '.github/skills/code-review/SKILL.md',
  ]);
  const { rule } = rules.find(({ path }) => path === '**/*');
  assert.match(rule, /try to disprove it/);
  assert.match(rule, /Resolve imports and aliases/);
  assert.match(rule, /Check SDK types or schemas/);
  assert.match(rule, /mock defaults and actual call order/);
  assert.match(rule, /Drop contradicted claims/);
  assert.match(rule, /reachable trigger in the current code/);
});

test('reporting guidance preserves independent defects and explicit project requirements', (t) => {
  const { rules } = prepareReviewRules(project(t), [
    'AGENTS.md',
    '.github/skills/code-review/SKILL.md',
  ]);
  const { rule } = rules[0];
  assert.match(rule, /same root cause and fix into one report/);
  assert.match(rule, /Keep independent failures separate/);
  assert.match(rule, /Skip style preferences, hypothetical future edits/);
  assert.match(rule, /cite the rule and the conflicting code/);
  assert.match(rule, /Keep personal media and coordinates local/);
});

test('lineaday query mutation change can shortlist by description and find an import outside the diff', (t) => {
  const root = project(t, {
    skill: {
      name: 'tanstack-query-best-practices',
      description: 'TanStack Query caching and mutation invalidation guidance.',
      reference: true,
    },
  });
  const source = join(
    root,
    'apps/mobile/features/settings/writing-settings.tsx',
  );
  mkdirSync(join(root, 'apps/mobile/features/settings'), { recursive: true });
  writeFileSync(
    source,
    "import { useMutation } from '@tanstack/react-query';\nexport function save() { return useMutation({ mutationFn: saveSettings }); }\n",
  );
  const config = prepareReviewRules(root, [
    'AGENTS.md',
    '.github/skills/code-review/SKILL.md',
  ]);
  const catalog = config.rules[0].rule;

  assert.deepEqual(
    config.skills.map(({ name }) => name),
    ['tanstack-query-best-practices'],
  );
  assert.match(
    catalog,
    /TanStack Query caching and mutation invalidation guidance/,
  );
  assert.match(
    catalog,
    /inspect relevant surrounding implementation, imports, and call sites/,
  );
  assert.match(catalog, /using file_read/);
  assert.equal(
    discoverSkills(root, [
      'AGENTS.md',
      '.github/skills/code-review/SKILL.md',
    ])[0].path,
    '.agents/skills/tanstack-query-best-practices/SKILL.md',
  );
  // The changed callback below does not contain the import; the reviewer must read surrounding code.
  const diff =
    '+onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings"] })';
  assert.doesNotMatch(diff, /@tanstack\/react-query/);
  assert.match(diff, /invalidateQueries/);
});

test('vendored skill files can guide review without becoming review targets', (t) => {
  const root = project(t, {
    skill: {
      name: 'local-import-guidance',
      description: 'Rules for importing archive metadata.',
      directory: 'local-import-guidance',
    },
  });
  mkdirSync(join(root, 'vendor/archive-skill'), { recursive: true });
  writeFileSync(
    join(root, 'vendor/archive-skill/SKILL.md'),
    '---\nname: vendor-archive-guidance\ndescription: Extra archive parsing rules.\n---\n',
  );
  const config = prepareReviewRules(root, [
    'AGENTS.md',
    '.github/skills/code-review/SKILL.md',
  ]);

  assert.equal(config.skills.length, 2);
  assert.match(config.rules[0].rule, /local-import-guidance/);
  assert.match(config.rules[0].rule, /vendor-archive-guidance/);
  assert.ok(
    config.skills.some(({ path }) => path === 'vendor/archive-skill/SKILL.md'),
  );
  assert.ok(config.exclude.includes('.agents/skills/**'));
  assert.ok(config.exclude.includes('**/vendor/**/SKILL.md'));
});

test('missing mandatory rules fail closed', (t) => {
  const root = project(t);
  assert.throws(
    () => prepareReviewRules(root, ['.github/REVIEW_RULES.md']),
    /Required project review rule is missing/,
  );
});
