/* Vigie 2.0 — File, Historique et panneau « Ajouter un fichier ». */
"use strict";

// ---------- File (mode normal) ----------
function queuePage() {
  const waiting = S.queue.filter(i => i.state === "waiting" || i.state === "hold");
  const running = S.queue.filter(i => i.state === "launched" || i.state === "error");
  const done = S.queue.filter(i => i.state === "done");
  const total = waiting.reduce((s, i) => s + ((i.plate_info || {}).time_s || 0) * Math.max(1, i.remaining || 1), 0);
  const sub = waiting.length
    ? `${plural(waiting.length, "travail en attente", "travaux en attente")}, ${fmtDur(total)} d'impression au total.`
    : "Rien en attente.";
  return `<div class="page">
    <div class="hello"><h1>File</h1><p>${esc(sub)}${S.autoDispatch === false ? " Le lancement automatique est coupé." : ""}</p></div>
    <section class="sec"><div class="sec-h"><h2>En attente</h2><span class="n">${waiting.length || ""}</span><span class="grow"></span>
      <span class="muted" style="font-size:12.5px">Glisse les lignes pour changer l'ordre</span></div>
      ${waiting.length ? queueTable(waiting) : `<div class="empty">Glisse un fichier n'importe où dans la fenêtre pour l'ajouter.</div>`}</section>
    ${running.length ? `<section class="sec"><div class="sec-h"><h2>En cours</h2><span class="n">${running.length}</span></div>${queueTable(running)}</section>` : ""}
    ${done.length ? `<section class="sec"><div class="sec-h"><h2>Terminé ces dernières 24 h</h2><span class="n">${done.length}</span></div>${queueTable(done)}</section>` : ""}
  </div>`;
}
function bindQueuePage() { /* les liaisons communes sont dans bindView */ }

// ---------- Historique ----------
async function loadHistory(force = false) {
  if (!force && S.history && Date.now() - S.historyAt < 30000) return;
  try {
    const lists = await Promise.all(sortedPrinters().map(p =>
      api(`/api/printers/${p.id}/jobs?limit=60`).then(d => d.jobs.map(j => ({ ...j, printer: p.name }))).catch(() => [])));
    S.history = lists.flat().sort((a, b) => (b.ended || b.started) - (a.ended || a.started)).slice(0, 150);
    S.historyAt = Date.now();
  } catch { S.history = S.history || []; }
  render();
}
const RESULT = {
  finished: ["Réussie", "ok"], printing: ["En cours", ""], cancelled: ["Annulée", ""],
  error: ["Échec", "err"], interrupted: ["Interrompue", "wait"],
};
function historyPage() {
  if (!S.history) return `<div class="page"><div class="hello"><h1>Historique</h1><p>Chargement…</p></div></div>`;
  const h = S.history;
  const ok = h.filter(j => j.status === "finished").length;
  const head = isUltra() ? `<h2 class="ut">Historique</h2>`
    : `<div class="hello"><h1>Historique</h1><p>${h.length ? `${h.length >= 150 ? "Les 150 dernières impressions" : plural(h.length, "impression", "impressions")}, ${ok} réussie${ok > 1 ? "s" : ""}.` : "Aucune impression enregistrée pour l'instant."}</p></div>`;
  const rows = h.map(j => {
    const [lab, cls] = RESULT[j.status] || [j.status, ""];
    const dur = j.duration_s ?? (j.ended ? j.ended - j.started : Date.now() / 1000 - j.started);
    return `<tr><td class="c-side nowrap num">${esc(fmtClock(j.ended || j.started))}</td>
      <td class="c-main"><div class="fname">${esc(cleanName(j.name) || "Sans nom")}</div></td>
      <td class="c-hide">${esc(j.printer)}</td><td class="c-hide num nowrap">${esc(fmtDur(dur))}</td>
      <td class="c-full"><span class="tag ${cls}">${esc(lab)}</span></td></tr>`;
  }).join("");
  return `<div class="page">${head}<section class="sec" ${isUltra() ? `style="margin-top:0"` : ""}>
    ${h.length ? `<table class="tbl"><thead><tr><th style="width:150px">Terminé</th><th>Fichier</th><th style="width:170px">Machine</th><th style="width:100px">Durée</th><th style="width:110px">Résultat</th></tr></thead><tbody>${rows}</tbody></table>` : ""}
  </section></div>`;
}

