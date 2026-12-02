// Sumi が目指す世界を、架空データで場面ごとに自動実行するデモ。
// 各場面は独立したスクリプトを子プロセスで実行し、どれか一つでも失敗したら終了コード 1 を返す。
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const unknown = args.filter(arg => arg !== '--pause' && !arg.startsWith('--only='));
if (unknown.length) {
  console.error('使い方: npm run demo:vision -- [--pause] [--only=school,agent,medical,business,boundary]');
  process.exit(2);
}
const pause = args.includes('--pause');
const only = args.find(arg => arg.startsWith('--only='))?.slice('--only='.length).split(',').filter(Boolean);

const SCENES = Object.freeze([
  { id: 'school', title: '学校：文書の中身を見せずに、安全を示す', script: 'automatic-demo.mjs' },
  { id: 'agent', title: 'AIエージェント：証明されたルールの内側でだけ動く', script: 'agent-runtime-demo.mjs' },
  { id: 'medical', title: '医療：患者が、必要な条件だけを自分の意思で開示する', script: 'medical-disclosure-demo.mjs' },
  { id: 'business', title: '企業・社会：秘密を明かさずに共同購入・共同配送する', script: 'joint-purchase-demo.mjs' },
  { id: 'boundary', title: '境界：AIへ渡す前に、秘密を手元でハンドルに置き換える', script: 'ai-boundary-demo.mjs' },
]);

const selected = only ? SCENES.filter(scene => only.includes(scene.id)) : SCENES;
if (only && selected.length !== only.length) {
  console.error(`不明な場面があります：${only.filter(id => !SCENES.some(scene => scene.id === id)).join(', ')}`);
  process.exit(2);
}

function run(script) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [join(here, script)], { stdio: 'inherit' });
    child.on('exit', code => resolve(code ?? 1));
    child.on('error', () => resolve(1));
  });
}

const input = pause ? createInterface({ input: process.stdin, output: process.stdout }) : null;
const line = '='.repeat(64);
console.log('Sumi ビジョンデモ — 肩書きではなく、証明で信頼が回る社会');
console.log('すべて架空データです。外部のAIサービスや実在の組織には接続しません。\n');

const results = [];
for (const [index, scene] of selected.entries()) {
  if (input && index > 0) await input.question('\nEnter キーで次の場面へ進みます。');
  console.log(`\n${line}\n場面 ${index + 1}/${selected.length}　${scene.title}\n${line}`);
  const code = await run(scene.script);
  results.push({ ...scene, ok: code === 0 });
}
input?.close();

console.log(`\n${line}\nまとめ\n${line}`);
for (const result of results) console.log(`${result.ok ? '✓' : '✗'} ${result.title}`);
const failed = results.filter(result => !result.ok).length;
console.log(failed ? `\n${failed} 件の場面が失敗しました。` : '\nすべての場面が期待どおりに動作しました。');
process.exit(failed ? 1 : 0);
