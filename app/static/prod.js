/* Vigie — phase 2 : bibliothèque de fichiers, file d'attente, planning, présence. */
"use strict";

const DAYS = ["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"];

// ---------- plateau à vider (cartes et console) ----------
function plateRow(p, long = false) {
  if (!p.online || p.status === "printing" || p.status === "paused") return "";
  if (!p.plate_clear) {
    return `<div class="plate-row"><span class="pill st-paused">Plateau à vider</span>
      <button class="btn sm primary" data-plate="${p.id}">Plateau vidé ✓</button></div>`;
  }
  if (!p.queue_enabled) return `<div class="plate-row"><span class="pill st-idle">Hors file</span></div>`;
  return long ? "" : `<div class="plate-row"><span class="pill st-finished">Prête pour la file</span></div>`;
}
function bindPlateButtons(root) {
  $$("[data-plate]", root).forEach(b => b.onclick = async e => {
    e.stopPropagation();
    b.disabled = true;
    await act(() => api(`/api/printers/${b.dataset.plate}/plate_clear`, { body: { clear: true } }), "Plateau validé : l'imprimante peut recevoir le prochain travail.");
  });
}

// ---------- fenêtre modale ----------
function modal(html, onReady) {
  closeModal();
  const wrap = document.createElement("div");
  wrap.className = "modal-wrap";
  wrap.innerHTML = `<div class="modal panel" role="dialog" aria-modal="true"><button class="btn sm modal-x" aria-label="Fermer">✕</button>${html}</div>`;
  wrap.onclick = e => { if (e.target === wrap) closeModal(); };
  wrap.querySelector(".modal-x").onclick = closeModal;
  document.body.append(wrap);
  document.addEventListener("keydown", escClose);
  if (onReady) onReady(wrap.querySelector(".modal"));
  return wrap;
}
function escClose(e) { if (e.key === "Escape") closeModal(); }
function closeModal() { $$(".modal-wrap").forEach(m => m.remove()); document.removeEventListener("keydown", escClose); }

// ---------- utilitaires fichiers ----------
const fmtG = g => (g == null ? "—" : `${Math.round(g * 10) / 10} g`);
const fmtSize = b => (b == null ? "" : b > 1e6 ? `${(b / 1e6).toFixed(1)} Mo` : `${Math.max(1, Math.round(b / 1e3))} Ko`);
function chips(filaments) {
  return (filaments || []).map(f => `<span class="fchip" title="${esc(f.type)} ${esc(f.color)} ${f.grams != null ? fmtG(f.grams) : ""}">
    <i style="--col:${esc(f.color || "transparent")}"></i>${esc(f.type || "?")}</span>`).join("");
}
function plateThumb(fid, plate, has) {
  return has ? `<img src="/api/files/${fid}/thumb/${plate}" alt="" loading="lazy">` : `<div class="ph">Pas d'aperçu</div>`;
}

// ================================================================ FICHIERS
S.files = []; S.folders = []; S.fileFolder = ""; S.fileSearch = "";
async function renderFiles(soft = false) {
  try {
    const [f, fo] = await Promise.all([api("/api/files"), api("/api/folders")]);
    S.files = f.files; S.folders = fo.folders.map(x => x.path);
  } catch (e) { view().innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  if (!S.route.startsWith("files")) return;
  if (S.fileFolder && !S.folders.includes(S.fileFolder)) S.fileFolder = "";
  drawFiles(soft);
}
const parentOf = p => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseName = p => p.slice(p.lastIndexOf("/") + 1);
const inFolder = (f, folder) => f.folder === folder || f.folder.startsWith(folder + "/");

function drawFiles(soft = false) {
  const q = S.fileSearch.toLowerCase();
  const cur = S.fileFolder;
  const subs = S.folders.filter(p => parentOf(p) === cur);
  const list = q ? S.files.filter(f => `${f.name} ${f.folder} ${f.tags.join(" ")}`.toLowerCase().includes(q))
    : S.files.filter(f => f.folder === cur);
  const crumbs = [["", "Tous les fichiers"]];
  if (cur) cur.split("/").forEach((part, i, arr) => crumbs.push([arr.slice(0, i + 1).join("/"), part]));
  const keepScroll = soft ? window.scrollY : 0;
  view().innerHTML = `
    <div class="toolbar">
      <h2 class="grow">Fichiers</h2>
      <button class="btn" id="nf-btn">+ Nouveau dossier</button>
      <button class="btn" id="imp-btn">Importer depuis une imprimante</button>
      <label class="btn primary">Ajouter des fichiers<input type="file" id="up-input" accept=".gcode,.3mf,.gco" multiple hidden></label>
    </div>
    <nav class="crumbs" aria-label="Dossier courant">${crumbs.map(([p, n], i) =>
      `<a href="#" data-goto="${esc(p)}" class="crumb ${i === crumbs.length - 1 ? "cur" : ""}" data-drop-folder="${esc(p)}">${esc(n)}</a>`).join(`<span class="sep">›</span>`)}</nav>
    <div class="dropzone compact" id="drop"><b>Glisse tes .3mf et .gcode ici</b><span class="hint">Ils seront rangés dans « ${esc(cur || "Tous les fichiers")} ».</span><div id="up-progress"></div></div>
    <div class="toolbar">
      <input class="field" id="f-search" placeholder="Rechercher dans tous les dossiers…" value="${esc(S.fileSearch)}" style="max-width:340px">
    </div>
    ${!q && subs.length ? `<div class="folder-grid">${subs.map(p => {
      const n = S.files.filter(f => inFolder(f, p)).length;
      return `<div class="ftile" data-open-folder="${esc(p)}" data-drop-folder="${esc(p)}" draggable="true" tabindex="0">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2.2h8.4A1.5 1.5 0 0 1 21 8.7v9.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z" fill="currentColor"/></svg>
        <div class="grow"><b class="trunc">${esc(baseName(p))}</b><span class="hint">${n} fichier${n > 1 ? "s" : ""}</span></div>
        <button class="btn sm" data-fmenu="${esc(p)}" aria-label="Options du dossier">⋯</button></div>`;
    }).join("")}</div>` : ""}
    ${list.length ? `<div class="fgrid">${list.map(f => fileCard(f, !!q)).join("")}</div>`
      : `<div class="empty-state panel"><p>${q ? "Aucun fichier ne correspond." : subs.length ? "Pas de fichier directement dans ce dossier." : S.files.length ? "Ce dossier est vide. Glisse des fichiers ici ou déplaces-y des fichiers existants." : "Ta bibliothèque est vide. Ajoute un premier fichier tranché pour commencer."}</p></div>`}`;

  $("#up-input").onchange = e => uploadFiles([...e.target.files]);
  const drop = $("#drop");
  drop.ondragover = e => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); drop.classList.add("over"); } };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove("over"); uploadFiles([...e.dataTransfer.files]); };
  const fs = $("#f-search");
  fs.oninput = () => { S.fileSearch = fs.value; const pos = fs.selectionStart; drawFiles(true); const n = $("#f-search"); n.focus(); n.setSelectionRange(pos, pos); };
  $$("[data-goto]").forEach(a => a.onclick = e => { e.preventDefault(); S.fileFolder = a.dataset.goto; S.fileSearch = ""; drawFiles(); });
  $$("[data-open-folder]").forEach(t => {
    t.onclick = e => { if (e.target.closest("[data-fmenu]")) return; S.fileFolder = t.dataset.openFolder; drawFiles(); };
    t.onkeydown = e => { if (e.key === "Enter") { S.fileFolder = t.dataset.openFolder; drawFiles(); } };
    t.ondragstart = e => { e.dataTransfer.setData("text/x-folder", t.dataset.openFolder); };
  });
  $$("[data-fmenu]").forEach(b => b.onclick = () => folderMenu(b.dataset.fmenu));
  $$(".fcard").forEach(c => {
    c.onclick = () => openFile(+c.dataset.id);
    c.onkeydown = e => { if (e.key === "Enter") openFile(+c.dataset.id); };
    c.draggable = true;
    c.ondragstart = e => { e.dataTransfer.setData("text/x-file", c.dataset.id); c.classList.add("dragging"); };
    c.ondragend = () => c.classList.remove("dragging");
  });
  // Déposer un fichier (ou un dossier) sur un dossier ou sur le fil d'Ariane pour le déplacer.
  $$("[data-drop-folder]").forEach(t => {
    t.ondragover = e => { if (e.dataTransfer.types.includes("text/x-file") || e.dataTransfer.types.includes("text/x-folder")) { e.preventDefault(); t.classList.add("drop"); } };
    t.ondragleave = () => t.classList.remove("drop");
    t.ondrop = async e => {
      e.preventDefault(); t.classList.remove("drop");
      const dest = t.dataset.dropFolder;
      const fid = e.dataTransfer.getData("text/x-file"), folder = e.dataTransfer.getData("text/x-folder");
      if (fid) { if (await act(() => api(`/api/files/${fid}`, { method: "PUT", body: { folder: dest } }), `Déplacé dans « ${dest || "Tous les fichiers"} »`)) renderFiles(true); }
      else if (folder && folder !== dest && parentOf(folder) !== dest) {
        if (await act(() => api("/api/folders", { method: "PUT", body: { from: folder, to: [dest, baseName(folder)].filter(Boolean).join("/") } }), "Dossier déplacé")) renderFiles(true);
      }
    };
  });
  $("#nf-btn").onclick = () => modal(`<h2>Nouveau dossier</h2>
    <p class="hint">Dans « ${esc(cur || "Tous les fichiers")} ». Tu peux créer plusieurs niveaux d'un coup avec « / » (ex. Clients/Escape).</p>
    <form class="row" id="nf-form"><input class="field grow" id="nf-name" placeholder="Nom du dossier" required><button class="btn primary" type="submit">Créer</button></form>`, m => {
    $("#nf-name", m).focus();
    $("#nf-form", m).onsubmit = async e => {
      e.preventDefault();
      const path = [cur, $("#nf-name", m).value.trim()].filter(Boolean).join("/");
      if (await act(() => api("/api/folders", { body: { path } }), "Dossier créé")) { closeModal(); renderFiles(true); }
    };
  });
  $("#imp-btn").onclick = importDialog;
  if (soft) window.scrollTo(0, keepScroll);
}

