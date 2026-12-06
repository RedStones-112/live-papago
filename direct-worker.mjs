// 직접 번역 워커(일본어 -> 한국어): BERT 인코더 + KoGPT2 디코더(int8 ONNX), onnxruntime-web 단일 스레드 WASM.
// 일본어 토크나이저는 형태소 단위로 먼저 쪼개야 하므로 kuromoji(ipadic)를 쓴다.
// 메시지 규약은 번역 워커들과 같다: {id, name, args} -> {id, result | error}
let ort = null;
let LIB = "";
let MODELS = "";
const loaded = new Set();
let enc = null; // 일본어(ja->ko) 모델
let cross = null; // 일본어: 교차 주의 K/V 를 한 번만 계산하는 모델
let step = null; // 일본어: 한 글자씩 도는 디코더 (자기 주의 KV 캐시 + 미리 계산한 교차 K/V)
let vocab = null; // 일본어 wordpiece: 토큰 -> id
let tok = null; // kuromoji tokenizer
let trg = null; // 한국어 디코딩용 tokenizer
const zh = { enc: null, dec: null, score: null, vocab: null, inv: null }; // 중국어(zh->ko) Marian 모델
const L = 12; // 디코더 층 수
const CLS = 2;
const SEP = 3;
const BOS = 0;
const EOS = 1;
const MAX_SRC = 256; // 입력 토큰 상한
const MAX_NEW = 160; // 출력 토큰 상한

const text = async (url) => (await fetch(url)).text();
const buf = async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer());

