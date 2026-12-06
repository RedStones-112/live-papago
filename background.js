// 번역 엔진: Microsoft Translator F0(기본, 매달 200만 자 무료) / DeepL(평생 100만 자, 예비) / 내 PC 모델(선택).
// 고른 엔진이 실패하면(키 없음, 한도 초과 등) 다음 엔진으로 자동 대체.
const MS = "https://api.cognitive.microsofttranslator.com/translate?api-version=3.0";
const DEEPL = "https://api-free.deepl.com/v2";
const cache = new Map(); // "tgt|text" -> 번역문

// 사용량 집계 (이 확장이 보낸 글자 수, 월 단위로 초기화). add = {textChars: 10, msChars: 10, ...}
let usageQ = Promise.resolve();
function bump(add) {
  usageQ = usageQ.then(async () => {
    const d = new Date();
    const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    let { usage } = await browser.storage.local.get("usage");
    if (!usage || usage.month !== month) usage = { month };
    for (const [k, v] of Object.entries(add)) usage[k] = (usage[k] || 0) + v;
    await browser.storage.local.set({ usage });
  });
}

// 글자 수/개수 제한에 맞춰 나눠서 보냄
function chunks(texts, maxItems, maxChars) {
  const out = [];
  for (let i = 0; i < texts.length; ) {
    const part = [];
    let n = 0;
    while (i < texts.length && part.length < maxItems && (n + texts[i].length <= maxChars || !part.length)) {
      n += texts[i].length;
      part.push(texts[i++]);
    }
    out.push(part);
  }
  return out;
}

// ---------- Microsoft Translator (Azure, F0 무료 등급) ----------
const MS_TO = { ko: "ko", en: "en", ja: "ja", "zh-CN": "zh-Hans", "zh-TW": "zh-Hant" };

async function ms(texts, source, target) {
  const { msKey, msRegion } = await browser.storage.local.get(["msKey", "msRegion"]);
  if (!msKey) throw new Error("Microsoft Translator 키가 없습니다 (확장 설정에서 키 입력)");
  const out = [];
  // 요청당 최대 1000개 / 5만 자. from은 비워서 자동 감지
  for (const part of chunks(texts, 1000, 45000)) {
    const res = await fetch(MS + "&to=" + (MS_TO[target] || target), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Ocp-Apim-Subscription-Key": msKey,
        ...(msRegion ? { "Ocp-Apim-Subscription-Region": msRegion } : {}),
      },
      body: JSON.stringify(part.map((Text) => ({ Text }))),
    });
    if (!res.ok) {
      const body = await res.text();
      const code = (body.match(/"code":\s*(\d+)/) || [])[1] || "";
      if (code === "403001") throw new Error("Microsoft 무료 한도(이번 달 200만 자)를 다 썼습니다. 다음 달에 초기화돼요.");
      if (res.status === 401) throw new Error("Microsoft 키 또는 지역(region)이 올바르지 않습니다");
      if (res.status === 429) throw new Error("Microsoft 요청이 너무 많습니다. 잠시 후 다시 시도하세요.");
      throw new Error(`Microsoft ${res.status}: ${body}`);
    }
    out.push(...(await res.json()).map((r) => r.translations[0].text));
    bump({ msChars: part.reduce((s, t) => s + t.length, 0) });
  }
  return out;
}

// ---------- DeepL (API Developer 플랜: 평생 100만 자, 초기화 안 됨 → 예비용) ----------
const DEEPL_TARGET = { ko: "KO", en: "EN-US", ja: "JA", "zh-CN": "ZH-HANS", "zh-TW": "ZH-HANT" };

async function deeplFetch(path, init = {}) {
  const { deeplKey } = await browser.storage.local.get("deeplKey");
  if (!deeplKey) throw new Error("DeepL API 키가 없습니다 (확장 설정에서 키 입력)");
  const res = await fetch(DEEPL + path, {
    ...init,
    headers: { Authorization: "DeepL-Auth-Key " + deeplKey, ...(init.headers || {}) },
  });
  if (res.status === 456) throw new Error("DeepL 한도(평생 100만 자)를 다 썼습니다. 초기화되지 않아요.");
  if (res.status === 403) throw new Error("DeepL 키가 올바르지 않습니다");
  if (res.status === 429) throw new Error("DeepL 요청이 너무 많습니다. 잠시 후 다시 시도하세요.");
  if (!res.ok) throw new Error(`DeepL ${res.status}: ${await res.text()}`);
  return res.json();
}

