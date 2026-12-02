// Sumi Boundary：AIへ渡す前のローカル境界。
// 送信前に秘密らしい値をセッション固有のランダムなハンドルへ置き換え、
// 手元でツールを実行する直前にだけ元の値へ戻す。置換表はこのモジュールの
// メモリ上にだけ置き、保存・送信の処理は持たない（I/Oは呼び出し側の責任）。
// 検出は規則ベースであり、検出漏れはあり得る。保証できるのは
// 「検出した値は平文で上流へ渡さない」ことまでである。
import { detect, MAX_TEXT, PRESETS } from './privacy.js';
import schoolPolicyData from './school-policy.example.json' with { type: 'json' };
import { validateSchoolPolicy } from './school-policy-contract.js';

export const BOUNDARY_LABELS = Object.freeze({ API_KEY: 'APIキー等の秘密', EMAIL: 'メール', PHONE: '電話番号', CARD: 'カード番号', STUDENT_ID: '生徒番号', POLICY: '学校ポリシーの指定語', CUSTOM: '利用者が追加した語' });
export const SCHOOL_POLICY_WORDS = Object.freeze([...validateSchoolPolicy(schoolPolicyData).documentProof.forbidden]);
export const MAX_WORDS = 100;
// ハンドルの形式。種類名の後ろの8桁はランダムで、値とは無関係。
export const HANDLE_PATTERN = /<<([A-Z][A-Z_]{0,30})_([0-9a-f]{8})>>/g;
const PRIVACY_KINDS = new Set(['EMAIL', 'PHONE', 'CARD']);
const priority = { API_KEY: 100, CUSTOM: 95, POLICY: 94, STUDENT_ID: 90, CARD: 85, EMAIL: 80, PHONE: 75 };
const MAX_DEPTH = 64;
// 既存のハンドルは検出前に NUL で塗りつぶし、ハンドル自体を再置換しない。
const SHIELD = '\u0000';

