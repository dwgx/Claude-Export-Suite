'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const Core=require('../src/core.cjs');
const {ORIGIN}=Core;
const EVENT=ORIGIN+'/v1/code/sessions/session_fixture/events?limit=150&sort_order=asc';
const EVENT2=ORIGIN+'/v1/code/sessions/cse_fixture/events?limit=150&sort_order=asc';
const CHAT=ORIGIN+'/api/organizations/org_fixture/chat_conversations/chat_fixture';
const LIST=ORIGIN+'/api/organizations/org_fixture/chat_conversations_v2?limit=100&offset=0';
const ASSET=ORIGIN+'/api/frame/artifacts/asset_fixture';
const FIXED=Date.UTC(2026,0,1,0,0,0);
const copy=x=>JSON.parse(JSON.stringify(x));
const code=expected=>error=>error instanceof Core.SuiteError&&error.code===expected;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function deferred() { let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject}; }
async function until(predicate) {
  for (let i=0;i<100;i++) { if(predicate())return;await new Promise(resolve=>setImmediate(resolve)); }
  throw new Error('fixture did not reach expected boundary');
}
function harness(handler,options={}) {
  let clock=FIXED;
  const calls=[],snapshots=[],waits=[],verified=[],order=[],captures=new Map(),assetCalls=[];
  const io={
    scope:options.scope??null,signal:options.signal,
    now:()=>clock,
    sleep:async(ms,signal)=>{waits.push(ms);clock+=ms;if(options.onSleep)await options.onSleep(ms,signal);},
    checkpoint:async job=>{
      if(options.checkpoint)await options.checkpoint(job);
      snapshots.push(copy(job));order.push({op:'checkpoint',done:job.done.length,reads:job.read_count});
    },
    read:async(url,request)=>{
      calls.push(url);order.push({op:'read',url});
      const patch=await handler(url,calls.length,request);
      const result={captureId:'capture_fixture_'+calls.length,url,status:200,complete:true,persisted:true,body:{data:[],has_more:false},...patch};
      if(result.persisted===true&&result.captureId){
        const bytes=Buffer.from(JSON.stringify(result.body??null));
        captures.set(result.captureId,{url:result.url,status:result.status,complete:result.complete,bytes,sha256:hash(bytes)});
      }
      return result;
    },
    verifyReceipt:async receipt=>{
      verified.push(copy(receipt));
      const saved=captures.get(receipt.capture_id);
      const ok=!!saved&&saved.url===receipt.url&&saved.status===receipt.status&&saved.complete===receipt.complete_response
        &&hash(saved.bytes)===saved.sha256&&(!receipt.sha256||saved.sha256===receipt.sha256)
        &&(receipt.byte_length===undefined||saved.bytes.length===receipt.byte_length);
      return ok&&receipt.outcome==='accepted'?{verified:true,body:JSON.parse(saved.bytes.toString('utf8'))}:ok;
    }
  };
  if(options.asset)io.asset=async asset=>{
    assetCalls.push(copy(asset));
    const result=await options.asset(asset,assetCalls.length);
    if(result?.persisted&&result.capture_id){
      const bytes=Buffer.from(result._fixtureBytes||[]);
      captures.set(result.capture_id,{url:result.url,status:result.status,complete:result.complete,bytes,sha256:hash(bytes)});
    }
    return result;
  };
  return {io,calls,snapshots,waits,verified,order,captures,assetCalls,advance:ms=>{clock+=ms;},clock:()=>clock};
}
function assetResult(asset,extra={}) {
  const bytes=Buffer.from([0,128,255,10]);
  return {disposition:'downloaded',capture_id:'capture_asset_fixture',body_capture_id:'capture_asset_fixture',
    url:asset.source_url,status:200,complete:true,persisted:true,byte_length:bytes.length,bytes:bytes.length,
    sha256:hash(bytes),content_type:'application/octet-stream',original_verified:false,_fixtureBytes:[...bytes],...extra};
}
function page(body,url=EVENT,prior={}) {
  const d=Core.describeEndpoint(url),items=Core.collectionItems(body,d);
  const chain={urls:[Core.canonicalUrl(url)],items:items.length,total:null,...prior};
  return Core.pagination(body,d,url,items,chain);
}
const eventBody={data:[{id:'event_fixture',type:'tool_use',unknown_block:{payload:'kept'}}],has_more:false};
const assetBody={chat_messages:[],download_url:ASSET,file_name:'fixture.bin'};

