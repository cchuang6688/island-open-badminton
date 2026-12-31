#!/usr/bin/env python3
"""Gait analysis of gait-probe.mjs recordings (r3 diagnosis / verification).

usage: gait-analyze.py PROBE_PREFIX [PROBE_PREFIX ...] [--json out.json] [--plots DIR] [--label NAME ...]

Per recording: run-frame counts by branch, max single-frame change of the FINAL rig angles and of the
TARGET pose during 'run' (by joint), frames over the N0 per-joint velocity limits @run, gait-phase
ranges (stance / swing) of knee / hip / ankle derived from joint world positions, trunk lean, pelvis
bob, arm swing amplitude and its phase vs the legs, planted-foot slide. With --plots: angle vs
gait-cycle phase plots (mean +- sd per branch) for every recording side by side.
"""
import json
import sys
import numpy as np

HZ = 240.0
BR = {1: 'brake', 2: 'chasse', 3: 'retreat', 4: 'forward', 5: 'jog'}
LEG = ['lHipX', 'lHipZ', 'lKneeX', 'lAnkleX', 'lAnkleZ', 'rHipX', 'rHipZ', 'rKneeX', 'rAnkleX', 'rAnkleZ']
ARM = ['lShX', 'lShY', 'lShZ', 'lElX']
RARM = ['rShX', 'rShY', 'rShZ', 'rElX', 'rElY', 'rWristX', 'rWristY', 'rWristZ']
TRUNK = ['bodyPitch', 'bodyYaw', 'bodyRoll', 'torsoPitch', 'torsoYaw', 'torsoRoll']
HEAD = ['headPitch', 'headYaw']
LIMIT = {**{c: 25 for c in LEG + ARM + HEAD}, **{c: 15 for c in TRUNK}, 'rElX': 70, 'rShY': 45, 'rShX': 45,
         'rShZ': 45, 'rElY': 30, 'rWristX': 35, 'rWristY': 35, 'rWristZ': 35}
ALL = TRUNK + HEAD + ARM + RARM + LEG


def load(prefix):
    meta = json.load(open(prefix + '.json'))
    cols = meta['cols']
    a = np.fromfile(prefix + '.f32', dtype=np.float32).reshape(-1, len(cols)).astype(np.float64)
    return meta, {c: a[:, i] for i, c in enumerate(cols)}, a


def wrap(d):
    return (d + np.pi) % (2 * np.pi) - np.pi


def per_player_frames(D):
    """indices grouped per pid, consecutive-frame mask (same pid, dt == 1/240)"""
    out = {}
    for pid in np.unique(D['pid']):
        idx = np.where(D['pid'] == pid)[0]
        t = D['t'][idx]
        cons = np.zeros(len(idx), bool)
        cons[1:] = np.abs(np.diff(t) - 1 / HZ) < 1e-4
        out[int(pid)] = (idx, cons)
    return out


def vec(D, j, idx):
    return np.stack([D[j + '_x'][idx], D[j + '_y'][idx], D[j + '_z'][idx]], 1)


def angle_between(u, v):
    nu = np.linalg.norm(u, axis=1)
    nv = np.linalg.norm(v, axis=1)
    c = np.sum(u * v, 1) / np.maximum(1e-9, nu * nv)
    return np.degrees(np.arccos(np.clip(c, -1, 1)))


