import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import { canonical } from '../src/crypto.js';
import { FIELD_ORDER, SERVER_IDS, MIN_PARTICIPANTS, createServerKeys, serverDescriptor, createCompanyKeys, createRegistry, defineRound, prepareContribution, sealContribution, createSubmission, createJointAggregator, combineJointTotals } from '../src/joint-purchase.js';

// 架空の4社と3つの集計担当（同一プロセスで鍵を作る試験用の構成）。
const serverKeys=SERVER_IDS.map(createServerKeys);
const servers=serverKeys.map(serverDescriptor);
const companies=['kitayama-seika','minato-buhin','sakura-insatsu','tokai-textile'].map((id,i)=>({id,name:`架空企業${i+1}`,...createCompanyKeys()}));
const key=Object.fromEntries(companies.map(c=>[c.id,c.secretKey]));
const registry=createRegistry(companies.map(({id,name,publicKey})=>({id,name,publicKey})));
const purchaseSpec={kind:'purchase',title:'架空の共同購入',max:100,servers,registry,fields:[{key:'copy-paper',label:'コピー用紙',threshold:200},{key:'cardboard',label:'段ボール',threshold:300}]};
let seq=0;
const newRound=(spec=purchaseSpec)=>defineRound({roundId:`test-round-${++seq}-${spec.kind}`,...spec});
const aggregators=round=>Promise.all(serverKeys.map(k=>createJointAggregator({server:k.server,round,registry,signSecretKey:k.signSecretKey,encryptSecretKey:k.encryptSecretKey})));
const receiveAll=(aggs,pkg)=>Promise.all(aggs.map(a=>a.receive(pkg)));
async function rejectAll(aggs,pkg,pattern){for(const a of aggs)await assert.rejects(a.receive(pkg),pattern);}
const values={'kitayama-seika':[60,90],'minato-buhin':[30,70],'sakura-insatsu':[80,40],'tokai-textile':[45,55]};
async function fullRound(spec=purchaseSpec,ids=companies.map(c=>c.id),vals=values){
  const round=await newRound(spec),aggs=await aggregators(round);
  for(const id of ids)await receiveAll(aggs,await createSubmission(round,id,key[id],vals[id]));
  return {round,aggs,totals:await Promise.all(aggs.map(a=>a.publish()))};
}
const resign=(total,server)=>{const t=structuredClone(total);t.signature=Buffer.from(ed25519.sign(new TextEncoder().encode(canonical(t.payload)),serverKeys[SERVER_IDS.indexOf(server)].signSecretKey)).toString('hex');return t;};

test('共同購入：4社の総数量だけを復元し、品目ごとに割引条件を判定する',async()=>{
  const {round,totals}=await fullRound();
  const result=await combineJointTotals(round,registry,totals);
  assert.equal(result.participants,4);
  assert.deepEqual(result.fields.map(f=>[f.key,f.total,f.meets]),[['copy-paper',215,true],['cardboard',255,false]]);
  assert.deepEqual(result.selected,['copy-paper']);
  // 結果と各担当の公開値には、各社の個別数量が含まれない。
  assert.deepEqual(Object.keys(result).sort(),['companies','fields','kind','kindLabel','participants','protocol','roundId','selected','title']);
  for(const t of totals)for(const s of t.payload.sums)assert.ok(BigInt('0x'+s.value)<FIELD_ORDER);
  const shareSum=totals.reduce((a,t)=>(a+BigInt('0x'+t.payload.sums[0].value))%FIELD_ORDER,0n);
  assert.equal(shareSum,215n);
  assert.ok(totals.every(t=>BigInt('0x'+t.payload.sums[0].value)!==215n));
  assert.ok(!JSON.stringify(totals).includes('"value":"'+(60).toString(16).padStart(64,'0')));
});

test('共同配送：ルート別の合計空き容量だけを公開し、共同配送できるルートを選ぶ',async()=>{
  const spec={kind:'delivery',title:'架空の共同配送',max:40,servers,registry,fields:[{key:'nagoya-toyota',label:'名古屋→豊田',threshold:24},{key:'nagoya-okazaki',label:'名古屋→岡崎',threshold:24},{key:'ichinomiya-gifu',label:'一宮→岐阜',threshold:24}]};
  const vals={'kitayama-seika':[8,0,12],'minato-buhin':[10,5,0],'sakura-insatsu':[4,6,9],'tokai-textile':[6,3,7]};
  const {round,totals}=await fullRound(spec,undefined,vals);
  const result=await combineJointTotals(round,registry,totals);
  assert.equal(result.kindLabel,'共同配送');
  assert.deepEqual(result.fields.map(f=>f.total),[28,14,28]);
  assert.deepEqual(result.selected,['nagoya-toyota','ichinomiya-gifu']);
});