// ---------- Ajouter un fichier ----------
const PRINTABLE = /\.(gcode|3mf)$/i;
const MODEL_ONLY = /\.(stl|step|stp|obj)$/i;
const norm = s => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");

function openAddPanel(opts = {}) {
  const d = openDrawer("Ajouter un fichier", `<div id="ad"></div>`, `<div id="af"></div>`, { id: "add" });
  const A = { d, file: null, info: null, choice: null, plate: 1 };
  d._A = A;
  if (opts.file) startFile(A, opts.file);
  else if (opts.fid) analyse(A, opts.fid, null);
  else pickStep(A);
}
function pickStep(A) {
  $("#ad", A.d).innerHTML = `<div class="drop" id="ad-drop" role="button" tabindex="0">
      <b>Glisse ton fichier ici</b>ou clique pour le choisir
      <small>G-code ou .3mf déjà tranché</small></div>
    <p class="note">Astuce : tu peux aussi lâcher un fichier n'importe où dans la fenêtre de Vigie.</p>`;
  $("#af", A.d).innerHTML = `<button class="btn primary big" disabled>Ajouter à la file</button>`;
  const drop = $("#ad-drop", A.d), pick = $("#file-pick");
  drop.onclick = () => { pick.value = ""; pick.click(); };
  drop.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); drop.click(); } };
  pick.onchange = () => { if (pick.files[0]) startFile(A, pick.files[0]); };
  drop.ondragover = e => { e.preventDefault(); drop.classList.add("over"); };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = e => { e.preventDefault(); e.stopPropagation(); hideDropzone(); drop.classList.remove("over"); const f = e.dataTransfer.files[0]; if (f) startFile(A, f); };
}
function previewHtml(name, detail, thumbUrl = "") {
  return `<div class="preview"><div class="pv" id="ad-pv" ${thumbUrl ? `style="background-image:url('${thumbUrl}')"` : ""}>${thumbUrl ? "" : ICON.file}</div>
    <div style="min-width:0"><div class="pn">${esc(name)}</div><div class="pd" id="ad-pd">${esc(detail)}</div></div></div>`;
}
const fmtSize = b => b > 1e6 ? `${(b / 1e6).toFixed(1).replace(".", ",")} Mo` : `${Math.max(1, Math.round(b / 1e3))} ko`;

function startFile(A, file) {
  A.file = file;
  const name = cleanName(file.name);
  if (MODEL_ONLY.test(file.name)) {
    if (window.vigieTrancher) return window.vigieTrancher(A, file);   // tranchage intégré (v2/tranche.js) ; sinon, l'ancien message
    $("#ad", A.d).innerHTML = previewHtml(name, `${file.name.split(".").pop().toUpperCase()} · ${fmtSize(file.size)}`) +
      `<div class="why wait">Vigie ne tranche pas encore les modèles 3D. Tranche-le dans OrcaSlicer, puis glisse le G-code (ou le .3mf tranché) ici.
       Le tranchage automatique arrive dans une prochaine version.</div>`;
    $("#af", A.d).innerHTML = `<button class="btn big" id="ad-other">Choisir un autre fichier</button>`;
    $("#ad-other", A.d).onclick = () => pickStep(A);
    return;
  }
  if (!PRINTABLE.test(file.name)) {
    $("#ad", A.d).innerHTML = previewHtml(name, fmtSize(file.size)) + `<div class="why err">Ce type de fichier n'est pas imprimable. Vigie accepte le G-code et le .3mf tranché.</div>`;
    $("#af", A.d).innerHTML = `<button class="btn big" id="ad-other">Choisir un autre fichier</button>`;
    $("#ad-other", A.d).onclick = () => pickStep(A);
    return;
  }
  $("#ad", A.d).innerHTML = previewHtml(name, fmtSize(file.size)) + prepHtml("Envoi au serveur…");
  $("#af", A.d).innerHTML = `<button class="btn primary big" disabled>Ajouter à la file</button>`;
  upload(file, pct => setPrep(A, pct)).then(row => analyse(A, row.id, file)).catch(e => {
    $(".prep", A.d).outerHTML = `<div class="why err">${esc(e.message)}</div>`;
    $("#af", A.d).innerHTML = `<button class="btn big" id="ad-other">Choisir un autre fichier</button>`;
    $("#ad-other", A.d).onclick = () => pickStep(A);
  });
}
function prepHtml(label) {
  return `<div class="prep"><div class="lbl"><span>Vigie prépare le fichier…</span><span class="num" id="ad-pct">${esc(label)}</span></div>
    <div class="track" id="ad-track"><b style="width:0%"></b></div></div>`;
}
function setPrep(A, pct) {
  const t = $("#ad-track", A.d); if (!t) return;
  if (pct == null) { t.classList.add("indet"); $("#ad-pct", A.d).textContent = "Lecture du fichier"; return; }
  $("b", t).style.width = pct + "%"; $("#ad-pct", A.d).textContent = `${pct} %`;
  if (pct >= 100) setPrep(A, null);
}
function upload(file, onPct) {
  return new Promise((resolve, reject) => {
    const fd = new FormData(); fd.append("file", file);
    const x = new XMLHttpRequest();
    x.open("POST", "/api/files");
    x.upload.onprogress = e => { if (e.lengthComputable) onPct(Math.round(e.loaded / e.total * 100)); };
    x.onload = () => {
      let data = null; try { data = JSON.parse(x.responseText); } catch { /* rien */ }
      if (x.status >= 200 && x.status < 300 && data && data.file) resolve(data.file);
      else reject(new Error((data && data.detail) || `Envoi impossible (erreur ${x.status}).`));
    };
    x.onerror = () => reject(new Error("Le serveur ne répond pas."));
    x.send(fd);
  });
}

