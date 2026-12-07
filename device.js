// 온디바이스 번역 엔진: Bergamot(Firefox 번역과 같은 엔진, WASM) + Mozilla 공개 모델. 외부 API/네트워크 없이 폰 안에서 번역.
// 모델은 영어를 중심으로 짝지어져 있어서 한국어<->일본어/중국어는 영어를 거쳐(pivot) 번역한다.
// 클래식 스크립트로 background.js보다 먼저 로드된다 (device 객체를 전역으로 노출).
const device = (() => {
  // 확장 설정의 언어 코드 -> Bergamot 모델 언어 코드
  const CODE = { en: "en", ko: "ko", ja: "ja", "zh-CN": "zh-Hans", "zh-TW": "zh-Hant" };
  const MAX_LOADED = 2; // 동시에 메모리에 올려 둘 모델 수 (pivot 번역에 2개 필요)

  let worker = null;
  let ready = null; // 워커 초기화 promise
  let index = null; // models/index.json
  let serial = 0;
  const pending = new Map();
  const loaded = []; // 최근에 쓴 순서로 "from>to" 목록

  // 워커가 죽었거나(wasm Aborted) 응답이 없으면 통째로 버리고 다음 호출에서 새로 시작 (메모리 회수 + 영구 대기 방지)
  function reset(err) {
    if (worker) worker.terminate();
    worker = null;
    ready = null;
    loaded.length = 0;
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  }

  function callT(transfer, name, ...args) {
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => reset(new Error("번역 엔진이 응답하지 않아 다시 시작합니다")), 120000);
      pending.set(id, { resolve, reject, timer });
      worker.postMessage({ id, name, args }, transfer);
    });
  }
  const call = (name, ...args) => callT([], name, ...args);

  function start() {
    if (ready) return ready;
    ready = (async () => {
      worker = new Worker(browser.runtime.getURL("lib/bergamot/translator-worker.js"));
      worker.addEventListener("message", ({ data: { id, result, error } }) => {
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        clearTimeout(p.timer);
        if (error !== undefined) {
          p.reject(new Error(error.message || "worker error"));
          if (/Aborted/.test(error.message || "")) reset(new Error("번역 엔진이 중단되어 다시 시작합니다"));
        } else p.resolve(result);
      });
      worker.addEventListener("error", (e) => {
        console.error("[Live Translate] 번역 워커 오류", e.message);
        reset(new Error("번역 워커 오류: " + e.message));
      });
      await call("initialize", { cacheSize: 4096, useNativeIntGemm: false });
      const res = await fetch(browser.runtime.getURL("models/index.json"));
      if (!res.ok) throw new Error("번역 모델이 확장에 들어 있지 않습니다 (scripts/fetch_models.py 실행 후 다시 빌드)");
      index = await res.json();
    })().catch((e) => {
      ready = null; // 다음 호출에서 다시 시도
      throw e;
    });
    return ready;
  }

  async function fetchBuf(path) {
    const res = await fetch(browser.runtime.getURL(path));
    if (!res.ok) throw new Error(`모델 파일을 읽지 못했습니다: ${path}`);
    return res.arrayBuffer();
  }

  async function ensureModel(from, to) {
    const key = `${from}>${to}`;
    const hit = loaded.indexOf(key);
    if (hit >= 0) {
      loaded.splice(hit, 1);
      loaded.push(key);
      return;
    }
    const entry = index[key];
    if (!entry) throw new Error(`이 언어쌍(${from}→${to})의 모델이 확장에 없습니다`);
    const f = entry.files;
    const [model, shortlist, ...vocabs] = await Promise.all([
      fetchBuf(f.model),
      fetchBuf(f.lex),
      ...(f.vocab ? [fetchBuf(f.vocab)] : [fetchBuf(f.srcvocab), fetchBuf(f.trgvocab)]),
    ]);
    // 버퍼를 복사하지 않고 워커로 넘김 (전송 후 이쪽 메모리는 즉시 비워짐)
    await callT([model, shortlist, ...vocabs], "loadTranslationModel", { from, to }, {
      model,
      shortlist,
      vocabs,
      // beam-size 4: 일본어/중국어(영어 경유) 번역에서 의미 오류가 눈에 띄게 줄어듦 (약 35% 느려짐)
      config: { "gemm-precision": entry.precision || "int8shiftAlphaAll", "beam-size": "4" },
    });
    loaded.push(key);
  }

  // 번역에 쓰지 않는 모델을 내려서 메모리 확보 (폰에서 모델 1개가 ~150MB)
  async function trim(keep) {
    const need = keep.filter((k) => !loaded.includes(k)).length;
    while (loaded.length + need > MAX_LOADED) {
      const old = loaded.find((k) => !keep.includes(k));
      if (!old) break;
      loaded.splice(loaded.indexOf(old), 1);
      const [from, to] = old.split(">");
      await call("freeTranslationModel", { from, to });
    }
  }

  // 같은 요청이 겹쳐도 워커 호출이 섞이지 않도록 순서대로 처리
  let chain = Promise.resolve();

  async function run(texts, source, target) {
    const from = CODE[source];
    const to = CODE[target];
    if (!from || !to) throw new Error(`온디바이스 번역이 지원하지 않는 언어입니다 (${source}→${target})`);
    if (from === to) return texts.slice();
    await start();
    const route = from === "en" || to === "en" ? [[from, to]] : [[from, "en"], ["en", to]];
    for (const [a, b] of route) if (!index[`${a}>${b}`]) throw new Error(`이 언어쌍(${a}→${b})의 모델이 확장에 없습니다`);
    const keep = route.map(([a, b]) => `${a}>${b}`);
    await trim(keep);
    for (const [a, b] of route) await ensureModel(a, b);
    const res = await call("translate", {
      models: route.map(([a, b]) => ({ from: a, to: b })),
      texts: texts.map((text) => ({ text, html: false, qualityScores: false })),
    });
    return res.map((r) => r.target.text);
  }

  return {
    translate(texts, source, target) {
      const p = chain.then(() => run(texts, source, target));
      chain = p.catch(() => {});
      return p;
    },
  };
})();
