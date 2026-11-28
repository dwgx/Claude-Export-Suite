'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const Core=require('../src/core.cjs'),Catalog=require('../src/catalog.cjs'),Dashboard=require('../src/dashboard.cjs'),Views=require('../src/views.cjs');
const {makeZip}=require('../dist/claude-export-suite.user.js');
const hash=async b=>createHash('sha256').update(b).digest('hex');
const encoder=new TextEncoder();
const uri='https://claude.ai/api/organizations/org_fixture/chat_conversations/chat_fixture';
async function native(text,id='capture_fixture'){
 const body=encoder.encode(JSON.stringify({messages:[{id:'synthetic',text}]})),sha=await hash(body);
 const capture={id,run_id:'run_fixture',url:uri,method:'GET',status:200,complete:true,finished_at:'2026-01-01T00:00:00Z',capture_kind:'fetch',product:'legacy_chat',content_type:'application/json',bytes:body.length,sha256:sha,export_sha256:sha,integrity:'verified_capture_digest',body_base64:Buffer.from(body).toString('base64')};
 const data=JSON.stringify({format:'claude-export-suite-capture',version:1,captures:[capture],assets:[]});
 return {capture,body,zip:makeZip([{name:'capture.json',data},{name:'SHA256SUMS',data:await hash(encoder.encode(data))+'  capture.json\n'}])};
}
test('dashboard reports disjoint endpoint response totals and overlapping product batch tags explicitly',async()=>{
 const a=await native('first','a'),b=await native('second','b');
 const code={...b.capture,run_id:'r2',url:'https://claude.ai/v1/code/sessions/session_fixture/events',provenance:{context_product:'duet'},complete:false};
 const chat={...a.capture,run_id:'r1'};
 const runs=[{id:'r1',started_at:'2026-01-01',page_url:'https://claude.ai/chat/chat_fixture'},
 {id:'r2',started_at:'2026-01-02',page_url:'https://claude.ai/duet',job:{queue:[{source_capture_id:'a'}],receipts:[],issues:[],assets:[]}}];
 const rows=Catalog.catalogue(Core,runs,[chat,code],[],[],[]);
 const view=Dashboard.summarize(rows,['r2'],'r2');
 assert.equal(view.totals.batches,2);assert.equal(view.totals.responses,2);assert.equal(view.totals.incomplete,1);
 assert.equal(view.products.find(p=>p.key==='legacy_chat').responses,1);
 assert.equal(view.products.find(p=>p.key==='cloud_sessions').responses,1);
 assert.equal(view.products.find(p=>p.key==='duet').responses,0);
 assert.equal(view.products.find(p=>p.key==='duet').batches,1);
 assert.equal(view.selected.dependency_runs,1);assert.equal(view.selected.dependency_run_bytes_upper_estimate,chat.bytes);
 assert.equal(view.selected.pending,1);
 assert.equal(view.account_completeness,'unverified');
});
test('diagnostics do not serialize untrusted raw issue texts, paths, URLs, IDs or titles',()=>{
 const sensitive='PRIVATE-SYNTHETIC-CONTENT';
 const job={status:'blocked',read_count:3,queue:[{url:sensitive}],coverage:'partial',receipts:[
 {outcome:'accepted',status:200,url:sensitive},{outcome:'rejected',status:400,error:sensitive},{outcome:sensitive,status:sensitive}],
 issues:[{code:'api_version_required',message:sensitive},{code:sensitive}],assets:[{disposition:'downloaded',name:sensitive},{disposition:sensitive}],scope:sensitive};
 const model=Dashboard.summarize([{id:sensitive,products:['legacy_chat'],responses:3,bytes:10,dependencies:[],product_stats:{legacy_chat:{responses:3,bytes:10}}}],[sensitive],sensitive);
 const report=Dashboard.diagnosticReport(model,job,'0.8.0'),str=JSON.stringify(report);
 assert.ok(!str.includes(sensitive));assert.equal(report.contains_raw_content,false);
 assert.deepEqual(report.job.http,[{key:'200',count:1},{key:'400',count:1},{key:'no_response',count:1}]);
 assert.equal(report.job.accepted,1);assert.equal(report.job.queued,1);
 assert.ok(report.job.issues.some(x=>x.key==='other'));assert.equal(report.account_completeness,'unverified');
});
test('preferences fail closed to reviewed request pacing and optional derived outputs',()=>{
 assert.deepEqual(Dashboard.preferences(null),{delayMs:1000,markdown:true,jsonl:true,directAssets:true});
 assert.deepEqual(Dashboard.preferences({delayMs:1,markdown:false,jsonl:false,directAssets:false,account:'ignore'}),{delayMs:1000,markdown:false,jsonl:false,directAssets:false});
 assert.equal(Dashboard.preferences({delayMs:5000}).delayMs,5000);
});
test('raw-only and AI-only projections are explicit choices, not silent omissions',async()=>{
 const a=await native('synthetic reading content'),bundle={captures:[a.capture],assets:[]};
 const bodies=new Map([[a.capture.id,a.body]]);
 const raw=Views.buildViews(bundle,bodies,{markdown:false,jsonl:false,directAssets:false,maxAssetBytes:0});
 assert.equal(raw.markdown,'');assert.equal(raw.jsonl,'');assert.equal(raw.coverage.records,0);assert.equal(raw.coverage.omitted_records,0);
 assert.deepEqual(raw.coverage.requested,{markdown:false,jsonl:false,direct_assets:false});
 const ai=Views.buildViews(bundle,bodies,{markdown:false,jsonl:true,directAssets:false,maxAssetBytes:0});
 assert.equal(ai.markdown,'');assert.match(ai.jsonl,/synthetic reading content/);assert.equal(ai.coverage.requested.jsonl,true);
 assert.equal(bundle.captures[0].body_base64,Buffer.from(a.body).toString('base64'));
});
test('archive set keeps each verified source byte-identical and supplies an exact outer manifest',async()=>{
 const a=await native('first'),b=await native('second');const ticks=[];
 const packed=await Catalog.archiveSetEntries([a.zip,b.zip],hash,Core,(n,total)=>ticks.push([n,total]));
 const zip=makeZip(packed.entries),members=Catalog.readStoreZip(new Uint8Array(await zip.arrayBuffer()));
 assert.equal(packed.manifest.source_count,2);assert.equal(packed.manifest.account_completeness,'unverified');
 assert.deepEqual(Buffer.from(members.get('sources/source-001.zip')),Buffer.from(await a.zip.arrayBuffer()));
 assert.deepEqual(Buffer.from(members.get('sources/source-002.zip')),Buffer.from(await b.zip.arrayBuffer()));
 assert.deepEqual(ticks,[[0,2],[1,2],[2,2]]);
 const sums=new TextDecoder().decode(members.get('SHA256SUMS')).trim().split('\n');
 assert.equal(sums.length,members.size-1);
 for(const line of sums){const [digest,name]=line.split('  ');assert.equal(await hash(members.get(name)),digest);}
 // The collection must not masquerade as a single capture or be nested.
 await assert.rejects(Catalog.archiveSetEntries([a.zip,zip],hash,Core),/capture.json/);
});
test('archive set rejects corrupt bytes, bad counts and oversized selections before output',async()=>{
 const a=await native('first'),b=new Uint8Array(await a.zip.arrayBuffer());b[60]^=1;
 await assert.rejects(Catalog.archiveSetEntries([a.zip,new Blob([b])],hash,Core),/CRC|digest|mismatch/);
 await assert.rejects(Catalog.archiveSetEntries([a.zip],hash,Core),/2–8/);
 const fake={size:Catalog.MAX_SET_BYTES,arrayBuffer(){throw Error('oversize input was read');}};
 await assert.rejects(Catalog.archiveSetEntries([fake,a.zip],hash,Core),/128 MiB/);
});
