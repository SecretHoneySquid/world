"""Video to motion with NVIDIA GEM-X, for `npm run motion:video` (tools/motion/video.mjs).

Runs in this folder's venv-gemx (tools/motion/setup-video.mjs installs it):

  python -I video_worker.py --input clip.mp4 --out WORKDIR [--start S] [--duration S]
                            [--device cuda|cpu] [--batch 4] [--camera static|background]
                            [--face camera|dancer] [--detect-every 5]
                            [--no-refine] [--emphasis auto|<k>[,<k depth>]] [--arch 0..1.5]
  python -I video_worker.py --from-npz WORKDIR/motion.npz --out WORKDIR2 ...   (export again)

1. The video is resampled to 30 fps with OpenCV (GEM-X itself calls the ffmpeg program, which
   this machine need not have).
2. GEM-X: YOLOX finds the person (on the CPU; on every 5th frame by default, --detect-every,
   the boxes in between interpolated), ViTPose their 77 2D keypoints, Body Pose their features,
   Body Motion the motion over time; then its contact/IK pass pins the feet where it predicts
   contact. One model at a time on the GPU, fp32 as released.
3. The SOMA body (py-soma-x, SOMA-X v0.3.3 assets) gives every joint's world transform per frame.
   The floor goes to Y = 0 (the median of the body mesh's lowest point per frame). Where
   GEM-X predicts heel contact, the ankle is held still by two-bone IK (--no-foot-lock
   skips it). Before that, the hips and the back are refitted to the 2D keypoints (GEM-X's
   motion model pulls the torso toward average poses: a dance came out with about a third of
   the pelvis' sideways tilt the video shows; --no-refine keeps GEM-X's), and --emphasis can
   scale their beat-band movement further, and --arch adds the lower back's arch (pelvis tipped
   forward, lower back bent back) that one camera from behind cannot see (section 4). The joints are turned about the vertical so that the camera is in front of the
   character (--face camera; --face dancer: so that the dancer faces forward on average) and
   written as
   WORKDIR/motion.bvh: the 77-joint SOMA skeleton with Kimodo's joint names, Y up, centimetres,
   rest pose = the SOMA bind pose with every joint unrotated. WORKDIR/motion.npz keeps GEM-X's
   parameters (raw and after contact/IK), the contact logits, the world joints and the camera.

The last line on stdout is one JSON object: {"ok": true, "frames": ..., "seconds": {...},
"memory": {...}, "video": {...}} or {"ok": false, "error": "..."}. Progress goes to stderr.
"""

import argparse
import json
import math
import os
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
GEMX = os.path.join(HERE, "gem-x")
WEIGHTS = os.path.join(GEMX, "weights")
SOMA_ASSETS = os.path.join(GEMX, "assets", "soma")
MAX_SECONDS = 60.0  # GEM-X's limit for one clip
os.environ.setdefault("TORCH_ALLOW_TF32_CUBLAS_OVERRIDE", "0")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
# NVIDIA Warp (the SOMA body's kernels) compiles into this folder's git-ignored cache/, not the user profile
os.environ.setdefault("WARP_CACHE_PATH", os.path.join(HERE, "cache", "warp"))

_out = sys.stdout
_t0 = time.time()


def log(*args):
    print(f"[gem-x {time.time() - _t0:6.1f}s]", *args, file=sys.stderr, flush=True)


# ---- 1. the video at 30 fps --------------------------------------------------------------------


def normalize_video(src, dst, start=0.0, duration=None):
    """Nearest source frame for every 1/30 s of [start, start + duration), padded to even size,
    written as MJPEG (quality 95). Returns GEM-X's {"source", "normalized"} metadata."""
    import cv2

    cap = cv2.VideoCapture(src)
    if not cap.isOpened():
        raise ValueError(f"cannot open the video {src}")
    fps = float(cap.get(cv2.CAP_PROP_FPS))
    count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    width, height = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    if not (fps > 0 and count > 0 and width > 0 and height > 0):
        raise ValueError("the video has no usable frame rate, frame count or size")
    total = count / fps
    if start < 0 or start >= total:
        raise ValueError(f"--start must be within the video (0 to {total:.2f} s)")
    if duration is None:
        duration = total - start
        if duration > MAX_SECONDS + 1e-6:
            raise ValueError(f"the video is {total:.1f} s long; GEM-X reads at most {MAX_SECONDS:.0f} s at a time: give --start and --duration")
    duration = min(duration, total - start)
    if not 0.5 <= duration <= MAX_SECONDS + 1e-6:
        raise ValueError(f"--duration must be 0.5 to {MAX_SECONDS:.0f} s")
    frames = int(math.floor(duration * 30 + 1e-6))
    w2, h2 = width + width % 2, height + height % 2
    writer = cv2.VideoWriter(dst, cv2.VideoWriter_fourcc(*"MJPG"), 30.0, (w2, h2))
    writer.set(cv2.VIDEOWRITER_PROP_QUALITY, 95)
    if not writer.isOpened():
        raise RuntimeError("OpenCV cannot write the 30 fps working copy")
    index, frame = -1, None
    for k in range(frames):
        want = min(count - 1, int(round((start + k / 30.0) * fps)))
        while index < want:
            ok, img = cap.read()
            if not ok:
                break
            index, frame = index + 1, img
        if frame is None:
            raise ValueError("the video could not be decoded")
        if (w2, h2) != (width, height):
            frame = cv2.copyMakeBorder(frame, 0, h2 - height, 0, w2 - width, cv2.BORDER_REPLICATE)
        writer.write(frame)
    writer.release()
    cap.release()
    source = {"path": os.path.abspath(src), "frame_count": count, "fps": fps, "width": width, "height": height, "duration": total, "requested_start": start, "requested_duration": duration, "selected_duration": duration}
    normalized = {"frame_count": frames, "fps": 30.0, "width": w2, "height": h2, "duration": frames / 30.0}
    return {"source": source, "normalized": normalized}


# ---- 2. GEM-X ------------------------------------------------------------------------------------


