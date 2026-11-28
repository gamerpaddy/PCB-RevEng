/* ===== fpdialog.js — footprint selector dialog (categories, params, preview) ===== */
"use strict";

const FPD = { catId: "dip", params: {}, editComp: null, paramCache: {}, fieldCache: {} };

/* the dialog's text fields, cached PER CATEGORY (value/part/kicad/ref/symbol travel
   with the footprint category instead of leaking from one category into the next) */
function fpFields(){
  return { value: $("#fp-value").value, part: $("#fp-part").value,
           kicad: $("#fp-kicad").value, ref: $("#fp-ref").value, sym: FPD.symOverride,
           allowLink: !!$("#fp-allowlink")?.checked };
}
function fpSetFields(f){
  f = f || {};
  $("#fp-value").value = f.value || "";
  $("#fp-part").value  = f.part  || "";
  $("#fp-kicad").value = f.kicad || "";
  $("#fp-ref").value   = f.ref   || "";
  FPD.symOverride = f.sym || "auto";
  const al = $("#fp-allowlink"); if (al) al.checked = !!f.allowLink;
}

/* remember the last category + per-category params/fields across opens */
function fpSaveLast(){
  try {
    FPD.fieldCache[FPD.catId] = fpFields();
    FPD.paramCache[FPD.catId] = {...FPD.params};
    localStorage.setItem("pcbreveng.fpLast", JSON.stringify({
      catId: FPD.catId, params: FPD.params, fields: FPD.fieldCache
    }));
  } catch(e){}
}
function fpLoadLast(){
  try { return JSON.parse(localStorage.getItem("pcbreveng.fpLast") || "null"); } catch(e){ return null; }
}

UI.openFootprintDialog = (editComp, forceCat) => {
  FPD.editComp = editComp || null;
  FPD.symOverride = editComp ? (editComp.symOverride || "auto") : "auto";
  // wire the schematic-symbol picker once (the <select> is static; its options are rebuilt)
  if (!FPD._symWired){
    const s = $("#fp-sym");
    if (s){ s.addEventListener("change", e => { FPD.symOverride = e.target.value; }); FPD._symWired = true; }
  }
  const dlg = $("#fp-dialog");
  if (editComp){
    FPD.catId = editComp.fpId;
    FPD.params = {...editComp.fpParams};
    $("#fp-ref").value = editComp.ref;
    $("#fp-value").value = editComp.value;
    $("#fp-part").value = editComp.part;
    $("#fp-kicad").value = editComp.kicad;
    $("#fp-allowlink").checked = !!editComp.allowLink;
    $("#fp-ok").textContent = "Apply to " + editComp.ref;
  } else {
    // restore the last-used category, its params and the per-category text fields
    const last = fpLoadLast();
    if (last){
      if (last.fields) FPD.fieldCache = last.fields;
      else if (last.value || last.part || last.kicad)   // migrate the old single-set format
        FPD.fieldCache[last.catId] = { value: last.value, part: last.part, kicad: last.kicad };
      if (getFootprintDef(last.catId)){
        FPD.catId = last.catId;
        FPD.params = {...last.params};
      }
    }
    // asked for a specific category (e.g. hold C + click → "customfp"): jump straight to it
    if (forceCat && getFootprintDef(forceCat) && forceCat !== FPD.catId){
      FPD.paramCache[FPD.catId] = {...FPD.params};
      FPD.catId = forceCat;
      FPD.params = FPD.paramCache[forceCat] ? {...FPD.paramCache[forceCat]} : {};
    }
    fpSetFields(FPD.fieldCache[FPD.catId]);
    $("#fp-ref").value = ""; // auto-numbered, increments per placement
    $("#fp-ok").textContent = "Place (click on board)";
  }
  wireFpSearchBox();
  FPD.query = ""; $("#fp-search").value = "";
  buildFpCats();
  buildFpParams();
  dlg.showModal();
  // Options → "Footprint search focus": off (default) keeps focus on the category list so the
  // 1–9 hotkeys work; on opens with the search box focused (typing goes into it, so the digit
  // hotkeys type instead — Esc leaves the box). Ctrl+F focuses it either way.
  const autoFocus = UI.fpSearchAutoFocus();
  if (!autoFocus){ $("#fp-cats button.active")?.focus(); }
  else $("#fp-search").focus();
  // Opened from a pointerdown (Shift-click on the board) or a key press: the browser's own
  // default action for that same event (mousedown focus handling) lands AFTER this runs and
  // pulls focus off the box — so re-assert once the event has finished, unless the user (or
  // the LCSC lookup) has already put focus on another control inside the dialog.
  const refocus = () => {
    if (!dlg.open) return;
    const a = document.activeElement;
    if (!a || a === document.body || a === dlg || !dlg.contains(a))
      (forceCat === "customfp" && $("#lcsc-id") || $("#fp-search")).focus();
  };
  if (autoFocus){
    setTimeout(refocus, 0);
    requestAnimationFrame(() => requestAnimationFrame(refocus));
    setTimeout(refocus, 120);
  }
  if (forceCat === "customfp") $("#lcsc-id")?.focus();   // LCSC lookup box (when enabled): ready to type a C-number
  // the preview canvas can only measure its (flex-sized) box once the dialog is
  // actually laid out — redraw now so the first open isn't squished/low-res
  drawFpPreview();
};

