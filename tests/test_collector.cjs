'use strict';
// Browser APIs are simulated. These checks do not constitute a live account export.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto, createHash } = require('node:crypto');
const { test } = require('node:test');
const sourcePath = path.join(__dirname, '..', 'dist', 'claude-export-suite.user.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const core = require(sourcePath);
const API = 'https://claude.ai/v1/code/channels/chan_fixture/messages';

function fakeIndexedDb(options = {}) {
  const stores = new Map(), schemas = new Map(), reads = [], transactions = [];
  let version = options.version || 0, active = null;
  const definitions = { captures: 'id', chunks: ['capture_id', 'sequence'], snapshots: 'id', snapshot_meta: 'id', issues: 'id', runs: 'id' };
  const keyFor = (name, value) => {
    const key = schemas.get(name).keyPath;
    return JSON.stringify(Array.isArray(key) ? key.map(k => value[k]) : value[key]);
  };
  function createStore(name, keyPath) {
    stores.set(name, new Map()); schemas.set(name, { keyPath, indexes: new Map() });
  }
  if (version) {
    for (const [name, keyPath] of Object.entries(definitions)) {
      if (version === 1 && ['snapshot_meta', 'runs'].includes(name)) continue;
      createStore(name, keyPath);
      if (version >= 2) schemas.get(name).indexes.set('run_id', 'run_id');
      if (version >= 3 && name === 'chunks') schemas.get(name).indexes.set('capture_id', 'capture_id');
    }
    for (const [name, rows] of Object.entries(options.seed || {})) for (const row of rows) stores.get(name).set(keyFor(name, row), structuredClone(row));
  }
  function startNext() {
    if (active || !transactions.length) return;
    active = transactions.shift(); active.started = true; active.pump();
  }
  function makeTransaction(names, mode = 'readonly') {
    names = Array.isArray(names) ? names : [names];
    const tx = { names, mode, operations: [], staged: new Map(), started: false, ended: false, scheduled: false, error: null };
    let finishTimer;
    function view(name) { return tx.staged.get(name) || stores.get(name); }
    function cleanup() {
      if (active === tx) active = null;
      queueMicrotask(startNext);
    }
    tx.abort = () => {
      if (tx.ended) return;
      tx.ended = true; clearTimeout(finishTimer);
      const queued = transactions.indexOf(tx); if (queued >= 0) transactions.splice(queued, 1);
      tx.error ||= new Error('AbortError'); tx.onabort?.(); cleanup();
    };
    tx.pump = () => {
      if (!tx.started || tx.ended || tx.scheduled) return;
      clearTimeout(finishTimer);
      if (!tx.operations.length) {
        finishTimer = setTimeout(() => {
          if (tx.ended || tx.operations.length) return;
          tx.ended = true;
          for (const [name, values] of tx.staged) stores.set(name, values);
          tx.oncomplete?.(); tx.afterComplete?.(); cleanup();
        }, 0);
        return;
      }
      tx.scheduled = true;
      queueMicrotask(() => {
        tx.scheduled = false;
        if (tx.ended) return;
        const { request, operation } = tx.operations.shift();
        try { request.result = operation(); request.onsuccess?.(); }
        catch (error) { request.error = tx.error = error; request.onerror?.(); tx.abort(); return; }
        tx.pump();
      });
    };
    function enqueue(operation, request = {}) {
      if (tx.ended) throw new Error('TransactionInactiveError');
      tx.operations.push({ operation, request }); tx.pump(); return request;
    }
    function store(name) {
      if (!stores.has(name)) throw new Error('Unknown object store: ' + name);
      const schema = schemas.get(name);
      function getAll(index, query) {
        reads.push({ store: name, index, query });
        return enqueue(() => [...view(name).values()].filter(value => query === undefined || (index ? value[schema.indexes.get(index)] === query : keyFor(name, value) === JSON.stringify(query))).map(value => structuredClone(value)));
      }
      return {
        indexNames: { contains: index => schema.indexes.has(index) },
        createIndex(index, keyPath) { schema.indexes.set(index, keyPath); },
        index(index) {
          if (!schema.indexes.has(index)) throw new Error('Missing index: ' + index);
          return { getAll: query => getAll(index, query) };
        },
        put(value) {
          if (mode === 'readonly') throw new Error('ReadOnlyError');
          const synchronousFailure = options.throwOnPut?.(name, value); if (synchronousFailure) throw synchronousFailure;
          const copy = structuredClone(value);
          return enqueue(() => {
            const failure = options.failWrite?.(name, copy);
            if (failure) throw failure;
            if (!tx.staged.has(name)) tx.staged.set(name, new Map(stores.get(name)));
            tx.staged.get(name).set(keyFor(name, copy), copy);
          });
        },
        get(key) { return enqueue(() => structuredClone(view(name).get(JSON.stringify(key)))); },
        getAll: query => getAll(null, query),
        openCursor() {
          const request = {}; let keys, position = 0;
          function step() {
            keys ||= [...view(name).keys()];
            if (position >= keys.length) return null;
            return { value: structuredClone(view(name).get(keys[position])), continue() { position++; enqueue(step, request); } };
          }
          return enqueue(step, request);
        }
      };
    }
    tx.objectStore = store;
    transactions.push(tx); queueMicrotask(startNext); return tx;
  }
  const database = {
    objectStoreNames: { contains: name => stores.has(name) },
    createObjectStore(name, { keyPath }) {
      if (stores.has(name)) throw new Error('ConstraintError');
      createStore(name, keyPath); return database.upgrade.objectStore(name);
    },
    transaction: makeTransaction,
    close() {}
  };
  return { stores, schemas, reads, options, open(_name, requestedVersion) {
    const request = { result: database };
    queueMicrotask(() => {
      if (requestedVersion > version) {
        const prior = version;
        const upgrade = makeTransaction([...stores.keys()], 'versionchange');
        database.upgrade = request.transaction = upgrade;
        upgrade.afterComplete = () => { version = requestedVersion; request.onsuccess?.(); };
        request.onupgradeneeded?.({ oldVersion: prior, newVersion: requestedVersion });
      } else request.onsuccess?.();
    });
    return request;
  } };
}

function fakeDocument(downloads, blobs, mount) {
  class Element {
    constructor(tag) {
      this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.listeners = new Map();
      this.style = {}; this.textContent = ''; this._value = ''; this._selectedIndex = -1; this.disabled = false; this.checked = false;
    }
    get value() { return this.tagName === 'SELECT' ? this.children[this._selectedIndex]?.value || '' : this._value; }
    set value(value) {
      if (this.tagName === 'SELECT') this._selectedIndex = this.children.findIndex(child => child.tagName === 'OPTION' && child.value === String(value));
      else this._value = String(value);
    }
    get selectedIndex() { return this._selectedIndex; }
    set selectedIndex(value) { this._selectedIndex = value >= 0 && value < this.children.length ? value : -1; }
    appendChild(child) {
      if (typeof child === 'string') { const text = new Element('#text'); text.textContent = child; child = text; }
      child.parent = this; this.children.push(child);
      if (this.tagName === 'SELECT' && this._selectedIndex < 0 && child.tagName === 'OPTION') this._selectedIndex = this.children.indexOf(child);
      return child;
    }
    append(...children) { for (const child of children) this.appendChild(child); }
    replaceChildren(...children) { this.children = []; this._selectedIndex = -1; this.append(...children); }
    attachShadow() { this.shadow = new Element('shadow'); return this.shadow; }
    setAttribute(key, value) { this.attrs[key] = value; }
    getAttribute(key) { return this.attrs[key] ?? null; }
    addEventListener(name, listener) { if (!this.listeners.has(name)) this.listeners.set(name, []); this.listeners.get(name).push(listener); }
    dispatchEvent(event) {
      for (const listener of this.listeners.get(event.type) || []) listener({ type: event.type, target: this, currentTarget: this });
      return true;
    }
    click() {
      if (this.disabled) return;
      if (this.tagName === 'A' && this.download) downloads.push({ name: this.download, blob: blobs.get(this.href) });
      else {
        if (this.tagName === 'INPUT' && this.type === 'checkbox') this.checked = !this.checked;
        this.dispatchEvent({ type: 'click' });
        if (this.tagName === 'INPUT') this.dispatchEvent({ type: 'change' });
      }
    }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); }
    querySelectorAll() { return []; }
  }
  const body = new Element('body'), listeners = new Map();
  const document = { readyState: mount ? 'complete' : 'loading', body, visibilityState: 'visible',
    createElement: tag => new Element(tag), querySelectorAll: () => [],
    addEventListener(name, listener) { listeners.set(name, listener); }
  };
  function elements(root = body) { return [root, ...root.children.flatMap(x => elements(x)), ...(root.shadow ? elements(root.shadow) : [])]; }
  return { document, elements };
}

