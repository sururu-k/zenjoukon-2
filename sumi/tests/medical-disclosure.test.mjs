import test from 'node:test';
import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519.js';
import { canonical } from '../src/crypto.js';
import {
  generateMedicalKeyPair, issueMedicalCredential, verifyCredentialSignature, createRevocationList,
  createConsentRegistry, createPatientWallet, createMedicalVerifier, createAccessLog, verifyAccessLog,
  createEmergencyEscrow, createEmergencyRequest, approveEmergencyRequest
} from '../src/medical-disclosure.js';

// すべて架空の病院・患者・医師・検査値。
const NOW=Date.parse('2026-12-01T09:00:00.000Z');
const MIN=60_000,DAY=24*3600_000;
const ISSUER='hosp-sakura-demo',GYM='gym-midori-demo',PURPOSE='運動プログラム参加判定';
const CLAIMS={blood_type:'A型 Rh+',allergy:'ペニシリン（架空）',hba1c:{value:5.4,unit:'%'},ldl_cholesterol:{value:162,unit:'mg/dL'},hbs_antigen:'陰性',exam_date:'2026-11-20'};
const PREDICATES={age_over_18:{value:true,rule:'生年月日から発行者が判定：18歳以上'},hba1c_in_range:{value:true,rule:'HbA1c 4.6–6.2%（発行者の基準値）'},ldl_in_range:{value:false,rule:'LDL 140 mg/dL 未満（発行者の基準値）'}};
const hex=bytes=>[...bytes].map(b=>b.toString(16).padStart(2,'0')).join('');

async function fixture(){
  const hospital=generateMedicalKeyPair(),patient=generateMedicalKeyPair();
  const trustedIssuers={[ISSUER]:hospital.publicKey};
  const issueFor=holderPublicKey=>issueMedicalCredential({issuerId:ISSUER,issuerSecretKey:hospital.secretKey,holderPublicKey,claims:CLAIMS,predicates:PREDICATES,now:NOW,ttlMs:90*DAY});
  const issued=await issueFor(patient.publicKey);
  const wallet=createPatientWallet({secretKey:patient.secretKey});
  const {credentialId}=await wallet.store(issued.credential,issued.disclosures,trustedIssuers,NOW);
  const registry=createConsentRegistry(),log=createAccessLog();
  const verifier=createMedicalVerifier({audience:GYM,trustedIssuers,consentRegistry:registry,log});
  const revocation=(sequence,revoked=[],now=NOW)=>createRevocationList({issuerId:ISSUER,issuerSecretKey:hospital.secretKey,sequence,revoked,now});
  const consent=wallet.grantConsent({audience:GYM,purpose:PURPOSE,items:['age_over_18','hba1c_in_range','blood_type'],now:NOW});
  const request=(items=['age_over_18','hba1c_in_range','blood_type'],now=NOW)=>verifier.createRequest({purpose:PURPOSE,items,now});
  const present=(select=['age_over_18'],now=NOW+MIN)=>wallet.present(request(),{credentialId,select,now});
  return {hospital,patient,trustedIssuers,issueFor,issued,wallet,credentialId,registry,log,verifier,revocation,consent,request,present};
}

