/* Vigie 2.0 — cœur de l'interface : état, temps réel, Atelier, mode Ultra simplifié. Sans dépendance externe. */
"use strict";

const S = {
  user: null, version: "", printers: new Map(), queue: [], plan: null, history: null, historyAt: 0,
  route: "atelier", ws: null, wsOk: false, pending: null, dragging: false, renderT: 0, lastRoute: "",
};
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const pref = {
  get(k, d) { try { const v = localStorage.getItem("vigie2." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("vigie2." + k, JSON.stringify(v)); } catch { /* ignoré */ } },
};
const isUltra = () => document.documentElement.classList.contains("ultra");
const isPhone = () => matchMedia("(max-width: 700px)").matches;

// ---------- utilitaires ----------
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
async function api(path, opts = {}) {
  const init = { method: opts.method || (opts.body !== undefined ? "POST" : "GET"), headers: {}, keepalive: !!opts.keepalive };
  if (opts.body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(opts.body); }
  const r = await fetch(path, init);
  let data = null;
  try { data = await r.json(); } catch { /* pas de JSON */ }
  if (r.status === 401 && !path.startsWith("/api/login") && !path.startsWith("/api/session")) { boot(); throw new Error("Session expirée."); }
  if (!r.ok) throw new Error((data && data.detail) || `Erreur ${r.status}`);
  return data;
}
const cleanName = n => String(n || "").replace(/\.(gcode\.3mf|gcode|3mf|bgcode)$/i, "").replace(/_v\d+$/, "");
function fmtDur(s) {
  if (s == null || isNaN(s)) return "—";
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h >= 24) return `${Math.floor(h / 24)} j ${h % 24} h`;
  return h ? `${h} h ${String(m).padStart(2, "0")}` : `${Math.max(m, 1)} min`;
}
function fmtClock(ts) {
  if (!ts) return "—";
  const d = new Date(ts * 1000), now = new Date();
  const hm = d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }).replace(":", " h ");
  if (d.toDateString() === now.toDateString()) return hm;
  const tm = new Date(now); tm.setDate(now.getDate() + 1);
  if (d.toDateString() === tm.toDateString()) return `demain ${hm}`;
  const ye = new Date(now); ye.setDate(now.getDate() - 1);
  if (d.toDateString() === ye.toDateString()) return `hier ${hm}`;
  return d.toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" }) + " " + hm;
}
const COLOR_NAMES = [["blanc", "#FFFFFF"], ["gris clair", "#C8C8C8"], ["gris", "#8E9089"], ["gris foncé", "#4A4A4A"], ["noir", "#111111"],
  ["rouge", "#D62828"], ["bordeaux", "#7A1E2B"], ["orange", "#F28C28"], ["jaune", "#F5D90A"], ["or", "#C9A227"], ["beige", "#D9C3A0"],
  ["marron", "#6B4226"], ["vert clair", "#8BD45B"], ["vert", "#2E9E44"], ["vert foncé", "#1E5631"], ["kaki", "#6B6B3A"],
  ["turquoise", "#2EC4B6"], ["cyan", "#22B8E0"], ["bleu clair", "#7FB7F0"], ["bleu", "#1E6FD9"], ["bleu marine", "#1B2A5C"],
  ["violet", "#7B3FB5"], ["lavande", "#B49DDB"], ["rose", "#F28BB6"], ["magenta", "#D1288C"], ["argent", "#A8A9AD"]];
