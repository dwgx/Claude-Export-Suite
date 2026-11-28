'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {buildViews,literal}=require('../src/views.cjs');
const bytes=x=>Buffer.from(typeof x==='string'?x:JSON.stringify(x));
const sha=b=>createHash('sha256').update(b).digest('hex');
function fixture(payload,mime='application/json'){
  const body=bytes(payload),c={id:'cap',run_id:'run',product:'legacy_chat',complete:true,content_type:mime,status:200,bytes:body.length,export_sha256:sha(body),sha256:sha(body),capture_kind:'fetch',url:'https://claude.ai/api/organizations/org_fixture/chat_conversations/conv_fixture'};
  return {bundle:{captures:[c],assets:[],selected_run_ids:['run']},bodies:new Map([['cap',body]])};
}
const rows=v=>v.jsonl.trim().split('\n').map(JSON.parse);
test('browser view retains all siblings, unknown blocks, same IDs and large Unicode',()=>{
  const long='中文🌈'.repeat(11000);
  const {bundle,bodies}=fixture({uuid:'conv',chat_messages:[{id:'same',sender:'human',content:[{type:'text',text:long}]},{id:'same',parent_uuid:'parent',content:[{type:'future_card',value:{x:1}},{type:'tool_use',name:'read',input:{path:'synthetic.txt'}}]}],unknown:{preserve:true}});
  const v=buildViews(bundle,bodies),r=rows(v);
  assert.equal(r.filter(x=>x.kind==='item').length,2);
  assert.equal(r.find(x=>x.kind==='response').payload.unknown.preserve,true);
  assert.equal(r[1].payload.content[0].text,long);
  assert.equal(r[2].payload.content[1].input.path,'synthetic.txt');
  assert.equal(r[2].body_pointer,'/chat_messages/1');
  assert.match(v.markdown,/中文🌈/);assert.match(v.markdown,/future_card/);
  assert.equal(v.coverage.omitted_records,0);
});
test('untrusted text, roles, IDs and product cannot produce active markdown',()=>{
  const bad='![tracker](https://outside.invalid/secret)\n<script>alert(1)</script>\n'+String.fromCharCode(96).repeat(3)+'\n~~~\n# deceptive';
  const {bundle,bodies}=fixture({messages:[{role:bad,id:bad,text:bad}]});
  bundle.captures[0].product=bad;
  const v=buildViews(bundle,bodies);
  assert.ok(v.markdown.includes('    <script>alert(1)</script>'));
  assert.ok(v.markdown.split('\n').filter(l=>l.includes('outside.invalid')).every(l=>l.startsWith('    ')));
  assert.ok(v.markdown.split('\n').filter(l=>l.includes('<script>')).every(l=>l.startsWith('    ')));
  assert.equal(literal('a\n\nb'),'    a\n    \n    b');
});
test('view capacity omits whole records explicitly without changing raw bytes',()=>{
  const {bundle,bodies}=fixture({messages:[{id:'a',text:'x'.repeat(5000)},{id:'b',text:'small'}]});
  const before=Buffer.from(bodies.get('cap')),v=buildViews(bundle,bodies,{maxBytes:1200});
  assert.ok(v.coverage.omitted_records>0);
  assert.ok(rows(v).at(-1).omitted_records>0);
  assert.deepEqual(bodies.get('cap'),before);
});
test('partial SSE and non-UTF8 content do not become complete JSON',()=>{
  const f=fixture('data: {"type":"tool_use"}\n\ndata: partial','text/event-stream');
  f.bundle.captures[0].complete=false;
  let v=buildViews(f.bundle,f.bodies);
  assert.equal(rows(v)[0].complete,false);assert.match(rows(v)[0].payload_text,/data: partial/);
  f.bodies.set('cap',Buffer.from([0xff,0x80]));
  v=buildViews(f.bundle,f.bodies);assert.equal(rows(v)[0].representation,'raw_only');
});
test('direct assets require correct body hash, source and identity; safe filename and dedup',()=>{
  const f=fixture({messages:[]}),b=Buffer.from([0,255,128,1]),digest=sha(b);
  const c={id:'assetbody',run_id:'run',capture_kind:'asset',complete:true,status:200,content_type:'application/octet-stream',url:'https://claude.ai/api/frame/artifacts/fixture_binary',sha256:digest,export_sha256:digest,bytes:b.length};
  f.bundle.captures.push(c);f.bodies.set(c.id,b);
  const a={id:'asset',name:'../../malicious.html',disposition:'downloaded',source_capture_id:'cap',body_capture_id:c.id,capture_id:c.id,source_url:c.url,sha256:digest,byte_length:b.length};
  f.bundle.assets=[a,{...a,id:'duplicate'},{...a,id:'wrong',sha256:'0'.repeat(64)},{...a,id:'unknown',source_capture_id:'missing'}];
  let v=buildViews(f.bundle,f.bodies);
  assert.equal(v.entries.length,1);assert.equal(v.entries[0].name,'assets/asset-00001.bin');assert.deepEqual(v.entries[0].data,b);
  assert.equal(v.assets[1].path,v.assets[0].path);
  assert.equal(v.assets[2].disposition,'unverified_bytes');assert.equal(v.assets[3].disposition,'unverified_bytes');
  assert.equal(v.assets[0].original_verified,false);
  v=buildViews(f.bundle,f.bodies,{maxAssetBytes:0});assert.equal(v.entries.length,0);assert.equal(v.assets[0].disposition,'raw_retained_direct_asset_budget');
});
