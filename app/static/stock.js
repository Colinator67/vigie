"use strict";
// ======================================================================
// Vigie — stock de bobines, schéma de correspondance, plan de chargement
// ======================================================================

S.stock = { spools: [], locations: { grid: [], shelves: [], printers: [], storage: { cols: 6, rows: 4, shelves: [] } },
  materials: [], specials: [], effects: [], spooldb: { count: 0, manufacturers: [] } };

async function refreshStock() {
  try { S.stock = await api("/api/stock"); } catch { /* ignoré */ }
  return S.stock;
}

const spoolKey = (p, sl) => p.kind === "moonraker" ? String(sl.slot) : String(sl.unit === 255 ? 254 : sl.unit * 4 + sl.slot);
const spoolOn = (pid, key) => S.stock.spools.find(s => s.loc_kind === "printer" && s.printer_id === pid && s.slot_key === key);
const fmtKg = g => g == null ? "—" : g >= 1000 ? `${(g / 1000).toFixed(2).replace(".", ",")} kg` : `${Math.round(g)} g`;

// Pastille : une couleur, ou plusieurs (bicolore, dégradé…), avec un liseré pour le blanc et le noir.
function swatchStyle(colors) {
  const c = (colors || []).filter(Boolean);
  if (!c.length) return "background:repeating-linear-gradient(45deg,var(--panel-2) 0 4px,var(--line) 4px 8px)";
  if (c.length === 1) return `background:${c[0]}`;
  const step = 100 / c.length;
  return `background:conic-gradient(${c.map((x, i) => `${x} ${i * step}% ${(i + 1) * step}%`).join(",")})`;
}
const spoolSwatch = (sp, size = 34) => `<span class="spsw" style="width:${size}px;height:${size}px;${swatchStyle(sp.colors)}"></span>`;
function spoolTitle(sp) {
  const name = sp.color_name ? sp.color_name.charAt(0).toUpperCase() + sp.color_name.slice(1) : (sp.color ? colorName(sp.color) : "");
  return `${sp.material}${name ? ` · ${name}` : ""}`;
}
const spoolSub = sp => [sp.brand, sp.ref, sp.effect, sp.special].filter(Boolean).join(" · ");

