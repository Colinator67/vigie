/* Vigie 2.0 — aperçu 3D du trancheur : modèle brut (STL) et plateau tranché (G-code) sur le plateau à l'échelle.
   Module ES chargé à la demande par tranche.js. three.js est servi par Vigie (dossier vendor), aucun CDN. */
import * as THREE from "./vendor/three.module.min.js";

// ---------- types de trajet (repères ;TYPE: d'OrcaSlicer, ; FEATURE: côté Bambu) ----------
export const TYPES = [
  { cle: "autre", label: "Autre", couleur: "#8A8A86", ombre: .8 },
  { cle: "paroi_ext", label: "Paroi extérieure", couleur: "#FF8A3D", ombre: 1 },
  { cle: "paroi_int", label: "Paroi intérieure", couleur: "#FFD23F", ombre: .92 },
  { cle: "surplomb", label: "Surplomb", couleur: "#5B8DEF", ombre: .96 },
  { cle: "remplissage", label: "Remplissage", couleur: "#D0554C", ombre: .78 },
  { cle: "plein", label: "Remplissage plein", couleur: "#C77DFF", ombre: .86 },
  { cle: "dessus", label: "Dessus", couleur: "#FF5C8A", ombre: 1 },
  { cle: "dessous", label: "Dessous", couleur: "#4FB0C6", ombre: .9 },
  { cle: "pont", label: "Pont", couleur: "#3D6BFF", ombre: .9 },
  { cle: "comblement", label: "Comblement", couleur: "#EDEDED", ombre: .9 },
  { cle: "support", label: "Support", couleur: "#3ECF8E", ombre: .7 },
  { cle: "interface", label: "Interface de support", couleur: "#16895B", ombre: .76 },
  { cle: "jupe", label: "Jupe / bordure", couleur: "#A9AEB4", ombre: .84 },
  { cle: "tour", label: "Tour de purge", couleur: "#8ED1C6", ombre: .74 },
  { cle: "lissage", label: "Lissage", couleur: "#F5A9E1", ombre: 1 },
];
const TETES_DEFAUT = ["#E8E6DF", "#3E9E6F", "#E0A33C", "#C8584C", "#5B8DEF", "#B07CD8", "#4FB0C6", "#9A9A94"];

/* ---------- lecture du G-code ----------
   Fonction autonome (aucune variable extérieure) : son texte est aussi injecté dans un Web Worker.
   Rend les segments d'extrusion dans l'ordre d'impression, donc rangés par couche. */
