// 1.3.4-only controlled substitutions for boot.mjs --startup, never an application patch.
// All projects and all queued work in this experiment belong to one disposable fixture.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

function replaceOnce(source, before, after) {
  assert.equal(source.split(before).length, 2, 'Incompatible 1.3.4 bundle: ' + before.slice(0, 60));
  return source.replace(before, () => after);
}

export async function startupStudy(base, bundled) {
  const { buildOpenApiDocument } = await import(bundled('api-contract'));
  const { LocalStageExecutor } = await import(bundled('local-executor'));
  const target = join(base, 'dist/task-center');
  const load = file => readFileSync(join(target, file + '.js'), 'utf8')
    .replace(/from '\.\/([\w/-]+)\.js'/g, (_, name) => 'from ' + JSON.stringify(bundled(name)))
    .replace("import 'dotenv/config'", () => 'import ' + JSON.stringify(pathToFileURL(join(base, 'node_modules/dotenv/config.js')).href));
  const handler = load('http');
  assert.ok(handler.includes("const API_VERSION = '1.0.0';"));
  const doc = Buffer.from(JSON.stringify(buildOpenApiDocument('1.0.0')), 'utf8');
  const zip = gzipSync(doc, { level: 6 });
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.PATH = '/usr/bin:/bin';

  return {
    // Same preparation cost outside the timer in every group. Only the last two
    // variants consume this prior display snapshot. A new, uncached read follows.
    prepare({ root, dataDir, worktreeDir, store, projects }) {
      const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: root } });
      try {
        const values = {};
        for (const p of projects) values[p.id] = {
          git: executor.inspectProjectGit(p.workspaceDir),
          count: executor.cachedProjectLegacyCleanupCount(store, projects, p.id),
        };
        writeFileSync(join(root, 'display.json'), JSON.stringify(values));
        writeFileSync(join(root, 'api.json'), doc);
        writeFileSync(join(root, 'api.gz'), zip);
      } finally { executor.dispose(); }
    },
    entry(root, variant) {
      const http = join(root, 'handler.mjs');
      let main = replaceOnce(load('main'), JSON.stringify(bundled('http')), JSON.stringify(pathToFileURL(http).href));
      let src = handler;
      if (variant !== 'baseline') {
        const start = src.indexOf('const openApi = buildOpenApiDocument(API_VERSION);');
        const end = src.indexOf('let cockpitUsageCache;', start);
        assert.ok(start > 0 && end > start && end - start < 280);
        src = src.slice(0, start) + "const openApiJsonBuffer = readFileSync('api.json'), openApiJsonGzipBuffer = readFileSync('api.gz');\n" + src.slice(end);
      }
      if (variant === 'display' || variant === 'defer') {
        const a = src.indexOf('const buildProjectView = (project, ownSessions, allVisibleProjects) => {');
        const b = src.indexOf('const projectViews = getCockpitProjectConfigs()', a);
        assert.ok(a > 0 && b > a);
        const before = src.slice(a, b);
        const view = before.replace('const projectGit =', "const prev = !existsSync('refresh') && JSON.parse(readFileSync('display.json', 'utf8'))[project.id];\nconst projectGit = prev ? prev.git :")
          .replace('const legacyCleanupCount =', 'const legacyCleanupCount = prev ? prev.count :');
        assert.ok(view.includes('prev.git') && view.includes('prev.count'));
        src = src.slice(0, a) + view + src.slice(b);
      }
      // Time the real maintenance step. In the last group only, wait for a
      // completed first response before starting it, and verify that it ran.
      main = "import { existsSync as has, writeFileSync as save } from 'node:fs';\n" + main;
      const guard = variant === 'defer'
        ? "for (let i = 0; i < 1000 && !has('refresh'); i++) await new Promise(r => setTimeout(r, 10));"
        : '';
      main = replaceOnce(main, 'retention.start();', [
        'const prune = retention.pruneCockpitGitRefs.bind(retention);',
        'retention.pruneCockpitGitRefs = async report => {',
        guard,
        'const start = performance.now();',
        'await prune(report);',
        "save('prune.json', JSON.stringify(Math.round((performance.now() - start) * 10) / 10));",
        '};',
        'retention.start();',
      ].join('\n'));
      writeFileSync(http, src);
      const entry = join(root, 'study.mjs');
      writeFileSync(entry, main);
      return entry;
    },
    async check(root, variant, port, initial, get, start) {
      const finished = join(root, 'prune.json');
      assert.equal(existsSync(finished), variant !== 'defer');
      writeFileSync(join(root, 'refresh'), '1');
      for (let i = 0; i < 500 && !existsSync(finished); i++) await delay(10);
      const prune = JSON.parse(readFileSync(finished, 'utf8'));
      const next = await get('cockpit?history=summary&limit=10&view=sidebar&archivedLimit=20');
      const fresh = Math.round((performance.now() - start) * 10) / 10;
      assert.deepEqual(initial.projects, next.data.projects);
      assert.deepEqual(initial.items, next.data.items);
      assert.deepEqual(initial.project, next.data.project);
      assert.equal(initial.items.filter(i => i.workItem.archivedAt).length, 17);
      for (const encoding of ['gzip', 'identity']) {
        const res = await fetch('http://127.0.0.1:' + port + '/api/v1/openapi.json', {
          headers: { 'accept-encoding': encoding }, signal: AbortSignal.timeout(5000), redirect: 'error',
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-encoding'), encoding === 'gzip' ? 'gzip' : null);
        assert.ok(Buffer.from(await res.arrayBuffer()).equals(doc), 'OpenAPI body mismatch');
      }
      return { prune, refresh: next.ms, fresh, docBytes: doc.length, checked: true };
    },
  };
}