/* ---- search box: matches category names, select-param options (0603, SOT-323, 7.62…),
   plus the quick-add parser's package tokens (soic16, sot-23-5, qfn32, 2x5, to220…) ---- */
function fpSearchResults(query){
  const toks = (query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!toks.length) return [];
  const out = [], seen = new Set();
  const push = (r) => {
    const key = r.fpId + JSON.stringify(r.params);
    if (seen.has(key)) return;
    seen.add(key);
    const g = generateFootprint(r.fpId, r.params);
    if (!g) return;
    r.title = g.label; r.sub = getFootprintDef(r.fpId).name;
    out.push(r);
  };
  // 1) the quick-add parser: first token naming a package, the rest as modifiers
  if (typeof qaMatchFootprint === "function"){
    for (let i = 0; i < toks.length; i++){
      let hit = null;
      try { hit = qaMatchFootprint(toks[i]); } catch(e){}
      if (!hit || !getFootprintDef(hit.fpId)) continue;
      const fp = { fpId: hit.fpId, params: { ...hit.params } };
      toks.forEach((t, j) => { if (j !== i){ try { qaApplyModifier(fp, t); } catch(e){} } });
      push({ fpId: fp.fpId, params: fp.params });
      break;
    }
  }
  // 2) category names + their select options; bare numbers / "16pin" set the pin count
  for (const def of Footprints.catalog){
    const hay = (def.name + " " + def.id).toLowerCase();
    const params = {};
    let hits = 0, ok = true;
    for (const t of toks){
      if (hay.includes(t)){ hits++; continue; }
      const pm = /^(\d+)(?:p|pin|pins|way|ways)?$/.exec(t);
      const pinsPrm = def.params.find(p => p.key === "pins");
      if (pm && pinsPrm){ params.pins = pinsPrm.type === "select" ? pm[1] : +pm[1]; continue; }
      let found = false;
      for (const prm of def.params){
        if (prm.type !== "select") continue;
        const opt = prm.options.find(o => String(o).toLowerCase() === t) || prm.options.find(o => String(o).toLowerCase().includes(t));
        if (opt !== undefined){ params[prm.key] = opt; found = true; hits++; break; }
      }
      if (!found){ ok = false; break; }
    }
    if (ok && hits) push({ fpId: def.id, params });
    if (out.length >= 30) break;
  }
  return out;
}

function fpApplySearchResult(r){
  FPD.paramCache[FPD.catId] = { ...FPD.params };
  if (!FPD.editComp) FPD.fieldCache[FPD.catId] = fpFields();
  const switching = r.fpId !== FPD.catId;
  FPD.catId = r.fpId;
  FPD.params = { ...(FPD.paramCache[r.fpId] || {}), ...r.params };
  if (switching && !FPD.editComp) fpSetFields(FPD.fieldCache[r.fpId]);
  $("#fp-search").value = ""; FPD.query = "";
  buildFpCats(); buildFpParams();
}

