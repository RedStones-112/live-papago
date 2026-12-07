"""PC 서버 시험: python server/test_client.py 이미지.png [주소] [토큰]  (폰이 보내는 것과 같은 요청)"""
import base64, json, sys, time, urllib.request
img = sys.argv[1]
url = (sys.argv[2] if len(sys.argv) > 2 else "http://127.0.0.1:8765") + "/screen"
tok = sys.argv[3] if len(sys.argv) > 3 else ""
d = "data:image/png;base64," + base64.b64encode(open(img, "rb").read()).decode()
body = json.dumps({"dataUrl": d, "source": "ja", "target": "ko", "vertical": True, "cssW": 360, "cssH": 780}).encode()
t = time.time()
r = json.loads(urllib.request.urlopen(urllib.request.Request(url, body, {"Content-Type": "application/json", "X-Token": tok}), timeout=120).read())
print(f"{time.time()-t:.2f}s", r.get("timing"), r.get("error") or "")
for b in r.get("boxes", []): print(" -", b["text"][:60])
