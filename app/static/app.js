/* Vigie — interface web (sans dépendance externe, fonctionne hors ligne). */
"use strict";

const S = {
  user: null, version: "", printers: new Map(), configs: [], alarmCount: 0,
  route: "", filterStatus: "", filterRoom: "", search: "",
  ws: null, wsOk: false, timers: [], consoleLog: [],
};
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const view = () => $("#view");

const pref = {
  get(k, d) { try { const v = localStorage.getItem("vigie." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("vigie." + k, JSON.stringify(v)); } catch { /* ignoré */ } },
};

// ---------- utilitaires ----------
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
async function api(path, opts = {}) {
  const init = { method: opts.method || (opts.body !== undefined ? "POST" : "GET"), headers: {} };
  if (opts.body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(opts.body); }
  const r = await fetch(path, init);
  let data = null;
  try { data = await r.json(); } catch { /* pas de JSON */ }
  if (r.status === 401 && !path.startsWith("/api/login") && !path.startsWith("/api/session")) { boot(); throw new Error("Session expirée."); }
  if (!r.ok) throw new Error((data && data.detail) || `Erreur ${r.status}`);
  return data;
}
function toast(title, text = "", color = "") {
  const el = document.createElement("div");
  el.className = "toast";
  if (color) el.style.setProperty("--c", color);
  el.innerHTML = `<b>${esc(title)}</b>${text ? `<span class="muted">${esc(text)}</span>` : ""}`;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), 6000);
}
// Fin d'impression : « Le plateau est-il vide ? » jusqu'à ce que quelqu'un réponde (ou que ce soit validé ailleurs).
function plateAsk(p, jobName = "") {
  if (!p || p.plate_clear || $(`.toast.ask[data-pid="${p.id}"]`)) return;
  const el = document.createElement("div");
  el.className = "toast ask"; el.dataset.pid = p.id;
  el.style.setProperty("--c", "var(--s-finished)");
  el.innerHTML = `<b>${esc(p.name)} · le plateau est-il vide ?</b>${jobName ? `<span class="muted">${esc(jobName)}</span>` : ""}
    <div class="row"><button class="btn sm primary" data-yes>Oui, plateau vide</button><button class="btn sm" data-later>Pas encore</button></div>`;
  $("[data-yes]", el).onclick = async () => {
    $("[data-yes]", el).disabled = true;
    const ok = await act(() => api(`/api/printers/${p.id}/plate_clear`, { body: { clear: true } }), `${p.name} : plateau validé, prête pour le prochain travail`);
    if (ok !== undefined) el.remove(); else $("[data-yes]", el).disabled = false;
  };
  $("[data-later]", el).onclick = () => el.remove();
  $("#toasts").append(el);
}
function plateAskSync(p) {
  const el = $(`.toast.ask[data-pid="${p.id}"]`);
  if (el && (p.plate_clear || p.status === "printing" || p.status === "paused")) el.remove();
}

async function act(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg); return r; }
  catch (e) { toast("Action impossible", e.message, "var(--s-error)"); }
}
const STATUS_LABEL = { printing: "Impression", paused: "En pause", finished: "Terminée", error: "Erreur", idle: "Prête", offline: "Hors ligne" };
const SEV_LABEL = { critical: "Critique", error: "Erreur", warning: "Attention", info: "Info" };
const pill = (status, label) => `<span class="pill st-${status}">${esc(label || STATUS_LABEL[status] || status)}</span>`;

function fmtDur(s) {
  if (s == null || isNaN(s)) return "—";
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h >= 24) return `${Math.floor(h / 24)} j ${h % 24} h`;
  return h ? `${h} h ${String(m).padStart(2, "0")}` : `${m} min`;
}
function fmtEta(s) {
  if (s == null || isNaN(s)) return "—";
  const d = new Date(Date.now() + s * 1000), now = new Date();
  const hm = d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return hm;
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
  if (d.toDateString() === tomorrow.toDateString()) return `demain ${hm}`;
  return d.toLocaleDateString("fr-FR", { weekday: "short", day: "numeric" }) + " " + hm;
}
function fmtDate(ts) {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}
const t1 = v => (v == null ? "—" : Math.round(v));
const COLOR_NAMES = [["blanc", "#FFFFFF"], ["blanc cassé", "#F2EFE6"], ["gris clair", "#C8C8C8"], ["gris", "#8E9089"],
  ["gris foncé", "#4A4A4A"], ["noir", "#111111"], ["rouge", "#D62828"], ["bordeaux", "#7A1E2B"], ["orange", "#F28C28"],
  ["jaune", "#F5D90A"], ["or", "#C9A227"], ["beige", "#D9C3A0"], ["marron", "#6B4226"], ["vert clair", "#8BD45B"],
  ["vert", "#2E9E44"], ["vert foncé", "#1E5631"], ["kaki", "#6B6B3A"], ["turquoise", "#2EC4B6"], ["cyan", "#22B8E0"],
  ["bleu clair", "#7FB7F0"], ["bleu", "#1E6FD9"], ["bleu marine", "#1B2A5C"], ["violet", "#7B3FB5"],
  ["lavande", "#B49DDB"], ["rose", "#F28BB6"], ["magenta", "#D1288C"], ["argent", "#A8A9AD"]];
function rgbOf(h) { h = String(h || "").replace("#", ""); if (h.length < 6) return null; const n = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)); return n.some(isNaN) ? null : n; }
function colorDist(a, b) {
  const x = rgbOf(a), y = rgbOf(b); if (!x || !y) return 0;
  const rm = (x[0] + y[0]) / 2, dr = x[0] - y[0], dg = x[1] - y[1], db = x[2] - y[2];
  return Math.sqrt((2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db) / 3;
}
function colorName(hex) {
  if (!rgbOf(hex)) return "";
  const mine = (S.customColors || []).filter(c => colorDist(c.hex, hex) <= 12);
  if (mine.length) return mine.reduce((b, c) => colorDist(c.hex, hex) < colorDist(b.hex, hex) ? c : b).name;
  return COLOR_NAMES.reduce((b, c) => colorDist(c[1], hex) < colorDist(b[1], hex) ? c : b)[0];
}
const colorLabel = hex => { const n = colorName(hex); return rgbOf(hex) ? `${n.charAt(0).toUpperCase() + n.slice(1)} · ${String(hex).toUpperCase()}` : ""; };
const sortedPrinters = () => [...S.printers.values()].sort((a, b) => (a.sort_order - b.sort_order) || (a.id - b.id));
function clearTimers() { S.timers.forEach(t => clearInterval(t)); S.timers = []; S.liveToken = null; }
function every(ms, fn) { S.timers.push(setInterval(fn, ms)); }

// ---------- démarrage, connexion ----------
async function boot() {
  clearTimers();
  if (S.ws) { S.ws.onclose = null; S.ws.close(); S.ws = null; }
  let s;
  try { s = await api("/api/session"); } catch { s = { user: null }; }
  if (s.setup) return renderAuth(true);
  if (!s.user) return renderAuth(false);
  S.user = s.user; S.version = s.version || "";
  $("#topbar").hidden = false;
  try { S.customColors = (await api("/api/colors")).colors; } catch { S.customColors = []; }
  await refreshPrinters();
  refreshStock();
  refreshAlarmCount();
  connectWs();
  route();
}

function renderAuth(setup) {
  $("#topbar").hidden = true;
  view().innerHTML = `
    <div class="auth"><form class="panel" id="auth-form">
      <h1>${$(".brand svg").outerHTML} Vigie</h1>
      <p class="muted">${setup ? "Première ouverture : crée le compte administrateur." : "Connecte-toi pour accéder à ta ferme."}</p>
      <label class="lbl">Nom d'utilisateur <input class="field" id="u" autocomplete="username" required></label>
      <label class="lbl">Mot de passe <input class="field" id="p" type="password" autocomplete="${setup ? "new-password" : "current-password"}" minlength="${setup ? 8 : 1}" required></label>
      ${setup ? `<p class="hint">8 caractères minimum.</p>` : ""}
      <p class="err" id="auth-err" hidden></p>
      <button class="btn primary" type="submit">${setup ? "Créer le compte" : "Se connecter"}</button>
    </form></div>`;
  $("#auth-form").onsubmit = async e => {
    e.preventDefault();
    try {
      await api(setup ? "/api/setup" : "/api/login", { body: { username: $("#u").value, password: $("#p").value } });
      boot();
    } catch (err) { const el = $("#auth-err"); el.textContent = err.message; el.hidden = false; }
  };
  $("#u").focus();
}

async function refreshPrinters() {
  const d = await api("/api/printers");
  S.printers = new Map(d.printers.map(p => [p.id, p]));
  S.configs = d.configs;
}
async function refreshAlarmCount() {
  try {
    const d = await api("/api/alarms?active=1&limit=500");
    S.alarmCount = d.alarms.length;
  } catch { /* ignoré */ }
  const b = $("#alarm-badge");
  b.textContent = S.alarmCount; b.hidden = !S.alarmCount;
}

function connectWs() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  S.ws = ws;
  ws.onopen = () => { S.wsOk = true; $("#conn").className = "conn ok"; $("#conn").title = "Temps réel connecté"; };
  ws.onclose = ev => {
    S.wsOk = false; $("#conn").className = "conn"; $("#conn").title = "Temps réel déconnecté, reconnexion…";
    if (ev.code === 4401) return boot();
    setTimeout(() => { if (S.ws === ws) connectWs(); }, 3000);
  };
  ws.onmessage = ev => onMessage(JSON.parse(ev.data));
  const ping = setInterval(() => { if (ws.readyState === 1) ws.send("ping"); else if (ws.readyState > 1) clearInterval(ping); }, 25000);
}