def strided_detect_track(every):
    """GEM-X's detect_track, with the person detector (YOLOX-X on the CPU, about half a second a
    frame) run on every `every`-th frame only. The boxes in between are interpolated from the
    keyframes on both sides (each box to its best-overlapping box in the next keyframe), then
    tracked, smoothed and cropped by GEM-X as usual."""
    import numpy as np
    from gem.common.detectors import detect_track

    def iou(a, b):
        x1, y1 = np.maximum(a[0], b[:, 0]), np.maximum(a[1], b[:, 1])
        x2, y2 = np.minimum(a[2], b[:, 2]), np.minimum(a[3], b[:, 3])
        inter = np.clip(x2 - x1, 0, None) * np.clip(y2 - y1, 0, None)
        return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[:, 2] - b[:, 0]) * (b[:, 3] - b[:, 1]) - inter + 1e-9)

    def run(frames_rgb, detector, **kw):
        n = len(frames_rgb)
        keys = list(range(0, n, every))
        if keys[-1] != n - 1:
            keys.append(n - 1)
        found = {}
        for k in keys:
            boxes, scores = detector.detect(frames_rgb[k][..., ::-1].copy())
            found[k] = (np.asarray(boxes, dtype=np.float32).reshape(-1, 4), np.asarray(scores, dtype=np.float32).reshape(-1))

        class Replay:
            i = 0

            def detect(self, _frame):
                i, self.i = self.i, self.i + 1
                if i in found:
                    return found[i]
                a = max(k for k in keys if k < i)
                b = min(k for k in keys if k > i)
                (ba, sa), (bb, sb) = found[a], found[b]
                w = (i - a) / (b - a)
                out_b, out_s = [], []
                for box, score in zip(ba, sa):
                    if len(bb):
                        o = iou(box, bb)
                        j = int(o.argmax())
                        if o[j] > 0.2:
                            out_b.append(box * (1 - w) + bb[j] * w)
                            out_s.append(min(score, sb[j]))
                            continue
                    if w < 0.5:
                        out_b.append(box)
                        out_s.append(score)
                return np.asarray(out_b, dtype=np.float32).reshape(-1, 4), np.asarray(out_s, dtype=np.float32)

        return detect_track(frames_rgb, Replay(), **kw)

    return run


def run_gemx(args, workdir):
    import torch
    from dataclasses import asdict

    from gem.inference.body_video import build_body_conditions, load_body_video_config
    from gem.inference.motion import load_predictor, run_motion
    from gem.inference.postprocess import postprocess_motion_result
    from gem.inference.serialization import tensor_tree
    from gem.inference.video import VideoFrames

    config = load_body_video_config(os.path.join(WEIGHTS, "body_video_native77.yaml"))
    config.setdefault("camera", {})["mode"] = args.camera
    config["pose"]["batch_size"] = args.batch
    config["observations"]["batch_size"] = args.batch
    seconds = {}
    t = time.time()
    clip = os.path.join(workdir, "input30.avi")
    log("resampling the video to 30 fps ...")
    metadata = normalize_video(args.input, clip, args.start, args.duration)
    seconds["resample"] = round(time.time() - t, 1)
    stage_t = [time.time()]

    def progress(message):
        now = time.time()
        log(message, f"(previous step {now - stage_t[0]:.1f} s)")
        stage_t[0] = now

    if args.detect_every > 1:
        import gem.inference.body_video as body_video

        body_video.detect_track = strided_detect_track(args.detect_every)
    t = time.time()
    with VideoFrames(clip) as frames:
        sequence, tracks, camera = build_body_conditions(frames, config, device=args.device, progress=progress)
    seconds["detect_keypoints_features"] = round(time.time() - t, 1)
    if args.device.startswith("cuda"):
        torch.cuda.empty_cache()
    t = time.time()
    log("predicting the motion over time ...")
    predictor = load_predictor(config["motion"]["checkpoint"], config["motion"], stats_path=config["motion"].get("stats"), device=args.device)
    result = run_motion(predictor, sequence, device=args.device)
    del predictor
    metadata["normalized"].pop("path", None)
    result = tensor_tree({**result, "format": "gem_body_video_predictions_v1", "video": metadata, "conditions": sequence, "tracking": asdict(tracks), "camera": camera})
    seconds["motion"] = round(time.time() - t, 1)
    t = time.time()
    log("contact/IK: pinning the feet ...")
    result = postprocess_motion_result(result, soma_assets=SOMA_ASSETS, device=args.device)
    seconds["contact_ik"] = round(time.time() - t, 1)
    try:
        os.remove(clip)
    except OSError:
        pass
    return result, seconds, metadata


# ---- 3. joints, facing, BVH ------------------------------------------------------------------------


def soma_body(device):
    from gem.common.soma import SomaFixedGs1BodyAdapter, SomaRuntimeConfig

    return SomaFixedGs1BodyAdapter(
        SomaRuntimeConfig(data_root=SOMA_ASSETS, device=device, lod="xlo", mode="warp", apply_correctives=False, enable_procedural_transforms=True, procedural_reference="runtime")
    )


def world_transforms(body, params, device):
    """FK of the 77 public SOMA joints: world rotations (T,77,3,3) and positions (T,77,3) in
    metres, for the whole clip and for the zero pose (the T-pose the rotations are relative to),
    on the clip's own body shape (identity and bone scales averaged over the clip, as GEM-X does)."""
    import torch

    p = {k: v.to(device=device, dtype=torch.float32) for k, v in params.items() if k in ("global_orient", "body_pose", "identity_coeffs", "scale_params", "transl")}
    with torch.inference_mode():
        out = body(**p, return_joints_only=True)
        n = p["body_pose"].shape[1]
        ident = p["identity_coeffs"].mean(dim=1, keepdim=True) if p["identity_coeffs"].ndim == 3 else p["identity_coeffs"][:, None]
        scale = p["scale_params"].mean(dim=1, keepdim=True) if p["scale_params"].ndim == 3 else p["scale_params"][:, None]
        zero = body(global_orient=torch.zeros(1, 1, 3, device=device), body_pose=torch.zeros(1, 1, 76, 3, device=device), identity_coeffs=ident, scale_params=scale, transl=torch.zeros(1, 1, 3, device=device), return_joints_only=True)
    tr = out["transforms"][0, :, 1:].double().cpu().numpy()  # drop the virtual Root
    tz = zero["transforms"][0, 0, 1:].double().cpu().numpy()
    assert tr.shape[0] == n
    return tr[..., :3, :3], tr[..., :3, 3], tz[..., :3, :3], tz[..., :3, 3]


def floor_height(body, params, device, chunk=256):
    """Where the floor is (metres, world Y): the median over the clip of the body mesh's lowest
    point per frame (GEM-X's own ground alignment uses joints, which sit above the soles). Fine
    for clips with a foot on the floor most of the time; see the report's floor_cm."""
    import numpy as np
    import torch

    p = {k: v.to(device=device, dtype=torch.float32) for k, v in params.items() if k in ("global_orient", "body_pose", "identity_coeffs", "scale_params", "transl")}
    ident = p["identity_coeffs"].mean(dim=1) if p["identity_coeffs"].ndim == 3 else p["identity_coeffs"]
    scale = p["scale_params"].mean(dim=1) if p["scale_params"].ndim == 3 else p["scale_params"]
    n = p["body_pose"].shape[1]
    lows = []
    with torch.inference_mode():
        for a in range(0, n, chunk):
            b = min(n, a + chunk)
            out = body(global_orient=p["global_orient"][:, a:b], body_pose=p["body_pose"][:, a:b], identity_coeffs=ident, scale_params=scale, transl=p["transl"][:, a:b], return_joints_only=False)
            lows.append(out["vertices"][0, :, :, 1].min(dim=-1).values.double().cpu().numpy())
    return float(np.median(np.concatenate(lows)))


