// 医療の選択的開示デモ。病院・患者・医師・検査値はすべて架空。外部通信はしない。
// 実行: node scripts/medical-disclosure-demo.mjs
import {
  generateMedicalKeyPair, issueMedicalCredential, createRevocationList, createConsentRegistry,
  createPatientWallet, createMedicalVerifier, createAccessLog, verifyAccessLog,
  createEmergencyEscrow, createEmergencyRequest, approveEmergencyRequest
} from '../src/medical-disclosure.js';

const NOW=Date.parse('2026-12-01T09:00:00.000Z'),MIN=60_000,DAY=24*3600_000;
const LABELS={blood_type:'血液型',allergy:'アレルギー',hba1c:'HbA1c',ldl_cholesterol:'LDLコレステロール',hbs_antigen:'HBs抗原',exam_date:'検査日',age_over_18:'18歳以上',hba1c_in_range:'HbA1c 基準値内',ldl_in_range:'LDL 基準値内'};
const label=n=>LABELS[n]??n;
const show=v=>typeof v==='object'&&v?`${v.value} ${v.unit}`:String(v);
let accepted=0,rejected=0;
const section=title=>console.log(`\n■ ${title}`);
async function mustReject(what,action){
  try{await action();}catch(error){rejected++;console.log(`  ✗ 拒否: ${what}\n      理由: ${error.message}`);return;}
  throw new Error(`拒否されるべき操作が通りました: ${what}`);
}
function report(result){
  accepted++;
  for(const [n,v] of Object.entries(result.predicates))console.log(`    ${label(n)}: ${v.value?'はい':'いいえ'}（発行者が判定: ${v.rule}）`);
  for(const [n,v] of Object.entries(result.disclosed))console.log(`    ${label(n)}: ${show(v)}`);
  if(result.withheld?.length)console.log(`    患者が開示しなかった要求項目: ${result.withheld.map(label).join('、')}（値は受け取り側に届かない）`);
  if(result.undisclosedCommitments!==undefined)console.log(`    未開示のコミット（ダミー含む）: ${result.undisclosedCommitments} 件。ハッシュしか見えない。`);
}

console.log('医療の選択的開示デモ（架空データ・研究用試作）');

section('1. 発行：さくら総合病院（架空）が検査結果に署名');
const hospital=generateMedicalKeyPair(),patientKey=generateMedicalKeyPair();
const ISSUER='hosp-sakura-demo';
const trustedIssuers={[ISSUER]:hospital.publicKey};
const issued=await issueMedicalCredential({
  issuerId:ISSUER,issuerSecretKey:hospital.secretKey,holderPublicKey:patientKey.publicKey,now:NOW,ttlMs:90*DAY,
  claims:{blood_type:'A型 Rh+',allergy:'ペニシリン（架空）',hba1c:{value:5.4,unit:'%'},ldl_cholesterol:{value:162,unit:'mg/dL'},hbs_antigen:'陰性',exam_date:'2026-11-20'},
  predicates:{age_over_18:{value:true,rule:'生年月日から18歳以上'},hba1c_in_range:{value:true,rule:'HbA1c 4.6–6.2%'},ldl_in_range:{value:false,rule:'LDL 140 mg/dL 未満'}}
});
const cp=issued.credential.payload;
console.log(`  証明書 ${cp.credentialId}：項目 ${issued.disclosures.length} 件をソルト付きハッシュでコミット（ダミー込み ${cp.digests.length} 件）`);
console.log(`  有効期限 ${cp.expiresAt}、患者の保持者鍵 ${cp.holder.publicKey.slice(0,16)}… に結び付け`);
const revocations=[];
const revocationList=(sequence,revoked=[],now=NOW)=>{const list=createRevocationList({issuerId:ISSUER,issuerSecretKey:hospital.secretKey,sequence,revoked,now});revocations.push(list);return list;};

section('2. 患者（山田 花子・架空）の手元に保存し、目的別に同意');
const wallet=createPatientWallet({secretKey:patientKey.secretKey});
const {credentialId,items}=await wallet.store(issued.credential,issued.disclosures,trustedIssuers,NOW);
console.log(`  保存済みの項目: ${items.map(label).join('、')}`);
const registry=createConsentRegistry(),verifierLog=createAccessLog();
const gym=createMedicalVerifier({audience:'gym-midori-demo',trustedIssuers,consentRegistry:registry,log:verifierLog});
const PURPOSE='運動プログラム参加判定';
const consent=wallet.grantConsent({audience:'gym-midori-demo',purpose:PURPOSE,items:['age_over_18','hba1c_in_range','blood_type'],now:NOW});
console.log(`  同意 ${consent.payload.consentId}：宛先 みどりスポーツクラブ（架空）、目的「${PURPOSE}」、範囲 ${consent.payload.items.map(label).join('・')}`);