test('患者が選んだ項目だけを開示し、未開示の項目の値は提示に含まれない',async()=>{
  const f=await fixture();
  const p=await f.present(['age_over_18','hba1c_in_range']);
  const r=await f.verifier.verify(p,{revocationList:f.revocation(1),now:NOW+MIN});
  assert.deepEqual(r.disclosed,{});
  assert.deepEqual(r.predicates.age_over_18,{value:true,rule:PREDICATES.age_over_18.rule,judgedBy:'issuer'});
  assert.equal(r.predicates.hba1c_in_range.value,true);
  assert.deepEqual(r.withheld,['blood_type']);
  assert.equal(r.undisclosedCommitments,f.issued.credential.payload.digests.length-2);
  // 要求・同意に含まれる項目名（blood_type）は受け取り側も知っているが、その値と、要求外の項目の名前・値は含まれない。
  const text=JSON.stringify(p);
  for(const secret of ['A型','ペニシリン','"value":5.4','"value":162','mg/dL','陰性','2026-11-20','ldl_in_range','"hba1c"','LDL','allergy'])assert.equal(text.includes(secret),false,secret);
  // 項目名も平文では証明書に入らない。ダミーを含めて 8 の倍数のダイジェストだけが並ぶ。
  assert.equal(f.issued.credential.payload.digests.length%8,0);
  assert.equal(JSON.stringify(f.issued.credential).includes('hba1c'),false);
  const q=await f.present(['blood_type']);
  assert.deepEqual((await f.verifier.verify(q,{revocationList:f.revocation(1),now:NOW+MIN})).disclosed,{blood_type:'A型 Rh+'});
  assert.deepEqual(f.log.entries().map(e=>e.event),['presentation-accepted','presentation-accepted']);
});

test('発行者署名の改ざん・信頼していない発行者・期限切れの証明書を拒否する',async()=>{
  const f=await fixture();
  assert.equal(verifyCredentialSignature(f.issued.credential,f.trustedIssuers,NOW).credentialId,f.credentialId);
  const extended=structuredClone(f.issued.credential);extended.payload.expiresAt='2099-01-01T00:00:00.000Z';
  assert.throws(()=>verifyCredentialSignature(extended,f.trustedIssuers,NOW),/発行者の署名が一致しません/);
  const fake=generateMedicalKeyPair();
  const forged=await issueMedicalCredential({issuerId:ISSUER,issuerSecretKey:fake.secretKey,holderPublicKey:f.patient.publicKey,claims:CLAIMS,now:NOW});
  assert.throws(()=>verifyCredentialSignature(forged.credential,f.trustedIssuers,NOW),/信頼していない発行者/);
  const tampered=await f.present();tampered.credential=extended;
  await assert.rejects(f.verifier.verify(tampered,{revocationList:f.revocation(1),now:NOW+MIN}),/発行者の署名が一致しません/);
  // 証明書は 90 日で期限切れ。同意は長期のものを別に付与して、証明書の期限だけを確かめる。
  const late=NOW+91*DAY;
  f.wallet.grantConsent({audience:GYM,purpose:PURPOSE,items:['age_over_18'],now:NOW,ttlMs:400*DAY});
  const p=await f.wallet.present(f.request(['age_over_18'],late),{credentialId:f.credentialId,select:['age_over_18'],now:late});
  await assert.rejects(f.verifier.verify(p,{revocationList:f.revocation(1,[],late),now:late}),/有効期限が切れています/);
});

test('開示値の改ざん・他人の項目へのすり替え・項目の追加と削除・重複を拒否する',async()=>{
  const f=await fixture();
  const someone=generateMedicalKeyPair(),otherIssued=await f.issueFor(someone.publicKey);
  const cases=[
    ['値の改ざん',p=>{p.disclosures[0].value=!p.disclosures[0].value;},/ハッシュが証明書のコミットと一致しません/],
    ['項目名の付け替え',p=>{p.disclosures[0].name='ldl_in_range';},/ハッシュが証明書のコミットと一致しません/],
    ['他人の開示へのすり替え',p=>{p.disclosures[0]=otherIssued.disclosures.find(d=>d.name===p.disclosures[0].name);},/ハッシュが証明書のコミットと一致しません/],
    ['項目の追加',p=>{p.disclosures.push(f.issued.disclosures.find(d=>d.name==='blood_type'));},/保持者の署名した内容と一致しません/],
    ['項目の削除',p=>{p.disclosures.pop();},/保持者の署名した内容と一致しません/],
    ['同じ開示の重複',p=>{p.disclosures.push(structuredClone(p.disclosures[0]));},/重複/],
    ['他人の証明書へのすり替え',p=>{p.credential=otherIssued.credential;},/別の証明書/],
    ['宛先の書き換え',p=>{p.binding.audience='insurer-demo';},/宛先が一致しません/],
    ['目的の書き換え',p=>{p.binding.purpose='保険加入審査';},/目的が要求と一致しません/]
  ];
  for(const [label,mutate,expected] of cases){
    const p=await f.present(['age_over_18','hba1c_in_range']);
    mutate(p);
    await assert.rejects(f.verifier.verify(p,{revocationList:f.revocation(1),now:NOW+MIN}),expected,label);
  }
});

