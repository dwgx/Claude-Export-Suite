#!/usr/bin/env python3
"""Loopback-only synthetic service. Never proxies or contacts Claude.

The fixture build changes only the origin and identifying labels of the built
userscript. Production code is never granted an alternative origin at runtime.
"""
import argparse
import base64
import json
import threading
import time
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[1]
COUNTS = Counter()
LOCK = threading.Lock()
BINARY = b'Claude Export Suite synthetic binary\x00\xff\x80\n'


def fixture_source(source, port):
    """Fixed-origin test transform; production has no configurable origin."""
    origin = f'http://127.0.0.1:{port}'
    guard = r'!/^https:\/\//i.test(raw)'
    if source.count(guard) != 1:
        raise ValueError('Expected exactly one production protocol guard')
    source = source.replace('https://claude.ai', origin)
    source = source.replace(guard, "!raw.startsWith(ORIGIN + '/')")
    assert 'https://claude.ai' not in source
    return source


def sample(path, query):
    if path == '/api/organizations':
        return [{'uuid':'org_fixture','name':'Synthetic workspace','capabilities':['chat']}]
    if path.endswith('/chat_conversations_v2') or path.endswith('/conversations_v2'):
        values = [{'uuid':'chat_fixture_a','name':'Research with branches'}, {'uuid':'chat_fixture_b','name':'Tools and attachments'}, {'uuid':'chat_fixture_c','name':'Long multilingual history'}]
        if query.get('archived') == ['true']: values=[]
        offset = int(query.get('offset',['0'])[0])
        page = values[offset:offset+(1 if offset == 0 else 2)]
        return {'conversations':page,'total':len(values)}
    if path == '/api/organizations/org_fixture/chat_conversations':
        return [{'uuid':'chat_fixture_a','name':'Research with branches'}, {'uuid':'chat_fixture_b','name':'Tools and attachments'}]
    if '/chat_conversations/' in path:
        cid = path.rsplit('/',1)[-1]
        return {'uuid':cid,'name':'Synthetic '+cid,'current_leaf_message_uuid':cid+'_branch_b','chat_messages':[
            {'uuid':cid+'_user','parent_message_uuid':None,'sender':'human','content':[{'type':'text','text':'Preserve every branch and element.'}]},
            {'uuid':cid+'_branch_a','parent_message_uuid':cid+'_user','sender':'assistant','content':[{'type':'text','text':'Sibling branch remains in raw data.'},{'type':'tool_use','id':'tool_fixture_'+cid,'name':'synthetic_read','input':{'path':'fixture-only.txt'}}]},
            {'uuid':cid+'_branch_b','parent_message_uuid':cid+'_user','sender':'assistant','content':[{'type':'text','text':('中文・日本語・UTF-8 🌈 / '*1800 if cid.endswith('_c') else 'Active branch')},{'type':'tool_result','tool_use_id':'tool_fixture_'+cid,'content':'Synthetic result'},{'type':'future_card','payload':{'keep':'all fields'}}],
             'files':[{'uuid':'file_fixture','file_name':'synthetic.bin','preview_url':'/api/frame/artifacts/fixture_binary'}]}]}
    if path == '/v1/code/sessions':
        return {'data':[{'id':'session_fixture_main','title':'Synthetic cloud session'},{'id':'cse_fixture_duet','title':'Duet linked session'}],'has_more':False,'next_cursor':None}
    if path.endswith('/events'):
        sid = path.split('/')[-2]
        if sid == 'session_fixture_loop':
            return {'data':[{'event_id':'loop_item','type':'assistant','content':'retained'}],'next_cursor':'same','has_more':True}
        if sid == 'session_fixture_slow': time.sleep(2)
        cursor = query.get('cursor',[''])[0]
        if cursor == 'empty-gap': return {'data':[],'next_cursor':'last','has_more':True}
        if cursor == 'last': return {'data':[{'type':'future_event','payload':{'ordinal':1}},{'type':'future_event','payload':{'ordinal':2}},{'event_id':'event_variant','type':'assistant','content':'revised payload'}],'next_cursor':None,'has_more':False}
        return {'data':[{'event_id':'event_user_'+sid,'type':'user','message':{'role':'user','content':[{'type':'text','text':'Synthetic task'}]}},{'event_id':'event_variant','type':'assistant','content':'initial payload'},{'event_id':'event_progress','type':'tool_progress','tool_use_id':'tool_fixture','status':'working'}],'next_cursor':'empty-gap','has_more':True}
    if path == '/v1/code/channels': return {'channels':[{'id':'chan_fixture','title':'Synthetic Duet'}],'next_cursor':None,'has_more':False}
    if path == '/v1/code/channels/chan_fixture':
        return {'id':'chan_fixture','messages':[{'id':'cmsg_fixture','body':'Synthetic Duet message','session_id':'cse_fixture_duet'}]}
    if path == '/v1/code/aibo/channels/chan_fixture/tasks':
        return {'tasks':[{'id':'task_fixture','status':'working','session_id':'cse_fixture_duet','url':'/v1/code/aibo/tasks/task_fixture'}],'has_more':False}
    if path == '/v1/code/aibo/tasks/task_fixture':
        return {'id':'task_fixture','type':'task','status':'working','session_id':'cse_fixture_duet','trigger_id':'trig_fixture','history':[{'id':'task_event_fixture','type':'status_change','status':'working'}]}
    if path == '/v1/code/triggers':
        return {'triggers':[{'id':'trig_fixture','type':'scheduled_trigger','schedule':'0 9 * * *','timezone':'Asia/Tokyo','session_id':'session_fixture_main'}],'next_cursor':None,'has_more':False}
    if path == '/v1/code/webhook-triggers': return {'triggers':[],'next_cursor':None,'has_more':False}
    if path.endswith('/projects_v2'): return {'projects':[{'id':'project_fixture','name':'Synthetic project'}],'total':1}
    if path == '/api/organizations/org_fixture/projects': return [{'id':'project_fixture','name':'Synthetic project'}]
    if path == '/api/organizations/org_fixture/projects/project_fixture': return {'id':'project_fixture','name':'Synthetic project','description':'Fixture content only'}
    if path == '/api/organizations/org_fixture/projects/project_fixture/docs': return {'documents':[{'id':'doc_fixture','content':'Synthetic project instructions.'}],'has_more':False}
    if path == '/api/organizations/org_fixture/projects/project_fixture/files':
        return {'files':[{'id':'file_fixture','file_name':'source.bin','download_url':'/api/organizations/org_fixture/projects/project_fixture/files/file_fixture'}],'has_more':False}
    if path in ['/api/frame/artifacts','/api/organizations/org_fixture/user_artifacts']:
        return {'artifacts':[{'id':'artifact_fixture','title':'Synthetic artifact','download_url':'/api/frame/artifacts/fixture_binary'}],'next_cursor':None,'has_more':False}
    if path in ['/api/frame/frames','/api/frame/frames/external','/api/frame/folders']:
        return {path.rsplit('/',1)[-1] if not path.endswith('/external') else 'frames':[],'next_cursor':None,'has_more':False}
    if path == '/v1/design/projects': return {'projects':[{'id':'design_fixture','name':'Synthetic design'}],'next_cursor':None,'has_more':False}
    if path == '/v1/design/org/received-projects': return {'projects':[],'next_cursor':None,'has_more':False}
    return None


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_): pass

    def send_bytes(self, status, data, mime='application/json', extra=None):
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        for k,v in (extra or {}).items(): self.send_header(k,v)
        self.end_headers()
        try:self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):pass

    def json(self, status, obj, extra=None):
        self.send_bytes(status,json.dumps(obj,ensure_ascii=False).encode('utf-8'),extra=extra)

    def do_POST(self): self.json(405,{'error':'Fixture accepts GET only'})
    do_PUT=do_POST
    do_PATCH=do_POST
    do_DELETE=do_POST

    def do_GET(self):
        port=self.server.server_address[1]
        if self.headers.get('Host') not in [f'127.0.0.1:{port}',f'localhost:{port}']:
            self.json(403,{'error':'Loopback host required'});return
        u=urlsplit(self.path);path=u.path;query=parse_qs(u.query)
        with LOCK:COUNTS[path]+=1;number=COUNTS[path]
        if path=='/__health':self.json(200,{'service':'Claude Export Suite synthetic fixture','network_proxy':False,'bind':'127.0.0.1','port':port});return
        if path=='/__stats':
            with LOCK:counts=dict(COUNTS)
            self.json(200,{'counts':counts});return
        static={'/':'index.html','/fixture-app.js':'app.js','/fixture.css':'fixture.css'}
        if path in static:
            p=ROOT/'fixtures'/static[path]
            self.send_bytes(200,p.read_bytes(),{'html':'text/html; charset=utf-8','js':'text/javascript; charset=utf-8','css':'text/css; charset=utf-8'}[p.suffix[1:]]);return
        if path=='/suite-core.js':
            source=fixture_source((ROOT/'src/core.cjs').read_text(encoding='utf-8'),port)
            self.send_bytes(200,('(()=>{const module={exports:{}};\n'+source+'\nwindow.FixtureCore=module.exports;})();').encode(), 'text/javascript; charset=utf-8');return
        if path=='/collector.fixture.js':
            origin=f'http://127.0.0.1:{port}'
            source=fixture_source((ROOT/'dist/claude-export-suite.user.js').read_text(encoding='utf-8'),port)
            source=source.replace('private local browser capture','SYNTHETIC local fixture').replace('Your conversations, together','SYNTHETIC FIXTURE · NO REAL ACCOUNT')
            source=source.replace("if (window.top !== window.self) return;",f"if (window.top !== window.self || location.origin !== {json.dumps(origin)}) return;")
            assert 'https://claude.ai' not in source
            self.send_bytes(200,source.encode(),'text/javascript; charset=utf-8');return
        if path.endswith('/session_fixture_auth/events'):self.json(401,{'error':'synthetic authentication failure'});return
        if path.endswith('/session_fixture_rate/events') and number==1:self.json(429,{'error':'synthetic rate limit'},{'Retry-After':'120'});return
        if path in ['/api/frame/artifacts/fixture_binary','/api/organizations/org_fixture/projects/project_fixture/files/file_fixture']:
            self.send_bytes(200,BINARY,'application/octet-stream');return
        value=sample(path,query)
        if value is None:self.json(404,{'error':'unknown synthetic route','path':path})
        else:self.json(200,value)


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--port',type=int,default=8769);args=parser.parse_args()
    server=ThreadingHTTPServer(('127.0.0.1',args.port),Handler)
    print(json.dumps({'ready':True,'url':f'http://127.0.0.1:{args.port}/','network_proxy':False}),flush=True)
    try:server.serve_forever()
    except KeyboardInterrupt:pass
    finally:server.server_close()