export function analyserGcode(octets, progres) {
  const NOMS = {
    "outer wall": 1, "inner wall": 2, "overhang wall": 3, "sparse infill": 4, "internal solid infill": 5,
    "top surface": 6, "bottom surface": 7, "bridge": 8, "internal bridge": 8, "gap infill": 9,
    "support": 10, "support interface": 11, "support transition": 10, "skirt": 13, "brim": 13,
    "prime tower": 14, "ironing": 15, "custom": 0,
  };
  const MAX = 3000000, FUSION2 = 0.35 * 0.35;
  let cap = 1 << 16, n = 0;
  let pos = new Float32Array(cap * 6), typ = new Uint8Array(cap), outil = new Uint8Array(cap);
  let x = 0, y = 0, z = 0, e = 0, absXYZ = true, absE = false;
  let type = 0, tete = 0, marqueurs = 0, zVu = -1e9, tronque = false, lignes = 0;
  const fin = [], zc = [];
  let debutCouche = 0, zCouche = NaN, dernierDeb = -1;
  const parType = new Uint32Array(16), parTete = new Uint32Array(64);
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  const bp = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];   // sans les trajets « Autre » (ligne de purge au bord du plateau)
  let couleurs = [], matieres = [];
  const P = new Float64Array(8), A = new Uint8Array(8);   // X Y Z E I J F R

  function fermerCouche() {
    fin.push(n); zc.push(isNaN(zCouche) ? (n > debutCouche ? pos[(n - 1) * 6 + 5] : z) : zCouche);
    debutCouche = n; zCouche = NaN;
  }
  function seg(x0, y0, z0, x1, y1, z1) {
    if (!marqueurs && z1 > zVu + 1e-4) { if (n > debutCouche) fermerCouche(); zVu = z1; }
    // Petits segments enchaînés (arcs très découpés) : on prolonge le précédent, l'écart reste invisible.
    if (n > debutCouche && n - 1 === dernierDeb && typ[n - 1] === type && outil[n - 1] === tete) {
      const o = (n - 1) * 6;
      if (pos[o + 3] === Math.fround(x0) && pos[o + 4] === Math.fround(y0) && pos[o + 5] === Math.fround(z0)) {
        const dx = pos[o + 3] - pos[o], dy = pos[o + 4] - pos[o + 1];
        if (dx * dx + dy * dy < FUSION2) { pos[o + 3] = x1; pos[o + 4] = y1; pos[o + 5] = z1; borne(x1, y1, z1); return; }
      }
    }
    if (n >= MAX) { tronque = true; return; }
    if (n === cap) {
      cap *= 2;
      const p2 = new Float32Array(cap * 6); p2.set(pos); pos = p2;
      const t2 = new Uint8Array(cap); t2.set(typ); typ = t2;
      const o2 = new Uint8Array(cap); o2.set(outil); outil = o2;
    }
    const o = n * 6;
    pos[o] = x0; pos[o + 1] = y0; pos[o + 2] = z0; pos[o + 3] = x1; pos[o + 4] = y1; pos[o + 5] = z1;
    typ[n] = type; outil[n] = tete; parType[type]++; parTete[tete]++;
    borne(x0, y0, z0); borne(x1, y1, z1);
    dernierDeb = n; n++;
  }
  function borne(px, py, pz) {
    if (px < b[0]) b[0] = px; if (py < b[1]) b[1] = py; if (pz < b[2]) b[2] = pz;
    if (px > b[3]) b[3] = px; if (py > b[4]) b[4] = py; if (pz > b[5]) b[5] = pz;
    if (!type) return;
    if (px < bp[0]) bp[0] = px; if (py < bp[1]) bp[1] = py; if (pz < bp[2]) bp[2] = pz;
    if (px > bp[3]) bp[3] = px; if (py > bp[4]) bp[4] = py; if (pz > bp[5]) bp[5] = pz;
  }
  function params(t, i, f) {
    A.fill(0);
    while (i < f) {
      let c = t.charCodeAt(i);
      if (c === 59) break;
      if (c >= 97) c -= 32;
      let k = -1;
      if (c === 88) k = 0; else if (c === 89) k = 1; else if (c === 90) k = 2; else if (c === 69) k = 3;
      else if (c === 73) k = 4; else if (c === 74) k = 5; else if (c === 70) k = 6; else if (c === 82) k = 7;
      i++;
      if (k < 0) continue;
      let s = 1, v = 0, d = 0, vu = false;
      c = t.charCodeAt(i);
      if (c === 45) { s = -1; i++; } else if (c === 43) i++;
      for (; i < f; i++) {
        c = t.charCodeAt(i);
        if (c >= 48 && c <= 57) { v = v * 10 + (c - 48); if (d) d *= 10; vu = true; }
        else if (c === 46 && !d) d = 1;
        else break;
      }
      if (vu) { P[k] = s * (d > 1 ? v / d : v); A[k] = 1; }
    }
  }
  function mouvement(t, i, f, code) {
    params(t, i, f);
    const nx = A[0] ? (absXYZ ? P[0] : x + P[0]) : x, ny = A[1] ? (absXYZ ? P[1] : y + P[1]) : y, nz = A[2] ? (absXYZ ? P[2] : z + P[2]) : z;
    let de = 0;
    if (A[3]) { de = absE ? P[3] - e : P[3]; if (absE) e = P[3]; }
    if (de > 0 && (nx !== x || ny !== y)) {
      if (code >= 2 && (A[4] || A[5])) {
        const cx = x + (A[4] ? P[4] : 0), cy = y + (A[5] ? P[5] : 0), r = Math.hypot(x - cx, y - cy);
        let a0 = Math.atan2(y - cy, x - cx), a1 = Math.atan2(ny - cy, nx - cx);
        if (code === 2) { if (a1 >= a0) a1 -= 2 * Math.PI; } else if (a1 <= a0) a1 += 2 * Math.PI;
        const pas = Math.max(1, Math.min(180, Math.ceil(Math.abs(a1 - a0) * Math.max(r, .5) / .6)));
        let px = x, py = y, pz = z;
        for (let k = 1; k <= pas; k++) {
          const a = a0 + (a1 - a0) * k / pas;
          const qx = k === pas ? nx : cx + r * Math.cos(a), qy = k === pas ? ny : cy + r * Math.sin(a), qz = z + (nz - z) * k / pas;
          seg(px, py, pz, qx, qy, qz); px = qx; py = qy; pz = qz;
        }
      } else seg(x, y, z, nx, ny, nz);
    }
    x = nx; y = ny; z = nz;
  }
  function commentaire(s) {
    const c = s.charCodeAt(0);
    if (c === 84 && s.startsWith("TYPE:")) { type = NOMS[s.slice(5).trim().toLowerCase()] || 0; return; }
    if (c === 70 && s.startsWith("FEATURE:")) { type = NOMS[s.slice(8).trim().toLowerCase()] || 0; return; }
    if ((c === 76 && s === "LAYER_CHANGE") || (c === 67 && s === "CHANGE_LAYER")) {
      if (marqueurs++ > 0) fermerCouche();
      return;
    }
    if (c === 90) {
      if (s.startsWith("Z:")) { const v = parseFloat(s.slice(2)); if (!isNaN(v)) zCouche = v; }
      else if (s.startsWith("Z_HEIGHT:")) { const v = parseFloat(s.slice(9)); if (!isNaN(v)) zCouche = v; }
      return;
    }
    if (c === 102 && s.startsWith("filament_")) {
      const m = /^filament_(colour|type)\s*=\s*(.*)$/.exec(s);
      if (m) { const l = m[2].split(";").map(v => v.trim()).filter(Boolean); if (m[1] === "colour") couleurs = l; else matieres = l; }
    }
  }
  function ligne(t, a, f) {
    let c = t.charCodeAt(a);
    while (a < f && (c === 32 || c === 9)) c = t.charCodeAt(++a);
    if (a >= f) return;
    lignes++;
    if (c === 59) {
      let d = a + 1;
      while (d < f && t.charCodeAt(d) === 32) d++;
      const k = t.charCodeAt(d);
      // Seuls quelques repères comptent : on ne découpe la ligne que si sa première lettre peut convenir.
      if (k === 84 || k === 70 || k === 76 || k === 67 || k === 90 || k === 102) commentaire(t.substring(d, f).trim());
      return;
    }
    if (c === 71 || c === 103) {
      let i = a + 1, code = 0, vu = false;
      for (; i < f; i++) { const d = t.charCodeAt(i) - 48; if (d < 0 || d > 9) break; code = code * 10 + d; vu = true; }
      if (!vu) return;
      const s = t.charCodeAt(i);
      if (i < f && s !== 32 && s !== 9 && s !== 59 && s !== 13) { if (s === 46) return; if (code > 3) return; }
      if (code <= 3) mouvement(t, i, f, code);
      else if (code === 90) absXYZ = true;
      else if (code === 91) absXYZ = false;
      else if (code === 92) { params(t, i, f); if (A[0]) x = P[0]; if (A[1]) y = P[1]; if (A[2]) z = P[2]; if (A[3]) e = P[3]; }
      return;
    }
    if (c === 77) {
      if (t.charCodeAt(a + 1) === 56 && (f - a === 3 || t.charCodeAt(a + 3) < 48 || t.charCodeAt(a + 3) > 57)) {
        const d = t.charCodeAt(a + 2);
        if (d === 50) absE = true; else if (d === 51) absE = false;
      }
      return;
    }
    if (c === 84) {
      let i = a + 1, v = 0, vu = false;
      for (; i < f; i++) { const d = t.charCodeAt(i) - 48; if (d < 0 || d > 9) break; v = v * 10 + d; vu = true; }
      const s = t.charCodeAt(i);
      if (vu && v < 64 && (i >= f || s === 32 || s === 59 || s === 13 || s === 9)) tete = v;
    }
  }

  const dec = new TextDecoder(), PAS = 1 << 21, total = octets.length;
  let reste = "";
  for (let off = 0; off < total; off += PAS) {
    const t = reste + dec.decode(octets.subarray(off, Math.min(total, off + PAS)), { stream: true });
    let deb = 0, f;
    while ((f = t.indexOf("\n", deb)) !== -1) { ligne(t, deb, f); deb = f + 1; }
    reste = t.slice(deb);
    if (progres) progres(Math.min(1, (off + PAS) / total));
  }
  if (reste) ligne(reste, 0, reste.length);
  if (n > debutCouche || !fin.length) fermerCouche();
  return {
    n, pos: pos.slice(0, n * 6), typ: typ.slice(0, n), outil: outil.slice(0, n),
    finCouche: Uint32Array.from(fin), zCouche: Float32Array.from(zc), parType, parTete,
    bornes: !n ? [0, 0, 0, 0, 0, 0] : bp[0] <= bp[3] ? bp : b, couleurs, matieres, tronque, lignes,
  };
}