function harness(fetchImpl, options = {}) {
  const indexedDB = options.indexedDB || fakeIndexedDb(options.database);
  const downloads = [], blobs = new Map();
  class FixtureURL extends URL {
    static createObjectURL(blob) { const id = 'blob:fixture/' + blobs.size; blobs.set(id, blob); return id; }
    static revokeObjectURL(id) { blobs.delete(id); }
  }
  class FakeXhr extends EventTarget {
    constructor() { super(); this.readyState = 0; this.status = 200; this.responseType = ''; this.responseText = ''; this.responseURL = ''; }
    open(method, url) { this.readyState = 1; this.method = method; this.url = url; this.responseText = ''; this.response = null; return 'open-result'; }
    send(body) { this.sentBody = body; return 'send-result'; }
    getResponseHeader() { return 'application/json'; }
    setRequestHeader(name,value) { this.lastHeader = [name,value]; return 'header-result'; }
  }
  const dom = fakeDocument(downloads, blobs, options.mount);
  const prefs = new Map(options.consent === false ? [] : [['claude-export-suite.observe.v1','yes']]);
  if(options.language)prefs.set('claude-export-suite.language.v1',options.language);
  const window = { fetch: fetchImpl, sessionStorage:{getItem:k=>prefs.get(k)||null,setItem:(k,v)=>prefs.set(k,String(v))} }; window.top = window; window.self = window;
  const context = vm.createContext({
    window, document: dom.document, location: new FixtureURL(options.location || 'https://claude.ai/duet?pane=tasks'), indexedDB,
    XMLHttpRequest: FakeXhr, URL: FixtureURL, Request, Response, Headers, Blob, ReadableStream,
    TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, DataView, crypto: webcrypto, AbortController,
    MutationObserver: class { observe() {} },
    setTimeout(fn, delay) { const timer = setTimeout(fn, delay); if (delay >= 60000) timer.unref(); return timer; },
    clearTimeout, btoa, atob, console, Symbol, Reflect
  });
  let fixtureSource = source;
  for (const [name, value] of Object.entries(options.limits || {})) {
    assert.match(name, /^MAX_(CAPTURE_BYTES|SESSION_BYTES|DOM_BYTES|EXPORT_BYTES)$/);
    fixtureSource = fixtureSource.replace(new RegExp('const ' + name + ' = [^;]+;'), 'const ' + name + ' = ' + value + ';');
  }
  vm.runInContext(fixtureSource, context, { filename: sourcePath });
  const button = text => dom.elements().find(e => e.tagName === 'BUTTON' && (e.textContent === text || e.getAttribute('aria-label') === text));
  const status = () => dom.elements().find(e => e.attrs.role === 'status')?.textContent || '';
  const control = label => dom.elements().find(e => e.getAttribute('aria-label') === label);
  const select = () => control('导出批次');
  return { window, indexedDB, FakeXhr, context, downloads, dom, button, status, select, control };
}

async function readBundle(download) {
  const bytes = Buffer.from(await download.blob.arrayBuffer()); let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    const size = bytes.readUInt32LE(offset + 18), nameLength = bytes.readUInt16LE(offset + 26), extraLength = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const start = offset + 30 + nameLength + extraLength;
    if (name === 'capture.json') return JSON.parse(bytes.subarray(start, start + size).toString('utf8'));
    offset = start + size;
  }
  assert.fail('capture.json missing from generated ZIP');
}

async function until(predicate, timeout = 2500) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail('Fixture did not reach its expected terminal state');
}

function captures(h) { return [...(h.indexedDB.stores.get('captures') || new Map()).values()]; }
function body(h, id) {
  const chunks = [...h.indexedDB.stores.get('chunks').values()].filter(c => c.capture_id === id).sort((a, b) => a.sequence - b.sequence);
  return Buffer.concat(chunks.map(c => Buffer.from(c.bytes)));
}

test('scope accepts observed families and rejects unrelated sites and sensitive endpoints', () => {
  for (const url of [API, 'https://claude.ai/v1/code/aibo/channels/chan_fixture/tasks', 'https://claude.ai/v1/code/channel-groups', 'https://claude.ai/v1/code/sessions/session_fixture/events',
    'https://claude.ai/api/organizations/org_fixture/chat_conversations_v2?limit=20&offset=0',
    'https://claude.ai/api/organizations/org_fixture/projects', 'https://claude.ai/api/frame/artifacts',
    'https://claude.ai/v1/code/triggers', 'https://claude.ai/v1/code/webhook-triggers',
    'https://claude.ai/v1/design/org/received-projects?totals_only=true']) assert.equal(core.allowedUrl(url), true, url);
  for (const url of ['https://claude.ai.evil.test/v1/code/channels/x', 'https://user@claude.ai/v1/code/channels/x', 'http://claude.ai/v1/code/channels/x', 'https://claude.ai:8443/v1/code/channels/x', 'https://claude.ai/api/auth/session', 'https://claude.ai/v1/code/channels/x/client/presence', 'https://claude.ai/v1/code/aibo/credentials',
    'https://claude.ai/api/frame/track', 'https://claude.ai/v1/design/me',
    'https://claude.ai/api/organizations/org_fixture/chat_conversations/conv_fixture/mark_read',
    'https://claude.ai/v1/code/aibo/composer_notices', 'https://claude.ai/v1/code/triggers/trigger_fixture/run']) assert.equal(core.allowedUrl(url), false, url);
  const scrub = core.safeUrl(API + '?access_token=DO_NOT_SAVE&cursor=page42&x-amz-signature=HIDDEN#fragment');
  assert.equal(scrub.redacted, true); assert.ok(!scrub.url.includes('DO_NOT_SAVE')); assert.ok(!scrub.url.includes('HIDDEN')); assert.ok(scrub.url.includes('cursor=page42')); assert.ok(!scrub.url.includes('#'));
});

test('ZIP uses UTF-8 flags and valid CRC while rejecting collisions and path traversal', async () => {
  const data = new TextEncoder().encode('中文 🌈 exact bytes');
  const zipped = new Uint8Array(await core.makeZip([{ name: '附件/说明.txt', data }]).arrayBuffer());
  const view = new DataView(zipped.buffer);
  assert.equal(view.getUint32(0, true), 0x04034b50);
  assert.equal(view.getUint16(6, true), 0x0800);
  const filenameBytes = view.getUint16(26, true);
  assert.equal(new TextDecoder().decode(zipped.slice(30, 30 + filenameBytes)), '附件/说明.txt');
  assert.equal(view.getUint32(14, true), core.crc32(data));
  assert.deepEqual(zipped.slice(30 + filenameBytes, 30 + filenameBytes + data.length), data);
  for (const name of ['../bad', '/absolute', 'C:/drive', 'a\\b', 'a/../../bad', 'a\u0000bad']) assert.throws(() => core.makeZip([{ name, data }]), /归档路径/);
  assert.throws(() => core.makeZip([{ name: 'same', data }, { name: 'same', data }]), /重复/);
  assert.equal(core.crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('fetch keeps the same promise and body while recording split UTF-8 over 8 KiB', async () => {
  const text = JSON.stringify({ messages: [{ id: 'cmsg_fixture', body: '中文🌈'.repeat(5000) }] });
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream({ start(controller) {
    for (const [a, b] of [[0, 41], [41, 42], [42, 1001], [1001, 8193], [8193, bytes.length]]) controller.enqueue(bytes.slice(a, b));
    controller.close();
  } });
  const response = new Response(stream, { headers: { 'content-type': 'application/json' } });
  const originalPromise = Promise.resolve(response); let calls = 0; let observedArgs;
  const h = harness(function (...args) { calls++; observedArgs = args; return originalPromise; });
  const init = { headers: { Authorization: 'NOT_STORED' } };
  const result = h.window.fetch(API, init);
  assert.equal(result, originalPromise); assert.equal(calls, 1); assert.equal(observedArgs[1], init);
  assert.equal(await (await result).text(), text);
  await until(() => captures(h).some(c => c.complete));
  const record = captures(h)[0]; assert.deepEqual(body(h, record.id), Buffer.from(bytes));
  assert.ok(!JSON.stringify(record).includes('NOT_STORED')); assert.equal(record.bytes, bytes.length);
});

test('passive capture never makes another request and ignores out-of-scope responses', async () => {
  let calls = 0;
  const h = harness(() => { calls++; return Promise.resolve(new Response('secret')); });
  const r = await h.window.fetch('https://claude.ai/api/auth/session');
  assert.equal(await r.text(), 'secret'); await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls, 1); assert.equal(captures(h).length, 0); assert.equal(h.indexedDB.stores.size, 0);
});

test('open SSE is persisted as incomplete until the stream really ends', async () => {
  let controller;
  const stream = new ReadableStream({ start(c) { controller = c; } });
  const h = harness(() => Promise.resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } })));
  const response = await h.window.fetch(API);
  const pageReader = response.body.getReader();
  controller.enqueue(new TextEncoder().encode('event: tool\ndata: {"unfinished":'));
  await pageReader.read();
  await until(() => captures(h).some(c => c.bytes > 0));
  assert.equal(captures(h)[0].complete, false);
  assert.equal(body(h, captures(h)[0].id).toString(), 'event: tool\ndata: {"unfinished":');
  controller.close(); await pageReader.read();
  await until(() => captures(h)[0].complete === true);
});

