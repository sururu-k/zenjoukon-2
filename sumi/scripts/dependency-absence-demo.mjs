import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

const nargo=process.env.SUMI_NARGO||'nargo',bb=process.env.SUMI_BB||'bb';
const src=fileURLToPath(new URL('../noir/dependency_absence/',import.meta.url));
const run=(cmd,args,dir)=>{const r=spawnSync(cmd,args,{cwd:dir,encoding:'utf8',timeout:120000});if(r.status!==0)throw Error(`${cmd}: ${r.stderr||r.stdout||r.error}`);};
const commitment=(edges,salt)=>createHash('blake2s256').update(Buffer.from(edges)).update(salt).digest();
const fields=arr=>Buffer.concat(arr.map(n=>{const b=Buffer.alloc(32);b.writeUInt32BE(n,28);return b;}));
const toml=o=>Object.entries(o).map(([k,v])=>`${k} = ${JSON.stringify(v)}\n`).join('');
const dir=await mkdtemp(join(tmpdir(),'sumi-dependency-proof-'));
try {
  await mkdir(join(dir,'src'));await copyFile(join(src,'Nargo.toml'),join(dir,'Nargo.toml'));await copyFile(join(src,'src/main.nr'),join(dir,'src/main.nr'));
  const edges=Array(64).fill(0),salt=randomBytes(32),vulnerable=[0,0,0,0,0,0,0,1];
  edges[1]=1;edges[8+2]=1; // product -> component 1 -> component 2
  const root=commitment(edges,salt),witness={edges,salt:[...salt],vulnerable,commitment:[...root]};
  await writeFile(join(dir,'Prover.toml'),toml(witness),{mode:0o600});
  run(nargo,['execute'],dir);
  run(bb,['prove','-b','target/dependency_absence.json','-w','target/dependency_absence.gz','-t','noir-recursive','--write_vk','-o','target/out'],dir);
  const expected=fields([...vulnerable,...root]),actual=await readFile(join(dir,'target/out/public_inputs'));
  if(!expected.equals(actual))throw Error('公開条件が一致しません。');
  run(bb,['verify','-t','noir-recursive','-p','target/out/proof','-k','target/out/vk','-i','target/out/public_inputs'],dir);
  const changed=Buffer.from(expected);changed[31]=1;await writeFile(join(dir,'changed'),changed);
  if(spawnSync(bb,['verify','-t','noir-recursive','-p','target/out/proof','-k','target/out/vk','-i','changed'],{cwd:dir,encoding:'utf8',timeout:120000}).status===0)throw Error('変更された照会を受理しました。');
  const bad=[...edges];bad[2*8+7]=1;
  await writeFile(join(dir,'Prover.toml'),toml({...witness,edges:bad,commitment:[...commitment(bad,salt)]}),{mode:0o600});
  if(spawnSync(nargo,['execute'],{cwd:dir,encoding:'utf8',timeout:120000}).status===0)throw Error('間接依存を見逃しました。');
  console.log('8ノードの秘匿グラフで、製品から指定ノードに到達しないことのZK証明を検証しました。');
  console.log('照会条件の改変と、指定ノードへの間接依存を拒否しました。');
  console.log('ノードの意味、SBOMの網羅性、実際の脆弱性判定は別途確認が必要です。');
} finally {await rm(dir,{recursive:true,force:true});}
