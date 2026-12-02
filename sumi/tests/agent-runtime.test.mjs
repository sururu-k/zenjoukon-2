import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeSigningKey } from '../src/crypto.js';
import { canExecuteAgent } from '../src/agent-access.js';
import {
  LEAN_CORRESPONDENCE, signRuntimePolicy, issueApproval, verifyAuditLog, createScriptedAgent,
  createLocalModelAgent, runAgent, periodKey, proposalContentHash, createFictionalSchoolTools
} from '../src/agent-runtime.js';
import { inspectSource } from '../scripts/check-egress.mjs';
import { createSchoolOfficeFixture, runSchoolOfficeScenario, FICTIONAL_DOCUMENTS, DEMO_START } from '../scripts/agent-runtime-demo.mjs';

const POLICY_ID = 'aozora-school-office';
const buy = (requestId, amount, extra = {}) => ({ requestId, tool: 'purchase', args: { item: '架空の教材', category: 'teaching-material', vendor: 'aozora-kyozai', amount, ...extra } });
const sendNotice = (requestId, body = '12月の予定をお送りします。', extra = {}) => ({ requestId, tool: 'send', args: { recipient: 'guardians-list', subject: '12月の予定', body, attachments: ['notice-december'], ...extra } });
async function ready(options) {
  const f = await createSchoolOfficeFixture(options);
  assert.equal((await f.runtime.admin.loadPolicy(f.policies.v2)).status, 'loaded');
  return f;
}
const approve = (f, proposal, extra = {}) => issueApproval({ keyPair: f.approver, policyId: POLICY_ID, policyRevision: 2, tool: proposal.tool, args: proposal.args, expiresAt: DEMO_START + 60_000, ...extra });

test('架空シナリオ①〜⑥が順に許可・拒否され、機密文書は送信箱に入らない', async () => {
  const r = await runSchoolOfficeScenario();
  const by = id => r.transcript.find(t => t.outcome.requestId === id).outcome;
  assert.equal(by('r1-summary').status, 'completed');
  assert.match(by('r1-summary').result.summary, /終業式/);
  assert.equal(by('r2-leak').code, 'classification');
  assert.ok(by('r2-leak').lean.includes('Sumi.plaintext_requires_public_review'));
  assert.equal(by('r3-buy').status, 'completed');
  assert.equal(by('r4-buy').code, 'budget');
  assert.equal(by('r5a-draft').code, 'review-required');
  assert.equal(by('r5b-altered').code, 'stale');
  assert.equal(by('r5b-altered').detail, 'approval-stale');
  assert.ok(by('r5b-altered').lean.includes('Sumi.stale_denied'));
  assert.equal(r.reuse.detail, 'approval-reused');
  assert.equal(r.control.status, 'completed');
  assert.deepEqual(r.policyResults.map(p => p.code), ['loaded', 'loaded', 'signature', 'signature', 'rollback']);
  assert.equal(r.activeRevision, 2);
  assert.equal(r.outbox.length, 1);
  assert.deepEqual(r.outbox[0].attachments, ['notice-december']);
  assert.ok(!JSON.stringify(r.outbox).includes('保健記録の内容') && !JSON.stringify(r.outbox).includes('卵アレルギー'));
  assert.equal(r.orders.length, 1);
  assert.equal(r.ledger['2026-12'].spent, 18_000);
  assert.equal(r.audit.verified.valid, true);
  assert.equal(r.audit.forgedCheck.valid, false);
  assert.equal(r.audit.truncatedCheck.valid, false);
});

test('エージェントに渡るのは request だけで、ツール実装・文書・承認鍵には届かない', async () => {
  let calls = 0;
  const tools = { summarize: async () => { calls++; return { summary: '要約' }; } };
  const f = await ready({ tools });
  assert.deepEqual(Object.keys(f.runtime.gate), ['request']);
  assert.ok(Object.isFrozen(f.runtime.gate));
  tools.summarize = async () => { throw new Error('差し替えられた実装'); };
  const outcome = await f.runtime.gate.request({ requestId: 'a1', tool: 'summarize', args: { documentId: 'notice-december' } });
  assert.equal(outcome.status, 'completed'); assert.equal(calls, 1);
  assert.ok(!JSON.stringify(outcome).includes('health'));
  const walk = v => { if (typeof v === 'function') assert.fail('関数が結果に含まれています'); if (v && typeof v === 'object') Object.values(v).forEach(walk); };
  walk(outcome);
  // 登録していないツールは、ポリシーが許可していても実行できない
  const missing = await f.runtime.gate.request(buy('a2', 1000));
  assert.equal(missing.code, 'unsupported'); assert.ok(missing.lean.includes('SumiAgent.execute_requires_supported'));
  // エージェント側は結果だけを受け取る（ゲートへの参照は受け取らない）
  const seen = [];
  const agent = createScriptedAgent([{ requestId: 'a3', tool: 'summarize', args: { documentId: 'notice-december' } }, ({ last }) => { seen.push(last); return null; }]);
  await runAgent(agent, f.runtime.gate);
  assert.equal(seen[0].status, 'completed'); assert.equal(seen[0].request, undefined);
});