test('content and asset guards reject origin, path normalization and query pollution',()=>{
  for(const url of [EVENT,EVENT2,CHAT,LIST,ORIGIN+'/api/organizations',ASSET])assert.equal(Core.isReadUrl(url),true,url);
  const bad=[
    'https://claude.ai.evil.invalid/v1/code/sessions/session_fixture/events',
    'https://user:synthetic@claude.ai/v1/code/sessions/session_fixture/events',
    'http://claude.ai/v1/code/sessions/session_fixture/events',
    'https://claude.ai:8443/v1/code/sessions/session_fixture/events',
    ORIGIN+'/v1/code/sessions/../sessions/session_fixture/events',
    ORIGIN+'/v1/code/sessions/%73ettings/events',
    ORIGIN+'/v1/code/sessions/session_fixture%2Fevil/events',
    ORIGIN+'/v1/code//sessions/session_fixture/events',
    ORIGIN+'/v1/code/sessions/session_fixture/events#',
    EVENT+'&access_token=synthetic',
    EVENT+'&limit=1',
    EVENT.replace('limit=150','limit=0'),
    EVENT.replace('limit=150','limit=Infinity'),
    EVENT+'&offset=-1',
    EVENT+'&cursor=%0A',
    CHAT+'?render_all_tools=maybe',
    CHAT+'?rendering_mode=unknown',
    CHAT+'?org=org_other'
  ];
  for(const url of bad){assert.equal(Core.isReadUrl(url),false,url);assert.equal(Core.isCaptureUrl(url),false,url);}
  assert.equal(Core.isCaptureUrl(ORIGIN+'/v1/code/sessions/session_fixture/events/stream'),true);
  assert.equal(Core.isReadUrl(ORIGIN+'/v1/code/sessions/session_fixture/events/stream'),false);
  for(const url of [ORIGIN+'/api/frame/artifacts/%73ettings?auth_token=synthetic',ASSET+'?unknown=true',ASSET+'?limit=1&limit=2'])
    assert.equal(Core.isAssetUrl(url),false,url);
});

test('pending-asset checkpoints cannot override a disabled download setting',async()=>{
  const h=harness(async()=>({body:assetBody}),{scope:'org_fixture',asset:async asset=>assetResult(asset)});
  const job=Core.createJob([CHAT],{scope:'org_fixture',downloadAssets:false,followDetails:false});
  await Core.runJob(job,h.io);
  assert.equal(job.assets[0].disposition,'reference_only');
  job.assets[0].disposition='pending';
  await assert.rejects(Core.runJob(job,h.io),code('invalid_checkpoint'));
  assert.equal(h.assetCalls.length,0);
});

test('a coordinated forged terminal is rejected against the actual saved response body',async()=>{
  const h=harness(async()=>({body:{data:[{id:'one'}],next_cursor:'page_two'}}));
  const job=Core.createJob([EVENT],{maxPages:1,followDetails:false});
  await Core.runJob(job,h.io);
  const forged=copy(job),receipt=forged.receipts[0],chain=forged.chains[receipt.chain_id];
  forged.queue=[];forged.issues=[];
  receipt.next_url=null;receipt.state='observed_terminal';receipt.terminal='null_or_empty_next_cursor';
  chain.next=null;chain.state=receipt.state;chain.terminal=receipt.terminal;
  Core.validateJob(forged); // Structural consistency alone cannot prove this assertion.
  await assert.rejects(Core.runJob(forged,h.io),code('checkpoint_response_changed'));
  assert.equal(h.calls.length,1);
  const shortcut=copy(job);shortcut.queue=[];shortcut.issues=[];
  Object.assign(shortcut.chains[receipt.chain_id],{state:'partial',next:null});
  await assert.rejects(Core.runJob(shortcut,h.io),code('invalid_checkpoint'));
  assert.equal(h.calls.length,1);
});

test('a boolean raw-existence proof cannot authenticate accepted pagination on resume',async()=>{
  const h=harness(async()=>({body:eventBody}));
  const job=Core.createJob([EVENT],{followDetails:false});
  await Core.runJob(job,h.io);
  await assert.rejects(Core.runJob(job,{...h.io,verifyReceipt:async()=>true}),code('checkpoint_response_unverified'));
  assert.equal(h.calls.length,1);
});

test('project conversation collections derive known Chat details or record the selected-range gap',()=>{
  const url=ORIGIN+'/api/organizations/org_fixture/projects/project_fixture/conversations_v2';
  const body={conversations:[{uuid:'chat_project_fixture'}],has_more:false};
  const d=Core.describeEndpoint(url);
  const all=Core.references(body,d,url,{scope:'org_fixture',products:Core.PRODUCTS});
  assert.ok(all.reads.some(x=>new URL(x.url).pathname==='/api/organizations/org_fixture/chat_conversations/chat_project_fixture'));
  const projects=Core.references(body,d,url,{scope:'org_fixture',products:['projects']});
  assert.equal(projects.reads.length,0);
  assert.ok(projects.issues.some(x=>x.code==='project_conversations_outside_selection'));
});

