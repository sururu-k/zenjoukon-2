import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSbom, createSnapshot, materialize, pathWitness } from '../scripts/sbom-graph.mjs';

const cdx={bomFormat:'CycloneDX',specVersion:'1.5',components:[{'bom-ref':'app'},{'bom-ref':'lib'},{'bom-ref':'sub'}],dependencies:[{ref:'app',dependsOn:['lib']},{ref:'lib',dependsOn:['sub']},{ref:'sub',dependsOn:[]}]};
test('CycloneDX dependency direction, path, root and per-snapshot randomness',()=>{
  const edges=parseSbom(cdx),snapshot=createSnapshot(edges),root=materialize(snapshot).root;
  assert.notEqual(materialize(createSnapshot(edges)).root,root);
  const path=pathWitness(snapshot,'app','sub');assert.equal(path.length,2);assert.equal(Buffer.from(path.witness.root).toString('hex'),root);
  assert.throws(()=>pathWitness(snapshot,'sub','app'));
  const tampered=structuredClone(snapshot);tampered.edges[0].salt='00'.repeat(16);assert.notEqual(materialize(tampered).root,root);
});
test('SPDX reverse relations and unknown dependencies',()=>{
  const spdx={spdxVersion:'SPDX-2.3',packages:[{SPDXID:'SPDXRef-A'},{SPDXID:'SPDXRef-B'}],relationships:[{spdxElementId:'SPDXRef-B',relatedSpdxElement:'SPDXRef-A',relationshipType:'DEPENDENCY_OF'}]};
  assert.deepEqual(parseSbom(spdx),[{from:'SPDXRef-A',to:'SPDXRef-B'}]);
  const bad=structuredClone(cdx);bad.dependencies[0].dependsOn.push('unknown');assert.throws(()=>parseSbom(bad));
});
