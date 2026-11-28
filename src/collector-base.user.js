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

  const Core = __SUITE_CORE__;
  const Views = __SUITE_VIEWS__;
  const Catalog = __SUITE_CATALOG__;
  const Dashboard = __SUITE_DASHBOARD__;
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
    style.textContent = __PANEL_CSS__; root.appendChild(style);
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