def yaw(deg):
    import numpy as np

    a = math.radians(deg)
    return np.array([[math.cos(a), 0, math.sin(a)], [0, 1, 0], [-math.sin(a), 0, math.cos(a)]])


def heading(v):
    """Degrees of a direction on the ground plane, from +Z toward +X."""
    return math.degrees(math.atan2(v[0], v[2]))


def write_bvh(path, names, parents, offsets, local_rots, root_pos, fps):
    """BVH with ZYX Euler channels (three.js BVHLoader, Blender), no End Site blocks (as
    Kimodo writes them). offsets (J,3) and root_pos (T,3) in the file's units."""
    import numpy as np
    from scipy.spatial.transform import Rotation

    children = {i: [] for i in range(len(names))}
    for i, pa in enumerate(parents):
        if pa >= 0:
            children[pa].append(i)
    order, lines = [], ["HIERARCHY"]

    def node(i, depth):
        pad = "  " * depth
        lines.append(f"{pad}{'ROOT' if parents[i] < 0 else 'JOINT'} {names[i]}")
        lines.append(f"{pad}{{")
        o = offsets[i]
        lines.append(f"{pad}  OFFSET {o[0]:.4f} {o[1]:.4f} {o[2]:.4f}")
        lines.append(f"{pad}  CHANNELS {'6 Xposition Yposition Zposition' if parents[i] < 0 else '3'} Zrotation Yrotation Xrotation")
        order.append(i)
        for c in children[i]:
            node(c, depth + 1)
        lines.append(f"{pad}}}")

    node(int(np.where(np.asarray(parents) < 0)[0][0]), 0)
    T = local_rots.shape[0]
    euler = Rotation.from_matrix(local_rots.reshape(-1, 3, 3)).as_euler("ZYX", degrees=True).reshape(T, -1, 3)
    lines += ["MOTION", f"Frames: {T}", f"Frame Time: {1.0 / fps:.8f}"]
    for t in range(T):
        row = []
        for i in order:
            if parents[i] < 0:
                row += [f"{x:.4f}" for x in root_pos[t]]
            row += [f"{x:.4f}" for x in euler[t, i]]
        lines.append(" ".join(row))
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines) + "\n")


def rotation_between(a, b):
    """The smallest rotation (3x3) that turns unit vector a onto unit vector b."""
    import numpy as np

    v = np.cross(a, b)
    c = float(np.dot(a, b))
    s = float(np.linalg.norm(v))
    if s < 1e-9:
        return np.eye(3)
    k = v / s
    K = np.array([[0, -k[2], k[1]], [k[2], 0, -k[0]], [-k[1], k[0], 0]])
    ang = math.atan2(s, c)
    return np.eye(3) + math.sin(ang) * K + (1 - math.cos(ang)) * K @ K


def lock_feet(rot, pos, names, parents, contacts, *, min_run=4, ramp=4):
    """Planted heels stay put: where GEM-X predicts ankle contact (logit > 0, runs of at least
    `min_run` frames, gaps of 1-2 frames closed), the ankle is held at the run's median position
    by two-bone IK on thigh and shin (the knee stays in its plane; foot and toes keep their world
    rotation), easing in and out over `ramp` frames. In place on rot (T,J,3,3) and pos (T,J,3).
    Returns {"runs", "frames", "max_cm"}."""
    import numpy as np

    T = rot.shape[0]
    children = {j: [c for c, pa in enumerate(parents) if pa == j] for j in range(len(names))}

    def below(j):
        out, todo = [], [j]
        while todo:
            x = todo.pop()
            out.append(x)
            todo += children[x]
        return out

    report = {"runs": 0, "frames": 0, "max_cm": 0.0}
    for side, col in (("Left", 0), ("Right", 2)):
        hip, knee, ankle = (names.index(side + n) for n in ("Leg", "Shin", "Foot"))
        moved = below(ankle)
        on = np.asarray(contacts[:, col] > 0)
        for i in range(1, T - 2):  # close 1-2 frame gaps
            if not on[i] and on[i - 1] and (on[i + 1] or on[i + 2]):
                on[i] = True
        runs, i = [], 0
        while i < T:
            if on[i]:
                j = i
                while j < T and on[j]:
                    j += 1
                if j - i >= min_run:
                    runs.append((i, j))
                i = j
            else:
                i += 1
        target = np.full((T, 3), np.nan)
        weight = np.zeros(T)
        for a, b in runs:
            t = np.median(pos[a:b, ankle], axis=0)
            for f in range(max(0, a - ramp), min(T, b + ramp)):
                w = 1.0 if a <= f < b else (1 - (a - f) / (ramp + 1) if f < a else 1 - (f - b + 1) / (ramp + 1))
                w = w * w * (3 - 2 * w)
                if w > weight[f]:
                    weight[f], target[f] = w, t
        report["runs"] += len(runs)
        for f in np.nonzero(weight > 0)[0]:
            a = pos[f, ankle]
            shift = two_bone(rot, pos, f, hip, knee, ankle, moved, a + weight[f] * (target[f] - a))
            report["frames"] += 1
            report["max_cm"] = max(report["max_cm"], round(shift * 100, 1))
    return report


def two_bone(rot, pos, f, hip, knee, ankle, moved, want, bend=None, lengths=None):
    """Thigh and shin turned so that the ankle reaches `want` (the knee stays in its plane; foot
    and toes keep their world rotation), in place for frame f of rot (T,J,3,3) and pos (T,J,3).
    bend: where a straight leg's knee goes (else such a leg is left as it is). lengths: thigh and
    shin, when the hip has been moved away from the knee since. Returns how far the ankle moved (m)."""
    import numpy as np

    h, k, a = pos[f, hip], pos[f, knee], pos[f, ankle]
    l1, l2 = lengths if lengths else (np.linalg.norm(k - h), np.linalg.norm(a - k))
    dv = want - h
    d = float(np.clip(np.linalg.norm(dv), abs(l1 - l2) + 1e-4, (l1 + l2) * 0.999))
    u = dv / max(np.linalg.norm(dv), 1e-9)
    v = (k - h) - np.dot(k - h, u) * u
    if np.linalg.norm(v) < (1e-4 if bend is not None else 1e-6):
        if bend is None:
            return 0.0  # a straight leg pointing at the target: nothing to bend
        v = bend - np.dot(bend, u) * u
        if np.linalg.norm(v) < 1e-6:
            return 0.0
    v /= np.linalg.norm(v)
    ca = float(np.clip((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), -1, 1))
    k2 = h + l1 * (ca * u + math.sqrt(1 - ca * ca) * v)
    a2 = h + d * u
    unit = lambda x: x / np.linalg.norm(x)
    r1 = rotation_between(unit(k - h), unit(k2 - h))
    r2 = rotation_between(r1 @ unit(a - k), unit(a2 - k2))
    rot[f, hip] = r1 @ rot[f, hip]
    rot[f, knee] = r2 @ r1 @ rot[f, knee]
    shift = a2 - a
    pos[f, knee] = k2
    pos[f, moved] += shift
    return float(np.linalg.norm(shift))


