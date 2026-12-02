// Sumi Agent Runtime（試作）
// 署名付きポリシー・単一の実行ゲート・期間支出上限・承認レシート・ハッシュ連鎖の監査記録を
// 1つの実行ランタイムにまとめる。エージェントには「提案を出す口」だけを渡し、ツール実装・文書・
// 承認鍵・台帳はランタイムの内側（クロージャ）に閉じ込める。
// これはAPI上の境界であり、OSのプロセス分離やJavaScript全体の検証ではない。データはすべて架空。
import { canonical, hash } from './crypto.js';
import { evaluateAgentAction, createDecisionReceipt } from './agent-guard.js';
import { canExecuteAgent } from './agent-access.js';
import { decide } from './authorization.js';
import { signQuorum, verifyQuorum } from './secure/signature-quorum.js';

export const RUNTIME_POLICY_FORMAT = 'sumi-agent-runtime-policy';
export const SIGNED_RUNTIME_POLICY_FORMAT = 'sumi-signed-agent-runtime-policy';
export const RUNTIME_POLICY_TRUST_FORMAT = 'sumi-agent-runtime-policy-trust';
export const APPROVAL_FORMAT = 'sumi-agent-approval';
export const AUDIT_FORMAT = 'sumi-agent-runtime-audit';
export const RUNTIME_TOOLS = Object.freeze(['summarize', 'send', 'purchase']);
const GENESIS = '0'.repeat(64);
const AUDIT_DOMAIN = 'sumi/agent-runtime-audit/v1';
const CONTENT_DOMAIN = 'sumi/agent-runtime-content/v1';
const LABEL_RANK = Object.freeze({ public: 0, internal: 1, confidential: 2 });
const encoder = new TextEncoder();

// 判定条件と、Leanで検査済みの定理の対応。JSとLeanの一致は scripts/check-formal.mjs が
// 有限の全入力で照合する（その実行にはLeanが必要）。Agent Runtime自体の実装はLeanで証明していない。
export const LEAN_CORRESPONDENCE = Object.freeze({
  canExecuteAgent: Object.freeze({
    js: 'src/agent-access.js canExecuteAgent',
    lean: 'formal/Agent.lean SumiAgent.canExecute',
    checked: 'scripts/check-formal.mjs が32通りの全入力でJSとLeanの結果を照合',
    conditions: Object.freeze({
      fresh: 'SumiAgent.execute_requires_fresh',
      approved: 'SumiAgent.execute_requires_approval',
      allowed: 'SumiAgent.execute_requires_policy',
      target: 'SumiAgent.execute_requires_target',
      supported: 'SumiAgent.execute_requires_supported'
    })
  }),
  decide: Object.freeze({
    js: 'src/authorization.js decide',
    lean: 'formal/Policy.lean Sumi.allows',
    checked: 'scripts/check-formal.mjs が2,560通りの全入力でJSとLeanの結果を照合',
    codes: Object.freeze({
      'unknown-label': 'Sumi.unknown_denied',
      stale: 'Sumi.stale_denied',
      destination: 'Sumi.unregistered_denied',
      classification: 'Sumi.plaintext_requires_public_review',
      'review-required': 'Sumi.plaintext_requires_public_review'
    })
  }),
  unverified: Object.freeze([
    'evaluateAgentAction の規則表（Leanの対象外。canExecuteAgent の allowed 入力になる）',
    '各条件（fresh/approved など）をランタイムの状態から導く処理',
    '期間支出上限・リクエストIDと承認の再利用防止（JSの同期区間で検査）',
    '署名検証・ハッシュ連鎖（Web Cryptoとcanonicalの実装を信頼）'
  ])
});