test('downloaded-asset checkpoints cannot rebind bytes to a different URL or source receipt',async()=>{
  const h=harness(async()=>({body:assetBody}),{scope:'org_fixture',asset:async asset=>assetResult(asset)});
  const job=Core.createJob([CHAT],{scope:'org_fixture',downloadAssets:true,followDetails:false});
  await Core.runJob(job,h.io);
  for(const mutate of [
    x=>{x.assets[0].source_url=ORIGIN+'/api/frame/artifacts/other_fixture';},
    x=>{x.assets[0].source_capture_id='nonexistent_capture';},
    x=>{x.assets[0].source_url=ORIGIN+'/api/organizations/org_other/projects/project_fixture/files/file_fixture';x.assets[0].url=x.assets[0].source_url;},
    x=>{x.assets[0].bytes++;}
  ]){const forged=copy(job);mutate(forged);assert.throws(()=>Core.validateJob(forged),Core.SuiteError);}
});

test('cancel after a durable response retains it without parsing or issuing a next GET',async()=>{
  const controller=new AbortController(),release=deferred();
  const h=harness(async()=>release.promise,{signal:controller.signal});
  const job=Core.createJob([EVENT]);
  const running=Core.runJob(job,h.io);
  await until(()=>h.calls.length===1);
  controller.abort();release.resolve({body:{data:[],next_cursor:'should_not_follow',session_id:'cse_not_followed'}});
  await running;
  assert.equal(job.status,'paused');assert.equal(h.calls.length,1);assert.equal(job.done.length,0);
  assert.equal(job.receipts[0].persisted,true);assert.equal(job.receipts[0].outcome,'response');
  assert.equal(job.queue.length,1);Core.validateJob(job);
});

test('a redirected transport response is blocked before body discovery',async()=>{
  const h=harness(async()=>({url:EVENT2,body:{data:[],next_cursor:'should_not_follow'}}));
  const job=Core.createJob([EVENT]);
  await Core.runJob(job,h.io);
  assert.equal(job.status,'blocked');assert.equal(job.done.length,0);assert.equal(job.queue.length,1);
  assert.equal(h.calls.length,1);assert.ok(job.issues.some(x=>x.code==='redirect_or_scope_change'));
  Core.validateJob(job);
});

test('a persisted incomplete response remains a gap and is verified without becoming done on resume',async()=>{
  const h=harness(async()=>({complete:false,body:{data:[{id:'unfinished_fixture'}]}}));
  const job=Core.createJob([EVENT],{followDetails:false});
  await Core.runJob(job,h.io);
  assert.equal(job.receipts[0].persisted,true);assert.equal(job.receipts[0].complete_response,false);
  assert.equal(job.done.length,0);assert.equal(job.coverage,'partial');Core.validateJob(job);
  await Core.runJob(job,h.io);
  assert.equal(h.calls.length,1);assert.equal(h.verified.length,1);assert.equal(job.done.length,0);
});

test('initial history seeds clear positions, preserve native IDs and obey product selection',()=>{
  const observed=ORIGIN+'/v1/code/sessions/session_fixture/events?cursor=c1&next_cursor=c2&page_token=p1&before=b1&after=a1&exclude_types=tool_use';
  const initial=new URL(Core.initialUrl(observed));
  for(const key of ['cursor','next_cursor','page_token','before','after','exclude_types'])assert.equal(initial.searchParams.has(key),false,key);
  assert.equal(initial.pathname,'/v1/code/sessions/session_fixture/events');
  assert.equal(initial.searchParams.get('sort_order'),'asc');
  assert.deepEqual(Core.seedsFromObserved([],ORIGIN+'/code/cse_fixture','org_fixture',{currentPage:true,products:['legacy_chat']}),[]);
  const codeSeed=Core.seedsFromObserved([],ORIGIN+'/code/cse_fixture',null,{currentPage:true,products:['cloud_sessions']})[0];
  assert.match(codeSeed.url,/\/cse_fixture\/events/);
  assert.equal(Core.pageProduct('https://example.invalid/code/session_fixture'),'unknown');
  assert.equal(Core.pageProduct(ORIGIN+'/codeevil'),'unknown');
  assert.equal(Core.initialUrl(ORIGIN+'/api/organizations/org_fixture/chat_conversations'),ORIGIN+'/api/organizations/org_fixture/chat_conversations');
});

test('actual organization directory derives only the selected bare Chat list with source evidence',()=>{
  const url=ORIGIN+'/api/organizations',body=[{uuid:'org_fixture',capabilities:['chat']},{uuid:'org_other',capabilities:['chat']}];
  const result=Core.references(body,Core.describeEndpoint(url),url,{scope:'org_fixture',products:['legacy_chat']});
  assert.deepEqual(result.reads,[{url:ORIGIN+'/api/organizations/org_fixture/chat_conversations',evidence:'public_source_template_from_observed_org',source_pointer:'/0'}]);
  assert.equal(Core.references(body,Core.describeEndpoint(url),url,{scope:null,products:['legacy_chat']}).reads.length,0);
  assert.equal(Core.references(body,Core.describeEndpoint(url),url,{scope:'org_fixture',products:['duet']}).reads.length,0);
});