function folderMenu(path) {
  const n = S.files.filter(f => inFolder(f, path)).length;
  modal(`<h2>Dossier « ${esc(baseName(path))} »</h2>
    <form class="stack" id="fr-form"><label class="lbl">Nom et emplacement <input class="field" id="fr-path" value="${esc(path)}"></label>
      <p class="hint">Change le chemin pour déplacer le dossier, par exemple « Archives/${esc(baseName(path))} ».</p>
      <div class="row"><button class="btn primary" type="submit">Enregistrer</button></div></form>
    <div class="panel inset stack"><b>Supprimer le dossier</b>
      <p class="hint">${n ? `Ses ${n} fichier${n > 1 ? "s remontent" : " remonte"} dans « ${esc(parentOf(path) || "Tous les fichiers")} ». Aucun fichier n'est supprimé.` : "Il est vide."}</p>
      <div class="row" id="fd-wrap"><button class="btn danger" id="fd-del">Supprimer le dossier</button></div></div>`, m => {
    $("#fr-form", m).onsubmit = async e => {
      e.preventDefault();
      const to = $("#fr-path", m).value.trim();
      if (to === path) return closeModal();
      if (await act(() => api("/api/folders", { method: "PUT", body: { from: path, to } }), "Dossier modifié")) {
        if (S.fileFolder === path || S.fileFolder.startsWith(path + "/")) S.fileFolder = to + S.fileFolder.slice(path.length);
        closeModal(); renderFiles(true);
      }
    };
    $("#fd-del", m).onclick = () => {
      $("#fd-wrap", m).innerHTML = `<span class="confirm">Confirmer ? <button class="btn sm danger solid" id="fd-y">Oui, supprimer</button><button class="btn sm" id="fd-n">Annuler</button></span>`;
      $("#fd-n", m).onclick = closeModal;
      $("#fd-y", m).onclick = async () => {
        if (await act(() => api(`/api/folders?path=${encodeURIComponent(path)}`, { method: "DELETE" }), "Dossier supprimé")) { closeModal(); renderFiles(true); }
      };
    };
  });
}

function fileCard(f, showPath = false) {
  const plates = f.meta.plates || [];
  const p = plates[0] || {};
  const total = plates.reduce((a, x) => a + (x.time_s || 0), 0);
  const unsliced = plates.length && plates.every(x => x.sliced === false);
  return `<article class="fcard" data-id="${f.id}" tabindex="0">
    <div class="media">${plateThumb(f.id, p.index || 1, f.thumbs.includes(p.index || 1))}
      ${f.versions > 1 ? `<span class="vtag">v${f.version}</span>` : ""}</div>
    <div class="card-body">
      <div class="job-name"><b>${esc(f.name)}</b></div>
      <div class="kv"><span>${f.ext === "3mf" ? `.3mf · ${plates.length} plaque${plates.length > 1 ? "s" : ""}` : ".gcode"}</span><b>${total ? fmtDur(total) : "—"}</b></div>
      <div class="kv"><span class="trunc">${esc(p.printer_model || "Modèle inconnu")}</span><span>${fmtG(plates.reduce((a, x) => a + (x.weight_g || 0), 0) || null)}</span></div>
      <div class="chips">${chips(p.filaments)}</div>
      ${unsliced ? `<span class="pill st-paused">Non tranché</span>` : ""}
      ${(showPath && f.folder) || f.tags.length ? `<div class="hint trunc">${esc([showPath ? f.folder : "", ...f.tags.map(t => "#" + t)].filter(Boolean).join(" · "))}</div>` : ""}
    </div></article>`;
}

async function uploadFiles(files, extra = {}) {
  const box = $("#up-progress");
  for (const file of files) {
    const line = document.createElement("div");
    line.className = "hint";
    line.textContent = `Envoi de ${file.name}…`;
    if (box) box.append(line);
    const fd = new FormData();
    fd.append("file", file);
    fd.append("folder", extra.folder ?? S.fileFolder ?? "");
    if (extra.version_of) fd.append("version_of", extra.version_of);
    try {
      const r = await fetch("/api/files", { method: "POST", body: fd });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.detail || `Erreur ${r.status}`);
      line.textContent = `${file.name} ajouté.`;
      if (extra.version_of) return d.file;
    } catch (e) { line.textContent = `${file.name} : ${e.message}`; line.classList.add("err"); }
  }
  renderFiles(true);
}

async function importDialog() {
  const printers = sortedPrinters().filter(p => p.online);
  modal(`<h2>Importer depuis une imprimante</h2>
    <label class="lbl">Imprimante <select class="field" id="imp-p">${printers.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}</select></label>
    <div id="imp-list" class="stack"><p class="muted">Choisis une imprimante.</p></div>`, async m => {
    const load = async () => {
      const box = $("#imp-list", m);
      box.innerHTML = `<p class="muted">Lecture des fichiers de l'imprimante…</p>`;
      try {
        const d = await api(`/api/printers/${$("#imp-p", m).value}/files`);
        box.innerHTML = d.files.length ? d.files.map((f, i) => `<div class="list-row"><div class="grow"><b class="trunc">${esc(f.name)}</b><span class="hint mono">${esc(f.path)} ${fmtSize(f.size)}</span></div>
          <button class="btn sm" data-imp="${i}">Importer</button></div>`).join("") : `<p class="muted">Aucun fichier .3mf ou .gcode sur cette imprimante.</p>`;
        $$("[data-imp]", box).forEach(b => b.onclick = async () => {
          b.disabled = true; b.textContent = "Import…";
          const r = await act(() => api(`/api/printers/${$("#imp-p", m).value}/files/import`, { body: { path: d.files[+b.dataset.imp].path } }), "Fichier importé");
          b.textContent = r ? "Importé ✓" : "Réessayer"; b.disabled = !!r;
        });
      } catch (e) { box.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
    };
    $("#imp-p", m).onchange = load;
    if (printers.length) load();
  });
}

