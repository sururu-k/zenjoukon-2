import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseSbom, createSnapshot, materialize, pathWitness } from './sbom-graph.mjs';
import { encryptDraft, decryptDraft } from '../src/crypto.js';

const nargo=process.env.SUMI_NARGO||'nargo',bb=process.env.SUMI_BB||'bb';
const template=fileURLToPath(new URL('../noir/private_dependency_path/src/main.nr',import.meta.url));
const fail=m=>{throw new Error(m);};
const read=async p=>{const b=await readFile(p);if(b.length>8_000_000)fail('ファイルが大きすぎます。');return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b));};
const write=async(p,v)=>writeFile(p,JSON.stringify(v,null,2)+'\n',{flag:'wx',mode:0o600});
const fields=a=>Buffer.concat(a.map(n=>{const b=Buffer.alloc(32);b.writeUInt32BE(n,28);return b;}));
const hashRef=s=>[...createHash('sha256').update('sumi-sbom-ref-v1\0').update(s,'utf8').digest()];
const hex=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const toml=o=>Object.entries(o).map(([k,v])=>`${k} = ${JSON.stringify(v)}\n`).join('');
const run=(cmd,args,cwd)=>{const r=spawnSync(cmd,args,{cwd,encoding:'utf8',timeout:300000});if(r.status!==0)fail(`${cmd} に失敗しました: ${(r.stderr||r.stdout||String(r.error)).slice(0,3000)}`);};
async function setup(dir,length,depth){
  if(!Number.isInteger(length)||length<1||length>32||!Number.isInteger(depth)||depth<1||depth>12)fail('回路サイズが範囲外です。');
  let source=await readFile(template,'utf8');
  for(const [before,after] of [['[[u8; 32]; 4]',`[[u8; 32]; ${length+1}]`],['[[u8; 16]; 3]',`[[u8; 16]; ${length}]`],['[[[u8; 32]; 2]; 3]',`[[[u8; 32]; ${depth}]; ${length}]`],['[[u8; 2]; 3]',`[[u8; ${depth}]; ${length}]`],['vertices[3] == end',`vertices[${length}] == end`],['for edge in 0..3',`for edge in 0..${length}`],['for level in 0..2',`for level in 0..${depth}`]]){
    if(source.split(before).length!==2)fail('回路テンプレートの形式が不正です。');
    source=source.replace(before,after);
  }
  await import('node:fs/promises').then(fs=>fs.mkdir(join(dir,'src')));
  await writeFile(join(dir,'Nargo.toml'),'[package]\nname = "sbom_path"\ntype = "bin"\nauthors = []\ncompiler_version = ">=1.0.0"\n\n[dependencies]\n');await writeFile(join(dir,'src/main.nr'),source);
}
const [command,...args]=process.argv.slice(2);
async function main(){
  if(command==='snapshot'){
    if(args.length!==3)fail('snapshot <sbom.json> <秘密snapshot.json> <公開root.json>');
    const password=process.env.SUMI_SBOM_PASSWORD;if(!password||[...password].length<12)fail('SUMI_SBOM_PASSWORDに12文字以上のパスフレーズを設定してください。');
    const snapshot=createSnapshot(parseSbom(await read(args[0]))),tree=materialize(snapshot);
    const encrypted=await encryptDraft(snapshot,password);
    await write(args[1],encrypted);await write(args[2],{format:'sumi-sbom-root-v1',root:tree.root,depth:tree.depth});
    console.log(`秘密スナップショットを暗号化し、${snapshot.edges.length}辺のrootを作成しました。`);return;
  }
  if(command==='prove'){
    if(args.length!==4)fail('prove <秘密snapshot.json> <始点ID> <終点ID> <proof.json>');
    const password=process.env.SUMI_SBOM_PASSWORD;if(!password)fail('SUMI_SBOM_PASSWORDが必要です。');
    const snapshot=await decryptDraft(await read(args[0]),password),{length,depth,witness}=pathWitness(snapshot,args[1],args[2]);
    const dir=await mkdtemp(join(tmpdir(),'sumi-sbom-proof-'));
    try{
      await setup(dir,length,depth);await writeFile(join(dir,'Prover.toml'),toml(witness),{mode:0o600});
      run(nargo,['execute'],dir);run(bb,['prove','-b','target/sbom_path.json','-w','target/sbom_path.gz','-t','noir-recursive','--write_vk','-o','target/out'],dir);
      const expected=fields([...witness.start,...witness.end,...witness.root]);
      if(!expected.equals(await readFile(join(dir,'target/out/public_inputs'))))fail('公開入力が一致しません。');
      run(bb,['verify','-t','noir-recursive','-p','target/out/proof','-k','target/out/vk','-i','target/out/public_inputs'],dir);
      await write(args[3],{format:'sumi-sbom-path-proof-v1',length,depth,root:Buffer.from(witness.root).toString('hex'),start:Buffer.from(witness.start).toString('hex'),end:Buffer.from(witness.end).toString('hex'),proof:(await readFile(join(dir,'target/out/proof'))).toString('base64')});
      console.log(`${length}辺のZK証明を作成しました。`);
    }finally{await rm(dir,{recursive:true,force:true});}return;
  }
  if(command==='verify'){
    if(args.length!==4)fail('verify <proof.json> <信頼するroot.json> <始点ID> <終点ID>');
    const p=await read(args[0]),trusted=await read(args[1]);
    if(p?.format!=='sumi-sbom-path-proof-v1'||trusted?.format!=='sumi-sbom-root-v1'||!hex(trusted.root)||p.root!==trusted.root||p.depth!==trusted.depth||p.start!==Buffer.from(hashRef(args[2])).toString('hex')||p.end!==Buffer.from(hashRef(args[3])).toString('hex')||typeof p.proof!=='string'||!/^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(p.proof))fail('期待するrootまたは証明条件が一致しません。');
    const dir=await mkdtemp(join(tmpdir(),'sumi-sbom-verify-'));
    try{
      await setup(dir,p.length,p.depth);run(nargo,['compile'],dir);run(bb,['write_vk','-b','target/sbom_path.json','-t','noir-recursive','-o','target/trusted'],dir);
      await writeFile(join(dir,'proof'),Buffer.from(p.proof,'base64'),{mode:0o600});await writeFile(join(dir,'public'),fields([...hashRef(args[2]),...hashRef(args[3]),...Buffer.from(trusted.root,'hex')]),{mode:0o600});
      run(bb,['verify','-t','noir-recursive','-p','proof','-k','target/trusted/vk','-i','public'],dir);console.log('期待するrootと始点・終点について依存経路の証明を検証しました。');
    }finally{await rm(dir,{recursive:true,force:true});}return;
  }
  fail('使い方: node scripts/sbom-proof.mjs snapshot|prove|verify ...');
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