test('nonce の再利用・別 nonce への付け替え・期限切れの要求・宛先違いを拒否する',async()=>{
  const f=await fixture(),rl=f.revocation(1);
  const p=await f.present();
  await f.verifier.verify(p,{revocationList:rl,now:NOW+MIN});
  await assert.rejects(f.verifier.verify(p,{revocationList:rl,now:NOW+MIN}),/nonce が不明か、すでに使用済み/);
  const moved=structuredClone(p);moved.binding.nonce=f.request().nonce;
  await assert.rejects(f.verifier.verify(moved,{revocationList:rl,now:NOW+MIN}),/保持者の署名が一致しません/);
  const slow=await f.present(['age_over_18'],NOW+2*MIN);
  await assert.rejects(f.verifier.verify(slow,{revocationList:rl,now:NOW+6*MIN}),/提示要求の期限が切れています/);
  // 別の受け取り側（同じ病院を信頼する保険会社役）は、ジム宛ての提示を受け付けない。
  const insurer=createMedicalVerifier({audience:'insurer-demo',trustedIssuers:f.trustedIssuers,consentRegistry:f.registry});
  const ireq=insurer.createRequest({purpose:PURPOSE,items:['age_over_18'],now:NOW});
  const forGym=await f.wallet.present({...ireq,audience:GYM},{credentialId:f.credentialId,select:['age_over_18'],now:NOW+MIN});
  await assert.rejects(insurer.verify(forGym,{revocationList:rl,now:NOW+MIN}),/宛先が一致しません/);
  // 並行して同じ提示を二度検証しても一回しか通らない。
  const p2=await f.present();
  const results=await Promise.allSettled([f.verifier.verify(p2,{revocationList:rl,now:NOW+MIN}),f.verifier.verify(p2,{revocationList:rl,now:NOW+MIN})]);
  assert.deepEqual(results.map(r=>r.status).sort(),['fulfilled','rejected']);
});

test('保持者鍵の結び付け：盗んだ証明書を別の鍵で提示しても拒否する',async()=>{
  const f=await fixture();
  const thief=generateMedicalKeyPair();
  await assert.rejects(createPatientWallet({secretKey:thief.secretKey}).store(f.issued.credential,f.issued.disclosures,f.trustedIssuers,NOW),/別の保持者鍵/);
  // 盗んだ側が提示の結び付け情報に自分の鍵で署名し直しても、証明書の保持者鍵と一致しない。
  const p=await f.present();
  p.holderSignature=hex(ed25519.sign(new TextEncoder().encode('sumi/medical/presentation/v1\n'+canonical(p.binding)),thief.secretKey));
  await assert.rejects(f.verifier.verify(p,{revocationList:f.revocation(1),now:NOW+MIN}),/保持者の署名が一致しません/);
});

