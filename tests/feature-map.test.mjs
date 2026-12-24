import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyFeatureMap } from '../scripts/ops/check-feature-map.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function writeRel(root, relPath, content) {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function makeActiveSlice(overrides = {}) {
  const fm = {
    id: overrides.id ?? 'alpha',
    title: overrides.title ?? 'Alpha 功能',
    status: 'active',
    group: 'cockpit',
    summary: '测试功能',
    keywords: ['alpha'],
    owns: overrides.owns ?? ['src/alpha.ts'],
    ...(overrides.touches ? { touches: overrides.touches } : {}),
    tests: overrides.tests ?? ['tests/alpha.test.mjs'],
  };
  const touchesYaml = fm.touches
    ? `touches:\n${fm.touches.map((t) => `  - file: ${t.file}\n    anchors:\n${t.anchors.map((a) => `      - ${JSON.stringify(a)}`).join('\n')}`).join('\n')}\n`
    : '';
  const body = overrides.body ?? [
    `# ${fm.title}`,
    '## 1. 功能边界（What Exists & Non-goals）',
    '- ok',
    '## 2. 架构不变量与防漂移红线（Architecture Invariants）',
    '- ok',
    '## 3. 端到端代码导航（Code Map）',
    '- `src/alpha.ts`',
    '## 4. 运行时如何到达（How to Reach It）',
    '- ok',
    '## 5. 如何驱动与验证（How to Drive & Verify）',
    '- ok',
    '## 6. 活坑记录（Gotchas）',
    '- 暂无',
  ].join('\n\n');
  return [
    '---',
    `id: ${fm.id}`,
    `title: ${fm.title}`,
    `status: ${fm.status}`,
    `group: ${fm.group}`,
    `summary: ${fm.summary}`,
    `keywords: [${fm.keywords.join(', ')}]`,
    'owns:',
    ...fm.owns.map((o) => `  - ${o}`),
    touchesYaml.trimEnd(),
    'tests:',
    ...fm.tests.map((t) => `  - ${t}`),
    '---',
    '',
    body,
    '',
  ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === '---' && idx < 12)).join('\n');
}

function makeDeprecatedSlice(overrides = {}) {
  const owns = overrides.owns ?? ['src/legacy.ts'];
  const body = overrides.body ?? [
    '# [Deprecated] Legacy',
    '## 1. 隔离与冻结红线（Quarantine Rules）',
    '- frozen',
    '## 2. 资产范围与可整块删除清单',
    '- `src/legacy.ts`',
    '## 3. 存量 Active → Deprecated 耦合接缝（拆卸前必解）',
    '- 暂无',
    '## 4. 删除时同步清理清单',
    '- `src/legacy.ts`',
  ].join('\n\n');
  return [
    '---',
    `id: ${overrides.id ?? 'deprecated-legacy'}`,
    'title: "[Deprecated] Legacy"',
    'status: deprecated',
    'group: deprecated',
    'summary: 待剥离旧代码',
    'keywords: [legacy]',
    'owns:',
    ...owns.map((o) => `  - ${o}`),
    '---',
    '',
    body,
    '',
  ].join('\n');
}

function createFixtureRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'feature-map-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeRel(dir, 'src/alpha.ts', 'export function alphaAnchor() { return 1; }\n');
  writeRel(dir, 'src/legacy.ts', 'export function legacyHelper() { return 2; }\n');
  writeRel(dir, 'tests/alpha.test.mjs', '// ok\n');
  writeRel(dir, 'AGENTS.md', '# Agents\nSee docs/feature-map/README.md\n');
  writeRel(dir, 'CLAUDE.md', '# Claude\nSee docs/feature-map/README.md\n');
  writeRel(dir, '.agents/skills/feature-map/SKILL.md', '---\nname: feature-map\ndescription: test\n---\n');
  mkdirSync(join(dir, '.claude/skills'), { recursive: true });
  symlinkSync('../../.agents/skills/feature-map', join(dir, '.claude/skills/feature-map'));

  writeRel(
    dir,
    'docs/feature-map/README.md',
    '# Feature Map\n\n- [Alpha](./features/alpha.md)\n- [Legacy](./features/deprecated-legacy.md)\n',
  );
  writeRel(dir, 'docs/feature-map/features/alpha.md', makeActiveSlice());
  writeRel(dir, 'docs/feature-map/features/deprecated-legacy.md', makeDeprecatedSlice());
  writeRel(dir, 'docs/feature-map/quarantine-baseline.json', JSON.stringify({ version: 1, edges: [] }, null, 2));
  return dir;
}

test('feature-map 校验器：最小合规夹具全部通过', (t) => {
  const dir = createFixtureRepo(t);
  const res = verifyFeatureMap(dir);
  assert.equal(res.ok, true, JSON.stringify(res.issues, null, 2));
  assert.equal(res.stats.activeSlices, 1);
  assert.equal(res.stats.deprecatedSlices, 1);
  assert.equal(res.stats.managedFiles, 2);
});

