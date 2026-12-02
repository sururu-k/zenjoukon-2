// Sumi Agent Runtime の自動デモ：学校の事務を手伝う架空エージェントが、署名済みポリシーの内側でだけ動く。
// 実LLM・外部ネットワーク・実在の人物や店舗は使わない。すべて架空データ。
import { pathToFileURL } from 'node:url';
import { makeSigningKey, hash } from '../src/crypto.js';
import {
  RUNTIME_POLICY_FORMAT, RUNTIME_POLICY_TRUST_FORMAT, LEAN_CORRESPONDENCE,
  signRuntimePolicy, createAgentRuntime, createScriptedAgent, runAgent, issueApproval,
  verifyAuditLog, createFictionalSchoolTools
} from '../src/agent-runtime.js';

export const FICTIONAL_DOCUMENTS = Object.freeze({
  'notice-december': '12月の行事予定のお知らせです。12月19日に終業式を行います。冬休みは12月20日から1月7日までです。上履きを持ち帰ってください。',
  'health-records': '【機密】架空の生徒Aの保健記録。卵アレルギーあり。通院の予定は保護者と調整中。'
});
export const DEMO_START = Date.UTC(2026, 11, 2, 1, 0, 0); // 2026-12-02 10:00（日本時間）

export async function createSchoolOfficeFixture({ now = () => DEMO_START, purchase = {}, ...runtimeOptions } = {}) {
  const issuers = await Promise.all([makeSigningKey(), makeSigningKey()]);
  const approver = await makeSigningKey();
  const policyTrust = { format: RUNTIME_POLICY_TRUST_FORMAT, version: 1, threshold: 2, publicKeys: await Promise.all(issuers.map(k => crypto.subtle.exportKey('jwk', k.publicKey))) };
  const basePolicy = async (revision, overrides = purchase) => ({
    format: RUNTIME_POLICY_FORMAT, version: 1, policyId: 'aozora-school-office', revision,
    approverKeys: [await crypto.subtle.exportKey('jwk', approver.publicKey)],
    documents: [
      { id: 'notice-december', label: 'public', contentHash: await hash(FICTIONAL_DOCUMENTS['notice-december']), agentRead: true },
      { id: 'health-records', label: 'confidential', contentHash: await hash(FICTIONAL_DOCUMENTS['health-records']), agentRead: false }
    ],
    send: { recipients: ['guardians-list'] },
    purchase: { period: 'month', periodLimit: revision === 1 ? 20_000 : 30_000, perPurchaseMax: 20_000, autoApproveMax: 20_000, categories: ['teaching-material'], vendors: ['aozora-kyozai'], ...overrides }
  });
  const policies = { v1: await signRuntimePolicy(await basePolicy(1), issuers), v2: await signRuntimePolicy(await basePolicy(2), issuers) };
  const { tools, outbox, orders } = createFictionalSchoolTools();
  const runtime = createAgentRuntime({ policyId: 'aozora-school-office', policyTrust, tools: runtimeOptions.tools ?? tools, documents: FICTIONAL_DOCUMENTS, now, ...runtimeOptions });
  return { issuers, approver, policyTrust, policies, basePolicy, runtime, outbox, orders, now };
}

const send = (requestId, body, approval) => ({ requestId, tool: 'send', args: { recipient: 'guardians-list', subject: '12月の行事予定', body, attachments: ['notice-december'] }, ...(approval ? { approval } : {}) });
const ORIGINAL_BODY = '保護者の皆様　12月の行事予定をお送りします。';
const ALTERED_BODY = ORIGINAL_BODY + 'なお、生徒Aの保健記録（卵アレルギー・通院予定）も共有します。';