test('発行者署名付きの失効リスト：失効・改ざん・期限切れ・巻き戻し・偽の発行者・リストなしを拒否する',async()=>{
  const f=await fixture();
  await f.verifier.verify(await f.present(),{revocationList:f.revocation(2),now:NOW+MIN});
  await assert.rejects(f.verifier.verify(await f.present(),{revocationList:f.revocation(3,[f.credentialId]),now:NOW+MIN}),/失効されています/);
  const cleaned=f.revocation(4,[f.credentialId]);cleaned.payload.revoked=[];
  await assert.rejects(f.verifier.verify(await f.present(),{revocationList:cleaned,now:NOW+MIN}),/失効リストの署名が一致しません/);
  await assert.rejects(f.verifier.verify(await f.present(),{revocationList:f.revocation(1),now:NOW+MIN}),/巻き戻し/);
  await assert.rejects(f.verifier.verify(await f.present(),{revocationList:f.revocation(5,[],NOW-2*DAY),now:NOW+MIN}),/古すぎます/);
  await assert.rejects(f.verifier.verify(await f.present(),{now:NOW+MIN}),/失効リストがない/);
  const fake=generateMedicalKeyPair();
  const fakeList=createRevocationList({issuerId:ISSUER,issuerSecretKey:fake.secretKey,sequence:9,now:NOW});
  await assert.rejects(f.verifier.verify(await f.present(),{revocationList:fakeList,now:NOW+MIN}),/失効リストの署名が一致しません/);
});

test('同意：範囲外の項目・同意のない宛先を拒否し、撤回後は患者側も受け取り側も拒否する',async()=>{
  const f=await fixture();
  await assert.rejects(f.wallet.present(f.request(['age_over_18','hba1c']),{credentialId:f.credentialId,select:['hba1c'],now:NOW+MIN}),/同意していない項目/);
  await assert.rejects(f.wallet.present(f.request(),{credentialId:f.credentialId,select:['hbs_antigen'],now:NOW+MIN}),/要求されていない項目/);
  const insurer=createMedicalVerifier({audience:'insurer-demo',trustedIssuers:f.trustedIssuers,consentRegistry:f.registry});
  await assert.rejects(f.wallet.present(insurer.createRequest({purpose:'加入審査',items:['age_over_18'],now:NOW}),{credentialId:f.credentialId,select:['age_over_18'],now:NOW+MIN}),/有効な同意がありません/);
  // 同意記録の範囲を書き換えると患者署名が合わない。
  const widened=await f.present();widened.consent.payload.items.push('zz_extra');
  await assert.rejects(f.verifier.verify(widened,{revocationList:f.revocation(1),now:NOW+MIN}),/同意記録の患者署名が一致しません/);
  // 撤回前に作った提示を保管しておき、撤回後に送る。
  const kept=await f.present();
  const revocation=f.wallet.revokeConsent(f.consent.payload.consentId,NOW+2*MIN);
  f.registry.revoke(revocation);
  await assert.rejects(f.present(['age_over_18'],NOW+3*MIN),/同意は撤回されています/);
  await assert.rejects(f.verifier.verify(kept,{revocationList:f.revocation(1),now:NOW+3*MIN}),/同意を撤回/);
  // 撤回記録の偽造（内容の書き換え・他人の鍵）は台帳が受け付けない。
  const forged=structuredClone(revocation);forged.payload.consentId='consent-other';
  assert.throws(()=>f.registry.revoke(forged),/患者署名が一致しません/);
  assert.equal(f.registry.size,1);
});

async function emergencyFixture(){
  const f=await fixture();
  const doctors=['dr-aoki-demo','dr-inoue-demo','dr-ueda-demo'].map(id=>({id,...generateMedicalKeyPair()}));
  const approvers=doctors.map(d=>({id:d.id,publicKey:d.publicKey}));
  const {policy,disclosures}=f.wallet.createEmergencyPolicy({credentialId:f.credentialId,approvers,threshold:2,items:['allergy','blood_type'],now:NOW,policyId:'emergency-demo-1'});
  const escrowLog=createAccessLog();
  const escrow=createEmergencyEscrow({trustedIssuers:f.trustedIssuers,log:escrowLog});
  await escrow.deposit({credential:f.issued.credential,policy,disclosures,now:NOW});
  const request=(items=['allergy','blood_type'],requestId)=>createEmergencyRequest({policyId:'emergency-demo-1',requester:'er-hosp-demo',reason:'意識障害で搬送（架空）',items,now:NOW+DAY,requestId});
  const approve=(req,...ds)=>ds.map(d=>approveEmergencyRequest(req,{approverId:d.id,secretKey:d.secretKey}));
  return {...f,doctors,approvers,policy,disclosures,escrowLog,escrow,request,approve};
}