function buildFpSearchResults(box){
  const res = fpSearchResults(FPD.query);
  FPD.results = res;
  if (!res.length){
    const d = document.createElement("div");
    d.className = "panel-hint"; d.textContent = "No footprint matches “" + FPD.query + "”";
    box.appendChild(d);
    return;
  }
  res.forEach((r, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.classList.toggle("active", i === 0);
    b.innerHTML = `<span>${escAttr(r.title)}</span><br><span style="font-size:10px;opacity:.7">${escAttr(r.sub)}</span>`;
    b.addEventListener("click", () => fpApplySearchResult(r));
    box.appendChild(b);
  });
}

function wireFpSearchBox(){
  const inp = $("#fp-search");
  if (!inp || inp._wired) return;
  inp._wired = true;
  inp.addEventListener("input", () => { FPD.query = inp.value; buildFpCats(); });
  inp.addEventListener("keydown", e => {
    if (e.key === "Enter"){
      e.preventDefault(); e.stopPropagation();           // don't let Enter "Place" the part from here
      const r = FPD.results && FPD.results[0];
      if (FPD.query && r) fpApplySearchResult(r);
    } else if (e.key === "Escape"){
      // first Esc just leaves the box (focus → category list, text stays); a second Esc then closes the dialog
      e.preventDefault(); e.stopPropagation();
      ($("#fp-cats button.active") || $("#fp-cats button") || $("#fp-dialog")).focus();
    }
  });
  // document-level + capture so it wins over the browser's find bar and any other handler,
  // whatever has focus; matches the physical F key (works with Caps Lock / other layouts)
  document.addEventListener("keydown", e => {
    if (!$("#fp-dialog").open) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.code === "KeyF" || (e.key || "").toLowerCase() === "f")){
      e.preventDefault(); e.stopPropagation();
      inp.focus(); inp.select();
    }
  }, true);
}

function buildFpCats(){
  const box = $("#fp-cats");
  box.innerHTML = "";   // (destroys the focused button → focus would fall to <body> and the dialog would stop getting keys)
  if (FPD.query && FPD.query.trim()) buildFpSearchResults(box); else buildFpCatButtons(box);
  // put keyboard focus back on the list after a rebuild so the 1–9 hotkeys keep working
  // (never steal it from the search box / another field the user is typing in)
  const dlg = $("#fp-dialog");
  if (dlg && dlg.open){
    const a = document.activeElement;
    if (!a || a === document.body || a === dlg || (a !== $("#fp-search") && !dlg.contains(a)))
      (box.querySelector("button.active") || box.querySelector("button"))?.focus({ preventScroll: true });
  }
}

function buildFpCatButtons(box){
  Footprints.catalog.forEach((def, i) => {
    const b = document.createElement("button");
    // quick-select keys: 1–9 first nine, Shift+1–9 next nine, Ctrl+1–9 the rest
    const key = i < 9 ? String(i+1) : i < 18 ? "⇧" + (i-8) : i < 27 ? "^" + (i-17) : "";
    b.innerHTML = (key ? `<kbd class="catkey">${key}</kbd>` : "") + escAttr(def.name);
    b.classList.toggle("active", def.id === FPD.catId);
    b.addEventListener("click", ()=>{ selectFpCat(def.id); });
    box.appendChild(b);
  });
  // keep the selected category visible (e.g. when picked via number-key hotkey)
  box.querySelector("button.active")?.scrollIntoView({ block: "nearest" });
}

/* pick a footprint category by id (shared by click + number-key shortcuts) */
function selectFpCat(id){
  if (!getFootprintDef(id)) return;
  if (id === FPD.catId){                               // same category: just end an active search
    if (FPD.query){ FPD.query = ""; $("#fp-search").value = ""; buildFpCats(); }
    return;
  }
  // remember the params AND text fields (value/part/kicad/ref/symbol) of the category
  // we're leaving, restore those of the one we enter — every setting is per category
  FPD.paramCache[FPD.catId] = {...FPD.params};
  if (!FPD.editComp) FPD.fieldCache[FPD.catId] = fpFields();
  FPD.catId = id;
  FPD.params = FPD.paramCache[id] ? {...FPD.paramCache[id]} : {};
  if (!FPD.editComp) fpSetFields(FPD.fieldCache[id]);
  FPD.query = ""; { const sb = $("#fp-search"); if (sb) sb.value = ""; }   // a hotkey / click on a category ends any search
  buildFpCats(); buildFpParams();
}