test('network rejection is preserved, produces a gap, and is not retried', async () => {
  const error = new Error('fixture network failure'); let calls = 0;
  const rejected = Promise.reject(error); rejected.catch(() => {});
  const h = harness(() => { calls++; return rejected; });
  const result = h.window.fetch(API); assert.equal(result, rejected);
  await assert.rejects(result, e => e === error);
  await until(() => h.indexedDB.stores.get('issues')?.size > 0);
  assert.equal(calls, 1); assert.equal(captures(h).length, 1);
  await until(() => captures(h)[0].finished_at);
  assert.equal(captures(h)[0].complete, false);
  assert.equal(captures(h)[0].error, 'network_failure');
  assert.equal([...h.indexedDB.stores.get('issues').values()][0].code, 'network_failure');
});

test('XHR original send behavior and text body survive; request body is not archived', async () => {
  const h = harness(() => Promise.resolve(new Response('')));
  const xhr = new h.FakeXhr(); assert.equal(xhr.open('POST', API), 'open-result');
  assert.equal(xhr.send('PRIVATE_REQUEST_BODY'), 'send-result');
  xhr.responseText = JSON.stringify({ tasks: [{ id: 'u_fixture', title: '原样保留' }] });
  xhr.readyState = 4; xhr.dispatchEvent(new Event('loadend'));
  await until(() => captures(h).some(c => c.finished_at));
  const record = captures(h)[0]; assert.equal(body(h, record.id).toString(), xhr.responseText);
  assert.equal(record.complete, true); assert.match(record.body_representation, /re-encoded/);
  assert.ok(!JSON.stringify(record).includes('PRIVATE_REQUEST_BODY'));
  assert.equal(xhr.sentBody, 'PRIVATE_REQUEST_BODY');
});

test('XHR parsed JSON is marked unavailable instead of pretending to have raw bytes', async () => {
  const h = harness(() => Promise.resolve(new Response('')));
  const xhr = new h.FakeXhr(); xhr.open('GET', API); xhr.send(); xhr.responseType = 'json'; xhr.response = { private: 'unchanged' };
  xhr.readyState = 4; xhr.dispatchEvent(new Event('loadend'));
  await until(() => captures(h).some(c => c.finished_at));
  const record = captures(h)[0]; assert.equal(record.complete, false); assert.match(record.error, /xhr_response_type_unavailable/);
  assert.equal(body(h, record.id).length, 0); assert.deepEqual(xhr.response, { private: 'unchanged' });
});

test('base64 and concatenation preserve empty and binary data', () => {
  const bytes = new Uint8Array([0, 1, 255, 254, 128]);
  assert.deepEqual(Buffer.from(core.base64(bytes), 'base64'), Buffer.from(bytes));
  assert.deepEqual(core.concatBytes([bytes.buffer, new Uint8Array([4, 5])]), new Uint8Array([0, 1, 255, 254, 128, 4, 5]));
  assert.equal(core.base64(new Uint8Array()), '');
});

test('production limits are bounded per response, run, DOM and export', () => {
  assert.deepEqual(core.limits, { MAX_CAPTURE_BYTES: 32 * 1048576, MAX_SESSION_BYTES: 64 * 1048576, MAX_DOM_BYTES: 8 * 1048576, MAX_EXPORT_BYTES: 96 * 1048576 });
});

test('fetch redirects outside the allowlist are not cloned or saved and do not alter the page response', async () => {
  const response = new Response('OTHER_ORIGIN_PRIVATE_BODY');
  Object.defineProperty(response, 'url', { value: 'https://outside.invalid/result' });
  response.clone = () => { assert.fail('Redirected response must not be cloned'); };
  let calls = 0;
  const h = harness(() => { calls++; return Promise.resolve(response); });
  assert.equal(await (await h.window.fetch(API)).text(), 'OTHER_ORIGIN_PRIVATE_BODY');
  await until(() => captures(h).some(c => c.finished_at));
  assert.equal(calls, 1); assert.equal(captures(h)[0].error, 'redirect_out_of_scope');
  assert.equal(body(h, captures(h)[0].id).length, 0);
  assert.ok([...h.indexedDB.stores.get('issues').values()].some(i => i.code === 'redirect_out_of_scope'));
});

test('XHR is frozen synchronously across immediate reuse and UTF-16 surrogate boundaries', async () => {
  const h = harness(() => Promise.resolve(new Response('')));
  const xhr = new h.FakeXhr(), first = 'a'.repeat(32767) + '🌈原始正文', second = 'second response';
  xhr.open('GET', API + '?cursor=first'); xhr.send(); xhr.responseText = first;
  xhr.readyState = 4; xhr.dispatchEvent(new Event('loadend'));
  xhr.open('GET', API + '?cursor=second'); xhr.send(); xhr.responseText = second;
  xhr.readyState = 4; xhr.dispatchEvent(new Event('loadend'));
  await until(() => captures(h).length === 2 && captures(h).every(c => c.finished_at));
  const old = captures(h).find(c => c.url.endsWith('cursor=first')), next = captures(h).find(c => c.url.endsWith('cursor=second'));
  assert.equal(body(h, old.id).toString(), first); assert.equal(body(h, next.id).toString(), second);
  assert.equal(old.complete, true); assert.equal(next.complete, true);
});

test('XHR ArrayBuffer capture does not change when the page mutates its response buffer', async () => {
  const h = harness(() => Promise.resolve(new Response(''))), xhr = new h.FakeXhr();
  const bytes = new Uint8Array([1, 2, 3, 255]);
  xhr.open('GET', API); xhr.send(); xhr.responseType = 'arraybuffer'; xhr.response = bytes.buffer;
  xhr.readyState = 4; xhr.dispatchEvent(new Event('loadend')); bytes.fill(0);
  await until(() => captures(h).some(c => c.finished_at));
  assert.deepEqual(body(h, captures(h)[0].id), Buffer.from([1, 2, 3, 255]));
});

test('fetch requests awaiting headers are present in an exported partial snapshot', async () => {
  let resolveFetch;
  const original = new Promise(resolve => { resolveFetch = resolve; });
  const h = harness(() => original, { mount: true });
  await until(() => h.select()?.children.length > 0 && h.indexedDB.stores.get('snapshots')?.size > 0);
  assert.equal(h.window.fetch(API), original);
  await until(() => captures(h).some(c => c.phase === 'awaiting_response'));
  h.button('导出所选批次').click(); await until(() => h.downloads.length === 1);
  const bundle = await readBundle(h.downloads[0]);
  assert.equal(bundle.pending_requests.length, 1); assert.equal(bundle.pending_requests[0].phase, 'awaiting_response');
  assert.equal(bundle.captures.length, 1); assert.equal(bundle.captures[0].complete, false);
  assert.equal(bundle.coverage.overall, 'partial'); assert.equal(bundle.captures[0].body_base64, '');
  resolveFetch(new Response('eventually received'));
  assert.equal(await (await original).text(), 'eventually received');
  await until(() => captures(h)[0].finished_at && captures(h)[0].complete);
});

test('XHR pending metadata is saved at send before any loadend event', async () => {
  const h = harness(() => Promise.resolve(new Response(''))), xhr = new h.FakeXhr();
  xhr.open('GET', API); xhr.send();
  await until(() => captures(h).length === 1);
  assert.equal(captures(h)[0].phase, 'awaiting_response'); assert.equal(captures(h)[0].complete, false);
  xhr.responseText = 'later'; xhr.readyState = 4; xhr.dispatchEvent(new Event('loadend'));
  await until(() => captures(h)[0].finished_at); assert.equal(captures(h)[0].complete, true);
});

test('parallel captures reserve the run budget before awaiting an IndexedDB write', async () => {
  let number = 0;
  const h = harness(() => Promise.resolve(new Response(++number === 1 ? 'AAAA' : 'BBBB')), { limits: { MAX_CAPTURE_BYTES: 16, MAX_SESSION_BYTES: 6 } });
  const a = h.window.fetch(API + '?cursor=1'), b = h.window.fetch(API + '?cursor=2');
  await Promise.all([a.then(r => r.text()), b.then(r => r.text())]);
  await until(() => captures(h).length === 2 && captures(h).every(c => c.finished_at));
  assert.equal(captures(h).filter(c => c.complete).length, 1);
  assert.equal(captures(h).reduce((sum, c) => sum + c.bytes, 0), 4);
  assert.ok(captures(h).some(c => /size_limit/.test(c.error || '')));
});

