import { ed25519, x25519, ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js';
import { canonical, hash } from './crypto.js';
import { proveCommittedBitWithBlinding, verifyCommittedBit } from './secure/bit-proof.js';
import { randomBelow, mod, utf8 } from './secure/numeric.js';

// 共同購入・共同配送の秘密計算（研究用の試作）。
// 各社の数量を ristretto255 の群位数 q（約2^252の素数）を法とする加法的秘密分散で
// 3つの集計担当へ配る。各担当は自分の持ち分の合計だけを公開し、合算で総数だけを復元する。
// 各値には Pedersen コミットメントとビット分解による範囲証明（bit-proof.js の OR 証明）を付け、
// 0以上・上限以下であることを、値を明かさずに担当と結果の受取側が検証する。
// 前提：集計担当どうしが結託しない（3担当すべてが結託すると個別値が分かる）。
const Point=ristretto255.Point,G=Point.BASE;
export const FIELD_ORDER=Point.Fn.ORDER;
// bit-proof.js と同じ生成元 H を使い、範囲証明のビットと同じコミットメントにする。
const H=ristretto255_hasher.hashToCurve(utf8('Sumi/bit-proof/Pedersen-H/v1'));
export const SERVER_IDS=Object.freeze(['S1','S2','S3']);
export const MIN_PARTICIPANTS=3;
const MAX_COMPANIES=50,MAX_FIELDS=12,MAX_LIMIT=1_000_000,MAX_BOX=65536;
const KINDS=Object.freeze({purchase:'共同購入',delivery:'共同配送'});

const fail=message=>{throw new Error(message);};
const exact=(object,keys)=>!!object&&typeof object==='object'&&!Array.isArray(object)&&Object.keys(object).length===keys.length&&keys.every(k=>Object.hasOwn(object,k));
const roundIdOK=s=>typeof s==='string'&&/^[a-zA-Z0-9_-]{8,80}$/.test(s);
const companyIdOK=s=>typeof s==='string'&&/^[a-z0-9][a-z0-9-]{1,31}$/.test(s);
const fieldKeyOK=s=>typeof s==='string'&&/^[a-z0-9][a-z0-9-]{0,31}$/.test(s);
const labelOK=s=>typeof s==='string'&&s.trim().length>0&&s.length<=60;
const toHex=bytes=>[...bytes].map(b=>b.toString(16).padStart(2,'0')).join('');
function fromHex(s,length){
  if(typeof s!=='string'||s.length!==length*2||!/^[0-9a-f]*$/.test(s))fail('16進数の形式が不正です。');
  return Uint8Array.from(s.match(/../g)??[],h=>parseInt(h,16));
}
const encScalar=n=>n.toString(16).padStart(64,'0');
function decScalar(s){if(typeof s!=='string'||!/^[0-9a-f]{64}$/.test(s))fail('不正な持ち分です。');const n=BigInt('0x'+s);if(n>=FIELD_ORDER)fail('不正な持ち分です。');return n;}
function decPoint(s){if(typeof s!=='string'||!/^[0-9a-f]{64}$/.test(s))fail('不正なコミットメントです。');try{return Point.fromHex(s);}catch{fail('不正なコミットメントです。');}}
const mul=(p,s)=>s===0n?Point.ZERO:p.multiply(s);
const commit=(v,r)=>mul(G,v).add(mul(H,r));
const bitLength=max=>max.toString(2).length;
const context=(digest,company,key,side,j)=>`sumi-joint/${digest}/${company}/${key}/${side}/${j}`;
const serverIndex=server=>{const i=SERVER_IDS.indexOf(server);if(i<0)fail('集計担当の指定が不正です。');return i;};
function deepFreeze(value){if(value&&typeof value==='object'){for(const v of Object.values(value))deepFreeze(v);Object.freeze(value);}return value;}

// ---- 鍵 ----
export function createCompanyKeys(){const {secretKey,publicKey}=ed25519.keygen();return {secretKey,publicKey:toHex(publicKey)};}
export function createServerKeys(server){
  serverIndex(server);
  const sign=ed25519.keygen(),box=x25519.keygen();
  return {server,signSecretKey:sign.secretKey,signPublicKey:toHex(sign.publicKey),encryptSecretKey:box.secretKey,encryptPublicKey:toHex(box.publicKey)};
}
export const serverDescriptor=keys=>({id:keys.server,signPublicKey:keys.signPublicKey,encryptPublicKey:keys.encryptPublicKey});

// ---- 参加資格（登録済み企業の公開鍵） ----
export function createRegistry(companies){
  if(!Array.isArray(companies)||companies.length<MIN_PARTICIPANTS||companies.length>MAX_COMPANIES)fail(`登録企業は${MIN_PARTICIPANTS}〜${MAX_COMPANIES}社にしてください。`);
  const ids=new Set(),keys=new Set(),list=[];
  for(const c of companies){
    if(!c||!companyIdOK(c.id)||!labelOK(c.name)||typeof c.publicKey!=='string'||!/^[0-9a-f]{64}$/.test(c.publicKey))fail('登録企業のID・名称・公開鍵の形式が不正です。');
    if(ids.has(c.id)||keys.has(c.publicKey))fail('登録企業のIDまたは公開鍵が重複しています。');
    ids.add(c.id);keys.add(c.publicKey);list.push({id:c.id,name:c.name,publicKey:c.publicKey});
  }
  return deepFreeze({protocol:'sumi-joint-registry-v1',companies:list.sort((a,b)=>a.id<b.id?-1:1)});
}
function checkRegistry(registry){
  if(!exact(registry,['protocol','companies'])||registry.protocol!=='sumi-joint-registry-v1')fail('参加資格の登録簿の形式が不正です。');
  const again=createRegistry(registry.companies);
  if(canonical(again)!==canonical(registry))fail('参加資格の登録簿の形式が不正です。');
  return new Map(again.companies.map(c=>[c.id,c]));
}

// ---- 回（ラウンド）の定義 ----
// 判定条件（しきい値）・上限・最小参加社数・担当の鍵・登録簿を、提出の前に固定して署名対象に含める。
export async function defineRound({roundId,kind,title,fields,max,minParticipants=MIN_PARTICIPANTS,servers,registry}){
  checkRegistry(registry);
  const round={protocol:'sumi-joint-round-v1',roundId,kind,title,fields:Array.isArray(fields)?fields.map(f=>({key:f?.key,label:f?.label,threshold:f?.threshold})):fields,max,minParticipants,servers:Array.isArray(servers)?servers.map(s=>({id:s?.id,signPublicKey:s?.signPublicKey,encryptPublicKey:s?.encryptPublicKey})):servers,registryDigest:await hash(registry)};
  checkRound(round);
  return deepFreeze(round);
}
function checkRound(round){
  if(!exact(round,['protocol','roundId','kind','title','fields','max','minParticipants','servers','registryDigest'])||round.protocol!=='sumi-joint-round-v1')fail('回の設定の形式が不正です。');
  if(!roundIdOK(round.roundId))fail('回のIDは半角英数字8〜80文字にしてください。');
  if(!Object.hasOwn(KINDS,round.kind)||!labelOK(round.title))fail('回の種類（purchase/delivery）または題名が不正です。');
  if(!Number.isSafeInteger(round.max)||round.max<1||round.max>MAX_LIMIT)fail(`入力の上限は1〜${MAX_LIMIT}の整数にしてください。`);
  if(!Number.isSafeInteger(round.minParticipants)||round.minParticipants<MIN_PARTICIPANTS||round.minParticipants>MAX_COMPANIES)fail(`最小参加社数は${MIN_PARTICIPANTS}社以上にしてください（2社以下では相手の値を逆算できます）。`);
  if(!Array.isArray(round.fields)||round.fields.length<1||round.fields.length>MAX_FIELDS)fail(`品目・ルートは1〜${MAX_FIELDS}件にしてください。`);
  const keys=new Set();
  for(const f of round.fields){
    if(!exact(f,['key','label','threshold'])||!fieldKeyOK(f.key)||keys.has(f.key)||!labelOK(f.label)||!Number.isSafeInteger(f.threshold)||f.threshold<1||f.threshold>round.max*MAX_COMPANIES)fail('品目・ルートのキー・名称・しきい値が不正です。');
    keys.add(f.key);
  }
  if(!Array.isArray(round.servers)||round.servers.length!==SERVER_IDS.length)fail('集計担当は3つ必要です。');
  const seen=new Set();
  round.servers.forEach((s,i)=>{
    if(!exact(s,['id','signPublicKey','encryptPublicKey'])||s.id!==SERVER_IDS[i]||!/^[0-9a-f]{64}$/.test(s.signPublicKey)||!/^[0-9a-f]{64}$/.test(s.encryptPublicKey))fail('集計担当の鍵の形式が不正です。');
    if(seen.has(s.signPublicKey)||seen.has(s.encryptPublicKey))fail('集計担当の鍵が重複しています。');
    seen.add(s.signPublicKey);seen.add(s.encryptPublicKey);
  });
  if(typeof round.registryDigest!=='string'||!/^[0-9a-f]{64}$/.test(round.registryDigest))fail('回の設定の形式が不正です。');
  return round;
}
export const roundDigest=round=>hash(checkRound(round));

// ---- 範囲証明：0 <= v かつ v <= max ----
// v と (max - v) をそれぞれ k=bitLength(max) ビットに分解し、各ビットが0か1であることを
// OR 証明で示す。ビットの重み付き和がコミットメント C と max*G - C に一致することを検証者が確かめる。
// q は 2^(k+1) よりはるかに大きいので、両方が成り立てば整数として 0 <= v <= max となる。
function proveBits(value,blindings,ctx){
  return blindings.map((r,j)=>proveCommittedBitWithBlinding(Number((value>>BigInt(j))&1n),ctx(j),r));
}
function proveRange(vq,max,digest,company,key){
  const k=bitLength(max),low=[],up=[];
  for(let j=0;j<k;j++){low.push(randomBelow(FIELD_ORDER));up.push(randomBelow(FIELD_ORDER));}
  const r=low.reduce((a,b,j)=>mod(a+(b<<BigInt(j)),FIELD_ORDER),0n);
  // 上側のブラインド値は合計が -r になるよう最下位ビットで調整する。
  up[0]=mod(-r-up.slice(1).reduce((a,b,j)=>a+(b<<BigInt(j+1)),0n),FIELD_ORDER);
  // 範囲外の値ではビット分解が値と一致せず、検証で必ず失敗する（下位kビットだけを使うため）。
  const lower=proveBits(vq,low,j=>context(digest,company,key,'lower',j));
  const upper=proveBits(mod(BigInt(max)-vq,FIELD_ORDER),up,j=>context(digest,company,key,'upper',j));
  return {r,commitment:commit(vq,r),lower,upper};
}
function verifyBits(proofs,expected,k,ctx){
  if(!Array.isArray(proofs)||proofs.length!==k)return false;
  let sum=Point.ZERO;
  for(let j=0;j<k;j++){
    const p=proofs[j];
    if(!exact(p,['protocol','context','commitment','R0','R1','e0','e1','z0','z1'])||p.context!==ctx(j)||!verifyCommittedBit(p))return false;
    sum=sum.add(mul(decPoint(p.commitment),1n<<BigInt(j)));
  }
  return sum.equals(expected);
}
function verifyStatement(statement,round,digest,company){
  if(!exact(statement,['protocol','roundId','roundDigest','company','fields'])||statement.protocol!=='sumi-joint-statement-v1'||statement.roundId!==round.roundId||statement.roundDigest!==digest||statement.company!==company||!Array.isArray(statement.fields)||statement.fields.length!==round.fields.length)fail('公開コミットメントの形式が不正です。');
  const k=bitLength(round.max),maxPoint=mul(G,BigInt(round.max));
  return round.fields.map((f,i)=>{
    const s=statement.fields[i];
    if(!exact(s,['key','commitment','shareCommitments','lower','upper'])||s.key!==f.key||!Array.isArray(s.shareCommitments)||s.shareCommitments.length!==SERVER_IDS.length)fail('公開コミットメントの形式が不正です。');
    const C=decPoint(s.commitment),shares=s.shareCommitments.map(decPoint);
    if(!shares.reduce((a,b)=>a.add(b),Point.ZERO).equals(C))fail('持ち分のコミットメントの合計が全体と一致しません。');
    const okLow=verifyBits(s.lower,C,k,j=>context(digest,company,f.key,'lower',j));
    const okUp=okLow&&verifyBits(s.upper,maxPoint.subtract(C),k,j=>context(digest,company,f.key,'upper',j));
    if(!okLow||!okUp)fail(`「${f.label}」の範囲証明が検証できません（0以上・上限${round.max}以下でない入力です）。`);
    return shares;
  });
}

// ---- 担当ごとの暗号化（X25519 + HKDF-SHA256 + AES-256-GCM） ----
async function boxKey(shared,ephemeral,recipient){
  const base=await crypto.subtle.importKey('raw',shared,'HKDF',false,['deriveKey']);
  const salt=new Uint8Array(64);salt.set(ephemeral,0);salt.set(recipient,32);
  return crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt,info:utf8('sumi-joint-share-box-v1')},base,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}
