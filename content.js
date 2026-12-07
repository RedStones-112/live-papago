(() => {
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "CODE", "PRE", "TEXTAREA", "INPUT", "SELECT", "SVG"]);
  const MAX_CHARS = 2500; // 한 번 요청당 글자 수
  let cfg = { auto: false, source: "en", target: "ko", vertical: false };
  let pageOn = false; // 버튼으로 켠 "이 페이지만" 번역
  let lastActive = false;
  let lastLang = "";
  let screenMode = false; // 화면 번역 중/오버레이 표시 중에는 텍스트 번역 정지 (이중 과금 방지)
  const active = () => (cfg.auto || pageOn) && !screenMode;

  const state = new WeakMap(); // textNode -> {orig, tr}
  const done = new Set(); // 번역된 노드 (복원용)
  const pending = new Map(); // element -> Set<textNode> (화면에 보일 때 번역)
  let queue = [];
  let timer = null;

  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        io.unobserve(e.target);
        const nodes = pending.get(e.target);
        pending.delete(e.target);
        if (nodes) enqueue([...nodes]);
      }
    },
    { rootMargin: "300px" }
  );

  // ---------- 텍스트 번역 ----------
  function wanted(node) {
    const p = node.parentElement;
    if (!p || SKIP.has(p.tagName.toUpperCase()) || p.isContentEditable) return false;
    const t = node.data;
    if (t.trim().length < 2 || !/\p{L}/u.test(t)) return false;
    if (cfg.target === "ko" && /[가-힣]/.test(t)) return false;
    const s = state.get(node);
    return !(s && s.tr === t);
  }

  function collect(root) {
    if (!active()) return;
    if (root.nodeType === 3) return track(root);
    if (root.nodeType !== 1) return;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode()); ) track(n);
  }

  function track(node) {
    if (!wanted(node)) return;
    const el = node.parentElement;
    if (!pending.has(el)) pending.set(el, new Set());
    pending.get(el).add(node);
    io.observe(el);
  }

  function enqueue(nodes) {
    queue.push(...nodes);
    clearTimeout(timer);
    timer = setTimeout(flush, 150);
  }

  async function flush() {
    const nodes = queue.filter((n) => n.isConnected && wanted(n));
    queue = [];
    while (nodes.length) {
      let size = 0;
      const chunk = [];
      while (nodes.length && (size < MAX_CHARS || !chunk.length)) {
        const n = nodes.shift();
        size += n.data.length;
        chunk.push(n);
      }
      const origs = chunk.map((n) => n.data);
      const res = await browser.runtime.sendMessage({
        type: "translate",
        texts: origs,
        source: cfg.source,
        target: cfg.target,
      });
      if (!res || !res.ok) {
        console.warn("[Live Translate]", res && res.error);
        browser.storage.local.set({ lastError: (res && res.error) || "알 수 없는 오류" });
        flash(btnText, "⚠ 오류");
        toast((res && res.error) || "알 수 없는 오류");
        return;
      }
      if (!active()) return; // 응답이 오는 사이 화면 번역/끄기가 눌렸으면 적용하지 않음
      chunk.forEach((n, i) => {
        if (!n.isConnected || n.data !== origs[i] || !res.r[i]) return;
        const lead = origs[i].match(/^\s*/)[0];
        const trail = origs[i].match(/\s*$/)[0];
        const tr = lead + res.r[i] + trail;
        state.set(n, { orig: origs[i], tr });
        n.data = tr;
        done.add(n);
      });
    }
  }

  // 동적 페이지(무한 스크롤 등)에서 사라진 노드를 계속 쥐고 있지 않도록 주기적으로 정리
  setInterval(() => {
    for (const n of done) if (!n.isConnected) done.delete(n);
    for (const el of pending.keys())
      if (!el.isConnected) {
        io.unobserve(el);
        pending.delete(el);
      }
  }, 30000);

  function restoreText() {
    for (const n of done) {
      const s = state.get(n);
      if (s && n.data === s.tr) n.data = s.orig;
    }
    done.clear();
    pending.clear();
    queue = [];
  }

  new MutationObserver((muts) => {
    if (!active()) return;
    for (const m of muts) {
      if (m.type === "characterData") track(m.target);
      else m.addedNodes.forEach(collect);
    }
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });

  function sync() {
    const a = active();
    const lang = cfg.source + ">" + cfg.target;
    if (lastActive && (!a || lang !== lastLang)) restoreText();
    if (a && (!lastActive || lang !== lastLang)) collect(document.body);
    lastActive = a;
    lastLang = lang;
    updateFab();
  }

  // ---------- 화면 번역: 화면 캡처 -> 번역문만 오버레이(클릭 통과) ----------
  let overlay = null; // 번역문 박스들을 담은 컨테이너
  let fab = null;
  let btnText = null;
  let btnScr = null;
  let busy = false;
  let btnLive = null;
  let btnLang = null; // 원문 언어 전환 (EN→JA→ZH)
  let btnVert = null; // ↔/↕ 글 방향(가로쓰기/세로쓰기) 전환: 화면 번역(OCR)에 적용
  let liveOn = false; // ⏱ 1초 간격 자동 화면 번역 (화면이 바뀔 때만 번역) (온디바이스 전용이라 횟수 제한 없음)
  let liveTimer = null;
  let liveHasResult = false; // 이번 자동 모드에서 한 번이라도 결과를 받았는지 (변화 없음 건너뛰기 조건)
  const LIVE_MS = 1000; // 한 회차가 끝난 뒤 이만큼 쉬고 다음 회차 (화면이 그대로면 번역은 건너뜀)

  const LANGS = [
    { code: "en", short: "EN", name: "영어" },
    { code: "ja", short: "JA", name: "일본어" },
    { code: "zh-CN", short: "ZH", name: "중국어(간체)" },
  ];

  // 오른쪽 가장자리에 붙는 작은 아이콘 버튼 (화면을 최대한 덜 가리도록)
  const BTN =
    "all:initial;display:block;background:#03c75a;color:#fff;font:600 12px sans-serif;" +
    "min-width:30px;height:30px;padding:0 6px;box-sizing:border-box;border-radius:15px 0 0 15px;" +
    "box-shadow:0 1px 4px #0005;cursor:pointer;margin-top:4px;text-align:center;opacity:.6;" +
    "white-space:nowrap;margin-left:auto;";

  function makeFab() {
    if (fab || window !== window.top) return;
    fab = document.createElement("div");
    fab.style.cssText = "position:fixed;right:0;bottom:90px;z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;";
    const warm = () => browser.runtime.sendMessage({ type: "prewarm", source: cfg.source, target: cfg.target, vertical: cfg.vertical }).catch(() => {});
    warm(); // 버튼이 뜨는 즉시 모델을 미리 올림 (첫 번역 대기 시간 제거)
    fab.addEventListener("pointerenter", () => {
      warm();
      fab.querySelectorAll("button").forEach((b) => (b.style.opacity = "1"));
    });
    fab.addEventListener("pointerleave", () => fab.querySelectorAll("button").forEach((b) => (b.style.opacity = ".6")));
    btnText = document.createElement("button");
    btnScr = document.createElement("button");
    btnText.style.cssText = BTN;
    btnScr.style.cssText = BTN;
    btnLive = document.createElement("button");
    btnLive.style.cssText = BTN;
    btnLive.addEventListener("click", toggleLive);
    btnLang = document.createElement("button");
    btnLang.style.cssText = BTN;
    btnLang.addEventListener("click", () => {
      const i = LANGS.findIndex((l) => l.code === cfg.source);
      browser.storage.local.set({ source: LANGS[(i + 1) % LANGS.length].code, lastError: "" });
    });
    btnVert = document.createElement("button");
    btnVert.style.cssText = BTN;
    btnVert.addEventListener("click", () => browser.storage.local.set({ vertical: !cfg.vertical }));
    btnText.addEventListener("click", () => {
      if (cfg.auto) return;
      if (screenMode) return flash(btnText, "먼저 번역 지우기를 눌러 주세요");
      pageOn = !pageOn;
      sync();
    });
    btnScr.addEventListener("click", onScreenBtn);
    fab.append(btnScr, btnLive, btnVert, btnLang); // 텍스트 번역 버튼(btnText)은 화면에 붙이지 않는다
    document.documentElement.appendChild(fab);
    updateFab();
  }

  function updateFab() {
    if (!fab) return;
    // 평소엔 아이콘만, 설명은 툴팁(title)으로
    btnText.textContent = screenMode ? "⏸" : cfg.auto ? "🔄" : pageOn ? "✖" : "🌐";
    btnText.title = screenMode
      ? "텍스트 번역 정지됨"
      : cfg.auto
      ? "자동 번역 중"
      : pageOn
      ? "번역 끄기"
      : "이 페이지 번역";
    btnScr.textContent = overlay ? "🧹" : "📷";
    btnScr.title = overlay ? "번역 지우기" : "화면 번역";
    const L = LANGS.find((l) => l.code === cfg.source) || LANGS[0];
    btnLang.textContent = L.short;
    btnLang.title = `원문 언어: ${L.name} (누르면 변경). 이미지 속 글자 인식(OCR)이 이 언어로 동작합니다`;
    btnVert.textContent = cfg.vertical ? "↕" : "↔";
    btnVert.title = cfg.vertical
      ? "글 방향: 세로쓰기 (누르면 가로쓰기) — 일본어/중국어만 적용"
      : "글 방향: 가로쓰기 (누르면 세로쓰기)";
    btnLive.textContent = liveOn ? "⏹" : "⏱";
    btnLive.title = liveOn ? "자동 화면 번역 끄기" : "1초 간격 자동 화면 번역 (화면이 바뀔 때만 번역) (폰 안에서 번역할 때만 권장)";
  }

  // 오류 내용을 화면에 바로 보여줌 (설정 화면까지 안 가도 원인을 알 수 있게)
  function toast(msg, ok) {
    if (window !== window.top) return;
    const d = document.createElement("div");
    d.textContent = "Live Translate: " + msg;
    d.style.cssText =
      "all:initial;display:block;position:fixed;left:8px;right:8px;bottom:8px;z-index:2147483647;" +
      "background:" + (ok ? "#063" : "#300") + ";color:#fff;font:12px/1.4 sans-serif;padding:8px;border-radius:6px;" +
      "white-space:normal;word-break:break-all;max-height:40vh;overflow:auto;";
    document.documentElement.appendChild(d);
    setTimeout(() => d.remove(), 10000);
  }

  function flash(btn, msg) {
    if (!btn) return;
    btn.textContent = msg;
    setTimeout(updateFab, 2500);
  }

  function clearOverlay() {
    liveOn = false;
    clearTimeout(liveTimer);
    if (overlay) overlay.remove();
    overlay = null;
    screenMode = false;
    sync(); // 자동 번역이 켜져 있으면 여기서 다시 재개됨
  }
  window.addEventListener("resize", () => {
    if (!liveOn) clearOverlay(); // 자동 모드는 다음 주기에 다시 그리므로 유지
  });

  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 80)));

  // 백그라운드가 응답하지 않아도 버튼이 영원히 잠기지 않도록 시간 제한을 둔다
  const ask = (msg, ms = 90000) =>
    Promise.race([
      browser.runtime.sendMessage(msg),
      new Promise((_, rej) => setTimeout(() => rej(new Error("응답이 없어 중단했습니다 (확장을 다시 로드해 보세요)")), ms)),
    ]);

  const screenMsg = (dataUrl, extra) => ({
    type: "screen",
    dataUrl,
    cssW: innerWidth,
    cssH: innerHeight,
    source: cfg.source,
    target: cfg.target,
    vertical: cfg.vertical,
    ...extra,
  });

  async function onScreenBtn() {
    if (overlay || liveOn) return clearOverlay(); // 자동 모드 중이면 📷는 끄기 버튼
    if (busy) return;
    busy = true;
    btnScr.textContent = "⏳"; // 누르자마자 반응을 보여준다 (이전 자동 회차가 끝나길 기다리는 동안에도)
    try {
      // 0) 텍스트 번역을 끄고 원문으로 복원한 뒤 캡처 (번역된 글자를 또 번역하면 이중 과금)
      screenMode = true;
      pageOn = false;
      sync();
      // 1) 버튼을 잠깐 숨기고 화면 캡처
      fab.style.visibility = "hidden";
      await nextFrame();
      let shot;
      try {
        shot = await ask({ type: "shot" });
      } finally {
        fab.style.visibility = "";
      }
      if (!shot || !shot.ok) throw shot;
      // 2) 한 장만 번역 요청 (호출 1회)
      btnScr.textContent = "⏳";
      btnScr.title = "글자 인식 + 번역 중… (처음엔 OCR 준비로 조금 걸림)";
      const res = await ask(screenMsg(shot.dataUrl));
      if (!res || !res.ok) throw res;
      if (!res.boxes.length) {
        screenMode = false;
        sync();
        return flash(btnScr, "번역할 글자를 못 찾음");
      }
      drawOverlay(res.boxes);
      if (res.timing) toast(Object.entries(res.timing).map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}초`).join(" · "), true);
    } catch (e) {
      fail(e);
    } finally {
      busy = false;
    }
  }

  // ---------- ⏱ 자동 화면 번역: 이전 번역이 끝난 뒤 3초 후 다시 캡처 -> 번역 ----------
  let liveTicks = 0; // 자동 모드 회차 수 (첫 회차는 멈춤 확인 없이 바로 번역)
  let liveGen = 0; // 끄고 다시 켰을 때 이전 회차의 늦은 결과가 섞이지 않게 하는 세대 번호

  async function toggleLive() {
    if (liveOn) return clearOverlay();
    if (busy) return;
    liveOn = true;
    liveGen++;
    liveHasResult = false;
    liveTicks = 0;
    screenMode = true; // 텍스트 번역 정지 (번역된 글자를 또 번역하지 않도록)
    pageOn = false;
    sync();
    liveTick(liveGen);
  }

  async function liveTick(gen) {
    if (!liveOn || gen !== liveGen) return;
    if (document.hidden) return (liveTimer = setTimeout(() => liveTick(gen), LIVE_MS)); // 안 보이는 탭에선 쉼
    // 자동 모드의 진행 중 회차는 busy를 쓰지 않는다 (끄는 순간 버튼이 바로 다시 동작하도록)
    let failed = null;
    try {
      // 지금 그려진 번역 글의 화면 위치 (숨기기가 캡처에 늦게 반영돼 번역 글이 찍혀도 "화면이 바뀜"으로 보지 않도록 비교에서 뺀다)
      const mask = (overlay ? [...overlay.children] : []).concat([fab]).map((d) => { const r = d.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
      // 이전 번역 박스를 숨기고 캡처 (번역된 글자를 다시 인식하지 않도록)
      if (overlay) overlay.style.visibility = "hidden";
      fab.style.visibility = "hidden";
      await nextFrame();
      let shot;
      try {
        shot = await ask({ type: "shot", live: true });
      } finally {
        fab.style.visibility = "";
        if (overlay) overlay.style.visibility = "";
      }
      if (!liveOn || gen !== liveGen) return;
      if (!shot || !shot.ok) throw shot;
      const res = await ask(screenMsg(shot.dataUrl, { live: true, skipIfSame: liveHasResult, stableCheck: liveTicks++ > 0, mask }));
      if (!liveOn || gen !== liveGen) return;
      if (!res || !res.ok) throw res;
      liveHasResult = true;
      if (res.settling) {
        // 화면이 아직 움직이는 중: 낡은 번역은 숨겨 두고(지우지 않음) 멈추면 번역. 같은 화면으로 돌아오면 다시 보여준다
        if (overlay) overlay.style.display = "none";
      } else if (res.unchanged) {
        // 화면이 그대로면 기존 번역을 유지 (흔들림 때 숨겼던 것도 다시 보이기)
        if (overlay) overlay.style.display = "";
      } else if (res.boxes.length) drawOverlay(res.boxes);
      else if (overlay) {
        overlay.remove();
        overlay = null;
      }
      updateFab();
    } catch (e) {
      failed = e || new Error("알 수 없는 오류");
    }
    if (failed) {
      clearOverlay();
      return fail(failed);
    }
    if (liveOn && gen === liveGen) liveTimer = setTimeout(() => liveTick(gen), LIVE_MS);
  }

  function fail(res) {
    busy = false;
    screenMode = false;
    sync();
    fab.style.visibility = "";
    const err = (res && (res.error || res.message)) || "알 수 없는 오류";
    console.warn("[Live Translate]", err);
    browser.storage.local.set({ lastError: err });
    flash(btnScr, "⚠ 실패");
    toast(err);
  }

  function drawOverlay(boxes) {
    if (overlay) overlay.remove();
    overlay = document.createElement("div");
    overlay.style.cssText =
      "position:absolute;left:0;top:0;width:0;height:0;z-index:2147483646;pointer-events:none;";
    const sx = window.scrollX;
    const sy = window.scrollY;
    const vw = document.documentElement.clientWidth || innerWidth;
    const MINFS = 12;
    for (const b of boxes) {
      // 글자 크기: 원문 글자 크기를 기준으로 하되 읽을 수 있는 최소 크기는 지킨다
      let fs = Math.max(MINFS, Math.min(40, b.lh * 0.85));
      const area = (f) => b.text.length * f * f * 1.35; // 한국어 글자 폭≈f, 줄 높이 1.2f + 여유
      // 1) 박스 안에 들어가게 글자를 줄여 본다 (최소 크기까지)
      while (area(fs) > b.w * b.h && fs > MINFS) fs -= 1;
      // 2) 그래도 모자라면 박스를 넓힌다 (좁고 긴 세로 말풍선 등): 중심은 유지하고 화면 안으로 보정
      let w = b.w;
      if (area(fs) > b.w * b.h) w = Math.min(vw * 0.92, Math.max(b.w, Math.sqrt(area(fs) * 1.6)));
      w = Math.max(w, fs * 2);
      const left = Math.max(2, Math.min(vw - w - 2, b.x + b.w / 2 - w / 2));
      // 글자색은 배경 밝기에 맞추고, 반대색 윤곽선으로 원문 위에서도 읽히게 한다 (배경은 투명)
      const dark = b.fg === "#111";
      const halo = dark ? "#fff" : "#000";
      const sh = [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, -2], [0, 2], [-2, 0], [2, 0]]
        .map(([x, y]) => `${x}px ${y}px 0 ${halo}`)
        .join(",");
      const d = document.createElement("div");
      d.textContent = b.text;
      d.style.cssText =
        // all:initial 로 페이지 CSS(nowrap 등) 상속을 끊고, 상자 안에서 줄바꿈되게 함. 높이는 자동(잘리지 않음)
        `all:initial;display:block;position:absolute;left:${left + sx}px;top:${b.y + sy}px;width:${w}px;` +
        `background:transparent;color:${b.fg};font:700 ${fs}px/1.2 sans-serif;text-shadow:${sh};` +
        "box-sizing:border-box;pointer-events:none;white-space:normal;overflow-wrap:anywhere;word-break:keep-all;text-align:center;";
      overlay.appendChild(d);
    }
    document.documentElement.appendChild(overlay);
    // 번역 글이 서로 겹치면 겹치지 않을 때까지 아래로 내린다 (위에서 아래, 왼쪽에서 오른쪽 순서로 자리를 잡음)
    const ds = [...overlay.children].sort((p, q) => parseFloat(p.style.top) - parseFloat(q.style.top) || parseFloat(p.style.left) - parseFloat(q.style.left));
    const placed = [];
    for (const d of ds) {
      const r = { x: parseFloat(d.style.left), y: parseFloat(d.style.top), w: d.offsetWidth, h: d.offsetHeight };
      for (let n = 0; n < 30; n++) {
        const hit = placed.find((p) => r.x < p.x + p.w && p.x < r.x + r.w && r.y < p.y + p.h && p.y < r.y + r.h);
        if (!hit) break;
        r.y = hit.y + hit.h + 4;
      }
      d.style.top = r.y + "px";
      placed.push(r);
    }
    updateFab();
  }

  // ---------- 설정 ----------
  const load = () =>
    browser.storage.local.get(["auto", "source", "target", "vertical"]).then((s) => {
      cfg = { auto: !!s.auto, source: s.source || "en", target: s.target || "ko", vertical: !!s.vertical };
      sync();
    });
  makeFab();
  load();
  browser.storage.onChanged.addListener(load);
})();
