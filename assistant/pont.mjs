// Vigie 2.0 — pont de l'Assistant.
//
// Petit service Node (sans dépendance) qui tourne sur le serveur, à côté de Vigie, sur le port 8791.
// Il lance la CLI Claude Code en mode non interactif (`claude -p`), connectée à l'abonnement Claude de Colin,
// exactement comme l'assistant de ClEudes (app/electron/claudeCli.cjs) : JAMAIS l'API, aucune clé.
//
// Sécurité :
//  - seule une personne connectée à Vigie peut parler à l'assistant (son cookie est vérifié auprès de Vigie) ;
//  - l'assistant ne reçoit que la lecture de l'état (machines, file, bibliothèque) et n'a aucun outil : il ne peut rien
//    lancer, annuler ou modifier, ni lire les fichiers du serveur ;
//  - pièces jointes (echanges.mjs) : le pont passe à Claude les fichiers envoyés par Colin (images, ou résumé des
//    STL / 3MF / STEP / G-code) ; Claude peut joindre à sa réponse une photo de caméra ou un fichier de Vigie en
//    écrivant une balise que le pont résout lui-même ([[photo:ID]], [[fichier:ID]]).
//
// Lancer : node pont.mjs      (variables facultatives : VIGIE_URL, PORT, CLAUDE_BIN, CLAUDE_MODEL, ASSISTANT_DATA,
//                               VIGIE_PROPRIETAIRE)
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { plateau } from "./plateau.mjs";
import { echanges, MARKER } from "./echanges.mjs";
import { cleudes, BLOCK } from "./cleudes.mjs";

const PORT = +(process.env.PORT || 8791);
const VIGIE = (process.env.VIGIE_URL || "http://127.0.0.1").replace(/\/$/, "");
const MODEL = process.env.CLAUDE_MODEL || "";
const WORKDIR = fs.mkdtempSync(path.join(os.tmpdir(), "vigie-assistant-"));

/** Variables retirées : elles feraient facturer la CLI à l'API au lieu de l'abonnement (comme ClEudes). */
const FORBIDDEN_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"];
function cleanEnv(env) {
  const bad = new Set(FORBIDDEN_ENV.map(k => k.toUpperCase()));
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => v !== undefined && !bad.has(k.toUpperCase())));
}
const DENIED_TOOLS = ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit", "Read", "Glob", "Grep", "WebSearch", "WebFetch",
  "Task", "Agent", "TodoWrite"];

function findClaude() {
  const cands = [process.env.CLAUDE_BIN, path.join(os.homedir(), ".local/bin/claude"), path.join(os.homedir(), ".claude/local/claude"), "claude"]
    .filter(Boolean);
  for (const c of cands) {
    try { execFileSync(c, ["--version"], { stdio: "ignore", timeout: 15000, env: cleanEnv(process.env) }); return c; } catch { /* suivant */ }
  }
  return null;
}
let CLAUDE = findClaude();
const HERE = path.dirname(fileURLToPath(import.meta.url));
// Réglages, historique et photos : à côté du code par défaut, ou dans ASSISTANT_DATA (conteneur Docker).
const DATA = process.env.ASSISTANT_DATA || HERE;
fs.mkdirSync(DATA, { recursive: true });
const OWNER = (process.env.VIGIE_PROPRIETAIRE || "").trim();
const WHO = OWNER || "l'utilisateur";
const WITH_CLEUDES = fs.existsSync(path.join(DATA, "cleudes.json"));
// Clé API facultative (Réglages de Vigie → Clés API, collée dans cle-api.txt) : sert seulement à la surveillance
// automatique des fins d'impression quand aucune page n'est ouverte.
let API_KEY = process.env.VIGIE_API_KEY || "";
try { API_KEY = API_KEY || fs.readFileSync(path.join(DATA, "cle-api.txt"), "utf8").trim(); } catch { /* pas de clé */ }
const PLATEAU = plateau({ dir: DATA, vigieUrl: VIGIE, getClaude: () => CLAUDE || (CLAUDE = findClaude()), cleanEnv, workdir: WORKDIR, apiKey: API_KEY });
PLATEAU.watch();
const ECH = echanges({ dir: DATA, vigieUrl: VIGIE });
const CLEUDES = cleudes({ dir: DATA, ech: ECH });

