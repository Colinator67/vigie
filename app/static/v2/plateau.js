/* Vigie 2.0 — vérification du plateau par la caméra et Claude (côté page).
   Le travail est fait par le pont (assistant/pont.mjs, port 8791). Une vérification ne valide JAMAIS le plateau
   toute seule : elle aide Colin à décider (case mise en avant si libre, confirmation de plus sinon). */
"use strict";

const PONT = `${location.protocol}//${location.hostname}:8791`;
S.plateau = { dispo: null, connecte: false, cle_api: false, auto_lancer: false, verdicts: {}, busy: new Set(), lastEnd: {}, asked: new Set() };

async function pont(p, opts = {}) {
  const r = await fetch(PONT + p, { credentials: "include", method: opts.method || (opts.body ? "POST" : "GET"),
    headers: opts.body ? { "Content-Type": "application/json" } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const d = await r.json().catch(() => null);
  if (!r.ok) throw new Error((d && d.detail) || `Erreur ${r.status}`);
  return d;
}
async function loadPlateau() {
  const P = S.plateau;
  try {
    const d = await pont("/plateau");
    Object.assign(P, { dispo: true, connecte: d.connecte, cle_api: d.cle_api, auto_lancer: d.auto_lancer, verdicts: d.verdicts || {} });
  } catch { P.dispo = false; }
  // Fin de la dernière impression de chaque machine qui attend : un verdict plus ancien ne vaut plus.
  await Promise.all(sortedPrinters().filter(p => p.online && !p.plate_clear).map(p =>
    api(`/api/printers/${p.id}/jobs?limit=1`).then(d => { const j = d.jobs[0]; P.lastEnd[p.id] = j ? (j.ended || j.started) : 0; }).catch(() => {})));
  render();
  autoPlate();
}
/** Page ouverte : photo automatique quand une machine a fini et qu'une suite attend dans la file. */
function autoPlate() {
  const P = S.plateau;
  if (!P.dispo || !P.connecte) return;
  const waiting = S.queue.some(i => i.state === "waiting");
  if (!waiting) return;
  for (const p of sortedPrinters()) {
    if (!(p.online && p.status === "finished" && !p.plate_clear && !p.run)) continue;
    const k = `${p.id}:${P.lastEnd[p.id] || 0}`;
    if (P.asked.has(k) || validVerdict(p)) continue;
    P.asked.add(k);
    checkPlate(p.id, "fin");
  }
}
async function checkPlate(pid, declencheur = "demande") {
  const P = S.plateau;
  if (P.busy.has(pid)) return;
  P.busy.add(pid); render();
  try { P.verdicts[pid] = await pont("/plateau/verifier", { body: { printer_id: pid, declencheur } }); }
  catch (e) { notify(`Vérification impossible : ${/fetch/i.test(e.message) ? "le pont de l'assistant ne répond pas." : e.message}`, true, 7000); }
  finally { P.busy.delete(pid); render(); }
}
function validVerdict(p) {
  const v = S.plateau.verdicts[p.id];
  if (!v) return null;
  const now = Date.now() / 1000;
  if (v.at < (S.plateau.lastEnd[p.id] || 0) - 60 || now - v.at > 12 * 3600) return null;
  return v;
}
const hhmm = ts => new Date(ts * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }).replace(":", " h ");
const photoUrl = v => v && v.photo ? `${PONT}/plateau/photo/${v.photo}` : "";

/** Ce qu'il faut afficher sur la ligne « Vider le plateau ». */
function plateVerdict(p) {
  const P = S.plateau;
  if (P.dispo === null) return null;
  if (P.dispo === false) return { cls: "muted", text: "Vérification par la caméra indisponible : le pont de l'assistant ne répond pas.", nobtn: true };
  if (P.busy.has(p.id)) return { cls: "busy", text: "Photo et analyse en cours…", busy: true };
  const v = validVerdict(p);
  if (!v) return P.connecte ? null : { cls: "muted", text: "Vérification indisponible : connecte Claude." };
  const base = { photo: photoUrl(v), at: v.at, raw: v };
  if (v.statut === "sans_camera") return { ...base, cls: "muted", text: "Pas de caméra joignable pour cette machine." };
  if (v.statut === "en_cours") return { ...base, cls: "muted", text: "Impression en cours : la vérification se fera une fois la machine arrêtée." };
  if (v.statut === "indisponible") return { ...base, cls: "muted", text: "Vérification indisponible : connecte Claude." };
  if (v.statut === "erreur") return { ...base, cls: "muted", text: `Vérification impossible : ${v.message || "erreur"}` };
  if (v.libre === true) return { ...base, cls: "ok", libre: true, text: `Plateau libre d'après la caméra, vu à ${hhmm(v.at)}.` };
  if (v.libre === false) return { ...base, cls: "warn", libre: false, text: `Pièce encore sur le plateau d'après la caméra${v.raison ? ` : ${v.raison}` : ""} (vu à ${hhmm(v.at)}).` };
  return { ...base, cls: "warn", libre: "incertain", text: `La caméra ne permet pas de conclure${v.raison ? ` : ${v.raison}` : ""} (vu à ${hhmm(v.at)}).` };
}

/** Clic sur la case « Vider le plateau » : un clic si la caméra voit le plateau libre, une confirmation de plus sinon. */
function onPlateTask(p, key) {
  const v = plateVerdict(p);
  const doubt = v && (v.libre === false || v.libre === "incertain");
  if (doubt && S.confirm !== key) {
    if (isUltra()) {
      if (!confirm(`${p.name} : ${v.text}\n\nValider quand même que le plateau est vide ?`)) return;
    } else { S.confirm = key; render(); return; }
  }
  S.confirm = null;
  clearPlate(p);
}

// ---------- photo agrandie ----------
function openPhoto(pid) {
  const p = S.printers.get(pid), v = p && plateVerdict(p);
  if (!v || !v.photo) return;
  const el = document.createElement("div");
  el.className = "lightbox"; el.setAttribute("role", "dialog"); el.setAttribute("aria-label", "Photo du plateau");
  el.innerHTML = `<figure><img src="${esc(v.photo)}" alt="Photo du plateau de ${esc(p.name)}"><figcaption><b>${esc(p.name)}</b> · ${esc(v.text)}</figcaption></figure>`;
  const close = () => { el.classList.add("out"); setTimeout(() => el.remove(), 180); removeEventListener("keydown", esc_); };
  const esc_ = e => { if (e.key === "Escape") close(); };
  el.onclick = close; addEventListener("keydown", esc_);
  document.body.append(el);
}

// ---------- menu Affichage : Normal / Ultra simplifié / Brouillon, et réglage du lancement seul ----------
function openModeMenu(btn) {
  if ($(".menu")) return $(".menu").remove();
  const P = S.plateau, cur = isUltra() ? "ultra" : "normal";
  const m = document.createElement("div");
  m.className = "menu"; m.setAttribute("role", "menu");
  const item = (v, t, d) => `<button type="button" role="menuitemradio" aria-checked="${cur === v}" data-mode="${v}"><span class="dot-r${cur === v ? " on" : ""}"></span><span><b>${t}</b><small>${d}</small></span></button>`;
  m.innerHTML = `<div class="menu-h">Affichage</div>
    ${item("normal", "Normal", "L'atelier en un coup d'œil")}
    ${item("ultra", "Ultra simplifié", "Tableaux simples, sans effet")}
    ${item("brouillon", "Brouillon", "L'ancienne interface de Vigie")}
    <hr>
    <div class="menu-h">Vérification du plateau</div>
    <label class="menu-chk"><input type="checkbox" id="auto-lancer" ${P.auto_lancer ? "checked" : ""} ${P.dispo ? "" : "disabled"}>
      <span><b>Lancer seul quand Claude voit le plateau libre</b><small>${P.cle_api ? "Désactivé par défaut. Sans cette case, tu valides toujours toi-même." : "Désactivé. Il faudrait aussi une clé API dans le pont (voir LISEZMOI)."}</small></span></label>
    <hr>
    <a href="/static/v1.html" role="menuitem">Stock, caméras, réglages</a>`;
  document.body.append(m);
  const r = btn.getBoundingClientRect();
  m.style.top = (r.bottom + 6) + "px"; m.style.right = Math.max(8, innerWidth - r.right) + "px";
  $$("[data-mode]", m).forEach(b => b.onclick = () => { m.remove(); setMode(b.dataset.mode); });
  $("#auto-lancer", m).onchange = async e => {
    const on = e.target.checked;
    try { const c = await pont("/plateau/reglages", { method: "PUT", body: { auto_lancer: on } }); P.auto_lancer = c.auto_lancer; notify(on ? "Vigie lancera seule la suite quand Claude verra le plateau libre." : "Tu valides toi-même chaque plateau."); }
    catch (err) { e.target.checked = !on; notify(`Réglage non enregistré : ${err.message}`, true); }
  };
  setTimeout(() => document.addEventListener("click", function off(ev) { if (!m.contains(ev.target)) { m.remove(); document.removeEventListener("click", off); } }), 0);
}
function setMode(mode) {
  pref.set("mode", mode);
  if (mode === "brouillon") { location.href = "/static/v1.html"; return; }
  document.documentElement.classList.toggle("ultra", mode === "ultra");
  render(true);
}

setInterval(() => { if (!document.hidden && S.user) loadPlateau(); }, 60000);
