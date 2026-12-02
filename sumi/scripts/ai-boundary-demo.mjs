import { createServer } from 'node:http';
import { startBoundaryProxy, RESTORE_PATH } from './ai-boundary-proxy.mjs';

// Sumi Boundary の自動デモ。外部のAIサービスには接続しない。
// 127.0.0.1 に架空のAIプロバイダ（モック）を立て、プロキシ経由で架空の秘密を含む依頼を送る。
// 登場する氏名・番号・メールアドレス・APIキーはすべて架空。
const SECRETS = {
  apiKey: 'sk-proj-KAKUU0demo0000NOTREAL0000x1',
  email: 'yamada.taro@example.test',
  phone: '090-0000-1234',
  studentId: 'S2026-0417',
  name: '山田太郎',
  committee: 'さくら祭実行委員会'
};
const HANDLE = kind => new RegExp(`<<${kind}_[0-9a-f]{8}>>`);

// 架空のAIプロバイダ。受け取った本文をそのまま記録し、見えたハンドルを使ってツール呼び出しを返す。
function startMockProvider() {
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8'); received.push(raw);
    const body = JSON.parse(raw), last = body.messages.at(-1);
    const seen = kind => (raw.match(HANDLE(kind)) || ['（見えませんでした）'])[0];
    const message = last.role === 'tool'
      ? { role: 'assistant', content: `登録が完了しました。生徒 ${seen('STUDENT_ID')} の連絡先 ${seen('EMAIL')} を名簿に追加しました。` }
      : { role: 'assistant', content: `生徒 ${seen('STUDENT_ID')} の連絡先を名簿ツールで登録します。`, tool_calls: [{ id: 'call_demo_1', type: 'function', function: { name: 'register_contact', arguments: JSON.stringify({ student_id: seen('STUDENT_ID'), email: seen('EMAIL'), phone: seen('PHONE'), api_key: seen('API_KEY') }) } }] };
    const out = JSON.stringify({ id: `chatcmpl-mock-${received.length}`, object: 'chat.completion', model: 'mock-model', choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] });
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(out);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, received, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

// 手元で実行する架空のツール。名簿は書き出さず、メモリ上で確認するだけ。
function registerContact(args) {
  if (args.api_key !== SECRETS.apiKey) throw new Error('名簿APIのキーが一致しません。');
  return `登録完了：生徒番号 ${args.student_id}、連絡先 ${args.email}・${args.phone}（受付番号 R-0001）`;
}

const results = [];
const check = (label, ok) => { results.push(ok); console.log(`  ${ok ? '✓' : '✗'} ${label}`); };
const noPlain = text => Object.values(SECRETS).every(v => !text.includes(v));

