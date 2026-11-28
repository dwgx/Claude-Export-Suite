// ==UserScript==
// @name         Claude Export Suite
// @namespace    claude-export-suite
// @version      0.8.0
// @description  Claude Chat / Cloud sessions / Duet / Projects / Artifacts / Scheduled 的统一私有归档工具。只读、原文保留、断点和缺口可检查。
// @match        https://claude.ai/*
// @grant        none
// @sandbox      raw
// @run-at       document-start
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const Core = (() => { const module = { exports: {} };
'use strict';
// Pure policy, discovery and durable queue logic. Transport owns network and storage.
const VERSION = '0.8.0';
const ORIGIN = 'https://claude.ai';
const PRODUCTS = ['legacy_chat', 'cloud_sessions', 'duet', 'projects', 'artifacts', 'scheduled', 'unknown'];
const BAD_SEGMENT = /^(?:auth|oauth|login|logout|credentials?|secrets?|tokens?|settings|permissions?|members|accounts|syncs?|share|mark_read|composer_notices|presence|telemetry|rum|event_logging|track|marketplaces|execute|start|stop|cancel|delete|revoke|migration|run)$/i;
const SAFE_QUERY = new Set(['limit','offset','page_size','cursor','next_cursor','page_token','before','after','sort_order','order_by','filter','archived','is_archived','include_has_archived','include_harmony_projects','light_settings','consistency','omit_bound_device','only_trigger_sessions','exclude_session_bound_one_shots','exclude_tags','exclude_types','omit_timeline','omit_app_fields','include_unread_routine_posts','rel','empty','thumb','org','with_folder','through_folders','sort','totals_only','include_has_sync_sources','include_counts','compact','tree','rendering_mode','render_all_tools','include_latest_published_artifact_uuid']);
const BOOLEAN_QUERY = new Set(['archived','is_archived','include_has_archived','include_harmony_projects','light_settings','omit_bound_device','only_trigger_sessions','exclude_session_bound_one_shots','omit_timeline','omit_app_fields','include_unread_routine_posts','empty','thumb','with_folder','through_folders','totals_only','include_has_sync_sources','include_counts','compact','tree','render_all_tools','include_latest_published_artifact_uuid']);
const POSITION_QUERY = new Set(['cursor','next_cursor','page_token','before','after','offset']);
const PAGING_QUERY = new Set([...POSITION_QUERY,'limit','page_size']);
const SENSITIVE = /(?:token|auth|cookie|password|passwd|secret|credential|sessionkey|session_key|signature|api[-_]?key|x-amz-|x-goog-)/i;
const PAGE_TOKEN = /^(?:cursor|next_cursor|page_token|before|after)$/;
const MAX_FRONTIER = 10000, MAX_DEPTH = 32, MAX_ASSETS = 10000, MAX_ISSUES = 20000;
const MAX_CHECKPOINT_BYTES = 8 * 1048576;
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = value => JSON.parse(JSON.stringify(value));
const nativeId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(value) ? value : null;
const nonempty = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

class SuiteError extends Error {
  constructor(code, message, detail = {}) {
    super(message); this.name = 'SuiteError'; this.code = code; Object.assign(this, detail);
  }
}
function fail(code, message) { throw new SuiteError(code, message); }

function rawUrlSafe(raw, relativeNext = false) {
  if (typeof raw !== 'string' || !raw || raw.length > 16384 || /[\u0000-\u0020\u007f\\#]/.test(raw)) return false;
  const path = raw.split('?')[0];
  if (/%(?:2f|5c|2e)/i.test(path) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) return false;
  if (!relativeNext && !raw.startsWith('/') && !/^https:\/\//i.test(raw)) return false;
  return true;
}
function parsedUrl(value) {
  if (!rawUrlSafe(value)) return null;
  try {
    const u = new URL(value, ORIGIN);
    if (u.origin !== ORIGIN || u.username || u.password || u.hash || u.pathname.includes('//')) return null;
    if (u.pathname.split('/').some(part => BAD_SEGMENT.test(part))) return null;
    return u;
  } catch (_) { return null; }
}
function nonPagingQuery(u) {
  return [...u.searchParams.entries()].filter(([key]) => !PAGING_QUERY.has(key))
    .sort(([a,av],[b,bv]) => a.localeCompare(b) || av.localeCompare(bv));
}
function describeEndpoint(value) {
  const u = parsedUrl(value); if (!u) return null;
  const p = u.pathname; let d = null, m;
  if (p === '/api/organizations') d = { product:'unknown',kind:'organizations',mode:'list',paging:'none',keys:['organizations','data','items'] };
  else if ((m = p.match(/^\/api\/organizations\/([^/]+)\/(chat_conversations_v2|chat_conversations)(?:\/([^/]+))?$/))) {
    if (!nativeId(m[1]) || (m[3] && !nativeId(m[3]))) return null;
    // The public-source legacy list is a bare GET. Only an observed offset or
    // the separately observed v2 list supplies an offset contract.
    d = { product:'legacy_chat',kind:m[3]?'conversation':'conversations',mode:m[3]?'detail':'list',paging:m[3]?'none':m[2]==='chat_conversations_v2'||u.searchParams.has('offset')?'offset':'none',keys:['chat_conversations','conversations','data','items'],org_id:m[1],native_id:m[3]||null };
  } else if ((m = p.match(/^\/api\/organizations\/([^/]+)\/(projects_v2|projects)(?:\/([^/]+)(?:\/(docs|files|conversations_v2|kb\/stats)(?:\/([^/]+))?)?)?$/))) {
    if (!nativeId(m[1]) || (m[3]&&!nativeId(m[3])) || (m[5]&&!nativeId(m[5]))) return null;
    const detail = !!m[5] || (!!m[3]&&!m[4]) || m[4]==='kb/stats';
    d = { product:'projects',kind:m[4]||(m[3]?'project':'projects'),mode:detail?'detail':'list',paging:detail?'none':'offset',keys:['projects','documents','files','conversations','data','items'],org_id:m[1],native_id:m[3]||null };
  } else if ((m = p.match(/^\/api\/organizations\/([^/]+)\/user_artifacts(?:\/([^/]+))?$/))) {
    if (!nativeId(m[1]) || (m[2]&&!nativeId(m[2]))) return null;
    d = { product:'artifacts',kind:'artifacts',mode:m[2]?'detail':'list',paging:m[2]?'none':'offset',keys:['artifacts','data','items'],org_id:m[1],native_id:m[2]||null };
  } else if ((m = p.match(/^\/api\/frame\/(frames|folders|artifacts)(?:\/([^/]+))?$/))) {
    if (m[2]&&!nativeId(m[2])) return null;
    d = { product:'artifacts',kind:m[1],mode:m[2]&&m[2]!=='external'?'detail':'list',paging:'cursor',keys:[m[1],'data','items'],native_id:m[2]||null };
  } else if ((m = p.match(/^\/v1\/code\/sessions(?:\/([^/]+)(?:\/(events)(?:\/(stream))?)?)?$/))) {
    if (m[1]&&!nativeId(m[1])) return null;
    d = { product:'cloud_sessions',kind:m[2]?'events':m[1]?'session':'sessions',mode:m[3]?'stream':m[1]&&!m[2]?'detail':'list',paging:'cursor',keys:m[2]?['data','events','items']:['data','sessions','items'],native_id:m[1]||null };
  } else if ((m = p.match(/^\/v1\/code\/(channels|channel-groups)(?:\/([^/]+)(?:\/(messages|tasks))?)?$/))) {
    if (m[2]&&!nativeId(m[2])) return null;
    d = { product:'duet',kind:m[3]||m[1],mode:m[2]&&!m[3]?'detail':'list',paging:'cursor',keys:[m[3]||m[1].replace('-','_'),'data','items'],native_id:m[2]||null };
  } else if ((m = p.match(/^\/v1\/code\/aibo\/(project|channels\/[^/]+(?:\/(?:tasks|messages))?|tasks(?:\/[^/]+)?|schedules(?:\/[^/]+)?|channels)$/))) {
    const pieces = m[1].split('/'); if (pieces.some(x => !nativeId(x))) return null;
    const kind = pieces[pieces.length-1];
    d = { product:'duet',kind,mode:['tasks','messages','schedules','channels'].includes(kind)?'list':'detail',paging:'cursor',keys:[kind,'data','items'] };
  } else if ((m = p.match(/^\/v1\/code\/(triggers|webhook-triggers)(?:\/([^/]+)(?:\/(runs))?)?$/))) {
    if (m[2]&&!nativeId(m[2])) return null;
    d = { product:'scheduled',kind:m[3]||m[1],mode:m[2]&&!m[3]?'detail':'list',paging:'cursor',keys:[m[3]||m[1].replace('-','_'),'triggers','data','items'],native_id:m[2]||null };
  } else if ((m = p.match(/^\/v1\/design\/(projects(?:\/([^/]+))?|org\/received-projects)$/))) {
    if (m[2]&&!nativeId(m[2])) return null;
    d = { product:'artifacts',kind:'design_projects',mode:m[2]?'detail':'list',paging:'cursor',keys:['projects','data','items'] };
  }
  return d ? {...d,url:u.href,filters:nonPagingQuery(u)} : null;
}
function queryAllowed(d) {
  const u = new URL(d.url), seen = new Set();
  for (const [key,value] of u.searchParams) {
    if (!SAFE_QUERY.has(key) || seen.has(key) || /[\u0000-\u001f\u007f]/.test(value)) return false;
    seen.add(key);
    if (key==='limit'||key==='page_size') {
      if (!/^[1-9]\d*$/.test(value)||!integer(Number(value),1,1000)) return false;
    } else if (key==='offset') {
      if (!/^(?:0|[1-9]\d*)$/.test(value)||!integer(Number(value),0,1000000000)) return false;
    } else if (BOOLEAN_QUERY.has(key)) {
      if (!/^(?:true|false|0|1)$/i.test(value)) return false;
    } else if (key==='sort_order') {
      if (!/^(?:asc|desc)$/i.test(value)) return false;
    } else if (key==='rendering_mode') {
      if (value!=='messages') return false;
    } else if (key==='org') {
      if (!nativeId(value)||(d.org_id&&d.org_id!==value)) return false;
    } else if (PAGE_TOKEN.test(key)) {
      if (!value || value.length>4096 || /\s/.test(value)) return false;
    } else if (!value || value.length>1024) return false;
  }
  return true;
}
function isCaptureUrl(url) { const d=describeEndpoint(url); return !!d&&queryAllowed(d); }
function isReadUrl(url) { const d=describeEndpoint(url); return !!d&&d.mode!=='stream'&&queryAllowed(d); }
function isAssetUrl(url) {
  const d=describeEndpoint(url); if (!d||d.mode!=='detail'||!queryAllowed(d)) return false;
  const p=new URL(d.url).pathname;
  return /^\/api\/organizations\/[^/]+\/projects\/[^/]+\/(?:files|docs)\/[^/]+$/.test(p)
    || /^\/api\/frame\/(?:frames|artifacts)\/[^/]+$/.test(p);
}
function sanitizeUrl(value) {
  try {
    const u=new URL(value,ORIGIN); u.username=''; u.password=''; u.hash='';
    for (const key of [...u.searchParams.keys()]) if (SENSITIVE.test(key)&&!PAGE_TOKEN.test(key)) u.searchParams.set(key,'[REDACTED]');
    return u.href;
  } catch (_) { return '[invalid URL]'; }
}
function canonicalUrl(value) {
  if (!isCaptureUrl(value)) fail('scope_rejected','URL 不在已识别的内容读取范围');
  const u=new URL(value,ORIGIN); u.searchParams.sort(); return u.href;
}
function fullEventsUrl(value) {
  const d=describeEndpoint(value);
  if (!isReadUrl(value)||d.kind!=='events') fail('not_events','不是已识别的非流式事件读取接口');
  const u=new URL(d.url);
  for (const key of POSITION_QUERY) u.searchParams.delete(key);
  u.searchParams.delete('exclude_types'); u.searchParams.set('sort_order','asc'); u.searchParams.set('limit','150');
  return canonicalUrl(u.href);
}
function initialUrl(value) {
  if (!isReadUrl(value)) fail('scope_rejected','读取路径或查询参数不在白名单');
  const d=describeEndpoint(value),u=new URL(d.url);
  if (d.kind==='events') return fullEventsUrl(value);
  if (d.mode==='list') for (const key of POSITION_QUERY) {
    if (key==='offset'&&u.searchParams.has(key)) u.searchParams.set(key,'0');
    else u.searchParams.delete(key);
  }
  return canonicalUrl(u.href);
}
function pageProduct(value) {
  const u=parsedUrl(value); if (!u) return 'unknown';
  const p=u.pathname;
  if (/^\/duet(?:\/|$)/.test(p)) return 'duet';
  if (/^\/code(?:\/|$)/.test(p)) return 'cloud_sessions';
  if (/^\/chat\/[A-Za-z0-9_-]+$/.test(p)) return 'legacy_chat';
  if (/^\/(?:cowork\/)?projects?(?:\/|$)/.test(p)) return 'projects';
  if (/^\/artifacts?(?:\/|$)/.test(p)) return 'artifacts';
  if (/^\/scheduled(?:-task)?(?:\/|$)/.test(p)) return 'scheduled';
  return 'unknown';
}
function selectedProduct(d,products=PRODUCTS) {
  return products.includes(d.product)||(d.kind==='organizations'&&products.includes('legacy_chat'))
    ||(products.includes('duet')&&d.product==='cloud_sessions'&&['session','events'].includes(d.kind)&&d.mode!=='stream');
}
function endpointOrg(d) { return d.org_id||new URL(d.url).searchParams.get('org')||null; }
function scopeAllows(d,scope) { const org=endpointOrg(d); return !org||org===scope; }
function checkedProducts(value) {
  if (!Array.isArray(value)||!value.length||value.length>PRODUCTS.length||new Set(value).size!==value.length||value.some(x=>!PRODUCTS.includes(x))) fail('invalid_products','产品读取范围无效');
  return [...value];
}
function seedsFromObserved(captures,pageUrl,orgId,options={}) {
  const seeds=[],seen=new Set(),products=checkedProducts(options.products||PRODUCTS);
  const scope=nativeId(orgId)||null;
  const add=(url,evidence,extra={})=>{
    const d=describeEndpoint(url);
    if (!isReadUrl(url)||!selectedProduct(d,products)||(scope&&!scopeAllows(d,scope))) return;
    const key=canonicalUrl(url);
    if (!seen.has(key)) { seen.add(key); seeds.push({url:key,evidence,...extra}); }
  };
  for (const capture of captures||[]) {
    if (!capture||capture.method!=='GET'||!isReadUrl(capture.url)||capture.url_redacted) continue;
    const d=describeEndpoint(capture.url);
    // A Duet selection may follow explicit linked sessions, never a general Code catalogue.
    if(d.product==='cloud_sessions'&&!products.includes('cloud_sessions')) continue;
    add(initialUrl(capture.url),'observed_get',{source_capture_id:capture.id});
    if (options.includeArchived&&d.kind==='conversations'&&new URL(capture.url,ORIGIN).searchParams.has('archived')) {
      const u=new URL(initialUrl(capture.url)); u.searchParams.set('archived','true');
      add(u.href,'observed_get_archived_variant',{source_capture_id:capture.id});
    }
  }
  const page=parsedUrl(pageUrl);
  if (options.currentPage&&page) {
    let m;
    if ((m=page.pathname.match(/^\/chat\/([^/]+)$/))&&nativeId(m[1])&&scope)
      add(ORIGIN+'/api/organizations/'+scope+'/chat_conversations/'+m[1]+'?tree=True&rendering_mode=messages&render_all_tools=true','legacy_source_get');
    if ((m=page.pathname.match(/^\/code\/([^/]+)$/))&&nativeId(m[1]))
      add(ORIGIN+'/v1/code/sessions/'+m[1]+'/events?limit=150&sort_order=asc','legacy_source_get');
  }
  return seeds;
}

// Narrow, user-started bootstrap for the current page. These templates were
// observed in the earlier web investigation; they are not an official API.
function bootstrapSeeds(pageUrl,products,scope=null) {
  if(!parsedUrl(pageUrl))return [];
  const selected=checkedProducts(products||PRODUCTS), product=pageProduct(pageUrl);
  const routes=[];
  if(product==='duet'&&selected.includes('duet'))routes.push('/v1/code/channels');
  if(product==='cloud_sessions'&&selected.includes('cloud_sessions'))routes.push('/v1/code/sessions?limit=50&omit_bound_device=true');
  if(!routes.length&&selected.includes('legacy_chat')){
    if(scope&&nativeId(scope))routes.push('/api/organizations/'+scope+'/chat_conversations');
    else routes.push('/api/organizations');
  }
  return routes.map(path=>({url:canonicalUrl(ORIGIN+path),evidence:'reviewed_product_bootstrap'}));
}

function collectionItems(body,d) {
  if (d.mode==='detail') {
    if (!object(body)) fail('schema_mismatch','详情响应不是对象');
    if (d.kind==='conversation'&&!Array.isArray(body.chat_messages)&&!Array.isArray(body.messages)&&!body.session_id&&!body.session)
      fail('schema_mismatch','会话响应没有已识别的消息集合或关联 session；原响应仍保留');
    return [body];
  }
  if (Array.isArray(body)) return body;
  if (object(body)) for (const key of d.keys) if (Array.isArray(body[key])) return body[key];
  fail('schema_mismatch','目录或事件响应没有已识别的数组；未按零条成功处理');
}
function field(body,names) {
  for (const name of names) {
    let value=body,ok=true;
    for (const key of name.split('.')) {
      if (!value||typeof value!=='object'||!own(value,key)) { ok=false; break; }
      value=value[key];
    }
    if (ok) return {present:true,value,name};
  }
  return {present:false};
}
function samePageScope(a,b) {
  const ua=new URL(a),ub=new URL(b);
  return ua.origin===ub.origin&&ua.pathname===ub.pathname&&JSON.stringify(nonPagingQuery(ua))===JSON.stringify(nonPagingQuery(ub));
}
function pagination(body,d,url,items,chain) {
  if (d.mode==='detail') return {terminal:'detail_response',state:'observed',next:null,warnings:[]};
  const cursor=field(body,['next_cursor','pagination.next_cursor','page_info.next_cursor']);
  const next=field(body,['next_url','pagination.next_url','next']);
  const more=field(body,['has_more','pagination.has_more','page_info.has_more']);
  const total=field(body,['total','total_count','pagination.total']);
  const u=new URL(url),warnings=[];
  if (more.present&&typeof more.value!=='boolean') fail('invalid_has_more','has_more 类型未知');
  if (total.present&&!integer(total.value,0,Number.MAX_SAFE_INTEGER)) fail('invalid_total','分页 total 不是非负整数');
  if (total.present&&chain.total!==null&&chain.total!==undefined&&chain.total!==total.value) warnings.push('total_changed_during_read');
  if (total.present) chain.total=total.value;
  const hasCursor=cursor.present&&cursor.value!==null&&cursor.value!==''&&cursor.value!==undefined;
  const hasNext=next.present&&next.value!==null&&next.value!==''&&next.value!==undefined;
  let nextUrl=null;
  if (hasCursor) {
    if (!(typeof cursor.value==='string'||integer(cursor.value,0,Number.MAX_SAFE_INTEGER))) fail('invalid_cursor','分页 cursor 类型未知');
    u.searchParams.set('cursor',String(cursor.value));
    if (!isReadUrl(u.href)) fail('invalid_cursor','分页 cursor 超出允许值范围');
    nextUrl=canonicalUrl(u.href);
  }
  if (hasNext) {
    if (typeof next.value!=='string'||!rawUrlSafe(next.value,true)) fail('invalid_next','下一页不是允许的 URL 字符串');
    let resolved; try { resolved=new URL(next.value,url).href; } catch (_) { fail('invalid_next','下一页 URL 无效'); }
    if (!isReadUrl(resolved)||new URL(resolved).pathname!==new URL(url).pathname) fail('next_out_of_scope','下一页改变了读取路径或查询白名单');
    if (!samePageScope(url,resolved)) fail('next_scope_changed','下一页新增、删除或改变了非分页参数');
    const canonical=canonicalUrl(resolved);
    if (nextUrl&&nextUrl!==canonical) fail('contradictory_pagination','cursor 与下一页 URL 不一致');
    if (cursor.present&&!hasCursor) fail('contradictory_pagination','空 cursor 与下一页 URL 相互矛盾');
    nextUrl=canonical;
  }
  if (nextUrl&&more.present&&!more.value) fail('contradictory_pagination','下一页与 has_more=false 相互矛盾');
  const end=d.paging==='offset'?Number(new URL(url).searchParams.get('offset')||0)+items.length:chain.items;
  if (total.present) {
    if (!integer(end,0,Number.MAX_SAFE_INTEGER)||end>total.value) fail('total_inconsistent','累计条数超过声明 total');
    if ((nextUrl||(more.present&&more.value))&&end>=total.value) fail('contradictory_pagination','继续分页与已经达到 total 相互矛盾');
    if (((more.present&&!more.value)||(cursor.present&&!hasCursor)||(next.present&&!hasNext))&&end<total.value)
      fail('contradictory_pagination','结束标志与尚未达到 total 相互矛盾');
  }
  if (nextUrl) {
    if (chain.urls.includes(nextUrl)||canonicalUrl(url)===nextUrl) fail('cursor_cycle','分页返回了已读取的 URL/cursor');
    return {next:nextUrl,terminal:null,state:'in_progress',warnings};
  }
  // Live session lists can return an opaque resume_token. Its request-side
  // parameter is not established. Keep the page and do not invent continuation.
  if (object(body)&&own(body,'resume_token')&&body.resume_token!==null&&body.resume_token!=='')
    return {next:null,terminal:'resume_token_contract_unknown',state:'unverified',warnings:['resume_token_contract_unknown',...warnings]};
  if (more.present&&!more.value) return {next:null,terminal:'has_more_false',state:'observed_terminal',warnings};
  if (cursor.present&&!hasCursor&&!(more.present&&more.value)) return {next:null,terminal:'null_or_empty_next_cursor',state:'observed_terminal',warnings};
  if (next.present&&!hasNext&&!(more.present&&more.value)) return {next:null,terminal:'null_or_empty_next_url',state:'observed_terminal',warnings};
  if (d.paging==='offset'&&total.present) {
    if (end===total.value) return {next:null,terminal:'reported_total_reached',state:'observed_terminal',warnings};
    if (!items.length) fail('empty_page_before_total','空页仍未达到 total');
    u.searchParams.set('offset',String(end));
    const key=canonicalUrl(u.href);
    if (chain.urls.includes(key)) fail('cursor_cycle','offset 返回已读取的页面');
    return {next:key,terminal:null,state:'in_progress',warnings};
  }
  if (more.present&&more.value) fail('continuation_missing','has_more=true 但没有可验证的下一页');
  return {next:null,terminal:'pagination_metadata_missing',state:'unverified',warnings:['pagination_metadata_missing',...warnings]};
}
function walk(root,visit,max=100000) {
  const stack=[{node:root,pointer:''}],seen=new Set(); let count=0;
  while (stack.length) {
    const row=stack.pop();
    if (!row.node||typeof row.node!=='object'||seen.has(row.node)) continue;
    seen.add(row.node);
    if (++count>max) fail('object_budget','响应对象遍历达到保护上限；原始响应保留');
    visit(row.node,row.pointer);
    for (const [key,value] of Object.entries(row.node)) if (value&&typeof value==='object')
      stack.push({node:value,pointer:row.pointer+'/'+key.replace(/~/g,'~0').replace(/\//g,'~1')});
  }
}
function references(body,d,url,options={}) {
  const reads=[],assets=[],issues=[],seen=new Set(),products=options.products||PRODUCTS;
  const scope=own(options,'scope')?options.scope:endpointOrg(d);
  const add=(candidate,evidence,pointer)=>{
    const descriptor=describeEndpoint(candidate);
    if (!isReadUrl(candidate)||!selectedProduct(descriptor,products)) return;
    if (!scopeAllows(descriptor,scope)) { issues.push({code:'reference_scope_rejected',source_pointer:pointer}); return; }
    const key=canonicalUrl(candidate);
    if (!seen.has(key)&&key!==canonicalUrl(url)) { seen.add(key); reads.push({url:key,evidence,source_pointer:pointer}); }
  };
  const items=collectionItems(body,d);
  const collectionKey=Array.isArray(body)||d.mode==='detail'?'':d.keys.find(key=>body[key]===items);
  const itemPointer=i=>d.mode==='detail'?'':(collectionKey?'/'+collectionKey:'')+'/'+i;
  if (options.followDetails!==false) for (let i=0;i<items.length;i++) {
    const x=items[i]; if (!object(x)) continue;
    const id=nativeId(x.uuid)||nativeId(x.id)||nativeId(x.session_id),pointer=itemPointer(i);
    if (d.kind==='organizations'&&id&&scope===id)
      add(ORIGIN+'/api/organizations/'+id+'/chat_conversations','public_source_template_from_observed_org',pointer);
    if ((d.kind==='conversations'||d.kind==='conversations_v2')&&id&&d.org_id)
      add(ORIGIN+'/api/organizations/'+d.org_id+'/chat_conversations/'+id+'?tree=True&rendering_mode=messages&render_all_tools=true','legacy_source_get',pointer);
    if (d.kind==='conversations_v2'&&id&&d.org_id&&!products.includes('legacy_chat'))
      issues.push({code:'project_conversations_outside_selection',source_pointer:pointer,severity:'unverified',message:'项目会话目录含 Chat 引用，当前产品选择不包含 Chat 详情'});
    if (d.kind==='sessions'&&id)
      add(ORIGIN+'/v1/code/sessions/'+id+'/events?limit=150&sort_order=asc','legacy_source_get',pointer);
    if(d.product==='cloud_sessions'&&d.kind==='session'&&d.mode==='detail'&&nativeId(d.native_id)&&nativeId(x.response_shape?.id)===d.native_id)
      add(ORIGIN+'/v1/code/sessions/'+d.native_id+'/events?limit=150&sort_order=asc','session_detail_identity',pointer+'/response_shape/id');
    if(d.product==='duet'&&d.kind==='channels'&&d.mode==='detail'&&object(x.channel)&&nativeId(x.channel.id)===d.native_id){
      const channel=x.channel;
      for(const key of ['channel_session_id','overview_session_id'])if(nativeId(channel[key]))
        add(ORIGIN+'/v1/code/sessions/'+channel[key]+'/events?limit=150&sort_order=asc','channel_session_reference',pointer+'/channel/'+key);
      add(ORIGIN+'/v1/code/channels/'+d.native_id+'/messages','observed_content_template',pointer+'/channel/id');
      add(ORIGIN+'/v1/code/aibo/channels/'+d.native_id+'/tasks','observed_content_template',pointer+'/channel/id');
    }
    if(d.kind==='channels'&&d.product==='duet'&&id&&d.mode==='list'&&new URL(url).pathname==='/v1/code/channels'){
      add(ORIGIN+'/v1/code/channels/'+id+'/messages','observed_content_template',pointer);
      add(ORIGIN+'/v1/code/aibo/channels/'+id+'/tasks','observed_content_template',pointer);
    }
    if (d.kind==='projects'&&id&&d.org_id) for (const child of ['','/docs','/files','/conversations_v2'])
      add(ORIGIN+'/api/organizations/'+d.org_id+'/projects/'+id+child,'observed_content_template',pointer);
  }
  walk(body,(node,pointer)=>{
    if (Array.isArray(node)) return;
    if (options.followDetails!==false) {
      for (const key of ['session_id','code_session_id']) if (nativeId(node[key]))
        add(ORIGIN+'/v1/code/sessions/'+node[key]+'/events?limit=150&sort_order=asc','explicit_session_reference',pointer+'/'+key);
      for (const key of ['url','href','api_url']) if (typeof node[key]==='string') add(node[key],'response_url',pointer+'/'+key);
    }
    for (const key of ['download_url','preview_url','original_url','file_url']) if (typeof node[key]==='string') {
      let source; try { source=new URL(node[key],url).href; } catch (_) { source='[invalid URL]'; }
      const clean=sanitizeUrl(source),redacted=clean!==source,descriptor=describeEndpoint(source);
      const allowed=isAssetUrl(source)&&(!descriptor||scopeAllows(descriptor,scope));
      assets.push({id:null,source_url:clean,url_redacted:redacted,source_pointer:pointer+'/'+key,
        name:String(node.file_name||node.filename||node.name||'asset').slice(0,4096),
        representation:key==='preview_url'?'preview':key==='original_url'?'claimed_original':'unspecified',
        original_verified:false,disposition:redacted?'redacted_reference':allowed?'reference_only':'unsupported_origin_or_path'});
    }
  });
  return {reads,assets,issues};
}
function parseRetryAfter(value,now=Date.now()) {
  if (!integer(now,0,Number.MAX_SAFE_INTEGER)||typeof value!=='string'||!value.trim()) return null;
  const text=value.trim();
  if (/^\d+$/.test(text)) {
    const ms=Number(text)*1000;
    return integer(ms,0,Number.MAX_SAFE_INTEGER-now)?now+ms:null;
  }
  // Reject numeric/date-parser curiosities such as "-1" and "1.5".
  if (!/^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/.test(text)) return null;
  const parsed=Date.parse(text); return Number.isFinite(parsed)?Math.max(now,parsed):null;
}
function optionsFor(value={},strict=false) {
  if (!object(value)) fail('invalid_checkpoint','队列 options 不是对象');
  const specs={maxPages:[200,1,5000],delayMs:[1000,750,10000],maxRetries:[2,0,5]};
  const result={};
  for (const [key,[fallback,min,max]] of Object.entries(specs)) {
    const v=own(value,key)?value[key]:strict?undefined:fallback;
    if (!integer(v,min,max)) fail('invalid_budget','读取预算或重试设置无效：'+key);
    result[key]=v;
  }
  for (const [key,fallback] of [['followDetails',true],['downloadAssets',false]]) {
    const v=own(value,key)?value[key]:strict?undefined:fallback;
    if (typeof v!=='boolean') fail('invalid_checkpoint','读取选项无效：'+key);
    result[key]=v;
  }
  result.products=checkedProducts(own(value,'products')?value.products:strict?undefined:PRODUCTS);
  return result;
}
function checkScope(scope) {
  if (scope!==null&&!nativeId(scope)) fail('invalid_scope','组织范围必须是完整 ID 或 null');
  return scope;
}
function createJob(seeds,options={}) {
  if (!Array.isArray(seeds)||!seeds.length) fail('no_sources','没有已观察到的可读取入口；请先打开目标产品页面');
  if (seeds.length>MAX_FRONTIER) fail('frontier_budget','初始入口超过队列保护上限');
  const settings=optionsFor(options),queue=[],seen=new Set(),orgs=new Set();
  for (const seed of seeds) {
    const item=typeof seed==='string'?{url:seed}:seed;
    if (!object(item)||!isReadUrl(item.url)) fail('scope_rejected','队列含不允许的读取路径');
    const d=describeEndpoint(item.url);
    if (!selectedProduct(d,settings.products)) fail('product_rejected','初始入口超出选定产品');
    const org=endpointOrg(d); if (org) orgs.add(org);
    const url=canonicalUrl(item.url);
    if (!seen.has(url)) {
      seen.add(url); queue.push({url,chain_id:url,depth:0,attempt:0,
        ...(nonempty(item.evidence)?{evidence:item.evidence}:{}),
        ...(nonempty(item.source_capture_id)?{source_capture_id:item.source_capture_id}:{}),
        ...(typeof item.source_pointer==='string'?{source_pointer:item.source_pointer}:{} )});
    }
  }
  let scope=checkScope(own(options,'scope')?options.scope:null);
  if (orgs.size>1) fail('scope_changed','一批读取不能混合多个组织');
  const observed=orgs.size?[...orgs][0]:null;
  if (scope&&observed&&scope!==observed) fail('scope_changed','入口组织与选定组织不一致');
  if (!scope&&observed) scope=observed;
  const id=options.id||'job-'+Date.now().toString(36);
  if (!nonempty(id)) fail('invalid_checkpoint','读取批次 ID 无效');
  return {format:'claude-export-suite-job',version:1,id,status:'ready',created_at:new Date().toISOString(),scope,options:settings,
    queue,done:[],receipts:[],issues:[],assets:[],chains:{},read_count:0,not_before:0,coverage:'unverified'};
}
function canonicalRead(value) { return typeof value==='string'&&isReadUrl(value)&&canonicalUrl(value)===value; }
function validJobUrl(value,job) {
  if (!canonicalRead(value)) return false;
  const d=describeEndpoint(value); return scopeAllows(d,job.scope)&&selectedProduct(d,job.options.products);
}
function validateJob(input) {
  let job;
  try {
    const serialized=JSON.stringify(input);
    if (typeof serialized!=='string'||new TextEncoder().encode(serialized).length>MAX_CHECKPOINT_BYTES) fail('checkpoint_limit','断点超过 8 MiB 保护上限');
    job=JSON.parse(serialized);
  } catch (error) { if (error instanceof SuiteError) throw error; fail('invalid_checkpoint','断点不是可读取的 JSON 对象'); }
  const statuses=new Set(['ready','running','paused','rate_limited','auth_required','budget_paused','blocked','storage_failed','finished_with_gaps','finished_observed']);
  if (!object(job)||job.format!=='claude-export-suite-job'||job.version!==1||!nonempty(job.id)||!statuses.has(job.status)||!['unverified','partial'].includes(job.coverage)||typeof job.created_at!=='string'||!Number.isFinite(Date.parse(job.created_at))) fail('invalid_checkpoint','断点格式不匹配');
  checkScope(job.scope); job.options=optionsFor(job.options,true);
  if (!Array.isArray(job.queue)||!Array.isArray(job.done)||!Array.isArray(job.receipts)||!Array.isArray(job.issues)||!Array.isArray(job.assets)||!object(job.chains)) fail('invalid_checkpoint','断点集合格式不匹配');
  if (job.queue.length>MAX_FRONTIER||job.done.length>5000||job.receipts.length>5000||job.issues.length>MAX_ISSUES||job.assets.length>MAX_ASSETS||Object.keys(job.chains).length>5000) fail('checkpoint_limit','断点超过保护上限');
  if (!integer(job.read_count,0,job.options.maxPages)||job.read_count!==job.receipts.length||!integer(job.not_before,0,Number.MAX_SAFE_INTEGER)) fail('invalid_checkpoint','读取计数、预算或等待期限不一致');
  if (job.read_count===0&&job.queue.length===0) fail('invalid_checkpoint','断点没有入口或任何读取记录');
  const queued=new Set(),done=new Map(),accepted=new Map(),captures=new Map();
  for (const item of job.queue) {
    if (!object(item)||!validJobUrl(item.url,job)||!validJobUrl(item.chain_id,job)||!samePageScope(item.url,item.chain_id)||!integer(item.depth,0,MAX_DEPTH)||!integer(item.attempt,0,job.options.maxRetries+1)) fail('scope_rejected','断点队列字段、范围或重试计数无效');
    if (queued.has(item.url)) fail('invalid_checkpoint','断点队列存在重复 URL');
    queued.add(item.url);
    if (item.source_capture_id!==undefined&&!nonempty(item.source_capture_id)) fail('invalid_checkpoint','来源 capture ID 无效');
    if (item.source_pointer!==undefined&&(typeof item.source_pointer!=='string'||item.source_pointer.length>8192||(item.source_pointer!==''&&!item.source_pointer.startsWith('/')))) fail('invalid_checkpoint','来源 JSON pointer 无效');
  }
  const outcomes=new Set(['pending','response','accepted','rejected','network_error','cancelled','interrupted']);
  for (let index=0;index<job.receipts.length;index++) {
    const r=job.receipts[index];
    if (!object(r)||r.request_index!==index+1||!validJobUrl(r.url,job)||!validJobUrl(r.chain_id,job)||!samePageScope(r.url,r.chain_id)||!outcomes.has(r.outcome)||typeof r.persisted!=='boolean'||typeof r.complete_response!=='boolean') fail('invalid_checkpoint','响应回执字段或请求链无效');
    if (r.status!==null&&!integer(r.status,100,599)) fail('invalid_checkpoint','响应状态码无效');
    if (r.persisted) {
      if (!nonempty(r.capture_id)||r.status===null) fail('invalid_checkpoint','持久化回执缺少 capture ID 或状态');
      const prior=captures.get(r.capture_id);
      if (prior&&(prior.url!==r.url||prior.status!==r.status||prior.complete_response!==r.complete_response)) fail('invalid_checkpoint','同一 capture 被关联到不同响应');
      captures.set(r.capture_id,r);
    } else if (r.complete_response||r.capture_id!==null||r.status!==null) fail('invalid_checkpoint','未持久化回执伪装为完整响应');
    if (r.outcome==='pending'&&(index!==job.receipts.length-1||job.queue[0]?.url!==r.url||r.persisted)) fail('invalid_checkpoint','未结束请求与队列不一致');
    if (r.outcome==='accepted') {
      if (!r.persisted||!r.complete_response||r.status<200||r.status>=300||!integer(r.items,0,Number.MAX_SAFE_INTEGER)||accepted.has(r.url)) fail('invalid_checkpoint','完成回执没有完整持久化响应');
      if (!['observed','observed_terminal','in_progress','unverified'].includes(r.state)||!(r.terminal===null||nonempty(r.terminal))||!(r.chain_total===null||integer(r.chain_total,0,Number.MAX_SAFE_INTEGER))) fail('invalid_checkpoint','成功回执的分页状态无效');
      if (r.next_url!==null&&(!validJobUrl(r.next_url,job)||!samePageScope(r.url,r.next_url)||r.next_url===r.url)) fail('invalid_checkpoint','成功回执的下一页范围无效');
      accepted.set(r.url,r);
    }
  }
  for (const entry of job.done) {
    if (!object(entry)||!validJobUrl(entry.url,job)||done.has(entry.url)||!nonempty(entry.capture_id)) fail('invalid_checkpoint','已完成项无效或重复');
    const receipt=accepted.get(entry.url);
    if (!receipt||receipt.capture_id!==entry.capture_id||receipt.chain_id!==entry.chain_id) fail('invalid_checkpoint','已完成项缺少对应成功回执');
    done.set(entry.url,entry);
  }
  if (done.size!==accepted.size) fail('invalid_checkpoint','成功回执与已完成队列不一致');
  const chainUrls=new Set();
  for (const [id,chain] of Object.entries(job.chains)) {
    if (!validJobUrl(id,job)||!object(chain)||!Array.isArray(chain.urls)||!integer(chain.items,0,Number.MAX_SAFE_INTEGER)||(chain.total!==null&&!integer(chain.total,0,Number.MAX_SAFE_INTEGER))) fail('invalid_checkpoint','分页响应链格式无效');
    if (chain.urls.length&&chain.urls[0]!==id) fail('invalid_checkpoint','响应链缺少初始页');
    let count=0,previous=null;
    for (const url of chain.urls) {
      const receipt=accepted.get(url);
      if (chainUrls.has(url)||!receipt||receipt.chain_id!==id||!samePageScope(id,url)) fail('invalid_checkpoint','响应链重复、缺失回执或改变范围');
      if (previous&&previous.next_url!==url) fail('invalid_checkpoint','响应链没有相邻页的延续回执');
      chainUrls.add(url); count+=receipt.items; previous=receipt;
    }
    if (count!==chain.items) fail('invalid_checkpoint','响应链条数与回执不一致');
    if (previous&&chain.total!==previous.chain_total) fail('invalid_checkpoint','响应链 total 与最后回执不一致');
    if (!['observed','observed_terminal','in_progress','unverified','partial'].includes(chain.state)) fail('invalid_checkpoint','响应链状态无效');
    if (previous&&chain.state!=='partial'&&(chain.next!==previous.next_url||chain.state!==previous.state||chain.terminal!==previous.terminal)) fail('invalid_checkpoint','响应链终点与最后回执不一致');
    if (previous&&chain.state==='partial'&&(!previous.next_url||!(queued.has(previous.next_url)||done.has(previous.next_url)||job.receipts.some(r=>r.url===previous.next_url&&r.chain_id===id&&['rejected','network_error'].includes(r.outcome))))) fail('invalid_checkpoint','部分响应链缺少未完成页或失败依据');
    if (chain.next!==null&&(!validJobUrl(chain.next,job)||!samePageScope(id,chain.next)||chain.urls.includes(chain.next)||!job.queue.some(x=>x.url===chain.next&&x.chain_id===id))) fail('invalid_checkpoint','响应链下一页与队列不一致');
  }
  if (chainUrls.size!==done.size) fail('invalid_checkpoint','已完成页没有对应分页链');
  for (const item of job.queue) if (item.url!==item.chain_id&&job.chains[item.chain_id]?.next!==item.url&&!done.has(item.url)) fail('invalid_checkpoint','非初始请求缺少分页来源');
  const assetIds=new Set();
  for (const asset of job.assets) {
    if (!object(asset)||!nonempty(asset.id)||assetIds.has(asset.id)||typeof asset.source_url!=='string'||typeof asset.disposition!=='string'||captures.get(asset.source_capture_id)?.outcome!=='accepted') fail('invalid_checkpoint','资产来源或身份无效');
    assetIds.add(asset.id);
    if (asset.disposition==='pending'&&!job.options.downloadAssets) fail('invalid_checkpoint','下载选项关闭但断点含待下载资产');
    if (asset.disposition==='pending'&&(!isAssetUrl(asset.source_url)||!scopeAllows(describeEndpoint(asset.source_url),job.scope))) fail('scope_rejected','待下载资产超出范围');
    if (asset.disposition==='downloaded'&&(!assetSuccess(asset,asset)||!scopeAllows(describeEndpoint(asset.url),job.scope))) fail('invalid_checkpoint','资产成功状态缺少可核验字节或与来源不一致');
  }
  for (const issue of job.issues) if (!object(issue)||!nonempty(issue.code)||typeof issue.message!=='string'||!['partial','unverified'].includes(issue.severity)) fail('invalid_checkpoint','缺口记录无效');
  return job;
}
function note(job,code,message,extra={}) {
  const severity=extra.severity||'partial';
  if (job.issues.length<MAX_ISSUES) job.issues.push({code,message,...extra,severity});
  if (severity==='partial') job.coverage='partial';
}
function assetSuccess(result,asset) {
  if (!object(result)||result.disposition!=='downloaded'||result.persisted!==true||result.complete!==true||!nonempty(result.capture_id)||result.body_capture_id!==result.capture_id||!integer(result.byte_length,0,Number.MAX_SAFE_INTEGER)||result.bytes!==result.byte_length||!/^[a-f0-9]{64}$/i.test(result.sha256||'')||!integer(result.status,200,299)) return false;
  if (!isAssetUrl(result.url)||asset&&canonicalUrl(result.url)!==canonicalUrl(asset.source_url)) return false;
  const mime=String(result.content_type||'').split(';')[0].trim().toLowerCase();
  return !!mime&&!/(?:^application\/json$|\+json$|^text\/html$)/.test(mime)&&result.representation!=='metadata_only'&&result.metadata_only!==true;
}
function assetFields(result) {
  const fields={};
  for (const key of ['capture_id','body_capture_id','complete','persisted','byte_length','bytes','sha256','content_type','status','url']) if (own(result,key)) fields[key]=result[key];
  return fields;
}

async function runJob(job,io) {
  if (!io||typeof io.read!=='function'||typeof io.checkpoint!=='function') fail('missing_transport','缺少持久化读取接口');
  const checked=validateJob(job);
  if (checked.scope!==(io.scope===undefined?null:checkScope(io.scope))) fail('scope_changed','断点组织与当前读取组织不一致');
  const now=io.now||Date.now, sleep=io.sleep||((ms)=>new Promise(resolve=>setTimeout(resolve,ms)));
  const stop=()=>!!io.signal?.aborted;
  // Resume never trusts a serialised "complete" bit without consulting storage.
  const proofs=checked.receipts.filter(r=>r.persisted);
  for (const asset of checked.assets) if (asset.disposition==='downloaded') proofs.push({
    kind:'asset',capture_id:asset.capture_id,url:asset.url,status:asset.status,complete_response:true,persisted:true,byte_length:asset.byte_length,sha256:asset.sha256
  });
  if (proofs.length&&typeof io.verifyReceipt!=='function') fail('missing_receipt_verifier','恢复断点需要核验已保存的响应');
  const replayChains=new Map();
  for (const proof of proofs) {
    let verification=false; try { verification=await io.verifyReceipt(clone(proof)); } catch (_) { /* no further read */ }
    if (verification!==true&&(!object(verification)||verification.verified!==true)) fail('checkpoint_capture_missing','断点对应的响应缺失或校验失败');
    if (proof.outcome==='accepted') {
      if (!object(verification)||!own(verification,'body')) fail('checkpoint_response_unverified','恢复已完成页需要从实际保存的正文重算分页回执');
      try {
        const d=describeEndpoint(proof.url),items=collectionItems(verification.body,d);
        const chain=clone(replayChains.get(proof.chain_id)||{urls:[],items:0,total:null});
        chain.urls.push(proof.url);chain.items+=items.length;
        const page=pagination(verification.body,d,proof.url,items,chain);
        if (proof.items!==items.length||proof.next_url!==page.next||proof.state!==page.state||proof.terminal!==page.terminal||proof.chain_total!==chain.total) fail('checkpoint_response_changed','断点的分页摘要与实际保存的原响应不符');
        replayChains.set(proof.chain_id,chain);
      } catch (error) {
        if (error.code==='checkpoint_response_changed') throw error;
        fail('checkpoint_response_changed','无法从已保存原文重现断点分页摘要');
      }
    }
  }
  Object.assign(job,checked);
  const persist=async()=>{
    try { await io.checkpoint(clone(job)); }
    catch (error) { job.status='storage_failed'; note(job,'checkpoint_failed','断点写入失败；停止后续读取'); throw new SuiteError('checkpoint_failed',String(error.message||error)); }
  };
  const pause=async()=>{job.status='paused';await persist();return false;};
  const retire=(item,reason)=>{
    job.queue.shift();
    if (job.chains[item.chain_id]) Object.assign(job.chains[item.chain_id],{next:null,state:'partial',terminal:reason});
  };
  const waitUntil=async(until)=>{
    try { while (now()<until&&!stop()) await sleep(Math.max(0,until-now()),io.signal); }
    catch (error) {
      if (stop()||error.name==='AbortError') return pause();
      job.status='blocked'; note(job,'delay_failed',String(error.message||error)); await persist(); return false;
    }
    return stop()?pause():true;
  };
  const processAssets=async()=>{
    for (const asset of job.assets) if (asset.disposition==='pending') {
      if (stop()) return pause();
      if (!job.options.downloadAssets) { job.status='blocked';note(job,'asset_download_disabled','下载选项关闭，不执行待下载资产');await persist();return false; }
      if (typeof io.asset!=='function') { asset.disposition='transport_unavailable';note(job,'asset_not_downloaded','资产下载接口不可用',{asset_id:asset.id});await persist();continue; }
      try {
        const result=await io.asset(clone(asset),{signal:io.signal});
        if (assetSuccess(result,asset)) {
          Object.assign(asset,assetFields(result),{disposition:'downloaded',original_verified:false});
        } else {
          const mime=String(result?.content_type||'').split(';')[0].trim().toLowerCase();
          asset.disposition=/(?:^application\/json$|\+json$|^text\/html$)/.test(mime)||result?.metadata_only?'metadata_only':'download_failed';
          asset.error='下载结果没有证明完整持久化的资产字节';
          // A metadata response is retained as a reference, never a successful asset.
          if (result?.persisted===true&&nonempty(result.capture_id)) asset.metadata_capture_id=result.capture_id;
          note(job,'asset_not_downloaded',asset.error,{asset_id:asset.id,disposition:asset.disposition});
        }
      } catch (error) {
        if (stop()||error.name==='AbortError') { asset.last_error='cancelled';await persist();return pause(); }
        if (['storage_failed','size_limit','checkpoint_failed','budget'].includes(error.code)) {
          asset.last_error=String(error.message||error);job.status='storage_failed';note(job,error.code,asset.last_error,{asset_id:asset.id});await persist();return false;
        }
        asset.disposition='download_failed';asset.error=String(error.message||error);note(job,'asset_not_downloaded',asset.error,{asset_id:asset.id});
      }
      await persist();
    }
    return true;
  };
  if (job.scope===null&&!job.issues.some(x=>x.code==='scope_identity_unverified')) note(job,'scope_identity_unverified','没有可验证的组织身份；仅限定已观察到的来源',{severity:'unverified'});
  if (Object.values(job.chains).some(chain=>chain.state==='partial')&&!job.issues.some(x=>x.severity==='partial')) note(job,'checkpoint_partial_chain','断点含未完成的响应链，不能提升为正常结束');
  const pending=job.receipts.find(r=>r.outcome==='pending');
  if (pending) { pending.outcome='interrupted';note(job,'interrupted_request','上次请求没有完成回执，将保留记录并重读该页',{request_index:pending.request_index}); }
  if (stop()) { await pause(); return job; }
  if (job.not_before>now()) { job.status='rate_limited';await persist();return job; }
  job.not_before=0;job.status='running';await persist();
  if (!await processAssets()) return job;
  while (job.queue.length) {
    if (stop()) { await pause();return job; }
    const item=job.queue[0],d=describeEndpoint(item.url);
    if (!validJobUrl(item.url,job)) { job.status='blocked';note(job,'scope_rejected','队列路径不再允许');await persist();return job; }
    // This path is safe only because validateJob and verifyReceipt proved done.
    if (job.done.some(x=>x.url===item.url)) { job.queue.shift();await persist();continue; }
    if (job.read_count>=job.options.maxPages) { job.status='budget_paused';note(job,'page_budget','达到读取预算；保留断点，不标为完成');await persist();return job; }
    const receipt={request_index:++job.read_count,url:item.url,chain_id:item.chain_id,product:d.product,kind:d.kind,
      capture_id:null,status:null,at:new Date(now()).toISOString(),filters:d.filters,evidence:item.evidence||'checkpoint',
      complete_response:false,persisted:false,outcome:'pending'};
    job.receipts.push(receipt);
    // Reserve and persist the request budget before issuing the GET.
    await persist();
    if (stop()) { receipt.outcome='cancelled';await pause();return job; }
    let response;
    try { response=await io.read(item.url,{signal:io.signal,item:clone(item)}); }
    catch (error) {
      receipt.outcome=stop()||error.name==='AbortError'?'cancelled':'network_error';receipt.error=String(error.message||error);
      if (stop()||error.name==='AbortError') { await pause();return job; }
      if (['storage_failed','size_limit','checkpoint_failed','budget'].includes(error.code)) { job.status='storage_failed';note(job,error.code,receipt.error);await persist();return job; }
      if (error.code==='api_version_conflict') { job.status='blocked';note(job,error.code,'观察到相互冲突的版本；刷新后重新观察，不猜测版本');await persist();return job; }
      if (item.attempt<job.options.maxRetries) {
        item.attempt++;await persist();
        if (!await waitUntil(now()+job.options.delayMs*item.attempt)) return job;
        continue;
      }
      note(job,'read_failed',receipt.error,{url:item.url,request_index:receipt.request_index});retire(item,'read_failed');await persist();continue;
    }
    if (!object(response)||response.persisted!==true||!nonempty(response.captureId)||!integer(response.status,100,599)||typeof response.complete!=='boolean') {
      receipt.outcome='network_error';receipt.error='transport_durability_unverified';job.status='storage_failed';
      note(job,'response_not_persisted','读取接口没有提供已持久化的响应证明');await persist();return job;
    }
    // The requested URL is the durable chain identity; a redirected response
    // is recorded as a failure and never used for discovery or pagination.
    if (!isReadUrl(response.url)||canonicalUrl(response.url)!==item.url) {
      receipt.outcome='network_error';receipt.error='redirect_or_scope_change';job.status='blocked';
      note(job,'redirect_or_scope_change','响应 URL 与请求不一致；未继续解析');await persist();return job;
    }
    Object.assign(receipt,{capture_id:response.captureId,status:response.status,complete_response:response.complete,persisted:true,outcome:'response'});
    if (stop()) { await pause();return job; }
    if (response.status===401||response.status===403) { job.status='auth_required';note(job,'access_denied','当前页面登录或权限不足；保留队列',{status:response.status});await persist();return job; }
    if (response.status===400&&new URL(item.url).pathname.startsWith('/v1/code/')&&response.body?.error?.message==='anthropic-version: header is required') {
      receipt.outcome='rejected';job.status='blocked';
      note(job,'api_version_required','服务需要 API 版本。开启观察并刷新，取得成功页面请求的版本后再继续；不猜测、不重试探测。',{capture_id:receipt.capture_id});
      await persist();return job;
    }
    if (response.status===429||response.status===503) {
      const until=parseRetryAfter(response.retryAfter,now())??now()+Math.max(1000,job.options.delayMs*2**item.attempt);
      job.not_before=until;item.attempt=Math.min(item.attempt+1,job.options.maxRetries+1);
      if (item.attempt>job.options.maxRetries||until-now()>30000) {
        job.status='rate_limited';note(job,'retry_after_pause','保留服务端完整等待期限与断点',{not_before:until,severity:'unverified'});await persist();return job;
      }
      await persist();
      if (!await waitUntil(until)) return job;
      job.not_before=0;continue;
    }
    if (response.status<200||response.status>=300||!response.complete) {
      receipt.outcome='rejected';note(job,'response_not_complete','HTTP 错误或正文未完整保存',{status:response.status,capture_id:receipt.capture_id});
      retire(item,'response_not_complete');await persist();continue;
    }
    let page,refs,chain;
    try {
      const payloadOrg=object(response.body)&&(nativeId(response.body.organization_id)||nativeId(response.body.organization_uuid)||nativeId(response.body.org_id));
      if (payloadOrg&&job.scope&&payloadOrg!==job.scope) fail('response_scope_changed','响应的组织身份与选定组织不一致');
      const items=collectionItems(response.body,d);
      chain=clone(job.chains[item.chain_id]||{urls:[],total:null,items:0,next:null,state:'in_progress',terminal:null});
      if (chain.urls.includes(item.url)) fail('cursor_cycle','请求链重复');
      chain.urls.push(item.url);chain.items+=items.length;
      page=pagination(response.body,d,item.url,items,chain);
      refs=references(response.body,d,item.url,{...job.options,scope:job.scope});
      Object.assign(receipt,{items:items.length,terminal:page.terminal,state:page.state,next_url:page.next,chain_total:chain.total,outcome:'accepted'});
      for (const warning of page.warnings||[]) note(job,warning,'分页完整性仍需核验',{url:item.url,severity:warning==='pagination_metadata_missing'?'unverified':'partial'});
      for (const issue of refs.issues) note(job,issue.code,issue.message||'发现的读取引用超出本批组织',{source_pointer:issue.source_pointer,severity:issue.severity||'partial'});
    } catch (error) {
      receipt.outcome='rejected';receipt.state='partial';note(job,error.code||'schema_error',String(error.message||error),{capture_id:receipt.capture_id});
      retire(item,error.code||'schema_error');
      await persist();continue;
    }
    job.queue.shift();job.done.push({url:item.url,chain_id:item.chain_id,capture_id:receipt.capture_id});
    Object.assign(chain,{next:page.next,state:page.state,terminal:page.terminal});job.chains[item.chain_id]=chain;
    const existing=new Set([...job.queue.map(x=>x.url),...job.done.map(x=>x.url)]);
    if (page.next) {
      if (existing.has(page.next)) { chain.next=null;chain.state='partial';note(job,'pagination_collision','下一页与已处理或排队页面重复'); }
      else { job.queue.unshift({...item,url:page.next,attempt:0});existing.add(page.next); }
    }
    for (const ref of refs.reads) {
      if (existing.has(ref.url)) continue;
      if (job.queue.length>=MAX_FRONTIER||item.depth>=MAX_DEPTH) { note(job,'frontier_budget','发现队列或链接深度达到上限');break; }
      job.queue.push({...ref,chain_id:ref.url,depth:item.depth+1,attempt:0,source_capture_id:receipt.capture_id});existing.add(ref.url);
    }
    for (const asset of refs.assets) {
      if (job.assets.length>=MAX_ASSETS) { note(job,'asset_budget','资产引用达到保护上限');break; }
      const record={...asset,id:'asset-'+job.assets.length,source_capture_id:receipt.capture_id};
      if (job.options.downloadAssets&&asset.disposition==='reference_only') record.disposition='pending';
      job.assets.push(record);
      if (record.disposition!=='pending') note(job,'asset_not_downloaded','资产尚未取得完整字节',{asset_id:record.id,disposition:record.disposition});
    }
    // Both discovered frontier and pending assets are durable before downloading.
    await persist();
    if (!await processAssets()) return job;
    if (job.queue.length&&!await waitUntil(now()+job.options.delayMs)) return job;
  }
  const partial=job.issues.some(x=>x.severity==='partial')||Object.values(job.chains).some(chain=>chain.state==='partial');
  job.status=job.issues.length||partial?'finished_with_gaps':'finished_observed';
  job.coverage=partial?'partial':'unverified';
  await persist();return job;
}

module.exports={VERSION,ORIGIN,PRODUCTS,SuiteError,nativeId,describeEndpoint,isCaptureUrl,isReadUrl,isAssetUrl,sanitizeUrl,canonicalUrl,fullEventsUrl,initialUrl,pageProduct,seedsFromObserved,bootstrapSeeds,collectionItems,pagination,references,parseRetryAfter,createJob,validateJob,runJob};

return module.exports; })();
  const Views = (() => { const module = { exports: {} };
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

return module.exports; })();
  const Catalog = (() => { const module = { exports: {} };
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

return module.exports; })();
  const Dashboard = (() => { const module = { exports: {} };
'use strict';
// Pure local dashboard model. Aggregate diagnostics never contain raw error
// messages, paths, URLs, account IDs, titles, message text, or request bodies.
const PRODUCTS=['legacy_chat','cloud_sessions','duet','projects','artifacts','scheduled','unknown'];
const ISSUE_CODES=new Set(('api_version_required api_version_conflict resume_token_contract_unknown pagination_metadata_missing schema_error schema_mismatch response_not_complete continuation_missing cursor_cycle total_inconsistent contradictory_pagination empty_page_before_total reference_scope_rejected selected_product_source_missing project_conversations_outside_selection storage_failure storage_failed storage_or_auth_page checkpoint_failed checkpoint_limit size_limit budget budget_paused access_denied auth_required rate_limited network_failure network_error request_failed request_aborted interrupted_request capture_incomplete capture_digest_missing capture_integrity_mismatch asset_export_integrity_failed asset_http_error asset_download_failed unsupported_origin_or_path dom_size_limit dom_snapshot_failed hook_replaced no_api_responses unfinished_responses job_has_gaps recording_toggled scope_changed scope_rejected redirect_rejected redirect_out_of_scope object_budget frontier_budget').split(' '));
const OUTCOMES=new Set(['accepted','rejected','response','pending','cancelled','network_error','interrupted']);
const JOB_STATUS=new Set(['ready','running','paused','rate_limited','auth_required','budget_paused','blocked','storage_failed','finished_with_gaps','finished_observed']);
const count=x=>Number.isSafeInteger(x)&&x>=0?x:0;
const array=x=>Array.isArray(x)?x:[];
const safeIssue=x=>ISSUE_CODES.has(x)?x:'other';
const product=x=>PRODUCTS.includes(x)?x:'unknown';
function groups(values,normalize){
  const result=new Map();
  for(const v of values){const k=normalize(v);result.set(k,(result.get(k)||0)+1);}
  return [...result].map(([key,count])=>({key,count})).sort((a,b)=>b.count-a.count||a.key.localeCompare(b.key));
}
function jobSummary(job){
  if(!job)return {status:'ready',attempts:0,accepted:0,queued:0,issues:[],outcomes:[],http:[],assets:[],coverage:'unverified',retry_after_ms:0};
  const receipts=array(job.receipts),issues=array(job.issues),assets=array(job.assets);
  const assetKinds=new Set(['downloaded','reference_only','unsupported_origin_or_path','redacted_reference','pending','failed','integrity_failed','cancelled','unverified_bytes']);
  return {status:JOB_STATUS.has(job.status)?job.status:'unknown',attempts:count(job.read_count),
    accepted:receipts.filter(r=>r?.outcome==='accepted').length,queued:array(job.queue).length,
    issues:groups(issues.map(r=>r?.code),safeIssue),
    outcomes:groups(receipts.map(r=>r?.outcome),v=>OUTCOMES.has(v)?v:'other'),
    http:groups(receipts.map(r=>r?.status),v=>Number.isInteger(v)&&v>=100&&v<=599?String(v):'no_response'),
    assets:groups(assets.map(a=>a?.disposition),v=>assetKinds.has(v)?v:'other'),
    coverage:job.coverage==='partial'?'partial':'unverified',retry_after_ms:count(job.not_before)};
}
function summarize(rows,selected,currentRun){
  const items=array(rows),selection=new Set(array(selected)),chosen=items.filter(r=>selection.has(r.id));
  const totals={batches:items.length,responses:0,bytes:0,backed:0,unverified:0,pending:0,issues:0,incomplete:0};
  const products=PRODUCTS.filter(p=>p!=='unknown').map(key=>({key,batches:0,responses:0,bytes:0,incomplete:0}));
  const byProduct=new Map(products.map(p=>[p.key,p]));
  let selectedBytes=0,selectedPending=0,missingDeps=0;
  const deps=new Set();
  for(const r of items){
    for(const key of ['responses','bytes','backed','pending','issues','incomplete'])totals[key]+=count(r[key]);
    totals.unverified+=count(r.new_responses);
    for(const key of new Set(array(r.products))){const p=byProduct.get(key);if(p)p.batches++;}
    for(const [key,v] of Object.entries(r.product_stats||{})){
      const p=byProduct.get(key);if(!p)continue;
      p.responses+=count(v.responses);p.bytes+=count(v.bytes);p.incomplete+=count(v.incomplete);
    }
  }
  for(const r of chosen){
    selectedBytes+=count(r.bytes);selectedPending+=count(r.pending);
    for(const dep of array(r.dependencies))if(dep==='missing-reference')missingDeps++;else if(!selection.has(dep))deps.add(dep);
  }
  const current=items.find(r=>r.id===currentRun);
  const possibleDeps=items.filter(r=>deps.has(r.id)).reduce((n,r)=>n+count(r.bytes),0);
  return {totals,products,selected:{batches:chosen.length,estimated_bytes:selectedBytes,
    dependency_runs:deps.size,dependency_run_bytes_upper_estimate:possibleDeps,pending:selectedPending,
    missing_dependency_markers:missingDeps,missing_selections:selection.size-chosen.length},current_indexed:!!current,
    account_completeness:'unverified'};
}
function preferences(input){
  const x=input&&typeof input==='object'?input:{};
  return {delayMs:[1000,2000,5000].includes(x.delayMs)?x.delayMs:1000,
    markdown:x.markdown!==false,jsonl:x.jsonl!==false,directAssets:x.directAssets!==false};
}
function diagnosticReport(model,job,version){
  // Construct from numeric aggregate fields, never spread caller objects.
  const t=model?.totals||{},s=model?.selected||{};
  return {format:'claude-export-suite-diagnostics',version:1,producer_version:/^\d+\.\d+\.\d+$/.test(version)?version:'unknown',
    account_completeness:'unverified',contains_raw_content:false,
    totals:Object.fromEntries(['batches','responses','bytes','backed','unverified','pending','issues','incomplete'].map(k=>[k,count(t[k])])),
    selection:Object.fromEntries(['batches','estimated_bytes','dependency_runs','dependency_run_bytes_upper_estimate','pending','missing_dependency_markers','missing_selections'].map(k=>[k,count(s[k])])),
    products:array(model?.products).map(p=>({key:product(p.key),batches:count(p.batches),responses:count(p.responses),bytes:count(p.bytes),incomplete:count(p.incomplete)})),
    job:jobSummary(job),
    note:'Aggregate local observations only. No raw content, URLs, titles, IDs, or error messages. A complete response is not a complete account.'};
}
module.exports={PRODUCTS,jobSummary,summarize,preferences,diagnosticReport};

return module.exports; })();
  const VERSION = '0.8.0';
  const FORMAT = 'claude-export-suite-capture';
  const DB_NAME = 'claude-export-suite-v1';
  const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;
  const MAX_SESSION_BYTES = 64 * 1024 * 1024;
  const MAX_DOM_BYTES = 8 * 1024 * 1024;
  const MAX_EXPORT_BYTES = 96 * 1024 * 1024;
  const MAX_RESPONSE_BYTES_PER_SEGMENT = 256 * 1024;
  const LEGACY_RUN_ID = 'legacy-unattributed-v1';
  const DENIED_SEGMENTS = /\/(?:auth|oauth|login|logout|credentials?|secrets?|presence|telemetry|rum|event_logging)(?:\/|$)/i;
  const SENSITIVE_QUERY = /(?:token|auth|cookie|password|passwd|secret|credential|sessionkey|session_key|signature|api[-_]?key|x-amz-|x-goog-)/i;
  const PAGINATION_QUERY = /^(?:cursor|next_cursor|previous_cursor|page_token|continuation_token|before|after)$/i;
  const encoder = new TextEncoder();

  function allowedUrl(value) {
    return Core.isCaptureUrl(value);
  }

  function safeUrl(value) {
    try {
      const u = new URL(value, 'https://claude.ai');
      u.username = ''; u.password = ''; u.hash = '';
      let redacted = false;
      for (const key of [...u.searchParams.keys()]) {
        if (SENSITIVE_QUERY.test(key) && !PAGINATION_QUERY.test(key)) {
          u.searchParams.set(key, '[REDACTED]'); redacted = true;
        }
      }
      return { url: u.href, redacted };
    } catch (_) { return { url: '[invalid URL]', redacted: true }; }
  }

  function base64(bytes) {
    if(typeof bytes.toBase64==='function')return bytes.toBase64();
    let text = '';
    for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return btoa(text);
  }

  function concatBytes(parts) {
    const size = parts.reduce((sum, a) => sum + a.byteLength, 0);
    const out = new Uint8Array(size); let offset = 0;
    for (const part of parts) { const p = new Uint8Array(part); out.set(p, offset); offset += p.length; }
    return out;
  }

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for(let i=0;i<bytes.length;i++)c=CRC_TABLE[(c^bytes[i])&255]^(c>>>8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function makeZip(entries) {
    if (entries.length > 65535) throw new Error('ZIP32 文件数上限；请分批导出');
    const seen = new Set(), parts = [], directory = [];
    let offset = 0, centralSize = 0;
    for (const entry of entries) {
      if (typeof entry.name !== 'string' || !entry.name || entry.name.startsWith('/') || entry.name.includes('\\') || entry.name.split('/').some(x => !x || x === '..' || x === '.') || /^[A-Za-z]:/.test(entry.name) || /[\u0000-\u001f]/.test(entry.name)) throw new Error('不安全的归档路径');
      if (seen.has(entry.name.toLowerCase())) throw new Error('重复的归档路径');
      seen.add(entry.name.toLowerCase());
      const name = encoder.encode(entry.name), bytes = entry.data instanceof Uint8Array ? entry.data : encoder.encode(entry.data);
      if (name.length > 65535 || bytes.length > 0xffffffff || offset + 30 + name.length + bytes.length > 0xffffffff) throw new Error('ZIP32 大小上限；请分批导出');
      const crc = crc32(bytes), local = new Uint8Array(30 + name.length), view = new DataView(local.buffer);
      view.setUint32(0, 0x04034b50, true); view.setUint16(4, 20, true); view.setUint16(6, 0x0800, true);
      view.setUint16(12, 0x0021, true); view.setUint32(14, crc, true); view.setUint32(18, bytes.length, true); view.setUint32(22, bytes.length, true); view.setUint16(26, name.length, true);
      local.set(name, 30); parts.push(local, bytes);
      const central = new Uint8Array(46 + name.length), cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true);
      cv.setUint16(14, 0x0021, true); cv.setUint32(16, crc, true); cv.setUint32(20, bytes.length, true); cv.setUint32(24, bytes.length, true); cv.setUint16(28, name.length, true); cv.setUint32(42, offset, true);
      central.set(name, 46); directory.push(central); centralSize += central.length; offset += local.length + bytes.length;
    }
    if (offset + centralSize + 22 > 0xffffffff) throw new Error('ZIP32 大小上限');
    const end = new Uint8Array(22), ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true); ev.setUint32(12, centralSize, true); ev.setUint32(16, offset, true);
    return new Blob([...parts, ...directory, end], { type: 'application/zip' });
  }

  function requestInfo(input, init) {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input && input.url;
    return { rawUrl: raw || '', method: String((init && init.method) || (input && input.method) || 'GET').toUpperCase() };
  }

  // Inspect only the exact, non-secret API version field. Never enumerate or
  // persist other header values, and never extract authorization material.
  function versionDate(value) {
    if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return null;
    const t=Date.parse(value+'T00:00:00Z');
    return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===value?value:null;
  }
  function requestVersion(input,init) {
    try{
      const h=init&&init.headers!==undefined?init.headers:(typeof Request==='function'&&input instanceof Request?input.headers:null);
      if(!h)return null;
      if(typeof Headers==='function'&&h instanceof Headers)return versionDate(h.get('anthropic-version'));
      const names=Array.isArray(h)?h.filter(pair=>Array.isArray(pair)&&typeof pair[0]==='string'&&pair[0].toLowerCase()==='anthropic-version'):Object.keys(h).filter(k=>k.toLowerCase()==='anthropic-version');
      if(names.length!==1)return null;
      return versionDate(Array.isArray(h)?names[0][1]:h[names[0]]);
    }catch(_){return null;}
  }
  function codeReadRoute(url) {
    return Core.isReadUrl(url)&&new URL(url,'https://claude.ai').pathname.startsWith('/v1/code/');
  }

  // Pure helpers are exported only in Node's offline test environment. No page global API.
  if (typeof module !== 'undefined' && module.exports && typeof window === 'undefined') {
    module.exports = { allowedUrl, safeUrl, base64, concatBytes, crc32, makeZip, requestInfo, requestVersion, versionDate, VERSION, Core, Views, Catalog, Dashboard, limits: { MAX_CAPTURE_BYTES, MAX_SESSION_BYTES, MAX_DOM_BYTES, MAX_EXPORT_BYTES } };
    return;
  }
  if (window.top !== window.self) return;
  const authPage = () => /^\/(?:login|auth|oauth|logout|signup)(?:\/|$)/i.test(location.pathname);
  if (authPage()) { try { window.sessionStorage?.removeItem('claude-export-suite.observe.v1'); } catch (_) {} return; }

  const marker = Symbol.for('claude.export.suite.v1');
  if (window[marker]) return;
  Object.defineProperty(window, marker, { value: VERSION, configurable: false });

  const now = () => new Date().toISOString();
  const uid = () => crypto.randomUUID();
  const CONSENT_KEY = 'claude-export-suite.observe.v1';
  function observationEnabled() { try { return window.sessionStorage?.getItem(CONSENT_KEY)==='yes'; } catch (_) { return false; } }
  function setObservation(value) { try { window.sessionStorage?.setItem(CONSENT_KEY,value?'yes':'no'); } catch (_) {} }
  const state = {
    recording: observationEnabled(), pageStarted: now(), runId: uid(), bytesThisPage: 0, domBytes: 0,
    captureCount: 0, pending: new Map(), issues: [], exporting: false, domLimited: false,
    storageFailed: false, job: null, jobController: null, jobRunning: false, selectedOrg: null,
    lastNotice: observationEnabled() ? '正在保存本页加载的数据；历史覆盖尚未核验。' : '页面采集尚未开启。可手动读取当前会话，或开启后浏览各产品。'
  };
  // Version evidence is in-memory, tab-local and learned only from a successful
  // observed same-origin GET. Never load versions from historical archives.
  let learnedCodeVersion=null, codeVersionConflict=false;
  function observeCodeVersion(info,url,status){
    if(!state.recording||authPage()||info.method!=='GET'||!codeReadRoute(info.rawUrl)||!codeReadRoute(url)||status<200||status>=300)return;
    try{if(Core.canonicalUrl(info.rawUrl)!==Core.canonicalUrl(url))return;}catch(_){return;}
    const v=versionDate(info.apiVersion);
    if(!v)return;
    if(learnedCodeVersion&&learnedCodeVersion!==v)codeVersionConflict=true;
    else learnedCodeVersion=v;
  }
  let databasePromise, panel, titleBox, statusBox, countBox, captureSwitch, exportButton, runSelect;
  let orgSelect, productSelect, readButton, currentButton, pauseButton, resumeButton, jobStatus, maxPagesInput, assetsInput, archivedInput;
  const UI_EN = Object.freeze({"把你的 Claude 历史带走。": "Take your Claude history with you.", "Chat、Code、Duet、项目、作品与计划。私有归档，不上传。": "Chat, Code, Duet, projects, artifacts and schedules. Local archives, no uploads.", "全部产品（已发现）": "All discovered products", "未分类": "Unclassified", "未绑定组织（仅观察到的来源）": "No workspace bound (observed sources only)", "产品范围": "Products", "组织": "Workspace", "工作区": "Workspace", "高级设置": "Advanced", "每轮读取额度": "Requests per round", "读取额度预设": "Request budget presets", "本轮读取页数上限": "Request budget", "50 次": "50", "200 次": "200", "1,000 次": "1,000", "自定义": "Custom", "读取尝试（含重试，不含附件）；每次续作追加本轮额度，单任务累计最多 5,000 次。": "Attempts include retries, not assets. Resume adds this allowance, up to 5,000 per job.", "包含归档会话": "Include archived chats", "包含已观察到的归档筛选": "Include observed archive filters", "保存可读取的附件": "Save available attachments", "取回受支持的同源资产（其余引用列出缺口）": "Retrieve supported same-origin assets; report other references", "仅读取已发现的入口和受支持的同源资产。续作保留原任务的产品和附件设置。": "Reads reviewed/discovered routes and supported same-origin assets. Resume retains the original job options.", "记录当前页面": "Record visible page", "容量保护：单响应 32 MiB · 每批 64 MiB · 页面观察 8 MiB。达到上限先导出，再按断点续作。": "Limits: 32 MiB per response, 64 MiB per batch, 8 MiB DOM. Export before resuming.", "历史批次与续作": "History & resume", "导出批次": "Export batch", "批次": "Batch", "继续任务": "Resume job", "恢复所选批次断点": "Resume selected batch", "刷新列表": "Refresh list", "刷新批次列表": "Refresh batches", "历史批次不证明当前账号身份；续作前核对工作区。": "Historical batches do not prove the current account. Check workspace before resuming.", "合并多个本地批次": "Combine local batches", "取消合并选择": "Clear selection", "从最近 100 个批次中明确选择最多 40 个。可能含不同工作区；仅合并文件，不合并身份。": "Select up to 40 of the latest 100 batches. Different workspaces may be present; identities remain separate.", "Independent utility · 私有保存 · 仅限授权可读内容": "Independent utility · Local storage · Authorized content only", "导出格式": "Export format", "格式": "Format", "ZIP · 完整采集包（推荐）": "ZIP · Raw + reading views (recommended)", "Markdown · 阅读版": "Markdown · Reading view", "JSONL · AI 记录": "JSONL · AI records", "JSON · 原始采集": "JSON · Raw capture", "收集历史": "Collect history", "读取已观察入口": "Read discovered sources", "下载归档": "Download archive", "导出所选批次": "Download selected batches", "仅当前会话": "Current conversation", "读取当前会话": "Read current conversation", "暂停读取": "Pause reading", "暂停页面采集": "Pause observation", "开始页面采集": "Enable observation", "准备就绪 · 历史覆盖未核验": "Ready · Historical coverage unverified", "尚未观察到响应。可直接收集当前产品的已核对目录；或开启采集后刷新。": "No responses observed yet. Collect the reviewed catalogue for this product, or enable observation and refresh.", "尚未观察到响应。开启采集并刷新，或尝试读取当前会话。": "No responses observed yet. Enable observation and refresh, or try the current conversation.", "已保存页面请求不等于全部历史；导出时检查覆盖报告。": "Saved requests do not establish full history. Check coverage when exporting.", "正在保存本页加载的数据；历史覆盖尚未核验。": "Saving observed responses on this page; historical coverage unverified.", "页面采集尚未开启。可手动读取当前会话，或开启后浏览各产品。": "Observation is off. Read the current conversation or enable observation and visit product pages.", "本标签页采集已开启；刷新以观察初始请求。": "Observation enabled for this tab. Refresh to capture initial requests.", "已暂停页面的新请求采集；主动读取队列需单独暂停。": "New page observations paused. Pause an active read queue separately.", "Duet 当前线程不能由页面地址唯一识别；请使用收集历史。": "Duet thread is not uniquely identified by the page URL. Use Collect history.", "没有已发现的入口；开启页面采集后刷新或打开对应产品。": "No discovered source. Enable observation and refresh, or visit the target product.", "没有已观察到的可读取入口；请核对会话与工作区。": "No observed readable source. Check the conversation and workspace.", "正在按队列读取；每页保存后再推进断点。": "Reading queued sources; each page is saved before advancing.", "读取已停在断点；已保存部分可以导出。": "Reading paused at a checkpoint; saved data can be exported.", "本轮读取已结束；请查看缺口，账号历史完整性仍未核验。": "This round ended. Check gaps; account history remains unverified.", "正在检查所选批次大小…": "Checking selected batch sizes…", "已记录页面观察；DOM 不是原始会话全量。": "Visible page recorded. DOM is not a full conversation export.", "未选择合并批次": "No combined batches selected", "下载：当前批次": "Download: current batch", "准备就绪": "Ready", "正在收集": "Collecting", "已暂停 · 可续作": "Paused · resumable", "达到本轮读取额度": "Round budget reached", "服务限流 · 等待后续作": "Rate limited · wait to resume", "访问失效 · 停止读取": "Access denied · stopped", "读取受阻": "Blocked", "本地保存异常": "Local storage error", "已发现的读取队列结束": "Discovered queue exhausted", "读取结束 · 有缺口": "Finished · gaps remain", "Claude Export · 已暂停": "Claude Export · Paused", "Claude Export · 页面观察中": "Claude Export · Observing", "Claude Export · 观察暂停": "Claude Export · Observation paused", "Claude Export · 读取中": "Claude Export · Reading", "切换语言": "Language", "English / 中文": "English / 中文", "自选多个产品": "Choose multiple products", "识别工作区": "Identify workspace", "本地档案与智能选择": "Local library & smart selection", "筛选档案产品": "Filter archive products", "筛选备份状态": "Filter backup status", "全部产品": "All products", "全部备份状态": "All backup states", "有待备份字节": "Bytes not yet verified", "有未完整响应": "Incomplete responses", "响应字节曾校验": "Response bytes previously verified", "无响应": "No responses", "批次 / 会话 ID / 日期": "Batch / session ID / date", "搜索本地档案": "Search local library", "允许建议未绑定历史（请核对身份）": "Suggest unbound history (review identity)", "允许建议未绑定历史": "Suggest unbound history", "建议响应增量": "Suggest response changes", "建议全部符合项": "Suggest matching batches", "显示更多": "Show more", "旧归档校验与缓存": "Backup verification & cache", "选择旧归档 ZIP": "Choose prior backup ZIP", "清除备份索引": "Clear backup index", "尚未观察工作区，可单独识别；不需要先收集历史。": "No workspace observed. Identify it separately before collection.", "选择已下载的本工具原生 ZIP，核验实际成员和响应哈希；只保存索引，不把历史正文复制回缓存。": "Verify a downloaded native ZIP and its response hashes. Only index metadata is saved, not imported conversation bodies.", "原始缓存暂不自动删除：旧版本标签、断点和资产依赖可能仍引用它。清除索引不会删除任何正文。": "Raw cache is not automatically deleted: older tabs, checkpoints and assets may still depend on it. Clearing the index preserves all content.", "按产品、会话 ID、日期与响应备份状态筛选。选择的是完整批次，不是单个会话；混合批次保留全部来源。自动建议不会猜测不同账号归属。": "Filter by product, session ID, date and response backup status. Selections export whole batches, not individual sessions. Mixed batches retain every source. Suggestions never infer common account identity.", "切换 Dashboard": "Toggle Dashboard", "返回简洁模式": "Compact mode", "总览": "Overview", "档案库": "Library", "诊断": "Diagnostics", "归档总览": "Archive overview", "本地批次": "Local batches", "响应记录": "Responses", "缓存估算": "Estimated cache", "待核验字节记录": "Unverified byte records", "产品分布 · 已观察": "Observed products", "刷新本地索引": "Refresh library", "请求节奏": "Request pacing", "标准 · 1 s": "Standard · 1 s", "稳健 · 2 s": "Gentle · 2 s", "低频 · 5 s": "Low frequency · 5 s", "新任务节奏": "New job pacing", "ZIP 内容": "ZIP contents", "完整包": "Full archive", "轻量原始包": "Raw-only archive", "Markdown 阅读版": "Markdown reading view", "JSONL AI 记录": "JSONL AI records", "独立附件文件": "Standalone asset files", "合并旧 ZIP 归档集合": "Combine prior ZIPs", "选择多个旧 ZIP": "Select prior ZIP files", "核验并打包原件": "Verify & package originals", "读取与覆盖诊断": "Read & coverage diagnostics", "HTTP 状态": "HTTP status", "缺口与问题类型": "Issue categories", "附件处置": "Asset dispositions", "下载无正文诊断 JSON": "Download aggregate diagnostics JSON", "本地索引尚未读取": "Local index not loaded", "响应按接口产品计数；批次标签可能重叠。零条不代表云端没有历史。": "Responses are grouped by endpoint product. Batch labels may overlap; zero does not mean no cloud history.", "不缩短服务端退避。已存在的续作任务保持原节奏。": "Server backoff is never shortened. Existing checkpoints retain their pacing.", "原始响应、覆盖报告和哈希清单始终保留。未选的阅读版不会生成。仅影响 ZIP，不改变云端采集。": "Raw responses, coverage and hashes are always preserved. Unselected views are not generated. ZIP only; collection is unchanged.", "选择 2–8 个本工具原生 ZIP，总计最多 128 MiB。独立核验并原样保存每份文件；不导入浏览器缓存、不联网、不合并身份。": "Choose 2–8 native ZIPs, up to 128 MiB total. Verify each and preserve its exact bytes, without importing, network access or merging identities.", "集合可交给 archive.py 一次性整理为可读及机器可读归档。": "Use archive.py to consolidate the archive set into readable and machine-readable views.", "正在运行时显示本轮任务，否则显示所选批次最近任务。以下是记录数量，不是完整会话数量。": "Shows the active job, or the latest job of the selected batch. Counts are records, not complete conversations.", "诊断包不含聊天正文、URL、账号 ID、文件名和原始错误文本；可在分享前自行复核。": "No message bodies, URLs, account IDs, filenames or raw error text. Review before sharing."});
  const LANGUAGE_KEY='claude-export-suite.language.v1';
  function getLanguage(){
    try{const saved=window.localStorage?.getItem(LANGUAGE_KEY)||window.sessionStorage?.getItem(LANGUAGE_KEY);
      if(saved==='en'||saved==='zh')return saved;}catch(_){}
    return window.navigator?.language&&!/^zh\b|^zh-/i.test(window.navigator.language)?'en':'zh';
  }
  let language=getLanguage();
  function ui(value){
    value=String(value??'');
    if(language!=='en')return value;
    if(Object.hasOwn(UI_EN,value))return UI_EN[value];
    let m;
    if((m=value.match(/^(\d+) 个请求 · (.+) MiB · (\d+) 个未结束$/)))return m[1]+' requests · '+m[2]+' MiB · '+m[3]+' pending';
    if((m=value.match(/^(.+)\n已读 (\d+) 次 · 待处理 (\d+) · 记录 (\d+) 项\n历史完整性：(有缺口|未核验)$/)))return ui(m[1])+'\n'+m[2]+' reads · '+m[3]+' queued · '+m[4]+' issues\nHistorical coverage: '+(m[5]==='有缺口'?'gaps':'unverified');
    if((m=value.match(/^已选择 (\d+) 个批次$/)))return m[1]+' batches selected';
    if((m=value.match(/^下载：已选择 (\d+) 个本地批次$/)))return 'Download: '+m[1]+' selected batches';
    if(value.startsWith('下载：所选历史批次 · '))return 'Download: historical batch · '+value.slice('下载：所选历史批次 · '.length);
    if(value.startsWith('选择批次 '))return 'Select batch '+value.slice('选择批次 '.length);
    if(value.startsWith('当前 · '))return 'Current · '+value.slice('当前 · '.length).replace('时间未归属','Unknown time');
    if(value.startsWith('历史 · '))return 'History · '+value.slice('历史 · '.length).replace('时间未归属','Unknown time');
    if(value.startsWith('历史断点：'))return 'Historical checkpoint (identity unverified): '+value.slice('历史断点：'.length);
    if(value.startsWith('已发起 '))return 'Download requested. Original receipt: '+value;
    if(/[\u3400-\u9fff]/.test(value))return 'Details (original): '+value;
    return value;
  }
  function localText(node,value){node.setAttribute('data-ces-text',value);node.textContent=ui(value);}
  function localAria(node,value){node.setAttribute('data-ces-aria',value);node.setAttribute('aria-label',ui(value));}
  function changeLanguage(root){
    language=language==='zh'?'en':'zh';
    try{window.localStorage?.setItem(LANGUAGE_KEY,language);window.sessionStorage?.setItem(LANGUAGE_KEY,language);}catch(_){}
    for(const node of root.querySelectorAll('[data-ces-text]'))node.textContent=ui(node.getAttribute('data-ces-text'));
    for(const node of root.querySelectorAll('[data-ces-aria]'))node.setAttribute('aria-label',ui(node.getAttribute('data-ces-aria')));
    renderStatus();
  }

  let domQueue = Promise.resolve(), lastDomSignature = '';
  let budgetButtons = [], selectedRunHint, historicalDetails, advancedDetails, formatSelect, batchList, batchCount, discoveryHint;
  const combinedRuns=new Set();
  const RECEIPT_KEY='claude-export-suite.verified-backups.v1';
  const PREF_KEY='claude-export-suite.preferences.v1';
  let prefs=Dashboard.preferences(null),dashboardMode=false,dashboardPage='overview',dash=null,dashCatalogueTime=null,packPhase='',portfolioBusy=false;
  let dashCacheRows=null,dashCacheKey='',dashModel=null,catalogGeneration=0;
  function readPreferences(){try{return Dashboard.preferences(JSON.parse(window.localStorage?.getItem(PREF_KEY)||'null'));}catch(_){return Dashboard.preferences(null);}}
  function savePreferences(next){
    prefs=Dashboard.preferences(next);
    try{window.localStorage?.setItem(PREF_KEY,JSON.stringify(prefs));}catch(_){/* current tab settings remain usable */}
    renderStatus();
  }
  function selectedRuns(){return combinedRuns.size?[...combinedRuns]:[runSelect?.value||state.runId];}
  function dashboardJob(){
    if(state.jobRunning||state.preparing)return state.job;
    const id=runSelect?.value||state.runId;
    return id===state.runId?state.job:catalogRunRows.find(r=>r.id===id)?.job||null;
  }
  function dashboardModel(){
    const ids=selectedRuns(),key=JSON.stringify(ids);
    if(dashCacheRows!==catalogRows||dashCacheKey!==key){dashCacheRows=catalogRows;dashCacheKey=key;dashModel=Dashboard.summarize(catalogRows,ids,state.runId);}
    return dashModel;
  }
  function mib(n){return (n/1048576).toFixed(1)+' MiB';}
  function downloadDiagnostics(){
    const report=Dashboard.diagnosticReport(dashboardModel(),dashboardJob(),VERSION);
    clickDownload(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}),'claude-export-diagnostics-'+VERSION+'.json');
  }
  async function packArchiveSet(){
    if(!dash||portfolioBusy||receiptBusy||state.jobRunning||state.preparing||state.exporting)return;
    const files=Array.from(dash.portfolioFile.files||[]);
    portfolioBusy=true;state.lastNotice='正在核验旧 ZIP 集合…';renderStatus();
    try{
      const built=await Catalog.archiveSetEntries(files,hashBytes,Core,(done,total)=>{state.lastNotice='核验归档 '+done+'/'+total;renderStatus();});
      clickDownload(makeZip(built.entries),'claude-archive-set-'+now().replace(/[:.]/g,'-')+'.zip');
      state.lastNotice='已发起归档集合下载：'+built.manifest.source_count+' 份原包；文件落盘需自行确认。';
    }catch(e){state.lastNotice='归档集合失败：'+String(e.message||e);}
    finally{portfolioBusy=false;renderStatus();}
  }
  function setDashboard(mode,page=dashboardPage){
    dashboardMode=!!mode;dashboardPage=['overview','library','settings','diagnostics'].includes(page)?page:'overview';
    if(!dash)return;
    dash.details.setAttribute('data-mode',dashboardMode?'dashboard':'compact');
    dash.nav.hidden=!dashboardMode;
    dash.overviewWrap.hidden=dashboardMode&&dashboardPage!=='overview';
    dash.overview.hidden=!dashboardMode;
    dash.history.hidden=dashboardMode&&dashboardPage!=='library';
    dash.settings.hidden=dashboardMode&&dashboardPage!=='settings';
    dash.diagnostics.hidden=!dashboardMode||dashboardPage!=='diagnostics';
    dash.statusMirror.hidden=!dashboardMode||dashboardPage==='overview';
    dash.toggle.setAttribute('aria-pressed',String(dashboardMode));localText(dash.toggle,dashboardMode?'返回简洁模式':'Dashboard');
    for(const [key,b] of dash.tabs)b.setAttribute('aria-pressed',String(key===dashboardPage));
    if(dashboardMode&&dashboardPage==='library'){historicalDetails.open=true;dash.combine.open=true;}
    if(dashboardMode&&dashboardPage==='settings')advancedDetails.open=true;
    if(dashboardMode&&!state.jobRunning&&!state.exporting&&!state.preparing&&!receiptBusy&&!portfolioBusy)refreshRunOptions().catch(()=>{});
    dash.place?.();renderStatus();
  }
  function renderDashboard(busy){
    if(!dash)return;
    dash.delay.disabled=busy;dash.delay.value=String(prefs.delayMs);
    for(const [key,n] of dash.zipChecks){n.disabled=busy;n.checked=prefs[key];}
    dash.portfolioFile.disabled=busy;dash.packSet.disabled=busy;
    dash.refresh.disabled=busy;
    dash.diagDownload.disabled=state.exporting||portfolioBusy;
    if(!dashboardMode){if(readButton)readButton.hidden=false;if(currentButton)currentButton.hidden=false;return;}
    const model=dashboardModel(),j=Dashboard.jobSummary(dashboardJob());
    const t=model.totals;
    for(const [key,val] of Object.entries({batches:t.batches,responses:t.responses,bytes:mib(t.bytes),unverified:t.unverified}))putText(dash.values.get(key),String(val));
    putText(dash.updated,dashCatalogueTime?'本地索引快照 · '+new Date(dashCatalogueTime).toLocaleTimeString():'本地索引尚未读取');
    putText(dash.selection,'已选 '+model.selected.batches+' 批次 · '+mib(model.selected.estimated_bytes)+' · '+model.selected.dependency_runs+' 个历史依赖批次'+(model.selected.missing_dependency_markers||model.selected.missing_selections?' · 有缺失引用':''));
    for(const p of model.products){
      const cell=dash.productValues.get(p.key);
      if(cell)putText(cell,p.responses+' / '+mib(p.bytes)+' · '+p.batches+' 批次'+(p.incomplete?' · '+p.incomplete+' 未完整':''));
    }
    putText(dash.jobSummary,(STATUS_LABELS[j.status]||j.status)+' · '+j.attempts+' 次读取 · '+j.accepted+' 项接纳 · '+j.queued+' 待处理');
    const http=j.http.map(x=>x.key+': '+x.count).join(' · '),issues=j.issues.slice(0,12).map(x=>x.key+' × '+x.count).join('\n');
    putText(dash.http,http||'—');putText(dash.issues,issues||'—');
    putText(dash.assets,j.assets.map(x=>x.key+' × '+x.count).join('\n')||'—');
    putText(dash.statusMirror,packPhase||state.lastNotice);
    if(dash.details.getAttribute('data-mode')==='dashboard'&&dashboardPage!=='overview'){readButton.hidden=true;currentButton.hidden=true;}
    else{readButton.hidden=false;currentButton.hidden=false;}
  }

  const workspaceEvidence=new Map();
  let timingInfo;let catalogRows=[],catalogRunRows=[],batchProduct,batchState,batchSearch,batchMore,unboundInput,receiptInfo,receiptFile,clearReceiptsButton,suggestButton,selectFilteredButton,cacheInfo,customProducts,workspaceInfo,identifyButton,productChecks=new Map(),catalogLimit=100,receiptBusy=false,clearArmed=false;
  let memoryReceipts=[],receiptSerialized=null;
  function backupStore(){try{return window.localStorage||window.sessionStorage||null;}catch(_){return null;}}
  function loadReceipts(){
    try{const storage=backupStore();if(!storage)return memoryReceipts;const raw=storage.getItem(RECEIPT_KEY)||'[]';if(raw!==receiptSerialized){memoryReceipts=Catalog.cleanReceipts(JSON.parse(raw));receiptSerialized=raw;}return memoryReceipts;}catch(_){return [];}
  }
  function saveReceipts(rows){
    const valid=Catalog.cleanReceipts(rows),storage=backupStore();
    const serialized=JSON.stringify(valid);if(storage)storage.setItem(RECEIPT_KEY,serialized);
    receiptSerialized=serialized;memoryReceipts=valid;return valid;
  }
  function successfulRead(c){return c?.method==='GET'&&c.complete===true&&c.finished_at&&c.status>=200&&c.status<300&&!c.url_redacted;}
  function noteWorkspace(meta,bytes){
    if(!successfulRead(meta)||meta.run_id!==state.runId||authPage())return;
    let changed=false;
    try{
      const org=Catalog.scopeOf(Core,meta);
      if(org&&!workspaceEvidence.has(org)){workspaceEvidence.set(org,org);changed=true;}
      if(Core.describeEndpoint(meta.url)?.kind==='organizations'&&bytes&&bytes.length<=2*1048576){
        const payload=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
        const rows=Array.isArray(payload)?payload:Array.isArray(payload?.organizations)?payload.organizations:[];
        for(const x of rows){
          const id=Core.nativeId(x?.uuid||x?.id);
          if(!id)continue;
          const name=typeof x.name==='string'?x.name.slice(0,200):id;
          if(workspaceEvidence.get(id)!==name){workspaceEvidence.set(id,name);changed=true;}
        }
      }
      if(changed&&!state.jobRunning&&!state.preparing)refreshOrganizations([]);
    }catch(_){/* Workspace hints never change capture validity. */}
  }
  async function identifyWorkspace(){
    if(state.jobRunning||state.preparing||state.exporting||portfolioBusy||receiptBusy||authPage())return;
    state.preparing=true;state.lastNotice='正在识别工作区（仅目录读取）…';renderStatus();
    try{
      const result=await controlledRead(Core.ORIGIN+'/api/organizations');
      if(result.status<200||result.status>=300)throw Error('工作区目录读取失败：HTTP '+result.status);
      refreshOrganizations([]);
      state.lastNotice=workspaceEvidence.size?'已读取当前页面工作区证据；多个工作区需手动选择。':'目录没有可识别工作区；请保持未绑定状态。';
    }catch(e){state.lastNotice='工作区识别失败：'+String(e.message||e);}
    finally{state.preparing=false;renderStatus();await refreshRunOptions().catch(()=>{});}
  }
  function chosenProducts(){
    if(productSelect.value==='custom'){
      const products=[...productChecks].filter(([,node])=>node.checked).map(([p])=>p);
      if(!products.length)throw Error('至少选择一种产品');
      return products;
    }
    return productSelect.value==='all'?Core.PRODUCTS:[productSelect.value];
  }

  async function readLocalCatalogue(){
    const database=await db(),names=['runs','captures','snapshot_meta','issues'],limits=[2000,50000,50000,50000];
    return new Promise((resolve,reject)=>{
      const tx=database.transaction(names,'readonly'),requests=names.map((n,i)=>tx.objectStore(n).getAll(undefined,limits[i]+1));
      tx.oncomplete=()=>{
        (async()=>{
          const rows=requests.map(r=>r.result||[]);
          if(rows.some((r,i)=>r.length>limits[i]))throw Error('本地索引达到保护上限；仍可按单批次导出，请勿自动清理');
          const receipts=loadReceipts(),keys=await Catalog.equivalentKeys(Core,rows[1],receipts,hashBytes);
          return {runs:rows[0],rows:Catalog.catalogue(Core,...rows,receipts,keys)};
        })().then(resolve,reject);
      };
      tx.onerror=tx.onabort=()=>reject(tx.error||Error('本地档案索引读取失败'));
    });
  }
  function filteredCatalogue(){
    return Catalog.filterRows(catalogRows,{product:batchProduct?.value||'all',query:batchSearch?.value||'',status:batchState?.value||'all'});
  }
  async function verifyBackupFile(file){
    if(!file||receiptBusy||portfolioBusy||state.jobRunning||state.exporting||state.preparing)return;
    if(file.size>Catalog.MAX_BACKUP_BYTES){state.lastNotice='旧 ZIP 超过浏览器校验上限；请使用离线 archive.py --verify。';renderStatus();return;}
    receiptBusy=true;state.lastNotice='正在校验所选旧 ZIP（不导入正文）…';renderStatus();
    try{
      const verified=await Catalog.verifyBackup(new Uint8Array(await file.arrayBuffer()),hashBytes,Core);
      saveReceipts([verified.receipt,...loadReceipts()]);
      state.lastNotice='旧 ZIP 校验通过：'+verified.members_verified+' 个成员，'+verified.responses_verified+' 个响应字节版本。仅保存校验索引。';
      await refreshRunOptions();
    }catch(e){state.lastNotice='旧 ZIP 未纳入索引：'+String(e.message||e);}
    finally{receiptBusy=false;if(receiptFile)receiptFile.value='';renderStatus();}
  }
  async function applySuggestion(changedOnly){
    if(state.jobRunning||state.exporting||state.preparing||receiptBusy||portfolioBusy)return;
    const scope=orgSelect.value||null,includeUnbound=!!unboundInput?.checked;
    ++catalogGeneration;state.preparing=true;state.lastNotice='正在刷新本地档案索引…';renderStatus();
    try{const fresh=await readLocalCatalogue();catalogRows=fresh.rows;catalogRunRows=fresh.runs;dashCatalogueTime=now();}
    catch(error){state.lastNotice='建议未生成：'+String(error.message||error);state.preparing=false;renderStatus();return;}
    state.preparing=false;
    const result=Catalog.suggest(filteredCatalogue(),{currentRun:state.runId,scope,includeUnbound,changedOnly});
    if(!result.selected.length){state.lastNotice='没有符合条件的可自动选择批次；可手动勾选，未绑定历史不会静默合并。';refreshBatchList(catalogRows);renderStatus();return;}
    combinedRuns.clear();for(const id of result.selected)combinedRuns.add(id);
    state.lastNotice='已建议 '+result.selected.length+' 个批次；身份未匹配 '+result.excluded.identity+'，已验证字节 '+result.excluded.covered+'，预算外 '+result.excluded.budget+'。请核对后下载。';
    refreshBatchList(catalogRows);renderStatus();
  }
  function clearBackupIndex(){
    if(state.jobRunning||state.exporting||receiptBusy||portfolioBusy)return;
    if(!clearArmed){clearArmed=true;state.lastNotice='再次点击清除备份索引才会执行；不会删除原始响应、任务、附件或已下载文件。';renderStatus();return;}
    try{saveReceipts([]);clearArmed=false;state.lastNotice='已清除辅助备份索引；原始数据保留。';refreshRunOptions().catch(()=>{});}
    catch(e){state.lastNotice='索引清除失败：'+String(e.message||e);}
    renderStatus();
  }

  function issue(code, message, extra) {
    if (state.issues.length >= 500) return;
    const item = { id: uid(), run_id: state.runId, at: now(), code, message, ...(extra || {}) };
    if (state.issues.length === 499) {
      item.code = 'issue_limit'; item.message = '本批次问题记录达到上限；后续问题未逐条保存，覆盖存在缺口。';
    }
    state.issues.push(item); state.lastNotice = item.message;
    if (!state.storageFailed) put('issues', item).catch(() => {});
    renderStatus();
  }

  function storageFailure(error) {
    state.storageFailed = true; state.recording = false;
    issue('storage_failure', '本地保存失败，采集已暂停：' + String(error && error.message || error));
    renderStatus();
  }

  // Upgrade old caches in place, one record at a time. Missing provenance is
  // explicit; snapshots without a run ID remain available in a legacy batch.
  function migrateLegacy(transaction) {
    const runStore = transaction.objectStore('runs'), totals = new Map(), runRows = new Map();
    let remaining = 4;
    function remember(runId, startedAt, missing) {
      const prior = runRows.get(runId);
      const row = prior || { id: runId, run_id: runId, started_at: startedAt || null, legacy: true, missing_run_id: false };
      if (startedAt && (!row.started_at || startedAt < row.started_at)) row.started_at = startedAt;
      row.missing_run_id = row.missing_run_id || missing;
      runRows.set(runId, row); runStore.put(row);
    }
    function done() {
      if (--remaining) return;
      for (const [id, total] of totals) {
        const request = transaction.objectStore('captures').get(id);
        request.onsuccess = () => {
          const meta = request.result || { id, run_id: total.run_id, complete: false, bytes: 0, error: 'legacy_orphan_chunks', started_at: null };
          meta.stored_chunk_bytes = total.bytes;
          transaction.objectStore('captures').put(meta);
        };
      }
      for (const row of runRows.values()) transaction.objectStore('issues').put({
        id: uid(), run_id: row.id, at: now(), code: row.missing_run_id ? 'legacy_missing_run_id' : 'legacy_cache_upgraded',
        message: row.missing_run_id ? '旧缓存记录没有 run_id：可由 capture 关联确定的沿用该批次，其余保留在未归属历史批次；未推断服务端完整性。' : '旧缓存已补齐批次索引；原覆盖状态未提升。'
      });
    }
    for (const name of ['captures', 'chunks', 'snapshots', 'issues']) {
      const request = transaction.objectStore(name).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) { done(); return; }
        const row = cursor.value;
        function save(runId, missing) {
          row.run_id = runId;
          transaction.objectStore(name).put(row);
          remember(runId, row.started_at || row.at, missing);
          if (name === 'snapshots') transaction.objectStore('snapshot_meta').put({
            id: row.id, run_id: runId, at: row.at || null, bytes: encoder.encode(JSON.stringify(row)).length
          });
          if (name === 'chunks') {
            const total = totals.get(row.capture_id) || { run_id: runId, bytes: 0 };
            total.bytes += row.bytes ? row.bytes.byteLength : 0; totals.set(row.capture_id, total);
          }
          cursor.continue();
        }
        if (name === 'chunks' && !row.run_id) {
          const capture = transaction.objectStore('captures').get(row.capture_id);
          capture.onsuccess = () => save(capture.result && capture.result.run_id || LEGACY_RUN_ID, true);
        } else save(row.run_id || LEGACY_RUN_ID, !row.run_id);
      };
    }
  }

  function db() {
    if (!databasePromise) {
      databasePromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 3);
        let blocked = false;
        request.onupgradeneeded = event => {
          const database = request.result;
          for (const [name, keyPath] of [
            ['captures', 'id'], ['chunks', ['capture_id', 'sequence']], ['snapshots', 'id'],
            ['snapshot_meta', 'id'], ['issues', 'id'], ['runs', 'id']
          ]) {
            const store = database.objectStoreNames.contains(name)
              ? request.transaction.objectStore(name) : database.createObjectStore(name, { keyPath });
            if (!store.indexNames.contains('run_id')) store.createIndex('run_id', 'run_id', { unique: false });
            if (name === 'chunks' && !store.indexNames.contains('capture_id')) store.createIndex('capture_id', 'capture_id', { unique: false });
          }
          if (event.oldVersion > 0 && event.oldVersion < 2) migrateLegacy(request.transaction);
        };
        request.onsuccess = () => {
          const database = request.result;
          if (blocked) { database.close(); return; }
          database.onversionchange = () => { database.close(); storageFailure(new Error('本地缓存版本已更新；请刷新此页面后继续。')); };
          const transaction = database.transaction('runs', 'readwrite');
          transaction.objectStore('runs').put({ id: state.runId, run_id: state.runId, started_at: state.pageStarted, producer_version: VERSION, page_url: safeUrl(location.href).url });
          transaction.oncomplete = () => resolve(database);
          transaction.onerror = transaction.onabort = () => reject(transaction.error || new Error('批次登记失败'));
        };
        request.onerror = () => reject(request.error || new Error('IndexedDB 打开失败'));
        request.onblocked = () => { blocked = true; reject(new Error('其他标签占用了旧缓存版本；关闭或刷新旧标签后重试。')); };
      }).catch(error => { storageFailure(error); throw error; });
    }
    return databasePromise;
  }

  async function putMany(items) {
    const database = await db();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction([...new Set(items.map(item => item[0]))], 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('存储失败'));
      transaction.onabort = () => reject(transaction.error || new Error('存储事务中止'));
      try { for (const [name, item] of items) transaction.objectStore(name).put(item); }
      catch (error) { try { transaction.abort(); } catch (_) {} reject(error); }
    });
  }
  function put(name, item) { return putMany([[name, item]]); }

  async function hashBytes(bytes) {
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  async function readRow(storeName, id) {
    const database = await db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(storeName, 'readonly'), request = tx.objectStore(storeName).get(id);
      tx.oncomplete = () => resolve(request.result || null);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('读取本地元数据失败'));
    });
  }

  async function runCaptures(runId) {
    const database = await db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction('captures', 'readonly');
      const request = tx.objectStore('captures').index('run_id').getAll(runId);
      tx.oncomplete = () => resolve(request.result || []);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('读取来源列表失败'));
    });
  }

  async function savedCaptureBytes(id) {
    const database = await db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(['captures','chunks'], 'readonly');
      const meta = tx.objectStore('captures').get(id), chunks = tx.objectStore('chunks').index('capture_id').getAll(id);
      tx.oncomplete = () => {
        if (!meta.result) { reject(new Error('捕获记录不存在')); return; }
        const ordered = (chunks.result || []).sort((a,b) => a.sequence-b.sequence);
        if (ordered.some((c,i) => c.sequence !== i)) { reject(new Error('捕获片段序号不连续')); return; }
        const bytes = concatBytes(ordered.map(c => c.bytes));
        if (bytes.length !== meta.result.bytes) { reject(new Error('捕获字节数不一致')); return; }
        resolve({ meta: meta.result, bytes });
      };
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('捕获正文读取失败'));
    });
  }

  async function checkpointJob(job) {
    if (encoder.encode(JSON.stringify(job)).length > 8 * 1048576) throw new Core.SuiteError('checkpoint_limit', '断点达到 8 MiB 保护上限');
    const run = await readRow('runs', state.runId);
    if (!run) throw new Core.SuiteError('storage_failed', '当前采集批次没有持久化');
    const jobs = run.jobs || (run.job ? [run.job] : []), at = jobs.findIndex(x => x.id === job.id);
    if (at >= 0) jobs[at] = job; else jobs.push(job);
    if (encoder.encode(JSON.stringify(jobs)).length > 8 * 1048576) throw new Core.SuiteError('checkpoint_limit','本批次断点总量达到保护上限；先导出当前批次');
    run.jobs = jobs; run.job = job; run.updated_at = now(); await put('runs', run);
    if (runSelect) runSelect.value = state.runId;
    state.job = job; renderStatus();
  }

  async function verifyReceipt(receipt) {
    const id = receipt.capture_id || receipt.captureId;
    if (!id) return false;
    try {
      const saved = await savedCaptureBytes(id);
      if (receipt.url && Core.canonicalUrl(saved.meta.url) !== Core.canonicalUrl(receipt.url)) return false;
      if (receipt.status !== undefined && saved.meta.status !== receipt.status) return false;
      if (typeof receipt.complete_response === 'boolean' && saved.meta.complete !== receipt.complete_response) return false;
      if (receipt.kind === 'asset' && (saved.meta.capture_kind !== 'asset' || saved.meta.status < 200 || saved.meta.status >= 300 || !saved.meta.complete)) return false;
      if (receipt.byte_length !== undefined && receipt.byte_length !== saved.bytes.length) return false;
      const digest = await hashBytes(saved.bytes);
      if (receipt.sha256 && receipt.sha256 !== digest) return false;
      if (saved.meta.sha256 && saved.meta.sha256 !== digest) return false;
      if (saved.meta.complete && !saved.meta.sha256) return false;
      if (receipt.outcome === 'accepted') {
        if (!saved.meta.complete) return false;
        return { verified:true, body:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(saved.bytes)) };
      }
      return true;
    } catch (_) { return false; }
  }

  async function controlledRead(url, options = {}, asset = null) {
    if (authPage()) throw new Core.SuiteError('scope_rejected','登录或认证页面不执行读取');
    if (!(asset ? Core.isAssetUrl(url) : Core.isReadUrl(url))) throw new Core.SuiteError('scope_rejected', '读取地址不在内容白名单');
    if (state.storageFailed) throw new Core.SuiteError('storage_failed', '本地存储不可用');
    if (state.bytesThisPage >= MAX_SESSION_BYTES) throw new Core.SuiteError('budget', '本批次字节预算已用完；先导出并刷新后继续断点');
    const headers={Accept:asset?'*/*':'application/json'};
    if(!asset&&codeReadRoute(url)){
      if(codeVersionConflict)throw new Core.SuiteError('api_version_conflict','版本证据相互冲突');
      if(learnedCodeVersion)headers['anthropic-version']=learnedCodeVersion;
    }
    const record = beginCapture({ rawUrl: url, method: 'GET', explicit: true }, asset ? 'asset' : 'fetch');
    const controller = new AbortController(), abort = () => controller.abort();
    if (options.signal) { if (options.signal.aborted) controller.abort(); else options.signal.addEventListener('abort', abort, { once:true }); }
    const timer = setTimeout(abort, 45000);
    try {
      const response = await Reflect.apply(originalFetch, window, [url, { method:'GET', credentials:'same-origin', redirect:'error', cache:'no-store', referrerPolicy:'no-referrer', headers, signal:controller.signal }]);
      if (response.url && Core.canonicalUrl(response.url) !== Core.canonicalUrl(url)) throw new Core.SuiteError('redirect_rejected', '响应改变了 URL；不继续读取');
      const result = await recordFetch(record, response, true);
      if (!result.persisted || state.storageFailed) throw new Core.SuiteError('storage_failed', '响应未完整持久化');
      if (!result.meta.complete) throw new Core.SuiteError(/size_limit/.test(result.meta.error||'')?'size_limit':'read_incomplete', result.meta.error || '响应未保存完整');
      if (asset) {
        if (response.status < 200 || response.status >= 300) throw new Core.SuiteError('asset_http_error','资产读取 HTTP '+response.status+'；错误正文已留档');
        return { disposition:'downloaded', capture_id:result.meta.id, body_capture_id:result.meta.id, status:response.status, url:response.url || url, complete:true, persisted:true, byte_length:result.bytes.length, bytes:result.bytes.length, sha256:result.meta.sha256, content_type:result.meta.content_type, original_verified:false };
      }
      let body = null;
      try { body = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(result.bytes)); } catch (_) { /* raw is retained; core reports the schema failure */ }
      return { captureId:result.meta.id, url:response.url || url, status:response.status, complete:result.meta.complete, persisted:result.persisted, body, retryAfter:response.headers.get('retry-after') };
    } catch (error) {
      if (!record.meta.finished_at) await failCapture(record, error.name === 'AbortError'?'request_aborted':error.code || 'request_failed', '读取未完成；已保留断点和可用原文。');
      throw error;
    } finally {
      clearTimeout(timer); if (options.signal) options.signal.removeEventListener('abort', abort);
    }
  }

  function sleepReadable(ms, signal) {
    return new Promise(resolve => {
      let timer;
      const finish = () => { clearTimeout(timer); if(signal) signal.removeEventListener('abort',finish); resolve(); };
      if(signal?.aborted) { resolve(); return; }
      timer = setTimeout(finish, Math.max(0,ms)); if(signal) signal.addEventListener('abort',finish,{once:true});
    });
  }

  function refreshOrganizations(captures, historicalScope = null) {
    if(!orgSelect)return;
    const known=new Map(workspaceEvidence);
    for(const c of captures||[]){
      if(c.run_id!==state.runId||!successfulRead(c))continue;
      const org=Catalog.scopeOf(Core,c);if(org)known.set(org,known.get(org)||org);
    }
    for(const [id,name] of known)workspaceEvidence.set(id,name);
    const previous=orgSelect.value||state.selectedOrg;
    const explicit=state.orgChoiceExplicit||!!(previous&&previous!==state.autoOrg);
    orgSelect.replaceChildren();
    const empty=document.createElement('option');empty.value='';localText(empty,'未绑定组织（仅观察到的来源）');orgSelect.appendChild(empty);
    for(const [id,name] of known){const option=document.createElement('option');option.value=id;option.textContent=name;orgSelect.appendChild(option);}
    if(historicalScope&&Core.nativeId(historicalScope)&&!known.has(historicalScope)){
      const option=document.createElement('option');option.value=historicalScope;localText(option,'历史断点：'+historicalScope+'（当前账号身份未核验）');orgSelect.appendChild(option);
    }
    const preferred=explicit?(previous&&(known.has(previous)||previous===historicalScope)?previous:''):known.size===1?[...known.keys()][0]:'';
    orgSelect.value=preferred;state.selectedOrg=preferred||null;
    state.autoOrg=explicit?null:preferred||null;
    state.orgChoiceExplicit=!!explicit;
    renderStatus();
  }

  async function selectedRunContext() {
    const run = await readRow('runs',runSelect.value || state.runId);
    refreshOrganizations(await runCaptures(state.runId),run?.job?.scope || null);
    if (run?.job?.scope && run.id!==state.runId) {
      state.lastNotice='历史断点组织：'+run.job.scope+'。请在组织下拉框核对范围，再恢复；历史记录不证明当前账号身份。';
      renderStatus();
    }
  }

  async function executeJob(job) {
    if(state.jobRunning) return;
    state.jobRunning = true; state.jobController = new AbortController(); state.job = job;
    const metrics=state.metrics={started:Date.now(),read:0,wait:0,finished:null};
    const timed=(kind,fn)=>async(...args)=>{const at=Date.now();try{return await fn(...args);}finally{metrics[kind]+=Date.now()-at;}};
    state.lastNotice = '正在按队列读取；每页保存后再推进断点。'; renderStatus();
    try {
      await Core.runJob(job,{read:timed('read',controlledRead),checkpoint:checkpointJob,asset:timed('read',(asset,opts)=>controlledRead(asset.source_url,opts,asset)),verifyReceipt,
        scope:state.selectedOrg,signal:state.jobController.signal,sleep:timed('wait',sleepReadable)});
      state.job = job;
      state.lastNotice = job.queue.length ? '读取已停在断点；已保存部分可以导出。' : '本轮读取已结束；请查看缺口，账号历史完整性仍未核验。';
    } catch(error) { state.lastNotice='读取停止：'+String(error.message||error); issue(error.code||'job_failed',state.lastNotice); }
    finally { metrics.finished=Date.now();state.jobRunning=false;state.jobController=null;refreshOrganizations([]);renderStatus();await refreshRunOptions().catch(()=>{}); }
  }

  function requestedBudget() {
    const n = Number(maxPagesInput.value);
    if (!Number.isSafeInteger(n) || n < 1 || n > 5000) throw new Error('读取额度必须为 1–5,000 之间的整数。');
    return n;
  }

  async function startReading(currentOnly) {
    if(state.jobRunning||state.preparing||state.exporting||portfolioBusy||receiptBusy||authPage())return;
    let budget;
    try{budget=requestedBudget();}catch(error){state.lastNotice=String(error.message||error);renderStatus();return;}
    state.preparing=true;state.lastNotice='正在准备读取范围…';renderStatus();
    try {
      const captures = await runCaptures(state.runId); refreshOrganizations(captures);
      state.selectedOrg = orgSelect.value || null;
      const selectedProduct = productSelect.value || 'all';
      const scoped = captures.filter(c => !state.selectedOrg || !Core.describeEndpoint(c.url)?.org_id || Core.describeEndpoint(c.url).org_id===state.selectedOrg);
      const products=chosenProducts();
      let missing=[];
      let seeds=Core.seedsFromObserved(currentOnly?[]:scoped,location.href,state.selectedOrg,{currentPage:currentOnly,products,includeArchived:archivedInput.checked});
      if(!currentOnly&&selectedProduct==='custom'){
        const plan=Catalog.updateSeeds(Core,scoped,location.href,products,state.selectedOrg,archivedInput.checked);
        seeds=plan.seeds;missing=plan.missing;
      }
      if(!currentOnly&&!seeds.length)seeds=Core.bootstrapSeeds(location.href,products,state.selectedOrg);
      if(!seeds.length){
        if(currentOnly&&Core.pageProduct(location.href)==='duet'){
          state.lastNotice='Duet 当前线程不能由页面地址唯一识别；请使用收集历史。';
          renderStatus();return;
        }
        throw new Error(currentOnly?'没有已观察到的可读取入口；请核对会话与工作区。':'没有已发现的入口；开启页面采集后刷新或打开对应产品。');
      }
      const job=Core.createJob(seeds,{ id:uid(),scope:state.selectedOrg,maxPages:budget,delayMs:prefs.delayMs,downloadAssets:assetsInput.checked,followDetails:true,products });
      if(missing.length){job.issues.push({code:'selected_product_source_missing',message:'所选产品尚无已识别入口：'+missing.join(', '),severity:'partial'});job.coverage='partial';}
      job.local_run_id=state.runId;state.preparing=false;await executeJob(job);
    }catch(error){state.lastNotice=String(error.message||error);renderStatus();}
    finally{state.preparing=false;renderStatus();}
  }

  async function resumeReading() {
    if(state.jobRunning||state.preparing||state.exporting||portfolioBusy||receiptBusy||authPage())return;
    let allowance;
    try{allowance=requestedBudget();}catch(error){state.lastNotice=String(error.message||error);renderStatus();return;}
    state.preparing=true;state.lastNotice='正在检查续作断点…';renderStatus();
    try {
      const run=await readRow('runs',runSelect.value || state.runId);
      if(!run?.job) throw new Error('所选批次没有读取断点');
      const job=Core.validateJob(run.job);
      state.selectedOrg=orgSelect.value || null;
      if (job.scope && !state.selectedOrg) { await selectedRunContext(); return; }
      if(job.issues.some(i=>i.code==='api_version_required')&&(!learnedCodeVersion||codeVersionConflict))
        throw new Error('尚无已确认的 API 版本；开启观察并刷新当前页面后再继续。');
      if (job.read_count >= 5000 && job.queue.length) throw new Error('此任务已达到 5,000 次累计读取保护上限；请先导出已有数据。不能通过恢复绕过保护。');
      job.options.maxPages = Math.min(5000, job.read_count + allowance);
      job.resumed_from_run=run.id;job.local_run_id=state.runId;state.preparing=false;
      await executeJob(job);
    } catch(error) { state.lastNotice='无法恢复：'+String(error.message||error);renderStatus(); }
    finally{state.preparing=false;renderStatus();}
  }

  async function listRuns() {
    const database = await db();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction('runs', 'readonly');
      const request = transaction.objectStore('runs').getAll();
      transaction.oncomplete = () => resolve(request.result || []);
      transaction.onerror = transaction.onabort = () => reject(transaction.error || new Error('批次列表读取失败'));
    });
  }

  // Metadata, required prior-capture dependencies and bodies share ONE readonly
  // transaction. Only explicitly referenced prior captures are included; no
  // unrelated historical bodies are loaded to list or preflight a batch.
  async function snapshotDatabase(selection) {
    const runIds=Array.isArray(selection)?[...new Set(selection)]:[selection];
    if(!runIds.length||runIds.length>40||runIds.some(id=>typeof id!=='string'||!id))throw Error('选择 1–40 个本地批次');
    const selected=new Set(runIds);
    const database = await db();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(['captures', 'chunks', 'snapshots', 'snapshot_meta', 'issues', 'runs'], 'readonly');
      const result = {}, metadata = {}, first = ['captures', 'snapshot_meta', 'issues', 'runs'];
      for(const name of first)metadata[name]=[];
      let waiting = first.length*runIds.length, rejected;
      function fail(error) { rejected = error; try { transaction.abort(); } catch (_) {} reject(error); }
      function loadBodies() {
        if (rejected) return;
        const sizes = [...metadata.captures.map(c => Math.max(Number(c.bytes || 0), Number(c.stored_chunk_bytes || 0))), ...metadata.snapshot_meta.map(s => Number(s.bytes))];
        const rawBytes = sizes.reduce((sum, n) => sum + n, 0);
        const overhead = encoder.encode(JSON.stringify(metadata.captures)).length + encoder.encode(JSON.stringify(metadata.issues)).length + encoder.encode(JSON.stringify(metadata.runs)).length;
        if (sizes.some(n => !Number.isFinite(n) || n < 0) || rawBytes + overhead > MAX_EXPORT_BYTES) {
          fail(new Error('所选批次及所需历史响应超过 96 MiB 导出保护上限或大小未知；本地数据保留，请先导出较早批次。')); return;
        }
        result.captures=metadata.captures; result.issues=metadata.issues; result.runs=metadata.runs;result.run=metadata.runs[0]||null; result.preflight_bytes=rawBytes+overhead;
        const dependencies=metadata.captures.filter(c=>!selected.has(c.run_id));
        result.dependency_run_ids=[...new Set(dependencies.map(c=>c.run_id))]; result.chunks=[]; result.snapshots=[];
        for (const runId of runIds) for (const bodyStore of ['chunks','snapshots']) {
          const bodies=transaction.objectStore(bodyStore).index('run_id').getAll(runId);
          bodies.onsuccess=()=>{for(const row of bodies.result)result[bodyStore].push(row);};
        }
        for (const capture of dependencies) {
          const bodies=transaction.objectStore('chunks').index('capture_id').getAll(capture.id);
          bodies.onsuccess=()=>{for(const row of bodies.result)result.chunks.push(row);};
        }
      }
      function loadDependencies() {
        if(metadata.runs.length!==runIds.length){fail(Error('所选本地批次已缺失；停止导出'));return;}
        const jobs=metadata.runs.flatMap(run=>run?.jobs||(run?.job?[run.job]:[])),needed=new Set();
        for (const job of jobs) {
          for (const receipt of job.receipts || []) if (receipt.capture_id) needed.add(receipt.capture_id);
          for (const item of job.queue || []) if (item.source_capture_id) needed.add(item.source_capture_id);
          for (const asset of job.assets || []) for (const key of ['source_capture_id','capture_id','body_capture_id','metadata_capture_id']) if (asset[key]) needed.add(asset[key]);
        }
        for (const capture of metadata.captures) needed.delete(capture.id);
        if (!needed.size) { loadBodies(); return; }
        let remaining=needed.size;
        for (const id of needed) {
          const request=transaction.objectStore('captures').get(id);
          request.onsuccess=()=>{
            if (rejected) return;
            if (!request.result) { fail(new Error('历史断点引用的响应已缺失：'+id+'；停止导出，避免生成正文断链的成功记录。')); return; }
            metadata.captures.push(request.result);
            if (!--remaining) loadBodies();
          };
        }
      }
      for (const runId of runIds) for (const name of first) {
        const request = transaction.objectStore(name).index('run_id').getAll(runId);
        request.onsuccess = () => {
          for(const row of request.result)metadata[name].push(row);
          if (--waiting) return;
          loadDependencies();
        };
      }
      transaction.oncomplete = () => {
        if (rejected) return;
        const actual = result.chunks.reduce((sum, c) => sum + c.bytes.byteLength, 0)
          + result.snapshots.reduce((sum, s) => sum + encoder.encode(JSON.stringify(s)).length, 0);
        if (actual > MAX_EXPORT_BYTES) reject(new Error('所选批次实际数据超过 96 MiB；导出已停止，本地数据保留。'));
        else resolve(result);
      };
      transaction.onerror = transaction.onabort = () => reject(rejected || transaction.error || new Error('读取本地归档失败'));
    });
  }

  function beginCapture(info, kind) {
    const clean = safeUrl(info.rawUrl);
    const meta = {
      id: uid(), run_id: state.runId, url: clean.url, url_redacted: clean.redacted,
      method: info.method, status: null, capture_kind: kind, content_type: '',
      started_at: info.startedAt || now(), response_received_at: null, finished_at: null,
      phase: 'awaiting_response', complete: false, bytes: 0, stored_chunk_bytes: 0,
      product: Core.describeEndpoint(info.rawUrl)?.product || 'unknown', page_url: safeUrl(location.href).url,
      provenance: { source: info.explicit ? 'explicit_get_job' : 'observed_page_request', context_product: Core.pageProduct(location.href), history_completeness: 'unverified' },
      body_encoding: 'base64', header_policy: 'No request headers, response cookies, authorization, or request bodies collected'
    };
    state.pending.set(meta.id, meta); state.captureCount++; renderStatus();
    const initialWrite = put('captures', meta).then(() => true, error => { storageFailure(error); return false; });
    return { meta, initialWrite };
  }

  async function finishCapture(record) {
    const meta = record.meta;
    meta.finished_at = now(); meta.phase = 'finished';
    let persisted = false;
    try { await put('captures', meta); persisted = true; } catch (error) { storageFailure(error); }
    state.pending.delete(meta.id); renderStatus(); return persisted;
  }

  async function failCapture(record, code, message) {
    await record.initialWrite;
    record.meta.complete = false; record.meta.error = code;
    issue(code, message, { capture_id: record.meta.id, url: record.meta.url });
    await finishCapture(record);
  }

  async function storeBytes(meta, bytes, sequence) {
    const size = bytes.length;
    if (meta.bytes + size > MAX_CAPTURE_BYTES || state.bytesThisPage + size > MAX_SESSION_BYTES) throw new Error('size_limit：本批次响应达到保护上限；已保存部分保留，覆盖存在缺口');
    // Reserve before the first await: concurrent captures cannot spend it twice.
    state.bytesThisPage += size;
    try {
      const updated = { ...meta, bytes: meta.bytes + size, stored_chunk_bytes: meta.bytes + size };
      await putMany([
        ['chunks', { capture_id: meta.id, run_id: meta.run_id, sequence, bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }],
        ['captures', updated]
      ]);
      meta.bytes += size; meta.stored_chunk_bytes = meta.bytes;
    } catch (error) { state.bytesThisPage -= size; throw error; }
  }

  async function recordFetch(record, response, collect = false) {
    const meta = record.meta, parts = collect ? [] : null; let reader, persisted = false, completedBytes=null;
    try {
      if (!await record.initialWrite) throw new Error('存储不可用，响应未采集');
      meta.status = response.status; meta.response_received_at = now(); meta.phase = 'reading_response';
      meta.content_type = response.headers.get('content-type') || '';
      meta.body_representation = 'fetch browser-decoded response bytes';
      if (response.url) meta.response_url = safeUrl(response.url).url;
      await put('captures', meta);
      if (!response.body) meta.complete = true;
      else {
        reader = response.body.getReader(); let sequence = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) { meta.complete = true; break; }
          for (let offset = 0; offset < chunk.value.length; offset += MAX_RESPONSE_BYTES_PER_SEGMENT) {
            const segment = chunk.value.subarray(offset, offset + MAX_RESPONSE_BYTES_PER_SEGMENT);
            await storeBytes(meta, segment, sequence++);
            if (parts) parts.push(segment.slice());
          }
        }
      }
      if (meta.complete) {completedBytes=parts?concatBytes(parts):(await savedCaptureBytes(meta.id)).bytes;meta.sha256=await hashBytes(completedBytes);}
    } catch (error) {
      meta.error = String(error && error.message || error); meta.complete = false;
      if (reader) { try { reader.cancel().catch(() => {}); } catch (_) {} }
      if (/quota|storage|存储/i.test(meta.error)) storageFailure(error);
      issue('capture_incomplete', '有响应未保存完整；详见导出清单。', { capture_id: meta.id, error: meta.error });
    } finally { persisted = await finishCapture(record); }
    if(persisted)noteWorkspace(meta,completedBytes);
    return { meta, bytes: parts ? completedBytes||concatBytes(parts) : null, persisted };
  }

  const originalFetch = window.fetch;
  function wrappedFetch() {
    const args = arguments, startedAt = now();
    const promise = Reflect.apply(originalFetch, this, args);
    try {
      const info = { ...requestInfo(args[0], args[1]), startedAt };
      if (state.recording && !authPage() && allowedUrl(info.rawUrl)) {
        if(info.method==='GET'&&codeReadRoute(info.rawUrl))info.apiVersion=requestVersion(args[0],args[1]);
        const record = beginCapture(info, 'fetch');
        promise.then(response => {
          observeCodeVersion(info,response.url,response.status);
          if (response.url && !allowedUrl(response.url)) {
            failCapture(record, 'redirect_out_of_scope', '响应重定向至采集范围之外；未读取或保存响应正文。').catch(() => {}); return;
          }
          try { recordFetch(record, response.clone()).catch(() => {}); }
          catch (_) { failCapture(record, 'clone_failed', '响应克隆失败；原页面继续运行。').catch(() => {}); }
        }, () => { failCapture(record, 'network_failure', '页面请求失败；未重试或重放。').catch(() => {}); });
      }
    } catch (_) { /* Do not change the original page's fetch outcome. */ }
    return promise;
  }
  window.fetch = wrappedFetch;

  const xhrMeta = new WeakMap(), xhrBindings = new WeakMap();
  let xhrGeneration = 0;
  const originalOpen = XMLHttpRequest.prototype.open, originalSend = XMLHttpRequest.prototype.send;
  function wrappedOpen(method, url) {
    const prior = xhrBindings.get(this);
    if (prior) {
      prior.cleanup(); prior.closed = true; xhrBindings.delete(this);
      if (!prior.frozen) failCapture(prior.record, 'xhr_reused_before_snapshot', 'XHR 在可冻结响应前被复用；旧请求标为缺口，没有读取新请求的数据。').catch(() => {});
    }
    // open() resets native response state. Retire the old generation BEFORE it.
    const value = Reflect.apply(originalOpen, this, arguments);
    xhrMeta.set(this, { method: String(method || 'GET').toUpperCase(), rawUrl: String(url), generation: ++xhrGeneration });
    return value;
  }
  const originalSetHeader=XMLHttpRequest.prototype.setRequestHeader;
  function wrappedSetHeader(name,value){
    const result=Reflect.apply(originalSetHeader,this,arguments);
    try{
      const prior=xhrMeta.get(this);
      if(prior&&state.recording&&!authPage()&&prior.method==='GET'&&codeReadRoute(prior.rawUrl)&&typeof name==='string'&&name.toLowerCase()==='anthropic-version'){
        prior.apiVersion=prior.apiVersionSeen?null:versionDate(value);
        prior.apiVersionSeen=true;
      }
    }catch(_){}
    return result;
  }
  function freezeXhr(xhr) {
    // Called at readystatechange(DONE), before ordinary load handlers, with a
    // generation guard. Earlier page handlers may still have modified bytes;
    // this is an observed browser response, never a claim about wire bytes.
    const frozen = { status: xhr.status, type: xhr.responseType, url: xhr.responseURL || '', contentType: xhr.getResponseHeader('content-type') || '' };
    if (frozen.url && !allowedUrl(frozen.url)) { frozen.error = 'redirect_out_of_scope'; return frozen; }
    if (frozen.type === 'arraybuffer' && xhr.response) {
      frozen.kind = 'arraybuffer'; frozen.truncated = xhr.response.byteLength > MAX_CAPTURE_BYTES;
      frozen.body = xhr.response.slice(0, MAX_CAPTURE_BYTES);
    } else if (frozen.type === 'blob' && xhr.response) { frozen.kind = 'blob'; frozen.body = xhr.response; }
    else if (frozen.type === '' || frozen.type === 'text') { frozen.kind = 'text'; frozen.body = xhr.responseText || ''; }
    else frozen.error = 'xhr_response_type_unavailable:' + frozen.type;
    return frozen;
  }
  async function recordXhr(record, frozen) {
    const meta = record.meta;let completedBytes=null;
    try {
      if (!await record.initialWrite) throw new Error('存储不可用，响应未采集');
      meta.status = frozen.status; meta.response_received_at = now(); meta.phase = 'reading_response'; meta.content_type = frozen.contentType;
      meta.body_representation = frozen.kind === 'text' ? 'XHR decoded text re-encoded as UTF-8; earlier page handlers may have altered it' : 'XHR observed response bytes; not wire bytes; earlier page handlers may have altered them';
      if (frozen.url) meta.response_url = safeUrl(frozen.url).url;
      await put('captures', meta);
      if (frozen.error) throw new Error(frozen.error);
      let sequence = 0;
      if (frozen.kind === 'text') {
        for (let offset = 0; offset < frozen.body.length;) {
          let end = Math.min(offset + 32768, frozen.body.length);
          const last = frozen.body.charCodeAt(end - 1);
          if (end < frozen.body.length && last >= 0xd800 && last <= 0xdbff) end--;
          await storeBytes(meta, encoder.encode(frozen.body.slice(offset, end)), sequence++); offset = end;
        }
      } else if (frozen.kind === 'blob') {
        for (let offset = 0; offset < frozen.body.size; offset += MAX_RESPONSE_BYTES_PER_SEGMENT) {
          await storeBytes(meta, new Uint8Array(await frozen.body.slice(offset, offset + MAX_RESPONSE_BYTES_PER_SEGMENT).arrayBuffer()), sequence++);
        }
      } else {
        const bytes = new Uint8Array(frozen.body);
        for (let offset = 0; offset < bytes.length; offset += MAX_RESPONSE_BYTES_PER_SEGMENT) await storeBytes(meta, bytes.subarray(offset, offset + MAX_RESPONSE_BYTES_PER_SEGMENT), sequence++);
      }
      if (frozen.truncated) throw new Error('size_limit：XHR 响应超过单响应上限，仅保存了明确标记的部分');
      meta.complete = frozen.status > 0;
      if (!meta.complete) throw new Error('xhr_ended_without_response');
      completedBytes=(await savedCaptureBytes(meta.id)).bytes;meta.sha256=await hashBytes(completedBytes);
    } catch (error) {
      meta.error = String(error && error.message || error); meta.complete = false;
      if (/quota|storage|存储/i.test(meta.error)) storageFailure(error);
      if (meta.error.startsWith('xhr_response_type_unavailable')) meta.body_representation = 'unavailable; JSON reserialization is intentionally avoided';
      issue(meta.error === 'redirect_out_of_scope' ? 'redirect_out_of_scope' : 'capture_incomplete', 'XHR 响应未完整保存；未重放请求。', { capture_id: meta.id, error: meta.error });
    } finally { if(await finishCapture(record))noteWorkspace(meta,completedBytes); }
  }
  function wrappedSend() {
    let binding;
    try {
      const prior = xhrMeta.get(this);
      // A repeated native send on the same active generation is not a new
      // observed request. Let the native method keep its own error behavior.
      if (state.recording && !authPage() && prior && allowedUrl(prior.rawUrl) && !xhrBindings.has(this)) {
        const xhr = this, record = beginCapture({ ...prior, startedAt: now() }, 'xhr');
        binding = { generation: prior.generation, record, frozen: false, closed: false, cleanup: () => {} };
        const current = () => !binding.closed && xhrBindings.get(xhr) === binding && xhrMeta.get(xhr)?.generation === binding.generation;
        const captureOnce = () => {
          if (!current() || binding.frozen) return;
          let frozen;
          try { frozen = freezeXhr(xhr); }
          catch (_) {
            binding.closed = true; binding.cleanup(); xhrBindings.delete(xhr);
            failCapture(record, 'xhr_snapshot_failed', 'XHR 响应观察失败；未重放请求。').catch(() => {}); return;
          }
          observeCodeVersion(prior,frozen.url,frozen.status);
          binding.frozen = true; binding.cleanup(); xhrBindings.delete(xhr);
          recordXhr(record, frozen).catch(() => {});
        };
        const onReady = () => { if (current() && xhr.readyState === 4) captureOnce(); };
        // An old generation's loadend can arrive after onload has opened a new
        // request. Ignore it unless the CURRENT generation is actually DONE.
        const onEnd = () => { if (current() && xhr.readyState === 4) captureOnce(); };
        binding.cleanup = () => { xhr.removeEventListener('readystatechange', onReady, true); xhr.removeEventListener('loadend', onEnd, true); };
        xhrBindings.set(xhr, binding);
        xhr.addEventListener('readystatechange', onReady, { capture: true });
        xhr.addEventListener('loadend', onEnd, { capture: true });
      }
    } catch (_) { /* Keep page XHR behavior unchanged. */ }
    try { return Reflect.apply(originalSend, this, arguments); }
    catch (error) {
      if (binding) {
        binding.closed = true; binding.cleanup();
        if (xhrBindings.get(this) === binding) xhrBindings.delete(this);
        failCapture(binding.record, 'xhr_send_failed', '页面 XHR 调用失败；未重试。').catch(() => {});
      }
      throw error;
    }
  }
  XMLHttpRequest.prototype.open = wrappedOpen; XMLHttpRequest.prototype.send = wrappedSend;
  if(typeof originalSetHeader==='function')XMLHttpRequest.prototype.setRequestHeader=wrappedSetHeader;

  function elementText(element) { return (element.innerText || element.textContent || '').replace(/\r\n/g, '\n'); }
  function snapshotDom() {
    const feeds = [...document.querySelectorAll('[role="feed"]')].map(feed => {
      const articles = [...feed.querySelectorAll('[role="article"]')].map(article => ({
        role: article.getAttribute('aria-label'), id: article.getAttribute('data-row-id'),
        position: article.getAttribute('aria-posinset'), declared_set_size: article.getAttribute('aria-setsize'), text: elementText(article),
        links: [...article.querySelectorAll('a[href]')].map(a => ({ text: elementText(a), url: safeUrl(a.href).url })),
        files: [...article.querySelectorAll('img,video,audio')].map(e => ({
          kind: e.tagName.toLowerCase(), label: e.getAttribute('alt') || e.getAttribute('aria-label') || '',
          url: e.currentSrc || e.src ? safeUrl(e.currentSrc || e.src).url : null, disposition: 'reference_only', original_verified: false
        }))
      }));
      return { name: feed.getAttribute('aria-label'), declared_set_size: [...new Set(articles.map(a => a.declared_set_size).filter(Boolean))], articles };
    });
    const taskRegions = [...document.querySelectorAll('[role="region"]')].filter(e => /^(Tasks|Sessions)$/.test(e.getAttribute('aria-label') || ''));
    const tasks = taskRegions.map(e => ({ name: e.getAttribute('aria-label'), text: elementText(e), links: [...e.querySelectorAll('a[href]')].map(a => ({ text: elementText(a), url: safeUrl(a.href).url })) }));
    const main = [...document.querySelectorAll('main')].map(e => ({ text:elementText(e), links:[...e.querySelectorAll('a[href]')].map(a => ({text:elementText(a),url:safeUrl(a.href).url})) }));
    return { id: uid(), run_id: state.runId, at: now(), url: safeUrl(location.href).url, kind: 'dom', product:Core.pageProduct(location.href), data: { feeds, tasks, main }, coverage: 'rendered DOM only; list positions are not message counts' };
  }

  function saveDom(force) {
    const work = domQueue.then(async () => {
      if (authPage()) { state.recording=false;setObservation(false);workspaceEvidence.clear();state.selectedOrg=null;state.autoOrg=null;state.orgChoiceExplicit=false;if(orgSelect){orgSelect.value='';refreshOrganizations([]);}return {saved:false,reason:'auth_page'}; }
      if (state.storageFailed) return { saved: false, reason: 'storage' };
      if (!state.recording && !force) return { saved: false, reason: 'paused' };
      if (state.domLimited) { state.lastNotice = '页面观察已达到本批次 8 MiB 上限；旧数据保留，覆盖有缺口。'; renderStatus(); return { saved: false, reason: 'limit' }; }
      let reserved = 0;
      try {
        const snapshot = snapshotDom(), signature = JSON.stringify(snapshot.data);
        if (!force && signature === lastDomSignature) return { saved: false, reason: 'unchanged' };
        const bytes = encoder.encode(JSON.stringify(snapshot)).length;
        if (state.domBytes + bytes > MAX_DOM_BYTES) {
          state.domLimited = true; issue('dom_size_limit', '页面观察达到本批次 8 MiB 上限；没有截断正文，旧数据保留，覆盖有缺口。');
          return { saved: false, reason: 'limit' };
        }
        state.domBytes += bytes; reserved = bytes;
        await putMany([['snapshots', snapshot], ['snapshot_meta', { id: snapshot.id, run_id: snapshot.run_id, at: snapshot.at, bytes }]]);
        reserved = 0; lastDomSignature = signature; return { saved: true };
      } catch (error) {
        state.domBytes -= reserved; storageFailure(error);
        issue('dom_snapshot_failed', '页面观察保存失败，未记录为成功。'); return { saved: false, reason: 'error' };
      }
    });
    domQueue = work.catch(() => {}); return work;
  }

  function clickDownload(blob, filename) {
    const objectUrl = URL.createObjectURL(blob), link = document.createElement('a');
    link.href = objectUrl; link.download = filename; link.style.display = 'none'; document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
  }

  async function refreshRunOptions() {
    const generation=++catalogGeneration;
    let runs,rows;
    try{const result=await readLocalCatalogue();runs=result.runs;rows=result.rows;}
    catch(error){runs=await listRuns();rows=[];state.lastNotice=String(error.message||error)+'；手动单批次仍可用。';}
    if(!runSelect||generation!==catalogGeneration)return;
    const selected=runSelect.value||state.runId;
    catalogRunRows=runs;catalogRows=rows;dashCatalogueTime=now();
    runSelect.replaceChildren();
    for(const run of runs.sort((a,b)=>String(b.started_at||'').localeCompare(String(a.started_at||'')))){
      const option=document.createElement('option');option.value=run.id;
      const date=run.started_at?new Date(run.started_at).toLocaleString():'时间未归属';
      localText(option,(run.id===state.runId?'当前 · ':'历史 · ')+date+' · '+run.id.slice(0,8));
      runSelect.appendChild(option);
    }
    runSelect.value=runs.some(run=>run.id===selected)?selected:state.runId;
    for(const id of [...combinedRuns])if(!runs.some(r=>r.id===id))combinedRuns.delete(id);
    refreshBatchList(rows);renderStatus();
  }

  function refreshBatchList(rows) {
    if(!batchList)return;
    const filtered=filteredCatalogue(),shown=filtered.slice(0,catalogLimit);
    batchList.replaceChildren();
    for(const run of shown){
      const label=document.createElement('label');label.className='batch-option';
      const input=document.createElement('input');input.type='checkbox';input.checked=combinedRuns.has(run.id);
      localAria(input,'选择批次 '+run.id);
      const body=document.createElement('div');body.className='batch-text';
      const title=document.createElement('span'),meta=document.createElement('small');
      const date=run.started_at?new Date(run.started_at).toLocaleString():'时间未归属';
      const products=run.products.map(p=>PRODUCT_LABELS[p]||p).join(' / ');
      localText(title,(run.id===state.runId?'当前 · ':'历史 · ')+products+' · '+date+' · '+run.id.slice(0,8));
      const statuses={empty:'无响应',incomplete:'有未完整响应',new_or_changed:'有待备份字节',previously_verified_bytes:'响应字节曾校验'};
      const scopeLabels={mixed:'多工作区',unbound:'未绑定',partially_bound:'部分绑定',scoped:'有工作区证据'};
      localText(meta,run.responses+' 个响应 · '+(run.bytes/1048576).toFixed(1)+' MiB · '+(statuses[run.response_state]||run.response_state)+' · '+scopeLabels[run.scope_state]+(run.pending?' · 待续作 '+run.pending:''));
      meta.setAttribute('title',run.sessions.length+' identified session IDs; '+run.equal_scoped+' scoped equivalent responses; not a complete catalogue');
      body.append(title,meta);
      input.addEventListener('change',()=>{
        if(input.checked&&combinedRuns.size>=40){input.checked=false;state.lastNotice='最多合并 40 个批次；请分组保存。';}
        else if(input.checked)combinedRuns.add(run.id);else combinedRuns.delete(run.id);
        renderStatus();
      });
      label.append(input,body);batchList.appendChild(label);
    }
    if(batchMore){batchMore.hidden=filtered.length<=catalogLimit;putText(batchMore,'显示更多（'+shown.length+'/'+filtered.length+'）');}
    if(cacheInfo){
      const bytes=rows.reduce((n,r)=>n+r.bytes,0),protectedCount=rows.filter(r=>r.pending||r.dependencies.length||r.incomplete).length;
      putText(cacheInfo,'本地索引：'+rows.length+' 批次 · '+(bytes/1048576).toFixed(1)+' MiB 响应/页面元数据 · '+protectedCount+' 个有断点或依赖/缺口。估算不含浏览器索引开销。');
    }
  }

  async function exportArchive() {
    if(state.exporting||state.preparing||receiptBusy||portfolioBusy||authPage())return;
    const packStarted=Date.now();
    const format = formatSelect?.value || 'zip';
    const runIds=selectedRuns(),exportPrefs={...prefs};
    const runId=runIds[0],multi=runIds.length>1, selected=new Set(runIds);
    state.exporting=true;packPhase='正在读取本地归档快照…';state.lastNotice=packPhase;renderStatus();
    try {
      if (selected.has(state.runId) && state.recording) await saveDom(false);
      const snapshotAt = now(), saved = await snapshotDatabase(runIds), byCapture = new Map();
      for (const chunk of saved.chunks) {
        if (!byCapture.has(chunk.capture_id)) byCapture.set(chunk.capture_id, []);
        byCapture.get(chunk.capture_id).push(chunk);
      }
      const captures=[], bodyMap=new Map(), integrityIssues=[];packPhase='正在校验响应字节…';state.lastNotice=packPhase;renderStatus();
      for (const meta of [...saved.captures].sort((a,b)=>String(a.started_at||'').localeCompare(String(b.started_at||''))||String(a.id).localeCompare(String(b.id)))) {
        const chunks = (byCapture.get(meta.id) || []).sort((a,b)=>a.sequence-b.sequence);
        const bytes = concatBytes(chunks.map(c=>c.bytes)), digest=await hashBytes(bytes);
        const mismatch = bytes.length !== meta.bytes || chunks.some((c,i)=>c.sequence!==i) || (!!meta.sha256 && meta.sha256!==digest);
        const integrity = mismatch ? 'mismatch' : meta.sha256 ? 'verified_capture_digest' : 'computed_at_export_only';
        if(mismatch || (meta.complete && !meta.sha256)) integrityIssues.push({
          code:mismatch?'capture_integrity_mismatch':'capture_digest_missing',capture_id:meta.id,
          message:mismatch?'保存的字节与原采集校验不一致；保留证据，不标为完整。':'旧采集没有采集时的 SHA；本次仅计算导出校验值。'
        });
        captures.push({...meta,complete:meta.complete&&!mismatch,bytes:bytes.length,body_base64:base64(bytes),
          export_sha256:digest,integrity,...(mismatch?{error:'snapshot_chunk_or_digest_mismatch'}:{})});
        bodyMap.set(meta.id,bytes);
        if(captures.length%16===0){packPhase='正在校验响应 '+captures.length+'/'+saved.captures.length;state.lastNotice=packPhase;renderStatus();await new Promise(r=>setTimeout(r,0));}
      }
      const issues = [...new Map([...saved.issues, ...state.issues.filter(i => selected.has(i.run_id))].map(i => [i.id || JSON.stringify(i), i])).values()];
      issues.push(...integrityIssues);
      const pending = captures.filter(c => !c.finished_at).map(c => ({ id: c.id, url: c.url, method: c.method, started_at: c.started_at, phase: c.phase || 'unknown' }));
      for (const meta of state.pending.values()) if (selected.has(meta.run_id) && !pending.some(p => p.id === meta.id)) pending.push({ id: meta.id, url: meta.url, method: meta.method, started_at: meta.started_at, phase: meta.phase });
      if (selected.has(state.runId) && state.storageFailed) issues.push({ code: 'storage_failure', message: '存储发生错误，不能保证本地采集完整。' });
      if (selected.has(state.runId) && (window.fetch !== wrappedFetch || XMLHttpRequest.prototype.open !== wrappedOpen || XMLHttpRequest.prototype.send !== wrappedSend)) issues.push({ code: 'hook_replaced', message: '网页或其他脚本替换了拦截点；覆盖存在缺口。' });
      if (!captures.length) issues.push({ code: 'no_api_responses', message: '没有捕获到受支持接口响应；不能以 DOM 快照替代。' });
      const partial = captures.filter(c => !c.complete).length;
      if (partial || pending.length) issues.push({ code: 'unfinished_responses', count: Math.max(partial, pending.length), message: '部分请求尚未收到响应，或流/响应在此快照中未完成。' });
      const jobs = saved.runs.flatMap(run=>(run?.jobs||(run?.job?[run.job]:[])).map(job=>({...job,exported_run_id:run.id})));
      const captureIndex=new Map(captures.map(c=>[c.id,c]));
      const assets = jobs.flatMap(job => (job.assets || []).map(asset => {
        const row={...asset,job_id:job.id}, c=captureIndex.get(asset.body_capture_id);
        if(row.disposition==='downloaded'&&(!c||!c.complete||c.integrity!=='verified_capture_digest'||c.capture_kind!=='asset'||row.capture_id!==c.id||row.sha256!==c.export_sha256||row.byte_length!==c.bytes)){
          row.disposition='integrity_failed';row.original_verified=false;
          issues.push({code:'asset_export_integrity_failed',asset_id:row.id,message:'资产字节或采集时校验不匹配，不能作为已下载文件。'});
        }
        return row;
      }));
      for (const job of jobs) if (job.queue?.length || job.issues?.length) issues.push({code:'job_has_gaps',job_id:job.id,pending:job.queue?.length||0,issue_count:job.issues?.length||0,message:'读取队列仍有待处理项或已记录缺口。'});
      const bundle = {
        format: FORMAT, version: 1, producer: 'claude-export-suite.user.js', producer_version: VERSION,
        exported_at: snapshotAt, selected_run_id: multi?null:runId, selected_run_ids:runIds, export_scope: multi?'explicit_selected_local_runs':saved.dependency_run_ids.length ? 'single_local_run_with_required_capture_dependencies' : 'single_local_run', included_dependency_run_ids:saved.dependency_run_ids, pending_requests: pending,
        recording_started_at: saved.runs.map(r=>r.started_at).filter(Boolean).sort()[0] || captures.map(c => c.started_at).filter(Boolean).sort()[0] || null,
        capture_policy: 'passive observation plus user-started allowlisted GET queue; no cookies, authorization headers, request bodies, task execution or modifications',
        body_policy: 'Private raw response content; not automatically redacted; fetch bodies are browser-decoded bytes',
        captures, dom_snapshots: saved.snapshots, issues, jobs, assets,
        provenance: { tool:'Claude Export Suite', source:'private local browser capture', real_account_completeness:'unverified', selected_run_id:multi?null:runId, selected_run_ids:runIds, included_dependency_run_ids:saved.dependency_run_ids, no_external_upload:true },
        limits: { max_capture_bytes: MAX_CAPTURE_BYTES, max_response_bytes_per_run: MAX_SESSION_BYTES, max_dom_bytes_per_run: MAX_DOM_BYTES, max_export_bytes: MAX_EXPORT_BYTES },
        coverage: { overall: partial || issues.length ? 'partial' : 'unverified', historical_enumeration: 'unverified', assets: 'per_asset_disposition_only', tool_events: 'unverified', schedules: 'unverified', reason: 'Explicit selected local runs plus required prior response dependencies. Runs do not prove common account identity or server-side completeness.' }
      };
      const coverage = { ...bundle.coverage, selected_run_id:multi?null:runId, selected_run_ids:runIds, captured_responses: captures.filter(c => c.response_received_at).length, observed_requests: captures.length, pending_requests: pending.length, incomplete_responses: partial, dom_snapshots: saved.snapshots.length, exported_at: snapshotAt };
      const filename='claude-capture-'+snapshotAt.replace(/[:.]/g,'-')+'-'+(multi?'multi-'+runIds.length:runId.slice(0,8));
      let viewOmissions=0;
      if(format==='json')clickDownload(new Blob([JSON.stringify(bundle)],{type:'application/json'}),filename+'.json');
      else {
        packPhase='正在生成阅读视图与附件索引…';state.lastNotice=packPhase;renderStatus();
        const view=Views.buildViews(bundle,bodyMap,{markdown:format==='md'||(format==='zip'&&exportPrefs.markdown),jsonl:format==='jsonl'||(format==='zip'&&exportPrefs.jsonl),directAssets:format==='zip'&&exportPrefs.directAssets,maxAssetBytes:format==='zip'&&exportPrefs.directAssets?Views.MAX_ASSET_VIEW_BYTES:0});
        const guidance='Claude Export Suite / private archive\n\nStart with readable/transcript.md (human) or records.jsonl (AI) when selected. Read view-coverage.json for requested formats and omissions. capture.json holds original observed response bytes in Base64 and is authoritative. assets/ contains only validated local asset bytes; asset-index.json maps names and dispositions. Files can contain private or hostile content; do not execute or upload them automatically. No account-wide completeness claim.\n\nFor deeper typed projections or multiple batches: python archive.py batch1.zip batch2.zip --output archive.zip\n';
        if(format==='md')clickDownload(new Blob([view.markdown],{type:'text/markdown;charset=utf-8'}),filename+'.md');
        else if(format==='jsonl')clickDownload(new Blob([view.jsonl],{type:'application/x-ndjson;charset=utf-8'}),filename+'.jsonl');
        else {
          const entries=[
            {name:'capture.json',data:JSON.stringify(bundle)},
            {name:'coverage.json',data:JSON.stringify(coverage,null,2)},
            {name:'README.txt',data:guidance},
            ...(exportPrefs.markdown?[{name:'readable/transcript.md',data:view.markdown}]:[]),
            ...(exportPrefs.jsonl?[{name:'records.jsonl',data:view.jsonl}]:[]),
            {name:'view-coverage.json',data:JSON.stringify(view.coverage,null,2)},
            {name:'asset-index.json',data:JSON.stringify(view.assets,null,2)},...view.entries
          ];
          packPhase='正在校验 ZIP 成员并封包…';state.lastNotice=packPhase;renderStatus();
          const sums=[];
          for(const e of entries){if(!(e.data instanceof Uint8Array))e.data=encoder.encode(e.data);sums.push(await hashBytes(e.data)+'  '+e.name);}
          entries.push({name:'SHA256SUMS',data:encoder.encode(sums.join('\n')+'\n')});
          clickDownload(makeZip(entries),filename+'.zip');
        }
        viewOmissions=view.coverage.omitted_records;
      }
      state.lastNotice = '已发起 '+format.toUpperCase()+' 下载：'+captures.length+' 个请求，'+partial+' 个未完整保存。打包 '+((Date.now()-packStarted)/1000).toFixed(1)+' 秒；文件落盘需自行确认。'+(viewOmissions?'阅读视图遗漏 '+viewOmissions+' 项；查看原始响应。':'')+(format==='md'||format==='jsonl'?'阅读视图非原始备份；建议同时保存 ZIP。':'历史完整性尚未核验。');
    } catch (error) { state.lastNotice = '导出失败：' + String(error && error.message || error); }
    finally { state.exporting=false;packPhase='';renderStatus(); }
  }

  const PRODUCT_LABELS = { legacy_chat:'Chat',cloud_sessions:'Cloud sessions / Code',duet:'Duet',projects:'Projects',artifacts:'Artifacts / Design',scheduled:'Scheduled',unknown:'未分类' };
  const STATUS_LABELS = {
    ready:'准备就绪',running:'正在收集',paused:'已暂停 · 可续作',budget_paused:'达到本轮读取额度',
    rate_limited:'服务限流 · 等待后续作',auth_required:'访问失效 · 停止读取',
    blocked:'读取受阻',storage_failed:'本地保存异常',finished_observed:'已发现的读取队列结束',
    finished_with_gaps:'读取结束 · 有缺口'
  };

  function putText(node, value) {
    const translated=ui(value);
    if (node && node.textContent !== translated) node.textContent = translated;
  }

  function renderStatus() {
    if (!statusBox) return;
    putText(titleBox, 'Claude Export' + (state.recording && !state.storageFailed ? '' : ' · 已暂停'));
    titleBox.setAttribute('aria-label',ui('Claude Export · ' + (state.recording && !state.storageFailed ? '页面观察中' : '观察暂停')));
    titleBox.setAttribute('title',ui('Claude Export · '+(state.jobRunning?'读取中':state.recording?'页面观察中':'观察暂停')));
    titleBox.setAttribute('data-active',String(state.recording&&!state.storageFailed));
    titleBox.setAttribute('data-working',String(state.jobRunning));
    putText(statusBox, state.lastNotice);
    putText(countBox, state.captureCount + ' 个请求 · ' + (state.bytesThisPage/1048576).toFixed(1) + ' MiB · ' + state.pending.size + ' 个未结束');
    if(discoveryHint){
      const current=Core.pageProduct(location.href);
      putText(discoveryHint,state.captureCount===0
        ? (current==='duet'||current==='cloud_sessions'?'尚未观察到响应。可直接收集当前产品的已核对目录；或开启采集后刷新。':'尚未观察到响应。开启采集并刷新，或尝试读取当前会话。')
        :'已保存页面请求不等于全部历史；导出时检查覆盖报告。');
    }
    putText(captureSwitch, state.recording ? '暂停页面采集' : '开始页面采集');
    captureSwitch.setAttribute('aria-label',ui(state.recording?'暂停页面采集':'开始页面采集'));
    const busy=state.jobRunning||state.preparing||state.exporting||receiptBusy||portfolioBusy;
    captureSwitch.disabled=state.storageFailed;
    exportButton.disabled=state.exporting||state.preparing||receiptBusy||portfolioBusy;
    if(identifyButton)identifyButton.disabled=busy||state.storageFailed;
    if(workspaceInfo)putText(workspaceInfo,workspaceEvidence.size?'当前页面已观察 '+workspaceEvidence.size+' 个工作区证据；历史批次不证明登录身份。':'尚未观察工作区，可单独识别；不需要先收集历史。');
    if(customProducts)customProducts.hidden=productSelect.value!=='custom';
    if(receiptInfo){const rs=loadReceipts();putText(receiptInfo,'已验证旧 ZIP 索引：'+rs.length+' 份 · '+rs.reduce((n,r)=>n+r.responses.length,0)+' 条响应凭证（可能重复；不保证文件仍存在）。');}
    for(const node of [batchProduct,batchState,batchSearch,batchMore,unboundInput,receiptFile,clearReceiptsButton,suggestButton,selectFilteredButton])if(node)node.disabled=busy;
    for(const node of productChecks.values())node.disabled=busy;
    if(state.metrics&&timingInfo){
      const m=state.metrics,elapsed=((m.finished||Date.now())-m.started)/1000;
      putText(timingInfo,'耗时 '+elapsed.toFixed(1)+' s · 读取/保存 '+(m.read/1000).toFixed(1)+' s · 等待 '+(m.wait/1000).toFixed(1)+' s');
    }
    if(formatSelect)formatSelect.disabled=state.exporting||portfolioBusy;
    if (runSelect) {
      runSelect.disabled=busy;
      const history = runSelect.value && runSelect.value !== state.runId;
      const label = combinedRuns.size?'下载：已选择 '+combinedRuns.size+' 个本地批次':history ? '下载：所选历史批次 · ' + runSelect.value.slice(0,8) : '下载：当前批次';
      putText(selectedRunHint, label);
      putText(batchCount,combinedRuns.size?'已选择 '+combinedRuns.size+' 个批次':'未选择合并批次');
      if(batchList)for(const label of batchList.children)if(label.children[0])label.children[0].disabled=busy;
    }
    if (readButton) {
      readButton.disabled=currentButton.disabled=busy||state.storageFailed;
      pauseButton.disabled = !state.jobRunning;
      pauseButton.hidden = !state.jobRunning;
      resumeButton.disabled=busy||state.storageFailed||combinedRuns.size>0;
      orgSelect.disabled=productSelect.disabled=maxPagesInput.disabled=assetsInput.disabled=archivedInput.disabled=busy;
      for(const b of budgetButtons)b.disabled=busy;
      const job = state.job;
      if (job) {
        const label = STATUS_LABELS[job.status] || job.status;
        putText(jobStatus, label + '\n已读 ' + job.read_count + ' 次 · 待处理 ' + job.queue.length + ' · 记录 ' + job.issues.length + ' 项\n历史完整性：' + (job.coverage === 'partial' ? '有缺口' : '未核验'));
        jobStatus.setAttribute('data-state', job.status);
        if (job.queue.length && !state.jobRunning) historicalDetails.open = true;
      } else {
        putText(jobStatus, '准备就绪 · 历史覆盖未核验');
        jobStatus.setAttribute('data-state','ready');
      }
    }
    renderDashboard(busy);
  }

  function mount() {
    if (!document.body || panel) return;
    if (/^\/(?:login|auth|oauth|logout)(?:\/|$)/.test(location.pathname)) return;
    panel = document.createElement('div'); panel.id = 'claude-export-suite';
    panel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483000';
    const root = panel.attachShadow({mode:'open'}), style = document.createElement('style');
    style.textContent = ":host {\n  color-scheme: light dark;\n  --bg: #fcfbf8; --surface: #f4f2ed; --hover: #ebe8e1;\n  --ink: #282723; --muted: #69665f; --border: #dfdcd4;\n  --accent: #ad5035; --accent-hover: #97442d; --accent-ink: #fff;\n  --ring: #a54b32; --positive: #47735a;\n  color: var(--ink);\n  font: 13px/1.5 system-ui, -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif;\n}\n@media (prefers-color-scheme: dark) {\n  :host {\n    --bg: #272623; --surface: #302f2b; --hover: #3c3934;\n    --ink: #f1eee7; --muted: #b9b3a9; --border: #48443e;\n    --accent: #d28a6d; --accent-hover: #e3a084; --accent-ink: #29211c;\n    --ring: #e5a48a; --positive: #a5c6aa;\n  }\n}\n* { box-sizing: border-box; }\n[hidden] { display: none !important; }\np { margin: 0; overflow-wrap: anywhere; }\nbutton, select, input { font: inherit; color: inherit; }\nbutton, select, input, summary { -webkit-tap-highlight-color: transparent; }\nbutton, select, summary { cursor: pointer; }\nbutton, select, input { transition: background .16s, border-color .16s, box-shadow .16s, transform .13s, opacity .16s; }\nbutton:focus-visible, select:focus-visible, input:focus-visible, summary:focus-visible { outline: 2px solid var(--ring); outline-offset: 3px; }\nbutton:disabled, input:disabled, select:disabled { opacity: .5; cursor: not-allowed; }\nbutton:not(:disabled):active { transform: translateY(1px) scale(.98); }\ndetails.shell {\n  border: 1px solid var(--border); border-radius: 18px; background: var(--bg);\n  box-shadow: 0 12px 40px #0003, 0 2px 8px #0001; width: max-content;\n  max-width: calc(100vw - 32px); overflow: clip;\n}\ndetails.shell[open] { width: 414px; }\nsummary { list-style: none; user-select: none; }\nsummary::-webkit-details-marker { display: none; }\n.shell > summary {\n  display: flex; align-items: center; gap: 10px; min-height: 48px; padding: 12px 16px;\n  font-weight: 650; letter-spacing: -.025em;\n  transition: background .16s; white-space: nowrap;\n}\n.shell > summary:hover { background: var(--surface); }\n.shell > summary::before {\n  content: \"\"; display: block; width: 19px; height: 19px; flex: 0 0 19px;\n  background: var(--accent); mask: url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 3v12m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3'/%3E%3C/svg%3E\") center/contain no-repeat;\n}\n.shell > summary::after, .disclosure > summary::after {\n  content: \"\"; width: 7px; height: 7px; border-right: 1.5px solid var(--muted); border-bottom: 1.5px solid var(--muted);\n  transform: rotate(45deg); margin-left: auto; transition: transform .2s;\n}\n.shell[open] > summary::after, .disclosure[open] > summary::after { transform: rotate(225deg); }\n.shell[open] > summary { font-size: 16px; min-height: 54px; border-bottom: 1px solid var(--border); }\n.shell[open] > .body { animation: enter .18s ease-out; }\n.body { display: flex; flex-direction: column; max-height: min(76vh, 620px); max-height: min(76dvh, 620px); }\n.body > section { padding: 18px 18px 12px; overflow-y: auto; min-height: 0; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--border) transparent; }\n.eyebrow { color: var(--muted); font-size: 10px; letter-spacing: .085em; text-transform: uppercase; }\n.intro { font-family: Georgia, \"Times New Roman\", serif; font-size: 23px; line-height: 1.25; letter-spacing: -.035em; margin: 5px 0 7px; }\n.description { font-size: 12px; color: var(--muted); line-height: 1.6; }\n.stats { font-size: 11px; color: var(--muted); margin-top: 8px; font-variant-numeric: tabular-nums; }\n.fields { margin: 17px 0 13px; display: grid; gap: 9px; }\n.field-row { display: grid; grid-template-columns: 76px minmax(0, 1fr); gap: 10px; align-items: center; }\n.field { display: block; font-size: 12px; font-weight: 550; }\nselect, input[type=number] {\n  width: 100%; min-height: 36px; border: 1px solid var(--border); border-radius: 9px;\n  background: var(--bg); padding: 7px 32px 7px 10px; min-width: 0;\n}\nselect { appearance: none; background-image: url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 16 16'%3E%3Cpath d='m4 6 4 4 4-4' fill='none' stroke='%23938b80' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E\"); background-repeat: no-repeat; background-position: right 9px center; text-overflow: ellipsis; }\nselect:not(:disabled):hover, input[type=number]:not(:disabled):hover { border-color: var(--muted); background-color: var(--surface); }\n@supports (appearance: base-select) and selector(::picker(select)) {\n  select, ::picker(select) { appearance: base-select; }\n  select { background-image: none; padding: 7px 10px; align-items: center; }\n  select::picker-icon { color: var(--muted); transition: rotate .18s; }\n  select:open::picker-icon { rotate: 180deg; }\n  ::picker(select) {\n    background: var(--bg); color: var(--ink); border: 1px solid var(--border);\n    border-radius: 12px; padding: 5px; box-shadow: 0 8px 24px #0003; margin-block: 5px;\n    opacity: 0; transform: translateY(-4px);\n    transition: opacity .16s, transform .16s, display .16s allow-discrete, overlay .16s allow-discrete;\n  }\n  select:open::picker(select) { opacity: 1; transform: translateY(0); }\n  @starting-style { select:open::picker(select) { opacity: 0; transform: translateY(-4px); } }\n  option { padding: 9px 10px; border-radius: 7px; gap: 7px; }\n  option:hover, option:focus { background: var(--hover); }\n  option:checked { background: var(--surface); font-weight: 600; }\n  option::checkmark { color: var(--accent); order: 1; margin-left: auto; }\n}\n.job-card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 12px; margin: 14px 0 9px; }\n.job { font-size: 12px; line-height: 1.6; white-space: pre-line; font-variant-numeric: tabular-nums; }\n.job[data-state=running] { color: var(--ink); }\n.job[data-state=running]::before { content: \"\"; display: block; height: 3px; border-radius: 2px; margin-bottom: 9px; background: linear-gradient(90deg, transparent 0%, var(--accent) 46%, transparent 90%) 0/50% 100% no-repeat; animation: activity 1.5s ease-in-out infinite; }\n.notice { font-size: 11px; line-height: 1.55; color: var(--muted); margin: 7px 0 0; }\n.disclosure { border-bottom: 1px solid var(--border); }\n.disclosure > summary { display: flex; gap: 12px; align-items: center; padding: 12px 2px; font-weight: 550; font-size: 12px; }\n.disclosure > summary:hover { color: var(--accent); }\n.disclosure[open] > .drawer { animation: enter .18s ease-out; }\n.drawer { display: grid; gap: 12px; padding: 2px 0 14px; }\n.drawer .fields { margin: 0; }\n.budget { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); gap: 3px; padding: 3px; border: 1px solid var(--border); border-radius: 11px; background: var(--surface); }\n.budget button { background: transparent; border: 1px solid transparent; min-height: 31px; padding: 4px 3px; border-radius: 7px; font-size: 11px; white-space: nowrap; }\n.budget button[aria-pressed=true] { background: var(--bg); border-color: var(--border); box-shadow: 0 1px 4px #0001; color: var(--ink); font-weight: 650; }\n.budget button:not(:disabled):hover { background: var(--hover); }\n.budget-note { color: var(--muted); font-size: 11px; line-height: 1.6; }\n.check { display: flex; gap: 10px; align-items: center; justify-content: space-between; cursor: pointer; min-height: 34px; }\n.check span { font-size: 12px; }\ninput[type=checkbox] {\n  appearance: none; position: relative; width: 34px; height: 20px; border: 1px solid var(--border);\n  border-radius: 100px; background: var(--hover); flex: 0 0 34px; margin: 0; cursor: pointer;\n}\ninput[type=checkbox]::before {\n  content: \"\"; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px;\n  background: var(--bg); border-radius: 50%; box-shadow: 0 1px 3px #0003; transition: transform .18s cubic-bezier(.2,.8,.2,1);\n}\ninput[type=checkbox]:checked { background: var(--accent); border-color: var(--accent); }\ninput[type=checkbox]:checked::before { transform: translateX(14px); background: var(--accent-ink); }\n.check:has(input:disabled) { cursor: default; opacity: .7; }\n.actions { display: flex; gap: 7px; flex-wrap: wrap; }\n.actions button { flex: 1 1 auto; min-height: 36px; background: var(--bg); border: 1px solid var(--border); border-radius: 9px; padding: 7px 10px; font-weight: 550; font-size: 12px; }\n.actions button:not(:disabled):hover { background: var(--hover); }\n.actions button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }\n.actions button.primary:not(:disabled):hover { background: var(--accent-hover); border-color: var(--accent-hover); box-shadow: 0 3px 9px #0002; }\n.actions button.quiet { border-color: transparent; background: transparent; font-weight: 500; color: var(--muted); }\n.body > footer { padding: 11px 18px 14px; flex-shrink: 0; border-top: 1px solid var(--border); background: var(--bg); }\n.footer-hint { color: var(--muted); font-size: 11px; margin-bottom: 7px; }\n.main-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }\n.main-actions button { min-height: 40px; }\n.secondary-actions { margin-top: 5px; }\n.secondary-actions button { min-height: 29px; padding: 4px 8px; }\n.fine { color: var(--muted); font-size: 10px; margin-top: 9px; }\nsmall { display: block; font-size: 11px; color: var(--muted); line-height: 1.6; }\n@keyframes enter { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: translateY(0); } }\n@keyframes activity { from { background-position: -100% 0; } to { background-position: 200% 0; } }\n@media (max-width: 420px) {\n  details.shell[open] { width: calc(100vw - 32px); }\n  .body > section { padding: 13px 13px 9px; }\n  .body > footer { padding: 9px 13px 11px; }\n  .intro { font-size: 21px; }\n  .field-row { grid-template-columns: 65px minmax(0,1fr); gap: 6px; }\n}\n@media (prefers-reduced-motion: reduce) { *, *::before, *::after, ::picker(select) { animation: none !important; transition: none !important; } }\n@media (forced-colors: active) { input[type=checkbox] { appearance: auto; width: 20px; height: 20px; } input[type=checkbox]::before { display: none; } }\n\n/* The actual userscript entry is a compact floating control, not a web app. */\ndetails.shell:not([open]) { width:48px; height:48px; border-radius:50%; }\n.shell:not([open]) > summary { width:46px; height:46px; min-height:46px; padding:0; justify-content:center; font-size:0; gap:0; position:relative; }\n.shell:not([open]) > summary::before { width:21px; height:21px; flex:0 0 21px; }\n.shell:not([open]) > summary::after { width:8px;height:8px;border:2px solid var(--bg);background:var(--muted);border-radius:50%;transform:none;position:absolute;right:5px;bottom:5px; }\n.shell:not([open]) > summary[data-active=true]::after { background:var(--positive); }\n.shell:not([open]) > summary[data-working=true]::after { background:var(--accent); animation: pulse 1.6s ease-in-out infinite; }\n.shell > summary { touch-action:none; }\n.format-row { margin:0 0 9px; }\n.format-row .field-row { grid-template-columns:44px minmax(0,1fr); }\n.observe-actions { margin-top:5px; justify-content:flex-end; }\n.observe-actions button { flex:0 1 auto; padding:3px 7px; min-height:27px; font-size:11px; }\n@keyframes pulse { 50% { opacity:.45; } }\n\n.batch-list { max-height:175px;overflow:auto;display:grid;gap:4px; }\n.batch-option { display:flex;gap:8px;align-items:center;padding:5px;border-radius:7px;font-size:11px;overflow-wrap:anywhere;cursor:pointer; }\n.batch-option:hover { background:var(--surface); }\n.batch-option input[type=checkbox] { flex:0 0 27px;width:27px;height:17px; }\n.batch-option input[type=checkbox]::before { width:11px;height:11px; }\n.batch-option input[type=checkbox]:checked::before { transform:translateX(10px); }\n\n.locale-row {display:flex;align-items:center;justify-content:space-between;gap:8px}\n.locale-row .eyebrow {flex:1;min-width:0}\n.locale-row button {background:transparent;color:var(--muted);border:0;cursor:pointer;font:inherit;font-size:11px;padding:5px 2px;white-space:nowrap}\n.locale-row button:hover {color:var(--accent)}\n.discovery-hint {font-size:11px;line-height:1.5;color:var(--muted);margin:0 0 10px}\n\n.product-picker {display:grid;grid-template-columns:1fr 1fr;gap:4px 10px;padding:9px 0 6px}\n.product-picker[hidden]{display:none}\n.product-picker .check{font-size:11px}\n.workspace-info,.timing-info{display:block;font-size:11px;color:var(--muted);line-height:1.5}\n.workspace-actions{justify-content:flex-end;margin:2px 0 8px}\n.catalog-filters{display:grid;grid-template-columns:1fr 1fr;gap:6px}\n.catalog-filters input{grid-column:1/-1;width:100%;min-width:0;background:var(--surface);border:1px solid var(--border);border-radius:8px;color:var(--text);padding:8px;font:inherit}\n.catalog-filters select{min-width:0;width:100%}\n.batch-text{min-width:0;display:flex;flex-direction:column;gap:2px}\n.batch-text small{font-size:10px;line-height:1.4;color:var(--muted)}\ninput[type=file]{font-size:11px;max-width:100%}\n\n/* Expanded dashboard remains inside the draggable userscript, not a new page. */\n.shell[open][data-mode=dashboard]{width:784px}\n.shell[data-mode=dashboard] .body{max-height:min(84dvh,760px)}\n.shell[data-mode=dashboard] .body>section{padding:16px 20px}\n.dashboard-nav{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:4px;padding:4px;background:var(--surface);border:1px solid var(--border);border-radius:12px;margin:12px 0 15px}\n.dashboard-nav button{border:1px solid transparent;background:transparent;min-height:36px;border-radius:8px;font-size:12px;padding:6px;color:var(--muted)}\n.dashboard-nav button[aria-pressed=true]{background:var(--bg);border-color:var(--border);color:var(--ink);font-weight:650;box-shadow:0 1px 3px #0001}\n.dashboard-nav button:hover{background:var(--hover)}\n.shell[data-mode=dashboard] .overview-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:22px;align-items:start}\n.dashboard-overview{border-left:1px solid var(--border);padding-left:20px}\n.dashboard-heading{font:normal 23px/1.25 Georgia,serif;letter-spacing:-.025em;margin:5px 0 12px}\n.dashboard-kpis{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:8px 0 12px}\n.dashboard-stat{padding:11px 12px;background:var(--surface);border:1px solid var(--border);border-radius:11px;min-width:0}\n.dashboard-value{font-size:23px;font-weight:650;line-height:1.35;letter-spacing:-.035em;font-variant-numeric:tabular-nums}\n.dashboard-selection{padding:9px 0;margin:7px 0;border-block:1px solid var(--border);font-size:12px;color:var(--ink);overflow-wrap:anywhere}\n.dashboard-subheading{font-size:12px;font-weight:650;margin:12px 0 5px}\n.dashboard-products{display:grid;gap:0;margin-bottom:8px}\n.dashboard-product{display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid var(--border);padding:7px 0;font-size:12px}\n.dashboard-product small{text-align:right;overflow-wrap:anywhere}\n.shell[data-mode=dashboard] .batch-list{max-height:300px}\n.shell[data-mode=dashboard] .batch-option{padding:8px;border-bottom:1px solid var(--border)}\n.dashboard-library,.dashboard-settings,.dashboard-diagnostics{animation:enter .18s ease-out}\n.diagnostic-lines{white-space:pre-line;background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:10px 12px;line-height:1.65;font-size:12px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}\n.dashboard-footer-status{color:var(--muted);font-size:11px;margin-bottom:6px;overflow-wrap:anywhere}\n.shell[data-mode=dashboard] .main-actions:has(button[hidden]){grid-template-columns:1fr}\n.catalog-filters input{color:var(--ink)}\n@media(max-width:700px){\n .shell[open][data-mode=dashboard]{width:calc(100vw - 32px)}\n .shell[data-mode=dashboard] .overview-grid{grid-template-columns:1fr;gap:10px}\n .dashboard-overview{border-left:0;border-top:1px solid var(--border);padding:12px 0 0}\n .shell[data-mode=dashboard] .body{max-height:min(78dvh,700px)}\n .dashboard-value{font-size:20px}\n}\n@media(prefers-reduced-motion:reduce){.dashboard-library,.dashboard-settings,.dashboard-diagnostics{animation:none}}\n"; root.appendChild(style);
    function el(tag, cls, text) {
      const n=document.createElement(tag);
      if(cls)n.className=cls;
      if(text)localText(n,text);
      return n;
    }
    function option(select,value,label){const e=el('option',null,label);e.value=value;select.appendChild(e);}
    function field(parent,label,node,id){
      const row=el('div','field-row'),name=el('label','field',label);
      name.setAttribute('for',id);node.id=id;row.append(name,node);parent.appendChild(row);
    }
    function button(text,action,kind='',accessibleName=text){
      const b=el('button',kind,text);b.type='button';localAria(b,accessibleName);b.addEventListener('click',action);return b;
    }
    function disclosure(label){
      const d=el('details','disclosure'),summary=el('summary',null,label),body=el('div','drawer');d.append(summary,body);return [d,body];
    }
    function check(parent,text,accessibleName){
      const label=el('label','check'),input=el('input'),span=el('span',null,text);
      input.type='checkbox';input.checked=true;localAria(input,accessibleName);label.append(span,input);parent.appendChild(label);return input;
    }
    const details=el('details','shell');titleBox=el('summary');details.appendChild(titleBox);
    const body=el('div','body'),section=el('section');prefs=readPreferences();
    const quick=el('div','quick-pane'),overviewWrap=el('div','overview-grid'),overview=el('div','dashboard-overview'),settingsPane=el('div','dashboard-settings'),historyPane=el('div','dashboard-library'),diagnostics=el('div','dashboard-diagnostics');
    const eyebrow=el('p','eyebrow','Your conversations, together');
    const intro=el('p','intro','把你的 Claude 历史带走。');
    const description=el('p','description','Chat、Code、Duet、项目、作品与计划。私有归档，不上传。');
    countBox=el('p','stats');
    const toggle=button('Dashboard',()=>setDashboard(!dashboardMode),'quiet','切换 Dashboard');
    const top=el('div','locale-row');top.append(eyebrow,button('English / 中文',()=>changeLanguage(root),'quiet','切换语言'),toggle);
    const nav=el('nav','dashboard-nav');nav.setAttribute('role','group');nav.setAttribute('aria-label','Dashboard');
    const tabs=new Map();
    for(const [key,label] of [['overview','总览'],['library','档案库'],['settings','高级设置'],['diagnostics','诊断']]){
      const b=button(label,()=>setDashboard(true,key),'','Dashboard '+key);tabs.set(key,b);nav.appendChild(b);
    }
    nav.hidden=true;overview.hidden=true;diagnostics.hidden=true;
    quick.append(intro,description,countBox);overviewWrap.append(quick,overview);section.append(top,nav,overviewWrap);
    const values=new Map(),kpis=el('div','dashboard-kpis');
    overview.append(el('p','eyebrow','LOCAL LIBRARY'),el('p','dashboard-heading','归档总览'));
    for(const [key,label] of [['batches','本地批次'],['responses','响应记录'],['bytes','缓存估算'],['unverified','待核验字节记录']]){
      const box=el('div','dashboard-stat'),val=el('p','dashboard-value','—');values.set(key,val);box.append(el('small',null,label),val);kpis.appendChild(box);
    }
    const updated=el('p','description'),selection=el('p','dashboard-selection'),productValues=new Map(),productRows=el('div','dashboard-products');
    for(const [key,label] of Object.entries(PRODUCT_LABELS)){
      if(key==='unknown')continue;
      const row=el('div','dashboard-product'),value=el('small',null,'—');
      productValues.set(key,value);row.append(el('span',null,label),value);productRows.appendChild(row);
    }
    const refreshDash=button('刷新本地索引',()=>refreshRunOptions().catch(e=>{state.lastNotice=String(e.message||e);renderStatus();}),'quiet');
    const refreshLine=el('nav','actions');refreshLine.append(refreshDash);
    overview.append(kpis,updated,selection,el('p','dashboard-subheading','产品分布 · 已观察'),productRows,el('small',null,'响应按接口产品计数；批次标签可能重叠。零条不代表云端没有历史。'),refreshLine);

    const fields=el('div','fields');
    productSelect=el('select');localAria(productSelect,'产品范围');
    option(productSelect,'all','全部产品（已发现）');
    option(productSelect,'custom','自选多个产品');
    for(const [key,label] of Object.entries(PRODUCT_LABELS))option(productSelect,key,label);
    field(fields,'产品范围',productSelect,'ces-products');
    orgSelect=el('select');localAria(orgSelect,'组织');
    option(orgSelect,'','未绑定组织（仅观察到的来源）');
    orgSelect.addEventListener('change',()=>{state.selectedOrg=orgSelect.value||null;state.orgChoiceExplicit=true;state.autoOrg=null;renderStatus();});
    field(fields,'工作区',orgSelect,'ces-org');
    discoveryHint=el('p','description discovery-hint');
    customProducts=el('div','product-picker');
    for(const [p,label] of Object.entries(PRODUCT_LABELS)){
      if(p==='unknown')continue;
      const node=check(customProducts,label,'更新产品 '+label);node.checked=['legacy_chat','cloud_sessions','duet'].includes(p);
      productChecks.set(p,node);
    }
    workspaceInfo=el('small','workspace-info');
    identifyButton=button('识别工作区',identifyWorkspace,'quiet');
    const orgTools=el('nav','actions workspace-actions');orgTools.append(identifyButton);
    quick.append(fields,customProducts,workspaceInfo,orgTools,discoveryHint);
    productSelect.addEventListener('change',renderStatus);
    const card=el('div','job-card');jobStatus=el('p','job');statusBox=el('p','notice');statusBox.setAttribute('role','status');
    captureSwitch=button('',()=>{
      state.recording=!state.recording&&!state.storageFailed;setObservation(state.recording);
      issue('recording_toggled',state.recording?'本标签页采集已开启；刷新以观察初始请求。':'已暂停页面的新请求采集；主动读取队列需单独暂停。');
      if(state.recording)saveDom(false);
      renderStatus();
    },'quiet');
    const observeActions=el('nav','actions observe-actions');observeActions.append(captureSwitch);
    timingInfo=el('small','timing-info');card.append(jobStatus,statusBox,timingInfo,observeActions);quick.appendChild(card);

    let advanced;
    [advancedDetails,advanced]=disclosure('高级设置');
    advanced.appendChild(el('label','field','每轮读取额度'));
    const budget=el('div','budget');budget.setAttribute('role','group');localAria(budget,'读取额度预设');
    maxPagesInput=el('input');maxPagesInput.type='number';maxPagesInput.min='1';maxPagesInput.max='5000';maxPagesInput.step='1';maxPagesInput.value='200';maxPagesInput.hidden=true;localAria(maxPagesInput,'本轮读取页数上限');
    const presets=[['50','50 次'],['200','200 次'],['1000','1,000 次'],['custom','自定义']];
    budgetButtons=presets.map(([value,label])=>{
      const b=button(label,()=>{
        if(value!=='custom')maxPagesInput.value=value;
        maxPagesInput.hidden=value!=='custom';
        for(const item of budgetButtons)item.setAttribute('aria-pressed',String(item===b));
      });
      b.setAttribute('aria-pressed',String(value==='200'));budget.appendChild(b);return b;
    });
    advanced.append(budget,maxPagesInput,el('p','budget-note','读取尝试（含重试，不含附件）；每次续作追加本轮额度，单任务累计最多 5,000 次。'));
    archivedInput=check(advanced,'包含归档会话','包含已观察到的归档筛选');
    assetsInput=check(advanced,'保存可读取的附件','取回受支持的同源资产（其余引用列出缺口）');
    advanced.appendChild(el('small',null,'仅读取已发现的入口和受支持的同源资产。续作保留原任务的产品和附件设置。'));
    const extra=el('nav','actions');
    const dom=button('记录当前页面',()=>saveDom(true).then(result=>{if(result.saved)state.lastNotice='已记录页面观察；DOM 不是原始会话全量。';renderStatus();}));
    extra.append(dom);advanced.appendChild(extra);
    advanced.appendChild(el('small',null,'容量保护：单响应 32 MiB · 每批 64 MiB · 页面观察 8 MiB。达到上限先导出，再按断点续作。'));
    const delay=el('select');localAria(delay,'请求节奏');
    for(const [v,l] of [['1000','标准 · 1 s'],['2000','稳健 · 2 s'],['5000','低频 · 5 s']])option(delay,v,l);
    delay.value=String(prefs.delayMs);delay.addEventListener('change',()=>savePreferences({...prefs,delayMs:Number(delay.value)}));
    const pace=el('div','fields');field(pace,'请求节奏',delay,'ces-delay');
    advanced.append(el('p','dashboard-subheading','新任务节奏'),pace,el('small',null,'不缩短服务端退避。已存在的续作任务保持原节奏。'));
    const zipChecks=new Map(),zipFields=el('div','zip-options');
    for(const [key,label] of [['markdown','Markdown 阅读版'],['jsonl','JSONL AI 记录'],['directAssets','独立附件文件']]){
      const n=check(zipFields,label,'ZIP '+key);n.checked=prefs[key];n.addEventListener('change',()=>savePreferences({...prefs,[key]:n.checked}));zipChecks.set(key,n);
    }
    const profiles=el('nav','actions');
    profiles.append(button('完整包',()=>savePreferences({...prefs,markdown:true,jsonl:true,directAssets:true})),button('轻量原始包',()=>savePreferences({...prefs,markdown:false,jsonl:false,directAssets:false})));
    advanced.append(el('p','dashboard-subheading','ZIP 内容'),profiles,zipFields,el('small',null,'原始响应、覆盖报告和哈希清单始终保留。未选的阅读版不会生成。仅影响 ZIP，不改变云端采集。'));
    settingsPane.appendChild(advancedDetails);section.appendChild(settingsPane);

    let history;
    [historicalDetails,history]=disclosure('历史批次与续作');
    runSelect=el('select');localAria(runSelect,'导出批次');
    runSelect.addEventListener('change',()=>{renderStatus();selectedRunContext().catch(error=>{state.lastNotice='读取断点范围失败：'+String(error.message||error);renderStatus();});});
    const historyFields=el('div','fields');field(historyFields,'批次',runSelect,'ces-runs');history.appendChild(historyFields);
    const historyActions=el('nav','actions');
    resumeButton=button('继续任务',resumeReading,'','恢复所选批次断点');
    const refresh=button('刷新列表',()=>refreshRunOptions().then(()=>runCaptures(state.runId)).then(refreshOrganizations).catch(error=>{state.lastNotice='读取本地批次失败：'+String(error);renderStatus();}),'','刷新批次列表');
    historyActions.append(resumeButton,refresh);history.append(historyActions,el('small',null,'历史批次不证明当前账号身份；续作前核对工作区。'));
    const [combineDetails,combine]=disclosure('本地档案与智能选择');
    batchCount=el('p','description');batchList=el('div','batch-list');
    batchProduct=el('select');localAria(batchProduct,'筛选档案产品');option(batchProduct,'all','全部产品');
    for(const [key,label] of Object.entries(PRODUCT_LABELS))option(batchProduct,key,label);
    batchState=el('select');localAria(batchState,'筛选备份状态');
    for(const [value,label] of [['all','全部备份状态'],['new_or_changed','有待备份字节'],['incomplete','有未完整响应'],['previously_verified_bytes','响应字节曾校验'],['empty','无响应']])option(batchState,value,label);
    batchSearch=el('input');batchSearch.type='search';batchSearch.placeholder=ui('批次 / 会话 ID / 日期');localAria(batchSearch,'搜索本地档案');
    for(const node of [batchProduct,batchState,batchSearch])node.addEventListener(node===batchSearch?'input':'change',()=>{catalogLimit=100;refreshBatchList(catalogRows);renderStatus();});
    const filters=el('div','catalog-filters');filters.append(batchSearch,batchProduct,batchState);
    unboundInput=check(combine,'允许建议未绑定历史（请核对身份）','允许建议未绑定历史');unboundInput.checked=false;
    suggestButton=button('建议响应增量',()=>applySuggestion(true),'');
    selectFilteredButton=button('建议全部符合项',()=>applySuggestion(false),'');
    const smart=el('nav','actions');smart.append(suggestButton,selectFilteredButton);
    const clear=button('取消合并选择',()=>{combinedRuns.clear();refreshBatchList(catalogRows);renderStatus();},'quiet');
    batchMore=button('显示更多',()=>{catalogLimit+=100;refreshBatchList(catalogRows);renderStatus();},'quiet');
    const [backupDetails,backup]=disclosure('旧归档校验与缓存');
    receiptInfo=el('p','description');receiptFile=el('input');receiptFile.type='file';receiptFile.accept='.zip,application/zip';localAria(receiptFile,'选择旧归档 ZIP');
    receiptFile.addEventListener('change',()=>{const file=receiptFile.files?.[0];if(file)verifyBackupFile(file);});
    clearReceiptsButton=button('清除备份索引',clearBackupIndex,'quiet');
    cacheInfo=el('p','description');
    backup.append(receiptInfo,el('small',null,'选择已下载的本工具原生 ZIP，核验实际成员和响应哈希；只保存索引，不把历史正文复制回缓存。'),receiptFile,cacheInfo,clearReceiptsButton,el('small',null,'原始缓存暂不自动删除：旧版本标签、断点和资产依赖可能仍引用它。清除索引不会删除任何正文。'));
    combine.append(el('small',null,'按产品、会话 ID、日期与响应备份状态筛选。选择的是完整批次，不是单个会话；混合批次保留全部来源。自动建议不会猜测不同账号归属。'),filters,smart,batchCount,batchList,batchMore,clear,backupDetails);
    history.appendChild(combineDetails);
    historyPane.appendChild(historicalDetails);
    const [portfolioDetails,portfolio]=disclosure('合并旧 ZIP 归档集合');
    const portfolioFile=el('input');portfolioFile.type='file';portfolioFile.multiple=true;portfolioFile.accept='.zip,application/zip';localAria(portfolioFile,'选择多个旧 ZIP');
    const packSet=button('核验并打包原件',packArchiveSet,'primary');
    const setActions=el('nav','actions');setActions.append(packSet);
    portfolio.append(el('small',null,'选择 2–8 个本工具原生 ZIP，总计最多 128 MiB。独立核验并原样保存每份文件；不导入浏览器缓存、不联网、不合并身份。'),portfolioFile,setActions,el('small',null,'集合可交给 archive.py 一次性整理为可读及机器可读归档。'));
    historyPane.appendChild(portfolioDetails);section.appendChild(historyPane);
    const diagHeading=el('p','dashboard-heading','读取与覆盖诊断'),diagJob=el('p','dashboard-selection'),http=el('p','diagnostic-lines'),issues=el('p','diagnostic-lines'),assetDiag=el('p','diagnostic-lines');
    const diagDownload=button('下载无正文诊断 JSON',downloadDiagnostics,'');
    const diagActions=el('nav','actions');diagActions.append(diagDownload);
    diagnostics.append(diagHeading,el('small',null,'正在运行时显示本轮任务，否则显示所选批次最近任务。以下是记录数量，不是完整会话数量。'),diagJob,el('p','dashboard-subheading','HTTP 状态'),http,el('p','dashboard-subheading','缺口与问题类型'),issues,el('p','dashboard-subheading','附件处置'),assetDiag,diagActions,el('small',null,'诊断包不含聊天正文、URL、账号 ID、文件名和原始错误文本；可在分享前自行复核。'));
    section.append(diagnostics,el('p','fine','Independent utility · 私有保存 · 仅限授权可读内容'));

    const footer=el('footer'),actions=el('nav','actions main-actions'),secondary=el('nav','actions secondary-actions');
    selectedRunHint=el('p','footer-hint');
    formatSelect=el('select');localAria(formatSelect,'导出格式');
    option(formatSelect,'zip','ZIP · 完整采集包（推荐）');
    option(formatSelect,'md','Markdown · 阅读版');
    option(formatSelect,'jsonl','JSONL · AI 记录');
    option(formatSelect,'json','JSON · 原始采集');
    const formatRow=el('div','format-row');field(formatRow,'格式',formatSelect,'ces-format');
    readButton=button('收集历史',()=>startReading(false),'primary','读取已观察入口');
    exportButton=button('下载归档',exportArchive,'','导出所选批次');
    currentButton=button('仅当前会话',()=>startReading(true),'quiet','读取当前会话');
    pauseButton=button('暂停读取',()=>state.jobController?.abort());
    actions.append(readButton,exportButton);secondary.append(currentButton,pauseButton);
    const statusMirror=el('p','dashboard-footer-status');statusMirror.hidden=true;
    footer.append(statusMirror,selectedRunHint,formatRow,actions,secondary);
    dash={details,nav,tabs,toggle,overviewWrap,overview,history:historyPane,settings:settingsPane,diagnostics,combine:combineDetails,values,updated,selection,productValues,refresh:refreshDash,jobSummary:diagJob,http,issues,assets:assetDiag,statusMirror,delay,zipChecks,portfolioFile,packSet,diagDownload};
    details.setAttribute('data-mode','compact');
    body.append(section,footer);details.appendChild(body);root.appendChild(details);document.body.appendChild(panel);renderStatus();
    if(typeof panel.getBoundingClientRect==='function'){
      let right=16,bottom=16,drag=null,suppressClick=false;
      const key='claude-export-suite.position.v1';
      try{const p=JSON.parse(window.sessionStorage?.getItem(key)||'null');if(p&&Number.isFinite(p.right)&&Number.isFinite(p.bottom)){right=p.right;bottom=p.bottom;}}catch(_){}
      const place=()=>{
        const r=panel.getBoundingClientRect();
        right=Math.max(8,Math.min(right,Math.max(8,window.innerWidth-r.width-8)));
        bottom=Math.max(8,Math.min(bottom,Math.max(8,window.innerHeight-r.height-8)));
        panel.style.right=right+'px';panel.style.bottom=bottom+'px';
      };
      const remember=()=>{try{window.sessionStorage?.setItem(key,JSON.stringify({right,bottom}));}catch(_){}};
      titleBox.addEventListener('pointerdown',e=>{
        if(e.button!==0)return;
        drag={id:e.pointerId,x:e.clientX,y:e.clientY,right,bottom,moved:false};
        try{titleBox.setPointerCapture(e.pointerId);}catch(_){}
      });
      titleBox.addEventListener('pointermove',e=>{
        if(!drag||drag.id!==e.pointerId)return;
        if(Math.hypot(e.clientX-drag.x,e.clientY-drag.y)<6&&!drag.moved)return;
        drag.moved=true;right=drag.right+drag.x-e.clientX;bottom=drag.bottom+drag.y-e.clientY;
        place();e.preventDefault();
      });
      const stopDrag=e=>{
        if(!drag||drag.id!==e.pointerId)return;
        suppressClick=drag.moved;drag=null;remember();
        if(suppressClick)setTimeout(()=>{suppressClick=false;},350);
      };
      titleBox.addEventListener('pointerup',stopDrag);titleBox.addEventListener('pointercancel',stopDrag);
      titleBox.addEventListener('click',e=>{if(suppressClick){e.preventDefault();e.stopPropagation();suppressClick=false;}},true);
      titleBox.addEventListener('contextmenu',e=>{e.preventDefault();right=16;bottom=16;place();remember();});
      dash.place=place;details.addEventListener('toggle',place);window.addEventListener('resize',place);place();
    }
    refreshRunOptions().then(()=>runCaptures(state.runId)).then(rows=>{refreshOrganizations(rows);return saveDom(false);}).catch(()=>{});
    window.addEventListener?.('storage',event=>{if(event.key===RECEIPT_KEY&&!state.jobRunning&&!state.exporting&&!state.preparing)refreshRunOptions().catch(()=>{});});
    let scheduled=false;const observer=new MutationObserver(()=>{if(scheduled)return;scheduled=true;setTimeout(()=>{scheduled=false;saveDom(false);},1200);});
    observer.observe(document.body,{childList:true,subtree:true,characterData:true});
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveDom(false); });
})();
