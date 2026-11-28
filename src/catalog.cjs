'use strict';
// Local-only catalogue, explicit product discovery, and verification of native
// STORE ZIP backups. Never interprets a requested download as a saved file.
// A verified receipt proves observed response bytes, not server history.
const MAX_BACKUP_BYTES=192*1048576;
const MAX_RECEIPTS=8, MAX_RECEIPT_ROWS=12000;
const HASH=/^[a-f0-9]{64}$/;
const id=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,200}$/.test(x);
const hex=x=>typeof x==='string'&&HASH.test(x);
const arr=x=>Array.isArray(x)?x:[];
const enc=new TextEncoder();
const dec=()=>new TextDecoder('utf-8',{fatal:true});
const integer=(x,min,max)=>Number.isSafeInteger(x)&&x>=min&&x<=max;
const good=c=>c&&c.method==='GET'&&integer(c.status,200,299)&&c.complete===true&&!!c.finished_at&&!c.url_redacted;
function endpoint(core,c){
  try{return core.describeEndpoint(c.url);}catch(_){return null;}
}
function scopeOf(core,c){
  const d=endpoint(core,c);if(!d)return null;
  const org=d.org_id||new URL(d.url).searchParams.get('org');
  return core.nativeId(org)||null;
}
function signature(c){
  if(!c||!id(c.id)||!id(c.run_id)||!hex(c.sha256)||!integer(c.bytes,0,32*1048576)||!integer(c.status,100,599)||c.complete!==true||!c.finished_at)return null;
  // No titles, URLs, cursor values, or response text in the shared index.
  return [c.run_id,c.id,c.sha256,c.bytes,c.status].join('|');
}
function validReceipt(r){
  return r&&[1,2].includes(r.version)&&hex(r.archive_sha256)&&typeof r.verified_at==='string'&&Number.isFinite(Date.parse(r.verified_at))&&Array.isArray(r.responses)&&r.responses.length<=MAX_RECEIPT_ROWS&&r.responses.every(x=>typeof x==='string'&&x.length<=600&&/^[A-Za-z0-9_-]+\|[A-Za-z0-9_-]+\|[a-f0-9]{64}\|\d+\|\d+$/.test(x))&&(r.version===1||(Array.isArray(r.equivalent)&&r.equivalent.length<=r.responses.length&&r.equivalent.every(hex)));
}
function cleanReceipts(value){
  const seen=new Set(),out=[];let count=0;
  for(const r of arr(value).filter(validReceipt).sort((a,b)=>b.verified_at.localeCompare(a.verified_at))){
    if(seen.has(r.archive_sha256))continue;
    if(out.length>=MAX_RECEIPTS||count+r.responses.length>MAX_RECEIPT_ROWS)continue;
    seen.add(r.archive_sha256);count+=r.responses.length;
    out.push({version:r.version,archive_sha256:r.archive_sha256,verified_at:r.verified_at,responses:[...new Set(r.responses)],equivalent:r.version===2?[...new Set(r.equivalent)]:[]});
  }return out;
}
async function scopedContentKey(core,c,hash){
  try{
    if(!good(c)||!signature(c)||c.capture_kind==='asset'||!core.isReadUrl(c.url))return null;
    const d=endpoint(core,c),scope=scopeOf(core,c);
    if(!d||!scope||d.kind==='organizations')return null;
    return await hash(enc.encode(JSON.stringify(['scoped_response_v1',scope,core.canonicalUrl(c.url),c.method,c.status,c.bytes,c.sha256])));
  }catch(_){return null;}
}
async function equivalentKeys(core,captures,receipts,hash){
  const keys=new Map();
  if(!cleanReceipts(receipts).some(r=>r.equivalent.length))return keys;
  // Bound work and leave everything outside the budget unclassified/new.
  const candidates=captures.filter(c=>good(c)&&signature(c)&&scopeOf(core,c)).slice(0,MAX_RECEIPT_ROWS);
  for(let i=0;i<candidates.length;i+=16){
    await Promise.all(candidates.slice(i,i+16).map(async c=>{const key=await scopedContentKey(core,c,hash);if(key)keys.set(c.id,key);}));
  }
  return keys;
}
function catalogue(core,runs,captures,snapshots,issues,receipts,keys=new Map()){
  const verified=cleanReceipts(receipts),byRun=new Map(),byId=new Map(),known=new Set(verified.flatMap(r=>r.responses)),equivalent=new Set(verified.flatMap(r=>r.equivalent));
  for(const r of runs){if(id(r.id))byRun.set(r.id,{id:r.id,started_at:r.started_at||'',producer_version:r.producer_version||null,page_url:r.page_url||'',products:new Set(),sessions:new Set(),scopes:new Set(),unbound:false,responses:0,bytes:0,backed:0,equal_scoped:0,new_responses:0,incomplete:0,snapshots:0,issues:0,pending:0,dependencies:new Set(),product_stats:{}});}
  for(const c of captures){
    const r=byRun.get(c.run_id);if(!r)continue;
    byId.set(c.id,c.run_id);const d=endpoint(core,c);
    r.responses++;r.bytes+=integer(c.bytes,0,Number.MAX_SAFE_INTEGER)?c.bytes:0;
    const sig=signature(c);
    const key=d?.product||"unknown",stat=r.product_stats[key]||(r.product_stats[key]={responses:0,bytes:0,incomplete:0});
    stat.responses++;stat.bytes+=integer(c.bytes,0,Number.MAX_SAFE_INTEGER)?c.bytes:0;
    if(!c.complete||!c.finished_at||!sig)stat.incomplete++;
    if(sig&&known.has(sig))r.backed++;else if(sig&&keys.has(c.id)&&equivalent.has(keys.get(c.id))){r.backed++;r.equal_scoped++;}else r.new_responses++;
    if(!c.complete||!c.finished_at||!sig)r.incomplete++;
    if(d){
      r.products.add(d.product);
      if(c.provenance?.context_product==='duet'&&d.product==='cloud_sessions')r.products.add('duet');
      if(d.native_id)r.sessions.add(d.native_id);
      if(good(c)&&d.kind!=='organizations'){
        const scope=scopeOf(core,c);if(scope)r.scopes.add(scope);else r.unbound=true;
      }
    }
  }
  for(const s of snapshots){const r=byRun.get(s.run_id);if(r){r.snapshots++;r.bytes+=integer(s.bytes,0,Number.MAX_SAFE_INTEGER)?s.bytes:0;}}
  for(const i of issues){const r=byRun.get(i.run_id);if(r)r.issues++;}
  for(const source of runs){
    const r=byRun.get(source.id);if(!r)continue;
    const jobs=arr(source.jobs).length?source.jobs:source.job?[source.job]:[];
    for(const job of jobs){
      r.pending+=arr(job.queue).length;r.issues+=arr(job.issues).length;
      for(const v of [...arr(job.receipts).map(x=>x.capture_id),...arr(job.queue).map(x=>x.source_capture_id),...arr(job.assets).flatMap(x=>[x.source_capture_id,x.capture_id,x.body_capture_id,x.metadata_capture_id])]){
        if(!v)continue;const owner=byId.get(v);
        if(owner&&owner!==r.id)r.dependencies.add(owner);
        if(!owner)r.dependencies.add('missing-reference');
      }
    }
  }
  return [...byRun.values()].map(r=>{
    if(!r.products.size)r.products.add(core.pageProduct(r.page_url)||'unknown');
    const scopes=[...r.scopes].sort(),products=[...r.products].sort(),sessions=[...r.sessions].sort(),dependencies=[...r.dependencies].sort();
    return {...r,products,sessions,scopes,dependencies,scope_state:scopes.length>1?'mixed':!scopes.length?'unbound':r.unbound?'partially_bound':'scoped',
      // Only the response bytes are tracked by receipts. DOM and job changes
      // are not covered by the byte index and cannot authorize deletion.
      response_state:!r.responses?'empty':r.incomplete?'incomplete':r.new_responses?'new_or_changed':'previously_verified_bytes'};
  }).sort((a,b)=>String(b.started_at).localeCompare(String(a.started_at))||a.id.localeCompare(b.id));
}
function filterRows(rows,{product='all',query='',status='all'}={}){
  const q=String(query).trim().toLowerCase();
  return rows.filter(r=>(product==='all'||r.products.includes(product))&&(status==='all'||r.response_state===status)&&(!q||[r.id,r.started_at,...r.products,...r.sessions,...r.scopes].some(x=>String(x).toLowerCase().includes(q))));
}
function suggest(rows,{currentRun,scope,includeUnbound=false,changedOnly=true,maxRuns=40,maxBytes=88*1048576}={}){
  const selected=[],excluded={identity:0,covered:0,empty:0,budget:0};let bytes=0;
  const sorted=[...rows].sort((a,b)=>Number(b.id===currentRun)-Number(a.id===currentRun));
  for(const r of sorted){
    if(!r.responses&&!r.snapshots&&!r.pending){excluded.empty++;continue;}
    if(r.scope_state==='mixed'||(scope&&r.scopes.some(s=>s!==scope))){excluded.identity++;continue;}
    if(r.id!==currentRun){
      const same=!!scope&&r.scope_state==='scoped'&&r.scopes[0]===scope;
      const allowedUnknown=includeUnbound&&['unbound','partially_bound'].includes(r.scope_state)&&r.scopes.every(s=>s===scope);
      if(!same&&!allowedUnknown){excluded.identity++;continue;}
    }
    if(changedOnly&&r.response_state==='previously_verified_bytes'&&!r.pending&&!r.issues){excluded.covered++;continue;}
    if(selected.length>=maxRuns||bytes+r.bytes>maxBytes){excluded.budget++;continue;}
    selected.push(r.id);bytes+=r.bytes;
  }
  return {selected,bytes,excluded};
}
function updateSeeds(core,captures,page,products,scope,includeArchived){
  if(new URL(page,core.ORIGIN).origin!==core.ORIGIN||!Array.isArray(products)||!products.length)throw Error('Invalid explicit update scope');
  const routes=core.seedsFromObserved(captures,page,scope,{products,includeArchived});
  const seeds=new Map(routes.map(r=>[r.url,r]));
  const add=(path)=>{const u=core.ORIGIN+path;if(core.isReadUrl(u)){const url=core.canonicalUrl(u);if(!seeds.has(url))seeds.set(url,{url,evidence:'reviewed_explicit_multi_product_catalogue'});}};
  if(products.includes('legacy_chat')&&core.nativeId(scope))add('/api/organizations/'+scope+'/chat_conversations');
  if(products.includes('cloud_sessions'))add('/v1/code/sessions?limit=50&omit_bound_device=true');
  if(products.includes('duet'))add('/v1/code/channels');
  const discovered=new Set([...seeds.values()].map(s=>core.describeEndpoint(s.url)?.product));
  return {seeds:[...seeds.values()],missing:products.filter(p=>!discovered.has(p))};
}
const CRC=Uint32Array.from({length:256},(_,n)=>{let c=n;for(let i=0;i<8;i++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
function crc(bytes){let c=0xffffffff;for(let i=0;i<bytes.length;i++)c=CRC[(c^bytes[i])&255]^(c>>>8);return(c^0xffffffff)>>>0;}
function safeName(n){
  return typeof n==='string'&&n.length>0&&n.length<=1024&&!n.startsWith('/')&&!n.includes('\\')&&!/^[A-Za-z]:/.test(n)&&!/[^\x20-\x7e]/.test(n)&&!n.split('/').some(p=>p===''||p==='.'||p==='..');
}
function readStoreZip(data){
  const b=data instanceof Uint8Array?data:new Uint8Array(data);
  if(b.length<22||b.length>MAX_BACKUP_BYTES)throw Error('ZIP size outside local verification limit');
  const v=new DataView(b.buffer,b.byteOffset,b.byteLength),e=b.length-22;
  if(v.getUint32(e,true)!==0x06054b50||v.getUint16(e+4,true)||v.getUint16(e+6,true)||v.getUint16(e+20,true))throw Error('Only native non-spanned STORE ZIP is supported here');
  const count=v.getUint16(e+10,true),size=v.getUint32(e+12,true),start=v.getUint32(e+16,true);
  if(count!==v.getUint16(e+8,true)||!integer(count,1,2048)||start+size!==e)throw Error('Invalid ZIP directory');
  const files=new Map(),ranges=[],names=new Set();let p=start;
  for(let i=0;i<count;i++){
    if(p+46>e||v.getUint32(p,true)!==0x02014b50)throw Error('Invalid central entry');
    const flags=v.getUint16(p+8,true),method=v.getUint16(p+10,true),crcValue=v.getUint32(p+16,true),packed=v.getUint32(p+20,true),raw=v.getUint32(p+24,true);
    const nl=v.getUint16(p+28,true),xl=v.getUint16(p+30,true),cl=v.getUint16(p+32,true),offset=v.getUint32(p+42,true);
    if(flags!==0x0800||method!==0||packed!==raw||xl||cl||v.getUint16(p+34,true)||p+46+nl>e||offset+30>start)throw Error('Unsupported or malformed ZIP member');
    const name=dec().decode(b.subarray(p+46,p+46+nl)),fold=name.toLowerCase();
    if(!safeName(name)||names.has(fold))throw Error('Unsafe or duplicate ZIP member');
    names.add(fold);p+=46+nl;
    if(v.getUint32(offset,true)!==0x04034b50||v.getUint16(offset+6,true)!==flags||v.getUint16(offset+8,true)!==method||v.getUint32(offset+14,true)!==crcValue||v.getUint32(offset+18,true)!==packed||v.getUint32(offset+22,true)!==raw||v.getUint16(offset+26,true)!==nl||v.getUint16(offset+28,true))throw Error('ZIP local/central mismatch');
    const payload=offset+30+nl,end=payload+raw;
    if(end>start||dec().decode(b.subarray(offset+30,payload))!==name)throw Error('Invalid local member bounds/name');
    const member=b.subarray(payload,end);
    if(((v.getUint32(p-46-nl+38,true)>>>16)&0o170000)===0o120000)throw Error('ZIP symbolic link rejected');
    if(crc(member)!==crcValue)throw Error('ZIP member CRC/digest mismatch');
    ranges.push([offset,end]);files.set(name,member);
  }
  if(p!==e)throw Error('Extra ZIP directory data');
  let end=0;for(const [a,z] of ranges.sort((a,b)=>a[0]-b[0])){if(a!==end)throw Error('Overlapping or hidden ZIP data');end=z;}
  if(end!==start)throw Error('Hidden local ZIP data');
  return files;
}
function decodeBody(s,expected){
  if(typeof s!=='string'||s.length!==4*Math.ceil(expected/3)||!/^[A-Za-z0-9+/]*={0,2}$/.test(s)||!integer(expected,0,32*1048576))throw Error('Invalid capture body encoding');
  const out=new Uint8Array(expected);let pos=0;
  for(let i=0;i<s.length;i+=65536){const q=atob(s.slice(i,i+65536));if(pos+q.length>expected)throw Error('Capture body length mismatch');for(let j=0;j<q.length;j++)out[pos++]=q.charCodeAt(j);}
  if(pos!==expected)throw Error('Capture body length mismatch');return out;
}
async function verifyBackup(data,hash,core=null){
  const b=data instanceof Uint8Array?data:new Uint8Array(data),files=readStoreZip(b);
  const sums=files.get('SHA256SUMS'),capture=files.get('capture.json');
  if(!sums||!capture||sums.length>1048576)throw Error('Native archive manifest and capture.json required');
  const expected=new Map();
  for(const line of dec().decode(sums).split(/\r?\n/).filter(Boolean)){
    const m=line.match(/^([a-f0-9]{64})  (.+)$/);
    if(!m||expected.has(m[2])||m[2]==='SHA256SUMS'||!safeName(m[2]))throw Error('Invalid SHA256SUMS');
    expected.set(m[2],m[1]);
  }
  if(expected.size!==files.size-1||[...files.keys()].some(n=>n!=='SHA256SUMS'&&!expected.has(n)))throw Error('ZIP manifest member set mismatch');
  for(const [name,digest] of expected)if(await hash(files.get(name))!==digest)throw Error('ZIP member digest mismatch');
  const bundle=JSON.parse(dec().decode(capture));
  if(bundle?.format!=='claude-export-suite-capture'||bundle.version!==1||!Array.isArray(bundle.captures)||bundle.captures.length>MAX_RECEIPT_ROWS)throw Error('Unsupported capture envelope');
  const responses=[],equivalent=[],seen=new Set();let unverified=0,total=0;
  for(const c of bundle.captures){
    if(!c||!id(c.id)||seen.has(c.id)||!integer(c.bytes,0,32*1048576)||!hex(c.export_sha256))throw Error('Invalid or duplicate capture metadata');
    seen.add(c.id);total+=c.bytes;if(total>96*1048576)throw Error('Capture size outside verification limit');
    const bytes=decodeBody(c.body_base64,c.bytes);
    if(await hash(bytes)!==c.export_sha256)throw Error('Capture digest mismatch');
    const key=signature(c);
    if(key&&c.integrity==='verified_capture_digest'&&c.sha256===c.export_sha256){responses.push(key);if(core){const scoped=await scopedContentKey(core,c,hash);if(scoped)equivalent.push(scoped);}}else unverified++;
  }
  return {receipt:{version:2,archive_sha256:await hash(b),verified_at:new Date().toISOString(),responses,equivalent:[...new Set(equivalent)]},members_verified:expected.size,responses_verified:responses.length,unverified_responses:unverified,account_completeness:'unverified'};
}
const MAX_SET_BYTES=128*1048576;
async function archiveSetEntries(input,hash,core,onProgress=()=>{}){
  const files=Array.from(input||[]);
  if(files.length<2||files.length>8||files.some(f=>!f||!integer(f.size,22,MAX_BACKUP_BYTES)||typeof f.arrayBuffer!=='function')||files.reduce((n,f)=>n+f.size,0)>MAX_SET_BYTES)
    throw Error('Choose 2–8 native backup ZIPs, at most 128 MiB in total');
  const entries=[],sources=[];
  for(let i=0;i<files.length;i++){
    onProgress(i,files.length);
    const bytes=new Uint8Array(await files[i].arrayBuffer());
    if(bytes.length!==files[i].size)throw Error('Selected file size changed');
    const checked=await verifyBackup(bytes,hash,core);
    const name='sources/source-'+String(i+1).padStart(3,'0')+'.zip';
    entries.push({name,data:bytes});
    sources.push({path:name,bytes:bytes.length,sha256:checked.receipt.archive_sha256,members_verified:checked.members_verified,responses_verified:checked.responses_verified,unverified_responses:checked.unverified_responses});
  }
  const manifest={format:'claude-export-suite-archive-set',version:1,source_count:sources.length,sources,account_completeness:'unverified',identity_policy:'independent sources; no semantic deduplication'};
  entries.push({name:'archive-set.json',data:enc.encode(JSON.stringify(manifest,null,2))},
    {name:'README.txt',data:enc.encode('Claude Export Suite - private archive set\n\nEach sources/*.zip is an unchanged, independently verified native capture. Different accounts/workspaces may be present. Open individual source reading views or run python archive.py archive-set.zip --output combined.zip for typed consolidation. This container is not a browser checkpoint or a complete account export. No files are uploaded.\n')});
  const lines=[];for(const e of entries)lines.push(await hash(e.data)+'  '+e.name);
  entries.push({name:'SHA256SUMS',data:enc.encode(lines.join('\n')+'\n')});
  onProgress(files.length,files.length);
  return {entries,manifest};
}
module.exports={MAX_SET_BYTES,archiveSetEntries,MAX_BACKUP_BYTES,MAX_RECEIPTS,MAX_RECEIPT_ROWS,scopeOf,signature,cleanReceipts,scopedContentKey,equivalentKeys,catalogue,filterRows,suggest,updateSeeds,readStoreZip,verifyBackup};
