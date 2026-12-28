import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCatalog,eligible } from '../src/supplements.js';

test('bracket IDs and URLs attach to the preceding lecture',()=>{
  const [a,b]=parseCatalog('https://example.org/a\n[ -txKSRn0qeA, https://www.youtube.com/playlist?list=PL123456789ABC ]\nhttps://example.org/b');
  assert.deepEqual(a.extras.map(i=>i.list),[false,true]);
  assert.equal(b.extras.length,0);
});
test('playlist cutoff is inclusive and rejects ambiguous upload times',()=>{
  const parent={timestamp:Date.UTC(2022,8,7,14)/1000};
  assert.equal(eligible(parent,parent),true);
  assert.equal(eligible({timestamp:parent.timestamp+1},parent),false);
  assert.equal(eligible({upload_date:'20220906'},parent),true);
  assert.throws(()=>eligible({upload_date:'20220907'},parent),/Exact upload time/);
});