const boxAad=(digest,company,server)=>utf8(canonical({protocol:'sumi-joint-share-box-v1',roundDigest:digest,company,server}));
async function sealBox(plain,recipientHex,aad){
  const recipient=fromHex(recipientHex,32),eph=x25519.keygen();
  const key=await boxKey(x25519.getSharedSecret(eph.secretKey,recipient),eph.publicKey,recipient);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const ciphertext=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},key,utf8(plain)));
  return {ephemeralPublicKey:toHex(eph.publicKey),iv:toHex(iv),ciphertext:toHex(ciphertext)};
}
async function openBox(box,secretKey,aad){
  try{
    if(!exact(box,['ephemeralPublicKey','iv','ciphertext'])||typeof box.ciphertext!=='string'||box.ciphertext.length>MAX_BOX*2||box.ciphertext.length<34||box.ciphertext.length%2)throw 0;
    const eph=fromHex(box.ephemeralPublicKey,32),iv=fromHex(box.iv,12),ciphertext=fromHex(box.ciphertext,box.ciphertext.length/2);
    const key=await boxKey(x25519.getSharedSecret(secretKey,eph),eph,x25519.getPublicKey(secretKey));
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:aad},key,ciphertext)));
  }catch{fail('自分宛ての持ち分を復号できません。');}
}

