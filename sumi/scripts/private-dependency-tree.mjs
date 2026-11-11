import { createHash, randomBytes } from 'node:crypto';

// Tree construction and witness creation for private_dependency_path. Secret
// salts and sibling paths must stay with the prover; the root is public.
const invalid=()=>{throw Error('依存関係または経路が不正です。');};
const hex=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const digest=b=>createHash('blake2s256').update(b).digest();
const node=(a,b)=>digest(Buffer.concat([Buffer.from([1]),a,b]));
const edgeHash=(from,to,salt)=>digest(Buffer.concat([Buffer.from([0]),Buffer.from(from,'hex'),Buffer.from(to,'hex'),salt]));

export function buildPrivateDependencyTree(input){
  const edges=structuredClone(input);
  if(!Array.isArray(edges)||edges.length<3||edges.length>4||edges.some(e=>!e||Object.keys(e).sort().join(',')!=='from,to'||!hex(e.from)||!hex(e.to)||e.from===e.to))invalid();
  if(new Set(edges.map(e=>`${e.from}:${e.to}`)).size!==edges.length)invalid();
  const salts=edges.map(()=>randomBytes(16)),leaves=edges.map((e,i)=>edgeHash(e.from,e.to,salts[i]));
  while(leaves.length<4)leaves.push(randomBytes(32));
  const parents=[node(leaves[0],leaves[1]),node(leaves[2],leaves[3])],root=node(parents[0],parents[1]);
  return Object.freeze({root:root.toString('hex'), witness(pathInput){
    const path=structuredClone(pathInput);
    if(!Array.isArray(path)||path.length!==4||path.some(v=>!hex(v))||new Set(path).size!==4)invalid();
    const indices=path.slice(0,3).map((from,i)=>edges.findIndex(e=>e.from===from&&e.to===path[i+1]));
    if(indices.some(i=>i<0))invalid();
    return {vertices:path.map(v=>[...Buffer.from(v,'hex')]),leaf_salts:indices.map(i=>[...salts[i]]),siblings:indices.map(i=>[[...leaves[i^1]],[...parents[(i>>1)^1]]]),directions:indices.map(i=>[i&1,(i>>1)&1]),start:[...Buffer.from(path[0],'hex')],end:[...Buffer.from(path[3],'hex')],root:[...root]};
  }});
}