def kinematics(D, idx):
    """anatomical-ish angles from joint positions (degrees) for frames idx"""
    fy = D['facingYaw'][idx]
    fwd = np.stack([np.sin(fy), np.zeros_like(fy), np.cos(fy)], 1)
    pel, chest = vec(D, 'pelvis', idx), vec(D, 'chest', idx)
    trunk = chest - pel
    # trunk lean (forward +) from vertical, in the facing sagittal plane
    lean = np.degrees(np.arctan2(np.sum(trunk * fwd, 1), trunk[:, 1]))
    out = {'lean': lean, 'pelvisY': pel[:, 1]}
    for s in 'lr':
        hip, knee, ank, sole = (vec(D, s + n, idx) for n in ('Hip', 'Knee', 'Ankle', 'Sole'))
        thigh, shank, foot = knee - hip, ank - knee, sole - ank
        out[s + 'Knee'] = angle_between(thigh, shank)  # flexion, 0 = straight
        # hip flexion: thigh vs the downward trunk axis, signed (thigh ahead of the trunk line = flexion)
        down = -trunk
        hf = angle_between(thigh, down)
        side = np.sum(np.cross(down, thigh) * np.cross(down, fwd), 1)
        out[s + 'Hip'] = np.where(side >= 0, hf, -hf)
        # thigh angle from vertical in the sagittal plane (forward +)
        out[s + 'Thigh'] = np.degrees(np.arctan2(np.sum(thigh * fwd, 1), -thigh[:, 1]))
        # foot pitch vs ground (toe down +) relative to a flat foot (sole marker 5.5 cm ahead, 5.6 cm below the ankle)
        fh = np.hypot(foot[:, 0], foot[:, 2])
        out[s + 'FootPitch'] = np.degrees(np.arctan2(-foot[:, 1], fh)) - np.degrees(np.arctan2(0.056, 0.055))
        # ankle dorsiflexion (+) from the neutral rig (ankleX = 0: shank-to-sole-marker angle 90 + 45.5 deg)
        out[s + 'Ankle'] = (90 + np.degrees(np.arctan2(0.056, 0.055))) - angle_between(-shank, foot)
        out[s + 'AnkleY'] = ank[:, 1]
    lhand, lsh = vec(D, 'lHand', idx), vec(D, 'lShoulder', idx)
    arm = lhand - lsh
    out['lArmSwing'] = np.degrees(np.arctan2(np.sum(arm * fwd, 1), -arm[:, 1]))
    return out


def gait_cycles(D, pid_idx, side):
    """foot-strike-to-foot-strike cycles of one foot in run frames: list of index arrays"""
    idx, cons = pid_idx
    step = D[side + 'Step'][idx] > 0.5
    run = D['state'][idx] == 1
    cycles = []
    # strike = stepping 1 -> 0
    strikes = np.where(step[:-1] & ~step[1:])[0] + 1
    for a, b in zip(strikes[:-1], strikes[1:]):
        n = b - a
        if n < int(0.15 * HZ) or n > int(1.2 * HZ):
            continue
        if not run[a:b].all() or not cons[a + 1:b + 1].all():
            continue
        # one swing inside (lift then strike at b)
        if step[a:b].sum() == 0:
            continue
        cycles.append(idx[a:b + 1])
    return cycles