// ---- 企業側：提出物の作成 ----
// 値を3つの持ち分に分け、公開コミットメントと範囲証明を作る。shares は秘密で、担当ごとに暗号化して渡す。
// skipLocalRangeCheck は不正な企業を模擬する試験用。範囲の検査は受け取る側が範囲証明で行うため、
// 手元の確認を外しても範囲外の値は受理されない。
export async function prepareContribution(round,company,values,{skipLocalRangeCheck=false}={}){
  checkRound(round);
  if(!companyIdOK(company))fail('企業IDの形式が不正です。');
  if(!Array.isArray(values)||values.length!==round.fields.length||values.some(v=>!Number.isSafeInteger(v)))fail(`${round.fields.length}件の整数を入力してください。`);
  if(!skipLocalRangeCheck&&values.some(v=>v<0||v>round.max))fail(`入力は0以上${round.max}以下の整数にしてください。`);
  const digest=await roundDigest(round),shares=Object.fromEntries(SERVER_IDS.map(s=>[s,[]])),fields=[];
  round.fields.forEach((f,i)=>{
    const vq=mod(BigInt(values[i]),FIELD_ORDER),{r,commitment,lower,upper}=proveRange(vq,round.max,digest,company,f.key);
    const vs=[randomBelow(FIELD_ORDER),randomBelow(FIELD_ORDER)],rs=[randomBelow(FIELD_ORDER),randomBelow(FIELD_ORDER)];
    vs.push(mod(vq-vs[0]-vs[1],FIELD_ORDER));rs.push(mod(r-rs[0]-rs[1],FIELD_ORDER));
    SERVER_IDS.forEach((s,j)=>shares[s].push({value:encScalar(vs[j]),blind:encScalar(rs[j])}));
    fields.push({key:f.key,commitment:commitment.toHex(),shareCommitments:vs.map((v,j)=>commit(v,rs[j]).toHex()),lower,upper});
  });
  return {statement:{protocol:'sumi-joint-statement-v1',roundId:round.roundId,roundDigest:digest,company,fields},shares};
}
// 3担当分の持ち分の束を1つの提出物にまとめ、企業の Ed25519 鍵で署名する。
export async function sealContribution(round,company,secretKey,prepared){
  checkRound(round);
  if(!(secretKey instanceof Uint8Array)||secretKey.length!==32)fail('企業の署名鍵が不正です。');
  if(prepared?.statement?.company!==company)fail('提出物の企業IDが一致しません。');
  const digest=await roundDigest(round),boxes={};
  for(const [i,s] of SERVER_IDS.entries())boxes[s]=await sealBox(canonical({server:s,shares:prepared.shares[s]}),round.servers[i].encryptPublicKey,boxAad(digest,company,s));
  const payload={protocol:'sumi-joint-package-v1',roundId:round.roundId,roundDigest:digest,company,statement:prepared.statement,boxes};
  return {payload,signature:toHex(ed25519.sign(utf8(canonical(payload)),secretKey))};
}
export async function createSubmission(round,company,secretKey,values,options){
  return sealContribution(round,company,secretKey,await prepareContribution(round,company,values,options));
}

