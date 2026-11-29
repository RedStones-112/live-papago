const F = ["auto", "source", "target", "engine", "msKey", "msRegion", "deeplKey", "localUrl", "localToken"];
const isCheck = (f) => f === "auto";
const $ = (id) => document.getElementById(id);
const n = (x) => (x || 0).toLocaleString("ko-KR");
const pct = (a, b) => Math.round(((a || 0) / b) * 100);

async function renderUsage(s) {
  const u = s.usage || {};
  let html =
    `<b>Microsoft 이번 달(${u.month || "-"})</b><br>${n(u.msChars)} / 2,000,000자 (${pct(u.msChars, 2e6)}%)<br>` +
    `<small>이 확장이 보낸 글자 기준 추정. 매달 1일 초기화, 한도를 넘으면 청구 없이 멈춤.</small><br>`;
  if (s.deeplKey) {
    const r = await browser.runtime.sendMessage({ type: "usage" });
    html += r && r.ok
      ? `<b>DeepL 평생 한도</b><br>${n(r.used)} / ${n(r.limit)}자 (${pct(r.used, r.limit)}%) — 초기화 안 됨`
      : `<small>DeepL 사용량 조회 실패: ${(r && r.error) || "알 수 없음"}</small>`;
  }
  $("usage").innerHTML = html;
}

function render(s) {
  for (const f of F) {
    if (document.activeElement === $(f)) continue;
    if (isCheck(f)) $(f).checked = !!s[f];
    else if (s[f]) $(f).value = s[f];
  }
  $("err").textContent = s.lastError || "";
  renderUsage(s);
}

const load = () => browser.storage.local.get([...F, "lastError", "usage"]).then(render);
load();
browser.storage.onChanged.addListener(load);

for (const f of F) {
  $(f).addEventListener("change", () =>
    browser.storage.local.set({ [f]: isCheck(f) ? $(f).checked : $(f).value.trim(), lastError: "" })
  );
}
