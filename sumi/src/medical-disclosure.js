import { ed25519 } from '@noble/curves/ed25519.js';
import { canonical, hash } from './crypto.js';

// 医療の選択的開示（SD-JWT 風）の研究用試作。架空データ専用。
// - 発行者（病院）は各項目をソルト付きハッシュでコミットし、ダイジェスト一覧に Ed25519 で署名する。
// - 「基準値内」などの述語は発行者が判定済みの真偽値として別項目でコミットする（ZK 範囲証明ではない）。
// - 患者は選んだ項目のソルトと値だけを渡し、検証者の nonce・宛先・目的と同意記録に保持者鍵で署名する。
// - 緊急時は、患者が事前に登録した承認者の k-of-n 署名がそろった場合だけ、保管庫が限定項目を開示する。
// 署名は独立した Ed25519 署名の集合であり、しきい値署名ではない。

const encoder=new TextEncoder();
const ZERO='0'.repeat(64);
const NAME=/^[a-z][a-z0-9_]{0,63}$/;
const ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_ITEMS=64;
const MAX_VALUE=2000;
const PREFIX='sumi/medical/';

const fail=message=>{throw new Error(message);};
const ownKeys=(object,keys,optional=[])=>!!object&&typeof object==='object'&&!Array.isArray(object)&&keys.every(k=>Object.hasOwn(object,k))&&Object.keys(object).every(k=>keys.includes(k)||optional.includes(k));
const toHex=bytes=>[...bytes].map(b=>b.toString(16).padStart(2,'0')).join('');
function fromHex(value,length){
  if(typeof value!=='string'||value.length!==length*2||!/^[0-9a-f]*$/.test(value))fail('鍵または署名の形式が不正です。');
  return Uint8Array.from(value.match(/../g)??[],h=>parseInt(h,16));
}
const randomHex=n=>toHex(crypto.getRandomValues(new Uint8Array(n)));
const isHex=(value,n)=>typeof value==='string'&&value.length===n*2&&/^[0-9a-f]+$/.test(value);
function iso(ms){if(!Number.isSafeInteger(ms))fail('時刻が不正です。');return new Date(ms).toISOString();}
function time(value,label='時刻'){
  if(typeof value!=='string')fail(`${label}の形式が不正です。`);
  const ms=Date.parse(value);if(!Number.isFinite(ms)||new Date(ms).toISOString()!==value)fail(`${label}の形式が不正です。`);
  return ms;
}
const nowMs=now=>{const value=now??Date.now();if(!Number.isSafeInteger(value))fail('現在時刻が不正です。');return value;};
function names(list,label='項目'){
  if(!Array.isArray(list)||list.length>MAX_ITEMS||list.some(n=>typeof n!=='string'||!NAME.test(n)))fail(`${label}名の形式が不正です。`);
  const sorted=[...list].sort();if(new Set(sorted).size!==sorted.length)fail(`${label}名が重複しています。`);
  return sorted;
}
const sameList=(a,b)=>Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>v===b[i]);
const subset=(a,b)=>a.every(v=>b.includes(v));
function id(value,label){if(typeof value!=='string'||!ID.test(value))fail(`${label}の形式が不正です。`);return value;}

// 署名対象は用途ごとに異なる接頭辞を付けた正規化 JSON。別用途の署名を流用できないようにする。
const message=(kind,payload)=>encoder.encode(`${PREFIX}${kind}/v1\n${canonical(payload)}`);
function sign(kind,payload,secretKey){
  if(!(secretKey instanceof Uint8Array)||secretKey.length!==32)fail('秘密鍵の形式が不正です。');
  return toHex(ed25519.sign(message(kind,payload),secretKey));
}
function verifySignature(kind,payload,signature,publicKey){
  if(!isHex(signature,64)||!isHex(publicKey,32))return false;
  try{return ed25519.verify(fromHex(signature,64),message(kind,payload),fromHex(publicKey,32),{zip215:false});}catch{return false;}
}
const digestOf=disclosure=>hash(`${PREFIX}disclosure/v1\n${canonical(disclosure)}`);
const credentialHash=credential=>hash(`${PREFIX}credential-envelope/v1\n${canonical(credential)}`);

/** Ed25519 の鍵組を作る。公開鍵は 64 桁の 16 進文字列。 */
export function generateMedicalKeyPair(){
  const {secretKey,publicKey}=ed25519.keygen();
  return {secretKey,publicKey:toHex(publicKey)};
}
export const publicKeyOf=secretKey=>{if(!(secretKey instanceof Uint8Array)||secretKey.length!==32)fail('秘密鍵の形式が不正です。');return toHex(ed25519.getPublicKey(secretKey));};