// ---- 提出物の検証（担当と結果の受取側で共通） ----
async function verifyPackage(input,round,digest,companies){
  const pkg=structuredClone(input);
  if(!exact(pkg,['payload','signature'])||!exact(pkg.payload,['protocol','roundId','roundDigest','company','statement','boxes'])||pkg.payload.protocol!=='sumi-joint-package-v1')fail('提出物の形式が不正です。');
  const p=pkg.payload;
  if(p.roundId!==round.roundId||p.roundDigest!==digest)fail('別の回に向けた提出物です。他の回の持ち分の流用は受け付けません。');
  const company=companyIdOK(p.company)?companies.get(p.company):undefined;
  if(!company)fail('未登録の企業からの提出です。参加資格がありません。');
  let valid=false;
  try{valid=typeof pkg.signature==='string'&&/^[0-9a-f]{128}$/.test(pkg.signature)&&ed25519.verify(fromHex(pkg.signature,64),utf8(canonical(p)),fromHex(company.publicKey,32));}catch{valid=false;}
  if(!valid)fail('登録済みの公開鍵で署名を検証できません（改ざんまたはなりすまし）。');
  if(!exact(p.boxes,SERVER_IDS))fail('提出物の形式が不正です。');
  return {pkg,company:p.company,shareCommitments:verifyStatement(p.statement,round,digest,p.company)};
}

