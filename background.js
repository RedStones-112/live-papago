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

const inflight = new Map(); // 번역 중인 글 -> promise
async function translate(texts, source, target) {
  const k = (t) => `${target}|${t}`;
  const clean = texts.map((t) => t.replace(/\s+/g, " ").trim());
  const todo = [...new Set(clean.filter((t) => t && !cache.has(k(t)) && !inflight.has(k(t))))];
  if (todo.length) {
    const p = runEngine(todo, source, target).then((out) => {
      bump({ textCalls: 1, textChars: todo.reduce((s, t) => s + t.length, 0) });
      todo.forEach((t, i) => cache.set(k(t), out[i]));
      while (cache.size > 3000) cache.delete(cache.keys().next().value); // 오래 돌려도 메모리가 늘지 않게
    });
    todo.forEach((t) => inflight.set(k(t), p));
    p.catch(() => {}).then(() => todo.forEach((t) => inflight.delete(k(t))));
  }
  await Promise.all(clean.map((t) => inflight.get(k(t))).filter(Boolean));
  return clean.map((t) => cache.get(k(t)) || "");
}

// ---------- 화면 번역: 캡처 -> OCR(Tesseract, 확장 안에서 무료) -> 텍스트 번역 -> 박스 목록 ----------
// 가로쓰기 / 세로쓰기(만화 말풍선 등) OCR 언어. 영어는 세로쓰기 데이터가 없어 가로로 처리
const OCR_LANG = { en: "eng", ja: "jpn+eng", "zh-CN": "chi_sim+eng" };
const OCR_LANG_VERT = { ja: "jpn_vert", "zh-CN": "chi_sim_vert" };
let ocr = null; // {lang, worker, extra: Promise<worker>|null, timer}

// 두 번째 OCR 워커 (덩어리를 나눠 동시에 읽는 용도). 처음 필요할 때 만들고 45초 쓰지 않으면 내려 메모리를 돌려준다
function ocrExtra(lang) {
  if (!ocr || ocr.lang !== lang) return null;
  const cur = ocr;
  clearTimeout(cur.timer);
  cur.timer = setTimeout(() => {
    const e = cur.extra;
    cur.extra = null;
    e?.then((w) => w.terminate()).catch(() => {});
  }, 45000);
  if (!cur.extra) cur.extra = makeOcr(lang).catch((e) => ((cur.extra = null), null));
  return cur.extra;
}

async function ocrWorker(lang) {
  if (ocr && ocr.lang === lang) return ocr.worker;
  if (ocr) {
    clearTimeout(ocr.timer);
    const old = ocr;
    ocr = null;
    await old.worker.terminate();
    old.extra?.then((w) => w && w.terminate()).catch(() => {});
  }
  const worker = await makeOcr(lang);
  ocr = { lang, worker, extra: null, timer: 0 };
  return worker;
}