function checkValue(value){
  let text;try{text=canonical(value);}catch{fail('項目の値に保存できない型が含まれています。');}
  if(text.length>MAX_VALUE)fail('項目の値が大きすぎます。');
}
function checkDisclosure(d){
  if(!ownKeys(d,['salt','kind','name','value'],['rule'])||!isHex(d.salt,16)||!NAME.test(d.name??''))fail('開示データの形式が不正です。');
  if(d.kind==='claim'){if(Object.hasOwn(d,'rule'))fail('開示データの形式が不正です。');checkValue(d.value);}
  else if(d.kind==='predicate'){if(typeof d.value!=='boolean'||typeof d.rule!=='string'||!d.rule||d.rule.length>200)fail('述語の形式が不正です。');}
  else fail('開示データの形式が不正です。');
}
function checkTrust(trustedIssuers){
  if(!trustedIssuers||typeof trustedIssuers!=='object'||Array.isArray(trustedIssuers))fail('信頼する発行者の設定が不正です。');
  for(const [issuer,key] of Object.entries(trustedIssuers))if(!ID.test(issuer)||!isHex(key,32))fail('信頼する発行者の設定が不正です。');
  return trustedIssuers;
}

// ---------------------------------------------------------------- 発行（病院）

/**
 * 検査結果の証明書を発行する。claims は「項目名→値」、predicates は「項目名→{value:真偽値, rule:判定基準}」。
 * 述語は発行者が元の値と基準から判定した結果であり、受け取り側は判定そのものを再計算できない。
 * 戻り値の disclosures（全項目のソルトと値）は患者だけに渡す。
 */
export async function issueMedicalCredential(options){
  const o={...options};
  const issuerId=id(o.issuerId,'発行者ID');
  const issuerPublicKey=publicKeyOf(o.issuerSecretKey);
  if(!isHex(o.holderPublicKey,32))fail('患者の保持者鍵の形式が不正です。');
  const claims=structuredClone(o.claims??{}),predicates=structuredClone(o.predicates??{});
  if(typeof claims!=='object'||Array.isArray(claims)||typeof predicates!=='object'||Array.isArray(predicates))fail('項目の形式が不正です。');
  const allNames=names([...Object.keys(claims),...Object.keys(predicates)]);
  if(!allNames.length)fail('項目がありません。');
  const now=nowMs(o.now),issuedAt=iso(now),expiresAt=typeof o.expiresAt==='string'?o.expiresAt:iso(now+(o.ttlMs??30*24*3600_000));
  if(time(expiresAt,'有効期限')<=now)fail('有効期限が発行時刻より前です。');
  const disclosures=[];
  for(const [name,value] of Object.entries(claims))disclosures.push({salt:randomHex(16),kind:'claim',name,value});
  for(const [name,p] of Object.entries(predicates)){
    if(!ownKeys(p,['value','rule']))fail('述語は {value, rule} で指定してください。');
    disclosures.push({salt:randomHex(16),kind:'predicate',name,value:p.value,rule:p.rule});
  }
  disclosures.forEach(checkDisclosure);
  const digests=await Promise.all(disclosures.map(digestOf));
  // 項目数をそのまま見せないため、8 の倍数までダミーのダイジェストを足す。順序は並べ替えて項目名と対応させない。
  const padded=Math.max(8,Math.ceil(digests.length/8)*8);
  while(digests.length<padded)digests.push(randomHex(32));
  digests.sort();
  const payload={format:'sumi-medical-credential',version:1,type:'lab-result',credentialId:o.credentialId?id(o.credentialId,'証明書ID'):`cred-${randomHex(16)}`,issuer:{id:issuerId,publicKey:issuerPublicKey},holder:{publicKey:o.holderPublicKey},issuedAt,expiresAt,digestAlgorithm:'sha-256',digests};
  return {credential:{payload,signature:sign('credential',payload,o.issuerSecretKey)},disclosures};
}

function checkCredentialShape(credential){
  const p=credential?.payload;
  if(!ownKeys(credential,['payload','signature'])||!ownKeys(p,['format','version','type','credentialId','issuer','holder','issuedAt','expiresAt','digestAlgorithm','digests'])||p.format!=='sumi-medical-credential'||p.version!==1||p.type!=='lab-result'||p.digestAlgorithm!=='sha-256'||!ownKeys(p.issuer,['id','publicKey'])||!ownKeys(p.holder,['publicKey'])||!Array.isArray(p.digests)||p.digests.length<1||p.digests.length>MAX_ITEMS*2||p.digests.some(d=>!isHex(d,32))||new Set(p.digests).size!==p.digests.length)fail('証明書の形式が不正です。');
  id(p.credentialId,'証明書ID');id(p.issuer.id,'発行者ID');
}
/** 発行者署名・信頼設定・有効期限を検査する。失効は別途 verifyRevocationList で確認する。 */
export function verifyCredentialSignature(credential,trustedIssuers,now){
  checkCredentialShape(credential);checkTrust(trustedIssuers);
  const p=credential.payload,trusted=Object.hasOwn(trustedIssuers,p.issuer.id)?trustedIssuers[p.issuer.id]:undefined;
  if(!trusted||trusted!==p.issuer.publicKey)fail('信頼していない発行者の証明書です。');
  if(!verifySignature('credential',p,credential.signature,trusted))fail('発行者の署名が一致しません（証明書が改ざんされています）。');
  const t=nowMs(now);
  if(time(p.issuedAt,'発行時刻')>t)fail('証明書の発行時刻が未来です。');
  if(time(p.expiresAt,'有効期限')<=t)fail('証明書の有効期限が切れています。');
  return p;
}

