import assert from 'node:assert/strict';
import { request as http } from 'node:http';
import { once } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeApp } from './server.mjs';

const directory=mkdtempSync(join(tmpdir(),'zj-offline-'));
const site='https://editor.example';
const settings={
  NODE_ENV:'production', PUBLIC_ORIGIN:site, SQLITE_PATH:join(directory,'quota.sqlite'),
  IMAGE_API_KEY:'demo-key-test-only', IMAGE_BASE_URL:'https://provider.example/v3',IMAGE_MODEL:'demo-model',
  RENDER_NETWORK_DAILY:'1',
};
const html=readFileSync(new URL('./public/index.html',import.meta.url));
let server, calls=0, releaseImage;
async function start(options={}) {
  server=makeApp({...settings,...options});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
}
async function stop() {
  const closed=once(server,'close');
  server.close();
  await closed;
  server=null;
}
function request(path,headers={},payload,method=payload?'POST':'GET') {
  return new Promise((resolve,reject)=>{
    const req=http({host:'127.0.0.1',port:server.address().port,path,method,headers,agent:false},res=>{
      const chunks=[];
      res.on('error',reject);
      res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>{
        const bytes=Buffer.concat(chunks);
        const raw=bytes.length && res.headers['content-encoding']==='gzip'?gunzipSync(bytes):bytes;
        const text=raw.toString();
        for(const key of ['demo-key-test-only','provider.example','demo-model','quota.sqlite','/Users/']){
          assert.equal(text.includes(key),false);
        }
        resolve({status:res.statusCode,headers:res.headers,raw,json:()=>JSON.parse(text)});
      });
    });
    req.on('error',reject);
    req.end(payload?JSON.stringify(payload):undefined);
  });
}
const headers={Origin:site,'Sec-Fetch-Site':'same-origin','Content-Type':'application/json',
  'X-Scene-Visitor':'1'.repeat(32),'Accept-Encoding':'gzip','CF-Connecting-IP':'198.51.100.11'};
const other={...headers,'X-Scene-Visitor':'2'.repeat(32),'CF-Connecting-IP':'198.51.100.12',
  'X-Real-IP':'198.51.100.12','X-Forwarded-For':'198.51.100.12'};
globalThis.fetch=async(url,init)=>{
  calls++;
  assert.equal(url,'https://provider.example/v3/images/generations');
  assert.equal(init.headers.Authorization,'Bearer demo-key-test-only');
  const data=JSON.parse(init.body);
  if (calls===3) await new Promise(resolve=>{releaseImage=resolve});
  return Response.json({data:[{b64_json:data.image[0].split(',')[1]}]});
};
try{
  await start();
  assert.equal((await request('/healthz')).json().ok,true);
  const home=await request('/?scan=1',{'Accept-Encoding':'gzip'});
  assert.equal(home.status,200);
  assert.equal(home.headers['content-encoding'],'gzip');
  assert.ok(home.raw.equals(html));
  assert.ok(!(await request('/',{'Accept-Encoding':'gzip;q=0'})).headers['content-encoding']);
  assert.equal((await request('/',{'If-None-Match':home.headers.etag})).status,304);
  assert.equal((await request('/',{},undefined,'HEAD')).raw.length,0);
  for(const path of ['/.env','/.git/config','/render.mjs','/data/quota.sqlite','/public/index.html',
      '/server.mjs','/..%2f.env','/../.env','//etc/passwd','/output/generated.png','/api/render/status/../.env']){
    assert.equal((await request(path)).status,404);
  }
  assert.equal((await request('/api/render/status')).json().configured,true);
  const refs=await request('/api/render/references',{'Accept-Encoding':'gzip'});
  assert.equal(refs.headers['content-encoding'],'gzip');
  const {presets}=refs.json();
  const sample={product:'rug',material:'羊毛',size:'2K',pattern_image:presets[1].image,mockup_image:presets[0].image};
  const generate='/api/render/generate';
  assert.equal((await request(generate,{...headers,Origin:'https://evil.example',Host:'evil.example',
    'X-Forwarded-Host':'evil.example','X-Forwarded-Proto':'https'},sample)).status,403);
  assert.equal((await request(generate,{...headers,'Sec-Fetch-Site':'cross-site'},sample)).status,403);
  assert.equal((await request(generate,{...headers,'Content-Type':'text/plain'},sample)).status,415);
  assert.equal((await request(generate,headers,{...sample,model:'foreign'})).status,400);
  assert.equal((await request('/api/render/prepare',headers,sample)).status,200);
  assert.equal(calls,0);
  const result=await request(generate,headers,sample);
  assert.equal(result.status,200);
  assert.equal(result.headers['content-encoding'],'gzip');
  assert.equal(result.json().image_data===sample.pattern_image,true);
  assert.equal(calls,1);
  // An untrusted client cannot bypass address quotas by sending forwarding headers.
  assert.equal((await request(generate,other,sample)).status,429);
  await stop();
  await start();
  assert.equal((await request(generate,other,sample)).status,429);
  assert.equal(calls,1);
  await stop();
  await start({TRUSTED_PROXY_IPS:'127.0.0.1'});
  assert.equal((await request(generate,other,sample)).status,200);
  assert.equal(calls,2);
  await stop();
  await start({PUBLIC_ORIGIN:''});
  assert.equal((await request('/api/render/status')).json().configured,false);
  assert.equal((await request(generate,headers,sample)).status,403);
  assert.equal(calls,2);
  await stop();
  await start({PUBLIC_ORIGIN:'',RENDER_EXTERNAL_URL:site,SQLITE_PATH:':memory:'});
  const resultPath='/api/render/result';
  const queued=await request(generate,{...headers,Prefer:'respond-async'},sample);
  assert.equal(queued.status,202);
  const {ticket}=queued.json();
  assert.match(ticket,/^[0-9a-f]{48}$/);
  assert.equal((await request(resultPath,headers,{ticket})).status,202);
  assert.equal((await request(resultPath,other,{ticket})).status,404);
  assert.equal((await request(resultPath,{...headers,Origin:'https://other.example'},{ticket})).status,403);
  assert.equal((await request(resultPath,headers,{ticket:'x'.repeat(512)})).status,413);
  releaseImage();
  const ready=await request(resultPath,headers,{ticket});
  assert.equal(ready.status,200);
  assert.ok(ready.json().image_data===sample.pattern_image);
  assert.equal((await request(resultPath,other,{ticket,received:true})).status,404);
  assert.equal((await request(resultPath,headers,{ticket})).json().image_data===sample.pattern_image,true);
  assert.equal((await request(resultPath,headers,{ticket,received:true})).status,204);
  assert.equal((await request(resultPath,headers,{ticket})).status,404);
  assert.equal(calls,3);
  await stop();
  await start({PUBLIC_ORIGIN:'',STUDIO_HOST:'demo-example.ms.show',SQLITE_PATH:':memory:'});
  assert.equal((await request('/api/render/status')).json().configured,true);
  assert.equal((await request('/api/render/prepare',{...headers,Origin:'https://demo-example.ms.show'},sample)).status,200);
  console.log('Passed HTTP routes, gzip, cache, origin, SQLite, proxy trust, asynchronous result retries and acknowledgement, container origins.');
}finally{ if(server)await stop(); }
