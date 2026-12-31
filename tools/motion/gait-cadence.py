#!/usr/bin/env python3
"""Running cadence / step attribution (run-fix3) from gait-probe.mjs recordings (needs the lSrc / rSrc columns).

usage: gait-cadence.py PREFIX[,PREFIX...] [PREFIX[,...] ...] [--label A B ...] [--json out.json]

Per landing of a foot while the player is in the 'run' state (leg IK on), attributed to what launched that step
(pattern = FootworkPlanner step, free = reactive free-running step, n4 = N4 predictive re-plant, n4plan = a pattern
step taken early by N4, slip = N4 slip re-plant, catchup = M3 catch-up, other) and to a speed band:
  interval   time since the previous landing of either foot (s)        -> cadence = 1 / interval
  swing      this step's air time (s)
  stance     the previous stance of this foot (landing to lift-off, s)
  flight     share of the last interval with both feet in the air
  len        distance from the previous landing point (either foot) to this one (m)
  kneeTD / kneeMid / kneeTO   knee flexion of the stance that starts with this landing at touch-down,
                              mid-stance and toe-off (deg, 0 = straight)
  hipH       hip height / straight-leg hip height (thigh + shank + ankle) at mid-stance
"""
import importlib.util
import json
import os
import sys

import numpy as np

_spec = importlib.util.spec_from_file_location('ga', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'gait-analyze.py'))
ga = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ga)
HZ = ga.HZ
SRC = {0: 'other', 1: 'pattern', 2: 'free', 3: 'n4', 4: 'n4plan', 5: 'catchup', 6: 'lunge', 9: 'n2lunge', 10: 'slip'}
BANDS = [('<2', 0, 2), ('2-3', 2, 3), ('3-4', 3, 4), ('>=4', 4, 99)]


def load_pooled(prefixes):
    Ds = []
    for k, p in enumerate(prefixes.split(',')):
        meta, D, _ = ga.load(p)
        D = dict(D)
        D['pid'] = D['pid'] + 10 * k
        Ds.append(D)
    return {c: np.concatenate([d[c] for d in Ds]) for c in Ds[0]}


def legq(D, s, i):
    hip, knee, ank = (np.array([D[s + n + '_x'][i], D[s + n + '_y'][i], D[s + n + '_z'][i]]) for n in ('Hip', 'Knee', 'Ankle'))
    a, b = knee - hip, ank - knee
    c = np.dot(a, b) / max(1e-9, np.linalg.norm(a) * np.linalg.norm(b))
    L = np.linalg.norm(a) + np.linalg.norm(b)
    return float(np.degrees(np.arccos(np.clip(c, -1, 1)))), hip[1], L


def analyze(prefix):
    D = load_pooled(prefix)
    groups = ga.per_player_frames(D)
    run = (D['state'] == 1) & (D['legIkBlend'] > 0.5)
    sp = D['speed']
    recs = []
    for pid, (idx, cons) in groups.items():
        st = {s: D[s + 'Step'][idx] > 0.5 for s in 'lr'}
        ev = []
        for s in 'lr':
            ev += [(e, s) for e in np.where(st[s][:-1] & ~st[s][1:])[0] + 1]
        ev.sort()
        lifts = {s: np.where(~st[s][:-1] & st[s][1:])[0] + 1 for s in 'lr'}
        lands = {s: np.array([e for e, q in ev if q == s]) for s in 'lr'}
        for (a, sa), (b, sb) in zip(ev[:-1], ev[1:]):
            if not (run[idx[a:b + 1]].all() and cons[a + 1:b + 1].all() and (b - a) / HZ < 0.8):
                continue
            gi = idx[b]
            r = {'src': SRC.get(int(D[sb + 'Src'][gi]), 'other'), 'speed': float(sp[gi]), 'interval': (b - a) / HZ,
                 'len': float(np.hypot(D[sb + 'AncX'][gi] - D[sa + 'AncX'][idx[a]], D[sb + 'AncZ'][gi] - D[sa + 'AncZ'][idx[a]])),
                 'pattern': int(D['pattern'][gi])}
            # flight share of the interval
            both = st['l'][a:b] & st['r'][a:b]
            r['flight'] = float(both.mean())
            # this step's swing time
            lf = lifts[sb][lifts[sb] < b]
            r['swing'] = (b - lf[-1]) / HZ if len(lf) and b - lf[-1] < 0.6 * HZ else np.nan
            # previous stance of this foot (its landing before lift lf[-1])
            if len(lf):
                pl = lands[sb][lands[sb] < lf[-1]]
                r['stance'] = (lf[-1] - pl[-1]) / HZ if len(pl) and lf[-1] - pl[-1] < 0.8 * HZ and run[idx[pl[-1]]] else np.nan
            else:
                r['stance'] = np.nan
            # the stance this landing starts: knee at TD / mid / TO, hip height at mid
            nl = lifts[sb][lifts[sb] > b]
            if len(nl) and nl[0] - b < 0.8 * HZ and cons[b + 1:nl[0] + 1].all() and run[idx[b:nl[0]]].all():
                m = (b + nl[0]) // 2
                r['kneeTD'] = legq(D, sb, idx[b])[0]
                k, hy, L = legq(D, sb, idx[m])
                r['kneeMid'] = k
                r['hipH'] = float(hy / (L + 0.056 * 1.0))
                r['kneeTO'] = legq(D, sb, idx[nl[0] - 1])[0]
                r['nextStance'] = (nl[0] - b) / HZ
                # ankle ahead of its hip along the travel direction at touch-down and toe-off (m, + ahead)
                for key, fi in (('aheadTD', idx[b]), ('aheadTO', idx[nl[0] - 1])):
                    vx, vz = D['lvx'][fi], D['lvz'][fi]
                    fy = D['facingYaw'][fi]
                    wx = vx * np.cos(fy) + vz * np.sin(fy)
                    wz = -vx * np.sin(fy) + vz * np.cos(fy)
                    n = np.hypot(wx, wz)
                    r[key] = float(((D[sb + 'Ankle_x'][fi] - D[sb + 'Hip_x'][fi]) * wx + (D[sb + 'Ankle_z'][fi] - D[sb + 'Hip_z'][fi]) * wz) / n) if n > 0.3 else np.nan
            recs.append(r)
    return recs