test('reference discovery preserves session_ and cse_ identifiers and does not expand product scope',()=>{
  const url=ORIGIN+'/v1/code/sessions';
  const body={sessions:[{id:'session_fixture'},{session_id:'cse_fixture'}],has_more:false};
  const before=copy(body),result=Core.references(body,Core.describeEndpoint(url),url,{scope:null});
  assert.equal(result.reads.length,2);
  assert.ok(result.reads.some(x=>x.url.includes('/session_fixture/events')));
  assert.ok(result.reads.some(x=>x.url.includes('/cse_fixture/events')));
  assert.deepEqual(body,before);
  const onlyChat=Core.references({chat_messages:[],session_id:'cse_fixture'},Core.describeEndpoint(CHAT),CHAT,{scope:'org_fixture',products:['legacy_chat']});
  assert.deepEqual(onlyChat.reads,[]);
});

test('empty page with explicit next cursor continues; repeated cursor fails',()=>{
  assert.equal(new URL(page({data:[],next_cursor:'page_two',has_more:true}).next).searchParams.get('cursor'),'page_two');
  const url=EVENT+'&cursor=page_two';
  assert.throws(()=>page({data:[],next_cursor:'page_two'},url),code('cursor_cycle'));
  const prior=Core.canonicalUrl(EVENT+'&cursor=old');
  assert.throws(()=>page({data:[],next_cursor:'old'},EVENT,{urls:[Core.canonicalUrl(EVENT),prior]}),code('cursor_cycle'));
});

test('next URL cannot change host/path or add, delete, duplicate or alter filters',()=>{
  for(const next of [
    'https://example.invalid/v1/code/sessions/session_fixture/events?cursor=two',
    '/v1/code/sessions/cse_fixture/events?cursor=two',
    '?limit=150&sort_order=asc&cursor=two&unknown=yes',
    '?limit=150&sort_order=asc&cursor=two&limit=1'
  ])assert.throws(()=>page({data:[],next}),code('next_out_of_scope'));
  for(const next of [
    '?limit=150&sort_order=asc&cursor=two&exclude_types=tool_use',
    '?limit=150&sort_order=asc&cursor=two&org=org_other',
    '?limit=150&cursor=two',
    '?limit=150&sort_order=desc&cursor=two'
  ])assert.throws(()=>page({data:[],next}),code('next_scope_changed'));
  assert.ok(page({data:[],next:'?cursor=two&limit=100&sort_order=asc'}).next.includes('cursor=two'));
});

test('short offset page advances by actual count and contradictory totals remain errors',()=>{
  const first=page({conversations:Array.from({length:28},(_,i)=>({uuid:'chat_'+i})),total:65},LIST);
  assert.equal(new URL(first.next).searchParams.get('offset'),'28');
  const end=page({conversations:[{uuid:'chat_last'}],total:29},first.next,{urls:[Core.canonicalUrl(LIST),first.next],items:29});
  assert.equal(end.terminal,'reported_total_reached');
  for(const body of [
    {conversations:[{}],total:2,has_more:false},
    {conversations:[{}],total:1,has_more:true},
    {conversations:[{}],total:2,next_cursor:null}
  ])assert.throws(()=>page(body,LIST),code('contradictory_pagination'));
  assert.throws(()=>page({conversations:[],total:2},LIST),code('empty_page_before_total'));
  assert.equal(page([{uuid:'chat_fixture'}],ORIGIN+'/api/organizations/org_fixture/chat_conversations').state,'unverified');
  assert.equal(page({data:[]}).terminal,'pagination_metadata_missing');
});

test('Retry-After supports seconds and HTTP dates without shortening long waits',()=>{
  assert.equal(Core.parseRetryAfter('7200',FIXED),FIXED+7200000);
  assert.equal(Core.parseRetryAfter(new Date(FIXED+3600000).toUTCString(),FIXED),FIXED+3600000);
  assert.equal(Core.parseRetryAfter(new Date(FIXED-1000).toUTCString(),FIXED),FIXED);
  for(const value of [null,'','-1','1.5','tomorrow','999999999999999999999'])assert.equal(Core.parseRetryAfter(value,FIXED),null);
});

test('the next GET waits for durable raw response and the following checkpoint',async()=>{
  const first=deferred(),acceptedCheckpoint=deferred();
  let block=true;
  const h=harness(async(url,n)=>n===1?first.promise:{body:eventBody},{
    checkpoint:async job=>{if(block&&job.done.length===1){block=false;await acceptedCheckpoint.promise;}}
  });
  const job=Core.createJob([EVENT,EVENT2],{followDetails:false});
  const running=Core.runJob(job,h.io);
  await until(()=>h.calls.length===1);
  assert.equal(job.done.length,0);assert.equal(job.queue.length,2);
  assert.equal(h.snapshots.at(-1).receipts[0].outcome,'pending');
  first.resolve({body:eventBody});
  await until(()=>job.done.length===1);
  assert.equal(h.calls.length,1,'raw response alone must not bypass checkpoint completion');
  acceptedCheckpoint.resolve();await running;
  assert.equal(h.calls.length,2);assert.equal(job.done.length,2);
  const firstDone=h.order.findIndex(x=>x.op==='checkpoint'&&x.done===1);
  const secondRead=h.order.findIndex(x=>x.op==='read'&&x.url===EVENT2);
  assert.ok(firstDone<secondRead);
  assert.equal(Core.validateJob(job).done.length,2);
});

