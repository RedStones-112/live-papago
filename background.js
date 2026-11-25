// 파파고(NCP) 번역 API 호출. 엔드포인트가 다르면 여기만 바꾸면 됨.
const ENDPOINT = "https://papago.apigw.ntruss.com/nmt/v1/translation";
const cache = new Map(); // "src|tgt|text" -> 번역문

// 사용량 집계 (이 확장이 보낸 호출만, 월 단위로 초기화)
let usageQ = Promise.resolve();
function bump(kind, calls, chars) {
  usageQ = usageQ.then(async () => {
    const d = new Date();
    const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    let { usage } = await browser.storage.local.get("usage");
    if (!usage || usage.month !== month) usage = { month, textCalls: 0, textChars: 0, imgCalls: 0, imgChars: 0 };
    usage[kind + "Calls"] += calls;
    usage[kind + "Chars"] += chars;
    await browser.storage.local.set({ usage });
  });
}

async function callPapago(text, source, target, id, key) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-NCP-APIGW-API-KEY-ID": id,
      "X-NCP-APIGW-API-KEY": key,
    },
    body: new URLSearchParams({ source, target, text }),
  });
  if (!res.ok) throw new Error(`Papago ${res.status}: ${await res.text()}`);
  const out = (await res.json()).message.result.translatedText;
  bump("text", 1, text.length);
  return out;
}

async function translate(texts, source, target) {
  const { keyId, keySecret } = await browser.storage.local.get(["keyId", "keySecret"]);
  if (!keyId || !keySecret) throw new Error("API 키가 없습니다 (확장 아이콘 → 키 입력)");
  const k = (t) => `${source}|${target}|${t}`;
  const clean = texts.map((t) => t.replace(/\s+/g, " ").trim());
  const todo = [...new Set(clean.filter((t) => !cache.has(k(t))))];

  if (todo.length) {
    // 한 번에 묶어서 호출(줄바꿈 구분) → 개수가 안 맞으면 개별 호출로 대체
    let out = null;
    try {
      out = (await callPapago(todo.join("\n"), source, target, keyId, keySecret)).split("\n");
    } catch (e) {
      if (todo.length === 1) throw e;
    }
    if (!out || out.length !== todo.length) {
      out = [];
      for (const t of todo) out.push(await callPapago(t, source, target, keyId, keySecret));
    }
    todo.forEach((t, i) => cache.set(k(t), out[i]));
  }
  return clean.map((t) => cache.get(k(t)));
}


// 화면 번역: 화면을 캡처해 1960px 이하 JPEG로 줄인 뒤 Papago Image Translation 호출,
// 응답의 블록별 번역문 + 좌표로 오버레이 박스 목록을 만들어 돌려준다.
const IMG_ENDPOINT = "https://papago.apigw.ntruss.com/image-to-image/v1/translate";

async function shot(sender) {
  const o = { format: "jpeg", quality: 90 };
  try {
    return await browser.tabs.captureVisibleTab(sender.tab.windowId, o);
  } catch (e) {
    return await browser.tabs.captureVisibleTab(o);
  }
}

async function translateScreen(m) {
  const { keyId, keySecret } = await browser.storage.local.get(["keyId", "keySecret"]);
  if (!keyId || !keySecret) throw new Error("API 키가 없습니다 (확장 설정에서 키 입력)");

  const bmp = await createImageBitmap(await (await fetch(m.dataUrl)).blob());
  const k = Math.min(1, 1960 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(bmp.width * k));
  c.height = Math.max(1, Math.round(bmp.height * k));
  const g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(bmp, 0, 0, c.width, c.height);
  const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));

  const fd = new FormData();
  fd.append("source", "auto");
  fd.append("target", m.target);
  fd.append("image", blob, "screen.jpg");
  const res = await fetch(IMG_ENDPOINT, {
    method: "POST",
    headers: { "X-NCP-APIGW-API-KEY-ID": keyId, "X-NCP-APIGW-API-KEY": keySecret },
    body: fd,
  });
  if (!res.ok) throw new Error(`Papago Image ${res.status}: ${await res.text()}`);
  const data = (await res.json()).data;
  bump("img", 1, (data.sourceText || "").length);

  // 캡처 이미지 좌표 -> 화면(CSS px) 좌표
  const kx = m.cssW / c.width;
  const ky = m.cssH / c.height;
  const px = (x, y) => {
    const d = g.getImageData(Math.max(0, Math.min(c.width - 1, x)), Math.max(0, Math.min(c.height - 1, y)), 1, 1).data;
    return [d[0], d[1], d[2]];
  };
  const boxes = [];
  for (const b of data.blocks || []) {
    if (!b.targetText || !b.lines || !b.lines.length) continue;
    const xs = [];
    const ys = [];
    let lhSum = 0;
    for (const l of b.lines) {
      for (const p of [l.LT, l.RT, l.LB, l.RB]) {
        xs.push(p.x);
        ys.push(p.y);
      }
      lhSum += Math.max(l.LB.y - l.LT.y, l.RB.y - l.RT.y);
    }
    const x0 = Math.min(...xs);
    const x1 = Math.max(...xs);
    const y0 = Math.min(...ys);
    const y1 = Math.max(...ys);
    // 박스 안쪽 모서리 색을 평균 내 배경색으로 사용
    const pts = [px(x0 + 2, y0 + 2), px(x1 - 2, y0 + 2), px(x0 + 2, y1 - 2), px(x1 - 2, y1 - 2)];
    const avg = [0, 1, 2].map((i) => Math.round(pts.reduce((s, p) => s + p[i], 0) / pts.length));
    const lum = 0.299 * avg[0] + 0.587 * avg[1] + 0.114 * avg[2];
    boxes.push({
      x: x0 * kx,
      y: y0 * ky,
      w: (x1 - x0) * kx,
      h: (y1 - y0) * ky,
      lh: (lhSum / b.lines.length) * ky,
      text: b.targetText,
      bg: `rgb(${avg.join(",")})`,
      fg: lum > 140 ? "#111" : "#fff",
    });
  }
  return { boxes, img: data.renderedImage || "" };
}

browser.runtime.onMessage.addListener((m, sender) => {
  const fail = (e) => ({ ok: false, error: String(e.message || e) });
  if (m.type === "translate")
    return translate(m.texts, m.source, m.target).then((r) => ({ ok: true, r }), fail);
  if (m.type === "shot")
    return shot(sender).then((dataUrl) => ({ ok: true, dataUrl }), fail);
  if (m.type === "screen")
    return translateScreen(m).then((r) => ({ ok: true, boxes: r.boxes, img: r.img }), fail);
});