// ---- 集計担当 ----
// 呼び出し元は、この担当の秘密鍵と、検証済みの回の設定・登録簿を渡す。
// 受け取りは直列に処理し、同時に届いた二重提出も1件だけ受理する。
export async function createJointAggregator({server,round,registry,signSecretKey,encryptSecretKey}){
  const index=serverIndex(server);checkRound(round);
  const companies=checkRegistry(registry);
  if(await hash(registry)!==round.registryDigest)fail('登録簿が回の設定と一致しません。');
  const mine=round.servers[index];
  if(!(signSecretKey instanceof Uint8Array)||!(encryptSecretKey instanceof Uint8Array)||toHex(ed25519.getPublicKey(signSecretKey))!==mine.signPublicKey||toHex(x25519.getPublicKey(encryptSecretKey))!==mine.encryptPublicKey)fail('担当の鍵が回の設定と一致しません。');
  const digest=await roundDigest(round),accepted=new Map();
  let phase='open',queue=Promise.resolve();
  const serial=task=>{const run=queue.then(task);queue=run.catch(()=>{});return run;};
  async function receive(input){
    if(phase!=='open')fail('この回の集計は締め切られています。');
    const {pkg,company,shareCommitments}=await verifyPackage(input,round,digest,companies);
    if(accepted.has(company))fail('同じ回への二重提出です。受け付けません。');
    const plain=await openBox(pkg.payload.boxes[server],encryptSecretKey,boxAad(digest,company,server));
    if(!exact(plain,['server','shares'])||plain.server!==server||!Array.isArray(plain.shares)||plain.shares.length!==round.fields.length)fail('持ち分の形式が不正です。');
    const shares=plain.shares.map((s,i)=>{
      if(!exact(s,['value','blind']))fail('持ち分の形式が不正です。');
      const v=decScalar(s.value),r=decScalar(s.blind);
      if(!commit(v,r).equals(shareCommitments[i][index]))fail('持ち分が公開コミットメントと一致しません（持ち分の改ざん）。');
      return {v,r};
    });
    if(accepted.has(company)||phase!=='open')fail('同じ回への二重提出です。受け付けません。');
    accepted.set(company,{pkg,statementDigest:await hash(pkg.payload.statement),shares});
    return {server,company,accepted:accepted.size};
  }
  async function publish(){
    if(phase!=='open')fail('この回の集計は公開済みです。');
    if(accepted.size<round.minParticipants)fail(`参加は${accepted.size}社で、最小参加社数（${round.minParticipants}社）に満たないため合計を公開しません。`);
    phase='published';
    const ids=[...accepted.keys()].sort();
    const sums=round.fields.map((f,i)=>{
      let v=0n,r=0n;for(const id of ids){const s=accepted.get(id).shares[i];v=mod(v+s.v,FIELD_ORDER);r=mod(r+s.r,FIELD_ORDER);}
      return {key:f.key,value:encScalar(v),blind:encScalar(r)};
    });
    const payload={protocol:'sumi-joint-total-v1',roundId:round.roundId,roundDigest:digest,server,participants:ids.map(id=>({company:id,statementDigest:accepted.get(id).statementDigest})),packages:ids.map(id=>accepted.get(id).pkg),sums};
    accepted.clear();
    return deepFreeze({payload,signature:toHex(ed25519.sign(utf8(canonical(payload)),signSecretKey))});
  }
  return Object.freeze({
    server,
    get phase(){return phase;},
    get count(){return accepted.size;},
    receive:input=>serial(()=>receive(input)),
    publish:()=>serial(publish)
  });
}