// APIキー・トークン類。誤検出よりも検出漏れを避ける側に倒している。
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]{1,10000}?-----END [A-Z ]{0,40}PRIVATE KEY-----/g,
  /\bsk-(?:proj-|ant-|live-|test-|svcacct-)?[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g
];
// 「api_key=…」「パスワード：…」「Bearer …」のようにラベルが付いた値。
const LABELED_SECRETS = [
  /(?:api[_-]?key|apikey|secret|token|password|passwd|パスワード|アクセストークン|秘密鍵)["'\s]*[:=：][\s　]*["']?([^\s　"'`,;、。\u0000]{8,200})/giu,
  /\bBearer[ \t]+([A-Za-z0-9._~+/-]{16,}=*)/g
];
const STUDENT_ID_LABELED = /(?:生徒番号|学籍番号|学生番号|生徒ID|生徒ＩＤ|出席番号)[\s　]*(?:は|[:：=])?[\s　]*([A-Za-z0-9Ａ-Ｚａ-ｚ０-９][A-Za-z0-9Ａ-Ｚａ-ｚ０-９－-]{1,23})/gu;

function normalizeWords(words, name) {
  if (!Array.isArray(words)) throw new Error(`${name}は配列で指定してください。`);
  const out = [];
  for (const raw of words) {
    if (typeof raw !== 'string') throw new Error(`${name}は文字列で指定してください。`);
    const word = raw.trim();
    if (!word) continue;
    if (word.length > 100 || /[\u0000\r\n]/.test(word)) throw new Error(`${name}は改行を含まない100文字以内にしてください。`);
    if (!out.includes(word)) out.push(word);
  }
  return out;
}
function globalRE(re) {
  if (!(re instanceof RegExp)) throw new Error('生徒番号の形式は正規表現で指定してください。');
  return new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
}
function shield(text) {
  return text.replace(HANDLE_PATTERN, m => SHIELD.repeat(m.length));
}

// 検出だけを行う。メール・電話番号・カード番号・指定語は privacy.js の detect を再利用する。
export function detectSecrets(text, { policyWords = SCHOOL_POLICY_WORDS, customWords = [], studentIdPatterns = [], knownValues = [] } = {}) {
  if (typeof text !== 'string') throw new Error('検査する本文は文字列にしてください。');
  if (text.length > MAX_TEXT) throw new Error(`一つの本文は${MAX_TEXT.toLocaleString('ja-JP')}文字以内にしてください（長すぎる本文は検査せずに送ることはしません）。`);
  const policy = normalizeWords(policyWords, '学校ポリシーの指定語'), custom = normalizeWords(customWords, '追加する語');
  const words = [...new Set([...policy, ...custom])];
  if (words.length > MAX_WORDS) throw new Error(`指定語は合計${MAX_WORDS}語以内にしてください。`);
  const safe = shield(text), found = [];
  const add = (kind, start, end) => { if (end > start) found.push({ kind, start, end }); };
  // メール・電話番号・カード番号は privacy.js の detect をそのまま使う。
  // 指定語は detect に渡すと「氏名：」などのラベル付き範囲と和集合になり、
  // 後続の文まで一つにまとめてしまうため、ここで語ごとに探す（同じ考え方の重なり対応）。
  for (const e of detect(safe, PRESETS.public)) if (PRIVACY_KINDS.has(e.kind)) add(e.kind, e.start, e.end);
  for (const word of words) {
    const kind = custom.includes(word) ? 'CUSTOM' : 'POLICY';
    for (let at = safe.indexOf(word); at !== -1; at = safe.indexOf(word, at + 1)) add(kind, at, at + word.length);
  }
  for (const re of SECRET_PATTERNS) for (const m of safe.matchAll(re)) add('API_KEY', m.index, m.index + m[0].length);
  for (const re of LABELED_SECRETS) for (const m of safe.matchAll(re)) { const at = m.index + m[0].lastIndexOf(m[1]); add('API_KEY', at, at + m[1].length); }
  for (const m of safe.matchAll(STUDENT_ID_LABELED)) { const at = m.index + m[0].lastIndexOf(m[1]); add('STUDENT_ID', at, at + m[1].length); }
  for (const re of studentIdPatterns.map(globalRE)) for (const m of safe.matchAll(re)) add('STUDENT_ID', m.index, m.index + m[0].length);
  // 一度秘密と判定した値は、文脈（ラベルなど）がない場所に現れても同じ種類として扱う。
  for (const [value, kind] of knownValues) {
    if (typeof value !== 'string' || !value) continue;
    for (let at = safe.indexOf(value); at !== -1; at = safe.indexOf(value, at + 1)) add(kind, at, at + value.length);
  }
  // 重なった候補は和集合を一つの秘密として扱い、一部だけが残ることを避ける。
  const sorted = found.sort((a, b) => a.start - b.start || b.end - a.end), merged = [];
  for (const e of sorted) {
    const last = merged.at(-1);
    if (last && e.start < last.end) { last.end = Math.max(last.end, e.end); if (priority[e.kind] > priority[last.kind]) last.kind = e.kind; }
    else merged.push({ ...e });
  }
  // 既存ハンドルにかかった範囲は、ハンドル部分を除いた残りだけを秘密として扱う
  // （範囲ごと捨てると、ハンドルに隣接した指定語が平文で残るため）。
  const out = [];
  for (const e of merged) {
    for (const m of safe.slice(e.start, e.end).matchAll(/[^\u0000]+/g)) {
      const lead = m[0].length - m[0].trimStart().length, body = m[0].trim();
      const start = e.start + m.index + lead;
      if (body) out.push({ kind: e.kind, start, end: start + body.length, value: text.slice(start, start + body.length) });
    }
  }
  return out;
}

function hex(bytes) { return [...bytes].map(b => b.toString(16).padStart(2, '0')).join(''); }
function walkStrings(value, fn, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error('入れ子が深すぎるため検査できません。');
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map(v => walkStrings(v, fn, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [fn(k), walkStrings(v, fn, depth + 1)]));
  return value;
}
// ツール引数は JSON 文字列なので、解析できれば値ごとに処理して JSON として正しく保つ。
function mapJSONText(text, fn) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return fn(text); }
  return JSON.stringify(walkStrings(parsed, fn));
}

export function createBoundarySession({ policyWords = SCHOOL_POLICY_WORDS, customWords = [], studentIdPatterns = [], random = n => crypto.getRandomValues(new Uint8Array(n)) } = {}) {
  const options = { policyWords: normalizeWords(policyWords, '学校ポリシーの指定語'), customWords: normalizeWords(customWords, '追加する語'), studentIdPatterns: studentIdPatterns.map(globalRE) };
  detectSecrets('', options);
  // 置換表はこのクロージャ内のメモリにだけ置く。
  const byValue = new Map(), byHandle = new Map(), totals = {};
  function handleFor(kind, value) {
    const known = byValue.get(value);
    if (known) return known;
    for (let i = 0; i < 16; i++) {
      const handle = `<<${kind}_${hex(random(4))}>>`;
      if (!byHandle.has(handle)) { byValue.set(value, handle); byHandle.set(handle, { kind, value }); return handle; }
    }
    throw new Error('ハンドルを作成できませんでした。');
  }
  function maskString(text, counts) {
    let out = '', cursor = 0;
    const knownValues = [...byHandle.values()].map(({ value, kind }) => [value, kind]);
    for (const e of detectSecrets(text, { ...options, knownValues })) {
      const handle = handleFor(e.kind, e.value), kind = byHandle.get(handle).kind;
      out += text.slice(cursor, e.start) + handle; cursor = e.end;
      counts[kind] = (counts[kind] || 0) + 1;
    }
    return out + text.slice(cursor);
  }
  function report(counts, extra = {}) {
    for (const [k, n] of Object.entries(counts)) totals[k] = (totals[k] || 0) + n;
    return { counts: { ...counts }, kinds: Object.keys(counts).length, total: Object.values(counts).reduce((s, n) => s + n, 0), ...extra };
  }
  function restoreString(text, allow, stats) {
    return text.replace(HANDLE_PATTERN, handle => {
      const entry = byHandle.get(handle);
      if (!entry) { stats.unknown++; return handle; }
      if (allow && !allow.has(entry.kind)) { stats.withheld++; return handle; }
      stats.restored++; return entry.value;
    });
  }
  const allowSet = kinds => kinds == null ? null : new Set(kinds);
  return Object.freeze({
    // 一つの本文を置換する。
    maskText(text) { const counts = {}; const masked = maskString(text, counts); return { text: masked, report: report(counts) }; },
    // OpenAI Chat Completions 形式の要求本文を複製して置換する。元の本文は変更しない。
    maskChatRequest(body) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('要求本文は JSON オブジェクトにしてください。');
      if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 2000) throw new Error('messages は1件以上2,000件以下の配列にしてください。');
      const counts = {}, out = JSON.parse(JSON.stringify(body));
      let scanned = 0, unscanned = 0;
      const mask = text => { scanned++; return maskString(text, counts); };
      const maskArgs = holder => { if (holder && typeof holder.arguments === 'string') holder.arguments = mapJSONText(holder.arguments, mask); };
      for (const message of out.messages) {
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('messages の各要素はオブジェクトにしてください。');
        if (typeof message.content === 'string') message.content = mask(message.content);
        else if (Array.isArray(message.content)) {
          for (const part of message.content) {
            if (part && part.type === 'text' && typeof part.text === 'string') part.text = mask(part.text);
            else unscanned++;
          }
        } else if (message.content != null) throw new Error('検査できない content 形式のため送信しません。');
        if (Array.isArray(message.tool_calls)) for (const call of message.tool_calls) maskArgs(call?.function);
        maskArgs(message.function_call);
      }
      return { body: out, report: report(counts, { scanned, unscanned }) };
    },
    // 手元のツール実行器へ渡す直前にだけ使う。上流へ送る経路では呼ばない。
    restoreToolCalls(toolCalls, { allowKinds } = {}) {
      if (!Array.isArray(toolCalls)) throw new Error('tool_calls は配列にしてください。');
      const stats = { restored: 0, unknown: 0, withheld: 0 }, allow = allowSet(allowKinds);
      const restored = toolCalls.map(call => {
        if (!call || typeof call !== 'object' || typeof call.function?.arguments !== 'string') return call;
        return { ...call, function: { ...call.function, arguments: mapJSONText(call.function.arguments, s => restoreString(s, allow, stats)) } };
      });
      return { toolCalls: restored, ...stats };
    },
    // 利用者への表示用（任意）。表示した文を再び送ると、同じハンドルへ置換される。
    restoreText(text, { allowKinds } = {}) {
      if (typeof text !== 'string') throw new Error('復元する本文は文字列にしてください。');
      const stats = { restored: 0, unknown: 0, withheld: 0 };
      return { text: restoreString(text, allowSet(allowKinds), stats), ...stats };
    },
    // 値を含まない集計。種類ごとの「異なる値の数」と「累計置換数」。
    summary() {
      const distinct = {};
      for (const { kind } of byHandle.values()) distinct[kind] = (distinct[kind] || 0) + 1;
      return { distinct, replaced: { ...totals } };
    },
    clear() { byValue.clear(); byHandle.clear(); for (const k of Object.keys(totals)) delete totals[k]; }
  });
}

// 本文中のハンドル（このセッションのものに限らない）を数える。値は扱わない。
export function countHandles(text) {
  return typeof text === 'string' ? [...text.matchAll(HANDLE_PATTERN)].length : 0;
}

// 診断ログ用の文。種類名と件数だけを含み、値もハンドルも含まない。
export function formatMaskReport(report) {
  const parts = Object.entries(report.counts).map(([k, n]) => `${BOUNDARY_LABELS[k] || k} ${n}件`);
  const head = parts.length ? `送信前に ${report.kinds} 種類・${report.total} 件をハンドルへ置換しました（${parts.join('、')}）。` : '送信前の検査で置換対象は見つかりませんでした。';
  return head + (report.unscanned ? `検査できない部分（画像など）${report.unscanned} 件はそのまま送ります。` : '');
}

// 上流URLの最低限の検査。127.0.0.1 / [::1] 以外は https のみ。
export function validateUpstream(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('上流のURLを確認してください。例：https://api.example.test/v1'); }
  const loopback = ['127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error('上流が 127.0.0.1 以外の場合は https のURLだけを指定できます。');
  if (u.username || u.password || u.search || u.hash) throw new Error('上流のURLに認証情報・クエリ・フラグメントは含められません。');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

// 待受アドレスの検査。外部から届くアドレスでは待ち受けない。
export function assertLoopbackListen(host) {
  if (host !== '127.0.0.1') throw new Error(`127.0.0.1 以外（${String(host)}）では待ち受けません。`);
  return host;
}