def analyze(prefix):
    meta, D, A = load(prefix)
    groups = per_player_frames(D)
    res = {'prefix': prefix, 'motion': meta.get('motion'), 'mode': meta['mode'], 'seed': meta['seed'],
           'errors': len(meta.get('errors', [])), 'rows': meta['rows']}
    run = D['state'] == 1
    res['runFrames'] = int(run.sum())
    res['branchFrames'] = {BR[k]: int(((D['branch'] == k) & run).sum()) for k in BR}
    # per-frame changes on consecutive frames, both in run
    dF, dT, brs, keep = {c: [] for c in ALL}, {c: [] for c in ALL}, [], []
    for pid, (idx, cons) in groups.items():
        both = cons[1:] & run[idx[1:]] & run[idx[:-1]]
        # no teleports
        mv = np.hypot(np.diff(D['px'][idx]), np.diff(D['pz'][idx])) * HZ < 15
        m = both & mv
        for c in ALL:
            dF[c].append(np.abs(wrap(np.diff(D['f_' + c][idx])))[m])
            dT[c].append(np.abs(np.diff(D['t_' + c][idx]))[m])
        brs.append(D['branch'][idx[1:]][m])
    for c in ALL:
        dF[c] = np.concatenate(dF[c])
        dT[c] = np.concatenate(dT[c])
    brs = np.concatenate(brs)
    res['maxJumpFinal'] = {c: round(float(dF[c].max()) if len(dF[c]) else 0, 4) for c in ALL}
    res['p999JumpFinal'] = {c: round(float(np.quantile(dF[c], 0.999)) if len(dF[c]) else 0, 4) for c in ALL}
    res['maxJumpTarget'] = {c: round(float(dT[c].max()) if len(dT[c]) else 0, 4) for c in ALL}
    res['overLimitRun'] = {c: int((dF[c] * HZ > LIMIT[c] * 1.001).sum()) for c in ALL if (dF[c] * HZ > LIMIT[c] * 1.001).sum()}
    res['maxJumpTargetByBranch'] = {}
    for k, name in BR.items():
        mk = brs == k
        if mk.sum():
            res['maxJumpTargetByBranch'][name] = {c: round(float(dT[c][mk].max()), 3) for c in LEG + ARM + TRUNK if dT[c][mk].max() > 0.02}
    # kinematics over run frames
    ridx = np.where(run & (D['legIkBlend'] > 0.5))[0]
    K = kinematics(D, ridx)
    res['kin'] = {}
    brr = D['branch'][ridx]
    for k, name in BR.items():
        mk = brr == k
        if mk.sum() < 50:
            continue
        r = {}
        for q in ('lean', 'lKnee', 'rKnee', 'lHip', 'rHip', 'lAnkle', 'rAnkle', 'lFootPitch', 'rFootPitch', 'lArmSwing'):
            v = K[q][mk]
            r[q] = [round(float(np.quantile(v, x)), 1) for x in (0.05, 0.5, 0.95)]
        r['speedMed'] = round(float(np.median(D['speed'][ridx][mk])), 2)
        res['kin'][name] = r
    # gait-cycle phase analysis per branch (cycle labelled by the branch of most of its frames)
    cyc = {name: {'n': 0} for name in BR.values()}
    phase_curves = {}
    for pid, g in groups.items():
        for side in 'lr':
            for cidx in gait_cycles(D, g, side):
                br = int(np.bincount(D['branch'][cidx].astype(int)).argmax())
                if br not in BR:
                    continue
                name = BR[br]
                Kc = kinematics(D, cidx)
                n = len(cidx)
                ph = np.linspace(0, 1, n)
                step = D[side + 'Step'][cidx] > 0.5
                toe = np.argmax(step) / (n - 1) if step.any() else np.nan  # toe-off phase
                knee, hip, ank = Kc[side + 'Knee'], Kc[side + 'Hip'], Kc[side + 'Ankle']
                st = ~step
                rec = cyc[name]
                rec['n'] += 1
                for key, val in (('kneeStance', knee[st]), ('kneeSwing', knee[step]), ('hipStance', hip[st]), ('hipSwing', hip[step]),
                                 ('ankleStance', ank[st]), ('ankleSwing', ank[step])):
                    if len(val):
                        rec.setdefault(key + 'Min', []).append(float(val.min()))
                        rec.setdefault(key + 'Max', []).append(float(val.max()))
                rec.setdefault('toeOff', []).append(float(toe))
                rec.setdefault('cycleS', []).append(n / HZ)
                rec.setdefault('stride', []).append(float(np.hypot(D['px'][cidx[-1]] - D['px'][cidx[0]], D['pz'][cidx[-1]] - D['pz'][cidx[0]])))
                rec.setdefault('bob', []).append(float(Kc['pelvisY'].max() - Kc['pelvisY'].min()))
                # contralateral arm: left arm vs right leg. Correlate arm swing with the opposite thigh angle
                opp = 'r' if side == 'l' else 'l'
                th = Kc[opp + 'Thigh']
                arm = Kc['lArmSwing']
                if side == 'r' and np.std(arm) > 0.5 and np.std(th) > 0.5:
                    rec.setdefault('armVsOppThighCorr', []).append(float(np.corrcoef(arm, Kc['rThigh'])[0, 1]))
                    rec.setdefault('armAmp', []).append(float(arm.max() - arm.min()))
                grid = np.linspace(0, 1, 51)
                pc = phase_curves.setdefault(name, {'knee': [], 'hip': [], 'ankle': [], 'footPitch': [], 'lean': [], 'arm': [], 'thighOpp': []})
                pc['knee'].append(np.interp(grid, ph, knee))
                pc['hip'].append(np.interp(grid, ph, hip))
                pc['ankle'].append(np.interp(grid, ph, ank))
                pc['footPitch'].append(np.interp(grid, ph, Kc[side + 'FootPitch']))
                pc['lean'].append(np.interp(grid, ph, Kc['lean']))
                if side == 'r':
                    pc['arm'].append(np.interp(grid, ph, Kc['lArmSwing']))
                    pc['thighOpp'].append(np.interp(grid, ph, Kc['lThigh']))
    summ = {}
    for name, rec in cyc.items():
        if rec['n'] == 0:
            continue
        s = {'cycles': rec['n']}
        for k, v in rec.items():
            if k == 'n':
                continue
            s[k] = round(float(np.nanmedian(v)), 3)
        summ[name] = s
    res['cycles'] = summ
    # planted-foot slide (ankle travel while locked, per m of pelvis travel) during run
    slide, travel = 0.0, 0.0
    for pid, (idx, cons) in groups.items():
        m = cons[1:] & run[idx[1:]]
        travel += float(np.sum(np.hypot(np.diff(D['px'][idx]), np.diff(D['pz'][idx]))[m]))
        for s in 'lr':
            lk = (D[s + 'Locked'][idx[1:]] > 0.5) & (D[s + 'Locked'][idx[:-1]] > 0.5) & m
            dx = np.hypot(np.diff(D[s + 'Ankle_x'][idx]), np.diff(D[s + 'Ankle_z'][idx]))
            slide += float(np.sum(dx[lk]))
    res['runSlideCmPerM'] = round(100 * slide / max(1e-6, travel), 3)
    return res, phase_curves