test('feature-map 校验器：拦截孤儿源码与重复 owns 冲突（C4）', (t) => {
  const dir = createFixtureRepo(t);
  writeRel(dir, 'src/orphan.ts', 'export const x = 1;\n');
  const orphanRes = verifyFeatureMap(dir);
  assert.equal(orphanRes.ok, false);
  assert.ok(orphanRes.issues.some((i) => i.code === 'C4_ORPHAN_FILE' && i.file === 'src/orphan.ts'));

  // 制造重叠归属
  writeRel(dir, 'docs/feature-map/features/alpha.md', makeActiveSlice({ owns: ['src/alpha.ts', 'src/orphan.ts', 'src/legacy.ts'] }));
  const overlapRes = verifyFeatureMap(dir);
  assert.equal(overlapRes.ok, false);
  assert.ok(overlapRes.issues.some((i) => i.code === 'C4_OVERLAP_OWNERSHIP' && i.file === 'src/legacy.ts'));
});

test('feature-map 校验器：拦截死链路径与缺失 Hub 符号锚点（C2 / C3）', (t) => {
  const dir = createFixtureRepo(t);
  writeRel(
    dir,
    'docs/feature-map/features/alpha.md',
    makeActiveSlice({
      touches: [{ file: 'src/alpha.ts', anchors: ['alphaAnchor', 'missingSymbolName'] }],
      tests: ['tests/does-not-exist.test.mjs'],
    }),
  );
  const res = verifyFeatureMap(dir);
  assert.equal(res.ok, false);
  assert.ok(res.issues.some((i) => i.code === 'C2_DEAD_PATH' && i.message.includes('does-not-exist')));
  assert.ok(res.issues.some((i) => i.code === 'C3_MISSING_ANCHOR' && i.message.includes('missingSymbolName')));
});

test('feature-map 校验器：拦截新增 Active → Deprecated 依赖并要求收紧过期基线（C5）', (t) => {
  const dir = createFixtureRepo(t);
  writeRel(dir, 'src/alpha.ts', "import { legacyHelper } from './legacy.js';\nexport const v = legacyHelper();\n");

  const newEdgeRes = verifyFeatureMap(dir);
  assert.equal(newEdgeRes.ok, false);
  assert.ok(newEdgeRes.issues.some((i) => i.code === 'C5_NEW_DEPRECATED_IMPORT' && i.message.includes('src/alpha.ts -> src/legacy.ts')));

  // 登记入基线后通过
  writeRel(
    dir,
    'docs/feature-map/quarantine-baseline.json',
    JSON.stringify({ version: 1, edges: [{ from: 'src/alpha.ts', to: 'src/legacy.ts', note: '存量' }] }, null, 2),
  );
  const baselinedRes = verifyFeatureMap(dir);
  assert.equal(baselinedRes.ok, true, JSON.stringify(baselinedRes.issues, null, 2));

  // 解耦后若未从基线删除，则触发陈旧基线提醒（保证棘轮只紧不松）
  writeRel(dir, 'src/alpha.ts', 'export const v = 42;\n');
  const staleRes = verifyFeatureMap(dir);
  assert.equal(staleRes.ok, false);
  assert.ok(staleRes.issues.some((i) => i.code === 'C5_STALE_BASELINE_EDGE'));
});

test('feature-map 校验器：拦截缺失章节、未入索引与体积超标（C1 / C6）', (t) => {
  const dir = createFixtureRepo(t);
  writeRel(dir, 'docs/feature-map/features/alpha.md', makeActiveSlice({ body: '# Alpha\n\n## 1. 功能边界\n- only one section\n' }));
  writeRel(dir, 'CLAUDE.md', 'x'.repeat(9000));

  const res = verifyFeatureMap(dir);
  assert.equal(res.ok, false);
  assert.ok(res.issues.some((i) => i.code === 'C1_MISSING_HEADING'));
  assert.ok(res.issues.some((i) => i.code === 'C6_BUDGET_EXCEEDED' && i.file === 'CLAUDE.md'));
});

test('仓库真实 Feature Map 满足全部防漂移规则（C1～C6）', () => {
  const res = verifyFeatureMap(REPO_ROOT);
  assert.equal(
    res.ok,
    true,
    `仓库 feature-map 校验未通过：\n${res.issues.map((i) => `- [${i.code}] ${i.file ?? ''}: ${i.message}`).join('\n')}`,
  );
  assert.equal(res.stats.activeSlices, 11);
  assert.equal(res.stats.deprecatedSlices, 0);
  assert.equal(res.stats.activeToDeprecatedEdges, 0);
  assert.ok(res.stats.managedFiles >= 140, `期望受管源码数 >= 140，实际 ${res.stats.managedFiles}`);
  assert.ok(res.stats.anchorsChecked >= 25, `期望校验 Hub 锚点 >= 25，实际 ${res.stats.anchorsChecked}`);
});
