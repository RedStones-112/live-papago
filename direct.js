// 직접 번역 엔진(영어를 거치지 않음): 일본어 -> 한국어 (sappho192/aihub-ja-ko-translator, int8 ONNX).
// 실제 일은 모듈 워커(direct-worker.mjs)가 한다. 첫 사용 때만 모델을 올리고, 한동안 안 쓰면 워커를 끝내 메모리를 돌려준다.
// 클래식 스크립트로 background.js 보다 먼저 로드된다 (direct 객체를 전역으로 노출).
const direct = (() => {
  const PAIRS = new Set(["ja>ko", "zh-CN>ko"]); // 확장 설정의 언어 코드 기준
  const WORKER_PAIR = { "ja>ko": "ja>ko", "zh-CN>ko": "zh>ko" };
  const IDLE_MS = 180000; // 3분 안 쓰면 워커 종료 (메모리 회수)
  const INIT_TIMEOUT = 300000;
  const RUN_TIMEOUT = 120000;

  let worker = null;
  let ready = null;
  let serial = 0;
  let idle = null;
  const pending = new Map();
  const loaded = new Set(); // 모델이 올라간 쌍

  function reset(err) {
    clearTimeout(idle);
    if (worker) worker.terminate();
    worker = null;
    ready = null;
    loaded.clear();
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  }

  function call(ms, name, ...args) {
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => reset(new Error("직접 번역 엔진이 응답하지 않아 다시 시작합니다")), ms);
      pending.set(id, { resolve, reject, timer });
      worker.postMessage({ id, name, args });
    });
  }

  function start() {
    if (ready) return ready;
    ready = (async () => {
      worker = new Worker(browser.runtime.getURL("direct-worker.mjs"), { type: "module" });
      worker.addEventListener("message", ({ data: { id, result, error } }) => {
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        clearTimeout(p.timer);
        if (error !== undefined) p.reject(new Error(error.message || "worker error"));
        else p.resolve(result);
      });
      worker.addEventListener("error", (e) => {
        console.error("[Live Translate] 직접 번역 워커 오류", e.message);
        reset(new Error("직접 번역 워커 오류: " + e.message));
      });
    })().catch((e) => {
      reset(e);
      throw e;
    });
    return ready;
  }

  let chain = Promise.resolve();

  async function run(texts, pair) {
    await start();
    clearTimeout(idle);
    try {
      if (!loaded.has(pair)) {
        await call(INIT_TIMEOUT, "init", { base: browser.runtime.getURL(""), pair }); // 첫 사용: 모델 올리기
        loaded.add(pair);
      }
      return await call(RUN_TIMEOUT, "translate", { pair, texts });
    } finally {
      clearTimeout(idle);
      idle = setTimeout(() => reset(new Error("idle")), IDLE_MS);
    }
  }

  return {
    supports: (source, target) => PAIRS.has(`${source}>${target}`),
    translate(texts, source, target) {
      const pair = WORKER_PAIR[`${source}>${target}`];
      const p = chain.then(() => run(texts, pair));
      chain = p.catch(() => {});
      return p;
    },
  };
})();