const SYSTEM = [
  `Tu es l'assistant intégré à Vigie, le logiciel qui pilote la ferme d'impression ${OWNER ? "de " + OWNER : "de l'atelier"}`,
  "(imprimantes Bambu Lab en MQTT, imprimantes Klipper/Moonraker ; la liste exacte est donnée plus bas).",
  "Réponds en français, en phrases courtes et concrètes, sans markdown lourd (pas de tableaux).",
  "Tu ne peux rien lancer, annuler ni modifier : si on te le demande, explique où cliquer dans Vigie",
  "(case « Vider le plateau » dans À faire, bouton « Ajouter un fichier », onglet File pour l'ordre).",
  `${WHO} peut te joindre des fichiers (images, STL, 3MF, STEP, G-code) : tu reçois les images et un résumé des autres.`,
  "Tu peux joindre à ta réponse, sur une ligne à part : [[photo:ID]] pour une photo prise à l'instant par la caméra de la",
  "machine ID, [[fichier:ID]] pour un fichier de la bibliothèque de Vigie (téléchargement et miniature), [[joint:ID]] pour",
  `renvoyer une pièce jointe de ${WHO}. Utilise seulement les ID donnés plus bas. N'écris jamais de lien toi-même.`,
  ...(WITH_CLEUDES ? [
    `Modélisation dans ClEudes (le logiciel de CAO de ${WHO}) : seulement quand on te demande de modéliser, dessiner ou`,
    "concevoir une pièce. Pose d'abord les questions indispensables (dimensions, usage) si la demande est trop vague.",
    "Quand tu as assez d'éléments, résume la demande puis écris, une seule fois, un bloc exactement de cette forme :",
    "[[cleudes]] nom: <nom court> description: <description complète pour la CAO, cotes en mm, usage, contraintes",
    "d'impression 3D> image: <ID d'une image jointe, ou rien> [[/cleudes]] (chaque champ sur sa ligne).",
    "Ce bloc n'envoie rien : Vigie affiche une carte et c'est l'utilisateur qui clique « Envoyer à ClEudes ». Ne dis pas que c'est lancé.",
  ] : []),
  "Voici l'état de l'atelier au moment de la question (heures en Europe/Paris) :",
].join(" ");

