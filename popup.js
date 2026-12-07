const F = ["auto", "source", "target", "pcUrl", "pcToken"];
const isCheck = (f) => f === "auto";
const $ = (id) => document.getElementById(id);

function render(s) {
  for (const f of F) {
    if (document.activeElement === $(f)) continue;
    if (isCheck(f)) $(f).checked = !!s[f];
    else if (s[f]) $(f).value = s[f];
  }
  $("err").textContent = s.lastError || "";
  $("pcStatus").textContent = s.pcStatus || "";
}

const load = () => browser.storage.local.get([...F, "lastError", "pcStatus"]).then(render);
load();
browser.storage.onChanged.addListener(load);

for (const f of F) {
  $(f).addEventListener("change", () =>
    browser.storage.local.set({ [f]: isCheck(f) ? $(f).checked : $(f).value.trim(), lastError: "" })
  );
}
