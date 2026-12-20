// Vigie 2.0 — fichiers échangés avec l'assistant (dans les deux sens).
//
// Côté Colin : images (PNG, JPG), modèles (STL, 3MF, STEP) et G-code, envoyés au pont puis passés à Claude :
//   les images telles quelles, les autres fichiers résumés en texte (dimensions, réglages du tranchage…),
//   avec la miniature d'un .3mf quand il en a une. Claude n'a toujours aucun outil : il ne lit rien d'autre.
// Côté Vigie : l'assistant peut joindre à sa réponse une photo de caméra ou un fichier de la bibliothèque en
//   écrivant une balise ([[photo:2]], [[fichier:113]], [[joint:<id>]]) que le pont résout lui-même.
//
// Rangement : echanges/<AAAA-MM-JJ>/<hasard>-<nom>, effacé au bout de 30 jours.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";

const KEEP_DAYS = 30;
const MAX_UPLOAD = 200 * 1024 * 1024;
const MAX_IMAGE_FOR_CLAUDE = 3.5 * 1024 * 1024;
const KINDS = { png: "image", jpg: "image", jpeg: "image", stl: "modele", "3mf": "modele", step: "modele", stp: "modele", gcode: "gcode", gco: "gcode" };
const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };
export const MARKER = /\[\[(photo|fichier|joint):([A-Za-z0-9._\/-]{1,120})\]\]/g;

const extOf = name => { const m = /\.([a-z0-9]+)$/i.exec(name || ""); return m ? m[1].toLowerCase() : ""; };
const safeName = name => String(name || "fichier").normalize("NFC").replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_").replace(/\s+/g, " ").trim().slice(-120) || "fichier";
const human = n => n < 1024 ? `${n} o` : n < 1048576 ? `${(n / 1024).toFixed(0)} ko` : `${(n / 1048576).toFixed(1)} Mo`;