const isPunct = (ch) => /[\p{P}]/u.test(ch) || /[!-/:-@[-`{-~]/.test(ch);

// BERT BasicTokenizer 와 같은 규칙: 공백으로 나눈 뒤 구두점은 한 글자씩 분리
function basic(words) {
  const out = [];
  for (const w of words) {
    let cur = "";
    for (const ch of w) {
      if (/\s/.test(ch)) {
        if (cur) out.push(cur);
        cur = "";
      } else if (isPunct(ch)) {
        if (cur) out.push(cur);
        cur = "";
        out.push(ch);
      } else cur += ch;
    }
    if (cur) out.push(cur);
  }
  return out;
}

// WordPiece: 가장 긴 것부터 맞추는 탐욕법
function wordpiece(word) {
  const chars = Array.from(word);
  if (chars.length > 100) return [1];
  const ids = [];
  let s = 0;
  while (s < chars.length) {
    let e = chars.length;
    let hit = null;
    while (s < e) {
      const piece = (s > 0 ? "##" : "") + chars.slice(s, e).join("");
      if (vocab.has(piece)) {
        hit = vocab.get(piece);
        break;
      }
      e--;
    }
    if (hit === null) return [1]; // [UNK]
    ids.push(hit);
    s = e;
  }
  return ids;
}

function encodeJa(str) {
  const words = tok.tokenize(str.normalize("NFKC")).map((t) => t.surface_form);
  const ids = [CLS];
  for (const w of basic(words)) for (const id of wordpiece(w)) ids.push(id);
  ids.push(SEP);
  return ids.length > MAX_SRC ? [...ids.slice(0, MAX_SRC - 1), SEP] : ids;
}

const i64 = (a, dims) => new ort.Tensor("int64", BigInt64Array.from(a, (x) => BigInt(x)), dims);

// 탐욕 디코딩 + KV 캐시. 인코더 출력에서 교차 주의 K/V 를 한 번만 만들고(cross), 이후는 직전 토큰 하나씩만 넣는다(step).
async function translateIds(ids) {
  const h = (await enc.run({ input_ids: i64(ids, [1, ids.length]), attention_mask: i64(ids.map(() => 1), [1, ids.length]) })).last_hidden_state;
  const cr = await cross.run({ encoder_hidden_states: h });
  h.dispose?.();
  const fixed = {};
  const past = {};
  for (let l = 0; l < L; l++)
    for (const k of ["key", "value"]) {
      fixed[`cross.${l}.${k}`] = cr[`cross.${l}.${k}`];
      past[`past_key_values.${l}.${k}`] = new ort.Tensor("float32", new Float32Array(0), [1, 12, 0, 64]);
    }
  const out = [BOS];
  let rep = 0;
  let cur = BOS;
  for (let n = 0; n < MAX_NEW; n++) {
    const r = await step.run({ input_ids: i64([cur], [1, 1]), ...past, ...fixed });
    const d = r.logits.data;
    const V = r.logits.dims[2];
    let best = 0;
    let bv = -Infinity;
    for (let j = 0; j < V; j++) {
      const v = d[j];
      if (v > bv) {
        bv = v;
        best = j;
      }
    }
    for (let l = 0; l < L; l++) for (const k of ["key", "value"]) past[`past_key_values.${l}.${k}`] = r[`present.${l}.${k}`];
    if (best === EOS) break;
    rep = best === out[out.length - 1] ? rep + 1 : 0;
    if (rep >= 3) break; // 같은 토큰이 계속 반복되면(글자 없는 곳을 읽은 입력 등) 중단
    out.push(best);
    cur = best;
  }
  return out.slice(1);
}

// 긴 글은 문장 단위로 나눠 번역 (모델은 문장 단위로 학습됨)
function splitSentences(s) {
  const parts = s.match(/[^。！？!?\n]+[。！？!?]*|[。！？!?]+/g) || [s];
  return parts.map((p) => p.trim()).filter(Boolean);
}

async function loadOrt(base) {
  if (ort) return;
  LIB = base + "lib/direct/";
  MODELS = base + "models-direct/";
  ort = await import(LIB + "ort.wasm.min.mjs");
  ort.env.wasm.wasmPaths = { mjs: LIB + "ort-wasm-simd-threaded.mjs", wasm: LIB + "ort-wasm-simd-threaded.wasm" };
  ort.env.wasm.numThreads = 1; // SharedArrayBuffer 불필요
  ort.env.wasm.proxy = false;
}
const OPT = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };

async function loadJa() {
  const mdl = MODELS + "ja-ko/";
  await import(LIB + "kuromoji.js"); // 전역 kuromoji
  tok = await new Promise((res, rej) => self.kuromoji.builder({ dicPath: LIB + "dict/" }).build((e, t) => (e ? rej(e) : res(t))));
  vocab = new Map((await text(mdl + "src_vocab.txt")).split("\n").map((w, i) => [w.replace(/\r$/, ""), i]));
  const { Tokenizer } = await import(LIB + "tokenizers.min.mjs");
  trg = new Tokenizer(JSON.parse(await text(mdl + "trg_tokenizer.json")), JSON.parse(await text(mdl + "trg_tokenizer_config.json")));
  enc = await ort.InferenceSession.create(await buf(mdl + "encoder.onnx"), OPT);
  cross = await ort.InferenceSession.create(await buf(mdl + "cross.onnx"), OPT);
  step = await ort.InferenceSession.create(await buf(mdl + "step.onnx"), OPT);
}

async function translateJa(t) {
  const outs = [];
  for (const s of splitSentences(t)) outs.push(trg.decode(await translateIds(encodeJa(s)), { skip_special_tokens: true }).trim());
  return outs.join(" ");
}

// ---------- 중국어 -> 한국어: Marian(opus-mt-zh-ko) int8, SentencePiece BPE 토크나이저를 직접 구현 ----------
const ZH_START = 65000; // decoder_start = pad
const ZH_EOS = 0;
const ZH_UNK = 1;

async function loadZh() {
  const mdl = MODELS + "zh-ko/";
  zh.score = JSON.parse(await text(mdl + "src_scores.json"));
  zh.vocab = JSON.parse(await text(mdl + "vocab.json"));
  zh.inv = [];
  for (const [p, id] of Object.entries(zh.vocab)) zh.inv[id] = p;
  zh.enc = await ort.InferenceSession.create(await buf(mdl + "encoder.onnx"), OPT);
  zh.dec = await ort.InferenceSession.create(await buf(mdl + "decoder.onnx"), OPT);
}

// SentencePiece BPE: 글자 단위에서 시작해 점수가 가장 높은 인접 쌍부터 합친다
function encodeZh(str) {
  const sy = Array.from("▁" + str.normalize("NFKC").replace(/\s+/g, " ").trim().replaceAll(" ", "▁"));
  for (;;) {
    let bi = -1;
    let bs = -Infinity;
    for (let i = 0; i < sy.length - 1; i++) {
      const sc = zh.score[sy[i] + sy[i + 1]];
      if (sc !== undefined && sc > bs) {
        bs = sc;
        bi = i;
      }
    }
    if (bi < 0) break;
    sy.splice(bi, 2, sy[bi] + sy[bi + 1]);
  }
  const ids = sy.map((p) => zh.vocab[p] ?? ZH_UNK);
  ids.push(ZH_EOS);
  return ids.length > MAX_SRC ? [...ids.slice(0, MAX_SRC - 1), ZH_EOS] : ids;
}

async function translateZhIds(ids) {
  const am = i64(ids.map(() => 1), [1, ids.length]);
  const h = (await zh.enc.run({ input_ids: i64(ids, [1, ids.length]), attention_mask: am })).last_hidden_state;
  const out = [ZH_START];
  let rep = 0;
  for (let step = 0; step < 100; step++) {
    // 캐시 없는 디코더: 매 스텝 지금까지의 출력을 통째로 넣는다 (문장이 짧아 충분히 빠름)
    const lg = (await zh.dec.run({ input_ids: i64(out, [1, out.length]), encoder_hidden_states: h, encoder_attention_mask: am })).logits;
    const V = lg.dims[2];
    const d = lg.data;
    let best = 0;
    let bv = -Infinity;
    for (let i = (out.length - 1) * V, j = 0; j < V; j++) {
      if (j === ZH_START) continue; // pad 금지
      const v = d[i + j];
      if (v > bv) {
        bv = v;
        best = j;
      }
    }
    if (best === ZH_EOS) break;
    rep = best === out[out.length - 1] ? rep + 1 : 0;
    if (rep >= 3) break; // 같은 토큰이 계속 반복되면 중단
    out.push(best);
  }
  return out.slice(1).map((i) => zh.inv[i] || "").join("").replaceAll("▁", " ").replace(/<[^>]*>/g, "").trim();
}

async function translateZh(t) {
  const outs = [];
  for (const s of splitSentences(t)) outs.push(await translateZhIds(encodeZh(s)));
  return outs.join(" ");
}

// ---------- 글자 영역 검출 (PP-OCRv5 mobile det, DB 방식): 밝기/말풍선 모양과 무관하게 글자 덩어리를 찾는다 ----------
let det = null;
async function loadDet() {
  det = await ort.InferenceSession.create(await buf(MODELS + "det/inference.onnx"), OPT);
}

// 입력: RGBA(w x h, w/h 는 32 의 배수). 출력: 검출 해상도 좌표의 상자 [{x0,y0,x1,y1,score}]
async function detect({ data, w, h, thresh = 0.2, boxThresh = 0.35, unclip = 1.5 }) {
  const px = new Uint8ClampedArray(data);
  const hw = w * h;
  const f = new Float32Array(3 * hw);
  const MEAN = [0.485, 0.456, 0.406];
  const STD = [0.229, 0.224, 0.225];
  for (let i = 0; i < hw; i++) {
    f[i] = (px[i * 4 + 2] / 255 - MEAN[0]) / STD[0]; // PaddleOCR 은 BGR 순서
    f[hw + i] = (px[i * 4 + 1] / 255 - MEAN[1]) / STD[1];
    f[2 * hw + i] = (px[i * 4] / 255 - MEAN[2]) / STD[2];
  }
  const out = await det.run({ [det.inputNames[0]]: new ort.Tensor("float32", f, [1, 3, h, w]) });
  const prob = out[det.outputNames[0]].data;
  const seen = new Uint8Array(hw);
  const stack = new Int32Array(hw);
  const boxes = [];
  for (let s = 0; s < hw; s++) {
    if (seen[s] || prob[s] <= thresh) continue;
    let sp = 0;
    stack[sp++] = s;
    seen[s] = 1;
    let x0 = w;
    let y0 = h;
    let x1 = 0;
    let y1 = 0;
    let sum = 0;
    let n = 0;
    while (sp) {
      const p = stack[--sp];
      const x = p % w;
      const y = (p / w) | 0;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      sum += prob[p];
      n++;
      if (x > 0 && !seen[p - 1] && prob[p - 1] > thresh) (seen[p - 1] = 1), (stack[sp++] = p - 1);
      if (x < w - 1 && !seen[p + 1] && prob[p + 1] > thresh) (seen[p + 1] = 1), (stack[sp++] = p + 1);
      if (y > 0 && !seen[p - w] && prob[p - w] > thresh) (seen[p - w] = 1), (stack[sp++] = p - w);
      if (y < h - 1 && !seen[p + w] && prob[p + w] > thresh) (seen[p + w] = 1), (stack[sp++] = p + w);
    }
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    if (n < 12 || Math.min(bw, bh) < 3 || sum / n < boxThresh) continue;
    const dist = (bw * bh * unclip) / (2 * (bw + bh)); // DB 의 shrink 복원
    boxes.push({ x0: Math.max(0, x0 - dist), y0: Math.max(0, y0 - dist), x1: Math.min(w, x1 + 1 + dist), y1: Math.min(h, y1 + 1 + dist), score: sum / n });
  }
  return boxes;
}

const PAIRS = {
  det: { load: loadDet },
  "ja>ko": { load: loadJa, tr: translateJa },
  "zh>ko": { load: loadZh, tr: translateZh },
};

const handlers = {
  async init({ base, pair }) {
    const t0 = performance.now();
    await loadOrt(base);
    if (!loaded.has(pair)) {
      await PAIRS[pair].load();
      loaded.add(pair);
    }
    return { loadMs: Math.round(performance.now() - t0) };
  },
  async detect(args) {
    return detect(args);
  },
  async translate({ pair, texts }) {
    const res = [];
    for (const t of texts) res.push(await PAIRS[pair].tr(t));
    return res;
  },
  async tokens({ text: s }) {
    return encodeJa(s);
  },
  async tokensZh({ text: s }) {
    return encodeZh(s);
  },
};

self.onmessage = async ({ data: { id, name, args } }) => {
  try {
    postMessage({ id, result: await handlers[name](...args) });
  } catch (e) {
    postMessage({ id, error: { message: String((e && e.message) || e) } });
  }
};
