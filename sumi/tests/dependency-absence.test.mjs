import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('ZK dependency non-reachability rejects a modified query and a transitive path', {skip:!process.env.SUMI_NARGO||!process.env.SUMI_BB},()=>{
  const script=fileURLToPath(new URL('../scripts/dependency-absence-demo.mjs',import.meta.url));
  const result=spawnSync(process.execPath,[script],{encoding:'utf8',timeout:180000,env:process.env});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/照会条件の改変と、指定ノードへの間接依存を拒否/);
});