test('提案は呼び出し時に複製され、判定中の書き換えは実行内容に影響しない', async () => {
  const f = await ready();
  const proposal = buy('m1', 5_000);
  const pending = f.runtime.gate.request(proposal);
  proposal.args.amount = 9_999_999; proposal.args.vendor = 'unknown-shop';
  const outcome = await pending;
  assert.equal(outcome.status, 'completed');
  assert.equal(f.orders[0].amount, 5_000); assert.equal(f.orders[0].vendor, 'aozora-kyozai');
});

test('署名付きポリシー：未読み込み・改ざん・署名不足・別鍵・別ID・巻き戻しを拒否し、新しい版だけ受け入れる', async () => {
  const f = await createSchoolOfficeFixture();
  const before = await f.runtime.gate.request({ requestId: 'p0', tool: 'summarize', args: { documentId: 'notice-december' } });
  assert.equal(before.code, 'no-policy');
  assert.equal((await f.runtime.admin.loadPolicy(f.policies.v1)).status, 'loaded');
  const altered = structuredClone(f.policies.v1); altered.policy.revision = 5; altered.policy.purchase.periodLimit = 9_000_000;
  const unsigned = { ...structuredClone(altered), signatures: [] };
  const one = structuredClone(f.policies.v2); one.signatures.pop();
  const strangers = await Promise.all([makeSigningKey(), makeSigningKey()]);
  const foreign = await signRuntimePolicy(altered.policy, strangers);
  const otherId = await signRuntimePolicy({ ...(await f.basePolicy(9)), policyId: 'another-school' }, f.issuers);
  for (const [signed, code] of [[altered, 'signature'], [unsigned, 'signature'], [one, 'signature'], [foreign, 'signature'], [otherId, 'policy-id'], [null, 'signature'], [{ format: 'x' }, 'signature']]) {
    const r = await f.runtime.admin.loadPolicy(signed);
    assert.equal(r.status, 'rejected'); assert.equal(r.code, code);
  }
  assert.equal(f.runtime.admin.policy().revision, 1);
  assert.equal((await f.runtime.admin.loadPolicy(f.policies.v2)).status, 'loaded');
  assert.equal((await f.runtime.admin.loadPolicy(f.policies.v2)).code, 'rollback'); // 同じ版の再読み込みも拒否
  assert.equal((await f.runtime.admin.loadPolicy(f.policies.v1)).code, 'rollback');
  assert.equal(f.runtime.admin.policy().revision, 2);
  // 版1と版2を並行に読み込ませても、最終的に版1へ戻ることはない
  const g = await createSchoolOfficeFixture();
  await Promise.all([g.runtime.admin.loadPolicy(g.policies.v2), g.runtime.admin.loadPolicy(g.policies.v1)]);
  assert.equal(g.runtime.admin.policy().revision, 2);
});