test('a complete but unpersisted response cannot advance or schedule references',async()=>{
  const h=harness(async()=>({complete:true,persisted:false,body:{data:[],next_cursor:'two'}}));
  const job=Core.createJob([EVENT],{followDetails:false});
  await Core.runJob(job,h.io);
  assert.equal(job.status,'storage_failed');assert.equal(job.done.length,0);assert.equal(job.queue.length,1);
  assert.equal(h.calls.length,1);assert.equal(job.receipts[0].outcome,'network_error');
  Core.validateJob(job);
});

test('unrecognized payload is retained as a rejected receipt rather than an empty success',async()=>{
  const h=harness(async()=>({body:{unknown_blocks:[{type:'tool_use',input:{}}]}}));
  const job=Core.createJob([EVENT],{followDetails:false});
  await Core.runJob(job,h.io);
  assert.equal(job.done.length,0);assert.equal(job.receipts[0].persisted,true);
  assert.equal(job.receipts[0].outcome,'rejected');
  assert.ok(job.issues.some(x=>x.code==='schema_mismatch'));
  Core.validateJob(job);
});

test('network failures consume request budget and keep a receipt for each attempt',async()=>{
  const h=harness(async()=>{throw new Error('synthetic network failure');});
  const job=Core.createJob([EVENT],{maxPages:5,maxRetries:2,followDetails:false});
  await Core.runJob(job,h.io);
  assert.equal(h.calls.length,3);assert.equal(job.read_count,3);
  assert.equal(job.receipts.length,3);assert.ok(job.receipts.every(x=>x.outcome==='network_error'));
  assert.equal(job.queue.length,0);assert.equal(job.done.length,0);
  assert.ok(job.issues.some(x=>x.code==='read_failed'));
  Core.validateJob(job);
});

test('budget pauses before a new GET even after an initial network failure',async()=>{
  const h=harness(async()=>{throw new Error('synthetic');});
  const job=Core.createJob([EVENT],{maxPages:1,maxRetries:2,followDetails:false});
  await Core.runJob(job,h.io);
  assert.equal(h.calls.length,1);assert.equal(job.status,'budget_paused');assert.equal(job.queue.length,1);
  Core.validateJob(job);
});

test('401 and 403 stop the queue without discovering body references',async()=>{
  for(const status of [401,403]){
    const h=harness(async()=>({status,body:{data:[],next_cursor:'ignored',session_id:'cse_ignored'}}));
    const job=Core.createJob([EVENT,EVENT2]);
    await Core.runJob(job,h.io);
    assert.equal(h.calls.length,1);assert.equal(job.status,'auth_required');assert.equal(job.queue.length,2);
    assert.equal(job.done.length,0);assert.equal(job.receipts[0].persisted,true);
    Core.validateJob(job);
  }
});

test('long 429 waits are checkpoints, preserve the exact deadline and can resume later',async()=>{
  for(const header of ['3600',new Date(FIXED+7200000).toUTCString()]){
    const h=harness(async(url,n)=>n===1?{status:429,retryAfter:header}:{body:eventBody});
    const job=Core.createJob([EVENT],{followDetails:false});
    await Core.runJob(job,h.io);
    const deadline=Core.parseRetryAfter(header,FIXED);
    assert.equal(job.status,'rate_limited');assert.equal(job.not_before,deadline);assert.deepEqual(h.waits,[]);
    await Core.runJob(job,h.io);assert.equal(h.calls.length,1,'resume cannot ignore Retry-After');
    h.advance(deadline-h.clock());await Core.runJob(job,h.io);
    assert.equal(h.calls.length,2);assert.equal(job.done.length,1);assert.equal(job.not_before,0);
    Core.validateJob(job);
  }
});

test('automatic retries are bounded, including Retry-After zero',async()=>{
  const h=harness(async()=>({status:429,retryAfter:'0'}));
  const job=Core.createJob([EVENT],{maxRetries:1,followDetails:false});
  await Core.runJob(job,h.io);
  assert.equal(h.calls.length,2);assert.equal(job.status,'rate_limited');assert.equal(job.queue.length,1);
  Core.validateJob(job);
});

test('cancel during retry sleep stops before another GET and retains resumable work',async()=>{
  const controller=new AbortController();
  const h=harness(async()=>({status:429,retryAfter:'5'}),{signal:controller.signal,onSleep:()=>controller.abort()});
  const job=Core.createJob([EVENT],{followDetails:false});
  await Core.runJob(job,h.io);
  assert.equal(h.calls.length,1);assert.equal(job.status,'paused');assert.equal(job.queue.length,1);
  assert.equal(job.not_before,FIXED+5000);Core.validateJob(job);
});

