import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/vision-demo.mjs', import.meta.url));

test('ビジョンデモは全場面を架空データで最後まで実行する', { timeout: 240_000 }, () => {
  const run = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 230_000 });
  assert.equal(run.status, 0, run.stderr);
  for (const title of ['学校', 'AIエージェント', '医療', '企業・社会', '境界']) {
    assert.match(run.stdout, new RegExp(`✓ ${title}`));
  }
  assert.match(run.stdout, /すべての場面が期待どおりに動作しました。/);
});

test('ビジョンデモは場面を選んで実行でき、不明な場面は拒否する', () => {
  const one = spawnSync(process.execPath, [script, '--only=agent'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, /場面 1\/1　AIエージェント/);
  const bad = spawnSync(process.execPath, [script, '--only=unknown'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /不明な場面/);
});