function rgbOf(h) { h = String(h || "").replace("#", ""); if (h.length < 6) return null; const n = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)); return n.some(isNaN) ? null : n; }
function colorDist(a, b) {
  const x = rgbOf(a), y = rgbOf(b); if (!x || !y) return 999;
  const rm = (x[0] + y[0]) / 2, dr = x[0] - y[0], dg = x[1] - y[1], db = x[2] - y[2];
  return Math.sqrt((2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db) / 3;
}
function colorName(hex) {
  if (!rgbOf(hex)) return "";
  const mine = (S.customColors || []).filter(c => colorDist(c.hex, hex) <= 12);
  if (mine.length) return mine.reduce((b, c) => colorDist(c.hex, hex) < colorDist(b.hex, hex) ? c : b).name;
  return COLOR_NAMES.reduce((b, c) => colorDist(c[1], hex) < colorDist(b[1], hex) ? c : b)[0];
}
const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
const sortedPrinters = () => [...S.printers.values()].sort((a, b) => (a.sort_order - b.sort_order) || (a.id - b.id));
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

const ICON = {
  printer: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/><path d="M3.5 8.5h17"/><path d="M10.5 8.5v3.2h3V8.5"/><path d="M12 11.7v1.6"/><path d="M7 17.2h10" stroke-linecap="round"/></svg>`,
  check: `<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2 5 8.5l4.5-5"/></svg>`,
  grip: `<svg viewBox="0 0 14 14" fill="currentColor"><circle cx="5" cy="3" r="1.2"/><circle cx="9" cy="3" r="1.2"/><circle cx="5" cy="7" r="1.2"/><circle cx="9" cy="7" r="1.2"/><circle cx="5" cy="11" r="1.2"/><circle cx="9" cy="11" r="1.2"/></svg>`,
  edit: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M10.5 3 13 5.5 6 12.5H3.5V10z"/></svg>`,
  close: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>`,
  file: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>`,
  send: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5"/></svg>`,
};

// ---------- état d'une imprimante, en mots ----------
function printerState(p) {
  if (!p.online) return { cls: "", label: "Hors ligne" };
  if (p.status === "printing") return { cls: "printing", label: "Imprime" };
  if (p.status === "paused") return { cls: "wait", label: "En pause" };
  if (p.status === "error") return { cls: "error", label: "Erreur" };
  if (p.run && p.status !== "printing") return { cls: "printing", label: "Démarrage…" };
  if (!p.plate_clear) return { cls: "wait", label: "Plateau à vider" };
  if (!p.queue_enabled) return { cls: "idle", label: "Libre · hors file" };
  return { cls: "idle", label: "Libre" };
}
function filDots(slots) {
  const used = (slots || []).filter(s => !s.empty && s.color);
  if (!used.length) return `<span class="muted">—</span>`;
  return `<span class="fils">${used.map(s => {
    const tip = [s.label, [s.type, s.name && !/^déclarée/.test(s.name) ? s.name : ""].filter(Boolean).join(" "), cap(colorName(s.color))].filter(Boolean).join(" · ");
    return `<i class="fil" style="background:${esc(s.color)}" data-tip="${esc(tip)}"></i>`;
  }).join("")}</span>`;
}
function fileDots(filaments) {
  const f = (filaments || []).filter(x => x.color);
  if (!f.length) return `<span class="muted">—</span>`;
  return `<span class="fils">${f.map(x => `<i class="fil" style="background:${esc(x.color)}" data-tip="${esc(`${x.type || ""} ${cap(colorName(x.color))}${x.grams ? ` · ${Math.round(x.grams)} g` : ""}`)}"></i>`).join("")}</span>`;
}
// Infobulles (noms des filaments) : une seule, posée au-dessus de l'élément survolé.
let tipEl = null;
document.addEventListener("mouseover", e => {
  const t = e.target.closest && e.target.closest("[data-tip]");
  if (tipEl) { tipEl.remove(); tipEl = null; }
  if (!t) return;
  tipEl = document.createElement("div");
  tipEl.className = "tip"; tipEl.textContent = t.dataset.tip;
  document.body.append(tipEl);
  const r = t.getBoundingClientRect(), w = tipEl.offsetWidth;
  tipEl.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + "px";
  tipEl.style.top = (r.top - tipEl.offsetHeight - 8) + "px";
});

// ---------- démarrage et connexion ----------
async function boot() {
  if (S.ws) { S.ws.onclose = null; S.ws.close(); S.ws = null; }
  let s;
  try { s = await api("/api/session"); } catch { s = { user: null }; }
  if (s.setup || !s.user) return renderAuth(!!s.setup);
  S.user = s.user; S.version = s.version || "";
  $("#top").hidden = false; $("#mbar").hidden = false;
  try { S.customColors = (await api("/api/colors")).colors; } catch { S.customColors = []; }
  await Promise.all([refreshPrinters(), refreshQueue()]);
  connectWs();
  route();
  setInterval(() => { refreshQueue(); }, 60000);
  if (typeof loadPlateau === "function") loadPlateau();
  setInterval(() => { if (!document.hidden) render(); }, 30000);   // heures et durées qui avancent
}
function renderAuth(setup) {
  $("#top").hidden = true; $("#mbar").hidden = true;
  $("#view").innerHTML = `<div class="auth"><form id="auth-form">
      <h1><span class="brand"><span class="logo"></span></span>Vigie</h1>
      <p class="muted" style="margin:0 0 8px">${setup ? "Première ouverture : crée le compte administrateur." : "Connecte-toi pour voir l'atelier."}</p>
      <label>Nom d'utilisateur <input class="inp" id="u" autocomplete="username" required></label>
      <label>Mot de passe <input class="inp" id="p" type="password" autocomplete="${setup ? "new-password" : "current-password"}" minlength="${setup ? 8 : 1}" required></label>
      <p class="err" id="auth-err" hidden></p>
      <button class="btn primary big" type="submit">${setup ? "Créer le compte" : "Se connecter"}</button>
    </form></div>`;
  $("#auth-form").onsubmit = async e => {
    e.preventDefault();
    try { await api(setup ? "/api/setup" : "/api/login", { body: { username: $("#u").value, password: $("#p").value } }); boot(); }
    catch (err) { const el = $("#auth-err"); el.textContent = err.message; el.hidden = false; }
  };
  $("#u").focus();
}
async function refreshPrinters() {
  const d = await api("/api/printers");
  S.printers = new Map(d.printers.map(p => [p.id, p]));
}
async function refreshQueue() {
  try {
    const [q, plan] = await Promise.all([api("/api/queue"), api("/api/plan?hours=72")]);
    S.queue = q.items; S.autoDispatch = q.auto_dispatch; S.plan = plan;
  } catch { /* garde l'ancien état */ }
  render();
}
let queueT = 0;
const scheduleQueue = () => { clearTimeout(queueT); queueT = setTimeout(refreshQueue, 300); };

function connectWs() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  S.ws = ws;
  ws.onopen = () => { S.wsOk = true; srv(); };
  ws.onclose = ev => {
    S.wsOk = false; srv();
    if (ev.code === 4401) return boot();
    setTimeout(() => { if (S.ws === ws) connectWs(); }, 3000);
  };
  ws.onmessage = ev => onMessage(JSON.parse(ev.data));
  const ping = setInterval(() => { if (ws.readyState === 1) ws.send("ping"); else if (ws.readyState > 1) clearInterval(ping); }, 25000);
}
function srv() {
  $("#srv").classList.toggle("ok", S.wsOk);
  $("#srv-t").textContent = S.wsOk ? "Serveur en ligne" : "Reconnexion…";
}
function onMessage(m) {
  if (m.type === "hello") { m.printers.forEach(p => S.printers.set(p.id, p)); render(); }
  else if (m.type === "state") { S.printers.set(m.printer.id, m.printer); render(); }
  else if (m.type === "removed") { S.printers.delete(m.printer_id); render(); }
  else if (m.type === "queue" || m.type === "files") scheduleQueue();
  else if (m.type === "colors") { S.customColors = m.colors; render(); }
  else if (m.type === "job") {
    S.historyAt = 0; scheduleQueue();
    if (typeof loadPlateau === "function") setTimeout(loadPlateau, 25000);   // laisser la tête se dégager avant la photo
    const p = S.printers.get(m.printer_id);
    const lab = { finished: "a fini", error: "s'est arrêtée sur une erreur", cancelled: "a été annulée" }[m.status];
    if (p && lab) notify(`${p.name} ${lab}${m.status === "finished" ? " : le plateau t'attend" : ""}.`, m.status !== "finished");
  } else if (m.type === "dispatched") {
    const p = S.printers.get(m.printer_id); scheduleQueue();
    notify(`${p ? p.name : "L'imprimante"} démarre ${cleanName(m.name)}.`);
  } else if (m.type === "dispatch_error") {
    const p = S.printers.get(m.printer_id); scheduleQueue();
    notify(`${p ? p.name : "L'imprimante"} n'a pas pu recevoir le fichier : ${m.message}`, true, 9000);
  } else if (m.type === "received") {
    scheduleQueue(); notify(`Reçu du ${m.source} : ${cleanName(m.name)}.`);
  } else if (m.type === "load_needed") {
    scheduleQueue(); notify(`${cleanName(m.name)} : aucune machine n'a les bons filaments chargés.`, true, 8000);
  }
}