// ---------------------------------------------------------------- 失効リスト（発行者署名付き）

export function createRevocationList({issuerId,issuerSecretKey,sequence,revoked=[],now,ttlMs=24*3600_000}){
  if(!Number.isSafeInteger(sequence)||sequence<1)fail('失効リストの通番が不正です。');
  if(!Array.isArray(revoked)||revoked.length>10000)fail('失効リストの形式が不正です。');
  const ids=[...new Set(revoked.map(r=>id(r,'証明書ID')))].sort(),t=nowMs(now);
  const payload={format:'sumi-medical-revocation-list',version:1,issuerId:id(issuerId,'発行者ID'),sequence,issuedAt:iso(t),nextUpdate:iso(t+ttlMs),revoked:ids};
  return {payload,signature:sign('revocation-list',payload,issuerSecretKey)};
}
/** 失効リストの署名と鮮度を検査し、失効済み証明書IDの集合を返す。 */
export function verifyRevocationList(list,issuerId,trustedIssuers,now){
  const p=list?.payload;
  if(!ownKeys(list,['payload','signature'])||!ownKeys(p,['format','version','issuerId','sequence','issuedAt','nextUpdate','revoked'])||p.format!=='sumi-medical-revocation-list'||p.version!==1||!Number.isSafeInteger(p.sequence)||p.sequence<1||!Array.isArray(p.revoked))fail('失効リストがないか、形式が不正です。');
  checkTrust(trustedIssuers);
  if(p.issuerId!==issuerId)fail('失効リストの発行者が証明書の発行者と異なります。');
  const key=Object.hasOwn(trustedIssuers,issuerId)?trustedIssuers[issuerId]:undefined;
  if(!key||!verifySignature('revocation-list',p,list.signature,key))fail('失効リストの署名が一致しません。');
  const t=nowMs(now);
  if(time(p.issuedAt,'失効リストの発行時刻')>t)fail('失効リストの発行時刻が未来です。');
  if(time(p.nextUpdate,'失効リストの更新期限')<=t)fail('失効リストが古すぎます（更新期限切れ）。');
  return {sequence:p.sequence,revoked:new Set(p.revoked)};
}

// ---------------------------------------------------------------- 同意記録（患者署名）

function checkConsent(consent){
  const p=consent?.payload;
  if(!ownKeys(consent,['payload','signature'])||!ownKeys(p,['format','version','consentId','holderPublicKey','audience','purpose','items','issuedAt','expiresAt'])||p.format!=='sumi-medical-consent'||p.version!==1||!isHex(p.holderPublicKey,32))fail('同意記録の形式が不正です。');
  id(p.consentId,'同意ID');id(p.audience,'宛先');
  if(typeof p.purpose!=='string'||!p.purpose||p.purpose.length>200)fail('目的の形式が不正です。');
  if(!sameList(p.items,names(p.items)))fail('同意記録の項目が正規化されていません。');
  return p;
}
function verifyConsent(consent,holderPublicKey,now){
  const p=checkConsent(consent);
  if(p.holderPublicKey!==holderPublicKey||!verifySignature('consent',p,consent.signature,holderPublicKey))fail('同意記録の患者署名が一致しません。');
  const t=nowMs(now);
  if(time(p.issuedAt,'同意時刻')>t||time(p.expiresAt,'同意の期限')<=t)fail('同意の有効期間外です。');
  return p;
}
function checkConsentRevocation(revocation){
  const p=revocation?.payload;
  if(!ownKeys(revocation,['payload','signature'])||!ownKeys(p,['format','version','consentId','holderPublicKey','revokedAt'])||p.format!=='sumi-medical-consent-revocation'||p.version!==1||!isHex(p.holderPublicKey,32))fail('同意撤回の形式が不正です。');
  id(p.consentId,'同意ID');time(p.revokedAt,'撤回時刻');
  if(!verifySignature('consent-revocation',p,revocation.signature,p.holderPublicKey))fail('同意撤回の患者署名が一致しません。');
  return p;
}
/**
 * 患者署名付きの同意撤回を集める台帳。撤回は本人の保持者鍵で署名されたものだけ受け付ける。
 * 検証者はこの台帳を参照するが、最新状態が届いているか（鮮度）はこの試作では保証しない。
 */