test('cancel before start issues no GET and no reserved request',async()=>{
  const controller=new AbortController();controller.abort();
  const h=harness(async()=>({body:eventBody}),{signal:controller.signal});
  const job=Core.createJob([EVENT]);await Core.runJob(job,h.io);
  assert.equal(h.calls.length,0);assert.equal(job.read_count,0);assert.equal(job.status,'paused');
  Core.validateJob(job);
});

test('cross-organization resume is rejected before even a waiting checkpoint',async()=>{
  const job=Core.createJob([CHAT],{scope:'org_fixture'});job.not_before=FIXED+100000;
  const h=harness(async()=>({body:{chat_messages:[]}}),{scope:'org_other'});
  await assert.rejects(Core.runJob(job,h.io),code('scope_changed'));
  assert.equal(h.calls.length,0);assert.equal(h.snapshots.length,0);
  assert.throws(()=>Core.createJob([CHAT,CHAT.replace('org_fixture','org_other')]),code('scope_changed'));
});

test('checkpoint validation rejects invalid queue fields and budget instead of supplying defaults',()=>{
  const original=Core.createJob([EVENT]);
  const mutations=[
    x=>{x.options.maxPages=0;},
    x=>{x.options.maxRetries='2';},
    x=>{delete x.options.delayMs;},
    x=>{x.queue[0].depth=-1;},
    x=>{x.queue[0].attempt=99;},
    x=>{x.queue[0].chain_id=EVENT2;},
    x=>{x.queue[0].url=EVENT+'&execute=true';},
    x=>{x.queue.push(copy(x.queue[0]));},
    x=>{x.read_count=1;},
    x=>{x.not_before=-1;},
    x=>{x.scope={organization:'org_fixture'};},
    x=>{x.options.products=['invented'];},
    x=>{x.status='invented';},
    x=>{x.coverage='complete';}
  ];
  for(const mutate of mutations){const job=copy(original);mutate(job);assert.throws(()=>Core.validateJob(job),Core.SuiteError);}
});

test('completed queue duplication is skipped only with matching receipt and storage proof',async()=>{
  const h=harness(async()=>({body:eventBody}));
  const job=Core.createJob([EVENT],{followDetails:false});await Core.runJob(job,h.io);
  job.queue.push({url:Core.canonicalUrl(EVENT),chain_id:Core.canonicalUrl(EVENT),depth:0,attempt:0});
  await Core.runJob(job,h.io);
  assert.equal(h.calls.length,1);assert.equal(job.queue.length,0);assert.ok(h.verified.length);
  const forged=copy(job);forged.receipts=[];forged.read_count=0;
  assert.throws(()=>Core.validateJob(forged),code('invalid_checkpoint'));
  await assert.rejects(Core.runJob(copy(job),{...h.io,verifyReceipt:async()=>false}),code('checkpoint_capture_missing'));
  await assert.rejects(Core.runJob(copy(job),{...h.io,verifyReceipt:undefined}),code('missing_receipt_verifier'));
});

test('checkpoint response chains cannot be reordered or claim a missing page',async()=>{
  const h=harness(async(url,n)=>({body:n===1?{data:[{id:'one'}],next_cursor:'two'}:{data:[{id:'two'}],next_cursor:null}}));
  const job=Core.createJob([EVENT],{followDetails:false});await Core.runJob(job,h.io);
  const key=job.done[0].chain_id;
  assert.equal(Core.validateJob(job).chains[key].urls.length,2);
  for(const mutate of [
    x=>{x.receipts[0].next_url=EVENT2;},
    x=>{x.chains[key].items++;},
    x=>{x.chains[key].total=123;},
    x=>{x.done[0].capture_id='missing_capture';},
    x=>{x.receipts[1].chain_id=EVENT2;},
    x=>{x.chains[key].next=EVENT2;},
    x=>{x.receipts[1].complete_response=false;}
  ]){const forged=copy(job);mutate(forged);assert.throws(()=>Core.validateJob(forged),Core.SuiteError);}
});

test('a failed continuation closes the partial chain without leaving an impossible next pointer',async()=>{
  for(const mode of ['http','network']){
    const h=harness(async(url,n)=>{
      if(n===1)return {body:{data:[{id:'one'}],next_cursor:'two'}};
      if(mode==='network')throw new Error('synthetic page failure');
      return {status:500,body:{error:'synthetic'}};
    });
    const job=Core.createJob([EVENT],{followDetails:false,maxRetries:0});
    await Core.runJob(job,h.io);
    const chain=job.chains[job.done[0].chain_id];
    assert.equal(chain.next,null);assert.equal(chain.state,'partial');Core.validateJob(job);
  }
});

