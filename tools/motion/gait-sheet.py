#!/usr/bin/env python3
"""Contact sheet from gait-probe.mjs shot frames: gait-sheet.py PREFIX TAG VIEW OUT.jpg [--every N] [--label TEXT]
Tiles PREFIX-TAG-VIEW-NN.jpg (centre crop) in time order with frame numbers; optional second PREFIX to stack
before / after rows: gait-sheet.py PREFIX_A,PREFIX_B TAG VIEW OUT.jpg --label base,r3"""
import sys, glob, re
import cv2
import numpy as np

pres = sys.argv[1].split(',')
tag, view, out = sys.argv[2], sys.argv[3], sys.argv[4]
every = 1
labels = [p.split('/')[-2] for p in pres]
if '--every' in sys.argv:
    every = int(sys.argv[sys.argv.index('--every') + 1])
if '--label' in sys.argv:
    labels = sys.argv[sys.argv.index('--label') + 1].split(',')
cw, ch = (300, 440) if view != 'tv' else (360, 300)
rows = []
for pre, lab in zip(pres, labels):
    files = sorted(glob.glob(f'{pre}-{tag}-{view}-*.jpg'), key=lambda f: int(re.findall(r'-(\d+)\.jpg$', f)[0]))[::every]
    tiles = []
    for f in files:
        im = cv2.imread(f)
        h, w = im.shape[:2]
        y0 = max(0, h // 2 - ch // 2 - (20 if view != 'tv' else 0))
        x0 = w // 2 - cw // 2
        t = im[y0:y0 + ch, x0:x0 + cw].copy()
        n = re.findall(r'-(\d+)\.jpg$', f)[0]
        cv2.putText(t, f'{lab} #{n}', (6, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 0, 0), 3)
        cv2.putText(t, f'{lab} #{n}', (6, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 1)
        tiles.append(t)
    if not tiles:
        continue
    per = 12
    lines = []
    for i in range(0, len(tiles), per):
        chunk = tiles[i:i + per]
        while len(chunk) < per:
            chunk.append(np.full_like(tiles[0], 255))
        lines.append(np.hstack(chunk))
    rows.append(np.vstack(lines))
sheet = np.vstack(rows)
scale = min(1.0, 3600 / sheet.shape[1])
sheet = cv2.resize(sheet, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
cv2.imwrite(out, sheet, [cv2.IMWRITE_JPEG_QUALITY, 85])
print(out, sheet.shape)