async function analyse(A, fid, file) {
  if (!$(".prep", A.d)) { $("#ad", A.d).innerHTML = previewHtml("…", "") + prepHtml(""); }
  setPrep(A, null);
  try { A.info = await api(`/api/files/${fid}`); }
  catch (e) { $(".prep", A.d).outerHTML = `<div class="why err">${esc(e.message)}</div>`; return; }
  const f = A.info.file;
  const plates = (f.meta.plates || []).filter(p => p.sliced !== false);
  A.plate = (plates[0] || {}).index || 1;
  const thumb = f.thumbs && f.thumbs.includes(A.plate) ? `/api/files/${f.id}/thumb/${A.plate}` : "";
  const meta = [f.ext === "3mf" ? "3MF" : "G-code", file ? fmtSize(file.size) : (f.size ? fmtSize(f.size) : ""),
    (plates[0] || {}).printer_model ? `tranché pour ${(plates[0] || {}).printer_model}` : ""].filter(Boolean).join(" · ");
  if (!plates.length) {
    if (file && window.vigieTrancher) { api(`/api/files/${f.id}`, { method: "DELETE" }).catch(() => {}); return window.vigieTrancher(A, file); }   // 3MF non tranché : tranchage intégré
    $("#ad", A.d).innerHTML = previewHtml(cleanName(f.name), meta, thumb) +
      `<div class="why wait">Ce projet n'est pas tranché. Tranche-le dans OrcaSlicer ou Bambu Studio, puis renvoie le fichier.</div>`;
    $("#af", A.d).innerHTML = `<button class="btn big" id="ad-other">Choisir un autre fichier</button>`;
    $("#ad-other", A.d).onclick = () => pickStep(A);
    return;
  }
  A.choice = bestMachine(A);
  drawResult(A, previewHtml(cleanName(f.name), meta, thumb));
}

/** Machines possibles pour la plaque choisie, la meilleure en premier : toutes les couleurs chargées, puis libre le plus tôt. */
function rankMachines(A) {
  const f = A.info.file, plate = (f.meta.plates || []).find(p => p.index === A.plate) || {};
  const want = norm(plate.printer_model || f.meta.printer_model);
  const list = A.info.compat.map(c => {
    const pr = S.printers.get(c.printer_id) || { name: c.name, online: false };
    const row = c.plates.find(x => x.plate === A.plate) || {};
    const nameMatch = !!want && (norm(pr.name).includes(want) || want.includes(norm(pr.name)) || norm(pr.model).includes(want));
    return { id: c.printer_id, name: c.name, p: pr, ok: !!row.ok, fok: !!row.filament_ok, why: row.why || "", problems: row.problems || [],
      mapping: row.mapping || [], free: freeAt(c.printer_id), nameMatch };
  });
  const anyName = list.some(m => m.ok && m.nameMatch);
  for (const m of list) m.score = (m.ok ? 0 : 4) + (m.fok ? 0 : 2) + (anyName && !m.nameMatch ? 1 : 0) + (m.p.online ? 0 : 8);
  return list.sort((a, b) => (a.score - b.score) || (a.free - b.free));
}
function bestMachine(A) { const r = rankMachines(A); return r.length && r[0].ok ? r[0].id : "auto"; }