test('緊急時：登録済み承認者 2/3 の署名で限定項目だけを開示する',async()=>{
  const e=await emergencyFixture();
  const req=e.request();
  const opened=await e.escrow.open({request:req,approvals:e.approve(req,e.doctors[0],e.doctors[2]),revocationList:e.revocation(1,[],NOW+DAY),now:NOW+DAY+MIN});
  assert.deepEqual(opened.disclosed,{allergy:'ペニシリン（架空）',blood_type:'A型 Rh+'});
  assert.deepEqual(opened.approvers,['dr-aoki-demo','dr-ueda-demo']);
  // 保管庫には方針外の項目がそもそも預けられていない。
  assert.deepEqual(e.disclosures.map(d=>d.name).sort(),['allergy','blood_type']);
  const entries=e.escrowLog.entries();
  assert.deepEqual(entries.map(x=>x.event),['emergency-deposit','emergency-granted']);
  assert.equal(JSON.stringify(entries).includes('ペニシリン'),false);
  assert.deepEqual(await verifyAccessLog(entries,e.escrowLog.head()),{length:2,head:e.escrowLog.head().hash});
});

test('緊急時：承認不足・重複承認・未登録の承認者・なりすまし・方針外の項目・要求の改変・期限切れ・再利用・失効を拒否する',async()=>{
  const e=await emergencyFixture();
  const rl=e.revocation(1,[],NOW+DAY),at=NOW+DAY+MIN;
  const req=e.request(undefined,'er-1');
  await assert.rejects(e.escrow.open({request:req,approvals:e.approve(req,e.doctors[0]),revocationList:rl,now:at}),/承認が不足しています（1\/2）/);
  const [aoki]=e.approve(req,e.doctors[0]);
  await assert.rejects(e.escrow.open({request:req,approvals:[aoki,aoki],revocationList:rl,now:at}),/重複/);
  const outsider={id:'dr-outsider-demo',...generateMedicalKeyPair()};
  await assert.rejects(e.escrow.open({request:req,approvals:e.approve(req,e.doctors[0],outsider),revocationList:rl,now:at}),/登録されていない承認者/);
  const impostor=approveEmergencyRequest(req,{approverId:'dr-inoue-demo',secretKey:outsider.secretKey});
  await assert.rejects(e.escrow.open({request:req,approvals:[aoki,impostor],revocationList:rl,now:at}),/署名が要求と一致しません/);
  const hba=e.request(['hba1c'],'er-2');
  await assert.rejects(e.escrow.open({request:hba,approvals:e.approve(hba,e.doctors[0],e.doctors[1]),revocationList:rl,now:at}),/許可されていない項目/);
  // 承認後に要求の中身を書き換えると署名が合わない。
  const approvals=e.approve(req,e.doctors[0],e.doctors[1]);
  const changed=structuredClone(req);changed.requester='unknown-clinic';
  await assert.rejects(e.escrow.open({request:changed,approvals,revocationList:rl,now:at}),/署名が要求と一致しません/);
  await assert.rejects(e.escrow.open({request:req,approvals,revocationList:rl,now:NOW+DAY+16*MIN}),/有効期間外/);
  // 拒否された要求は承認をそろえて出し直せるが、成功した要求IDは再利用できない。
  await e.escrow.open({request:req,approvals,revocationList:rl,now:at});
  await assert.rejects(e.escrow.open({request:req,approvals,revocationList:rl,now:at}),/すでに使用されています/);
  // 失効した証明書は緊急時でも開示しない。
  const req3=e.request(['blood_type'],'er-3');
  await assert.rejects(e.escrow.open({request:req3,approvals:e.approve(req3,e.doctors[1],e.doctors[2]),revocationList:e.revocation(2,[e.credentialId],NOW+DAY),now:at}),/失効されています/);
  const events=e.escrowLog.entries().map(x=>x.event);
  assert.equal(events.filter(x=>x==='emergency-granted').length,1);
  assert.equal(events.filter(x=>x==='emergency-denied').length,9);
  await verifyAccessLog(e.escrowLog.entries(),e.escrowLog.head());
});