export function createConsentRegistry(){
  const revoked=new Map();
  return Object.freeze({
    revoke(revocation){const p=checkConsentRevocation(structuredClone(revocation));revoked.set(`${p.holderPublicKey}:${p.consentId}`,p.revokedAt);return p;},
    isRevoked(consentId,holderPublicKey){return revoked.has(`${holderPublicKey}:${consentId}`);},
    get size(){return revoked.size;}
  });
}

// ---------------------------------------------------------------- 提示の要求（検証者）と提示（患者）

function checkRequest(request){
  if(!ownKeys(request,['format','version','audience','purpose','items','nonce','issuedAt','expiresAt'])||request.format!=='sumi-medical-presentation-request'||request.version!==1||!isHex(request.nonce,32))fail('提示要求の形式が不正です。');
  id(request.audience,'宛先');
  if(typeof request.purpose!=='string'||!request.purpose||request.purpose.length>200)fail('目的の形式が不正です。');
  if(!sameList(request.items,names(request.items)))fail('提示要求の項目が正規化されていません。');
  time(request.issuedAt,'要求時刻');time(request.expiresAt,'要求の期限');
  return request;
}

/**
 * 患者の手元（ウォレット）。保持者鍵の秘密鍵は外へ出さない。
 * 提示は、有効な同意があり、患者が選んだ項目が「要求」と「同意」の両方に含まれる場合だけ作る。
 */
export function createPatientWallet({secretKey}){
  const key=Uint8Array.from(secretKey??[]);const publicKey=publicKeyOf(key);
  const credentials=new Map(),consents=new Map(),revokedConsents=new Set();
  async function loadCredential(credentialId){
    const entry=credentials.get(credentialId);if(!entry)fail('その証明書は手元にありません。');return entry;
  }
  return Object.freeze({
    publicKey,
    /** 発行された証明書と全項目の開示データを保存する。コミットとの一致と保持者鍵を確認する。 */
    async store(credential,disclosures,trustedIssuers,now){
      const c=structuredClone(credential),ds=structuredClone(disclosures);
      const p=verifyCredentialSignature(c,trustedIssuers,now);
      if(p.holder.publicKey!==publicKey)fail('この証明書は別の保持者鍵に結び付いています。');
      if(!Array.isArray(ds))fail('開示データの形式が不正です。');ds.forEach(checkDisclosure);names(ds.map(d=>d.name));
      const digests=await Promise.all(ds.map(digestOf));
      if(digests.some(d=>!p.digests.includes(d)))fail('開示データが証明書のコミットと一致しません。');
      credentials.set(p.credentialId,{credential:c,disclosures:new Map(ds.map((d,i)=>[d.name,{disclosure:d,digest:digests[i]}]))});
      return {credentialId:p.credentialId,items:ds.map(d=>d.name).sort()};
    },
    items(credentialId){const e=credentials.get(credentialId);return e?[...e.disclosures.keys()].sort():[];},
    /** 目的別の同意を患者の保持者鍵で署名する。 */
    grantConsent({audience,purpose,items,now,ttlMs=30*24*3600_000,consentId}){
      const t=nowMs(now);
      const payload={format:'sumi-medical-consent',version:1,consentId:consentId?id(consentId,'同意ID'):`consent-${randomHex(12)}`,holderPublicKey:publicKey,audience:id(audience,'宛先'),purpose,items:names(items),issuedAt:iso(t),expiresAt:iso(t+ttlMs)};
      const consent={payload,signature:sign('consent',payload,key)};checkConsent(consent);
      consents.set(payload.consentId,consent);return structuredClone(consent);
    },
    /** 同意を撤回し、患者署名付きの撤回記録を返す。以後この同意では提示しない。 */
    revokeConsent(consentId,now){
      if(!consents.has(consentId))fail('その同意は記録されていません。');
      revokedConsents.add(consentId);
      const payload={format:'sumi-medical-consent-revocation',version:1,consentId,holderPublicKey:publicKey,revokedAt:iso(nowMs(now))};
      return {payload,signature:sign('consent-revocation',payload,key)};
    },
    /** 検証者の要求に対し、患者が select で選んだ項目だけを開示する。 */
    async present(request,{credentialId,select,now}){
      const r=checkRequest(structuredClone(request)),t=nowMs(now);
      if(time(r.expiresAt,'要求の期限')<=t)fail('提示要求の期限が切れています。');
      const {credential,disclosures}=await loadCredential(credentialId);
      const candidates=[...consents.values()].filter(c=>c.payload.audience===r.audience&&c.payload.purpose===r.purpose);
      if(candidates.length&&candidates.every(c=>revokedConsents.has(c.payload.consentId)))fail('この宛先・目的への同意は撤回されています。提示しません。');
      const consent=candidates.find(c=>!revokedConsents.has(c.payload.consentId)&&time(c.payload.expiresAt)>t&&time(c.payload.issuedAt)<=t);
      if(!consent)fail('この宛先・目的への有効な同意がありません。提示しません。');
      const chosen=names(select??[],'選択した項目');
      if(!subset(chosen,r.items))fail('要求されていない項目は開示しません。');
      if(!subset(chosen,consent.payload.items))fail('同意していない項目は開示しません。');
      if(chosen.some(n=>!disclosures.has(n)))fail('証明書にない項目は開示できません。');
      const selected=chosen.map(n=>disclosures.get(n));
      const binding={audience:r.audience,purpose:r.purpose,nonce:r.nonce,consentId:consent.payload.consentId,credentialHash:await credentialHash(credential),disclosureDigests:selected.map(s=>s.digest).sort(),createdAt:iso(t)};
      return {format:'sumi-medical-presentation',version:1,credential:structuredClone(credential),disclosures:selected.map(s=>structuredClone(s.disclosure)),consent:structuredClone(consent),binding,holderSignature:sign('presentation',binding,key)};
    },
    /** 緊急時開示の方針（承認者・しきい値・限定項目）に患者が署名する。 */
    createEmergencyPolicy({credentialId,approvers,threshold,items,now,ttlMs=365*24*3600_000,policyId}){
      const e=credentials.get(credentialId);if(!e)fail('その証明書は手元にありません。');
      if(!Array.isArray(approvers)||approvers.length<1||approvers.length>10)fail('承認者の指定が不正です。');
      const list=approvers.map(a=>{if(!ownKeys(a,['id','publicKey'])||!isHex(a.publicKey,32))fail('承認者の指定が不正です。');return {id:id(a.id,'承認者ID'),publicKey:a.publicKey};}).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
      if(new Set(list.map(a=>a.id)).size!==list.length||new Set(list.map(a=>a.publicKey)).size!==list.length)fail('承認者または承認者の鍵が重複しています。');
      if(!Number.isSafeInteger(threshold)||threshold<2||threshold>list.length)fail('しきい値は 2 以上、承認者数以下にしてください。');
      const allowed=names(items,'緊急開示の項目');if(!allowed.length||allowed.some(n=>!e.disclosures.has(n)))fail('緊急開示の項目が証明書にありません。');
      const t=nowMs(now);
      const payload={format:'sumi-medical-emergency-policy',version:1,policyId:policyId?id(policyId,'方針ID'):`emergency-${randomHex(12)}`,credentialId,holderPublicKey:publicKey,approvers:list,threshold,items:allowed,issuedAt:iso(t),expiresAt:iso(t+ttlMs)};
      return {policy:{payload,signature:sign('emergency-policy',payload,key)},disclosures:allowed.map(n=>structuredClone(e.disclosures.get(n).disclosure))};
    }
  });
}