test('同じ回への二重提出（再送・別内容）を拒否し、同時に届いても1件だけ受理する',async()=>{
  const round=await newRound(),aggs=await aggregators(round);
  const first=await createSubmission(round,'kitayama-seika',key['kitayama-seika'],[10,10]);
  const second=await createSubmission(round,'kitayama-seika',key['kitayama-seika'],[100,100]);
  const settled=await Promise.allSettled([aggs[0].receive(first),aggs[0].receive(second)]);
  assert.deepEqual(settled.map(s=>s.status).sort(),['fulfilled','rejected']);
  assert.match(settled.find(s=>s.status==='rejected').reason.message,/二重提出/);
  await rejectAll([aggs[0]],first,/二重提出/);
  await receiveAll(aggs.slice(1),first);
  await rejectAll(aggs.slice(1),second,/二重提出/);
  assert.ok(aggs.every(a=>a.count===1));
});

test('別の回の持ち分の流用を拒否する（回ID・回の設定・暗号文の付け替え）',async()=>{
  const roundA=await newRound(),roundB=await newRound(),aggsA=await aggregators(roundA);
  const fromB=await createSubmission(roundB,'minato-buhin',key['minato-buhin'],[5,5]);
  await rejectAll(aggsA,fromB,/別の回/);
  // 同じ回IDでも設定（しきい値）が違えば別の回として扱う。
  const sameIdOtherRule=await defineRound({...purchaseSpec,roundId:roundA.roundId,fields:purchaseSpec.fields.map(f=>({...f,threshold:f.threshold+1}))});
  await rejectAll(aggsA,await createSubmission(sameIdOtherRule,'minato-buhin',key['minato-buhin'],[5,5]),/別の回/);
  // 企業自身が別の回の暗号文と公開コミットメントを今回の提出に付け替えて署名し直しても受理されない。
  const own=await createSubmission(roundA,'minato-buhin',key['minato-buhin'],[5,5]);
  const boxes=structuredClone(own);boxes.payload.boxes=fromB.payload.boxes;
  boxes.signature=Buffer.from(ed25519.sign(new TextEncoder().encode(canonical(boxes.payload)),key['minato-buhin'])).toString('hex');
  await rejectAll(aggsA,boxes,/復号できません/);
  const statement=structuredClone(own);statement.payload.statement={...fromB.payload.statement,roundId:roundA.roundId,roundDigest:own.payload.roundDigest};
  statement.signature=Buffer.from(ed25519.sign(new TextEncoder().encode(canonical(statement.payload)),key['minato-buhin'])).toString('hex');
  await rejectAll(aggsA,statement,/範囲証明|一致しません/);
  await receiveAll(aggsA,own);
});

test('持ち分・公開コミットメントの改ざんと、公開値と食い違う持ち分を拒否する',async()=>{
  const round=await newRound(),aggs=await aggregators(round);
  const pkg=await createSubmission(round,'sakura-insatsu',key['sakura-insatsu'],[80,40]);
  for(const change of [
    p=>{const c=p.payload.boxes.S2.ciphertext;p.payload.boxes.S2.ciphertext=(c[0]==='0'?'1':'0')+c.slice(1);},
    p=>{p.payload.statement.fields[0].commitment=p.payload.statement.fields[1].commitment;},
    p=>{p.signature=p.signature.slice(0,-2)+(p.signature.endsWith('00')?'01':'00');},
    p=>{p.payload.company='tokai-textile';}
  ]){const bad=structuredClone(pkg);change(bad);await rejectAll(aggs,bad,/署名/);}
  // 企業が正しく署名していても、ある担当宛ての持ち分を公開コミットメントと食い違わせた場合は拒否される。
  const prepared=await prepareContribution(round,'sakura-insatsu',[80,40]);
  prepared.shares.S3[0].value=((BigInt('0x'+prepared.shares.S3[0].value)+1n)%FIELD_ORDER).toString(16).padStart(64,'0');
  const inconsistent=await sealContribution(round,'sakura-insatsu',key['sakura-insatsu'],prepared);
  await receiveAll(aggs.slice(0,2),inconsistent);
  await assert.rejects(aggs[2].receive(inconsistent),/持ち分が公開コミットメントと一致しません/);
});

test('未登録企業の参加と、登録企業へのなりすましを拒否する',async()=>{
  const round=await newRound(),aggs=await aggregators(round),outsider=createCompanyKeys();
  await rejectAll(aggs,await createSubmission(round,'yami-shoji',outsider.secretKey,[10,10]),/未登録/);
  await rejectAll(aggs,await createSubmission(round,'tokai-textile',outsider.secretKey,[10,10]),/署名/);
  // 登録簿が回の設定と違う担当は起動できない。
  const otherRegistry=createRegistry([...registry.companies.slice(0,3),{id:'yami-shoji',name:'未登録',publicKey:outsider.publicKey}]);
  await assert.rejects(createJointAggregator({server:'S1',round,registry:otherRegistry,signSecretKey:serverKeys[0].signSecretKey,encryptSecretKey:serverKeys[0].encryptSecretKey}),/登録簿/);
  await assert.rejects(createJointAggregator({server:'S1',round,registry,signSecretKey:serverKeys[1].signSecretKey,encryptSecretKey:serverKeys[0].encryptSecretKey}),/担当の鍵/);
});

