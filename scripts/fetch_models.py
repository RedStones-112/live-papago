"""Mozilla Firefox Translations 모델을 내려받아 models/ 에 배치한다 (MPL-2.0).

사용:  python scripts/fetch_models.py [쌍 ...]      예) enko koen jaen zhen
기본값: enko koen jaen zhen   (영어<->한국어, 일본어->영어, 중국어(간체)->영어)

- 목록: Mozilla Remote Settings(translations-models) - Firefox가 쓰는 것과 같은 공개 데이터
- 각 파일의 sha256을 레코드의 hash와 대조해 검증한 뒤 저장
- 결과: models/<쌍>/{model,lex,vocab|srcvocab+trgvocab}.bin  +  models/index.json
- 쌍 코드: en ko ja zh(=zh-Hans) zh-Hant 를 앞뒤로 이어 붙임 (영어가 한쪽에 있어야 함)
"""
import hashlib
import json
import os
import re
import sys
import urllib.request

API = "https://firefox.settings.services.mozilla.com/v1"
CODES = {"en": "en", "ko": "ko", "ja": "ja", "zh": "zh-Hans", "zh-Hant": "zh-Hant"}
DEFAULT = ["enko", "koen", "jaen", "zhen"]


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "live-translate-fetch"})
    return urllib.request.urlopen(req, timeout=300).read()


def split_pair(pair):
    # 'zh-Hanten' / 'enzh-Hant' 처럼 코드가 길 수 있어 영어를 기준으로 분리
    if pair.startswith("en"):
        return "en", pair[2:]
    if pair.endswith("en"):
        return pair[:-2], "en"
    raise SystemExit(f"영어가 한쪽에 있는 쌍만 지원합니다: {pair}")


def vkey(v):
    # '2.1' > '2.0' > '2.0a1' (알파/베타는 같은 번호의 정식보다 낮게)
    nums = tuple(int(x) for x in re.findall(r"\d+", v.split("a")[0].split("b")[0]))
    return (nums, 0 if re.search(r"[a-z]", v) else 1)


def main():
    pairs = sys.argv[1:] or DEFAULT
    root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "models")
    os.makedirs(root, exist_ok=True)

    base = json.loads(get(API + "/"))["capabilities"]["attachments"]["base_url"]
    records = json.loads(get(f"{API}/buckets/main/collections/translations-models/records"))["data"]

    index_path = os.path.join(root, "index.json")
    index = json.load(open(index_path, encoding="utf-8")) if os.path.exists(index_path) else {}

    for pair in pairs:
        src, dst = split_pair(pair)
        src, dst = CODES.get(src, src), CODES.get(dst, dst)
        # 파일 종류별로 따로 최신을 고르면 버전이 섞여 번역이 깨진다 -> 한 버전 안에서 완전한 세트만 사용
        by_ver = {}
        for r in records:
            if r["fromLang"] == src and r["toLang"] == dst:
                by_ver.setdefault(r["version"], {})[r["fileType"]] = r
        complete = [
            v for v, fs in by_ver.items()
            if {"model", "lex"} <= set(fs) and ({"vocab"} <= set(fs) or {"srcvocab", "trgvocab"} <= set(fs))
        ]
        if not complete:
            raise SystemExit(f"{src}->{dst}: 완전한 모델 세트가 레코드에 없습니다")
        best = by_ver[max(complete, key=vkey)]
        key = f"{src}>{dst}"
        folder = os.path.join(root, f"{src}-{dst}")
        os.makedirs(folder, exist_ok=True)
        files = {}
        need = ["model", "lex"] + (["vocab"] if "vocab" in best else ["srcvocab", "trgvocab"])
        for t in need:
            r = best[t]
            path = os.path.join(folder, t + ".bin")
            att = r["attachment"]
            if not (os.path.exists(path) and hashlib.sha256(open(path, "rb").read()).hexdigest() == att["hash"]):
                print(f"{key} {t} v{r['version']} {att['size'] / 1e6:.1f}MB 다운로드...", flush=True)
                data = get(base + att["location"])
                digest = hashlib.sha256(data).hexdigest()
                if digest != att["hash"]:
                    raise SystemExit(f"해시 불일치: {key} {t} ({digest} != {att['hash']})")
                open(path, "wb").write(data)
            files[t] = f"models/{src}-{dst}/{t}.bin"
        # Firefox와 동일: 파일 이름이 intgemm8.bin 으로 끝나면 int8shiftAll, 아니면(alphas) int8shiftAlphaAll
        prec = "int8shiftAll" if best["model"]["name"].endswith("intgemm8.bin") else "int8shiftAlphaAll"
        index[key] = {"version": best["model"]["version"], "precision": prec, "files": files}
        print(f"{key} OK (v{best['model']['version']})", flush=True)

    json.dump(index, open(index_path, "w", encoding="utf-8"), indent=2)
    print("완료:", index_path)


if __name__ == "__main__":
    main()
