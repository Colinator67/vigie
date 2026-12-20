/* Vigie 2.0 — Assistant : discussion avec le compte Claude de Colin, sans clé API.
   Le navigateur parle au « pont » (assistant/pont.mjs) qui tourne sur le serveur, à côté de Vigie, sur le port 8791.
   Le pont lance la CLI Claude Code (`claude -p`) connectée à l'abonnement, comme l'assistant de ClEudes.
   Pièces jointes dans les deux sens : Colin joint des images, STL, 3MF, STEP ou G-code (trombone ou glisser-déposer) ;
   l'assistant peut renvoyer une photo de caméra ou un fichier de la bibliothèque (affichés dans sa bulle). */
"use strict";

const ASSIST_URL = `${location.protocol}//${location.hostname}:8791`;
const ATTACH_EXT = ["png", "jpg", "jpeg", "stl", "3mf", "step", "stp", "gcode", "gco"];
const chat = {
  get msgs() { return pref.get("chat", []); },
  set msgs(v) { pref.set("chat", v.slice(-40)); },
  get session() { return pref.get("chat.session", ""); },
  set session(v) { pref.set("chat.session", v || ""); },
  busy: false, abort: null,
  pending: [], // pièces en cours d'envoi ou prêtes : { key, nom, taille, pct, piece, error, xhr }
};
const CLIP = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 7.6 8.2 12.9a3.4 3.4 0 0 1-4.8-4.8l5.6-5.6a2.3 2.3 0 0 1 3.2 3.2L6.6 11.3a1.1 1.1 0 0 1-1.6-1.6l5-5"/></svg>`;
const pjSize = n => n ? fmtSize(n) : ""; // fmtSize vient de prod.js
const extOf = n => ((/\.([a-z0-9]+)$/i.exec(n || "") || [])[1] || "").toLowerCase();
const pieceUrl = (p, k = "url") => !p[k] ? "" : p.src === "pont" ? ASSIST_URL + p[k] : p[k];

function openAssistant() {
  const d = openDrawer("Assistant", `<div class="chat" id="chat"></div>`, `
    <div class="att-row" id="att-row" hidden></div>
    <form class="ask" id="ask">
      <button class="icon-btn clip" id="ask-clip" type="button" aria-label="Joindre un fichier" data-tip="Joindre une image, un STL, 3MF, STEP ou G-code">${CLIP}</button>
      <input type="file" id="ask-file" multiple hidden accept="${ATTACH_EXT.map(e => "." + e).join(",")}">
      <textarea id="ask-t" rows="1" placeholder="Demande quelque chose à Vigie…" aria-label="Message"></textarea>
      <button class="btn primary send" id="ask-go" type="submit" aria-label="Envoyer">${ICON.send}</button></form>`, { id: "assist" });
  const head = $(".dh", d);
  const reset = document.createElement("button");
  reset.className = "lnk"; reset.type = "button"; reset.textContent = "Nouvelle discussion";
  reset.onclick = () => { chat.msgs = []; chat.session = ""; drawChat(d); };
  head.insertBefore(reset, $("[data-close]", head));
  drawChat(d); drawPending(d);
  const ta = $("#ask-t", d), pick = $("#ask-file", d);
  ta.oninput = () => { ta.style.height = "auto"; ta.style.height = Math.min(140, ta.scrollHeight) + "px"; };
  ta.onkeydown = e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#ask", d).requestSubmit(); } };
  ta.onpaste = e => { const f = [...(e.clipboardData?.files || [])]; if (f.length) { e.preventDefault(); assistAttach(f); } };
  $("#ask-clip", d).onclick = () => { pick.value = ""; pick.click(); };
  pick.onchange = () => assistAttach([...pick.files]);
  $("#ask", d).onsubmit = e => {
    e.preventDefault();
    if (chat.busy) return;
    if (chat.pending.some(p => !p.piece && !p.error)) return notify("Attends la fin de l'envoi des fichiers.");
    const t = ta.value.trim(), pieces = chat.pending.filter(p => p.piece).map(p => p.piece);
    if (!t && !pieces.length) return;
    ta.value = ""; ta.oninput(); chat.pending = []; drawPending(d);
    send(d, t, pieces);
  };
  setTimeout(() => ta.focus(), 50);
  checkBridge(d);
}
const assistDrawer = () => $(".drawer[data-id=assist]:not(.out)");

