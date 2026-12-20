// Remontée du plateau de la Snapmaker U1 en fin d'impression, pour que la caméra voie le plateau (vérification Vigie).
//   node vigie-u1.mjs etat        → dit si c'est installé (à lancer après une mise à jour du firmware)
//   node vigie-u1.mjs installer   → installe ou remet (sans effet si déjà en place), puis redémarre Klipper si la U1 n'imprime pas
//   node vigie-u1.mjs retirer     → enlève tout et redémarre Klipper si la U1 n'imprime pas
// Il faut le mode avancé (Advanced Mode) de la U1 : sinon la configuration est en lecture seule.
// Avant toute écriture, une copie des fichiers est faite dans sauvegardes/<date>/ à côté de ce script.
import fs from "node:fs";
import path from "node:path";

const U1 = process.env.U1;   // ex. U1=http://<IP de la U1>:7125 node vigie-u1.mjs etat
if (!U1) { console.error("Indique l'adresse de la U1 : U1=http://<IP>:7125 node vigie-u1.mjs …"); process.exit(2); }
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1"));
const MARK = "# Vigie : remontée du plateau pour la caméra";
const CALL = `    VIGIE_CAMERA_PLATEAU HAUTEUR={current_pos.z}   ${MARK}`;
const INCLUDE = `[include vigie.cfg]   ${MARK}`;
const VIGIE_CFG = `${MARK}
# Installé par vigie-u1.mjs. Appelé par PRINT_END (fluidd.cfg) après le rangement des têtes, avant M84.
# HAUTEUR = Z de la dernière couche. Cible = max(40, HAUTEUR + 10) ; au-delà de 100 mm la caméra ne voit plus
# le plateau : on ne bouge pas. 40 mm a été choisi d'après des photos à 40/70/100/130 mm (20/12/2026).
[gcode_macro VIGIE_CAMERA_PLATEAU]
variable_z_camera: 40
variable_marge: 10
variable_z_max: 100
gcode:
    {% set h = params.HAUTEUR | default(-1) | float %}
    {% set cible = [z_camera, h + marge] | max %}
    {% if h <= 0 %}
        RESPOND TYPE=echo MSG="Vigie : hauteur de pièce inconnue, plateau laissé en bas"
    {% elif cible > z_max %}
        RESPOND TYPE=echo MSG="Vigie : pièce de {h|round(1)} mm, trop haute pour la caméra, plateau laissé en bas"
    {% elif "z" not in printer.toolhead.homed_axes %}
        RESPOND TYPE=echo MSG="Vigie : axe Z non référencé, plateau laissé en bas"
    {% else %}
        G90
        G0 Z{cible} F1500
        M400
        RESPOND TYPE=echo MSG="Vigie : plateau remonté à Z{cible|round(1)} pour la caméra"
    {% endif %}
`;

const get = async f => { const r = await fetch(`${U1}/server/files/config/${encodeURIComponent(f)}`); if (!r.ok) throw new Error(`${f} : ${r.status}`); return r.text(); };
async function put(f, text) {
  const fd = new FormData(); fd.append("root", "config"); fd.append("file", new Blob([text]), f);
  const r = await fetch(`${U1}/server/files/upload`, { method: "POST", body: fd });
  if (!r.ok) throw new Error(`écriture de ${f} refusée (${r.status}) : le mode avancé de la U1 est-il actif ?`);
}
const q = async o => (await (await fetch(`${U1}/printer/objects/query?${o}`)).json()).result.status;

