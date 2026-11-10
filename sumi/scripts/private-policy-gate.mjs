import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

const invalid=()=>{throw Error('証明、取引または検証条件が不正です。');};
const h=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const num=n=>{const b=Buffer.alloc(4);b.writeUInt32BE(n);return b;};
const digest=b=>createHash('blake2s256').update(b).digest();
const fields=a=>Buffer.concat(a.map(n=>{const b=Buffer.alloc(32);b.writeUInt32BE(n,28);return b;}));

// The trusted verifier key, policy commitment, verifier executable, and
// execute callback must be provisioned out of band by the gate operator.
// Nonces are in-memory and do not survive restarts or coordinate instances.
export function createPrivatePolicyGate({bb,verificationKey,policyCommitment,execute}){
  if(typeof bb!=='string'||!bb||!Buffer.isBuffer(verificationKey)||verificationKey.length<1||verificationKey.length>1024*1024||!h(policyCommitment)||typeof execute!=='function')invalid();
  const vk=Buffer.from(verificationKey), issued=new Map();
  return Object.freeze({
    issue(){
      if(issued.size>=1000)invalid();
      const nonce=randomBytes(32).toString('hex');issued.set(nonce,'issued');return nonce;
    },
    async run(input){
      const item=structuredClone(input);
      if(!item||Object.keys(item).sort().join(',')!=='amount,destination,nonce,proof'||!Number.isInteger(item.amount)||item.amount<0||item.amount>0xffffffff||!h(item.destination)||!h(item.nonce)||!(item.proof instanceof Uint8Array)||item.proof.length<1||item.proof.length>1024*1024||issued.get(item.nonce)!=='issued')invalid();
      issued.set(item.nonce,'consumed');
      const destination=Buffer.from(item.destination,'hex'), nonce=Buffer.from(item.nonce,'hex');
      const tx=digest(Buffer.concat([num(item.amount),destination,nonce]));
      const expected=fields([item.amount,...destination,...nonce,...Buffer.from(policyCommitment,'hex'),...tx]);
      const dir=await mkdtemp(join(tmpdir(),'sumi-policy-verify-'));
      try{
        await Promise.all([writeFile(join(dir,'proof'),item.proof,{mode:0o600}),writeFile(join(dir,'vk'),vk,{mode:0o600}),writeFile(join(dir,'public'),expected,{mode:0o600})]);
        const result=spawnSync(bb,['verify','-t','noir-recursive','-p','proof','-k','vk','-i','public'],{cwd:dir,encoding:'utf8',timeout:120000});
        if(result.status!==0)invalid();
        return await execute(Object.freeze({amount:item.amount,destination:item.destination,nonce:item.nonce}));
      } finally {await rm(dir,{recursive:true,force:true});}
    }
  });
}