/** Ajoute des fichiers à la prochaine question (trombone, glisser-déposer, coller). */
function assistAttach(files) {
  const d = assistDrawer() || (openAssistant(), assistDrawer());
  for (const f of files) {
    if (!ATTACH_EXT.includes(extOf(f.name))) { notify(`« ${f.name} » : formats acceptés PNG, JPG, STL, 3MF, STEP et G-code.`); continue; }
    if (f.size > 200 * 1048576) { notify(`« ${f.name} » est trop lourd (200 Mo au plus).`); continue; }
    if (chat.pending.length >= 6) { notify("Six fichiers au plus par message."); break; }
    const p = { key: Math.random().toString(36).slice(2), nom: f.name, taille: f.size, pct: 0, piece: null, error: "" };
    if (/^image\//.test(f.type)) p.local = URL.createObjectURL(f);
    chat.pending.push(p);
    const xhr = new XMLHttpRequest(); p.xhr = xhr;
    xhr.open("POST", `${ASSIST_URL}/fichiers?nom=${encodeURIComponent(f.name)}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = e => { if (e.lengthComputable) { p.pct = Math.round(e.loaded / e.total * 100); drawPending(); } };
    xhr.onload = () => {
      let j = {}; try { j = JSON.parse(xhr.responseText); } catch { /* rien */ }
      if (xhr.status === 200 && j.piece) p.piece = j.piece; else p.error = j.detail || `Envoi refusé (${xhr.status}).`;
      drawPending();
    };
    xhr.onerror = () => { p.error = "Le pont de l'assistant ne répond pas."; drawPending(); };
    xhr.send(f);
  }
  drawPending(d);
}
function drawPending(d = assistDrawer()) {
  const row = d && $("#att-row", d); if (!row) return;
  row.hidden = !chat.pending.length;
  row.innerHTML = chat.pending.map(p => `<div class="att${p.error ? " err" : ""}" title="${esc(p.error || p.nom)}">
      ${p.local ? `<img src="${esc(p.local)}" alt="">` : `<span class="att-ext">${esc(extOf(p.nom).toUpperCase())}</span>`}
      <span class="att-n">${esc(p.nom)}<small>${p.error ? esc(p.error) : p.piece ? pjSize(p.taille) : `envoi… ${p.pct} %`}</small></span>
      <button type="button" class="att-x" data-k="${p.key}" aria-label="Retirer ${esc(p.nom)}">${ICON.close}</button></div>`).join("");
  $$(".att-x", row).forEach(b => b.onclick = () => {
    const i = chat.pending.findIndex(p => p.key === b.dataset.k);
    if (i >= 0) { const p = chat.pending[i]; if (p.xhr && !p.piece && !p.error) p.xhr.abort(); chat.pending.splice(i, 1); }
    drawPending();
  });
}

function piecesHtml(list) {
  if (!list || !list.length) return "";
  return `<div class="pj">${list.map(pieceHtml).join("")}</div>`;
}
function pieceHtml(p) {
  if (p.type === "cleudes") return cleudesCard(p);
  {
    if (p.type === "note") return `<div class="pj-note">${esc(p.nom)}</div>`;
    const url = pieceUrl(p);
    if (p.type === "image") return `<a class="pj-img" href="${esc(url)}" target="_blank" rel="noopener" title="${esc(p.nom)}"><img src="${esc(url)}" alt="${esc(p.nom)}" loading="lazy"></a>`;
    const prev = pieceUrl(p, "apercu");
    return `<a class="pj-file" href="${esc(url)}" ${p.src === "vigie" ? "download" : ""} title="Télécharger ${esc(p.nom)}">
      ${prev ? `<img src="${esc(prev)}" alt="" loading="lazy">` : `<span class="att-ext">${esc(extOf(p.nom).toUpperCase() || "FICHIER")}</span>`}
      <span class="att-n">${esc(p.nom)}<small>${pjSize(p.taille) ? pjSize(p.taille) + " · " : ""}télécharger</small></span></a>`;
  }
}
/** Texte de l'assistant avec ses pièces jointes à l'endroit où il les a placées ([[photo:2]] → la photo). */
function botHtml(m) {
  const pieces = (m.pieces || []).slice(), html = [];
  let last = 0;
  const text = String(m.text || "").replace(/\[\[cleudes\]\](?![\s\S]*\[\[\/cleudes\]\])[\s\S]*$/, "").replace(/\[\[[a-z\/]*:?[^\]]*$/, "");
  for (const mk of text.matchAll(/\[\[(photo|fichier|joint):([^\]]*)\]\]|\[\[cleudes\]\][\s\S]*?\[\[\/cleudes\]\]/g)) {
    html.push(esc(text.slice(last, mk.index).replace(last ? /^\n+/ : /^$/, "").replace(/\n+$/, "")));
    last = mk.index + mk[0].length;
    const i = pieces.findIndex(p => p.cle === (mk[1] ? `${mk[1]}:${mk[2]}` : "cleudes"));
    if (i >= 0) html.push(`<div class="pj">${pieceHtml(pieces.splice(i, 1)[0])}</div>`);
  }
  html.push(esc(text.slice(last).replace(/^\n+/, "")));
  return html.join("").replace(/\n{3,}/g, "\n\n").trim() + piecesHtml(pieces);
}
function bubble(m) {
  return `<div class="bub ${m.me ? "me" : "bot"}${m.sys ? " sys" : ""}">${m.typing ? `<span class="typing"><i></i><i></i><i></i></span>`
    : m.me || m.sys ? `${m.text ? esc(m.text) : ""}${piecesHtml(m.pieces)}` : botHtml(m)}</div>`;
}
function drawChat(d, extra = []) {
  const box = $("#chat", d); if (!box) return;
  const msgs = chat.msgs;
  box.innerHTML = msgs.length || extra.length ? [...msgs, ...extra].map(bubble).join("")
    : `<div class="bub bot">Bonjour ! Je vois l'état de l'atelier en direct. Pose-moi une question sur les machines, la file ou les bobines. Tu peux aussi me joindre une image, un STL, un 3MF, un STEP ou un G-code.</div>
       <div class="chips">${["Qu'est-ce qui imprime en ce moment ?", "Montre-moi le plateau de l'A1-mini", "Que faut-il charger pour la suite de la file ?"]
         .map(q => `<button class="chip" type="button">${esc(q)}</button>`).join("")}</div>`;
  $$(".chip", box).forEach(c => c.onclick = () => send(d, c.textContent, []));
  // Seules les bulles nouvelles apparaissent en fondu (pas à chaque mise à jour du texte ou d'une carte).
  const bubs = $$(".bub", box), seen = +(box.dataset.n || 0);
  bubs.forEach((b, i) => { if (i >= seen) b.classList.add("new"); });
  box.dataset.n = bubs.length;
  bindCards(box);
  const db = box.closest(".db"); if (db) db.scrollTop = db.scrollHeight;
}
async function checkBridge(d) {
  try {
    const r = await fetch(`${ASSIST_URL}/etat`, { credentials: "include" });
    const s = await r.json();
    if (!s.claude) drawChat(d, [{ sys: true, text: "Le pont de l'assistant tourne, mais Claude Code n'est pas installé ou pas connecté sur le serveur. Voir assistant/LISEZMOI.md." }]);
  } catch {
    drawChat(d, [{ sys: true, text: "L'assistant n'est pas encore relié au compte Claude : le petit service « pont » doit être lancé sur le serveur (voir assistant/LISEZMOI.md). Le reste de Vigie fonctionne normalement." }]);
  }
}
async function send(d, text, pieces = []) {
  const known = [...new Set(chat.msgs.flatMap(m => (m.pieces || []).filter(p => p.src === "pont").map(p => p.id)))];
  const msgs = chat.msgs; msgs.push({ me: true, text, pieces }); chat.msgs = msgs;
  const reply = { text: "", pieces: [] };
  chat.busy = true; $("#ask-go", d).disabled = true;
  drawChat(d, [{ typing: true }]);
  try {
    const ctl = new AbortController(); chat.abort = ctl;
    const r = await fetch(`${ASSIST_URL}/discussion`, {
      method: "POST", credentials: "include", signal: ctl.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text, session: chat.session, pieces: pieces.map(p => p.id), connues: known }),
    });
    if (!r.ok || !r.body) throw new Error((await r.text().catch(() => "")) || `Erreur ${r.status}`);
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n"); buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        let ev; try { ev = JSON.parse(line.slice(6)); } catch { continue; }
        if (ev.type === "session") chat.session = ev.id;
        else if (ev.type === "text") { reply.text += ev.text; drawChat(d, [reply]); }
        else if (ev.type === "pieces") { reply.pieces = ev.pieces || []; drawChat(d, [reply]); }
        else if (ev.type === "error") throw new Error(ev.message);
      }
    }
    const all = chat.msgs; all.push(reply.text || reply.pieces.length ? reply : { text: "(pas de réponse)" }); chat.msgs = all;
  } catch (e) {
    const all = chat.msgs;
    if (reply.text || reply.pieces.length) all.push(reply);
    chat.msgs = all;
    const msg = e.name === "AbortError" ? "Réponse interrompue."
      : /Failed to fetch|NetworkError|Load failed/i.test(e.message) ? "Je n'arrive pas à joindre le pont de l'assistant sur le serveur (port 8791)." : e.message;
    drawChat(d, [{ sys: true, text: msg }]);
    chat.busy = false; const b = $("#ask-go", d); if (b) b.disabled = false;
    return;
  }
  chat.busy = false;
  const b = $("#ask-go", d); if (b) b.disabled = false;
  drawChat(d);
}

// ---------- modélisation ClEudes : carte proposée par l'assistant, envoyée seulement sur le clic de Colin ----------
function cleudesCard(p) {
  const img = p.image ? `<img class="cl-img" src="${esc(pieceUrl(p.image))}" alt="">` : "";
  let foot;
  if (p.annule) foot = `<div class="cl-st muted">Demande abandonnée.</div>`;
  else if (!p.demande) foot = `${p.erreur ? `<div class="cl-st err">${esc(p.erreur)}</div>` : ""}
      <div class="cl-act"><button type="button" class="btn primary sm" data-cl-send="${esc(p.id)}" ${p.envoi ? "disabled" : ""}>${p.envoi ? "Envoi…" : "Envoyer à ClEudes"}</button>
      <button type="button" class="lnk" data-cl-cancel="${esc(p.id)}">Abandonner</button></div>`;
  else if (p.etat === "pret") {
    const files = (p.resultat || []).filter(x => x.type !== "image"), prev = (p.resultat || []).find(x => x.type === "image");
    const tdm = files.find(x => /\.3mf$/i.test(x.nom));
    foot = `${prev ? `<a class="pj-img" href="${esc(pieceUrl(prev))}" target="_blank" rel="noopener"><img src="${esc(pieceUrl(prev))}" alt="Aperçu du modèle"></a>` : ""}
      <div class="pj">${files.map(pieceHtml).join("")}</div>
      <div class="cl-st ok">Modèle prêt dans ClEudes.</div>
      ${tdm ? `<div class="cl-act"><button type="button" class="btn sm" data-cl-add="${esc(p.id)}">Ajouter à la file</button></div>` : ""}`;
  } else if (p.etat === "erreur") foot = `<div class="cl-st err">ClEudes n'a pas pu finir : ${esc(p.message || "erreur")}</div>`;
  else foot = `<div class="cl-st busy"><span class="typing"><i></i><i></i><i></i></span> ${esc(p.etat === "en_attente" ? "En attente dans ClEudes" : "ClEudes modélise")}${p.avancement ? ` : ${esc(p.avancement)}` : "…"}</div>`;
  return `<div class="cl-card"><div class="cl-h">Modélisation ClEudes</div>
    <div class="cl-b">${img}<div><b>${esc(p.nom)}</b><div class="cl-d">${esc(p.description)}</div></div></div>${foot}</div>`;
}
function findCard(id) {
  const msgs = chat.msgs;
  for (const m of msgs) for (const p of m.pieces || []) if (p.type === "cleudes" && p.id === id) return { msgs, p };
  return null;
}
function updateCard(id, patch) {
  const f = findCard(id); if (!f) return;
  Object.assign(f.p, patch); chat.msgs = f.msgs;
  const d = assistDrawer(); if (d && !chat.busy) drawChat(d);
}
async function cleudesSend(id) {
  updateCard(id, { envoi: true, erreur: "" });
  try {
    const r = await fetch(`${ASSIST_URL}/cleudes/envoyer`, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ proposition: id }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.detail || `Erreur ${r.status}`);
    updateCard(id, { envoi: false, demande: j.demande, etat: "en_attente" });
    cleudesPoll();
  } catch (e) { updateCard(id, { envoi: false, erreur: /Failed to fetch/i.test(e.message) ? "Le pont de l'assistant ne répond pas." : e.message }); }
}
let clTimer = null;
function cleudesPoll() {
  clearTimeout(clTimer);
  const open = chat.msgs.flatMap(m => m.pieces || []).filter(p => p.type === "cleudes" && p.demande && !["pret", "erreur"].includes(p.etat));
  if (!open.length) return;
  clTimer = setTimeout(async () => {
    for (const p of open) {
      try {
        const r = await fetch(`${ASSIST_URL}/cleudes/demandes/${encodeURIComponent(p.demande)}`, { credentials: "include" });
        const j = await r.json();
        if (r.ok) updateCard(p.id, { etat: j.etat, message: j.message || "", avancement: j.avancement || "", resultat: j.pieces || p.resultat });
        else updateCard(p.id, { avancement: j.detail || "" });
      } catch { /* on réessaiera */ }
    }
    cleudesPoll();
  }, 5000);
}
async function cleudesAdd(id) {
  const f = findCard(id); if (!f) return;
  const tdm = (f.p.resultat || []).find(x => /\.3mf$/i.test(x.nom)); if (!tdm) return;
  try {
    const blob = await fetch(pieceUrl(tdm), { credentials: "include" }).then(r => { if (!r.ok) throw new Error(); return r.blob(); });
    closeDrawer(true);
    openAddPanel({ file: new File([blob], tdm.nom, { type: "model/3mf" }) });
  } catch { notify("Impossible de récupérer le fichier du modèle."); }
}
function bindCards(box) {
  $$("[data-cl-send]", box).forEach(b => b.onclick = () => cleudesSend(b.dataset.clSend));
  $$("[data-cl-cancel]", box).forEach(b => b.onclick = () => updateCard(b.dataset.clCancel, { annule: true }));
  $$("[data-cl-add]", box).forEach(b => b.onclick = () => cleudesAdd(b.dataset.clAdd));
}
cleudesPoll();
