// Vigie 2.0 — vérification du plateau par la caméra et Claude.
//
// Une photo est prise par la route existante de Vigie (/api/printers/{id}/snapshot : X1C par go2rtc,
// A1 mini par sa caméra JPEG en LAN, U1 et ZR-Ultra par la webcam de Moonraker), enregistrée dans
// photos-plateau/<jour>/, puis donnée à `claude -p` (abonnement, jamais l'API) sans AUCUN outil.
// Claude répond en JSON {libre: true|false|"incertain", raison, confiance}.
//
// RÈGLE : une vérification ne lance jamais une impression. Seul le réglage « Lancer seul quand Claude
// voit le plateau libre » (désactivé par défaut) peut valider le plateau, et seulement pour une
// vérification automatique côté serveur (clé API configurée), avec une confiance d'au moins 0,85.
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const KEEP_DAYS = 7;
const FRESH_S = 90;          // deux demandes rapprochées pour la même machine : une seule photo
const AUTO_MIN_CONF = 0.85;
const LIBRE_MIN_CONF = 0.7;

export function plateau({ dir, vigieUrl, getClaude, cleanEnv, workdir, apiKey = "" }) {
  const PHOTOS = path.join(dir, "photos-plateau");
  const STORE = path.join(PHOTOS, "verdicts.json");
  const CFG = path.join(dir, "reglages-plateau.json");
  fs.mkdirSync(PHOTOS, { recursive: true });
  let verdicts = {};
  try { verdicts = JSON.parse(fs.readFileSync(STORE, "utf8")); } catch { /* premier lancement */ }
  const inflight = new Map();
  let login = { at: 0, ok: false };

  const cfg = () => { try { return { auto_lancer: false, ...JSON.parse(fs.readFileSync(CFG, "utf8")) }; } catch { return { auto_lancer: false }; } };
  const save = () => fs.writeFileSync(STORE, JSON.stringify(verdicts));
  const headers = auth => ({ ...(auth.cookie ? { cookie: auth.cookie } : {}), ...(auth.key ? { "x-api-key": auth.key } : {}) });
  async function vget(p, auth, raw = false) {
    const r = await fetch(vigieUrl + p, { headers: headers(auth) });
    if (!r.ok) throw Object.assign(new Error(`Vigie ${r.status}`), { status: r.status });
    return raw ? Buffer.from(await r.arrayBuffer()) : r.json();
  }

  /**
   * Lumière de la machine pour la photo : allumée juste avant, éteinte juste après, seulement si on l'a allumée.
   * Bambu : commande « light » de Vigie (MQTT ledctrl chamber_light).
   * Klipper : on ne touche qu'à une vraie lumière de caisson (led/neopixel/output_pin nommée cavity, chamber, light…),
   * jamais aux LED de tête ni aux autres sorties. Renvoie une fonction pour éteindre (ou rien), et une note.
   */
  const LIGHT_RE = /cavity|chamber|caisson|enclosure|case_?light|light|lamp/i;
  async function allumer(printer, auth) {
    if (!printer || !printer.online || printer.status === "printing" || printer.status === "paused") return { note: "" };
    if (printer.kind === "bambu") {
      if (!(printer.features || []).includes("light")) return { note: "pas de lumière pilotable" };
      if (printer.light === true) return { note: "lumière déjà allumée" };
      const cmd = on => fetch(`${vigieUrl}/api/printers/${printer.id}/command`, { method: "POST",
        headers: { ...headers(auth), "Content-Type": "application/json" }, body: JSON.stringify({ action: "light", on }) });
      const r = await cmd(true).catch(() => null);
      if (!r || !r.ok) return { note: "lumière non allumée" };
      // Lumière d'état inconnu : on l'allume mais on ne l'éteint pas (elle était peut-être allumée).
      return { note: "lumière allumée pour la photo", eteindre: printer.light === false ? () => cmd(false) : null };
    }
    if (printer.kind === "moonraker") {
      const base = `http://${printer.host}:${printer.port || 7125}`;
      try {
        const objs = (await (await fetch(`${base}/printer/objects/list`, { signal: AbortSignal.timeout(4000) })).json()).result.objects;
        const o = objs.find(x => /^(led|neopixel|output_pin) /.test(x) && LIGHT_RE.test(x.split(" ")[1]));
        if (!o) return { note: "pas de lumière de caisson pilotable" };
        const q = await (await fetch(`${base}/printer/objects/query?${encodeURIComponent(o)}`, { signal: AbortSignal.timeout(4000) })).json();
        const st = q.result.status[o] || {};
        const on = o.startsWith("output_pin ") ? (st.value || 0) > 0 : (st.color_data || []).some(c => c.some(x => x > 0));
        if (on) return { note: "lumière déjà allumée" };
        const name = o.split(" ")[1];
        const g = v => o.startsWith("output_pin ") ? `SET_PIN PIN=${name} VALUE=${v}` : `SET_LED LED=${name} RED=${v} GREEN=${v} BLUE=${v} WHITE=${v}`;
        const send = v => fetch(`${base}/printer/gcode/script?script=${encodeURIComponent(g(v))}`, { method: "POST", signal: AbortSignal.timeout(6000) });
        const r = await send(1);
        if (!r.ok) return { note: "lumière non allumée" };
        return { note: "lumière allumée pour la photo", eteindre: () => send(0) };
      } catch { return { note: "lumière non allumée" }; }
    }
    return { note: "" };
  }

  /** Claude Code est-il connecté au compte ? (`claude auth status`, mis en cache 60 s) */
  function loggedIn() {
    const claude = getClaude();
    if (!claude) return Promise.resolve(false);
    if (Date.now() - login.at < 60000) return Promise.resolve(login.ok);
    return new Promise(resolve => {
      execFile(claude, ["auth", "status"], { env: cleanEnv(process.env), timeout: 20000 }, (err, out) => {
        let ok = false;
        try { ok = !!JSON.parse(out).loggedIn; } catch { ok = !err && /logged in/i.test(out) && !/not logged/i.test(out); }
        login = { at: Date.now(), ok };
        resolve(ok);
      });
    });
  }

  function cleanup() {
    const limit = Date.now() - KEEP_DAYS * 86400e3;
    for (const d of fs.readdirSync(PHOTOS)) {
      const full = path.join(PHOTOS, d);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && fs.statSync(full).mtimeMs < limit) fs.rmSync(full, { recursive: true, force: true });
    }
  }

  function ask(image, prompt) {
    return new Promise((resolve, reject) => {
      const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
        "--mcp-config", '{"mcpServers":{}}', "--strict-mcp-config", "--tools", "", "--permission-mode", "default"];
      if (process.env.CLAUDE_MODEL_PLATEAU) args.push("--model", process.env.CLAUDE_MODEL_PLATEAU);
      const child = spawn(getClaude(), args, { cwd: workdir, env: cleanEnv(process.env), stdio: ["pipe", "pipe", "pipe"] });
      const timer = setTimeout(() => child.kill("SIGTERM"), 120000);
      let out = "", err = "";
      child.stdout.on("data", c => { out += c; });
      child.stderr.on("data", c => { err += c; });
      child.on("error", reject);
      child.on("close", () => {
        clearTimeout(timer);
        let result = null;
        for (const line of out.split(/\r?\n/)) { try { const d = JSON.parse(line); if (d.type === "result") result = d; } catch { /* ligne partielle */ } }
        if (!result) return reject(new Error((err.trim().split("\n").pop() || "Pas de réponse de Claude.").slice(0, 300)));
        if (result.is_error) return reject(new Error(String(result.result || "Erreur de Claude.").slice(0, 300)));
        resolve(String(result.result || ""));
      });
      child.stdin.end(JSON.stringify({ type: "user", message: { role: "user", content: [
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: image.toString("base64") } },
        { type: "text", text: prompt }] } }) + "\n");
    });
  }

  function parseVerdict(text) {
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) throw new Error("Réponse de Claude illisible.");
    const v = JSON.parse(m[0]);
    const libre = v.libre === true || v.libre === "true" ? true : v.libre === false || v.libre === "false" ? false : "incertain";
    const confiance = Math.max(0, Math.min(1, Number(v.confiance) || 0));
    // Un « libre » peu sûr ne doit pas mettre la case en avant : on le traite comme incertain.
    return { libre: libre === true && confiance < LIBRE_MIN_CONF ? "incertain" : libre, raison: String(v.raison || "").slice(0, 300), confiance };
  }

  /** Prend une photo et la fait analyser. declencheur : "demande" (bouton), "fin" (page ouverte), "auto" (serveur, clé API). */
  async function verifier(pid, auth, declencheur = "demande", force = false) {
    pid = Number(pid);
    const prev = verdicts[pid];
    if (!force && prev && Date.now() / 1000 - prev.at < FRESH_S && prev.statut !== "erreur") return prev;
    if (inflight.has(pid)) return inflight.get(pid);
    const job = (async () => {
      const at = Date.now() / 1000;
      let printer = null;
      try { printer = (await vget("/api/printers", auth)).printers.find(p => p.id === pid); } catch { /* on continue */ }
      const v = { printer_id: pid, at, declencheur, statut: "ok", job: printer && printer.job ? printer.job.name || "" : "" };
      let img = null;
      const printing = printer && (printer.status === "printing" || printer.status === "paused");
      if (!printing) {
        const l = await allumer(printer, auth).catch(() => ({ note: "" }));
        if (l.note) v.lumiere = l.note;
        if (l.eteindre || l.note === "lumière allumée pour la photo") await new Promise(r => setTimeout(r, 2000));   // la caméra s'adapte
        try { img = await vget(`/api/printers/${pid}/snapshot?max_age=0`, auth, true); } catch { /* pas de caméra */ }
        if (l.eteindre) await Promise.resolve().then(l.eteindre).catch(() => { v.lumiere = "lumière restée allumée (extinction refusée)"; });
      }
      if (printing) {
        Object.assign(v, { statut: "en_cours", message: "Impression en cours : rien à vérifier pour l'instant." });
      } else if (!img || img.length < 1000 || img[0] !== 0xff) {
        Object.assign(v, { statut: "sans_camera", message: "Pas de caméra joignable pour cette machine." });
      } else {
        const d = new Date(at * 1000), day = d.toISOString().slice(0, 10);
        const name = `p${pid}-${d.toTimeString().slice(0, 8).replace(/:/g, "")}.jpg`;
        fs.mkdirSync(path.join(PHOTOS, day), { recursive: true });
        fs.writeFileSync(path.join(PHOTOS, day, name), img);
        v.photo = `${day}/${name}`;
        if (!(await loggedIn())) {
          Object.assign(v, { statut: "indisponible", message: "Vérification indisponible : connecte Claude." });
        } else {
          const who = printer ? `${printer.name} (${printer.model})` : `n° ${pid}`;
          const when = printer && printer.status === "finished" && v.job ? `juste après la fin de l'impression « ${v.job} »` : "à la demande";
          const prompt = [
            `Photo de la caméra de l'imprimante 3D ${who}, prise ${when}.`,
            "Le plateau d'impression est-il libre, c'est-à-dire sans pièce imprimée, sans brim, sans purge ni fil de filament",
            "qui gênerait la prochaine impression ? Les éléments fixes de la machine (buse, tête, pinces, bords, logo, rayures) ne comptent pas.",
            "Le plateau est toujours une plaque PEI texturée (surface granuleuse, dorée ou noire) : les contours clairs, zones plus brillantes",
            "ou traces en forme d'anciennes pièces sont de l'usure du PEI, pas des pièces. Une vraie pièce ou un résidu a une épaisseur,",
            "une ombre, une couleur de filament ou un relief visible.",
            "Attention : une première couche ou une pièce très plate se voit mal, surtout si la caméra filme le plateau en angle rasant ;",
            "cherche les formes, contours ou reflets inhabituels. Si le plateau n'est pas en place, ou si l'image est trop sombre, floue,",
            "masquée ou ne montre pas tout le plateau, réponds \"incertain\". Ne réponds true que si tu es sûr.",
            'Réponds UNIQUEMENT par un objet JSON : {"libre": true | false | "incertain", "raison": "une phrase courte en français", "confiance": nombre entre 0 et 1}',
          ].join(" ");
          try { Object.assign(v, parseVerdict(await ask(img, prompt))); }
          catch (e) {
            const t = e.message || "";
            Object.assign(v, /not logged in|login|authenticat/i.test(t)
              ? { statut: "indisponible", message: "Vérification indisponible : connecte Claude." }
              : { statut: "erreur", message: t });
            if (/login/i.test(t)) login = { at: 0, ok: false };
          }
        }
      }
      verdicts[pid] = v; save();
      try { cleanup(); } catch { /* sans gravité */ }
      // Réglage désactivé par défaut. Seulement côté serveur, jamais pour une demande depuis la page.
      if (declencheur === "auto" && auth.key && cfg().auto_lancer && v.libre === true && v.confiance >= AUTO_MIN_CONF) {
        try {
          const r = await fetch(`${vigieUrl}/api/printers/${pid}/plate_clear`, { method: "POST", headers: { ...headers(auth), "Content-Type": "application/json" }, body: '{"clear": true}' });
          v.valide_seul = r.ok; save();
        } catch { /* la validation reste à faire à la main */ }
      }
      return v;
    })();
    inflight.set(pid, job);
    try { return await job; } finally { inflight.delete(pid); }
  }

  /** Surveillance côté serveur (seulement si une clé API est configurée) : photo à la fin d'une impression quand une suite attend. */
  function watch() {
    if (!apiKey) return;
    const auth = { key: apiKey };
    const last = {};
    setInterval(async () => {
      try {
        const [pr, q] = await Promise.all([vget("/api/printers", auth), vget("/api/queue", auth)]);
        const waiting = q.items.some(i => i.state === "waiting");
        for (const p of pr.printers) {
          const was = last[p.id]; last[p.id] = p.status;
          if (p.online && p.status === "finished" && was && (was === "printing" || was === "paused") && !p.plate_clear && waiting) {
            setTimeout(() => verifier(p.id, auth, "auto", true).catch(() => {}), 20000);   // laisser la tête se dégager
          }
        }
      } catch { /* Vigie indisponible un instant */ }
    }, 15000);
  }

  async function route(req, res, url, auth, readBody) {
    const json = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.method === "GET" && url.pathname === "/plateau") {
      return json(200, { connecte: await loggedIn(), claude: !!getClaude(), cle_api: !!apiKey, auto_lancer: cfg().auto_lancer, verdicts });
    }
    if (req.method === "POST" && url.pathname === "/plateau/verifier") {
      const b = await readBody(req).catch(() => ({}));
      const decl = b.declencheur === "fin" ? "fin" : "demande";   // jamais "auto" depuis la page
      try { return json(200, await verifier(b.printer_id, auth, decl, decl === "demande")); }
      catch (e) { return json(500, { detail: e.message }); }
    }
    if (req.method === "PUT" && url.pathname === "/plateau/reglages") {
      const b = await readBody(req).catch(() => ({}));
      const c = { ...cfg(), auto_lancer: b.auto_lancer === true };
      fs.writeFileSync(CFG, JSON.stringify(c));
      return json(200, c);
    }
    const m = url.pathname.match(/^\/plateau\/photo\/(\d{4}-\d{2}-\d{2})\/(p\d+-\d{6}\.jpg)$/);
    if (req.method === "GET" && m) {
      const f = path.join(PHOTOS, m[1], m[2]);
      if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" });
      return fs.createReadStream(f).pipe(res);
    }
    return false;
  }

  return { route, watch, verifier, loggedIn };
}
