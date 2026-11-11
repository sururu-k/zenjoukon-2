import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

const nargo=process.env.SUMI_NARGO||'nargo',bb=process.env.SUMI_BB||'bb';
const src=fileURLToPath(new URL('../noir/private_dependency_path/',import.meta.url));
const run=(cmd,args,dir)=>{const r=spawnSync(cmd,args,{cwd:dir,encoding:'utf8',timeout:180000});if(r.status!==0)throw Error(`${cmd}: ${r.stderr||r.stdout||r.error}`);};
const hash=b=>createHash('blake2s256').update(b).digest();
const leaf=(a,b,s)=>hash(Buffer.concat([Buffer.from([0]),a,b,s]));
const node=(a,b)=>hash(Buffer.concat([Buffer.from([1]),a,b]));
const fields=a=>Buffer.concat(a.map(n=>{const b=Buffer.alloc(32);b.writeUInt32BE(n,28);return b;}));
const toml=o=>Object.entries(o).map(([k,v])=>`${k} = ${JSON.stringify(v)}\n`).join('');
const dir=await mkdtemp(join(tmpdir(),'sumi-private-path-'));
try {
  await mkdir(join(dir,'src'));await copyFile(join(src,'Nargo.toml'),join(dir,'Nargo.toml'));await copyFile(join(src,'src/main.nr'),join(dir,'src/main.nr'));
  const vertices=Array.from({length:4},()=>randomBytes(32)),salts=Array.from({length:3},()=>randomBytes(16));
  const leaves=[...salts.map((salt,i)=>leaf(vertices[i],vertices[i+1],salt)),randomBytes(32)];
  const parents=[node(leaves[0],leaves[1]),node(leaves[2],leaves[3])],root=node(parents[0],parents[1]);
  const siblings=[[leaves[1],parents[1]],[leaves[0],parents[1]],[leaves[3],parents[0]]];
  const witness={vertices:vertices.map(v=>[...v]),leaf_salts:salts.map(s=>[...s]),siblings:siblings.map(pair=>pair.map(s=>[...s])),directions:[[0,0],[1,0],[0,1]],start:[...vertices[0]],end:[...vertices[3]],root:[...root]};
  await writeFile(join(dir,'Prover.toml'),toml(witness),{mode:0o600});
  run(nargo,['execute'],dir);
  run(bb,['prove','-b','target/private_dependency_path.json','-w','target/private_dependency_path.gz','-t','noir-recursive','--write_vk','-o','target/out'],dir);
  const expected=fields([...vertices[0],...vertices[3],...root]);
  if(!expected.equals(await readFile(join(dir,'target/out/public_inputs'))))throw Error('公開入力が期待条件と一致しません。');
  run(bb,['verify','-t','noir-recursive','-p','target/out/proof','-k','target/out/vk','-i','target/out/public_inputs'],dir);
  const changed=Buffer.from(expected);changed[31]^=1;await writeFile(join(dir,'changed'),changed);
  if(spawnSync(bb,['verify','-t','noir-recursive','-p','target/out/proof','-k','target/out/vk','-i','changed'],{cwd:dir,encoding:'utf8',timeout:180000}).status===0)throw Error('改変された公開条件が受理されました。');
  const broken=structuredClone(witness);broken.vertices[1][0]^=1;
  await writeFile(join(dir,'Prover.toml'),toml(broken),{mode:0o600});
  if(spawnSync(nargo,['execute'],{cwd:dir,encoding:'utf8',timeout:180000}).status===0)throw Error('存在しない経路が受理されました。');
  console.log('Merkle rootに登録された3辺の依存経路について、中間ノードと包含経路を隠してZK証明を検証しました。');
  console.log('公開条件の改変と中間ノードの差し替えを拒否しました。');
  console.log('公開するのは始点・終点・root・固定された経路長です。データの真正性は別途確認が必要です。');
} finally {await rm(dir,{recursive:true,force:true});}