test('failed chunk transaction rolls back its reservation for an already open second response', async () => {
  let failed = false, next = 0, controller;
  const indexedDB = fakeIndexedDb({ failWrite(name) { if (name === 'chunks' && !failed) { failed = true; return new Error('fixture write failure'); } } });
  const second = new Response(new ReadableStream({ start(c) { controller = c; } }));
  const h = harness(() => Promise.resolve(++next === 1 ? new Response('AAAA') : second), { indexedDB, limits: { MAX_CAPTURE_BYTES: 16, MAX_SESSION_BYTES: 6 } });
  const a = h.window.fetch(API + '?cursor=1'), b = h.window.fetch(API + '?cursor=2');
  await (await a).text(); const responseB = await b;
  await until(() => captures(h).some(c => c.url.endsWith('cursor=1') && c.finished_at));
  controller.enqueue(new TextEncoder().encode('BBBB')); controller.close();
  assert.equal(await responseB.text(), 'BBBB');
  await until(() => captures(h).every(c => c.finished_at));
  const first = captures(h).find(c => c.url.endsWith('cursor=1')), last = captures(h).find(c => c.url.endsWith('cursor=2'));
  assert.equal(first.bytes, 0); assert.equal(last.complete, true); assert.equal(last.bytes, 4);
  assert.equal(body(h, first.id).length, 0); assert.equal(body(h, last.id).toString(), 'BBBB');
});

test('failed manual DOM save keeps the error visible and updates the paused title', async () => {
  let fail = false;
  const indexedDB = fakeIndexedDb({ failWrite(name) { if (fail && name === 'snapshots') return new Error('fixture storage failure'); } });
  const h = harness(() => Promise.resolve(new Response('')), { indexedDB, mount: true });
  await until(() => indexedDB.stores.get('snapshots')?.size === 1);
  const before = indexedDB.stores.get('snapshots').size;
  fail = true; h.button('记录当前页面').click();
  await until(() => h.status().includes('页面观察保存失败'));
  assert.equal(indexedDB.stores.get('snapshots').size, before);
  assert.ok(!h.status().includes('已记录页面观察'));
  assert.match(h.dom.elements().find(e => e.tagName === 'SUMMARY').textContent, /已暂停/);
  h.button('记录当前页面').click(); await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(!h.status().includes('已记录页面观察'));
  h.button('导出所选批次').click(); await until(() => h.downloads.length === 1);
  assert.equal((await readBundle(h.downloads[0])).coverage.overall, 'partial');
});

test('DOM snapshots are serialized and stop with an explicit gap before their run budget is exceeded', async () => {
  const h = harness(() => Promise.resolve(new Response('')), { mount: true, limits: { MAX_DOM_BYTES: 1200 } });
  await until(() => h.indexedDB.stores.get('snapshots')?.size === 1);
  for (let i = 0; i < 6; i++) h.button('记录当前页面').click();
  await until(() => [...h.indexedDB.stores.get('issues').values()].some(i => i.code === 'dom_size_limit'));
  const metadata = [...h.indexedDB.stores.get('snapshot_meta').values()];
  assert.ok(metadata.reduce((sum, m) => sum + m.bytes, 0) <= 1200);
  assert.equal(metadata.length, h.indexedDB.stores.get('snapshots').size);
  assert.match(h.status(), /上限/); assert.ok(!h.status().includes('已记录页面观察'));
});

test('historical runs remain exportable without loading another run bodies', async () => {
  const indexedDB = fakeIndexedDb();
  const old = harness(() => Promise.resolve(new Response('old run body')), { indexedDB, mount: true });
  await until(() => old.select()?.children.length === 1 && indexedDB.stores.get('snapshots')?.size === 1);
  await (await old.window.fetch(API)).text(); await until(() => captures(old).some(c => c.finished_at));
  const oldRun = captures(old)[0].run_id;
  const current = harness(() => Promise.resolve(new Response('current run body')), { indexedDB, mount: true });
  await until(() => current.select()?.children.length === 2);
  await (await current.window.fetch(API)).text(); await until(() => captures(current).length === 2 && captures(current).every(c => c.finished_at));
  current.select().value = oldRun; indexedDB.reads.length = 0;
  current.button('导出所选批次').click(); await until(() => current.downloads.length === 1);
  const bundle = await readBundle(current.downloads[0]);
  assert.equal(bundle.selected_run_id, oldRun); assert.equal(bundle.captures.length, 1);
  assert.equal(Buffer.from(bundle.captures[0].body_base64, 'base64').toString(), 'old run body');
  assert.ok(bundle.dom_snapshots.every(s => s.run_id === oldRun));
  const bodyReads = indexedDB.reads.filter(r => ['chunks', 'snapshots'].includes(r.store));
  assert.equal(bodyReads.length, 2); assert.ok(bodyReads.every(r => r.index === 'run_id' && r.query === oldRun));
});

test('oversized selected run is refused before body reads while another historical run still exports', async () => {
  const seed = {
    runs: [{ id: 'oversized', run_id: 'oversized', started_at: '2026-11-26T00:00:00Z' }, { id: 'good', run_id: 'good', started_at: '2026-11-27T00:00:00Z' }],
    captures: [{ id: 'huge', run_id: 'oversized', bytes: 97 * 1048576, complete: true }, { id: 'small', run_id: 'good', bytes: 4, complete: true, finished_at: '2026-11-27T00:00:00Z' }],
    chunks: [{ capture_id: 'small', run_id: 'good', sequence: 0, bytes: new TextEncoder().encode('GOOD').buffer }]
  };
  const indexedDB = fakeIndexedDb({ version: 2, seed });
  const h = harness(() => Promise.resolve(new Response('')), { indexedDB, mount: true });
  await until(() => h.select()?.children.length === 3);
  h.select().value = 'oversized'; indexedDB.reads.length = 0; h.button('导出所选批次').click();
  await until(() => h.status().includes('导出失败'));
  assert.equal(h.downloads.length, 0); assert.match(h.status(), /96 MiB/);
  assert.ok(!indexedDB.reads.some(r => ['chunks', 'snapshots'].includes(r.store)));
  assert.ok([...indexedDB.stores.get('captures').values()].some(c => c.id === 'huge'));
  h.select().value = 'good'; h.button('导出所选批次').click(); await until(() => h.downloads.length === 1);
  assert.equal(Buffer.from((await readBundle(h.downloads[0])).captures[0].body_base64, 'base64').toString(), 'GOOD');
});

test('v1 cache upgrade preserves missing-run snapshots in an explicit legacy batch', async () => {
  const indexedDB = fakeIndexedDb({ version: 1, seed: {
    captures: [{ id: 'old-capture', run_id: 'old-run', started_at: '2026-11-27T00:00:00Z', finished_at: '2026-11-27T00:01:00Z', bytes: 3, complete: true }],
    chunks: [{ capture_id: 'old-capture', sequence: 0, bytes: new TextEncoder().encode('old').buffer }],
    snapshots: [{ id: 'old-dom', at: '2026-11-27T00:00:00Z', data: { feeds: [], tasks: [{ text: 'legacy untouched' }] } }],
    issues: [{ id: 'old-issue', code: 'old-note', message: 'retained' }]
  } });
  const h = harness(() => Promise.resolve(new Response('')), { indexedDB, mount: true });
  await until(() => h.select()?.children.length === 3);
  assert.equal(indexedDB.schemas.get('chunks').indexes.get('capture_id'), 'capture_id');
  h.select().value = 'legacy-unattributed-v1'; h.button('导出所选批次').click(); await until(() => h.downloads.length === 1);
  const legacy = await readBundle(h.downloads[0]);
  assert.equal(legacy.dom_snapshots.length, 1); assert.equal(legacy.dom_snapshots[0].id, 'old-dom');
  assert.equal(legacy.dom_snapshots[0].data.tasks[0].text, 'legacy untouched');
  assert.ok(legacy.issues.some(i => i.code === 'legacy_missing_run_id'));
  h.select().value = 'old-run'; h.button('导出所选批次').click(); await until(() => h.downloads.length === 2);
  const known = await readBundle(h.downloads[1]);
  assert.equal(known.captures[0].id, 'old-capture');
  assert.equal(Buffer.from(known.captures[0].body_base64, 'base64').toString(), 'old');
  assert.ok(known.issues.some(i => i.code === 'legacy_missing_run_id'));
});

test('synchronous metadata put failure aborts an already queued chunk instead of committing an orphan', async () => {
  let injected = false;
  const indexedDB = fakeIndexedDb({ throwOnPut(name, value) {
    if (!injected && name === 'captures' && value.bytes > 0) { injected = true; return new Error('DataCloneError fixture'); }
  } });
  const h = harness(() => Promise.resolve(new Response('unchanged page body')), { indexedDB });
  assert.equal(await (await h.window.fetch(API)).text(), 'unchanged page body');
  await until(() => captures(h).some(c => c.finished_at));
  assert.equal(injected, true); assert.equal(captures(h)[0].complete, false);
  assert.equal(captures(h)[0].bytes, 0); assert.equal(body(h, captures(h)[0].id).length, 0);
});