function onMessage(m) {
  if (m.type === "hello") {
    m.printers.forEach(p => S.printers.set(p.id, p)); updateView();
    m.printers.filter(p => p.online && p.status === "finished" && !p.plate_clear).forEach(p => plateAsk(p));
  }
  else if (m.type === "state") {
    const prev = S.printers.get(m.printer.id);
    S.printers.set(m.printer.id, m.printer);
    plateAskSync(m.printer);
    updateView(m.printer.id, prev);
  } else if (m.type === "removed") { S.printers.delete(m.printer_id); updateView(); }
  else if (m.type === "alarm") {
    const a = m.alarm;
    if (a.severity !== "info") toast(`${a.printer_name} · ${SEV_LABEL[a.severity] || ""}`, a.message, `var(--sev-${a.severity})`);
    refreshAlarmCount(); if (S.route.startsWith("alarms")) renderAlarms();
  } else if (m.type === "alarm_cleared") { refreshAlarmCount(); if (S.route.startsWith("alarms")) renderAlarms(); }
  else if (m.type === "job") {
    const p = S.printers.get(m.printer_id);
    const lab = { finished: "Impression terminée", error: "Impression échouée", cancelled: "Impression annulée" }[m.status];
    if (p && lab) toast(`${p.name} · ${lab}`, m.name, m.status === "finished" ? "var(--s-finished)" : "var(--s-error)");
    if (p && lab) plateAsk({ ...p, plate_clear: 0 }, m.name);
  } else if (m.type === "stock") {
    clearTimeout(S.stockT);
    S.stockT = setTimeout(async () => {
      await refreshStock();
      if (S.route.startsWith("stock") && !$(".modal-wrap")) renderStock();
      else if (S.route.startsWith("s/") && !$(".modal-wrap")) renderSpoolPage(+S.route.slice(2));
      else if (S.route.startsWith("p/")) updatePrinter(+S.route.slice(2));
    }, 300);
  } else if (m.type === "load_needed") {
    if (!$(".modal-wrap")) loadPlanModal(m.queue_id);
    else toast("Bobines à charger", `${m.name} : aucune imprimante n'a les bons filaments. Production → « Que charger ? »`, "var(--s-paused)");
  } else if (m.type === "rfid") {
    toast("Bobine RFID", m.message, "var(--accent)");
  } else if (m.type === "spool_low") {
    toast("Bobine presque vide", `n°${m.spool.id} · ${spoolTitle(m.spool)} · ${fmtKg(m.spool.remaining_g)} restants`, "var(--s-paused)");
  } else if (m.type === "colors") {
    S.customColors = m.colors; updateView();
  } else if (m.type === "queue") {
    if (S.route.startsWith("production")) scheduleProdRefresh();
  } else if (m.type === "files") {
    if (S.route.startsWith("files")) renderFiles(true);
  } else if (m.type === "received") {
    toast(`Reçu du ${m.source}`, `${m.name}${m.queued ? ` · ${m.queued} travail ajouté à la file` : " · rangé dans les fichiers"}`, "var(--accent)");
  } else if (m.type === "dispatched") {
    const p = S.printers.get(m.printer_id);
    toast(`${p ? p.name : "Imprimante"} · travail lancé`, m.name, "var(--s-printing)");
  } else if (m.type === "dispatch_error") {
    const p = S.printers.get(m.printer_id);
    toast(`${p ? p.name : "Imprimante"} · envoi impossible`, `${m.message} L'imprimante est retirée de la file en attendant.`, "var(--s-error)");
  } else if (m.type === "console") {
    if (S.route === `p/${m.printer_id}`) appendConsole(m.entry);
  }
}

