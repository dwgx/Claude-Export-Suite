'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const Core=require('../src/core.cjs'),Catalog=require('../src/catalog.cjs');
const {makeZip}=require('../dist/claude-export-suite.user.js');
const hash=async b=>createHash('sha256').update(b).digest('hex');
const enc=new TextEncoder();
const A='https://claude.ai/api/organizations/org_fixture/chat_conversations/chat_fixture';
const B=A.replace('org_fixture','org_other');
const U='https://claude.ai/v1/code/sessions/session_fixture/events?limit=150&sort_order=asc';
const DATE='2026-01-01T00:00:00Z';
const body=enc.encode('synthetic response');
async function capture(id,run,url=A,bytes=body,extra={}){
  const sha256=await hash(bytes);
  return {id,run_id:run,url,method:'GET',status:200,complete:true,finished_at:DATE,capture_kind:'fetch',bytes:bytes.length,sha256,export_sha256:sha256,integrity:'verified_capture_digest',body_base64:Buffer.from(bytes).toString('base64'),...extra};
}
async function nativeZip(captures,extra=[],alter){
  const entries=[{name:'capture.json',data:JSON.stringify({format:'claude-export-suite-capture',version:1,captures})},...extra];
  let sums='';
  for(const e of entries)sums+=await hash(typeof e.data==='string'?enc.encode(e.data):e.data)+'  '+e.name+'\n';
  if(alter)alter(entries);
  entries.push({name:'SHA256SUMS',data:sums});
  return new Uint8Array(await makeZip(entries).arrayBuffer());
}
const run=(id,job=null)=>({id,started_at:DATE,page_url:'https://claude.ai/duet',...(job?{job}:{})});