section('3. 提示と検証：要求された 3 項目のうち、患者は 2 項目だけを開示');
const rl1=revocationList(1);
const req1=gym.createRequest({purpose:PURPOSE,items:['age_over_18','hba1c_in_range','blood_type'],now:NOW});
console.log(`  クラブの要求: ${req1.items.map(label).join('、')}（nonce ${req1.nonce.slice(0,12)}…、5 分有効）`);
const p1=await wallet.present(req1,{credentialId,select:['age_over_18','hba1c_in_range'],now:NOW+MIN});
const r1=await gym.verify(p1,{revocationList:rl1,now:NOW+MIN});
console.log('  ✓ 受理: 発行者署名・ハッシュ一致・nonce・宛先・期限・保持者署名・失効リスト・同意を確認');
report(r1);
const leaked=['ペニシリン','A型','"value":5.4','"value":162','陰性'].filter(s=>JSON.stringify(p1).includes(s));
console.log(`  提示データに未開示の検査値が含まれるか: ${leaked.length?'含まれる（異常）':'含まれない'}`);
if(leaked.length)throw new Error('未開示の値が提示に含まれています。');

section('4. 改ざん・すり替え・再利用の拒否');
await mustReject('同じ提示の再送（nonce の再利用）',()=>gym.verify(p1,{revocationList:rl1,now:NOW+MIN}));
const fresh=gym.createRequest({purpose:PURPOSE,items:['age_over_18','hba1c_in_range'],now:NOW});
const moved=structuredClone(p1);moved.binding.nonce=fresh.nonce;
await mustReject('使用済みの提示を別の nonce に付け替え',()=>gym.verify(moved,{revocationList:rl1,now:NOW+MIN}));
async function tampered(what,mutate){
  const r=gym.createRequest({purpose:PURPOSE,items:['age_over_18','hba1c_in_range','blood_type'],now:NOW});
  const p=await wallet.present(r,{credentialId,select:['age_over_18','hba1c_in_range'],now:NOW+MIN});
  mutate(p);await mustReject(what,()=>gym.verify(p,{revocationList:rl1,now:NOW+MIN}));
}
await tampered('開示した「18歳以上: はい」を「いいえ」に書き換え（値の改ざん）',p=>{p.disclosures.find(d=>d.name==='age_over_18').value=false;});
await tampered('開示した述語を「LDL 基準値内」にすり替え（項目のすり替え）',p=>{p.disclosures[0].name='ldl_in_range';});
await tampered('途中で血液型の開示を追加（保持者が選んでいない項目）',p=>{p.disclosures.push(issued.disclosures.find(d=>d.name==='blood_type'));});
await tampered('証明書の有効期限を延長',p=>{p.credential.payload.expiresAt='2099-01-01T00:00:00.000Z';});
const thief=generateMedicalKeyPair();
await mustReject('証明書を盗んだ別人が自分の鍵で保存',()=>createPatientWallet({secretKey:thief.secretKey}).store(issued.credential,issued.disclosures,trustedIssuers,NOW));
const insurer=createMedicalVerifier({audience:'insurer-demo',trustedIssuers,consentRegistry:registry});
const ireq=insurer.createRequest({purpose:PURPOSE,items:['age_over_18'],now:NOW});
const forGym=await wallet.present({...ireq,audience:'gym-midori-demo'},{credentialId,select:['age_over_18'],now:NOW+MIN});
await mustReject('クラブ宛ての提示を保険会社（架空）が受け取る（宛先違い）',()=>insurer.verify(forGym,{revocationList:rl1,now:NOW+MIN}));
const slowReq=gym.createRequest({purpose:PURPOSE,items:['age_over_18'],now:NOW});
const slow=await wallet.present(slowReq,{credentialId,select:['age_over_18'],now:NOW+MIN});
await mustReject('要求から 10 分後に届いた提示（要求の期限切れ）',()=>gym.verify(slow,{revocationList:rl1,now:NOW+10*MIN}));
await mustReject('同意の範囲外（HbA1c の実測値）を要求',()=>wallet.present(gym.createRequest({purpose:PURPOSE,items:['hba1c'],now:NOW}),{credentialId,select:['hba1c'],now:NOW+MIN}));

