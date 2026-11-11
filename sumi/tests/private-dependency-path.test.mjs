import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('private Merkle path proof verifies and rejects altered inputs', {skip:!process.env.SUMI_NARGO||!process.env.SUMI_BB},()=>{
  const script=fileURLToPath(new URL('../scripts/private-dependency-path-demo.mjs',import.meta.url));
  const result=spawnSync(process.execPath,[script],{encoding:'utf8',timeout:240000,env:process.env});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/公開条件の改変と中間ノードの差し替えを拒否/);
});
