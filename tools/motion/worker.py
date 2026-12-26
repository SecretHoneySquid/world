"""Text-to-motion worker for the game server (server/anim-providers/kimodo.js).

Runs NVIDIA Kimodo (https://github.com/nv-tlabs/kimodo) in this folder's venv. The server starts
it on the first request, sends one JSON object per line on stdin and reads one JSON object per
line on stdout; everything else (progress, warnings) goes to stderr. One job at a time.

  {"id": 1, "op": "status"}
      -> {"id": 1, "ok": true, "cuda": true, "gpu": "...", "model": true, "encoder": true, ...}
  {"id": 2, "op": "generate", "prompt": "A person waves.", "duration": 4.0, "seed": 7,
   "out": "C:/.../job.bvh", "steps": 100}
      -> {"id": 2, "ok": true, "bvh": "C:/.../job.bvh", "frames": 120, "fps": 30, "contacts": "...",
          "seconds": {...}, "memory": {...}}
  {"id": 3, "op": "unload_encoder"}   frees the 8B text encoder (about 16 GB of RAM)
  {"id": 4, "op": "exit"}
Errors: {"id": n, "ok": false, "code": "not_ready" | "gated" | "bad_input" | "failed", "error": "..."}

The text encoder (LLM2Vec on Meta-Llama-3-8B-Instruct) runs on the CPU in bfloat16
(TEXT_ENCODER_DEVICE=cpu), so the GPU only holds the 0.3B motion model (under 3 GB). Prompt
embeddings are cached on disk (cache/embeddings), so a prompt seen before needs no encoder.

Weights live in the Hugging Face cache under HF_HOME (the server sets tools/motion/hf). A gated
download (the Llama weights) reads HF_TOKEN from the environment; this file never prints it.

  python worker.py --fetch    downloads every weight file (run by `npm run motion:fetch`)
  python worker.py --check    prints the status as one JSON line and exits
"""

import gc
import hashlib
import json
import os
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
os.environ.setdefault("HF_HOME", os.path.join(HERE, "hf"))
os.environ.setdefault("TEXT_ENCODER_DEVICE", "cpu")
os.environ.setdefault("TEXT_ENCODER_MODE", "local")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

MODEL = os.environ.get("KIMODO_MODEL", "Kimodo-SOMA-RP-v1.2")
MODEL_REPO = "nvidia/" + MODEL
LLAMA_REPO = "meta-llama/Meta-Llama-3-8B-Instruct"
ADAPTER_REPOS = ["McGill-NLP/LLM2Vec-Meta-Llama-3-8B-Instruct-mntp", "McGill-NLP/LLM2Vec-Meta-Llama-3-8B-Instruct-mntp-supervised"]
LLAMA_FILES = ["config.json", "generation_config.json", "model.safetensors.index.json", "*.safetensors", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "LICENSE", "USE_POLICY.md"]
EMBED_DIR = os.path.join(HERE, "cache", "embeddings")
EMBED_DIM = 4096
MAX_SECONDS = 10.0  # the model's limit (300 frames at 30 fps)

_out = sys.stdout


def log(*args):
    print("[kimodo]", *args, file=sys.stderr, flush=True)


def reply(obj):
    _out.write(json.dumps(obj) + "\n")
    _out.flush()


# ---- what is installed -------------------------------------------------------------------------


def _cached(repo, patterns=None):
    """True if the repo's files are in the local Hugging Face cache (no network)."""
    from huggingface_hub import snapshot_download

    try:
        path = snapshot_download(repo_id=repo, local_files_only=True, allow_patterns=patterns)
    except Exception:
        return False
    if repo == LLAMA_REPO:
        index = os.path.join(path, "model.safetensors.index.json")
        if not os.path.exists(index):
            return False
        with open(index, "r", encoding="utf-8") as f:
            shards = set(json.load(f)["weight_map"].values())
        return all(os.path.exists(os.path.join(path, s)) for s in shards)
    return True


def status():
    import torch

    model = _cached(MODEL_REPO)
    adapters = all(_cached(r) for r in ADAPTER_REPOS)
    llama = _cached(LLAMA_REPO, LLAMA_FILES)
    out = {
        "ok": True,
        "model_name": MODEL,
        "cuda": torch.cuda.is_available(),
        "gpu": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
        "torch": torch.__version__,
        "model": model,
        "adapters": adapters,
        "llama": llama,
        "encoder": adapters and llama,
        "cached_prompts": len([f for f in os.listdir(EMBED_DIR) if f.endswith(".npy")]) if os.path.isdir(EMBED_DIR) else 0,
    }
    try:
        import motion_correction  # noqa: F401

        out["postprocess"] = True
    except Exception:
        out["postprocess"] = False
    return out


