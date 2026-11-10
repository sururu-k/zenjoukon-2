import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPrivatePolicyGate } from '../scripts/private-policy-gate.mjs';

test('gate rejects unknown or reused challenges before executing',async()=>{
  let called=0;
  const gate=createPrivatePolicyGate({bb:'/nonexistent',verificationKey:Buffer.from('key'),policyCommitment:'00'.repeat(32),execute:()=>{called++;}});
  const nonce=gate.issue(), action={amount:1,destination:'01'.repeat(32),nonce,proof:Buffer.from('invalid')};
  await assert.rejects(gate.run({...action,nonce:'02'.repeat(32)}));
  await assert.rejects(gate.run(action));
  await assert.rejects(gate.run(action));
  assert.equal(called,0);
});

test('real Noir proof gates execution and rejects tampering',{skip:!process.env.SUMI_NARGO||!process.env.SUMI_BB},()=>{
  const script=fileURLToPath(new URL('../scripts/private-policy-demo.mjs',import.meta.url));
  const result=spawnSync(process.execPath,[script],{encoding:'utf8',timeout:180000,env:process.env});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/再利用と取引差し替えを拒否/);
});
