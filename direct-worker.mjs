// 직접 번역 워커(일본어 -> 한국어): BERT 인코더 + KoGPT2 디코더(int8 ONNX), onnxruntime-web 단일 스레드 WASM.
// 일본어 토크나이저는 형태소 단위로 먼저 쪼개야 하므로 kuromoji(ipadic)를 쓴다.
// 메시지 규약은 번역 워커들과 같다: {id, name, args} -> {id, result | error}
let ort = null;
let enc = null;
let dec = null;
let vocab = null; // 일본어 wordpiece: 토큰 -> id
let tok = null; // kuromoji tokenizer
let trg = null; // 한국어 디코딩용 tokenizer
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

// 탐욕 디코딩 + KV 캐시. 첫 스텝은 캐시 없이, 이후는 직전 토큰 하나만 넣는다.
async function translateIds(ids) {
  const h = (await enc.run({ input_ids: i64(ids, [1, ids.length]), attention_mask: i64(ids.map(() => 1), [1, ids.length]) })).last_hidden_state;
  let past = {};
  for (let l = 0; l < L; l++) for (const k of ["key", "value"]) past[`past_key_values.${l}.${k}`] = new ort.Tensor("float32", new Float32Array(0), [1, 12, 0, 64]);
  const out = [BOS];
  let first = true;
  let cur = [BOS];
  for (let step = 0; step < MAX_NEW; step++) {
    const r = await dec.run({
      input_ids: i64(cur, [1, cur.length]),
      encoder_hidden_states: h,
      ...past,
      use_cache_branch: new ort.Tensor("bool", [!first], [1]),
    });
    const lg = r.logits;
    const V = lg.dims[2];
    const d = lg.data;
    let best = 0;
    let bv = -Infinity;
    for (let i = (cur.length - 1) * V, j = 0; j < V; j++) {
      const v = d[i + j];
      if (v > bv) {
        bv = v;
        best = j;
      }
    }
    for (let l = 0; l < L; l++) for (const k of ["key", "value"]) past[`past_key_values.${l}.${k}`] = r[`present.${l}.${k}`];
    first = false;
    if (best === EOS) break;
    out.push(best);
    cur = [best];
  }
  h.dispose?.();
  return out.slice(1);
}

// 긴 글은 문장 단위로 나눠 번역 (모델은 문장 단위로 학습됨)
function splitSentences(s) {
  const parts = s.match(/[^。！？!?\n]+[。！？!?]*|[。！？!?]+/g) || [s];
  return parts.map((p) => p.trim()).filter(Boolean);
}

const handlers = {
  async init({ base }) {
    const lib = base + "lib/direct/";
    const mdl = base + "models-direct/ja-ko/";
    const t0 = performance.now();
    ort = await import(lib + "ort.wasm.min.mjs");
    ort.env.wasm.wasmPaths = { mjs: lib + "ort-wasm-simd-threaded.mjs", wasm: lib + "ort-wasm-simd-threaded.wasm" };
    ort.env.wasm.numThreads = 1; // SharedArrayBuffer 불필요
    ort.env.wasm.proxy = false;
    await import(lib + "kuromoji.js"); // 전역 kuromoji
    tok = await new Promise((res, rej) => self.kuromoji.builder({ dicPath: lib + "dict/" }).build((e, t) => (e ? rej(e) : res(t))));
    vocab = new Map((await text(mdl + "src_vocab.txt")).split("\n").map((w, i) => [w.replace(/\r$/, ""), i]));
    const { Tokenizer } = await import(lib + "tokenizers.min.mjs");
    trg = new Tokenizer(JSON.parse(await text(mdl + "trg_tokenizer.json")), JSON.parse(await text(mdl + "trg_tokenizer_config.json")));
    const opt = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
    enc = await ort.InferenceSession.create(await buf(mdl + "encoder.onnx"), opt);
    dec = await ort.InferenceSession.create(await buf(mdl + "decoder.onnx"), opt);
    return { loadMs: Math.round(performance.now() - t0) };
  },
  async translate({ texts }) {
    const res = [];
    for (const t of texts) {
      const outs = [];
      for (const s of splitSentences(t)) outs.push(trg.decode(await translateIds(encodeJa(s)), { skip_special_tokens: true }).trim());
      res.push(outs.join(" "));
    }
    return res;
  },
  async tokens({ text: s }) {
    return encodeJa(s);
  },
};

self.onmessage = async ({ data: { id, name, args } }) => {
  try {
    postMessage({ id, result: await handlers[name](...args) });
  } catch (e) {
    postMessage({ id, error: { message: String((e && e.message) || e) } });
  }
};
