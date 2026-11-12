import { createHash, randomBytes } from 'node:crypto';

const fail=message=>{throw new Error(message);};
const id=s=>typeof s==='string'&&s.length>0&&s.length<=1024;
const hash=b=>createHash('blake2s256').update(b).digest();
const node=(a,b)=>hash(Buffer.concat([Buffer.from([1]),a,b]));
const vertex=s=>createHash('sha256').update('sumi-sbom-ref-v1\0').update(s,'utf8').digest();
const leaf=(a,b,s)=>hash(Buffer.concat([Buffer.from([0]),vertex(a),vertex(b),Buffer.from(s,'hex')]));
const pair=(a,b)=>JSON.stringify([a,b]);

// Only declared dependencies are included: an SBOM does not guarantee its
// graph is complete. Unknown, external and malformed references fail closed.
export function parseSbom(input){
  const doc=structuredClone(input), refs=new Set(), edges=new Map();
  const addRef=x=>{if(!id(x)||refs.has(x))fail('部品識別子が不正または重複しています。');refs.add(x);};
  const addEdge=(a,b)=>{if(!id(a)||!id(b)||!refs.has(a)||!refs.has(b))fail('依存関係に未登録の部品があります。');if(a!==b)edges.set(pair(a,b),{from:a,to:b});};
  if(doc?.bomFormat==='CycloneDX'&&typeof doc.specVersion==='string'&&/^1\.[456]$/.test(doc.specVersion)){
    const visit=c=>{if(!c||typeof c!=='object')fail('部品が不正です。');if(c['bom-ref']!==undefined)addRef(c['bom-ref']);if(c.components!==undefined){if(!Array.isArray(c.components))fail('部品リストが不正です。');c.components.forEach(visit);}};
    if(doc.metadata?.component)visit(doc.metadata.component);
    if(!Array.isArray(doc.components??[]))fail('部品リストが不正です。');(doc.components??[]).forEach(visit);
    if(!Array.isArray(doc.dependencies))fail('依存関係が記載されていません。');
    for(const d of doc.dependencies){if(!d||!id(d.ref)||!refs.has(d.ref)||!Array.isArray(d.dependsOn??[]))fail('依存関係が不正です。');for(const target of d.dependsOn??[])addEdge(d.ref,target);}
  }else if(typeof doc?.spdxVersion==='string'&&/^SPDX-2\.[23]$/.test(doc.spdxVersion)){
    if(!Array.isArray(doc.packages)||!Array.isArray(doc.relationships))fail('SPDXの部品または関係がありません。');
    for(const p of doc.packages)addRef(p?.SPDXID);
    for(const r of doc.relationships){if(r?.relationshipType==='DEPENDS_ON')addEdge(r.spdxElementId,r.relatedSpdxElement);else if(r?.relationshipType==='DEPENDENCY_OF')addEdge(r.relatedSpdxElement,r.spdxElementId);}
  }else fail('CycloneDX 1.4–1.6 または SPDX 2.2/2.3 のJSONを指定してください。');
  const result=[...edges.values()].sort((a,b)=>pair(a.from,a.to)<pair(b.from,b.to)?-1:1);
  if(result.length<1||result.length>4096)fail('依存関係は1〜4096辺で指定してください。');
  return result;
}

export function createSnapshot(edges){
  const data=structuredClone(edges);
  if(!Array.isArray(data)||data.length<1||data.length>4096)fail('依存関係が不正です。');
  return {format:'sumi-sbom-private-snapshot',version:1,edges:data.map(e=>({...e,salt:randomBytes(16).toString('hex')})),padding:Array.from({length:2**Math.ceil(Math.log2(Math.max(2,data.length)))-data.length},()=>randomBytes(32).toString('hex'))};
}
export function materialize(snapshot){
  const s=structuredClone(snapshot);
  if(s?.format!=='sumi-sbom-private-snapshot'||s.version!==1||!Array.isArray(s.edges)||s.edges.length<1||s.edges.length>4096||s.edges.some(e=>!id(e.from)||!id(e.to)||typeof e.salt!=='string'||!/^[0-9a-f]{32}$/.test(e.salt))||!Array.isArray(s.padding)||s.padding.length!==2**Math.ceil(Math.log2(Math.max(2,s.edges.length)))-s.edges.length||s.padding.some(v=>typeof v!=='string'||!/^[0-9a-f]{64}$/.test(v))||new Set(s.edges.map(e=>pair(e.from,e.to))).size!==s.edges.length)fail('秘密スナップショットが不正です。');
  const levels=[[...s.edges.map(e=>leaf(e.from,e.to,e.salt)),...s.padding.map(x=>Buffer.from(x,'hex'))]];
  while(levels.at(-1).length>1){const last=levels.at(-1),next=[];for(let i=0;i<last.length;i+=2)next.push(node(last[i],last[i+1]));levels.push(next);}
  return {edges:s.edges,levels,root:levels.at(-1)[0].toString('hex'),depth:levels.length-1};
}
export function pathWitness(snapshot,from,to){
  const tree=materialize(snapshot);if(!id(from)||!id(to)||from===to)fail('始点と終点が不正です。');
  const previous=new Map([[from,null]]),queue=[from];
  for(let i=0;i<queue.length&&!previous.has(to);i++)for(const e of tree.edges)if(e.from===queue[i]&&!previous.has(e.to)){previous.set(e.to,e.from);queue.push(e.to);}
  if(!previous.has(to))fail('指定された依存経路が見つかりません。');
  const path=[];for(let p=to;p!==null;p=previous.get(p))path.push(p);path.reverse();
  if(path.length-1>32)fail('現在の証明は32辺以内です。');
  const idx=path.slice(0,-1).map((p,i)=>tree.edges.findIndex(e=>e.from===p&&e.to===path[i+1]));
  const siblings=[],directions=[];
  for(let cursor of idx){const ss=[],dd=[];for(let level=0;level<tree.depth;level++){ss.push([...tree.levels[level][cursor^1]]);dd.push(cursor&1);cursor>>=1;}siblings.push(ss);directions.push(dd);}
  return {length:idx.length,depth:tree.depth,witness:{vertices:path.map(p=>[...vertex(p)]),leaf_salts:idx.map(i=>[...Buffer.from(tree.edges[i].salt,'hex')]),siblings,directions,start:[...vertex(from)],end:[...vertex(to)],root:[...Buffer.from(tree.root,'hex')]}};
}