async function deepl(texts, source, target) {
  const out = [];
  // 요청당 최대 50개 / 128KB. source_lang은 비워서 자동 감지
  for (const part of chunks(texts, 50, 20000)) {
    const data = await deeplFetch("/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: part, target_lang: DEEPL_TARGET[target] || target.toUpperCase() }),
    });
    out.push(...data.translations.map((t) => t.text));
  }
  return out;
}

// ---------- 내 PC 모델 서버 (선택) ----------
// POST {localUrl} {texts, source, target} -> {translations: [...]}
async function local(texts, source, target) {
  const { localUrl, localToken } = await browser.storage.local.get(["localUrl", "localToken"]);
  if (!localUrl) throw new Error("내 PC 모델 주소가 없습니다");
  const res = await fetch(localUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(localToken ? { "X-Token": localToken } : {}) },
    body: JSON.stringify({ texts, source, target }),
  });
  if (!res.ok) throw new Error(`내 PC 모델 ${res.status}: ${await res.text()}`);
  const { translations } = await res.json();
  if (!Array.isArray(translations) || translations.length !== texts.length) throw new Error("내 PC 모델 응답 개수 불일치");
  return translations;
}

// ---------- 온디바이스 (기본): 폰 안에서 번역, API/키/네트워크 불필요 (device.js) ----------
async function onDevice(texts, source, target) {
  // 일본어/중국어->한국어는 영어를 거치지 않는 직접 모델 (오역이 훨씬 적음). 실패하면 기존 영어 경유(Bergamot)로 되돌린다.
  if (direct.supports(source, target)) {
    try {
      return await direct.translate(texts, source, target);
    } catch (e) {
      console.warn("[Live Translate] 직접 번역 실패, 영어 경유로 대체:", e);
    }
  }
  return device.translate(texts, source, target);
}

const ENGINES = { device: onDevice, ms, deepl, local };

// 0.7부터 기본 엔진이 온디바이스. 예전 버전에서 저장된 엔진 값(ms 등)이 남아 있으면 한 번만 온디바이스로 바꾼다.
browser.storage.local.get("engineV").then((s) => {
  if (s.engineV !== 2) browser.storage.local.set({ engine: "device", engineV: 2, lastError: "" });
});

async function runEngine(texts, source, target) {
  const { engine } = await browser.storage.local.get("engine");
  const first = ENGINES[engine] ? engine : "device";
  // 온디바이스는 외부로 아무것도 보내지 않는 모드라 실패해도 API로 몰래 넘어가지 않는다.
  // 그 외 엔진은 고른 엔진 → Microsoft → DeepL 순서로 시도 (DeepL은 평생 한도라 마지막)
  const order = first === "device" ? ["device"] : [...new Set([first, "ms", "deepl"])];
  let firstErr = null;
  for (const name of order) {
    try {
      return await ENGINES[name](texts, source, target);
    } catch (e) {
      console.warn(`[Live Translate] ${name} 실패:`, e);
      firstErr = firstErr || e;
    }
  }
  throw firstErr;
}

async function translate(texts, source, target) {
  const k = (t) => `${target}|${t}`;
  const clean = texts.map((t) => t.replace(/\s+/g, " ").trim());
  const todo = [...new Set(clean.filter((t) => t && !cache.has(k(t))))];
  if (todo.length) {
    const out = await runEngine(todo, source, target);
    bump({ textCalls: 1, textChars: todo.reduce((s, t) => s + t.length, 0) });
    todo.forEach((t, i) => cache.set(k(t), out[i]));
    while (cache.size > 3000) cache.delete(cache.keys().next().value); // 오래 돌려도 메모리가 늘지 않게
  }
  return clean.map((t) => cache.get(k(t)) || "");
}

// ---------- 화면 번역: 캡처 -> OCR(Tesseract, 확장 안에서 무료) -> 텍스트 번역 -> 박스 목록 ----------
// 가로쓰기 / 세로쓰기(만화 말풍선 등) OCR 언어. 영어는 세로쓰기 데이터가 없어 가로로 처리
const OCR_LANG = { en: "eng", ja: "jpn+eng", "zh-CN": "chi_sim+eng" };
const OCR_LANG_VERT = { ja: "jpn_vert", "zh-CN": "chi_sim_vert" };
let ocr = null; // {lang, worker}