// ---------- bandeau du bas : action différée avec « Annuler » ----------
let snackEl = null, snackT = 0;
function snack(html, { undo = null, ms = 5000, err = false } = {}) {
  if (snackEl) snackEl.remove();
  clearTimeout(snackT);
  const el = document.createElement("div");
  el.className = "snack" + (err ? " err" : ""); el.setAttribute("role", "status");
  el.innerHTML = `<span class="m">${html}</span>${undo ? `<button type="button">Annuler</button><span class="tm"></span>` : ""}`;
  document.body.append(el);
  snackEl = el;
  if (undo) {
    $("button", el).onclick = () => { undo(); hideSnack(); };
    const tm = $(".tm", el);
    tm.animate([{ transform: "scaleX(1)" }, { transform: "scaleX(0)" }], { duration: ms, easing: "linear", fill: "forwards" });
  }
  snackT = setTimeout(hideSnack, ms);
}
function hideSnack() {
  const el = snackEl; if (!el) return;
  snackEl = null; el.classList.add("out"); setTimeout(() => el.remove(), 200);
}
const notify = (text, err = false, ms = 5000) => snack(esc(text), { err, ms });

/** L'action ne part qu'au bout de 5 s ; « Annuler » l'abandonne. Une nouvelle action envoie tout de suite la précédente. */
function deferred(key, label, run, onUndo = null) {
  if (S.pending) commitPending();
  const p = { key, run, timer: setTimeout(() => commitPending(p), 5000) };
  S.pending = p;
  render();
  snack(esc(label), { undo: () => { clearTimeout(p.timer); if (S.pending === p) S.pending = null; if (onUndo) onUndo(); render(); } });
}
async function commitPending(p = S.pending, keepalive = false) {
  if (!p || S.pending !== p) return;
  clearTimeout(p.timer); S.pending = null;
  try { await p.run(keepalive); }
  catch (e) { notify(`Action impossible : ${e.message}`, true, 7000); }
  finally { render(); }
}
// Fenêtre fermée pendant le délai : l'action part quand même (elle a été demandée).
addEventListener("pagehide", () => { if (S.pending) commitPending(S.pending, true); });

// ---------- actions ----------
const clearPlate = p => deferred(`plate:${p.id}`, `Plateau de ${p.name} validé : la suite de la file peut partir.`,
  ka => api(`/api/printers/${p.id}/plate_clear`, { body: { clear: true }, keepalive: ka }));
const resumePrint = p => deferred(`resume:${p.id}`, `Reprise de l'impression sur ${p.name}.`,
  ka => api(`/api/printers/${p.id}/command`, { body: { action: "resume" }, keepalive: ka }));
const openConsole = id => window.open(`/static/v1.html#/p/${id}`, "_blank", "noopener");