test('asset failure and metadata-only cache are never successful downloads',async()=>{
  for(const mode of ['failure','metadata']){
    const h=harness(async()=>({body:assetBody}),{
      scope:'org_fixture',
      asset:async asset=>{if(mode==='failure')throw new Error('synthetic asset failure');return assetResult(asset,{content_type:'application/json',_fixtureBytes:[123,125]});}
    });
    const job=Core.createJob([CHAT],{scope:'org_fixture',downloadAssets:true,followDetails:false});
    await Core.runJob(job,h.io);
    assert.equal(job.assets[0].disposition,mode==='failure'?'download_failed':'metadata_only');
    assert.equal(job.assets.filter(x=>x.disposition==='downloaded').length,0);
    assert.ok(job.issues.some(x=>x.code==='asset_not_downloaded'));assert.equal(job.coverage,'partial');
    Core.validateJob(job);
  }
});

test('asset success requires the correct URL, 2xx, durable bytes, full hash and matching lengths',async()=>{
  const invalid=[
    {persisted:false},{status:404},{byte_length:99},{sha256:'short'},
    {body_capture_id:'other_capture'},{url:ORIGIN+'/api/frame/artifacts/other_fixture'},
    {complete:false}
  ];
  for(const change of invalid){
    const h=harness(async()=>({body:assetBody}),{scope:'org_fixture',asset:async asset=>assetResult(asset,change)});
    const job=Core.createJob([CHAT],{scope:'org_fixture',downloadAssets:true,followDetails:false});
    await Core.runJob(job,h.io);
    assert.equal(job.assets[0].disposition,'download_failed');assert.equal(job.coverage,'partial');Core.validateJob(job);
  }
  const h=harness(async()=>({body:assetBody}),{scope:'org_fixture',asset:async asset=>assetResult(asset,{original_verified:true,id:'malicious_override'})});
  const job=Core.createJob([CHAT],{scope:'org_fixture',downloadAssets:true,followDetails:false});
  await Core.runJob(job,h.io);
  assert.equal(job.assets[0].disposition,'downloaded');assert.equal(job.assets[0].id,'asset-0');
  assert.equal(job.assets[0].original_verified,false);Core.validateJob(job);
  await Core.runJob(job,h.io);
  assert.ok(h.verified.some(x=>x.kind==='asset'));assert.equal(h.assetCalls.length,1);
});

test('cancelled asset stays pending and resume completes it without re-reading the accepted page',async()=>{
  const controller=new AbortController();
  const h=harness(async()=>({body:assetBody}),{scope:'org_fixture',signal:controller.signal,asset:async(asset,n)=>{
    if(n===1){controller.abort();const error=new Error('synthetic abort');error.name='AbortError';throw error;}
    return assetResult(asset);
  }});
  const job=Core.createJob([CHAT],{scope:'org_fixture',downloadAssets:true,followDetails:false});
  await Core.runJob(job,h.io);
  assert.equal(job.status,'paused');assert.equal(job.assets[0].disposition,'pending');
  assert.equal(job.done.length,1);assert.equal(job.queue.length,0);Core.validateJob(job);
  h.io.signal=new AbortController().signal;await Core.runJob(job,h.io);
  assert.equal(job.assets[0].disposition,'downloaded');assert.equal(h.calls.length,1);assert.equal(h.assetCalls.length,2);
  Core.validateJob(job);
});

test('checkpoint failure blocks later GETs; a saved pending checkpoint replays safely',async()=>{
  let failAccepted=true;
  const h=harness(async()=>({body:eventBody}),{checkpoint:async job=>{
    if(failAccepted&&job.done.length===1)throw new Error('synthetic transaction failure');
  }});
  const job=Core.createJob([EVENT,EVENT2],{followDetails:false});
  await assert.rejects(Core.runJob(job,h.io),code('checkpoint_failed'));
  assert.equal(h.calls.length,1);
  const saved=copy(h.snapshots.at(-1));
  assert.equal(saved.receipts[0].outcome,'pending');assert.equal(saved.done.length,0);
  failAccepted=false;await Core.runJob(saved,h.io);
  assert.equal(h.calls.length,3);assert.equal(saved.done.length,2);
  assert.ok(saved.issues.some(x=>x.code==='interrupted_request'));
  assert.equal(saved.receipts[0].outcome,'interrupted');Core.validateJob(saved);
});

test('full session query and empty body with unknown tool blocks are retained without mutation',async()=>{
  const body={chat_messages:[{uuid:'message_fixture',text:'',content:[{type:'unknown_tool',input:{nested:['x']}}]}]};
  const before=copy(body);
  const h=harness(async()=>({body}),{scope:'org_fixture'});
  const job=Core.createJob([CHAT],{scope:'org_fixture',followDetails:false});
  await Core.runJob(job,h.io);
  assert.equal(job.done.length,1);assert.deepEqual(body,before);assert.equal(job.coverage,'unverified');
  Core.validateJob(job);
});


