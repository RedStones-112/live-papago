"""직접 번역(영어를 거치지 않는) 일본어->한국어 모델과 런타임을 받아 배치한다.

사용:  python -I scripts/fetch_direct.py

- 모델: sappho192/aihub-ja-ko-translator (MIT, int8 ONNX)       -> models-direct/ja-ko/
  * 학습 데이터(AI Hub)는 국외 이용 시 별도 합의가 필요하다는 고지가 있다. 개인·국내 사용을 전제로 한다.
- 런타임: onnxruntime-web (MIT), @sglkc/kuromoji (Apache-2.0, ipadic 사전), @huggingface/tokenizers (Apache-2.0) -> lib/direct/
npm 패키지는 레지스트리가 알려주는 sha512(integrity)로 검증한다. HF 파일은 크기만 확인한다.
"""
import base64
import hashlib
import io
import json
import os
import sys
import tarfile
import urllib.request

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
LIB = os.path.join(ROOT, "lib", "direct")
MODEL = os.path.join(ROOT, "models-direct", "ja-ko")
HF = "https://huggingface.co/sappho192/aihub-ja-ko-translator/resolve/main/"
HF_FILES = {
    "onnxq/encoder_model.onnx": "encoder.onnx",
    "src_tokenizer/vocab.txt": "src_vocab.txt",
    "trg_tokenizer/tokenizer.json": "trg_tokenizer.json",
    "trg_tokenizer/tokenizer_config.json": "trg_tokenizer_config.json",
}
NPM = {
    "onnxruntime-web": ("1.31.1", {"dist/ort.wasm.min.mjs": "ort.wasm.min.mjs", "dist/ort-wasm-simd-threaded.mjs": "ort-wasm-simd-threaded.mjs", "dist/ort-wasm-simd-threaded.wasm": "ort-wasm-simd-threaded.wasm"}),
    "@huggingface/tokenizers": ("0.2.0", {"dist/tokenizers.min.mjs": "tokenizers.min.mjs"}),
    "@sglkc/kuromoji": ("1.1.0", {"build/kuromoji.js": "kuromoji.js", "dict/": "dict/"}),
}


def get(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "live-translate-fetch"}), timeout=600).read()


def npm(name, ver, want):
    meta = json.loads(get(f"https://registry.npmjs.org/{name.replace('/', '%2F')}/{ver}"))
    data = get(meta["dist"]["tarball"])
    algo, b64 = meta["dist"]["integrity"].split("-", 1)
    if base64.b64encode(hashlib.new(algo, data).digest()).decode() != b64:
        raise SystemExit(f"무결성 불일치: {name}")
    with tarfile.open(fileobj=io.BytesIO(data)) as t:
        for m in t.getmembers():
            rel = m.name.split("/", 1)[1] if "/" in m.name else m.name
            for src, dst in want.items():
                if m.isfile() and (rel == src or (src.endswith("/") and rel.startswith(src))):
                    out = os.path.join(LIB, dst + rel[len(src):] if src.endswith("/") else dst)
                    os.makedirs(os.path.dirname(out), exist_ok=True)
                    body = t.extractfile(m).read()
                    if dst == "kuromoji.js":
                        # kuromoji 가 사전 URL 의 '://' 를 ':/' 로 뭉개는 버그 패치 (moz-extension:// 에서 필요)
                        old = "var replace = new RegExp(separator+'{1,}', 'g');\n        var path = [dic_path, filename].join(separator).replace(replace, separator);"
                        new = r"var path = [dic_path, filename].join(separator).replace(/([^:])\/{2,}/g, '$1/'); // 패치: 'moz-extension://' 의 // 를 보존"
                        assert old.encode() in body, "kuromoji 패치 대상을 찾지 못함"
                        body = body.replace(old.encode(), new.encode())
                    open(out, "wb").write(body)
    print("OK", name, ver)


def main():
    os.makedirs(MODEL, exist_ok=True)
    for name, (ver, want) in NPM.items():
        npm(name, ver, want)
    for src, dst in HF_FILES.items():
        path = os.path.join(MODEL, dst)
        if not os.path.exists(path):
            print("다운로드", src, flush=True)
            open(path, "wb").write(get(HF + src))
    # 디코더(cross.onnx, step.onnx)는 원본 fp32 가중치에서 scripts/convert_ja_cache.py 로 만든다 (교차 주의 K/V 한 번만 계산)
    # 글자 영역 검출기 PP-OCRv5 mobile det (Apache-2.0, 4.8MB): sha256 은 HF 가 알려주는 값으로 검증
    det = os.path.join(ROOT, "models-direct", "det")
    os.makedirs(det, exist_ok=True)
    repo = "PaddlePaddle/PP-OCRv5_mobile_det_onnx"
    meta = json.loads(get(f"https://huggingface.co/api/models/{repo}?blobs=true"))
    want = {x["rfilename"]: (x.get("lfs") or {}).get("sha256") for x in meta["siblings"]}["inference.onnx"]
    path = os.path.join(det, "inference.onnx")
    if not (os.path.exists(path) and hashlib.sha256(open(path, "rb").read()).hexdigest() == want):
        data = get(f"https://huggingface.co/{repo}/resolve/main/inference.onnx")
        if hashlib.sha256(data).hexdigest() != want:
            raise SystemExit("해시 불일치: PP-OCRv5 det")
        open(path, "wb").write(data)
    print("완료")


if __name__ == "__main__":
    main()