function nativeXhrEnd(xhr) {
  xhr.readyState = 4;
  xhr.dispatchEvent(new Event('readystatechange'));
  xhr.dispatchEvent(new Event('load'));
  xhr.dispatchEvent(new Event('loadend'));
}

test('XHR DONE capture freezes observed bytes before onload changes the ArrayBuffer', async () => {
  const h = harness(() => Promise.resolve(new Response(''))), xhr = new h.FakeXhr();
  const bytes = new Uint8Array([17, 34, 51, 255]);
  xhr.addEventListener('load', () => bytes.fill(0));
  xhr.open('GET', API); xhr.send(); xhr.responseType = 'arraybuffer'; xhr.response = bytes.buffer;
  nativeXhrEnd(xhr);
  await until(() => captures(h).some(c => c.finished_at));
  assert.deepEqual([...bytes], [0, 0, 0, 0]);
  assert.deepEqual(body(h, captures(h)[0].id), Buffer.from([17, 34, 51, 255]));
  assert.match(captures(h)[0].body_representation, /XHR observed response bytes; not wire bytes/);
});

test('nested XHR reuse is generation-bound and pre-DONE reuse becomes an explicit gap', async () => {
  const h = harness(() => Promise.resolve(new Response(''))), xhr = new h.FakeXhr();
  xhr.addEventListener('load', () => {
    if (xhr.url.endsWith('cursor=outer')) {
      xhr.open('GET', API + '?cursor=nested'); xhr.send(); xhr.responseText = 'nested response'; nativeXhrEnd(xhr);
    }
  });
  xhr.open('GET', API + '?cursor=outer'); xhr.send(); xhr.responseText = 'outer response'; nativeXhrEnd(xhr);
  await until(() => captures(h).length === 2 && captures(h).every(c => c.finished_at));
  const outer = captures(h).find(c => c.url.endsWith('cursor=outer')), nested = captures(h).find(c => c.url.endsWith('cursor=nested'));
  assert.equal(body(h, outer.id).toString(), 'outer response'); assert.equal(body(h, nested.id).toString(), 'nested response');
  assert.equal(outer.complete, true); assert.equal(nested.complete, true);
  xhr.open('GET', API + '?cursor=unfrozen'); xhr.send();
  xhr.open('GET', API + '?cursor=replacement'); xhr.send(); xhr.responseText = 'replacement response'; nativeXhrEnd(xhr);
  await until(() => captures(h).length === 4 && captures(h).every(c => c.finished_at));
  const abandoned = captures(h).find(c => c.url.endsWith('cursor=unfrozen')), replacement = captures(h).find(c => c.url.endsWith('cursor=replacement'));
  assert.equal(abandoned.error, 'xhr_reused_before_snapshot'); assert.equal(abandoned.complete, false);
  assert.equal(body(h, abandoned.id).length, 0); assert.equal(body(h, replacement.id).toString(), 'replacement response');
  assert.ok([...h.indexedDB.stores.get('issues').values()].some(i => i.code === 'xhr_reused_before_snapshot'));
});

const CHAT = 'https://claude.ai/api/organizations/org_fixture/chat_conversations/conv_fixture';
const ASSET = 'https://claude.ai/api/organizations/org_fixture/projects/project_fixture/files/file_fixture';
function currentJob(h) { return [...(h.indexedDB.stores.get('runs') || new Map()).values()].find(run => run.job)?.job; }
function responseFor(url, payload, options = {}) {
  const bytes = typeof payload === 'string' || payload instanceof Uint8Array ? payload : JSON.stringify(payload);
  const response = new Response(bytes, { status: options.status || 200, headers: { 'content-type': options.contentType || 'application/json' } });
  Object.defineProperty(response, 'url', { value: String(url) });
  return response;
}
async function mounted(h) { await until(() => h.select()?.children.length > 0 && h.indexedDB.stores.get('snapshots')?.size > 0); }
async function jobStopped(h) { await until(() => currentJob(h) && currentJob(h).status !== 'running' && !h.button('读取当前会话').disabled); return currentJob(h); }
async function observe(h, url) {
  await (await h.window.fetch(url)).arrayBuffer();
  await until(() => captures(h).some(row => row.url === url && row.finished_at));
}

test('explicit current-session GET persists raw bytes before checkpoint and exports one source receipt', async () => {
  const checks = [], calls = [];
  const indexedDB = fakeIndexedDb({ failWrite(name, value) {
    if (name === 'runs' && value.job?.receipts?.length) {
      checks.push(value.job.receipts.every(receipt => {
        if (receipt.complete_response !== true) return true; // Pending receipts are expected before a GET.
        const stored = [...indexedDB.stores.get('captures').values()].find(row => row.id === receipt.capture_id);
        const chunks = [...indexedDB.stores.get('chunks').values()].filter(row => row.capture_id === receipt.capture_id).sort((a,b) => a.sequence - b.sequence);
        const bytes = Buffer.concat(chunks.map(row => Buffer.from(row.bytes)));
        return stored?.complete === true && stored.bytes === bytes.length && stored.sha256 === createHash('sha256').update(bytes).digest('hex');
      }));
    }
  } });
  const payload = { data: [{ event_id: 'event_fixture', payload: { type: 'assistant', message: { content: [{ type: 'text', text: '中文 raw checkpoint' }] } } }], next_cursor: null };
  let h;
  h = harness(async (url, init) => {
    calls.push({ url, init });
    assert.equal(currentJob(h)?.status, 'running');
    assert.equal(currentJob(h)?.queue.length, 1);
    return responseFor(url, payload);
  }, { indexedDB, mount: true, location: 'https://claude.ai/code/cse_fixture-with-hyphen' });
  await mounted(h); assert.equal(calls.length, 0);
  h.button('读取当前会话').click();
  const job = await jobStopped(h);
  assert.equal(calls.length, 1); assert.match(String(calls[0].url), /\/sessions\/cse_fixture-with-hyphen\/events\?/);
  assert.equal(calls[0].init.method, 'GET'); assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.redirect, 'error'); assert.equal(calls[0].init.referrerPolicy, 'no-referrer');
  assert.equal(calls[0].init.body, undefined); assert.equal(Object.keys(calls[0].init.headers).join(','), 'Accept');
  assert.ok(checks.length > 0); assert.ok(checks.every(Boolean));
  assert.equal(job.done.length, 1); assert.equal(job.receipts.length, 1); assert.equal(job.coverage, 'unverified');
  assert.equal(captures(h).length, 1, 'controlled transport must not also make a passive duplicate');
  h.button('导出所选批次').click(); await until(() => h.downloads.length === 1);
  const bundle = await readBundle(h.downloads[0]);
  assert.equal(bundle.format, 'claude-export-suite-capture'); assert.equal(bundle.jobs.length, 1);
  assert.equal(bundle.jobs[0].receipts[0].capture_id, bundle.captures[0].id);
  assert.deepEqual(JSON.parse(Buffer.from(bundle.captures[0].body_base64, 'base64')), payload);
});

test('401 and 403 stop explicit reading with a retained queue and raw denial response', async () => {
  for (const status of [401, 403]) {
    const calls = [];
    const h = harness(async (url, init) => { calls.push({ url, init }); return responseFor(url, { error: 'fixture access denied' }, { status }); },
      { mount: true, location: 'https://claude.ai/code/session_fixture' });
    await mounted(h); h.button('读取当前会话').click();
    const job = await jobStopped(h);
    assert.equal(job.status, 'auth_required'); assert.equal(job.queue.length, 1); assert.equal(job.done.length, 0);
    assert.equal(calls.length, 1); assert.equal(captures(h)[0].status, status);
    assert.match(body(h, captures(h)[0].id).toString(), /fixture access denied/);
    h.button('导出所选批次').click(); await until(() => h.downloads.length === 1);
    assert.equal((await readBundle(h.downloads[0])).coverage.overall, 'partial');
  }
});

test('pausing an explicit request aborts the transport and preserves its retryable queue', async () => {
  let calls = 0, sawAbort = false;
  const h = harness((url, init) => {
    calls++;
    return new Promise((resolve, reject) => {
      const abort = () => { sawAbort = true; reject(Object.assign(new Error('fixture aborted'), { name: 'AbortError' })); };
      if (init.signal.aborted) abort(); else init.signal.addEventListener('abort', abort, { once: true });
    });
  }, { mount: true, location: 'https://claude.ai/code/session_fixture' });
  await mounted(h); h.button('读取当前会话').click(); await until(() => calls === 1 && currentJob(h)?.status === 'running');
  h.button('暂停读取').click(); const job = await jobStopped(h);
  assert.equal(sawAbort, true); assert.equal(job.status, 'paused'); assert.equal(job.queue.length, 1); assert.equal(job.done.length, 0);
  assert.equal(calls, 1); await until(() => captures(h)[0]?.finished_at);
  assert.equal(captures(h)[0].complete, false); assert.equal(captures(h)[0].error, 'request_aborted');
  h.button('导出所选批次').click(); await until(() => h.downloads.length === 1);
  assert.equal((await readBundle(h.downloads[0])).coverage.overall, 'partial');
});

