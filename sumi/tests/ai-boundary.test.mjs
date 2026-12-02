import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createBoundarySession, detectSecrets, formatMaskReport, validateUpstream, assertLoopbackListen, SCHOOL_POLICY_WORDS, HANDLE_PATTERN } from '../src/ai-boundary.js';
import { startBoundaryProxy, RESTORE_PATH } from '../scripts/ai-boundary-proxy.mjs';
import { inspectSource } from '../scripts/check-egress.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// すべて架空の値。
const S = { key: 'sk-proj-KAKUU0test0000NOTREAL0000z9', gh: 'ghp_KAKUUtest0000NOTREAL0000abcd', email: 'sato.hanako@example.test', phone: '080-0000-5678', student: 'S2026-0099', word: '星ヶ丘文化祭' };
const SOURCE = `生徒番号：${S.student}、連絡先 ${S.email}／${S.phone}。キー ${S.key} と ${S.gh}。担当：${S.word}。佐藤さんに確認。`;
const handles = text => [...text.matchAll(HANDLE_PATTERN)].map(m => m[0]);
const plainFree = text => Object.values(S).every(v => !text.includes(v)) && !text.includes('佐藤');

// 受け取った本文を記録する架空の上流。応答では見えたハンドルをツール引数に使う。
async function mockUpstream(reply) {
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    received.push({ raw, headers: req.headers, url: req.url });
    const found = handles(raw);
    const message = reply ? reply(raw, found) : { role: 'assistant', content: `確認しました ${found[0] || ''}`, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ targets: found }) } }] };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }] }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { received, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise(r => { server.close(r); server.closeAllConnections(); }) };
}
async function withProxy(options, fn) {
  const upstream = await mockUpstream(options.reply), logs = [];
  const proxy = await startBoundaryProxy({ upstream: upstream.url, customWords: [S.word], log: m => logs.push(m), ...options.proxy });
  const post = (path, body, headers = {}) => fetch(`http://127.0.0.1:${proxy.port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  try { await fn({ proxy, upstream, logs, post }); } finally { await proxy.close(); await upstream.close(); }
}

test('APIキー・メール・電話番号・生徒番号・学校ポリシーの指定語・追加語を検出する', () => {
  const kinds = Object.fromEntries(detectSecrets(SOURCE, { customWords: [S.word] }).map(e => [e.value, e.kind]));
  assert.equal(kinds[S.key], 'API_KEY'); assert.equal(kinds[S.gh], 'API_KEY'); assert.equal(kinds[S.email], 'EMAIL'); assert.equal(kinds[S.phone], 'PHONE');
  assert.equal(kinds[S.student], 'STUDENT_ID'); assert.equal(kinds[S.word], 'CUSTOM'); assert.equal(kinds['佐藤'], 'POLICY');
  assert.deepEqual(SCHOOL_POLICY_WORDS, ['山田', '佐藤', '電話番号']);
  for (const [text, value] of [['api_key=Zx9KAKUUtokenValue', 'Zx9KAKUUtokenValue'], ['Authorization: Bearer KAKUUbearerToken0000', 'KAKUUbearerToken0000'], ['AKIAKAKUU0000TEST000 です', 'AKIAKAKUU0000TEST000'], ['パスワード：kakuu-Pass-1234', 'kakuu-Pass-1234']])
    assert.ok(detectSecrets(text).some(e => e.kind === 'API_KEY' && e.value === value), text);
  assert.ok(detectSecrets('学校独自の番号 ST-12345 です', { studentIdPatterns: [/ST-\d{5}/] }).some(e => e.kind === 'STUDENT_ID'));
  assert.deepEqual(detectSecrets('今日の天気は晴れです。生徒番号を確認します。'), []);
});

test('同じ値は同じハンドル、セッションが違えば別のハンドルで、ハンドルから値を推測できない', () => {
  const a = createBoundarySession({ customWords: [S.word] }), b = createBoundarySession({ customWords: [S.word] });
  const first = a.maskText(SOURCE).text, second = a.maskText(`再送：${S.email}、${S.key}`).text;
  assert.ok(plainFree(first), first);
  const emailHandle = handles(first).find(h => h.startsWith('<<EMAIL_'));
  assert.match(emailHandle, /^<<EMAIL_[0-9a-f]{8}>>$/); assert.ok(second.includes(emailHandle));
  assert.equal(new Set(handles(first)).size, handles(first).length);
  assert.ok(!handles(b.maskText(SOURCE).text).includes(emailHandle));
  // 一度判定した値は、ラベルのない場所に現れても同じハンドルにする。
  const studentHandle = handles(first).find(h => h.startsWith('<<STUDENT_ID_'));
  assert.equal(a.maskText(`結果：${S.student}`).text, `結果：${studentHandle}`);
  assert.equal(b.maskText('結果：S2026-0100').text, '結果：S2026-0100', 'ラベルのない未知の番号は検出できない（既知の限界）');
  // ハンドルはランダム値由来で、値の内容に依存しない。
  const fixed = n => new Uint8Array(n).fill(7);
  const c = createBoundarySession({ random: fixed }), d = createBoundarySession({ random: fixed });
  assert.equal(c.maskText('a@example.test').text, d.maskText('z@example.test').text);
  // 既存ハンドルは再置換しない（追加語がハンドル内の文字列と一致しても壊さない）。
  const e = createBoundarySession({ customWords: ['EMAIL', 'API'] }), masked = e.maskText(S.email).text;
  assert.equal(e.maskText(masked).text, masked);
});

test('復元はツール引数と任意の表示用だけで行い、JSON として正しく戻す', () => {
  const tricky = '架空"合言葉\\X';
  const s = createBoundarySession({ customWords: [tricky] });
  const masked = s.maskText(`${S.email} ${S.key} ${tricky}`).text, [h1, h2] = handles(masked);
  const calls = [{ id: 'c1', type: 'function', function: { name: 'send', arguments: JSON.stringify({ to: h1, key: h2, note: `宛先 ${h1}`, unknown: '<<EMAIL_00000000>>' }) } }];
  const restored = s.restoreToolCalls(calls), args = JSON.parse(restored.toolCalls[0].function.arguments);
  assert.equal(args.to, S.email); assert.equal(args.key, S.key); assert.equal(args.note, `宛先 ${S.email}`); assert.equal(args.unknown, '<<EMAIL_00000000>>');
  assert.equal(restored.restored, 3); assert.equal(restored.unknown, 1);
  assert.ok(calls[0].function.arguments.includes(h1), '元の配列は変更しない');
  const quoted = JSON.parse(s.restoreToolCalls([{ function: { name: 'x', arguments: JSON.stringify({ v: handles(masked)[2] }) } }]).toolCalls[0].function.arguments);
  assert.equal(quoted.v, tricky);
  const partial = s.restoreToolCalls(calls, { allowKinds: ['EMAIL'] }), partialArgs = JSON.parse(partial.toolCalls[0].function.arguments);
  assert.equal(partialArgs.to, S.email); assert.equal(partialArgs.key, h2); assert.equal(partial.withheld, 1);
  assert.equal(s.restoreText(masked).text, `${S.email} ${S.key} ${tricky}`);
  // 表示用に復元した文を再び送っても、同じハンドルに戻る。
  assert.equal(s.maskText(s.restoreText(masked).text).text, masked);
  s.clear(); assert.equal(s.restoreText(masked).text, masked);
});

test('モック上流は平文を受け取らず、応答のハンドルはクライアントへもハンドルのまま返る', async () => {
  await withProxy({}, async ({ proxy, upstream, post }) => {
    const body = { model: 'mock', messages: [
      { role: 'user', content: SOURCE },
      { role: 'user', content: [{ type: 'text', text: `添付：${S.phone}` }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c0', type: 'function', function: { name: 'note', arguments: JSON.stringify({ email: S.email }) } }] },
      { role: 'tool', tool_call_id: 'c0', content: `結果：${S.student} / ${S.key}` }] };
    const res = await post('/v1/chat/completions', body, { Authorization: 'Bearer upstream-test-key' });
    assert.equal(res.status, 200);
    const data = await res.json(), raw = upstream.received[0].raw;
    assert.ok(plainFree(raw), raw);
    assert.equal(upstream.received[0].url, '/v1/chat/completions');
    assert.equal(upstream.received[0].headers.authorization, 'Bearer upstream-test-key');
    const sent = JSON.parse(raw);
    assert.equal(JSON.parse(sent.messages[2].tool_calls[0].function.arguments).email, handles(sent.messages[0].content).find(h => h.startsWith('<<EMAIL_')));
    // 応答の tool_calls はハンドルのまま（AIにもクライアントにも平文を戻さない）。
    const call = data.choices[0].message.tool_calls[0];
    assert.ok(plainFree(JSON.stringify(data)));
    // 手元の実行器だけが合言葉つきで復元できる。
    assert.equal((await post(RESTORE_PATH, { tool_calls: [call] })).status, 401);
    assert.equal((await post(RESTORE_PATH, { tool_calls: [call] }, { 'X-Sumi-Boundary-Token': 'x'.repeat(48) })).status, 401);
    const restored = await (await post(RESTORE_PATH, { tool_calls: [call] }, { 'X-Sumi-Boundary-Token': proxy.token })).json();
    const targets = JSON.parse(restored.tool_calls[0].function.arguments).targets;
    for (const v of [S.student, S.email, S.phone, S.key, S.gh, S.word, '佐藤']) assert.ok(targets.includes(v), v);
  });
});

test('会話履歴にあるハンドルは上流へ送る前に復元しない', async () => {
  await withProxy({}, async ({ proxy, upstream, post }) => {
    const masked = proxy.session.maskText(`連絡先 ${S.email}`).text;
    await post('/v1/chat/completions', { messages: [{ role: 'assistant', content: masked }, { role: 'user', content: `${masked} に送って` }] });
    const raw = upstream.received[0].raw;
    assert.ok(!raw.includes(S.email)); assert.equal(handles(raw).length, 2);
    assert.equal(JSON.parse(raw).messages[0].content, masked);
  });
});

test('表示用の本文復元は任意で、tool_calls は復元しない', async () => {
  const reply = (raw, found) => ({ role: 'assistant', content: `宛先は ${found[0]}`, tool_calls: [{ id: 'c', type: 'function', function: { name: 'send', arguments: JSON.stringify({ to: found[0] }) } }] });
  await withProxy({ reply, proxy: { restoreContent: true } }, async ({ post }) => {
    const data = await (await post('/v1/chat/completions', { messages: [{ role: 'user', content: S.email }] })).json();
    assert.equal(data.choices[0].message.content, `宛先は ${S.email}`);
    assert.match(data.choices[0].message.tool_calls[0].function.arguments, /<<EMAIL_[0-9a-f]{8}>>/);
  });
  await withProxy({ reply }, async ({ post }) => {
    const data = await (await post('/v1/chat/completions', { messages: [{ role: 'user', content: S.email }] })).json();
    assert.match(data.choices[0].message.content, /^宛先は <<EMAIL_[0-9a-f]{8}>>$/);
  });
});

test('stream: true・長すぎる本文・不正な形式は上流へ送らずに拒否する', async () => {
  await withProxy({}, async ({ upstream, post }) => {
    const stream = await post('/v1/chat/completions', { stream: true, messages: [{ role: 'user', content: S.email }] });
    assert.equal(stream.status, 400); const error = await stream.json();
    assert.equal(error.error.code, 'stream_not_supported'); assert.match(error.error.message, /未対応/);
    assert.equal((await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'あ'.repeat(50001) }] })).status, 413);
    assert.equal((await post('/v1/chat/completions', { messages: [{ role: 'user', content: { text: S.email } }] })).status, 400);
    assert.equal((await post('/v1/chat/completions', '{not json')).status, 400);
    assert.equal((await post('/v1/chat/completions', { messages: [] })).status, 400);
    assert.equal((await post('/v1/other', { messages: [] })).status, 404);
    assert.equal(upstream.received.length, 0);
  });
});

test('ブラウザ由来の送信や Host の偽装を拒否する', async () => {
  await withProxy({}, async ({ proxy, upstream, post }) => {
    assert.equal((await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'x' }] }, { Origin: 'https://attacker.example.test' })).status, 403);
    assert.equal((await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'x' }] }, { 'Content-Type': 'text/plain' })).status, 415);
    const spoofed = await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: proxy.port, path: '/v1/chat/completions', method: 'POST', headers: { Host: 'attacker.example.test', 'Content-Type': 'application/json' } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end(JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }));
    });
    assert.equal(spoofed, 403);
    assert.equal(upstream.received.length, 0);
  });
});

test('外部から届くアドレスでは待ち受けず、上流は 127.0.0.1 以外なら https のみ', async () => {
  for (const host of ['0.0.0.0', '::', '192.168.0.10', 'localhost', '::1']) {
    assert.throws(() => assertLoopbackListen(host), /127\.0\.0\.1 以外/);
    await assert.rejects(startBoundaryProxy({ upstream: 'http://127.0.0.1:9/v1', host }), /127\.0\.0\.1 以外/);
  }
  const cli = spawnSync(process.execPath, ['scripts/ai-boundary-proxy.mjs', '--upstream', 'http://127.0.0.1:9/v1', '--port', '0', '--host', '0.0.0.0'], { cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.equal(cli.status, 1); assert.match(cli.stderr, /127\.0\.0\.1 以外/);
  assert.equal(validateUpstream('https://api.example.test/v1/'), 'https://api.example.test/v1');
  assert.equal(validateUpstream('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1');
  for (const bad of ['http://api.example.test/v1', 'http://localhost:8080/v1', 'ftp://127.0.0.1/', 'https://user:pass@api.example.test/v1', 'https://api.example.test/v1?key=x', 'not a url'])
    assert.throws(() => validateUpstream(bad), Error, bad);
  await assert.rejects(startBoundaryProxy({ upstream: 'http://api.example.test/v1' }), /https/);
  const missing = spawnSync(process.execPath, ['scripts/ai-boundary-proxy.mjs'], { cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.equal(missing.status, 1); assert.match(missing.stderr, /--upstream/);
});

test('診断ログは種類と件数だけで、値もハンドルも含まない', async () => {
  await withProxy({}, async ({ proxy, logs, post }) => {
    const data = await (await post('/v1/chat/completions', { messages: [{ role: 'user', content: SOURCE }] })).json();
    await post(RESTORE_PATH, { tool_calls: data.choices[0].message.tool_calls }, { 'X-Sumi-Boundary-Token': proxy.token });
    const text = logs.join('\n');
    assert.match(text, /6 種類・7 件/); assert.match(text, /メール 1件/); assert.match(text, /復元しました/);
    assert.ok(plainFree(text), text); assert.deepEqual(handles(text), []); assert.ok(!text.includes(proxy.token));
    const summary = proxy.session.summary();
    assert.equal(summary.distinct.EMAIL, 1); assert.ok(plainFree(JSON.stringify(summary)));
  });
  assert.equal(formatMaskReport({ counts: {}, kinds: 0, total: 0 }), '送信前の検査で置換対象は見つかりませんでした。');
});

test('置換表をディスクへ書く処理を持たず、ライブラリは出力経路の構文検査を通る', () => {
  const lib = readFileSync(new URL('../src/ai-boundary.js', import.meta.url), 'utf8');
  assert.deepEqual(inspectSource(lib, 'ai-boundary.js'), []);
  for (const file of ['../src/ai-boundary.js', '../scripts/ai-boundary-proxy.mjs']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /writeFile|appendFile|createWriteStream|writeFileSync|localStorage/, file);
  }
});

test('デモが外部接続なしで最後まで動き、すべての確認項目が通る', () => {
  const result = spawnSync(process.execPath, ['scripts/ai-boundary-demo.mjs'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /結果：(\d+) \/ \1 項目を確認しました。すべて期待どおりです。/);
  assert.doesNotMatch(result.stdout, /✗/);
});
