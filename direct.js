// 직접 번역 엔진(영어를 거치지 않음): 일본어/중국어 -> 한국어.
// 실제 일은 모듈 워커(direct-worker.mjs)가 한다. 워커는 3개까지: 1번은 글자 검출 + 번역, 2·3번은 번역만 (문장을 나눠 동시에 번역).
// 첫 사용 때만 모델을 올리고, 한동안 안 쓰면 워커를 끝내 메모리를 돌려준다.
// 클래식 스크립트로 background.js 보다 먼저 로드된다 (direct 객체를 전역으로 노출).
const direct = (() => {
  const PAIRS = new Set(["ja>ko", "zh-CN>ko"]); // 확장 설정의 언어 코드 기준
  const WORKER_PAIR = { "ja>ko": "ja>ko", "zh-CN>ko": "zh>ko" };
  const IDLE_MS = [900000, 60000, 60000]; // 1번 15분, 2·3번 1분 안 쓰면 종료 (메모리 회수)
  const INIT_TIMEOUT = 300000;
  const RUN_TIMEOUT = 120000;
  const cfg = { secondMinLoad: 40 }; // 1번 워커에 이만큼(글자 수) 이상 밀려 있을 때만 2번 워커를 띄운다

  function makeSlot(idx) {
    const s = { idx, worker: null, ready: null, serial: 0, idle: null, pending: new Map(), loaded: new Set(), inits: new Map(), chain: Promise.resolve(), load: 0 };

    s.reset = (err) => {
      clearTimeout(s.idle);
      if (s.worker) s.worker.terminate();
      s.worker = null;
      s.ready = null;
      s.loaded.clear();
      s.inits.clear();
      s.load = 0;
      for (const p of s.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      s.pending.clear();
    };

    s.callT = (ms, transfer, name, ...args) =>
      new Promise((resolve, reject) => {
        const id = ++s.serial;
        const timer = setTimeout(() => s.reset(new Error("직접 번역 엔진이 응답하지 않아 다시 시작합니다")), ms);
        s.pending.set(id, { resolve, reject, timer });
        s.worker.postMessage({ id, name, args }, transfer);
      });
    s.call = (ms, name, ...args) => s.callT(ms, [], name, ...args);

    s.start = () => {
      if (s.ready) return s.ready;
      s.ready = (async () => {
        s.worker = new Worker(browser.runtime.getURL("direct-worker.mjs"), { type: "module" });
        s.worker.addEventListener("message", ({ data: { id, result, error } }) => {
          const p = s.pending.get(id);
          if (!p) return;
          s.pending.delete(id);
          clearTimeout(p.timer);
          if (error !== undefined) p.reject(new Error(error.message || "worker error"));
          else p.resolve(result);
        });
        s.worker.addEventListener("error", (e) => {
          console.error("[Live Translate] 직접 번역 워커 오류", e.message);
          s.reset(new Error("직접 번역 워커 오류: " + e.message));
        });
      })().catch((e) => {
        s.reset(e);
        throw e;
      });
      return s.ready;
    };

    // 작업 하나: 필요한 모델을 올린 뒤 실행. 끝나면 유휴 타이머를 다시 건다.
    s.job = async (pair, fn) => {
      await s.start();
      clearTimeout(s.idle);
      try {
        if (!s.loaded.has(pair)) {
          let p = s.inits.get(pair); // 미리 올리는 중이면 그걸 기다린다 (중복 로딩 방지)
          if (!p) {
            p = s.call(INIT_TIMEOUT, "init", { base: browser.runtime.getURL(""), pair }).then(() => void s.loaded.add(pair)).finally(() => s.inits.delete(pair));
            s.inits.set(pair, p);
          }
          await p; // 첫 사용: 모델 올리기
        }
        return await fn();
      } finally {
        clearTimeout(s.idle);
        s.idle = setTimeout(() => s.reset(new Error("idle")), IDLE_MS[idx]);
      }
    };

    // 이 워커의 작업 줄에 순서대로 넣는다
    s.enqueue = (fn) => {
      const p = s.chain.then(fn);
      s.chain = p.catch(() => {});
      return p;
    };
    return s;
  }

  const slots = [makeSlot(0), makeSlot(1), makeSlot(2)];
  let epoch = 0; // 올리면 아직 시작 안 한 번역 문장은 버려진다 (지나간 화면의 낡은 번역 취소)

  // 문장 하나를 번역할 워커 고르기: 모델이 올라간 워커 중 일이 가장 덜 밀린 쪽. 전부 많이 밀려 있으면 아직 안 올라간 워커 하나를 뒤에서 올려 둔다.
  function pick(pair, chars) {
    const ready = slots.filter((x) => x.loaded.has(pair));
    const best = ready.length ? ready.reduce((m, x) => (x.load < m.load ? x : m)) : slots[0];
    if (ready.length && best.load >= cfg.secondMinLoad) { // 1번이 다 올라간 뒤에만 (동시에 올리면 서로 느려짐)
      const next = slots.find((x) => !x.loaded.has(pair) && !x.inits.has(pair));
      if (next) next.job(pair, async () => {}).catch(() => {}); // 모델만 미리 올린다 (기다리지 않음)
    }
    return best;
  }

  // 글을 문장으로 나눈다 (워커와 같은 규칙)
  function sentences(s) {
    const parts = s.match(/[^。！？!?\n]+[。！？!?]*|[。！？!?]+/g) || [s];
    return parts.map((p) => p.trim()).filter(Boolean);
  }

  async function runUnit(pair, sentence) {
    const slot = pick(pair, sentence.length);
    const my = epoch;
    slot.load += sentence.length;
    try {
      const r = await slot.enqueue(() => {
        if (my !== epoch) throw new Error("cancelled"); // 줄에서 기다리는 동안 취소됨
        return slot.job(pair, () => slot.call(RUN_TIMEOUT, "translate", { pair, texts: [sentence] }));
      });
      return r[0];
    } finally {
      slot.load -= sentence.length;
    }
  }

  return {
    cancelPending: () => void epoch++,
    _slots: slots, // 진단용
    _cfg: cfg,
    // 글자 영역 검출: RGBA 픽셀(w x h, 32의 배수)을 1번 워커로 넘겨 상자 목록을 받는다
    detect(rgba, w, h) {
      const s = slots[0];
      return s.enqueue(() => s.job("det", () => s.callT(RUN_TIMEOUT, [rgba], "detect", { data: rgba, w, h })));
    },
    supports: (source, target) => PAIRS.has(`${source}>${target}`),
    // 글마다 문장으로 나눠 가능한 워커에 흩어 번역하고 다시 합친다
    async translate(texts, source, target) {
      const pair = WORKER_PAIR[`${source}>${target}`];
      const units = texts.map(sentences);
      const flat = [];
      units.forEach((u, i) => u.forEach((s) => flat.push([i, s])));
      // 긴 문장부터 던져야 두 워커의 끝나는 시간이 비슷해진다
      const order = flat.map((_, k) => k).sort((p, q) => flat[q][1].length - flat[p][1].length);
      const out = new Array(flat.length);
      // 워커 선택은 호출 시점의 밀린 양을 보므로, 하나씩 순서대로 "배정"만 먼저 하고 결과는 동시에 기다린다
      await Promise.all(order.map((k) => runUnit(pair, flat[k][1]).then((r) => (out[k] = r))));
      const res = units.map(() => []);
      flat.forEach(([i], k) => res[i].push(out[k]));
      return res.map((r) => r.join(" "));
    },
  };
})();
