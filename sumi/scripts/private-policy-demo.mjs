import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createPrivatePolicyGate } from './private-policy-gate.mjs';

const nargo=process.env.SUMI_NARGO||'nargo', bb=process.env.SUMI_BB||'bb';
const src=fileURLToPath(new URL('../noir/private_policy/',import.meta.url));
const run=(cmd,args,cwd)=>{const r=spawnSync(cmd,args,{cwd,encoding:'utf8',timeout:120000});if(r.status!==0)throw Error(`${cmd}: ${r.stderr||r.stdout||r.error}`);};
const hash=bytes=>createHash('blake2s256').update(bytes).digest();
const number=n=>{const b=Buffer.alloc(4);b.writeUInt32BE(n);return b;};
const fields=arr=>Buffer.concat(arr.map(n=>{const b=Buffer.alloc(32);b.writeUInt32BE(n,28);return b;}));
const dir=await mkdtemp(join(tmpdir(),'sumi-private-policy-'));
try {
  await mkdir(join(dir,'src'));await copyFile(join(src,'Nargo.toml'),join(dir,'Nargo.toml'));await copyFile(join(src,'src/main.nr'),join(dir,'src/main.nr'));
  const maximum=10000, amount=3000, destination=randomBytes(32), salt=randomBytes(32);
  const policy_commitment=hash(Buffer.concat([number(maximum),destination,salt]));
  run(nargo,['compile'],dir);
  run(bb,['write_vk','-b','target/private_policy.json','-t','noir-recursive','-o','target/trusted'],dir);
  const verificationKey=await readFile(join(dir,'target/trusted/vk'));
  let executions=0;
  const gate=createPrivatePolicyGate({bb,verificationKey,policyCommitment:policy_commitment.toString('hex'),execute:async action=>{executions++;return action;}});
  const nonce=Buffer.from(gate.issue(),'hex');
  const transaction_commitment=hash(Buffer.concat([number(amount),destination,nonce]));
  const witness={maximum,allowed_destination:[...destination],salt:[...salt],amount,destination:[...destination],nonce:[...nonce],policy_commitment:[...policy_commitment],transaction_commitment:[...transaction_commitment]};
  await writeFile(join(dir,'Prover.toml'),Object.entries(witness).map(([k,v])=>`${k} = ${JSON.stringify(v)}\n`).join(''),{mode:0o600});
  run(nargo,['execute'],dir);
  run(bb,['prove','-b','target/private_policy.json','-w','target/private_policy.gz','-t','noir-recursive','--write_vk','-o','target/out'],dir);
  const expected=fields([amount,...destination,...nonce,...policy_commitment,...transaction_commitment]);
  const actual=await readFile(join(dir,'target/out/public_inputs'));
  if(!actual.equals(expected))throw Error('証明の公開入力が期待条件と一致しません。');
  run(bb,['verify','-t','noir-recursive','-p','target/out/proof','-k','target/out/vk','-i','target/out/public_inputs'],dir);
  const changed=Buffer.from(expected);changed[31]^=1;await writeFile(join(dir,'changed-inputs'),changed);
  const altered=spawnSync(bb,['verify','-t','noir-recursive','-p','target/out/proof','-k','target/out/vk','-i','changed-inputs'],{cwd:dir,encoding:'utf8',timeout:120000});
  if(altered.status===0)throw Error('変更された取引が受理されました。');
  const proof=await readFile(join(dir,'target/out/proof'));
  const action={amount,destination:destination.toString('hex'),nonce:nonce.toString('hex'),proof};
  const result=await gate.run(action);
  if(result.amount!==amount||executions!==1)throw Error('ゲート実行を確認できません。');
  try{await gate.run(action);throw Error('replay accepted');}catch(error){if(error.message==='replay accepted')throw error;}
  const anotherNonce=gate.issue();
  try{await gate.run({...action,nonce:anotherNonce,amount:amount+1});throw Error('changed transaction accepted');}catch(error){if(error.message==='changed transaction accepted')throw error;}
  if(executions!==1)throw Error('不正な操作が実行されました。');
  for(const invalid of [{...witness,amount:maximum+1},{...witness,destination:[...randomBytes(32)]}]){
    await writeFile(join(dir,'Prover.toml'),Object.entries(invalid).map(([k,v])=>`${k} = ${JSON.stringify(v)}\n`).join(''),{mode:0o600});
    const attempt=spawnSync(nargo,['execute'],{cwd:dir,encoding:'utf8',timeout:120000});
    if(attempt.status===0)throw Error('ポリシー違反の証明入力が受理されました。');
  }
  console.log('秘密の上限・許可先に対するZK証明を生成し、公開された取引で検証しました。');
  console.log('金額を変更した公開入力と、上限超過・許可先以外の証明入力は拒否されました。');
  console.log('ゲートが検証後のみ架空操作を1回実行し、再利用と取引差し替えを拒否しました。');
  console.log('架空データでの単一プロセスの実験です。');
} finally {await rm(dir,{recursive:true,force:true});}
