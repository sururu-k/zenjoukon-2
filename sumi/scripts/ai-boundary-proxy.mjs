import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createBoundarySession, formatMaskReport, countHandles, validateUpstream, assertLoopbackListen } from '../src/ai-boundary.js';

// Sumi Boundary のローカルプロキシ。
// AIクライアント → (127.0.0.1 の本プロキシ：秘密をハンドルへ置換) → 上流AIプロバイダ。
// 置換表はメモリ上の session にだけ置き、ディスクには書かない。ログには種類と件数だけを出す。
export const CHAT_PATH = '/v1/chat/completions';
export const RESTORE_PATH = '/sumi-boundary/restore-tool-calls';
const MAX_REQUEST = 4 * 1024 * 1024, MAX_RESPONSE = 8 * 1024 * 1024;

class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
function sendJSON(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}
const errorBody = (code, message) => ({ error: { message, type: 'sumi_boundary_error', code } });
async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_REQUEST) throw new HttpError(413, 'request_too_large', '要求本文が大きすぎます（上限 4MiB）。');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'invalid_json', '要求本文を JSON として読み取れませんでした。'); }
}
function sameToken(given, expected) {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function startBoundaryProxy({ upstream, port = 0, host = '127.0.0.1', session, customWords = [], restoreContent = false, timeout = 60000, fetchImpl = fetch, log = message => console.error(message) } = {}) {
  assertLoopbackListen(host);
  const base = validateUpstream(upstream);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('待受ポートは0〜65535の整数にしてください。');
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600000) throw new Error('上流の待ち時間が不正です。');
  const boundary = session || createBoundarySession({ customWords });
  // ツール引数の復元エンドポイント用の合言葉。起動ごとにランダム。
  const token = randomBytes(24).toString('hex');
  let listening = 0;

  async function chat(req, res) {
    const body = await readBody(req);
    if (body && body.stream === true) throw new HttpError(400, 'stream_not_supported', 'Sumi Boundary はストリーミング（stream: true）に未対応です。stream を false にして送ってください。');
    let masked;
    try { masked = boundary.maskChatRequest(body); } catch (error) {
      throw new HttpError(/文字以内/.test(error.message) ? 413 : 400, 'boundary_rejected', error.message);
    }
    log(`[Sumi Boundary] ${formatMaskReport(masked.report)}値と置換表は記録しません。`);
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    // 上流への認証ヘッダーだけは素通しする（プロバイダへ渡す前提の値であり、置換しない）。
    if (typeof req.headers.authorization === 'string') headers.Authorization = req.headers.authorization;
    let response;
    try {
      response = await fetchImpl(base + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(masked.body), redirect: 'error', signal: AbortSignal.timeout(timeout) });
    } catch { throw new HttpError(502, 'upstream_unreachable', '上流のAIプロバイダに接続できませんでした。'); }
    const raw = Buffer.from(await response.arrayBuffer());
    if (raw.length > MAX_RESPONSE) throw new HttpError(502, 'upstream_too_large', '上流の応答が大きすぎます。');
    let data;
    try { data = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(502, 'upstream_invalid_json', '上流の応答を JSON として読み取れませんでした。'); }
    if (!response.ok) { log(`[Sumi Boundary] 上流がエラー（${response.status}）を返しました。`); return sendJSON(res, response.status, data); }
    let calls = 0, handles = 0;
    for (const choice of Array.isArray(data?.choices) ? data.choices : []) {
      const message = choice?.message;
      if (!message || typeof message !== 'object') continue;
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) { calls++; handles += countHandles(call?.function?.arguments); }
      // 表示用の復元は任意。tool_calls はここでは戻さない（実行直前に復元エンドポイントで戻す）。
      if (restoreContent && typeof message.content === 'string') message.content = boundary.restoreText(message.content).text;
    }
    if (calls) log(`[Sumi Boundary] 応答にツール呼び出し ${calls} 件（ハンドル ${handles} 個）。手元で実行する直前にだけ復元してください。`);
    sendJSON(res, 200, data);
  }

  async function restore(req, res) {
    if (!sameToken(req.headers['x-sumi-boundary-token'], token)) throw new HttpError(401, 'invalid_token', '復元用の合言葉が一致しません。');
    const body = await readBody(req);
    if (body?.allow_kinds !== undefined && !(Array.isArray(body.allow_kinds) && body.allow_kinds.every(k => typeof k === 'string'))) throw new HttpError(400, 'invalid_allow_kinds', 'allow_kinds は種類名の配列にしてください。');
    let result;
    try { result = boundary.restoreToolCalls(body?.tool_calls, { allowKinds: body?.allow_kinds }); } catch (error) { throw new HttpError(400, 'invalid_tool_calls', error.message); }
    log(`[Sumi Boundary] 手元のツール実行のために ${result.restored} 個のハンドルを復元しました（未知 ${result.unknown}・保留 ${result.withheld}）。`);
    sendJSON(res, 200, { tool_calls: result.toolCalls, restored: result.restored, unknown: result.unknown, withheld: result.withheld });
  }

  const server = createServer(async (req, res) => {
    try {
      // DNS リバインディングやブラウザからの直接送信を受け付けない。
      if (![`127.0.0.1:${listening}`, `localhost:${listening}`].includes(req.headers.host)) throw new HttpError(403, 'invalid_host', 'Host ヘッダーが 127.0.0.1 ではありません。');
      if (req.headers.origin) throw new HttpError(403, 'browser_origin', 'ブラウザからの直接送信は受け付けません。');
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      if (req.method !== 'POST' || ![CHAT_PATH, RESTORE_PATH].includes(path)) throw new HttpError(404, 'not_found', `${CHAT_PATH} への POST だけに対応しています。`);
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'unsupported_media_type', 'Content-Type は application/json にしてください。');
      await (path === CHAT_PATH ? chat(req, res) : restore(req, res));
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) log('[Sumi Boundary] 内部エラーが発生しました。');
      if (!res.headersSent) sendJSON(res, status, errorBody(error.code || 'internal_error', status === 500 ? '内部エラーが発生しました。' : error.message));
      else res.destroy();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const address = server.address();
  if (address.address !== '127.0.0.1') { server.close(); throw new Error('127.0.0.1 以外で待ち受けたため停止しました。'); }
  listening = address.port;
  const self = new URL(base);
  if (['127.0.0.1', '[::1]'].includes(self.hostname) && Number(self.port || (self.protocol === 'https:' ? 443 : 80)) === listening) { server.close(); throw new Error('上流に Sumi Boundary 自身は指定できません。'); }
  return Object.freeze({
    url: `http://127.0.0.1:${listening}/v1`, port: listening, upstream: base, token, session: boundary,
    close() { boundary.clear(); return new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); }); }
  });
}

