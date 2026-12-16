import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { render } from './render.mjs';

// No live service calls. Emulate just the D1 methods used in this worker.
const sql = new DatabaseSync(':memory:');
sql.exec(readFileSync(new URL('./drizzle/0000_render_quota.sql', import.meta.url), 'utf8'));
const DB = {
  prepare(text) {
    const statement=sql.prepare(text);
    let params={};
    return {
      bind(...args) { params=Object.fromEntries(args.map((x,i)=>['?'+(i+1),x]));return this; },
      run() { return {meta:statement.run(params)}; },
      first() { return statement.get(params); },
    };
  },
  batch(batch) {sql.exec('BEGIN');try{return batch.map(q=>q.run());}finally{sql.exec('COMMIT');}},
};
const origin = 'https://editor.example';
const env = {DB,IMAGE_API_KEY:'test-only',IMAGE_BASE_URL:'https://service.example/v3',
  IMAGE_MODEL:'test-model',IMAGE_TIMEOUT:'180'};
const visitor='a'.repeat(32), address='192.0.2.12';
async function request(path, data, headers={}, overrides={}) {
  const options = data === undefined ? {} : {method:'POST',body:JSON.stringify(data),
    headers:{Origin:origin, 'Content-Type':'application/json', 'X-Scene-Visitor':visitor,
             'CF-Connecting-IP':address,'Sec-Fetch-Site':'same-origin',...headers}};
  const result = await render(new Request(origin+'/api/render/'+path,options),{...env,...overrides});
  const body = await result.json();
  const raw = JSON.stringify(body);
  for (const sensitive of ['test-only','test-model','service.example','/Users/', 'originalPath', 'sourceName', 'secret-details']) {
    assert.equal(raw.includes(sensitive), false);
  }
  return {status:result.status,body};
}
assert.equal((await request('status')).body.configured,true);
assert.equal((await request('status',undefined,{},{IMAGE_API_KEY:''})).body.configured,false);
assert.equal((await request('status',undefined,{},{IMAGE_BASE_URL:'http://invalid.example'})).body.configured,false);
const {presets}=(await request('references')).body;
assert.equal(presets.length,7);
const template = {product:'rug',material:'沿用参考图',size:'2K',
  pattern_image:presets[0].image, mockup_image:presets[1].image};
let calls=0, mode='normal', resolve;
globalThis.fetch = async (url, init) => {
  calls++;
  assert.equal(url,'https://service.example/v3/images/generations');
  assert.equal(init.headers.Authorization,'Bearer test-only');
  assert.equal(init.redirect,'manual');
  const payload=JSON.parse(init.body);
  assert.equal(payload.model,'test-model');
  assert.equal(payload.image.length,2);
  assert.match(payload.prompt,/地毯/);
  assert.equal(payload.response_format,'b64_json');
  if (mode==='bad') return new Response('secret-details', {status:403});
  if (mode==='redirect') return Response.redirect('https://unsafe.example',307);
  if (mode==='unsafe') return Response.json({data:[{url:'https://unsafe.example'}]});
  if (mode==='slow') await new Promise(r=>{resolve=r;});
  return Response.json({data:[{b64_json:template.pattern_image.split(',')[1]}]});
};
for (const item of presets) {
  const preview=await request('prepare',{...template, product:item.product,material:item.material,mockup_image:item.image});
  assert.equal(preview.status,200,item.name);
}
for (const extra of [{mockup_image:'https://bad.example'},{product:'__proto__'},
    {size:'4K'},{material:'任意提示'},{prompt:'injected'},{model:'unsupported'},{image:['bad']},
    {pattern_image:'data:image/png;base64,abc'}]) {
  assert.equal((await request('generate',{...template,...extra})).status,400);
}
assert.equal((await request('generate',template,{Origin:'https://foreign.example'})).status,403);
assert.equal((await request('generate',template,{'Content-Type':'text/plain'})).status,415);
assert.equal((await request('generate',template,{'X-Scene-Visitor':'bad'})).status,400);
assert.equal((await request('generate',template,{}, {DB:undefined})).status,503);
assert.equal(calls,0);
const success=await request('generate',template);
assert.equal(success.status,200,JSON.stringify(success.body.error));
assert.equal(success.body.image_data,template.pattern_image);
assert.equal((await request('generate',template)).status,429);
assert.equal((await request('generate',template,{}, {RENDER_VISITOR_DAILY:'1'})).body.error.code,'DAILY_LIMIT');
const user2={'X-Scene-Visitor':'b'.repeat(32)};
assert.equal((await request('generate',template,user2,{RENDER_NETWORK_DAILY:'1'})).status,429);
assert.equal((await request('generate',template,user2,{RENDER_DAILY:'1'})).status,429);
assert.equal(calls,1);
mode='bad';
assert.equal((await request('generate',template,user2)).status,503);
mode='unsafe';
assert.equal((await request('generate',template,{'X-Scene-Visitor':'c'.repeat(32)})).status,502);
assert.equal(calls,3);
assert.deepEqual((await request('history')).body.records,[]);
mode='slow';
const slow=request('generate',template,{'X-Scene-Visitor':'d'.repeat(32)});
while(!resolve)await new Promise(r=>setTimeout(r,5));
assert.equal((await request('generate',template,{'X-Scene-Visitor':'e'.repeat(32)},{RENDER_CONCURRENT:'1'})).status,429);
resolve();
assert.equal((await slow).status,200);
assert.equal(calls,4);
mode='redirect';
assert.equal((await request('generate',template,{'X-Scene-Visitor':'f'.repeat(32)})).status,502);
assert.equal(calls,5);
const rows=sql.prepare('SELECT * FROM render_quota').all();
assert.equal(rows.length,5);
for(const row of rows){
  assert.equal(row.expires,0);
  assert.notEqual(row.visitor,visitor);
  assert.notEqual(row.network,address);
}
console.log('Passed: 7 samples, strict image/product checks, safe errors, isolated history, quota and concurrency.');
