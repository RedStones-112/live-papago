"""번역 모델 비교: dbg/eval/baseline.json 의 OCR 원문(+ 손으로 고친 원문)을 여러 모델로 번역해 나란히 보여준다.

사용:  server/.venv/Scripts/python -I server/llm_compare.py [모델이름 ...]   (기본: plamo jakovn)
llama.cpp(llama-server)를 server-models/llm/bin 에 풀어 두고 GGUF 모델을 server-models/llm 에 둔다.
"""
import json, os, subprocess, sys, time, urllib.request

sys.stdout.reconfigure(encoding="utf-8")
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
LLM = os.path.join(ROOT, "server-models", "llm")
SERVER = os.path.join(LLM, "bin", "llama-server.exe")
PORT = 8100

GLOSS = "ナイオリロ=나이올리로,ナイオーロ=나이올로"  # 이름 힌트 예시 (고유명사 고정 기능 시험)

def post(path, body, t=300):
    r = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", json.dumps(body).encode(), {"Content-Type": "application/json"})
    return json.loads(urllib.request.urlopen(r, timeout=t).read())

def plamo(text):
    r = post("/v1/chat/completions", {"model": "m", "messages": [{"role": "user", "content": text}],
        "chat_template_kwargs": {"source_lang": "ja", "target_lang": "ko"}, "temperature": 0, "max_tokens": 400,
        "stop": ["<|plamo:tag|>", "<|plamo:bos|>"]})
    return r["choices"][0]["message"]["content"].strip()

def jakovn(text, gloss=""):
    sys_ = "당신은 전문 일한 번역가입니다. 주어진 일본어를 한국어로 번역하세요." + (f" 번역 지침: {gloss}" if gloss else "")
    p = f"<start_of_turn>system\n{sys_}<end_of_turn>\n<start_of_turn>user\n{text}<end_of_turn>\n<start_of_turn>model\n"
    r = post("/completion", {"prompt": p, "temperature": 0.1, "top_p": 0.95, "repeat_penalty": 1.07, "n_predict": 400, "stop": ["<end_of_turn>"]})
    return r["content"].strip()

MODELS = {
    "plamo": ("plamo-3-translate-8b-Q4_K_M.gguf", ["--jinja", "--no-prefill-assistant"], plamo),
    "jakovn": ("ja-ko-vn-12b-v2-Q4_K_M.gguf", ["--jinja"], jakovn),
}

# OCR 이 틀린 부분을 사람이 고친 원문 (번역 모델만의 품질을 보기 위함)
FIXED = [
    "前任も淫魔の器を作るところまではできたというのにそれ以上の物が作れないとなると",
    "それともナイオリロ様のでないと上手く肉体の変質が行えない?",
    "研究用に頂いた因子だけでは、ダメだとしたらやはりあのおちんぽ様が鍵・・・",
    "やはりナイオーロ様に直接――",
    "いや...それができているなら既に私がそうなっているか",
]

def sources():
    base = json.load(open(os.path.join(ROOT, "dbg", "eval", "baseline.json"), encoding="utf-8"))
    seen, out = set(), []
    for v in base.values():
        for b in v:
            if b["src"] not in seen:
                seen.add(b["src"]); out.append(b["src"])
    return out, base

def main():
    names = sys.argv[1:] or ["plamo", "jakovn"]
    srcs, base = sources()
    cur = {b["src"]: b["ko"] for v in base.values() for b in v}
    allsrc = srcs + [s for s in FIXED if s not in srcs]
    results = {"현재(모델)": [cur.get(s, "") for s in allsrc]}
    for n in names:
        gguf, extra, fn = MODELS[n]
        print(f"\n#### {n}: 서버 시작", flush=True)
        proc = subprocess.Popen([SERVER, "-m", os.path.join(LLM, gguf), "-c", "4096", "-ngl", "99", "--port", str(PORT), *extra],
                                stdout=open(os.path.join(LLM, f"{n}.log"), "w"), stderr=subprocess.STDOUT)
        try:
            t0 = time.time()
            while True:
                try:
                    if json.loads(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=2).read()).get("status") == "ok":
                        break
                except Exception:
                    pass
                if proc.poll() is not None:
                    raise SystemExit(f"{n} 서버가 종료됨 (server-models/llm/{n}.log 확인)")
                time.sleep(1)
            print(f"로딩 {time.time()-t0:.1f}s", flush=True)
            outs, t1 = [], time.time()
            for s in allsrc:
                outs.append(fn(s, GLOSS) if n == "jakovn" and os.environ.get("GLOSS") else fn(s))
            print(f"{len(allsrc)}문장 {time.time()-t1:.1f}s (문장당 {(time.time()-t1)/len(allsrc):.2f}s)")
            results[n] = outs
        finally:
            proc.terminate(); proc.wait()
    for i, s in enumerate(allsrc):
        print(f"\n[{i+1}] {s}")
        for k, v in results.items():
            print(f"  {k:10s} {v[i]}")
    json.dump({"src": allsrc, **results}, open(os.path.join(ROOT, "dbg", "eval", "llm_compare.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)

if __name__ == "__main__":
    main()
