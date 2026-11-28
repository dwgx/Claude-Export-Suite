'use strict';
// Offline, bounded projections. Raw bytes remain authoritative; no HTML or network.
const encoder = new TextEncoder();
const MAX_VIEW_BYTES = 16 * 1048576;
const MAX_ASSET_VIEW_BYTES = 24 * 1048576;
const MAX_VIEW_RECORDS = 20000;
const COLLECTIONS = ['chat_messages','messages','events','tasks','conversations','sessions','projects','artifacts','triggers','runs','data','items','results'];
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const string = x => typeof x === 'string' ? x : '';
const pointer = k => String(k).replace(/~/g,'~0').replace(/\//g,'~1');
const safeLine = x => String(x ?? '').replace(/[\u0000-\u001f\u007f]/g,' ').slice(0,160);
function literal(text) {
  // Indent every line so embedded HTML, images, links and fences are inert.
  return String(text).replace(/\r\n?/g,'\n').split('\n').map(x=>'    '+x).join('\n');
}
function blockText(payload) {
  if (typeof payload === 'string') return payload;
  if (!object(payload)) return '';
  const lines=[];
  for(const k of ['text','body','message','thinking','reasoning','output','result']) if(typeof payload[k]==='string')lines.push(k+':\n'+payload[k]);
  if(typeof payload.content==='string')lines.push(payload.content);
  if(Array.isArray(payload.content)) for(const b of payload.content){
    if(typeof b==='string')lines.push(b);
    else if(object(b)){
      const t=string(b.text)||string(b.thinking)||string(b.content);
      lines.push('['+safeLine(b.type||'block')+']\n'+(t||JSON.stringify(b,null,2)));
    }
  }
  return lines.join('\n\n');
}
function splitPayload(value) {
  const groups=Array.isArray(value)?[['',value]]:object(value)?COLLECTIONS.filter(k=>Array.isArray(value[k])).map(k=>['/'+pointer(k),value[k]]):[];
  const count=groups.reduce((n,g)=>n+g[1].length,0);
  const envelope=Array.isArray(value)?null:groups.length?Object.fromEntries(Object.entries(value).filter(([k])=>!groups.some(g=>g[0]==='/'+pointer(k)))):value;
  function* items(){for(const [prefix,array] of groups)for(let i=0;i<array.length;i++)yield {path:prefix+'/'+i,payload:array[i]};}
  return {envelope,count,items:items()};
}
function suffix(mime) {
  return ({'application/pdf':'.pdf','image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp',
    'image/gif':'.gif','text/plain':'.txt','text/csv':'.csv','text/markdown':'.md',
    'application/zip':'.zip','application/vnd.openxmlformats-officedocument.wordprocessingml.document':'.docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'.xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation':'.pptx'})[String(mime||'').split(';')[0].toLowerCase()]||'.bin';
}
function buildViews(bundle, bodies, options={}) {
  const max=options.maxBytes??MAX_VIEW_BYTES, assetMax=options.maxAssetBytes??MAX_ASSET_VIEW_BYTES;
  const showMd=options.markdown!==false,showRows=options.jsonl!==false,showAssets=options.directAssets!==false;
  if(!Number.isSafeInteger(max)||max<0||max>MAX_VIEW_BYTES||!Number.isSafeInteger(assetMax)||assetMax<0||assetMax>MAX_ASSET_VIEW_BYTES)throw Error('Invalid projection budget');
  const md=['# Claude Export — reading view\n\nPrivate, derived view. All source responses are in capture.json. Content is literal, not rendered as active HTML. Coverage is not account completeness.\n'];
  const rows=[], entries=[], assets=[], omissions=[], assetFiles=new Map();
  let used=0, assetBytes=0, omitted=0, accepted=0;
  const ids=new Map(bundle.captures.map((c,i)=>[c.id,{c,i}]));
  function add(row,section) {
    const line=showRows?JSON.stringify(row)+'\n':'', m=showMd&&section?section+'\n\n':'';
    const cost=encoder.encode(line).length+encoder.encode(m).length;
    if(accepted>=MAX_VIEW_RECORDS||used+cost>max){omitted++;if(omissions.length<100)omissions.push({capture_id:row.capture_id,source_ref:row.source_ref,kind:row.kind,reason:'view_budget'});return false;}
    if(line)rows.push(line);if(m)md.push(m);used+=cost;accepted++;return true;
  }
  if(showMd||showRows)for(let i=0;i<bundle.captures.length;i++){
    const c=bundle.captures[i],bytes=bodies.get(c.id),ref='capture.json#/captures/'+i;
    const meta={kind:'response',capture_id:c.id,run_id:c.run_id,product:c.product,status:c.status,complete:c.complete,sha256:c.export_sha256||c.sha256||null,source_ref:ref,content_type:c.content_type};
    const header=showMd?'## Response '+(i+1)+'\n\nSource: '+ref+'\n\n'+literal(JSON.stringify(meta)):'';
    const mime=String(c.content_type||'').toLowerCase();
    let value, decoded, parsed=false;
    if(bytes && c.capture_kind!=='asset'){
      try{decoded=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(mime.includes('json')||/^\s*[\[{]/.test(decoded)){value=JSON.parse(decoded);parsed=true;}}catch(_){}
    }
    if(parsed){
      const {envelope,items,count}=splitPayload(value);
      if(!add({...meta,payload:envelope,collection_items:count},header+(!showMd||count?'':'\n\n'+literal(blockText(value)||JSON.stringify(value,null,2))))){
        omitted+=count;continue;
      }
      let n=0;
      for(const it of items){
        if(accepted>=MAX_VIEW_RECORDS||used>=max){omitted+=count-n;break;}
        n++;
        const p=it.payload;
        const info=object(p)?Object.fromEntries(['role','sender','type','kind','uuid','id','event_id','parent_message_uuid','parent_uuid','created_at','updated_at','name','tool_use_id','model','status'].filter(k=>Object.hasOwn(p,k)).map(k=>[k,p[k]])):{};
        const row={kind:'item',capture_id:c.id,run_id:c.run_id,product:c.product,source_ref:ref+'/body_base64',body_pointer:it.path,payload:p};
        const heading=showMd?'### Record '+n+'\n\n'+literal(JSON.stringify(info))+'\n\n'+literal(blockText(p)||JSON.stringify(p,null,2)):'';
        add(row,heading);
      }
    } else if(decoded!==undefined && (mime.startsWith('text/')||mime.includes('json')||mime.includes('event-stream'))){
      add({...meta,payload_text:decoded,representation:'decoded text; may be incomplete'},showMd?header+'\n\n'+literal(decoded):'');
    } else add({...meta,representation:'raw_only',bytes:c.bytes},header+'\n\nBinary, unavailable, or non-text body: see raw capture.');
  }
  // Extract only bytes proven by a matching durable capture. Never trust filenames as paths.
  for(const a of bundle.assets||[]){
    const item=ids.get(a.body_capture_id),c=item?.c,bytes=c&&bodies.get(c.id);
    let file=null,reason=a.disposition||'unknown';
    if(a.disposition==='downloaded'){
      if(!c||!bytes||c.capture_kind!=='asset'||!c.complete||a.capture_id!==c.id||!a.source_capture_id||!ids.has(a.source_capture_id)||a.source_url!==c.url||!a.sha256||a.sha256!==c.export_sha256||a.sha256!==c.sha256||a.byte_length!==bytes.length||!Number.isInteger(c.status)||c.status<200||c.status>=300||/(?:application\/json|\+json|text\/html)/i.test(c.content_type||''))reason='unverified_bytes';
      else if(!showAssets)reason='raw_retained_direct_asset_disabled';
      else if(assetFiles.has(c.id)){file=assetFiles.get(c.id);reason='included';}
      else if(assetBytes+bytes.length>assetMax||entries.length>=2000)reason='raw_retained_direct_asset_budget';
      else {
        file='assets/asset-'+String(assets.length+1).padStart(5,'0')+suffix(c.content_type);
        entries.push({name:file,data:bytes});assetFiles.set(c.id,file);assetBytes+=bytes.length;reason='included';
      }
    }
    assets.push({asset_id:a.id||null,name:a.name||a.file_name||null,disposition:reason,source_capture_id:a.source_capture_id||null,body_capture_id:a.body_capture_id||null,sha256:a.sha256||null,byte_length:a.byte_length??null,path:file,original_verified:false});
  }
  const coverage={format:'claude-export-suite-quick-view',version:1,derived:true,raw_authoritative:true,
    requested:{markdown:showMd,jsonl:showRows,direct_assets:showAssets},records:accepted,record_limit:MAX_VIEW_RECORDS,omitted_records:omitted,omission_examples:omissions,view_bytes:used,view_budget:max,
    direct_asset_bytes:assetBytes,asset_budget:assetMax,assets_included:assets.filter(a=>a.path).length,
    assets_not_directly_included:assets.filter(a=>!a.path).length,account_completeness:'unverified',
    note:'Quick views do not reconstruct every branch or stream into a canonical transcript. JSON numbers use JavaScript parsing; source bytes remain authoritative.'};
  if(showMd)md.push('## View coverage\n\n'+literal(JSON.stringify(coverage,null,2))+'\n');
  if(showRows)rows.push(JSON.stringify({kind:'view_coverage',...coverage})+'\n');
  return {markdown:showMd?md.join('\n'):'',jsonl:rows.join(''),assets,entries,coverage};
}
module.exports={buildViews,literal,splitPayload,MAX_VIEW_BYTES,MAX_ASSET_VIEW_BYTES};