/* keyboard category shortcuts while the footprint dialog is open:
   1–9 → first nine, Shift+1–9 → next nine, Ctrl+1–9 → the rest */
function fpDialogKey(e){
  // Enter (from anywhere, including the text fields) = activate the Place / Apply button
  if (e.key === "Enter" && !e.altKey && !e.ctrlKey && !e.metaKey){
    e.preventDefault();
    UI.confirmFootprint();
    return;
  }
  if (e.altKey || e.metaKey) return;
  if (e.ctrlKey && e.shiftKey) return; // reserve combined modifiers
  // don't steal digits the user is typing into ref/value/part/kicad fields
  const t = e.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA")) return;
  // key off the physical digit (e.code), not e.key — with Shift held, e.key is the
  // shifted symbol (!, /, …), which also triggers Firefox's "/" quick-find
  const m = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
  if (!m) return;
  const base = e.ctrlKey ? 18 : e.shiftKey ? 9 : 0;
  const def = Footprints.catalog[base + (+m[1] - 1)];
  if (!def) return;
  e.preventDefault(); // note: Ctrl+1–9 is Firefox's tab-switch and may not be suppressible
  selectFpCat(def.id);
}

function buildFpParams(){
  const def = getFootprintDef(FPD.catId);
  const box = $("#fp-params");
  box.innerHTML = "";
  // custom parts can be flagged as connectors so the Page Linker is offered despite a U/R/C… ref
  $("#fp-link-row").style.display = FPD.catId === "customfp" ? "flex" : "none";
  const read = (prm, inp) => prm.type === "bool" ? inp.checked
                           : prm.type === "int" ? (parseInt(inp.value,10)||prm.def)
                           : inp.value;
  for (const prm of def.params){
    // a param may hide itself based on the others (e.g. Hole Ø only when Through-hole is on)
    if (prm.showIf && !prm.showIf(FPD.params)) continue;
    const label = document.createElement("label");
    let inp;
    if (prm.type === "select"){
      label.textContent = prm.label;
      inp = document.createElement("select");
      for (const o of prm.options){
        const opt = document.createElement("option");
        opt.value = o; opt.textContent = o;
        inp.appendChild(opt);
      }
      inp.value = FPD.params[prm.key] !== undefined ? FPD.params[prm.key] : prm.def;
    } else if (prm.type === "bool"){
      label.classList.add("fp-check");
      inp = document.createElement("input");
      inp.type = "checkbox";
      inp.checked = FPD.params[prm.key] !== undefined ? !!FPD.params[prm.key] : !!prm.def;
      label.appendChild(inp);
      label.appendChild(document.createTextNode(" " + prm.label));
    } else {
      label.textContent = prm.label;
      inp = document.createElement("input");
      inp.type = "number"; inp.min = prm.min; inp.max = prm.max; inp.step = prm.step;
      inp.value = FPD.params[prm.key] !== undefined ? FPD.params[prm.key] : prm.def;
    }
    const evt = prm.type === "bool" ? "change" : "input";
    // `rebuilds` params (e.g. the THT toggle) re-render the whole panel so dependent
    // fields (Hole Ø) appear/disappear; others just redraw the preview
    inp.addEventListener(evt, ()=>{ FPD.params[prm.key] = read(prm, inp); if (prm.rebuilds) buildFpParams(); else drawFpPreview(); });
    if (prm.type !== "bool") label.appendChild(inp);
    box.appendChild(label);
    FPD.params[prm.key] = read(prm, inp);
  }
  // universal SMD pad tuning — scale every pad, and stretch pads along their length
  // (radially outward). Hidden for THT footprints, where it has no effect.
  // a single-pad test point sizes itself straight from its diameter field (like a via),
  // so the scale/length pad-tuning multipliers don't apply to it
  const probe = generateFootprint(FPD.catId, FPD.params);
  if (isSmdFootprint(probe) && FPD.catId !== "pad1"){
    const grp = document.createElement("div");
    grp.className = "fp-pad-tune";
    grp.innerHTML = `<div class="fp-pad-tune-h">SMD pad tuning</div>`;
    const mk = (key, text, def) => {
      const label = document.createElement("label");
      label.textContent = text;
      const inp = document.createElement("input");
      inp.type = "number"; inp.min = "0.3"; inp.max = "4"; inp.step = "0.05";
      inp.value = FPD.params[key] !== undefined ? FPD.params[key] : def;
      inp.addEventListener("input", ()=>{
        const v = parseFloat(inp.value); FPD.params[key] = (isFinite(v) && v > 0) ? v : def; drawFpPreview();
      });
      label.appendChild(inp);
      grp.appendChild(label);
      if (FPD.params[key] === undefined) FPD.params[key] = def;
    };
    mk("padScale", "Pad scale ×", 1);
    mk("padLen",   "Pad length ×", 1);
    box.appendChild(grp);
  }

  // Custom (imported) category: import .kicad_mod files + manage the stored list
  if (FPD.catId === "customfp"){
    const grp = document.createElement("div");
    grp.className = "fp-custom-box";
    const imp = document.createElement("button");
    imp.type = "button"; imp.textContent = "Import .kicad_mod…";
    imp.title = "Import KiCad footprint files — they are retained in this browser and searchable in quick-add as custom:<name>";
    imp.addEventListener("click", () => $("#file-customfp").click());
    grp.appendChild(imp);
    // LCSC / JLC part crawler (experimental, Options → 🔬 Experimental)
    if (typeof LCSC !== "undefined" && LCSC.enabled()){
      const lb = document.createElement("div");
      lb.className = "fp-custom-row";
      lb.style.cssText = "flex-direction:column;align-items:stretch;gap:4px;margin:6px 0;padding:6px;border:1px solid #223a3a;border-radius:5px";
      const lt = document.createElement("div");
      lt.className = "panel-hint"; lt.style.color = "#4ac0c0";
      lt.textContent = "🔍 LCSC / JLC lookup (experimental) — part number:";
      const li = document.createElement("input");
      li.type = "text"; li.id = "lcsc-id"; li.placeholder = "e.g. C25804"; li.style.cssText = "width:100%;box-sizing:border-box";
      const lg = document.createElement("button");
      lg.type = "button"; lg.id = "lcsc-go"; lg.textContent = "Fetch footprint + details";
      const ls = document.createElement("span"); ls.className = "panel-hint"; ls.id = "lcsc-status";
      const doFetch = async () => {
        ls.textContent = "Fetching…";
        try {
          const part = await LCSC.fetchPart(li.value);
          const entry = LCSC.importFootprint(part);
          if (part.value && !$("#fp-value").value) $("#fp-value").value = part.value;
          if (part.mpn) $("#fp-part").value = part.mpn;
          if (!entry){ ls.textContent = "⚠ " + LCSC.summary(part) + " — no footprint found"; return; }
          FPD.params.name = entry.name; buildFpParams();
          const st = $("#lcsc-status"); if (st) st.textContent = "✓ " + LCSC.summary(part) + " — " + entry.pins.length + " pads";
        } catch(err){ ls.textContent = "⚠ " + err.message; }
      };
      lg.addEventListener("click", doFetch);
      li.addEventListener("keydown", (e) => { if (e.key === "Enter"){ e.preventDefault(); e.stopPropagation(); doFetch(); } });
      const lt2 = document.createElement("button");
      lt2.type = "button"; lt2.textContent = "Test proxy"; lt2.title = "Check the proxy works — no part number needed";
      lt2.addEventListener("click", async () => {
        lt2.disabled = true; ls.textContent = "Testing proxy…";
        const r = await LCSC.testProxy();
        lt2.disabled = false; ls.textContent = (r.ok ? "✓ " : "⚠ ") + r.msg;
      });
      lb.appendChild(lt); lb.appendChild(li); lb.appendChild(lg); lb.appendChild(lt2); lb.appendChild(ls);
      grp.appendChild(lb);
    }
    // AI footprint maker (experimental) — describe a part, get a generated .kicad_mod
    if (typeof AI !== "undefined" && AI.enabled("footprint")){
      const aiBox = document.createElement("div");
      aiBox.className = "fp-custom-row";
      aiBox.style.cssText = "flex-direction:column;align-items:stretch;gap:4px;margin:6px 0;padding:6px;border:1px solid #3a2f22;border-radius:5px";
      const lbl = document.createElement("div");
      lbl.className = "panel-hint"; lbl.style.color = "#e0a94a";
      lbl.textContent = "🤖 AI footprint maker (very experimental) — describe the part:";
      const ta = document.createElement("input");
      ta.type = "text"; ta.placeholder = "e.g. USB-C SMD 629722000214";
      ta.style.cssText = "width:100%;box-sizing:border-box";
      const go = document.createElement("button");
      go.type = "button"; go.textContent = "Generate footprint";
      const st = document.createElement("span"); st.className = "panel-hint";
      go.addEventListener("click", async () => {
        const prompt = ta.value.trim();
        if (!prompt){ st.textContent = "Type a description first"; return; }
        st.textContent = "Generating…";
        try {
          const mod = await AI.makeFootprint(prompt);
          const nm = (prompt.replace(/[^\w -]+/g, "").trim().slice(0, 40) || "AI part");
          const entry = CustomFPs.importKicadMod(nm + ".kicad_mod", mod);
          if (entry){ FPD.params.name = entry.name; st.textContent = "✓ " + entry.name + " (" + entry.pins.length + " pads)"; buildFpParams(); }
          else st.textContent = "⚠ Generated text had no pads";
        } catch(err){ st.textContent = "⚠ " + err.message; }
      });
      aiBox.appendChild(lbl); aiBox.appendChild(ta); aiBox.appendChild(go); aiBox.appendChild(st);
      grp.appendChild(aiBox);
    }
    for (const f of CustomFPs.list()){
      const row = document.createElement("div");
      row.className = "fp-custom-row";
      const b = document.createElement("button");
      b.type = "button"; b.textContent = f.name; b.title = "Select " + f.name;
      b.classList.toggle("active", FPD.params.name === f.name);
      b.addEventListener("click", () => { FPD.params.name = f.name; buildFpParams(); });
      const del = document.createElement("button");
      del.type = "button"; del.textContent = "✕"; del.className = "fp-custom-del";
      const used = CustomFPs.usedBy(f.name).length;
      del.title = used ? "In use by " + used + " placed part" + (used>1?"s":"") + " — can't delete" : "Delete this custom footprint";
      del.addEventListener("click", () => { if (CustomFPs.remove(f.name)){ UI.toast("Deleted custom footprint " + f.name); buildFpParams(); } });
      row.appendChild(b); row.appendChild(del);
      grp.appendChild(row);
    }
    if (!CustomFPs.list().length){
      const hint = document.createElement("div");
      hint.className = "panel-hint";
      hint.textContent = "No custom footprints yet — import KiCad .kicad_mod files. Quick-add finds them via custom:<name>.";
      grp.appendChild(hint);
    }
    box.appendChild(grp);
  }

  // Freestyle: quick-select from the freestyle parts already placed on the board —
  // clicking copies that part's pad layout into the params (place a twin)
  if (FPD.catId === "free"){
    const placed = State.components.filter(c => c.fpId === "free" && c.fpParams && (c.fpParams.pinList || []).length);
    if (placed.length){
      const grp = document.createElement("div");
      grp.className = "fp-custom-box";
      const h = document.createElement("div");
      h.className = "fp-pad-tune-h"; h.textContent = "Placed freestyle parts";
      grp.appendChild(h);
      for (const c of placed.slice(0, 30)){
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = c.ref + " · " + (c.fpParams.pinList.length) + " pads" + (c.value ? " · " + c.value : "");
        b.title = "Copy " + c.ref + "'s pad layout as the new part";
        b.addEventListener("click", () => {
          FPD.params = { w: c.fpParams.w, h: c.fpParams.h, pinList: JSON.parse(JSON.stringify(c.fpParams.pinList)) };
          $("#fp-value").value = c.value || ""; $("#fp-part").value = c.part || ""; $("#fp-kicad").value = c.kicad || "";
          buildFpParams();
        });
        grp.appendChild(b);
      }
      box.appendChild(grp);
    }
  }

  // R/C/L chip: spell out the modifier-click → refdes mapping right in the dialog
  if (FPD.catId === "chip2"){
    const note = document.createElement("div");
    note.className = "fp-rcl-note";
    note.innerHTML = "Reference set by how you click the board:" +
      "<span><b>click</b> = R</span><span><kbd>Shift</kbd>+click = C</span><span><kbd>Ctrl</kbd>+click = L</span>";
    box.appendChild(note);
  }
  drawFpPreview();
}