/** Insère l'appel juste avant le M84 de la section [gcode_macro PRINT_END]. */
function patchPrintEnd(txt) {
  if (txt.includes(MARK)) return txt;
  const lines = txt.split("\n"), start = lines.findIndex(l => l.trim() === "[gcode_macro PRINT_END]");
  if (start < 0) throw new Error("PRINT_END introuvable dans fluidd.cfg : le firmware a changé, ne rien installer à l'aveugle.");
  let end = lines.findIndex((l, i) => i > start && /^\[/.test(l)); if (end < 0) end = lines.length;
  const m84 = lines.findIndex((l, i) => i > start && i < end && l.trim() === "M84");
  const park = lines.findIndex((l, i) => i > start && i < end && l.trim() === "PARK_EXTRUDER");
  const pos = lines.findIndex((l, i) => i > start && i < end && l.includes("set current_pos = printer.gcode_move.gcode_position"));
  if (m84 < 0 || park < 0 || pos < 0 || park > m84) throw new Error("PRINT_END n'a plus la forme attendue (current_pos, PARK_EXTRUDER puis M84) : rien n'est modifié.");
  lines.splice(m84, 0, CALL);
  return lines.join("\n");
}
const unpatch = txt => txt.split("\n").filter(l => !l.includes(MARK)).join("\n");
function addInclude(txt) {
  if (txt.includes(MARK)) return txt;
  const lines = txt.split("\n"), i = lines.findIndex(l => l.trim() === "[include fluidd.cfg]");
  if (i < 0) throw new Error("[include fluidd.cfg] introuvable dans printer.cfg : rien n'est modifié.");
  lines.splice(i + 1, 0, INCLUDE);
  return lines.join("\n");
}

async function etat() {
  const [p, f] = await Promise.all([get("printer.cfg"), get("fluidd.cfg")]);
  let v = ""; try { v = await get("vigie.cfg"); } catch { /* absent */ }
  const s = { include: p.includes(MARK), appel: f.includes(MARK), macro: v.includes("[gcode_macro VIGIE_CAMERA_PLATEAU]") };
  const objs = (await (await fetch(`${U1}/printer/objects/list`)).json()).result.objects;
  s.chargee = objs.includes("gcode_macro VIGIE_CAMERA_PLATEAU");
  return s;
}
async function backup() {
  const d = path.join(HERE, "sauvegardes", new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19));
  fs.mkdirSync(d, { recursive: true });
  for (const f of ["printer.cfg", "fluidd.cfg", "vigie.cfg"]) { try { fs.writeFileSync(path.join(d, f), await get(f)); } catch { /* vigie.cfg absent */ } }
  return d;
}
async function restartIfIdle() {
  const st = (await q("print_stats=state")).print_stats.state;
  if (st === "printing" || st === "paused") { console.log(`La U1 est « ${st} » : Klipper n'est PAS redémarré. Relance plus tard : node vigie-u1.mjs installer`); return false; }
  await fetch(`${U1}/printer/firmware_restart`, { method: "POST" });
  for (let i = 0; i < 40; i++) { await new Promise(r => setTimeout(r, 2000)); try { if ((await q("webhooks=state")).webhooks.state === "ready") return true; } catch { /* redémarre */ } }
  throw new Error("Klipper ne revient pas : voir l'écran de la U1 (retour arrière : node vigie-u1.mjs retirer, ou remettre la sauvegarde).");
}

const cmd = process.argv[2] || "etat";
if (cmd === "etat") console.log(await etat());
else if (cmd === "simuler") {   // n'écrit rien : montre les lignes ajoutées et la cible pour quelques hauteurs
  const p = await get("printer.cfg"), f = await get("fluidd.cfg");
  const show = (a, b, n) => { const A = a.split("\n"), B = b.split("\n"); B.forEach((l, i) => { if (A[i] !== l && l.includes(MARK)) console.log(`${n}:${i + 1} + ${l}\n   (avant : ${B[i - 1].trim()} / après : ${B[i + 1].trim()})`); }); };
  show(p, addInclude(p), "printer.cfg"); show(f, patchPrintEnd(f), "fluidd.cfg");
  for (const h of [0.6, 3.05, 25, 45.25, 89, 91, 132]) { const c = Math.max(40, h + 10); console.log(`pièce ${h} mm → ${c > 100 ? "pas de mouvement" : "Z" + c}`); }
}
else if (cmd === "installer" || cmd === "retirer") {
  const avant = await etat();
  if (cmd === "installer" && avant.include && avant.appel && avant.macro && avant.chargee) { console.log("Déjà en place.", avant); process.exit(0); }
  const p = await get("printer.cfg"), f = await get("fluidd.cfg");
  const np = cmd === "installer" ? addInclude(p) : unpatch(p), nf = cmd === "installer" ? patchPrintEnd(f) : unpatch(f);
  console.log("Sauvegarde :", await backup());
  if (cmd === "installer") await put("vigie.cfg", VIGIE_CFG);
  if (nf !== f) await put("fluidd.cfg", nf);
  if (np !== p) await put("printer.cfg", np);
  if (cmd === "retirer") await fetch(`${U1}/server/files/config/vigie.cfg`, { method: "DELETE" }).catch(() => {});
  await restartIfIdle();
  console.log(await etat());
} else console.log("Usage : node vigie-u1.mjs etat | installer | retirer");