/** 開示データの検査：形式、重複、証明書のコミットとの一致。名前→開示データを返す。 */
async function checkDisclosures(disclosures,credentialPayload){
  if(!Array.isArray(disclosures)||disclosures.length>MAX_ITEMS)fail('開示データの形式が不正です。');
  disclosures.forEach(checkDisclosure);
  const digests=await Promise.all(disclosures.map(digestOf));
  if(new Set(digests).size!==digests.length)fail('同じ開示データが重複しています。');
  if(new Set(disclosures.map(d=>d.name)).size!==disclosures.length)fail('同じ項目名が重複しています。');
  digests.forEach(d=>{if(!credentialPayload.digests.includes(d))fail('開示値のハッシュが証明書のコミットと一致しません（値の改ざんまたは項目のすり替え）。');});
  return {digests,byName:new Map(disclosures.map(d=>[d.name,d]))};
}
function summarize(disclosures){
  const disclosed={},predicates={};
  for(const d of disclosures){if(d.kind==='claim')disclosed[d.name]=structuredClone(d.value);else predicates[d.name]={value:d.value,rule:d.rule,judgedBy:'issuer'};}
  return {disclosed,predicates};
}

// ---------------------------------------------------------------- 検証（受け取り側）

/**
 * 受け取り側。要求ごとに一回限りの nonce を発行し、提示の検証時に消費する（成否にかかわらず再利用不可）。
 * 失効リストは必須で、同じ発行者について通番が戻ったリストは拒否する（ロールバック対策）。
 */