export function echanges({ dir, vigieUrl }) {
  const ROOT = path.join(dir, "echanges");
  fs.mkdirSync(ROOT, { recursive: true });

  /** Chemin sûr à partir d'un identifiant « jour/fichier » ; null s'il sort du dossier. */
  function resolve(id) {
    if (!/^\d{4}-\d{2}-\d{2}\/[^\/\\]+$/.test(id || "")) return null;
    const p = path.join(ROOT, id);
    return path.dirname(path.dirname(p)) === ROOT && fs.existsSync(p) ? p : null;
  }
  function info(id) {
    const p = resolve(id); if (!p) return null;
    const nom = path.basename(p).replace(/^[a-f0-9]{8}-/, ""), ext = extOf(nom);
    return { id, nom, taille: fs.statSync(p).size, type: KINDS[ext] || "autre", url: `/echanges/${id.split("/").map(encodeURIComponent).join("/")}`, src: "pont" };
  }
  function store(buf, nom) {
    const day = new Date().toISOString().slice(0, 10);
    fs.mkdirSync(path.join(ROOT, day), { recursive: true });
    const file = `${crypto.randomBytes(4).toString("hex")}-${safeName(nom)}`;
    fs.writeFileSync(path.join(ROOT, day, file), buf);
    return info(`${day}/${file}`);
  }
  function cleanup() {
    const limit = Date.now() - KEEP_DAYS * 86400000;
    for (const d of fs.readdirSync(ROOT)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
      if (new Date(d + "T23:59:59Z").getTime() < limit) fs.rmSync(path.join(ROOT, d), { recursive: true, force: true });
    }
  }
  try { cleanup(); } catch { /* sans gravité */ }
  setInterval(() => { try { cleanup(); } catch { /* sans gravité */ } }, 6 * 3600 * 1000).unref();

  // ---------- réception d'un fichier (corps brut, nom dans ?nom=) ----------
  function receive(req, res, url) {
    const nom = safeName(url.searchParams.get("nom"));
    const ext = extOf(nom);
    const json = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (!KINDS[ext]) return json(400, { detail: "Formats acceptés : PNG, JPG, STL, 3MF, STEP et G-code." });
    const day = new Date().toISOString().slice(0, 10);
    fs.mkdirSync(path.join(ROOT, day), { recursive: true });
    const file = `${crypto.randomBytes(4).toString("hex")}-${nom}`, dest = path.join(ROOT, day, file);
    const out = fs.createWriteStream(dest);
    let size = 0, failed = false;
    const fail = (code, msg) => { if (failed) return; failed = true; out.destroy(); fs.rm(dest, { force: true }, () => {}); json(code, { detail: msg }); req.resume(); };
    req.on("data", c => { size += c.length; if (size > MAX_UPLOAD) fail(413, "Fichier trop lourd (200 Mo au plus)."); });
    req.on("error", () => fail(400, "Envoi interrompu."));
    out.on("error", () => fail(500, "Impossible d'enregistrer le fichier sur le serveur."));
    out.on("finish", () => { if (!failed) json(200, { piece: info(`${day}/${file}`) }); });
    req.pipe(out);
  }
  function serve(req, res, url) {
    const id = decodeURIComponent(url.pathname.slice("/echanges/".length));
    const p = resolve(id);
    if (!p) { res.writeHead(404); return res.end(); }
    const nom = path.basename(p).replace(/^[a-f0-9]{8}-/, ""), ext = extOf(nom);
    const head = { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" };
    if (!MIME[ext]) head["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(nom)}`;
    res.writeHead(200, head);
    fs.createReadStream(p).pipe(res);
  }

  // ---------- ce que Claude reçoit pour chaque pièce jointe ----------
  /** Blocs de contenu (stream-json) décrivant une pièce jointe de Colin. */
  function forClaude(id) {
    const i = info(id); if (!i) return [];
    const p = resolve(id), ext = extOf(i.nom);
    const head = `Pièce jointe « ${i.nom} » (${human(i.taille)})`;
    try {
      if (i.type === "image") {
        if (i.taille > MAX_IMAGE_FOR_CLAUDE) return [{ type: "text", text: `${head} : image trop lourde pour être regardée (3,5 Mo au plus).` }];
        return [{ type: "text", text: `${head} :` }, { type: "image", source: { type: "base64", media_type: MIME[ext], data: fs.readFileSync(p).toString("base64") } }];
      }
      if (ext === "stl") return [{ type: "text", text: `${head}, maillage STL : ${stlSummary(p)}` }];
      if (ext === "step" || ext === "stp") return [{ type: "text", text: `${head}, fichier STEP : ${stepSummary(p)}` }];
      if (i.type === "gcode") return [{ type: "text", text: `${head}, G-code. Réglages lus dans le fichier :\n${gcodeSummary(p)}` }];
      if (ext === "3mf") {
        const z = threeMf(p);
        const blocks = [{ type: "text", text: `${head}, projet 3MF : ${z.text}` }];
        if (z.thumb) blocks.push({ type: "image", source: { type: "base64", media_type: "image/png", data: z.thumb.toString("base64") } });
        return blocks;
      }
    } catch (e) { return [{ type: "text", text: `${head} : illisible (${e.message}).` }]; }
    return [{ type: "text", text: `${head}.` }];
  }

  // ---------- balises de la réponse : [[photo:ID]], [[fichier:ID]], [[joint:ID]] ----------
  async function resolveMarkers(text, cookie, known) {
    const out = [], seen = new Set();
    for (const m of String(text).matchAll(MARKER)) {
      const key = `${m[1]}:${m[2]}`; if (seen.has(key) || out.length >= 6) continue; seen.add(key);
      const before = out.length;
      try {
        if (m[1] === "photo" && /^\d+$/.test(m[2])) {
          const pr = await (await fetch(`${vigieUrl}/api/printers`, { headers: { cookie } })).json();
          const p = pr.printers.find(x => String(x.id) === m[2]);
          if (!p) continue;
          const r = await fetch(`${vigieUrl}/api/printers/${p.id}/snapshot?max_age=0`, { headers: { cookie } });
          const buf = Buffer.from(await r.arrayBuffer());
          if (!r.ok || buf.length < 1000 || buf[0] !== 0xff) { out.push({ type: "note", nom: `Pas de photo : la caméra de ${p.name} ne répond pas.` }); continue; }
          const t = new Date().toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" }).replace(":", "h");
          out.push(store(buf, `Camera ${p.name} ${t}.jpg`));
        } else if (m[1] === "fichier" && /^\d+$/.test(m[2])) {
          const r = await fetch(`${vigieUrl}/api/files/${m[2]}`, { headers: { cookie, accept: "application/json" } });
          if (!r.ok) continue;
          const f = (await r.json()).file;
          const plates = (f.meta && f.meta.plates) || [];
          out.push({ id: `vigie-${f.id}`, nom: f.filename || f.name, taille: f.size || 0, type: extOf(f.filename) === "3mf" ? "modele" : "gcode", src: "vigie",
            url: `/api/files/${f.id}/download`, apercu: plates.length ? `/api/files/${f.id}/thumb/${plates[0].index}` : "" });
        } else if (m[1] === "joint" && known.has(m[2])) {
          const i = info(m[2]); if (i) out.push(i);
        }
      } catch { /* balise ignorée */ }
      if (out.length > before && out[before]) out[before] = { ...out[before], cle: key };
    }
    return out;
  }

  return { receive, serve, info, store, path: resolve, forClaude, resolveMarkers, cleanup };
}

// ---------- résumés ----------
function bbox(min, max) {
  const d = [0, 1, 2].map(k => max[k] - min[k]);
  return d.every(Number.isFinite) ? `${d.map(v => v.toFixed(1)).join(" × ")} mm (X × Y × Z)` : "dimensions inconnues";
}
function stlSummary(p) {
  const buf = fs.readFileSync(p);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const add = (x, y, z) => { const v = [x, y, z]; for (let k = 0; k < 3; k++) { if (v[k] < min[k]) min[k] = v[k]; if (v[k] > max[k]) max[k] = v[k]; } };
  const n = buf.length >= 84 ? buf.readUInt32LE(80) : 0;
  if (buf.length >= 84 && 84 + n * 50 === buf.length) {
    for (let i = 0; i < n; i++) { const o = 84 + i * 50 + 12; for (let v = 0; v < 3; v++) add(buf.readFloatLE(o + v * 12), buf.readFloatLE(o + v * 12 + 4), buf.readFloatLE(o + v * 12 + 8)); }
    return `${n.toLocaleString("fr-FR")} triangles, encombrement ${bbox(min, max)}.`;
  }
  const txt = buf.toString("latin1"); let tri = 0;
  for (const m of txt.matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) { add(+m[1], +m[2], +m[3]); tri++; }
  return `${Math.round(tri / 3).toLocaleString("fr-FR")} triangles (STL texte), encombrement ${bbox(min, max)}.`;
}
function stepSummary(p) {
  const fd = fs.openSync(p, "r"), buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 400000));
  fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
  const t = buf.toString("latin1");
  const pick = re => (re.exec(t) || [])[1] || "";
  const parts = [];
  const name = pick(/FILE_NAME\s*\(\s*'([^']*)'/); if (name) parts.push(`nom interne « ${name} »`);
  const schema = pick(/FILE_SCHEMA\s*\(\s*\(\s*'([^']*)'/); if (schema) parts.push(`schéma ${schema}`);
  const prods = [...t.matchAll(/PRODUCT\s*\(\s*'([^']*)'/g)].map(m => m[1]).filter(Boolean).slice(0, 8);
  if (prods.length) parts.push(`pièces : ${[...new Set(prods)].join(", ")}`);
  const solids = (t.match(/MANIFOLD_SOLID_BREP/g) || []).length; if (solids) parts.push(`${solids} solide(s)`);
  parts.push("la géométrie exacte n'est pas lue ici");
  return parts.join(", ") + ".";
}
function gcodeSummary(p) {
  const size = fs.statSync(p).size, fd = fs.openSync(p, "r");
  const read = (pos, len) => { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, pos); return b.toString("utf8"); };
  const head = read(0, Math.min(size, 60000)), tail = size > 60000 ? read(Math.max(60000, size - 120000), Math.min(120000, size - 60000)) : "";
  fs.closeSync(fd);
  const KEYS = /(estimated|time|weight|filament|layer_height|printer_model|printer_settings|print_settings|nozzle|bed_type|infill|wall_loops|perimeters|support|brim|temperature|total layer|max_z|plate|material|used)/i;
  const lines = [...head.split("\n"), ...tail.split("\n")].filter(l => l.startsWith(";") && !l.startsWith(";;") && KEYS.test(l) && !/thumbnail|base64/i.test(l))
    .map(l => l.replace(/^;\s*/, "").trim()).filter(l => l.length < 220);
  const out = [...new Set(lines)].slice(0, 80).join("\n");
  return out || "(aucun réglage lisible en commentaire)";
}
/** Lecture minimale d'un .3mf (zip) : réglages Bambu/Orca, nombre d'objets, encombrement et miniature du plateau 1. */
function threeMf(p) {
  const buf = fs.readFileSync(p);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("archive 3MF illisible");
  const count = buf.readUInt16LE(eocd + 10); let off = buf.readUInt32LE(eocd + 16);
  const entries = {};
  for (let k = 0; k < count && off + 46 <= buf.length; k++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10), csize = buf.readUInt32LE(off + 20), usize = buf.readUInt32LE(off + 24);
    const nlen = buf.readUInt16LE(off + 28), xlen = buf.readUInt16LE(off + 30), clen = buf.readUInt16LE(off + 32), lho = buf.readUInt32LE(off + 42);
    entries[buf.toString("utf8", off + 46, off + 46 + nlen)] = { method, csize, usize, lho };
    off += 46 + nlen + xlen + clen;
  }
  const get = name => {
    const e = entries[name]; if (!e || e.usize > 120 * 1024 * 1024) return null;
    const start = e.lho + 30 + buf.readUInt16LE(e.lho + 26) + buf.readUInt16LE(e.lho + 28);
    const raw = buf.subarray(start, start + e.csize);
    return e.method === 0 ? raw : e.method === 8 ? zlib.inflateRawSync(raw) : null;
  };
  const names = Object.keys(entries), parts = [];
  const slice = get("Metadata/slice_info.config");
  if (slice) {
    const s = slice.toString("utf8");
    const plates = [...s.matchAll(/<plate>([\s\S]*?)<\/plate>/g)].map(m => m[1]);
    for (const [i, pl] of plates.entries()) {
      const meta = k => (new RegExp(`key="${k}" value="([^"]*)"`).exec(pl) || [])[1];
      const fil = [...pl.matchAll(/<filament [^>]*type="([^"]*)"[^>]*color="([^"]*)"[^>]*used_g="([^"]*)"/g)].map(m => `${m[1]} ${m[2]} ${m[3]} g`);
      const t = +meta("prediction") || 0;
      parts.push(`plateau ${meta("index") || i + 1} tranché : ${t ? `${Math.floor(t / 3600)} h ${String(Math.round((t % 3600) / 60)).padStart(2, "0")}` : "durée ?"}, ${meta("weight") || "?"} g${fil.length ? ` (${fil.join(", ")})` : ""}${meta("printer_model_id") ? `, imprimante ${meta("printer_model_id")}` : ""}`);
    }
  } else parts.push("pas encore tranché (pas de G-code dedans)");
  const proj = get("Metadata/project_settings.config");
  if (proj) {
    try {
      const j = JSON.parse(proj.toString("utf8"));
      const v = k => Array.isArray(j[k]) ? j[k].join("/") : j[k];
      const bits = [["imprimante", "printer_model"], ["buse", "nozzle_diameter"], ["couche", "layer_height"], ["remplissage", "sparse_infill_density"], ["parois", "wall_loops"], ["supports", "enable_support"], ["filaments", "filament_type"]]
        .filter(([, k]) => v(k) !== undefined && v(k) !== "").map(([l, k]) => `${l} ${v(k)}`);
      if (bits.length) parts.push(`réglages : ${bits.join(", ")}`);
    } catch { /* réglages illisibles */ }
  }
  const model = names.find(n => /^3D\/.*\.model$/i.test(n) && entries[n].usize < 80 * 1024 * 1024);
  if (model) {
    const xml = get(model)?.toString("utf8") || "";
    const objs = (xml.match(/<object\b/g) || []).length;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (const m of xml.matchAll(/<vertex x="([^"]+)" y="([^"]+)" z="([^"]+)"/g)) { const v = [+m[1], +m[2], +m[3]]; for (let k = 0; k < 3; k++) { if (v[k] < min[k]) min[k] = v[k]; if (v[k] > max[k]) max[k] = v[k]; } }
    if (objs) parts.push(`${objs} objet(s)${Number.isFinite(min[0]) ? `, encombrement des maillages ${bbox(min, max)}` : ""}`);
  }
  const thumbName = ["Metadata/plate_1.png", "Metadata/thumbnail.png", "Thumbnails/thumbnail.png"].find(n => entries[n]);
  const thumb = thumbName ? get(thumbName) : null;
  return { text: parts.join(" ; ") + "." + (thumb ? " Miniature du plateau ci-dessous." : ""), thumb: thumb && thumb.length < MAX_IMAGE_FOR_CLAUDE ? thumb : null };
}