def fetch():
    """Downloads the motion model, the encoder adapters and the gated Llama weights."""
    from huggingface_hub import snapshot_download
    from huggingface_hub.utils import GatedRepoError, RepositoryNotFoundError

    for repo, patterns in [(MODEL_REPO, None), *[(r, None) for r in ADAPTER_REPOS], (LLAMA_REPO, LLAMA_FILES)]:
        log(f"fetching {repo} ...")
        t0 = time.time()
        try:
            snapshot_download(repo_id=repo, allow_patterns=patterns)
        except (GatedRepoError, RepositoryNotFoundError) as e:
            log(f"{repo} is gated: accept its licence on https://huggingface.co/{repo}, wait for approval, put HF_TOKEN=<a Hugging Face read token> in world/.env and run npm run motion:fetch again")
            log(type(e).__name__)
            return 2
        log(f"  done in {time.time() - t0:.0f} s")
    log("all weights are in", os.environ["HF_HOME"])
    return 0


# ---- the model -----------------------------------------------------------------------------------


class NotReady(Exception):
    pass


class CachedTextEncoder:
    """Kimodo's text encoder with a disk cache of prompt embeddings; the 8B model loads on demand."""

    def __init__(self):
        self.real = None
        self.device = "cpu"
        self.dtype = None
        self.loaded_seconds = None

    def to(self, device=None, dtype=None):
        return self

    def eval(self):
        return self

    def ensure(self):
        if self.real is not None:
            return
        if not _cached(LLAMA_REPO, LLAMA_FILES) or not all(_cached(r) for r in ADAPTER_REPOS):
            raise NotReady("the text encoder's weights are not downloaded (Meta-Llama-3-8B-Instruct is gated: accept its licence on Hugging Face, put HF_TOKEN in world/.env, then run npm run motion:fetch)")
        from kimodo.model.llm2vec.llm2vec_wrapper import LLM2VecEncoder

        t0 = time.time()
        log("loading the text encoder on the CPU (about 16 GB of RAM) ...")
        self.real = LLM2VecEncoder(
            base_model_name_or_path=ADAPTER_REPOS[0],
            peft_model_name_or_path=ADAPTER_REPOS[1],
            dtype="bfloat16",
            llm_dim=EMBED_DIM,
            device="cpu",
        )
        self.loaded_seconds = time.time() - t0
        log(f"text encoder loaded in {self.loaded_seconds:.1f} s")

    def unload(self):
        if self.real is not None:
            self.real = None
            gc.collect()
            log("text encoder unloaded")

    def embed(self, text):
        import numpy as np

        if not text.strip():
            return np.zeros(EMBED_DIM, dtype=np.float32), False
        key = hashlib.sha1(text.encode("utf-8")).hexdigest()
        path = os.path.join(EMBED_DIR, key + ".npy")
        if os.path.exists(path):
            return np.load(path), True
        self.ensure()
        feat, _ = self.real([text])
        e = feat.reshape(-1, EMBED_DIM)[0].float().cpu().numpy().astype(np.float32)
        os.makedirs(EMBED_DIR, exist_ok=True)
        np.save(path + ".tmp.npy", e)
        os.replace(path + ".tmp.npy", path)
        return e, False

    def __call__(self, texts):
        import numpy as np
        import torch

        if isinstance(texts, str):
            texts = [texts]
        feats = [self.embed(t)[0] for t in texts]
        tensor = torch.from_numpy(np.stack(feats)[:, None, :])
        return tensor, [1] * len(texts)


_model = None
_encoder = CachedTextEncoder()


def get_model():
    global _model
    if _model is not None:
        return _model, 0.0
    if not _cached(MODEL_REPO):
        raise NotReady(f"the motion model ({MODEL}) is not downloaded: run npm run motion:fetch")
    import torch
    from kimodo import load_model

    if not torch.cuda.is_available():
        raise NotReady("PyTorch sees no CUDA GPU")
    os.environ["HF_HUB_OFFLINE"] = "1"  # everything is local: no network round trips
    t0 = time.time()
    _model = load_model(MODEL, device="cuda:0", default_family="Kimodo", text_encoder=_encoder)
    took = time.time() - t0
    log(f"{MODEL} loaded on the GPU in {took:.1f} s")
    return _model, took