test('入力値の範囲（0以上・上限以下）を自己申告でなく範囲証明で検査する',async()=>{
  const round=await newRound(),aggs=await aggregators(round);
  await assert.rejects(createSubmission(round,'tokai-textile',key['tokai-textile'],[101,0]),/0以上100以下/);
  await assert.rejects(createSubmission(round,'tokai-textile',key['tokai-textile'],[-1,0]),/0以上100以下/);
  await assert.rejects(createSubmission(round,'tokai-textile',key['tokai-textile'],[1.5,0]),/整数/);
  // 手元の確認を外した不正な企業プログラムでも、範囲外の値は範囲証明が通らない。
  // 101と127は下位7ビットに収まるが上側の証明で、128以上と負の値は下側の証明で失敗する。
  for(const bad of [101,127,128,1000,-1,-100])await rejectAll(aggs,await createSubmission(round,'tokai-textile',key['tokai-textile'],[0,bad],{skipLocalRangeCheck:true}),/範囲証明が検証できません/);
  await receiveAll(aggs,await createSubmission(round,'tokai-textile',key['tokai-textile'],[0,100]));
});

test('最小参加社数に満たない回は公開しない（2社では相手の値を逆算できるため）',async()=>{
  await assert.rejects(defineRound({...purchaseSpec,roundId:'test-round-min-2',minParticipants:2}),/3社以上/);
  assert.equal(MIN_PARTICIPANTS,3);
  const round=await newRound(),aggs=await aggregators(round);
  for(const id of ['kitayama-seika','minato-buhin'])await receiveAll(aggs,await createSubmission(round,id,key[id],values[id]));
  for(const a of aggs)await assert.rejects(a.publish(),/最小参加社数（3社）/);
  assert.ok(aggs.every(a=>a.phase==='open'));
  await receiveAll(aggs,await createSubmission(round,'sakura-insatsu',key['sakura-insatsu'],values['sakura-insatsu']));
  const totals=await Promise.all(aggs.map(a=>a.publish()));
  assert.equal((await combineJointTotals(round,registry,totals)).participants,3);
  await assert.rejects(aggs[0].receive(await createSubmission(round,'tokai-textile',key['tokai-textile'],[1,1])),/締め切られています/);
  await assert.rejects(aggs[0].publish(),/公開済み/);
  // 担当が参加企業を減らした合計を出しても、受取側で一致しないため復元しない。
  const fewer=structuredClone(totals[0]);fewer.payload.participants=fewer.payload.participants.slice(0,2);fewer.payload.packages=fewer.payload.packages.slice(0,2);
  await assert.rejects(combineJointTotals(round,registry,[resign(fewer,'S1'),totals[1],totals[2]]),/一致しません/);
});

test('結果の受取側：担当の合計の偽造・署名の改ざん・担当の欠落や重複・担当ごとに別の提出を拒否する',async()=>{
  const {round,totals}=await fullRound();
  const forged=structuredClone(totals[1]);forged.payload.sums[0].value=((BigInt('0x'+forged.payload.sums[0].value)+5n)%FIELD_ORDER).toString(16).padStart(64,'0');
  await assert.rejects(combineJointTotals(round,registry,[totals[0],forged,totals[2]]),/S2 の署名/);
  await assert.rejects(combineJointTotals(round,registry,[totals[0],resign(forged,'S2'),totals[2]]),/S2 の合計が公開コミットメントと一致しません/);
  await assert.rejects(combineJointTotals(round,registry,totals.slice(0,2)),/3つの集計担当/);
  await assert.rejects(combineJointTotals(round,registry,[totals[0],totals[0],totals[2]]),/組み合わせ/);
  const other=await newRound();
  await assert.rejects(combineJointTotals(other,registry,totals),/別の回/);
  // 企業が担当ごとに異なる提出をした場合（S1だけ別の数量）を検出する。
  const round2=await newRound(),aggs=await aggregators(round2);
  for(const id of ['kitayama-seika','minato-buhin','sakura-insatsu'])await receiveAll(aggs,await createSubmission(round2,id,key[id],values[id]));
  await aggs[0].receive(await createSubmission(round2,'tokai-textile',key['tokai-textile'],[100,100]));
  await receiveAll(aggs.slice(1),await createSubmission(round2,'tokai-textile',key['tokai-textile'],[0,0]));
  await assert.rejects(combineJointTotals(round2,registry,await Promise.all(aggs.map(a=>a.publish()))),/tokai-textile の提出内容が担当間で異なります/);
});

test('自動デモ：別プロセスの3担当で共同購入・共同配送と各種拒否を最後まで実行する',()=>{
  const root=fileURLToPath(new URL('../',import.meta.url));
  const result=spawnSync(process.execPath,['scripts/joint-purchase-demo.mjs'],{cwd:root,encoding:'utf8',timeout:120000});
  assert.equal(result.status,0,result.stderr);
  for(const expected of ['別々の子プロセスで起動','総数 1140','割引条件を満たします','選ばれたルート：名古屋→豊田、一宮→岐阜','二重提出','別の回','未登録の企業','範囲証明が検証できません','署名を検証できません','最小参加社数（3社）に満たない','最後まで正常に終了'])assert.ok(result.stdout.includes(expected),expected);
});