async function ocrWorker(lang) {
  if (ocr && ocr.lang === lang) return ocr.worker;
  if (ocr) await ocr.worker.terminate();
  const base = browser.runtime.getURL("lib/");
  const worker = await Tesseract.createWorker(lang, 1, {
    workerPath: base + "worker.min.js",
    corePath: base, // simd 지원 여부에 따라 tesseract-core(-simd)-lstm.wasm.js 자동 선택
    langPath: base + "lang",
    gzip: true,
    workerBlobURL: false,
    cacheMethod: "none", // 언어 파일이 확장 안에 있으니 IndexedDB 캐시 불필요
  });
  // 이미지/만화는 기본 모드가 그림 속 글자를 거의 못 찾음 -> 흩어진 글자를 찾는 "드문 글자(OSD 포함)" 모드
  await worker.setParameters({ tessedit_pageseg_mode: "12" });
  ocr = { lang, worker };
  return worker;
}

async function shot(sender, live) {
  // 자동 모드는 PNG 인코딩(느림) 대신 JPEG로 캡처
  const o = live ? { format: "jpeg", quality: 90 } : { format: "png" };
  try {
    return await browser.tabs.captureVisibleTab(sender.tab.windowId, o);
  } catch (e) {
    return await browser.tabs.captureVisibleTab(o);
  }
}

// 화면이 거의 안 바뀌었는지 보는 작은 썸네일 (바뀐 게 없으면 OCR/번역을 통째로 건너뜀)
let lastThumb = null; // {key, px}
function thumb(bmp) {
  const w = 160;
  const h = Math.max(1, Math.round((bmp.height * w) / bmp.width));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(bmp, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  const px = new Uint8Array(w * h);
  for (let i = 0; i < px.length; i++) px[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;
  return px;
}
function sameScreen(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 20 && ++diff > 6) return false;
  return true;
}

// ---------- OCR 보조: 검출 못한 테두리 글자 재인식(2차 패스) / 가장자리 잡음 정리 ----------
const CJK = /[぀-ヿ一-鿿]/;
const cjkCount = (t) => (t.match(/[぀-ヿ一-鿿]/g) || []).length;

// 1차 OCR이 "글자 줄이 있는 것 같은데 못 읽은" 낮은 신뢰도 줄만 골라, 주변까지 크게 잘라 한 줄 모드(PSM 7)로 다시 읽는다.
// (그림 위 테두리 글자는 줄 위치만 잡히고 인식이 안 되는 경우가 많음)
async function secondPass(worker, canvas, weak, strong, max) {
  const out = [];
  const inter = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const cands = weak
    .filter((l) => {
      const h = l.bbox.y1 - l.bbox.y0;
      const w = l.bbox.x1 - l.bbox.x0;
      return CJK.test(l.text) && h >= 14 && h <= 90 && w / h >= 1.2 && w / h <= 25;
    })
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, max);
  if (!cands.length) return out;
  await worker.setParameters({ tessedit_pageseg_mode: "7" });
  try {
    for (const l of cands) {
      const h = l.bbox.y1 - l.bbox.y0;
      const px = Math.round(4 * h);
      const py = Math.round(0.3 * h);
      const x0 = Math.max(0, l.bbox.x0 - px);
      const y0 = Math.max(0, l.bbox.y0 - py);
      const x1 = Math.min(canvas.width, l.bbox.x1 + px);
      const y1 = Math.min(canvas.height, l.bbox.y1 + py);
      const box = { x0, y0, x1, y1 };
      // 이미 읽은 줄과 많이 겹치면 건너뜀
      if (strong.some((s) => inter(s.bbox, box) > 0.3 * Math.min((s.bbox.x1 - s.bbox.x0) * (s.bbox.y1 - s.bbox.y0), (x1 - x0) * (y1 - y0)))) continue;
      const k = Math.min(4, Math.max(3, 120 / (y1 - y0)));
      const cc = document.createElement("canvas");
      cc.width = Math.round((x1 - x0) * k);
      cc.height = Math.round((y1 - y0) * k);
      cc.getContext("2d").drawImage(canvas, x0, y0, x1 - x0, y1 - y0, 0, 0, cc.width, cc.height);
      const r = await worker.recognize(cc, {}, { text: true });
      let t = (r.data.text || "").replace(/\s+/g, "");
      // 글자 뒤에 붙은 짧은 영문/숫자/괄호 꼬리는 테두리 잡음 (예: 地下貯水施設4) )
      t = t.replace(/(?<=[぀-ヿ一-鿿])[A-Za-z0-9)\]|/\<>]{1,3}$/, "");
      if (r.data.confidence >= 50 && cjkCount(t) >= 3) out.push({ text: t, confidence: r.data.confidence, bbox: box });
    }
  } finally {
    await worker.setParameters({ tessedit_pageseg_mode: "12" });
  }
  return out;
}