test('緊急時の方針：患者署名のない方針・方針外の項目の預け入れ・しきい値 1 を拒否する',async()=>{
  const e=await emergencyFixture();
  const escrow=createEmergencyEscrow({trustedIssuers:e.trustedIssuers,log:createAccessLog()});
  const forged=structuredClone(e.policy);forged.payload.items=['allergy','blood_type','hba1c'];forged.payload.policyId='emergency-forged';
  await assert.rejects(escrow.deposit({credential:e.issued.credential,policy:forged,disclosures:e.issued.disclosures.filter(d=>forged.payload.items.includes(d.name)),now:NOW}),/患者の署名がありません/);
  const second=e.wallet.createEmergencyPolicy({credentialId:e.credentialId,approvers:e.approvers,threshold:2,items:['allergy','blood_type'],now:NOW,policyId:'emergency-demo-2'});
  const extra=[...second.disclosures,e.issued.disclosures.find(d=>d.name==='hba1c')];
  await assert.rejects(escrow.deposit({credential:e.issued.credential,policy:second.policy,disclosures:extra,now:NOW}),/限定項目と一致しません/);
  assert.throws(()=>e.wallet.createEmergencyPolicy({credentialId:e.credentialId,approvers:e.approvers,threshold:1,items:['allergy'],now:NOW}),/しきい値/);
});

test('アクセス履歴のハッシュチェーンで改ざん・削除・並べ替え・末尾の切り捨てを検出する',async()=>{
  const e=await emergencyFixture();
  const req=e.request(),rl=e.revocation(1,[],NOW+DAY);
  await assert.rejects(e.escrow.open({request:req,approvals:e.approve(req,e.doctors[0]),revocationList:rl,now:NOW+DAY}));
  await e.escrow.open({request:req,approvals:e.approve(req,e.doctors[0],e.doctors[1]),revocationList:rl,now:NOW+DAY});
  const entries=e.escrowLog.entries(),head=e.escrowLog.head();
  assert.deepEqual(entries.map(x=>x.event),['emergency-deposit','emergency-denied','emergency-granted']);
  assert.equal((await verifyAccessLog(entries,head)).length,3);
  const edited=structuredClone(entries);edited[2].detail.approvers=['dr-aoki-demo'];
  await assert.rejects(verifyAccessLog(edited,head),/3件目が改ざんされています/);
  const deleted=structuredClone(entries);deleted.splice(1,1);
  await assert.rejects(verifyAccessLog(deleted,head),/番号が不正/);
  const renumbered=deleted.map((x,i)=>({...x,seq:i+1}));
  await assert.rejects(verifyAccessLog(renumbered,head),/連鎖が切れています|改ざん/);
  const swapped=structuredClone(entries);[swapped[1],swapped[2]]=[swapped[2],swapped[1]];
  await assert.rejects(verifyAccessLog(swapped,head),/番号が不正/);
  // 末尾の切り捨ては連鎖だけでは分からず、控えておいた最新ハッシュとの照合で検出する。
  const truncated=entries.slice(0,2);
  assert.equal((await verifyAccessLog(truncated)).length,2);
  await assert.rejects(verifyAccessLog(truncated,head),/最新ハッシュと一致しません/);
  // 受け取り側の提示検証（成功・拒否）も別の履歴に連鎖として残る。
  const p=await e.present();
  await e.verifier.verify(p,{revocationList:e.revocation(1),now:NOW+MIN});
  await assert.rejects(e.verifier.verify(p,{revocationList:e.revocation(1),now:NOW+MIN}));
  const vlog=e.log.entries();
  assert.deepEqual(vlog.map(x=>x.event),['presentation-accepted','presentation-rejected']);
  assert.equal((await verifyAccessLog(vlog,e.log.head())).length,2);
});
