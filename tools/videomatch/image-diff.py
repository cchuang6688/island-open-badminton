#!/usr/bin/env python3
"""Pixel difference of two screenshots (camera-check before/after): mean abs diff, share of pixels that differ,
and the mean distance between their edge maps (how far the court lines / bodies moved), in px."""
import json
import sys

import cv2
import numpy as np

a = cv2.imread(sys.argv[1]).astype(np.float32)
b = cv2.imread(sys.argv[2]).astype(np.float32)
d = np.abs(a - b).max(axis=2)
ea = cv2.Canny(a.astype(np.uint8), 60, 160) > 0
eb = cv2.Canny(b.astype(np.uint8), 60, 160) > 0
# chamfer distance: for every edge pixel of A, distance to the nearest edge pixel of B (and back)
dtb = cv2.distanceTransform((~eb).astype(np.uint8), cv2.DIST_L2, 5)
dta = cv2.distanceTransform((~ea).astype(np.uint8), cv2.DIST_L2, 5)
cham = np.concatenate([dtb[ea], dta[eb]])
out = {
    "meanAbsDiff": float(d.mean()),
    "pctPixelsDiffOver24": float((d > 24).mean() * 100),
    "edgeChamferMeanPx": float(cham.mean()),
    "edgeChamferP95Px": float(np.percentile(cham, 95)),
    "edgePixels": int(ea.sum()),
}
if len(sys.argv) > 3:
    vis = np.clip(d * 4, 0, 255).astype(np.uint8)
    cv2.imwrite(sys.argv[3], vis)
print(json.dumps(out))
