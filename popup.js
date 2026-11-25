const F = ["auto", "boxMode", "source", "target", "keyId", "keySecret"];
const isCheck = (f) => f === "auto" || f === "boxMode";
const $ = (id) => document.getElementById(id);
const won = (n) => n.toLocaleString("ko-KR") + "원";

function renderUsage(u) {
  if (!u) {
    $("usage").textContent = "이번 달 사용량: 아직 없음";
    return;
  }
  // 이미지 단가(Image Translation Image): 호출 120원 + 글자 1,000,000자 단위 올림 20,000원 (VAT 별도)
  const imgCost = u.imgCalls * 120 + Math.ceil(u.imgChars / 1e6) * 20000;
  $("usage").innerHTML =
    `<b>이번 달(${u.month}) 사용량</b><br>` +
    `🖼 이미지: ${u.imgCalls}장 / ${u.imgChars.toLocaleString()}자 → 예상 <b>${won(imgCost)}</b><br>` +
    `🌐 텍스트: ${u.textCalls}회 / ${u.textChars.toLocaleString()}자 (단가 미확인)<br>` +
    `<small>이 확장이 보낸 호출만 집계한 추정치, VAT 별도. 정확한 금액은 NCP 콘솔 → Papago Translation → Usage</small>`;
}

function render(s) {
  for (const f of F) {
    if (document.activeElement === $(f)) continue;
    if (isCheck(f)) $(f).checked = !!s[f];
    else if (s[f]) $(f).value = s[f];
  }
  $("err").textContent = s.lastError || "";
  renderUsage(s.usage);
}

const load = () => browser.storage.local.get([...F, "lastError", "usage"]).then(render);
load();
browser.storage.onChanged.addListener(load);

for (const f of F) {
  $(f).addEventListener("change", () =>
    browser.storage.local.set({ [f]: isCheck(f) ? $(f).checked : $(f).value.trim(), lastError: "" })
  );
}