test('v0.6 bootstrap is explicit and restricted to reviewed current product routes',()=>{
  const C=require('../src/core.cjs');
  assert.deepEqual(C.bootstrapSeeds('https://claude.ai/duet?pane=tasks',['duet']).map(x=>x.url),['https://claude.ai/v1/code/channels']);
  assert.deepEqual(C.bootstrapSeeds('https://claude.ai/duet',['scheduled']),[]);
  assert.deepEqual(C.bootstrapSeeds('https://outside.invalid/duet',['duet','legacy_chat']),[]);
  assert.equal(C.bootstrapSeeds('https://claude.ai/code/session_fixture',['cloud_sessions'])[0].url,'https://claude.ai/v1/code/sessions?limit=50&omit_bound_device=true');
});
test('v0.6 Duet catalogue follows channels and linked sessions, not a general Code catalogue',()=>{
  const C=require('../src/core.cjs'),origin='https://claude.ai',url=origin+'/v1/code/channels';
  const children=C.references({data:[{id:'channel_fixture'}]},C.describeEndpoint(url),url,{products:['duet'],scope:null});
  assert.deepEqual(children.reads.map(x=>x.url).sort(),[origin+'/v1/code/aibo/channels/channel_fixture/tasks',origin+'/v1/code/channels/channel_fixture/messages']);
  const m=origin+'/v1/code/channels/channel_fixture/messages';
  const links=C.references({data:[{id:'m_fixture',session_id:'session_linked',url:origin+'/v1/code/sessions'}]},C.describeEndpoint(m),m,{products:['duet'],scope:null});
  assert.equal(links.reads.length,1);
  assert.match(links.reads[0].url,/\/sessions\/session_linked\/events/);
  const seeds=C.seedsFromObserved([{method:'GET',url:origin+'/v1/code/sessions/session_unrelated/events',id:'unrelated'}],origin+'/duet',null,{products:['duet']});
  assert.deepEqual(seeds,[]);
});


test('v0.6.1 missing version response retains the actual queue and stops without probing',async()=>{
  const h=harness((url,n)=>n===1?{status:400,body:{type:'error',error:{type:'invalid_request_error',message:'anthropic-version: header is required'}}}:{body:eventBody});
  const job=Core.createJob([EVENT],{products:['cloud_sessions']});
  await Core.runJob(job,h.io);
  assert.equal(job.status,'blocked');assert.equal(h.calls.length,1);
  assert.equal(job.queue.length,1);assert.equal(job.done.length,0);
  assert.equal(job.receipts[0].status,400);
  assert.equal(job.receipts[0].persisted,true);
  assert.equal(job.receipts[0].outcome,'rejected');
  assert.ok(job.issues.some(i=>i.code==='api_version_required'));
  await Core.runJob(job,h.io);
  assert.equal(h.calls.length,2);assert.equal(job.done.length,1);
  assert.equal(job.queue.length,0);
  assert.equal(job.coverage,'partial');
});
test('v0.6.1 wrapped channel metadata follows exact channel and overview session references',()=>{
  const url=ORIGIN+'/v1/code/channels/channel_fixture';
  const d=Core.describeEndpoint(url);
  const payload={channel:{id:'channel_fixture',channel_session_id:'cse_fixture_main',overview_session_id:'cse_fixture_overview',last_timeline_seq:'100'}};
  const refs=Core.references(payload,d,url,{products:['duet'],scope:null});
  assert.deepEqual(new Set(refs.reads.map(r=>new URL(r.url).pathname)),new Set([
    '/v1/code/sessions/cse_fixture_main/events','/v1/code/sessions/cse_fixture_overview/events',
    '/v1/code/channels/channel_fixture/messages','/v1/code/aibo/channels/channel_fixture/tasks'
  ]));
  const wrong=Core.references({channel:{...payload.channel,id:'wrong_channel'}},d,url,{products:['duet'],scope:null});
  assert.equal(wrong.reads.length,0);
});
test('v0.6.1 wrapped session identity can discover its own events without unrelated IDs',()=>{
  const url=ORIGIN+'/v1/code/sessions/session_fixture';
  const d=Core.describeEndpoint(url);
  const refs=Core.references({response_shape:{id:'session_fixture',title:'synthetic'}},d,url,{products:['cloud_sessions'],scope:null});
  assert.equal(refs.reads.length,1);assert.match(refs.reads[0].url,/session_fixture\/events/);
  assert.equal(Core.references({response_shape:{id:'different_session'}},d,url,{products:['cloud_sessions'],scope:null}).reads.length,0);
});
test('v0.6.1 opaque resume token stays unverified, not an invented next request',()=>{
  const url=ORIGIN+'/v1/code/sessions?limit=50';
  for(const body of [{data:[{id:'session_fixture'}],resume_token:'opaque_fixture'},{data:[],resume_token:'opaque_fixture',has_more:false}]){
    const result=page(body,url);
    assert.equal(result.next,null);assert.equal(result.state,'unverified');
    assert.ok(result.warnings.includes('resume_token_contract_unknown'));
  }
});
