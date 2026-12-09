#!/usr/bin/env python3
"""Construit public/i18n.js (version anglaise) à partir de engine.js, en.json (textes) et nouns.json (pluriels).
Usage : python3 scripts/i18n/build.py
Dans en.json, {0}, {1}… marquent les parties variables (nombres, noms…), dans le même ordre qu'en français."""
import json, os, re
here = os.path.dirname(os.path.abspath(__file__))
root = os.path.dirname(os.path.dirname(here))
en = json.load(open(os.path.join(here, 'en.json'), encoding='utf8'))
nouns = json.load(open(os.path.join(here, 'nouns.json'), encoding='utf8'))
x, p = {}, {}
for fr, tr in en.items():
    if not tr: continue
    if tr == fr and not re.search(r'\{\d+\}', fr): continue  # un motif identique sert quand même : ses parties variables sont traduites
    (p if re.search(r'\{\d+\}', fr) else x)[re.sub(r'\s+', ' ', fr).strip()] = tr
# les motifs les plus longs (les plus précis) d'abord
p = dict(sorted(p.items(), key=lambda kv: -len(re.sub(r'\{\d+\}', '', kv[0]))))
data = 'var DATA = ' + json.dumps({'x': x, 'p': p, 'n': nouns}, ensure_ascii=False, separators=(',', ':')) + ';'
src = open(os.path.join(here, 'engine.js'), encoding='utf8').read().replace('/*__DATA__*/', data)
open(os.path.join(root, 'public', 'i18n.js'), 'w', encoding='utf8').write(src)
print(f'public/i18n.js : {len(x)} textes, {len(p)} motifs, {len(nouns)} pluriels')