function drawFpPreview(){
  const fp = generateFootprint(FPD.catId, FPD.params);
  const cv = $("#fp-preview"), ctx = cv.getContext("2d");
  // match the drawing buffer to the (flex-sized) CSS box so the preview stays crisp
  // and uses the enlarged dialog's space; fall back to the attribute size pre-layout
  const cssW = Math.round(cv.clientWidth), cssH = Math.round(cv.clientHeight);
  if (cssW > 0 && cv.width  !== cssW) cv.width  = cssW;
  if (cssH > 0 && cv.height !== cssH) cv.height = cssH;
  ctx.clearRect(0,0,cv.width,cv.height);
  if (!fp) return;
  let ext = Math.max(fp.body.w, fp.body.h)/2;
  for (const p of fp.pins) ext = Math.max(ext, Math.hypot(p.xmm,p.ymm)+Math.max(p.w,p.h));
  const s = Math.min(cv.width, cv.height) / (ext*2.4);
  const cx = cv.width/2, cy = cv.height/2;

  // grid: 1 mm lines (mm mode) or 50 mil lines (mil mode), bolder every 5th
  const mil = UI.unit() === "mil";
  const gridMm = mil ? 50*0.0254 : 1;   // 50 mil ≈ 1.27 mm
  const step = s * gridMm;
  ctx.lineWidth = 1;
  const nx = Math.ceil(cv.width/2/step), ny = Math.ceil(cv.height/2/step);
  for (let i=-Math.max(nx,ny); i<=Math.max(nx,ny); i++){
    const major = (i % 5 === 0);
    ctx.strokeStyle = major ? "#2c3540" : "#1c222b";
    ctx.beginPath(); ctx.moveTo(cx+i*step, 0); ctx.lineTo(cx+i*step, cv.height); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, cy+i*step); ctx.lineTo(cv.width, cy+i*step); ctx.stroke();
  }
  // axes
  ctx.strokeStyle = "#3a4654";
  ctx.beginPath(); ctx.moveTo(cx,0); ctx.lineTo(cx,cv.height); ctx.moveTo(0,cy); ctx.lineTo(cv.width,cy); ctx.stroke();

  ctx.save();
  ctx.translate(cx, cy);
  drawFootprintShape(ctx, fp, s, {});
  ctx.restore();
  ctx.fillStyle = "#8b96a5"; ctx.font = "11px Segoe UI";
  ctx.fillText(fp.label + " · " + fp.pins.length + " pins · grid " + (mil ? "50 mil" : "1 mm"), 6, cv.height-6);
  ctx.fillText(mil
    ? (fp.body.w/0.0254).toFixed(0) + "×" + (fp.body.h/0.0254).toFixed(0) + " mil"
    : fp.body.w.toFixed(1) + "×" + fp.body.h.toFixed(1) + " mm", 6, 14);
  $("#fp-kicad").placeholder = fp.kicad || "lib:name";
  buildFpSymRow(fp);
}