export function createMedicalVerifier({audience,trustedIssuers,consentRegistry,log}){
  id(audience,'宛先');const trust=Object.freeze(structuredClone(checkTrust(trustedIssuers)));
  if(!consentRegistry||typeof consentRegistry.isRevoked!=='function')fail('同意撤回の台帳を指定してください。');
  const pending=new Map(),lastSequence=new Map();
  const record=async(event,detail,now)=>{if(log)await log.append({event,detail,now});};
  return Object.freeze({
    audience,
    createRequest({purpose,items,now,ttlMs=5*60_000}){
      const t=nowMs(now);
      const request={format:'sumi-medical-presentation-request',version:1,audience,purpose,items:names(items),nonce:randomHex(32),issuedAt:iso(t),expiresAt:iso(t+ttlMs)};
      checkRequest(request);pending.set(request.nonce,request);return structuredClone(request);
    },
    async verify(presentation,{revocationList,now}={}){
      const t=nowMs(now);
      try{
        const result=await verifyPresentation(structuredClone(presentation),structuredClone(revocationList),t);
        await record('presentation-accepted',{audience,purpose:result.purpose,credentialId:result.credentialId,items:Object.keys(result.disclosed).concat(Object.keys(result.predicates)).sort()},t);
        return result;
      }catch(error){await record('presentation-rejected',{audience,error:error.message},t);throw error;}
    },
    pendingRequests(){return pending.size;}
  });
  async function verifyPresentation(pr,revocationList,t){
    if(!ownKeys(pr,['format','version','credential','disclosures','consent','binding','holderSignature'])||pr.format!=='sumi-medical-presentation'||pr.version!==1||!ownKeys(pr.binding,['audience','purpose','nonce','consentId','credentialHash','disclosureDigests','createdAt']))fail('提示データの形式が不正です。');
    const b=pr.binding;
    // nonce は同期的に取り出して消費する。並行した二重検証でも一回しか通らない。
    const request=typeof b.nonce==='string'?pending.get(b.nonce):undefined;
    if(!request)fail('nonce が不明か、すでに使用済みです（再送・使い回しの拒否）。');
    pending.delete(b.nonce);
    if(time(request.expiresAt)<=t)fail('提示要求の期限が切れています。');
    if(b.audience!==audience)fail('宛先が一致しません（別の受け取り側向けの提示です）。');
    if(b.purpose!==request.purpose)fail('目的が要求と一致しません。');
    const createdAt=time(b.createdAt,'提示時刻');if(createdAt<time(request.issuedAt)||createdAt>t)fail('提示時刻が要求の有効期間外です。');
    const cp=verifyCredentialSignature(pr.credential,trust,t);
    const status=verifyRevocationList(revocationList,cp.issuer.id,trust,t);
    if((lastSequence.get(cp.issuer.id)??0)>status.sequence)fail('以前より古い失効リストです（巻き戻しの拒否）。');
    lastSequence.set(cp.issuer.id,status.sequence);
    if(status.revoked.has(cp.credentialId))fail('この証明書は発行者により失効されています。');
    if(b.credentialHash!==await credentialHash(pr.credential))fail('提示が別の証明書に結び付いています。');
    if(!verifySignature('presentation',b,pr.holderSignature,cp.holder.publicKey))fail('保持者の署名が一致しません（本人の提示ではないか、提示が改変されています）。');
    const {digests,byName}=await checkDisclosures(pr.disclosures,cp);
    if(!sameList([...digests].sort(),b.disclosureDigests))fail('開示データが保持者の署名した内容と一致しません（項目の追加・削除・すり替え）。');
    const disclosedNames=[...byName.keys()].sort();
    if(!subset(disclosedNames,request.items))fail('要求していない項目が含まれています。');
    const consent=verifyConsent(pr.consent,cp.holder.publicKey,t);
    if(consent.consentId!==b.consentId||consent.audience!==audience||consent.purpose!==request.purpose)fail('同意記録が宛先・目的と一致しません。');
    if(!subset(disclosedNames,consent.items))fail('同意の範囲外の項目が含まれています。');
    if(consentRegistry.isRevoked(consent.consentId,cp.holder.publicKey))fail('患者が同意を撤回しています。提示を受け付けません。');
    return {credentialId:cp.credentialId,issuerId:cp.issuer.id,purpose:request.purpose,consentId:consent.consentId,...summarize(pr.disclosures),withheld:request.items.filter(n=>!byName.has(n)),undisclosedCommitments:cp.digests.length-digests.length};
  }
}

// ---------------------------------------------------------------- アクセス履歴（ハッシュチェーン）

const entryHash=entry=>hash(`${PREFIX}access-log/v1\n${canonical(entry)}`);
/**
 * 追記専用のアクセス履歴。各記録は直前の記録のハッシュを含むので、途中の改ざん・削除・並べ替えを検出できる。
 * 末尾の切り捨ては、別の場所に控えた最新ハッシュ（head）と照合した場合だけ検出できる。値そのものは記録しない。
 */