function slotGid(sl) { return sl.unit === 255 ? 254 : sl.unit * 4 + sl.slot; }
// ids : imprimantes compatibles avec le fichier (les autres ne sont pas proposées).
const compatIds = (compat, plate) => (compat || []).filter(c => (c.plates.find(x => x.plate === plate) || {}).ok).map(c => c.printer_id);
function subOptions(fl, ids) {
  const groups = sortedPrinters().filter(p => (!ids || ids.includes(p.id)) && (p.slots || []).some(x => !x.empty)).map(p => {
    const opts = p.slots.filter(x => !x.empty && (p.can_remap !== false || x.slot === fl.index)).map(x =>
      `<option value="slot:${p.id}:${slotGid(x)}">${esc(p.name)} · ${esc(x.label)} · ${esc(x.type)} ${esc(colorLabel(x.color))}</option>`).join("");
    return opts ? `<optgroup label="Remplacer par une bobine de ${esc(p.name)}">${opts}</optgroup>` : "";
  }).join("");
  return `<option value="wait">Attendre la bonne couleur</option>
    <option value="any">Accepter toute couleur en ${esc(fl.type || "même matière")}</option>${groups}`;
}

async function openFile(fid) {
  if (!S.folders.length) { try { S.folders = (await api("/api/folders")).folders.map(x => x.path); } catch { /* ignoré */ } }
  let d;
  try { d = await api(`/api/files/${fid}`); } catch (e) { return toast("Fichier introuvable", e.message, "var(--s-error)"); }
  const f = d.file, plates = f.meta.plates || [];
  const groups = [...new Set(sortedPrinters().flatMap(p => [p.room, ...p.tags]).filter(Boolean))];
  modal(`
    <div class="fhead"><div class="grow"><h2>${esc(f.name)}</h2>
      <span class="hint">${esc(f.filename)} · ${fmtSize(f.size)} · ajouté le ${fmtDate(f.uploaded)}${d.versions.length > 1 ? ` · version ${f.version}/${d.versions.length}` : ""}</span></div></div>
    ${f.meta.error ? `<p class="err">${esc(f.meta.error)}</p>` : ""}
    <div class="plates">${plates.map(p => `<div class="plate ${plates.length > 1 ? "pick" : ""}" data-plate="${p.index}">
      <div class="media">${plateThumb(f.id, p.index, f.thumbs.includes(p.index))}</div>
      <div class="stack" style="gap:4px;padding:8px 10px">
        <b>${plates.length > 1 ? `Plaque ${p.index}` : "Plaque"}${p.name ? ` · ${esc(p.name)}` : ""}</b>
        <div class="kv"><span>Durée</span><b>${fmtDur(p.time_s)}</b></div>
        <div class="kv"><span>Matière</span><b>${fmtG(p.weight_g)}</b></div>
        ${d.costs && d.costs[p.index] != null ? `<div class="kv"><span>Coût matière ≈</span><b>${d.costs[p.index].toFixed(2).replace(".", ",")} €</b></div>` : ""}
        ${p.layers ? `<div class="kv"><span>Couches</span><b>${p.layers}</b></div>` : ""}
        <div class="kv"><span>Pour</span><span>${esc(p.printer_model || "?")}${p.nozzle ? ` · buse ${esc(p.nozzle)}` : ""}</span></div>
        <div class="chips">${chips(p.filaments)}</div>
        ${p.sliced === false ? `<span class="pill st-paused">Non tranché</span>` : ""}
      </div></div>`).join("")}</div>

    <form class="panel stack inset" id="q-form">
      <h3>Ajouter à la file</h3>
      <div class="form-grid">
        ${plates.length > 1 ? `<label class="lbl">Plaque <select class="field" id="q-plate">${plates.map(p => `<option value="${p.index}">Plaque ${p.index}${p.name ? ` · ${esc(p.name)}` : ""}</option>`).join("")}</select></label>` : ""}
        <label class="lbl">Quantité <input class="field mono" id="q-qty" type="number" min="1" max="999" value="1"></label>
        <label class="lbl">Où l'imprimer <select class="field" id="q-target">${targetOptions()}</select></label>
        <label class="lbl">Position <select class="field" id="q-pos"><option value="bottom">À la fin de la file</option><option value="top">En tête de file (urgent)</option></select></label>
      </div>
      <div id="q-subs"></div>
      <div id="q-compat" class="compat"></div>
      <div class="row"><button class="btn primary" type="submit">Ajouter à la file</button></div>
    </form>

    <details class="panel inset"><summary><b>Modifier, versions, historique</b></summary>
      <div class="stack" style="margin-top:12px">
        <div class="form-grid">
          <label class="lbl">Nom <input class="field" id="e-name" value="${esc(f.name)}"></label>
          <label class="lbl">Dossier <select class="field" id="e-folder"><option value="">Tous les fichiers (racine)</option>
            ${[...new Set([...S.folders, f.folder].filter(Boolean))].sort().map(x => `<option value="${esc(x)}" ${x === f.folder ? "selected" : ""}>${esc(x)}</option>`).join("")}</select></label>
          <label class="lbl">Étiquettes <input class="field" id="e-tags" value="${esc(f.tags.join(", "))}" placeholder="ex. client, PLA"></label>
        </div>
        <datalist id="dl-folders">${[...new Set(S.files.map(x => x.folder).filter(Boolean))].map(x => `<option value="${esc(x)}">`).join("")}</datalist>
        <div class="row">
          <button class="btn" id="e-save">Enregistrer</button>
          <a class="btn" href="/api/files/${f.id}/download">Télécharger</a>
          <label class="btn">Envoyer une nouvelle version<input type="file" id="e-ver" accept=".gcode,.3mf" hidden></label>
          <span id="e-delwrap"><button class="btn danger" id="e-del">Supprimer</button></span>
        </div>
        ${d.versions.length > 1 ? `<div><h3>Versions</h3>${d.versions.map(v => `<div class="list-row"><div class="grow"><b>v${v.version}</b> <span class="hint">${esc(v.filename)} · ${fmtDate(v.uploaded)}</span></div>
          ${v.id === f.id ? `<span class="muted">Affichée</span>` : `<button class="btn sm" data-open="${v.id}">Ouvrir</button>`}</div>`).join("")}</div>` : ""}
        ${d.runs.length ? `<div><h3>Impressions de ce fichier</h3>${d.runs.map(r => `<div class="list-row"><div class="grow">${esc(r.printer_name || "?")} · plaque ${r.plate}<span class="hint"> · ${fmtDate(r.started)}${r.message ? ` · ${esc(r.message)}` : ""}</span></div>
          ${pill({ done: "finished", failed: "error", cancelled: "idle", printing: "printing", starting: "printing" }[r.status], { done: "Réussie", failed: "Échec", cancelled: "Annulée", printing: "En cours", starting: "Envoi" }[r.status])}</div>`).join("")}</div>` : ""}
      </div>
    </details>`, m => {
    const plateSel = () => +($("#q-plate", m)?.value || plates[0]?.index || 1);
    const showCompat = () => {
      const pl = plateSel();
      $$(".plate.pick", m).forEach(x => x.classList.toggle("on", +x.dataset.plate === pl));
      $("#q-compat", m).innerHTML = `<h3>Imprimantes compatibles</h3><p class="hint">Correspondance automatique avec les bobines actuellement chargées (sans tes remplacements ci-dessus).</p>` + d.compat.map(c => {
        const r = c.plates.find(x => x.plate === pl) || {};
        const state = !r.ok ? ["st-offline", "Incompatible", r.why] : !r.filament_ok ? ["st-paused", "Bobine à charger", (r.problems || []).join(" ; ")] : ["st-finished", "Compatible", ""];
        return `<div class="list-row"><div class="grow"><b>${esc(c.name)}</b>${state[2] ? `<span class="hint"> · ${esc(state[2])}</span>` : ""}
          ${(r.mapping || []).length ? `<div class="maplist">${r.mapping.map(x => `<span>${esc(x)}</span>`).join("")}</div>` : ""}
          ${r.map && (S.printers.get(c.printer_id)?.slots || []).length ? mapSvgFor(S.printers.get(c.printer_id), (plates.find(x => x.index === pl) || {}).filaments, r.map) : ""}</div><span class="pill ${state[0]}">${state[1]}</span></div>`;
      }).join("") || `<p class="muted">Aucune imprimante configurée.</p>`;
    };
    const showSubs = () => {
      const pl = plates.find(x => x.index === plateSel()) || {};
      const fils = (pl.filaments || []).filter(x => x.grams == null || x.grams > 0);
      $("#q-subs", m).innerHTML = fils.length ? `<h3>Si la couleur ne correspond pas</h3><div class="subs-grid">${fils.map(fl => `
        <div class="subrow"><span class="fchip"><i style="--col:${esc(fl.color || "transparent")}"></i>${esc(fl.type)} ${esc(colorLabel(fl.color))}</span>
          <select class="field" data-sub="${fl.index}">${subOptions(fl, compatIds(d.compat, plateSel()))}</select></div>`).join("")}</div>
        <p class="hint">« Remplacer par » lance le travail avec la bobine choisie sur cette imprimante, même si sa couleur ne correspond pas au fichier. Sur la U1, Vigie indique à l'imprimante quelle tête utiliser pour chaque filament.</p>` : "";
    };
    showCompat(); showSubs();
    if ($("#q-plate", m)) $("#q-plate", m).onchange = () => { showCompat(); showSubs(); };
    $$(".plate.pick", m).forEach(x => x.onclick = () => { $("#q-plate", m).value = x.dataset.plate; showCompat(); showSubs(); });
    $("#q-form", m).onsubmit = async e => {
      e.preventDefault();
      const [tt, tv] = $("#q-target", m).value.split(/:(.*)/s);
      const substitutions = {};
      $$("[data-sub]", m).forEach(sel => {
        const v = sel.value;
        if (v === "any") substitutions[sel.dataset.sub] = { mode: "any" };
        else if (v.startsWith("slot:")) {
          const [, pid, slot] = v.split(":");
          substitutions[sel.dataset.sub] = { mode: "slot", printer_id: +pid, slot: +slot, label: sel.selectedOptions[0].textContent.trim() };
        }
      });
      const r = await act(() => api("/api/queue", { body: { file_id: f.id, plate: plateSel(), quantity: +$("#q-qty", m).value || 1,
        target_type: tt, target_value: tv || "", position: $("#q-pos", m).value, substitutions } }), "Ajouté à la file d'attente");
      if (r) closeModal();
    };
    $("#e-save", m).onclick = async () => {
      const r = await act(() => api(`/api/files/${f.id}`, { method: "PUT", body: { name: $("#e-name", m).value, folder: $("#e-folder", m).value, tags: $("#e-tags", m).value } }), "Fichier mis à jour");
      if (r) { closeModal(); renderFiles(true); }
    };
    $("#e-ver", m).onchange = async e => {
      const nf = await uploadFiles([e.target.files[0]], { version_of: f.id, folder: f.folder });
      if (nf) { toast("Nouvelle version ajoutée", `${nf.name} v${nf.version}`); openFile(nf.id); }
    };
    $("#e-del", m).onclick = () => {
      $("#e-delwrap", m).innerHTML = `<span class="confirm" style="padding:4px 8px">Supprimer cette version ? <button class="btn sm danger solid" id="e-dy">Oui</button><button class="btn sm" id="e-dn">Non</button></span>`;
      $("#e-dy", m).onclick = async () => { if (await act(() => api(`/api/files/${f.id}`, { method: "DELETE" }), "Fichier supprimé")) { closeModal(); renderFiles(true); } };
      $("#e-dn", m).onclick = () => { $("#e-delwrap", m).innerHTML = `<button class="btn danger" id="e-del">Supprimer</button>`; };
    };
    $$("[data-open]", m).forEach(b => b.onclick = () => openFile(+b.dataset.open));
  });
}