section('5. 期限切れ・失効');
const late=NOW+91*DAY;
// 証明書の期限だけを確かめるため、同意は 400 日有効のものを別に付与しておく。
const longConsent=wallet.grantConsent({audience:'gym-midori-demo',purpose:PURPOSE,items:['age_over_18'],now:NOW,ttlMs:400*DAY});
const lateReq=gym.createRequest({purpose:PURPOSE,items:['age_over_18'],now:late});
const lateP=await wallet.present(lateReq,{credentialId,select:['age_over_18'],now:late});
await mustReject('発行から 91 日後の提示（証明書の有効期限は 90 日）',()=>gym.verify(lateP,{revocationList:revocationList(2,[],late),now:late}));
const rl3=revocationList(3,[credentialId],NOW+2*MIN);
console.log(`  病院が失効リスト（通番 3）に ${credentialId} を追加して署名`);
const revReq=gym.createRequest({purpose:PURPOSE,items:['age_over_18'],now:NOW+2*MIN});
const revP=await wallet.present(revReq,{credentialId,select:['age_over_18'],now:NOW+2*MIN});
await mustReject('失効した証明書の提示',()=>gym.verify(revP,{revocationList:rl3,now:NOW+2*MIN}));
const oldReq=gym.createRequest({purpose:PURPOSE,items:['age_over_18'],now:NOW+2*MIN});
const oldP=await wallet.present(oldReq,{credentialId,select:['age_over_18'],now:NOW+2*MIN});
await mustReject('失効前の古いリスト（通番 1）を出して失効を隠す',()=>gym.verify(oldP,{revocationList:rl1,now:NOW+2*MIN}));

section('6. 同意の撤回（失効していない別の証明書で確認）');
const issued2=await issueMedicalCredential({issuerId:ISSUER,issuerSecretKey:hospital.secretKey,holderPublicKey:patientKey.publicKey,now:NOW,ttlMs:90*DAY,claims:{blood_type:'A型 Rh+'},predicates:{age_over_18:{value:true,rule:'生年月日から18歳以上'}}});
const {credentialId:cred2}=await wallet.store(issued2.credential,issued2.disclosures,trustedIssuers,NOW);
const keptReq=gym.createRequest({purpose:PURPOSE,items:['age_over_18'],now:NOW+3*MIN});
const kept=await wallet.present(keptReq,{credentialId:cred2,select:['age_over_18'],now:NOW+3*MIN});
// 2. の同意と 5. で付与した長期の同意を両方撤回し、この宛先・目的への同意をすべて取り消す。
for(const c of [consent,longConsent])registry.revoke(wallet.revokeConsent(c.payload.consentId,NOW+4*MIN));
console.log(`  患者が「${PURPOSE}」への同意 ${registry.size} 件を撤回（患者署名付きの撤回記録を台帳へ登録）`);
await mustReject('撤回後に作った提示要求への応答（患者の手元で拒否）',()=>wallet.present(gym.createRequest({purpose:PURPOSE,items:['blood_type'],now:NOW+5*MIN}),{credentialId:cred2,select:['blood_type'],now:NOW+5*MIN}));
await mustReject('撤回前に作られた提示を撤回後に送る（受け取り側で拒否）',()=>gym.verify(kept,{revocationList:revocationList(4,[credentialId],NOW+5*MIN),now:NOW+5*MIN}));
const forgedRevocation=wallet.revokeConsent(consent.payload.consentId,NOW+6*MIN);forgedRevocation.payload.consentId='consent-someone-else';
await mustReject('撤回記録の書き換え（他人の同意を勝手に撤回）',()=>registry.revoke(forgedRevocation));