/* populate the "Schematic symbol" picker from the current footprint's pin count — the symbol
   options depend on how many pins the (live) footprint has, so it rebuilds on every change.
   Hidden when no symbol fits the pin count. */
function buildFpSymRow(fp){
  const row = $("#fp-sym-row"), sel = $("#fp-sym");
  if (!row || !sel) return;
  const n = fp ? fp.pins.length : 0;
  const kinds = symKindsForPinCount(n);
  if (!kinds.length){ row.style.display = "none"; return; }
  const cur = FPD.symOverride || "auto";
  sel.innerHTML = [`<option value="auto"${cur==="auto"?" selected":""}>Auto (detect)</option>`]
    .concat(kinds.map(k => `<option value="${k}"${cur===k?" selected":""}>${SYM_LABELS[k]}</option>`))
    .concat(`<option value="conn"${cur==="conn"?" selected":""}>Connector (pin slits)</option>`)
    .concat(`<option value="box"${cur==="box"?" selected":""}>Box / IC (generic)</option>`)
    .join("");
  row.style.display = "";
}

/* custom-footprint import file input (Custom category's Import… button) */
window.addEventListener("DOMContentLoaded", () => {
  const inp = $("#file-customfp");
  if (!inp) return;
  inp.addEventListener("change", async () => {
    let last = null, n = 0;
    for (const f of inp.files){
      try {
        const entry = CustomFPs.importKicadMod(f.name, await f.text());
        if (entry){ last = entry; n++; }
      } catch(e){ UI.toast("Could not read " + f.name); }
    }
    inp.value = "";
    if (!n) return;
    UI.toast("Imported " + n + " custom footprint" + (n>1?"s":"") + " — quick-add: custom:" + last.name);
    if ($("#fp-dialog").open && FPD.catId === "customfp"){ FPD.params.name = last.name; buildFpParams(); }
  });
});

