"""PC 서버용 OCR 모델을 server-models/ 에 내려받는다 (전부 Apache-2.0).

사용:  python -I server/fetch_models.py [ppocr] [ppserver] [manga]     (인자 없으면 전부)

- ppocr : PaddlePaddle/PP-OCRv5_mobile_{det,rec}_onnx  (Apache-2.0)  -> server-models/ppocr/
- manga : yifever/manga-ocr 의 양자화 ONNX + 토크나이저 (Apache-2.0)   -> server-models/manga/
LFS 파일은 Hugging Face API의 sha256 으로 검증한다. (번역 모델은 models-direct/ 의 것을 그대로 쓴다)
"""
import hashlib
import io
import json
import os
import sys
import tarfile
import urllib.request

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "server-models")
UA = {"User-Agent": "live-translate-fetch"}


def get(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=600).read()


def hf(repo, files, dest):
    meta = json.loads(get(f"https://huggingface.co/api/models/{repo}?blobs=true"))
    sums = {s["rfilename"]: (s.get("lfs") or {}).get("sha256") for s in meta["siblings"]}
    os.makedirs(dest, exist_ok=True)
    for f in files:
        out = os.path.join(dest, os.path.basename(f))
        want = sums.get(f)
        if os.path.exists(out) and (not want or hashlib.sha256(open(out, "rb").read()).hexdigest() == want):
            print("있음", out)
            continue
        print("다운로드", repo, f, flush=True)
        data = get(f"https://huggingface.co/{repo}/resolve/main/{f}")
        if want and hashlib.sha256(data).hexdigest() != want:
            raise SystemExit(f"해시 불일치: {repo}/{f}")
        open(out, "wb").write(data)


def rec_dict(folder):
    """rec/inference.yml 의 character_dict 를 JSON 배열로 뽑는다 (PyYAML 없이). 인덱스 0은 CTC blank 자리."""
    chars, on = [], False
    for line in open(os.path.join(folder, "inference.yml"), encoding="utf-8"):
        line = line.rstrip("\r\n")  # strip() 쓰면 전각 공백(U+3000) 항목이 사라진다
        if line.startswith("  character_dict:"):
            on = True
        elif on and line.startswith("  - "):
            v = line[4:]
            if v.startswith("'") and v.endswith("'") and len(v) >= 2:
                v = v[1:-1].replace("''", "'")
            elif v.startswith('"') and v.endswith('"') and len(v) >= 2:
                v = json.loads(v)
            chars.append(v)
        elif on and line and not line.startswith(" "):
            break
    json.dump(["blank"] + chars + [" "], open(os.path.join(folder, "dict.json"), "w", encoding="utf-8"), ensure_ascii=False)
    print("rec dict", len(chars) + 2, "classes")


def main():
    what = set(sys.argv[1:]) or {"ppocr", "ppserver", "manga"}
    if "ppocr" in what:
        hf("PaddlePaddle/PP-OCRv5_mobile_det_onnx", ["inference.onnx", "inference.yml"], os.path.join(ROOT, "ppocr", "det"))
        hf("PaddlePaddle/PP-OCRv5_mobile_rec_onnx", ["inference.onnx", "inference.yml"], os.path.join(ROOT, "ppocr", "rec"))
        rec_dict(os.path.join(ROOT, "ppocr", "rec"))
    if "ppserver" in what:  # PC 용 큰 인식 모델 (더 정확)
        hf("PaddlePaddle/PP-OCRv5_server_rec_onnx", ["inference.onnx", "inference.yml"], os.path.join(ROOT, "ppocr", "rec_server"))
        rec_dict(os.path.join(ROOT, "ppocr", "rec_server"))
    if "manga" in what:
        hf(
            "yifever/manga-ocr",
            [
                "onnx/encoder_model_quantized.onnx",
                "onnx/decoder_model_quantized.onnx",
                "vocab.txt",
                "preprocessor_config.json",
                "config.json",
                "generation_config.json",
                "special_tokens_map.json",
                "tokenizer_config.json",
            ],
            os.path.join(ROOT, "manga"),
        )


if __name__ == "__main__":
    main()