def generate(req):
    import numpy as np
    import torch
    from kimodo.exports.bvh import save_motion_bvh
    from kimodo.sanitize import sanitize_texts
    from kimodo.skeleton import SOMASkeleton30, global_rots_to_local_rots
    from kimodo.tools import seed_everything

    prompt = str(req.get("prompt") or "").strip()
    if not prompt and not req.get("unconditional"):
        raise ValueError("prompt is empty")
    duration = float(req.get("duration") or 5.0)
    if not (0.5 <= duration <= MAX_SECONDS):
        raise ValueError(f"duration must be 0.5 to {MAX_SECONDS} s")
    out = str(req.get("out") or "")
    if not out.lower().endswith(".bvh"):
        raise ValueError("out must be a .bvh path")
    steps = int(req.get("steps") or 100)
    if not (10 <= steps <= 200):
        raise ValueError("steps must be 10 to 200")

    t_all = time.time()
    model, load_s = get_model()
    text = sanitize_texts([prompt])[0] if prompt else ""
    t0 = time.time()
    _, cached = _encoder.embed(text)
    encode_s = time.time() - t0
    encoder_load_s = _encoder.loaded_seconds if not cached else 0.0
    _encoder.loaded_seconds = None

    if torch.cuda.is_available():
        torch.cuda.reset_peak_memory_stats()
    seed = req.get("seed")
    if seed is not None:
        seed_everything(int(seed))
    frames = int(round(duration * model.fps))
    t0 = time.time()
    with torch.inference_mode():
        output = model(
            [text],
            [frames],
            constraint_lst=[],
            num_denoising_steps=steps,
            num_samples=1,
            multi_prompt=True,
            post_processing=bool(req.get("postprocess")) and status_postprocess(),
            return_numpy=True,
            progress_bar=lambda x: x,
        )
    if torch.cuda.is_available():
        torch.cuda.synchronize()
    gen_s = time.time() - t0

    skeleton = model.skeleton
    if isinstance(skeleton, SOMASkeleton30):
        skeleton = skeleton.somaskel77.to(model.device)
    joints_pos = torch.from_numpy(output["posed_joints"][0]).to(model.device)
    joints_rot = torch.from_numpy(output["global_rot_mats"][0]).to(model.device)
    local_rot_mats = global_rots_to_local_rots(joints_rot, skeleton)
    root_positions = joints_pos[:, skeleton.root_idx, :]
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    save_motion_bvh(out, local_rot_mats, root_positions, skeleton=skeleton, fps=model.fps, standard_tpose=True)
    contacts = output.get("foot_contacts")
    contact_str = None
    if contacts is not None:
        c = np.asarray(contacts[0]).reshape(frames, -1) > 0.5
        # per frame: left heel, left toe, right heel, right toe -> "LR" bits as one digit 0-3
        contact_str = "".join(str(int(r[0] or r[1]) | (int(r[2] or r[3]) << 1)) for r in c) if c.shape[1] >= 4 else None

    mem = {}
    if torch.cuda.is_available():
        mem["vram_peak_mb"] = round(torch.cuda.max_memory_allocated() / 2**20)
        mem["vram_reserved_mb"] = round(torch.cuda.memory_reserved() / 2**20)
    try:
        import psutil

        mem["rss_mb"] = round(psutil.Process().memory_info().rss / 2**20)
    except Exception:
        pass
    return {
        "ok": True,
        "bvh": out,
        "text": text,
        "frames": frames,
        "fps": model.fps,
        "contacts": contact_str,
        "cached_prompt": cached,
        "seconds": {"model_load": round(load_s, 2), "encoder_load": round(encoder_load_s or 0, 2), "encode": round(encode_s, 2), "generate": round(gen_s, 2), "total": round(time.time() - t_all, 2)},
        "memory": mem,
    }


def status_postprocess():
    try:
        import motion_correction  # noqa: F401

        return True
    except Exception:
        return False


def serve():
    import torch  # noqa: F401  (fail early, before saying ready)
    import kimodo  # noqa: F401

    reply({"ready": True, "pid": os.getpid()})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            reply({"ok": False, "code": "bad_input", "error": "not JSON"})
            continue
        rid = req.get("id")
        op = req.get("op")
        try:
            if op == "status":
                res = status()
            elif op == "generate":
                res = generate(req)
            elif op == "unload_encoder":
                _encoder.unload()
                res = {"ok": True}
            elif op == "exit":
                reply({"id": rid, "ok": True})
                break
            else:
                res = {"ok": False, "code": "bad_input", "error": f"unknown op {op!r}"}
        except NotReady as e:
            res = {"ok": False, "code": "not_ready", "error": str(e)}
        except ValueError as e:
            res = {"ok": False, "code": "bad_input", "error": str(e)}
        except Exception as e:  # noqa: BLE001
            msg = f"{type(e).__name__}: {e}"
            gated = "gated" in msg.lower() or "401" in msg or "403" in msg
            log(traceback.format_exc())
            res = {"ok": False, "code": "gated" if gated else "failed", "error": msg[:500]}
        res["id"] = rid
        reply(res)


if __name__ == "__main__":
    if "--fetch" in sys.argv:
        sys.exit(fetch())
    if "--check" in sys.argv:
        print(json.dumps(status()))
        sys.exit(0)
    # stdout carries only the protocol: anything a library prints goes to stderr
    _out = sys.stdout
    sys.stdout = sys.stderr
    serve()