// ---- 結果の受取側：3担当の合計を検証して総数だけを復元し、条件を判定する ----
export async function combineJointTotals(round,registry,totals){
  checkRound(round);const companies=checkRegistry(registry);
  if(await hash(registry)!==round.registryDigest)fail('登録簿が回の設定と一致しません。');
  const digest=await roundDigest(round);
  if(!Array.isArray(totals)||totals.length!==SERVER_IDS.length)fail('3つの集計担当すべての合計が必要です。');
  const byServer=new Map();
  for(const input of totals){
    const t=structuredClone(input);
    if(!exact(t,['payload','signature'])||!exact(t.payload,['protocol','roundId','roundDigest','server','participants','packages','sums'])||t.payload.protocol!=='sumi-joint-total-v1')fail('集計担当の合計の形式が不正です。');
    if(t.payload.roundId!==round.roundId||t.payload.roundDigest!==digest)fail('別の回の集計結果が含まれています。');
    const i=SERVER_IDS.indexOf(t.payload.server);
    if(i<0||byServer.has(t.payload.server))fail('集計担当の組み合わせが不正です（重複または不明な担当）。');
    let valid=false;
    try{valid=typeof t.signature==='string'&&/^[0-9a-f]{128}$/.test(t.signature)&&ed25519.verify(fromHex(t.signature,64),utf8(canonical(t.payload)),fromHex(round.servers[i].signPublicKey,32));}catch{valid=false;}
    if(!valid)fail(`集計担当 ${t.payload.server} の署名を検証できません。`);
    byServer.set(t.payload.server,t.payload);
  }
  const [first,...rest]=SERVER_IDS.map(s=>byServer.get(s));
  for(const t of byServer.values())if(!Array.isArray(t.participants)||!Array.isArray(t.packages)||t.packages.length!==t.participants.length||!Array.isArray(t.sums)||t.sums.length!==round.fields.length)fail('集計担当の合計の形式が不正です。');
  for(const other of rest){
    if(canonical(other.participants.map(p=>p?.company??null))!==canonical(first.participants.map(p=>p?.company??null)))fail('担当間で受理した参加企業が一致しません。');
    other.participants.forEach((p,j)=>{
      if(canonical(p)!==canonical(first.participants[j])||canonical(other.packages[j])!==canonical(first.packages[j]))fail(`企業 ${companyIdOK(p?.company)?p.company:'（不明）'} の提出内容が担当間で異なります（担当ごとに別の提出をした疑い）。`);
    });
  }
  const n=first.participants.length;
  if(n<round.minParticipants)fail(`参加は${n}社で、最小参加社数（${round.minParticipants}社）に満たないため復元しません。`);
  // 各社の提出（署名・範囲証明）を受取側でも検証し、担当の合計がコミットメントの和と一致するかを確かめる。
  const commitmentSums=round.fields.map(()=>SERVER_IDS.map(()=>Point.ZERO)),seen=new Set();
  for(const [j,input] of first.packages.entries()){
    const {pkg,company,shareCommitments}=await verifyPackage(input,round,digest,companies);
    const part=first.participants[j];
    if(seen.has(company)||!exact(part,['company','statementDigest'])||part.company!==company||part.statementDigest!==await hash(pkg.payload.statement))fail('参加企業の一覧と提出物が一致しません。');
    seen.add(company);
    shareCommitments.forEach((cs,f)=>cs.forEach((c,s)=>{commitmentSums[f][s]=commitmentSums[f][s].add(c);}));
  }
  const fields=round.fields.map((f,i)=>{
    let total=0n;
    SERVER_IDS.forEach((s,j)=>{
      const sum=byServer.get(s).sums[i];
      if(!exact(sum,['key','value','blind'])||sum.key!==f.key)fail('集計担当の合計の形式が不正です。');
      const v=decScalar(sum.value),r=decScalar(sum.blind);
      if(!commit(v,r).equals(commitmentSums[i][j]))fail(`集計担当 ${s} の合計が公開コミットメントと一致しません（合計の改ざん）。`);
      total=mod(total+v,FIELD_ORDER);
    });
    if(total>BigInt(round.max*n))fail('総数が範囲外です。');
    const value=Number(total);
    return {key:f.key,label:f.label,threshold:f.threshold,total:value,meets:value>=f.threshold};
  });
  return deepFreeze({protocol:'sumi-joint-result-v1',roundId:round.roundId,kind:round.kind,kindLabel:KINDS[round.kind],title:round.title,participants:n,companies:first.participants.map(p=>p.company),fields,selected:fields.filter(f=>f.meets).map(f=>f.key)});
}