// ---------- schéma de correspondance (façon Watchtower) ----------
// jobs : [{index, type, color}], slots : [{key, label, type, color, empty}],
// links : [{from: index, to: key, load: bool}] — « load » = bobine à mettre dans ce logement.
function mapSvg(jobs, slots, links) {
  const rowH = 54, top = 30, W = 560;
  const n = Math.max(jobs.length, slots.length, 1);
  const H = top + n * rowH;
  const yJob = i => top + 22 + i * rowH * (n / Math.max(jobs.length, 1)) + (rowH * (n / Math.max(jobs.length, 1)) - rowH) / 2;
  const ySlot = i => top + 22 + i * rowH;
  const xL = 46, xR = W - 70;
  const jobIdx = new Map(jobs.map((j, i) => [j.index, i]));
  const slotIdx = new Map(slots.map((s, i) => [s.key, i]));
  const loadTo = new Map(links.filter(l => l.load).map(l => [l.to, jobs.find(j => j.index === l.from)]));
  const lines = links.map(l => {
    const a = jobIdx.get(l.from), b = slotIdx.get(l.to);
    if (a === undefined || b === undefined) return "";
    const j = jobs[a], y1 = yJob(a), y2 = ySlot(b), x1 = xL + 22, x2 = xR - 26;
    const mx = (x1 + x2) / 2;
    const d = `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
    const col = j.color || "#888";
    // Tracé doublé (contour puis couleur) : le blanc reste visible sur fond clair, le noir sur fond sombre.
    return `<path d="${d}" class="mapline-bg"/><path d="${d}" class="mapline halo ${l.load ? "load" : ""}"/><path d="${d}" stroke="${col}" class="mapline ${l.load ? "load" : ""}"/>
      <path d="M${x2 - 1},${y2 - 6} L${x2 + 9},${y2} L${x2 - 1},${y2 + 6} z" fill="${col}" class="maparrow"/>`;
  }).join("");
  const jobDots = jobs.map((j, i) => `<g><circle cx="${xL}" cy="${yJob(i)}" r="15" fill="${j.color || "none"}" class="mapdot"/>
    <text x="${xL}" y="${yJob(i) + 30}" class="maplbl" text-anchor="middle">${esc(j.type)}</text></g>`).join("");
  const slotDots = slots.map((s, i) => {
    const need = loadTo.get(s.key);
    const y = ySlot(i);
    return `<g>${need ? `<circle cx="${xR}" cy="${y}" r="20" class="mapring halo"/><circle cx="${xR}" cy="${y}" r="20" class="mapring" stroke="${need.color || "#888"}"/>` : ""}
      <circle cx="${xR}" cy="${y}" r="15" fill="${need ? need.color : s.empty ? "none" : s.color || "none"}" class="mapdot ${s.empty && !need ? "empty" : ""} ${need ? "ghost" : ""}"/>
      <text x="${xR + 26}" y="${y + 4}" class="maplbl">${esc(s.label)}</text>
      <text x="${xR + 26}" y="${y + 18}" class="maplbl dim">${need ? "à charger" : s.empty ? "vide" : esc(s.type)}</text></g>`;
  }).join("");
  return `<svg class="mapsvg" viewBox="0 0 ${W + 90} ${H}" role="img" aria-label="Correspondance des filaments">
    <text x="${xL}" y="16" class="maphead" text-anchor="middle">FICHIER</text>
    <text x="${xR}" y="16" class="maphead" text-anchor="middle">LOGEMENTS</text>
    ${lines}${jobDots}${slotDots}</svg>`;
}

// Schéma à partir d'un « ams_mapping » (liste : n° de filament → logement) et d'une imprimante.
function mapSvgFor(p, filaments, map) {
  const jobs = (filaments || []).filter(f => f.grams == null || f.grams > 0).map(f => ({ index: f.index, type: f.type, color: f.color }));
  const slots = (p.slots || []).filter(s => !(p.kind === "bambu" && s.unit === 255 && !(map || []).includes(254)))
    .map(s => ({ key: spoolKey(p, s), label: s.label, type: s.type, color: s.color, empty: s.empty }));
  const links = jobs.map(j => ({ from: j.index, to: map && map[j.index] != null && map[j.index] >= 0 ? String(map[j.index]) : String(j.index) }));
  return mapSvg(jobs, slots, links);
}

// ---------- « quoi charger où » ----------
async function loadPlanModal(qid) {
  let plan;
  try { [plan] = await Promise.all([api(`/api/queue/${qid}/loadplan`), refreshStock()]); }
  catch (e) { return toast("Plan de chargement impossible", e.message, "var(--s-error)"); }
  const plans = plan.plans;
  if (!plans.length) return toast("Aucune imprimante compatible", plan.file, "var(--s-error)");
  let cur = 0;
  modal(`<h2>Bobines à charger</h2>
    <p>${esc(plan.file)} · plaque ${plan.plate}</p>
    ${plans.length > 1 ? `<div class="seg wide" id="lp-tabs">${plans.map((p, i) => `<button data-i="${i}">${esc(p.name)} · ${p.impossible ? "impossible" : p.changes ? `${p.changes} à charger` : "prête"}</button>`).join("")}</div>` : ""}
    <div id="lp-body"></div>`, m => {
    const draw = () => {
      const p = plans[cur];
      $$("#lp-tabs button", m).forEach(b => b.classList.toggle("on", +b.dataset.i === cur));
      const jobs = p.rows.map(r => ({ index: r.index, type: r.type, color: r.color }));
      const links = p.rows.filter(r => r.slot_key != null).map(r => ({ from: r.index, to: r.slot_key, load: r.action === "load" }));
      const todo = p.rows.filter(r => r.action === "load");
      $("#lp-body", m).innerHTML = `
        <div class="row"><b class="grow">${esc(p.name)}${p.model ? ` <span class="muted">· ${esc(p.model)}</span>` : ""}</b>
          <span class="pill ${p.free ? "st-finished" : p.online ? "st-printing" : "st-offline"}">${esc(p.free ? "Libre" : p.status)}</span></div>
        ${mapSvg(jobs, p.slots, links)}
        ${p.impossible ? `<p class="err">Pas assez de logements sur cette imprimante pour ce fichier.</p>` : ""}
        ${todo.length ? `<h3>À faire</h3><div class="stack">${todo.map(r => loadRowHtml(p, r)).join("")}</div>
          <p class="hint">${p.fixed ? "Cette imprimante ne change pas de tête : chaque filament va sur la tête de même numéro." : ""}
          Une fois tout chargé, ${p.free ? "le travail partira tout seul (plateau confirmé)" : "le travail partira quand l'imprimante sera libre"}.</p>`
          : `<p class="ok">Tout est déjà chargé sur ${esc(p.name)}.</p>`}`;
      $$("[data-loadrow]", m).forEach(el => bindLoadRow(el, p, () => loadPlanModal(qid)));
    };
    $$("#lp-tabs button", m).forEach(b => b.onclick = () => { cur = +b.dataset.i; draw(); });
    draw();
  });
}

function stockChoices(type, color) {
  const same = S.stock.spools.filter(s => (s.material || "").replace(/[\s_]/g, "").toUpperCase() === (type || "").replace(/[\s_]/g, "").toUpperCase());
  return same.sort((a, b) => colorDist(a.color || "#000", color || "#000") - colorDist(b.color || "#000", color || "#000"));
}

function loadRowHtml(p, r) {
  const choices = stockChoices(r.type, r.color);
  const cur = r.current && !r.current.empty ? `${esc(r.current.type)} ${esc(colorLabel(r.current.color))}` : "vide";
  return `<div class="loadrow panel inset" data-loadrow="${r.index}">
    <div class="row">${spoolSwatch({ colors: [r.color] }, 28)}
      <div class="grow"><b>${esc(r.slot_label || "?")} ← ${esc(r.type)} ${esc(colorLabel(r.color))}</b>
        <span class="hint">Filament ${r.index + 1} du fichier${r.grams ? ` · ${fmtKg(r.grams)} nécessaires` : ""} · actuellement : ${cur}${r.current_spool ? ` (bobine n°${r.current_spool.id})` : ""}</span></div></div>
    <div class="row">
      <select class="field" data-spool style="max-width:420px">
        ${choices.map(s => `<option value="${s.id}" ${r.spool && r.spool.id === s.id ? "selected" : ""}>n°${s.id} · ${esc(spoolTitle(s))} · ${esc(spoolSub(s) || "")} · ${esc(s.location)} · ${fmtKg(s.remaining_g)}</option>`).join("")}
        <option value="" ${!r.spool ? "selected" : ""}>${choices.length ? "Autre bobine (hors stock)" : "Aucune bobine de ce type en stock"}</option>
      </select>
      <label class="switch"><input type="checkbox" data-write ${p.can_write ? "checked" : "disabled"}> Mettre à jour l'imprimante</label>
      <button class="btn sm primary" data-done>C'est chargé</button>
    </div>
    ${r.spool ? `<p class="hint">Prends la bobine n°${r.spool.id} : <b>${esc(r.spool.location)}</b>${r.spool.remaining_g != null ? ` (${fmtKg(r.spool.remaining_g)} restants)` : ""}.</p>` : ""}
  </div>`;
}

function bindLoadRow(el, p, after) {
  const r = p.rows.find(x => x.index === +el.dataset.loadrow);
  $("[data-done]", el).onclick = async () => {
    const b = $("[data-done]", el); b.disabled = true;
    const sid = $("[data-spool]", el).value;
    const ok = await act(() => api("/api/load", { body: { printer_id: p.printer_id, slot_key: r.slot_key, spool_id: sid ? +sid : null,
      type: r.type, color: r.color, write: $("[data-write]", el).checked } }), `${p.name} · ${r.slot_label} : chargé`);
    if (ok) after(); else b.disabled = false;
  };
}

// ---------- page Stock ----------
const LOC_NAMES = { grid: "Rangement", shelf: "Étagères", printer: "Sur les imprimantes", out: "Hors stockage", reserve: "Réserve" };
let stockFilter = { q: "", material: "", loc: "", low: false };
try { stockFilter = { ...stockFilter, ...JSON.parse(localStorage.getItem("vigie.stockFilter") || "{}") }; } catch { /* ignoré */ }

async function renderStock(soft) {
  await refreshStock();
  if (!S.route.startsWith("stock")) return;
  const all = S.stock.spools;
  const mats = [...new Set(all.map(s => s.material))].sort();
  const total = all.reduce((t, s) => t + (s.remaining_g || 0), 0);
  const value = all.reduce((t, s) => t + (s.price && s.net_g ? s.price * (s.remaining_g || 0) / s.net_g : 0), 0);
  const html = `
    <div class="toolbar"><h2 class="grow">Stock de bobines</h2>
      <button class="btn primary" id="st-photo">📷 Photo d'étiquette / scan</button>
      <button class="btn" id="st-add">Ajouter à la main</button>
      <button class="btn" id="st-import">Importer des achats</button>
      <button class="btn" id="st-cat">Catalogue</button>
      <button class="btn" id="st-labels">Étiquettes QR</button>
      <button class="btn" id="st-map">Plan du rangement</button></div>
    <input type="file" id="st-file" accept="image/*" capture="environment" hidden>
    <div class="kpis"><div class="panel"><span class="muted">Bobines</span><b class="mono">${all.length}</b></div>
      <div class="panel"><span class="muted">Filament restant</span><b class="mono">${fmtKg(total)}</b></div>
      <div class="panel"><span class="muted">Valeur restante</span><b class="mono">${value.toFixed(0)} €</b></div>
      <div class="panel"><span class="muted">Consommé ce mois</span><b class="mono">${fmtKg(S.stock.month?.grams || 0)} · ${(S.stock.month?.cost || 0).toFixed(2).replace(".", ",")} €</b></div>
      <div class="panel"><span class="muted">Presque vides (&lt; 150 g)</span><b class="mono">${all.filter(s => s.remaining_g != null && s.remaining_g < 150).length}</b></div>
      <div class="panel"><span class="muted">À sécher</span><b class="mono">${all.filter(s => s.dry_alert).length}</b></div></div>
    <div class="toolbar"><input class="field" id="st-q" placeholder="Rechercher (couleur, marque, n°…)" value="${esc(stockFilter.q)}">
      <select class="field" id="st-mat"><option value="">Toutes matières</option>${mats.map(m => `<option ${m === stockFilter.material ? "selected" : ""}>${esc(m)}</option>`).join("")}</select>
      <select class="field" id="st-loc"><option value="">Tous emplacements</option>${Object.entries(LOC_NAMES).map(([k, v]) => `<option value="${k}" ${k === stockFilter.loc ? "selected" : ""}>${v}</option>`).join("")}</select>
      <label class="switch"><input type="checkbox" id="st-low" ${stockFilter.low ? "checked" : ""}> Presque vides</label></div>
    <div class="spools" id="st-list"></div>
    <details class="panel inset stset"><summary><b>Réglages du stock</b></summary>
      <div class="form-grid" style="margin-top:10px">
        <label class="lbl">Prix par défaut (€/kg, pour estimer le coût quand le prix est inconnu) <input class="field mono" id="ss-price" type="number" min="0" step="0.5" value="${S.stock.settings?.default_price_kg ?? 20}"></label>
        <label class="lbl">Poids d'une bobine dans les lots (g) — « 10 kg » = 10 bobines de 1 kg <input class="field mono" id="ss-std" type="number" min="100" step="50" value="${S.stock.settings?.standard_spool_g ?? 1000}"></label>
        <label class="switch" style="align-self:end"><input type="checkbox" id="ss-rfid" ${S.stock.settings?.rfid_auto !== false ? "checked" : ""}> Ajouter et suivre automatiquement les bobines Bambu à puce RFID</label>
      </div><div class="row"><button class="btn sm" id="ss-save">Enregistrer</button></div></details>
    ${!S.stock.spooldb.count ? `<p class="hint">Base SpoolmanDB (poids des bobines vides) pas encore téléchargée. <button class="btn sm" id="st-sdb">Télécharger maintenant</button></p>` : `<p class="hint">Poids des bobines vides : SpoolmanDB, ${S.stock.spooldb.count} filaments. <button class="btn sm" id="st-sdb">Mettre à jour</button></p>`}`;
  view().innerHTML = html;
  const drawList = () => {
    const q = stockFilter.q.toLowerCase();
    const list = all.filter(s => (!stockFilter.material || s.material === stockFilter.material)
      && (!stockFilter.loc || s.loc_kind === stockFilter.loc)
      && (!stockFilter.low || (s.remaining_g != null && s.remaining_g < 150))
      && (!q || `n°${s.id} ${s.material} ${s.color_name} ${s.brand} ${s.ref} ${s.effect} ${s.special} ${s.location} ${s.notes}`.toLowerCase().includes(q)));
    $("#st-list").innerHTML = list.map(spoolCard).join("") || `<p class="muted">${all.length ? "Aucune bobine ne correspond." : "Aucune bobine pour l'instant : ajoute-les à la main ou importe tes achats Amazon."}</p>`;
    $$("[data-sp]").forEach(card => {
      const id = +card.dataset.sp;
      $("[data-weigh]", card).onclick = () => weighDialog(id);
      $("[data-move]", card).onclick = () => moveDialog(id);
      $("[data-edit]", card).onclick = () => spoolDialog(id);
    });
  };
  const save = () => { try { localStorage.setItem("vigie.stockFilter", JSON.stringify(stockFilter)); } catch { /* ignoré */ } drawList(); };
  $("#st-q").oninput = e => { stockFilter.q = e.target.value; save(); };
  $("#st-mat").onchange = e => { stockFilter.material = e.target.value; save(); };
  $("#st-loc").onchange = e => { stockFilter.loc = e.target.value; save(); };
  $("#st-low").onchange = e => { stockFilter.low = e.target.checked; save(); };
  $("#st-add").onclick = () => spoolDialog(null);
  $("#st-photo").onclick = () => $("#st-file").click();
  $("#st-file").onchange = e => { const f = e.target.files[0]; e.target.value = ""; if (f) scanPhoto(f); };
  $("#st-cat").onclick = catalogDialog;
  $("#st-labels").onclick = () => labelsDialog([]);
  $("#st-import").onclick = purchaseImportDialog;
  $("#st-map").onclick = storageMapDialog;
  $("#st-sdb").onclick = async () => {
    $("#st-sdb").disabled = true; $("#st-sdb").textContent = "Téléchargement…";
    await act(() => api("/api/spooldb/update", { method: "POST" }), "SpoolmanDB à jour");
    renderStock();
  };
  $("#ss-save").onclick = () => act(() => api("/api/stock/settings", { method: "PUT", body: { default_price_kg: +$("#ss-price").value, standard_spool_g: +$("#ss-std").value, rfid_auto: $("#ss-rfid").checked } }), "Réglages enregistrés");
  drawList();
}

function spoolCard(s) {
  const pct = s.percent == null ? null : Math.max(0, Math.min(100, s.percent));
  return `<div class="panel spcard" data-sp="${s.id}">
    <div class="row">${spoolSwatch(s, 40)}<a class="grow plain" href="#/s/${s.id}"><b>${esc(spoolTitle(s))}</b><span class="hint">n°${s.id}${spoolSub(s) ? ` · ${esc(spoolSub(s))}` : ""}</span></a></div>
    <div class="spbar" title="${pct == null ? "" : pct + " %"}"><i style="width:${pct ?? 0}%;${pct != null && pct < 15 ? "background:var(--s-error)" : ""}"></i></div>
    <div class="kv"><span>Restant</span><b class="mono">${fmtKg(s.remaining_g)}${pct != null ? ` · ${pct} %` : ""}</b></div>
    <div class="kv"><span>Emplacement</span><b>${esc(s.location)}</b></div>
    ${s.dry_alert ? `<span class="warn">💧 ${esc(s.dry_alert)}</span>` : s.dried_at ? `<span class="hint">Séchée le ${fmtDate(s.dried_at)}</span>` : ""}
    ${s.rfid ? `<span class="hint">Puce RFID · suivie par l'AMS</span>` : ""}
    ${s.price != null ? `<div class="kv"><span>Prix</span><b class="mono">${s.price.toFixed(2).replace(".", ",")} €</b></div>` : ""}
    <div class="row"><button class="btn sm" data-weigh>Peser</button><button class="btn sm" data-move>Ranger / charger</button><button class="btn sm" data-edit>Fiche</button></div>
  </div>`;
}

function locationOptions(sel = {}) {
  const L = S.stock.locations;
  const o = (val, label, on) => `<option value="${esc(JSON.stringify(val))}" ${on ? "selected" : ""}>${esc(label)}</option>`;
  return `<optgroup label="Rangement">${L.grid.map(c => o({ kind: "grid", loc: c }, `Case ${c}`, sel.loc_kind === "grid" && sel.loc === c)).join("")}</optgroup>
    <optgroup label="Étagères">${L.shelves.map(c => o({ kind: "shelf", loc: c }, c, sel.loc_kind === "shelf" && sel.loc === c)).join("")}</optgroup>
    <optgroup label="Imprimantes">${L.printers.map(p => o({ kind: "printer", printer_id: p.printer_id, slot_key: p.slot_key }, p.label,
      sel.loc_kind === "printer" && sel.printer_id === p.printer_id && sel.slot_key === p.slot_key)).join("")}</optgroup>
    <optgroup label="Autres">${o({ kind: "out" }, "Hors stockage", sel.loc_kind === "out")}${o({ kind: "reserve" }, "Réserve", sel.loc_kind === "reserve" || !sel.loc_kind)}
      ${sel.id ? o({ kind: "used" }, "Bobine terminée (archiver)", sel.loc_kind === "used") : ""}</optgroup>`;
}

function weighDialog(id) {
  const s = S.stock.spools.find(x => x.id === id); if (!s) return;
  modal(`<h2>Peser la bobine n°${s.id}</h2><p>${esc(spoolTitle(s))} · ${esc(spoolSub(s))}</p>
    <div class="form-grid">
      <label class="lbl">Poids mesuré (bobine + filament, g) <input class="field mono" id="wg" type="number" inputmode="decimal" min="0" step="1" autofocus></label>
      <label class="lbl">Poids de la bobine vide (g) <input class="field mono" id="wt" type="number" min="0" step="1" value="${s.tare_g ?? ""}"></label>
    </div>
    <p class="hint" id="wres">${s.tare_g == null ? "Poids de la bobine vide inconnu : pèse une bobine vide de cette marque, ou renseigne-le ici." : "Restant = poids mesuré − bobine vide."}</p>
    <div class="row"><button class="btn primary" id="wsave">Enregistrer</button><button class="btn" id="wcancel">Annuler</button></div>`, m => {
    const upd = () => { const g = +$("#wg", m).value, t = +$("#wt", m).value; if (g && $("#wt", m).value !== "") $("#wres", m).textContent = `Restant : ${fmtKg(Math.max(0, g - t))}`; };
    $("#wg", m).oninput = upd; $("#wt", m).oninput = upd;
    $("#wcancel", m).onclick = closeModal;
    $("#wsave", m).onclick = async () => {
      const tare = $("#wt", m).value;
      if (tare !== "" && +tare !== s.tare_g) await act(() => api(`/api/stock/${id}`, { method: "PUT", body: { tare_g: tare } }));
      const ok = await act(() => api(`/api/stock/${id}/weigh`, { body: { gross: $("#wg", m).value } }), "Pesée enregistrée");
      if (ok) { closeModal(); if (S.route.startsWith("stock")) renderStock(); else if (S.route.startsWith("s/")) renderSpoolPage(id); }
    };
  });
}

function moveDialog(id) {
  const s = S.stock.spools.find(x => x.id === id); if (!s) return;
  modal(`<h2>Ranger ou charger la bobine n°${s.id}</h2><p>${esc(spoolTitle(s))} · actuellement : ${esc(s.location)}</p>
    <label class="lbl">Nouvel emplacement <select class="field" id="mv">${locationOptions(s)}</select></label>
    <label class="switch" id="mvw-wrap" hidden><input type="checkbox" id="mvw" checked> Mettre à jour l'imprimante (matière et couleur de ce logement)</label>
    <div class="row"><button class="btn primary" id="mvs">Enregistrer</button><button class="btn" id="mvc">Annuler</button></div>`, m => {
    const sel = $("#mv", m);
    const upd = () => { $("#mvw-wrap", m).hidden = JSON.parse(sel.value).kind !== "printer"; };
    sel.onchange = upd; upd();
    $("#mvc", m).onclick = closeModal;
    $("#mvs", m).onclick = async () => {
      const loc = JSON.parse(sel.value);
      const ok = loc.kind === "printer"
        ? await act(() => api("/api/load", { body: { printer_id: loc.printer_id, slot_key: loc.slot_key, spool_id: id, write: $("#mvw", m).checked } }), "Bobine chargée")
        : await act(() => api(`/api/stock/${id}/move`, { body: loc }), "Bobine rangée");
      if (ok) { closeModal(); if (S.route.startsWith("stock")) renderStock(); else if (S.route.startsWith("s/")) renderSpoolPage(id); }
    };
  });
}

const SPECIAL_LABEL = v => v || "Aucune";
// prefill : valeurs proposées (catalogue, photo d'étiquette) ; scan : résultat de la lecture de la photo.
function spoolDialog(id, prefill = null, scan = null) {
  const s = id ? S.stock.spools.find(x => x.id === id) : null;
  const v = s || { material: "PLA", colors: ["#FFFFFF"], net_g: 1000, loc_kind: "reserve", ...(prefill || {}) };
  if (!s && prefill && !prefill.colors?.length) v.colors = ["#FFFFFF"];
  let productId = s ? s.product_id : prefill?.product_id || null;
  const ST = S.stock;
  const fromPhoto = !!scan;
  modal(`<h2>${s ? `Bobine n°${s.id}` : fromPhoto ? "Nouvelle bobine (photo d'étiquette)" : "Ajouter des bobines"}</h2>
    ${scan ? `<div class="panel inset stack">${scan.kind === "product" ? `<p class="ok">Code-barres reconnu : référence de ton catalogue. Vérifie et ajoute.</p>`
      : `<p class="hint">${scan.text ? "Fiche remplie d'après le texte de l'étiquette : vérifie chaque champ avant d'ajouter." : scan.ocr === false ? "Lecture du texte indisponible sur ce serveur." : "Aucun texte lisible : rapproche-toi de l'étiquette, sans reflet."}
        ${scan.ean ? ` Code-barres <span class="mono">${esc(scan.ean)}</span> : il sera associé à cette référence.` : ""}${v.sdb ? ` Teinte reprise de SpoolmanDB (${esc(v.sdb)}).` : ""}</p>
        ${scan.text ? `<details><summary>Texte lu</summary><pre class="ocr">${esc(scan.text)}</pre></details>` : ""}`}</div>` : ""}
    ${s ? "" : `<div class="panel inset stack"><label class="lbl">Chercher dans mon catalogue et dans SpoolmanDB (remplit la fiche et le poids de la bobine vide)
      <input class="field" id="sd-q" placeholder="ex. sunlu pla black, polymaker matte…"></label><div id="sd-res" class="sdres"></div></div>`}
    <datalist id="dl-mat">${ST.materials.map(x => `<option value="${esc(x)}">`).join("")}</datalist>
    <datalist id="dl-brand">${ST.spooldb.manufacturers.map(x => `<option value="${esc(x)}">`).join("")}</datalist>
    <div class="form-grid">
      <label class="lbl">Matière <input class="field" id="sp-mat" list="dl-mat" value="${esc(v.material)}"></label>
      <label class="lbl">Fabricant <input class="field" id="sp-brand" list="dl-brand" value="${esc(v.brand || "")}"></label>
      <label class="lbl">Nom commercial <input class="field" id="sp-ref" value="${esc(v.ref || "")}" placeholder="ex. PolyTerra, Silk Dual"></label>
      <label class="lbl">Effet <select class="field" id="sp-eff">${ST.effects.map(x => `<option value="${esc(x)}" ${x === (v.effect || "") ? "selected" : ""}>${esc(x || "Pas d'effet")}</option>`).join("")}</select></label>
      <label class="lbl">Particularité <select class="field" id="sp-spe">${ST.specials.map(x => `<option value="${esc(x)}" ${x === (v.special || "") ? "selected" : ""}>${esc(SPECIAL_LABEL(x))}</option>`).join("")}</select></label>
      <label class="lbl">Nom de la couleur <input class="field" id="sp-cn" value="${esc(v.color_name || "")}" placeholder="automatique si vide"></label>
    </div>
    <div class="lbl">Couleur(s) <div class="row" id="sp-cols"></div></div>
    <div class="form-grid">
      <label class="lbl">Filament neuf (g) <input class="field mono" id="sp-net" type="number" min="0" value="${v.net_g ?? 1000}"></label>
      <label class="lbl">Restant (g) <input class="field mono" id="sp-rem" type="number" min="0" value="${v.remaining_g ?? ""}" placeholder="= neuf"></label>
      <label class="lbl">Bobine vide (g) <input class="field mono" id="sp-tare" type="number" min="0" value="${v.tare_g ?? ""}" placeholder="auto (SpoolmanDB)"></label>
      <label class="lbl">Prix par bobine (€) <input class="field mono" id="sp-price" type="number" min="0" step="0.01" value="${v.price ?? ""}"></label>
      ${s ? "" : `<label class="lbl">Nombre de bobines identiques <input class="field mono" id="sp-count" type="number" min="1" max="50" value="1"></label>`}
      <label class="lbl">Emplacement <select class="field" id="sp-loc">${locationOptions(v)}</select></label>
    </div>
    <label class="lbl">Notes <input class="field" id="sp-notes" value="${esc(v.notes || "")}"></label>
    ${s ? "" : `<div class="panel inset stack"><label class="switch"><input type="checkbox" id="sp-cat" ${scan || prefill?.ean ? "checked" : ""}> Enregistrer cette référence dans mon catalogue</label>
      <div class="form-grid" id="sp-catf">
        <label class="lbl">Code-barres (EAN) <input class="field mono" id="sp-ean" value="${esc(v.ean || scan?.ean || "")}" inputmode="numeric"></label>
        <label class="lbl">Buse (°C) <span class="row" style="gap:6px"><input class="field mono" id="sp-nmin" type="number" value="${v.nozzle_min ?? ""}" placeholder="min" style="width:80px">–<input class="field mono" id="sp-nmax" type="number" value="${v.nozzle_max ?? ""}" placeholder="max" style="width:80px"></span></label>
        <label class="lbl">Plateau (°C) <span class="row" style="gap:6px"><input class="field mono" id="sp-bmin" type="number" value="${v.bed_min ?? ""}" placeholder="min" style="width:80px">–<input class="field mono" id="sp-bmax" type="number" value="${v.bed_max ?? ""}" placeholder="max" style="width:80px"></span></label>
      </div><p class="hint">La prochaine bobine avec ce code-barres sera reconnue directement en photo.</p></div>`}
    ${s ? `<div class="row"><button class="btn sm" id="sp-dry">J'ai séché cette bobine</button><button class="btn sm" id="sp-label">Étiquette QR</button>${s.dry_alert ? `<span class="warn">${esc(s.dry_alert)}</span>` : ""}</div>` : ""}
    ${s ? `<details><summary>Historique</summary><div id="sp-hist" class="muted">Chargement…</div></details>` : ""}
    <div class="row"><button class="btn primary" id="sp-save">${s ? "Enregistrer" : "Ajouter"}</button>
      ${s ? `<span data-delw><button class="btn danger" id="sp-del">Supprimer</button></span>` : ""}<button class="btn" id="sp-cancel">Annuler</button></div>
    <p class="err" id="sp-err" hidden></p>`, m => {
    let colors = [...(v.colors && v.colors.length ? v.colors : ["#FFFFFF"])];
    const drawCols = () => {
      $("#sp-cols", m).innerHTML = colors.map((c, i) => `<span class="colpick"><input type="color" value="${esc(c.toLowerCase())}" data-ci="${i}"><span class="muted">${esc(colorLabel(c))}</span>${colors.length > 1 ? `<button class="btn sm" data-crm="${i}" title="Retirer">✕</button>` : ""}</span>`).join("")
        + (colors.length < 6 ? `<button class="btn sm" id="sp-addcol" type="button">+ couleur (bicolore…)</button>` : "")
        + ((S.customColors || []).length ? `<span class="swatches">${S.customColors.map(c => `<button type="button" class="swatch" data-hex="${esc(c.hex)}" style="--col:${esc(c.hex)}"><i></i>${esc(c.name)}</button>`).join("")}</span>` : "");
      $$("[data-ci]", m).forEach(inp => inp.oninput = () => { colors[+inp.dataset.ci] = inp.value.toUpperCase(); inp.nextElementSibling.textContent = colorLabel(inp.value); });
      $$("[data-crm]", m).forEach(b => b.onclick = () => { colors.splice(+b.dataset.crm, 1); drawCols(); });
      $$("[data-hex]", m).forEach(b => b.onclick = () => { colors[colors.length - 1] = b.dataset.hex; drawCols(); });
      const add = $("#sp-addcol", m); if (add) add.onclick = () => { colors.push("#111111"); drawCols(); };
    };
    drawCols();
    if ($("#sp-dry", m)) $("#sp-dry", m).onclick = () => dryDialog(s.id);
    if ($("#sp-label", m)) $("#sp-label", m).onclick = () => labelsDialog([s.id]);
    const brand = $("#sp-brand", m);
    brand.onchange = async () => {
      if ($("#sp-tare", m).value) return;
      try { const r = await api(`/api/spooldb/tare?brand=${encodeURIComponent(brand.value)}&net=${+$("#sp-net", m).value || 1000}`); if (r.tare) $("#sp-tare", m).placeholder = `${r.tare} (SpoolmanDB)`; } catch { /* ignoré */ }
    };
    let timer;
    const fillFrom = pr => {
      $("#sp-mat", m).value = pr.material || ""; brand.value = pr.brand || ""; $("#sp-ref", m).value = pr.ref || "";
      $("#sp-eff", m).value = pr.effect || ""; $("#sp-spe", m).value = pr.special || ""; $("#sp-cn", m).value = pr.color_name || "";
      if (pr.net_g) $("#sp-net", m).value = pr.net_g;
      $("#sp-tare", m).value = pr.tare_g ?? ""; $("#sp-price", m).value = pr.price ?? "";
      if (pr.colors?.length) colors = [...pr.colors];
      productId = pr.id; const cat = $("#sp-cat", m); if (cat) cat.checked = false;
      drawCols(); $("#sd-res", m).innerHTML = "";
    };
    if ($("#sd-q", m)) $("#sd-q", m).oninput = e => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const q = e.target.value.trim(); if (q.length < 3) { $("#sd-res", m).innerHTML = ""; return; }
        const words = q.toLowerCase().split(/\s+/);
        const mine = (S.stock.products || []).filter(pr => words.every(w => `${pr.brand} ${pr.ref} ${pr.material} ${pr.color_name} ${pr.ean}`.toLowerCase().includes(w))).slice(0, 8);
        let res = [];
        try { res = (await api(`/api/spooldb/search?q=${encodeURIComponent(q)}`)).results; } catch { /* ignoré */ }
        $("#sd-res", m).innerHTML = mine.map((pr, i) => `<button type="button" class="sditem mine" data-p="${i}">${spoolSwatch(pr, 20)}
            <span><b>${esc(pr.brand || "?")}</b> ${esc(pr.material)} · ${esc(pr.ref || "")} ${esc(pr.color_name || "")} <span class="muted">mon catalogue${pr.price != null ? ` · ${pr.price} €` : ""}</span></span></button>`).join("")
          + res.map((r, i) => `<button type="button" class="sditem" data-r="${i}">${spoolSwatch({ colors: r.colors }, 20)}
          <span><b>${esc(r.manufacturer)}</b> ${esc(r.material)} · ${esc(r.name)}${r.finish ? ` · ${esc(r.finish)}` : ""}${r.glow ? " · phospho" : ""} <span class="muted">${r.weight ? fmtKg(r.weight) : ""}${r.spool_weight ? ` · bobine vide ${r.spool_weight} g` : ""}</span></span></button>`).join("")
          || `<span class="muted">${S.stock.spooldb.count ? "Rien trouvé." : "Base pas encore téléchargée (page Stock → Télécharger)."}</span>`;
        $$("[data-p]", m).forEach(b => b.onclick = () => fillFrom(mine[+b.dataset.p]));
        $$("[data-r]", m).forEach(b => b.onclick = () => {
          const r = res[+b.dataset.r];
          $("#sp-mat", m).value = r.material || ""; brand.value = r.manufacturer || ""; $("#sp-ref", m).value = r.name || "";
          if (r.weight) $("#sp-net", m).value = r.weight;
          if (r.spool_weight) $("#sp-tare", m).value = r.spool_weight;
          if (r.colors.length) colors = [...r.colors];
          $("#sp-cn", m).value = "";
          const fin = (r.finish || "").toLowerCase();
          $("#sp-eff", m).value = r.glow ? "phosphorescent" : fin === "matte" ? "matte" : /silk|glossy/.test(fin) ? "silk" : "";
          if (r.colors.length === 2) $("#sp-spe", m).value = "bicolore"; else if (r.colors.length > 2) $("#sp-spe", m).value = "multicolore / dégradé";
          else if (r.translucent) $("#sp-spe", m).value = "transparent";
          drawCols(); $("#sd-res", m).innerHTML = "";
        });
      }, 250);
    };
    if (s) api(`/api/stock/${s.id}`).then(d => {
      $("#sp-hist", m).innerHTML = d.history.map(h => `<div class="list-row"><span class="mono">${fmtDate(h.ts)}</span><span class="grow">${esc({ create: "Ajoutée", print: "Impression", weigh: "Pesée", adjust: "Correction", move: "Déplacée", load: "Chargée", empty: "Terminée" }[h.kind] || h.kind)}${h.note ? ` · ${esc(h.note)}` : ""}</span>
        ${h.grams != null && h.kind === "print" ? `<span class="mono">${h.grams} g</span>` : ""}${h.remaining != null ? `<span class="mono muted">→ ${fmtKg(h.remaining)}</span>` : ""}</div>`).join("") || "—";
    }).catch(() => { /* ignoré */ });
    $("#sp-cancel", m).onclick = closeModal;
    if ($("#sp-del", m)) $("#sp-del", m).onclick = () => {
      const w = $("[data-delw]", m);
      w.innerHTML = `<button class="btn danger solid" id="sp-del2">Supprimer définitivement ?</button>`;
      $("#sp-del2", m).onclick = async () => { if (await act(() => api(`/api/stock/${s.id}`, { method: "DELETE" }), "Bobine supprimée")) { closeModal(); renderStock(); } };
    };
    $("#sp-save", m).onclick = async () => {
      const body = { material: $("#sp-mat", m).value, brand: brand.value, ref: $("#sp-ref", m).value, effect: $("#sp-eff", m).value,
        special: $("#sp-spe", m).value, color_name: $("#sp-cn", m).value, colors, net_g: $("#sp-net", m).value,
        remaining_g: $("#sp-rem", m).value, tare_g: $("#sp-tare", m).value, price: $("#sp-price", m).value,
        notes: $("#sp-notes", m).value, location: JSON.parse($("#sp-loc", m).value) };
      if (!s) body.count = +$("#sp-count", m).value || 1;
      if (productId) body.product_id = productId;
      if (!s && $("#sp-cat", m)?.checked) Object.assign(body, { save_product: true, ean: $("#sp-ean", m).value,
        nozzle_min: $("#sp-nmin", m).value, nozzle_max: $("#sp-nmax", m).value, bed_min: $("#sp-bmin", m).value, bed_max: $("#sp-bmax", m).value });
      if (s && body.location.kind === s.loc_kind && JSON.stringify(body.location) === JSON.stringify({ kind: s.loc_kind, ...(s.loc ? { loc: s.loc } : {}), ...(s.loc_kind === "printer" ? { printer_id: s.printer_id, slot_key: s.slot_key } : {}) })) delete body.location;
      try {
        if (s) { await api(`/api/stock/${s.id}`, { method: "PUT", body }); closeModal(); toast("Bobine enregistrée"); }
        else { const r = await api("/api/stock", { body }); await refreshStock(); afterCreate(r.ids); }
        if (S.route.startsWith("stock")) renderStock(); else if (S.route.startsWith("s/")) renderSpoolPage(+S.route.slice(2));
      } catch (e) { const el = $("#sp-err", m); el.textContent = e.message; el.hidden = false; }
    };
  });
}

// ---------- import des achats ----------
function purchaseImportDialog() {
  modal(`<h2>Importer des achats</h2>
    <div class="seg wide" id="im-tabs"><button data-t="file" class="on">Fichier Amazon</button><button data-t="text">Coller des titres</button></div>
    <div id="im-file" class="stack">
      <div class="panel stack amz">
        <b>1. Récupérer tes commandes depuis ton navigateur (sans e-mail)</b>
        <ol class="steps">
          <li>Fais glisser ce bouton dans ta barre de favoris : <a class="btn sm primary" id="im-bm" href="#" draggable="true">Vigie : commandes Amazon</a></li>
          <li>Ouvre <b>amazon.fr</b> dans ce navigateur, connecté à ton compte (n'importe quelle page).</li>
          <li>Clique sur le favori « Vigie : commandes Amazon », choisis le nombre d'années, puis « Récupérer ». Le script parcourt tes pages de commandes, garde les filaments et télécharge un fichier <span class="mono">vigie-amazon-filaments-….csv</span>.</li>
          <li>Dépose ce fichier ci-dessous.</li>
        </ol>
        <p class="hint">Tout se passe dans ton navigateur : ni ton mot de passe ni tes commandes ne passent par un autre service. Le script ouvre tes pages de commandes une à une dans un cadre invisible (Amazon ne montre leur contenu qu'une fois la page chargée) : compte quelques minutes, laisse l'onglet ouvert. Sur téléphone, les favoris de ce type ne marchent pas : utilise un ordinateur.</p>
        <details><summary>Le favori ne marche pas ? Le coller dans la console</summary>
          <p class="hint">Sur amazon.fr, appuie sur F12 → onglet « Console ». Chrome demande parfois de taper <span class="mono">allow pasting</span> d'abord. Colle ce code puis Entrée.</p>
          <textarea class="field mono" id="im-code" rows="4" readonly></textarea></details>
      </div>
      <p><b>2. Déposer le fichier</b> <span class="hint">(celui du favori, ou <span class="mono">Retail.OrderHistory.1.csv</span> de l'export « Demander vos données » d'Amazon)</span>. Vigie ne garde que les filaments et ignore ce qui est déjà importé.</p>
      <input type="file" id="im-csv" accept=".csv,text/csv" class="field">
    </div>
    <div id="im-text" class="stack" hidden>
      <p class="hint">Copie les titres des produits depuis ta page « Vos commandes » ou l'e-mail de confirmation : une ligne par produit (le prix sur la ligne est repris).</p>
      <textarea class="field" id="im-txt" rows="6" placeholder="SUNLU PLA Filament 1.75mm 4 x 1kg Noir Blanc Rouge Bleu  79,96 €"></textarea>
      <div class="row"><button class="btn" id="im-parse">Analyser</button></div>
    </div>
    <p class="err" id="im-err" hidden></p>
    <div id="im-prev"></div>`, m => {
    $$("#im-tabs button", m).forEach(b => b.onclick = () => {
      $$("#im-tabs button", m).forEach(x => x.classList.toggle("on", x === b));
      $("#im-file", m).hidden = b.dataset.t !== "file"; $("#im-text", m).hidden = b.dataset.t !== "text";
    });
    const err = t => { const e = $("#im-err", m); e.textContent = t; e.hidden = !t; };
    fetch(`/static/amazon-orders.js?v=${encodeURIComponent(S.version || "")}`).then(r => r.text()).then(code => {
      $("#im-bm", m).href = "javascript:" + encodeURIComponent(code);
      $("#im-code", m).value = code;
    }).catch(() => { /* ignoré */ });
    $("#im-bm", m).onclick = e => { e.preventDefault(); toast("Fais glisser ce bouton dans ta barre de favoris", "puis clique dessus depuis une page amazon.fr"); };
    $("#im-code", m).onfocus = e => e.target.select();
    $("#im-csv", m).onchange = async e => {
      const file = e.target.files[0]; if (!file) return;
      const fd = new FormData(); fd.append("file", file);
      try {
        const r = await fetch("/api/stock/import/file", { method: "POST", body: fd });
        const d = await r.json(); if (!r.ok) throw new Error(d.detail || "Erreur");
        err(""); importPreview(m, d.items);
      } catch (x) { err(x.message); }
    };
    $("#im-parse", m).onclick = async () => {
      try { const d = await api("/api/stock/import/text", { body: { text: $("#im-txt", m).value } }); err(""); importPreview(m, d.items); }
      catch (x) { err(x.message); }
    };
  });
}

// Aperçu de l'import : un bloc par article commandé (lot de N bobines), une ligne par bobine.
function importPreview(m, items) {
  const groups = items.map(it => ({ ...it, rows: it.spools.map(sp => ({ ...sp })) }));
  const mats = S.stock.materials;
  const sync = () => $$(".imrow", m).forEach(el => {
    const r = groups[+el.dataset.g].rows[+el.dataset.i];
    Object.assign(r, { on: $("[data-on]", el).checked, material: $("[data-mat]", el).value, brand: $("[data-brand]", el).value,
      color_name: $("[data-cn]", el).value, effect: $("[data-eff]", el).value, net_g: $("[data-net]", el).value, price: $("[data-price]", el).value });
    if ($("[data-col]", el).dataset.touched) r.colors = r.colors.length > 1 ? r.colors : [$("[data-col]", el).value.toUpperCase()];
  });
  const rowHtml = (r, g, i, known) => `<div class="imrow ${known ? "known" : ""}" data-g="${g}" data-i="${i}">
      <label class="switch"><input type="checkbox" data-on ${(r.on ?? !known) ? "checked" : ""}></label>
      <span class="mono hint">${i + 1}</span>
      ${r.colors.length > 1 ? spoolSwatch(r, 26) : `<input type="color" data-col value="${esc((r.colors[0] || "#ffffff").toLowerCase())}" title="Couleur"${r.colors.length ? "" : ' class="unset"'}>`}
      <input class="field" data-cn value="${esc(r.color_name || "")}" placeholder="${r.colors.length ? "Couleur" : "Couleur ?"}">
      <select class="field" data-mat>${[...new Set([r.material, ...mats])].map(x => `<option ${x === r.material ? "selected" : ""}>${esc(x)}</option>`).join("")}</select>
      <input class="field" data-brand value="${esc(r.brand)}" placeholder="Fabricant">
      <select class="field" data-eff>${S.stock.effects.map(x => `<option value="${esc(x)}" ${x === r.effect ? "selected" : ""}>${esc(x || "Pas d'effet")}</option>`).join("")}</select>
      <input class="field mono" data-net type="number" value="${r.net_g}" title="Poids (g)">
      <input class="field mono" data-price type="number" step="0.01" value="${r.price ?? ""}" placeholder="€" title="Prix par bobine (€)">
    </div>`;
  const draw = () => {
    const total = groups.reduce((t, g) => t + g.rows.length, 0);
    $("#im-prev", m).innerHTML = `<h3>${total} bobine${total > 1 ? "s" : ""} reconnue${total > 1 ? "s" : ""} — vérifie avant d'ajouter</h3>
      <div class="imtable">${groups.map((g, gi) => `<div class="imgroup ${g.known ? "known" : ""}">
        <div class="imhead"><div class="grow"><b class="trunc" title="${esc(g.title)}">${esc(g.title)}</b>
          <span class="hint">${g.date ? `${esc(g.date)} · ` : ""}${g.known ? "déjà importée · " : ""}lot de <b>${g.rows.length}</b> bobine${g.rows.length > 1 ? "s" : ""}${g.net_g ? ` de ${fmtKg(g.net_g)}` : ""}</span>
          ${g.check ? `<span class="warn">⚠ ${esc(g.check)}</span>` : ""}</div>
          <span class="seg"><button data-minus="${gi}" title="Une bobine de moins">−</button><button data-plus="${gi}" title="Une bobine de plus">+</button></span></div>
        ${g.rows.map((r, i) => rowHtml(r, gi, i, g.known)).join("")}</div>`).join("")}</div>
      <div class="row"><label class="lbl">Ranger dans <select class="field" id="im-loc">${locationOptions({ loc_kind: "reserve" })}</select></label>
        <button class="btn primary" id="im-go">Ajouter au stock</button></div>`;
    $$("[data-col]", m).forEach(inp => inp.oninput = () => { inp.dataset.touched = "1"; inp.classList.remove("unset"); });
    $$("[data-plus]", m).forEach(b => b.onclick = () => { sync(); const g = groups[+b.dataset.plus]; g.rows.push({ ...(g.rows[g.rows.length - 1] || g.spools[0]) }); draw(); });
    $$("[data-minus]", m).forEach(b => b.onclick = () => { sync(); const g = groups[+b.dataset.minus]; if (g.rows.length > 1) g.rows.pop(); draw(); });
    $("#im-go", m).onclick = async () => {
      sync();
      const spools = groups.flatMap(g => g.rows.filter(r => r.on ?? !g.known).map(r => ({ ...r, source: g.source || "", title: undefined, on: undefined })));
      if (!spools.length) return;
      const d = await act(() => api("/api/stock/import/commit", { body: { spools, location: JSON.parse($("#im-loc", m).value) } }));
      if (d) { closeModal(); toast(`${d.created} bobine${d.created > 1 ? "s" : ""} ajoutée${d.created > 1 ? "s" : ""}`); renderStock(); }
    };
  };
  draw();
}

// ---------- plan du rangement + réglages ----------
function storageMapDialog() {
  const L = S.stock.locations, cfg = L.storage;
  const at = (kind, loc) => S.stock.spools.filter(s => s.loc_kind === kind && s.loc === loc);
  const cell = list => list.map(s => `<span class="mini" title="n°${s.id} ${esc(spoolTitle(s))} · ${fmtKg(s.remaining_g)}" style="${swatchStyle(s.colors)}"></span>`).join("");
  const rows = [];
  for (let r = 0; r < cfg.rows; r++) {
    rows.push(`<tr><th>${r + 1}</th>${Array.from({ length: cfg.cols }, (_, c) => { const code = L.grid[r * cfg.cols + c]; return `<td><span class="code">${code}</span>${cell(at("grid", code))}</td>`; }).join("")}</tr>`);
  }
  const others = k => S.stock.spools.filter(s => s.loc_kind === k);
  modal(`<h2>Plan du rangement</h2>
    <div class="gridwrap"><table class="stgrid"><tr><th></th>${Array.from({ length: cfg.cols }, (_, c) => `<th>${L.grid[c].replace(/\d+$/, "")}</th>`).join("")}</tr>${rows.join("")}</table></div>
    <h3>Étagères</h3><div class="stack">${L.shelves.map(sh => `<div class="list-row"><b class="grow">${esc(sh)}</b><span>${cell(at("shelf", sh)) || `<span class="muted">vide</span>`}</span></div>`).join("")}</div>
    <h3>Ailleurs</h3><div class="list-row"><b class="grow">Sur les imprimantes</b>${cell(others("printer"))}</div>
    <div class="list-row"><b class="grow">Hors stockage</b>${cell(others("out")) || `<span class="muted">—</span>`}</div>
    <div class="list-row"><b class="grow">Réserve</b>${cell(others("reserve")) || `<span class="muted">—</span>`}</div>
    <details class="panel inset"><summary><b>Modifier le rangement</b></summary>
      <div class="form-grid" style="margin-top:10px">
        <label class="lbl">Colonnes <input class="field mono" id="sg-c" type="number" min="1" max="52" value="${cfg.cols}"></label>
        <label class="lbl">Lignes <input class="field mono" id="sg-r" type="number" min="1" max="50" value="${cfg.rows}"></label></div>
      <div id="sg-sh" class="stack" style="margin-top:10px"></div>
      <div class="row"><button class="btn sm" id="sg-add">+ étagère</button><button class="btn primary" id="sg-save">Enregistrer</button></div>
      <p class="hint">Les bobines rangées dans une case ou un étage supprimés restent dans le stock ; range-les ailleurs ensuite.</p></details>`, m => {
    let shelves = cfg.shelves.map(x => ({ ...x }));
    const draw = () => {
      $("#sg-sh", m).innerHTML = shelves.map((sh, i) => `<div class="row"><input class="field" data-n="${i}" value="${esc(sh.name)}" style="max-width:220px">
        <label class="lbl" style="flex-direction:row;align-items:center;gap:6px">étages <input class="field mono" data-l="${i}" type="number" min="1" max="20" value="${sh.levels}" style="width:80px"></label>
        <button class="btn sm danger" data-x="${i}">Retirer</button></div>`).join("");
      $$("[data-n]", m).forEach(x => x.oninput = () => { shelves[+x.dataset.n].name = x.value; });
      $$("[data-l]", m).forEach(x => x.oninput = () => { shelves[+x.dataset.l].levels = +x.value; });
      $$("[data-x]", m).forEach(x => x.onclick = () => { shelves.splice(+x.dataset.x, 1); draw(); });
    };
    draw();
    $("#sg-add", m).onclick = () => { shelves.push({ name: `Étagère ${shelves.length + 1}`, levels: 2 }); draw(); };
    $("#sg-save", m).onclick = async () => {
      const ok = await act(() => api("/api/storage", { method: "PUT", body: { cols: +$("#sg-c", m).value, rows: +$("#sg-r", m).value, shelves } }), "Rangement enregistré");
      if (ok) { await refreshStock(); storageMapDialog(); }
    };
  });
}


// ---------- après un ajout : proposer les étiquettes ----------
function afterCreate(ids) {
  modal(`<h2>${ids.length} bobine${ids.length > 1 ? "s" : ""} ajoutée${ids.length > 1 ? "s" : ""}</h2>
    <p>N° ${ids.join(", ")}. Colle une étiquette QR sur chaque bobine : en la scannant avec ton téléphone, tu ouvres directement sa fiche (pesée, rangement, chargement).</p>
    <div class="row"><button class="btn primary" id="ac-l">Imprimer les étiquettes</button><button class="btn" id="ac-c">Plus tard</button></div>`, m => {
    $("#ac-l", m).onclick = () => labelsDialog(ids);
    $("#ac-c", m).onclick = closeModal;
  });
}

// ---------- étiquettes QR ----------
function labelsDialog(preset) {
  const list = S.stock.spools;
  const on = new Set(preset.length ? preset : []);
  let fmt = "50x30";
  try { fmt = localStorage.getItem("vigie.labelFmt") || fmt; } catch { /* ignoré */ }
  modal(`<h2>Étiquettes QR</h2>
    <p class="hint">Chaque étiquette porte un QR qui ouvre la fiche de la bobine sur ton téléphone (appareil photo du téléphone, puis le lien). Format 50 × 30 mm pour une imprimante d'étiquettes, ou planche A4 à découper.</p>
    <div class="row"><label class="lbl">Format <select class="field" id="lb-f">${[["50x30", "Étiquette 50 × 30 mm"], ["40x30", "Étiquette 40 × 30 mm"], ["62x29", "Brother 62 × 29 mm"], ["a4", "Planche A4 (70 × 37 mm)"]].map(([k, l]) => `<option value="${k}" ${k === fmt ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <button class="btn sm" id="lb-all">Tout cocher</button><button class="btn sm" id="lb-none">Tout décocher</button></div>
    <div class="lblist">${list.map(sp => `<label class="switch lbitem"><input type="checkbox" value="${sp.id}" ${on.has(sp.id) ? "checked" : ""}>${spoolSwatch(sp, 18)} n°${sp.id} · ${esc(spoolTitle(sp))} <span class="muted">${esc(spoolSub(sp))}</span></label>`).join("") || `<p class="muted">Aucune bobine.</p>`}</div>
    <div class="row"><button class="btn primary" id="lb-go">Ouvrir la planche à imprimer</button></div>`, m => {
    $("#lb-all", m).onclick = () => $$(".lblist input", m).forEach(i => { i.checked = true; });
    $("#lb-none", m).onclick = () => $$(".lblist input", m).forEach(i => { i.checked = false; });
    $("#lb-go", m).onclick = () => {
      const ids = $$(".lblist input", m).filter(i => i.checked).map(i => i.value);
      if (!ids.length) return toast("Coche au moins une bobine");
      const f = $("#lb-f", m).value;
      try { localStorage.setItem("vigie.labelFmt", f); } catch { /* ignoré */ }
      window.open(`/labels?ids=${ids.join(",")}&fmt=${f}`, "_blank");
    };
  });
}

// ---------- séchage ----------
function dryDialog(id) {
  const sp = S.stock.spools.find(x => x.id === id); if (!sp) return;
  const [t, h] = (S.stock.dry_temps || {})[sp.material] || [55, 6];
  modal(`<h2>Séchage de la bobine n°${sp.id}</h2><p>${esc(spoolTitle(sp))}</p>
    <div class="form-grid"><label class="lbl">Température (°C) <input class="field mono" id="dr-t" type="number" value="${t}"></label>
      <label class="lbl">Durée (h) <input class="field mono" id="dr-h" type="number" step="0.5" value="${h}"></label></div>
    <p class="hint">Valeurs habituelles pour le ${esc(sp.material)}. Vigie retient la date et te prévient quand la matière risque d'avoir repris l'humidité.</p>
    <div class="row"><button class="btn primary" id="dr-s">Enregistrer le séchage</button></div>`, m => {
    $("#dr-s", m).onclick = async () => {
      const ok = await act(() => api(`/api/stock/${id}/dry`, { body: { temp: $("#dr-t", m).value, hours: $("#dr-h", m).value } }), "Séchage enregistré");
      if (ok) { closeModal(); await refreshStock(); if (S.route.startsWith("stock")) renderStock(); else if (S.route.startsWith("s/")) renderSpoolPage(id); }
    };
  });
}

// ---------- photo d'étiquette / scan ----------
async function scanPhoto(file) {
  const wait = modal(`<h2>Lecture de la photo…</h2><p class="muted">Codes-barres, QR et texte de l'étiquette (quelques secondes sur le serveur).</p>`);
  const fd = new FormData(); fd.append("file", file);
  let r;
  try {
    const resp = await fetch("/api/stock/scan", { method: "POST", body: fd });
    r = await resp.json(); if (!resp.ok) throw new Error(r.detail || "Erreur");
  } catch (e) { closeModal(); return toast("Photo illisible", e.message, "var(--s-error)"); }
  wait.remove();
  await refreshStock();
  if (r.kind === "spool") { closeModal(); location.hash = `#/s/${r.spool.id}`; return; }
  if (r.kind === "product") {
    const pr = r.product;
    return spoolDialog(null, { material: pr.material, brand: pr.brand, ref: pr.ref, colors: pr.colors, color_name: pr.color_name,
      special: pr.special, effect: pr.effect, net_g: pr.net_g, tare_g: pr.tare_g, price: pr.price, product_id: pr.id }, r);
  }
  spoolDialog(null, { ...r.guess, ean: r.ean }, r);
}

// ---------- catalogue ----------
function catalogDialog() {
  const list = S.stock.products || [];
  modal(`<h2>Mon catalogue de bobines</h2>
    <p class="hint">Une référence par produit (marque, gamme, couleur). Elle se remplit quand tu ajoutes une bobine par photo d'étiquette (avec son code-barres) ou en cochant « Enregistrer dans mon catalogue ».</p>
    <div class="stack">${list.map(pr => `<div class="list-row">${spoolSwatch(pr, 26)}<div class="grow"><b>${esc(pr.brand || "?")} · ${esc(pr.material)} ${esc(pr.ref || "")} · ${esc(pr.color_name || "")}</b>
      <span class="hint">${pr.ean ? `EAN ${esc(pr.ean)} · ` : ""}${fmtKg(pr.net_g)}${pr.price != null ? ` · ${pr.price} €` : ""}${pr.tare_g ? ` · bobine vide ${pr.tare_g} g` : ""}${pr.nozzle_min ? ` · buse ${pr.nozzle_min}–${pr.nozzle_max} °C` : ""} · ${pr.count} en stock</span></div>
      <button class="btn sm primary" data-padd="${pr.id}">+ bobines</button><button class="btn sm" data-pedit="${pr.id}">Modifier</button><span data-pdw="${pr.id}"><button class="btn sm danger" data-pdel="${pr.id}">Retirer</button></span></div>`).join("")
      || `<p class="muted">Catalogue vide pour l'instant.</p>`}</div>`, m => {
    $$("[data-padd]", m).forEach(b => b.onclick = () => {
      const pr = list.find(x => x.id === +b.dataset.padd);
      spoolDialog(null, { material: pr.material, brand: pr.brand, ref: pr.ref, colors: pr.colors, color_name: pr.color_name, special: pr.special,
        effect: pr.effect, net_g: pr.net_g, tare_g: pr.tare_g, price: pr.price, product_id: pr.id });
    });
    $$("[data-pedit]", m).forEach(b => b.onclick = () => productDialog(list.find(x => x.id === +b.dataset.pedit)));
    $$("[data-pdel]", m).forEach(b => b.onclick = () => {
      const w = $(`[data-pdw="${b.dataset.pdel}"]`, m);
      w.innerHTML = `<button class="btn sm danger solid">Confirmer</button>`;
      w.firstChild.onclick = async () => { if (await act(() => api(`/api/catalog/${b.dataset.pdel}`, { method: "DELETE" }), "Référence retirée")) { await refreshStock(); catalogDialog(); } };
    });
  });
}

function productDialog(pr) {
  const f = (id, label, val, type = "text", extra = "") => `<label class="lbl">${label} <input class="field ${type === "number" ? "mono" : ""}" id="pd-${id}" type="${type}" value="${esc(val ?? "")}" ${extra}></label>`;
  modal(`<h2>Référence du catalogue</h2>
    <div class="form-grid">${f("brand", "Fabricant", pr.brand)}${f("ref", "Gamme / nom", pr.ref)}${f("material", "Matière", pr.material)}${f("cn", "Nom de la couleur", pr.color_name)}
      <label class="lbl">Couleur <input type="color" id="pd-col" value="${esc((pr.color || "#ffffff").toLowerCase())}"></label>
      ${f("ean", "Code-barres (EAN)", pr.ean, "text", 'inputmode="numeric"')}${f("net", "Filament (g)", pr.net_g, "number")}${f("tare", "Bobine vide (g)", pr.tare_g, "number")}${f("price", "Prix (€)", pr.price, "number", 'step="0.01"')}
      ${f("nmin", "Buse min (°C)", pr.nozzle_min, "number")}${f("nmax", "Buse max (°C)", pr.nozzle_max, "number")}${f("bmin", "Plateau min (°C)", pr.bed_min, "number")}${f("bmax", "Plateau max (°C)", pr.bed_max, "number")}</div>
    <div class="row"><button class="btn primary" id="pd-s">Enregistrer</button><button class="btn" id="pd-c">Retour</button></div>`, m => {
    $("#pd-c", m).onclick = catalogDialog;
    $("#pd-s", m).onclick = async () => {
      const colors = pr.colors && pr.colors.length > 1 ? pr.colors : [$("#pd-col", m).value.toUpperCase()];
      const body = { brand: $("#pd-brand", m).value, ref: $("#pd-ref", m).value, material: $("#pd-material", m).value, color_name: $("#pd-cn", m).value, colors,
        ean: $("#pd-ean", m).value, net_g: $("#pd-net", m).value, tare_g: $("#pd-tare", m).value, price: $("#pd-price", m).value,
        nozzle_min: $("#pd-nmin", m).value, nozzle_max: $("#pd-nmax", m).value, bed_min: $("#pd-bmin", m).value, bed_max: $("#pd-bmax", m).value };
      if (await act(() => api(`/api/catalog/${pr.id}`, { method: "PUT", body }), "Référence enregistrée")) { await refreshStock(); catalogDialog(); }
    };
  });
}

// ---------- fiche d'une bobine (ouverte en scannant son QR) ----------
async function renderSpoolPage(id) {
  let d;
  try { [d] = await Promise.all([api(`/api/stock/${id}`), refreshStock()]); }
  catch (e) { view().innerHTML = `<div class="panel"><p class="err">${esc(e.message)}</p><a class="btn" href="#/stock">Retour au stock</a></div>`; return; }
  if (!S.route.startsWith("s/")) return;
  const sp = d.spool;
  const pct = sp.percent == null ? null : Math.max(0, Math.min(100, sp.percent));
  const kinds = { create: "Ajoutée", print: "Impression", weigh: "Pesée", adjust: "Correction", move: "Déplacée", load: "Chargée", empty: "Terminée", dry: "Séchée" };
  view().innerHTML = `<div class="spage">
    <div class="toolbar"><a class="btn" href="#/stock">← Stock</a><h2 class="grow">Bobine n°${sp.id}</h2></div>
    <div class="panel spcard big">
      <div class="row">${spoolSwatch(sp, 64)}<div class="grow"><b class="sptitle">${esc(spoolTitle(sp))}</b><span class="hint">${esc(spoolSub(sp))}</span></div></div>
      <div class="spbar"><i style="width:${pct ?? 0}%;${pct != null && pct < 15 ? "background:var(--s-error)" : ""}"></i></div>
      <div class="kv"><span>Restant</span><b>${fmtKg(sp.remaining_g)}${pct != null ? ` · ${pct} %` : ""}</b></div>
      <div class="kv"><span>Emplacement</span><b>${esc(sp.location)}</b></div>
      ${sp.price != null ? `<div class="kv"><span>Prix</span><b>${sp.price.toFixed(2).replace(".", ",")} €</b></div>` : ""}
      ${sp.dry_alert ? `<span class="warn">💧 ${esc(sp.dry_alert)}</span>` : sp.dried_at ? `<span class="hint">Séchée le ${fmtDate(sp.dried_at)}</span>` : ""}
      <div class="bigbtns"><button class="btn primary" id="sg-w">Peser</button><button class="btn" id="sg-m">Ranger / charger</button>
        <button class="btn" id="sg-d">Séchée</button><button class="btn" id="sg-e">Fiche</button><button class="btn" id="sg-l">Étiquette</button></div>
    </div>
    <div class="panel"><h3>Historique</h3>${d.history.map(h => `<div class="list-row"><span class="mono">${fmtDate(h.ts)}</span><span class="grow">${esc(kinds[h.kind] || h.kind)}${h.note ? ` · ${esc(h.note)}` : ""}</span>
      ${h.grams != null && h.kind === "print" ? `<span class="mono">${h.grams} g${h.cost ? ` · ${h.cost.toFixed(2).replace(".", ",")} €` : ""}</span>` : ""}${h.remaining != null ? `<span class="mono muted">→ ${fmtKg(h.remaining)}</span>` : ""}</div>`).join("") || `<p class="muted">—</p>`}</div></div>`;
  $("#sg-w").onclick = () => weighDialog(id);
  $("#sg-m").onclick = () => moveDialog(id);
  $("#sg-d").onclick = () => dryDialog(id);
  $("#sg-e").onclick = () => spoolDialog(id);
  $("#sg-l").onclick = () => labelsDialog([id]);
}
