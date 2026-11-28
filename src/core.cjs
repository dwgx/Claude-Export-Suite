'use strict';
// Pure policy, discovery and durable queue logic. Transport owns network and storage.
const VERSION = '0.7.0';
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
