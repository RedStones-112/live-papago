import sys, math
sys.path.insert(0, "server")
import pc_server as P
from PIL import Image
P.M.load()
for f in sys.argv[1:]:
    img = Image.open(f"dbg/{f}.png").convert("RGB")
    boxes = P.detect(img)
    vert = P.guess_vertical(boxes)
    groups = P.cluster(boxes, bool(vert), *img.size)
    print("==", f, "vert", vert)
    for g in groups:
        cols = [b for b in g["boxes"] if P.tall(b)]
        if not cols: continue
        x0, y0 = min(b["x0"] for b in cols), min(b["y0"] for b in cols); x1, y1 = max(b["x1"] for b in cols), max(b["y1"] for b in cols)
        rect = (max(0,int(x0-6)), max(0,int(y0-6)), min(img.width, math.ceil(x1+6)), min(img.height, math.ceil(y1+6)))
        mt, mp = P.read_manga(img, rect)
        # 열마다 PP rec (정렬: 오른쪽 열부터)
        pp = []
        for b in sorted(cols, key=lambda q: -q["x0"]):
            t, c = P.read_rec(img, b); pp.append((t, round(c)))
        print(f"[{int(x0)},{int(y0)}] manga({mp:.2f}): {mt}\n      PP: {pp}")