// ---------- routeur ----------
window.addEventListener("hashchange", route);
function route() {
  if (!S.user) return;
  clearTimers();
  S.route = location.hash.replace(/^#\/?/, "");
  const tab = S.route.startsWith("s/") ? "stock" : ["cameras", "alarms", "settings", "production", "files", "stock"].find(t => S.route.startsWith(t)) || "dash";
  $$("#tabs a").forEach(a => a.classList.toggle("on", a.dataset.tab === tab));
  window.scrollTo(0, 0);
  if (S.route.startsWith("p/")) renderPrinter(+S.route.slice(2));
  else if (S.route.startsWith("s/")) renderSpoolPage(+S.route.slice(2));
  else if (tab === "cameras") renderCameras();
  else if (tab === "production") { renderProduction(); every(30000, () => renderProduction(true)); }
  else if (tab === "files") renderFiles();
  else if (tab === "stock") renderStock();
  else if (tab === "alarms") renderAlarms();
  else if (tab === "settings") renderSettings();
  else { renderDash(); every(15000, refreshCardImages); }
}
function updateView(pid, prev) {
  if (S.route === "" ) {
    if (pid && $(`.card[data-id="${pid}"]`) && prev && sameGrouping(prev, S.printers.get(pid))) updateCard(pid);
    else renderDash();
  } else if (pid && S.route === `p/${pid}`) updatePrinter(pid);
  else if (S.route.startsWith("cameras")) updateWallCaptions();
}
const sameGrouping = (a, b) => a.room === b.room && a.status === b.status && a.sort_order === b.sort_order && a.name === b.name;

// ---------- tableau de bord ----------
function renderDash() {
  const all = sortedPrinters();
  if (!all.length) {
    view().innerHTML = `<div class="empty-state panel"><h2>Aucune imprimante pour l'instant</h2>
      <p>Ajoute tes imprimantes ou laisse Vigie les trouver sur le réseau.</p>
      <div class="row"><a class="btn primary" href="#/settings/add">Ajouter une imprimante</a></div></div>`;
    return;
  }
  const counts = {};
  all.forEach(p => counts[p.status] = (counts[p.status] || 0) + 1);
  const rooms = [...new Set(all.map(p => p.room || ""))].sort();
  const q = S.search.toLowerCase();
  const shown = all.filter(p => (!S.filterStatus || p.status === S.filterStatus) && (!S.filterRoom || (p.room || "") === S.filterRoom)
    && (!q || `${p.name} ${p.model} ${p.tags.join(" ")} ${p.job?.name || ""}`.toLowerCase().includes(q)));
  const groups = new Map();
  shown.forEach(p => { const r = p.room || ""; if (!groups.has(r)) groups.set(r, []); groups.get(r).push(p); });

  const chips = ["printing", "paused", "finished", "error", "idle", "offline"].filter(s => counts[s]).map(s =>
    `<button class="chip st-${s} ${S.filterStatus === s ? "on" : ""}" data-status="${s}"><i></i>${STATUS_LABEL[s]} <b>${counts[s]}</b></button>`).join("");

  view().innerHTML = `
    <div class="summary">${chips}</div>
    <div class="toolbar">
      <input class="field grow" id="search" placeholder="Rechercher une imprimante, un fichier…" value="${esc(S.search)}" style="max-width:340px">
      ${rooms.length > 1 ? `<select class="field" id="room-filter"><option value="">Toutes les salles</option>
        ${rooms.map(r => `<option value="${esc(r)}" ${r === S.filterRoom ? "selected" : ""}>${esc(r || "Sans salle")}</option>`).join("")}</select>` : ""}
      <label class="switch"><input type="checkbox" id="cam-toggle" ${pref.get("cardCams", true) ? "checked" : ""}> Images caméra</label>
    </div>
    ${[...groups.entries()].map(([room, list]) => `
      ${groups.size > 1 || room ? `<div class="room-head"><h2>${esc(room || "Sans salle")}</h2><span class="count">${list.length}</span>
        <div class="row">
          <button class="btn sm" data-bulk="pause" data-room="${esc(room)}">Tout mettre en pause</button>
          <button class="btn sm" data-bulk="resume" data-room="${esc(room)}">Tout reprendre</button>
        </div></div>` : ""}
      <div class="grid" data-room="${esc(room)}">${list.map(cardHtml).join("")}</div>`).join("")}
    ${!shown.length ? `<p class="muted">Aucune imprimante ne correspond au filtre.</p>` : ""}`;

  $$(".chip").forEach(b => b.onclick = () => { S.filterStatus = S.filterStatus === b.dataset.status ? "" : b.dataset.status; renderDash(); });
  const sr = $("#search");
  sr.oninput = () => { S.search = sr.value; const pos = sr.selectionStart; renderDash(); const n = $("#search"); n.focus(); n.setSelectionRange(pos, pos); };
  const rf = $("#room-filter"); if (rf) rf.onchange = () => { S.filterRoom = rf.value; renderDash(); };
  $("#cam-toggle").onchange = e => { pref.set("cardCams", e.target.checked); renderDash(); };
  $$("[data-bulk]").forEach(b => b.onclick = async () => {
    const ids = sortedPrinters().filter(p => (p.room || "") === b.dataset.room).map(p => p.id);
    const r = await act(() => api("/api/command", { body: { action: b.dataset.bulk, ids } }));
    if (r) { const ko = Object.values(r.results).filter(v => v !== "ok").length; toast(ko ? `${ko} imprimante(s) n'ont pas répondu` : "Commande envoyée à la salle"); }
  });
  bindCards();
  refreshCardImages();
}

function cardMedia(p) {
  const showCam = pref.get("cardCams", true) && p.camera?.type !== "none" && p.online;
  if (showCam) return `<img data-snap="${p.id}" alt="" loading="lazy">`;
  if (p.run?.file_id) return `<img src="/api/files/${p.run.file_id}/thumb/${p.run.plate}" alt="">`;
  if (p.job?.thumbnail) return `<img src="/api/printers/${p.id}/thumbnail?f=${encodeURIComponent(p.job.name)}" alt="">`;
  return `<div class="ph">${p.online ? (p.camera?.type === "none" ? "Pas de caméra" : "Images caméra désactivées") : "Hors ligne"}</div>`;
}
function cardHtml(p) {
  const j = p.job || {};
  const prog = j.progress ?? 0;
  const active = p.status === "printing" || p.status === "paused";
  const alarm = p.alarms?.length ? `<span class="pill sev-${p.alarms[0].severity} alarm-flag" style="--c:var(--sev-${p.alarms[0].severity})">${p.alarms.length} alarme${p.alarms.length > 1 ? "s" : ""}</span>` : "";
  const temps = (p.temps || []).filter(t => t.current != null).slice(0, 3)
    .map(t => `<span>${esc(t.label)} <b>${t1(t.current)}°</b>${t.target ? `<span class="muted">/${t1(t.target)}</span>` : ""}</span>`).join("");
  const slots = (p.slots || []).slice(0, 8).map(s => `<span class="dot ${s.active ? "active" : ""} ${s.empty ? "empty" : ""}" style="--col:${s.color || "transparent"}" title="${esc(s.label)} ${esc(s.type)}"></span>`).join("");
  return `<article class="card" data-id="${p.id}" draggable="true" tabindex="0">
    <div class="card-head"><span class="grip" title="Glisser pour réordonner">⋮⋮</span>
      <div class="name">${esc(p.name)}<div class="model">${esc(p.model || p.kind)}</div></div>${pill(p.status, p.status === "printing" || p.status === "offline" ? null : p.detail)}</div>
    <div class="media">${cardMedia(p)}${alarm}</div>
    <div class="bar st-${p.status}" style="--c:var(--s-${p.status})"><i style="width:${active || p.status === "finished" ? prog : 0}%"></i></div>
    <div class="card-body">
      ${j.name ? `<div class="job-name" title="${esc(j.name)}">${esc(j.name)}</div>
        <div class="kv"><span>${j.progress != null ? `<b>${prog}%</b>` : ""} ${j.layer != null && j.total_layers ? `· couche ${j.layer}/${j.total_layers}` : ""}</span>
        <span>${active && j.remaining_s != null ? `<b>${fmtDur(j.remaining_s)}</b> · fin ${fmtEta(j.remaining_s)}` : ""}</span></div>`
      : `<div class="offline-note">${p.online ? "Aucune impression en cours" : esc(p.detail || "Hors ligne")}</div>`}
      ${temps ? `<div class="temps-line">${temps}</div>` : ""}
      ${plateRow(p)}
      ${slots || active ? `<div class="row" style="justify-content:space-between"><div class="dots">${slots}</div>
        <div class="card-actions">${p.status === "printing" ? `<button class="btn sm" data-q="pause">Pause</button>` : ""}${p.status === "paused" ? `<button class="btn sm primary" data-q="resume">Reprendre</button>` : ""}</div></div>` : ""}
    </div></article>`;
}
function updateCard(pid) {
  const el = $(`.card[data-id="${pid}"]`); if (!el) return;
  const img = el.querySelector("img[data-snap]");
  const tmp = document.createElement("div"); tmp.innerHTML = cardHtml(S.printers.get(pid));
  const fresh = tmp.firstElementChild;
  const fimg = fresh.querySelector("img[data-snap]");
  if (img && fimg) fimg.replaceWith(img);   // garde l'image déjà chargée
  el.replaceWith(fresh);
  bindCards([fresh]);
  if (!img && fimg) refreshCardImages();
}
function bindCards(cards = $$(".card")) {
  cards.forEach(c => {
    c.onclick = e => { if (e.target.closest("button")) return; location.hash = `#/p/${c.dataset.id}`; };
    c.onkeydown = e => { if (e.key === "Enter") location.hash = `#/p/${c.dataset.id}`; };
    $$("[data-q]", c).forEach(b => b.onclick = () => { b.disabled = true; b.textContent = "…"; act(() => api(`/api/printers/${c.dataset.id}/command`, { body: { action: b.dataset.q } }), b.dataset.q === "pause" ? "Pause envoyée" : "Reprise envoyée"); });
    bindPlateButtons(c);
    c.ondragstart = e => { c.classList.add("dragging"); e.dataTransfer.setData("text/plain", c.dataset.id); };
    c.ondragend = () => c.classList.remove("dragging");
    c.ondragover = e => { e.preventDefault(); c.classList.add("drop"); };
    c.ondragleave = () => c.classList.remove("drop");
    c.ondrop = e => {
      e.preventDefault(); c.classList.remove("drop");
      const from = +e.dataTransfer.getData("text/plain"), to = +c.dataset.id;
      if (!from || from === to) return;
      const ids = sortedPrinters().map(p => p.id).filter(id => id !== from);
      ids.splice(ids.indexOf(to), 0, from);
      ids.forEach((id, i) => { const p = S.printers.get(id); if (p) p.sort_order = i; });
      renderDash();
      act(() => api("/api/printers/reorder", { body: { ids } }));
    };
  });
}
let cardImgBusy = false;
async function refreshCardImages() {
  // Une image à la fois : le navigateur garde des connexions libres pour les clics (6 max par serveur).
  if (cardImgBusy) return;
  cardImgBusy = true;
  try {
    for (const img of $$("img[data-snap]")) {
      if (!img.isConnected) continue;
      await new Promise(done => {
        const fresh = new Image();
        const t = setTimeout(done, 15000);
        fresh.onload = () => { clearTimeout(t); if (img.isConnected) img.src = fresh.src; done(); };
        fresh.onerror = () => { clearTimeout(t); if (!img.getAttribute("src") && img.isConnected) img.replaceWith(Object.assign(document.createElement("div"), { className: "ph", textContent: "Caméra indisponible" })); done(); };
        fresh.src = `/api/printers/${img.dataset.snap}/snapshot?max_age=10&t=${Date.now()}`;
      });
    }
  } finally { cardImgBusy = false; }
}

// ---------- console d'une imprimante ----------
let jogStep = pref.get("jogStep", 10);
function camHtml(p, big = true) {
  const c = p.camera || { type: "none" };
  if (!p.online) return `<div class="media"><div class="ph">${esc(p.detail || "Hors ligne")}</div></div>`;
  if (c.type === "go2rtc") return `<iframe class="cam-frame" src="${location.protocol}//${location.hostname}:1984${c.page}" allow="autoplay; fullscreen" title="Caméra ${esc(p.name)}"></iframe>`;
  if (c.type === "mjpeg") return `<div class="media"><img src="/api/printers/${p.id}/stream" alt="Caméra ${esc(p.name)}"></div>`;
  if (c.type === "snapshot") return `<div class="media"><img data-live="${p.id}" alt="Caméra ${esc(p.name)}"></div>`;
  return `<div class="media"><div class="ph">Pas de caméra détectée.${big ? "<br>Tu peux en indiquer une dans Réglages → Imprimantes." : ""}</div></div>`;
}
function renderPrinter(pid) {
  const p = S.printers.get(pid);
  if (!p) { view().innerHTML = `<p>Imprimante introuvable. <a href="#/">Retour</a></p>`; return; }
  const has = f => (p.features || []).includes(f);
  view().innerHTML = `
    <div class="console-head">
      <a class="btn sm" href="#/">← Retour</a>
      <h1>${esc(p.name)}</h1><span id="c-pill">${pill(p.status, p.status === "offline" ? null : p.detail)}</span>
      <span class="muted">${esc(p.model || p.kind)}${p.host ? ` · <span class="mono">${esc(p.host)}</span>` : ""}</span>
    </div>
    <div class="console-grid">
      <div class="stack">
        <div class="panel cam-box">
          <div id="c-cam">${camHtml(p)}</div>
          <div class="job-panel" id="c-job"></div>
        </div>
        <div class="panel stack">
          <h3>Commandes</h3>
          <div class="ctrl-row" id="c-actions"></div>
          <div id="c-confirm"></div>
          <div id="c-prod"></div>
        </div>
        <div class="panel stack" id="c-slots-panel"><div class="row"><h3 class="grow">Bobines chargées</h3><button class="btn sm" id="c-declare" hidden>Déclarer les bobines</button></div><div class="slots" id="c-slots"></div></div>
        <div class="panel stack"><h3>Dernières impressions</h3><div id="c-jobs" class="muted">Chargement…</div></div>
      </div>
      <div class="stack">
        <div class="panel" id="c-alarms-panel" hidden><h3>Alarmes actives</h3><div id="c-alarms"></div></div>
        ${has("temps") ? `<div class="panel"><h3>Températures</h3><div id="c-temps"></div></div>` : ""}
        ${has("fans") ? `<div class="panel"><h3>Ventilateurs</h3><div id="c-fans"></div></div>` : ""}
        ${has("jog") ? `<div class="panel stack"><div class="row"><h3 class="grow">Déplacements</h3>
          <div class="seg" id="c-step">${[0.1, 1, 10, 50].map(s => `<button data-step="${s}" class="${s === jogStep ? "on" : ""}">${s}</button>`).join("")}</div><span class="muted">mm</span></div>
          <div class="row" style="align-items:flex-start;gap:16px">
            <div class="jog">
              <span></span><button class="btn" data-jog="Y+">Y+</button><span></span>
              <button class="btn" data-jog="X-">X−</button><button class="btn" data-home title="Origine (G28)">⌂</button><button class="btn" data-jog="X+">X+</button>
              <span></span><button class="btn" data-jog="Y-">Y−</button><span></span>
            </div>
            <div class="zcol"><button class="btn" data-jog="Z+">Z+</button><span class="muted" style="align-self:center;text-align:center">Z</span><button class="btn" data-jog="Z-">Z−</button></div>
          </div>
          <p class="hint">Les déplacements sont refusés pendant une impression par sécurité.</p></div>` : ""}
        ${has("gcode") ? `<div class="panel stack"><h3>Console G-code</h3><div class="term" id="c-term"></div>
          <form class="row" id="c-gform"><input class="field grow mono" id="c-gcode" placeholder="ex. M115" autocomplete="off"><button class="btn" type="submit">Envoyer</button></form>
          ${p.kind === "bambu" ? `<p class="hint">Les Bambu n'envoient pas de réponse aux commandes G-code.</p>` : ""}</div>` : ""}
      </div>
    </div>`;
  updatePrinter(pid, true);
  // Contrôles statiques
  $$("[data-step]").forEach(b => b.onclick = () => { jogStep = +b.dataset.step; pref.set("jogStep", jogStep); $$("[data-step]").forEach(x => x.classList.toggle("on", x === b)); });
  $$("[data-jog]").forEach(b => b.onclick = () => {
    const cur = S.printers.get(pid);
    if (cur.status === "printing") return toast("Déplacement refusé", "L'imprimante est en cours d'impression.", "var(--s-paused)");
    const axis = b.dataset.jog[0], sign = b.dataset.jog[1] === "-" ? -1 : 1;
    act(() => cmd(pid, "jog", { axis, distance: sign * jogStep }));
  });
  const home = $("[data-home]"); if (home) home.onclick = () => {
    if (S.printers.get(pid).status === "printing") return toast("Mise à l'origine refusée", "L'imprimante est en cours d'impression.", "var(--s-paused)");
    act(() => cmd(pid, "home"), "Mise à l'origine lancée");
  };
  const gf = $("#c-gform");
  if (gf) {
    gf.onsubmit = e => { e.preventDefault(); const v = $("#c-gcode").value.trim(); if (!v) return; act(() => cmd(pid, "gcode", { gcode: v })); $("#c-gcode").value = ""; };
    api(`/api/printers/${pid}/console`).then(d => { $("#c-term").innerHTML = ""; d.entries.forEach(appendConsole); }).catch(() => {});
  }
  api(`/api/printers/${pid}/jobs?limit=8`).then(d => {
    $("#c-jobs").innerHTML = d.jobs.length ? d.jobs.map(j => `<div class="list-row"><div class="grow"><b class="job-name">${esc(j.name || "Sans nom")}</b>
      <span class="hint">${fmtDate(j.started)} · ${fmtDur(j.duration_s ?? (Date.now() / 1000 - j.started))}</span></div>
      ${pill({ finished: "finished", error: "error", printing: "printing", cancelled: "idle", interrupted: "offline" }[j.status] || "idle",
        { finished: "Réussie", error: "Échec", printing: "En cours", cancelled: "Annulée", interrupted: "Interrompue" }[j.status])}</div>`).join("")
      : "Aucune impression enregistrée pour l'instant.";
  }).catch(() => {});
  if (p.camera?.type === "snapshot") liveSnapshots(pid, 500);
  every(30000, () => updatePrinter(pid));   // rafraîchit l'heure de fin même sans message
}
// Rafraîchissement en chaîne : on demande l'image suivante dès que la précédente est arrivée
// (au plus toutes les « every » ms). Plus fluide qu'un minuteur fixe, sans empiler les requêtes.
function liveSnapshots(pid, everyMs) {
  const token = {};
  S.liveToken = token;
  const next = () => {
    if (S.liveToken !== token) return;
    const img = $("img[data-live]");
    if (!img) return;
    const started = Date.now();
    const fresh = new Image();
    const go = () => setTimeout(next, Math.max(0, everyMs - (Date.now() - started)));
    fresh.onload = () => { if (img.isConnected) img.src = fresh.src; go(); };
    fresh.onerror = () => setTimeout(next, 3000);
    fresh.src = `/api/printers/${pid}/snapshot?max_age=0.3&t=${started}`;
  };
  next();
}
function cmd(pid, action, extra = {}) { return api(`/api/printers/${pid}/command`, { body: { action, ...extra } }); }

function updatePrinter(pid, first = false) {
  const p = S.printers.get(pid); if (!p || !$("#c-job")) return;
  const has = f => (p.features || []).includes(f);
  const j = p.job || {};
  const active = p.status === "printing" || p.status === "paused";
  $("#c-pill").innerHTML = pill(p.status, p.status === "offline" ? null : p.detail);
  if (!first && $("#c-cam").dataset.online !== String(p.online)) $("#c-cam").innerHTML = camHtml(p);
  $("#c-cam").dataset.online = String(p.online);

  $("#c-job").innerHTML = j.name ? `
    <div class="job-top">${j.thumbnail ? `<img src="/api/printers/${p.id}/thumbnail?f=${encodeURIComponent(j.name)}" alt="">` : ""}
      <div class="grow"><div class="job-name"><b>${esc(j.name)}</b></div><div class="muted">${esc(p.detail)}</div></div>
      <div class="big-pct">${j.progress ?? 0}<span class="muted" style="font-size:1rem">%</span></div></div>
    <div class="bar" style="--c:var(--s-${p.status})"><i style="width:${j.progress ?? 0}%"></i></div>
    <div class="stats">
      <div class="stat"><span>Couche</span><b>${j.layer ?? "—"}${j.total_layers ? ` / ${j.total_layers}` : ""}</b></div>
      <div class="stat"><span>Restant</span><b>${active ? fmtDur(j.remaining_s) : "—"}</b></div>
      <div class="stat"><span>Fin prévue</span><b>${active ? fmtEta(j.remaining_s) : "—"}</b></div>
    </div>` : `<div class="muted">${p.online ? "Aucune impression en cours." : esc(p.detail || "Hors ligne")}</div>`;

  // Commandes
  const confirming = $("#c-confirm").dataset.open;
  $("#c-actions").innerHTML = [
    p.status === "printing" && has("pause") ? `<button class="btn" data-a="pause">⏸ Pause</button>` : "",
    p.status === "paused" && has("resume") ? `<button class="btn primary" data-a="resume">▶ Reprendre</button>` : "",
    active && has("stop") ? `<button class="btn danger" data-ask="stop">■ Arrêter l'impression</button>` : "",
    has("light") && p.light != null ? `<button class="btn" data-light="${p.light ? 0 : 1}">💡 ${p.light ? "Éteindre" : "Allumer"} la lumière</button>` : "",
    has("light") && p.light == null && p.online ? `<button class="btn" data-light="1">💡 Allumer</button><button class="btn" data-light="0">Éteindre</button>` : "",
    has("estop") && p.online ? `<button class="btn danger" data-ask="estop">Arrêt d'urgence</button>` : "",
    `<a class="btn" href="/api/printers/${p.id}/snapshot" download="${esc(p.name)}.jpg" ${p.camera?.snapshot && p.online ? "" : "hidden"}>📷 Photo</a>`,
  ].join("");
  $$("[data-a]").forEach(b => b.onclick = () => act(() => cmd(pid, b.dataset.a)));
  $$("[data-light]").forEach(b => b.onclick = () => act(() => cmd(pid, "light", { on: b.dataset.light === "1" })));
  $$("[data-ask]").forEach(b => b.onclick = () => askConfirm(pid, b.dataset.ask));
  if (!active && confirming === "stop") { $("#c-confirm").innerHTML = ""; delete $("#c-confirm").dataset.open; }

  // Production : plateau et participation à la file
  $("#c-prod").innerHTML = `<div class="row" style="border-top:1px solid var(--line);padding-top:10px">
      <div class="grow">${plateRow(p, true) || `<span class="muted">Plateau libre, prêt pour le prochain travail.</span>`}</div>
      <label class="switch"><input type="checkbox" id="c-qe" ${p.queue_enabled ? "checked" : ""}> Reçoit les travaux de la file</label></div>`;
  bindPlateButtons($("#c-prod"));
  $("#c-qe").onchange = e => act(() => api(`/api/printers/${pid}/queue_enabled`, { body: { enabled: e.target.checked } }));

  // Alarmes
  $("#c-alarms-panel").hidden = !(p.alarms || []).length;
  $("#c-alarms").innerHTML = (p.alarms || []).map(alarmRow).join("");

  // Températures : on ne reconstruit que si la liste change, pour ne pas effacer une saisie.
  const tbox = $("#c-temps");
  if (tbox) {
    const sig = (p.temps || []).map(t => t.key).join("|");
    if (tbox.dataset.sig !== sig) {
      tbox.dataset.sig = sig;
      tbox.innerHTML = (p.temps || []).map(t => `
        <div class="temp-row" data-k="${esc(t.key)}">
          <div class="lab">${esc(t.label)}${t.active ? ` <span class="pill st-printing">active</span>` : ""}<small class="tgt"></small></div>
          <div class="cur"></div>
          ${t.settable ? `<form><input class="field mono" type="number" min="0" max="${t.max || 300}" step="1" placeholder="°C" aria-label="Consigne ${esc(t.label)}">
            <button class="btn sm" type="submit">OK</button><button class="btn sm" type="button" data-off>Off</button></form>` : "<span></span>"}
        </div>`).join("") || `<p class="muted">Aucune donnée.</p>`;
      $$(".temp-row", tbox).forEach(row => {
        const f = row.querySelector("form"); if (!f) return;
        f.onsubmit = e => { e.preventDefault(); const v = f.querySelector("input").value; if (v === "") return; act(() => cmd(pid, "set_temp", { key: row.dataset.k, value: +v })); f.querySelector("input").value = ""; f.querySelector("input").blur(); };
        f.querySelector("[data-off]").onclick = () => act(() => cmd(pid, "set_temp", { key: row.dataset.k, value: 0 }));
      });
    }
    (p.temps || []).forEach(t => {
      const row = $(`.temp-row[data-k="${CSS.escape(t.key)}"]`, tbox); if (!row) return;
      row.querySelector(".cur").textContent = t.current == null ? "—" : `${(+t.current).toFixed(1)}°`;
      row.querySelector(".tgt").textContent = t.target ? `consigne ${t1(t.target)}°` : (t.settable ? "éteint" : "");
    });
  }
  const fbox = $("#c-fans");
  if (fbox) {
    const sig = (p.fans || []).map(f => f.key).join("|");
    if (fbox.dataset.sig !== sig) {
      fbox.dataset.sig = sig;
      fbox.innerHTML = (p.fans || []).map(f => `<div class="fan-row" data-k="${esc(f.key)}"><span>${esc(f.label)}</span>
        <input type="range" min="0" max="100" step="10" ${f.settable ? "" : "disabled"} aria-label="Vitesse ${esc(f.label)}"><b class="mono"></b></div>`).join("") || `<p class="muted">Aucun ventilateur.</p>`;
      $$(".fan-row", fbox).forEach(row => {
        const r = row.querySelector("input");
        r.oninput = () => { row.querySelector("b").textContent = r.value + "%"; r.dataset.busy = "1"; };
        r.onchange = () => { act(() => cmd(pid, "set_fan", { key: row.dataset.k, value: +r.value })); setTimeout(() => delete r.dataset.busy, 4000); };
      });
    }
    (p.fans || []).forEach(f => {
      const row = $(`.fan-row[data-k="${CSS.escape(f.key)}"]`, fbox); if (!row) return;
      const r = row.querySelector("input");
      if (!r.dataset.busy) { r.value = f.value; row.querySelector("b").textContent = f.value + "%"; }
    });
  }
  // Bobines
  $("#c-slots-panel").hidden = !(p.slots || []).length && !p.declarable;
  const dec = $("#c-declare");
  dec.hidden = !p.declarable;
  dec.onclick = () => declareSlots(p.id);
  if (!(p.slots || []).length && p.declarable) {
    $("#c-slots").innerHTML = `<p class="muted">Cette imprimante n'indique pas ses bobines. Déclare-les pour que Vigie choisisse les bons travaux.</p>`;
    return;
  }
  $("#c-slots").innerHTML = (p.slots || []).map((s, i) => `<div class="slot ${s.active ? "active" : ""}">
    <div class="sw ${s.empty ? "empty" : ""}" style="--col:${s.color || "transparent"}"></div>
    <b>${esc(s.label)}</b><span>${s.empty ? "Vide" : esc([s.type, s.name].filter(Boolean).join(" · "))}</span>
    ${!s.empty && s.color ? `<span class="cname">${esc(colorLabel(s.color))}</span>` : ""}
    ${s.override ? `<span class="muted">Modifiée dans Vigie (l'imprimante dit : ${esc(s.reported.empty ? "vide" : `${s.reported.type} ${colorLabel(s.reported.color)}`)})</span>` : ""}
    ${(() => { const sp = spoolOn(p.id, spoolKey(p, s)); return sp ? `<span class="muted">Bobine n°${sp.id} · ${fmtKg(sp.remaining_g)} restants</span>` : ""; })()}
    <span class="row" style="gap:6px">${s.manual ? "" : `<button class="btn sm" data-editslot="${i}">Modifier</button>`}<button class="btn sm" data-stockslot="${i}" title="Associer une bobine du stock à ce logement">Du stock</button></span>
    ${s.remain != null ? `<span class="muted mono">${s.remain}% restant</span>` : ""}${s.active ? `<span class="muted">En cours d'utilisation</span>` : ""}</div>`).join("");
  $$("[data-editslot]", $("#c-slots")).forEach(b => b.onclick = () => editSlot(p.id, +b.dataset.editslot));
  $$("[data-stockslot]", $("#c-slots")).forEach(b => b.onclick = () => stockToSlot(p.id, +b.dataset.stockslot));
}
// Mettre une bobine du stock dans ce logement (et, si possible, prévenir l'imprimante).
async function stockToSlot(pid, idx) {
  const p = S.printers.get(pid); const sl = p && (p.slots || [])[idx]; if (!sl) return;
  await refreshStock();
  const key = spoolKey(p, sl);
  const cur = spoolOn(pid, key);
  const list = S.stock.spools.filter(s => s.id !== cur?.id)
    .sort((a, b) => (a.loc_kind === "printer") - (b.loc_kind === "printer") || a.material.localeCompare(b.material) || colorDist(a.color || "#000", sl.color || "#000") - colorDist(b.color || "#000", sl.color || "#000"));
  modal(`<h2>${esc(p.name)} · ${esc(sl.label)}</h2>
    <p>${cur ? `Actuellement : bobine n°${cur.id} · ${esc(spoolTitle(cur))} · ${fmtKg(cur.remaining_g)}. Elle passera « hors stockage ».` : "Aucune bobine du stock associée à ce logement."}</p>
    <label class="lbl">Bobine chargée <select class="field" id="ss-sel">${list.map(s => `<option value="${s.id}">n°${s.id} · ${esc(spoolTitle(s))}${spoolSub(s) ? ` · ${esc(spoolSub(s))}` : ""} · ${esc(s.location)} · ${fmtKg(s.remaining_g)}</option>`).join("")}</select></label>
    <label class="switch"><input type="checkbox" id="ss-w" checked> Mettre à jour la matière et la couleur sur l'imprimante</label>
    <div class="row"><button class="btn primary" id="ss-go" ${list.length ? "" : "disabled"}>C'est chargé</button><a class="btn" href="#/stock">Ouvrir le stock</a></div>`, m => {
    $("#ss-go", m).onclick = async () => {
      const ok = await act(() => api("/api/load", { body: { printer_id: pid, slot_key: key, spool_id: +$("#ss-sel", m).value, write: $("#ss-w", m).checked } }), "Bobine chargée");
      if (ok) closeModal();
    };
  });
}

// Modifier une bobine : dans Vigie seulement (toutes imprimantes) ou écrite sur l'imprimante (Bambu).
function editSlot(pid, idx) {
  const p = S.printers.get(pid); const sl = p && (p.slots || [])[idx]; if (!sl) return;
  const key = p.kind === "moonraker" ? String(sl.slot) : String(sl.unit === 255 ? 254 : sl.unit * 4 + sl.slot);
  const canPush = p.kind === "bambu" || !!p.spool_write;
  const start = sl.color || "#FFFFFF";
  const swatches = () => (S.customColors || []).map(c => `<button type="button" class="swatch" data-hex="${esc(c.hex)}" title="${esc(c.name)}" style="--col:${esc(c.hex)}"><i></i>${esc(c.name)}</button>`).join("")
    || `<span class="muted">Aucune couleur enregistrée. Choisis une couleur, nomme-la et clique sur « Enregistrer la couleur ».</span>`;
  modal(`<h2>${esc(p.name)} · ${esc(sl.label)}</h2>
    <datalist id="fil-types">${FIL_TYPES.map(t => `<option value="${t}">`).join("")}</datalist>
    <div class="form-grid">
      <label class="lbl">Matière <input class="field" list="fil-types" id="es-type" value="${esc(sl.type || "")}"></label>
      <label class="lbl">Couleur <span class="row" style="gap:8px"><input type="color" id="es-color" value="${esc(start)}"><span id="es-cname" class="muted">${esc(colorLabel(start))}</span></span></label>
      <label class="lbl">Nom / marque (facultatif) <input class="field" id="es-name" value="${esc(sl.override ? sl.name || "" : "")}" placeholder="ex. Sunlu PLA Matte"></label>
    </div>
    <h3>Mes couleurs</h3><div class="swatches" id="es-sw">${swatches()}</div>
    <div class="row"><input class="field" id="es-cn" placeholder="Nom de cette couleur (ex. Bleu nuit Sunlu)" style="max-width:280px"><button class="btn sm" id="es-addc" type="button">Enregistrer la couleur</button></div>
    ${canPush ? `<label class="switch"><input type="checkbox" id="es-push" checked> Écrire aussi sur l'imprimante (l'écran de l'imprimante, Orca et Bambu Studio verront cette couleur)</label>` : `<p class="hint">Cette imprimante ne permet pas encore à Vigie d'écrire ses bobines : la modification reste dans Vigie. Elle est oubliée automatiquement si l'imprimante annonce une autre bobine.</p>`}
    <div class="row"><button class="btn primary" id="es-save">Enregistrer</button>
      ${sl.override ? `<button class="btn" id="es-reset">Revenir à ce que dit l'imprimante</button>` : ""}<button class="btn" id="es-cancel">Annuler</button></div>
    <p class="err" id="es-err" hidden></p>`, m => {
    const col = $("#es-color", m);
    const upd = () => { $("#es-cname", m).textContent = colorLabel(col.value); };
    col.oninput = upd;
    const bindSw = () => $$("[data-hex]", m).forEach(b => b.onclick = () => { col.value = b.dataset.hex.toLowerCase(); upd(); });
    bindSw();
    $("#es-addc", m).onclick = async () => {
      const name = $("#es-cn", m).value.trim(); if (!name) return $("#es-cn", m).focus();
      const colors = [...(S.customColors || []).filter(c => c.name !== name), { name, hex: col.value.toUpperCase() }];
      const r = await act(() => api("/api/colors", { method: "PUT", body: { colors } }), `Couleur « ${name} » enregistrée`);
      if (r) { S.customColors = r.colors; $("#es-sw", m).innerHTML = swatches(); bindSw(); upd(); $("#es-cn", m).value = ""; }
    };
    const send = async body => {
      const err = $("#es-err", m);
      try { await api(`/api/printers/${pid}/slot`, { method: "PUT", body: { key, ...body } }); closeModal(); toast("Bobine mise à jour"); }
      catch (e) { err.textContent = e.message; err.hidden = false; }
    };
    $("#es-save", m).onclick = () => send({ type: $("#es-type", m).value, color: col.value.toUpperCase(), name: $("#es-name", m).value, push: !!$("#es-push", m)?.checked });
    if ($("#es-reset", m)) $("#es-reset", m).onclick = () => send({ reset: true });
    $("#es-cancel", m).onclick = closeModal;
  });
}

const FIL_TYPES = ["PLA", "PETG", "ABS", "ASA", "TPU", "PA", "PC", "PVA", "HIPS", "PLA-CF", "PETG-CF", "PA-CF", "PLA+", "PET", "PP", "PA6", "PA12"];
function declareSlots(pid) {
  const p = S.printers.get(pid); if (!p) return;
  const cur = (p.slots || []);
  const n = p.declarable || cur.length;
  const rows = Array.from({ length: n }, (_, i) => {
    const s = cur.find(x => x.slot === i) || {};
    return `<div class="subrow"><b style="min-width:70px">${n === 1 ? "Buse" : `Tête ${i + 1}`}</b>
      <input class="field" list="fil-types" data-t="${i}" value="${esc(s.type || "")}" placeholder="vide" style="max-width:120px">
      <input type="color" data-c="${i}" value="${esc(s.color || "#ffffff")}">
      <span class="muted" data-n="${i}">${esc(colorLabel(s.color || "#ffffff"))}</span></div>`;
  }).join("");
  const macro = p.spool_write === "macro";
  modal(`<h2>Bobines de ${esc(p.name)}</h2>
    ${macro ? `<p class="hint">Les bobines sont enregistrées <b>sur l'imprimante</b>. Tu peux aussi les saisir depuis l'imprimante (console de l'écran, Fluidd ou Mainsail) :<br><span class="mono">VIGIE_SPOOL T=0 TYPE=PLA COLOR=FFFFFF</span> (T=0 pour la tête 1, TYPE vide pour une tête vide).</p>`
      : `<div class="panel inset stack"><p class="hint"><b>Saisir les bobines sur l'imprimante elle-même ?</b> Vigie peut installer une petite macro (fichier <span class="mono">vigie.cfg</span>, inclus dans <span class="mono">printer.cfg</span> après une copie de sauvegarde). Klipper redémarre ensuite (quelques secondes, imprimante libre uniquement).</p>
        <div class="row"><button class="btn sm" id="ds-install">Installer sur l'imprimante</button></div></div>
        <p class="hint">Sinon, indique ici la matière et la couleur de chaque tête (enregistré dans Vigie). Laisse la matière vide pour une tête sans bobine.</p>`}
    <datalist id="fil-types">${FIL_TYPES.map(t => `<option value="${t}">`).join("")}</datalist>
    <div class="subs-grid">${rows}</div>
    <div class="row"><button class="btn primary" id="ds-save">Enregistrer</button><button class="btn" id="ds-cancel">Annuler</button></div>`, m => {
    $$("[data-c]", m).forEach(inp => inp.oninput = () => { $(`[data-n="${inp.dataset.c}"]`, m).textContent = colorLabel(inp.value); });
    $("#ds-cancel", m).onclick = closeModal;
    if ($("#ds-install", m)) $("#ds-install", m).onclick = async () => {
      const b = $("#ds-install", m); b.disabled = true; b.textContent = "Installation…";
      const ok = await act(() => api(`/api/printers/${pid}/spool_macro`, { method: "POST" }), "Macro installée : Klipper redémarre");
      if (ok) closeModal(); else { b.disabled = false; b.textContent = "Installer sur l'imprimante"; }
    };
    $("#ds-save", m).onclick = async () => {
      const slots = Array.from({ length: n }, (_, i) => {
        const t = $(`[data-t="${i}"]`, m).value.trim();
        return { type: t, color: t ? $(`[data-c="${i}"]`, m).value.toUpperCase() : "" };
      });
      const ok = macro
        ? await act(() => api(`/api/printers/${pid}/spools`, { body: { slots } }), "Bobines enregistrées sur l'imprimante")
        : await act(() => api(`/api/printers/${pid}/slots`, { method: "PUT", body: { slots } }), "Bobines enregistrées");
      if (ok) closeModal();
    };
  });
}

function askConfirm(pid, what) {
  const box = $("#c-confirm");
  const txt = what === "stop" ? "Arrêter définitivement l'impression en cours ?" : "Arrêt d'urgence : Klipper sera coupé et devra redémarrer. Continuer ?";
  box.dataset.open = what;
  box.innerHTML = `<div class="confirm"><span class="grow">${txt}</span>
    <button class="btn sm danger solid" id="cf-yes">${what === "stop" ? "Oui, arrêter" : "Oui, arrêt d'urgence"}</button><button class="btn sm" id="cf-no">Annuler</button></div>`;
  $("#cf-no").onclick = () => { box.innerHTML = ""; delete box.dataset.open; };
  $("#cf-yes").onclick = () => { box.innerHTML = ""; delete box.dataset.open; act(() => cmd(pid, what), what === "stop" ? "Arrêt envoyé" : "Arrêt d'urgence envoyé"); };
}
function appendConsole(e) {
  const t = $("#c-term"); if (!t) return;
  const line = document.createElement("div");
  line.className = e.dir === "out" ? "out" : "";
  line.textContent = e.text;
  t.append(line);
  while (t.childElementCount > 300) t.firstElementChild.remove();
  t.scrollTop = t.scrollHeight;
}

// ---------- mur de caméras ----------
function renderCameras() {
  const list = sortedPrinters().filter(p => p.camera?.type && p.camera.type !== "none");
  const cols = pref.get("wallCols", 3);
  view().innerHTML = `
    <div class="toolbar"><h2 class="grow">Caméras</h2>
      <label class="lbl" style="grid-auto-flow:column;align-items:center">Colonnes
        <input type="range" id="wall-cols" min="1" max="5" value="${cols}" style="accent-color:var(--accent)"></label></div>
    ${list.length ? `<div class="wall" style="--cols:${cols}">${list.map(p => `
      <div class="tile" data-id="${p.id}">${tileMedia(p)}
        <div class="cap"><span class="name">${esc(p.name)}</span><span class="cap-st"></span></div></div>`).join("")}</div>`
      : `<div class="empty-state panel"><p>Aucune caméra détectée pour l'instant.</p></div>`}
    <p class="hint" style="margin-top:12px">Les flux ne tournent que pendant que cette page est ouverte.</p>`;
  $("#wall-cols").oninput = e => { pref.set("wallCols", +e.target.value); $(".wall")?.style.setProperty("--cols", e.target.value); };
  $$(".tile").forEach(t => t.onclick = () => location.hash = `#/p/${t.dataset.id}`);
  updateWallCaptions();
  const live = () => $$("img[data-live]").forEach(i => { i.src = `/api/printers/${i.dataset.live}/snapshot?t=${Date.now()}`; });
  live(); every(2500, live);
}
function tileMedia(p) {
  const c = p.camera || {};
  if (!p.online) return `<div class="ph">${esc(p.detail || "Hors ligne")}</div>`;
  if (c.type === "go2rtc") return `<iframe src="${location.protocol}//${location.hostname}:1984${c.page}" allow="autoplay" title="Caméra ${esc(p.name)}"></iframe>`;
  if (c.type === "mjpeg") return `<img src="/api/printers/${p.id}/stream" alt="Caméra ${esc(p.name)}">`;
  return `<img data-live="${p.id}" alt="Caméra ${esc(p.name)}">`;
}
function updateWallCaptions() {
  $$(".tile").forEach(t => {
    const p = S.printers.get(+t.dataset.id); if (!p) return;
    const j = p.job || {};
    t.querySelector(".cap-st").innerHTML = `${pill(p.status)} ${j.progress != null && (p.status === "printing" || p.status === "paused") ? `<span class="num">${j.progress}%</span>` : ""}`;
  });
}

// ---------- alarmes ----------
function alarmRow(a) {
  const name = a.printer_name || S.printers.get(a.printer_id)?.name || "";
  return `<div class="alarm sev-${a.severity} ${a.active === 0 ? "cleared" : ""}"><span class="stripe"></span>
    <div><div class="msg">${esc(a.message || a.code)}</div>
      <div class="meta"><span class="sev-tag">${SEV_LABEL[a.severity] || a.severity}</span>${name ? `<span>${esc(name)}</span>` : ""}
      <span class="mono">${esc(a.code)}</span>${a.ts ? `<span>${fmtDate(a.ts)}</span>` : ""}${a.cleared_ts ? `<span>résolue ${fmtDate(a.cleared_ts)}</span>` : ""}</div></div>
    ${a.link ? `<a class="btn sm" href="${esc(a.link)}" target="_blank" rel="noopener">Aide</a>` : "<span></span>"}</div>`;
}
async function renderAlarms() {
  const pf = S.alarmPrinter || "", sf = S.alarmSev || "";
  let d;
  try { d = await api(`/api/alarms?limit=300${pf ? `&printer_id=${pf}` : ""}`); } catch (e) { view().innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  if (!S.route.startsWith("alarms")) return;
  const list = d.alarms.filter(a => !sf || a.severity === sf);
  const active = list.filter(a => a.active), past = list.filter(a => !a.active);
  view().innerHTML = `
    <div class="toolbar"><h2 class="grow">Alarmes</h2>
      <select class="field" id="af-p"><option value="">Toutes les imprimantes</option>${sortedPrinters().map(p => `<option value="${p.id}" ${String(p.id) === String(pf) ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select>
      <select class="field" id="af-s"><option value="">Toutes les gravités</option>${Object.entries(SEV_LABEL).map(([k, v]) => `<option value="${k}" ${k === sf ? "selected" : ""}>${v}</option>`).join("")}</select>
    </div>
    <div class="stack">
      <div class="panel"><h3>En cours (${active.length})</h3>${active.length ? active.map(alarmRow).join("") : `<p class="muted">Aucune alarme active. Tout va bien.</p>`}</div>
      <div class="panel"><div class="row"><h3 class="grow">Historique</h3>${past.length ? `<button class="btn sm" id="clear-h">Vider l'historique</button>` : ""}</div>
        ${past.length ? past.map(alarmRow).join("") : `<p class="muted">Rien dans l'historique.</p>`}</div>
    </div>`;
  $("#af-p").onchange = e => { S.alarmPrinter = e.target.value; renderAlarms(); };
  $("#af-s").onchange = e => { S.alarmSev = e.target.value; renderAlarms(); };
  const ch = $("#clear-h");
  if (ch) ch.onclick = () => {
    ch.outerHTML = `<span class="confirm" style="padding:4px 8px">Supprimer l'historique ? <button class="btn sm danger solid" id="ch-y">Oui</button><button class="btn sm" id="ch-n">Non</button></span>`;
    $("#ch-y").onclick = async () => { await act(() => api("/api/alarms/history", { method: "DELETE" })); renderAlarms(); };
    $("#ch-n").onclick = renderAlarms;
  };
}

// ---------- réglages : notifications poussées (ntfy) ----------
const NOTIF_EVENTS = [["paused", "Impression en pause"], ["finished", "Impression terminée"], ["plate", "Plateau à vider (un travail attend)"], ["alarm", "Erreur ou alarme d'imprimante"]];
async function renderNotifSettings(el) {
  if (!el) return;
  let n;
  try { n = await api("/api/notifications"); }
  catch { el.innerHTML = `<h2>Notifications sur le téléphone</h2><p class="hint">Disponible après la mise à jour du serveur Vigie.</p>`; return; }
  el.innerHTML = `
    <h2>Notifications sur le téléphone</h2>
    <p class="hint">Vigie envoie une notification ntfy : installe l'appli ntfy sur ton téléphone et abonne-toi au même sujet, sur le même serveur.</p>
    <label class="switch"><input type="checkbox" id="nt-on" ${n.enabled ? "checked" : ""}> Envoyer les notifications</label>
    <div class="form-grid">
      <label class="lbl">Serveur ntfy <input class="field mono" id="nt-url" value="${esc(n.url)}" placeholder="http://adresse-du-serveur:8090"></label>
      <label class="lbl">Sujet <input class="field mono" id="nt-topic" value="${esc(n.topic)}" placeholder="vigie-atelier-…" autocomplete="off"></label>
      <label class="lbl">Jeton d'accès (facultatif) <input class="field mono" id="nt-token" type="password" autocomplete="off" placeholder="${n.has_token ? "inchangé" : "si le serveur en demande un"}"></label>
      <label class="lbl">Alarmes à partir de <select class="field" id="nt-sev">${["info", "warning", "error", "critical"].map(v => `<option value="${v}" ${n.min_severity === v ? "selected" : ""}>${esc(SEV_LABEL[v])}</option>`).join("")}</select></label>
    </div>
    <div class="row" style="flex-wrap:wrap">${NOTIF_EVENTS.map(([k, label]) => `<label class="switch"><input type="checkbox" data-nt-ev="${k}" ${n.events[k] ? "checked" : ""}> ${esc(label)}</label>`).join("")}</div>
    <div class="row"><button class="btn primary" id="nt-save">Enregistrer</button><button class="btn" id="nt-test">Envoyer un essai</button>
      ${n.has_token ? `<button class="btn" id="nt-notoken">Effacer le jeton</button>` : ""}</div>
    <p class="hint" id="nt-state">${n.last_error ? `Dernier envoi en échec : ${esc(n.last_error)}` : n.last_sent ? `Dernier envoi : ${esc(n.last_sent.title)} (${fmtDate(n.last_sent.ts)})` : ""}</p>`;
  const body = () => {
    const b = { enabled: $("#nt-on").checked, url: $("#nt-url").value, topic: $("#nt-topic").value, min_severity: $("#nt-sev").value, events: {} };
    $$("[data-nt-ev]", el).forEach(i => { b.events[i.dataset.ntEv] = i.checked; });
    if ($("#nt-token").value) b.token = $("#nt-token").value;
    return b;
  };
  const save = () => api("/api/notifications", { method: "PUT", body: body() });
  $("#nt-save").onclick = async () => { if (await act(save, "Notifications enregistrées")) renderNotifSettings(el); };
  // L'essai enregistre d'abord ce qui est saisi, pour essayer exactement ce qui est affiché.
  $("#nt-test").onclick = async () => {
    $("#nt-test").disabled = true;
    const ok = await act(async () => { await save(); return api("/api/notifications/test", { body: {} }); }, "Essai envoyé : regarde ton téléphone");
    $("#nt-test").disabled = false;
    if (ok) renderNotifSettings(el);
  };
  if ($("#nt-notoken")) $("#nt-notoken").onclick = async () => { if (await act(() => api("/api/notifications", { method: "PUT", body: { token: "" } }), "Jeton effacé")) renderNotifSettings(el); };
}

// ---------- réglages ----------
const BAMBU_MODELS = ["X1 Carbon", "X1", "X1E", "P1S", "P1P", "P2S", "A1", "A1 mini", "H2D", "H2D Pro", "H2S", "X2D"];
async function renderSettings() {
  const sub = S.route.split("/")[1] || "";
  await refreshPrinters().catch(() => {});
  let users = [], keys = [], slicer = { folder: "Depuis le trancheur", autoqueue: true, quantity: 1, host: location.hostname };
  try {
    [users, keys, slicer] = await Promise.all([api("/api/users").then(d => d.users), api("/api/keys").then(d => d.keys), api("/api/slicer")]);
  } catch { /* ignoré */ }
  view().innerHTML = `
    <div class="settings">
      <section class="panel stack" id="sec-printers">
        <div class="row"><h2 class="grow">Imprimantes</h2>
          <button class="btn" id="discover">Rechercher sur le réseau</button>
          <button class="btn primary" id="add-p">Ajouter</button></div>
        <div id="disc"></div>
        <div id="pform"></div>
        <div>${S.configs.map(c => {
          const live = S.printers.get(c.id);
          return `<div class="list-row"><div class="grow"><b>${esc(c.name)}</b>
            <span class="hint">${esc({ bambu: "Bambu Lab", moonraker: "Klipper / Moonraker", demo: "Démonstration" }[c.kind])} ${esc(c.model)} · <span class="mono">${esc(c.host || "—")}</span>${c.room ? ` · ${esc(c.room)}` : ""}</span></div>
            ${c.enabled ? (live ? pill(live.status, live.status === "offline" ? "Hors ligne" : null) : "") : pill("offline", "Désactivée")}
            <button class="btn sm" data-edit="${c.id}">Modifier</button>
            <span data-delwrap="${c.id}"><button class="btn sm danger" data-del="${c.id}">Supprimer</button></span></div>
            ${live && !live.online && c.enabled ? `<p class="hint" style="margin:-4px 0 8px">${esc(live.detail)}</p>` : ""}`;
        }).join("") || `<p class="muted">Aucune imprimante. Lance une recherche ou ajoute-la à la main.</p>`}</div>
      </section>

      <section class="panel stack" id="sec-slicer">
        <h2>Envoi depuis le trancheur</h2>
        <p class="hint">Les fichiers reçus sont rangés dans un dossier de la bibliothèque et, si tu le souhaites, ajoutés directement à la file (une copie de chaque plaque tranchée).</p>
        <div class="form-grid">
          <label class="lbl">Dossier de réception <input class="field" id="sl-folder" value="${esc(slicer.folder)}"></label>
          <label class="lbl">Copies ajoutées à la file <input class="field mono" id="sl-qty" type="number" min="1" max="99" value="${slicer.quantity}"></label>
          <label class="switch" style="align-self:end"><input type="checkbox" id="sl-auto" ${slicer.autoqueue ? "checked" : ""}> Ajouter automatiquement à la file</label>
          <label class="switch" style="align-self:end"><input type="checkbox" id="sl-byp" ${slicer.by_printer !== false ? "checked" : ""}> Ranger dans un sous-dossier par imprimante</label>
          <label class="switch" style="align-self:end"><input type="checkbox" id="sl-multi" ${slicer.hold_multicolor ? "checked" : ""}> Fichiers multicolores : seulement les ranger (je choisis les couleurs moi-même)</label>
        </div>
        <div class="row"><button class="btn" id="sl-save">Enregistrer</button></div>
        <details class="panel inset"><summary><b>Orca Slicer : bouton « Envoyer » direct</b> (U1, ZR Ultra et tout profil Klipper)</summary>
          <ol class="steps">
            <li>Crée une clé API ci-dessous (section « Clés API »), par exemple « Orca ».</li>
            <li>Dans Orca, à côté du nom de l'imprimante, clique sur l'icône Wi-Fi (« Imprimante physique »).</li>
            <li>Type d'hôte : <b>Octo/Klipper</b>. Nom d'hôte, IP ou URL : <span class="mono">${esc(slicer.host || location.hostname)}</span>. Clé API : la clé créée.</li>
            <li>Clique sur « Tester » : Orca doit répondre que la connexion fonctionne.</li>
            <li>Après le tranchage, « Imprimer » ajoute la plaque à la file ; « Envoyer » la range seulement dans les fichiers (ou dans la file si l'ajout automatique est coché).</li>
          </ol>
          <p class="hint">Vigie se présente comme un serveur OctoPrint. Avec cette configuration, Orca n'envoie plus directement à l'imprimante : tout passe par la file.</p>
        </details>
        <details class="panel inset"><summary><b>Autre solution : dossier partagé</b> (si tu n'utilises pas les imprimantes virtuelles ci-dessous)</summary>
          <p>Tout fichier .3mf ou .gcode déposé dans le dossier <span class="mono">vigie/data/import</span> du serveur est importé en quelques secondes. Partage ce dossier sur le réseau une fois pour toutes, sur le serveur :</p>
          <pre class="code">sudo apt install -y samba
mkdir -p ~/vigie/data/import
sudo chown $USER:$USER ~/vigie/data/import
printf '[vigie]\n   path = %s/vigie/data/import\n   writable = yes\n   valid users = %s\n   force user = %s\n' "$HOME" "$USER" "$USER" | sudo tee -a /etc/samba/smb.conf
sudo smbpasswd -a $USER
sudo systemctl restart smbd</pre>
          <ol class="steps">
            <li>Sur ton PC Windows : Explorateur → clic droit sur « Ce PC » → « Connecter un lecteur réseau » → <span class="mono">\\${esc(slicer.host || location.hostname)}\vigie</span> (identifiant : ton utilisateur du serveur, mot de passe choisi avec smbpasswd).</li>
            <li>Dans Bambu Studio ou Orca, après le tranchage : menu Fichier → Exporter → « Exporter le fichier tranché de la plaque » (ou « …de toutes les plaques »), et enregistre dans ce lecteur.</li>
            <li>Les sous-dossiers sont conservés : un fichier déposé dans <span class="mono">Clients</span> arrive dans « ${esc(slicer.folder)}/Clients ».</li>
          </ol>
        </details>
      </section>

      <section class="panel stack" id="sec-vp"><p class="muted">Chargement des imprimantes virtuelles…</p></section>

      <section class="panel stack">
        <h2>Comptes</h2>
        <div>${users.map(u => `<div class="list-row"><div class="grow"><b>${esc(u.username)}</b><span class="hint">créé le ${fmtDate(u.created)}</span></div>
          ${u.id !== S.user.id ? `<button class="btn sm danger" data-deluser="${u.id}">Supprimer</button>` : `<span class="muted">C'est toi</span>`}</div>`).join("")}</div>
        <form class="form-grid" id="user-form"><label class="lbl">Nouveau compte <input class="field" id="nu" placeholder="Nom d'utilisateur" required></label>
          <label class="lbl">Mot de passe <input class="field" id="np" type="password" minlength="8" required autocomplete="new-password"></label>
          <div style="align-self:end"><button class="btn" type="submit">Créer le compte</button></div></form>
        <form class="form-grid" id="pw-form"><label class="lbl">Mon mot de passe actuel <input class="field" id="pw0" type="password" required autocomplete="current-password"></label>
          <label class="lbl">Nouveau mot de passe <input class="field" id="pw1" type="password" minlength="8" required autocomplete="new-password"></label>
          <div style="align-self:end"><button class="btn" type="submit">Changer mon mot de passe</button></div></form>
      </section>

      <section class="panel stack" id="sec-notif"><p class="muted">Chargement des notifications…</p></section>

      <section class="panel stack">
        <h2>Clés API</h2>
        <p class="hint">Pour piloter Vigie depuis d'autres programmes (en-tête <span class="mono">X-Api-Key</span>). Documentation : <a href="/api/docs" target="_blank">/api/docs</a>.</p>
        <div>${keys.map(k => `<div class="list-row"><div class="grow"><b>${esc(k.name)}</b><span class="hint mono">${esc(k.prefix)}… · dernière utilisation ${fmtDate(k.last_used)}</span></div>
          <button class="btn sm danger" data-delkey="${k.id}">Révoquer</button></div>`).join("")}</div>
        <div id="newkey"></div>
        <form class="row" id="key-form"><input class="field grow" id="kn" placeholder="Nom de la clé (ex. Domotique)" required style="max-width:320px"><button class="btn" type="submit">Créer une clé</button></form>
      </section>

      <section class="panel stack">
        <h2>Sauvegarde</h2>
        <p class="hint">Une copie de la base est faite automatiquement chaque nuit à 3 h (14 jours conservés). Tu peux aussi télécharger une sauvegarde complète, qui contient les codes d'accès des imprimantes : garde-la en lieu sûr.</p>
        <div class="row"><a class="btn" href="/api/backup">Télécharger une sauvegarde</a>
          <label class="btn">Restaurer une sauvegarde<input type="file" id="restore" accept=".json,application/json" hidden></label></div>
        <div id="restore-confirm"></div>
      </section>

      <section class="panel row">
        <div class="grow"><b>Vigie ${esc(S.version)}</b><span class="hint"> · connecté en tant que ${esc(S.user.username)}</span></div>
        <button class="btn" id="logout">Se déconnecter</button>
      </section>
    </div>`;

  renderVprinters($("#sec-vp"));
  renderNotifSettings($("#sec-notif"));
  $("#sl-save").onclick = () => act(() => api("/api/slicer", { method: "PUT", body: { folder: $("#sl-folder").value, quantity: +$("#sl-qty").value || 1, autoqueue: $("#sl-auto").checked, by_printer: $("#sl-byp").checked, hold_multicolor: $("#sl-multi").checked } }), "Réglages d'envoi enregistrés");
  $("#add-p").onclick = () => printerForm({});
  $("#discover").onclick = runDiscovery;
  $$("[data-edit]").forEach(b => b.onclick = () => printerForm(S.configs.find(c => c.id === +b.dataset.edit)));
  $$("[data-del]").forEach(b => b.onclick = () => {
    const w = $(`[data-delwrap="${b.dataset.del}"]`);
    w.innerHTML = `<span class="confirm" style="padding:4px 8px">Supprimer ? <button class="btn sm danger solid" data-y>Oui</button><button class="btn sm" data-n>Non</button></span>`;
    w.querySelector("[data-y]").onclick = async () => { await act(() => api(`/api/printers/${b.dataset.del}`, { method: "DELETE" }), "Imprimante supprimée"); renderSettings(); };
    w.querySelector("[data-n]").onclick = renderSettings;
  });
  $("#user-form").onsubmit = async e => { e.preventDefault(); if (await act(() => api("/api/users", { body: { username: $("#nu").value, password: $("#np").value } }), "Compte créé")) renderSettings(); };
  $("#pw-form").onsubmit = async e => { e.preventDefault(); if (await act(() => api("/api/me/password", { body: { current: $("#pw0").value, new: $("#pw1").value } }), "Mot de passe changé")) e.target.reset(); };
  $$("[data-deluser]").forEach(b => b.onclick = async () => { if (await act(() => api(`/api/users/${b.dataset.deluser}`, { method: "DELETE" }), "Compte supprimé")) renderSettings(); });
  $("#key-form").onsubmit = async e => {
    e.preventDefault();
    const r = await act(() => api("/api/keys", { body: { name: $("#kn").value } }));
    if (r) { await renderSettings(); $("#newkey").innerHTML = `<p class="hint">Copie cette clé maintenant, elle ne sera plus affichée :</p><div class="code-box">${esc(r.key)}</div>`; }
  };
  $$("[data-delkey]").forEach(b => b.onclick = async () => { if (await act(() => api(`/api/keys/${b.dataset.delkey}`, { method: "DELETE" }), "Clé révoquée")) renderSettings(); });
  $("#restore").onchange = e => {
    const f = e.target.files[0]; if (!f) return;
    const box = $("#restore-confirm");
    box.innerHTML = `<div class="confirm"><span class="grow">Remplacer toute la configuration actuelle par « ${esc(f.name)} » ?</span>
      <button class="btn sm danger solid" id="rs-y">Restaurer</button><button class="btn sm" id="rs-n">Annuler</button></div>`;
    $("#rs-n").onclick = () => { box.innerHTML = ""; e.target.value = ""; };
    $("#rs-y").onclick = async () => {
      let data; try { data = JSON.parse(await f.text()); } catch { return toast("Fichier illisible", "Ce n'est pas un fichier JSON valide.", "var(--s-error)"); }
      if (await act(() => api("/api/restore", { body: data }), "Sauvegarde restaurée")) boot();
    };
  };
  $("#logout").onclick = async () => { await api("/api/logout", { body: {} }).catch(() => {}); S.user = null; boot(); };
  if (sub === "add") printerForm({});
}

async function runDiscovery() {
  const box = $("#disc");
  box.innerHTML = `<p class="muted">Recherche en cours (environ 10 secondes)…</p>`;
  const r = await act(() => api("/api/discover", { body: {} }));
  if (!r) { box.innerHTML = ""; return; }
  const fresh = r.found.filter(f => !f.known);
  box.innerHTML = `<div class="panel" style="background:var(--panel-2)"><h3>Résultats</h3>
    ${r.found.length ? r.found.map((f, i) => `<div class="list-row"><div class="grow"><b>${esc(f.name)}</b>
      <span class="hint">${f.kind === "bambu" ? "Bambu Lab" : "Klipper / Moonraker"} ${esc(f.model || "")} · <span class="mono">${esc(f.host)}</span>${f.serial ? ` · <span class="mono">${esc(f.serial)}</span>` : ""}</span></div>
      ${f.known ? `<span class="muted">Déjà ajoutée</span>` : `<button class="btn sm primary" data-found="${i}">Ajouter</button>`}</div>`).join("")
      : `<p class="muted">Aucune imprimante trouvée. Vérifie qu'elles sont allumées, ou ajoute-les à la main.</p>`}
    ${r.found.length && !fresh.length ? `<p class="hint">Toutes les imprimantes trouvées sont déjà configurées.</p>` : ""}
    <p class="hint">Les Bambu ne s'annoncent que si elles sont allumées et sur le même réseau. Pour elles, il te faudra le code d'accès affiché sur l'écran.</p></div>`;
  $$("[data-found]").forEach(b => b.onclick = () => {
    const f = r.found[+b.dataset.found];
    printerForm({ kind: f.kind, name: f.name, host: f.host, port: f.port, serial: f.serial, model: f.model });
  });
}

function printerForm(c) {
  const edit = !!c.id;
  let kind = c.kind || "bambu";
  const box = $("#pform");
  const draw = () => {
    box.innerHTML = `<form class="panel stack" id="pf" style="background:var(--panel-2)">
      <h3>${edit ? `Modifier ${esc(c.name)}` : "Nouvelle imprimante"}</h3>
      <div class="form-grid">
        <label class="lbl">Type <select class="field" id="f-kind" ${edit ? "disabled" : ""}>
          <option value="bambu" ${kind === "bambu" ? "selected" : ""}>Bambu Lab (réseau local)</option>
          <option value="moonraker" ${kind === "moonraker" ? "selected" : ""}>Klipper (Moonraker)</option>
          <option value="demo" ${kind === "demo" ? "selected" : ""}>Démonstration (simulée)</option></select></label>
        <label class="lbl">Nom <input class="field" id="f-name" required value="${esc(c.name || "")}" placeholder="ex. X1-C atelier"></label>
        ${kind !== "demo" ? `<label class="lbl">Adresse IP <input class="field mono" id="f-host" required value="${esc(c.host || "")}" placeholder="ex. 192.168.1.50"></label>` : ""}
        ${kind === "bambu" ? `
          <label class="lbl">Modèle <select class="field" id="f-model">${BAMBU_MODELS.map(m => `<option ${m === c.model ? "selected" : ""}>${m}</option>`).join("")}</select></label>
          <label class="lbl">Numéro de série <input class="field mono" id="f-serial" required value="${esc(c.serial || "")}" placeholder="ex. 00M09A…"></label>
          <label class="lbl">Code d'accès <input class="field mono" id="f-code" ${edit ? "" : "required"} type="password" autocomplete="off" placeholder="${edit ? "inchangé" : "8 caractères, sur l'écran"}"></label>` : ""}
        ${kind === "moonraker" ? `
          <label class="lbl">Modèle <input class="field" id="f-model" value="${esc(c.model || "")}" placeholder="ex. Snapmaker U1"></label>
          <label class="lbl">Port Moonraker <input class="field mono" id="f-port" type="number" value="${esc(c.port || 7125)}"></label>
          <label class="lbl">Clé API (facultative) <input class="field mono" id="f-apikey" type="password" autocomplete="off" placeholder="${edit && c.has_api_key ? "inchangée" : "si Moonraker en exige une"}"></label>
          <label class="lbl">Caméra (facultative) <input class="field mono" id="f-cam" value="${esc(c.camera_url || "")}" placeholder="détectée automatiquement"></label>` : ""}
        <label class="lbl">Salle <input class="field" id="f-room" value="${esc(c.room || "")}" placeholder="ex. Atelier" list="rooms"></label>
        <label class="lbl">Étiquettes <input class="field" id="f-tags" value="${esc(c.tags || "")}" placeholder="ex. grand format, PETG"></label>
      </div>
      <datalist id="rooms">${[...new Set(S.configs.map(x => x.room).filter(Boolean))].map(r => `<option value="${esc(r)}">`).join("")}</datalist>
      ${kind === "bambu" ? `<p class="hint">Sur l'imprimante : Paramètres → Réseau → active <b>LAN Only Mode</b> puis <b>Developer Mode</b>. Le code d'accès s'affiche au même endroit, le numéro de série dans Paramètres → Appareil.${(c.model || "").startsWith("X1") || !c.model ? " Pour la caméra d'une X1, active aussi <b>LAN Only Liveview</b>." : ""}</p>` : ""}
      ${kind === "moonraker" ? `<p class="hint">Caméra : laisse vide pour utiliser celle déclarée dans Fluidd/Mainsail. Sinon indique une URL MJPEG (http://…) ou RTSP (rtsp://…).</p>` : ""}
      ${edit ? `<label class="switch"><input type="checkbox" id="f-enabled" ${c.enabled ? "checked" : ""}> Activée</label>` : ""}
      <div class="row"><button class="btn primary" type="submit">${edit ? "Enregistrer" : "Ajouter l'imprimante"}</button><button class="btn" type="button" id="f-cancel">Annuler</button></div>
    </form>`;
    $("#f-kind").onchange = e => { kind = e.target.value; c = { ...c, ...collect() }; draw(); };
    $("#f-cancel").onclick = () => { box.innerHTML = ""; };
    $("#pf").onsubmit = async e => {
      e.preventDefault();
      const body = collect();
      const r = await act(() => edit ? api(`/api/printers/${c.id}`, { method: "PUT", body }) : api("/api/printers", { body }),
        edit ? "Imprimante mise à jour" : "Imprimante ajoutée, connexion en cours…");
      if (r) { await refreshPrinters(); renderSettings(); }
    };
    box.scrollIntoView({ behavior: "smooth", block: "nearest" });
    $("#f-name").focus();
  };
  const collect = () => {
    const v = id => { const el = $(id); return el ? el.value.trim() : undefined; };
    const body = { kind, name: v("#f-name"), host: v("#f-host"), model: v("#f-model"), serial: v("#f-serial"),
      access_code: v("#f-code"), port: v("#f-port") ? +v("#f-port") : undefined, api_key: v("#f-apikey"),
      camera_url: v("#f-cam"), room: v("#f-room"), tags: v("#f-tags") };
    if ($("#f-enabled")) body.enabled = $("#f-enabled").checked ? 1 : 0;
    Object.keys(body).forEach(k => body[k] === undefined && delete body[k]);
    return body;
  };
  draw();
}
