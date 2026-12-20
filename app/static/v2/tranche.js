/* Vigie 2.0 — tranchage intégré (côté page) : un modèle 3D glissé dans « Ajouter un fichier » est envoyé au
   trancheur (port 8792), réglé en quelques gros choix, tranché, montré en 3D, puis rangé dans la bibliothèque.
   Rien ici ne lance d'impression : la suite passe par le parcours habituel (choix de la machine, validation). */
"use strict";
(() => {
  const TR = `${location.protocol}//${location.hostname}:8792`;
  const VQ = (() => { try { return new URL(document.currentScript.src).search; } catch { return ""; } })();
  const MODELE = /\.(stl|3mf|step|stp|obj)$/i;
  const fr = (n, d = 1) => Number(n).toFixed(d).replace(".", ",");
  const hexOk = h => /^#[0-9a-f]{6}$/i.test(String(h || ""));
  const hex6 = h => { h = String(h || "").trim(); if (!h.startsWith("#")) h = "#" + h; return hexOk(h.slice(0, 7)) ? h.slice(0, 7).toUpperCase() : ""; };
  const LIBRES = ["#FFFFFF", "#111111", "#D62828", "#1E6FD9", "#F5D90A", "#2E9E44", "#F28C28", "#8E9089"];
  const I_PLEIN = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9"/></svg>`;

  // ---------- appels au trancheur ----------
  async function tr(chemin, opts = {}) {
    let r;
    try {
      r = await fetch(TR + chemin, { credentials: "include", method: opts.method || (opts.body !== undefined ? "POST" : "GET"),
        headers: opts.body !== undefined ? { "Content-Type": "application/json" } : {}, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
    } catch { throw Object.assign(new Error("Le trancheur ne répond pas."), { injoignable: true }); }
    if (r.ok && opts.brut) return r;
    const d = await r.json().catch(() => null);
    if (!r.ok) throw Object.assign(new Error(detail(d, r.status)), { statut: r.status });
    return d;
  }
  function detail(d, statut) {
    if (d && typeof d.detail === "string" && d.detail) return d.detail;
    if (statut === 401) return "Session expirée : recharge Vigie et reconnecte-toi.";
    if (statut === 422) return "Le trancheur a refusé ces réglages.";
    if (statut === 413) return "Fichier trop lourd pour le trancheur.";
    if (statut >= 502 && statut <= 504) return "Le trancheur ne répond pas.";
    return `Le trancheur a répondu une erreur (${statut}).`;
  }
  function envoyer(file, surPct) {
    return new Promise((resolve, reject) => {
      const fd = new FormData(); fd.append("file", file);
      const x = new XMLHttpRequest();
      x.open("POST", TR + "/trancheur/modeles"); x.withCredentials = true;
      x.upload.onprogress = e => { if (e.lengthComputable) surPct(Math.round(e.loaded / e.total * 100)); };
      x.onload = () => {
        let d = null; try { d = JSON.parse(x.responseText); } catch { /* rien */ }
        if (x.status >= 200 && x.status < 300 && d && d.id) resolve(d);
        else reject(new Error(detail(d, x.status)));
      };
      x.onerror = () => reject(Object.assign(new Error("Le trancheur ne répond pas."), { injoignable: true }));
      x.send(fd);
      surPct.annuler = () => x.abort();
    });
  }
  let module3d = null;
  const charger3d = () => module3d || (module3d = import(`/static/v2/apercu3d.js${VQ}`).catch(e => { module3d = null; throw e; }));

  // ---------- entrée : appelée par startFile (prod.js) pour un modèle 3D ----------
  function vigieTrancher(A, file) {
    const T = { A, file, cfg: null, modele: null, f: null, job: null, res: null, plateau: 1, vue: null, vivant: true, minuteur: 0, stl: null, etape: "" };
    A.tranche = T;
    const avant = A.d._onClose;
    A.d._onClose = () => { fermer(T); if (avant) avant(); };
    A.d.classList.add("tr-tiroir");
    etapeEnvoi(T);
  }
  const actif = T => T.vivant && T.A.tranche === T && document.body.contains(T.A.d);
  function fermer(T) {
    T.vivant = false; clearTimeout(T.minuteur);
    retirerVue(T);
    document.removeEventListener("keydown", T.echap, true);
  }
  function retirerVue(T) {
    if (T.vue) { try { T.vue.detruire(); } catch { /* rien */ } T.vue = null; }
    const h = $("#tr-vue", T.A.d); if (h) { h.classList.remove("tr-plein"); h.innerHTML = ""; h.hidden = true; }
    T.A.d.classList.remove("tr-grand");
  }
  const nomModele = T => (T.modele && T.modele.nom) || T.file.name.replace(/\.[^.]+$/, "");
  function entete(T) {
    const m = T.modele, ext = (m ? m.format : T.file.name.split(".").pop()).toUpperCase();
    const dim = m && m.dimensions ? `${fr(m.dimensions.x)} × ${fr(m.dimensions.y)} × ${fr(m.dimensions.z)} mm` : fmtSize(T.file.size);
    const objets = m && m.objets > 1 ? `${m.objets} objets` : "";
    return previewHtml(nomModele(T), [ext, dim, objets].filter(Boolean).join(" · "));
  }
  /** Squelette commun : en-tête du fichier, zone 3D (gardée d'un rendu à l'autre), corps de l'étape. */
  function cadre(T) {
    const ad = $("#ad", T.A.d);
    if (!$("#tr-corps", ad)) ad.innerHTML = `<div id="tr-tete"></div><div id="tr-vue" class="tr-vue" hidden></div><div id="tr-corps"></div>`;
    const corps = $("#tr-corps", ad);
    let vue = $("#tr-vue", ad);                       // l'étape « résultat » la déplace sous les chiffres : on la remet à sa place
    if (!vue) { vue = document.createElement("div"); vue.id = "tr-vue"; vue.className = "tr-vue"; vue.hidden = true; }
    if (vue.nextElementSibling !== corps) ad.insertBefore(vue, corps);
    $("#tr-tete", ad).innerHTML = entete(T);
    return corps;
  }
  function pied(T, html) { const af = $("#af", T.A.d); af.innerHTML = `<div class="tr-pied">${html}</div>`; return af; }
  function autreFichier(T) { fermer(T); T.A.d.classList.remove("tr-tiroir"); T.A.tranche = null; pickStep(T.A); }
  function erreurBloquante(T, e, reessayer) {
    if (!actif(T)) return;
    retirerVue(T);
    const c = cadre(T);
    c.innerHTML = `<div class="why ${e.injoignable ? "wait" : "err"}">${esc(e.message)}${e.injoignable
      ? " Le service de tranchage de Vigie est peut-être arrêté ou en cours de redémarrage : réessaie dans un instant. En attendant, tu peux toujours trancher dans OrcaSlicer et glisser le G-code ici." : ""}</div>`;
    const af = pied(T, `${reessayer ? `<button class="btn primary big" id="tr-re">Réessayer</button>` : ""}<button class="btn big" id="tr-autre">Choisir un autre fichier</button>`);
    if (reessayer) $("#tr-re", af).onclick = reessayer;
    $("#tr-autre", af).onclick = () => autreFichier(T);
  }

  // ---------- 1. envoi du modèle ----------
  async function etapeEnvoi(T) {
    T.etape = "envoi";
    const c = cadre(T);
    c.innerHTML = `<div class="prep"><div class="lbl"><span>Envoi au trancheur…</span><span class="num" id="ad-pct"></span></div>
      <div class="track" id="ad-track"><b style="width:0%"></b></div></div>`;
    const af = pied(T, `<button class="btn primary big" disabled>Trancher</button><button class="btn big" id="tr-autre">Choisir un autre fichier</button>`);
    const pct = p => { if (actif(T) && T.etape === "envoi") { setPrep(T.A, p); if (p >= 100) $("#ad-pct", T.A.d).textContent = "Lecture du modèle"; } };
    $("#tr-autre", af).onclick = () => { if (pct.annuler) pct.annuler(); autreFichier(T); };
    try {
      T.cfg = await tr("/trancheur");
      if (!actif(T)) return;
      if (!T.cfg.dispo) throw new Error(T.cfg.message || "Le trancheur n'est pas disponible pour l'instant.");
      if (!(T.cfg.imprimantes || []).length) throw new Error("Aucune imprimante n'est connue du trancheur.");
      T.modele = await envoyer(T.file, pct);
    } catch (e) { return erreurBloquante(T, e, () => etapeEnvoi(T)); }
    if (!actif(T)) return;
    initReglages(T);
    etapeReglages(T);
  }

  // ---------- 2. réglages ----------
  const imprimante = T => T.cfg.imprimantes.find(i => i.id === T.f.imprimante) || T.cfg.imprimantes[0];
  const motTete = imp => /bambu|ams/i.test(`${imp.nom} ${imp.machine}`) && !/snapmaker/i.test(imp.nom) ? "Emplacement" : "Tête";
  function matiereDe(T, ch) {
    const l = T.cfg.matieres || [], n = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const type = n(ch.type), nom = n(ch.nom);
    return l.find(m => n(m) !== type && n(m).startsWith(type) && nom.includes(n(m).slice(type.length)))
      || l.find(m => n(m) === type) || l.find(m => n(m).startsWith(type)) || l[0] || ch.type || "PLA";
  }
  function couleursParDefaut(T) {
    const imp = imprimante(T), ch = (imp.chargees || []).filter(c => hex6(c.couleur)).sort((a, b) => a.tete - b.tete);
    const nb = Math.max(1, T.modele.couleurs_fichier || 1), origine = T.modele.couleurs_origine || [], prises = new Set();
    const l = [];
    for (let i = 0; i < nb; i++) {
      // La bobine chargée la plus proche de la couleur du fichier (s'il en donne une), sinon la suivante libre.
      const type0 = l[0] && l[0].type;                 // même famille de matière que la première couleur d'abord (pas de TPU au milieu d'un PLA)
      const libres = ch.filter(c => !prises.has(c.tete)).sort((a, b) => (a.type !== type0) - (b.type !== type0));
      const o = hex6(origine[i]);
      const c = o && nb > 1 && libres.length ? libres.reduce((b, x) => colorDist(x.couleur, o) < colorDist(b.couleur, o) ? x : b) : libres[0];
      if (c) { prises.add(c.tete); l.push({ mode: "chargee", tete: c.tete, couleur: hex6(c.couleur), matiere: matiereDe(T, c), type: c.type }); }
      else l.push({ mode: "libre", tete: 0, couleur: o || LIBRES[i % LIBRES.length], matiere: (T.cfg.matieres || ["PLA"])[0] });
    }
    for (const x of l) if (!x.tete) { let t = 1; while (prises.has(t) && t < (imp.tetes || 1)) t++; prises.add(t); x.tete = t; }
    return l;
  }
  function initReglages(T) {
    const imps = T.cfg.imprimantes, u1 = imps.find(i => /snapmaker.*u1|\bu1\b/i.test(`${i.nom} ${i.machine}`)) || imps[0];
    const h = T.cfg.hauteurs || [0.2], rs = T.cfg.resistances || [];
    T.f = { imprimante: u1.id, supports: false, hauteur: h.includes(0.2) ? 0.2 : h[Math.floor(h.length / 2)],
      resistance: (rs.find(r => r.cle === "standard") || rs[0] || { cle: "standard" }).cle, orienter: true, quantite: 1, couleurs: [] };
    T.f.couleurs = couleursParDefaut(T);
  }
  const seg = (nom, choix, val, cls = "") => `<div class="tr-seg ${cls}" role="radiogroup" data-seg="${nom}">${choix.map(([v, l, aide]) =>
    `<button type="button" role="radio" aria-checked="${v === val}" class="${v === val ? "on" : ""}" data-v="${esc(v)}" ${aide ? `title="${esc(aide)}"` : ""}>${l}</button>`).join("")}</div>`;

  function etapeReglages(T) {
    T.etape = "reglages"; clearTimeout(T.minuteur);
    retirerVue(T);
    const c = cadre(T);
    $("#tr-vue", T.A.d).className = "tr-vue tr-brut";
    c.innerHTML = `<div id="tr-form"></div>`;
    pied(T, `<button class="btn primary big" id="tr-go">Trancher</button><button class="lnk" id="tr-autre">Choisir un autre fichier</button>`);
    $("#tr-autre", T.A.d).onclick = () => autreFichier(T);
    $("#tr-go", T.A.d).onclick = () => lancer(T);
    dessinerForm(T);
    vueBrute(T);
  }
  function problemes(T) {
    const imp = imprimante(T), f = T.f, l = [], mot = motTete(imp).toLowerCase();
    const vues = new Map();
    f.couleurs.forEach((x, i) => { if (vues.has(x.tete)) l.push(`Les couleurs ${vues.get(x.tete) + 1} et ${i + 1} visent ${mot === "tête" ? "la même tête" : "le même emplacement"} (${x.tete}) : choisis-en ${mot === "tête" ? "une différente" : "un différent"} pour chacune.`); else vues.set(x.tete, i); });
    return l;
  }
  function alertes(T) {
    const imp = imprimante(T), d = T.modele.dimensions, p = imp.plateau, l = [];
    if (d && p) {
      const m = [d.x, d.y, d.z].sort((a, b) => b - a), q = [p.x1 - p.x0, p.y1 - p.y0, p.hauteur || 1e9].sort((a, b) => b - a);
      if (m.some((v, i) => v > q[i] + .01)) l.push(`Le modèle (${fr(d.x, 0)} × ${fr(d.y, 0)} × ${fr(d.z, 0)} mm) semble trop grand pour ${imp.nom} (${fr(p.x1 - p.x0, 0)} × ${fr(p.y1 - p.y0, 0)} × ${fr(p.hauteur || 0, 0)} mm).`);
    }
    return l;
  }
  function dessinerForm(T) {
    const f = T.f, cfg = T.cfg, imp = imprimante(T), mot = motTete(imp), nb = f.couleurs.length;
    const ch = (imp.chargees || []).filter(c => hex6(c.couleur)).sort((a, b) => a.tete - b.tete);
    const res = cfg.resistances || [];
    const origine = T.modele.couleurs_origine || [];
    const couleurs = f.couleurs.map((x, i) => {
      const o = hex6(origine[i]);
      const pasts = ch.map(c => {
        const on = x.mode === "chargee" && x.tete === c.tete, pris = !on && f.couleurs.some((y, j) => j !== i && y.tete === c.tete);
        return `<button type="button" class="tr-p ${on ? "on" : ""} ${pris ? "pris" : ""}" data-i="${i}" data-tete="${c.tete}" aria-pressed="${on}"
          title="${esc(`${mot} ${c.tete} : ${[c.type, c.nom].filter(Boolean).join(" ")}, ${colorName(c.couleur)}${pris ? " (déjà prise par une autre couleur)" : ""}`)}">
          <i style="background:${esc(hex6(c.couleur))}"></i><span><b>${esc(cap(colorName(c.couleur)) || "Couleur")}</b><small>${esc(c.emplacement || `${mot} ${c.tete}`)} · ${esc(c.type || "")}</small></span></button>`;
      }).join("");
      const libre = x.mode === "libre";
      return `<div class="tr-coul">
        ${nb > 1 ? `<div class="tr-coul-h">${o ? `<i class="tr-o" style="background:${esc(o)}" title="Couleur dans le fichier"></i>` : ""}Couleur ${i + 1}${o ? ` <span class="muted">· ${esc(colorName(o))} dans le fichier</span>` : ""}</div>` : ""}
        <div class="tr-pasts">${pasts}<button type="button" class="tr-p autre ${libre ? "on" : ""}" data-i="${i}" data-tete="0" aria-pressed="${libre}">
          <i style="background:${libre ? esc(x.couleur) : "conic-gradient(#D62828,#F5D90A,#2E9E44,#1E6FD9,#7B3FB5,#D62828)"}"></i><span><b>Autre</b><small>à charger</small></span></button></div>
        ${!ch.length && !i ? `<p class="note" style="margin-top:8px">Vigie ne voit aucune bobine chargée dans ${esc(imp.nom)} : choisis la matière et la couleur prévues.</p>` : ""}
        <div class="tr-coul-r">
          <label>Matière<select class="sel" data-i="${i}" data-c="matiere">${(cfg.matieres || [x.matiere]).map(m => `<option ${m === x.matiere ? "selected" : ""}>${esc(m)}</option>`).join("")}</select></label>
          ${libre ? `<label>Couleur<span class="tr-teinte"><input type="color" data-i="${i}" data-c="couleur" value="${esc(x.couleur)}"><span>${esc(cap(colorName(x.couleur)))}</span></span></label>
          <label>${esc(mot)}<select class="sel" data-i="${i}" data-c="tete">${Array.from({ length: Math.max(1, imp.tetes || 1, ...ch.map(c => c.tete)) }, (_, k) => `<option value="${k + 1}" ${k + 1 === x.tete ? "selected" : ""}>${k + 1}</option>`).join("")}</select></label>` : ""}
        </div></div>`;
    }).join("");
    const pb = problemes(T), al = alertes(T);
    $("#tr-form", T.A.d).innerHTML = `
      <div class="tr-champ"><label class="tr-l" for="tr-imp">Imprimante</label>
        <select class="sel tr-gros" id="tr-imp">${cfg.imprimantes.map(i => `<option value="${esc(i.id)}" ${i.id === imp.id ? "selected" : ""}>${esc(i.nom)}${i.tetes > 1 ? ` · ${i.tetes} ${motTete(i) === "Tête" ? "têtes" : "couleurs"}` : ""}</option>`).join("")}</select></div>
      <div class="tr-champ"><span class="tr-l">${nb > 1 ? `Couleurs <small>${nb} dans le fichier, une par ${mot.toLowerCase()}</small>` : "Matière et couleur"}</span>${couleurs}</div>
      <div class="tr-champ"><span class="tr-l">Supports</span>${seg("supports", [["non", "Non"], ["oui", "Oui"]], f.supports ? "oui" : "non")}</div>
      <div class="tr-champ"><span class="tr-l">Hauteur de couche <small>fin et lent → épais et rapide</small></span>
        ${seg("hauteur", (cfg.hauteurs || [0.2]).map(h => [String(h), fr(h, 2)]), String(f.hauteur))}</div>
      <div class="tr-champ"><span class="tr-l">Résistance</span>
        <div class="tr-opts" role="radiogroup" data-seg="resistance">${res.map(r => `<button type="button" role="radio" aria-checked="${r.cle === f.resistance}" class="${r.cle === f.resistance ? "on" : ""}" data-v="${esc(r.cle)}"><b>${esc(r.label)}</b><small>${esc(r.detail || "")}</small></button>`).join("")}</div></div>
      <div class="tr-champ tr-duo">
        <div><span class="tr-l">Orientation</span>${seg("orienter", [["oui", "Automatique", "Vigie couche la pièce sur sa meilleure face"], ["non", "Telle quelle", "Garde l'orientation du fichier"]], f.orienter ? "oui" : "non")}</div>
        <div><span class="tr-l">Quantité</span><div class="tr-qte"><button type="button" data-q="-1" aria-label="Une de moins">−</button>
          <input class="num" id="tr-q" type="number" inputmode="numeric" min="1" max="99" value="${f.quantite}" aria-label="Quantité"><button type="button" data-q="1" aria-label="Une de plus">+</button></div></div>
      </div>
      ${pb.map(t => `<div class="why err">${esc(t)}</div>`).join("")}${al.map(t => `<div class="why wait">${esc(t)}</div>`).join("")}`;
    const go = $("#tr-go", T.A.d); if (go) go.disabled = !!pb.length;
    lierForm(T);
  }
  function lierForm(T) {
    const d = T.A.d, f = T.f, redessiner = () => { const s = $(".db", d), y = s ? s.scrollTop : 0; dessinerForm(T); if (s) s.scrollTop = y; };
    $("#tr-imp", d).onchange = e => {
      const v = e.target.value; f.imprimante = (T.cfg.imprimantes.find(i => String(i.id) === v) || {}).id;
      f.couleurs = couleursParDefaut(T); redessiner();
      if (T.vue) { T.vue.definirPlateau(imprimante(T).plateau); T.vue.recentrerStl(); T.vue.couleurModele(f.couleurs[0].couleur); }
    };
    for (const g of $$("[data-seg]", d)) g.onclick = e => {
      const b = e.target.closest("button[data-v]"); if (!b) return;
      const k = g.dataset.seg, v = b.dataset.v;
      if (k === "supports") f.supports = v === "oui"; else if (k === "orienter") f.orienter = v === "oui";
      else if (k === "hauteur") f.hauteur = +v; else if (k === "resistance") f.resistance = v;
      redessiner();
      const n = $(`[data-seg="${k}"] .on`, d); if (n) n.focus({ preventScroll: true });
    };
    for (const b of $$(".tr-p", d)) b.onclick = () => {
      const x = f.couleurs[+b.dataset.i], tete = +b.dataset.tete, imp = imprimante(T);
      if (tete) {
        const c = imp.chargees.find(k => k.tete === tete);
        // Une bobine déjà prise par une autre couleur : les deux s'échangent, pour garder une couleur par tête.
        const autre = f.couleurs.find(y => y !== x && y.tete === tete);
        if (autre) Object.assign(autre, x.mode === "chargee" ? { mode: "chargee", tete: x.tete, couleur: x.couleur, matiere: x.matiere } : { mode: "libre", tete: x.tete });
        Object.assign(x, { mode: "chargee", tete, couleur: hex6(c.couleur), matiere: matiereDe(T, c) });
      } else if (x.mode !== "libre") x.mode = "libre";
      redessiner();
      if (T.vue) T.vue.couleurModele(f.couleurs[0].couleur);
    };
    for (const el of $$("[data-c]", d)) {
      const x = f.couleurs[+el.dataset.i], k = el.dataset.c;
      if (k === "couleur") {
        el.oninput = () => { x.couleur = hex6(el.value) || x.couleur; el.nextElementSibling.textContent = cap(colorName(x.couleur)); if (T.vue && !+el.dataset.i) T.vue.couleurModele(x.couleur); };
        el.onchange = redessiner;
      } else el.onchange = () => { x[k] = k === "tete" ? +el.value : el.value; redessiner(); };
    }
    const q = $("#tr-q", d), regler = v => { f.quantite = Math.max(1, Math.min(99, Math.round(+v) || 1)); q.value = f.quantite; };
    q.onchange = () => regler(q.value);
    for (const b of $$("[data-q]", d)) b.onclick = () => regler(f.quantite + +b.dataset.q);
  }
  /** Aperçu du modèle brut posé sur le plateau de la machine choisie. */
  async function vueBrute(T) {
    const h = $("#tr-vue", T.A.d);
    if (isUltra() && !T.voirBrut) {   // mode ultra : l'aperçu du modèle reste à la demande
      h.hidden = false; h.className = "tr-vue tr-repli";
      h.innerHTML = `<button class="lnk" type="button" id="tr-voir">Voir le modèle en 3D</button>`;
      $("#tr-voir", h).onclick = () => { T.voirBrut = true; vueBrute(T); };
      return;
    }
    h.hidden = false; h.className = "tr-vue tr-brut";
    h.innerHTML = `<div class="tr-cadre"><div class="tr-attente">Chargement de l'aperçu…</div></div>
      <div class="tr-sous"><span>Modèle tel qu'il est dans le fichier, sur le plateau de la machine</span></div>`;
    try {
      const [m, stl] = await Promise.all([charger3d(), T.stl || tr(`/trancheur/modeles/${encodeURIComponent(T.modele.id)}/stl`, { brut: true }).then(r => r.arrayBuffer())]);
      T.stl = stl;
      if (!actif(T) || T.etape !== "reglages") return;
      const cadreEl = $(".tr-cadre", h); cadreEl.innerHTML = "";
      T.vue = m.creerApercu(cadreEl, { anime: !isUltra() });
      T.vue.definirPlateau(imprimante(T).plateau);
      T.vue.chargerStl(stl, T.f.couleurs[0].couleur);
    } catch (e) {
      if (!actif(T) || T.etape !== "reglages") return;
      retirerVue(T); h.hidden = false; h.className = "tr-vue tr-repli";
      h.innerHTML = `<span class="muted">Aperçu 3D indisponible${e && e.injoignable ? " (le trancheur ne répond pas)" : ""}. Tu peux quand même trancher.</span>`;
    }
  }

  // ---------- 3. tranchage ----------
  function resume(T) {
    const f = T.f, imp = imprimante(T), r = (T.cfg.resistances || []).find(x => x.cle === f.resistance) || {};
    return [imp.nom, `couches de ${fr(f.hauteur, 2)} mm`, (r.label || f.resistance).toLowerCase(), f.supports ? "avec supports" : "sans supports",
      f.quantite > 1 ? `${f.quantite} exemplaires` : ""].filter(Boolean).join(" · ");
  }
  async function lancer(T) {
    if (problemes(T).length) return;
    const f = T.f;
    T.etape = "tranchage"; retirerVue(T);
    const c = cadre(T), t0 = Date.now();
    c.innerHTML = `<div class="prep"><div class="lbl"><span id="tr-etape">Envoi des réglages…</span><span class="num" id="tr-chrono"></span></div>
      <div class="track indet"><b style="width:0%"></b></div></div>
      <p class="note">${esc(resume(T))}</p>
      <p class="note">Le tranchage prend de quelques secondes à quelques minutes selon la pièce. Tu peux laisser ce panneau ouvert.</p>`;
    const af = pied(T, `<button class="btn primary big" disabled>Tranchage en cours…</button><button class="btn big" id="tr-modif">Modifier les réglages</button>`);
    $("#tr-modif", af).onclick = () => etapeReglages(T);
    const enCours = () => actif(T) && T.etape === "tranchage";
    const chrono = () => { const el = $("#tr-chrono", T.A.d); if (el) { const s = Math.round((Date.now() - t0) / 1000); el.textContent = s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")}`; } };
    let job;
    try {
      const r = await tr("/trancheur/tranches", { body: { modele_id: T.modele.id, imprimante_id: f.imprimante, supports: f.supports, hauteur: f.hauteur,
        resistance: f.resistance, orienter: f.orienter, quantite: f.quantite, filaments: f.couleurs.map(x => ({ matiere: x.matiere, couleur: x.couleur, tete: x.tete })) } });
      job = r.job;
      if (!job) throw new Error("Le trancheur n'a pas démarré le tranchage.");
    } catch (e) { if (enCours()) echec(T, e); return; }
    if (!enCours()) return;
    T.job = job;
    let rates = 0;
    const tour = async () => {
      if (!enCours() || T.job !== job) return;
      chrono();
      try {
        const s = await tr(`/trancheur/tranches/${encodeURIComponent(job)}`);
        rates = 0;
        if (!enCours() || T.job !== job) return;
        if (s.etat === "ok") { T.res = s; T.plateau = ((s.plateaux || [])[0] || {}).index || 1; return etapeResultat(T); }
        if (s.etat === "erreur") return echec(T, new Error(s.message || "Le tranchage a échoué."));
        const el = $("#tr-etape", T.A.d); if (el) el.textContent = s.etape || "Tranchage…";
      } catch (e) {
        if (!enCours()) return;
        if (!e.injoignable || ++rates >= 6) return echec(T, e);
      }
      T.minuteur = setTimeout(tour, 1500);
    };
    tour();
  }
  function echec(T, e) {
    const c = cadre(T);
    c.innerHTML = `<div class="why ${e.injoignable ? "wait" : "err"}"><b>${e.injoignable ? "Le trancheur ne répond pas." : "Le tranchage n'a pas abouti."}</b>${e.injoignable ? " Réessaie dans un instant." : `<div class="tr-msg">${esc(e.message)}</div>`}</div>
      <p class="note">${esc(resume(T))}</p>`;
    const af = pied(T, `<button class="btn primary big" id="tr-modif">Modifier les réglages</button><button class="btn big" id="tr-re">Réessayer</button>`);
    $("#tr-modif", af).onclick = () => etapeReglages(T);
    $("#tr-re", af).onclick = () => lancer(T);
  }

  // ---------- 4. résultat et aperçu du plateau tranché ----------
  /** Le service tranche réorientée ET telle quelle, et garde la plus rapide : on dit laquelle et pourquoi. */
  function texteOrientation(s) {
    const o = s.orientation;
    if (s.note_orientation) return s.note_orientation;
    if (o.autre_temps_s == null) return o.choix === "réorientée" ? "Pièce réorientée automatiquement." : "Pièce gardée telle qu'elle est dans le fichier.";
    const ici = `${fr(o.hauteur_mm)} mm de haut, ${fmtDur(o.temps_s)}`, la = `${fr(o.autre_hauteur_mm)} mm, ${fmtDur(o.autre_temps_s)}`;
    return o.choix === "réorientée" ? `Réorientée : ${ici} (telle quelle : ${la}).` : `Gardée telle quelle : ${ici} (réorientée : ${la}).`;
  }
  function etapeResultat(T) {
    T.etape = "resultat";
    const s = T.res, pls = s.plateaux || [], p = pls.find(x => x.index === T.plateau) || pls[0] || {};
    const imp = imprimante(T), mot = motTete(imp);
    const fils = (p.filaments || []).filter(x => x.grammes == null || x.grammes > 0);
    const av = [...new Set([...(p.avertissements || []), ...(s.avertissements || [])])];
    const sup = p.supports != null ? p.supports : s.supports;
    const c = cadre(T);
    c.innerHTML = `
      ${pls.length > 1 ? `<div class="tr-champ" style="margin-top:18px"><span class="tr-l">Plateaux <small>${pls.length} plateaux, ${esc(fmtDur(s.temps_s))} et ${fr(s.masse_g, 0)} g au total</small></span>
        ${seg("plateau", pls.map(x => [String(x.index), `Plateau ${x.index}`]), String(p.index))}</div>` : ""}
      <div class="figs">
        <div class="fig"><b>${esc(fmtDur(p.temps_s != null ? p.temps_s : s.temps_s))}</b><span>Durée</span></div>
        <div class="fig"><b>${p.masse_g != null || s.masse_g != null ? `${fr(p.masse_g != null ? p.masse_g : s.masse_g, 0)} g` : "—"}</b><span>Filament</span></div>
        <div class="fig"><b>${p.couches != null ? esc(p.couches) : "—"}</b><span>Couches${p.hauteur_max_mm ? ` · ${fr(p.hauteur_max_mm)} mm` : ""}</span></div>
      </div>
      <div id="tr-apres"></div>
      <div class="kv">
        <div><span class="k">Réglages</span><span class="v tr-petit">${esc(resume(T))}</span></div>
        ${s.plaque ? `<div><span class="k">Plateau</span><span class="v">${esc(s.plaque.libelle || s.plaque.nom)} · lit à ${esc(s.plaque.temperature_lit)} °C</span></div>` : ""}
        ${s.orientation && s.orientation.choix ? `<div><span class="k">Orientation</span><span class="v tr-petit">${esc(texteOrientation(s))}</span></div>` : ""}
        <div><span class="k">Supports</span><span class="v">${sup ?`<span class="tag wait">Avec supports</span>` : `<span class="tag">Sans supports</span>`}</span></div>
        <div><span class="k">Filament</span><span class="v">${fils.length ? `<div class="map">${fils.map(x => `<div><i class="fil" style="background:${esc(hex6(x.couleur) || "#ccc")}"></i>${esc(`${mot} ${x.tete} · ${x.type || ""} ${colorName(x.couleur)}`)}
          <span class="muted num">· ${x.grammes != null ? `${fr(x.grammes)} g` : ""}${x.metres != null ? ` · ${fr(x.metres)} m` : ""}</span></div>`).join("")}</div>` : `<span class="muted">—</span>`}</span></div>
      </div>
      ${[s.note, ...av].filter(Boolean).map(t => `<div class="why wait">${esc(t)}</div>`).join("")}`;
    const af = pied(T, `<button class="btn primary big" id="tr-bib">Ajouter à la bibliothèque</button><button class="btn big" id="tr-modif">Modifier les réglages</button>`);
    $("#tr-modif", af).onclick = () => etapeReglages(T);
    $("#tr-bib", af).onclick = () => versBibliotheque(T);
    const sp = $(`[data-seg="plateau"]`, T.A.d);
    if (sp) sp.onclick = e => { const b = e.target.closest("button[data-v]"); if (b && +b.dataset.v !== T.plateau) { T.plateau = +b.dataset.v; retirerVue(T); etapeResultat(T); } };
    // L'aperçu se place juste sous les chiffres : on y déplace la zone 3D.
    const h = $("#tr-vue", T.A.d); $("#tr-apres", T.A.d).replaceWith(h);
    vueTranchee(T, p);
  }
  async function vueTranchee(T, p) {
    const h = $("#tr-vue", T.A.d), job = T.job, plateau = T.plateau;
    const ici = () => actif(T) && T.etape === "resultat" && T.job === job && T.plateau === plateau;
    retirerVue(T);
    h.hidden = false; h.className = "tr-vue tr-tranche";
    h.innerHTML = `<div class="tr-vh"><b>Aperçu du plateau tranché</b></div>
      <div class="tr-cadre"><div class="tr-attente"><span id="tr-att">Chargement du G-code…</span><div class="track"><b style="width:0%"></b></div></div></div>`;
    const pct = (txt, v) => { const a = $("#tr-att", h); if (a) { a.textContent = txt; $(".track b", h).style.width = `${Math.round(v * 100)}%`; } };
    let m, r;
    try {
      const rep = tr(`/trancheur/tranches/${encodeURIComponent(job)}/gcode?plateau=${plateau}`, { brut: true });
      m = await charger3d();
      const tampon = await lireCorps(await rep, v => { if (ici()) pct("Chargement du G-code…", v * .5); });
      if (!ici()) return;
      r = await m.lireGcode(tampon, v => { if (ici()) pct("Lecture des trajets…", .5 + v * .5); });
    } catch (e) {
      if (!ici()) return;
      $(".tr-cadre", h).outerHTML = `<div class="why wait" style="margin-top:8px">L'aperçu 3D n'a pas pu être préparé (${esc(e.message || "erreur")}). Le tranchage, lui, est bon : tu peux l'ajouter à la bibliothèque.
        <button class="lnk" id="tr-rev" type="button">Réessayer l'aperçu</button></div>`;
      $("#tr-rev", h).onclick = () => vueTranchee(T, p);
      return;
    }
    if (!ici()) return;
    if (!r.n) { $(".tr-cadre", h).innerHTML = `<div class="tr-attente">Ce G-code ne contient aucun trajet d'impression lisible.</div>`; return; }
    const tetes = {};
    for (const x of p.filaments || []) tetes[x.tete] = x;
    const N = r.finCouche.length, mot = motTete(imprimante(T));
    h.innerHTML = `<div class="tr-vh"><b>Aperçu du plateau tranché</b><span class="grow"></span>
        ${seg("mode", [["tete", "Couleurs", "Chaque trajet dans la couleur de son filament"], ["type", "Trajets", "Parois, remplissage, supports… en couleurs distinctes"]], "tete", "sm")}</div>
      <div class="tr-cadre">
        <div class="tr-vues">${seg("vue", [["dessus", "Dessus"], ["face", "Face"], ["iso", "3/4"]], "iso", "sm sombre")}
          <button type="button" class="tr-ib" id="tr-plein" title="Agrandir l'aperçu" aria-label="Agrandir l'aperçu">${I_PLEIN}</button></div>
      </div>
      <div class="tr-couche"><label for="tr-c">Couche</label><input type="range" id="tr-c" min="1" max="${N}" value="${N}" step="1" ${N < 2 ? "disabled" : ""}>
        <span class="num" id="tr-cn"></span></div>
      <div class="tr-leg" id="tr-leg"></div>
      ${r.tronque ? `<p class="note">Plateau très détaillé : l'aperçu s'arrête aux 3 premiers millions de trajets.</p>` : ""}
      <p class="note tr-aide">Glisse pour tourner, molette ou pincement pour zoomer, clic droit ou deux doigts pour déplacer. Le bord clair marqué AVANT est le devant de la machine.</p>`;
    try {
      T.vue = m.creerApercu($(".tr-cadre", h), { anime: !isUltra() });
    } catch {
      $(".tr-cadre", h).innerHTML = `<div class="tr-attente">Cet appareil ne peut pas afficher la 3D (WebGL indisponible).</div>`;
      return;
    }
    T.vue.definirPlateau(T.res.plateau || imprimante(T).plateau);
    T.vue.chargerGcode(r, tetes);
    const cn = $("#tr-cn", h), gl = $("#tr-c", h);
    const maj = () => { const k = T.vue.couche(+gl.value); if (k) cn.textContent = `${k.n} / ${k.total} · ${fr(k.z, 2)} mm`; };
    gl.oninput = maj; maj();
    const legende = () => {
      const l = T.vue.legende(), mode = $(`[data-seg="mode"] .on`, h).dataset.v;
      $("#tr-leg", h).innerHTML = l.map(x => mode === "tete"
        ? `<span><i style="background:${esc(x.couleur)}"></i>${esc(`${mot} ${x.tete}`)}${x.info && (x.info.type || x.info.couleur) ? ` <span class="muted">${esc([x.info.type, colorName(x.couleur)].filter(Boolean).join(" "))}</span>` : ""}</span>`
        : `<span><i style="background:${esc(x.couleur)}"></i>${esc(x.label)}</span>`).join("");
    };
    legende();
    const choisir = (g, b) => { for (const x of $$("button", g)) { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", x === b); } };
    $(`[data-seg="mode"]`, h).onclick = e => { const b = e.target.closest("button[data-v]"); if (!b) return; choisir(e.currentTarget, b); T.vue.peindre(b.dataset.v); legende(); };
    $(`[data-seg="vue"]`, h).onclick = e => { const b = e.target.closest("button[data-v]"); if (!b) return; choisir(e.currentTarget, b); T.vue.vue(b.dataset.v); };
    // Agrandir : la zone 3D prend toute la fenêtre ; Échap la referme (sans fermer le tiroir).
    const plein = oui => { h.classList.toggle("tr-plein", oui); T.A.d.classList.toggle("tr-grand", oui); $("#tr-plein", h).title = oui ? "Réduire l'aperçu" : "Agrandir l'aperçu"; };
    $("#tr-plein", h).onclick = () => plein(!h.classList.contains("tr-plein"));
    document.removeEventListener("keydown", T.echap, true);
    T.echap = e => { if (e.key === "Escape" && h.classList.contains("tr-plein")) { e.stopPropagation(); e.preventDefault(); plein(false); } };
    document.addEventListener("keydown", T.echap, true);
  }
  /** Corps d'une réponse en ArrayBuffer, avec l'avancement quand la taille est connue. */
  async function lireCorps(rep, surPct) {
    const total = +rep.headers.get("Content-Length") || 0;
    if (!rep.body || !total) return rep.arrayBuffer();
    const lecteur = rep.body.getReader(), morceaux = [];
    let lu = 0;
    for (;;) {
      const { done, value } = await lecteur.read();
      if (done) break;
      morceaux.push(value); lu += value.length; surPct(Math.min(1, lu / total));
    }
    const tout = new Uint8Array(lu);
    let o = 0; for (const m of morceaux) { tout.set(m, o); o += m.length; }
    return tout.buffer;
  }

  // ---------- 5. bibliothèque, puis parcours habituel (machine, validation) ----------
  async function versBibliotheque(T) {
    const b = $("#tr-bib", T.A.d), m = $("#tr-modif", T.A.d);
    if (!b || b.disabled) return;
    b.disabled = true; m.disabled = true; b.textContent = "Envoi dans la bibliothèque…";
    try {
      const d = await tr(`/trancheur/tranches/${encodeURIComponent(T.job)}/bibliotheque`, { body: { dossier: "" } });
      const fid = d && d.file && d.file.id;
      if (fid == null) throw new Error("La bibliothèque n'a pas renvoyé le fichier.");
      if (!actif(T)) return;
      const A = T.A;
      fermer(T); A.tranche = null; A.d.classList.remove("tr-tiroir");
      $("#ad", A.d).innerHTML = previewHtml(cleanName(d.file.name || nomModele(T)), "") + prepHtml("");
      $("#af", A.d).innerHTML = `<button class="btn primary big" disabled>Ajouter à la file</button>`;
      analyse(A, fid, null);
    } catch (e) {
      if (!actif(T)) return;
      b.disabled = false; m.disabled = false; b.textContent = "Ajouter à la bibliothèque";
      notify(`Ajout à la bibliothèque impossible : ${e.message}`, true, 8000);
    }
  }

  window.vigieTrancher = (A, file) => { if (!MODELE.test(file.name)) return false; vigieTrancher(A, file); return true; };
})();
