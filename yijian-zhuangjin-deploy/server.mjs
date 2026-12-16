import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGzip, gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { render } from './render.mjs';

const editor = readFileSync(new URL('./public/index.html', import.meta.url));
const compressedEditor = gzipSync(editor, {level: 9});
const etag = 'W/"' + createHash('sha256').update(editor).digest('hex').slice(0,32) + '"';
const schema = readFileSync(new URL('./drizzle/0000_render_quota.sql', import.meta.url),'utf8');
const api = new Map([
  ['/api/render/status', 'GET'], ['/api/render/references', 'GET'], ['/api/render/history', 'GET'],
  ['/api/render/generate', 'POST'], ['/api/render/prepare', 'POST'],
  ['/api/render/result', 'POST'],
]);
const baseHeaders = {
  'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer',
  'Permissions-Policy':'camera=(), microphone=(), geolocation=()',
  'X-Frame-Options':'DENY', 'Content-Security-Policy':"frame-ancestors 'none'",
  'Cache-Control':'no-store', Vary:'Accept-Encoding',
};

function quotaDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(resolve(path)), {recursive:true,mode:0o700});
  const sql = new DatabaseSync(path);
  sql.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
  sql.exec(schema.replace(/^CREATE TABLE /,'CREATE TABLE IF NOT EXISTS '));
  const check = sql.prepare('SELECT 1 FROM render_quota LIMIT 1');
  return {
    prepare(text) {
      const statement = sql.prepare(text);
      let params = {};
      return {
        bind(...args) {
          params=Object.fromEntries(args.map((value,i)=>['?'+(i+1),value]));
          return this;
        },
        first() { return statement.get(params); },
        run() { return {meta:statement.run(params)}; },
      };
    },
    batch(statements) {
      sql.exec('BEGIN IMMEDIATE');
      try {
        const results=statements.map(statement=>statement.run());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
    check() { check.get(); },
    close() { sql.close(); },
  };
}

function originFromConfig(value) {
  if (!value) return '';
  const url=new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname!=='/' ||
      (url.protocol!=='https:' && !(url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) {
    throw new Error('Invalid PUBLIC_ORIGIN');
  }
  return url.origin;
}
function localOrigin(req) {
  if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return '';
  // Local development only. Never construct an upstream URL from Host.
  for (const host of ['127.0.0.1','localhost','[::1]']) {
    const url=new URL('http://' + host + ':' + req.socket.localPort);
    if (req.headers.host===url.host) return url.origin;
  }
  return '';
}
function addressFor(req, proxies) {
  const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (proxies.has(peer)) {
    const real = req.headers['x-real-ip'];
    if (typeof real==='string' && isIP(real)) return real;
  }
  return peer;
}
function acceptsGzip(req) {
  return (req.headers['accept-encoding'] || '').split(',').some(token => {
    const [coding, quality='q=1']=token.toLowerCase().trim().split(/\s*;\s*/);
    return coding==='gzip' && /^q=/.test(quality) && Number(quality.slice(2))>0;
  });
}

export function makeApp(settings={}) {
  const studioHost = String(settings.STUDIO_HOST || '').trim().toLowerCase();
  const studio = /^[a-z0-9][a-z0-9-]+\.ms\.show$/.test(studioHost) ? 'https://'+studioHost : '';
  const origin = originFromConfig(settings.PUBLIC_ORIGIN || settings.RENDER_EXTERNAL_URL || studio);
  const siteStudio = origin.endsWith('.ms.show');
  const proxies = new Set((settings.TRUSTED_PROXY_IPS || '').split(',').map(s=>s.trim()).filter(Boolean));
  for (const address of proxies) if (!isIP(address)) throw Error('Invalid TRUSTED_PROXY_IPS');
  const DB = quotaDatabase(settings.SQLITE_PATH || './data/quota.sqlite');
  const runtime = {DB, jobs:new Map()};
  for (const key of ['IMAGE_API_KEY','IMAGE_BASE_URL','IMAGE_MODEL','IMAGE_TIMEOUT','QUOTA_URL','QUOTA_SECRET',
        'RENDER_DAILY','RENDER_VISITOR_DAILY','RENDER_NETWORK_DAILY','RENDER_CONCURRENT']) {
    runtime[key]=settings[key];
  }

  async function handle(req,res) {
    const method = req.method;
    const path = req.url.split('?')[0];
    const gzip = acceptsGzip(req);
    for (const [key,value] of Object.entries(baseHeaders)) res.setHeader(key,value);
    if (siteStudio) {
      res.removeHeader('X-Frame-Options');
      res.setHeader('Content-Security-Policy', 'frame-ancestors https://modelscope.cn https://www.modelscope.cn');
    }
    function error(status,message) {
      res.writeHead(status, {'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify({ok:false,error:{message}}));
    }
    if (path==='/healthz') {
      if (!['GET','HEAD'].includes(method)) return error(405,'请求方式不支持。');
      DB.check();
      res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});
      return res.end('{"ok":true}');
    }
    if (path==='/favicon.ico') return res.writeHead(204).end();
    if (['/','/index.html','/Yijianzhuangjin.html'].includes(path)) {
      if (!['GET','HEAD'].includes(method)) return error(405,'请求方式不支持。');
      res.setHeader('ETag',etag);
      res.setHeader('Cache-Control','public, max-age=0, must-revalidate');
      if (req.headers['if-none-match']===etag) return res.writeHead(304).end();
      const bytes=gzip?compressedEditor:editor;
      if (gzip) res.setHeader('Content-Encoding','gzip');
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Length':bytes.length});
      return res.end(method==='HEAD'?undefined:bytes);
    }
    // No filesystem fallback, path resolution, static directory listing or arbitrary proxy.
    if (!api.has(path)) return error(404,'页面不存在。');
    if (method!==api.get(path)) return error(405,'请求方式不支持。');
    const site = origin || (settings.NODE_ENV==='production' ? '' : localOrigin(req));
    if (method==='POST') {
      if (!site || req.headers.origin!==site) return error(403,'请从创作台发起请求。');
      if (Number(req.headers['content-length'])>10*1024*1024) return error(413,'图片过大，请换用较小的参考图。');
      if (req.headers['content-encoding']) return error(415,'不支持压缩请求。');
    }
    // Only copy necessary browser headers. Replace client-provided IP headers unconditionally.
    const headers = new Headers();
    for (const key of ['origin','sec-fetch-site','content-type','content-length','x-scene-visitor','prefer']) {
      if (req.headers[key]!==undefined) headers.set(key,req.headers[key]);
    }
    headers.set('CF-Connecting-IP',addressFor(req,proxies));
    let result;
    if (path==='/api/render/result') {
      if (headers.get('sec-fetch-site') && headers.get('sec-fetch-site')!=='same-origin') return error(403,'请从创作台发起请求。');
      let payload='';
      for await (const chunk of req) {
        if (payload.length+chunk.length>160) return error(413,'生成记录无效。');
        payload+=chunk.toString('utf8');
      }
      let ticket,received;
      try {({ticket,received}=JSON.parse(payload));} catch {}
      const record=typeof ticket==='string' && runtime.jobs.get(ticket);
      if (!record || record.visitor!==headers.get('x-scene-visitor')) return error(404,'生成记录已过期。');
      if (!record.reply) {
        res.writeHead(202,{'Content-Type':'application/json; charset=utf-8'});
        return res.end('{"ok":true}');
      }
      if (received===true && record.transfers) {
        runtime.jobs.delete(ticket);
        return res.writeHead(204).end();
      }
      // A mobile connection can drop during the download. Allow at most
      // two repeat reads by the same visitor within the original expiry.
      record.transfers=(record.transfers||0)+1;
      if (!record.reply.ok || record.transfers>=3) {
        runtime.jobs.delete(ticket);
        result=record.reply;
      } else {
        result=record.reply.clone();
      }
    } else {
      const init = {headers,method};
      if (method==='POST') Object.assign(init,{body:req,duplex:'half'});
      const request = new Request((site || 'https://not-configured.invalid') + path,init);
      result=await render(request,site?runtime:{DB});
    }
    const compress=gzip && result.status===200 && ['/api/render/references','/api/render/generate','/api/render/result'].includes(path);
    for (const [key,value] of result.headers) res.setHeader(key,value);
    if (compress) res.setHeader('Content-Encoding','gzip');
    res.writeHead(result.status);
    if (!result.body) return res.end();
    const body=Readable.fromWeb(result.body);
    if (compress) await pipeline(body,createGzip({level:4}),res);
    else await pipeline(body,res);
  }
  const server=createServer({headersTimeout:15000,requestTimeout:120000},(req,res)=>{
    handle(req,res).catch(()=>{
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(503,{'Content-Type':'application/json; charset=utf-8'});
      res.end('{"ok":false,"error":{"message":"服务暂时不可用。"}}');
    });
  });
  // requestTimeout bounds the upload. This longer timeout covers the generation wait.
  server.setTimeout(360000);
  server.keepAliveTimeout=10000;
  server.on('close',()=>DB.close());
  return server;
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const fail=()=>{ console.error('启动失败，请检查端口、站点地址和数据目录权限。');process.exit(1); };
  try {
    const port=Number(process.env.PORT || 8080);
    const host=process.env.HOST || (process.env.PORT || process.env.NODE_ENV==='production' ? '0.0.0.0' : '127.0.0.1');
    const server=makeApp(process.env);
    server.on('error',fail);
    server.listen(port,host,()=>console.log('服务已就绪，监听端口',server.address().port));
    for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>server.close());
  } catch {fail();}
}
