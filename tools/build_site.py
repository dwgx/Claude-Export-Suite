#!/usr/bin/env python3
"""Build a static install/docs site. No network or deployment operations."""
from pathlib import Path
import hashlib
import json
import shutil
from check_release import ROOT, verify, source_read

def main():
    errors,stats=verify(source_read)
    if errors:raise SystemExit('Source release gate failed; run tools/check_release.py')
    out=ROOT/'site-dist'
    if out.is_symlink():raise SystemExit('Unexpected site output symlink')
    out.mkdir(exist_ok=True)
    sources={
        'index.html':'site/index.html','zh-CN.html':'site/zh-CN.html','style.css':'site/style.css',
        'claude-export-suite.user.js':'dist/claude-export-suite.user.js',
        'USAGE.zh-CN.md':'docs/USAGE.zh-CN.md','USAGE.en.md':'docs/USAGE.en.md','PROTOCOL.md':'docs/PROTOCOL.md','PROTOCOL.zh-CN.md':'docs/PROTOCOL.zh-CN.md',
        'SECURITY.md':'docs/SECURITY.md','LICENSE':'LICENSE',
    }
    allowed=set(sources)|{'SHA256SUMS','version.json','.nojekyll'}
    if any(p.name not in allowed or p.is_symlink() or not p.is_file() for p in out.iterdir()):
        raise SystemExit('Unexpected file in site-dist; preserve and inspect it before rebuilding')
    for name,source in sources.items():shutil.copyfile(ROOT/source,out/name)
    (out/'.nojekyll').write_bytes(b'')
    (out/'version.json').write_text(json.dumps({'version':stats['version'],'status':'preview','userscript_sha256':stats['bundle_sha256']},indent=2)+'\n',encoding='utf-8',newline='\n')
    members=[p for p in sorted(out.iterdir()) if p.name!='SHA256SUMS']
    (out/'SHA256SUMS').write_text(''.join(hashlib.sha256(p.read_bytes()).hexdigest()+'  '+p.name+'\n' for p in members),encoding='utf-8',newline='\n')
    print(json.dumps({'site':str(out.relative_to(ROOT)),'files':len(members)+1,'deployed':False,'script_sha256':stats['bundle_sha256']}))
if __name__=='__main__':main()