export function createAccessLog(){
  const entries=[];let queue=Promise.resolve();
  return Object.freeze({
    append({event,detail={},now}){
      const job=queue.then(async()=>{
        if(typeof event!=='string'||!/^[a-z-]{1,64}$/.test(event))fail('履歴の種類が不正です。');
        const body={seq:entries.length+1,at:iso(nowMs(now)),event,detail:structuredClone(detail),prevHash:entries.length?entries[entries.length-1].hash:ZERO};
        checkValue(body.detail);
        const entry={...body,hash:await entryHash(body)};entries.push(Object.freeze(entry));return structuredClone(entry);
      });
      queue=job.catch(()=>{});return job;
    },
    entries(){return structuredClone(entries);},
    head(){return {length:entries.length,hash:entries.length?entries[entries.length-1].hash:ZERO};}
  });
}
export async function verifyAccessLog(entries,expectedHead){
  if(!Array.isArray(entries))fail('アクセス履歴の形式が不正です。');
  let prev=ZERO;
  for(const [i,e] of entries.entries()){
    if(!ownKeys(e,['seq','at','event','detail','prevHash','hash'])||e.seq!==i+1)fail(`アクセス履歴の${i+1}件目の番号が不正です（削除・並べ替えの可能性）。`);
    if(e.prevHash!==prev)fail(`アクセス履歴の${i+1}件目で連鎖が切れています（改ざん・削除の可能性）。`);
    const {hash:h,...body}=e;
    if(h!==await entryHash(body))fail(`アクセス履歴の${i+1}件目が改ざんされています。`);
    prev=h;
  }
  if(expectedHead&&(expectedHead.length!==entries.length||expectedHead.hash!==prev))fail('控えておいた最新ハッシュと一致しません（末尾の削除・差し替えの可能性）。');
  return {length:entries.length,head:prev};
}

// ---------------------------------------------------------------- 緊急時アクセス（k-of-n 承認）

function checkPolicy(policy){
  const p=policy?.payload;
  if(!ownKeys(policy,['payload','signature'])||!ownKeys(p,['format','version','policyId','credentialId','holderPublicKey','approvers','threshold','items','issuedAt','expiresAt'])||p.format!=='sumi-medical-emergency-policy'||p.version!==1||!Array.isArray(p.approvers)||p.approvers.length<1||p.approvers.length>10||!Number.isSafeInteger(p.threshold)||p.threshold<2||p.threshold>p.approvers.length)fail('緊急開示の方針の形式が不正です。');
  id(p.policyId,'方針ID');id(p.credentialId,'証明書ID');
  for(const a of p.approvers)if(!ownKeys(a,['id','publicKey'])||!ID.test(a.id)||!isHex(a.publicKey,32))fail('承認者の形式が不正です。');
  if(new Set(p.approvers.map(a=>a.id)).size!==p.approvers.length||new Set(p.approvers.map(a=>a.publicKey)).size!==p.approvers.length)fail('承認者が重複しています。');
  if(!sameList(p.items,names(p.items))||!p.items.length)fail('緊急開示の項目が不正です。');
  return p;
}
function checkEmergencyRequest(request){
  if(!ownKeys(request,['format','version','requestId','policyId','requester','reason','items','createdAt','expiresAt'])||request.format!=='sumi-medical-emergency-request'||request.version!==1)fail('緊急開示の要求の形式が不正です。');
  id(request.requestId,'要求ID');id(request.policyId,'方針ID');id(request.requester,'要求者ID');
  if(typeof request.reason!=='string'||!request.reason||request.reason.length>300)fail('緊急開示の理由が不正です。');
  if(!sameList(request.items,names(request.items)))fail('緊急開示の要求項目が正規化されていません。');
  time(request.createdAt,'要求時刻');time(request.expiresAt,'要求の期限');
  return request;
}
export function createEmergencyRequest({policyId,requester,reason,items,now,ttlMs=15*60_000,requestId}){
  const t=nowMs(now);
  return checkEmergencyRequest({format:'sumi-medical-emergency-request',version:1,requestId:requestId?id(requestId,'要求ID'):`er-${randomHex(12)}`,policyId,requester,reason,items:names(items),createdAt:iso(t),expiresAt:iso(t+ttlMs)});
}
/** 承認者（架空の医師）が緊急開示の要求そのものに署名する。要求を変えると署名は無効になる。 */
export function approveEmergencyRequest(request,{approverId,secretKey}){
  const r=checkEmergencyRequest(structuredClone(request));
  return {approverId:id(approverId,'承認者ID'),signature:sign('emergency-approval',r,secretKey)};
}

/**
 * 緊急時の保管庫。患者が署名した方針で許した限定項目の開示データだけを預かり、
 * 登録済み承認者の署名が threshold 件以上そろった要求にだけ返す。試行はすべて履歴に残す。
 * 保管庫自身は預かった限定項目を読める（暗号的な分散保管ではない）。
 */