test('current Chat binds an explicit organization when multiple observed organizations exist', async () => {
  const calls = [];
  const h = harness(async url => { calls.push(String(url)); return responseFor(url, { uuid: 'conv_fixture', chat_messages: [] }); },
    { mount: true, location: 'https://claude.ai/chat/conv_fixture' });
  await mounted(h);
  await observe(h, CHAT);
  await observe(h, CHAT.replace('/org_fixture/', '/org_other_fixture/'));
  h.button('读取当前会话').click(); await until(() => h.control('组织').children.length === 3);
  await until(() => h.status().includes('没有已观察到的可读取入口'));
  assert.equal(h.control('组织').value, ''); assert.equal(calls.length, 2); assert.equal(currentJob(h), undefined);
  h.control('组织').value = 'org_other_fixture'; h.control('组织').dispatchEvent({ type: 'change' });
  h.button('读取当前会话').click(); await jobStopped(h);
  assert.equal(calls.length, 3); assert.match(calls[2], /\/organizations\/org_other_fixture\/chat_conversations\/conv_fixture\?/);
});

test('product selector reads only Scheduled entries from a mixed observed set', async () => {
  const calls = [];
  const h = harness(async url => { calls.push(String(url)); return responseFor(url, { data: [], next_cursor: null }); }, { mount: true });
  await mounted(h);
  const urls = ['https://claude.ai/api/organizations/org_fixture/chat_conversations_v2?limit=20&offset=0',
    'https://claude.ai/api/organizations/org_fixture/projects', 'https://claude.ai/api/frame/artifacts', 'https://claude.ai/v1/code/triggers'];
  for (const url of urls) await observe(h, url);
  h.control('产品范围').value = 'scheduled';
  h.button('读取已观察入口').click(); await jobStopped(h);
  assert.deepEqual(calls.slice(4), ['https://claude.ai/v1/code/triggers']);
  assert.equal(currentJob(h).receipts[0].product, 'scheduled');
});