/** Lit un G-code (ArrayBuffer) sans bloquer la page : Web Worker, ou à défaut lecture directe. */
export function lireGcode(tampon, progres) {
  return new Promise((resolve, reject) => {
    let w = null, url = "";
    try {
      const src = `${analyserGcode.toString()}
        onmessage = ev => {
          try {
            let dernier = 0;
            const r = analyserGcode(new Uint8Array(ev.data), p => { const t = Date.now(); if (t - dernier > 80) { dernier = t; postMessage({ p }); } });
            postMessage({ r }, [r.pos.buffer, r.typ.buffer, r.outil.buffer, r.finCouche.buffer, r.zCouche.buffer]);
          } catch (err) { postMessage({ err: String((err && err.message) || err) }); }
        };`;
      url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      w = new Worker(url);
    } catch { w = null; }
    if (!w) {
      // Pas de Worker (rare) : lecture directe, la page se fige le temps de la lecture.
      setTimeout(() => { try { resolve(analyserGcode(new Uint8Array(tampon), null)); } catch (e) { reject(e); } }, 30);
      return;
    }
    const finir = () => { w.terminate(); URL.revokeObjectURL(url); };
    w.onmessage = ev => {
      const m = ev.data;
      if (m.p != null) { if (progres) progres(m.p); return; }
      finir();
      if (m.err) reject(new Error(m.err)); else resolve(m.r);
    };
    w.onerror = ev => { finir(); reject(new Error(ev.message || "Lecture du G-code impossible.")); };
    w.postMessage(tampon, [tampon]);
  });
}