# ---- 4. the hips and the back as the video shows them ------------------------------------------
#
# GEM-X's motion model pulls the torso toward average poses: measured against its own 2D
# keypoints, a dance came out with about a third of the pelvis' sideways tilt the video shows at
# the beat, and less than half of its hip sway (docs: tools/motion/video.mjs, --no-refine). The
# refit puts it back where the camera can see it; the emphasis can also scale what one camera
# cannot measure (forward/back tilt, twist), by the ratio GEM-X had on what it can.


def band_pass(x, fps, lo, hi, ramp=0.5):
    """Zero-phase band-pass along axis 0 (FFT; raised-cosine edges `ramp` Hz wide around lo and
    hi; mirror-padded so that the ends do not ring). lo = 0: low-pass only."""
    import numpy as np

    x = np.asarray(x, dtype=np.float64)
    n = x.shape[0]
    pad = min(n - 1, int(fps * 2))
    xp = np.concatenate([x[pad:0:-1], x, x[-2:-pad - 2:-1]], axis=0)
    m = xp.shape[0]
    f = np.fft.rfftfreq(m, 1 / fps)
    g = np.ones_like(f)
    if lo > 0:
        a, b = lo - ramp / 2, lo + ramp / 2
        g = np.where(f <= a, 0.0, np.where(f >= b, g, 0.5 - 0.5 * np.cos(np.pi * (f - a) / (b - a))))
    a, b = hi - ramp, hi + ramp
    g = g * np.where(f <= a, 1.0, np.where(f >= b, 0.0, 0.5 + 0.5 * np.cos(np.pi * (f - a) / (b - a))))
    X = np.fft.rfft(xp, axis=0) * g.reshape(-1, *([1] * (x.ndim - 1)))
    return np.fft.irfft(X, m, axis=0)[pad:pad + n]


def subtree(parents, j):
    kids = {}
    for c, p in enumerate(parents):
        kids.setdefault(p, []).append(c)
    out, todo = [], [j]
    while todo:
        x = todo.pop()
        out.append(x)
        todo += kids.get(x, [])
    return out


class Torso:
    """Moves the pelvis and the spine (Hips, Spine1, Spine2, Chest) of the SOMA skeleton: the
    collarbones turn with the chest; the neck, the arms and the thighs keep their world rotations
    and are carried along; the legs reach back to where the ankles were."""

    def __init__(self, names, parents, rot0):
        import numpy as np

        self.parents = list(parents)
        ix = {n: i for i, n in enumerate(names)}
        self.h, self.s1, self.s2, self.ch = (ix[n] for n in ("Hips", "Spine1", "Spine2", "Chest"))
        self.fwd0 = rot0[self.h].T @ np.array([0.0, 0.0, 1.0])  # the pelvis' forward, in its own axes
        self.clavicles = [ix[n] for n in ("LeftShoulder", "RightShoulder")]
        self.chest_kids = [c for c, p in enumerate(self.parents) if p == self.ch and c not in self.clavicles]
        self.arms = [c for c, p in enumerate(self.parents) if p in self.clavicles]
        self.hip_kids = [c for c, p in enumerate(self.parents) if p == self.h and c != self.s1]
        self.sub = {j: subtree(self.parents, j) for j in self.chest_kids + self.hip_kids + self.arms}
        self.legs, below = [], set()
        for side in ("Left", "Right"):
            hip, knee, ankle = ix[side + "Leg"], ix[side + "Shin"], ix[side + "Foot"]
            self.legs.append((hip, knee, ankle, subtree(self.parents, ankle)))
            below |= set(subtree(self.parents, knee))
        self.above = [j for j in range(len(names)) if j not in below]  # what sits on the hip joints

    def apply(self, rot, pos, f, Rp, tp, R1, R2, R3, keep_ankles=True):
        """Frame f: the pelvis turned by Rp (world axes, about the Hips joint) and moved by tp (m);
        Spine1, Spine2 and Chest turned further by R1, R2, R3 (each about its own joint, carried up
        the chain). In place."""
        import numpy as np

        ankles = [pos[f, a].copy() for (_, _, a, _) in self.legs]
        # this frame's bone lengths (GEM-X's body scale varies a little over a clip)
        bones = {hip: (np.linalg.norm(pos[f, knee] - pos[f, hip]), np.linalg.norm(pos[f, a] - pos[f, knee])) for (hip, knee, a, _) in self.legs}
        h, s1, s2, ch = self.h, self.s1, self.s2, self.ch
        old = pos[f].copy()
        A1 = Rp
        A2 = Rp @ R1
        A3 = A2 @ R2
        A4 = A3 @ R3
        for j, A in ((h, A1), (s1, A2), (s2, A3), (ch, A4)):
            rot[f, j] = A @ rot[f, j]
        # each joint's own offset from its parent this frame, turned the way the parent turned
        pos[f, h] = old[h] + tp
        pos[f, s1] = pos[f, h] + A1 @ (old[s1] - old[h])
        pos[f, s2] = pos[f, s1] + A2 @ (old[s2] - old[s1])
        pos[f, ch] = pos[f, s2] + A3 @ (old[ch] - old[s2])
        for j in self.clavicles:
            rot[f, j] = A4 @ rot[f, j]
            pos[f, j] = pos[f, ch] + A4 @ (old[j] - old[ch])
        turn = {h: A1, ch: A4, **{j: A4 for j in self.clavicles}}
        for c in self.chest_kids + self.hip_kids + self.arms:
            pa = self.parents[c]
            new = pos[f, pa] + turn[pa] @ (old[c] - old[pa])
            pos[f, self.sub[c]] += new - old[c]
        if not keep_ankles:
            return
        # a leg that cannot reach its ankle any more (straight already): the body comes toward
        # that foot as far as it must (sits lower, or sways less)
        for _ in range(3):
            worst, move = 0.0, None
            for (hip, _, _, _), want in zip(self.legs, ankles):
                d = want - pos[f, hip]
                excess = np.linalg.norm(d) - 0.997 * sum(bones[hip])
                if excess > worst:
                    worst, move = excess, d / np.linalg.norm(d) * (excess + 1e-4)
            if move is None:
                break
            pos[f, self.above] += move
        fwd = rot[f, h] @ self.fwd0
        for (hip, knee, ankle, moved), want in zip(self.legs, ankles):
            two_bone(rot, pos, f, hip, knee, ankle, moved, want, bend=fwd, lengths=bones[hip])