// 문장 가장자리의 깨진 기호(<, |, ~, / 등)를 제거. 여는/닫는 따옴표·괄호와 문장부호(？！…。、)는 유지.
function trimNoise(t) {
  return t
    .replace(/^[^\p{L}\p{N}「『（(“"‘']+/u, "")
    .replace(/[^\p{L}\p{N}」』）)”"’'？！?!。…、.～~ー]+$/u, "")
    .trim();
}

// ---------- 말풍선 검출 (세로쓰기 만화): 화면 전체를 한 번에 읽으면 열이 빠지거나 끊기므로, 밝은 영역(말풍선)을 찾아 따로 읽는다 ----------
// 밝은 픽셀의 연결 영역 중 말풍선 모양(안에 글자가 있고, 너무 크지 않음)을 후보로 고른다. 반 해상도에서 계산.
function findBubbles(c, max = 8) {
  const s = 0.5;
  const w = Math.round(c.width * s);
  const h = Math.round(c.height * s);
  const t = document.createElement("canvas");
  t.width = w;
  t.height = h;
  const tg = t.getContext("2d", { willReadFrequently: true });
  tg.drawImage(c, 0, 0, w, h);
  const d = tg.getImageData(0, 0, w, h).data;
  const n = w * h;
  const gray = new Uint8Array(n);
  for (let i = 0; i < n; i++) gray[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const out = [];
  for (let i = 0; i < n; i++) {
    if (gray[i] < 200 || seen[i]) continue;
    let sp = 0;
    stack[sp++] = i;
    seen[i] = 1;
    let area = 0;
    let x0 = w;
    let x1 = 0;
    let y0 = h;
    let y1 = 0;
    while (sp) {
      const p = stack[--sp];
      const x = p % w;
      const y = (p / w) | 0;
      area++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x > 0 && !seen[p - 1] && gray[p - 1] >= 200) (seen[p - 1] = 1), (stack[sp++] = p - 1);
      if (x < w - 1 && !seen[p + 1] && gray[p + 1] >= 200) (seen[p + 1] = 1), (stack[sp++] = p + 1);
      if (y > 0 && !seen[p - w] && gray[p - w] >= 200) (seen[p - w] = 1), (stack[sp++] = p - w);
      if (y < h - 1 && !seen[p + w] && gray[p + w] >= 200) (seen[p + w] = 1), (stack[sp++] = p + w);
    }
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    if (area < 1200 || bw < 28 || bh < 28 || bw * bh > 0.3 * n || area < 0.3 * bw * bh) continue;
    let dark = 0; // 영역 안의 어두운 픽셀(글자) 비율
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (gray[y * w + x] < 110) dark++;
    const ratio = dark / (bw * bh);
    if (ratio < 0.03 || ratio > 0.45) continue;
    out.push({ x0: x0 / s, y0: y0 / s, x1: (x1 + 1) / s, y1: (y1 + 1) / s, area });
  }
  return out.sort((a, b) => b.area - a.area).slice(0, max);
}

// 말풍선 하나씩 잘라서 읽는다 (좁으면 2배 확대). 읽은 글자가 있는 말풍선만 돌려준다.
async function readBubbles(worker, c, minLatin) {
  const res = [];
  for (const b of findBubbles(c)) {
    const pad = 6;
    const x0 = Math.max(0, Math.floor(b.x0 - pad));
    const y0 = Math.max(0, Math.floor(b.y0 - pad));
    const x1 = Math.min(c.width, Math.ceil(b.x1 + pad));
    const y1 = Math.min(c.height, Math.ceil(b.y1 + pad));
    const k = x1 - x0 < 400 ? 2 : 1;
    const cc = document.createElement("canvas");
    cc.width = (x1 - x0) * k;
    cc.height = (y1 - y0) * k;
    cc.getContext("2d").drawImage(c, x0, y0, x1 - x0, y1 - y0, 0, 0, cc.width, cc.height);
    const { data } = await worker.recognize(cc, {}, { blocks: true, text: false });
    const lines = [];
    for (const bl of data.blocks || [])
      for (const p of bl.paragraphs || [])
        for (const l of p.lines || []) {
          const t = l.text.replace(/\s+/g, "");
          if (l.confidence < 60 || t.length < 2 || cjkCount(t) < 2) continue;
          lines.push({ text: l.text, confidence: l.confidence, bbox: { x0: x0 + l.bbox.x0 / k, y0: y0 + l.bbox.y0 / k, x1: x0 + l.bbox.x1 / k, y1: y0 + l.bbox.y1 / k } });
        }
    if (lines.length) res.push({ box: { x0, y0, x1, y1 }, lines });
  }
  return res;
}

async function translateScreen(m) {
  const bmp = await createImageBitmap(await (await fetch(m.dataUrl)).blob());
  const vert = !!m.vertical && !!OCR_LANG_VERT[m.source];
  const tkey = `${m.source}>${m.target}|${vert ? "v" : "h"}|${bmp.width}x${bmp.height}`;
  const tpx = m.live ? thumb(bmp) : null;
  if (m.live && m.skipIfSame && lastThumb && lastThumb.key === tkey && sameScreen(lastThumb.px, tpx)) {
    bmp.close();
    return null; // 변화 없음
  }
  lastThumb = null;
  // 해상도를 낮추면 작은 글자/테두리 글자를 놓치므로 자동 모드도 같은 해상도 (대신 변화 없는 화면은 건너뜀)
  const k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(bmp.width * k));
  c.height = Math.max(1, Math.round(bmp.height * k));
  const g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();

  const worker = await ocrWorker((vert ? OCR_LANG_VERT[m.source] : OCR_LANG[m.source]) || "eng");
  const { data } = await worker.recognize(c, {}, { blocks: true, text: false });

  // 문단 단위로 묶어 번역 (줄 단위보다 문맥이 살아서 번역 품질이 좋음)
  // Tesseract가 떨어진 글 덩어리를 한 문단으로 합칠 때가 있어서,
  // 줄 간격이 크거나 글자 크기가 확 바뀌면 새 문단으로 나눈다.
  const SCRIPT = /[぀-ヿ一-鿿가-힣]/; // 가나/한자/한글
  const minLatin = m.source === "en" ? 2 : 4; // 그림 속 얼룩이 짧은 영문으로 읽힌 잡음 제거
  const groups = [];
  if (vert) {
    // 세로쓰기: 한 줄이 세로 열. 옆으로 붙어 있고 세로 범위가 겹치는 열들을 한 말풍선으로 묶고 오른쪽->왼쪽 순서로 읽는다.
    const cols = [];
    for (const b of data.blocks || [])
      for (const p of b.paragraphs || [])
        for (const l of p.lines || []) {
          const t = l.text.replace(/\s+/g, "");
          if (l.confidence < 70 || t.length < 2 || !/\p{L}/u.test(t)) continue;
          if (t.length < minLatin && !SCRIPT.test(t)) continue;
          if (t.length < 3 && l.confidence < 85) continue; // 말풍선 밖의 짧은 줄은 잡음일 가능성이 큼
          cols.push(l);
        }
    // 말풍선 단위로 따로 읽은 결과가 있으면, 그 안에 든 전체 화면 OCR 줄은 버리고 말풍선 결과를 쓴다
    const bubbles = await readBubbles(worker, c, minLatin);
    const inBubble = (l) => {
      const cx = (l.bbox.x0 + l.bbox.x1) / 2;
      const cy = (l.bbox.y0 + l.bbox.y1) / 2;
      return bubbles.some((b) => cx >= b.box.x0 && cx <= b.box.x1 && cy >= b.box.y0 && cy <= b.box.y1);
    };
    cols.splice(0, cols.length, ...cols.filter((l) => !inBubble(l)));
    const root = cols.map((_, i) => i);
    const find = (i) => (root[i] === i ? i : (root[i] = find(root[i])));
    for (let i = 0; i < cols.length; i++)
      for (let j = i + 1; j < cols.length; j++) {
        const a = cols[i].bbox;
        const b = cols[j].bbox;
        const wa = a.x1 - a.x0;
        const wb = b.x1 - b.x0;
        const gap = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1); // 두 열 사이 가로 간격
        const ov = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0); // 세로로 겹치는 길이
        const minH = Math.min(a.y1 - a.y0, b.y1 - b.y0);
        const sideBySide = gap <= 0.9 * Math.max(wa, wb) && ov > 0.3 * minH && Math.min(wa, wb) > 0.6 * Math.max(wa, wb);
        // 같은 열이 위아래로 쪼개져 인식된 경우 (가로로 겹치고 세로 간격이 작음)
        const xov = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
        const vgap = Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1);
        const stacked = xov > 0.6 * Math.min(wa, wb) && vgap <= 1.5 * Math.max(wa, wb);
        if (sideBySide || stacked) root[find(i)] = find(j);
      }
    const byRoot = new Map();
    cols.forEach((l, i) => {
      const r = find(i);
      if (!byRoot.has(r)) byRoot.set(r, []);
      byRoot.get(r).push(l);
    });
    // 오른쪽 열부터, 같은 열(가로 위치가 거의 같음)이면 위에서 아래로
    const order = (p, q) =>
      Math.abs(p.bbox.x0 + p.bbox.x1 - q.bbox.x0 - q.bbox.x1) < 0.5 * Math.min(p.bbox.x1 - p.bbox.x0, q.bbox.x1 - q.bbox.x0)
        ? p.bbox.y0 - q.bbox.y0
        : q.bbox.x0 - p.bbox.x0;
    for (const g of byRoot.values()) groups.push(g.sort(order));
    for (const b of bubbles) groups.push(b.lines.sort(order));
  } else {
    // 드문 글자 모드: 줄이 낱개로 나오므로 가까운 줄끼리 직접 묶는다
    const rows = [];
    const weak = [];
    for (const b of data.blocks || [])
      for (const p of b.paragraphs || [])
        for (const l of p.lines || []) {
          const t = l.text.replace(/\s+/g, "");
          if (l.confidence < 60 || t.length < 2 || !/\p{L}/u.test(t)) {
            if (l.confidence >= 0) weak.push(l);
            continue;
          }
          if (t.length < minLatin && !SCRIPT.test(t)) continue;
          rows.push(l);
        }
    // 일본어/중국어 가로쓰기: 못 읽은 테두리 글자 줄을 확대해서 다시 읽는다 (회차당 최대 6곳, 약 +0.4초)
    if (m.source !== "en") rows.push(...(await secondPass(worker, c, weak, rows, m.live ? 4 : 6)));
    const root = rows.map((_, i) => i);
    const find = (i) => (root[i] === i ? i : (root[i] = find(root[i])));
    for (let i = 0; i < rows.length; i++)
      for (let j = i + 1; j < rows.length; j++) {
        const a = rows[i].bbox;
        const b = rows[j].bbox;
        const ha = a.y1 - a.y0;
        const hb = b.y1 - b.y0;
        const vgap = Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1); // 두 줄 사이 세로 간격 (겹치면 음수)
        const xov = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
        if (vgap <= 0.8 * Math.max(ha, hb) && vgap > -0.3 * Math.min(ha, hb) && xov > 0.3 * Math.min(a.x1 - a.x0, b.x1 - b.x0) && Math.min(ha, hb) > 0.65 * Math.max(ha, hb))
          root[find(i)] = find(j);
      }
    const byRoot = new Map();
    rows.forEach((l, i) => {
      const r = find(i);
      if (!byRoot.has(r)) byRoot.set(r, []);
      byRoot.get(r).push(l);
    });
    for (const g of byRoot.values()) groups.push(g.sort((p, q) => p.bbox.y0 - q.bbox.y0));
  }
  // 공백 없는 언어(일본어/중국어)는 줄을 붙여서, 나머지는 띄어서 합침
  const cjk = /^(ja|zh)/.test(m.source) || vert;
  const paras = [];
  for (const lines of groups) {
    let text = lines.map((l) => l.text.trim()).join(cjk ? "" : " ");
    // Tesseract는 일본어/중국어 글자 사이에 공백을 넣음 → 한자/가나 사이 공백 제거
    text = trimNoise(text);
    if (cjk) text = text.replace(/(?<=[　-ヿ一-鿿가-힣＀-￯])\s+(?=[　-ヿ一-鿿가-힣＀-￯])/g, "");
    // 일본어/중국어 글 가장자리에 붙은 짧은 영문 잡음(JNN, tr 등) 제거
    if (cjk && m.source !== "en") text = text.replace(/^[A-Za-z0-9]{1,4}(?=[぀-ヿ一-鿿])/, "").replace(/(?<=[぀-ヿ一-鿿…？！])[A-Za-z0-9]{1,4}$/, "");
    if (text.replace(/[^\p{L}\p{N}]/gu, "").length < 2) continue;
    if (m.target === "ko" && /[가-힣]/.test(text) && !/[A-Za-z぀-ヿ一-鿿]/.test(text)) continue;
    paras.push({ lines, text });
  }
  if (!paras.length) {
    if (m.live) lastThumb = { key: tkey, px: tpx };
    return [];
  }

  const tr = await translate(paras.map((p) => p.text), m.source, m.target);
  bump({ imgCalls: 1 });

  // 캡처 이미지 좌표 -> 화면(CSS px) 좌표
  const kx = m.cssW / c.width;
  const ky = m.cssH / c.height;
  const px = (x, y) => {
    const d = g.getImageData(Math.max(0, Math.min(c.width - 1, x)), Math.max(0, Math.min(c.height - 1, y)), 1, 1).data;
    return [d[0], d[1], d[2]];
  };
  const boxes = [];
  paras.forEach((p, i) => {
    if (!tr[i]) return;
    const x0 = Math.min(...p.lines.map((l) => l.bbox.x0));
    const x1 = Math.max(...p.lines.map((l) => l.bbox.x1));
    const y0 = Math.min(...p.lines.map((l) => l.bbox.y0));
    const y1 = Math.max(...p.lines.map((l) => l.bbox.y1));
    const lh = p.lines.reduce((s, l) => s + (vert ? l.bbox.x1 - l.bbox.x0 : l.bbox.y1 - l.bbox.y0), 0) / p.lines.length;
    // 박스 바깥 살짝 모서리 색을 평균 내 배경색으로 사용
    const pts = [px(x0 - 2, y0 - 2), px(x1 + 2, y0 - 2), px(x0 - 2, y1 + 2), px(x1 + 2, y1 + 2)];
    const avg = [0, 1, 2].map((j) => Math.round(pts.reduce((s, q) => s + q[j], 0) / pts.length));
    const lum = 0.299 * avg[0] + 0.587 * avg[1] + 0.114 * avg[2];
    boxes.push({
      x: x0 * kx,
      y: y0 * ky,
      w: (x1 - x0) * kx,
      h: (y1 - y0) * ky,
      lh: lh * (vert ? kx : ky),
      text: tr[i],
      bg: `rgb(${avg.join(",")})`,
      fg: lum > 140 ? "#111" : "#fff",
    });
  });
  if (m.live) lastThumb = { key: tkey, px: tpx };
  return boxes;
}

async function usage() {
  const d = await deeplFetch("/usage");
  return { used: d.character_count, limit: d.character_limit };
}

browser.runtime.onMessage.addListener((m, sender) => {
  const fail = (e) => ({ ok: false, error: String((e && e.message) || e) });
  if (m.type === "translate")
    return translate(m.texts, m.source, m.target).then((r) => ({ ok: true, r }), fail);
  if (m.type === "shot")
    return shot(sender, m.live).then((dataUrl) => ({ ok: true, dataUrl }), fail);
  if (m.type === "screen")
    return translateScreen(m).then((boxes) => ({ ok: true, unchanged: boxes === null, boxes: boxes || [] }), fail);
  if (m.type === "usage") return usage().then((r) => ({ ok: true, ...r }), fail);
});