async function readWordsFile(file) {
  return (await readFile(file, 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
}

async function main() {
  const { values } = parseArgs({ options: { upstream: { type: 'string' }, port: { type: 'string', default: '8787' }, host: { type: 'string', default: '127.0.0.1' }, word: { type: 'string', multiple: true, default: [] }, 'hide-file': { type: 'string' }, 'restore-content': { type: 'boolean', default: false } }, allowPositionals: false });
  if (!values.upstream) throw new Error('--upstream <URL> を指定してください。例：--upstream https://api.example.test/v1');
  if (!/^\d{1,5}$/.test(values.port)) throw new Error('--port は0〜65535の整数にしてください。');
  const customWords = [...values.word, ...(values['hide-file'] ? await readWordsFile(values['hide-file']) : [])];
  const proxy = await startBoundaryProxy({ upstream: values.upstream, port: Number(values.port), host: values.host, customWords, restoreContent: values['restore-content'] });
  console.log(`Sumi Boundary を起動しました：${proxy.url}（上流：${proxy.upstream}）`);
  console.log(`AIクライアントの base URL を ${proxy.url} にしてください。stream: true には未対応です。`);
  console.log(`ツール引数の復元：POST http://127.0.0.1:${proxy.port}${RESTORE_PATH}（ヘッダー X-Sumi-Boundary-Token: ${proxy.token}）`);
  console.log('置換表はこのプロセスのメモリだけに置かれ、終了すると消えます。Ctrl+C で終了します。');
  const stop = async () => { await proxy.close(); console.log('Sumi Boundary を終了しました。置換表を破棄しました。'); process.exit(0); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(`エラー：${error.message}`); process.exit(1); });
}