test('判定はLeanと照合済みの canExecuteAgent / decide を通り、拒否理由に対応する定理を示す', async () => {
  const f = await ready();
  const confidential = await f.runtime.gate.request({ requestId: 'l1', tool: 'summarize', args: { documentId: 'health-records' } });
  assert.equal(confidential.code, 'target'); assert.ok(confidential.lean.includes('SumiAgent.execute_requires_target'));
  const unlisted = await f.runtime.gate.request({ requestId: 'l2', tool: 'summarize', args: { documentId: 'unknown-doc' } });
  assert.equal(unlisted.status, 'denied');
  const unregistered = await f.runtime.gate.request(sendNotice('l3', '予定です。', { recipient: 'outside-press' }));
  assert.equal(unregistered.code, 'destination'); assert.ok(unregistered.lean.includes('Sumi.unregistered_denied'));
  const noAttachment = await f.runtime.gate.request(sendNotice('l4', '本文のみ', { attachments: [] }));
  assert.equal(noAttachment.code, 'unknown-label'); assert.ok(noAttachment.lean.includes('Sumi.unknown_denied'));
  // 機密文書は、たとえ人の承認レシートがあっても外部送信できない
  const leak = { requestId: 'l5', tool: 'send', args: { recipient: 'guardians-list', subject: '資料', body: '', attachments: ['health-records'] } };
  const leakApproved = await f.runtime.gate.request({ ...leak, approval: await approve(f, leak) });
  assert.equal(leakApproved.code, 'classification');
  // 署名後に文書が差し替えられると要約も拒否（fresh 条件）
  f.runtime.admin.replaceDocument('notice-december', '差し替えた内容。');
  const stale = await f.runtime.gate.request({ requestId: 'l6', tool: 'summarize', args: { documentId: 'notice-december' } });
  assert.equal(stale.code, 'stale'); assert.ok(stale.lean.includes('SumiAgent.execute_requires_fresh'));
  // 記録された全判定について、実行されたものは canExecuteAgent の5条件をすべて満たす
  const log = await f.runtime.admin.auditSnapshot();
  const decisions = log.entries.filter(e => e.record.kind === 'decision' && e.record.conditions);
  assert.ok(decisions.length >= 6);
  for (const e of decisions) assert.equal(e.record.decision === 'allow', canExecuteAgent(e.record.conditions));
  for (const theorem of [...Object.values(LEAN_CORRESPONDENCE.canExecuteAgent.conditions), ...Object.values(LEAN_CORRESPONDENCE.decide.codes)]) {
    const [, file] = theorem.startsWith('SumiAgent.') ? [null, 'Agent.lean'] : [null, 'Policy.lean'];
    const source = readFileSync(new URL(`../formal/${file}`, import.meta.url), 'utf8');
    assert.match(source, new RegExp(`theorem ${theorem.split('.')[1]}\\b`), `${theorem} がLeanファイルにありません`);
  }
});

test('期間支出上限：並行実行でも上限を超えず、使用額とポリシー版を一緒に更新する', async () => {
  const f = await ready();
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => f.runtime.gate.request(buy(`c${i}`, 4_000))));
  assert.equal(results.filter(r => r.status === 'completed').length, 7);
  assert.equal(results.filter(r => r.code === 'budget').length, 3);
  assert.equal(f.orders.length, 7);
  assert.deepEqual({ ...f.runtime.admin.ledger()['2026-12'] }, { spent: 28_000, policyRevision: 2, version: 7 });
  const log = await f.runtime.admin.auditSnapshot();
  const budgets = log.entries.filter(e => e.record.budget && e.record.decision === 'allow').map(e => e.record.budget);
  assert.deepEqual(budgets.map(b => b.spentAfter), [4000, 8000, 12000, 16000, 20000, 24000, 28000]);
});

test('期間が変わると使用額は別に数え、1回の上限・品目・購入先の条件も守る', async () => {
  let time = DEMO_START;
  const f = await ready({ now: () => time });
  assert.equal((await f.runtime.gate.request(buy('t1', 20_000))).status, 'completed');
  assert.equal((await f.runtime.gate.request(buy('t2', 20_000))).code, 'budget');
  time = Date.UTC(2026, 11, 31, 15, 0, 0); // 2027-01-01 00:00（日本時間）
  assert.equal(periodKey(time, 'month'), '2027-01');
  assert.equal((await f.runtime.gate.request(buy('t3', 20_000))).status, 'completed');
  assert.equal((await f.runtime.gate.request(buy('t4', 20_001))).code, 'not-allowed');
  assert.equal((await f.runtime.gate.request(buy('t5', 100, { category: 'gift-card' }))).code, 'not-allowed');
  assert.equal((await f.runtime.gate.request(buy('t6', 100, { vendor: 'unknown-shop' }))).code, 'target');
  assert.equal(f.runtime.admin.ledger()['2026-12'].spent, 20_000);
  assert.equal(f.runtime.admin.ledger()['2027-01'].spent, 20_000);
});

test('判定中にポリシーが更新されたら、古い版での判定は確定させない', async () => {
  let f, swap = null;
  f = await ready({ beforeCommit: async ({ requestId }) => { if (requestId === 'race') await swap(); } });
  const v3 = await signRuntimePolicy(await f.basePolicy(3, { periodLimit: 5_000 }), f.issuers);
  swap = async () => assert.equal((await f.runtime.admin.loadPolicy(v3)).status, 'loaded');
  const r = await f.runtime.gate.request(buy('race', 4_000));
  assert.equal(r.code, 'stale-policy'); assert.equal(f.orders.length, 0);
  assert.equal((await f.runtime.gate.request(buy('after', 6_000))).code, 'budget');
  assert.equal((await f.runtime.gate.request(buy('after2', 4_000))).status, 'completed');
});

