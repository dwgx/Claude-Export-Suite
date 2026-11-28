#!/usr/bin/env python3
"""Fail-closed release allowlist and high-confidence secret checks (not a full DLP scanner)."""
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PUBLIC_FILES = tuple(sorted("""
.github/workflows/test.yml
.github/workflows/pages.yml
.gitattributes
.gitignore
archive.py
CHANGELOG.md
CONTRIBUTING.md
LICENSE
package.json
README.md
README.zh-CN.md
SECURITY.md
THIRD_PARTY_NOTICES.md
dist/claude-export-suite.user.js
docs/ARCHIVE.md
docs/pages.workflow.example.yml
docs/PROTOCOL.md
docs/RELEASING.md
docs/SECURITY.md
docs/TESTING.md
docs/USAGE.zh-CN.md
docs/USAGE.en.md
docs/PROTOCOL.zh-CN.md
docs/LICENSE.zh-CN.md
docs/RELEASING.zh-CN.md
docs/RESEARCH.md
fixtures/app.js
fixtures/fixture.css
fixtures/index.html
fixtures/server.py
site/index.html
site/style.css
site/zh-CN.html
src/collector-base.user.js
src/core.cjs
src/panel.css
src/views.cjs
src/catalog.cjs
src/dashboard.cjs
tests/test_archive.py
tests/test_collector.cjs
tests/test_core.cjs
tests/test_suite_archive.py
tests/test_views.cjs
tests/test_catalog.cjs
tests/test_dashboard.cjs
tests/test_verify_archive.py
tools/build.py
tools/build_site.py
tools/check_release.py
tools/package_release.py
""".strip().splitlines()))

RULES = {
    'api_key': rb'(?:sk-(?:ant-api[0-9]+-|proj-)[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|AKIA[A-Z0-9]{16})',
    'private_key': rb'-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----',
    'bearer_value': rb'(?i)\bbearer +[A-Za-z0-9._~-]{28,}',
    'private_library_url': rb'chatgpt\.com/library\?file_id=',
    'personal_absolute_path': rb'(?i)\b[A-Z]:[\\/]+(?:Users[\\/]+[^\\/\r\n ]+|Project[\\/]+Claude-Export-Suite|Claude[\\/]+duet-review)',
    'personal_email': rb'(?i)\b[A-Za-z0-9._%+-]+@(?:gmail|outlook|icloud|qq|hotmail)\.com\b',
    'live_session_id': rb'\b(?:session|cse|cmsg|org)_[0-9a-f]{24,}\b',
}

def git(*args):
    return subprocess.check_output(['git', '-C', str(ROOT), *args])

def staged_read(name):
    return git('show', ':' + name)

def source_read(name):
    p=ROOT/name
    if not p.is_file() or p.is_symlink() or not p.resolve().is_relative_to(ROOT):
        raise ValueError('Missing or non-regular allowlisted file: '+name)
    return p.read_bytes()

def verify(read):
    errors=[]
    content={}
    for name in PUBLIC_FILES:
        try:
            data=read(name); content[name]=data
        except (OSError,ValueError,subprocess.CalledProcessError) as exc:
            errors.append((name,'missing_or_unreadable'));continue
        if len(data)>2*1048576 or b'\x00' in data:
            errors.append((name,'unexpected_binary_or_size'))
        for key,pattern in RULES.items():
            if re.search(pattern,data):errors.append((name,key))
    if errors:return errors,{}
    def txt(n):return content[n].decode('utf-8').replace('\r\n','\n')
    src=txt('src/collector-base.user.js')
    core=txt('src/core.cjs'); views=txt('src/views.cjs');catalog=txt('src/catalog.cjs');dashboard=txt('src/dashboard.cjs');css=txt('src/panel.css')
    def embedded(t):return '(() => { const module = { exports: {} };\n'+t+'\nreturn module.exports; })()'
    expected=src.replace('__SUITE_CORE__',embedded(core)).replace('__SUITE_VIEWS__',embedded(views)).replace('__SUITE_CATALOG__',embedded(catalog)).replace('__SUITE_DASHBOARD__',embedded(dashboard)).replace('__PANEL_CSS__',json.dumps(css,ensure_ascii=False))
    built=txt('dist/claude-export-suite.user.js')
    if built!=expected:errors.append(('dist/claude-export-suite.user.js','stale_or_modified_build'))
    head=built.split('// ==/UserScript==',1)[0]
    if re.findall(r'^//\s*@match\s+(.+)$',head,re.M)!=['https://claude.ai/*']:
        errors.append(('dist/claude-export-suite.user.js','match_scope'))
    if re.findall(r'^//\s*@grant\s+(.+)$',head,re.M)!=['none']:
        errors.append(('dist/claude-export-suite.user.js','grant_scope'))
    if re.search(r'^//\s*@(?:require|connect|updateURL|downloadURL|resource)\b',head,re.M):
        errors.append(('dist/claude-export-suite.user.js','unexpected_external_metadata'))
    version=json.loads(txt('package.json'))['version']
    if not re.search(r'^//\s*@version\s+'+re.escape(version)+r'$',head,re.M):
        errors.append(('package.json','version_mismatch'))
    if 'MIT License' not in txt('LICENSE'):errors.append(('LICENSE','license_missing'))
    if 'private' not in txt('.gitignore') or 'verification/' not in txt('.gitignore'):
        errors.append(('.gitignore','private_exclusions_missing'))
    return errors,{'files':len(content),'bytes':sum(map(len,content.values())),'bundle_sha256':hashlib.sha256(content['dist/claude-export-suite.user.js']).hexdigest(),'version':version}

def main():
    ap=argparse.ArgumentParser();g=ap.add_mutually_exclusive_group();g.add_argument('--source',action='store_true');g.add_argument('--staged',action='store_true');g.add_argument('--list',action='store_true')
    opt=ap.parse_args()
    if opt.list:
        print('\n'.join(PUBLIC_FILES));return
    if opt.staged:
        entries=git('ls-files','--stage','-z').decode().split('\x00')
        modes={}
        for e in entries:
            if not e:continue
            metadata,name=e.split('\t',1)
            mode,oid,stage=metadata.split()
            if stage!='0' or mode not in {'100644','100755'}:raise SystemExit('Nonregular/unmerged staged path: '+name)
            modes[name]=mode
        if set(modes)!=set(PUBLIC_FILES):
            raise SystemExit('Staged allowlist mismatch: extra='+str(sorted(set(modes)-set(PUBLIC_FILES)))+' missing='+str(sorted(set(PUBLIC_FILES)-set(modes))))
    errors,stats=verify(staged_read if opt.staged else source_read)
    if errors:
        # Do not emit the matched secret or surrounding contents.
        for name,code in errors:print('BLOCK',name,code)
        raise SystemExit(1)
    print(json.dumps({'pass':True,'scope':'staged' if opt.staged else 'source',**stats},ensure_ascii=False))
if __name__=='__main__':main()