def refit_torso(rot, pos, rot0, names, parents, kp2d, Rcam, fps=30.0, band=(0.3, 5.0)):
    """The pelvis (turn, and shift across the picture) and Spine1/Spine2/Chest refitted per frame
    to the 2D keypoints (ViTPose's; weak-perspective camera: scale smoothed over a second, offset
    per frame), staying close to GEM-X's pose where the picture says little (turns toward and
    away from the camera). Only the `band` part of the corrections is kept: not slow drift
    (keypoint bias), not jitter. Arms, neck, head and legs keep their world rotations, the
    ankles their places. In place on rot (T,J,3,3) and pos (T,J,3); Rcam: world -> camera
    (x right, y down, z along the line of sight). Returns a report."""
    import numpy as np
    from scipy.optimize import least_squares
    from scipy.spatial.transform import Rotation

    T = rot.shape[0]
    ix = {n: i for i, n in enumerate(names)}
    torso = Torso(names, parents, rot0)
    # observed joints and their weights: the hip joints most; feet and knees anchor the picture
    obs = {"Hips": 1, "Spine1": 1, "Spine2": 1, "Chest": 1, "Neck1": 1, "LeftShoulder": 1, "RightShoulder": 1, "LeftArm": 0.7, "RightArm": 0.7, "LeftLeg": 1.5, "RightLeg": 1.5, "Head": 0.4, "LeftShin": 0.7, "RightShin": 0.7, "LeftFoot": 1, "RightFoot": 1}
    oi = [ix[n] for n in obs]
    wts = np.array(list(obs.values()), dtype=np.float64)
    fixed = [ix[n] for n in ("LeftShin", "RightShin", "LeftFoot", "RightFoot")]  # the legs reach back to them
    K = kp2d[..., :2].astype(np.float64)
    C = kp2d[..., 2].astype(np.float64)
    Pc = np.einsum("ij,tkj->tki", Rcam, pos)
    s = np.empty(T)
    for f in range(T):
        X, Y = Pc[f, oi, :2], K[f, oi]
        Xc, Yc = X - X.mean(0), Y - Y.mean(0)
        s[f] = float((Xc * Yc).sum() / (Xc * Xc).sum())
    s = band_pass(s, fps, 0, 0.6, ramp=0.4)
    Rw = Rcam.T
    # parameters: pelvis turn (3), pelvis shift across the picture (2), Spine1/Spine2/Chest turns
    # (3 each), picture offset (2); turns as rotation vectors in camera axes. Priors (1 sigma):
    # turns about the line of sight 30 deg (pelvis) / 15 deg (spine), toward or away from the
    # camera 4 deg, shifts 5 cm; keypoints trusted to 2 cm.
    deg = math.radians
    sigma = np.array([deg(4), deg(4), deg(30), 0.05, 0.05] + [deg(4), deg(4), deg(15)] * 3)
    unit = 0.02
    rs, ps = rot.copy(), pos.copy()

    def place(f, p, keep):
        Rc = lambda v: Rw @ Rotation.from_rotvec(v).as_matrix() @ Rcam
        torso.apply(rs if not keep else rot, ps if not keep else pos, f, Rc(p[0:3]), Rw @ np.array([p[3], p[4], 0.0]), Rc(p[5:8]), Rc(p[8:11]), Rc(p[11:14]), keep_ankles=keep)

    params = np.zeros((T, 16))
    x = np.zeros(16)
    t0 = time.time()
    for f in range(T):
        sf, w = s[f], wts * C[f, oi]

        def res(p):
            rs[f], ps[f] = rot[f], pos[f]
            place(f, p, False)
            ps[f, fixed] = pos[f, fixed]
            u = sf * (Rcam @ ps[f, oi].T).T[:, :2] + p[14:16]
            return np.concatenate([((u - K[f, oi]) * w[:, None]).ravel() / (sf * unit), p[:14] / sigma])

        if f == 0:
            x[14:16] = (K[f, oi] - sf * Pc[f, oi, :2]).mean(0)
        x = least_squares(res, x, method="lm", x_scale=np.concatenate([sigma, [20.0, 20.0]]), max_nfev=200).x
        params[f] = x
    keep = band_pass(params[:, :14], fps, band[0], band[1])
    for f in range(T):
        place(f, keep[f], True)
    r = lambda a: round(float(a), 2)
    return {
        "seconds": round(time.time() - t0, 1),
        "band_hz": list(band),
        "pelvis_turn_deg_rms": r(np.degrees(keep[:, 2]).std()),
        "pelvis_shift_cm_rms": [r(keep[:, 3].std() * 100), r(keep[:, 4].std() * 100)],
        "spine_turn_deg_rms": [r(np.degrees(keep[:, k]).std()) for k in (7, 10, 13)],
    }


def emphasise(rot, pos, rot0, names, parents, side, depth, Rcam, fps=30.0, band=(0.7, 5.0)):
    """The hips' and the back's movement in `band` (the dance's beat, not slow posture changes)
    made bigger: the pelvis' turn and its shift over the feet, and the turns of Spine1, Spine2
    and Chest on the joint below. By the camera's axes: turns about the line of sight and shifts
    across the picture (what the camera sees) by `side`; turns about the picture's axes and
    shifts toward the camera (what one camera cannot measure) by `depth`. The height is kept;
    arms, neck and head keep their world rotations, the ankles their places. In place."""
    import numpy as np
    from scipy.spatial.transform import Rotation

    if abs(side - 1) < 1e-6 and abs(depth - 1) < 1e-6:
        return
    k = np.array([depth, depth, side])  # camera x (across), y (down), z (line of sight)
    T = rot.shape[0]
    torso = Torso(names, parents, rot0)
    idx = [torso.h, torso.s1, torso.s2, torso.ch]
    D = np.einsum("tjab,jcb->tjac", rot[:, idx], rot0[idx])  # world turns since the T-pose
    W = D.copy()  # each part's own turn on the one below, in world axes: D_j = W_j D_(j-1)
    for j in (1, 2, 3):
        W[:, j] = np.einsum("tab,tcb->tac", D[:, j], D[:, j - 1])
    newW = W.copy()
    for j in range(4):
        q = Rotation.from_matrix(W[:, j])
        # the slow part: quaternions (in one hemisphere) low-passed, so that whole turns of the
        # dancer stay slow however far they go
        qa = q.as_quat()
        for t in range(1, T):
            if np.dot(qa[t], qa[t - 1]) < 0:
                qa[t] = -qa[t]
        qs = band_pass(qa, fps, 0, band[0])
        S = Rotation.from_quat(qs / np.linalg.norm(qs, axis=1, keepdims=True))
        fc = (q * S.inv()).as_rotvec() @ Rcam.T  # the fast part, camera axes
        fc = fc + (k - 1) * band_pass(fc, fps, 0, band[1])
        newW[:, j] = (Rotation.from_rotvec(fc @ Rcam) * S).as_matrix()
    newD = newW.copy()
    for j in (1, 2, 3):
        newD[:, j] = np.einsum("tab,tbc->tac", newW[:, j], newD[:, j - 1])
    A = np.einsum("tkab,tkcb->tkac", newD, D)  # the world turns to add: newD = A D
    la, ra = torso.legs[0][2], torso.legs[1][2]
    rel = pos[:, torso.h] - (pos[:, la] + pos[:, ra]) / 2  # the hips over the ankles
    sway = band_pass(rel - band_pass(rel, fps, 0, band[0]), fps, 0, band[1]) @ Rcam.T
    tp = (sway * np.array([side - 1, 0.0, depth - 1])) @ Rcam
    tp[:, 1] = 0
    for f in range(T):
        torso.apply(rot, pos, f, A[f, 0], tp[f], A[f, 0].T @ A[f, 1], A[f, 1].T @ A[f, 2], A[f, 2].T @ A[f, 3])


