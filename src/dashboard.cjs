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
