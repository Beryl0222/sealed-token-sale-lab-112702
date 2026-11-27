import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
test('事件资料身份、顺序与载荷完整',async()=>{
 const data=JSON.parse(await readFile('fixtures/session.json','utf8'));
 assert.equal(data.synthetic,true);
 assert.ok(Object.keys(data.entities).length);
 const ids=new Set();
 for(const [i,event] of data.events.entries()){
  assert.equal(event.sequence,i+1); assert.equal(typeof event.type,'string');
  assert.ok(event.payload&&typeof event.payload==='object');
  assert.ok(!ids.has(event.id));ids.add(event.id);
  assert.ok(Number.isFinite(Date.parse(event.observedAt)));
 }
 assert.ok(ids.size>=8);
});
test('所有JSON资料均可读取',async()=>{
 for(const name of await readdir('fixtures')){
  if(name.endsWith('.json'))assert.ok(JSON.parse(await readFile('fixtures/'+name,'utf8')));
 }
});

test('承诺与公开资料位于各自业务时间窗',async()=>{
 for(const file of ['session.json','alternative.json']){
  const j=JSON.parse(await readFile('fixtures/'+file,'utf8'));
  const s=j.entities.sale;
  for(const e of j.events){
   const at=Date.parse(e.observedAt);
   if(e.type==='commit'){assert.ok(at<=Date.parse(s.commitEnd));assert.ok(e.payload.hash);assert.equal(e.payload.price,undefined);}
   if(e.type==='reveal'){assert.ok(at>Date.parse(s.commitEnd));assert.ok(at<=Date.parse(s.revealEnd));assert.ok(e.payload.salt);}
   if(e.type==='clear')assert.ok(at>Date.parse(s.revealEnd));
  }
 }
});
