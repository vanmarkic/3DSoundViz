#!/usr/bin/env python3
"""Build the 3DSV Send Max for Live audio effect (.amxd) and its zip for the site.

.amxd layout (as read by Ableton's maxdevtools): chunks of 4-byte tag + little-endian uint32 size + data:
  ampf (4 bytes: 'aaaa' = audio effect) · meta (4 bytes) · ptch (patcher JSON, null-terminated).
Run: python3 tools/m4l/build_amxd.py   → public/m4l/3DSoundViz-M4L.zip
"""
import json, os, shutil, struct, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', '..', 'public', 'm4l')

boxes, lines = [], []
def box(i, text, ins, outs, x, y, w=120, cls='newobj', otypes=None, pres=None, **extra):
    b = {'id': f'obj-{i}', 'maxclass': cls, 'numinlets': ins, 'numoutlets': outs,
         'patching_rect': [x, y, w, 22], 'text': text}
    if otypes is not None: b['outlettype'] = otypes
    if pres: b['presentation'] = 1; b['presentation_rect'] = pres
    b.update(extra)
    boxes.append({'box': b})
def line(a, ao, b, bi):
    lines.append({'patchline': {'source': [f'obj-{a}', ao], 'destination': [f'obj-{b}', bi]}})

S = ['signal']
box(1, 'plugin~', 1, 2, 20, 20, otypes=S * 2)
box(2, 'plugout~', 2, 2, 20, 420, otypes=S * 2)
line(1, 0, 2, 0); line(1, 1, 2, 1)
# band split per channel: low < 150 Hz < mid < 2500 Hz < high
box(3, 'cross~ 150', 2, 2, 20, 70, otypes=S * 2); box(4, 'cross~ 2500', 2, 2, 100, 110, otypes=S * 2)
box(5, 'cross~ 150', 2, 2, 240, 70, otypes=S * 2); box(6, 'cross~ 2500', 2, 2, 320, 110, otypes=S * 2)
line(1, 0, 3, 0); line(3, 1, 4, 0)
line(1, 1, 5, 0); line(5, 1, 6, 0)
# side = (L - R) / 2
box(7, '-~', 2, 1, 460, 70, w=40, otypes=S); box(8, '*~ 0.5', 2, 1, 460, 110, w=50, otypes=S)
line(1, 0, 7, 0); line(1, 1, 7, 1); line(7, 0, 8, 0)
# 7 RMS meters → snapshots: lowL lowR midL midR highL highR side
sources = [(3, 0), (5, 0), (4, 0), (6, 0), (4, 1), (6, 1), (8, 0)]
for k, (o, out) in enumerate(sources):
    box(9 + k, 'average~ 2048 rms', 2, 1, 20 + k * 90, 170, w=85, otypes=S)
    box(16 + k, 'snapshot~ 33', 2, 1, 20 + k * 90, 210, w=85, otypes=['float'])
    line(o, out, 9 + k, 0); line(9 + k, 0, 16 + k, 0)
box(23, 'pack f f f f f f f', 7, 1, 20, 260, w=600, otypes=[''])
for k in range(7): line(16 + k, 0, 23, k)
box(24, 'prepend frame', 1, 1, 20, 300, otypes=[''])
line(23, 0, 24, 0)
box(25, 'node.script 3dsv-bridge.js @autostart 1 @watch 0', 1, 2, 20, 340, w=300, otypes=['', ''])
line(24, 0, 25, 0)
box(26, 'route status ready', 3, 3, 20, 380, w=110, otypes=['', '', ''])
box(27, 'prepend set', 1, 1, 120, 380, w=80, otypes=[''])
line(25, 0, 26, 0); line(26, 0, 27, 0)
box(28, 'starting…', 2, 1, 220, 380, w=240, cls='message', otypes=[''], pres=[8, 52, 244, 22])
line(27, 0, 28, 0)
# track name → bridge (updates on rename)
box(29, 'live.thisdevice', 1, 3, 500, 20, otypes=['bang', 'int', 'int'])
box(30, 't b b', 1, 2, 500, 60, w=50, otypes=['bang', 'bang'])
box(31, 'path this_device canonical_parent', 2, 1, 500, 100, w=210, cls='message', otypes=[''])
box(32, 'live.path', 1, 3, 500, 140, otypes=['', '', ''])
box(33, 'property name', 2, 1, 620, 100, w=90, cls='message', otypes=[''])
box(34, 'live.observer', 2, 2, 600, 180, otypes=['', ''])
box(35, 'prepend name', 1, 1, 600, 220, w=90, otypes=[''])
line(29, 0, 30, 0); line(30, 1, 33, 0); line(30, 0, 31, 0)
line(33, 0, 34, 0); line(31, 0, 32, 0)
# the script asks for the name once it is running (the load-time bang comes before Node is up)
line(26, 1, 30, 0); line(32, 0, 34, 1); line(34, 0, 35, 0); line(35, 0, 25, 0)
box(36, '3DSoundViz Send', 1, 0, 500, 300, w=200, cls='comment', pres=[8, 6, 244, 20], fontsize=13.0)
box(37, 'Sends this track to the 3DSoundViz app (Stems → Ableton).', 1, 0, 500, 330, w=250, cls='comment',
    pres=[8, 26, 244, 20], fontsize=9.0)

patcher = {'patcher': {
    'fileversion': 1,
    'appversion': {'major': 8, 'minor': 6, 'revision': 0, 'architecture': 'x64', 'modernui': 1},
    'classnamespace': 'box', 'rect': [80, 80, 900, 520], 'openinpresentation': 1,
    'default_fontsize': 10.0, 'default_fontface': 0, 'default_fontname': 'Arial Bold',
    'gridonopen': 1, 'gridsize': [8.0, 8.0], 'devicewidth': 260.0,
    'description': '3DSoundViz: per-track analysis sent to the browser app over ws://127.0.0.1:7401',
    'boxes': boxes, 'lines': lines,
    'dependency_cache': [{'name': '3dsv-bridge.js', 'type': 'TEXT', 'implicit': 1}],
    'latency': 0, 'is_mpe': 0, 'minimum_live_version': '', 'minimum_max_version': '', 'platform_compatibility': 0,
    'autosave': 0
}}

def chunk(tag, data):
    return tag.encode('ascii') + struct.pack('<I', len(data)) + data

ptch = json.dumps(patcher, indent=1).encode('utf-8') + b'\x00'
amxd = chunk('ampf', b'aaaa') + chunk('meta', b'\x00\x00\x00\x00') + chunk('ptch', ptch)

os.makedirs(OUT, exist_ok=True)
stage = os.path.join(OUT, '3DSoundViz-M4L')
shutil.rmtree(stage, ignore_errors=True); os.makedirs(stage)
open(os.path.join(stage, '3DSV Send.amxd'), 'wb').write(amxd)
shutil.copy(os.path.join(HERE, '3dsv-bridge.js'), stage)
shutil.copy(os.path.join(HERE, 'LISEZMOI.txt'), stage)
zp = os.path.join(OUT, '3DSoundViz-M4L.zip')
with zipfile.ZipFile(zp, 'w', zipfile.ZIP_DEFLATED) as z:
    for f in sorted(os.listdir(stage)): z.write(os.path.join(stage, f), f'3DSoundViz-M4L/{f}')
shutil.rmtree(stage)
print('wrote', zp, os.path.getsize(zp), 'bytes')
