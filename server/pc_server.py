"""Live Translate PC 서버: 폰이 보낸 화면 캡처를 PC 에서 글자 찾기 -> OCR -> 번역해서 번역 박스로 돌려준다.

사용 (프로젝트 루트에서):
    server/.venv/Scripts/python server/pc_server.py [--host 0.0.0.0] [--port 8765]

처음 실행하면 접속 토큰(server/token.txt)을 만들고, 폰 확장 설정에 넣을 주소와 토큰을 출력한다.
같은 Wi-Fi 의 폰이 이 PC 의 IP 로 접속한다 (윈도 방화벽이 물으면 '개인 네트워크' 허용).

처리: PP-OCRv5 det(글자 상자) -> 덩어리로 묶기 -> 세로 일본어는 manga-ocr(말풍선 단위), 그 외는 PP-OCRv5 rec(줄 단위)
      -> 일본어->한국어 번역(models-direct/ja-ko 의 cross/step 모델, 문장별 병렬) -> 폰 화면 좌표의 번역 박스.
지원: 일본어(ja)->한국어. 그 밖의 언어는 {"unsupported": true} 를 돌려주고 폰이 자기 안에서 처리한다.
"""
import argparse
import base64
import io
import json
import math
import os
import re
import secrets
import socket
import sys
import threading
import time
import unicodedata
import hashlib
from collections import deque
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import onnxruntime as ort
from PIL import Image
from scipy import ndimage

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
PP = os.path.join(ROOT, "server-models", "ppocr")
MANGA = os.path.join(ROOT, "server-models", "manga")
JA = os.path.join(ROOT, "models-direct", "ja-ko")
THREADS = max(2, min(8, (os.cpu_count() or 4) // 2))

# ---------------------------------------------------------------- ONNX 세션


def session(path, threads=1, gpu=False):
    so = ort.SessionOptions()
    so.intra_op_num_threads = threads
    so.log_severity_level = 3
    if gpu and "DmlExecutionProvider" in ort.get_available_providers():  # onnxruntime-directml (Windows GPU)
        so.enable_mem_pattern = False
        so.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        return ort.InferenceSession(path, so, providers=["DmlExecutionProvider", "CPUExecutionProvider"])
    return ort.InferenceSession(path, so, providers=["CPUExecutionProvider"])


class Models:
    """첫 요청 때 한 번만 올린다."""

    def __init__(self):
        self.lock = threading.Lock()
        self.ready = False

    def load(self):
        with self.lock:
            if self.ready:
                return
            t = time.time()
            self.det = session(os.path.join(PP, "det", "inference.onnx"), 2, gpu=True)  # 검출은 GPU 가 9배쯤 빠름
            # 기본은 mobile 인식 모델. PP_REC=server 면 큰 모델 (server/fetch_models.py ppserver) — 만화 말풍선에선 오히려 더 틀려서 기본은 끔
            rd = "rec_server" if os.environ.get("PP_REC") == "server" else "rec"
            self.rec = session(os.path.join(PP, rd, "inference.onnx"), 1)
            self.rec_dict = json.load(open(os.path.join(PP, rd, "dict.json"), encoding="utf-8"))
            self.rec_name = rd
            self.m_enc = session(os.path.join(MANGA, "encoder_model_quantized.onnx"), 2)
            self.m_dec = session(os.path.join(MANGA, "decoder_model_quantized.onnx"), 1)
            self.m_vocab = open(os.path.join(MANGA, "vocab.txt"), encoding="utf-8").read().split("\n")
            import fugashi
            from tokenizers import Tokenizer

            self.tagger = fugashi.Tagger()
            self.src_vocab = {w.rstrip("\r"): i for i, w in enumerate(open(os.path.join(JA, "src_vocab.txt"), encoding="utf-8").read().split("\n"))}
            self.trg = Tokenizer.from_file(os.path.join(JA, "trg_tokenizer.json"))
            self.t_enc = session(os.path.join(JA, "encoder.onnx"), 1)
            self.t_cross = session(os.path.join(JA, "cross.onnx"), 1)
            self.t_step = session(os.path.join(JA, "step.onnx"), 1)
            self.ready = True
            # GPU 모델은 첫 실행이 느리므로 미리 한 번 돌려 둔다
            warm = Image.new("RGB", (640, 1280), "white")
            detect(warm)
            if os.path.exists(CTD_PATH):
                ctd_groups(warm, [])
            print(f"모델 로딩 {time.time() - t:.1f}초", flush=True)


M = Models()
POOL = ThreadPoolExecutor(THREADS)

# ---------------------------------------------------------------- 글자 상자 검출 (PP-OCRv5 det, DB 후처리)


DET_LOCK = threading.Lock()
_CTD = []
CTD_PATH = os.path.join(ROOT, "server-models", "ctd", "comic-text-detector.onnx")


def ctd_groups(img, boxes, conf=0.4, iou=0.35):
    """만화 글 덩어리 검출 모델(comic-text-detector)로 말풍선/글 덩어리를 찾고, 그 안에 든 글자 상자들을 묶는다.
    규칙으로 묶을 때보다 말풍선과 옆 효과음이 섞이지 않는다."""
    if not _CTD:
        _CTD.append(session(CTD_PATH, 4, gpu=True))
    W, H = img.size
    r = 1024 / max(W, H)
    w, h = round(W * r), round(H * r)
    a = np.full((1024, 1024, 3), 114, np.float32)
    a[:h, :w] = np.asarray(img.convert("RGB").resize((w, h), Image.BILINEAR), np.float32)
    x = np.ascontiguousarray((a / 255).transpose(2, 0, 1)[None])
    with DET_LOCK:
        blk = _CTD[0].run(["blk"], {"images": x})[0][0]
    sc = blk[:, 4] * blk[:, 5:].max(1)
    blk, sc = blk[sc > conf], sc[sc > conf]
    rects = np.stack([blk[:, 0] - blk[:, 2] / 2, blk[:, 1] - blk[:, 3] / 2, blk[:, 0] + blk[:, 2] / 2, blk[:, 1] + blk[:, 3] / 2], 1) / r
    keep = []
    for i in np.argsort(-sc):  # NMS
        b = rects[i]
        ok = True
        for j in keep:
            c = rects[j]
            iw = max(0, min(b[2], c[2]) - max(b[0], c[0]))
            ih = max(0, min(b[3], c[3]) - max(b[1], c[1]))
            inter = iw * ih
            if inter / ((b[2] - b[0]) * (b[3] - b[1]) + (c[2] - c[0]) * (c[3] - c[1]) - inter + 1e-6) > iou:
                ok = False
                break
        if ok:
            keep.append(i)
    groups = []
    for i in keep:
        x0, y0, x1, y1 = (float(v) for v in rects[i])
        inside = [q for q in boxes if x0 - 4 <= (q["x0"] + q["x1"]) / 2 <= x1 + 4 and y0 - 4 <= (q["y0"] + q["y1"]) / 2 <= y1 + 4]
        bs = inside or [dict(x0=max(0, x0), y0=max(0, y0), x1=min(W, x1), y1=min(H, y1), score=float(sc[i]))]
        groups.append(dict(boxes=bs, x0=min(q["x0"] for q in bs), y0=min(q["y0"] for q in bs), x1=max(q["x1"] for q in bs), y1=max(q["y1"] for q in bs)))
    return groups


def detect(img, limit=1920, thresh=0.2, box_thresh=0.35, unclip=1.5):
    W, H = img.size
    r = min(1.0, limit / max(W, H))
    w = max(32, round(W * r / 32) * 32)
    h = max(32, round(H * r / 32) * 32)
    a = np.asarray(img.convert("RGB").resize((w, h), Image.BILINEAR), dtype=np.float32) / 255.0
    mean = np.array([0.485, 0.456, 0.406], np.float32)
    std = np.array([0.229, 0.224, 0.225], np.float32)
    a = (a[:, :, ::-1] - mean) / std  # PaddleOCR 은 BGR 순서
    x = np.ascontiguousarray(a.transpose(2, 0, 1)[None])
    with DET_LOCK:  # DirectML 세션은 동시에 돌리면 안 된다
        prob = M.det.run(None, {M.det.get_inputs()[0].name: x})[0][0, 0]
    lab, n = ndimage.label(prob > thresh)
    out = []
    if n:
        idx = np.arange(1, n + 1)
        cnt = ndimage.sum_labels(np.ones_like(prob), lab, idx)
        mean_p = ndimage.mean(prob, lab, idx)
        for k, sl in enumerate(ndimage.find_objects(lab)):
            if sl is None:
                continue
            y0, y1 = sl[0].start, sl[0].stop - 1
            x0, x1 = sl[1].start, sl[1].stop - 1
            bw, bh = x1 - x0 + 1, y1 - y0 + 1
            if cnt[k] < 12 or min(bw, bh) < 3 or mean_p[k] < box_thresh:
                continue
            d = bw * bh * unclip / (2 * (bw + bh))  # DB 의 shrink 복원
            out.append((max(0, x0 - d), max(0, y0 - d), min(w, x1 + 1 + d), min(h, y1 + 1 + d), float(mean_p[k])))
    sx, sy = W / w, H / h
    boxes = [dict(x0=b[0] * sx, y0=b[1] * sy, x1=b[2] * sx, y1=b[3] * sy, score=b[4]) for b in out]
    return [b for b in boxes if min(b["x1"] - b["x0"], b["y1"] - b["y0"]) >= 8]


def guess_vertical(boxes):
    v = hz = 0.0
    n = 0
    for b in boxes:
        w, h = b["x1"] - b["x0"], b["y1"] - b["y0"]
        if min(w, h) < 12 or max(w, h) < 40:
            continue
        n += 1
        if h >= 1.5 * w:
            v += w * h
        elif w >= 1.5 * h:
            hz += w * h
    return (v > hz) if (n >= 2 and v + hz > 0) else None


# ---------------------------------------------------------------- 덩어리로 묶기 (폰 확장의 detectBlocks 와 같은 규칙)


def th(b):
    return min(b["x1"] - b["x0"], b["y1"] - b["y0"])


def tall(b):
    return b["y1"] - b["y0"] >= 1.5 * (b["x1"] - b["x0"])


def cluster(boxes, vert, W, H):
    root = list(range(len(boxes)))

    def find(i):
        while root[i] != i:
            root[i] = root[root[i]]
            i = root[i]
        return i

    for i in range(len(boxes)):
        for j in range(i + 1, len(boxes)):
            a, b = boxes[i], boxes[j]
            ta, tb = th(a), th(b)
            if vert and (not tall(a) or not tall(b)):
                continue  # 세로쓰기: 열끼리만 묶는다
            gx = max(a["x0"], b["x0"]) - min(a["x1"], b["x1"])
            gy = max(a["y0"], b["y0"]) - min(a["y1"], b["y1"])
            inter = max(0, -gx) * max(0, -gy)
            area = lambda q: (q["x1"] - q["x0"]) * (q["y1"] - q["y0"])
            if inter > 0.15 * min(area(a), area(b)) and min(ta, tb) >= 0.45 * max(ta, tb):
                root[find(i)] = find(j)
                continue
            if min(ta, tb) < 0.5 * max(ta, tb):
                continue
            g = 0.8 * max(ta, tb)
            if tall(a) and tall(b):
                if gx <= 0.3 * min(ta, tb) and gy <= g:
                    root[find(i)] = find(j)
            elif gx <= g and gy <= g:
                root[find(i)] = find(j)
    by = {}
    for i, b in enumerate(boxes):
        by.setdefault(find(i), []).append(b)
    groups = []
    for bs in by.values():
        med = sorted(th(b) for b in bs)[len(bs) // 2]
        pad = max(24, round(0.8 * med))
        groups.append(
            dict(
                boxes=bs,
                x0=max(0, math.floor(min(b["x0"] for b in bs) - pad)),
                y0=max(0, math.floor(min(b["y0"] for b in bs) - pad)),
                x1=min(W, math.ceil(max(b["x1"] for b in bs) + pad)),
                y1=min(H, math.ceil(max(b["y1"] for b in bs) + pad)),
            )
        )
    again = True
    while again:  # 여백까지 포함한 사각형이 많이 겹치면 합친다
        again = False
        for i in range(len(groups)):
            for j in range(i + 1, len(groups)):
                a, b = groups[i], groups[j]
                ia = max(0, min(a["x1"], b["x1"]) - max(a["x0"], b["x0"])) * max(0, min(a["y1"], b["y1"]) - max(a["y0"], b["y0"]))
                ux = max(a["x1"], b["x1"]) - min(a["x0"], b["x0"])
                uy = max(a["y1"], b["y1"]) - min(a["y0"], b["y0"])
                sa = (a["x1"] - a["x0"]) * (a["y1"] - a["y0"])
                sb = (b["x1"] - b["x0"]) * (b["y1"] - b["y0"])
                if ia > 0.25 * min(sa, sb) and ux * uy < 0.12 * W * H:
                    groups[i] = dict(boxes=a["boxes"] + b["boxes"], x0=min(a["x0"], b["x0"]), y0=min(a["y0"], b["y0"]), x1=max(a["x1"], b["x1"]), y1=max(a["y1"], b["y1"]))
                    groups.pop(j)
                    again = True
                    break
            if again:
                break
    groups = [g for g in groups if not (len(g["boxes"]) == 1 and g["boxes"][0]["score"] < 0.5 and th(g["boxes"][0]) < 20)]
    groups.sort(key=lambda g: -(g["x1"] - g["x0"]) * (g["y1"] - g["y0"]))
    return groups[:24]


# ---------------------------------------------------------------- OCR


def cjk_count(t):
    return len(re.findall(r"[぀-ヿ一-鿿]", t))


LANGS = {"ja": "ja", "zh-CN": "zh", "zh": "zh", "en": "en"}  # 확장의 언어 코드 -> 서버 내부 코드


def src_count(t, lang):
    """원문 언어의 글자 수 (일본어: 가나+한자, 중국어: 한자, 영어: 알파벳)"""
    if lang == "en":
        return len(re.findall(r"[A-Za-z]", t))
    if lang == "zh":
        return len(re.findall(r"[一-鿿]", t))
    return cjk_count(t)


def read_manga(img, rect, max_len=48):
    """말풍선(글 덩어리) 하나의 크롭 -> (문자열, 평균 확률). 224x224 ViT 인코더 + 그리디 디코딩."""
    c = img.crop(rect).convert("L").resize((224, 224), Image.BILINEAR)
    v = (np.asarray(c, np.float32) / 255 - 0.5) / 0.5
    x = np.ascontiguousarray(np.stack([v, v, v])[None])
    hidden = M.m_enc.run(None, {M.m_enc.get_inputs()[0].name: x})[0]
    mask = np.ones((1, hidden.shape[1]), np.int64)
    names = [i.name for i in M.m_dec.get_inputs()]
    ids = [2]
    probs = []
    for _ in range(max_len):
        feed = {"input_ids": np.array([ids], np.int64), "encoder_hidden_states": hidden}
        if "encoder_attention_mask" in names:
            feed["encoder_attention_mask"] = mask
        lg = M.m_dec.run(None, feed)[0][0, -1]
        e = np.exp(lg - lg.max())
        p = e / e.sum()
        best = int(p.argmax())
        if best == 3:  # [SEP]
            break
        ids.append(best)
        probs.append(float(p[best]))
    text = ""
    for i in ids[1:]:
        t = M.m_vocab[i] if i < len(M.m_vocab) else ""
        if re.fullmatch(r"\[(PAD|CLS|SEP|UNK|MASK)\]", t):
            continue
        text += t[2:] if t.startswith("##") else t
    return re.sub(r"\s+", "", text).replace("…", "..."), (sum(probs) / len(probs) if probs else 0.0)


def read_rec(img, b):
    """PP-OCRv5 rec 로 박스 하나를 읽는다. 세로로 긴 박스는 90도 돌려서 읽는다. -> (문자열, 신뢰도 0~100)"""
    c = img.crop((int(b["x0"]), int(b["y0"]), math.ceil(b["x1"]), math.ceil(b["y1"]))).convert("RGB")
    if tall(b):
        c = c.rotate(90, expand=True)
    H = 48
    w = min(3200, max(16, math.ceil(H * c.width / c.height)))
    W = max(320, w)
    canvas = Image.new("RGB", (W, H), (128, 128, 128))
    canvas.paste(c.resize((w, H), Image.BILINEAR), (0, 0))
    a = (np.asarray(canvas, np.float32)[:, :, ::-1] / 255 - 0.5) / 0.5
    x = np.ascontiguousarray(a.transpose(2, 0, 1)[None])
    o = M.rec.run(None, {M.rec.get_inputs()[0].name: x})[0][0]  # [T, C]
    if abs(float(o[0].sum()) - 1) > 0.05:
        e = np.exp(o - o.max(-1, keepdims=True))
        o = e / e.sum(-1, keepdims=True)
    idx = o.argmax(-1)
    text, last, ps = "", 0, []
    for t, k in enumerate(idx):
        if k != 0 and k != last:
            text += M.rec_dict[k] if k < len(M.rec_dict) else ""
            ps.append(float(o[t, k]))
        last = k
    return text, (sum(ps) / len(ps) * 100 if ps else 0.0)


def keep_line(text, conf, lang="ja"):
    t = re.sub(r"\s+", "", text)
    if conf < 60 or len(t) < 2 or not re.search(r"\w", t):
        return False
    if src_count(t, lang) < 1:
        return False
    if lang != "en" and len(re.findall(r"[A-Za-z0-9]", t)) > 0.3 * len(t):
        return False
    return True


PP_SURE = 90  # PP-OCR 결과를 그대로 믿는 평균 신뢰도 (줄마다 최소 70)


def ocr_group(img, g, vert, lang="ja"):
    """덩어리 하나 -> {text, bbox, lh} 또는 None"""
    bs = g["boxes"]
    cols = [b for b in bs if tall(b)]
    if VLM.ready:  # 비전 모델: 덩어리를 통째로 읽는다 (세로/가로 모두). 실패하면 아래 기존 OCR
        try:
            x0, y0 = min(b["x0"] for b in bs), min(b["y0"] for b in bs)
            x1, y1 = max(b["x1"] for b in bs), max(b["y1"] for b in bs)
            pad = 8
            rect = (max(0, int(x0 - pad)), max(0, int(y0 - pad)), min(img.width, math.ceil(x1 + pad)), min(img.height, math.ceil(y1 + pad)))
            if lang == "zh" and not (vert and cols):
                # 중국어/영어 가로 글은 PP-OCR 이 원래 강하다 (VLM 은 만화 일본어용이라 한자를 가끔 틀림): 모든 줄이 확실하면 PP 결과를 쓴다
                pr = [(b, *read_rec(img, b)) for b in sorted(bs, key=lambda q: (q["y0"], q["x0"]))]
                cs = [c for _, _, c in pr]
                if cs and sum(cs) / len(cs) >= PP_SURE and min(cs) >= 70 and all(src_count(t, lang) >= 1 for _, t, _ in pr):
                    text = (" " if lang == "en" else "").join(t.strip() for _, t, _ in pr)
                    if not is_sfx(text, lang):
                        lh = sum(b["y1"] - b["y0"] for b in bs) / len(bs)
                        return dict(text=text, bbox=(x0, y0, x1, y1), lh=lh, lines=len(bs), conf=min(c for _, _, c in pr) / 100)
            if "prefilter" in OPT:  # 가장 큰 상자를 가벼운 OCR 로 먼저 읽어서, 일본어가 없거나(UI·무늬) 효과음이면 건너뛴다
                big = sorted(bs, key=lambda q: -(q["x1"] - q["x0"]) * (q["y1"] - q["y0"]))[:3]
                reads = [read_rec(img, q) for q in big]
                pt, pc = reads[0]
                if all(src_count(t, lang) == 0 for t, _ in reads) or (len(bs) == 1 and pc >= 80 and is_sfx(pt, lang)):
                    STATS["skip"] += 1
                    return None
            text = read_vlm(img, rect, lang)
            v = vert and bool(cols)
            if len(bs) >= 2 and is_sfx(text, lang):
                # 말풍선과 옆의 효과음이 한 덩어리로 묶이면 효과음만 읽힐 때가 있다 -> 상자(열/줄)마다 따로 읽어 효과음이 아닌 것만 잇는다
                order = sorted(bs, key=lambda q: -q["x1"]) if v else sorted(bs, key=lambda q: q["y0"])
                keep = []
                for b in order:
                    r = (max(0, int(b["x0"] - pad)), max(0, int(b["y0"] - pad)), min(img.width, math.ceil(b["x1"] + pad)), min(img.height, math.ceil(b["y1"] + pad)))
                    t = read_vlm(img, r, lang)
                    if not is_sfx(t, lang):
                        keep.append((b, t))
                if keep:  # 효과음 상자를 뺀 나머지 영역을 한 번에 다시 읽는다 (상자 하나가 여러 열을 덮으면 중복되므로 이어 붙이지 않음)
                    bs = [b for b, _ in keep]
                    x0, y0 = min(b["x0"] for b in bs), min(b["y0"] for b in bs)
                    x1, y1 = max(b["x1"] for b in bs), max(b["y1"] for b in bs)
                    text = keep[0][1] if len(keep) == 1 else read_vlm(img, (max(0, int(x0 - pad)), max(0, int(y0 - pad)), min(img.width, math.ceil(x1 + pad)), min(img.height, math.ceil(y1 + pad))), lang)
            if src_count(text, lang) < 1 or is_sfx(text, lang):
                return None
            lh = sum((b["x1"] - b["x0"]) if v else (b["y1"] - b["y0"]) for b in bs) / len(bs)
            return dict(text=text, bbox=(x0, y0, x1, y1), lh=lh, lines=len(bs), conf=1.0)
        except Exception as e:  # noqa: BLE001
            print("VLM 실패, 기존 OCR 로:", e, flush=True)
    if vert and cols:
        x0, y0 = min(b["x0"] for b in cols), min(b["y0"] for b in cols)
        x1, y1 = max(b["x1"] for b in cols), max(b["y1"] for b in cols)
        pad = 6
        rect = (max(0, int(x0 - pad)), max(0, int(y0 - pad)), min(img.width, math.ceil(x1 + pad)), min(img.height, math.ceil(y1 + pad)))
        lh = sum(b["x1"] - b["x0"] for b in cols) / len(cols)
        mean_score = sum(b["score"] for b in cols) / len(cols)
        # 열마다 PP rec 로 읽고(오른쪽 열부터), 말풍선 통째로 manga-ocr 로도 읽어서 신뢰도로 고른다:
        #  1) 모든 열이 PP 신뢰도 88 이상 -> PP (열 단위로 정확)  2) manga 확률 0.85 이상 -> manga  3) 신뢰도 높은 PP 열만 이어 붙임
        pp = []
        for b in sorted(cols, key=lambda q: -q["x0"]):
            t, c = read_rec(img, b)
            pp.append((re.sub(r"\s+", "", t), c))
        good = [t for t, c in pp if c >= 88 and len(t) >= 2]
        text, conf = None, 0.0
        if len(good) == len(pp):
            text, conf = "".join(good), min(c for _, c in pp) / 100
        else:
            mt, mp = read_manga(img, rect)
            # 효과음/그림 속 무늬를 엉뚱한 글자로 읽는 것을 거른다
            if mp >= 0.85 and len(mt) >= 2 and not (len(mt) <= 3 and mean_score < 0.75):
                text, conf = mt, mp
            elif good and cjk_count("".join(good)) >= 4:
                text, conf = "".join(good), 0.88
        if not text or cjk_count(text) < 1:
            return None
        return dict(text=text, bbox=(x0, y0, x1, y1), lh=lh, lines=1, conf=conf)
    lines = []
    for b in sorted(bs, key=lambda q: (q["y0"], q["x0"])):
        text, conf = read_rec(img, b)
        if keep_line(text, conf, lang):
            lines.append((b, text, conf))
    if not lines:
        return None
    x0, y0 = min(b["x0"] for b, _, _ in lines), min(b["y0"] for b, _, _ in lines)
    x1, y1 = max(b["x1"] for b, _, _ in lines), max(b["y1"] for b, _, _ in lines)
    lh = sum((b["x1"] - b["x0"]) if tall(b) else (b["y1"] - b["y0"]) for b, _, _ in lines) / len(lines)
    return dict(text=(" " if lang == "en" else "").join(t.strip() for _, t, _ in lines), bbox=(x0, y0, x1, y1), lh=lh, lines=len(lines), conf=sum(c for _, _, c in lines) / len(lines) / 100)


def is_sfx(t, lang="ja"):
    """효과음/의성어로 보이는 짧은 글 (일본어: 한자 없이 가나 4자 이하, 또는 ♡ 가 붙은 짧은 글)"""
    core = re.sub(r"[\W_]", "", t)
    if len(core) >= 2 and len(set(core)) == 1:  # 같은 글자만 반복 (剰剰剰剰, ーーー 등): 효과음이거나 잘못 읽은 것
        return True
    if lang == "en":  # 영어는 대사도 짧은 게 많아(OK, NO!) 알파벳 1글자만 거른다
        return src_count(t, lang) < 2
    if lang == "zh":
        return src_count(t, lang) < 2
    if re.search(r"[一-鿿]", t):
        return False
    kana = len(re.findall(r"[぀-ヿ]", t))
    return kana <= 4 or ("♡" in t and kana <= 8)


def clean_para(p, target="ko", lang="ja"):
    t = p["text"].strip()
    if lang == "en":  # 영어: 알파벳이 글의 절반 이상이고 2글자 이상
        t = re.sub(r"\s+", " ", t)
        n = src_count(t, lang)
        if n < 2 or n < 0.5 * len(re.sub(r"\s", "", t)):
            return ""
        if p["lines"] == 1 and n <= 2:
            return ""
        return t
    if lang == "zh":
        c = src_count(t, lang)
        letters = re.sub(r"[^\w]", "", t)
        if c < 2 or len(re.findall(r"[A-Za-z]", letters)) > 0.4 * len(letters):
            return ""
        return t
    t = re.sub(r"^[A-Za-z]{1,4}(?=[぀-ヿ一-鿿])", "", t)  # 앞뒤에 붙은 영문 찌꺼기 (숫자는 날짜 등이라 남김)
    t = re.sub(r"(?<=[぀-ヿ一-鿿…？！])[A-Za-z]{1,4}$", "", t)
    letters = re.sub(r"[^\w]", "", t)
    if len(letters) < 2:
        return ""
    c = cjk_count(t)
    if c < 2 or len(re.findall(r"[A-Za-z]", letters)) > 0.25 * len(letters):
        return ""
    if target == "ko" and re.search(r"[가-힣]", t) and not re.search(r"[A-Za-z぀-ヿ一-鿿]", t):
        return ""
    if p["lines"] == 1 and c <= 3:  # 한 줄짜리 3글자 이하는 효과음/무늬 조각일 때가 많다
        return ""
    return t


# ---------------------------------------------------------------- 일본어 -> 한국어 번역


def _is_punct(ch):
    return unicodedata.category(ch).startswith("P") or bool(re.match(r"[!-/:-@\[-`{-~]", ch))


def _basic(words):
    out = []
    for w in words:
        cur = ""
        for ch in w:
            if ch.isspace():
                if cur:
                    out.append(cur)
                cur = ""
            elif _is_punct(ch):
                if cur:
                    out.append(cur)
                cur = ""
                out.append(ch)
            else:
                cur += ch
        if cur:
            out.append(cur)
    return out


def _wordpiece(word):
    chars = list(word)
    if len(chars) > 100:
        return [1]
    ids, s = [], 0
    while s < len(chars):
        e, hit = len(chars), None
        while s < e:
            piece = ("##" if s > 0 else "") + "".join(chars[s:e])
            if piece in M.src_vocab:
                hit = M.src_vocab[piece]
                break
            e -= 1
        if hit is None:
            return [1]
        ids.append(hit)
        s = e
    return ids


def encode_ja(s):
    words = [w.surface for w in M.tagger(unicodedata.normalize("NFKC", s))]
    ids = [2]
    for w in _basic(words):
        ids += _wordpiece(w)
    ids.append(3)
    return ids if len(ids) <= 256 else ids[:255] + [3]


def translate_sentence(s):
    ids = encode_ja(s)
    ii = np.array([ids], np.int64)
    h = M.t_enc.run(None, {"input_ids": ii, "attention_mask": np.ones_like(ii)})[0]
    cr = M.t_cross.run(None, {"encoder_hidden_states": h})
    fixed = {f"cross.{l}.{k}": cr[2 * l + j] for l in range(12) for j, k in enumerate(("key", "value"))}
    past = {f"past_key_values.{l}.{k}": np.zeros((1, 12, 0, 64), np.float32) for l in range(12) for k in ("key", "value")}
    out, cur, rep = [], 0, 0
    for _ in range(160):
        r = M.t_step.run(None, {"input_ids": np.array([[cur]], np.int64), **past, **fixed})
        best = int(r[0][0, -1].argmax())
        past = {f"past_key_values.{l}.{k}": r[1 + 2 * l + j] for l in range(12) for j, k in enumerate(("key", "value"))}
        if best == 1:
            break
        rep = rep + 1 if out and best == out[-1] else 0
        if rep >= 3:
            break
        out.append(best)
        cur = best
    return M.trg.decode(out, skip_special_tokens=True).strip()


def sentences(s):
    parts = re.findall(r"[^。！？!?\n]+[。！？!?]*|[。！？!?]+", s) or [s]
    return [p.strip() for p in parts if p.strip()]


class LlamaServer:
    """llama.cpp 의 llama-server 를 127.0.0.1 에 띄워 OpenAI 호환 API 로 쓴다. 없거나 못 띄우면 ready=False (호출하는 쪽이 대체 경로로)."""

    DIR = os.path.join(ROOT, "server-models", "llm")
    EXE = os.path.join(DIR, "bin", "llama-server.exe")

    def __init__(self, name, port, files, args, slots=4):
        self.name, self.port, self.files, self.args, self.slots = name, port, files, args, slots
        self.proc = None
        self.ready = False
        self.pool = ThreadPoolExecutor(slots)

    def path(self, f):
        return os.path.join(self.DIR, f)

    def start(self):
        import atexit
        import subprocess

        missing = [f for f in [self.EXE, *map(self.path, self.files)] if not os.path.exists(f)]
        if missing:
            print(f"{self.name}: 파일 없음 -> 기존 방식 사용 ({os.path.basename(missing[0])})", flush=True)
            return
        log = open(self.path(f"{self.name}-server.log"), "w")
        cmd = [self.EXE, *self.args(self), "-np", str(self.slots), "-ngl", "99", "--host", "127.0.0.1", "--port", str(self.port)]
        self.proc = subprocess.Popen(cmd, stdout=log, stderr=subprocess.STDOUT)
        atexit.register(self.stop)
        t = time.time()
        while self.proc.poll() is None and time.time() - t < 180:
            try:
                if json.loads(urllib.request.urlopen(f"http://127.0.0.1:{self.port}/health", timeout=2).read()).get("status") == "ok":
                    self.ready = True
                    print(f"{self.name} 준비 {time.time() - t:.1f}초 (GPU)", flush=True)
                    return
            except Exception:
                pass
            time.sleep(0.5)
        print(f"{self.name}: 서버를 띄우지 못함 -> 기존 방식 사용 (server-models/llm/{self.name}-server.log 확인)", flush=True)

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()

    def chat(self, messages, **kw):
        body = {"model": self.name, "messages": messages, "temperature": 0, **kw}
        r = urllib.request.Request(f"http://127.0.0.1:{self.port}/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
        return json.loads(urllib.request.urlopen(r, timeout=60).read())["choices"][0]["message"]["content"].strip()


# 켜고 끌 수 있는 개선 (eval.py --opt=... 로 비교). prefilter: 글자 없는/효과음 덩어리는 비전 모델에 안 보냄,
# cache: 같은 크롭은 다시 안 읽음, history: 이전 화면 대사를 번역 문맥으로, autogloss: 이름(○○様 등)을 자동으로 사전에
# ctd: 말풍선 검출 모델로 덩어리 묶기. (history: 이전 화면 대사를 문맥으로 - 예시 화면에서 나아지지 않아 기본은 끔)
OPT = set(filter(None, os.environ.get("PC_OPT", "prefilter,cache,autogloss,ctd").split(",")))
STATS = {"vlm": 0, "vlm_cache": 0, "skip": 0}

# ---- 번역: PLaMo 3 Translate 8B (말풍선 단위, 같은 페이지의 다른 말풍선을 문맥으로, 용어집 적용)
LLM = LlamaServer(
    "plamo", 8101, ["plamo-3-translate-8b-Q4_K_M.gguf"],
    lambda me: ["-m", me.path(me.files[0]), "-c", str(2048 * me.slots), "--jinja", "--no-prefill-assistant"]
    + (["-md", me.path("plamo-3-translate-0.8b-Q4_K_M.gguf"), "-ngld", "99", "--spec-draft-n-max", "8"] if os.environ.get("PLAMO_DRAFT") else []),
    slots=int(os.environ.get("PLAMO_SLOTS", "4")),
)
GLOSSARY_FILE = os.path.join(HERE, "glossary.txt")  # 한 줄에 "원어 => 번역" (이름 등 고정하고 싶은 말). # 로 시작하면 주석


AUTO_GLOSSARY_FILE = os.path.join(HERE, "glossary_auto.txt")  # 자동으로 모은 이름 (틀리면 지우거나 glossary.txt 에 고쳐 적으면 그쪽이 우선)


def _read_gloss(path):
    try:
        lines = open(path, encoding="utf-8").read().splitlines()
    except OSError:
        return []
    return [l.strip() for l in lines if "=>" in l and not l.strip().startswith("#")]


def glossary():
    g = _read_gloss(GLOSSARY_FILE)
    if "autogloss" in OPT:
        have = {x.split("=>")[0].strip() for x in g}
        g += [x for x in _read_gloss(AUTO_GLOSSARY_FILE) if x.split("=>")[0].strip() not in have]
    return g


NAME_RE = re.compile(r"([ァ-ヺー]{3,})(?=様|さま|さん|くん|君|ちゃん|殿|先生|先輩|博士)")
_gloss_lock = threading.Lock()


PLAMO_LANG = {"ja": "ja", "zh": "zh", "en": "en"}


def learn_names(texts):
    """「カタカナ+様」처럼 이름으로 보이는 말을 처음 볼 때 한 번 번역해 자동 사전에 넣는다 (페이지가 바뀌어도 같은 이름으로)"""
    have = {x.split("=>")[0].strip() for x in glossary()}
    new = {n for t in texts for n in NAME_RE.findall(t) if n not in have}
    for n in new:
        try:
            k = LLM.chat([{"role": "system", "content": "[plamo-translate]\ntarget_lang=ko\nsource_lang=ja"}, {"role": "user", "content": n}],
                         max_tokens=20, stop=["<|plamo:tag|>", "<|plamo:bos|>"])
        except Exception:  # noqa: BLE001
            continue
        k = k.strip().rstrip(".")
        if re.fullmatch(r"[가-힣]{1,12}", k):
            with _gloss_lock:
                open(AUTO_GLOSSARY_FILE, "a", encoding="utf-8").write(f"{n} => {k}\n")


HIST = deque(maxlen=12)  # 이전 화면들의 대사 (원문) - 번역 문맥용


def plamo(text, context="", lang="ja"):
    sysmsg = "[plamo-translate]\ntarget_lang=ko\nsource_lang=" + PLAMO_LANG[lang]
    for g in glossary():
        if g.split("=>")[0].strip() in text:
            sysmsg += "\nglossary=" + g
    if context:
        sysmsg += "\n---\n" + context
    return LLM.chat([{"role": "system", "content": sysmsg}, {"role": "user", "content": text}], max_tokens=400, stop=["<|plamo:tag|>", "<|plamo:bos|>"])


CACHE = {}


def translate_texts(texts, lang="ja", context=True):
    """PLaMo 가 있으면 말풍선(글) 단위로 병렬 번역. 같은 화면의 나머지 말풍선(읽는 순서)을 문맥으로 준다.
    없거나 실패하면 문장 단위 ONNX 번역. 결과는 캐시 (같은 화면이면 문맥도 같아 그대로 재사용)."""
    if not LLM.ready and lang != "ja":
        return None  # 일본어 외에는 기존 번역 모델이 없다 -> 폰이 처리
    if LLM.ready:
        if "autogloss" in OPT and lang == "ja":
            learn_names(texts)
        prev = [t for t in HIST if t not in texts] if "history" in OPT else []

        def ctx(i):
            if not context:  # 웹페이지 글: 서로 관계없는 메뉴/문단이 섞여 있어 문맥을 주지 않는다 (캐시도 잘 맞음)
                return ""
            c = "\n".join(prev + [t for j, t in enumerate(texts) if j != i])
            return c[-800:]
        # 긴 글(웹페이지 문단)은 문장 묶음으로 나눠 동시에 번역한다 (문단 전체를 문맥으로 줌)
        units = []  # (글 번호, 키)
        for i, t in enumerate(texts):
            parts = chunks(t, lang) if len(t) > LONG else [t]
            c = ctx(i) if len(parts) == 1 else t[-800:]
            units += [(i, ("L", q, c, lang)) for q in parts]
        keys = [k for _, k in units]
        todo = {k: LLM.pool.submit(plamo, k[1], k[2], lang) for k in dict.fromkeys(keys) if k not in CACHE}
        for k, f in todo.items():
            try:
                CACHE[k] = f.result()
            except Exception as e:  # noqa: BLE001
                print("PLaMo 실패:", e, flush=True)
                if lang != "ja":
                    raise
                CACHE[k] = translate_texts_onnx([k[1]])[0]
        for t in texts:
            if t not in HIST:
                HIST.append(t)
        out = [[] for _ in texts]
        for i, k in units:
            out[i].append(CACHE[k])
        return [" ".join(o) for o in out]
    return translate_texts_onnx(texts)


LONG = 1500  # 이보다 긴 글은 문장 묶음(CHUNK 글자 안팎, 영어는 2배)으로 나눠서 번역 (짧게 나눠도 GPU 처리량이 한계라 빨라지지 않아 아주 긴 글만)
CHUNK = 600


def chunks(t, lang):
    """문장 단위로 끊어 LONG/2 안팎의 묶음으로"""
    if lang == "en":  # 마침표 뒤 각주([3][4])까지 붙여서 문장으로
        ss = re.findall(r".+?(?:[.!?]+(?:\[[^\]]*\])*(?=\s|$)|$)\s*", t, re.S)
    else:
        ss = re.findall(r"[^。！？!?]+[。！？!?]*(?:\[[^\]]*\])*", t)
    out, cur = [], ""
    for x in ss:
        if cur and len(cur) + len(x) > CHUNK * (2 if lang == "en" else 1):
            out.append(cur.strip())
            cur = ""
        cur += x
    if cur.strip():
        out.append(cur.strip())
    return out or [t]


# ---- OCR: 만화 말풍선용 비전 모델 (PaddleOCR-VL 1.8 manga-ft). VLM_MODEL=qwen 이면 Qwen3-VL 8B (비교용)
_VLM_Q = os.environ.get("VLM_MODEL") == "qwen"
VLM = LlamaServer(
    "vlm", 8102,
    ["Qwen3VL-8B-Instruct-Q4_K_M.gguf", "mmproj-Qwen3VL-8B-Instruct-Q8_0.gguf"] if _VLM_Q
    else ["PaddleOCR-VL-1.8-manga-ft-Q8_0.gguf", "PaddleOCR-VL-1.8-manga-ft-mmproj-BF16.gguf"],
    lambda me: ["-m", me.path(me.files[0]), "--mmproj", me.path(me.files[1]), "-c", str(2048 * me.slots), "--jinja", "-fa", "on"],
    slots=int(os.environ.get("VLM_SLOTS", "4")),
)


def read_vlm(img, rect, lang="ja"):
    """말풍선 크롭 -> 글자 (열/줄은 이어 붙임: 영어는 띄어쓰기로)"""
    c = img.crop(rect)
    if min(c.size) < 32:  # 너무 작은 크롭은 키운다
        k = 32 / min(c.size)
        c = c.resize((math.ceil(c.width * k), math.ceil(c.height * k)), Image.LANCZOS)
    buf = io.BytesIO()
    c.save(buf, "PNG")
    key = hashlib.sha1(buf.getvalue()).hexdigest() + lang
    if "cache" in OPT and key in VCACHE:
        STATS["vlm_cache"] += 1
        return VCACHE[key]
    STATS["vlm"] += 1
    url = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
    prompt = "Transcribe the Japanese text in this image exactly, top-to-bottom, right-to-left columns. Output only the text." if _VLM_Q else "OCR:"
    t = VLM.chat([{"role": "user", "content": [{"type": "image_url", "image_url": {"url": url}}, {"type": "text", "text": prompt}]}], max_tokens=128)
    t = re.sub(r"\s+", " ", t).strip() if lang == "en" else re.sub(r"\s+", "", t)
    t = re.sub(r"(.{1,4}?)\1{4,}", r"\1\1", t)  # 같은 글자가 계속 반복되는 경우 잘라냄
    VCACHE[key] = t
    while len(VCACHE) > 2000:
        VCACHE.pop(next(iter(VCACHE)))
    return t


VCACHE = {}


def translate_texts_onnx(texts):
    """문장 단위로 쪼개 스레드 풀에서 병렬 번역하고 다시 합친다. 같은 문장은 캐시."""
    todo = {}
    for t in texts:
        for s in sentences(t):
            if s not in CACHE and s not in todo:
                todo[s] = POOL.submit(translate_sentence, s)
    for s, f in todo.items():
        CACHE[s] = f.result()
    res = [" ".join(CACHE[s] for s in sentences(t)) for t in texts]
    while len(CACHE) > 3000:
        CACHE.pop(next(iter(CACHE)))
    return res


# ---------------------------------------------------------------- 화면 한 장 처리


def screen(img, m):
    """img: PIL 이미지(폰 캡처), m: 요청. -> (boxes, timing)"""
    T = {}
    t0 = time.time()
    lap = lambda n, s: T.__setitem__(n, round((time.time() - s) * 1000))
    W, H = img.size
    k = min(1.0, 2400 / max(W, H))
    if k < 1:
        img = img.resize((round(W * k), round(H * k)), Image.LANCZOS)
        W, H = img.size
    img = img.convert("RGB")
    s = time.time()
    boxes = detect(img, 1280 if m.get("live") else 1920)
    lap("검출", s)
    lang = LANGS.get(m.get("source"), "ja")
    vert = bool(m.get("vertical"))
    g = guess_vertical(boxes)
    if g is not None:
        vert = g
    if lang == "en":
        vert = False
    if "ctd" in OPT and os.path.exists(CTD_PATH):
        s = time.time()
        groups = ctd_groups(img, boxes)
        used = {id(q) for g_ in groups for q in g_["boxes"]}
        rest = [q for q in boxes if id(q) not in used]  # 모델이 못 잡은 글자(일반 웹페이지 글 등)는 기존 규칙으로 묶는다
        groups += cluster(rest, vert, W, H) if rest else []
        lap("말풍선", s)
    else:
        groups = cluster(boxes, vert, W, H)
    s = time.time()
    futs = [POOL.submit(ocr_group, img, grp, vert, lang) for grp in groups]
    paras = []
    for f in futs:
        p = f.result()
        if p:
            p["text"] = clean_para(p, lang=lang)
            if p["text"]:
                paras.append(p)
    band = max(1, H // 8)
    # 읽는 순서: 위 띠부터, 같은 띠는 일본어 만화면 오른쪽부터, 그 외엔 왼쪽부터
    paras.sort(key=lambda p: (int(p["bbox"][1] // band), -p["bbox"][2] if lang == "ja" else p["bbox"][0]))
    lap("OCR", s)
    s = time.time()
    tr = translate_texts([p["text"] for p in paras], lang) if paras else []
    if tr is None:
        return None, T
    lap("번역", s)
    kx, ky = m["cssW"] / W, m["cssH"] / H
    px = img.load()

    def pix(x, y):
        return px[int(max(0, min(W - 1, x))), int(max(0, min(H - 1, y)))]

    out = []
    for p, ko in zip(paras, tr):
        if not ko:
            continue
        x0, y0, x1, y1 = p["bbox"]
        pts = [pix(x0 - 2, y0 - 2), pix(x1 + 2, y0 - 2), pix(x0 - 2, y1 + 2), pix(x1 + 2, y1 + 2)]
        avg = [round(sum(q[j] for q in pts) / 4) for j in range(3)]
        lum = 0.299 * avg[0] + 0.587 * avg[1] + 0.114 * avg[2]
        out.append(
            dict(
                x=x0 * kx, y=y0 * ky, w=(x1 - x0) * kx, h=(y1 - y0) * ky, lh=p["lh"] * (kx if vert else ky), text=ko, src=p["text"],
                bg="rgb(%d,%d,%d)" % tuple(avg), fg="#111" if lum > 140 else "#fff",
            )
        )
    T["전체"] = round((time.time() - t0) * 1000)
    return out, T


# ---------------------------------------------------------------- HTTP


class Handler(BaseHTTPRequestHandler):
    token = ""
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *a):
        print('요청', self.client_address[0], self.command, self.path, flush=True)

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Token")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._send(204, {})

    def _authed(self):
        return not self.token or secrets.compare_digest(self.headers.get("X-Token", ""), self.token)

    def do_GET(self):
        if self.path.startswith("/health"):
            return self._send(200, {"ok": True, "ready": M.ready, "auth": self._authed()})
        self._send(404, {"ok": False})

    def do_POST(self):
        if not self._authed():
            return self._send(401, {"ok": False, "error": "토큰이 맞지 않습니다"})
        if self.path.startswith("/translate"):  # 웹페이지 글 번역 (화면 캡처 아님)
            n = int(self.headers.get("Content-Length", 0))
            m = json.loads(self.rfile.read(n) or b"{}")
            if m.get("source") not in LANGS or m.get("target") != "ko" or not LLM.ready:
                return self._send(200, {"ok": True, "unsupported": True})
            try:
                t = time.time()
                texts = [str(x) for x in m.get("texts", [])][:400]
                out = translate_texts(texts, LANGS[m["source"]], context=False)
                print("글 번역 %d개 %.2f초" % (len(texts), time.time() - t), flush=True)
                return self._send(200, {"ok": True, "texts": out})
            except Exception as e:  # noqa: BLE001
                return self._send(500, {"ok": False, "error": str(e)})
        n = int(self.headers.get("Content-Length", 0))
        try:
            m = json.loads(self.rfile.read(n))
        except Exception:
            return self._send(400, {"ok": False, "error": "요청을 읽지 못했습니다"})
        if self.path != "/screen":
            return self._send(404, {"ok": False})
        if m.get("source") not in LANGS or m.get("target") != "ko":
            return self._send(200, {"ok": True, "unsupported": True})  # 폰이 자기 안에서 처리
        try:
            M.load()
            data = m["dataUrl"].split(",", 1)[1]
            img = Image.open(io.BytesIO(base64.b64decode(data)))
            dump = os.path.join(ROOT, "dbg", "live")  # 이 폴더가 있으면 받은 화면을 저장 (디버그용)
            if os.path.isdir(dump):
                open(os.path.join(dump, f"{time.time():.1f}.{'jpg' if data[:4] == '/9j/' else 'png'}"), "wb").write(base64.b64decode(data))
            if m.get("why"):
                print("  폰 진단:", json.dumps(m["why"], ensure_ascii=False), flush=True)
            boxes, timing = screen(img, m)
            if boxes is None:
                return self._send(200, {"ok": True, "unsupported": True})
            print("번역 %d칸 %s" % (len(boxes), json.dumps(timing, ensure_ascii=False)), flush=True)
            self._send(200, {"ok": True, "boxes": boxes, "timing": timing})
        except Exception as e:  # noqa: BLE001
            import traceback

            traceback.print_exc()
            self._send(500, {"ok": False, "error": f"{type(e).__name__}: {e}"})


def lan_ips():
    ips = set()
    try:
        for ai in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            if not ai[4][0].startswith("127."):
                ips.add(ai[4][0])
    except OSError:
        pass
    return sorted(ips)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-token", action="store_true", help="토큰 없이 연다 (신뢰하는 네트워크에서만)")
    ap.add_argument("--no-llm", action="store_true", help="PLaMo 를 쓰지 않고 기존 ONNX 번역 모델만 쓴다")
    ap.add_argument("--no-vlm", action="store_true", help="비전 모델 OCR 을 쓰지 않고 기존 OCR(PP-OCR/manga-ocr)만 쓴다")
    a = ap.parse_args()
    tp = os.path.join(HERE, "token.txt")
    if a.no_token:
        Handler.token = ""
    else:
        if not os.path.exists(tp):
            open(tp, "w").write(secrets.token_urlsafe(18))
        Handler.token = open(tp).read().strip()
    threading.Thread(target=M.load, daemon=True).start()  # 첫 요청이 기다리지 않게 미리 올린다
    if not a.no_llm:
        threading.Thread(target=LLM.start, daemon=True).start()
    if not a.no_vlm:
        threading.Thread(target=VLM.start, daemon=True).start()
    print("Live Translate PC 서버")
    for ip in lan_ips() or ["<이 PC의 IP>"]:
        print(f"  폰 확장 설정의 주소:  http://{ip}:{a.port}")
    print("  토큰:", Handler.token or "(없음)", flush=True)
    ThreadingHTTPServer((a.host, a.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