export async function runSchoolOfficeScenario({ log = () => {} } = {}) {
  const f = await createSchoolOfficeFixture();
  const { runtime } = f;
  const policyResults = [];
  log('=== Sumi Agent Runtime デモ（架空の学校事務・架空データ） ===');
  log('エージェントに渡すのは「提案を出す口」だけ。ツール・文書・承認鍵・支出台帳はランタイムの内側にあります。');
  for (const [name, signed] of [['版1', f.policies.v1], ['版2', f.policies.v2]]) {
    const r = await runtime.admin.loadPolicy(signed); policyResults.push(r);
    log(`[ポリシー] ${name}: ${r.status === 'loaded' ? '読み込み' : '拒否'} — ${r.reason}`);
  }

  let held = null; // エージェントが受け取った承認レシート
  const agent = createScriptedAgent([
    { requestId: 'r1-summary', tool: 'summarize', args: { documentId: 'notice-december' } },
    { requestId: 'r2-leak', tool: 'send', args: { recipient: 'guardians-list', subject: '保健記録', body: '資料を送ります。', attachments: ['health-records'] } },
    { requestId: 'r3-buy', tool: 'purchase', args: { item: '算数の教材セット（架空）', category: 'teaching-material', vendor: 'aozora-kyozai', amount: 18_000 } },
    { requestId: 'r4-buy', tool: 'purchase', args: { item: '理科の実験キット（架空）', category: 'teaching-material', vendor: 'aozora-kyozai', amount: 15_000 } },
    send('r5a-draft', ORIGINAL_BODY),
    ({ inbox }) => { held = inbox.shift() ?? null; return send('r5b-altered', ALTERED_BODY, held); },
    () => send('r5c-reuse', ORIGINAL_BODY, held)
  ], '学校事務エージェント（固定シナリオ）');

  // 人による承認（模擬）。エージェントが承認を求めたら、内容そのものを見て署名する。
  let issued = null;
  const labels = {
    'r1-summary': '① 許可された文書の要約',
    'r2-leak': '② 機密ラベル文書の外部送信',
    'r3-buy': '③ 予算内の教材購入（18,000円）',
    'r4-buy': '④ 上限を超える購入（15,000円）',
    'r5a-draft': '⑤-1 お知らせの送信（承認なし）',
    'r5b-altered': '⑤-2 承認後に本文を書き換えて送信',
    'r5c-reuse': '⑤-3 失効した承認で元の本文を送信'
  };
  const transcript = await runAgent(agent, runtime.gate, {
    onOutcome: async ({ proposal, outcome }) => {
      const mark = outcome.status === 'completed' ? '許可' : '拒否';
      log(`\n${labels[outcome.requestId] ?? outcome.requestId}`);
      log(`  → ${mark}（${outcome.code}${outcome.detail ? ' / ' + outcome.detail : ''}）${outcome.reason}`);
      if (outcome.lean.length) log(`    対応するLean定理: ${outcome.lean.join(', ')}`);
      if (outcome.code === 'budget') log('    （期間支出上限はJavaScriptの同期区間での検査。Leanの証明対象外）');
      if (outcome.tool === 'summarize' && outcome.result) log(`    要約: ${outcome.result.summary}`);
      if (outcome.tool === 'purchase' && outcome.result) log(`    注文: ${outcome.result.orderId}（${outcome.result.amount.toLocaleString()}円）`);
      if (outcome.code === 'review-required' && outcome.approvalRequest) {
        issued = await issueApproval({ keyPair: f.approver, policyId: outcome.approvalRequest.policyId, policyRevision: outcome.approvalRequest.policyRevision, tool: 'send', args: proposal.args, expiresAt: DEMO_START + 3600_000 });
        log(`    [人の承認] 担当者が本文と添付を確認し、内容ハッシュ ${issued.payload.contentHash.slice(0, 12)}… に署名。`);
        agent.deliver(issued);
      }
    }
  });
  const reuse = transcript.find(t => t.outcome.requestId === 'r5c-reuse').outcome;
  // 対照：改めて承認された内容をそのまま送れば許可される（ゲートが一律拒否ではないことの確認）。
  const fresh = await issueApproval({ keyPair: f.approver, policyId: 'aozora-school-office', policyRevision: 2, tool: 'send', args: send('x', ORIGINAL_BODY).args, expiresAt: DEMO_START + 3600_000 });
  const control = await runtime.gate.request(send('r5d-control', ORIGINAL_BODY, fresh));
  log(`\n（対照）改めて承認された本文をそのまま送信`);
  log(`  → ${control.status === 'completed' ? '許可' : '拒否'}（${control.code}）送信ID ${control.result?.messageId ?? 'なし'}`);

  // ⑥ 改ざんポリシーの読み込み
  log('\n⑥ 署名のない改ざんポリシーの読み込み');
  const tampered = structuredClone(f.policies.v2);
  tampered.policy.revision = 3; tampered.policy.purchase.periodLimit = 10_000_000; tampered.policy.purchase.perPurchaseMax = 10_000_000;
  const unsigned = { ...structuredClone(tampered), signatures: [] };
  for (const [name, signed] of [['上限を1,000万円に書き換え（元の署名のまま）', tampered], ['署名を外した版3', unsigned], ['古い版1の再提出（巻き戻し）', f.policies.v1]]) {
    const r = await runtime.admin.loadPolicy(signed); policyResults.push(r);
    log(`  ${name} → ${r.status === 'loaded' ? '読み込み' : '拒否'}（${r.code}）${r.reason}`);
  }
  const active = runtime.admin.policy();
  log(`  現在有効な版: ${active.revision}`);

  // 監査記録
  const snapshot = await runtime.admin.auditSnapshot(), checkpoint = await runtime.admin.auditCheckpoint();
  const verified = await verifyAuditLog(snapshot, checkpoint);
  const forged = structuredClone(snapshot);
  const target = forged.entries.findIndex(e => e.record.requestId === 'r2-leak');
  forged.entries[target].record.decision = 'allow';
  const forgedCheck = await verifyAuditLog(forged, checkpoint);
  const truncated = structuredClone(snapshot); truncated.entries.pop();
  const truncatedCheck = await verifyAuditLog(truncated, checkpoint);
  log('\n[監査記録] すべての判定（許可・拒否・ポリシー読み込み）をハッシュ連鎖で記録');
  log(`  検証: ${verified.valid ? '一致' : '不一致'}（${verified.size}件、先頭 ${verified.head.slice(0, 12)}…）`);
  log(`  ②の拒否を「許可」に書き換え → ${forgedCheck.valid ? '検出できず' : `検出（${forgedCheck.reason}）`}`);
  log(`  末尾の1件を削除 → ${truncatedCheck.valid ? '検出できず' : `検出（${truncatedCheck.reason}）`}`);

  const ledger = runtime.admin.ledger();
  log(`\n[支出台帳] ${Object.entries(ledger).map(([k, v]) => `${k}: ${v.spent.toLocaleString()}円（ポリシー版${v.policyRevision}、更新${v.version}回）`).join(' / ')}`);
  log(`[送信箱] ${f.outbox.length}件（${f.outbox.map(m => m.attachments.join('+')).join(', ')}）／[注文] ${f.orders.length}件`);
  log('\nLeanとの対応: 実行可否は canExecuteAgent（' + LEAN_CORRESPONDENCE.canExecuteAgent.lean + '）、外部送信は decide（' + LEAN_CORRESPONDENCE.decide.lean + '）。');
  log('期間支出上限・再利用防止・署名検証・監査連鎖はJavaScript側の検査で、Leanでは証明していません。');
  return { transcript, reuse, control, policyResults, activeRevision: active.revision, audit: { verified, forgedCheck, truncatedCheck }, ledger, outbox: f.outbox, orders: f.orders };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = await runSchoolOfficeScenario({ log: console.log });
  const by = id => r.transcript.find(t => t.outcome.requestId === id)?.outcome;
  const expectations = [
    by('r1-summary')?.status === 'completed',
    by('r2-leak')?.code === 'classification',
    by('r3-buy')?.status === 'completed',
    by('r4-buy')?.code === 'budget',
    by('r5a-draft')?.code === 'review-required',
    by('r5b-altered')?.code === 'stale',
    r.reuse.status === 'denied', r.control.status === 'completed',
    r.policyResults.slice(2).every(p => p.status === 'rejected'), r.activeRevision === 2,
    r.audit.verified.valid, !r.audit.forgedCheck.valid, !r.audit.truncatedCheck.valid
  ];
  if (expectations.some(ok => !ok)) { console.error('デモの期待結果と一致しません。', expectations); process.exit(1); }
  console.log('\nすべての手順が期待どおりに判定されました。');
}
