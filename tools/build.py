#!/usr/bin/env python3
"""Deterministic, offline userscript build; standard library only."""
from pathlib import Path
import hashlib
import json

ROOT = Path(__file__).resolve().parents[1]
core = (ROOT / 'src/core.cjs').read_text(encoding='utf-8')
css = (ROOT / 'src/panel.css').read_text(encoding='utf-8')
views = (ROOT / 'src/views.cjs').read_text(encoding='utf-8')
catalog = (ROOT / 'src/catalog.cjs').read_text(encoding='utf-8')
dashboard = (ROOT / 'src/dashboard.cjs').read_text(encoding='utf-8')
source = (ROOT / 'src/collector-base.user.js').read_text(encoding='utf-8')
assert source.count('__SUITE_CORE__') == 1
assert source.count('__PANEL_CSS__') == 1
assert source.count('__SUITE_VIEWS__') == 1
assert source.count('__SUITE_CATALOG__') == 1
assert source.count('__SUITE_DASHBOARD__') == 1
bundle = source.replace('__SUITE_CORE__', '(() => { const module = { exports: {} };\n' + core + '\nreturn module.exports; })()')
bundle = bundle.replace('__SUITE_VIEWS__', '(() => { const module = { exports: {} };\n' + views + '\nreturn module.exports; })()')
bundle = bundle.replace('__SUITE_CATALOG__', '(() => { const module = { exports: {} };\n' + catalog + '\nreturn module.exports; })()')
bundle = bundle.replace('__SUITE_DASHBOARD__', '(() => { const module = { exports: {} };\n' + dashboard + '\nreturn module.exports; })()')
bundle = bundle.replace('__PANEL_CSS__', json.dumps(css, ensure_ascii=False))
assert '__SUITE_CORE__' not in bundle and '__PANEL_CSS__' not in bundle
destination = ROOT / 'dist/claude-export-suite.user.js'
destination.parent.mkdir(exist_ok=True)
destination.write_text(bundle, encoding='utf-8', newline='\n')
print(json.dumps({'output': str(destination.relative_to(ROOT)), 'bytes': destination.stat().st_size,
                  'sha256': hashlib.sha256(destination.read_bytes()).hexdigest()}))