def arch_back(rot, pos, rot0, names, parents, amount=1.0, fps=30.0, extend_to=12.0, hold_max=35.0, pulse=10.0):
    """The lower back's arch ("butt out"): the pelvis tipped forward by A about its left-right
    axis while the lower back bends backward by as much (Spine1 0.7 A, Spine2 0.3 A), so the chest
    stays where it was; thighs keep their world rotations (the hips flex), the ankles their places.
    One camera from behind cannot see it, and GEM-X's prior rounds the lower back instead, so A
    comes from posture and timing: in stances (the hip joints low over the ankles) the arch holds
    until the lower back is extended `extend_to` degrees (at most `hold_max`); on the beat it
    pulses by up to `pulse` degrees with the hips (down and back: more). All scaled by `amount`.
    In place. Returns a report."""
    import numpy as np
    from scipy.spatial.transform import Rotation

    if amount <= 0:
        return None
    T = rot.shape[0]
    torso = Torso(names, parents, rot0)
    ix = {n: i for i, n in enumerate(names)}
    h = torso.h
    Dh = np.einsum("tab,cb->tac", rot[:, h], rot0[h])
    Ds2 = np.einsum("tab,cb->tac", rot[:, torso.s2], rot0[torso.s2])
    left, fwd = Dh @ np.array([1.0, 0.0, 0.0]), Dh @ np.array([0.0, 0.0, 1.0])
    # the lower back's bend now (Spine2 on the pelvis, + = rounded forward), slow part
    flex = np.degrees(Rotation.from_matrix(np.einsum("tba,tbc->tac", Dh, Ds2)).as_rotvec()[:, 0])
    # stance: the hip joints' height over the lower ankle, against standing (98th percentile)
    hips = (pos[:, ix["LeftLeg"]] + pos[:, ix["RightLeg"]]) / 2
    ankles = (pos[:, ix["LeftFoot"]] + pos[:, ix["RightFoot"]]) / 2
    height = hips[:, 1] - np.minimum(pos[:, ix["LeftFoot"], 1], pos[:, ix["RightFoot"], 1])
    depth = band_pass(1 - height / np.percentile(height, 98), fps, 0, 0.6)
    stance = np.clip((depth - 0.03) / (0.18 - 0.03), 0, 1)
    stance = stance * stance * (3 - 2 * stance)
    hold = stance * np.clip(band_pass(flex, fps, 0, 0.6) + extend_to, 0, hold_max)
    # the beat: hips going down and back (over the feet, along the body's forward) = more arch
    down = -band_pass(height, fps, 0.8, 4.0)
    back = -band_pass(((hips - ankles) * fwd).sum(1), fps, 0.8, 4.0)
    u = down / max(down.std(), 1e-6) + 0.5 * back / max(back.std(), 1e-6)
    u = np.tanh(u / max(u.std(), 1e-6))
    beat = pulse * (0.4 + 0.6 * stance) * u
    A = np.radians(amount * np.clip(hold + beat, -0.5 * pulse, hold_max + 1.0))  # peaks stay within anatomy
    for f in range(T):
        L = left[f] / np.linalg.norm(left[f])
        turn = lambda a: Rotation.from_rotvec(L * a).as_matrix()
        torso.apply(rot, pos, f, turn(A[f]), np.zeros(3), turn(-0.7 * A[f]), turn(-0.3 * A[f]), np.eye(3))
    deg = np.degrees(A)
    deep = stance > 0.5
    r = lambda x: round(float(x), 1)
    return {"amount": amount, "deg_mean": r(deg.mean()), "deg_p95": r(np.percentile(deg, 95)), "deg_max": r(deg.max()), "in_stances_mean": r(deg[deep].mean()) if deep.any() else None, "stance_share": round(float(deep.mean()), 2), "lower_back_before_deg": r(flex.mean()), "beat_pulse_deg_rms": r(np.degrees(np.radians(amount * beat)).std())}


def video_match(pos, kp2d, Rcam, names, fps=30.0):
    """How much of the movement the video shows (the 2D keypoints) the joints `pos` have, seen
    the same way (turned into the camera's view, scaled to the picture): per measure, the
    regression gain at the dance's beat (the hips' bounce frequency to its second harmonic) and
    in slower moves; 1 = as in the video. {"beat_hz", "beat": {...}, "slow": {...}}."""
    import numpy as np

    ix = {n: i for i, n in enumerate(names)}
    K = kp2d[..., :2].astype(np.float64)
    P = np.einsum("ij,tkj->tki", Rcam, pos)[..., :2]
    feet = lambda q: (q[:, ix["LeftFoot"]] + q[:, ix["RightFoot"]]) / 2
    size = lambda q: np.median(np.linalg.norm(q[:, ix["Head"]] - feet(q), axis=-1))
    scale = size(K) / size(P)
    line = lambda q, a, b: np.unwrap(np.arctan2(q[:, ix[a], 1] - q[:, ix[b], 1], q[:, ix[a], 0] - q[:, ix[b], 0]))
    lean = lambda q: np.arctan2(q[:, ix["Neck1"], 0] - q[:, ix["Hips"], 0], q[:, ix["Hips"], 1] - q[:, ix["Neck1"], 1])
    over = lambda q, c, sc: (q[:, ix["Hips"], c] - feet(q)[:, c]) / sc
    measures = {
        "hip_tilt": (line(K, "LeftLeg", "RightLeg"), line(P, "LeftLeg", "RightLeg")),
        "shoulder_tilt": (line(K, "LeftArm", "RightArm"), line(P, "LeftArm", "RightArm")),
        "torso_lean": (lean(K), lean(P)),
        "hip_sway": (over(K, 0, scale), over(P, 0, 1.0)),
        "hip_bounce": (over(K, 1, scale), over(P, 1, 1.0)),
    }
    # the beat: where the video's hip bounce is strongest, 0.8 to 3.5 Hz
    b = measures["hip_bounce"][0]
    spec = np.abs(np.fft.rfft(b - b.mean()))
    fr = np.fft.rfftfreq(len(b), 1 / fps)
    sel = (fr >= 0.8) & (fr <= 3.5)
    beat = float(fr[sel][np.argmax(spec[sel])]) if sel.any() else 1.6
    out = {"beat_hz": round(beat, 2)}
    for name, (lo, hi) in (("beat", (0.75 * beat, min(2.2 * beat, 6.0))), ("slow", (0.3, 0.75 * beat))):
        row = {}
        for k, (v, p) in measures.items():
            bv, bp = band_pass(v, fps, lo, hi, 0.2), band_pass(p, fps, lo, hi, 0.2)
            row[k] = round(float(np.dot(bp, bv) / max(np.dot(bv, bv), 1e-12)), 2)
        out[name] = {"band_hz": [round(lo, 2), round(hi, 2)], **row}
    return out