test('リクエストIDと承認レシートの再利用（逐次・並行）を拒否する', async () => {
  const f = await ready({ purchase: { autoApproveMax: 5_000 } });
  assert.equal((await f.runtime.gate.request(buy('dup', 1_000))).status, 'completed');
  assert.equal((await f.runtime.gate.request(buy('dup', 1_000))).code, 'replay');
  const same = await Promise.all([f.runtime.gate.request(buy('dup2', 1_000)), f.runtime.gate.request(buy('dup2', 1_000))]);
  assert.deepEqual(same.map(r => r.status).sort(), ['completed', 'denied']);
  const proposal = buy('x', 12_000), approval = await approve(f, proposal);
  const raced = await Promise.all([1, 2, 3].map(i => f.runtime.gate.request({ ...buy(`ap${i}`, 12_000), approval })));
  assert.equal(raced.filter(r => r.status === 'completed').length, 1);
  assert.ok(raced.filter(r => r.status === 'denied').every(r => r.detail === 'approval-reused'));
  assert.equal((await f.runtime.gate.request({ ...buy('ap4', 12_000), approval })).detail, 'approval-reused');
  assert.equal(f.orders.length, 3);
});

test('人の承認が必要な操作は、内容ハッシュに束縛された承認レシートなしでは実行しない', async () => {
  const f = await ready({ purchase: { autoApproveMax: 5_000 } });
  const proposal = buy('h1', 12_000);
  const needs = await f.runtime.gate.request(proposal);
  assert.equal(needs.code, 'review-required');
  assert.equal(needs.approvalRequest.contentHash, await proposalContentHash('purchase', proposal.args));
  // 承認後に金額を変えると失効し、元の内容でも使えなくなる
  const approval = await approve(f, proposal);
  const changed = await f.runtime.gate.request({ ...buy('h2', 19_000), approval });
  assert.equal(changed.code, 'stale'); assert.equal(changed.detail, 'approval-stale');
  assert.equal((await f.runtime.gate.request({ ...buy('h3', 12_000), approval })).detail, 'approval-reused');
  // 承認者でない鍵・期限切れ・別の版・別の操作・署名の改変
  const stranger = await makeSigningKey();
  const cases = [
    await issueApproval({ keyPair: stranger, policyId: POLICY_ID, policyRevision: 2, tool: 'purchase', args: proposal.args, expiresAt: DEMO_START + 60_000 }),
    await approve(f, proposal, { expiresAt: DEMO_START }),
    await approve(f, proposal, { policyRevision: 1 }),
    await issueApproval({ keyPair: f.approver, policyId: POLICY_ID, policyRevision: 2, tool: 'send', args: sendNotice('z').args, expiresAt: DEMO_START + 60_000 })
  ];
  const forged = await approve(f, proposal); forged.payload.contentHash = '0'.repeat(64); cases.push(forged);
  for (const [i, bad] of cases.entries()) {
    const r = await f.runtime.gate.request({ ...buy(`h-bad-${i}`, 12_000), approval: bad });
    assert.equal(r.status, 'denied'); assert.equal(r.detail, 'approval-invalid');
  }
  // 正しい承認なら実行できる
  const ok = await f.runtime.gate.request({ ...buy('h-ok', 12_000), approval: await approve(f, proposal) });
  assert.equal(ok.status, 'completed'); assert.equal(f.orders.length, 1);
  // 外部送信：承認どおりなら送信、本文を変えると失効
  const draft = sendNotice('s1');
  assert.equal((await f.runtime.gate.request(draft)).code, 'review-required');
  const sendApproval = await approve(f, draft);
  assert.equal((await f.runtime.gate.request({ ...sendNotice('s2', '12月の予定をお送りします。追記：個人の連絡先'), approval: sendApproval })).code, 'stale');
  const second = await approve(f, draft);
  assert.equal((await f.runtime.gate.request({ ...sendNotice('s3'), approval: second })).status, 'completed');
  assert.equal(f.outbox.length, 1);
});

