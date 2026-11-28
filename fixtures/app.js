'use strict';
// This file belongs to the local synthetic service, never the production bundle.
const out=document.getElementById('status'),results=document.getElementById('results');
const evidence={format:'claude-suite-fixture-verification',version:1,synthetic_only:true,real_account_tested:false,started_at:new Date().toISOString(),checks:[]};
let cspViolations=0;
document.addEventListener('securitypolicyviolation',()=>cspViolations++);
function report(name,passed,detail){const row={name,passed,detail};evidence.checks.push(row);const div=document.createElement('div');div.className='result';const strong=document.createElement('strong');strong.textContent=passed?'PASS':'FAIL';div.append(strong,document.createTextNode(name+' — '+detail));results.appendChild(div);return passed;}
function say(text){out.textContent=text;}
async function sha(bytes){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');}
function openDb(name,version,upgrade){return new Promise((resolve,reject)=>{const r=indexedDB.open(name,version);r.onupgradeneeded=()=>upgrade?.(r.result);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
async function allRows(db,name){return new Promise((resolve,reject)=>{const tx=db.transaction(name),r=tx.objectStore(name).getAll();tx.oncomplete=()=>resolve(r.result);tx.onerror=()=>reject(tx.error);});}
async function putProof(db,key,value){return new Promise((resolve,reject)=>{const tx=db.transaction('proofs','readwrite');tx.objectStore('proofs').put({id:key,...value});tx.oncomplete=resolve;tx.onerror=tx.onabort=()=>reject(tx.error);});}
async function getProof(db,key){return new Promise((resolve,reject)=>{const tx=db.transaction('proofs'),r=tx.objectStore('proofs').get(key);tx.oncomplete=()=>resolve(r.result);tx.onerror=()=>reject(tx.error);});}

document.getElementById('seed').addEventListener('click',async()=>{
  say('正在从本机装入六种产品的合成响应…');
  const routes=[
    '/api/organizations',
    '/api/organizations/org_fixture/chat_conversations_v2?limit=2&offset=0&archived=false',
    '/v1/code/sessions?limit=50&omit_bound_device=true',
    '/v1/code/sessions/session_fixture_main/events?limit=20&sort_order=desc&exclude_types=tool_progress',
    '/v1/code/channels',
    '/v1/code/aibo/channels/chan_fixture/tasks',
    '/api/organizations/org_fixture/projects_v2?limit=30&offset=0&is_archived=false',
    '/api/frame/artifacts?limit=30&org=org_fixture',
    '/v1/code/triggers?limit=30&exclude_tags=fixture',
    '/v1/code/webhook-triggers',
    '/v1/design/projects?page_size=30'
  ];
  try {for(const route of routes){const response=await fetch(route);if(!response.ok)throw new Error('Fixture HTTP '+response.status);await response.arrayBuffer();}say('六类样本已载入。展开右下角 Claude Export，点击“收集历史”。整个过程只访问本机服务。');}
  catch(error){say('载入失败：'+error.message);}
});

document.getElementById('audit').addEventListener('click',async()=>{
  say('正在核对真实 IndexedDB 中的采集、断点和字节…');
  try {
    const db=await openDb('claude-export-suite-v1',3);
    const [runs,captures,chunks]=await Promise.all(['runs','captures','chunks'].map(name=>allRows(db,name)));db.close();
    const current=runs.sort((a,b)=>String(b.started_at).localeCompare(String(a.started_at)))[0];
    const jobs=current?.jobs||(current?.job?[current.job]:[]),job=current?.job;
    const currentLocal=captures.filter(x=>x.run_id===current?.id);
    const needed=new Set();
    for(const j of jobs){
      for(const r of j.receipts||[])if(r.capture_id)needed.add(r.capture_id);
      for(const q of j.queue||[])if(q.source_capture_id)needed.add(q.source_capture_id);
      for(const a of j.assets||[])for(const k of ['source_capture_id','capture_id','body_capture_id','metadata_capture_id'])if(a[k])needed.add(a[k]);
    }
    const local=captures.filter(x=>x.run_id===current?.id||needed.has(x.id));
    const absent=[...needed].filter(id=>!local.some(c=>c.id===id));
    const products=[...new Set(local.map(x=>x.product))];
    report('历史断点引用存在',absent.length===0,needed.size+' explicit references; '+absent.length+' absent; '+(local.length-currentLocal.length)+' prior captures');
    report('六类产品共用采集器',['legacy_chat','cloud_sessions','duet','projects','artifacts','scheduled'].every(x=>products.includes(x)),products.join(', '));
    let valid=0;const bodies=new Map(),verified=new Set();
    for(const capture of local){
      const parts=chunks.filter(x=>x.capture_id===capture.id).sort((a,b)=>a.sequence-b.sequence);
      const size=parts.reduce((n,x)=>n+x.bytes.byteLength,0),bytes=new Uint8Array(size);let offset=0;
      for(const part of parts){bytes.set(new Uint8Array(part.bytes),offset);offset+=part.bytes.byteLength;}
      const digest=await sha(bytes);
      if(size===capture.bytes&&parts.every((x,i)=>x.sequence===i)&&(!capture.sha256||digest===capture.sha256)){valid++;if(capture.complete&&capture.sha256===digest)verified.add(capture.id);}
      try{bodies.set(capture.id,JSON.parse(new TextDecoder().decode(bytes)));}catch(_){}
    }
    report('已存片段与元数据一致',valid===local.length,valid+'/'+local.length+' responses');
    const trees=[...bodies.values()].filter(x=>Array.isArray(x.chat_messages));
    report('Sibling 分支与未知块保留',trees.length>0&&trees.every(t=>t.chat_messages.length===3&&JSON.stringify(t).includes('future_card')),trees.length+' raw conversation trees');
    const empty=job?.receipts?.filter(r=>r.kind==='events'&&r.items===0&&r.next_url);
    report('空页有 cursor 仍继续',!!empty?.length&&empty.every(r=>job.receipts.some(next=>next.url===r.next_url&&next.outcome==='accepted')),(empty?.length||0)+' empty pages retained and continued');
    report('本轮队列结束且保留覆盖状态',!!job&&!job.queue.length&&['unverified','partial'].includes(job.coverage),job?job.status+' / '+job.coverage:'no job');
    const assets=jobs.flatMap(j=>j.assets||[]),downloaded=assets.filter(a=>a.disposition==='downloaded');
    report('资产指向实际字节',downloaded.length>0&&downloaded.every(a=>local.some(c=>c.id===a.body_capture_id&&a.body_capture_id===a.capture_id&&c.capture_kind==='asset'&&verified.has(c.id)&&c.sha256===a.sha256&&c.bytes===a.byte_length)),downloaded.filter(a=>local.some(c=>c.id===a.body_capture_id&&a.body_capture_id===a.capture_id&&c.capture_kind==='asset'&&verified.has(c.id)&&c.sha256===a.sha256&&c.bytes===a.byte_length)).length+'/'+downloaded.length+' asset byte references verified');
    report('无第三方网络连接尝试',cspViolations===0,'CSP connect-src self; violations='+cspViolations);
    evidence.collector={run_id:current?.id,captures:local.length,current_captures:currentLocal.length,dependency_captures:local.length-currentLocal.length,products,jobs:(current?.jobs||[]).length,assets:assets.length,downloaded:downloaded.length};
    say('采集检查结束。请查看 PASS / FAIL；真实账号完整性依然未验收。');
  } catch(error){report('采集检查执行',false,error.message);say(error.message);}
});

async function fixtureIO(scope,signal){
  const db=await openDb('claude-suite-fixture-proofs',1,db=>db.createObjectStore('proofs',{keyPath:'id'}));
  let calls=0;
  async function read(url,{signal:requestSignal}={}){
    if(new URL(url).origin!==location.origin)throw new Error('Fixture refuses external origin');
    calls++;
    const response=await fetch(url,{signal:requestSignal,redirect:'error',credentials:'omit'}),bytes=new Uint8Array(await response.arrayBuffer());
    const id='fixture-'+crypto.randomUUID(),digest=await sha(bytes);
    const proof={url:response.url,status:response.status,complete:true,bytes:bytes.buffer,sha256:digest};
    await putProof(db,id,proof);
    let body=null;try{body=JSON.parse(new TextDecoder().decode(bytes));}catch(_){}
    return {captureId:id,url:response.url,status:response.status,complete:true,persisted:true,body,retryAfter:response.headers.get('retry-after'),byte_length:bytes.length,sha256:digest,content_type:response.headers.get('content-type')||''};
  }
  const io={scope,signal,read,checkpoint:job=>putProof(db,'job-'+job.id,{job}),
    sleep:(ms,signal)=>new Promise(resolve=>{const timer=setTimeout(resolve,ms);signal?.addEventListener('abort',()=>{clearTimeout(timer);resolve();},{once:true});}),
    verifyReceipt:async receipt=>{
      const proof=await getProof(db,receipt.capture_id);if(!proof)return false;
      const bytes=new Uint8Array(proof.bytes);
      if(proof.url!==receipt.url||(receipt.status!==undefined&&proof.status!==receipt.status)||(typeof receipt.complete_response==='boolean'&&proof.complete!==receipt.complete_response)||(receipt.sha256&&receipt.sha256!==proof.sha256)||(receipt.byte_length!==undefined&&receipt.byte_length!==bytes.length)||await sha(bytes)!==proof.sha256)return false;
      return receipt.outcome==='accepted'?{verified:true,body:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))}:true;
    },
    asset:async(asset,opts)=>{const r=await read(asset.source_url,opts);if(r.status<200||r.status>=300)throw new Error('Asset HTTP '+r.status);return{...r,disposition:'downloaded',capture_id:r.captureId,body_capture_id:r.captureId,bytes:r.byte_length,original_verified:false};}};
  return {io,calls:()=>calls,close:()=>db.close()};
}

document.getElementById('adversarial').addEventListener('click',async()=>{
  const button=document.getElementById('adversarial');button.disabled=true;say('使用本机 HTTP 和 IndexedDB 检验空页、循环、登录失效、限流和取消…');
  const C=window.FixtureCore;
  async function run(name,id,assertion,setup){
    const controller=new AbortController(),f=await fixtureIO('org_fixture',controller.signal);
    const job=C.createJob([{url:location.origin+'/v1/code/sessions/'+id+'/events?limit=150&sort_order=asc',evidence:'synthetic_fixture'}],{id:crypto.randomUUID(),scope:'org_fixture',followDetails:false,delayMs:750,maxRetries:0});
    try{setup?.(controller);await C.runJob(job,f.io);report(name,assertion(job,f.calls()),job.status+'; reads='+f.calls()+'; gaps='+job.issues.length);}
    catch(error){report(name,false,error.message);}finally{f.close();}
  }
  try{
    await run('真实 HTTP：空页继续','session_fixture_main',job=>job.read_count===3&&!job.queue.length&&job.receipts.some(r=>r.items===0&&r.next_url));
    await run('真实 HTTP：游标循环明确停下','session_fixture_loop',job=>job.issues.some(i=>i.code==='cursor_cycle')&&job.coverage==='partial');
    await run('真实 HTTP：401 停止后续读取','session_fixture_auth',(job,calls)=>job.status==='auth_required'&&calls===1&&job.queue.length===1);
    await run('真实 HTTP：Retry-After 不截短','session_fixture_rate',(job,calls)=>job.status==='rate_limited'&&calls===1&&job.not_before>Date.now()+100000);
    await run('真实 HTTP：取消保留断点','session_fixture_slow',job=>job.status==='paused'&&job.queue.length===1,c=>setTimeout(()=>c.abort(),100));
    say('失败与恢复验收结束。所有数据来自合成服务；这不替代 Claude 账号验收。');
  }finally{button.disabled=false;}
});

document.getElementById('report').addEventListener('click',()=>{
  evidence.finished_at=new Date().toISOString();evidence.all_recorded_checks_pass=evidence.checks.length>0&&evidence.checks.every(x=>x.passed);
  const blob=new Blob([JSON.stringify(evidence,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');
  a.href=url;a.download='claude-suite-browser-fixture-verification.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),30000);
});
