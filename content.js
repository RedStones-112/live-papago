(() => {
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "CODE", "PRE", "TEXTAREA", "INPUT", "SELECT", "SVG"]);
  const MAX_CHARS = 2500; // 한 번 요청당 글자 수
  let cfg = { auto: false, source: "en", target: "ko" };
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
        console.warn("[Live Papago]", res && res.error);
        browser.storage.local.set({ lastError: (res && res.error) || "알 수 없는 오류" });
        flash(btnText, "⚠ 오류 (설정 확인)");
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

  const BTN =
    "all:initial;display:block;background:#03c75a;color:#fff;font:600 14px sans-serif;" +
    "padding:10px 14px;border-radius:22px;box-shadow:0 2px 8px #0006;cursor:pointer;" +
    "margin-top:8px;text-align:center;";

  function makeFab() {
    if (fab || window !== window.top) return;
    fab = document.createElement("div");
    fab.style.cssText = "position:fixed;right:12px;bottom:90px;z-index:2147483647;";
    btnText = document.createElement("button");
    btnScr = document.createElement("button");
    btnText.style.cssText = BTN;
    btnScr.style.cssText = BTN;
    btnText.addEventListener("click", () => {
      if (cfg.auto) return;
      if (screenMode) return flash(btnText, "먼저 번역 지우기를 눌러 주세요");
      pageOn = !pageOn;
      sync();
    });
    btnScr.addEventListener("click", onScreenBtn);
    fab.append(btnText, btnScr);
    document.documentElement.appendChild(fab);
    updateFab();
  }

  function updateFab() {
    if (!fab) return;
    btnText.textContent = screenMode
      ? "🌐 텍스트 번역 정지됨"
      : cfg.auto
      ? "🌐 자동 번역 중"
      : pageOn
      ? "🌐 번역 끄기"
      : "🌐 이 페이지 번역";
    btnScr.textContent = overlay ? "✖ 번역 지우기" : "📷 화면 번역";
  }

  function flash(btn, msg) {
    if (!btn) return;
    btn.textContent = msg;
    setTimeout(updateFab, 2500);
  }

  function clearOverlay() {
    if (overlay) overlay.remove();
    overlay = null;
    screenMode = false;
    sync(); // 자동 번역이 켜져 있으면 여기서 다시 재개됨
  }
  window.addEventListener("resize", clearOverlay);

  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 80)));

  async function onScreenBtn() {
    if (overlay) return clearOverlay();
    if (busy) return;
    busy = true;
    // 0) 텍스트 번역을 끄고 원문으로 복원한 뒤 캡처 (번역된 글자를 또 번역하면 이중 과금)
    screenMode = true;
    pageOn = false;
    sync();
    // 1) 버튼을 잠깐 숨기고 화면 캡처
    fab.style.visibility = "hidden";
    await nextFrame();
    const shot = await browser.runtime.sendMessage({ type: "shot" });
    fab.style.visibility = "";
    if (!shot || !shot.ok) return fail(shot);
    // 2) 한 장만 번역 요청 (호출 1회)
    btnScr.textContent = "번역 중…";
    const res = await browser.runtime.sendMessage({
      type: "screen",
      dataUrl: shot.dataUrl,
      cssW: innerWidth,
      cssH: innerHeight,
      target: cfg.target,
    });
    busy = false;
    if (!res || !res.ok) return fail(res);
    if (!res.boxes.length) {
      screenMode = false;
      sync();
      return flash(btnScr, "번역할 글자를 못 찾음");
    }
    drawOverlay(res.boxes, res.img);
  }

  function fail(res) {
    busy = false;
    screenMode = false;
    sync();
    fab.style.visibility = "";
    const err = (res && res.error) || "알 수 없는 오류";
    console.warn("[Live Papago]", err);
    browser.storage.local.set({ lastError: err });
    flash(btnScr, "⚠ 실패 (설정에서 오류 확인)");
  }

  function drawOverlay(boxes, img) {
    overlay = document.createElement("div");
    overlay.style.cssText =
      "position:absolute;left:0;top:0;width:0;height:0;z-index:2147483646;pointer-events:none;";
    const sx = window.scrollX;
    const sy = window.scrollY;
    // Papago가 돌려준 번역 이미지(원문 글자 제거 + 번역문 삽입)를 글자 영역만 잘라서 덮는다 -> 배경 박스 없음
    const useImg = !!img && !cfg.boxMode;
    if (useImg) overlay.style.setProperty("--ph", `url(data:image/png;base64,${img})`);
    for (const b of boxes) {
      if (useImg) {
        const P = 4;
        const d = document.createElement("div");
        d.style.cssText =
          `position:absolute;left:${b.x + sx - P}px;top:${b.y + sy - P}px;` +
          `width:${b.w + 2 * P}px;height:${b.h + 2 * P}px;background-image:var(--ph);` +
          `background-repeat:no-repeat;background-size:${innerWidth}px ${innerHeight}px;` +
          `background-position:${-(b.x - P)}px ${-(b.y - P)}px;pointer-events:none;`;
        overlay.appendChild(d);
        continue;
      }
      let fs = Math.max(9, Math.min(40, b.lh * 0.8));
      const need = () => Math.ceil((b.text.length * fs) / Math.max(b.w, 1)) * fs * 1.2;
      while (need() > b.h * 1.05 && fs > 9) fs -= 1;
      const d = document.createElement("div");
      d.textContent = b.text;
      d.style.cssText =
        `position:absolute;left:${b.x + sx}px;top:${b.y + sy}px;width:${b.w}px;height:${b.h}px;` +
        `background:${b.bg};color:${b.fg};font:600 ${fs}px/1.2 sans-serif;overflow:hidden;` +
        "box-sizing:border-box;pointer-events:none;word-break:break-all;";
      overlay.appendChild(d);
    }
    document.documentElement.appendChild(overlay);
    updateFab();
  }

  // ---------- 설정 ----------
  const load = () =>
    browser.storage.local.get(["auto", "source", "target", "boxMode"]).then((s) => {
      cfg = { auto: !!s.auto, source: s.source || "en", target: s.target || "ko", boxMode: !!s.boxMode };
      sync();
    });
  makeFab();
  load();
  browser.storage.onChanged.addListener(load);
})();