async function makeOcr(lang) {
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

// 줄 목록 -> 한 문단 글. 번역할 가치가 없으면 "" (잡음/이미 한국어)
function cleanPara(lines, m, vert) {
  const cjk = /^(ja|zh)/.test(m.source) || vert;
  let text = lines.map((l) => l.text.trim()).join(cjk ? "" : " ");
  // Tesseract는 일본어/중국어 글자 사이에 공백을 넣음 → 한자/가나 사이 공백 제거
  text = trimNoise(text);
  if (cjk) text = text.replace(/(?<=[　-ヿ一-鿿가-힣＀-￯])\s+(?=[　-ヿ一-鿿가-힣＀-￯])/g, "");
  // 일본어/중국어 글 가장자리에 붙은 짧은 영문 잡음(JNN, tr 등) 제거
  if (cjk && m.source !== "en") text = text.replace(/^[A-Za-z0-9]{1,4}(?=[぀-ヿ一-鿿])/, "").replace(/(?<=[぀-ヿ一-鿿…？！])[A-Za-z0-9]{1,4}$/, "");
  if (text.replace(/[^\p{L}\p{N}]/gu, "").length < 2) return "";
  if (m.source !== "en") {
    // 일본어/중국어 문단인데 글자(가나/한자)가 적고(3개 미만이며 신뢰도도 낮거나)  영문 알파벳이 많이 섞여 있으면 그림 속 잡음
    const letters = text.replace(/[^\p{L}\p{N}]/gu, "");
    const conf = lines.reduce((a, l) => a + l.confidence, 0) / lines.length;
    if (cjkCount(text) < 2 || (cjkCount(text) < 3 && conf < 88) || (letters.match(/[A-Za-z0-9]/g) || []).length > 0.25 * letters.length) return "";
  }
  if (m.target === "ko" && /[가-힣]/.test(text) && !/[A-Za-z぀-ヿ一-鿿]/.test(text)) return "";
  // 한 줄짜리 3글자 이하는 대사가 아니라 효과음/무늬 조각일 때가 많아 번역하지 않는다 (시간 절약 + 엉뚱한 번역 방지)
  if (m.source !== "en" && lines.length === 1 && cjkCount(text) <= 3) return "";
  return text;
}

// 덩어리 결과 재사용: 같은 자리에서 모양이 거의 같은 덩어리는 OCR(과 번역)을 다시 하지 않는다.
// 글이 없던 덩어리(그림 무늬 등)도 기억해 두어 회차마다 헛수고하지 않는다.
let blockCache = { key: "", items: [] };
const SIG = 32;
function blockSig(c, b) {
  const t = document.createElement("canvas");
  t.width = SIG;
  t.height = SIG;
  const g = t.getContext("2d", { willReadFrequently: true });
  g.imageSmoothingQuality = "high";
  g.drawImage(c, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, 0, 0, SIG, SIG);
  const d = g.getImageData(0, 0, SIG, SIG).data;
  const px = new Uint8Array(SIG * SIG);
  for (let i = 0; i < SIG * SIG; i++) px[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;
  return px;
}
function rectIou(a, b) {
  const i = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  return i / ((a.x1 - a.x0) * (a.y1 - a.y0) + (b.x1 - b.x0) * (b.y1 - b.y0) - i);
}
async function cachedBlock(c, b, compute) {
  const sg = blockSig(c, b);
  const hit = blockCache.items.find((it) => {
    if (rectIou(it.b, b) < 0.8) return false;
    let diff = 0;
    for (let i = 0; i < SIG * SIG; i++) diff += Math.abs(it.sg[i] - sg[i]);
    return diff / (SIG * SIG) < 3; // 같은 화면이면 거의 0. 다른 글이 같은 자리에 있을 때 재사용하지 않도록 엄격하게
  });
  if (hit) {
    hit.t = Date.now();
    return hit.lines;
  }
  const lines = await compute();
  blockCache.items.push({ b: { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }, sg, lines, t: Date.now() });
  if (blockCache.items.length > 80) {
    blockCache.items.sort((p, q) => q.t - p.t);
    blockCache.items.length = 60;
  }
  return lines;
}

// ---------- 글자 덩어리 검출 (PP-OCRv5 det): 말풍선 모양/밝기와 무관하게 글자가 있는 곳을 찾아, 한 덩어리씩 잘라 읽는다 ----------
// 흐름: 검출기가 글자 상자(줄/열 단위)를 찾음 -> 가까운 상자끼리 한 덩어리로 묶음 -> 덩어리마다 잘라서 Tesseract 로 읽음
// 반환: [{box, lines:[{text,confidence,bbox}]}] (읽은 글자가 있는 덩어리만). 검출기를 못 쓰면 예외 -> 호출한 쪽이 전체 화면 OCR 로 대체
const SCRIPT_RE = /[぀-ヿ一-鿿가-힣]/;
// 글자 상자 검출 (캡처 해상도 좌표). 폰에서 모델이 안 돌면 예외
async function detectBoxes(c, limit = 1920) {
  const r = Math.min(1, limit / Math.max(c.width, c.height)); // 폰 화면은 세로로 길어서 1280 으로 줄이면 작은 글자(うーん 등)를 놓침
  const w = Math.max(32, Math.round((c.width * r) / 32) * 32);
  const h = Math.max(32, Math.round((c.height * r) / 32) * 32);
  const t = document.createElement("canvas");
  t.width = w;
  t.height = h;
  const tg = t.getContext("2d", { willReadFrequently: true });
  tg.drawImage(c, 0, 0, w, h);
  const raw = await direct.detect(tg.getImageData(0, 0, w, h).data.buffer, w, h);
  const sx = c.width / w;
  const sy = c.height / h;
  return raw.map((b) => ({ x0: b.x0 * sx, y0: b.y0 * sy, x1: b.x1 * sx, y1: b.y1 * sy, score: b.score })).filter((b) => Math.min(b.x1 - b.x0, b.y1 - b.y0) >= 8);
}

// 글자 상자 모양으로 세로쓰기인지 판단: 세로로 긴 상자(열)의 면적이 가로로 긴 상자(줄)보다 크면 세로쓰기. 판단할 상자가 적으면 null
function guessVertical(boxes) {
  let v = 0;
  let hz = 0;
  let n = 0;
  for (const b of boxes) {
    const w = b.x1 - b.x0;
    const h = b.y1 - b.y0;
    if (Math.min(w, h) < 12 || Math.max(w, h) < 40) continue;
    n++;
    if (h >= 1.5 * w) v += w * h;
    else if (w >= 1.5 * h) hz += w * h;
  }
  return n >= 2 && v + hz > 0 ? v > hz : null;
}

async function detectBlocks(worker, c, m, vert, onBlock, boxes) {
  const ctxKey = `${m.source}|${vert ? "v" : "h"}|${c.width}x${c.height}`;
  if (blockCache.key !== ctxKey) blockCache = { key: ctxKey, items: [] }; // 언어/방향/화면 크기가 바뀌면 비움
  const minLatin = m.source === "en" ? 2 : 4;
  const th = (b) => Math.min(b.x1 - b.x0, b.y1 - b.y0); // 글자 굵기(줄 높이 또는 열 너비)
  const root = boxes.map((_, i) => i);
  const find = (i) => (root[i] === i ? i : (root[i] = find(root[i])));
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const ta = th(a);
      const tb = th(b);
      const tall0 = (q) => q.y1 - q.y0 >= 1.5 * (q.x1 - q.x0);
      if (vert && (!tall0(a) || !tall0(b))) continue; // 세로쓰기: 열(세로로 긴 상자)끼리만 묶는다. 짧은 상자는 효과음/무늬일 가능성이 큼
      const gx = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1); // 음수면 가로로 겹침
      const gy = Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1);
      // 검출기가 인접한 열을 겹치는 상자로 잡는 일이 많아서, 많이 겹치면 크기와 무관하게 같은 덩어리
      const inter = Math.max(0, -gx) * Math.max(0, -gy);
      if (inter > 0.15 * Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0)) && Math.min(ta, tb) >= 0.45 * Math.max(ta, tb)) {
        root[find(i)] = find(j);
        continue;
      }
      if (Math.min(ta, tb) < 0.5 * Math.max(ta, tb)) continue; // 글자 크기가 많이 다르면 다른 덩어리 (효과음 등)
      const g = 0.8 * Math.max(ta, tb);
      const tall = (q) => q.y1 - q.y0 >= 1.5 * (q.x1 - q.x0);
      // 세로쓰기 열끼리는 열 사이 간격이 좁을 때만 묶는다 (옆의 효과음 글자가 말풍선에 섞이는 것 방지)
      if (tall(a) && tall(b)) {
        if (gx <= 0.3 * Math.min(ta, tb) && gy <= g) root[find(i)] = find(j);
      } else if (gx <= g && gy <= g) root[find(i)] = find(j);
    }
  const byRoot = new Map();
  boxes.forEach((b, i) => {
    const k = find(i);
    if (!byRoot.has(k)) byRoot.set(k, []);
    byRoot.get(k).push(b);
  });
  let groups = [...byRoot.values()]
    .map((bs) => {
      const med = bs.map(th).sort((p, q) => p - q)[bs.length >> 1];
      const pad = Math.max(24, Math.round(0.8 * med));
      return {
        med,
        boxes: bs,
        x0: Math.max(0, Math.floor(Math.min(...bs.map((b) => b.x0)) - pad)),
        y0: Math.max(0, Math.floor(Math.min(...bs.map((b) => b.y0)) - pad)),
        x1: Math.min(c.width, Math.ceil(Math.max(...bs.map((b) => b.x1)) + pad)),
        y1: Math.min(c.height, Math.ceil(Math.max(...bs.map((b) => b.y1)) + pad)),
      };
    })
    ;
  // 여백까지 포함한 덩어리 사각형이 서로 많이 겹치면 합친다 (같은 글을 두 번 읽는 것 방지)
  for (let again = true; again; ) {
    again = false;
    outer: for (let i = 0; i < groups.length; i++)
      for (let j = i + 1; j < groups.length; j++) {
        const a = groups[i];
        const b = groups[j];
        const ia = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
        const ux = Math.max(a.x1, b.x1) - Math.min(a.x0, b.x0);
        const uy = Math.max(a.y1, b.y1) - Math.min(a.y0, b.y0);
        if (ia > 0.25 * Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0)) && ux * uy < 0.12 * c.width * c.height) {
          groups[i] = { med: Math.min(a.med, b.med), boxes: [...a.boxes, ...b.boxes], x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
          groups.splice(j, 1);
          again = true;
          break outer;
        }
      }
  }
  // 점수가 낮고 작은 단독 상자는 그림 무늬일 가능성이 커서 읽지 않는다 (읽어도 잡음이 되고 시간만 든다)
  groups = groups.filter((g) => !(g.boxes.length === 1 && (g.boxes[0].score ?? 1) < 0.5 && th(g.boxes[0]) < 20));
  groups = groups.sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0)).slice(0, 24);
  const res = [];
  const keep = (l, tx) => {
    if (l.confidence < 60 || tx.length < 2 || !/\p{L}/u.test(tx)) return false;
    if (tx.length < minLatin && !SCRIPT_RE.test(tx)) return false;
    if (m.source !== "en" && cjkCount(tx) < 1) return false; // 일본어/중국어 화면의 영문 조각은 그림 속 잡음
    if (m.source !== "en" && (tx.match(/[A-Za-z0-9]/g) || []).length > 0.3 * tx.length) return false; // 글자 대신 영문 알파벳이 많이 섞인 줄도 잡음
    return true;
  };
  if (vert) {
    // 세로쓰기: 덩어리(말풍선) 하나를 통째로 잘라 읽는다 (열 순서는 오른쪽 -> 왼쪽)
    // 같은 덩어리를 여백을 달리해 두 번 읽고 더 잘 읽힌 쪽을 쓴다 (여백이 좁으면 가장자리 열이 끊기고, 넓으면 이웃 글이 섞이는 경우가 있음)
    // 배율: Tesseract 는 글자 굵기가 40px 안팎일 때 가장 잘 읽는다. 큰 글자를 2배로 키우면 오히려 통째로 못 읽는 일이 있어 (실측) 작은 글자만 키운다
    const ocrRect = async (r, wk = worker, k = 1) => {
      const cc = document.createElement("canvas");
      cc.width = Math.max(1, Math.round((r.x1 - r.x0) * k));
      cc.height = Math.max(1, Math.round((r.y1 - r.y0) * k));
      cc.getContext("2d").drawImage(c, r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0, 0, 0, cc.width, cc.height);
      const { data } = await wk.recognize(cc, {}, { blocks: true, text: false });
      const out = [];
      for (const bl of data.blocks || [])
        for (const p of bl.paragraphs || [])
          for (const l of p.lines || []) {
            if (!keep(l, l.text.replace(/\s+/g, ""))) continue;
            out.push({ text: l.text, confidence: l.confidence, bbox: { x0: r.x0 + l.bbox.x0 / k, y0: r.y0 + l.bbox.y0 / k, x1: r.x0 + l.bbox.x1 / k, y1: r.y0 + l.bbox.y1 / k } });
          }
      return out;
    };
    const rectOf = (b, pad) => ({
      x0: Math.max(0, Math.floor(Math.min(...b.boxes.map((q) => q.x0)) - pad)),
      y0: Math.max(0, Math.floor(Math.min(...b.boxes.map((q) => q.y0)) - pad)),
      x1: Math.min(c.width, Math.ceil(Math.max(...b.boxes.map((q) => q.x1)) + pad)),
      y1: Math.min(c.height, Math.ceil(Math.max(...b.boxes.map((q) => q.y1)) + pad)),
    });
    // 읽기 순서: 오른쪽 열부터, 같은 열(가로 위치가 거의 같음)이면 위에서 아래로
    const colOrder = (p, q) =>
      Math.abs(p.bbox.x0 + p.bbox.x1 - q.bbox.x0 - q.bbox.x1) < 0.5 * Math.min(p.bbox.x1 - p.bbox.x0, q.bbox.x1 - q.bbox.x0) ? p.bbox.y0 - q.bbox.y0 : q.bbox.x0 - p.bbox.x0;
    // 열(세로 줄)마다 가장 잘 읽힌 줄을 고른다: 여러 후보 중 같은 열에 겹치는 줄은 (글자 수 x 신뢰도) 가 높은 쪽만 남긴다
    const lineScore = (l) => cjkCount(l.text) * l.confidence;
    const mergeColumns = (cands) => {
      const out = [];
      for (const l of [...cands].sort((p, q) => lineScore(q) - lineScore(p))) {
        const same = out.some((o) => {
          const xo = Math.min(o.bbox.x1, l.bbox.x1) - Math.max(o.bbox.x0, l.bbox.x0);
          const yo = Math.min(o.bbox.y1, l.bbox.y1) - Math.max(o.bbox.y0, l.bbox.y0);
          return xo > 0.5 * Math.min(o.bbox.x1 - o.bbox.x0, l.bbox.x1 - l.bbox.x0) && yo > 0;
        });
        if (!same) out.push(l);
      }
      return out.sort(colOrder);
    };
    // 덩어리가 3개 이상이면 OCR 워커 2개가 번갈아 가져가 동시에 읽는다 (폰은 코어가 8개라 여유가 있음)
    const lang = ocr && ocr.lang;
    const extra = groups.length >= 3 && lang ? ocrExtra(lang) : null;
    const done = new Array(groups.length).fill(null);
    let next = 0;
    const runner = async (wk) => {
      while (next < groups.length) {
        checkSuperseded(m);
        const i = next++;
        const b = groups[i];
        const lines = await cachedBlock(c, b, async () => {
          // 좁은 여백은 윗/아랫글자가 끊기는 일이 있고 넓은 여백은 가장자리 열이 빠지는 일이 있어, 필요할 때만 두 가지로 읽고 열마다 더 잘 읽힌 쪽을 고른다
          const k0 = b.med < 24 ? 2 : 1;
          const first = await ocrRect(rectOf(b, 4), wk, k0);
          // 세로로 긴 상자(열)마다 그 높이의 70% 이상을 덮는 줄이 있고 신뢰도가 충분하면 끊기거나 빠진 열이 없다고 보고 한 번만 읽는다
          const colsOk = b.boxes.filter((q) => q.y1 - q.y0 >= 1.5 * (q.x1 - q.x0)).every((q) =>
            first.some((l) => Math.min(l.bbox.x1, q.x1) - Math.max(l.bbox.x0, q.x0) > 0.3 * (q.x1 - q.x0) && l.bbox.y1 - l.bbox.y0 >= 0.7 * (q.y1 - q.y0)));
          // 열 개수: 세로 상자들의 가로 구간을 합쳐 (구간 길이 / 열 폭) 으로 어림한다. 어림이 많아도 다시 읽을 뿐이라 안전하다
        const tall = b.boxes.filter((q) => q.y1 - q.y0 >= 1.5 * (q.x1 - q.x0));
        const ws = tall.map((q) => q.x1 - q.x0).sort((p, q) => p - q);
        const medW = ws.length ? ws[ws.length >> 1] : 1;
        let cols = 0;
        let cur = null;
        for (const q of [...tall].sort((p, q) => p.x0 - q.x0)) {
          if (cur && q.x0 < cur.x1) cur.x1 = Math.max(cur.x1, q.x1);
          else {
            if (cur) cols += Math.max(1, Math.round((cur.x1 - cur.x0) / (0.75 * medW)));
            cur = { x0: q.x0, x1: q.x1 };
          }
        }
        if (cur) cols += Math.max(1, Math.round((cur.x1 - cur.x0) / (0.75 * medW)));
        if (first.length && first.length >= cols && colsOk && first.every((l) => l.confidence >= 80)) return first;
          const more = await ocrRect(rectOf(b, 28), wk, k0);
          // 그래도 열이 모자라면 배율을 줄여(굵은 글자) 한 번 더 읽는다
          const cands = [...first, ...more];
          if (k0 === 1) cands.push(...(await ocrRect(rectOf(b, 4), wk, 0.75)));
          return mergeColumns(cands);
        });
        if (lines.length) {
          done[i] = { box: b, lines };
          onBlock?.(lines); // 읽는 즉시 번역을 시작해 다음 덩어리 OCR 과 겹친다
        }
      }
    };
    const runners = [runner(worker)];
    if (extra) runners.push(extra.then((w) => (w ? runner(w) : null)));
    await Promise.all(runners);
    res.push(...done.filter(Boolean));
    return res;
  }
  // 가로쓰기: 검출된 줄 하나하나를 한 줄 모드(PSM 7)로 읽는다 (테두리 있는 글자도 잘 읽힘). 같은 덩어리의 줄은 한 문단으로 묶인다.
  const lang = ocr && ocr.lang;
  const extra = groups.length >= 3 && lang ? ocrExtra(lang) : null;
  const wks = [worker];
  const ex = extra ? await extra : null;
  if (ex) wks.push(ex);
  for (const w of wks) await w.setParameters({ tessedit_pageseg_mode: "7" });
  try {
    let left = 40; // 한 회차에 읽을 줄 수 상한
    const done = new Array(groups.length).fill(null);
    let next = 0;
    const runner = async (wk) => {
      while (next < groups.length) {
        checkSuperseded(m);
        const i = next++;
        const b = groups[i];
        const lines = await cachedBlock(c, b, async () => {
          const out = [];
          for (const bx of b.boxes) {
            const bh = bx.y1 - bx.y0;
            if (left <= 0 || bh < 12) continue;
            left--;
            for (const pad of [10, 30]) {
              // 여백을 넓혀 한 번 더 읽으면 잡히는 경우가 있음 (신뢰도가 낮을 때만)
              const x0 = Math.max(0, bx.x0 - pad);
              const y0 = Math.max(0, bx.y0 - pad);
              const x1 = Math.min(c.width, bx.x1 + pad);
              const y1 = Math.min(c.height, bx.y1 + pad);
              const k = Math.min(4, Math.max(1, 90 / bh));
              const cc = document.createElement("canvas");
              cc.width = Math.max(1, Math.round((x1 - x0) * k));
              cc.height = Math.max(1, Math.round((y1 - y0) * k));
              cc.getContext("2d").drawImage(c, x0, y0, x1 - x0, y1 - y0, 0, 0, cc.width, cc.height);
              const r2 = await wk.recognize(cc, {}, { text: true });
              const tx = (r2.data.text || "").replace(/\s+/g, "");
              const l = { text: r2.data.text.trim(), confidence: r2.data.confidence, bbox: { x0: bx.x0, y0: bx.y0, x1: bx.x1, y1: bx.y1 } };
              if (keep(l, tx)) {
                out.push(l);
                break;
              }
            }
          }
          out.sort((p, q) => p.bbox.y0 - q.bbox.y0 || p.bbox.x0 - q.bbox.x0);
          return out;
        });
        if (lines.length) {
          done[i] = { box: b, lines };
          onBlock?.(lines);
        }
      }
    };
    await Promise.all(wks.map(runner));
    res.push(...done.filter(Boolean));
  } finally {
    for (const w of wks) await w.setParameters({ tessedit_pageseg_mode: "12" });
  }
  return res;
}

