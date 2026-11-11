import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrivateDependencyTree } from '../scripts/private-dependency-tree.mjs';

test('builds witness for a path independent of insertion order',()=>{
  const [a,b,c,d,x]=['01','02','03','04','05'].map(s=>s.repeat(32));
  const tree=buildPrivateDependencyTree([{from:c,to:d},{from:x,to:a},{from:a,to:b},{from:b,to:c}]);
  const witness=tree.witness([a,b,c,d]);
  assert.deepEqual(witness.directions,[[0,1],[1,1],[0,0]]);
  assert.equal(Buffer.from(witness.root).toString('hex'),tree.root);
  assert.throws(()=>tree.witness([a,b,x,d]));
  assert.throws(()=>tree.witness([a,b,a,d]));
  assert.throws(()=>buildPrivateDependencyTree([{from:a,to:b},{from:a,to:b},{from:c,to:d}]));
});