const provider = await startMockProvider();
const logs = [];
const proxy = await startBoundaryProxy({ upstream: provider.url, customWords: [SECRETS.name, SECRETS.committee], log: m => logs.push(m) });
const post = (path, body, headers = {}) => fetch(`http://127.0.0.1:${proxy.port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer demo-provider-key', ...headers }, body: JSON.stringify(body) });

try {
  console.log('=== Sumi Boundary デモ（すべて架空のデータ・外部接続なし） ===');
  console.log(`架空のAIプロバイダ：${provider.url}`);
  console.log(`Sumi Boundary：${proxy.url}\n`);

  const user = `架空のデータです。生徒番号：${SECRETS.studentId}（氏名：${SECRETS.name}）の保護者のメール ${SECRETS.email} と電話番号 ${SECRETS.phone} を名簿ツールに登録してください。名簿APIのキーは ${SECRETS.apiKey} です。担当：${SECRETS.committee}。`;
  const messages = [{ role: 'system', content: 'あなたは学校事務を手伝うアシスタントです。' }, { role: 'user', content: user }];
  console.log('【1】利用者の依頼（手元の原文）');
  console.log(`  ${user}\n`);

  const first = await (await post('/v1/chat/completions', { model: 'mock-model', messages })).json();
  console.log('【2】架空のAIプロバイダが実際に受け取った依頼');
  console.log(`  ${JSON.parse(provider.received[0]).messages[1].content}`);
  check('プロバイダが受け取った本文に平文の秘密（6種類）が一つもない', noPlain(provider.received[0]));
  check('代わりに不透明なハンドル（例 <<EMAIL_xxxxxxxx>>）が届いている', ['EMAIL', 'PHONE', 'STUDENT_ID', 'API_KEY', 'POLICY', 'CUSTOM'].every(k => HANDLE(k).test(provider.received[0])));
  console.log('');

  const reply = first.choices[0].message, call = reply.tool_calls[0];
  console.log('【3】AIの応答（クライアントに届いた形。ハンドルのまま）');
  console.log(`  本文：${reply.content}`);
  console.log(`  ツール呼び出し ${call.function.name}：${call.function.arguments}`);
  check('応答のツール引数はハンドルのままで、平文の秘密を含まない', noPlain(JSON.stringify(first)));
  console.log('');

  console.log('【4】手元でツールを実行する直前にだけ復元');
  const restored = await (await post(RESTORE_PATH, { tool_calls: reply.tool_calls }, { 'X-Sumi-Boundary-Token': proxy.token })).json();
  const args = JSON.parse(restored.tool_calls[0].function.arguments);
  console.log(`  復元した引数：${restored.tool_calls[0].function.arguments}`);
  check('復元した引数が元の値（生徒番号・メール・電話番号・APIキー）と一致する', args.student_id === SECRETS.studentId && args.email === SECRETS.email && args.phone === SECRETS.phone && args.api_key === SECRETS.apiKey);
  const denied = await post(RESTORE_PATH, { tool_calls: reply.tool_calls });
  check('合言葉なしの復元要求は拒否される（401）', denied.status === 401);
  const toolResult = registerContact(args);
  console.log(`  手元のツールの結果：${toolResult}\n`);

  console.log('【5】ツールの結果を添えて2回目の送信');
  messages.push(reply, { role: 'tool', tool_call_id: call.id, content: toolResult });
  const second = await (await post('/v1/chat/completions', { model: 'mock-model', messages })).json();
  console.log(`  プロバイダが受け取ったツール結果：${JSON.parse(provider.received[1]).messages.at(-1).content}`);
  check('2回目もプロバイダは平文の秘密を受け取っていない', noPlain(provider.received[1]));
  const emailHandle = provider.received[0].match(HANDLE('EMAIL'))[0];
  check('同じメールアドレスは1回目と同じハンドルに置き換わる', JSON.parse(provider.received[1]).messages.at(-1).content.includes(emailHandle));
  console.log(`  AIの最終応答：${second.choices[0].message.content}\n`);

  console.log('【6】stream: true の依頼');
  const stream = await post('/v1/chat/completions', { model: 'mock-model', stream: true, messages });
  const streamError = await stream.json();
  console.log(`  ${stream.status}：${streamError.error.message}`);
  check('ストリーミングは未対応として拒否され、プロバイダへは送られない', stream.status === 400 && provider.received.length === 2);
  console.log('');

  console.log('【7】診断ログ（値・ハンドルを含まない）');
  for (const line of logs) console.log(`  ${line}`);
  check('診断ログに平文の秘密もハンドルも含まれない', noPlain(logs.join('\n')) && !/<<[A-Z_]+_[0-9a-f]{8}>>/.test(logs.join('\n')));
  const summary = proxy.session.summary();
  console.log(`  置換表の集計（件数のみ）：異なる値 ${JSON.stringify(summary.distinct)}`);
} finally {
  await proxy.close();
  await new Promise(resolve => provider.server.close(resolve));
}

const passed = results.filter(Boolean).length;
console.log(`\n結果：${passed} / ${results.length} 項目を確認しました。${passed === results.length ? 'すべて期待どおりです。' : '期待と異なる項目があります。'}`);
console.log('注意：検出は規則ベースです。規則に当てはまらない秘密は置換されず、そのまま送られる可能性があります。');
process.exitCode = passed === results.length ? 0 : 1;