// ---------- STL (binaire, ou texte en repli) ----------
export function lireStl(tampon) {
  const dv = new DataView(tampon), taille = tampon.byteLength;
  const nb = taille >= 84 ? dv.getUint32(80, true) : 0;
  if (taille >= 84 && 84 + nb * 50 === taille) {
    const p = new Float32Array(nb * 9);
    for (let i = 0, o = 96, k = 0; i < nb; i++, o += 50) for (let j = 0; j < 9; j++) p[k++] = dv.getFloat32(o + j * 4, true);
    return p;
  }
  const txt = new TextDecoder().decode(tampon), re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g, v = [];
  let m;
  while ((m = re.exec(txt))) v.push(+m[1], +m[2], +m[3]);
  if (!v.length || v.length % 9) throw new Error("STL illisible.");
  return new Float32Array(v);
}

// ---------- couleurs ----------
const hexOk = h => /^#?[0-9a-f]{6}/i.test(String(h || ""));
function rvb(hex) { const h = String(hex).replace("#", ""); return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)); }
/** Couleur de filament rendue lisible sur le fond sombre (un noir pur ou un fond identique ne se verrait pas). */
function lisible(hex) {
  let [r, g, bl] = rvb(hex);
  const lum = (.299 * r + .587 * g + .114 * bl) / 255;
  if (lum < .16) { const k = (.16 - lum) * 1.5; r += (255 - r) * k; g += (255 - g) * k; bl += (255 - bl) * k; }
  return [r, g, bl];
}
const lin = v => { v /= 255; return v <= .04045 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); };
const octetLin = v => Math.round(lin(Math.max(0, Math.min(255, v))) * 255);

function etiquette(texte, couleur, hauteur) {
  const c = document.createElement("canvas"), px = 64, g = c.getContext("2d");
  g.font = `600 ${px}px system-ui, "Segoe UI", sans-serif`;
  c.width = Math.ceil(g.measureText(texte).width) + 24; c.height = px + 24;
  g.font = `600 ${px}px system-ui, "Segoe UI", sans-serif`; g.textBaseline = "middle"; g.textAlign = "center";
  g.fillStyle = couleur; g.fillText(texte, c.width / 2, c.height / 2 + 2);
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.minFilter = THREE.LinearFilter; tex.generateMipmaps = false;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  s.scale.set(hauteur * c.width / c.height, hauteur, 1); s.renderOrder = 5;
  return s;
}
function liberer(o) {
  o.traverse(x => {
    if (x.geometry) x.geometry.dispose();
    for (const m of [].concat(x.material || [])) { if (m.map) m.map.dispose(); m.dispose(); }
  });
}

