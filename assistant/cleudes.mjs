// Vigie 2.0 — modélisation dans ClEudes depuis l'assistant.
//
// Un seul outil, précis : « lancer une modélisation ClEudes » (nom, description, image facultative).
// 1. Claude ne lance rien : il écrit une proposition dans sa réponse, entre [[cleudes]] et [[/cleudes]] :
//      nom: Support de téléphone
//      description: …
//      image: <ID d'une pièce jointe de Colin>   (facultatif)
//    Le pont la garde de son côté et la montre comme une carte « Envoyer à ClEudes ».
// 2. Colin valide d'un clic : le pont envoie la demande à la boîte de réception de ClEudes, sur le PC
//    (cleudes.json : {"url": "http://<IP du PC>:8767", "jeton": "…"}), puis suit l'avancement.
// 3. Quand le modèle est prêt, le pont récupère l'aperçu et les fichiers (STL, 3MF, STEP) dans echanges/
//    et la carte propose « Ajouter à la file » (panneau d'ajout habituel : la validation de Colin reste obligatoire).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const BLOCK = /\[\[cleudes\]\]([\s\S]*?)\[\[\/cleudes\]\]/;
const KEEP_MS = 24 * 3600 * 1000;

export function cleudes({ dir, ech }) {
  const CONF = path.join(dir, "cleudes.json");
  const STORE = path.join(dir, "echanges", "cleudes.json");
  let state = { propositions: {}, demandes: {} };
  try { state = { ...state, ...JSON.parse(fs.readFileSync(STORE, "utf8")) }; } catch { /* première fois */ }
  const save = () => { try { fs.mkdirSync(path.dirname(STORE), { recursive: true }); fs.writeFileSync(STORE, JSON.stringify(state)); } catch { /* sans gravité */ } };
  const conf = () => { try { const c = JSON.parse(fs.readFileSync(CONF, "utf8")); return c.url && c.jeton ? { url: String(c.url).replace(/\/$/, ""), jeton: String(c.jeton) } : null; } catch { return null; } };

  async function call(pathname, opts = {}) {
    const c = conf(); if (!c) throw Object.assign(new Error("ClEudes n'est pas encore relié à Vigie (voir assistant/LISEZMOI.md)."), { code: "non_relie" });
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), opts.timeout || 8000);
    try {
      const r = await fetch(c.url + pathname, { ...opts, signal: ctl.signal, headers: { authorization: `Bearer ${c.jeton}`, ...(opts.body ? { "content-type": "application/json" } : {}) } });
      if (r.status === 401) throw new Error("ClEudes refuse le jeton : vérifie cleudes.json.");
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.erreur ? `ClEudes : ${j.erreur}` : `ClEudes répond ${r.status}.`); }
      return opts.raw ? Buffer.from(await r.arrayBuffer()) : r.json();
    } catch (e) {
      if (e.name === "AbortError" || /fetch failed|ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT/i.test(String(e.cause?.code || e.message)))
        throw Object.assign(new Error("ClEudes ne répond pas : le PC est-il allumé, ClEudes ouvert et sa boîte Vigie activée ?"), { code: "injoignable" });
      throw e;
    } finally { clearTimeout(t); }
  }

  /** Lit la proposition écrite par Claude ; la garde côté pont et renvoie la carte à afficher. */
  function propose(text, known) {
    const m = BLOCK.exec(text || ""); if (!m) return null;
    const field = k => ((new RegExp(`^\\s*${k}\\s*:\\s*([\\s\\S]*?)(?=^\\s*(?:nom|description|image)\\s*:|$(?![\\s\\S]))`, "mi").exec(m[1]) || [])[1] || "").trim();
    const nom = field("nom").slice(0, 80) || "Pièce", description = field("description").slice(0, 4000);
    let image = field("image"); if (!known.has(image) || !ech.info(image) || ech.info(image).type !== "image") image = "";
    if (!description) return null;
    const id = crypto.randomBytes(6).toString("hex");
    const now = Date.now();
    for (const [k, p] of Object.entries(state.propositions)) if (now - p.at > KEEP_MS) delete state.propositions[k];
    state.propositions[id] = { id, nom, description, image, at: now };
    save();
    return { type: "cleudes", id, nom, description, image: image ? ech.info(image) : null, cle: "cleudes" };
  }

  /** Après le clic de Colin : envoi à ClEudes. */
  async function envoyer(pid) {
    const p = state.propositions[pid];
    if (!p) throw new Error("Cette proposition a expiré : redemande à l'assistant.");
    if (p.demande) return { demande: p.demande };
    const body = { nom: p.nom, description: p.description };
    if (p.image) {
      const f = ech.info(p.image), file = f && ech.path(p.image);
      if (file) body.image = { media_type: /\.png$/i.test(f.nom) ? "image/png" : "image/jpeg", data: fs.readFileSync(file).toString("base64") };
    }
    const r = await call("/demandes", { method: "POST", body: JSON.stringify(body), timeout: 20000 });
    p.demande = r.id; state.demandes[r.id] = { id: r.id, proposition: pid, nom: p.nom, at: Date.now(), pieces: null }; save();
    return { demande: r.id };
  }

  /** État d'une demande ; au premier « pret », rapatrie l'aperçu et les fichiers dans echanges/. */
  async function suivre(did) {
    const d = state.demandes[did]; if (!d) throw new Error("Demande inconnue.");
    if (d.pieces) return { etat: "pret", message: "Modèle prêt.", pieces: d.pieces };
    const s = await call(`/demandes/${encodeURIComponent(did)}`);
    if (s.etat !== "pret") return { etat: s.etat, message: s.message || "", avancement: s.avancement || "" };
    const pieces = [];
    if (s.apercu) { try { pieces.push(ech.store(await call(s.apercu, { raw: true, timeout: 20000 }), `${d.nom} - apercu.png`)); } catch { /* sans aperçu */ } }
    for (const f of s.fichiers || []) {
      if (!/^(stl|3mf|step)$/i.test(f.format || "")) continue;
      try { pieces.push(ech.store(await call(f.url, { raw: true, timeout: 60000 }), f.nom)); } catch { /* fichier manquant */ }
    }
    d.pieces = pieces; save();
    return { etat: "pret", message: s.message || "Modèle prêt.", pieces };
  }

  async function route(req, res, url, readBody) {
    const json = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    try {
      if (req.method === "GET" && url.pathname === "/cleudes/etat") {
        if (!conf()) return json(200, { relie: false, message: "ClEudes n'est pas encore relié à Vigie." });
        try { const e = await call("/etat", { timeout: 4000 }); return json(200, { relie: true, joignable: true, occupe: !!e.occupe }); }
        catch (e) { return json(200, { relie: true, joignable: false, message: e.message }); }
      }
      if (req.method === "POST" && url.pathname === "/cleudes/envoyer") {
        const b = await readBody(req); return json(200, await envoyer(String(b.proposition || "")));
      }
      const m = /^\/cleudes\/demandes\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
      if (req.method === "GET" && m) return json(200, await suivre(m[1]));
    } catch (e) { return json(e.code === "non_relie" || e.code === "injoignable" ? 503 : 400, { detail: e.message }); }
    return false;
  }
  return { propose, route, relie: () => !!conf() };
}