/** Ce qui attend une main humaine, dans l'ordre des machines. */
function todos() {
  const out = [];
  for (const p of sortedPrinters()) {
    if (!p.online) continue;
    const job = cleanName((p.job || {}).name);
    if (p.status === "paused") {
      out.push({ key: `resume:${p.id}`, p, kind: "resume", t: `Reprendre l'impression — ${p.name}`,
        s: [job, (p.job || {}).progress != null ? `en pause à ${p.job.progress} %` : "en pause", p.detail && !/pause/i.test(p.detail) ? p.detail : ""].filter(Boolean).join(" · ") });
    } else if (p.status === "error" && !p.plate_clear) {
      out.push({ key: `plate:${p.id}`, p, kind: "plate", err: true, t: `Vider le plateau — ${p.name}`,
        s: `Arrêt sur erreur${p.detail ? ` : ${p.detail}` : ""}` });
    } else if ((p.status === "finished" || p.status === "idle") && !p.plate_clear && !p.run) {
      const next = nextFor(p.id);
      out.push({ key: `plate:${p.id}`, p, kind: "plate", t: `Vider le plateau — ${p.name}`,
        s: [p.status === "finished" && job ? `${job} est terminé` : "Plateau pas encore confirmé vide", next ? `ensuite : ${cleanName(next.file.name)}` : ""].filter(Boolean).join(" · ") });
    }
  }
  return out;
}
function nextFor(pid) {
  if (!S.plan) return null;
  const lane = S.plan.lanes.find(l => l.printer_id === pid);
  const seg = lane && lane.segments.find(s => s.kind === "planned");
  return seg ? S.queue.find(i => i.id === seg.queue_id) : null;
}
function plannedStart(item) {
  if (!S.plan) return null;
  for (const lane of S.plan.lanes) {
    const seg = lane.segments.find(s => s.queue_id === item.id);
    if (seg) return { at: seg.start, printer: lane.name, pid: lane.printer_id };
  }
  return null;
}
/** Heure à laquelle chaque machine sera libre, d'après le planning (fin du dernier segment). */
function freeAt(pid) {
  const now = Date.now() / 1000;
  const p = S.printers.get(pid);
  if (!p || !p.online) return Infinity;
  const lane = S.plan && S.plan.lanes.find(l => l.printer_id === pid);
  const ends = lane ? lane.segments.map(s => s.end) : [];
  let t = ends.length ? Math.max(...ends) : now;
  if (!ends.length && (p.status === "printing" || p.status === "paused")) t = now + ((p.job || {}).remaining_s || 0);
  if (!p.plate_clear && !ends.length) t = Math.max(t, now + 60);
  return t;
}