// ---------- état de Vigie, avec le cookie de la personne ----------
async function vigie(pathname, cookie) {
  const r = await fetch(VIGIE + pathname, { headers: { cookie: cookie || "", accept: "application/json" } });
  if (!r.ok) throw Object.assign(new Error(`Vigie ${r.status}`), { status: r.status });
  return r.json();
}
const hm = ts => new Date(ts * 1000).toLocaleString("fr-FR", { timeZone: "Europe/Paris", weekday: "short", hour: "2-digit", minute: "2-digit" });
const dur = s => { s = Math.round(s || 0); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h} h ${String(m).padStart(2, "0")}` : `${m} min`; };
async function snapshot(cookie) {
  const [pr, q] = await Promise.all([vigie("/api/printers", cookie), vigie("/api/queue", cookie)]);
  const now = Date.now() / 1000;
  const lines = [`Maintenant : ${hm(now)}.`, "Machines :"];
  for (const p of pr.printers) {
    const j = p.job || {};
    const slots = (p.slots || []).filter(s => !s.empty).map(s => `${s.label} ${s.type} ${s.color || ""}`).join(", ");
    let st = !p.online ? "hors ligne" : p.status;
    if (p.online && ["idle", "finished"].includes(p.status) && !p.plate_clear) st += ", plateau à vider";
    if (["printing", "paused"].includes(p.status)) st += ` — ${j.name || "?"} à ${j.progress ?? "?"} %, fin vers ${hm(now + (j.remaining_s || 0))}`;
    lines.push(`- [ID ${p.id}] ${p.name} (${p.model}) : ${st}. Chargé : ${slots || "rien"}.`);
  }
  lines.push("File d'attente :");
  const names = Object.fromEntries(pr.printers.map(p => [String(p.id), p.name]));
  for (const i of q.items.filter(i => i.state !== "done")) {
    const target = i.target_type === "printer" ? `réservé à ${names[i.target_value] || "?"}` : i.target_type === "group" ? `groupe ${i.target_value}` : "n'importe quelle machine compatible";
    lines.push(`- ${i.file ? i.file.name : "?"} : ${i.reason}, ${target}, ${dur((i.plate_info || {}).time_s)}, ${i.quantity - i.done_count} exemplaire(s).`);
  }
  if (lines[lines.length - 1] === "File d'attente :") lines.push("- vide");
  try {
    const files = (await vigie("/api/files", cookie)).files.slice(0, 40);
    if (files.length) {
      lines.push("Bibliothèque (40 fichiers les plus récents) :");
      for (const f of files) lines.push(`- [ID ${f.id}] ${f.name || f.filename}${f.folder ? ` (dossier ${f.folder})` : ""}`);
    }
  } catch { /* bibliothèque indisponible */ }
  return lines.join("\n");
}

// ---------- HTTP ----------
function cors(req, res) {
  const origin = req.headers.origin || "";
  let ok = false;
  try { ok = !!origin && new URL(origin).hostname === (req.headers.host || "").split(":")[0]; } catch { /* rien */ }
  if (ok) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
    res.setHeader("Vary", "Origin");
  }
  return ok;
}
async function authed(req) {
  try { const s = await vigie("/api/session", req.headers.cookie); return !!s.user; } catch { return false; }
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = ""; req.on("data", c => { b += c; if (b.length > 100000) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(b || "{}")); } catch (e) { reject(e); } }); req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, "http://x");
  if (!(await authed(req))) { res.writeHead(401, { "Content-Type": "application/json" }); return res.end('{"detail":"Connecte-toi à Vigie."}'); }

  if (req.method === "GET" && url.pathname === "/etat") {
    if (!CLAUDE) CLAUDE = findClaude();
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, claude: !!CLAUDE, connecte: await PLATEAU.loggedIn() }));
  }
  if (req.method === "POST" && url.pathname === "/fichiers") return ECH.receive(req, res, url);
  if (req.method === "GET" && url.pathname.startsWith("/echanges/")) return ECH.serve(req, res, url);
  if (url.pathname.startsWith("/cleudes/")) {
    const done = await CLEUDES.route(req, res, url, readBody);
    if (done !== false) return;
    res.writeHead(404); return res.end();
  }
  if (url.pathname.startsWith("/plateau")) {
    const done = await PLATEAU.route(req, res, url, { cookie: req.headers.cookie || "" }, readBody);
    if (done !== false) return;
    res.writeHead(404); return res.end();
  }
  if (req.method !== "POST" || url.pathname !== "/discussion") { res.writeHead(404); return res.end(); }

  let body;
  try { body = await readBody(req); } catch { res.writeHead(400); return res.end("Requête illisible."); }
  const pieces = (Array.isArray(body.pieces) ? body.pieces : []).map(String).filter(id => ECH.info(id)).slice(0, 6);
  const message = String(body.message || "").slice(0, 8000).trim() || (pieces.length ? "Voici le fichier." : "");
  if (!message) { res.writeHead(400); return res.end("Message vide."); }
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
  const send = ev => res.write(`data: ${JSON.stringify(ev)}\n\n`);
  if (!CLAUDE) CLAUDE = findClaude();
  if (!CLAUDE) { send({ type: "error", message: "Claude Code n'est pas installé sur le serveur (voir assistant/LISEZMOI.md)." }); return res.end(); }

  let context = "";
  try { context = await snapshot(req.headers.cookie); } catch { context = "(état de Vigie indisponible)"; }
  const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--mcp-config", '{"mcpServers":{}}', "--strict-mcp-config", "--disallowedTools", DENIED_TOOLS.join(","),
    "--permission-mode", "default", "--append-system-prompt", `${SYSTEM}\n${context}`];
  if (/^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/.test(body.session || "")) args.push("--resume", body.session);
  if (MODEL) args.push("--model", MODEL);

  const child = spawn(CLAUDE, args, { cwd: WORKDIR, env: cleanEnv(process.env), stdio: ["pipe", "pipe", "pipe"] });
  const kill = () => { try { child.kill("SIGTERM"); } catch { /* déjà fini */ } };
  const timer = setTimeout(kill, 180000);
  res.on("close", kill);
  const content = [{ type: "text", text: message }];
  for (const id of pieces) content.push(...ECH.forClaude(id), { type: "text", text: `(ID de cette pièce jointe : ${id})` });
  child.stdin.end(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
  // Pièces jointes que l'assistant a le droit de renvoyer : celles de cette discussion.
  const known = new Set([...(Array.isArray(body.connues) ? body.connues.map(String) : []), ...pieces].filter(id => ECH.info(id)));
  let full = "";

  let buf = "", streamed = false, err = "", sent = false;
  child.stdout.on("data", chunk => {
    buf += chunk; const lines = buf.split(/\r?\n/); buf = lines.pop();
    for (const line of lines) {
      let d; try { d = JSON.parse(line); } catch { continue; }
      if (d.session_id && !sent) { sent = true; send({ type: "session", id: d.session_id }); }
      if (d.type === "stream_event" && d.event) {
        if (d.event.type === "message_start") streamed = false;
        if (d.event.type === "content_block_delta" && d.event.delta?.type === "text_delta") { streamed = true; full += d.event.delta.text; send({ type: "text", text: d.event.delta.text }); }
      } else if (d.type === "assistant" && Array.isArray(d.message?.content) && !streamed) {
        for (const b of d.message.content) if (b.type === "text" && b.text) { full += b.text; send({ type: "text", text: b.text }); }
      } else if (d.type === "result" && d.is_error) {
        const t = String(d.result || "");
        send({ type: "error", message: /not logged in|login|authenticat/i.test(t) ? "Claude Code n'est pas connecté au compte sur le serveur : lance « claude » puis /login (voir LISEZMOI)." : t || "Erreur de Claude." });
      }
    }
  });
  child.stderr.on("data", c => { err += c; if (err.length > 4000) err = err.slice(-4000); });
  child.on("error", e => { send({ type: "error", message: `Impossible de lancer Claude : ${e.message}` }); });
  child.on("close", async code => {
    clearTimeout(timer);
    if ((MARKER.test(full) || BLOCK.test(full)) && !res.writableEnded) {
      MARKER.lastIndex = 0;
      try {
        const list = await ECH.resolveMarkers(full, req.headers.cookie || "", known);
        const card = CLEUDES.propose(full, known); if (card) list.push(card);
        if (list.length) send({ type: "pieces", pieces: list });
      } catch { /* sans pièce */ }
    }
    MARKER.lastIndex = 0;
    if (code && !res.writableEnded) {
      const t = err.trim().split("\n").pop() || `code ${code}`;
      if (/not logged in|login/i.test(err)) send({ type: "error", message: "Claude Code n'est pas connecté au compte sur le serveur : lance « claude » puis /login." });
      else if (code !== 143 && code !== null) send({ type: "error", message: t });
    }
    send({ type: "done" }); res.end();
  });
});
server.listen(PORT, () => console.log(`Assistant Vigie : port ${PORT}, Vigie ${VIGIE}, Claude ${CLAUDE || "introuvable"}`));
