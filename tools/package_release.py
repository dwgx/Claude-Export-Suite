#!/usr/bin/env python3
"""Build local, source-only preview packages from the reviewed allowlist."""
import argparse
import hashlib
import json
import zipfile
from pathlib import Path
from check_release import ROOT, PUBLIC_FILES, source_read, verify, git

def sha(data): return hashlib.sha256(data).hexdigest()

def package(path, members):
    names=set(members)
    if 'SHA256SUMS' in names:raise ValueError('Reserved manifest name')
    content={n:members[n] for n in sorted(names)}
    content['SHA256SUMS']=''.join(sha(data)+'  '+name+'\n' for name,data in content.items()).encode()
    with zipfile.ZipFile(path,'x',compression=zipfile.ZIP_DEFLATED,compresslevel=6) as z:
        for name,data in sorted(content.items()):
            i=zipfile.ZipInfo(name,date_time=(1980,1,1,0,0,0))
            i.compress_type=zipfile.ZIP_DEFLATED
            i.external_attr=0o100644<<16
            z.writestr(i,data)
    with zipfile.ZipFile(path) as z:
        assert z.testzip() is None
        assert set(z.namelist())==set(content)
        for name,data in content.items():assert z.read(name)==data

def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--committed',action='store_true',help='Package exact verified HEAD blobs, not the working tree')
    args=ap.parse_args()
    commit=None
    read=source_read
    if args.committed:
        commit=git('rev-parse','HEAD').decode().strip()
        tree=git('ls-tree','-r','--full-tree','-z',commit).decode().split('\x00')
        names={}
        for entry in tree:
            if not entry:continue
            meta,name=entry.split('\t',1)
            mode,kind,_=meta.split()
            if mode not in ('100644','100755') or kind!='blob':raise SystemExit('Nonregular committed path')
            names[name]=mode
        if set(names)!=set(PUBLIC_FILES):raise SystemExit('Committed tree does not match release allowlist')
        read=lambda name:git('show',commit+':'+name)
    errors,stats=verify(read)
    if errors:raise SystemExit('Source gate failed; run tools/check_release.py --source')
    version=stats['version']
    parent=ROOT/'release-dist'
    if parent.is_symlink():raise SystemExit('Unexpected release output link')
    parent.mkdir(exist_ok=True)
    out=parent/('v'+version)
    out.mkdir(exist_ok=False)
    source={name:read(name) for name in PUBLIC_FILES}
    install={
        'claude-export-suite.user.js':source['dist/claude-export-suite.user.js'],
        'archive.py':source['archive.py'],
        'README.en.md':source['docs/USAGE.en.md'],
        'README.zh-CN.md':source['docs/USAGE.zh-CN.md'],
        'PROTOCOL.md':source['docs/PROTOCOL.md'],
        'PROTOCOL.zh-CN.md':source['docs/PROTOCOL.zh-CN.md'],
        'SECURITY.md':source['docs/SECURITY.md'],
        'LICENSE':source['LICENSE'],
    }
    package(out/f'Claude-Export-Suite-v{version}-source.zip',source)
    package(out/f'Claude-Export-Suite-v{version}-portable.zip',install)
    (out/'claude-export-suite.user.js').write_bytes(install['claude-export-suite.user.js'])
    manifest={p.name:{'sha256':sha(p.read_bytes()),'bytes':p.stat().st_size} for p in sorted(out.iterdir())}
    (out/'release-manifest.json').write_text(json.dumps({'version':version,'status':'preview','published':False,'source_commit':commit,'source':'git_commit' if commit else 'working_tree','files':manifest},indent=2)+'\n',encoding='utf-8',newline='\n')
    print(json.dumps({'output':str(out.relative_to(ROOT)),'files':manifest,'source_commit':commit,'published':False}))
if __name__=='__main__':main()