def summarize(recs):
    def med(rs, k):
        v = [r[k] for r in rs if k in r and np.isfinite(r[k])]
        return round(float(np.median(v)), 3) if v else None

    keys = ['interval', 'swing', 'stance', 'nextStance', 'flight', 'len', 'kneeTD', 'kneeMid', 'kneeTO', 'hipH', 'aheadTD', 'aheadTO']
    out = {'n': len(recs), 'all': {k: med(recs, k) for k in keys}}
    out['all']['cadence'] = round(1 / out['all']['interval'], 2) if out['all']['interval'] else None
    out['srcShare'] = {s: round(sum(r['src'] == s for r in recs) / max(1, len(recs)), 3) for s in sorted({r['src'] for r in recs})}
    for name, lo, hi in BANDS:
        rb = [r for r in recs if lo <= r['speed'] < hi]
        if not rb:
            continue
        o = {'n': len(rb), **{k: med(rb, k) for k in keys}}
        o['cadence'] = round(1 / o['interval'], 2) if o['interval'] else None
        o['src'] = {}
        for s in sorted({r['src'] for r in rb}):
            rs = [r for r in rb if r['src'] == s]
            o['src'][s] = {'n': len(rs), 'interval': med(rs, 'interval'), 'len': med(rs, 'len'), 'swing': med(rs, 'swing')}
        out['band ' + name] = o
    out['bySrc'] = {}
    for s in sorted({r['src'] for r in recs}):
        rs = [r for r in recs if r['src'] == s]
        out['bySrc'][s] = {'n': len(rs), **{k: med(rs, k) for k in ('interval', 'swing', 'len', 'speed', 'kneeMid')}}
    return out


def main():
    a = sys.argv[1:]
    js = None
    if '--json' in a:
        i = a.index('--json')
        js = a[i + 1]
        del a[i:i + 2]
    labels = None
    if '--label' in a:
        i = a.index('--label')
        labels = a[i + 1:]
        a = a[:i]
    res = {}
    for k, p in enumerate(a):
        lab = labels[k] if labels and k < len(labels) else p
        res[lab] = summarize(analyze(p))
    if js:
        json.dump(res, open(js, 'w'), indent=1)
    for lab, o in res.items():
        print(f'== {lab}  steps {o["n"]}  src {o["srcShare"]}')
        print('   all  ', o['all'])
        for name, _, _ in BANDS:
            b = o.get('band ' + name)
            if b:
                src = ' '.join(f'{s}:{v["n"]}/{v["interval"]}s/{v["len"]}m' for s, v in b['src'].items())
                print(f'   {name:4s} n={b["n"]} cad={b["cadence"]} iv={b["interval"]} len={b["len"]} sw={b["swing"]} st={b["nextStance"]} '
                      f'fl={b["flight"]} ahead TD/TO={b["aheadTD"]}/{b["aheadTO"]} knee TD/mid/TO={b["kneeTD"]}/{b["kneeMid"]}/{b["kneeTO"]} hipH={b["hipH"]} | {src}')


if __name__ == '__main__':
    main()