function freeLabel(t) {
  const now = Date.now() / 1000;
  if (!isFinite(t)) return "hors ligne";
  return t - now < 120 ? "libre maintenant" : `libre vers ${fmtClock(t)}`;
}
function drawResult(A, preview) {
  const f = A.info.file, plates = (f.meta.plates || []).filter(p => p.sliced !== false);
  const plate = plates.find(p => p.index === A.plate) || plates[0];
  const ranked = rankMachines(A);
  const m = ranked.find(x => x.id === A.choice);
  const now = Date.now() / 1000;
  const startAt = m ? Math.max(now, m.free) : Math.min(...ranked.filter(x => x.ok).map(x => x.free), Infinity);
  const ready = isFinite(startAt) ? startAt + (plate.time_s || 0) + 240 : null;
  const grams = plate.weight_g != null ? `${Math.round(plate.weight_g)} g` : "—";
  const opts = ranked.map(x => `<option value="${x.id}" ${x.id === A.choice ? "selected" : ""} ${x.ok ? "" : "disabled"}>${esc(x.name)} · ${esc(x.ok ? (x.fok ? freeLabel(x.free) : "bobine à charger") : "incompatible")}</option>`);
  opts.push(`<option value="auto" ${A.choice === "auto" ? "selected" : ""}>Automatique (la première compatible et libre)</option>`);
  const mapping = m ? (m.fok ? m.mapping : []) : [];
  const fils = (plate.filaments || []).filter(x => x.grams == null || x.grams > 0);
  const mapHtml = mapping.length
    ? `<div class="map">${mapping.map((line, i) => `<div><i class="fil" style="background:${esc((fils[i] || {}).color || "#ccc")}"></i>${esc(line.replace(/ \(([^)]*)\)$/, ""))}</div>`).join("")}</div>`
    : fils.length ? `<div class="map">${fils.map(x => `<div><i class="fil" style="background:${esc(x.color)}"></i>${esc(`${x.type} ${colorName(x.color)}`)}${m && !m.fok ? ` <span class="muted">· à charger</span>` : ""}</div>`).join("")}</div>`
    : `<span class="muted">—</span>`;

  $("#ad", A.d).innerHTML = preview + `
    <div class="figs">
      <div class="fig"><b>${esc(fmtDur(plate.time_s))}</b><span>Durée</span></div>
      <div class="fig"><b>${esc(grams)}</b><span>Filament</span></div>
      <div class="fig accent"><b>${ready ? esc(fmtClock(ready).replace(/^demain /, "")) : "—"}</b><span>Prêt vers${ready && fmtClock(ready).startsWith("demain") ? " · demain" : ""}</span></div>
    </div>
    <div class="kv">
      <div><span class="k">Machine</span><span class="v"><select class="sel" id="ad-m">${opts.join("")}</select></span></div>
      ${plates.length > 1 ? `<div><span class="k">Plaque</span><span class="v"><select class="sel" id="ad-plate">${plates.map(p => `<option value="${p.index}" ${p.index === A.plate ? "selected" : ""}>Plaque ${p.index}${p.name ? ` · ${esc(p.name)}` : ""} · ${esc(fmtDur(p.time_s))}</option>`).join("")}</select></span></div>` : ""}
      <div><span class="k">Couleur → tête</span><span class="v">${mapHtml}</span></div>
      <div><span class="k">Qualité</span><span class="v"><select class="sel" disabled title="Le fichier est déjà tranché : la qualité est celle choisie dans le trancheur.">
        <option>Celle du fichier tranché${plate.layers ? ` · ${plate.layers} couches` : ""}</option></select></span></div>
    </div>
    ${whyHtml(A, ranked, m)}`;
  $("#af", A.d).innerHTML = `<button class="btn primary big" id="ad-go">Ajouter à la file</button>`;
  $("#ad-m", A.d).onchange = e => { A.choice = e.target.value === "auto" ? "auto" : +e.target.value; drawResult(A, preview); };
  const ps = $("#ad-plate", A.d);
  if (ps) ps.onchange = e => {
    A.plate = +e.target.value; A.choice = bestMachine(A);
    const thumb = f.thumbs && f.thumbs.includes(A.plate) ? `/api/files/${f.id}/thumb/${A.plate}` : "";
    drawResult(A, preview.replace(/<div class="pv"[^>]*>(?:<svg[\s\S]*?<\/svg>)?<\/div>/, `<div class="pv" ${thumb ? `style="background-image:url('${thumb}')"` : ""}>${thumb ? "" : ICON.file}</div>`));
  };
  $("#ad-go", A.d).onclick = () => submit(A, plate, ready);
}
function whyHtml(A, ranked, m) {
  const plate = (A.info.file.meta.plates || []).find(p => p.index === A.plate) || {};
  const good = ranked.filter(x => x.ok && x.fok && x.p.online);
  if (A.choice === "auto") {
    return good.length ? `<div class="why">Vigie lancera le fichier sur la première machine compatible qui se libère.</div>`
      : `<div class="why wait">Aucune machine n'a toutes les couleurs chargées : le travail attendra qu'une bobine soit chargée.</div>`;
  }
  if (!m) return "";
  if (!m.ok) return `<div class="why err">${esc(m.name)} ne peut pas imprimer ce fichier : ${esc(m.why)}.</div>`;
  if (!m.fok) return `<div class="why wait">${esc(m.name)} n'a pas les bons filaments : ${esc(m.problems[0] || "couleur manquante")}. Le travail attendra que tu charges la bobine.</div>`;
  const others = good.filter(x => x.id !== m.id).length;
  let s = `${m.name} a toutes les couleurs du fichier chargées et sera ${freeLabel(m.free)}.`;
  if (others && good[0] && good[0].id === m.id) s += ` C'est la plus tôt disponible des ${others + 1} machines possibles.`;
  if (m.p.online && !m.p.plate_clear && !["printing", "paused"].includes(m.p.status)) s += ` Pense à vider son plateau : l'impression partira ensuite.`;
  const want = plate.printer_model;
  if (want && !m.nameMatch && ranked.some(x => x.ok && x.nameMatch)) s += ` Attention : le fichier a été tranché pour ${want}.`;
  return `<div class="why">${esc(s)}</div>`;
}
async function submit(A, plate, ready) {
  const btn = $("#ad-go", A.d); btn.disabled = true; btn.textContent = "Ajout…";
  const body = { file_id: A.info.file.id, plate: A.plate, quantity: 1,
    target_type: A.choice === "auto" ? "auto" : "printer", target_value: A.choice === "auto" ? "" : String(A.choice) };
  try {
    await api("/api/queue", { body });
    closeDrawer();
    notify(`${cleanName(A.info.file.name)} est dans la file${ready ? `, prêt vers ${fmtClock(ready)}` : ""}.`);
    scheduleQueue();
  } catch (e) {
    btn.disabled = false; btn.textContent = "Ajouter à la file";
    notify(`Ajout impossible : ${e.message}`, true, 7000);
  }
}

