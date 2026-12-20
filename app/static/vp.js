"use strict";
// ======================================================================
// Vigie — imprimantes virtuelles Bambu (Orca / Bambu Studio → Vigie)
// ======================================================================

async function renderVprinters(box) {
  let d;
  try { d = await api("/api/vprinters"); } catch (e) { box.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  const host = location.hostname;
  const printers = d.printers;
  const targetName = id => (d.bambu_printers.find(p => p.id === id) || {}).name;
  box.innerHTML = `
    <h2>Imprimantes virtuelles Bambu</h2>
    <p class="hint">Pour Orca avec tes profils Bambu, et pour Bambu Studio : Vigie apparaît dans l'onglet <b>Appareil</b> comme une imprimante Bambu. <b>Envoyer</b> met le fichier dans la bibliothèque et la file ; <b>Imprimer</b> garde en plus la plaque et ton choix de bobines AMS, et le travail part sur l'imprimante cible. Le bouton de synchronisation des filaments d'Orca lit les bobines de l'imprimante cible.</p>
    <div class="stack">${printers.map(p => `<div class="list-row vprow">
      <div class="grow"><b>${esc(p.name)}</b> <span class="muted">· ${esc(d.models[p.model] || p.model)}</span>
        <div class="hint">IP <span class="mono">${esc(p.ip || d.main_ip)}</span> · code d'accès <span class="mono">${esc(p.access_code)}</span> · n° de série <span class="mono">${esc(p.serial)}</span>${p.target_printer_id ? ` · cible : ${esc(targetName(p.target_printer_id) || "?")}` : " · sans cible (file automatique)"}</div>
        ${p.errors && p.errors.length ? `<div class="err">${esc(p.errors.join(" ; "))}</div>` : ""}
        ${p.last_file ? `<div class="hint">Dernier fichier reçu : ${esc(p.last_file.name)} (${fmtDate(p.last_file.t)})</div>` : ""}
        ${p.journal && p.journal.length ? `<details class="vpj" open><summary class="hint"><b>Journal des connexions</b> (${p.journal.length})</summary>
          <ul class="vpj-list">${p.journal.map(j => `<li class="${j.level === "warn" ? "err" : "hint"}"><span class="mono">${new Date(j.t * 1000).toLocaleTimeString("fr-FR")}</span> · ${esc(j.service)} · <span class="mono">${esc(j.peer)}</span> · ${esc(j.msg)}</li>`).join("")}</ul></details>`
          : `<div class="hint vpj"><b>Journal des connexions</b> : aucune tentative d'un trancheur depuis le dernier démarrage de Vigie.</div>`}</div>
      ${pill(!p.enabled ? "offline" : p.running ? (p.slicers ? "printing" : "finished") : "error", !p.enabled ? "Désactivée" : p.running ? (p.slicers ? `${p.slicers} trancheur${p.slicers > 1 ? "s" : ""} connecté${p.slicers > 1 ? "s" : ""}` : "Active") : "Problème")}
      <button class="btn sm" data-vpe="${p.id}">Modifier</button><span data-vpdw="${p.id}"><button class="btn sm danger" data-vpd="${p.id}">Supprimer</button></span></div>`).join("")
      || `<p class="muted">Aucune imprimante virtuelle. Crée-en une par modèle de Bambu (X1-C, A1 mini…).</p>`}</div>
    ${d.remote_peers && d.remote_peers.length ? `<p class="hint">Annonce envoyée aussi directement à : <span class="mono">${d.remote_peers.map(esc).join(", ")}</span> (postes venus par Tailscale, pour qu'Orca garde l'imprimante après redémarrage).</p>` : ""}
    <div class="row"><button class="btn primary" id="vp-add">Ajouter une imprimante virtuelle</button></div>
    <details class="panel inset" ${printers.length ? "" : "open"}><summary><b>Mode d'emploi (une seule fois)</b></summary>
      <ol class="steps">
        <li><b>Une imprimante virtuelle par modèle</b>, avec pour cible ta vraie imprimante. La première peut garder l'adresse du serveur (<span class="mono">${esc(d.main_ip)}</span>). Chaque suivante a besoin de sa propre adresse : prends-en une libre, en dehors de la plage DHCP de la Freebox (Paramètres de la Freebox → DHCP), par exemple <span class="mono">${esc(d.main_ip.replace(/\.\d+$/, ".201"))}</span>. Vigie l'ajoute lui-même au serveur.</li>
        <li><b>Faire confiance à Vigie dans le trancheur.</b> Orca ne parle qu'aux imprimantes dont il connaît le certificat. <a class="btn sm" href="/api/vprinters/vigie-ca.crt" download="vigie-ca.crt">Télécharger le certificat Vigie</a>, puis, dans PowerShell <b>ouvert en administrateur</b> :
          <pre class="code">$cer = "C:\\Program Files\\OrcaSlicer\\resources\\cert\\printer.cer"
Add-Content $cer "\`n"; Get-Content "$env:USERPROFILE\\Downloads\\vigie-ca.crt" | Add-Content $cer</pre>
          <span class="hint">Pour Bambu Studio : même chose avec <span class="mono">C:\\Program Files\\Bambu Studio\\resources\\cert\\printer.cer</span>. À refaire après chaque mise à jour d'Orca (elle remplace ce fichier). Empreinte du certificat : <span class="mono">${esc(d.ca_fingerprint)}…</span></span></li>
        <li><b>Dans Orca</b>, redémarre-le, onglet <b>Appareil</b> : l'imprimante virtuelle apparaît (sinon « + » → ajouter par IP). Connecte-toi avec son <b>code d'accès</b>.</li>
        <li><b>À l'usage</b> : dans l'onglet Préparer, choisis l'imprimante virtuelle en haut à droite, tranche, puis <b>Envoyer</b> (bibliothèque + file) ou <b>Imprimer</b> (file sur l'imprimante cible avec ta correspondance AMS). Le bouton de synchronisation des filaments récupère les bobines chargées sur la cible.</li>
      </ol>
      <p class="hint">Hors de chez toi (Tailscale), la découverte automatique ne passe pas : ajoute l'imprimante par son IP. Si Orca affiche « code=-1 », c'est que le certificat n'est pas (ou plus) dans printer.cer.</p>
    </details>`;
  $("#vp-add", box).onclick = () => vpDialog(null, d, () => renderVprinters(box));
  $$("[data-vpe]", box).forEach(b => b.onclick = () => vpDialog(printers.find(p => p.id === +b.dataset.vpe), d, () => renderVprinters(box)));
  $$("[data-vpd]", box).forEach(b => b.onclick = () => {
    const w = $(`[data-vpdw="${b.dataset.vpd}"]`, box);
    w.innerHTML = `<button class="btn sm danger solid">Confirmer</button>`;
    w.firstChild.onclick = async () => { if (await act(() => api(`/api/vprinters/${b.dataset.vpd}`, { method: "DELETE" }), "Imprimante virtuelle supprimée")) renderVprinters(box); };
  });
}

function vpDialog(vp, d, after) {
  const first = !d.printers.length || (vp && d.printers[0].id === vp.id);
  const defModel = vp ? vp.model : (() => {
    const used = new Set(d.printers.map(p => p.model));
    const codes = { "X1 Carbon": "BL-P001", "X1": "BL-P002", "X1E": "C13", "P1P": "C11", "P1S": "C12", "P2S": "N7", "A1": "N2S", "A1 mini": "N1", "H2D": "O1D", "H2S": "O1S" };
    const real = d.bambu_printers.map(p => codes[p.model]).filter(c => c && !used.has(c));
    return real[0] || "BL-P001";
  })();
  modal(`<h2>${vp ? "Modifier l'imprimante virtuelle" : "Nouvelle imprimante virtuelle"}</h2>
    <div class="form-grid">
      <label class="lbl">Nom (affiché dans Orca) <input class="field" id="vd-name" value="${esc(vp ? vp.name : "")}" placeholder="ex. Vigie X1C"></label>
      <label class="lbl">Modèle <select class="field" id="vd-model">${Object.entries(d.models).map(([k, n]) => `<option value="${k}" ${k === defModel ? "selected" : ""}>${esc(n)}</option>`).join("")}</select></label>
      <label class="lbl">Imprimante cible <select class="field" id="vd-target"><option value="">Aucune (file automatique)</option>${d.bambu_printers.map(p => `<option value="${p.id}" ${vp && vp.target_printer_id === p.id ? "selected" : ""}>${esc(p.name)} · ${esc(p.model)}</option>`).join("")}</select></label>
      <label class="lbl">Adresse IP <input class="field mono" id="vd-ip" value="${esc(vp ? vp.ip : "")}" placeholder="${first ? `${esc(d.main_ip)} (adresse du serveur)` : esc(d.main_ip.replace(/\.\d+$/, ".201"))}"></label>
      <label class="lbl">Code d'accès (8 caractères) <input class="field mono" id="vd-code" value="${esc(vp ? vp.access_code : "")}" placeholder="généré automatiquement" maxlength="8"></label>
      ${vp ? `<label class="switch" style="align-self:end"><input type="checkbox" id="vd-on" ${vp.enabled !== false ? "checked" : ""}> Active</label>` : ""}
    </div>
    <p class="hint">${first ? "Laisse l'adresse vide pour utiliser celle du serveur." : "Chaque imprimante virtuelle a besoin de sa propre adresse : choisis-en une libre, en dehors de la plage DHCP de ta box."} Choisir le même modèle que la cible permet d'envoyer les fichiers tranchés avec son profil.</p>
    <div class="row"><button class="btn primary" id="vd-save">Enregistrer</button><button class="btn" id="vd-cancel">Annuler</button></div>
    <p class="err" id="vd-err" hidden></p>`, m => {
    const tgt = $("#vd-target", m);
    tgt.onchange = () => {
      const p = d.bambu_printers.find(x => x.id === +tgt.value);
      const codes = { "X1 Carbon": "BL-P001", "X1": "BL-P002", "X1E": "C13", "P1P": "C11", "P1S": "C12", "P2S": "N7", "A1": "N2S", "A1 mini": "N1", "H2D": "O1D", "H2S": "O1S" };
      if (p && codes[p.model]) $("#vd-model", m).value = codes[p.model];
      if (p && !$("#vd-name", m).value) $("#vd-name", m).value = `Vigie ${p.name}`;
    };
    if (!vp) {
      const codes = { "X1 Carbon": "BL-P001", "X1": "BL-P002", "X1E": "C13", "P1P": "C11", "P1S": "C12", "P2S": "N7", "A1": "N2S", "A1 mini": "N1", "H2D": "O1D", "H2S": "O1S" };
      const match = d.bambu_printers.find(p => codes[p.model] === defModel);
      if (match) { tgt.value = String(match.id); tgt.onchange(); }
    }
    $("#vd-cancel", m).onclick = closeModal;
    $("#vd-save", m).onclick = async () => {
      const body = { name: $("#vd-name", m).value, model: $("#vd-model", m).value, target_printer_id: tgt.value ? +tgt.value : null,
        ip: $("#vd-ip", m).value.trim(), access_code: $("#vd-code", m).value.trim() };
      if (vp) body.enabled = $("#vd-on", m).checked;
      const b = $("#vd-save", m); b.disabled = true;
      try {
        await api(vp ? `/api/vprinters/${vp.id}` : "/api/vprinters", { method: vp ? "PUT" : "POST", body });
        closeModal(); toast("Imprimante virtuelle enregistrée"); after();
      } catch (e) { const el = $("#vd-err", m); el.textContent = e.message; el.hidden = false; b.disabled = false; }
    };
  });
}