def emphasis_factors(spec, before, after):
    """--emphasis: "auto" (from the measured gaps: across the picture, what the refit still
    misses; toward the camera, the gap GEM-X had on what the camera sees, at most 1.8) or
    "<side>[,<depth>]". Returns (side, depth)."""
    import numpy as np

    if spec in (None, "", "1", "off", "none"):
        return 1.0, 1.0
    if spec == "auto":
        med = lambda m: float(np.median([v for k, v in m["beat"].items() if k != "band_hz"]))
        side = float(np.clip(1 / max(med(after), 1e-3), 1.0, 1.5))
        depth = float(np.clip(1 / max(med(before), 1e-3), 1.0, 1.8))
        return round(side, 2), round(depth, 2)
    parts = [float(x) for x in str(spec).split(",")]
    if not all(0.5 <= x <= 3 for x in parts):
        raise ValueError("--emphasis takes auto or factors from 0.5 to 3")
    return parts[0], parts[1] if len(parts) > 1 else parts[0]


def export(result, body, args, workdir, device):
    """GEM-X's result -> motion.bvh (camera in front, cm) + motion.npz. Returns a report."""
    import numpy as np
    import torch

    names = list(body.runtime.public_joint_names)[1:]
    parents = [int(x) - 1 for x in body.runtime.output_joint_parent_ids.tolist()][1:]
    g = result["pred_soma_params_global"]
    rot, pos, rot0, pos0 = world_transforms(body, g, device)
    floor = floor_height(body, g, device)
    pos[..., 1] -= floor
    n = rot.shape[0]
    hips, lleg, rleg = names.index("Hips"), names.index("LeftLeg"), names.index("RightLeg")
    up = np.array([0.0, 1.0, 0.0])
    # the T-pose faces +Z (its left is +X); the dancer's facing per frame turns with the hips
    left0 = pos0[lleg] - pos0[rleg]
    fwd0 = np.cross(left0, up)
    fwd0 /= np.linalg.norm(fwd0)
    turn = np.einsum("tij,jk->tik", rot[:, hips], rot0[hips].T)
    fwd = np.einsum("tij,j->ti", turn, fwd0)
    dancer = math.degrees(math.atan2(np.sin(np.radians([heading(f) for f in fwd])).mean(), np.cos(np.radians([heading(f) for f in fwd])).mean()))
    # where the camera is: world-from-camera from the root's rotation in both frames
    rc = axis_angle_matrix(result["pred_soma_params_incam"]["global_orient"][0].double().numpy())
    rw = axis_angle_matrix(g["global_orient"][0].double().numpy())
    m = np.einsum("tij,tkj->ik", rw, rc)  # sum of R_w R_c^T
    u, _, vt = np.linalg.svd(m)
    c2w = u @ np.diag([1, 1, np.linalg.det(u @ vt)]) @ vt
    toward = c2w @ np.array([0.0, 0.0, -1.0])  # OpenCV camera looks along +Z
    camera = heading(toward)
    turn_to = camera if args.face == "camera" else dancer
    R = yaw(heading(fwd0) - turn_to)
    rot = np.einsum("ij,tkjl->tkil", R, rot)
    pos = np.einsum("ij,tkj->tki", R, pos)
    # the hips and the back as the video shows them (section 4), before the feet are pinned
    torso = None
    if args.refine or args.emphasis not in (None, "1") or args.arch > 0:
        kp = result["conditions"]["kp2d_native77"][0]
        kp = kp.detach().cpu().numpy() if hasattr(kp, "detach") else np.asarray(kp)
        Rcam = c2w.T @ R.T  # turned world -> camera
        match = {"gemx": video_match(pos, kp, Rcam, names)}
        torso = {}
        if args.refine:
            log("refitting the hips and the back to the video's keypoints (CPU, a minute or two) ...")
            torso["refit"] = refit_torso(rot, pos, rot0, names, parents, kp, Rcam)
            match["refit"] = video_match(pos, kp, Rcam, names)
        side, depth = emphasis_factors(args.emphasis, match["gemx"], match.get("refit", match["gemx"]))
        if (side, depth) != (1.0, 1.0):
            emphasise(rot, pos, rot0, names, parents, side, depth, Rcam)
            match["emphasised"] = video_match(pos, kp, Rcam, names)
        torso["emphasis"] = {"side": side, "depth": depth}
        if args.arch > 0:
            torso["arch"] = arch_back(rot, pos, rot0, names, parents, args.arch)
            match["arched"] = video_match(pos, kp, Rcam, names)
        torso["video_match"] = match
    raw_pos = pos.copy()
    locked = lock_feet(rot, pos, names, parents, result["static_conf_logits"][0].detach().cpu().numpy()) if args.lock_feet else None
    # BVH: rest pose = the T-pose with every joint unrotated; each joint's rotation since then
    G = np.einsum("tjab,jcb->tjac", rot, rot0)  # R_world(t) * R_tpose^T
    local = G.copy()
    for j, pa in enumerate(parents):
        if pa >= 0:
            local[:, j] = np.einsum("tba,tbc->tac", G[:, pa], G[:, j])
    offsets = np.zeros((len(names), 3))
    for j, pa in enumerate(parents):
        if pa >= 0:
            offsets[j] = pos0[j] - pos0[pa]
    write_bvh(os.path.join(workdir, "motion.bvh"), names, parents, offsets * 100, local, pos[:, hips] * 100, 30.0)

    def arr(x):
        return x.detach().cpu().numpy() if hasattr(x, "detach") else np.asarray(x)

    raw = result.get("raw_predictions", {})
    save = {
        "fps": np.float32(30.0),
        "joint_names": np.array(names),
        "joint_parents": np.array(parents, dtype=np.int16),
        "joints_world": pos.astype(np.float32),
        "joints_world_before_foot_lock": raw_pos.astype(np.float32),
        "rotations_world": rot.astype(np.float32),
        "tpose_joints": pos0.astype(np.float32),
        "tpose_rotations": rot0.astype(np.float32),
        "facing_turn_degrees": np.float32(heading(fwd0) - turn_to),
        "floor_shift_m": np.float32(floor),
        "camera_to_world": c2w.astype(np.float32),
        "contact_logits": arr(result["static_conf_logits"][0]).astype(np.float32),
        "contact_order": np.array(["left_ankle", "left_foot", "right_ankle", "right_foot", "left_wrist", "right_wrist"]),
        "kp2d_native77": arr(result["conditions"]["kp2d_native77"][0]).astype(np.float32),
        "boxes_xys": arr(result["conditions"]["bbx_xys"][0]).astype(np.float32),
    }
    for space in ("global", "incam"):
        for k, v in result[f"pred_soma_params_{space}"].items():
            save[f"gemx_{space}_{k}"] = arr(v[0]).astype(np.float32)
        for k, v in raw.get(f"pred_soma_params_{space}", {}).items():
            save[f"gemx_raw_{space}_{k}"] = arr(v[0]).astype(np.float32)
    if torso:
        save["torso_report"] = np.array(json.dumps(torso))
    np.savez_compressed(os.path.join(workdir, "motion.npz"), **save)
    feet = [names.index(k) for k in ("LeftFoot", "RightFoot")]
    return {
        "frames": int(n),
        "facing": {"mode": args.face, "camera_heading": round(camera, 1), "dancer_mean_heading": round(dancer, 1), "turned_degrees": round(heading(fwd0) - turn_to, 1)},
        "height_m": round(float(pos0[names.index("HeadEnd"), 1] - min(pos0[feet[0], 1], pos0[feet[1], 1]) + 0.08), 2),
        "travel_m": round(float(np.linalg.norm(pos[:, hips, [0, 2]] - pos[0, hips, [0, 2]], axis=1).max()), 2),
        "contact_fraction": round(float((save["contact_logits"][:, :4] > 0).mean()), 2),
        "foot_lock": locked,
        "floor_cm": round(floor * 100, 1),
        "torso": torso,
    }


