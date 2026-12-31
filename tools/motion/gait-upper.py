#!/usr/bin/env python3
"""Running gait round 2 (r3b) metrics from gait-probe.mjs recordings: upper body, stride, push-off.

usage: gait-upper.py PROBE_PREFIX[,PREFIX...] [PROBE_PREFIX[,...] ...] [--label NAME ...] [--json out.json]
(comma-joined prefixes are pooled into one column, e.g. MS / WS / MD and two seeds of one build)

Over 'run' frames with the leg IK on (legIkBlend > 0.5), split into speed bands (all / >= 2 m/s):
  racket arm   : wrist and racket-tip height relative to the right shoulder (m), share of frames with the
                 racket tip above the shoulder (head up) and above shoulder - 0.25 m (the N5 ready rule)
  free arm     : per right-foot gait cycle: upper-arm sagittal swing range (deg), elbow flexion range
                 (deg, 0 = straight), correlation of the arm swing with the right thigh (contralateral +)
  trunk        : per cycle: pelvis-line yaw range, shoulder-line yaw range (deg, both relative to the
                 facing), correlation of the two (counter-rotation < 0)
  steps        : per landing while running: step length = landing ankle to the other planted ankle, along
                 the travel direction and total (m); interval between landings (s); lateral width (m)
  push-off     : knee flexion at lift-off and its minimum over the last 30 % of the stance (deg), foot
                 pitch at lift-off (toe down +, deg: heel rise), swing-knee peak flexion (deg)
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


def yaw_of(v):
    return np.arctan2(v[:, 0], v[:, 2])


def med(v):
    v = [x for x in v if np.isfinite(x)]
    return round(float(np.median(v)), 3) if v else None


def q(v, p):
    v = np.asarray([x for x in v if np.isfinite(x)])
    return round(float(np.quantile(v, p)), 3) if len(v) else None


def load_pooled(prefixes):
    """several recordings as one: columns concatenated, pid offset per file (frames never join across files)"""
    Ds, rows = [], 0
    for k, p in enumerate(prefixes.split(',')):
        meta, D, _ = ga.load(p)
        D = dict(D)
        D['pid'] = D['pid'] + 10 * k
        Ds.append(D)
        rows += meta['rows']
    return rows, {c: np.concatenate([d[c] for d in Ds]) for c in Ds[0]}


def analyze(prefix):
    rows, D = load_pooled(prefix)
    groups = ga.per_player_frames(D)
    run = (D['state'] == 1) & (D['legIkBlend'] > 0.5)
    out = {'prefix': prefix, 'rows': rows, 'runFrames': int(run.sum())}
    sp = D['speed']
    # racket arm
    for band, m in (('all', run), ('fast', run & (sp >= 2.0))):
        idx = np.where(m)[0]
        if len(idx) < 20:
            continue
        shy = D['rShoulder_y'][idx]
        wy = D['rWrist_y'][idx] - shy
        ty = D['racketTip_y'][idx] - shy
        # wrist forward of the chest along the facing
        fy = D['facingYaw'][idx]
        fwd = np.stack([np.sin(fy), np.cos(fy)], 1)
        wf = (D['rWrist_x'][idx] - D['chest_x'][idx]) * fwd[:, 0] + (D['rWrist_z'][idx] - D['chest_z'][idx]) * fwd[:, 1]
        lh = D['lHand_y'][idx] - D['pelvis_y'][idx]
        out['racket_' + band] = {
            'wristRelShoulder_p50': q(wy, 0.5), 'tipRelShoulder_p50': q(ty, 0.5),
            'tipAboveShoulder': round(float(np.mean(ty >= 0)), 3), 'tipAboveShoulderMinus25': round(float(np.mean(ty >= -0.25)), 3),
            'wristFwdOfChest_p50': q(wf, 0.5), 'lHandRelPelvis_p50': q(lh, 0.5), 'frames': int(len(idx)),
        }
    # per-cycle free arm / trunk
    cyc = {'all': {}, 'fast': {}}
    for pid, g in groups.items():
        for cidx in ga.gait_cycles(D, g, 'r'):
            band = 'fast' if np.median(sp[cidx]) >= 2.0 else 'slow'
            K = ga.kinematics(D, cidx)
            sh, el, ha = (ga.vec(D, j, cidx) for j in ('lShoulder', 'lElbow', 'lHand'))
            elb = ga.angle_between(el - sh, ha - el)
            fy = D['facingYaw'][cidx]
            fwd3 = np.stack([np.sin(fy), np.zeros_like(fy), np.cos(fy)], 1)
            ua = el - sh
            uaSw = np.degrees(np.arctan2(np.sum(ua * fwd3, 1), -ua[:, 1]))
            pl = ga.vec(D, 'lHip', cidx) - ga.vec(D, 'rHip', cidx)
            sl = ga.vec(D, 'lShoulder', cidx) - ga.vec(D, 'rShoulder', cidx)
            py = np.degrees(ga.wrap(yaw_of(pl) - fy))
            syw = np.degrees(ga.wrap(yaw_of(sl) - fy))
            rec = {
                'upperArmRange': float(uaSw.max() - uaSw.min()),
                'armSwingRange': float(K['lArmSwing'].max() - K['lArmSwing'].min()),
                'elbowRange': float(elb.max() - elb.min()), 'elbowMin': float(elb.min()), 'elbowMax': float(elb.max()),
                'armVsRThighCorr': float(np.corrcoef(uaSw, K['rThigh'])[0, 1]) if np.std(uaSw) > 0.3 and np.std(K['rThigh']) > 0.3 else np.nan,
                'pelvisYawRange': float(py.max() - py.min()), 'shoulderYawRange': float(syw.max() - syw.min()),
                'twistRange': float((syw - py).max() - (syw - py).min()),
                'counterRotCorr': float(np.corrcoef(py, syw)[0, 1]) if np.std(py) > 0.2 and np.std(syw) > 0.2 else np.nan,
                'stride': float(np.hypot(D['px'][cidx[-1]] - D['px'][cidx[0]], D['pz'][cidx[-1]] - D['pz'][cidx[0]])),
                'kneeSwingMax': float(K['rKnee'][D['rStep'][cidx] > 0.5].max()) if (D['rStep'][cidx] > 0.5).any() else np.nan,
            }
            for b in ('all', band):
                if b not in cyc:
                    continue
                for k, v in rec.items():
                    cyc[b].setdefault(k, []).append(v)
    for b, rec in cyc.items():
        if rec:
            out['cycle_' + b] = {'n': len(rec['stride']), **{k: med(v) for k, v in rec.items()}}
    # steps and push-off (per foot event)
    steps = {'all': [], 'fast': [], 'fwd': []}
    push = {'all': [], 'fast': [], 'fwd': []}
    fwdrun = (sp >= 2.5) & (np.abs(D['lvz']) > 0.8 * sp)

    def bands(i):
        return ['all'] + (['fast'] if sp[i] >= 2.0 else []) + (['fwd'] if fwdrun[i] else [])
    for pid, (idx, cons) in groups.items():
        K = None
        for s, o in (('l', 'r'), ('r', 'l')):
            st = D[s + 'Step'][idx] > 0.5
            ost = D[o + 'Step'][idx] > 0.5
            rn = run[idx]
            lands = np.where(st[:-1] & ~st[1:])[0] + 1
            lifts = np.where(~st[:-1] & st[1:])[0] + 1
            for a in lands:
                if not rn[a] or ost[a] or not cons[max(1, a - 2):a + 1].all():
                    continue
                dx = D[s + 'AncX'][idx[a]] - D[o + 'AncX'][idx[a]]
                dz = D[s + 'AncZ'][idx[a]] - D[o + 'AncZ'][idx[a]]
                v = np.array([D['px'][idx[a]] - D['px'][idx[max(0, a - 24)]], D['pz'][idx[a]] - D['pz'][idx[max(0, a - 24)]]])
                vn = np.linalg.norm(v)
                along = (dx * v[0] + dz * v[1]) / vn if vn > 1e-3 else np.nan
                width = abs(dx * v[1] - dz * v[0]) / vn if vn > 1e-3 else np.nan
                # landing ankle ahead of its hip along the travel direction (m)
                ahead = ((D[s + 'Ankle_x'][idx[a]] - D[s + 'Hip_x'][idx[a]]) * v[0] + (D[s + 'Ankle_z'][idx[a]] - D[s + 'Hip_z'][idx[a]]) * v[1]) / vn if vn > 1e-3 else np.nan
                rec = {'len': float(np.hypot(dx, dz)), 'along': float(along), 'width': float(width), 'speed': float(sp[idx[a]]), 'landAhead': float(ahead)}
                for b in bands(idx[a]):
                    steps[b].append(rec)
            for a in lifts:
                # stance before this lift-off
                prevl = lands[lands < a]
                if not len(prevl) or not rn[a - 1] or not rn[prevl[-1]]:
                    continue
                s0 = prevl[-1]
                if a - s0 < 6 or not cons[s0 + 1:a + 1].all():
                    continue
                seg = idx[s0:a]
                Kc = ga.kinematics(D, seg)
                kn = Kc[s + 'Knee']
                tail = kn[int(0.7 * len(kn)):]
                # the swing that follows: peak knee flexion
                nxt = lands[lands > a]
                swk = np.nan
                if len(nxt) and nxt[0] - a > 4:
                    Ks = ga.kinematics(D, idx[a:nxt[0]])
                    swk = float(Ks[s + 'Knee'].max())
                # lift-off ankle behind its hip along the travel direction (m)
                i0, i1 = idx[max(0, a - 24)], idx[a]
                v = np.array([D['px'][i1] - D['px'][i0], D['pz'][i1] - D['pz'][i0]])
                vn = np.linalg.norm(v)
                behind = ((D[s + 'Hip_x'][i1] - D[s + 'Ankle_x'][i1]) * v[0] + (D[s + 'Hip_z'][i1] - D[s + 'Ankle_z'][i1]) * v[1]) / vn if vn > 1e-3 else np.nan
                rec = {'kneeLift': float(kn[-1]), 'kneeLateMin': float(tail.min()), 'footPitchLift': float(Kc[s + 'FootPitch'][-1]),
                       'kneeStanceMin': float(kn.min()), 'kneeStanceMax': float(kn.max()), 'kneeSwingMax': swk, 'stanceS': (a - s0) / HZ,
                       'liftBehind': float(behind)}
                for b in bands(idx[a]):
                    push[b].append(rec)
    for b in ('all', 'fast', 'fwd'):
        if steps[b]:
            out['steps_' + b] = {'n': len(steps[b]), **{k + '_p50': med([r[k] for r in steps[b]]) for k in ('len', 'along', 'width', 'speed', 'landAhead')},
                                 'len_p90': q([r['len'] for r in steps[b]], 0.9)}
        if push[b]:
            out['push_' + b] = {'n': len(push[b]), **{k + '_p50': med([r[k] for r in push[b]]) for k in push[b][0]},
                                'kneeLateMin_p10': q([r['kneeLateMin'] for r in push[b]], 0.1)}
    # landing interval (any foot) while running
    # consecutive landings (any foot, the video-match step definition): interval and distance between landing points
    iv, cl, clf = [], [], []
    for pid, (idx, cons) in groups.items():
        ev = []
        for s in 'lr':
            st = D[s + 'Step'][idx] > 0.5
            ev += [(e, s) for e in np.where(st[:-1] & ~st[1:])[0] + 1]
        ev.sort()
        for (a, sa), (b, sb) in zip(ev[:-1], ev[1:]):
            if run[idx[a]] and run[idx[b]] and run[idx[a:b]].all() and (b - a) / HZ < 0.8 and cons[a + 1:b + 1].all():
                iv.append((b - a) / HZ)
                d = float(np.hypot(D[sb + 'AncX'][idx[b]] - D[sa + 'AncX'][idx[a]], D[sb + 'AncZ'][idx[b]] - D[sa + 'AncZ'][idx[a]]))
                cl.append(d)
                if fwdrun[idx[b]]:
                    clf.append(d)
    out['landingInterval_p50'] = med(iv)
    out['consecStepLen_p50'] = med(cl)
    out['consecStepLenFwd_p50'] = med(clf)
    return out


def main():
    args = sys.argv[1:]
    labels, pre, js = [], [], None
    i = 0
    while i < len(args):
        if args[i] == '--label':
            labels.append(args[i + 1]); i += 2
        elif args[i] == '--json':
            js = args[i + 1]; i += 2
        else:
            pre.append(args[i]); i += 1
    res = [analyze(p) for p in pre]
    labels += [os.path.basename(p) for p in pre[len(labels):]]
    keys = []
    for r in res:
        for k, v in r.items():
            if isinstance(v, dict):
                for kk in v:
                    if (k, kk) not in keys:
                        keys.append((k, kk))
    print('%-44s' % 'metric' + ''.join('%14s' % l[:13] for l in labels))
    for k in ('runFrames', 'landingInterval_p50', 'consecStepLen_p50', 'consecStepLenFwd_p50'):
        print('%-44s' % k + ''.join('%14s' % r.get(k) for r in res))
    for k, kk in keys:
        print('%-44s' % (k + '.' + kk) + ''.join('%14s' % (r.get(k, {}).get(kk)) for r in res))
    if js:
        json.dump(dict(zip(labels, res)), open(js, 'w'), indent=1)


if __name__ == '__main__':
    main()