/** Crée l'aperçu dans `hote` (un élément dimensionné par la page). */
export function creerApercu(hote, { anime = true } = {}) {
  const FOND = "#4B4A46";
  const rendu = new THREE.WebGLRenderer({ antialias: true, powerPreference: "low-power" });
  rendu.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  rendu.setClearColor(FOND);
  const toile = rendu.domElement;
  toile.className = "tr-toile"; toile.setAttribute("aria-label", "Aperçu 3D : glisser pour tourner, molette ou pincement pour zoomer");
  toile.tabIndex = 0;
  hote.append(toile);

  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(32, 1, 1, 5000);
  cam.up.set(0, 0, 1);
  scene.add(new THREE.HemisphereLight(0xffffff, 0xA5A39B, 2.1));
  const soleil = new THREE.DirectionalLight(0xffffff, 1.6);
  scene.add(soleil);

  let plateau = { x0: 0, y0: 0, x1: 250, y1: 250, hauteur: 250 };
  let gPlateau = null, objet = null, gcode = null;
  let boite = null;                                  // ce que les vues cadrent : [minx, miny, minz, maxx, maxy, maxz]
  const V = { cx: 125, cy: 125, cz: 0, d: 600, az: -Math.PI / 3, el: .55 };
  let demande = 0, detruit = false, anim = 0;

  function dessiner() {
    demande = 0;
    if (detruit) return;
    const ce = Math.cos(V.el);
    cam.position.set(V.cx + V.d * ce * Math.cos(V.az), V.cy + V.d * ce * Math.sin(V.az), V.cz + V.d * Math.sin(V.el));
    cam.lookAt(V.cx, V.cy, V.cz);
    cam.near = Math.max(.5, V.d / 200); cam.far = V.d * 4 + 3000; cam.updateProjectionMatrix();
    soleil.position.copy(cam.position).add(new THREE.Vector3(0, 0, V.d * .6));
    rendu.render(scene, cam);
  }
  const redessiner = () => { if (!demande && !detruit) demande = requestAnimationFrame(dessiner); };

  function taille() {
    const w = hote.clientWidth, h = hote.clientHeight;
    if (!w || !h) return;
    rendu.setSize(w, h, false); cam.aspect = w / h; redessiner();
  }
  const obs = new ResizeObserver(taille); obs.observe(hote);

  // ----- plateau à l'échelle : surface, grille de 10 mm, axes X/Y, avant -----
  function definirPlateau(p) {
    if (p && p.x1 > p.x0 && p.y1 > p.y0) plateau = { ...p };
    if (gPlateau) { scene.remove(gPlateau); liberer(gPlateau); }
    const { x0, y0, x1, y1 } = plateau, w = x1 - x0, d = y1 - y0, h = plateau.hauteur || 0;
    const g = gPlateau = new THREE.Group();
    const sol = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshBasicMaterial({ color: "#34332F", side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2 }));
    sol.position.set(x0 + w / 2, y0 + d / 2, 0); g.add(sol);
    const fin = [], gros = [];
    for (let x = Math.ceil(x0 / 10) * 10; x <= x1 + 1e-6; x += 10) (Math.round(x) % 50 ? fin : gros).push(x, y0, .02, x, y1, .02);
    for (let y = Math.ceil(y0 / 10) * 10; y <= y1 + 1e-6; y += 10) (Math.round(y) % 50 ? fin : gros).push(x0, y, .02, x1, y, .02);
    const lignes = (pts, couleur, op = 1) => {
      const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
      return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: couleur, transparent: op < 1, opacity: op }));
    };
    g.add(lignes(fin, "#46453F"), lignes(gros, "#5E5C55"));
    g.add(lignes([x0, y0, .03, x1, y0, .03, x1, y0, .03, x1, y1, .03, x1, y1, .03, x0, y1, .03, x0, y1, .03, x0, y0, .03], "#8D8B82"));
    // Bord avant (côté Y mini, vers la porte) souligné.
    g.add(lignes([x0, y0, .05, x1, y0, .05], "#E9E7DF"));
    if (h > 0) g.add(lignes([x0, y0, 0, x0, y0, h, x1, y0, 0, x1, y0, h, x1, y1, 0, x1, y1, h, x0, y1, 0, x0, y1, h,
      x0, y0, h, x1, y0, h, x1, y0, h, x1, y1, h, x1, y1, h, x0, y1, h, x0, y1, h, x0, y0, h], "#A3A199", .22));
    // Axes depuis l'origine de la machine (ou le coin avant gauche si l'origine est hors plateau).
    const ox = x0 <= 0 && x1 >= 0 ? 0 : x0, oy = y0 <= 0 && y1 >= 0 ? 0 : y0, L = Math.max(24, Math.min(w, d) * .14);
    const axe = (dx, dy, couleur, nom) => {
      g.add(lignes([ox, oy, .3, ox + dx * L, oy + dy * L, .3], couleur));
      const cone = new THREE.Mesh(new THREE.ConeGeometry(L * .07, L * .22, 12), new THREE.MeshBasicMaterial({ color: couleur }));
      cone.position.set(ox + dx * L, oy + dy * L, .3); cone.rotation.z = dx ? -Math.PI / 2 : 0; g.add(cone);
      const e = etiquette(nom, couleur, L * .34); e.position.set(ox + dx * L * 1.28, oy + dy * L * 1.28, L * .1); g.add(e);
    };
    axe(1, 0, "#F0655A", "X"); axe(0, 1, "#5FCB7B", "Y");
    const av = etiquette("AVANT", "#E9E7DF", Math.max(9, w * .045)); av.position.set(x0 + w / 2, y0 - Math.max(9, w * .045), 0); g.add(av);
    scene.add(g);
    if (!boite) { boite = null; cadrer("iso", false); }
    redessiner();
  }

  // ----- caméra -----
  function cible() {
    const { x0, y0, x1, y1 } = plateau;
    const bx = boite || [x0, y0, 0, x1, y1, Math.min(60, plateau.hauteur || 60)];
    const cx = (bx[0] + bx[3]) / 2, cy = (bx[1] + bx[4]) / 2, cz = (bx[2] + bx[5]) / 2;
    const r = Math.max(30, Math.hypot(bx[3] - bx[0], bx[4] - bx[1], bx[5] - bx[2]) / 2);
    return { cx, cy, cz, r };
  }
  function cadrer(vue, doux = anime) {
    const c = cible();
    const fov = cam.fov * Math.PI / 180, fh = 2 * Math.atan(Math.tan(fov / 2) * Math.min(1, cam.aspect || 1));
    const but = { cx: c.cx, cy: c.cy, cz: c.cz, d: c.r / Math.sin(Math.min(fov, fh) / 2) * 1.12 };
    if (vue === "dessus") { but.az = -Math.PI / 2; but.el = Math.PI / 2 - .0005; }
    else if (vue === "face") { but.az = -Math.PI / 2; but.el = .03; }
    else { but.az = -Math.PI / 2 + .62; but.el = .56; }
    cancelAnimationFrame(anim);
    if (!doux) { Object.assign(V, but); redessiner(); return; }
    const dep = { ...V }, t0 = performance.now();
    let da = but.az - dep.az; da = Math.atan2(Math.sin(da), Math.cos(da));
    const pas = t => {
      const k = Math.min(1, (t - t0) / 260), q = 1 - Math.pow(1 - k, 3);
      for (const i of ["cx", "cy", "cz", "d", "el"]) V[i] = dep[i] + (but[i] - dep[i]) * q;
      V.az = dep.az + da * q;
      dessiner();
      if (k < 1 && !detruit) anim = requestAnimationFrame(pas);
    };
    anim = requestAnimationFrame(pas);
  }

  // ----- orbite : souris (glisser = tourner, clic droit ou Maj = déplacer, molette = zoom) et tactile (1 doigt, pincement) -----
  const doigts = new Map();
  let pince = 0, milieu = null;
  const dMax = () => Math.max(plateau.x1 - plateau.x0, plateau.y1 - plateau.y0, plateau.hauteur || 0) * 6 + 400;
  function deplacer(dx, dy) {
    const k = V.d * 2 * Math.tan(cam.fov * Math.PI / 360) / Math.max(1, toile.clientHeight);
    const dr = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0), ht = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
    V.cx += (-dx * dr.x + dy * ht.x) * k; V.cy += (-dx * dr.y + dy * ht.y) * k; V.cz += (-dx * dr.z + dy * ht.z) * k;
  }
  const surBas = e => {
    cancelAnimationFrame(anim);
    try { toile.setPointerCapture(e.pointerId); } catch { /* rien */ }
    doigts.set(e.pointerId, { x: e.clientX, y: e.clientY, pan: e.button === 2 || e.button === 1 || e.shiftKey });
    pince = 0;
  };
  const surBouge = e => {
    const p = doigts.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY;
    if (doigts.size === 1) {
      if (p.pan) deplacer(dx, dy);
      else { V.az -= dx * .0085; V.el = Math.max(-.25, Math.min(Math.PI / 2 - .0005, V.el + dy * .0085)); }
    } else if (doigts.size === 2) {
      const [a, b2] = [...doigts.values()], ec = Math.hypot(a.x - b2.x, a.y - b2.y), mi = { x: (a.x + b2.x) / 2, y: (a.y + b2.y) / 2 };
      if (pince) { V.d = Math.max(8, Math.min(dMax(), V.d * pince / Math.max(1, ec))); deplacer(mi.x - milieu.x, mi.y - milieu.y); }
      pince = ec; milieu = mi;
    }
    redessiner();
  };
  const surHaut = e => { doigts.delete(e.pointerId); pince = 0; };
  const surMolette = e => { e.preventDefault(); cancelAnimationFrame(anim); V.d = Math.max(8, Math.min(dMax(), V.d * Math.exp(e.deltaY * (e.deltaMode ? .05 : .0012)))); redessiner(); };
  const surClavier = e => {
    const k = { ArrowLeft: [-.12, 0], ArrowRight: [.12, 0], ArrowUp: [0, .1], ArrowDown: [0, -.1] }[e.key];
    if (k) { e.preventDefault(); V.az += k[0]; V.el = Math.max(-.25, Math.min(Math.PI / 2 - .0005, V.el + k[1])); redessiner(); }
    else if (e.key === "+" || e.key === "-") { V.d = Math.max(8, Math.min(dMax(), V.d * (e.key === "+" ? .85 : 1.18))); redessiner(); }
  };
  toile.addEventListener("pointerdown", surBas);
  toile.addEventListener("pointermove", surBouge);
  toile.addEventListener("pointerup", surHaut);
  toile.addEventListener("pointercancel", surHaut);
  toile.addEventListener("wheel", surMolette, { passive: false });
  toile.addEventListener("contextmenu", e => e.preventDefault());
  toile.addEventListener("dblclick", () => cadrer("iso"));
  toile.addEventListener("keydown", surClavier);
  toile.addEventListener("webglcontextlost", e => e.preventDefault());
  toile.addEventListener("webglcontextrestored", redessiner);

  function retirerObjet() {
    if (objet) { scene.remove(objet); liberer(objet); objet = null; }
    gcode = null;
  }

  // ----- modèle brut : posé au centre du plateau, tel qu'il est dans le fichier -----
  function chargerStl(tampon, couleur) {
    retirerObjet();
    const p = lireStl(tampon);
    const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.BufferAttribute(p, 3));
    geo.computeBoundingBox();
    const bb = geo.boundingBox, { x0, y0, x1, y1 } = plateau;
    geo.translate((x0 + x1) / 2 - (bb.min.x + bb.max.x) / 2, (y0 + y1) / 2 - (bb.min.y + bb.max.y) / 2, -bb.min.z);
    geo.computeVertexNormals(); geo.computeBoundingBox();
    objet = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: "#C9C7BE", side: THREE.DoubleSide }));
    objet.userData.stl = true;
    if (couleur) couleurModele(couleur);
    scene.add(objet);
    const q = geo.boundingBox;
    boite = [q.min.x, q.min.y, 0, q.max.x, q.max.y, q.max.z];
    cadrer("iso", false);
    return { x: q.max.x - q.min.x, y: q.max.y - q.min.y, z: q.max.z - q.min.z, triangles: p.length / 9 };
  }
  function couleurModele(hex) {
    if (!objet || !objet.userData.stl || !hexOk(hex)) return;
    const [r, g, bl] = lisible(hex).map(v => v + (255 - v) * .12);   // un peu éclairci : les faces à l'ombre restent lisibles
    objet.material.color.setRGB(r / 255, g / 255, bl / 255, THREE.SRGBColorSpace); redessiner();
  }
  /** Le plateau a changé (autre imprimante) : le modèle brut reste centré dessus. */
  function recentrerStl() {
    if (!objet || !objet.userData.stl) return;
    const bb = objet.geometry.boundingBox, { x0, y0, x1, y1 } = plateau;
    objet.geometry.translate((x0 + x1) / 2 - (bb.min.x + bb.max.x) / 2, (y0 + y1) / 2 - (bb.min.y + bb.max.y) / 2, 0);
    objet.geometry.computeBoundingBox();
    const q = objet.geometry.boundingBox;
    boite = [q.min.x, q.min.y, 0, q.max.x, q.max.y, q.max.z];
    cadrer("iso", false);
  }

  // ----- plateau tranché : un seul tampon de lignes, coloré par tête ou par type de trajet -----
  function chargerGcode(r, tetes = {}) {
    retirerObjet();
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(r.pos, 3));
    const coul = new THREE.BufferAttribute(new Uint8Array(r.n * 6), 3, true);
    geo.setAttribute("color", coul);
    const dessous = new THREE.LineBasicMaterial({ vertexColors: true }), dessusM = new THREE.LineBasicMaterial({ vertexColors: true });
    objet = new THREE.LineSegments(geo, [dessous, dessusM]);
    objet.frustumCulled = false;
    scene.add(objet);
    // Couleur de chaque tête : celle du tranchage (tête 1…n), sinon celle écrite dans le G-code, sinon une palette.
    const cTete = i => { const t = tetes[i + 1]; return hexOk(t && t.couleur) ? t.couleur : hexOk(r.couleurs[i]) ? r.couleurs[i].slice(0, 7) : TETES_DEFAUT[i % TETES_DEFAUT.length]; };
    gcode = { r, geo, coul, dessous, tetes, cTete, mode: "tete", couche: r.finCouche.length };
    boite = r.n ? [r.bornes[0], r.bornes[1], 0, r.bornes[3], r.bornes[4], r.bornes[5]] : null;
    peindre("tete"); couche(gcode.couche);
    cadrer("iso", false);
    return { couches: r.finCouche.length, segments: r.n };
  }
  function peindre(mode) {
    if (!gcode) return;
    gcode.mode = mode;
    const { r, coul } = gcode, a = coul.array, table = new Uint8Array(64 * 16 * 3);
    for (let t = 0; t < 64; t++) {
      if (mode === "tete" && !r.parTete[t]) continue;
      const base = mode === "tete" ? lisible(gcode.cTete(t)) : null;
      for (let k = 0; k < 16; k++) {
        const ty = TYPES[k] || TYPES[0], c = base || rvb(ty.couleur), f = base ? ty.ombre : 1, o = (t * 16 + k) * 3;
        table[o] = octetLin(c[0] * f); table[o + 1] = octetLin(c[1] * f); table[o + 2] = octetLin(c[2] * f);
      }
      if (mode !== "tete" && t === 0) { for (let u = 1; u < 64; u++) table.copyWithin(u * 48, 0, 48); break; }
    }
    for (let i = 0, o = 0; i < r.n; i++, o += 6) {
      const q = (r.outil[i] * 16 + r.typ[i]) * 3;
      a[o] = a[o + 3] = table[q]; a[o + 1] = a[o + 4] = table[q + 1]; a[o + 2] = a[o + 5] = table[q + 2];
    }
    coul.needsUpdate = true; redessiner();
  }
  /** Montre jusqu'à la couche n (1…N) ; elle est mise en évidence tant que ce n'est pas la dernière. */
  function couche(n) {
    if (!gcode) return null;
    const f = gcode.r.finCouche, N = f.length;
    n = Math.max(1, Math.min(N, Math.round(n))); gcode.couche = n;
    const deb = n > 1 ? f[n - 2] : 0, finN = f[n - 1], g = gcode.geo;
    g.clearGroups();
    if (n === N) { gcode.dessous.color.setScalar(1); g.addGroup(0, finN * 2, 0); }
    else { gcode.dessous.color.setScalar(.34); g.addGroup(0, deb * 2, 0); g.addGroup(deb * 2, (finN - deb) * 2, 1); }
    redessiner();
    return { n, total: N, z: gcode.r.zCouche[n - 1] };
  }
  function legende() {
    if (!gcode) return [];
    const { r } = gcode;
    if (gcode.mode === "tete") {
      const l = [];
      for (let t = 0; t < 64; t++) if (r.parTete[t]) l.push({ tete: t + 1, couleur: gcode.cTete(t), info: gcode.tetes[t + 1] || { type: r.matieres[t] || "" } });
      return l;
    }
    return TYPES.map((t, k) => ({ ...t, n: r.parType[k] })).filter((t, k) => t.n > (k ? 0 : Math.max(20, r.n / 500)));   // « Autre » seulement s'il pèse
  }

  function detruire() {
    if (detruit) return;
    detruit = true;
    cancelAnimationFrame(demande); cancelAnimationFrame(anim); obs.disconnect();
    retirerObjet();
    if (gPlateau) liberer(gPlateau);
    rendu.dispose();
    try { rendu.forceContextLoss(); } catch { /* rien */ }
    toile.remove();
  }

  definirPlateau(plateau);
  taille();
  return { definirPlateau, chargerStl, recentrerStl, couleurModele, chargerGcode, peindre, couche, legende, vue: cadrer, redessiner, detruire, toile };
}