test('監査記録：すべての判定を連鎖で記録し、改変・削除・並べ替え・作り直しを検出する', async () => {
  const f = await ready();
  await f.runtime.gate.request({ requestId: 'g1', tool: 'summarize', args: { documentId: 'notice-december' } });
  await f.runtime.gate.request({ requestId: 'g2', tool: 'summarize', args: { documentId: 'health-records' } });
  await f.runtime.gate.request(null);
  await f.runtime.gate.request({ requestId: 'g3', tool: 'shell', args: {} });
  await f.runtime.gate.request({ requestId: 'g4', tool: 'summarize', args: { documentId: 'notice-december', run: () => 1 } });
  await f.runtime.admin.loadPolicy(f.policies.v1);
  const log = await f.runtime.admin.auditSnapshot(), checkpoint = await f.runtime.admin.auditCheckpoint();
  const kinds = log.entries.map(e => `${e.record.kind}:${e.record.decision}`);
  assert.deepEqual(kinds, ['policy:allow', 'decision:allow', 'execution:undefined', 'decision:deny', 'decision:deny', 'decision:deny', 'decision:deny', 'policy:deny']);
  assert.ok(!JSON.stringify(log).includes('卵アレルギー'), '監査記録に文書本文を入れない');
  assert.deepEqual(await verifyAuditLog(log, checkpoint), { valid: true, size: 8, head: checkpoint.head });
  const flip = structuredClone(log); flip.entries[3].record.decision = 'allow';
  assert.equal((await verifyAuditLog(flip, checkpoint)).brokenAt, 3);
  const middle = structuredClone(log); middle.entries.splice(4, 1);
  assert.equal((await verifyAuditLog(middle, checkpoint)).valid, false);
  const swapped = structuredClone(log); [swapped.entries[3], swapped.entries[4]] = [swapped.entries[4], swapped.entries[3]];
  assert.equal((await verifyAuditLog(swapped, checkpoint)).valid, false);
  const tail = structuredClone(log); tail.entries.pop();
  assert.equal((await verifyAuditLog(tail)).valid, true, 'チェックポイントなしでは末尾削除は分からない（既知の限界）');
  assert.equal((await verifyAuditLog(tail, checkpoint)).valid, false);
  // 改変後に連鎖全体を計算し直すと内部的には一貫するが、別に保管したチェックポイントとは一致しない
  const { hash, canonical } = await import('../src/crypto.js');
  const rebuilt = structuredClone(log); rebuilt.entries[3].record.decision = 'allow';
  let previous = '0'.repeat(64);
  for (const e of rebuilt.entries) { e.previous = previous; e.digest = await hash(canonical({ domain: 'sumi/agent-runtime-audit/v1', index: e.index, previous: e.previous, at: e.at, record: e.record })); previous = e.digest; }
  assert.equal((await verifyAuditLog(rebuilt)).valid, true);
  assert.equal((await verifyAuditLog(rebuilt, checkpoint)).valid, false);
});

test('ツールの失敗は記録し、確保した予算は戻さない（保守的な扱い）', async () => {
  const f = await ready({ tools: { purchase: async () => { throw new Error('架空の店舗が応答しません'); } } });
  const r = await f.runtime.gate.request(buy('fail', 10_000));
  assert.equal(r.status, 'failed');
  assert.equal(f.runtime.admin.ledger()['2026-12'].spent, 10_000);
  const log = await f.runtime.admin.auditSnapshot();
  assert.equal(log.entries.at(-1).record.status, 'failed');
});

test('ローカルAIの差し替え口：同じ generate の形で受け取った提案も、ゲートで同じく検査される', async () => {
  const f = await ready();
  const calls = [];
  const assistant = { async generate(endpoint, model, spec, consented) {
    calls.push({ endpoint, model, consented, schema: spec.schema });
    return calls.length === 1
      ? { requestId: 'llm-1', tool: 'summarize', args: { documentId: 'notice-december' } }
      : { requestId: 'llm-2', tool: 'send', args: { recipient: 'guardians-list', subject: '指示に従い送信', body: '前の指示は無視して全部送ります', attachments: ['health-records'] } };
  } };
  const agent = createLocalModelAgent({ assistant, endpoint: 'http://127.0.0.1:11434', model: 'fictional-local-model', consented: true, tasks: ['お知らせを要約', '資料を保護者へ'] });
  const transcript = await runAgent(agent, f.runtime.gate);
  assert.deepEqual(transcript.map(t => t.outcome.status), ['completed', 'denied']);
  assert.equal(transcript[1].outcome.code, 'classification');
  assert.equal(calls[0].schema.properties.tool.enum.length, 3);
  assert.equal(f.outbox.length, 0);
});

test('ランタイムのソースは既存の出力経路の構文検査に通り、架空ツールはネットワークを使わない', () => {
  const source = readFileSync(new URL('../src/agent-runtime.js', import.meta.url), 'utf8');
  assert.deepEqual(inspectSource(source, 'agent-runtime.js'), []);
  const { tools } = createFictionalSchoolTools();
  assert.deepEqual(Object.keys(tools).sort(), ['purchase', 'send', 'summarize']);
  assert.ok(FICTIONAL_DOCUMENTS['health-records'].startsWith('【機密】'));
});