def result_from_npz(path):
    """GEM-X's result as an earlier export saved it in motion.npz (its parameters, raw and after
    contact/IK, the contact logits and the 2D keypoints): enough to export again."""
    import numpy as np
    import torch

    z = np.load(path)
    t = lambda k: torch.from_numpy(np.asarray(z[k], dtype=np.float32))[None]
    keys = ("global_orient", "body_pose", "identity_coeffs", "scale_params", "transl")
    if not all(f"gemx_global_{k}" in z.files for k in keys):
        raise ValueError(f"{path} has no GEM-X parameters")
    res = {f"pred_soma_params_{sp}": {k: t(f"gemx_{sp}_{k}") for k in keys} for sp in ("global", "incam")}
    res["raw_predictions"] = {f"pred_soma_params_{sp}": {k: t(f"gemx_raw_{sp}_{k}") for k in keys if f"gemx_raw_{sp}_{k}" in z.files} for sp in ("global", "incam")}
    res["static_conf_logits"] = t("contact_logits")
    res["conditions"] = {"kp2d_native77": t("kp2d_native77"), "bbx_xys": t("boxes_xys")}
    return res


def axis_angle_matrix(aa):
    from scipy.spatial.transform import Rotation

    return Rotation.from_rotvec(aa.reshape(-1, 3)).as_matrix()


def memory(device):
    out = {}
    try:
        import torch

        if device.startswith("cuda") and torch.cuda.is_available():
            out["vram_peak_mb"] = round(torch.cuda.max_memory_allocated() / 2**20)
            out["vram_reserved_peak_mb"] = round(torch.cuda.max_memory_reserved() / 2**20)
    except Exception:
        pass
    try:
        import psutil

        info = psutil.Process().memory_info()
        out["ram_peak_mb"] = round(getattr(info, "peak_wset", info.rss) / 2**20)
    except Exception:
        pass
    return out


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--input", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--start", type=float, default=0.0)
    p.add_argument("--duration", type=float, default=None)
    p.add_argument("--device", default="cuda")
    p.add_argument("--batch", type=int, default=4)
    p.add_argument("--camera", choices=("static", "background"), default="static")
    p.add_argument("--face", choices=("camera", "dancer"), default="camera")
    p.add_argument("--no-foot-lock", dest="lock_feet", action="store_false", help="leave the heels as GEM-X put them")
    p.add_argument("--detect-every", type=int, default=5, help="run the person detector on every n-th frame (1: every frame, as GEM-X does)")
    p.add_argument("--from-pt", help="skip GEM-X: export a motion.pt an earlier run saved")
    p.add_argument("--from-npz", help="skip GEM-X: export again from the motion.npz an earlier export saved")
    p.add_argument("--no-refine", dest="refine", action="store_false", help="keep GEM-X's hips and back (no refit to the 2D keypoints)")
    p.add_argument("--arch", type=float, default=0.0, help="the lower back's arch (pelvis tipped forward, lower back bent back), 0 to 1.5 (0: none)")
    p.add_argument("--emphasis", default="1", help="the beat-band hip and back movement scaled: auto, or <across>[,<toward the camera>] (1 = none)")
    args = p.parse_args()
    if not 0 <= args.arch <= 1.5:
        raise ValueError("--arch must be 0 to 1.5")
    if not 1 <= args.batch <= 16:
        raise ValueError("--batch must be 1 to 16")
    sys.path.insert(0, GEMX)
    import torch

    device = args.device
    if device.startswith("cuda") and not torch.cuda.is_available():
        raise RuntimeError("PyTorch sees no CUDA GPU (use --cpu to run on the processor)")
    os.makedirs(args.out, exist_ok=True)
    t_all = time.time()
    if args.from_pt:
        result = torch.load(args.from_pt, map_location="cpu", weights_only=False)
        seconds, metadata = {}, result.get("video", {})
    elif args.from_npz:
        result = result_from_npz(args.from_npz)
        seconds, metadata = {}, {}
    else:
        result, seconds, metadata = run_gemx(args, args.out)
        torch.save(result, os.path.join(args.out, "motion.pt"))
    t = time.time()
    log("SOMA body: joints and BVH ...")
    body = soma_body(device)
    report = export(result, body, args, args.out, device)
    seconds["export"] = round(time.time() - t, 1)
    seconds["total"] = round(time.time() - t_all, 1)
    src = metadata.get("source", {})
    log("done", json.dumps(seconds))
    return {
        "ok": True,
        **report,
        "seconds": seconds,
        "memory": memory(device),
        "video": {"path": src.get("path", args.input), "start": src.get("requested_start", args.start), "seconds": round(float(src.get("selected_duration") or 0), 2), "fps": src.get("fps"), "size": [src.get("width"), src.get("height")]},
        "postprocessing": {k: v for k, v in result.get("postprocessing", {}).items() if k in ("method", "max_global_translation_change_m")},
    }


if __name__ == "__main__":
    sys.stdout = sys.stderr  # stdout carries only the final JSON line
    try:
        res = main()
    except Exception as e:  # noqa: BLE001
        log(traceback.format_exc())
        res = {"ok": False, "error": f"{type(e).__name__}: {e}"[:600]}
    _out.write(json.dumps(res) + "\n")
    _out.flush()
    sys.exit(0 if res.get("ok") else 1)