let lastTiming = null;
let prevFrame = null; // 자동 모드 직전 프레임 (화면이 멈췄는지 판단)

// 화면 번역은 한 번에 하나만 (OCR 워커 설정/블록 캐시를 같이 쓰므로 겹치면 결과가 깨짐). 자동(⏱) 회차가 진행 중일 때 새 요청(수동 📷 등)이 오면
// 자동 회차는 다음 확인 지점에서 중단하고 새 요청을 바로 처리한다.
let screenSeq = 0;
let screenChain = Promise.resolve();
function translateScreen(m) {
  m._seq = ++screenSeq;
  // 지나간 화면의 번역 중 아직 시작 안 한 것은 버린다 (스크롤할 때 낡은 번역이 줄 서서 새 번역을 늦추지 않게)
  direct.cancelPending();
  inflight.clear();
  const p = screenChain.then(() => translateScreenImpl(m));
  screenChain = p.catch(() => {});
  return p;
}
const superseded = (m) => m.live && screenSeq !== m._seq;
function checkSuperseded(m) {
  if (superseded(m)) throw new Error("새 번역 요청으로 자동 회차를 중단했습니다");
}

async function translateScreenImpl(m) {
  checkSuperseded(m);
  const T0 = performance.now();
  const T = {};
  const lap = (n, since) => (T[n] = Math.round(performance.now() - since));
  const bmp = await createImageBitmap(await (await fetch(m.dataUrl)).blob());
  let vert = !!m.vertical && !!OCR_LANG_VERT[m.source]; // 사용자가 고른 방향 (검출기가 있으면 자동 판단이 우선)
  const tkey = `${m.source}>${m.target}|${vert ? "v" : "h"}|${bmp.width}x${bmp.height}`;
  const tpx = m.live ? thumb(bmp) : null;
  // 자동 모드: 직전 프레임과도 같을 때(= 화면이 멈췄을 때)만 번역한다. 스크롤 중에는 번역을 미루고 낡은 번역을 지운다.
  const stable = !m.stableCheck || (prevFrame && prevFrame.key === tkey && sameScreen(prevFrame.px, tpx));
  if (m.live) prevFrame = { key: tkey, px: tpx };
  if (m.live && m.skipIfSame && lastThumb && lastThumb.key === tkey && sameScreen(lastThumb.px, tpx)) {
    bmp.close();
    return null; // 변화 없음
  }
  if (m.live && !stable) {
    bmp.close();
    if (lastThumb) lastThumb = { ...lastThumb, key: "" }; // 낡은 번역은 더 이상 이 화면과 같지 않음
    return "settling";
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

  // 글자 상자를 먼저 찾는다. 일본어/중국어는 상자 모양으로 가로/세로쓰기를 스스로 판단한다 (방향 버튼을 잘못 두어도 번역되게)
  let textBoxes = null;
  const tDet = performance.now();
  try {
    textBoxes = await detectBoxes(c, m.live ? 1280 : 1920); // 자동(⏱) 모드는 낮은 해상도로 빠르게, 수동 📷 는 작은 글자까지
  } catch (e) {
    console.warn("[Live Translate] 글자 검출기를 못 써서 전체 화면 OCR로 대체:", e);
  }
  lap("검출", tDet);
  checkSuperseded(m);
  if (textBoxes && OCR_LANG_VERT[m.source]) {
    const g = guessVertical(textBoxes);
    if (g !== null) vert = g;
  }
  const tW = performance.now();
  const worker = await ocrWorker((vert ? OCR_LANG_VERT[m.source] : OCR_LANG[m.source]) || "eng");
  lap("OCR준비", tW);
  const tOcr = performance.now();
  // 1순위: 찾은 상자를 덩어리로 묶어 읽기. 검출기를 못 쓰면(모델 없음/폰에서 실패) 예전 방식(전체 화면 OCR)으로 대체
  let blocks = null;
  if (textBoxes) {
    try {
      // 덩어리를 읽는 대로 번역을 미리 시작 (번역은 다른 워커에서 돌아서 다음 덩어리 OCR 과 겹침). 결과는 번역 캐시로 합쳐진다.
      blocks = await detectBlocks(worker, c, m, vert, (lines) => {
        const t = cleanPara(lines, m, vert);
        if (t) translate([t], m.source, m.target).catch(() => {});
      }, textBoxes);
    } catch (e) {
      if (superseded(m)) throw e;
      console.warn("[Live Translate] 덩어리 읽기 실패, 전체 화면 OCR로 대체:", e);
    }
  }
  lap("OCR", tOcr);
  const data = blocks ? { blocks: [] } : (await worker.recognize(c, {}, { blocks: true, text: false })).data;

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
    const bubbles = blocks ? [] : await readBubbles(worker, c, minLatin);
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
    if (!blocks && m.source !== "en") rows.push(...(await secondPass(worker, c, weak, rows, m.live ? 4 : 6)));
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
  if (blocks) for (const b of blocks) groups.push(b.lines);
  // 공백 없는 언어(일본어/중국어)는 줄을 붙여서, 나머지는 띄어서 합침
  const cjk = /^(ja|zh)/.test(m.source) || vert;
  const paras = [];
  for (const lines of groups) {
    const text = cleanPara(lines, m, vert);
    if (text) paras.push({ lines, text });
  }
  if (!paras.length) {
    if (m.live) lastThumb = { key: tkey, px: tpx };
    return [];
  }

  const tTr = performance.now();
  const tr = await translate(paras.map((p) => p.text), m.source, m.target);
  lap("번역대기", tTr);
  T["전체"] = Math.round(performance.now() - T0);
  lastTiming = T;
  console.log("[Live Translate] 시간(ms)", JSON.stringify(T));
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

// 첫 번역 전에 모델(OCR/검출기/번역기)을 미리 올려 둔다. 3분 안에 이미 했으면 건너뜀 (direct.js 가 3분 유휴 시 내려서 메모리를 돌려줌)
let warmAt = 0;
async function prewarm(m) {
  if (Date.now() - warmAt < 150000 || !OCR_LANG_VERT[m.source]) return;
  warmAt = Date.now();
  try {
    await ocrWorker((m.vertical ? OCR_LANG_VERT[m.source] : OCR_LANG[m.source]) || "eng");
    await direct.detect(new Uint8ClampedArray(64 * 64 * 4).buffer, 64, 64);
    await direct.translate([m.source === "ja" ? "こんにちは。" : "你好。"], m.source, m.target);
  } catch (e) {
    warmAt = 0;
    console.warn("[Live Translate] 미리 올리기 실패:", e);
  }
}

browser.runtime.onMessage.addListener((m, sender) => {
  if (m.type === "prewarm") {
    prewarm(m);
    return;
  }
  const fail = (e) => ({ ok: false, error: String((e && e.message) || e) });
  if (m.type === "translate")
    return translate(m.texts, m.source, m.target).then((r) => ({ ok: true, r }), fail);
  if (m.type === "shot")
    return shot(sender, m.live).then((dataUrl) => ({ ok: true, dataUrl }), fail);
  if (m.type === "screen")
    return translateScreen(m).then((boxes) => ({ ok: true, unchanged: boxes === null, settling: boxes === "settling", boxes: Array.isArray(boxes) ? boxes : [], timing: lastTiming }), fail);
  if (m.type === "usage") return usage().then((r) => ({ ok: true, ...r }), fail);
});