// ================================================================ PRODUCTION
let prodTimer = null;
function scheduleProdRefresh() { clearTimeout(prodTimer); prodTimer = setTimeout(() => renderProduction(true), 600); }

async function renderProduction(soft = false) {
  let q, plan, pres;
  try { [q, plan, pres] = await Promise.all([api("/api/queue"), api("/api/plan?hours=48"), api("/api/presence")]); }
  catch (e) { view().innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  if (!S.route.startsWith("production")) return;
  if (soft && document.activeElement && document.activeElement.closest(".presence")) return;   // ne pas couper une saisie
  const keep = window.scrollY;
  const dirty = sortedPrinters().filter(p => p.online && !p.plate_clear && (p.status === "idle" || p.status === "finished"));
  const waiting = q.items.filter(i => i.state === "waiting" || i.state === "hold" || i.state === "error");
  const launched = q.items.filter(i => i.state === "launched");
  const done = q.items.filter(i => i.state === "done");
  const ni = plan.next_intervention;
  view().innerHTML = `
    <div class="toolbar"><h2 class="grow">Production</h2>
      <label class="switch"><input type="checkbox" id="auto" ${q.auto_dispatch ? "checked" : ""}> Lancement automatique</label>
      <label class="lbl" style="grid-auto-flow:column;align-items:center">Couleurs
        <select class="field" id="cmatch" style="min-width:0">
          <option value="strict" ${q.color_match === "strict" ? "selected" : ""}>Exactes</option>
          <option value="approx" ${q.color_match === "approx" ? "selected" : ""}>Proches</option>
          <option value="ignore" ${q.color_match === "ignore" ? "selected" : ""}>Ignorées (matière seule)</option></select></label>
    </div>
    ${dirty.length ? `<div class="panel stack attention"><h3>Plateaux à vider</h3><div class="row">${dirty.map(p =>
      `<span class="pchip"><b>${esc(p.name)}</b><button class="btn sm primary" data-plate="${p.id}">Plateau vidé ✓</button></span>`).join("")}</div>
      <p class="hint">Une imprimante ne reçoit un nouveau travail que lorsque tu as confirmé que son plateau est libre.</p></div>` : ""}
    ${q.recent_failures.length ? `<div class="panel stack"><h3>Envois récents en échec</h3>${q.recent_failures.map(r => `<div class="list-row"><div class="grow"><b>${esc(r.printer_name || "?")}</b><span class="hint"> · ${fmtDate(r.ended)} · ${esc(r.message)}</span></div></div>`).join("")}</div>` : ""}

    <section class="panel stack">
      <div class="row"><h3 class="grow">Planning · 48 h</h3>
        ${ni ? `<span class="next-int">Prochaine intervention : <b>${esc(ni.printer)}</b> ${ni.at <= Date.now() / 1000 + 60 ? "maintenant" : `à <b>${fmtEta(ni.at - Date.now() / 1000)}</b>`}</span>` : ""}
      </div>
      ${ganttHtml(plan)}
      ${plan.unplanned ? `<p class="hint">${plan.unplanned} impression(s) de la file ne trouvent pas d'imprimante dans les 48 h (incompatibles, bobine manquante ou imprimante hors file).</p>` : ""}
    </section>

    <section class="panel stack">
      <div class="row"><h3 class="grow">File d'attente (${waiting.length})</h3><a class="btn sm" href="#/files">+ Ajouter depuis les fichiers</a></div>
      <div id="qlist">${waiting.length ? waiting.map(queueRow).join("") : `<p class="muted">La file est vide. Ouvre un fichier et choisis « Ajouter à la file ».</p>`}</div>
      ${launched.length ? `<details><summary class="muted">Lancés, en cours d'impression (${launched.length})</summary>${launched.map(queueRow).join("")}</details>` : ""}
      ${done.length ? `<details><summary class="muted">Terminés ces dernières 24 h (${done.length})</summary>${done.map(queueRow).join("")}
        <button class="btn sm" id="clear-done" style="margin-top:8px">Retirer les terminés</button></details>` : ""}
    </section>

    ${presenceHtml(pres)}`;

  $("#auto").onchange = e => act(() => api("/api/production/settings", { method: "PUT", body: { auto_dispatch: e.target.checked } }),
    e.target.checked ? "Lancement automatique activé" : "Lancement automatique désactivé");
  $("#cmatch").onchange = e => act(() => api("/api/production/settings", { method: "PUT", body: { color_match: e.target.value } }));
  bindPlateButtons(view());
  bindQueue(q);
  bindPresence(pres);
  $$(".seg-bar[data-file]").forEach(b => b.onclick = () => openFile(+b.dataset.file));
  const cd = $("#clear-done"); if (cd) cd.onclick = () => act(() => api("/api/queue", { method: "DELETE" }));
  if (soft) window.scrollTo(0, keep);
}

function queueRow(i) {
  const pl = i.plate_info || {};
  const f = i.file || {};
  const target = i.target_type === "printer" ? `sur ${esc(S.printers.get(+i.target_value)?.name || "?")}` : i.target_type === "group" ? `groupe « ${esc(i.target_value)} »` : "automatique";
  const stateCls = { waiting: "st-idle", hold: "st-offline", launched: "st-printing", done: "st-finished", error: "st-error" }[i.state];
  const active = i.state === "waiting" || i.state === "hold" || i.state === "error";
  const waitingFil = i.reason.startsWith("En attente de bobine");
  return `<div class="qrow ${i.state}" data-q="${i.id}" draggable="${active}">
    <span class="grip" title="Glisser pour changer l'ordre">⋮⋮</span>
    <div class="qthumb">${f.thumbs?.includes(i.plate) ? `<img src="/api/files/${f.id}/thumb/${i.plate}" alt="">` : ""}</div>
    <div class="grow qmain">
      <b class="trunc">${esc(f.name || "Fichier supprimé")}${(pl.index && f.ext === "3mf") ? ` · plaque ${pl.index}` : ""}</b>
      <span class="hint">${fmtDur(pl.time_s)} · ${fmtG(pl.weight_g)} · ${target} <span class="chips inline">${chips(pl.filaments)}</span></span>
      ${subsLine(i, pl)}
      <span class="qreason ${waitingFil ? "warn" : ""}">${i.running_on.length ? `En cours sur ${i.running_on.map(r => esc(r.printer)).join(", ")}` : esc(i.reason)}</span>
    </div>
    <div class="qty">${active ? `<span class="mono" title="Copies restant à lancer"><b>${i.remaining}</b> à lancer</span>` : `<span class="mono"><b>${i.done_count}</b>/${i.quantity}</span>`}
      ${active ? `<span class="seg"><button data-qty="-1" title="Une de moins">−</button><button data-qty="1" title="Une de plus">+</button></span>` : ""}
      ${i.done_count || i.running_on.length ? `<span class="hint">${i.done_count} faite${i.done_count > 1 ? "s" : ""}${i.running_on.length ? ` · ${i.running_on.length} en cours` : ""}</span>` : ""}</div>
    <span class="pill ${stateCls}">${{ waiting: "En attente", hold: "De côté", launched: "Lancé", done: "Terminé", error: "Erreur" }[i.state]}</span>
    ${active ? `<div class="qactions">
      <button class="btn sm" data-edit>Modifier</button>
      <button class="btn sm" data-hold="${i.hold ? 0 : 1}">${i.hold ? "Remettre" : "Mettre de côté"}</button>
      ${waitingFil ? `<button class="btn sm primary" data-load>Que charger ?</button>` : ""}
      <button class="btn sm" data-now>Lancer sur…</button>
      <span data-delw><button class="btn sm danger" data-del>Retirer</button></span></div>` : ""}
  </div>`;
}

function subsLine(i, pl) {
  const subs = i.subs || {};
  const parts = Object.entries(subs).map(([idx, sub]) => {
    const fl = (pl.filaments || []).find(x => String(x.index) === idx) || {};
    const from = `${fl.type || ""} ${colorName(fl.color)}`.trim();
    return sub.mode === "any" ? `${from} → toute couleur` : `${from} → ${sub.label || "bobine choisie"}`;
  });
  return parts.length ? `<span class="qsubs">Remplacement : ${esc(parts.join(" ; "))}</span>` : "";
}

function bindQueue(q) {
  $$(".qrow").forEach(row => {
    const id = +row.dataset.q;
    const item = q.items.find(x => x.id === id);
    $$("[data-qty]", row).forEach(b => b.onclick = () => act(() => api(`/api/queue/${id}`, { method: "PUT", body: { quantity: item.quantity + +b.dataset.qty } })));
    const h = $("[data-hold]", row); if (h) h.onclick = () => act(() => api(`/api/queue/${id}`, { method: "PUT", body: { hold: +h.dataset.hold } }));
    const d = $("[data-del]", row); if (d) d.onclick = () => {
      $("[data-delw]", row).innerHTML = `<span class="confirm" style="padding:2px 6px">Retirer ? <button class="btn sm danger solid" data-y>Oui</button><button class="btn sm" data-n>Non</button></span>`;
      $("[data-y]", row).onclick = () => act(() => api(`/api/queue/${id}`, { method: "DELETE" }), "Retiré de la file");
      $("[data-n]", row).onclick = () => renderProduction(true);
    };
    const n = $("[data-now]", row); if (n) n.onclick = () => startNowDialog(item);
    const ld = $("[data-load]", row); if (ld) ld.onclick = () => loadPlanModal(item.id);
    const ed = $("[data-edit]", row); if (ed) ed.onclick = () => editItemDialog(item);
    row.ondragstart = e => { row.classList.add("dragging"); e.dataTransfer.setData("text/plain", String(id)); };
    row.ondragend = () => row.classList.remove("dragging");
    row.ondragover = e => { e.preventDefault(); row.classList.add("drop"); };
    row.ondragleave = () => row.classList.remove("drop");
    row.ondrop = e => {
      e.preventDefault(); row.classList.remove("drop");
      const from = +e.dataTransfer.getData("text/plain");
      if (!from || from === id) return;
      const ids = $$(".qrow[draggable=true]").map(r => +r.dataset.q).filter(x => x !== from);
      ids.splice(ids.indexOf(id), 0, from);
      act(() => api("/api/queue/reorder", { body: { ids } }));
    };
  });
}

function targetOptions(cur = "auto:") {
  const groups = [...new Set(sortedPrinters().flatMap(p => [p.room, ...p.tags]).filter(Boolean))];
  const opt = (v, label) => `<option value="${esc(v)}" ${v === cur ? "selected" : ""}>${label}</option>`;
  return opt("auto:", "Automatique (imprimante compatible libre)")
    + sortedPrinters().map(p => opt(`printer:${p.id}`, `Sur ${esc(p.name)} uniquement`)).join("")
    + groups.map(g => opt(`group:${g}`, `Groupe « ${esc(g)} »`)).join("");
}

async function editItemDialog(item) {
  let f, compat;
  try { ({ file: f, compat } = await api(`/api/files/${item.file_id}`)); } catch (e) { return toast("Fichier introuvable", e.message, "var(--s-error)"); }
  const plates = (f.meta.plates || []).filter(p => p.sliced !== false);
  const subs = item.subs || {};
  const subValue = (idx) => { const x = subs[String(idx)]; return !x ? "wait" : x.mode === "any" ? "any" : `slot:${x.printer_id}:${x.slot}`; };
  modal(`<h2>Modifier le travail</h2>
    <p>${esc(f.name)}</p>
    <form class="stack" id="ei-form">
      <div class="form-grid">
        ${plates.length > 1 ? `<label class="lbl">Plaque <select class="field" id="ei-plate">${plates.map(p => `<option value="${p.index}" ${p.index === item.plate ? "selected" : ""}>Plaque ${p.index}${p.name ? ` · ${esc(p.name)}` : ""}</option>`).join("")}</select></label>` : ""}
        <label class="lbl">Quantité totale <input class="field mono" id="ei-qty" type="number" min="${Math.max(1, item.done_count)}" max="999" value="${item.quantity}"></label>
        <label class="lbl">Où l'imprimer <select class="field" id="ei-target">${targetOptions(`${item.target_type}:${item.target_value || ""}`)}</select></label>
      </div>
      <div id="ei-subs"></div>
      <label class="lbl">Note <input class="field" id="ei-notes" value="${esc(item.notes || "")}" placeholder="ex. pour le client X"></label>
      <div class="row"><button class="btn primary" type="submit">Enregistrer</button><button class="btn" type="button" id="ei-cancel">Annuler</button></div>
    </form>`, m => {
    const plateSel = () => +($("#ei-plate", m)?.value || item.plate);
    const drawSubs = () => {
      const pl = (f.meta.plates || []).find(x => x.index === plateSel()) || {};
      const fils = (pl.filaments || []).filter(x => x.grams == null || x.grams > 0);
      $("#ei-subs", m).innerHTML = fils.length ? `<h3>Filaments : si la couleur ne correspond pas</h3><div class="subs-grid">${fils.map(fl => `
        <div class="subrow"><span class="fchip"><i style="--col:${esc(fl.color || "transparent")}"></i>${esc(fl.type)} ${esc(colorLabel(fl.color))}</span>
          <select class="field" data-sub="${fl.index}">${subOptions(fl, compatIds(compat, plateSel()))}</select></div>`).join("")}</div>` : "";
      $$("[data-sub]", m).forEach(sel => { sel.value = subValue(sel.dataset.sub); if (!sel.value) sel.value = "wait"; });
    };
    drawSubs();
    if ($("#ei-plate", m)) $("#ei-plate", m).onchange = drawSubs;
    $("#ei-cancel", m).onclick = closeModal;
    $("#ei-form", m).onsubmit = async e => {
      e.preventDefault();
      const [tt, tv] = $("#ei-target", m).value.split(/:(.*)/s);
      const substitutions = {};
      $$("[data-sub]", m).forEach(sel => {
        const v = sel.value;
        if (v === "any") substitutions[sel.dataset.sub] = { mode: "any" };
        else if (v.startsWith("slot:")) { const [, pid, slot] = v.split(":"); substitutions[sel.dataset.sub] = { mode: "slot", printer_id: +pid, slot: +slot, label: sel.selectedOptions[0].textContent.trim() }; }
      });
      const body = { quantity: +$("#ei-qty", m).value || 1, target_type: tt, target_value: tv || "", substitutions, notes: $("#ei-notes", m).value };
      if ($("#ei-plate", m)) body.plate = plateSel();
      if (await act(() => api(`/api/queue/${item.id}`, { method: "PUT", body }), "Travail modifié")) closeModal();
    };
  });
}

async function startNowDialog(item) {
  let list;
  try { list = (await api(`/api/queue/${item.id}/targets`)).printers; } catch (e) { return toast("Lancement impossible", e.message, "var(--s-error)"); }
  const usable = list.filter(p => p.compatible && p.free);
  const others = list.filter(p => !(p.compatible && p.free));
  const reason = p => !p.compatible ? `incompatible : ${p.why}` : `occupée (${p.busy})`;
  modal(`<h2>Lancer maintenant</h2>
    <p>${esc(item.file?.name || "")}${item.file?.ext === "3mf" ? ` · plaque ${item.plate}` : ""}</p>
    ${usable.length ? `<label class="lbl">Imprimante <select class="field" id="sn-p">${usable.map(p => `<option value="${p.id}">${esc(p.name)}${p.model ? ` · ${esc(p.model)}` : ""}${p.plate_clear ? "" : " (plateau non confirmé)"}</option>`).join("")}</select></label>
    <div id="sn-info"></div>
    <label class="switch"><input type="checkbox" id="sn-ok"> Je confirme que le plateau est libre</label>
    <label class="switch"><input type="checkbox" id="sn-force"> Ignorer la vérification des couleurs</label>
    <div class="row"><button class="btn primary" id="sn-go">Lancer l'impression</button></div><p class="err" id="sn-err" hidden></p>`
    : `<p class="muted">Aucune imprimante compatible et libre pour l'instant.</p>`}
    ${others.length ? `<h3>Non proposées</h3>${others.map(p => `<div class="list-row"><div class="grow"><b>${esc(p.name)}</b><span class="hint"> · ${esc(reason(p))}</span></div></div>`).join("")}` : ""}`, m => {
    const go = $("#sn-go", m); if (!go) return;
    const cur = () => usable.find(p => p.id === +$("#sn-p", m).value);
    const info = () => {
      const p = cur();
      const live = S.printers.get(p.id);
      $("#sn-info", m).innerHTML = p.filament_ok
        ? (p.map && live && (live.slots || []).length ? mapSvgFor(live, (item.plate_info || {}).filaments, p.map)
          : p.mapping.length ? `<div class="maplist">${p.mapping.map(x => `<span>${esc(x)}</span>`).join("")}</div>` : "")
        : `<p class="err">Bobines : ${esc(p.problems.join(" ; "))}.</p>
          <div class="row"><button class="btn sm primary" id="sn-plan">Que charger ?</button><span class="hint">ou coche « Ignorer la vérification des couleurs » pour lancer quand même.</span></div>`;
      const pb = $("#sn-plan", m); if (pb) pb.onclick = () => loadPlanModal(item.id);
    };
    info(); $("#sn-p", m).onchange = info;
    go.onclick = async () => {
      const err = $("#sn-err", m);
      if (!$("#sn-ok", m).checked) { err.textContent = "Confirme d'abord que le plateau est libre."; err.hidden = false; return; }
      go.disabled = true;
      try {
        await api(`/api/queue/${item.id}/start`, { body: { printer_id: cur().id, force: $("#sn-force", m).checked } });
        toast("Impression envoyée"); closeModal();
      } catch (e) { err.textContent = e.message; err.hidden = false; go.disabled = false; }
    };
  });
}

// ---------- planning (Gantt) ----------
function ganttHtml(plan) {
  const t0 = plan.start, t1 = plan.end, span = t1 - t0;
  const x = t => `${Math.max(0, Math.min(100, ((t - t0) / span) * 100))}%`;
  const w = (a, b) => `${Math.max(0.3, ((Math.min(b, t1) - Math.max(a, t0)) / span) * 100)}%`;
  const ticks = [];
  const first = new Date(t0 * 1000); first.setMinutes(0, 0, 0);
  for (let t = first.getTime() / 1000 + 3600; t < t1; t += 3600) {
    const d = new Date(t * 1000);
    if (d.getHours() % 3 === 0) ticks.push(`<span class="tick ${d.getHours() === 0 ? "day" : ""}" style="left:${x(t)}">${d.getHours() === 0 ? d.toLocaleDateString("fr-FR", { weekday: "short", day: "numeric" }) : d.getHours() + " h"}</span>`);
  }
  const bands = plan.presence.map(([a, b]) => `<i class="band" style="left:${x(a)};width:${w(a, b)}"></i>`).join("");
  const rows = plan.lanes.map(l => `<div class="glane">
      <div class="gname trunc" title="${esc(l.name)}">${esc(l.name)}${l.enabled ? "" : ` <span class="muted">(hors file)</span>`}</div>
      <div class="gtrack">${bands}
        ${l.segments.map(s => `<div class="seg-bar ${s.kind} ${s.paused ? "paused" : ""}" ${s.file_id ? `data-file="${s.file_id}"` : ""} style="left:${x(s.start)};width:${w(s.start, s.end)}"
          title="${esc(s.label)} · ${new Date(s.start * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })} → ${new Date(s.end * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}"><span>${esc(s.label)}</span></div>`).join("")}
        ${l.interventions.filter(iv => iv.at <= t1).map(iv => `<i class="interv ${iv.at - iv.ends > 1800 ? "late" : ""}" style="left:${x(iv.at)}" title="Plateau à vider · ${fmtEta(iv.at - Date.now() / 1000)}${iv.at - iv.ends > 1800 ? ` (imprimante à l'arrêt ${fmtDur(iv.at - iv.ends)})` : ""}"></i>`).join("")}
      </div></div>`).join("");
  return `<div class="gantt-scroll"><div class="gantt">
    <div class="glane gaxis"><div class="gname"></div><div class="gtrack">${ticks.join("")}</div></div>
    ${rows || `<p class="muted">Aucune imprimante.</p>`}
    <i class="now" style="left:calc(var(--gname) + (100% - var(--gname)) * ${(plan.now - t0) / span})"></i>
  </div></div>
  <div class="legend"><span><i class="lg cur"></i>En cours</span><span><i class="lg plan"></i>Prévu</span>
    ${plan.presence_enabled ? `<span><i class="lg band"></i>Tu es disponible</span>` : ""}<span><i class="lg iv"></i>Plateau à vider</span></div>`;
}

// ---------- créneaux de présence ----------
function presenceHtml(p) {
  return `<section class="panel stack presence">
    <div class="row"><h3 class="grow">Mes créneaux de présence</h3>
      <label class="switch"><input type="checkbox" id="pr-on" ${p.enabled ? "checked" : ""}> Optimiser l'ordre selon ma présence</label></div>
    <p class="hint">Indique quand tu peux vider un plateau. Vigie choisit alors, parmi les premiers travaux de la file, celui qui se terminera quand tu es là, pour éviter qu'une imprimante attende des heures.</p>
    <div id="pr-weekly">${(p.weekly.length ? p.weekly : []).map(weeklyRow).join("")}</div>
    <div class="row"><button class="btn sm" id="pr-add">+ Ajouter un créneau</button>
      <button class="btn sm" id="pr-tpl">Exemple : semaine 7 h–8 h 30 et 18 h–23 h</button></div>
    <h3>Exceptions</h3>
    <div id="pr-ex">${p.exceptions.map(exRow).join("") || `<p class="muted">Aucune.</p>`}</div>
    <div class="row">
      <span>Je suis disponible jusqu'à</span><input class="field mono" type="time" id="pr-until" style="width:auto"><button class="btn sm" id="pr-avail">Ajouter</button>
      <span>· Absent jusqu'au</span><input class="field mono" type="datetime-local" id="pr-away" style="width:auto"><button class="btn sm" id="pr-absent">Ajouter</button>
    </div>
    <div class="row"><button class="btn primary" id="pr-save">Enregistrer mes créneaux</button><span class="hint" id="pr-msg"></span></div>
  </section>`;
}
function weeklyRow(w = { days: [0, 1, 2, 3, 4], start: "18:00", end: "22:00" }) {
  return `<div class="wrow">${DAYS.map((d, i) => `<label class="daychip"><input type="checkbox" value="${i}" ${w.days.includes(i) ? "checked" : ""}><span>${d}</span></label>`).join("")}
    <input class="field mono" type="time" value="${esc(w.start)}" data-k="start"> → <input class="field mono" type="time" value="${esc(w.end)}" data-k="end">
    <button class="btn sm danger" data-rm title="Supprimer ce créneau">✕</button></div>`;
}
function exRow(e) {
  const f = ts => new Date(ts * 1000).toLocaleString("fr-FR", { weekday: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return `<div class="list-row exrow" data-ex='${esc(JSON.stringify(e))}'><div class="grow">${e.present ? "Disponible" : "Absent"} du ${f(e.start)} au ${f(e.end)}</div><button class="btn sm danger" data-rmex>✕</button></div>`;
}
function bindPresence(p) {
  const exs = [...p.exceptions];
  const rebindRows = () => $$("#pr-weekly [data-rm]").forEach(b => b.onclick = () => b.closest(".wrow").remove());
  rebindRows();
  $("#pr-add").onclick = () => { $("#pr-weekly").insertAdjacentHTML("beforeend", weeklyRow()); rebindRows(); };
  $("#pr-tpl").onclick = () => {
    $("#pr-weekly").innerHTML = weeklyRow({ days: [0, 1, 2, 3, 4], start: "07:00", end: "08:30" }) + weeklyRow({ days: [0, 1, 2, 3, 4], start: "18:00", end: "23:00" })
      + weeklyRow({ days: [5, 6], start: "09:00", end: "23:00" });
    rebindRows(); $("#pr-on").checked = true;
  };
  const drawEx = () => { $("#pr-ex").innerHTML = exs.map(exRow).join("") || `<p class="muted">Aucune.</p>`; $$("[data-rmex]").forEach((b, i) => b.onclick = () => { exs.splice(i, 1); drawEx(); }); };
  drawEx();
  $("#pr-avail").onclick = () => {
    const v = $("#pr-until").value; if (!v) return;
    const [h, mi] = v.split(":").map(Number); const end = new Date(); end.setHours(h, mi, 0, 0);
    if (end < new Date()) end.setDate(end.getDate() + 1);
    exs.push({ start: Date.now() / 1000, end: end.getTime() / 1000, present: true }); drawEx();
  };
  $("#pr-absent").onclick = () => {
    const v = $("#pr-away").value; if (!v) return;
    exs.push({ start: Date.now() / 1000, end: new Date(v).getTime() / 1000, present: false }); drawEx();
  };
  $("#pr-save").onclick = async () => {
    const weekly = $$("#pr-weekly .wrow").map(r => ({
      days: $$("input[type=checkbox]", r).filter(c => c.checked).map(c => +c.value),
      start: $("[data-k=start]", r).value, end: $("[data-k=end]", r).value }));
    const r = await act(() => api("/api/presence", { method: "PUT", body: { enabled: $("#pr-on").checked, weekly, exceptions: exs } }), "Créneaux enregistrés");
    if (r) { document.activeElement?.blur(); renderProduction(true); }
  };
}

boot();