// ---------- un fichier glissé n'importe où dans la fenêtre ----------
let dzEl = null, dzDepth = 0;
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
function hideDropzone() { dzDepth = 0; if (dzEl) { dzEl.remove(); dzEl = null; } }
addEventListener("dragenter", e => {
  if (!hasFiles(e) || !S.user) return;
  dzDepth++;
  if (!dzEl && !$(".drawer[data-id=add] .drop")) {
    dzEl = document.createElement("div"); dzEl.className = "dropzone";
    dzEl.innerHTML = assistDrawer() ? `<div>Lâche pour joindre à la discussion<small>Image, STL, 3MF, STEP ou G-code</small></div>`
      : `<div>Lâche le fichier pour l'ajouter<small>G-code ou .3mf tranché</small></div>`;
    document.body.append(dzEl);
  }
});
addEventListener("dragleave", e => { if (hasFiles(e) && --dzDepth <= 0) hideDropzone(); });
addEventListener("dragover", e => { if (hasFiles(e)) e.preventDefault(); });
addEventListener("drop", e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); hideDropzone();
  if (S.user && assistDrawer()) return assistAttach([...e.dataTransfer.files]);
  const f = e.dataTransfer.files[0];
  if (f && S.user) openAddPanel({ file: f });
});

// Pour essayer le panneau sur un fichier déjà dans la bibliothèque (sans rien envoyer) : vigieEssaiPanneau(113)
window.vigieEssaiPanneau = fid => openAddPanel({ fid });
