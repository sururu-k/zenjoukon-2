import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,writeFile,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('SBOM snapshot, private proof and independently checked root', {skip:!process.env.SUMI_NARGO||!process.env.SUMI_BB,timeout:240000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'sumi-sbom-test-')),script=fileURLToPath(new URL('../scripts/sbom-proof.mjs',import.meta.url));
  const exec=args=>spawnSync(process.execPath,[script,...args],{encoding:'utf8',timeout:180000,env:{...process.env,SUMI_SBOM_PASSWORD:'fictional-test-password'}});
  try{
    const f=n=>join(dir,n), middle='confidential-intermediate-library-example', sbom={bomFormat:'CycloneDX',specVersion:'1.5',components:[{'bom-ref':'app'},{'bom-ref':middle},{'bom-ref':'lib'}],dependencies:[{ref:'app',dependsOn:[middle]},{ref:middle,dependsOn:['lib']}]};
    await writeFile(f('bom'),JSON.stringify(sbom));
    let r=exec(['snapshot',f('bom'),f('snapshot'),f('root')]);assert.equal(r.status,0,r.stderr);
    const encrypted=await readFile(f('snapshot'),'utf8');assert.equal(encrypted.includes(middle),false);
    r=exec(['prove',f('snapshot'),'app','lib',f('proof')]);assert.equal(r.status,0,r.stderr);
    const proof=JSON.parse(await readFile(f('proof'),'utf8'));assert.equal(proof.length,2);assert.equal(JSON.stringify(proof).includes(middle),false);
    r=exec(['verify',f('proof'),f('root'),'app','lib']);assert.equal(r.status,0,r.stderr);
    assert.notEqual(exec(['verify',f('proof'),f('root'),'app',middle]).status,0);
    const root=JSON.parse(await readFile(f('root'),'utf8'));root.root='00'.repeat(32);await writeFile(f('wrong-root'),JSON.stringify(root));
    assert.notEqual(exec(['verify',f('proof'),f('wrong-root'),'app','lib']).status,0);
    const bytes=Buffer.from(proof.proof,'base64');bytes[0]^=1;proof.proof=bytes.toString('base64');await writeFile(f('wrong-proof'),JSON.stringify(proof));
    assert.notEqual(exec(['verify',f('wrong-proof'),f('root'),'app','lib']).status,0);
    assert.notEqual(exec(['prove',f('snapshot'),'lib','app',f('missing')]).status,0);
  }finally{await rm(dir,{recursive:true,force:true});}
});
