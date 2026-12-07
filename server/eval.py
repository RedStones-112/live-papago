"""번역 품질 점검: dbg/samples/*.png 전부를 서버와 같은 경로로 처리해서 원문(OCR) -> 번역을 보여주고 JSON 으로 저장한다.

사용:  server/.venv/Scripts/python -I server/eval.py [태그] [비교할_이전_태그] [--llm] [--vlm | --qwen]
  --llm: PLaMo 번역, --vlm: PaddleOCR-VL OCR, --qwen: Qwen3-VL OCR
  결과는 dbg/eval/<태그>.json. 이전 태그를 주면 바뀐 줄만 표시한다 (모델을 바꿔 가며 비교할 때).
"""
import glob, json, os, sys, time
FLAGS = {a for a in sys.argv[1:] if a.startswith("--")}
for a in FLAGS:
    if a.startswith("--opt="):  # 켤 개선 목록 (pc_server.OPT). --opt= 이면 모두 끔
        os.environ["PC_OPT"] = a[6:]
sys.argv = [a for a in sys.argv if not a.startswith("--")]
for a in FLAGS:
    if a.startswith("--vslots="):  # 비전 모델 동시 처리 수
        os.environ["VLM_SLOTS"] = a[9:]
    if a.startswith("--pslots="):  # PLaMo 동시 처리 수
        os.environ["PLAMO_SLOTS"] = a[9:]
if "--draft" in FLAGS:  # PLaMo 추측 디코딩 (0.8B 초안 모델)
    os.environ["PLAMO_DRAFT"] = "1"
if "--qwen" in FLAGS:
    os.environ["VLM_MODEL"] = "qwen"  # pc_server 를 불러오기 전에 정해야 함
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.stdout.reconfigure(encoding="utf-8")
from PIL import Image
import pc_server as P

root = os.path.join(P.ROOT, "dbg")
tag = sys.argv[1] if len(sys.argv) > 1 else "latest"
old = {}
if len(sys.argv) > 2:
    old = json.load(open(os.path.join(root, "eval", sys.argv[2] + ".json"), encoding="utf-8"))
P.M.load()
if "--nogloss" in FLAGS:  # 손으로 적은 사전 없이 (자동 사전 효과를 볼 때)
    P.GLOSSARY_FILE = os.devnull
if "--fresh" in FLAGS:  # 자동 사전을 비우고 시작
    P.AUTO_GLOSSARY_FILE = os.path.join(root, "eval", "glossary_auto_eval.txt")
    open(P.AUTO_GLOSSARY_FILE, "w").close()
print("개선:", sorted(P.OPT))
if "--debug" in FLAGS:  # 덩어리(말풍선 후보)마다 OCR 결과를 찍는다
    _og = P.ocr_group
    def _dbg(img, g, vert, *a):
        r = _og(img, g, vert, *a)
        print(f"   [덩어리 {g['x0']},{g['y0']}-{g['x1']},{g['y1']} 상자{len(g['boxes'])}] -> {r and r['text']!r}", flush=True)
        return r
    P.ocr_group = _dbg
    _cp = P.clean_para
    def _dbgc(p, *a, **kw):
        r = _cp(p, *a, **kw)
        if not r: print(f"   [clean 에서 버림] {p['text']!r} lines={p['lines']}", flush=True)
        return r
    P.clean_para = _dbgc
if "--llm" in FLAGS or os.environ.get("EVAL_LLM"):  # PLaMo 로 번역 (llama-server 를 띄움)
    P.LLM.start()
if "--vlm" in FLAGS or "--qwen" in FLAGS or os.environ.get("EVAL_VLM"):  # 비전 모델 OCR (--qwen 이면 Qwen3-VL)
    P.VLM.start()
res, total = {}, 0
for f in sorted(glob.glob(os.path.join(root, next((a[10:] for a in FLAGS if a.startswith("--samples=")), "samples"), "*.png"))):
    name = os.path.basename(f)
    img = Image.open(f)
    if "--jpeg" in FLAGS:  # 폰이 JPEG 로 보낸다고 치고 (화질 85)
        import io
        b1, b2 = io.BytesIO(), io.BytesIO()
        img.save(b1, "PNG")
        img.convert("RGB").save(b2, "JPEG", quality=85)
        print(f"   PNG {len(b1.getvalue())//1024}KB -> JPEG {len(b2.getvalue())//1024}KB")
        img = Image.open(io.BytesIO(b2.getvalue()))
    t = time.time()
    src = {"en": "en", "zh": "zh-CN"}.get(name.split("_")[0], "ja")  # 파일 이름 앞이 en_/zh_ 면 그 언어
    boxes, timing = P.screen(img, {"vertical": True, "cssW": 360, "cssH": 780, "source": src})
    if "--twice" in FLAGS:  # 같은 화면을 다시 찍은 경우의 시간
        t2 = time.time()
        P.screen(img, {"vertical": True, "cssW": 360, "cssH": 780, "source": src})
        print(f"   다시 찍기: {time.time()-t2:.2f}s")
    total += time.time() - t
    res[name] = [{"src": b["src"], "ko": b["text"]} for b in boxes or []]
    print(f"== {name}  {time.time()-t:.1f}s {timing}")
    prev = {b["src"]: b["ko"] for b in old.get(name, [])}
    for b in res[name]:
        mark = "" if not old else (" " if prev.get(b["src"]) == b["ko"] else "*")
        print(f" {mark}{b['src']}\n   -> {b['ko']}")
os.makedirs(os.path.join(root, "eval"), exist_ok=True)
json.dump(res, open(os.path.join(root, "eval", tag + ".json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print(f"\n합계 {total:.1f}s, 저장: dbg/eval/{tag}.json  {P.STATS}")