test('native archive receipt requires actual ZIP and raw-body SHA verification',async()=>{
  const c=await capture('cap_a','run_a');
  const bytes=await nativeZip([c],[{name:'readable/transcript.md',data:'synthetic'}]);
  const v=await Catalog.verifyBackup(bytes,hash,Core);
  assert.equal(v.members_verified,2);assert.equal(v.responses_verified,1);
  assert.equal(v.receipt.version,2);assert.equal(v.receipt.equivalent.length,1);
  assert.equal(v.account_completeness,'unverified');
  assert.ok(!JSON.stringify(v.receipt).includes(A));
  await assert.rejects(Catalog.verifyBackup(await nativeZip([c],[],entries=>entries[0].data+=' '),hash,Core),/digest mismatch/);
  const bad={...c,body_base64:Buffer.from('synthetic responsf').toString('base64')};
  await assert.rejects(Catalog.verifyBackup(await nativeZip([bad]),hash,Core),/Capture digest mismatch/);
});
test('native archive parser rejects hidden data and local/central discrepancy',async()=>{
  const bytes=await nativeZip([await capture('cap_a','run_a')]);
  const hidden=new Uint8Array(bytes.length+1);hidden.set(bytes);hidden[bytes.length]=0;
  assert.throws(()=>Catalog.readStoreZip(hidden),/ZIP/);
  const bad=bytes.slice();bad[14]^=1;
  assert.throws(()=>Catalog.readStoreZip(bad),/local\/central/);
  const wrong=bytes.slice();wrong[8]=8;
  assert.throws(()=>Catalog.readStoreZip(wrong),/local\/central/);
});
test('equal scoped raw content recognized across runs, changes or foreign workspaces not skipped',async()=>{
  const old=await capture('old_cap','old_run');
  const imported=(await Catalog.verifyBackup(await nativeZip([old]),hash,Core)).receipt;
  const same=await capture('same_cap','same_run');
  const changed=await capture('changed_cap','changed_run',A,enc.encode('updated conversation'));
  const foreign=await capture('foreign_cap','foreign_run',B);
  const unbound=await capture('unbound_cap','unbound_run',U);
  const rows=[old,same,changed,foreign,unbound];
  const keys=await Catalog.equivalentKeys(Core,rows,[imported],hash);
  const catalog=Catalog.catalogue(Core,rows.map(c=>run(c.run_id)),rows,[],[],[imported],keys);
  const get=id=>catalog.find(r=>r.id===id);
  assert.equal(get('old_run').backed,1);
  assert.equal(get('same_run').response_state,'previously_verified_bytes');
  assert.equal(get('same_run').equal_scoped,1);
  for(const id of ['changed_run','foreign_run','unbound_run'])assert.equal(get(id).response_state,'new_or_changed');
  assert.equal(get('unbound_run').scope_state,'unbound');
  const plan=Catalog.suggest(catalog,{currentRun:'current',scope:'org_fixture',changedOnly:true});
  assert.deepEqual(plan.selected,['changed_run']);
  assert.equal(plan.excluded.covered,2);
  assert.equal(plan.excluded.identity,2);
});
test('unbound Code and asset responses match only their exact stored capture identity',async()=>{
  const old=await capture('old_u','old_u_run',U);
  const asset=await capture('asset_old','asset_old_run',A,body,{capture_kind:'asset'});
  const r=(await Catalog.verifyBackup(await nativeZip([old,asset]),hash,Core)).receipt;
  assert.equal(r.equivalent.length,0);
  const c=await capture('new_u','new_u_run',U),a=await capture('new_asset','new_asset_run',A,body,{capture_kind:'asset'});
  const rows=[old,asset,c,a],keys=await Catalog.equivalentKeys(Core,rows,[r],hash);
  const result=Catalog.catalogue(Core,rows.map(x=>run(x.run_id)),rows,[],[],[r],keys);
  assert.equal(result.find(x=>x.id==='new_u_run').new_responses,1);
  assert.equal(result.find(x=>x.id==='new_asset_run').new_responses,1);
});
test('mixed workspace is never suggested, even in current run; dependencies and incomplete responses stay visible',async()=>{
  const c1=await capture('c1','mixed',A),c2=await capture('c2','mixed',B);
  const d=await capture('d','duet',U,body,{provenance:{context_product:'duet'}});
  const p=await capture('p','partial',A,body,{complete:false});
  const x=Catalog.catalogue(Core,[run('mixed'),run('duet'),run('partial',{queue:[{source_capture_id:'d'}],issues:[],receipts:[],assets:[]})],[c1,c2,d,p],[{run_id:'partial',bytes:10}],[],[]);
  assert.equal(x.find(r=>r.id==='mixed').scope_state,'mixed');
  assert.deepEqual(x.find(r=>r.id==='partial').dependencies,['duet']);
  assert.equal(x.find(r=>r.id==='partial').response_state,'incomplete');
  assert.deepEqual(Catalog.filterRows(x,{product:'duet',query:'session_fixture'}).map(r=>r.id),['duet']);
  const selected=Catalog.suggest(x,{currentRun:'mixed',scope:'org_fixture',includeUnbound:true});
  assert.ok(!selected.selected.includes('mixed'));assert.ok(selected.selected.includes('duet'));
});
test('suggestions are bounded, include current first, and never pretend a partial plan is complete',()=>{
  const rows=Array.from({length:45},(_,i)=>({id:'r'+i,scope_state:'scoped',scopes:['org_fixture'],responses:1,snapshots:0,pending:0,issues:0,bytes:10,response_state:'new_or_changed'}));
  const p=Catalog.suggest(rows,{currentRun:'r44',scope:'org_fixture',maxRuns:40,maxBytes:30});
  assert.equal(p.selected.length,3);assert.equal(p.selected[0],'r44');assert.equal(p.excluded.budget,42);
});
test('explicit multi-product update discovers only reviewed roots/current observations and reports missing products',()=>{
  const p=Catalog.updateSeeds(Core,[],'https://claude.ai/duet?pane=tasks',['legacy_chat','cloud_sessions','duet','scheduled'],'org_fixture',true);
  const paths=p.seeds.map(s=>new URL(s.url).pathname).sort();
  assert.deepEqual(paths,['/api/organizations/org_fixture/chat_conversations','/v1/code/channels','/v1/code/sessions']);
  assert.deepEqual(p.missing,['scheduled']);
  assert.throws(()=>Catalog.updateSeeds(Core,[],'https://outside.invalid/', ['duet'],null,true),/scope/);
});
test('receipt limits and malformed indices fail conservatively; partial raw bytes never become complete evidence',async()=>{
  const c=await capture('c','r',A,body,{complete:false});
  const v=await Catalog.verifyBackup(await nativeZip([c]),hash,Core);
  assert.equal(v.responses_verified,0);assert.equal(v.unverified_responses,1);
  const good=(await Catalog.verifyBackup(await nativeZip([await capture('a','b')]),hash,Core)).receipt;
  assert.equal(Catalog.cleanReceipts([good,good,{...good,archive_sha256:'malformed'}]).length,1);
  const wrong={...good,equivalent:['not-a-digest']};
  assert.equal(Catalog.cleanReceipts([wrong]).length,0);
});