test('downloaded assets refer to actual persisted binary bytes and matching SHA without inline duplication', async () => {
  const bytes = new Uint8Array([0, 255, 1, 128, ...new TextEncoder().encode('中文 asset')]), calls = [];
  const parent = { uuid: 'conv_fixture', chat_messages: [{ uuid: 'message_fixture', content: [], files: [{ file_name: 'synthetic.bin', preview_url: ASSET }] }] };
  const h = harness(async (url, init) => {
    calls.push({ url: String(url), init });
    return String(url) === ASSET ? responseFor(url, bytes, { contentType: 'application/octet-stream' }) : responseFor(url, parent);
  }, { mount: true, location: 'https://claude.ai/chat/conv_fixture' });
  await mounted(h); await observe(h, CHAT); h.button('读取当前会话').click(); await jobStopped(h);
  assert.equal(calls.filter(call => call.url === ASSET).length, 1);
  h.button('导出所选批次').click(); await until(() => h.downloads.length === 1);
  const bundle = await readBundle(h.downloads[0]); assert.equal(bundle.assets.length, 1);
  const asset = bundle.assets[0], raw = bundle.captures.find(capture => capture.id === asset.body_capture_id);
  assert.equal(asset.disposition, 'downloaded'); assert.equal(asset.original_verified, false); assert.equal(asset.body_base64, undefined);
  assert.equal(raw.capture_kind, 'asset'); assert.equal(raw.complete, true); assert.equal(raw.status, 200);
  assert.deepEqual(Buffer.from(raw.body_base64, 'base64'), Buffer.from(bytes));
  assert.equal(asset.bytes, bytes.length); assert.equal(asset.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(asset.source_url, raw.url); assert.ok(bundle.captures.some(capture => capture.id === asset.source_capture_id));
});

test('asset HTTP errors and unsupported origins remain gaps instead of downloaded files', async () => {
  const outside = 'https://outside.invalid/asset.bin', calls = [];
  const parent = { uuid: 'conv_fixture', chat_messages: [{ uuid: 'message_fixture', files: [
    { file_name: 'denied.bin', preview_url: ASSET }, { file_name: 'external.bin', preview_url: outside }] }] };
  const h = harness(async url => { calls.push(String(url)); return String(url) === ASSET ? responseFor(url, { error: 'asset not found' }, { status: 404 }) : responseFor(url, parent); },
    { mount: true, location: 'https://claude.ai/chat/conv_fixture' });
  await mounted(h); await observe(h, CHAT); h.button('读取当前会话').click(); await jobStopped(h);
  assert.ok(calls.every(url => new URL(url).origin === 'https://claude.ai'));
  assert.equal(calls.filter(url => url === ASSET).length, 1);
  assert.equal(currentJob(h).assets.length, 2);
  assert.ok(currentJob(h).assets.every(asset => asset.disposition !== 'downloaded'));
  const raw = captures(h).find(capture => capture.capture_kind === 'asset');
  assert.equal(raw.status, 404); assert.match(body(h, raw.id).toString(), /asset not found/);
  h.button('导出所选批次').click(); await until(() => h.downloads.length === 1);
  assert.equal((await readBundle(h.downloads[0])).coverage.overall, 'partial');
});

test('compact budget presets and custom input validate before any active read', async () => {
  let requests=0;
  const h=harness(async url=>{requests++;return responseFor(url,{data:[],next_cursor:null});},
    {mount:true,location:'https://claude.ai/code/session_fixture'});
  await mounted(h);
  const input=h.control('本轮读取页数上限');
  assert.equal(input.value,'200');assert.equal(input.hidden,true);
  h.button('50 次').click();assert.equal(input.value,'50');assert.equal(input.hidden,true);
  assert.equal(h.button('50 次').getAttribute('aria-pressed'),'true');
  h.button('自定义').click();assert.equal(input.hidden,false);
  for(const bad of ['0','5001','1.5','']) {
    input.value=bad;h.button('读取当前会话').click();
    await until(()=>h.status().includes('读取额度必须'));
    assert.equal(requests,0);
  }
  h.button('200 次').click();assert.equal(input.value,'200');assert.equal(input.hidden,true);
  assert.equal(h.button('自定义').getAttribute('aria-pressed'),'false');
});

test('resume adds a fresh request allowance instead of stopping forever at the old ceiling', async () => {
  const urls=[];
  const h=harness(async url=>{
    urls.push(String(url));const cursor=new URL(url).searchParams.get('cursor');
    return responseFor(url,{data:[{event_id:cursor||'initial',payload:{type:'assistant',message:{content:[{type:'text',text:'synthetic page'}]}}}],next_cursor:cursor==='third'?null:cursor==='second'?'third':'second'});
  },{mount:true,location:'https://claude.ai/code/session_fixture'});
  await mounted(h);
  h.button('自定义').click();h.control('本轮读取页数上限').value='1';
  h.button('读取当前会话').click();
  let job=await jobStopped(h);
  assert.equal(job.status,'budget_paused');assert.equal(job.read_count,1);assert.equal(urls.length,1);
  h.button('恢复所选批次断点').click();
  await until(()=>currentJob(h)?.read_count===2 && !h.button('读取当前会话').disabled,3500);
  job=currentJob(h);assert.equal(job.status,'budget_paused');assert.equal(job.options.maxPages,2);
  h.button('恢复所选批次断点').click();
  await until(()=>currentJob(h)?.read_count===3 && !h.button('读取当前会话').disabled,3500);
  job=currentJob(h);assert.equal(job.queue.length,0);assert.equal(job.options.maxPages,3);
  assert.equal(urls.length,3);assert.equal(new Set(urls).size,3);
  assert.equal(job.coverage,'partial','previous budget pause must not silently upgrade historical completeness');
});

test('first launch does not observe content until the user enables this tab', async () => {
  const h=harness(async url=>responseFor(url,{messages:[{id:'synthetic',body:'private example'}]}),{mount:true,consent:false});
  await until(()=>h.select()?.children.length>0);
  await (await h.window.fetch(API)).text();
  await new Promise(r=>setTimeout(r,30));
  assert.equal(captures(h).length,0);
  assert.equal(h.indexedDB.stores.get('snapshots')?.size||0,0);
  h.button('开始页面采集').click();
  await observe(h,API);
  assert.equal(captures(h).length,1);
  assert.match(captures(h)[0].sha256,/^[0-9a-f]{64}$/);
  h.button('暂停页面采集').click();
  await (await h.window.fetch(API)).text();
  await new Promise(r=>setTimeout(r,30));
  assert.equal(captures(h).length,1);
});
test('authentication pages do not mount or observe content even when tab consent exists',async()=>{
  const h=harness(async url=>responseFor(url,{messages:[]}),{mount:true,location:'https://claude.ai/login'});
  await (await h.window.fetch(API)).text();
  assert.equal(h.select(),undefined);assert.equal(captures(h).length,0);
});
test('same-length saved byte corruption is detected at export and preserved as incomplete',async()=>{
  const h=harness(async url=>responseFor(url,{messages:[{id:'fixture',body:'abcdef'}]}),{mount:true});
  await mounted(h);await observe(h,API);
  const c=captures(h)[0];
  const chunk=[...h.indexedDB.stores.get('chunks').values()].find(x=>x.capture_id===c.id);
  const changed=new Uint8Array(chunk.bytes);changed[changed.length-1]^=1;
  h.button('导出所选批次').click();await until(()=>h.downloads.length===1);
  const bundle=await readBundle(h.downloads[0]),raw=bundle.captures.find(x=>x.id===c.id);
  assert.equal(raw.complete,false);assert.equal(raw.integrity,'mismatch');
  assert.notEqual(raw.sha256,raw.export_sha256);
  assert.ok(bundle.issues.some(i=>i.code==='capture_integrity_mismatch'));
});
test('all four format choices actually download distinct files',async()=>{
  const h=harness(async url=>responseFor(url,{messages:[{id:'fixture',body:'中文 readable'}]}),{mount:true});
  await mounted(h);await observe(h,API);
  for(const [n,format] of ['md','jsonl','json','zip'].entries()){
    h.control('导出格式').value=format;h.button('导出所选批次').click();
    await until(()=>h.downloads.length===n+1);
    assert.ok(h.downloads[n].name.endsWith('.'+format));
  }
  assert.match(await h.downloads[0].blob.text(),/中文 readable/);
  assert.ok((await h.downloads[1].blob.text()).includes('body_pointer'));
  assert.equal(JSON.parse(await h.downloads[2].blob.text()).format,'claude-export-suite-capture');
  const bundle=await readBundle(h.downloads[3]);assert.equal(bundle.captures.length,1);
});
test('explicit multi-batch selection includes only selected runs and preserves run identity',async()=>{
  const indexedDB=fakeIndexedDb(),hs=[];
  for(const word of ['first','excluded','third']){
    const h=harness(async url=>responseFor(url,{messages:[{id:'fixture',body:word}]}),{indexedDB,mount:true});
    await until(()=>h.select()?.children.length===hs.length+1);
    await (await h.window.fetch(API)).arrayBuffer();
    await until(()=>captures(h).some(c=>c.finished_at&&Buffer.from(body(h,c.id)).toString().includes(word)));
    const c=captures(h).find(c=>Buffer.from(body(h,c.id)).toString().includes(word));
    hs.push({h,run:c.run_id});
  }
  const h=hs[2].h;await until(()=>h.control('选择批次 '+hs[0].run)&&h.control('选择批次 '+hs[2].run));
  h.control('选择批次 '+hs[0].run).click();h.control('选择批次 '+hs[2].run).click();
  indexedDB.reads.length=0;h.button('导出所选批次').click();await until(()=>h.downloads.length===1);
  const bundle=await readBundle(h.downloads[0]);
  assert.equal(bundle.selected_run_id,null);assert.deepEqual(new Set(bundle.selected_run_ids),new Set([hs[0].run,hs[2].run]));
  assert.deepEqual(new Set(bundle.captures.map(c=>c.run_id)),new Set(bundle.selected_run_ids));
  assert.equal(bundle.export_scope,'explicit_selected_local_runs');assert.equal(bundle.captures.length,2);
  assert.ok(!indexedDB.reads.some(r=>['chunks','snapshots'].includes(r.store)&&r.query===hs[1].run));
});


test('v0.6 zero-observation Duet explicit read bootstraps only linked history',async()=>{
  const calls=[];
  const h=harness(async url=>{
    const pathname=new URL(url).pathname;calls.push(pathname);
    if(pathname==='/v1/code/channels')return responseFor(url,{data:[{id:'channel_fixture'}],next_cursor:null});
    if(pathname.endsWith('/messages'))return responseFor(url,{data:[{id:'msg_fixture',session_id:'session_linked'}],next_cursor:null});
    return responseFor(url,{data:[],next_cursor:null});
  },{mount:true,consent:false,location:'https://claude.ai/duet?pane=tasks'});
  await until(()=>h.select()?.children.length>0);
  assert.equal(calls.length,0);
  h.control('产品范围').value='duet';
  h.button('读取已观察入口').click();
  await until(()=>currentJob(h)?.queue.length===0&&!h.button('读取当前会话').disabled,15000);
  assert.deepEqual(new Set(calls),new Set(['/v1/code/channels','/v1/code/channels/channel_fixture/messages','/v1/code/aibo/channels/channel_fixture/tasks','/v1/code/sessions/session_linked/events']));
  assert.ok(!calls.includes('/v1/code/sessions'));
  assert.equal(captures(h).length,4);
});
test('v0.6 English startup exposes the same working controls without collecting on mount',async()=>{
  let calls=0;
  const h=harness(async url=>{calls++;return responseFor(url,{data:[],next_cursor:null});},{mount:true,consent:false,language:'en'});
  await until(()=>h.control('Export batch')?.children.length>0);
  assert.equal(calls,0);
  assert.equal(h.button('Collect history').getAttribute('aria-label'),'Read discovered sources');
  assert.equal(h.control('Export format').value,'zip');
  assert.ok(h.button('Language'));
  assert.ok(h.status().includes('Observation is off'));
  h.control('Products').value='duet';
  h.button('Collect history').click();
  await until(()=>currentJob(h)?.queue.length===0&&!h.button('Current conversation').disabled,5000);
  assert.equal(calls,1);
});


test('v0.6.1 only exact valid protocol dates are read from header shapes',()=>{
  const h={'Anthropic-Version':'2025-01-01'};
  Object.defineProperty(h,'authorization',{enumerable:true,get(){throw Error('unrelated header value read');}});
  assert.equal(core.requestVersion(API,{headers:h}),'2025-01-01');
  assert.equal(core.requestVersion(API,{headers:[['ANTHROPIC-VERSION','2025-01-01'],['other','fixture']]}),'2025-01-01');
  assert.equal(core.requestVersion(new Request(API,{headers:{'anthropic-version':'2025-01-01'}}),{}),'2025-01-01');
  assert.equal(core.requestVersion(API,{headers:new Headers({'anthropic-version':'2025-01-01'})}),'2025-01-01');
  assert.equal(core.requestVersion(API,{headers:[['anthropic-version','2025-01-01'],['Anthropic-Version','2025-01-02']]}),null);
  for(const val of ['2025-02-30','arbitrary text','2025-01-01,2025-01-02','2025-1-01','2025-01-01\n'])assert.equal(core.versionDate(val),null);
});
test('v0.6.1 successful observed version is reused only on explicit Code reads',async()=>{
  const calls=[];
  const h=harness(async(input,init)=>{calls.push({url:String(input),headers:init?.headers||{}});return responseFor(input,{data:[],next_cursor:null});},{mount:true,location:'https://claude.ai/duet?pane=tasks'});
  await mounted(h);
  await (await h.window.fetch(API,{headers:{'anthropic-version':'2025-01-01','authorization':'synthetic-test-only'}})).arrayBuffer();
  await until(()=>captures(h).some(r=>r.finished_at));
  h.control('产品范围').value='duet';h.button('读取已观察入口').click();
  await jobStopped(h);
  assert.equal(calls.length,2);
  assert.deepEqual(Object.keys(calls[1].headers).sort(),['Accept','anthropic-version'].sort());
  assert.equal(calls[1].headers['anthropic-version'],'2025-01-01');
  assert.ok(!JSON.stringify(captures(h)).includes('synthetic-test-only'));
  assert.ok(!JSON.stringify(captures(h)).includes('2025-01-01'));
});
test('v0.6.1 observed version conflicts stop before an additional explicit GET',async()=>{
  const calls=[];
  const h=harness(async(input,init)=>{calls.push({url:String(input),headers:init?.headers||{}});return responseFor(input,{data:[],next_cursor:null});},{mount:true,location:'https://claude.ai/duet?pane=tasks'});
  await mounted(h);
  for(const v of ['2025-01-01','2025-01-02'])await (await h.window.fetch(API,{headers:{'anthropic-version':v}})).arrayBuffer();
  await until(()=>captures(h).length===2&&captures(h).every(c=>c.finished_at));
  h.control('产品范围').value='duet';h.button('读取已观察入口').click();
  const job=await jobStopped(h);
  assert.equal(calls.length,2);assert.equal(job.status,'blocked');assert.equal(job.queue.length,1);
  assert.ok(job.issues.some(i=>i.code==='api_version_conflict'));
});
test('v0.6.1 XHR observes just its successful version and preserves native header behavior',async()=>{
  const calls=[];
  const h=harness(async(input,init)=>{calls.push(init?.headers||{});return responseFor(input,{data:[],next_cursor:null});},{mount:true,location:'https://claude.ai/duet?pane=tasks'});
  await mounted(h);
  const xhr=new h.FakeXhr();
  xhr.open('GET',API);
  assert.equal(xhr.setRequestHeader('Anthropic-Version','2025-01-01'),'header-result');
  assert.equal(xhr.setRequestHeader('Authorization','synthetic-only'),'header-result');
  xhr.send();xhr.responseURL=API;xhr.responseText=JSON.stringify({data:[],next_cursor:null});nativeXhrEnd(xhr);
  await until(()=>captures(h).some(r=>r.finished_at));
  h.control('产品范围').value='duet';h.button('读取已观察入口').click();
  await jobStopped(h);
  assert.equal(calls.length,1);assert.equal(calls[0]['anthropic-version'],'2025-01-01');
  assert.ok(!JSON.stringify(captures(h)).includes('synthetic-only'));
});


test('v0.7 passive workspace evidence updates before any collect action; multiple choices stay explicit',async()=>{
  const calls=[];
  const h=harness(async(url)=>{calls.push(String(url));return responseFor(url,[{uuid:'org_fixture',name:'Synthetic workspace'}]);},{mount:true});
  await mounted(h);
  assert.equal(calls.length,0);
  const org=h.control('组织');assert.equal(org.value,'');
  await observe(h,'https://claude.ai/api/organizations');
  await until(()=>org.value==='org_fixture');
  assert.equal(calls.length,1);
  // A new successful org-scoped source makes the initial auto choice ambiguous.
  await observe(h,'https://claude.ai/api/organizations/org_other/chat_conversations/chat_fixture');
  await until(()=>org.children.some(o=>o.value==='org_other'));
  assert.equal(org.value,'');
  assert.equal(calls.length,2);
});
test('v0.7 identify workspace explicitly reads just the organization directory',async()=>{
  const calls=[];
  const h=harness(async(url)=>{calls.push(String(url));return responseFor(url,[{uuid:'org_fixture',name:'Synthetic'}]);},{mount:true,consent:false});
  await until(()=>h.select()?.children.length>0);
  assert.equal(calls.length,0);
  h.button('识别工作区').click();
  await until(()=>h.control('组织').value==='org_fixture'&&h.status().includes('已读取当前页面工作区证据'));
  assert.deepEqual(calls,['https://claude.ai/api/organizations']);
});
test('v0.7 prior ZIP verification and index clearing do not read network or delete cache bodies',async()=>{
  const calls=[];
  const h=harness(async(url)=>{calls.push(String(url));return responseFor(url,{data:[{id:'event_fixture',text:'synthetic history'}],next_cursor:null});},{mount:true});
  await mounted(h);await observe(h,API);
  h.button('导出所选批次').click();await until(()=>h.downloads.length===1);
  await until(()=>!h.button('导出所选批次').disabled);
  const file=h.downloads[0].blob,originalCount=captures(h).length;
  h.indexedDB.reads.length=0;
  const picker=h.control('选择旧归档 ZIP');picker.files=[file];picker.dispatchEvent({type:'change'});
  await until(()=>h.status().includes('旧 ZIP 校验通过')&&!picker.disabled,8000);
  assert.equal(calls.length,1);assert.equal(captures(h).length,originalCount);
  assert.ok(!h.indexedDB.reads.some(r=>['chunks','snapshots'].includes(r.store)));
  h.button('清除备份索引').click();
  assert.ok(h.status().includes('再次点击'));
  h.button('清除备份索引').click();
  await until(()=>h.status().includes('已清除辅助备份索引'));
  assert.equal(captures(h).length,originalCount);
  assert.equal(calls.length,1);
});
test('v0.7 explicit custom product picker includes current reviewed roots, but no implicit mount collection',async()=>{
  const calls=[];
  const h=harness(async(url)=>{calls.push(String(url));const path=new URL(url).pathname;
    return responseFor(url,path==='/api/organizations'?[{uuid:'org_fixture',name:'Synthetic'}]:{data:[],next_cursor:null});
  },{mount:true,location:'https://claude.ai/duet?pane=tasks'});
  await mounted(h);assert.equal(calls.length,0);
  await observe(h,'https://claude.ai/api/organizations');
  await until(()=>h.control('组织').value==='org_fixture');
  const select=h.control('产品范围');select.value='custom';select.dispatchEvent({type:'change'});
  assert.ok(h.control('更新产品 Chat').checked);
  assert.ok(h.control('更新产品 Cloud sessions / Code').checked);
  assert.ok(h.control('更新产品 Duet').checked);
  h.button('读取已观察入口').click();
  await until(()=>currentJob(h)?.queue.length===0&&!h.button('读取当前会话').disabled,15000);
  const paths=calls.map(x=>new URL(x).pathname);
  for(const path of ['/api/organizations/org_fixture/chat_conversations','/v1/code/sessions','/v1/code/channels'])assert.ok(paths.includes(path),path);
  assert.ok(paths.every(p=>p.startsWith('/api/organizations')||p.startsWith('/v1/code/')));
});


test('v0.8 Dashboard navigation preserves selected batches and restores compact controls',async()=>{
 const h=harness(async url=>responseFor(url,{messages:[{id:'fixture',body:'synthetic'}]}),{mount:true});
 await mounted(h);await observe(h,API);
 const run=captures(h)[0].run_id;
 await until(()=>h.control('选择批次 '+run));
 h.control('选择批次 '+run).click();
 h.button('切换 Dashboard').click();
 assert.equal(h.button('切换 Dashboard').getAttribute('aria-pressed'),'true');
 h.button('Dashboard library').click();
 assert.equal(h.button('读取已观察入口').hidden,true);
 assert.equal(h.control('选择批次 '+run).checked,true);
 h.button('Dashboard settings').click();
 assert.ok(h.control('请求节奏'));assert.ok(h.control('ZIP markdown'));
 h.button('Dashboard diagnostics').click();
 h.button('下载无正文诊断 JSON').click();
 await until(()=>h.downloads.length===1);
 const report=JSON.parse(await h.downloads[0].blob.text());
 assert.equal(report.format,'claude-export-suite-diagnostics');
 assert.ok(!JSON.stringify(report).includes(API));assert.ok(!JSON.stringify(report).includes(run));
 h.button('切换 Dashboard').click();
 assert.equal(h.button('读取已观察入口').hidden,false);
 assert.equal(h.control('选择批次 '+run).checked,true);
});
test('v0.8 raw-only archive skips derived files but retains all raw evidence and manifest',async()=>{
 const h=harness(async url=>responseFor(url,{messages:[{id:'fixture',body:'synthetic body'}]}),{mount:true});
 await mounted(h);await observe(h,API);
 h.button('轻量原始包').click();
 for(const k of ['markdown','jsonl','directAssets'])assert.equal(h.control('ZIP '+k).checked,false);
 h.button('导出所选批次').click();await until(()=>h.downloads.length===1);
 const files=core.Catalog.readStoreZip(new Uint8Array(await h.downloads[0].blob.arrayBuffer()));
 assert.ok(files.has('capture.json'));assert.ok(files.has('SHA256SUMS'));assert.ok(files.has('coverage.json'));
 assert.equal(files.has('records.jsonl'),false);assert.equal(files.has('readable/transcript.md'),false);
 const coverage=JSON.parse(new TextDecoder().decode(files.get('view-coverage.json')));
 assert.equal(coverage.requested.jsonl,false);assert.equal(coverage.records,0);
 const bundle=await readBundle(h.downloads[0]);assert.equal(bundle.captures.length,1);
 assert.equal(Buffer.from(bundle.captures[0].body_base64,'base64').toString(),JSON.stringify({messages:[{id:'fixture',body:'synthetic body'}]}));
});
test('v0.8 floating archive-set action preserves originals without additional reads',async()=>{
 let requests=0;
 const h=harness(async url=>{requests++;return responseFor(url,{messages:[{id:'fixture',body:'synthetic'}]});},{mount:true});
 await mounted(h);await observe(h,API);
 h.button('导出所选批次').click();await until(()=>h.downloads.length===1&&!h.button('导出所选批次').disabled);
 const original=h.downloads[0].blob,before=captures(h).length;
 h.button('切换 Dashboard').click();h.button('Dashboard library').click();
 h.control('选择多个旧 ZIP').files=[original,original];
 h.button('核验并打包原件').click();
 await until(()=>h.downloads.length===2,8000);
 const files=core.Catalog.readStoreZip(new Uint8Array(await h.downloads[1].blob.arrayBuffer()));
 assert.deepEqual(Buffer.from(files.get('sources/source-001.zip')),Buffer.from(await original.arrayBuffer()));
 assert.equal(requests,1);assert.equal(captures(h).length,before);
});
test('v0.8 new-job pacing selection persists in the job without extra implicit calls',async()=>{
 const h=harness(async url=>responseFor(url,{data:[],next_cursor:null}),{mount:true,location:'https://claude.ai/code/session_fixture'});
 await mounted(h);
 const n=h.control('请求节奏');n.value='5000';n.dispatchEvent({type:'change'});
 h.button('读取当前会话').click();const job=await jobStopped(h);
 assert.equal(job.options.delayMs,5000);
});