// ---------- routeur et rendu ----------
addEventListener("hashchange", route);
function route() {
  const h = location.hash.replace(/^#\/?/, "");
  S.route = h.startsWith("file") ? "file" : h.startsWith("historique") ? "historique" : "atelier";
  $$("#tabs a").forEach(a => a.classList.toggle("on", a.dataset.tab === S.route));
  if (S.route === "historique") loadHistory();
  render(true);
}
/** render(true) : tout de suite, avec l'animation d'entrée (changement d'onglet). Sinon : groupé, au plus un toutes les 200 ms. */
function render(enter = false) {
  if (!S.user) return;
  if (enter === true) { clearTimeout(S.renderT); S.renderT = 0; return paint(true); }
  if (S.renderT) return;
  S.renderT = setTimeout(() => { S.renderT = 0; paint(false); }, 200);
}
function paint(enter) {
  if (S.dragging) return;
  const view = $("#view");
  const scroll = view.scrollTop;
  const ultra = isUltra();
  const html = S.route === "file" ? (ultra ? ultraQueuePage() : queuePage())
    : S.route === "historique" ? historyPage()
    : (ultra ? ultraParcPage() : atelierPage());
  // Rien n'a changé à l'écran (températures, etc.) : on ne touche pas au DOM, le survol et les clics restent stables.
  if (!enter && html === S.lastHtml) return updateCounts(ultra);
  S.lastHtml = html;
  if (enter) view.innerHTML = html;
  else {   // mise à jour sur place : les éléments gardent leur identité (survol, clic en cours, focus)
    const tpl = document.createElement("template"); tpl.innerHTML = html;
    morph(view, tpl.content);
    const page = $(".page", view);
    if (page) page.style.animation = "none";
  }
  view.scrollTop = scroll;
  bindView(view);
  updateCounts(ultra);
}
function updateCounts(ultra) {
  const waiting = S.queue.filter(i => i.state === "waiting" || i.state === "hold").length;
  $("#qcount").textContent = waiting || "";
  $("#mode-switch .lab").textContent = ultra ? "Ultra simplifié" : "Normal";
}

/** Rend `to` (fragment) dans `from` en ne modifiant que ce qui diffère. */
function morph(from, to) {
  const a = [...from.childNodes], b = [...to.childNodes];
  for (let i = 0; i < b.length; i++) {
    const x = a[i], y = b[i];
    if (!x) { from.append(y.cloneNode(true)); continue; }
    if (x.nodeType !== y.nodeType || x.nodeName !== y.nodeName || (x.nodeType === 1 && x.dataset.q !== y.dataset.q)) {
      from.replaceChild(y.cloneNode(true), x); continue;
    }
    if (x.nodeType === 3 || x.nodeType === 8) { if (x.nodeValue !== y.nodeValue) x.nodeValue = y.nodeValue; continue; }
    for (const at of [...x.attributes]) if (!y.hasAttribute(at.name)) x.removeAttribute(at.name);
    for (const at of [...y.attributes]) if (x.getAttribute(at.name) !== at.value) x.setAttribute(at.name, at.value);
    if ("disabled" in x) x.disabled = y.disabled;
    morph(x, y);
  }
  for (let i = a.length - 1; i >= b.length; i--) a[i].remove();
}

function greeting() {
  const d = new Date(), h = d.getHours();
  const day = cap(d.toLocaleDateString("fr-FR", { weekday: "long" }));
  const part = h < 5 ? "nuit" : h < 12 ? "matin" : h < 14 ? "midi" : h < 18 ? "après-midi" : h < 23 ? "soir" : "nuit";
  return `${day} ${part}`;
}
function summary(tasks) {
  const ps = sortedPrinters();
  const printing = ps.filter(p => p.online && (p.status === "printing" || p.status === "paused")).length;
  const off = ps.filter(p => !p.online).length;
  const parts = [printing ? `${plural(printing, "machine imprime", "machines impriment")}` : "Aucune machine n'imprime",
    tasks.length ? `${tasks.length} ${tasks.length > 1 ? "t'attendent" : "t'attend"}` : "rien ne t'attend"];
  let s = parts.join(", ");
  if (off) s += `, ${off} hors ligne`;
  return s + ".";
}

// ----- Atelier (mode normal) -----
function atelierPage() {
  const tasks = todos();
  const next = S.queue.filter(i => i.state === "waiting" || i.state === "hold");
  return `<div class="page">
    <div class="hello"><h1>${esc(greeting())}</h1><p>${esc(summary(tasks))}</p></div>
    ${tasks.length ? `<section class="sec"><div class="sec-h"><h2>À faire</h2><span class="n">${tasks.length}</span></div>
      <div class="todo">${tasks.map(taskHtml).join("")}</div></section>` : ""}
    <section class="sec"><div class="sec-h"><h2>Machines</h2><span class="n">${S.printers.size}</span></div>
      ${machinesTable()}
      <div class="later">Résine, découpe laser et impression UV : à relier plus tard.</div></section>
    <section class="sec"><div class="sec-h"><h2>Ensuite</h2><span class="n">${next.length || ""}</span><span class="grow"></span>
      ${next.length > 6 ? `<a class="lnk" href="#/file">Toute la file</a>` : ""}</div>
      ${next.length ? queueTable(next.slice(0, 6), { compact: true }) : `<div class="empty">Rien en attente. Glisse un fichier dans la fenêtre pour l'ajouter.</div>`}</section>
  </div>`;
}
function taskHtml(t) {
  const done = S.pending && S.pending.key === t.key;
  const v = t.kind === "plate" && typeof plateVerdict === "function" ? plateVerdict(t.p) : null;
  const conf = S.confirm === t.key && !done;
  const cls = ["task", t.err ? "err" : "", done ? "done" : "", v && v.cls === "ok" ? "ok" : "", conf ? "confirm" : ""].filter(Boolean).join(" ");
  let side = "";
  if (conf) {
    side = `<div class="task-side conf"><span>Valider quand même ?</span>
      <button type="button" class="btn primary sm" data-confirm="${esc(t.key)}">Oui, il est vide</button>
      <button type="button" class="btn sm" data-unconfirm>Non</button></div>`;
  } else if (t.kind === "plate" && v !== undefined && !(v && v.nobtn)) {
    side = `<div class="task-side">${v && v.photo ? `<button type="button" class="thumb-btn" data-photo="${t.p.id}" style="background-image:url('${esc(v.photo)}')" aria-label="Agrandir la photo du plateau"></button>` : ""}
      ${S.plateau && S.plateau.dispo ? `<button type="button" class="btn sm" data-verif="${t.p.id}" ${v && v.busy ? "disabled" : ""}>${v && v.busy ? "Vérification…" : "Vérifier le plateau"}</button>` : ""}</div>`;
  }
  return `<div class="${cls}">
    <button type="button" class="task-main" data-task="${esc(t.key)}" ${done ? "disabled" : ""}>
      <span class="chk">${ICON.check}</span>
      <span class="body"><div class="t">${esc(t.t)}</div><div class="s">${esc(t.s)}</div>${v ? `<div class="v ${v.cls}">${esc(v.text)}</div>` : ""}</span>
    </button>${side}</div>`;
}
function machinesTable() {
  const rows = sortedPrinters().map(p => {
    const st = printerState(p), j = p.job || {};
    const active = p.online && (p.status === "printing" || p.status === "paused");
    const now = Date.now() / 1000;
    const job = active
      ? `<div class="jn">${esc(cleanName(j.name))}</div><div class="bar"><span class="track${p.status === "paused" ? " paused" : ""}"><b style="width:${Math.max(0, Math.min(100, j.progress || 0))}%"></b></span><span class="pct">${j.progress ?? 0} %</span></div>`
      : p.online && p.status === "finished" && j.name ? `<div class="jn muted">${esc(cleanName(j.name))}</div><div class="fsub">terminé</div>`
      : `<span class="none">—</span>`;
    const end = active && p.status === "printing" && j.remaining_s != null
      ? `${esc(fmtClock(now + j.remaining_s))}<small>dans ${esc(fmtDur(j.remaining_s))}</small>`
      : p.status === "paused" && p.online ? `<span class="muted">en pause</span>` : `<span class="muted">—</span>`;
    return `<tr class="click" data-console="${p.id}" title="Ouvrir la console de ${esc(p.name)}">
      <td class="c-main"><div class="mach"><span class="ico">${ICON.printer}</span><div style="min-width:0"><div class="nm">${esc(p.name)}</div><span class="st ${st.cls}"><i></i>${esc(st.label)}</span></div></div></td>
      <td class="c-full job">${job}</td>
      <td class="c-side end">${end}</td>
      <td class="c-hide">${filDots(p.slots)}</td></tr>`;
  }).join("");
  return `<table class="tbl"><thead><tr><th style="width:30%">Machine</th><th>Travail en cours</th><th style="width:120px">Fin</th><th style="width:120px">Filaments</th></tr></thead><tbody>${rows}</tbody></table>`;
}
function queueTarget(item) {
  if (item.target_type === "printer") { const p = S.printers.get(+item.target_value); return p ? p.name : "?"; }
  if (item.target_type === "group") return item.target_value;
  const ps = plannedStart(item); return ps ? ps.printer : "Automatique";
}
function shortReason(item) {
  if (item.state === "hold") return "Mis de côté";
  if (item.state === "launched") return item.running_on.map(r => r.printer).join(", ") ? `Imprime sur ${item.running_on.map(r => r.printer).join(", ")}` : "Lancé";
  if (item.state === "done") return "Terminé";
  return item.reason || "";
}
function queueTable(items, { compact = false, ultra = false } = {}) {
  const rows = items.map(item => {
    const pl = item.plate_info || {}, ps = plannedStart(item);
    const start = item.state === "hold" ? `<span class="tag">De côté</span>`
      : item.state === "launched" ? `<span class="tag ok">En cours</span>`
      : item.state === "done" ? `<span class="tag">Terminé</span>`
      : ps ? `<span class="num">${esc(fmtClock(ps.at))}</span>` : `<span class="muted">—</span>`;
    const waitCls = item.state === "waiting" && !/^Prêt/.test(item.reason || "") ? " wait" : "";
    const qty = item.quantity > 1 ? ` <span class="muted">× ${item.quantity - item.done_count}</span>` : "";
    const drag = item.state === "waiting" || item.state === "hold";
    return `<tr data-q="${item.id}" ${drag && !ultra ? `draggable="true"` : ""}>
      ${ultra ? "" : `<td class="c-hide handle" title="Glisser pour changer l'ordre">${drag ? ICON.grip : ""}</td>`}
      ${ultra ? "" : `<td class="c-hide" style="width:64px">${fileDots(pl.filaments)}</td>`}
      <td class="c-main"><div class="fname">${esc(cleanName(item.file ? item.file.name : "?"))}${qty}</div>${compact && !ultra ? "" : `<div class="fsub${waitCls}">${esc(shortReason(item))}</div>`}</td>
      <td class="c-hide">${esc(queueTarget(item))}</td>
      <td class="c-hide num nowrap">${esc(fmtDur(pl.time_s))}</td>
      <td class="c-side nowrap">${start}</td>
      ${ultra ? `<td class="r"><button class="btn" data-edit="${item.id}">Modifier</button></td>`
        : compact ? "" : `<td class="c-side"><div class="row-actions"><button class="icon-btn" data-edit="${item.id}" title="Modifier" aria-label="Modifier">${ICON.edit}</button></div></td>`}
    </tr>`;
  }).join("");
  return `<table class="tbl" data-queue><thead><tr>
    ${ultra ? "" : `<th style="width:22px"></th><th>Couleur</th>`}
    <th>Fichier</th><th style="width:160px">Machine</th><th style="width:90px">Durée</th><th style="width:140px">Début prévu</th>${ultra || !compact ? `<th style="width:${ultra ? 100 : 44}px"></th>` : ""}
  </tr></thead><tbody>${rows}</tbody></table>`;
}

// ----- Ultra simplifié : Parc -----
function ultraParcPage() {
  const rows = sortedPrinters().map(p => {
    const st = printerState(p), j = p.job || {};
    const active = p.online && (p.status === "printing" || p.status === "paused");
    const pend = S.pending && (S.pending.key === `plate:${p.id}` || S.pending.key === `resume:${p.id}`);
    let action = "", note = "";
    if (p.online && p.status === "paused") action = `<button class="btn primary" data-act="resume:${p.id}" ${pend ? "disabled" : ""}>Reprendre</button>`;
    else if (p.online && !p.plate_clear && !p.run && ["finished", "idle", "error"].includes(p.status)) {
      const v = typeof plateVerdict === "function" ? plateVerdict(p) : null;
      action = `${S.plateau && S.plateau.dispo ? `<button class="btn" data-verif="${p.id}" ${v && v.busy ? "disabled" : ""}>${v && v.busy ? "Vérification…" : "Vérifier"}</button> ` : ""}<button class="btn primary" data-act="plate:${p.id}" ${pend ? "disabled" : ""}>Plateau vidé</button>`;
      if (v) note = `<div class="uv ${v.cls}">${v.photo ? `<a href="#" data-photo="${p.id}">photo</a> · ` : ""}${esc(v.text)}</div>`;
    }
    else if (p.online && p.camera) action = `<button class="btn" data-act="cam:${p.id}">Caméra</button>`;
    return `<tr><td class="c-main"><b>${esc(p.name)}</b></td><td class="c-side"><span class="st ${st.cls}"><i></i>${esc(st.label)}</span>${note}</td>
      <td class="c-full">${active ? `${esc(cleanName(j.name))} · ${j.progress ?? 0} %` : "—"}</td>
      <td class="c-hide num">${active && p.status === "printing" ? esc(fmtClock(Date.now() / 1000 + (j.remaining_s || 0))) : "—"}</td>
      <td class="c-hide">${filDots(p.slots)}</td><td class="c-full r">${action}</td></tr>`;
  }).join("");
  const grey = ["Résine", "Découpe laser", "Impression UV"].map(n =>
    `<tr class="grey"><td class="c-main">${n}</td><td class="c-side">Pas encore relié</td><td class="c-hide">—</td><td class="c-hide">—</td><td class="c-hide">—</td><td class="c-hide"></td></tr>`).join("");
  const next = S.queue.filter(i => i.state === "waiting" || i.state === "hold");
  return `<div class="page">
    <h2 class="ut">Machines</h2>
    <table class="tbl"><thead><tr><th>Machine</th><th>État</th><th>Travail</th><th>Fin</th><th>Chargé</th><th style="width:130px"></th></tr></thead><tbody>${rows}${grey}</tbody></table>
    <h2 class="ut">File d'attente</h2>
    ${next.length ? queueTable(next, { ultra: true }) : `<p class="muted">Rien en attente.</p>`}
  </div>`;
}
function ultraQueuePage() {
  const items = S.queue.filter(i => i.state !== "done");
  const done = S.queue.filter(i => i.state === "done");
  return `<div class="page"><h2 class="ut">File d'attente</h2>
    ${items.length ? queueTable(items, { ultra: true }) : `<p class="muted">Rien en attente.</p>`}
    ${done.length ? `<h2 class="ut">Terminé (24 h)</h2>${queueTable(done, { ultra: true })}` : ""}</div>`;
}

// ----- liaisons -----
function bindView(view) {
  $$("[data-task]", view).forEach(b => b.onclick = () => {
    const [kind, id] = b.dataset.task.split(":"); const p = S.printers.get(+id);
    if (!p) return;
    if (kind === "plate") onPlateTask(p, b.dataset.task); else if (kind === "resume") resumePrint(p);
  });
  $$("[data-confirm]", view).forEach(b => b.onclick = () => { const p = S.printers.get(+b.dataset.confirm.split(":")[1]); S.confirm = null; if (p) clearPlate(p); });
  $$("[data-unconfirm]", view).forEach(b => b.onclick = () => { S.confirm = null; render(); });
  $$("[data-verif]", view).forEach(b => b.onclick = e => { e.stopPropagation(); checkPlate(+b.dataset.verif, "demande"); });
  $$("[data-photo]", view).forEach(b => b.onclick = e => { e.stopPropagation(); openPhoto(+b.dataset.photo); });
  $$("[data-act]", view).forEach(b => b.onclick = () => {
    const [kind, id] = b.dataset.act.split(":"); const p = S.printers.get(+id);
    if (!p) return;
    if (kind === "plate") onPlateTask(p, b.dataset.act); else if (kind === "resume") resumePrint(p); else if (kind === "cam") openConsole(p.id);
  });
  $$("[data-console]", view).forEach(r => r.onclick = () => openConsole(+r.dataset.console));
  $$("[data-edit]", view).forEach(b => b.onclick = e => { e.stopPropagation(); editQueueItem(+b.dataset.edit); });
  $$("[data-queue]", view).forEach(bindDrag);
  if (typeof bindQueuePage === "function") bindQueuePage(view);
}
/** Glisser-déposer des lignes de la file : l'ordre est envoyé au serveur au lâcher. */
function bindDrag(table) {
  let from = null;
  $$("tr[draggable=true]", table).forEach(row => {
    row.ondragstart = e => { from = row; S.dragging = true; row.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", row.dataset.q); };
    row.ondragend = () => { row.classList.remove("dragging"); S.dragging = false; $$(".drop-before", table).forEach(r => r.classList.remove("drop-before")); };
    row.ondragover = e => { if (!from) return; e.preventDefault(); $$(".drop-before", table).forEach(r => r.classList.remove("drop-before")); if (row !== from) row.classList.add("drop-before"); };
    row.ondrop = e => {
      e.preventDefault(); if (!from || from === row) return;
      row.before(from);
      const shown = $$("tr[data-q]", table).map(r => +r.dataset.q);
      // L'ordre complet : les lignes visibles dans leur nouvel ordre, puis les autres travaux en attente.
      const rest = S.queue.filter(i => (i.state === "waiting" || i.state === "hold") && !shown.includes(i.id)).map(i => i.id);
      const ids = [...shown.filter(id => { const it = S.queue.find(i => i.id === id); return it && (it.state === "waiting" || it.state === "hold"); }), ...rest];
      S.dragging = false; from = null;
      api("/api/queue/reorder", { body: { ids } }).then(scheduleQueue).catch(err => { notify(`Ordre non enregistré : ${err.message}`, true); scheduleQueue(); });
    };
  });
}

// ----- mode Ultra simplifié <-> complet -----
$("#mode-switch").onclick = e => { e.stopPropagation(); openModeMenu(e.currentTarget); };

// ---------- panneaux latéraux (Ajouter un fichier, Assistant, Modifier) ----------
function openDrawer(title, bodyHtml, footHtml = "", { onClose, id = "" } = {}) {
  closeDrawer(true);
  const scrim = document.createElement("div"); scrim.className = "scrim";
  const d = document.createElement("aside");
  d.className = "drawer"; d.setAttribute("role", "dialog"); d.setAttribute("aria-label", title); d.dataset.id = id;
  d.innerHTML = `<div class="dh"><h3>${esc(title)}</h3><button class="icon-btn" data-close aria-label="Fermer">${ICON.close}</button></div>
    <div class="db">${bodyHtml}</div>${footHtml !== null ? `<div class="df">${footHtml}</div>` : ""}`;
  document.body.append(scrim, d);
  scrim.onclick = () => closeDrawer();
  $("[data-close]", d).onclick = () => closeDrawer();
  d._onClose = onClose;
  return d;
}
function closeDrawer(instant = false) {
  const d = $(".drawer"), s = $(".scrim");
  if (!d) return;
  if (d._onClose) d._onClose();
  if (instant || isUltra()) { d.remove(); if (s) s.remove(); return; }
  d.classList.add("out"); if (s) s.classList.add("out");
  setTimeout(() => { d.remove(); if (s) s.remove(); }, 200);
}
addEventListener("keydown", e => { if (e.key === "Escape" && $(".drawer")) closeDrawer(); });

// ----- Modifier un travail de la file -----
function editQueueItem(id) {
  const item = S.queue.find(i => i.id === id);
  if (!item) return;
  const cur = item.target_type === "printer" ? `p:${item.target_value}` : item.target_type === "group" ? `g:${item.target_value}` : "auto";
  const opts = [`<option value="auto">Automatique (la première libre)</option>`,
    ...sortedPrinters().map(p => `<option value="p:${p.id}" ${cur === `p:${p.id}` ? "selected" : ""}>${esc(p.name)}</option>`)];
  if (item.target_type === "group") opts.push(`<option value="${esc(cur)}" selected>Groupe ${esc(item.target_value)}</option>`);
  const d = openDrawer("Modifier", `
    <div class="preview"><div class="pv" style="${item.file && item.file.thumbs && item.file.thumbs.length ? `background-image:url('/api/files/${item.file.id}/thumb/${item.plate}')` : ""}">${item.file && item.file.thumbs && item.file.thumbs.length ? "" : ICON.file}</div>
      <div><div class="pn">${esc(cleanName(item.file ? item.file.name : "?"))}</div><div class="pd">${esc(fmtDur((item.plate_info || {}).time_s))} · ${esc(shortReason(item))}</div></div></div>
    <div class="kv">
      <div><span class="k">Machine</span><span class="v"><select class="sel" id="e-target">${opts.join("")}</select></span></div>
      <div><span class="k">Exemplaires</span><span class="v"><input class="inp" id="e-qty" type="number" min="${Math.max(1, item.done_count)}" max="999" value="${item.quantity}"></span></div>
      <div><span class="k">Mettre de côté</span><span class="v"><label style="display:flex;gap:8px;align-items:center;cursor:pointer"><input type="checkbox" id="e-hold" ${item.hold ? "checked" : ""}> Ne pas lancer pour l'instant</label></span></div>
      <div><span class="k">Note</span><span class="v"><input class="inp" id="e-notes" value="${esc(item.notes || "")}" placeholder="Facultatif"></span></div>
    </div>
    <p class="note"><button class="lnk" id="e-del" type="button" style="color:var(--err)">Retirer de la file…</button></p>`,
    `<button class="btn primary big" id="e-save">Enregistrer</button>`, { id: "edit" });
  if (cur === "auto") $("#e-target", d).value = "auto";
  $("#e-save", d).onclick = async () => {
    const v = $("#e-target", d).value;
    const body = { quantity: +$("#e-qty", d).value || 1, hold: $("#e-hold", d).checked ? 1 : 0, notes: $("#e-notes", d).value,
      target_type: v === "auto" ? "auto" : v.startsWith("p:") ? "printer" : "group", target_value: v === "auto" ? "" : v.slice(2) };
    $("#e-save", d).disabled = true;
    try { await api(`/api/queue/${id}`, { method: "PUT", body }); closeDrawer(); notify("Modifications enregistrées."); scheduleQueue(); }
    catch (e) { notify(e.message, true); $("#e-save", d).disabled = false; }
  };
  $("#e-del", d).onclick = () => {
    closeDrawer();
    S.queue = S.queue.filter(i => i.id !== id); render();
    deferred(`del:${id}`, `${cleanName(item.file ? item.file.name : "Travail")} retiré de la file.`,
      ka => api(`/api/queue/${id}`, { method: "DELETE", keepalive: ka }).finally(scheduleQueue),
      scheduleQueue);   // « Annuler » : la ligne revient
  };
}

// ---------- démarrage ----------
$("#btn-add").onclick = () => openAddPanel();
$("#m-add").onclick = () => openAddPanel();
$("#btn-assist").onclick = () => openAssistant();
$("#m-assist").onclick = () => openAssistant();
boot();