export function createEmergencyEscrow({trustedIssuers,log}){
  const trust=Object.freeze(structuredClone(checkTrust(trustedIssuers)));
  if(!log||typeof log.append!=='function')fail('アクセス履歴を指定してください。');
  const vault=new Map(),usedRequests=new Set(),lastSequence=new Map();
  return Object.freeze({
    async deposit({credential,policy,disclosures,now}){
      const t=nowMs(now),c=structuredClone(credential),pol=structuredClone(policy),ds=structuredClone(disclosures);
      const cp=verifyCredentialSignature(c,trust,t),p=checkPolicy(pol);
      if(p.credentialId!==cp.credentialId||p.holderPublicKey!==cp.holder.publicKey)fail('方針が証明書の保持者と結び付いていません。');
      if(!verifySignature('emergency-policy',p,pol.signature,cp.holder.publicKey))fail('緊急開示の方針に患者の署名がありません。');
      if(time(p.expiresAt,'方針の期限')<=t)fail('緊急開示の方針は期限切れです。');
      if(vault.has(p.policyId))fail('同じ方針IDがすでに登録されています。');
      const {byName}=await checkDisclosures(ds,cp);
      if(!sameList([...byName.keys()].sort(),p.items))fail('預ける項目が方針の限定項目と一致しません。');
      vault.set(p.policyId,{credential:c,policy:p,byName});
      await log.append({event:'emergency-deposit',detail:{policyId:p.policyId,credentialId:cp.credentialId,items:p.items,threshold:p.threshold,approvers:p.approvers.map(a=>a.id)},now:t});
      return {policyId:p.policyId,items:p.items};
    },
    async open({request,approvals,revocationList,now}){
      const t=nowMs(now);const r=structuredClone(request),list=structuredClone(approvals),rl=structuredClone(revocationList);
      const base={requestId:typeof r?.requestId==='string'?r.requestId:'(不明)',requester:typeof r?.requester==='string'?r.requester:'(不明)'};
      let claimed=false;
      try{
        checkEmergencyRequest(r);
        // 要求IDは同期的に確保し、並行した二重の開示を防ぐ。開示に成功した要求IDは二度と使えない。
        if(usedRequests.has(r.requestId))fail('この緊急開示の要求はすでに使用されています。');
        usedRequests.add(r.requestId);claimed=true;
        const entry=vault.get(r.policyId);if(!entry)fail('緊急開示の方針が登録されていません。');
        const {policy,credential,byName}=entry;
        if(time(r.createdAt)>t||time(r.expiresAt)<=t)fail('緊急開示の要求は有効期間外です。');
        if(time(policy.expiresAt)<=t)fail('緊急開示の方針は期限切れです。');
        if(!r.items.length||!subset(r.items,policy.items))fail('方針で許可されていない項目は緊急開示できません。');
        if(!Array.isArray(list)||list.length>policy.approvers.length)fail('承認の形式が不正です。');
        const keys=new Map(policy.approvers.map(a=>[a.id,a.publicKey])),seen=new Set();
        for(const a of list){
          if(!ownKeys(a,['approverId','signature'])||typeof a.approverId!=='string')fail('承認の形式が不正です。');
          if(seen.has(a.approverId))fail('同じ承認者の承認が重複しています。');seen.add(a.approverId);
          if(!keys.has(a.approverId))fail(`登録されていない承認者です: ${a.approverId}`);
          if(!verifySignature('emergency-approval',r,a.signature,keys.get(a.approverId)))fail(`承認者 ${a.approverId} の署名が要求と一致しません。`);
        }
        if(seen.size<policy.threshold)fail(`承認が不足しています（${seen.size}/${policy.threshold}）。`);
        const cp=verifyCredentialSignature(credential,trust,t);
        const status=verifyRevocationList(rl,cp.issuer.id,trust,t);
        if((lastSequence.get(cp.issuer.id)??0)>status.sequence)fail('以前より古い失効リストです（巻き戻しの拒否）。');
        lastSequence.set(cp.issuer.id,status.sequence);
        if(status.revoked.has(cp.credentialId))fail('この証明書は発行者により失効されています。');
        const approvers=[...seen].sort();
        await log.append({event:'emergency-granted',detail:{...base,policyId:policy.policyId,credentialId:cp.credentialId,reason:r.reason,items:r.items,approvers},now:t});
        return {credentialId:cp.credentialId,issuerId:cp.issuer.id,requestId:r.requestId,approvers,...summarize(r.items.map(n=>byName.get(n)))};
      }catch(error){
        // 拒否された要求は承認を追加して出し直せる（承認署名は要求全体に対するもの）。
        if(claimed)usedRequests.delete(r.requestId);
        await log.append({event:'emergency-denied',detail:{...base,error:error.message},now:t});
        throw error;
      }
    }
  });
}