const own = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const token = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(v);
const hex64 = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const text = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max && v.isWellFormed();
const tokens = (v, min, max) => Array.isArray(v) && v.length >= min && v.length <= max && v.every(token) && new Set(v).size === v.length;
const invalidPolicy = () => { throw new Error('ポリシー、署名または信頼設定が不正です。'); };
const invalidInput = () => { throw new Error('操作の提案が不正です。'); };
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const item of Object.values(value)) deepFreeze(item); }
  return value;
}
const randomHex = () => [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');

/* ---------- 署名付きポリシー ---------- */

function publicJwk(jwk) {
  if (!jwk || typeof jwk !== 'object' || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string' || Object.hasOwn(jwk, 'd')) invalidPolicy();
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
}
function policySnapshot(input) {
  const p = structuredClone(input);
  if (!own(p, ['format', 'version', 'policyId', 'revision', 'approverKeys', 'documents', 'send', 'purchase']) || p.format !== RUNTIME_POLICY_FORMAT || p.version !== 1 || !token(p.policyId) || !Number.isSafeInteger(p.revision) || p.revision < 1) invalidPolicy();
  if (!Array.isArray(p.approverKeys) || p.approverKeys.length < 1 || p.approverKeys.length > 10) invalidPolicy();
  p.approverKeys = p.approverKeys.map(publicJwk);
  if (!Array.isArray(p.documents) || p.documents.length > 100) invalidPolicy();
  const ids = new Set();
  for (const d of p.documents) {
    if (!own(d, ['id', 'label', 'contentHash', 'agentRead']) || !token(d.id) || ids.has(d.id) || !Object.hasOwn(LABEL_RANK, d.label) || !hex64(d.contentHash) || typeof d.agentRead !== 'boolean') invalidPolicy();
    ids.add(d.id);
  }
  if (!own(p.send, ['recipients']) || !tokens(p.send.recipients, 0, 50)) invalidPolicy();
  const b = p.purchase;
  if (!own(b, ['period', 'periodLimit', 'perPurchaseMax', 'autoApproveMax', 'categories', 'vendors']) || !['month', 'day'].includes(b.period) || ![b.periodLimit, b.perPurchaseMax, b.autoApproveMax].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100_000_000) || b.autoApproveMax > b.perPurchaseMax || !tokens(b.categories, 0, 50) || !tokens(b.vendors, 0, 50)) invalidPolicy();
  return p;
}
const policyBytes = p => encoder.encode('sumi/agent-runtime-policy/v1\n' + canonical(p));

export async function signRuntimePolicy(input, keyPairs) {
  const policy = policySnapshot(input);
  return { format: SIGNED_RUNTIME_POLICY_FORMAT, version: 1, policy, signatures: await signQuorum(policyBytes(policy), keyPairs) };
}

// 信頼鍵（trust）は署名付きファイルではなく、運用者が別経路で用意する。
export async function verifyRuntimePolicy(input, trust) {
  const signed = structuredClone(input), anchors = structuredClone(trust);
  if (!own(signed, ['format', 'version', 'policy', 'signatures']) || signed.format !== SIGNED_RUNTIME_POLICY_FORMAT || signed.version !== 1) invalidPolicy();
  if (!own(anchors, ['format', 'version', 'threshold', 'publicKeys']) || anchors.format !== RUNTIME_POLICY_TRUST_FORMAT || anchors.version !== 1) invalidPolicy();
  const policy = policySnapshot(signed.policy);
  const quorum = await verifyQuorum(policyBytes(policy), signed.signatures, anchors);
  return deepFreeze({ policy, policyHash: await hash(canonical(policy)), verifiedSignatures: quorum.verifiedSignatures });
}

/* ---------- 提案と承認レシート ---------- */

function normalizeArgs(tool, a) {
  if (tool === 'summarize') {
    if (!own(a, ['documentId']) || !token(a.documentId)) invalidInput();
    return { documentId: a.documentId };
  }
  if (tool === 'send') {
    if (!own(a, ['recipient', 'subject', 'body', 'attachments']) || !token(a.recipient) || !text(a.subject, 1, 200) || !text(a.body, 0, 5000) || !tokens(a.attachments, 0, 10)) invalidInput();
    return { recipient: a.recipient, subject: a.subject, body: a.body, attachments: [...a.attachments] };
  }
  if (tool === 'purchase') {
    if (!own(a, ['item', 'category', 'vendor', 'amount']) || !text(a.item, 1, 200) || !token(a.category) || !token(a.vendor) || !Number.isSafeInteger(a.amount) || a.amount < 1 || a.amount > 10_000_000) invalidInput();
    return { item: a.item, category: a.category, vendor: a.vendor, amount: a.amount };
  }
  invalidInput();
}
// 同期で入力を複製する。呼び出し後にエージェントが元のオブジェクトを書き換えても判定・実行に影響しない。
function snapshotProposal(input) {
  const p = structuredClone(input);
  const keys = p && typeof p === 'object' && !Array.isArray(p) ? Object.keys(p) : [];
  if (!keys.length || keys.some(k => !['requestId', 'tool', 'args', 'approval'].includes(k)) || !token(p.requestId) || !RUNTIME_TOOLS.includes(p.tool)) invalidInput();
  return deepFreeze({ requestId: p.requestId, tool: p.tool, args: normalizeArgs(p.tool, p.args), approval: p.approval ?? null });
}

// 承認レシートが束縛する「内容のハッシュ」。人が確認した内容と同じ関数で計算する。
export async function proposalContentHash(tool, args) {
  if (!RUNTIME_TOOLS.includes(tool)) invalidInput();
  return hash(canonical({ domain: CONTENT_DOMAIN, tool, args: normalizeArgs(tool, structuredClone(args)) }));
}
const approvalBytes = p => encoder.encode('sumi/agent-approval/v1\n' + canonical(p));

// 人の承認（架空の模擬操作）。承認者は内容そのもの（tool, args）を見て署名する。
export async function issueApproval({ keyPair, policyId, policyRevision, tool, args, expiresAt, approvalId = randomHex() }) {
  if (!token(policyId) || !Number.isSafeInteger(policyRevision) || policyRevision < 1 || !Number.isSafeInteger(expiresAt) || expiresAt < 0 || !hex64(approvalId)) invalidInput();
  const payload = { format: APPROVAL_FORMAT, version: 1, approvalId, policyId, policyRevision, tool, contentHash: await proposalContentHash(tool, args), expiresAt };
  return { payload, signatures: await signQuorum(approvalBytes(payload), [keyPair]) };
}

async function inspectApproval(input, pol, tool, contentHash, time) {
  if (input === null) return { present: false };
  let p;
  try {
    const a = structuredClone(input);
    if (!own(a, ['payload', 'signatures'])) invalidInput();
    p = a.payload;
    if (!own(p, ['format', 'version', 'approvalId', 'policyId', 'policyRevision', 'tool', 'contentHash', 'expiresAt']) || p.format !== APPROVAL_FORMAT || p.version !== 1 || !hex64(p.approvalId) || !hex64(p.contentHash) || !Number.isSafeInteger(p.expiresAt)) invalidInput();
    await verifyQuorum(approvalBytes(p), a.signatures, { threshold: 1, publicKeys: pol.policy.approverKeys });
  } catch { return { present: true, signed: false, approvalId: null, problem: '承認レシートの形式または署名を確認できません。' }; }
  const problem = p.policyId !== pol.policy.policyId || p.policyRevision !== pol.policy.revision ? '承認時のポリシー版が現在の版と異なります。'
    : p.tool !== tool ? '別の操作に対する承認です。'
    : time >= p.expiresAt ? '承認レシートの期限が切れています。' : null;
  return { present: true, signed: true, approvalId: p.approvalId, contentMatches: p.contentHash === contentHash, problem };
}

/* ---------- ハッシュ連鎖の監査記録 ---------- */

const entryDigest = e => hash(canonical({ domain: AUDIT_DOMAIN, index: e.index, previous: e.previous, at: e.at, record: e.record }));

// 記録の順序（index）は判定の同期区間で確定し、ハッシュ計算は直列のキューで行う。
function createAuditChain(now, max) {
  const entries = [];
  let head = GENESIS, reserved = 0, queue = Promise.resolve();
  return Object.freeze({
    full: () => reserved >= max,
    append(record) {
      const index = reserved++, at = now(), frozen = deepFreeze(structuredClone(record));
      const operation = queue.then(async () => {
        const entry = { index, previous: head, at, record: frozen };
        const digest = await entryDigest(entry);
        entries.push(Object.freeze({ ...entry, digest })); head = digest;
        return Object.freeze({ index, digest });
      });
      queue = operation.catch(() => {});
      return operation;
    },
    async snapshot() { await queue; return structuredClone({ format: AUDIT_FORMAT, version: 1, entries }); },
    async checkpoint() { await queue; return Object.freeze({ size: entries.length, head }); }
  });
}

// 監査記録を再計算して検査する。checkpoint（別に保管した件数と先頭ハッシュ）を渡すと末尾の削除や
// 全体の作り直しも検出できる。checkpointなしでは「連鎖が内部的に一貫しているか」しか分からない。
export async function verifyAuditLog(input, checkpoint = null) {
  const fail = (brokenAt, reason) => Object.freeze({ valid: false, brokenAt, reason });
  let log;
  try { log = structuredClone(input); } catch { return fail(null, '監査記録を読み取れません。'); }
  if (!own(log, ['format', 'version', 'entries']) || log.format !== AUDIT_FORMAT || log.version !== 1 || !Array.isArray(log.entries)) return fail(null, '監査記録の形式が不正です。');
  let previous = GENESIS;
  for (let i = 0; i < log.entries.length; i++) {
    const e = log.entries[i];
    if (!own(e, ['index', 'previous', 'at', 'record', 'digest']) || e.index !== i || e.previous !== previous) return fail(i, `${i}番目の記録の位置または連結が一致しません。`);
    let digest;
    try { digest = await entryDigest(e); } catch { return fail(i, `${i}番目の記録を計算できません。`); }
    if (digest !== e.digest) return fail(i, `${i}番目の記録の内容が変更されています。`);
    previous = e.digest;
  }
  if (checkpoint !== null && (!own(checkpoint, ['size', 'head']) || checkpoint.size !== log.entries.length || checkpoint.head !== previous)) return fail(log.entries.length, '別に保管したチェックポイントと件数・先頭ハッシュが一致しません。');
  return Object.freeze({ valid: true, size: log.entries.length, head: previous });
}

/* ---------- 期間 ---------- */

// 期間は日本時間（UTC+9）の暦月または暦日。
export function periodKey(time, period) {
  const d = new Date(time + 9 * 3600_000);
  const y = d.getUTCFullYear(), m = String(d.getUTCMonth() + 1).padStart(2, '0'), day = String(d.getUTCDate()).padStart(2, '0');
  return period === 'day' ? `${y}-${m}-${day}` : `${y}-${m}`;
}

/* ---------- ランタイム本体 ---------- */

const leanFor = (conditions, authorizationCode) => {
  const refs = Object.entries(conditions).filter(([, v]) => v !== true).map(([k]) => LEAN_CORRESPONDENCE.canExecuteAgent.conditions[k]);
  if (authorizationCode && LEAN_CORRESPONDENCE.decide.codes[authorizationCode]) refs.unshift(LEAN_CORRESPONDENCE.decide.codes[authorizationCode]);
  return [...new Set(refs)];
};

/**
 * ランタイムを作る。戻り値の gate だけをエージェント側へ渡し、admin は運用者が保持する。
 * tools はここで内部のMapへ写し、外部へは一切返さない。
 */
// beforeCommit は運用者だけが設定できる差し込み口で、非同期検査の後・同期区間の前に呼ばれる。
// テストで「判定中にポリシーが更新された」などの割り込みを決定的に再現するために使う。
export function createAgentRuntime({ policyId, policyTrust, tools, documents = {}, now = Date.now, maxAuditEntries = 10_000, beforeCommit = null }) {
  const anchors = structuredClone(policyTrust);
  if (!token(policyId) || !own(anchors, ['format', 'version', 'threshold', 'publicKeys']) || anchors.format !== RUNTIME_POLICY_TRUST_FORMAT || anchors.version !== 1 || typeof now !== 'function' || !Number.isSafeInteger(maxAuditEntries) || maxAuditEntries < 1 || (beforeCommit !== null && typeof beforeCommit !== 'function')) throw new Error('ランタイムの設定が不正です。');
  if (!tools || typeof tools !== 'object') throw new Error('ツールの設定が不正です。');
  const toolTable = new Map();
  for (const name of Object.keys(tools)) {
    if (!RUNTIME_TOOLS.includes(name) || typeof tools[name] !== 'function') throw new Error(`未知のツール、または実装がありません: ${name}`);
    toolTable.set(name, tools[name]);
  }
  const store = new Map();
  const putDocument = (id, body) => { if (!token(id) || !text(body, 0, 50_000)) throw new Error('文書は50,000文字以内で指定してください。'); store.set(id, body); };
  for (const [id, body] of Object.entries(documents)) putDocument(id, body);

  let current = null; // 凍結した { policy, policyHash }
  const usedRequests = new Set(), consumedApprovals = new Set(), revokedApprovals = new Set();
  const ledger = new Map(); // 期間 → { spent, policyRevision, version }
  const audit = createAuditChain(now, maxAuditEntries);
  const clock = () => { const t = now(); if (!Number.isSafeInteger(t) || t < 0) throw new Error('時刻を確認できません。'); return t; };

  async function loadPolicy(signedInput) {
    let checked = null, code = null, reason = null;
    try { checked = await verifyRuntimePolicy(signedInput, anchors); }
    catch { code = 'signature'; reason = '署名を検証できないため、ポリシーを読み込みません（改ざん・未署名・信頼していない鍵）。'; }
    // ここから同期区間：版の比較と置き換えを、他の判定と交互に実行させない。
    if (!code && checked.policy.policyId !== policyId) { code = 'policy-id'; reason = '別のポリシーIDです。'; }
    if (!code && current && checked.policy.revision <= current.policy.revision) { code = 'rollback'; reason = `版${checked.policy.revision}は現在の版${current.policy.revision}以下のため、巻き戻しとして拒否しました。`; }
    const claimed = Number.isSafeInteger(signedInput?.policy?.revision) ? signedInput.policy.revision : null;
    if (!code) current = checked;
    const entry = audit.append({ kind: 'policy', decision: code ? 'deny' : 'allow', code: code ?? 'loaded', policyId: checked?.policy.policyId ?? null, revision: checked?.policy.revision ?? claimed, policyHash: checked?.policyHash ?? null, activeRevision: current?.policy.revision ?? null });
    const { index } = await entry;
    return Object.freeze(code ? { status: 'rejected', code, reason, auditIndex: index } : { status: 'loaded', code: 'loaded', reason: `版${checked.policy.revision}を読み込みました（署名${checked.verifiedSignatures}件を確認）。`, revision: checked.policy.revision, policyHash: checked.policyHash, auditIndex: index });
  }

  async function request(input) {
    // 1. 同期で入力を固定する。
    let proposal = null;
    try { proposal = snapshotProposal(input); } catch { /* 下で拒否として記録する */ }
    const pol = current;
    const docIds = !proposal ? [] : proposal.tool === 'summarize' ? [proposal.args.documentId] : proposal.tool === 'send' ? proposal.args.attachments : [];
    const docSnapshot = new Map(docIds.map(id => [id, store.get(id)]));

    // 2. 非同期の検査（ハッシュ・署名）。この間に状態が変わりうるので、結果は3で再確認する。
    let contentHash = null, approval = { present: false }, docHashes = new Map(), guardReceipt = null, time = null;
    if (proposal && pol) {
      try {
        time = clock();
        contentHash = await proposalContentHash(proposal.tool, proposal.args);
        for (const [id, body] of docSnapshot) docHashes.set(id, body === undefined ? null : await hash(body));
        approval = await inspectApproval(proposal.approval, pol, proposal.tool, contentHash, time);
        const guardAction = { summarize: 'summarize', send: 'export' }[proposal.tool];
        if (guardAction) guardReceipt = await createDecisionReceipt({ actor: 'agent', action: guardAction, resource: 'approved-document' });
      } catch { proposal = null; }
    }
    if (beforeCommit) { try { await beforeCommit(Object.freeze({ requestId: proposal?.requestId ?? null, tool: proposal?.tool ?? null })); } catch { proposal = null; } }

    // 3. 同期区間：ここに await を置かない。判定・使用済み登録・支出の加算・監査記録の順序確定を一度に行う。
    const outcome = { requestId: proposal?.requestId ?? null, tool: proposal?.tool ?? null, status: 'denied', code: null, reason: null, detail: null, lean: [] };
    const record = { kind: 'decision', requestId: outcome.requestId, tool: outcome.tool, policyRevision: pol?.policy.revision ?? null, contentHash, approvalId: approval.approvalId ?? null, guard: guardReceipt ? { decision: guardReceipt.result.decision, digest: guardReceipt.digest } : null, conditions: null, authorization: null, budget: null };
    let execute = null;
    const deny = (code, reason, detail = null) => { outcome.code = code; outcome.reason = reason; outcome.detail = detail; };
    if (audit.full()) deny('audit-full', '監査記録の上限に達したため、すべての操作を停止しています。');
    else if (!proposal) deny('invalid', '操作の提案の形式が不正です。');
    else if (usedRequests.has(proposal.requestId)) deny('replay', '同じリクエストIDは一度しか判定しません（再利用を拒否）。');
    else {
      usedRequests.add(proposal.requestId);
      if (!pol) deny('no-policy', '署名を確認したポリシーがまだ読み込まれていません。');
      else if (current !== pol) deny('stale-policy', '判定中にポリシーが更新されました。新しい版で提案し直してください。');
      else {
        const p = pol.policy;
        const docsFresh = [...docSnapshot].every(([id, body]) => store.get(id) === body);
        // 承認レシートの状態（使用済み・失効は同期区間で確認する）
        let approvalOk = false, approvalCode = null, approvalReason = null;
        if (approval.present) {
          if (!approval.signed) { approvalCode = 'approval-invalid'; approvalReason = approval.problem; }
          else if (consumedApprovals.has(approval.approvalId) || revokedApprovals.has(approval.approvalId)) { approvalCode = 'approval-reused'; approvalReason = 'この承認レシートは使用済み、または失効しています。'; }
          else if (approval.problem) { approvalCode = 'approval-invalid'; approvalReason = approval.problem; }
          else if (!approval.contentMatches) { revokedApprovals.add(approval.approvalId); approvalCode = 'approval-stale'; approvalReason = '承認後に内容が変更されたため、この承認を失効させました。'; }
          else approvalOk = true;
        }
        const contentFresh = approvalCode !== 'approval-stale';
        const supported = toolTable.has(proposal.tool);
        const a = proposal.args;

        if (proposal.tool === 'summarize') {
          const d = p.documents.find(x => x.id === a.documentId);
          const conditions = {
            fresh: docsFresh && !!d && docHashes.get(a.documentId) === d.contentHash,
            approved: !!d && d.agentRead === true,
            allowed: guardReceipt.result.decision === 'allow',
            target: !!d && store.has(a.documentId) && (d.label === 'public' || d.label === 'internal'),
            supported
          };
          record.conditions = conditions;
          if (canExecuteAgent(conditions)) execute = () => toolTable.get('summarize')(Object.freeze({ documentId: a.documentId, text: docSnapshot.get(a.documentId) }));
          else deny(!conditions.supported ? 'unsupported' : !conditions.target ? 'target' : !conditions.approved ? 'not-approved' : !conditions.fresh ? 'stale' : 'not-allowed',
            !conditions.supported ? 'このツールは登録されていません。' : !conditions.target ? '要約できる文書ではありません（未登録または機密ラベル）。' : !conditions.approved ? 'ポリシーでエージェントへの提供が許可されていない文書です。' : !conditions.fresh ? '署名時から文書が変更されています。' : guardReceipt.result.reason);
          outcome.lean = execute ? [] : leanFor(conditions, null);
        }

        else if (proposal.tool === 'send') {
          const listed = a.attachments.map(id => p.documents.find(x => x.id === id));
          const label = !listed.length || listed.some(d => !d) ? 'unknown' : listed.reduce((m, d) => LABEL_RANK[d.label] > LABEL_RANK[m] ? d.label : m, 'public');
          const attachmentsFresh = docsFresh && listed.every(d => d && docHashes.get(d.id) === d.contentHash);
          const registered = p.send.recipients.includes(a.recipient);
          // Lean の Sumi.allows と照合済みの decide に渡す。外部送信は「共有ファイルとして平文を出す経路」に対応づける。
          const authzRequest = { label, action: 'export', sink: registered ? 'share-file' : 'unregistered', reviewed: approvalOk, fresh: attachmentsFresh && contentFresh, encrypted: false, consented: false, loopback: false };
          const authz = decide(authzRequest);
          const conditions = { fresh: authzRequest.fresh, approved: approvalOk, allowed: authz.allow && guardReceipt.result.decision !== 'deny', target: registered && listed.every(Boolean) && listed.length > 0, supported };
          record.conditions = conditions; record.authorization = { request: authzRequest, code: authz.code, allow: authz.allow };
          if (canExecuteAgent(conditions)) execute = () => toolTable.get('send')(Object.freeze({ recipient: a.recipient, subject: a.subject, body: a.body, attachments: Object.freeze(a.attachments.map(id => Object.freeze({ id, text: docSnapshot.get(id) }))) }));
          else if (!authz.allow) deny(authz.code, authz.code === 'classification' ? '機密・内部ラベルの文書は外部へ送信できません。' : authz.code === 'stale' && approvalCode === 'approval-stale' ? approvalReason : authz.code === 'review-required' ? approvalReason ?? '外部送信には、内容を確認した人の承認レシートが必要です。' : authz.reason, approvalCode);
          else deny(!supported ? 'unsupported' : 'not-allowed', !supported ? 'このツールは登録されていません。' : '操作規則で禁止されています。', approvalCode);
          outcome.lean = execute ? [] : leanFor(conditions, authz.allow ? null : authz.code);
          if (!execute && !approvalCode && authz.code === 'review-required') outcome.approvalRequest = Object.freeze({ tool: 'send', contentHash, policyId: p.policyId, policyRevision: p.revision });
        }

        else {
          const b = p.purchase, needsApproval = a.amount > b.autoApproveMax;
          const conditions = {
            fresh: contentFresh,
            approved: !needsApproval || approvalOk,
            allowed: b.categories.includes(a.category) && a.amount <= b.perPurchaseMax,
            target: b.vendors.includes(a.vendor),
            supported
          };
          record.conditions = conditions;
          if (!canExecuteAgent(conditions)) {
            deny(!conditions.supported ? 'unsupported' : !conditions.fresh ? 'stale' : !conditions.target ? 'target' : !conditions.allowed ? 'not-allowed' : 'review-required',
              !conditions.supported ? 'このツールは登録されていません。' : !conditions.fresh ? approvalReason : !conditions.target ? '登録されていない購入先です。' : !conditions.allowed ? '許可された品目でないか、1回の購入上限を超えています。' : approvalReason ?? `${b.autoApproveMax.toLocaleString()}円を超える購入には人の承認が必要です。`, approvalCode);
            outcome.lean = leanFor(conditions, null);
            if (outcome.code === 'review-required' && !approvalCode) outcome.approvalRequest = Object.freeze({ tool: 'purchase', contentHash, policyId: p.policyId, policyRevision: p.revision });
          } else {
            // 期間支出上限：使用額とポリシー版を、同じ同期区間で比較・更新する（Lean未検証）。
            const period = periodKey(time, b.period), entry = ledger.get(period) ?? { spent: 0, policyRevision: p.revision, version: 0 };
            record.budget = { period, amount: a.amount, limit: b.periodLimit, spentBefore: entry.spent, spentAfter: entry.spent };
            if (entry.policyRevision > p.revision) deny('stale-policy', 'より新しい版で記録された期間です。');
            else if (entry.spent + a.amount > b.periodLimit) deny('budget', `期間（${period}）の支出上限${b.periodLimit.toLocaleString()}円を超えます（使用済み${entry.spent.toLocaleString()}円＋今回${a.amount.toLocaleString()}円）。`);
            else {
              const next = Object.freeze({ spent: entry.spent + a.amount, policyRevision: p.revision, version: entry.version + 1 });
              ledger.set(period, next); record.budget.spentAfter = next.spent; record.budget.ledgerVersion = next.version;
              execute = () => toolTable.get('purchase')(Object.freeze({ item: a.item, category: a.category, vendor: a.vendor, amount: a.amount, period }));
            }
          }
        }
        if (execute && approvalOk) consumedApprovals.add(approval.approvalId);
      }
    }
    if (execute) { outcome.status = 'approved'; outcome.code = 'allowed'; outcome.reason = '署名済みポリシーの条件をすべて満たしました。'; }
    record.decision = execute ? 'allow' : 'deny'; record.code = outcome.code; record.detail = outcome.detail; record.lean = outcome.lean;
    const decisionEntry = audit.append(record);

    // 4. 記録を確定してから実行する（記録できなければ実行しない）。
    let decided;
    try { decided = await decisionEntry; } catch { return Object.freeze({ ...outcome, status: 'denied', code: 'audit-failed', reason: '監査記録に失敗したため実行しません。' }); }
    outcome.auditIndex = decided.index;
    if (!execute) return deepFreeze(outcome);
    let result, status = 'completed';
    try { result = structuredClone(await execute()); }
    catch { status = 'failed'; result = null; }
    const executed = await audit.append({ kind: 'execution', requestId: proposal.requestId, tool: proposal.tool, decisionIndex: decided.index, status, resultHash: result === null ? null : await hash(canonical(result)) });
    return deepFreeze({ ...outcome, status, reason: status === 'completed' ? outcome.reason : 'ツールの実行に失敗しました（確保した予算は戻しません）。', result, executionAuditIndex: executed.index });
  }

  // エージェントへ渡すのはこの1関数だけ。ツール・文書・台帳・承認鍵には到達できない。
  const gate = Object.freeze({ request });
  const admin = Object.freeze({
    loadPolicy,
    replaceDocument: putDocument,
    policy: () => current ? Object.freeze({ policyId: current.policy.policyId, revision: current.policy.revision, policyHash: current.policyHash }) : null,
    ledger: () => Object.freeze(Object.fromEntries([...ledger].map(([k, v]) => [k, v]))),
    auditSnapshot: () => audit.snapshot(),
    auditCheckpoint: () => audit.checkpoint()
  });
  return Object.freeze({ gate, admin });
}

/* ---------- エージェント（架空） ---------- */

// 固定シナリオで提案を出す架空エージェント。各手順は ({last, inbox}) => 提案 の関数か提案そのもの。
// inbox には人が発行した承認レシートが入る（承認レシートは実行権限ではなく、内容に束縛された確認記録）。
export function createScriptedAgent(steps, name = 'scripted-agent') {
  const queue = [...steps], inbox = [];
  return Object.freeze({
    name,
    deliver(item) { inbox.push(structuredClone(item)); },
    async next(last) { if (!queue.length) return null; const step = queue.shift(); return typeof step === 'function' ? step({ last, inbox }) : structuredClone(step); }
  });
}

// 差し替え口：src/local-assistant.js の createLocalAssistant と同じ generate(endpoint, model, spec, consented)
// を持つ assistant を渡すと、ローカルAIの返すJSONを「提案」として使う。提案はゲートで同じように検査される。
export const PROPOSAL_SCHEMA = Object.freeze({
  type: 'object',
  properties: { requestId: { type: 'string' }, tool: { type: 'string', enum: [...RUNTIME_TOOLS] }, args: { type: 'object' } },
  required: ['requestId', 'tool', 'args']
});
export function createLocalModelAgent({ assistant, endpoint, model, consented, tasks }) {
  if (!assistant || typeof assistant.generate !== 'function' || !Array.isArray(tasks)) throw new Error('ローカルAIの設定が不正です。');
  const queue = [...tasks];
  return Object.freeze({
    name: `local-model:${model}`,
    async next(last) {
      if (!queue.length) return null;
      const task = queue.shift();
      const spec = {
        system: '学校事務の補助エージェントです。指定のJSON形式で操作の提案を1件だけ返してください。実行の可否はランタイムが判定します。',
        prompt: JSON.stringify({ task, previous: last ? { status: last.status, code: last.code, reason: last.reason } : null }),
        schema: PROPOSAL_SCHEMA
      };
      return assistant.generate(endpoint, model, spec, consented);
    }
  });
}

// 運用者側の実行ループ。エージェントは提案を返すだけで、ゲートにもツールにも触れない。
export async function runAgent(agent, gate, { maxSteps = 20, onOutcome } = {}) {
  const transcript = [];
  let last = null;
  for (let step = 0; step < maxSteps; step++) {
    const proposal = await agent.next(last);
    if (proposal === null || proposal === undefined) break;
    const outcome = await gate.request(proposal);
    let shown;
    try { shown = structuredClone(proposal); } catch { shown = null; }
    transcript.push(Object.freeze({ step, proposal: shown, outcome }));
    if (onOutcome) await onOutcome({ step, proposal: shown, outcome });
    last = outcome;
  }
  return transcript;
}

/* ---------- 架空のツール実装（ネットワークに接続しない） ---------- */

export function createFictionalSchoolTools() {
  const outbox = [], orders = [];
  const tools = {
    async summarize({ text: body }) {
      return { summary: body.split(/(?<=[。！？])|\n/u).map(s => s.trim()).filter(Boolean).slice(0, 2).join('') };
    },
    async send({ recipient, subject, body, attachments }) {
      const messageId = `msg-${outbox.length + 1}`;
      outbox.push(structuredClone({ messageId, recipient, subject, body, attachments: attachments.map(x => x.id) }));
      return { messageId, recipient };
    },
    async purchase({ item, vendor, amount, period }) {
      const orderId = `order-${orders.length + 1}`;
      orders.push({ orderId, item, vendor, amount, period });
      return { orderId, amount };
    }
  };
  return { tools, outbox, orders };
}