def plots(results, outdir, labels):
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    grid = np.linspace(0, 100, 51)
    branches = ['forward', 'jog', 'retreat', 'chasse']
    keys = [('knee', 'knee flexion (deg)'), ('hip', 'hip flexion (deg)'), ('ankle', 'ankle dorsiflexion (deg)'),
            ('footPitch', 'foot pitch vs ground (deg, toe-down +)'), ('arm', 'left arm swing (deg, fwd +)')]
    fig, axs = plt.subplots(len(keys), len(branches), figsize=(4.2 * len(branches), 2.6 * len(keys)), squeeze=False)
    colors = ['#d62728', '#1f77b4', '#2ca02c', '#9467bd']
    for ci, ((res, pc), lab) in enumerate(zip(results, labels)):
        for bj, br in enumerate(branches):
            if br not in pc:
                continue
            for ki, (k, title) in enumerate(keys):
                arr = np.array(pc[br][k])
                if len(arr) == 0:
                    continue
                ax = axs[ki][bj]
                m, s = arr.mean(0), arr.std(0)
                ax.plot(grid, m, color=colors[ci % 4], label=f'{lab} (n={len(arr)})')
                ax.fill_between(grid, m - s, m + s, color=colors[ci % 4], alpha=0.15)
                ax.set_title(f'{br}: {title}', fontsize=9)
                ax.set_xlabel('% gait cycle (0 = foot strike)', fontsize=8)
                ax.tick_params(labelsize=7)
    # human references (Novacheck 1998, running ~3.2-3.9 m/s): knee stance peak ~40-45, swing peak ~90-105;
    # hip flexion peak ~45-55 in swing, max extension ~-10..-20 at toe-off; toe-off ~40% of the cycle
    ref = {'knee': [(0, 15), (15, 42), (40, 18), (70, 100), (100, 15)], 'hip': [(0, 40), (40, -12), (80, 50), (100, 40)],
           'ankle': [(0, 0), (15, 20), (40, -20), (65, 5), (100, 0)]}
    for bj, br in enumerate(branches[:2]):
        for ki, (k, _) in enumerate(keys):
            if k in ref:
                x, y = zip(*ref[k])
                axs[ki][bj].plot(x, y, 'k--', lw=1, label='human run (Novacheck 1998, approx.)')
    for ax in axs.flat:
        h, l = ax.get_legend_handles_labels()
        if h:
            ax.legend(fontsize=6)
    fig.tight_layout()
    fig.savefig(f'{outdir}/gait-phase-{results[0][0]["mode"]}.png', dpi=110)


if __name__ == '__main__':
    args = sys.argv[1:]
    jout = None
    pdir = None
    labels = []
    pre = []
    i = 0
    while i < len(args):
        if args[i] == '--json':
            jout = args[i + 1]; i += 2
        elif args[i] == '--plots':
            pdir = args[i + 1]; i += 2
        elif args[i] == '--label':
            labels.append(args[i + 1]); i += 2
        else:
            pre.append(args[i]); i += 1
    results = [analyze(p) for p in pre]
    if not labels:
        labels = [p.split('/')[-1] for p in pre]
    if jout:
        json.dump([r for r, _ in results], open(jout, 'w'), indent=1)
    for (r, _), lab in zip(results, labels):
        print('==', lab, r['mode'], 'runFrames', r['runFrames'], r['branchFrames'], 'slide', r['runSlideCmPerM'], 'cm/m')
        top = sorted(r['maxJumpFinal'].items(), key=lambda x: -x[1])[:8]
        print('  max final jump @run (rad/frame):', top)
        topt = sorted(r['maxJumpTarget'].items(), key=lambda x: -x[1])[:8]
        print('  max TARGET jump @run:', topt)
        print('  over limit @run:', r['overLimitRun'])
        for br, s in r['cycles'].items():
            print('  cycles', br, s)
        for br, s in r['kin'].items():
            print('  kin', br, s)
    if pdir:
        plots(results, pdir, labels)