UI.confirmFootprint = () => {
  const fp = generateFootprint(FPD.catId, FPD.params);
  if (!fp) return;
  // "auto" (or unset) → no override; a concrete kind / "box" is stored on the component
  const symOv = (!FPD.symOverride || FPD.symOverride === "auto") ? null : FPD.symOverride;
  const vals = {
    fpId: FPD.catId, fpParams: {...fp.params},
    ref: $("#fp-ref").value.trim(),
    value: $("#fp-value").value.trim(),
    part: $("#fp-part").value.trim(),
    kicad: $("#fp-kicad").value.trim() || fp.kicad,
    symOverride: symOv,
    allowLink: FPD.catId === "customfp" && $("#fp-allowlink").checked,
  };
  if (!FPD.editComp) fpSaveLast(); // remember category/params/value for next time
  $("#fp-dialog").close();
  if (FPD.editComp){
    // apply changes to existing component
    pushUndo();
    const c = FPD.editComp;
    c.fpId = vals.fpId; c.fpParams = vals.fpParams; c._fp = null;
    c.value = vals.value; c.part = vals.part; c.kicad = vals.kicad;
    c.symOverride = vals.symOverride;
    if (vals.allowLink) c.allowLink = true; else if (vals.fpId === "customfp") delete c.allowLink;
    // rebuild pin states, keep nets + no-connect flags by pin number where possible
    const old = c.pins;
    const nfp = compFootprint(c);
    c.pins = nfp.pins.map(fpin => {
      const prev = old.find(p => p.num === fpin.num);
      return { num: fpin.num, name: prev?prev.name:(fpin.name||""), netId: prev?prev.netId:null,
               nc: prev ? prev.nc : undefined };
    });
    // a concrete symbol pick fills in its standard pin names (nets/NC preserved above)
    if (vals.symOverride && vals.symOverride !== "box") applySymPinNames(c, vals.symOverride);
    else autoNameDiodePins(c);
    pruneNets();
    UI.select({type:"comp", comp:c});
    UI.refreshNets(); requestRender();
    // rename goes through the central path so a duplicate reference prompts (abort/swap)
    if (vals.ref && vals.ref !== c.ref) UI.commitRename(c, vals.ref, true);
  } else {
    Tools.pending = vals;
    Tools.ghostFp = fp;
    Tools.ghostScale = 1;   // a fresh footprint is 1.0×, never the scale left over from a paste
    Tools.ghostSide = UI.copperSide() === "back" ? "back" : "front";
    // fresh placement always starts at a straight 0/90/180/270 — snap any leftover
    // free angle from the rotate gizmo (or a prior paste) so R keeps everything aligned
    Tools.ghostRot = ((Math.round((Tools.ghostRot || 0) / 90) * 90) % 360 + 360) % 360;
    setTool("component");
    if (vals.fpId === "chip2")
      UI.setHint("Place " + fp.label + " — click = R · Shift-click = C · Ctrl-click = L · R rotate, B flip side, Esc cancel");
    else
      UI.setHint("Click on the board to place " + fp.label + " — R rotate, B flip side, Esc cancel");
  }
  // only the reference clears (auto-numbered); value/part/kicad/symbol stay with the category
  $("#fp-ref").value = "";
  FPD.editComp = null;
};