section('7. 緊急時アクセス：登録済み医師 3 名中 2 名の承認で限定項目だけ開示');
const doctors=[['dr-aoki-demo','青木医師'],['dr-inoue-demo','井上医師'],['dr-ueda-demo','上田医師']].map(([id,name])=>({id,name,...generateMedicalKeyPair()}));
const {policy,disclosures}=wallet.createEmergencyPolicy({credentialId:cred2,approvers:doctors.map(d=>({id:d.id,publicKey:d.publicKey})),threshold:2,items:['blood_type'],now:NOW,policyId:'emergency-hanako-demo'});
const escrowLog=createAccessLog();
const escrow=createEmergencyEscrow({trustedIssuers,log:escrowLog});
await escrow.deposit({credential:issued2.credential,policy,disclosures,now:NOW});
console.log(`  患者が署名した方針: 承認者 ${doctors.map(d=>d.name+'（架空）').join('・')}、しきい値 2、開示できる項目は ${policy.payload.items.map(label).join('のみ')}`);
console.log(`  保管庫に預けた開示データ: ${disclosures.map(d=>label(d.name)).join('、')}（それ以外は預けない）`);
const ER=NOW+DAY,rlER=revocationList(5,[credentialId],ER);
const er=createEmergencyRequest({policyId:policy.payload.policyId,requester:'er-kita-demo',reason:'意識障害で救急搬送（架空）',items:['blood_type'],now:ER,requestId:'er-demo-1'});
const approve=(req,...ds)=>ds.map(d=>approveEmergencyRequest(req,{approverId:d.id,secretKey:d.secretKey}));
await mustReject('承認 1 名だけで開示を要求',()=>escrow.open({request:er,approvals:approve(er,doctors[0]),revocationList:rlER,now:ER+MIN}));
const outsider={id:'dr-outsider-demo',...generateMedicalKeyPair()};
await mustReject('未登録の医師の承認を混ぜる',()=>escrow.open({request:er,approvals:approve(er,doctors[0],outsider),revocationList:rlER,now:ER+MIN}));
const wide=createEmergencyRequest({policyId:policy.payload.policyId,requester:'er-kita-demo',reason:'意識障害で救急搬送（架空）',items:['age_over_18'],now:ER,requestId:'er-demo-2'});
await mustReject('方針にない項目（18歳以上）を緊急開示',()=>escrow.open({request:wide,approvals:approve(wide,doctors[0],doctors[1]),revocationList:rlER,now:ER+MIN}));
const opened=await escrow.open({request:er,approvals:approve(er,doctors[0],doctors[2]),revocationList:rlER,now:ER+MIN});
console.log(`  ✓ 開示: 承認者 ${opened.approvers.join('、')}`);report(opened);
await mustReject('同じ緊急要求の再利用',()=>escrow.open({request:er,approvals:approve(er,doctors[0],doctors[2]),revocationList:rlER,now:ER+2*MIN}));

section('8. アクセス履歴（ハッシュチェーン）');
const entries=escrowLog.entries(),head=escrowLog.head();
for(const e of entries)console.log(`  #${e.seq} ${e.at} ${e.event}${e.detail.approvers?` 承認者=${e.detail.approvers.join(',')}`:''}${e.detail.items?` 項目=${e.detail.items.join(',')}`:''}${e.event==='emergency-denied'?` 拒否理由=${e.detail.error}`:''}  ${e.hash.slice(0,12)}…`);
console.log(`  履歴の検証: ${(await verifyAccessLog(entries,head)).length} 件、連鎖は正常。最新ハッシュ ${head.hash.slice(0,16)}… を患者へ通知したと想定`);
console.log(`  履歴に検査値そのものが含まれるか: ${JSON.stringify(entries).includes('A型')?'含まれる（異常）':'含まれない（項目名のみ）'}`);
const edited=structuredClone(entries);const g=edited.find(e=>e.event==='emergency-granted');g.detail.approvers=['dr-aoki-demo','dr-inoue-demo'];
await mustReject('開示記録の承認者を書き換え',()=>verifyAccessLog(edited,head));
const removed=entries.filter(e=>e.event!=='emergency-granted').map((e,i)=>({...e,seq:i+1}));
await mustReject('開示記録を削除して番号を振り直す',()=>verifyAccessLog(removed,head));
await mustReject('末尾の記録を切り捨てる（控えた最新ハッシュと照合）',()=>verifyAccessLog(entries.slice(0,-1),head));
const vEntries=verifierLog.entries();
await verifyAccessLog(vEntries,verifierLog.head());
console.log(`  受け取り側の検証履歴も ${vEntries.length} 件（受理 ${vEntries.filter(e=>e.event==='presentation-accepted').length}・拒否 ${vEntries.filter(e=>e.event==='presentation-rejected').length}）を連鎖として検証済み`);

console.log(`\n結果: 受理・開示 ${accepted} 件、想定どおりの拒否 ${rejected} 件。`);
console.log('注意: 架空データの研究用試作です。述語（18歳以上・基準値内）は病院の判定を信頼するもので、ゼロ知識証明ではありません。');
console.log('      本人確認、端末の安全、受け取り側の身元確認、失効・撤回情報の配送の鮮度、保管庫の運用は保証しません。');
