"""확장을 live-translate.xpi 로 묶는다 (models/ 가 먼저 있어야 함: python scripts/fetch_models.py)."""
import os
import zipfile

root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
out = os.path.join(root, "live-translate.xpi")
if not os.path.exists(os.path.join(root, "models", "index.json")):
    raise SystemExit("models/index.json 이 없습니다. 먼저 python scripts/fetch_models.py 를 실행하세요.")
if not all(os.path.exists(os.path.join(root, "models-direct", "ja-ko", f)) for f in ("encoder.onnx", "cross.onnx", "step.onnx")):
    raise SystemExit("직접 번역 모델이 없습니다. 먼저 python -I scripts/fetch_direct.py 와 python -I scripts/convert_ja_cache.py 를 실행하세요.")
files = ["manifest.json", "background.js", "device.js", "direct.js", "direct-worker.mjs", "content.js", "popup.html", "popup.js"]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for f in files:
        z.write(os.path.join(root, f), f)
    for d in ("lib", "models", "models-direct"):
        for dp, _, fs in os.walk(os.path.join(root, d)):
            for f in fs:
                p = os.path.join(dp, f)
                z.write(p, os.path.relpath(p, root).replace(os.sep, "/"), compress_type=zipfile.ZIP_STORED if p.endswith((".onnx", ".gz", ".wasm")) else zipfile.ZIP_DEFLATED)  # 큰 모델은 압축 안 함: 폰에서 풀 시간이 없어 로딩이 빨라진다
print(out, round(os.path.getsize(out) / 1e6, 1), "MB")
