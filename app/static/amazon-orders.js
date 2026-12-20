/* Vigie : récupère tes commandes de filament sur Amazon, depuis ton navigateur déjà connecté.
   S'utilise en favori (bouton dans Vigie → Stock → Importer des achats) ou collé dans la console du navigateur
   sur une page amazon.fr. Rien n'est envoyé ailleurs : le script fabrique un fichier CSV que tu déposes dans Vigie.
   Les pages d'Amazon changent souvent : en cas de souci, signale-le pour adapter la lecture. */
(async () => {
  const BASE = window.__VIGIE_AMAZON_BASE || location.origin;
  if (!window.__VIGIE_AMAZON_BASE && !/(^|\.)amazon\.[a-z.]+$/.test(location.hostname)) {
    alert("Ouvre d'abord amazon.fr (connecté à ton compte), puis relance « Vigie : commandes Amazon ».");
    return;
  }
  const FIL = /filament|1[.,]75\s?mm|\bPLA\b|\bPETG\b|\bABS\b|\bTPU\b|\bASA\b|\bPA-?CF\b|\bPCTG\b|bobine/i;
  const MONTHS = { janvier: 1, "février": 2, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6, juillet: 7, "août": 8, aout: 8,
    septembre: 9, octobre: 10, novembre: 11, "décembre": 12, decembre: 12, january: 1, february: 2, march: 3, april: 4,
    may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  /* ---------- petite fenêtre de suivi ---------- */
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;z-index:2147483647;right:16px;top:16px;width:360px;background:#fff;color:#182026;" +
    "border:2px solid #178a72;border-radius:10px;padding:14px;font:14px/1.4 system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.25)";
  box.innerHTML = `<b style="font-size:16px">Vigie · commandes de filament</b>
    <p style="margin:8px 0">Années à parcourir : <select id="vg-y">${[1, 2, 3, 5, 8].map(n => `<option ${n === 3 ? "selected" : ""}>${n}</option>`).join("")}</select></p>
    <button id="vg-go" style="background:#178a72;color:#fff;border:0;border-radius:6px;padding:7px 12px;cursor:pointer">Récupérer</button>
    <button id="vg-x" style="margin-left:6px;border:1px solid #ccc;background:#fff;border-radius:6px;padding:7px 12px;cursor:pointer">Fermer</button>
    <div id="vg-log" style="margin-top:10px;max-height:240px;overflow:auto;font-size:12.5px;color:#5d6a75"></div>`;
  document.body.append(box);
  const log = t => { const p = document.createElement("div"); p.textContent = t; box.querySelector("#vg-log").prepend(p); };
  box.querySelector("#vg-x").onclick = () => box.remove();
  await new Promise(r => { box.querySelector("#vg-go").onclick = r; });
  box.querySelector("#vg-go").disabled = true;

  /* Amazon chiffre le contenu des commandes dans la page et le déchiffre avec ses propres scripts
     (« Siege ») : on charge donc chaque page dans un cadre invisible, on laisse ses scripts tourner,
     puis on lit la page une fois les numéros de commande apparus. */
  const DETAIL_READY = /\d{3}-\d{7}-\d{7}|\d+[.,]\d{2}\s?€/;
  function getDoc(url, ready = /\d{3}-\d{7}-\d{7}/) {
    return new Promise((resolve, reject) => {
      const f = document.createElement("iframe");
      f.style.cssText = "position:fixed;left:-3000px;top:0;width:1280px;height:2400px;opacity:0;pointer-events:none";
      let done = false, waited = 0;
      const finish = (err, doc) => { if (done) return; done = true; clearInterval(timer); if (err) { f.remove(); reject(err); } else resolve({ doc, close: () => f.remove() }); };
      const check = () => {
        let d;
        try { d = f.contentDocument; } catch (e) { return finish(new Error("Page d'Amazon inaccessible (autre domaine).")); }
        if (!d || !d.body || d.readyState === "loading") return;
        const href = f.contentWindow.location.href;
        const body = d.body.innerText || "";
        if (/ap\/signin/.test(href) || d.querySelector("#ap_email, input[name=email]")) return finish(new Error("Amazon demande de te reconnecter : connecte-toi sur cet onglet puis relance."));
        if (/captcha/i.test(href) || d.querySelector("form[action*=validateCaptcha]")) return finish(new Error("Amazon affiche un contrôle anti-robot : ouvre une page de commandes à la main, réponds-y, puis relance."));
        if (ready.test(body)) return setTimeout(() => finish(null, d), 600);          /* contenu déchiffré */
        if (waited > 20000 || (waited > 6000 && /Aucune commande|no orders|n'avez passé aucune/i.test(body))) finish(null, d);
      };
      const timer = setInterval(() => { waited += 300; check(); }, 300);
      f.src = url;
      document.body.append(f);
    });
  }
  /* Texte d'un bloc, avec un espace entre chaque morceau (sinon « COMMANDE402-… » se colle). */
  const text = el => {
    if (!el) return "";
    const w = (el.ownerDocument || document).createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: n => /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(n.parentNode && n.parentNode.nodeName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
    const parts = [];
    while (w.nextNode()) parts.push(w.currentNode.nodeValue);
    return parts.join(" ").replace(/\s+/g, " ").trim();
  };
  function isoDate(t) {
    let m = t.match(/(\d{1,2})\s+([a-zéûè]+)\.?\s+(\d{4})/i);
    if (m && MONTHS[m[2].toLowerCase()]) return `${m[3]}-${String(MONTHS[m[2].toLowerCase()]).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    m = t.match(/([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/);
    if (m && MONTHS[m[1].toLowerCase()]) return `${m[3]}-${String(MONTHS[m[1].toLowerCase()]).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
    return "";
  }
  const asinOf = href => ((href || "").match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})|[?&]asin=([A-Z0-9]{10})/i) || []).slice(1).find(Boolean) || "";
  const TITLE_SEL = ".yohtmlc-product-title, [class*='product-title'], [data-component='itemTitle'], .a-truncate-full, .od-item-view-title";
  /* Articles d'un bloc : liens produit (texte du lien ou texte alternatif de l'image), puis zones de titre. */
  function itemsIn(root) {
    const seen = new Map();
    const add = (asin, t, link) => {
      t = (t || "").replace(/\s+/g, " ").trim();
      if (t.length < 8) return;
      const key = asin || t.toLowerCase().slice(0, 60);
      if (!seen.has(key) || t.length > seen.get(key).title.length) seen.set(key, { asin, title: t, link });
    };
    root.querySelectorAll("a[href]").forEach(a => {
      const asin = asinOf(a.getAttribute("href"));
      if (!asin) return;
      add(asin, text(a) || (a.querySelector("img") || {}).alt || a.getAttribute("title") || a.getAttribute("aria-label"), a);
    });
    root.querySelectorAll(TITLE_SEL).forEach(el => {
      const a = el.closest("a[href]") || el.querySelector("a[href]");
      const asin = a ? asinOf(a.getAttribute("href")) : "";
      if (!asin) add("", text(el), a || el);
    });
    root.querySelectorAll("img[alt]").forEach(img => {
      if (img.closest("a[href]")) return;
      if (img.alt.length > 20) add("", img.alt, img);
    });
    return [...seen.values()];
  }
  /* Bloc d'un article : on remonte jusqu'à un parent qui contient un prix, sans englober les autres articles. */
  function itemBlock(a, all, root) {
    let el = a, prev = a;
    for (let i = 0; i < 8 && el.parentElement && el !== root; i++) {
      el = el.parentElement;
      if (all.some(x => x.link !== a && el.contains(x.link))) return prev;   /* on engloberait un autre article */
      prev = el;
      if (/\d+[.,]\d{2}\s?(€|EUR)|(€|EUR)\s?\d+[.,]\d{2}/.test(text(el))) return el;
    }
    return prev;
  }
  const priceIn = t => { const m = t.match(/(\d+(?:[  .]\d{3})*[.,]\d{2})\s?(?:€|EUR)|(?:€|EUR)\s?(\d+[.,]\d{2})/); return m ? (m[1] || m[2]).replace(/[  .](?=\d{3})/g, "").replace(",", ".") : ""; };
  const qtyIn = (t, block) => {
    const badge = block && block.querySelector(".product-image__qty, .item-view-qty, .od-item-view-qty");
    const m = (badge ? text(badge) : "").match(/\d+/) || t.match(/(?:Quantité|Qté|Qty|Quantity)\s*:?\s*(\d+)/i);
    return m ? +(m[1] || m[0]) : 1;
  };

  const rows = [];
  const diag = { cards: 0, noId: 0, items: 0, empty: 0, titles: [], sample: "", pages: [] };
  const years = +box.querySelector("#vg-y").value;
  const now = new Date().getFullYear();
  let legacy = false;
  try {
    for (let y = now; y > now - years; y--) {
      for (let start = 0; start < 1000; start += 10) {
        const url = legacy ? `${BASE}/gp/your-account/order-history?orderFilter=year-${y}&startIndex=${start}`
          : `${BASE}/your-orders/orders?timeFilter=year-${y}&startIndex=${start}`;
        const page = await getDoc(url);
        const doc = page.doc;
        if (diag.pages.length < 2) diag.pages.push(url.replace(BASE, "") + " → " + (doc.title || "").slice(0, 40));
        let cards = [...doc.querySelectorAll(".order-card, .js-order-card")];
        if (!cards.length && !legacy && y === now && start === 0) {
          page.close(); legacy = true; start -= 10; continue;           /* ancienne présentation des pages de commandes */
        }
        if (!cards.length) cards = [...doc.querySelectorAll(".order")];
        if (!cards.length) { page.close(); break; }
        log(`${y} · commandes ${start + 1} à ${start + cards.length}…`);
        for (const card of cards) {
          const t = text(card);
          const id = (t.match(/(?<!\d)\d{3}-\d{7}-\d{7}(?!\d)/) || [])[0]
            || (card.innerHTML.match(/orderI[dD]=(\d{3}-\d{7}-\d{7})/) || [])[1];
          diag.cards++;
          if (!id) { diag.noId++; if (!diag.sample) diag.sample = t.slice(0, 160); continue; }
          let items = itemsIn(card);
          diag.items += items.length;
          if (!items.length) {
            /* Rien de lisible dans la liste : on ouvre le détail de la commande. */
            diag.empty++;
            try { const pg = await getDoc(`${BASE}/gp/your-account/order-details?orderID=${id}`, DETAIL_READY); items = itemsIn(pg.doc); pg.close(); } catch (e) { /* ignoré */ }
          }
          items.forEach(it => { if (diag.titles.length < 6) diag.titles.push(it.title.slice(0, 50)); });
          const fil = items.filter(it => FIL.test(it.title));
          if (!fil.length) continue;
          const date = isoDate(t);
          const status = /annulée|cancelled/i.test(t) ? "Cancelled" : "Closed";
          /* Prix et quantités : page de détail de la commande. */
          let details = null, detPage = null;
          try { detPage = await getDoc(`${BASE}/gp/your-account/order-details?orderID=${id}`, DETAIL_READY); details = detPage.doc; } catch (e) { log(`détail ${id} indisponible`); }
          const dItems = details ? itemsIn(details) : [];
          for (const it of fil) {
            const d = dItems.find(x => (it.asin && x.asin === it.asin) || x.title.toLowerCase().slice(0, 40) === it.title.toLowerCase().slice(0, 40));
            const block = d ? itemBlock(d.link, dItems, details.body) : it.link ? itemBlock(it.link, itemsIn(card), card) : card;
            if (!it.asin && d) it.asin = d.asin;
            const bt = text(block);
            rows.push({ id, date, asin: it.asin, title: (d && d.title.length > it.title.length) ? d.title : it.title,
              price: priceIn(bt), qty: qtyIn(bt, block), status });
            log(`✓ ${it.title.slice(0, 70)}`);
          }
          if (detPage) detPage.close();
        }
        page.close();
        if (cards.length < 10) break;
        await sleep(700);
      }
    }
  } catch (e) {
    log("Arrêt : " + e.message);
    if (!rows.length) { alert(e.message); return; }
  }
  if (!rows.length) {
    log("Aucune commande de filament trouvée sur la période.");
    const report = `Vigie Amazon ${location.hostname} · cartes ${diag.cards} · sans n° ${diag.noId} · articles ${diag.items} · cartes vides ${diag.empty}\n` +
      `pages : ${diag.pages.join(" | ")}\ntitres vus : ${diag.titles.join(" | ") || "aucun"}\n` +
      (diag.sample ? `exemple sans n° : ${diag.sample}` : "");
    const ta = document.createElement("textarea");
    ta.value = report; ta.readOnly = true; ta.rows = 6;
    ta.style.cssText = "width:100%;margin-top:8px;font:11px monospace";
    box.append("Diagnostic à copier pour Vigie :", ta);
    ta.select();
    return;
  }
  const q = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const csv = ["Website,Order ID,Order Date,Unit Price,Quantity,ASIN,Order Status,Product Name",
    ...rows.map(r => [location.hostname, r.id, r.date, r.price, r.qty, r.asin, r.status, r.title].map(q).join(","))].join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv" }));
  a.download = `vigie-amazon-filaments-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.append(a); a.click(); a.remove();
  log(`Terminé : ${rows.length} article(s) de filament. Fichier téléchargé → dépose-le dans Vigie (Stock → Importer des achats).`);
})();
