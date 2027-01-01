/* ===== schematic.js — editor tabs (Visual / Schematic / BOM) + schematic editor =====
   The Schematic tab (experimental, enabled in the Lab dialog) is an interactive
   arrangement editor over the SAME data the .kicad_sch exporter uses: symbols come
   from schGeometry() (netlist.js), positions/rotation/flips live on each component as
   schX/schY (schematic mm), schRot (R, CCW 90° steps) and schFlipH/schFlipV (X / Y) —
   serialized/undone with the component, exported as the "Manual" arrangement.
   All of this is SCHEMATIC-ONLY: nothing here touches the part's board x/y/rot/side.
   Thin blue ratlines (per-net MST) show which pins belong together; power nets
   (GND/VCC/+5V…) draw as fixed power symbols instead of wires; W draws 90°-snapped
   schematic wires (State.schWires) that must START on a pin, may only END on a pin of
   the same net, and colour green (fully connected net) / red (dangling or incomplete).
   Net labels: auto labels stick out of every connected pin (toolbar checkbox), and N
   pins a movable label object (State.schLabels) to the hovered pin — or to the hovered
   wire (right-click a wire → Add net label here). Manual labels are written to the exports.
   Everything reads State live, so the tab is always in sync with the board editor. */
"use strict";

/* Schematic editor is a standard feature now (on by default); still toggleable off. */
function SchEnabled(){
  try { return localStorage.getItem("pcbreveng.lab.schematic") !== "off"; } catch(e){ return true; }
}

/* ---------------- editor tabs ---------------- */
const EditorTabs = {
  current: "visual",

  show(name){
    if (name === "schematic" && !SchEnabled()) name = "visual";
    EditorTabs.current = name;
    $("#main").style.display           = name === "visual"    ? "" : "none";
    $("#schematic-pane").style.display = name === "schematic" ? "" : "none";
    $("#bom-pane").style.display       = name === "bom"       ? "" : "none";
    $("#nets-pane").style.display      = name === "nets"      ? "" : "none";
    $("#projects-pane").style.display  = name === "projects"  ? "" : "none";
    // leaving the schematic tab: kill the search-jump flash interval so it doesn't keep
    // firing renders at the hidden canvas for up to 5s
    if (name !== "schematic" && typeof Sch !== "undefined" && Sch._flashTimer){
      clearInterval(Sch._flashTimer); Sch._flashTimer = null; Sch.flashMark = null;
    }
    // the board tool / view button groups only apply to the visual editor —
    // the schematic and BOM tabs carry their own toolsets
    for (const sel of ["#toolbar", "#tb-view"]){
      const el = $(sel); if (el) el.style.display = name === "visual" ? "" : "none";
    }
    for (const [sel, n] of [["#tab-visual","visual"],["#tab-schematic","schematic"],["#tab-bom","bom"],["#tab-nets","nets"],["#tab-projects","projects"]])
      $(sel).classList.toggle("active", n === name);
    if (name === "visual"){ viewResize(); }
    else if (name === "schematic"){ Sch.enter(); }
    else if (name === "bom"){
      if (typeof loadKicadFootprints === "function") loadKicadFootprints();
      UI._renderBomTable();
    }
    else if (name === "nets"){ NetsTab.enter(); }
    else if (name === "projects"){ Projects.enter(); }
  },

  /* show/hide the Schematic tab with its Lab toggle (falling back to Visual if
     the tab being viewed just got disabled) */
  refreshLabTab(){
    const on = SchEnabled();
    $("#tab-schematic").style.display = on ? "" : "none";
    if (!on && EditorTabs.current === "schematic") EditorTabs.show("visual");
  },

  wire(){
    $("#tab-visual").addEventListener("click",    () => EditorTabs.show("visual"));
    $("#tab-schematic").addEventListener("click", () => EditorTabs.show("schematic"));
    $("#tab-bom").addEventListener("click",       () => EditorTabs.show("bom"));
    $("#tab-nets").addEventListener("click",      () => EditorTabs.show("nets"));
    $("#tab-projects").addEventListener("click",  () => EditorTabs.show("projects"));
    EditorTabs.refreshLabTab();
    // F1…F5 switch tabs from anywhere (capture, ahead of the browser's F1 help /
    // F5 reload — Ctrl+R still reloads)
    window.addEventListener("keydown", (e) => {
      if (!/^F[12345]$/.test(e.key) || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (e.target && e.target.matches && e.target.matches("input,select,textarea")) return;
      if (document.querySelector("dialog[open]")) return;
      e.preventDefault();
      if (e.key === "F1") EditorTabs.show("visual");
      else if (e.key === "F2"){ if (SchEnabled()) EditorTabs.show("schematic"); else UI.toast("Schematic tab is off — enable it in 🔬 Experimental"); }
      else if (e.key === "F3") EditorTabs.show("bom");
      else if (e.key === "F4") EditorTabs.show("nets");
      else {
        EditorTabs.show("projects");
        // F5 no longer reloads the page — say so once, or "why is my app stale"
        // debugging sessions happen (reload = Ctrl+R / the browser button)
        if (!EditorTabs._f5Hinted){
          EditorTabs._f5Hinted = true;
          UI.toast("F5 opens the Projects tab now — reload the page with Ctrl+R");
        }
      }
    }, true);
  },
};

/* ---------------- schematic editor ---------------- */
const Sch = {
  canvas: null, ctx: null, dpr: 1,
  width: 0, height: 0,
  panX: 40, panY: 40, zoom: 5,     // zoom = screen px per schematic mm
  _geo: null,                      // cached schGeometry() Map (rebuilt after any board change)
  _queued: false,
  _entered: false,                 // first enter → zoom to fit
  mode: "select",                  // "select" | "wire" (W)
  drag: null,                      // {kind:...} — see pointerdown
  hover: null,                     // component under the cursor
  hotPin: null,                    // pin under the cursor in wire mode {comp,pin,pos}
  wireDraft: null,                 // {points:[{x,y}mm], a:{comp,pin}, preview:[{x,y}]|null}
  axisPref: null,                  // "h"|"v"|null — R while drafting toggles which leg comes first
  selWire: null,                   // primary clicked schematic wire (drag / delete anchor)
  selWires: null,                  // whole connected net highlighted with it (Delete removes all)
  selSeg: null,                    // shift-selected single segment {w,i} (Delete removes just that leg)
  selLabel: null,                  // selected manual net label (Delete removes it)
  boxSel: [],                      // box-selected components (schematic-local selection)
  _labelRects: [],                 // manual-label screen rects from the last render (hit test)
  _lastP: null, _lastEvt: null,    // last pointer canvas point / event (edge scroll re-drive)
  _edgeRAF: 0, _edgeVel: null,
};

/* SCH_GRID (1.27 mm KiCad half-grid) and schSnap() are defined in netlist.js */

/* mm → screen px */
function schX2S(x){ return x * Sch.zoom + Sch.panX; }
function schY2S(y){ return y * Sch.zoom + Sch.panY; }
function schS2X(sx){ return (sx - Sch.panX) / Sch.zoom; }
function schS2Y(sy){ return (sy - Sch.panY) / Sch.zoom; }

/* auto net labels on/off (toolbar checkbox, retained) */
function schAutoLabelsOn(){
  try { return localStorage.getItem("pcbreveng.sch.autoLabels") !== "off"; } catch(e){ return true; }
}

Sch.invalidate = () => { Sch._geo = null; };
Sch.geo = () => (Sch._geo || (Sch._geo = schGeometry()));

Sch.requestRender = () => {
  if (Sch._queued) return;
  Sch._queued = true;
  requestAnimationFrame(() => { Sch._queued = false; if (EditorTabs.current === "schematic") Sch.render(); });
};

/* local symbol point (mm, +y up) → rotated/flipped offset, honouring schFlipH/V.
   Flips are applied in symbol space BEFORE the rotation, matching the canvas draw
   order (rotate then scale). */
function schXf(c, x, y){
  return schRot2d(x * (c.schFlipH ? -1 : 1), y * (c.schFlipV ? -1 : 1), schRotOf(c));
}

/* X/Y are CANVAS axes, not symbol axes: toggle the symbol-space flip flag that
   mirrors along the requested SCREEN axis. A 90/270 rotation swaps the axes (the
   symbol's x-axis is drawn vertically), so X and Y swap which flag they touch. */
function schFlipComp(c, vert){
  const useV = (schRotOf(c) % 180 !== 0) ? !vert : vert;
  if (useV) c.schFlipV = !c.schFlipV; else c.schFlipH = !c.schFlipH;
}

/* a pin's position in schematic mm (y down), honouring rotation + flips */
function schPinPos(c, i, geo){
  const g = (geo || Sch.geo()).get(c.id);
  if (!g || typeof c.schX !== "number") return null;
  const pg = g.pins[i]; if (!pg) return null;
  const r = schXf(c, pg.x, pg.y);
  return { x: c.schX + r.x, y: c.schY - r.y };
}

/* a pin's effective direction (deg, +y-up convention: 0=points right/inward) after
   the symbol's flips + rotation. Pin angles point TOWARD the body; the label side
   is the opposite direction. */
function schPinEffAngle(c, pg){
  let a = pg.angle || 0;
  if (c.schFlipH) a = 180 - a;
  if (c.schFlipV) a = -a;
  return ((a + schRotOf(c)) % 360 + 360) % 360;
}

/* the symbol's axis-aligned half-extents after rotation (90/270 swap w/h) */
function schHalfExt(c, g){
  const swap = schRotOf(c) % 180 !== 0;
  return { hw: (swap ? g.h : g.w)/2, hh: (swap ? g.w : g.h)/2 };
}

/* half-extents (mm) of a symbol's DRAWN body (its actual artwork bounds) in SCREEN axes,
   after the symbol's 90° rotation step. g.w/g.h are the looser grid cell — for a passive
   the visible body is much smaller (a resistor rect is only ~2mm across its short side),
   so ref/value labels keyed off schHalfExt end up floating well clear of the part and
   colliding with neighbours. This hugs the real outline instead. Falls back to the grid
   box for box/IC symbols or an unparsable body. */
function schBodyHalfExt(c, g){
  let minX=Infinity, minY=Infinity, maxX=-Infinity, maxY=-Infinity;
  const acc = (x, y) => { if (x<minX) minX=x; if (x>maxX) maxX=x; if (y<minY) minY=y; if (y>maxY) maxY=y; };
  for (const str of (g.body || [])){
    const b = schParseBody(str); if (!b) continue;
    if (b.kind === "rect"){ acc(b.x1, b.y1); acc(b.x2, b.y2); }
    else if (b.kind === "poly"){ for (const p of b.pts) acc(p[0], p[1]); }
    else if (b.kind === "arc"){ acc(b.sx, b.sy); acc(b.mx, b.my); acc(b.ex, b.ey); }
  }
  if (!isFinite(minX)) return schHalfExt(c, g);
  const bhx = Math.max(Math.abs(minX), Math.abs(maxX));   // bodies are centred on origin
  const bhy = Math.max(Math.abs(minY), Math.abs(maxY));
  const swap = schRotOf(c) % 180 !== 0;
  return { hw: swap ? bhy : bhx, hh: swap ? bhx : bhy };
}

/* the symbol's DRAWN extent in mm relative to its origin, in SCREEN axes (y down), after rotation +
   flips: the body artwork plus every pin line out to its tip. This is "the part itself" — the click /
   hover area of the editor — and the dotted selection outline is SCH_SEL_SCALE × it, about its centre.
   Unlike schHalfExt (the looser layout grid cell) it hugs the picture. {x0,x1,y0,y1,cx,cy,hw,hh}. */
const SCH_SEL_SCALE = 1.5;
function schSymBounds(c, g){
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  const acc = (x, y) => {
    const r = schXf(c, x, y), sy = -r.y;                // symbol space is y-up, the sheet is y-down
    if (r.x < x0) x0 = r.x; if (r.x > x1) x1 = r.x;
    if (sy < y0) y0 = sy; if (sy > y1) y1 = sy;
  };
  for (const str of (g.body || [])){
    const b = schParseBody(str); if (!b) continue;
    if (b.kind === "rect"){ acc(b.x1, b.y1); acc(b.x2, b.y2); acc(b.x1, b.y2); acc(b.x2, b.y1); }
    else if (b.kind === "poly"){ for (const p of b.pts) acc(p[0], p[1]); }
    else if (b.kind === "arc"){ acc(b.sx, b.sy); acc(b.mx, b.my); acc(b.ex, b.ey); }
  }
  for (const pg of (g.pins || [])){
    if (!pg) continue;
    const a = (pg.angle || 0) * Math.PI / 180;
    acc(pg.x, pg.y);                                    // pin tip
    acc(pg.x + Math.cos(a) * pg.len, pg.y + Math.sin(a) * pg.len);   // where the pin line meets the body
  }
  if (!isFinite(x0)){                                   // nothing drawn → fall back to the grid cell
    const { hw, hh } = schHalfExt(c, g);
    x0 = -hw; x1 = hw; y0 = -hh; y1 = hh;
  }
  return { x0, x1, y0, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, hw: (x1 - x0) / 2, hh: (y1 - y0) / 2 };
}

/* power nets draw as fixed symbols (GND bar / supply arrow) instead of ratlines */
function schIsPowerNet(net){
  return !!net && (net.protected || /^(gnd|agnd|dgnd|vss|vee|vcc|vdd|vbat|[+-]?\d+(\.\d+)?v\d*)$/i.test(net.name));
}
function schIsGroundNet(net){ return !!net && /gnd|vss|vee/i.test(net.name); }

/* nets that touch exactly ONE pin (across every PCB page) — a label on those names nothing
   it connects to, so the editor and the exports leave them unlabelled */
function schSinglePinNets(){
  const cnt = new Map();
  const comps = typeof allOf === "function" ? allOf("components") : State.components;
  for (const c of comps) for (const p of c.pins) if (p.netId && !p.nc) cnt.set(p.netId, (cnt.get(p.netId) || 0) + 1);
  const out = new Set();
  for (const [id, n] of cnt) if (n === 1) out.add(id);
  return out;
}

/* another wire of the same net whose copper the point sits on (mm), or null —
   the geometric test behind wire→wire junctions (T intersections) */
function schWireOnPoint(p, except, wires){
  for (const w of wires){
    if (w === except) continue;
    const pts = w.points;
    for (let i = 0; i + 1 < pts.length; i++)
      if (distToSeg(p.x, p.y, pts[i], pts[i+1]) <= 0.05) return w;
  }
  return null;
}

/* direction ("h"/"v"/null) of the wire SEGMENT that point `p` sits on (skipping
   `exceptWire`), or null if it's on no wire — tells a segment drag whether a T-junction
   end can slide ALONG its host (host perpendicular to the drag) or must be pinned with a
   jog (host parallel to the moved segment). */
function schHostSegDirAt(p, exceptWire){
  for (const w of State.schWires){
    if (w === exceptWire) continue;
    const pts = w.points;
    for (let i = 0; i + 1 < pts.length; i++)
      if (distToSeg(p.x, p.y, pts[i], pts[i+1]) <= 0.05) return schSegDir(pts[i], pts[i+1]);
  }
  return null;
}

/* every wire electrically connected to `w` (transitively): shared net + a shared
   anchored pin, or one wire's endpoint sitting on the other (T junction / touching
   ends). Missing netId acts as a wildcard, matching the render's same-net logic. */
function schConnectedWires(w){
  const all = State.schWires;
  const netEq = (a, b) => !a.netId || !b.netId || a.netId === b.netId;
  const anchorsOf = x => [x.a, x.b].filter(Boolean).map(an => an.comp + ":" + an.pin);
  const endsOf = x => [x.points[0], x.points[x.points.length - 1]];
  const touches = (a, b) => {
    const aa = anchorsOf(a), bb = anchorsOf(b);
    if (aa.some(k => bb.includes(k))) return true;
    if (endsOf(a).some(p => schWireOnPoint(p, a, [b]))) return true;
    if (endsOf(b).some(p => schWireOnPoint(p, b, [a]))) return true;
    return false;
  };
  const result = new Set([w]);
  const queue = [w];
  while (queue.length){
    const cur = queue.pop();
    for (const other of all){
      if (result.has(other)) continue;
      if (netEq(cur, other) && touches(cur, other)){ result.add(other); queue.push(other); }
    }
  }
  return [...result];
}

/* ---------- net connectivity ----------
   Per non-power net, union its pins into connected GROUPS. Joins come from: drawn
   wires (anchored to a pin, or a wire END sitting on another same-net wire = a T
   junction), pins physically stacked on the same point (touching), and shared NET
   LABELS — two pins each carrying a manual net label of the same net are declared
   connected (a named node), exactly like KiCad labels. Returns
   Map netId -> {groups:[[{key,x,y}]...], complete}; complete = all pins in ONE group
   (single-pin nets count complete). Ratlines are drawn BETWEEN the groups so the
   missing links are visible; a wire colours green only when its net is complete. */
function schConnectivity(comps, geo, ignoreLabels, onlyWires){
  geo = geo || Sch.geo();
  comps = comps || State.components.filter(c => geo.has(c.id) && typeof c.schX === "number");
  const allWires = onlyWires || State.schWires;      // the exporters pass just the wires they write out
  const pinsByNet = new Map();                  // netId -> [{key,x,y}]
  for (const c of comps){
    if (typeof c.schX !== "number") continue;
    for (let i = 0; i < c.pins.length; i++){
      const nid = c.pins[i].netId;
      if (!nid || schIsPowerNet(getNet(nid))) continue;
      const p = schPinPos(c, i, geo); if (!p) continue;
      let a = pinsByNet.get(nid); if (!a) pinsByNet.set(nid, a = []);
      a.push({ key: c.id + ":" + i, x: p.x, y: p.y });
    }
  }
  // manual labels: pin-anchored ones tag a pin, wire-anchored ones tag a whole wire
  const labelled = new Set();                   // "comp:pin" keys
  const wireLabelled = new Set();               // wire ids
  for (const l of State.schLabels){
    if (l.wire == null){ labelled.add(l.comp + ":" + l.pin); continue; }
    const an = schLabelAnchor(l, geo);
    if (an && an.w) wireLabelled.add(an.w.id);
  }
  const out = new Map();
  for (const [nid, pins] of pinsByNet){
    const idx = new Map(); const par = [];
    const node = (k) => { let i = idx.get(k); if (i == null){ i = par.length; par.push(i); idx.set(k, i); } return i; };
    const find = (i) => { while (par[i] !== i){ par[i] = par[par[i]]; i = par[i]; } return i; };
    const union = (a, b) => { par[find(a)] = find(b); };
    const pinNodes = pins.map(p => node(p.key));
    // pins stacked on the same point are directly connected (touching)
    for (let i = 0; i < pins.length; i++)
      for (let j = i + 1; j < pins.length; j++)
        if (Math.abs(pins[i].x - pins[j].x) < 0.02 && Math.abs(pins[i].y - pins[j].y) < 0.02)
          union(pinNodes[i], pinNodes[j]);
    // shared net labels → one common bus node for every labelled pin of the net.
    // The exporter passes ignoreLabels=true: for the LABEL-STRIP gate a net counts as
    // "complete" only when wires/contact truly join it, NOT when manual labels bridge it
    // (those labels are never exported, so a label-only net would electrically split in
    // KiCad if its pin labels were stripped as "already wired").
    let busN = null;
    const bus = () => (busN == null ? (busN = node("lbl:" + nid)) : busN);
    if (!ignoreLabels){
      for (let i = 0; i < pins.length; i++)
        if (labelled.has(pins[i].key)) union(pinNodes[i], bus());
    }
    // drawn wires (anchored ends + wire→wire T junctions). A wire's effective net is
    // re-derived from its anchors so a wire drawn while its pin was net-less still counts.
    const wires = allWires.filter(w => schWireNet(w) === nid);
    const wireNodes = [];
    for (const w of wires){
      const wn = node("w:" + w.id);
      wireNodes.push([w, wn]);
      const ends = [[w.a, w.points[0]], [w.b, w.points[w.points.length - 1]]];
      for (const [an, p] of ends){
        if (an){ const t = idx.get(an.comp + ":" + an.pin); if (t != null) union(wn, t); }
        else { const hit = schWireOnPoint(p, w, wires); if (hit) union(wn, node("w:" + hit.id)); }
      }
    }
    // a label sitting ON a wire names that wire's whole run (and so joins it to every other labelled part of the net)
    if (!ignoreLabels)
      for (const [w, wn] of wireNodes) if (wireLabelled.has(w.id)) union(wn, bus());
    const groups = new Map();
    for (let i = 0; i < pins.length; i++){ const r = find(pinNodes[i]); let g = groups.get(r); if (!g) groups.set(r, g = []); g.push(pins[i]); }
    const arr = [...groups.values()];
    // clusters = the same joins but carrying their WIRES too (a wire run with no pin of its own is
    // a cluster of its own) — what the exporters need to decide where a net label is really required
    const cl = new Map();
    const clOf = (r) => { let c = cl.get(r); if (!c) cl.set(r, c = { pins: [], wires: [] }); return c; };
    for (let i = 0; i < pins.length; i++) clOf(find(pinNodes[i])).pins.push(pins[i]);
    for (const [w, wn] of wireNodes) clOf(find(wn)).wires.push(w);
    out.set(nid, { groups: arr, complete: arr.length <= 1, clusters: [...cl.values()] });
  }
  return out;
}

/* {complete} view over schConnectivity for the .kicad_sch exporter (label gating) */
function schNetStatus(){
  const stat = new Map();
  // ignoreLabels=true — a net may skip its exported labels only when wires/contact fully
  // connect it, not when manual (never-exported) net labels are the only thing joining it
  for (const [nid, info] of schConnectivity(null, Sch.geo(), true)) stat.set(nid, { complete: info.complete });
  return stat;
}

/* ---------- manual label anchors ----------
   A manual net label (State.schLabels) hangs off one of two things:
     · a PIN   {comp, pin, dx, dy}              — anchor = the pin tip
     · a WIRE  {wire:<id>, x, y, dx, dy}        — anchor = the point of that wire nearest (x,y)
   (dx,dy) is where the label TEXT sits relative to the anchor (mm). Wire labels store the spot
   they were dropped on and re-project onto the wire's CURRENT geometry every time, so they ride
   along when the wire is dragged / rerouted; if the stored id is gone (a segment delete re-creates
   the wire fragments) any wire still passing through the spot adopts the label.
   Returns {x, y, netId, w?, comp?} (schematic mm) or null when the anchor no longer exists. */
function schLabelAnchor(lab, geo){
  if (!lab) return null;
  if (lab.wire != null){
    let w = State.schWires.find(x => x.id === lab.wire);
    if (!w) w = schWireOnPoint({ x: lab.x, y: lab.y }, null, State.schWires);
    if (!w || !w.points || w.points.length < 2) return null;
    let best = null;
    for (let i = 0; i + 1 < w.points.length; i++){
      const pr = projectOnSeg(lab.x, lab.y, w.points[i], w.points[i+1]);
      if (!best || pr.d < best.d - 1e-6) best = pr;
    }
    return { x: best.x, y: best.y, netId: schWireNet(w), w };
  }
  const c = getComp(lab.comp);
  if (!c || !c.pins[lab.pin]) return null;
  const p = schPinPos(c, lab.pin, geo);
  return p ? { x: p.x, y: p.y, netId: c.pins[lab.pin].netId || null, comp: c } : null;
}

/* the direction (KiCad/y-up degrees: 0 right · 90 up · 180 left · 270 down) a label's text runs in,
   read off where the user parked it relative to its anchor; `fallback` when it sits right on it */
function schLabelDir(lab, fallback){
  const dx = lab.dx || 0, dy = lab.dy || 0;
  if (Math.hypot(dx, dy) < 0.5) return fallback;
  return Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 0 : 180) : (dy < 0 ? 90 : 270);
}

/* ---------- label placement on wires + what the exporters write ----------
   direction (y-up degrees, snapped to the 4 axes) from point `a` toward `b` (schematic y is DOWN) */
function schArmDir(a, b){
  const dx = b.x - a.x, dy = b.y - a.y;
  return Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 0 : 180) : (dy < 0 ? 90 : 270);
}

/* the directions copper already leaves point `p` in: every wire run ending/passing there, plus the
   pin stub when a wire end is anchored to a pin tip. A label's text must run a different way. */
function schArmsAt(p, wires, geo){
  const arms = new Set();
  const near = (a, b) => Math.abs(a.x - b.x) < 0.02 && Math.abs(a.y - b.y) < 0.02;
  for (const w of wires){
    const pts = w.points; if (!pts || pts.length < 2) continue;
    for (let i = 0; i + 1 < pts.length; i++){
      const a = pts[i], b = pts[i+1];
      if (near(a, b)) continue;
      if (near(p, a)) arms.add(schArmDir(a, b));
      else if (near(p, b)) arms.add(schArmDir(b, a));
      else if (distToSeg(p.x, p.y, a, b) <= 0.02){ arms.add(schArmDir(p, a)); arms.add(schArmDir(p, b)); }
    }
    for (const [an, q] of [[w.a, pts[0]], [w.b, pts[pts.length - 1]]]){
      if (!an || !near(p, q)) continue;
      const c = getComp(an.comp), g = c && (geo || Sch.geo()).get(c.id), pg = g && g.pins[an.pin];
      if (pg) arms.add(schPinEffAngle(c, pg));          // the stub leads toward the body
    }
  }
  return arms;
}

/* first direction of `prefs` not in `arms` (horizontal text reads best, so right/left go first) */
function schFreeDir(arms, prefs){
  for (const d of (prefs || [0, 180, 90, 270])) if (!arms.has(d)) return d;
  return null;
}

/* a wire's bounding box, larger by the 0.05 mm within which things count as touching: most pairs of wires
   are nowhere near each other, and this tells so without looking at their legs */
function schWireBox(w){
  const x = w.points.map(p => p.x), y = w.points.map(p => p.y);
  return { lx: Math.min(...x) - 0.05, hx: Math.max(...x) + 0.05, ly: Math.min(...y) - 0.05, hy: Math.max(...y) + 0.05 };
}

/* Where this page, written out as drawn, would join two different nets. KiCad and EasyEDA go by
   geometry: whatever shares a point — pin tips, wire ends, corners — is one net there, no matter what
   it is called here, and so is whatever runs through a junction dot. Normally there is nothing to find:
   the wire tool refuses such a wire, and a pin whose net is changed takes its wires along or off
   (schReleasePins). What remains are netless pins that were wired first and then got another net on the
   board, wires dropped on the corner or the junction of a foreign one, symbols pushed together pin on
   pin — and projects saved by older builds. Returns
     { wires: Map(wire -> [net, other net…])   drawn red in the editor, left out of the exports,
       pins:  [[{comp,pin}, {comp,pin}]] }     pins of different nets on one point. */
function schNetClashes(){
  const geo = Sch.geo(), out = { wires: new Map(), pins: [] };
  const parts = new Map(State.components.map(c => [c.id, c]));
  const netOf = (an) => { const c = an && parts.get(an.comp); return (c && c.pins[an.pin] || {}).netId || null; };
  const own = (w) => w.netId || netOf(w.a) || netOf(w.b);
  const at = (p) => p.x.toFixed(2) + "," + p.y.toFixed(2);      // the precision the files are written in
  const root = new Map(), net = new Map();                      // joined points share a root, the root knows their net
  const find = (k) => { while (root.has(k)) k = root.get(k); return k; };
  const first = new Map();                                      // point -> the first pin found there
  for (const c of State.components){
    for (let i = 0; i < c.pins.length; i++){
      const id = c.pins[i].netId, p = id && schPinPos(c, i, geo); if (!p) continue;
      const k = at(p), q = { comp: c, pin: i };
      if (!first.has(k)){ first.set(k, q); net.set(k, id); }
      else if (net.get(k) !== id) out.pins.push([first.get(k), q]);
    }
  }
  // wires between two pins come first: where two wires collide, the one with the loose end is at fault
  const wires = State.schWires.filter(w => w.points && w.points.length > 1).sort((v, w) => (!v.a + !v.b) - (!w.a + !w.b));
  const box = new Map(wires.map(w => [w, schWireBox(w)]));
  const apart = (a, b) => a.lx > b.hx || b.lx > a.hx || a.ly > b.hy || b.ly > a.hy;
  const done = [], others = new Map();                          // the wires that fit in so far · each one's neighbours on other nets
  for (const w of wires){
    const pts = w.points.slice(), by = done.filter(v => !apart(box.get(v), box.get(w)));
    // a wire without a net gets a junction with every wire it meets (see schJunctionPoints)
    for (const v of by) if ((!own(v) || !own(w)) && schWireContacts(v, w).length) pts.push(v.points[0]);
    const ks = [...new Set(pts.map(p => find(at(p))))];
    const nets = new Set([own(w), netOf(w.a), netOf(w.b), ...ks.map(k => net.get(k))].filter(Boolean));
    if (nets.size > 1){ out.wires.set(w, [...nets]); continue; }
    for (const k of ks.slice(1)) root.set(k, ks[0]);
    for (const n of nets) net.set(ks[0], n);
    done.push(w); others.set(w, []);
    for (const v of by) if (own(v) && own(w) && own(v) !== own(w)){ others.get(v).push(w); others.get(w).push(v); }
  }
  // hidden under wires of other nets from end to end, a wire can't even be named
  for (const w of done){
    const by = others.get(w).filter(v => !out.wires.has(v)), v = by.find(v => schWireOnPoint(w.points[0], null, [v]));
    if (v && !schFreeSpotOn(w, w.points[0], by)) out.wires.set(w, [own(w), own(v)]);
  }
  // a foreign wire running straight through a junction
  for (const j of schJunctionPoints(done.filter(w => !out.wires.has(w)))){
    const n = net.get(find(at(j)));
    for (const w of done){
      const b = box.get(w);
      if (j.x < b.lx || j.x > b.hx || j.y < b.ly || j.y > b.hy) continue;
      if (n && own(w) && own(w) !== n && schWireOnPoint(j, null, [w])) out.wires.set(w, [own(w), n]);
    }
  }
  // a pin no wire reaches gets its name on the tip, and KiCad joins a name with everything that runs
  // beneath it as soon as that is more than one leg (a single wire passing over the pin stays apart)
  for (let n = -1; n !== out.wires.size; ){
    n = out.wires.size;
    const use = done.filter(w => !out.wires.has(w));
    const wired = new Set(use.flatMap(w => [w.a, w.b]).filter(Boolean).map(an => an.comp + ":" + an.pin));
    for (const [k, q] of first){
      if (wired.has(q.comp.id + ":" + q.pin)) continue;
      const p = schPinPos(q.comp, q.pin, geo), id = q.comp.pins[q.pin].netId, legs = [];
      for (const w of use){
        const b = box.get(w);
        if (p.x < b.lx || p.x > b.hx || p.y < b.ly || p.y > b.hy) continue;
        for (let i = 1; i < w.points.length; i++) if (distToSeg(p.x, p.y, w.points[i-1], w.points[i]) <= 0.05) legs.push(w);
      }
      if (legs.length > 1) for (const w of new Set(legs)){
        const r = find(at(w.points[0])), m = net.get(r), s = find(k);
        if (m && m !== id){ out.wires.set(w, [m, id]); continue; }
        if (r !== s) root.set(r, s);
        net.set(s, id);
      }
    }
  }
  return out;
}

/* the same in words, one line each — for the export dialog */
function schClashNotes(){
  const { wires, pins } = schNetClashes();
  const nm = (id) => (getNet(id) || {}).name || "?";
  const pn = (q) => q.comp.ref + "." + q.comp.pins[q.pin].num + " (" + nm(q.comp.pins[q.pin].netId) + ")";
  return [...wires.values()].map(n => "A wire ties " + n.map(nm).join(" to ") + " — it is left out (drawn red in the Schematic tab)")
    .concat(pins.map(([p, q]) => pn(p) + " and " + pn(q) + " touch — that joins the two nets, move one of the symbols"));
}

/* every wire the schematic exports write out: everything drawn — INCLUDING wires with an open (free)
   end, e.g. a stub off a pin that ends in a net label. Skipped are only wires with no length at all
   (every point on one spot), there is nothing to write for them, and wires that would tie two
   different nets together (schNetClashes) — their pins are then named by labels like unwired ones. */
function schExportWires(){
  const out = [], clash = schNetClashes().wires;
  for (const w of State.schWires){
    const pts = w.points;
    if (!pts || pts.length < 2 || clash.has(w)) continue;
    if (!pts.some(p => Math.abs(p.x - pts[0].x) > 0.001 || Math.abs(p.y - pts[0].y) > 0.001)) continue;
    out.push(w);
  }
  return out;
}

/* WHERE the net-name labels of a schematic export go (manual arrangement) — shared by the KiCad and
   EasyEDA exporters and the editor's faint auto labels, so what you see is what gets written.
   `wires` = the exported wires (schExportWires()). Returns
     { skip: Set("comp:pin")  pins whose own pin-tip label is NOT written (their wire run or a
                              manual label already carries the net),
       free: [{netId,x,y,dir,auto,lab?}]  labels written at a point (schematic mm; dir = text
                              direction, y-up degrees): the MANUAL labels the user placed, plus an
                              auto label per wired run when it is really needed }.
   Rules: a net drawn as ONE connected run needs no label at all, unless it goes on where this sheet
   doesn't show it (another PCB page, a part not placed yet); a net in several pieces gets one
   label per wired piece (at an open wire end first, else a wire corner, else any wire end — never
   on every pin) so KiCad still
   joins them by name; a piece the user already labelled by hand gets no auto label; bare pins that
   no wire touches keep their usual pin-tip label. */
function schExportLabelPlan(wires, geo){
  geo = geo || Sch.geo();
  const plan = { skip: new Set(), free: [] };
  const inSet = new Set(wires);
  const placed = (c) => geo.has(c.id) && typeof c.schX === "number";
  const comps = State.components.filter(placed);
  const conn = wires.length ? schConnectivity(comps, geo, true, wires) : new Map();

  // manual labels, resolved to their anchors (a wire label on a wire that isn't written is dropped)
  const manual = [];
  for (const lab of State.schLabels){
    const an = schLabelAnchor(lab, geo);
    if (!an || !an.netId) continue;
    const net = getNet(an.netId);
    if (!net || schIsPowerNet(net)) continue;           // power nets export as power symbols
    if (lab.wire != null && !(an.w && inSet.has(an.w))) continue;
    manual.push({ lab, an });
  }

  // nets with more pins than this sheet draws: on parts of the page that have no schematic position
  // yet, or on another PCB page — every page is a file of its own, and only the name ties them together
  const shown = new Set(comps), elsewhere = new Set();
  for (const c of allOf("components")) if (!shown.has(c))
    for (const p of c.pins) if (p.netId && !p.nc) elsewhere.add(p.netId);

  for (const [nid, info] of conn){
    const clusters = info.clusters.filter(cl => cl.pins.length);
    const needsNames = clusters.length > 1 || elsewhere.has(nid);
    for (const cl of clusters){
      if (!cl.wires.length) continue;                   // bare pins keep their pin-tip labels
      for (const q of cl.pins) plan.skip.add(q.key);
      const keys = new Set(cl.pins.map(q => q.key));
      const named = manual.some(m => m.an.netId === nid &&
        (m.lab.wire == null ? keys.has(m.lab.comp + ":" + m.lab.pin) : cl.wires.includes(m.an.w)));
      if (!needsNames || named) continue;
      const spot = schPickLabelSpot(cl.wires, wires, geo);
      if (spot) plan.free.push({ netId: nid, x: spot.x, y: spot.y, dir: spot.dir, auto: true });
    }
  }

  for (const m of manual){
    const { lab, an } = m;
    let fallback = 0;
    if (lab.wire == null){
      plan.skip.add(lab.comp + ":" + lab.pin);          // the manual label replaces the pin's own label
      const g = geo.get(an.comp.id), pg = g && g.pins[lab.pin];
      if (pg) fallback = (schPinEffAngle(an.comp, pg) + 180) % 360;
    } else {
      fallback = schFreeDir(schArmsAt(an, wires, geo)) || 0;
    }
    // put down where a wire of another net passes: written on the closest spot that is free
    const on = an.w || wires.find(w => [w.a, w.b].some(q => q && q.comp === lab.comp && q.pin === lab.pin));
    const spot = on && schForeignAt(an, on, wires) && schFreeSpotOn(on, an, wires) || an;
    plan.free.push({ netId: an.netId, x: spot.x, y: spot.y, dir: schLabelDir(lab, fallback), auto: false, lab });
  }
  return plan;
}

/* does a wire of another net than `w` pass point p? No name may be written there: a label names every wire
   beneath it, so it would join the two nets */
function schForeignAt(p, w, wires){
  const net = schWireNet(w);
  return wires.some(v => { const n = v !== w && schWireNet(v); return n && net && n !== net && schWireOnPoint(p, null, [v]); });
}

/* the spot on wire `w` closest to p where a name can be written (see schForeignAt), or null */
function schFreeSpotOn(w, p, wires){
  let best = null;
  for (let i = 1; i < w.points.length; i++){
    const a = w.points[i-1], b = w.points[i], L = Math.hypot(b.x - a.x, b.y - a.y), n = Math.max(1, Math.round(L / 1.27));
    for (let k = 0; k <= n; k++){
      const q = { x: a.x + (b.x - a.x) * k / n, y: a.y + (b.y - a.y) * k / n }, d = Math.hypot(q.x - p.x, q.y - p.y);
      if ((!best || d < best.d - 1e-6) && !schForeignAt(q, w, wires)) best = { x: q.x, y: q.y, d };
    }
  }
  return best;
}

/* the best point on a wired run to hang an auto label. Priority:
     1. an OPEN wire end (free end: not on a pin, nothing else lands on it) — a label there reads as the
        name of the stub, and nothing is crowded;
     2. a wire CORNER (two arms, room to spare);
     3. any other end / point (anchored ends, T-junctions and crowded spots score worse);
     4. somewhere along a leg, when a wire of another net passes every end and corner.
   Within a tier horizontal text beats vertical. {x,y,dir} or null. */
function schPickLabelSpot(clWires, allWires, geo){
  let best = null;
  for (const w of clWires){
    const pts = w.points;
    for (let j = 0; j < pts.length; j++){
      const p = pts[j];
      const arms = schArmsAt(p, allWires, geo);
      const dir = schFreeDir(arms);
      if (dir == null || schForeignAt(p, w, allWires)) continue;
      const end = j === 0 || j === pts.length - 1;
      const anchored = j === 0 ? !!w.a : (j === pts.length - 1 && !!w.b);
      const open = end && !anchored && !schWireOnPoint(p, w, allWires);
      let score = open ? 0 : 100 + arms.size * 10 + (end ? 1 : 0);
      if (dir === 90 || dir === 270) score += 5;        // no horizontal room → vertical text, less nice
      if (!best || score < best.score) best = { x: p.x, y: p.y, dir, score };
    }
  }
  if (!best) for (const w of clWires){
    const p = schFreeSpotOn(w, w.points[0], allWires);
    if (p) return { x: p.x, y: p.y, dir: schFreeDir(schArmsAt(p, allWires, geo)) || 0 };
  }
  return best;
}

/* nets whose (2+) pins ALL sit stacked on one point — they're connected by contact,
   so their auto net labels would be pure noise and are suppressed */
function schFullyTouchingNets(comps, geo){
  const m = new Map();                          // netId -> {x,y,n,same}
  for (const c of comps){
    for (let i = 0; i < c.pins.length; i++){
      const nid = c.pins[i].netId; if (!nid) continue;
      const p = schPinPos(c, i, geo); if (!p) continue;
      const e = m.get(nid);
      if (!e) m.set(nid, { x: p.x, y: p.y, n: 1, same: true });
      else { e.n++; if (Math.abs(e.x - p.x) > 0.02 || Math.abs(e.y - p.y) > 0.02) e.same = false; }
    }
  }
  const out = new Set();
  for (const [nid, e] of m) if (e.same && e.n > 1) out.add(nid);
  return out;
}

/* same-net pin pairs that currently sit on the exact same point and involve a part in `moving` —
   captured before a move so pulling them apart can leave a wire behind. Pairs where BOTH parts move
   count too: a drag or a group rotation keeps them together (and schSpawnTouchWires then leaves them
   alone), but Align shifts every part by its own amount. */
function schTouchingPairs(moving){
  const geo = Sch.geo();
  const set = new Set(moving);
  const out = [];
  for (const c of moving){
    if (typeof c.schX !== "number") continue;
    for (let i = 0; i < c.pins.length; i++){
      const nid = c.pins[i].netId; if (!nid) continue;
      const p = schPinPos(c, i, geo); if (!p) continue;
      for (const o of State.components){
        if (o === c || typeof o.schX !== "number") continue;
        if (set.has(o) && o.id < c.id) continue;                  // both moving → list the pair once
        for (let j = 0; j < o.pins.length; j++){
          if (o.pins[j].netId !== nid) continue;
          const q = schPinPos(o, j, geo); if (!q) continue;
          if (Math.abs(p.x - q.x) < 0.02 && Math.abs(p.y - q.y) < 0.02)
            out.push({ a: { comp: c.id, pin: i }, b: { comp: o.id, pin: j }, netId: nid });
        }
      }
    }
  }
  return out;
}

/* after a move: touching pairs that were pulled apart get a real wire in their place
   (part of the move's undo step — pushUndo already ran when the drag armed). Where several pins
   shared one point, only as many wires as it takes to keep them joined, nearest pins first — one
   per pair would draw loops. */
function schSpawnTouchWires(pairs){
  const geo = Sch.geo();
  let made = 0;
  const key = (an) => an.comp + ":" + an.pin;
  const at = new Map();                         // "comp:pin" -> where the pin is now + its net
  for (const t of pairs) for (const an of [t.a, t.b]){
    const c = getComp(an.comp), p = c && schPinPos(c, an.pin, geo);
    if (p) at.set(key(an), { x: p.x, y: p.y, netId: t.netId });
  }
  // pins still joined share a root: those on the same point, and those with a wire between them
  const root = new Map();
  const find = (k) => { while (root.has(k)) k = root.get(k); return k; };
  const join = (j, k) => { j = find(j); k = find(k); if (j !== k) root.set(j, k); return j !== k; };
  const pins = [...at.entries()];
  pins.forEach(([j, p], i) => { for (const [k, q] of pins.slice(i + 1))
    if (p.netId === q.netId && Math.abs(p.x - q.x) < 0.02 && Math.abs(p.y - q.y) < 0.02) join(j, k); });
  for (const w of State.schWires){
    const p = w.a && at.get(key(w.a)), q = w.b && at.get(key(w.b));
    if (p && q && p.netId === q.netId) join(key(w.a), key(w.b));
  }
  const gap = (t) => { const p = at.get(key(t.a)), q = at.get(key(t.b)); return Math.abs(p.x - q.x) + Math.abs(p.y - q.y); };
  for (const t of pairs.filter(t => at.has(key(t.a)) && at.has(key(t.b))).sort((s, t) => gap(s) - gap(t))){
    if (!join(key(t.a), key(t.b))) continue;    // still connected
    const pa = at.get(key(t.a)), pb = at.get(key(t.b));
    const pts = [{ x: pa.x, y: pa.y }];
    for (const q of schOrthoPath(pa, pb, null)) pts.push({ x: q.x, y: q.y });
    State.schWires.push({ id: nextId(), netId: t.netId, points: pts, a: { ...t.a }, b: { ...t.b } });
    schFreezeWired(State.components, [State.schWires[State.schWires.length - 1]]);   // the boxes it lands on keep their width
    made++;
  }
  if (made) UI.toast("Touching pins pulled apart — " + made + " wire" + (made === 1 ? "" : "s") + " keep" + (made === 1 ? "s" : "") + " them connected");
}

/* after moving a symbol/selection: if any moved pin now sits ON a wire of a DIFFERENT
   net, the pin visually touches the wire (and its green dot) but nothing actually
   connects them — warn, exactly like the wire-end drop does. Same-net contact is a real
   join (no warning); pins with no net or wires whose net can't be resolved are ignored. */
function schWarnForeignPinWires(comps){
  if (!State.schWires || !State.schWires.length) return;
  const geo = Sch.geo();
  for (const c of comps){
    if (!c || typeof c.schX !== "number") continue;
    for (let i = 0; i < c.pins.length; i++){
      const nid = c.pins[i].netId; if (!nid) continue;
      const pos = schPinPos(c, i, geo); if (!pos) continue;
      const hit = schWireOnPoint(pos, null, State.schWires);
      if (!hit) continue;
      const wn = schWireNet(hit);
      if (wn && wn !== nid){
        UI.warn("Different net — " + (getNet(nid)?.name || (c.ref + " pin " + (i+1))) +
          " is touching " + (getNet(wn)?.name || "?") + " but won't connect");
        return;                       // one warning per drop is enough
      }
    }
  }
}

const SCH_WIRE_OK  = "#54c66a";
const SCH_WIRE_BAD = "#e05555";

/* components that never got a schematic position → seed them from the manual
   arrangement. Passive default — not an undo step. */
Sch.ensurePositions = () => {
  const has = (c) => typeof c.schX === "number" && typeof c.schY === "number";
  if (State.components.every(has)) return;
  const pos = schArrangeManual(Sch.geo());
  for (const c of State.components){
    if (has(c)) continue;
    const p = pos.get(c.id);
    if (p){ c.schX = schSnap(p.x); c.schY = schSnap(p.y); }   // symbols live on the sheet grid (keeps every pin tip on it)
  }
  markDirty();
};

Sch.resize = () => {
  const wrap = $("#sch-canvas-wrap");
  if (!wrap || !Sch.canvas) return;
  const r = wrap.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  Sch.canvas.width  = Math.max(1, Math.round(r.width  * dpr));
  Sch.canvas.height = Math.max(1, Math.round(r.height * dpr));
  Sch.width = r.width; Sch.height = r.height; Sch.dpr = dpr;
};

Sch.enter = () => {
  Sch.resize();
  Sch.invalidate();
  Sch.ensurePositions();
  if (!Sch._entered){ Sch._entered = true; Sch.fit(); }
  Sch.render();
};

/* drop a transient red locator ring (schematic mm coords) that fades out over ~5s,
   so a search jump makes it obvious exactly where it panned/zoomed you to */
Sch.flashAt = (x, y) => {
  if (Sch._flashTimer){ clearInterval(Sch._flashTimer); Sch._flashTimer = null; }
  Sch.flashMark = { x, y, t0: (typeof performance !== "undefined" ? performance.now() : Date.now()) };
  Sch.render();
  Sch._flashTimer = setInterval(() => {
    const now = (typeof performance !== "undefined" ? performance.now() : Date.now());
    if (!Sch.flashMark || now - Sch.flashMark.t0 >= 5000){
      clearInterval(Sch._flashTimer); Sch._flashTimer = null; Sch.flashMark = null;
    }
    Sch.requestRender();   // no-op when the schematic tab isn't showing (guards the hidden canvas)
  }, 60);
};

/* centre + zoom the schematic view on one component (cross-jump from the board) */
Sch.focusComp = (c) => {
  Sch.ensurePositions();
  if (typeof c.schX !== "number") return;
  Sch.resize();
  Sch.zoom = Math.max(Sch.zoom, 8);
  Sch.panX = Sch.width/2  - c.schX * Sch.zoom;
  Sch.panY = Sch.height/2 - c.schY * Sch.zoom;
  UI.select({ type: "comp", comp: c });
  Sch.flashAt(c.schX, c.schY);
  Sch.render();
};

/* centre + select a single pin (pad) of a component in the schematic */
Sch.focusPin = (c, pinIdx) => {
  Sch.ensurePositions();
  if (typeof c.schX !== "number") return;
  Sch.resize();
  const geo = Sch.geo();
  const p = schPinPos(c, pinIdx, geo);
  Sch.zoom = Math.max(Sch.zoom, 9);
  const tx = p ? p.x : c.schX, ty = p ? p.y : c.schY;
  Sch.panX = Sch.width/2  - tx * Sch.zoom;
  Sch.panY = Sch.height/2 - ty * Sch.zoom;
  UI.select({ type: "pin", comp: c, pinIdx });
  Sch.flashAt(tx, ty);
  Sch.render();
};

/* jump the other way: show a schematic part on the board, zoomed + selected */
function schJumpToVisual(c){
  EditorTabs.show("visual");
  const r = Math.max(20, compRadius(c));
  View.zoom = Math.max(View.zoom, Math.min(12, View.width / (r * 10)));
  UI.jumpToComp(c);
  UI.toast(c.ref + " on the board");
}

/* Re-arranging moves every symbol, so any hand-drawn wires would be left dangling.
   Warn (if there are wires) and, on confirm, report that the caller should clear them.
   Returns false if the user backed out. Caller pushes undo, then clears on true. */
Sch.confirmArrangeClearsWires = () => {
  const n = State.schWires.length;
  if (!n) return true;
  return confirm("Re-arranging will move every symbol, so the " + n + " schematic wire" +
    (n === 1 ? "" : "s") + " you've drawn will be cleared.\n\nContinue? (undoable)");
};

/* AI auto-arrange: ask the model where to place each part, then apply + de-overlap */
Sch.arrangeAI = async () => {
  if (typeof AI === "undefined" || !AI.enabled("arrange")){
    UI.toast("Enable AI schematic auto-arrange in 🔬 Experimental → AI Connect first"); return;
  }
  if (!Sch.confirmArrangeClearsWires()) return;
  (UI.warn || UI.toast)("AI is arranging the schematic… (may take a moment / cost a request) — debug log in 🔬 Experimental → AI Connect");
  try {
    const placements = await AI.arrangeSchematic();
    const byRef = new Map(placements.map(p => [String(p.ref), p]));
    pushUndo("AI arrange schematic");
    // the UI stayed live during the await — re-check for wires NOW (not the pre-await
    // snapshot) so wires drawn meanwhile are cleared instead of left dangling on the
    // moved symbols, and clear every stale wire selection.
    const hadWires = State.schWires.length > 0;
    if (hadWires){ State.schWires = []; Sch.selWire = null; Sch.selWires = null; Sch.selSeg = null; }
    for (const c of State.components) delete c.schW;   // laid out afresh → boxes re-fit their names
    let n = 0;
    for (const c of State.components){
      const p = byRef.get(String(c.ref));
      if (!p || typeof p.x !== "number" || typeof p.y !== "number") continue;
      c.schX = schSnap(p.x); c.schY = schSnap(p.y);
      if (typeof p.rot === "number") c.schRot = ((Math.round(p.rot/90)*90) % 360 + 360) % 360;
      schUpdateWiresFor(c); n++;
    }
    Sch.invalidate(); Sch.fit();
    UI.toast("AI placed " + n + " symbol" + (n===1?"":"s") +
      (hadWires ? " — wires cleared" : "") + " — undoable");
  } catch(err){ UI.warn ? UI.warn("AI arrange failed: " + err.message) : UI.toast("AI arrange failed: " + err.message); }
};

Sch.fit = () => {
  const geo = Sch.geo();
  let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity,any=false;
  for (const c of State.components){
    const g = geo.get(c.id);
    if (!g || typeof c.schX !== "number") continue;
    const swap = schRotOf(c) % 180 !== 0;
    const hw = (swap ? g.bh : g.bw)/2, hh = (swap ? g.bw : g.bh)/2;
    minX=Math.min(minX,c.schX-hw); maxX=Math.max(maxX,c.schX+hw);
    minY=Math.min(minY,c.schY-hh); maxY=Math.max(maxY,c.schY+hh);
    any=true;
  }
  for (const w of State.schWires) for (const p of w.points){
    minX=Math.min(minX,p.x); maxX=Math.max(maxX,p.x);
    minY=Math.min(minY,p.y); maxY=Math.max(maxY,p.y); any=true;
  }
  if (!any){ Sch.panX = 40; Sch.panY = 40; Sch.zoom = 5; Sch.render(); return; }
  const w = maxX-minX || 1, h = maxY-minY || 1;
  Sch.zoom = Math.max(0.4, Math.min(40, Math.min(Sch.width/w, Sch.height/h) * 0.9));
  Sch.panX = Sch.width/2  - (minX+maxX)/2 * Sch.zoom;
  Sch.panY = Sch.height/2 - (minY+maxY)/2 * Sch.zoom;
  Sch.render();
};

/* ---------- symbol-body primitives ----------
   schGeometry's bodies are KiCad s-expression strings (built by _pl/_rc/_ac in
   netlist.js). Parse the three shapes they can contain into drawable primitives.
   Local symbol coords are mm with +y UP (KiCad convention) — flipped when drawn. */
const _schBodyCache = new Map();
function schParseBody(str){
  if (_schBodyCache.has(str)) return _schBodyCache.get(str);
  let out = null, m;
  if ((m = /^\(polyline \(pts (.+?)\)\s*\(stroke/.exec(str))){
    const pts = [...m[1].matchAll(/\(xy (-?[\d.]+) (-?[\d.]+)\)/g)].map(x => [ +x[1], +x[2] ]);
    const fm = /\(fill \(type (\w+)\)\)/.exec(str);
    out = { kind:"poly", pts, fill: fm ? fm[1] : "none" };
  } else if ((m = /^\(rectangle \(start (-?[\d.]+) (-?[\d.]+)\) \(end (-?[\d.]+) (-?[\d.]+)\)/.exec(str))){
    const fm = /\(fill \(type (\w+)\)\)/.exec(str);
    out = { kind:"rect", x1:+m[1], y1:+m[2], x2:+m[3], y2:+m[4], fill: fm ? fm[1] : "none" };
  } else if ((m = /^\(arc \(start (-?[\d.]+) (-?[\d.]+)\) \(mid (-?[\d.]+) (-?[\d.]+)\) \(end (-?[\d.]+) (-?[\d.]+)\)/.exec(str))){
    out = { kind:"arc", sx:+m[1], sy:+m[2], mx:+m[3], my:+m[4], ex:+m[5], ey:+m[6] };
  }
  _schBodyCache.set(str, out);
  return out;
}

/* Drop every schematic-local selection/interaction reference. Call after any wholesale
   State swap (undo/redo, project load/reset) or bulk wire clear (arrange), because those
   REPLACE the very objects these fields point at — a stale selSeg/selWire otherwise still
   references a wire that no longer exists in State.schWires, and a Delete on it can even
   resurrect the deleted wire's fragments (see Sch.deleteSegment). */
Sch.clearSelection = () => {
  Sch.selWire = null; Sch.selWires = null; Sch.selSeg = null; Sch.selLabel = null;
  Sch.boxSel = []; Sch.hover = null; Sch.drag = null;
  Sch.wireDraft = null; Sch.hotPin = null;
};

/* ---------- rendering ---------- */
Sch.render = () => {
  const cv = Sch.canvas; if (!cv) return;
  const ctx = Sch.ctx;
  ctx.setTransform(Sch.dpr, 0, 0, Sch.dpr, 0, 0);
  ctx.fillStyle = "#0d0f12";
  ctx.fillRect(0, 0, Sch.width, Sch.height);

  Sch.ensurePositions();
  const geo = Sch.geo();
  const comps = State.components.filter(c => geo.has(c.id) && typeof c.schX === "number");

  if (!comps.length){
    ctx.fillStyle = "#5a6470";
    ctx.font = "14px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("No components yet — place parts in the Visual editor, they appear here automatically.", Sch.width/2, Sch.height/2);
    ctx.textAlign = "left";
    return;
  }

  // a symbol's pins can move under the wires drawn to them (another symbol picked for the part, a
  // renamed transistor pin, a symbol redesign under saved wires) — pull every anchored wire end back
  // onto its pin tip so nets stay connected — once per rebuilt geometry, never mid-gesture (a wire
  // end being dragged, a part being moved or a wire being drawn is legitimately off its pin for a
  // moment and must not be re-routed)
  if (!Sch.drag && !Sch.wireDraft && Sch._healedGeo !== geo){
    Sch._healedGeo = geo;
    schHealAnchoredWires();
  }

  // drop labels whose component/pin (or wire) no longer exists (part deleted on the board, wire removed)
  if (State.schLabels.length){
    const ok = (l) => {
      if (l.wire != null) return !!schLabelAnchor(l, geo);
      const c = getComp(l.comp); return c && c.pins[l.pin];
    };
    if (State.schLabels.some(l => !ok(l))) State.schLabels = State.schLabels.filter(ok);
    if (Sch.selLabel && !State.schLabels.includes(Sch.selLabel)) Sch.selLabel = null;
  }

  const conn = schConnectivity(comps, geo);
  schDrawRatlines(ctx, comps, geo, conn);
  schDrawWires(ctx, conn);
  schDrawJunctions(ctx);
  for (const c of comps) schDrawSymbol(ctx, c, geo.get(c.id));
  schDrawPowerPins(ctx, comps, geo);
  schDrawNetLabels(ctx, comps, geo);
  schDrawOffPage(ctx, comps, geo);
  schDrawWireDraft(ctx);
  if (typeof AlignObj !== "undefined") AlignObj.drawSch(ctx);
  schDrawHotPin(ctx);
  schDrawMarquee(ctx);

  // transient red locator ring from a search jump — fades out over 5s
  if (Sch.flashMark){
    const now = (typeof performance !== "undefined" ? performance.now() : Date.now());
    const a = Math.max(0, 1 - (now - Sch.flashMark.t0) / 5000);
    if (a > 0){
      const X = schX2S(Sch.flashMark.x), Y = schY2S(Sch.flashMark.y);
      const r = Math.max(14, Sch.zoom * 3);
      ctx.save();
      ctx.globalAlpha = a;
      ctx.strokeStyle = "#ff2b2b"; ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.arc(X, Y, r, 0, Math.PI*2); ctx.stroke();
      ctx.beginPath(); ctx.arc(X, Y, r*0.5, 0, Math.PI*2); ctx.stroke();
      ctx.restore();
    }
  }
};

/* off-page connectors: a dashed line from the symbol out to the sheet edge ("to
   infinity"), one per off-page link, labelled with the destination page + part.
   Exits toward the nearest left/right edge; several links fan out vertically. */
function schDrawOffPage(ctx, comps, geo){
  Sch._xlinkHits = [];   // clickable edge-chevron rects, refreshed every render
  if (typeof Boards === "undefined" || !State.xlinks || !State.xlinks.length) return;
  ctx.save();
  ctx.font = "10px sans-serif";
  const idx = Boards.linkIndex();   // one pass — never compLinks() per part per frame
  for (const c of comps){
    const links = idx.byComp.get(c.id);
    if (!links || !links.length) continue;
    const g = geo.get(c.id);
    const X = schX2S(c.schX), Y = schY2S(c.schY);
    const halfW = ((g && g.w ? g.w : 10) / 2 + 1.5) * Sch.zoom;
    const right = (Sch.width - X) <= X;          // nearest horizontal edge
    let i = 0;
    for (const l of links){
      const o = idx.comp.get(l.a === c.id ? l.b : l.a);
      if (!o) continue;
      const y = Y + (i - (links.length - 1) / 2) * 16;
      const x0 = right ? X + halfW : X - halfW;
      const x1 = right ? Sch.width : 0;
      ctx.strokeStyle = "#b78aff"; ctx.globalAlpha = 0.75; ctx.lineWidth = 1.2;
      ctx.setLineDash([7, 5]);
      ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
      ctx.setLineDash([]);
      // chevron at the edge, pointing off the sheet
      ctx.fillStyle = "#b78aff"; ctx.globalAlpha = 0.95;
      const cx = right ? Sch.width - 1 : 1, dir = right ? -1 : 1;
      ctx.beginPath();
      ctx.moveTo(cx, y);
      ctx.lineTo(cx + dir * 7, y - 4.5);
      ctx.lineTo(cx + dir * 7, y + 4.5);
      ctx.closePath(); ctx.fill();
      // destination label riding the line near the edge
      const label = Boards.boardNameOf(o) + " · " + o.ref + (l.map ? " (" + Boards.linkPinsLabel(l, c) + ")" : "");
      ctx.textAlign = right ? "right" : "left";
      ctx.fillText(label, right ? Sch.width - 12 : 12, y - 4);
      const w = ctx.measureText(label).width + 20;
      Sch._xlinkHits.push({ x: right ? Sch.width - w - 4 : 0, y: y - 16, w: w + 8, h: 26, target: o });
      i++;
    }
  }
  ctx.textAlign = "left";
  ctx.restore();
}

/* thin blue ratlines: for each INCOMPLETE net, draw airwires BETWEEN its connected
   groups (a link lands on the nearest pin pair across the two groups) so the missing
   connections — and only the missing ones — are shown. Fully-connected nets (wired
   or net-labelled) draw nothing. */
function schDrawRatlines(ctx, comps, geo, conn){
  conn = conn || schConnectivity(comps, geo);
  const byNet = new Map();                          // netId -> [ [screenPt...] per group ]
  for (const [nid, info] of conn){
    if (info.complete) continue;                    // fully connected → no ratlines
    byNet.set(nid, info.groups.map(g => g.map(p => ({ x: schX2S(p.x), y: schY2S(p.y) }))));
  }
  const dragComp = Sch.drag && (Sch.drag.comp || (Sch.drag.group && Sch.drag.group[0] && Sch.drag.group[0].c));
  const hotNets = new Set();
  if (dragComp) for (const pin of dragComp.pins) if (pin.netId) hotNets.add(pin.netId);
  // wire tool: light up the net being routed (draft in progress, else the hovered pin's
  // net) so the airwires show where the wire still has to go
  let wireFocus = false;
  if (Sch.mode === "wire"){
    const nid = Sch.wireDraft ? (schNetOfAnchor(Sch.wireDraft.a) || Sch.wireDraft.netId)
              : (Sch.hotPin ? (Sch.hotPin.comp.pins[Sch.hotPin.pin] || {}).netId : null);
    if (nid){ hotNets.add(nid); wireFocus = true; }
  }

  const pass = (hot) => {
    ctx.strokeStyle = hot ? "#7ec3ff" : "#3f9bff";
    ctx.lineWidth = hot ? 1.8 : 1;
    ctx.globalAlpha = hot ? 1 : ((dragComp || wireFocus) ? 0.35 : 0.75);
    ctx.beginPath();
    for (const [netId, groups] of byNet){
      if (hotNets.has(netId) !== hot) continue;
      schPathGroups(ctx, groups);
    }
    ctx.stroke();
    if (hot){                                        // mark the still-unconnected pins
      ctx.fillStyle = "#7ec3ff";
      for (const [netId, groups] of byNet){
        if (!hotNets.has(netId)) continue;
        for (const g of groups) for (const p of g){ ctx.beginPath(); ctx.arc(p.x, p.y, 3, 0, Math.PI*2); ctx.fill(); }
      }
    }
  };
  pass(false);
  if (hotNets.size) pass(true);
  ctx.globalAlpha = 1;
}

/* airwires linking a net's disconnected GROUPS: MST over group centroids, but each
   link is drawn between the nearest pin pair across the two groups (so it touches
   real pins, showing exactly where a wire is still needed). Centroid star when the
   net is very fragmented. */
function schPathGroups(ctx, groups){
  const n = groups.length;
  if (n < 2) return;
  const reps = groups.map(g => { let x=0,y=0; for (const p of g){ x+=p.x; y+=p.y; } return { x:x/g.length, y:y/g.length }; });
  if (n > 60){
    let cx=0, cy=0; for (const r of reps){ cx+=r.x; cy+=r.y; } cx/=n; cy/=n;
    for (const r of reps){ ctx.moveTo(r.x, r.y); ctx.lineTo(cx, cy); }
    return;
  }
  const inTree = new Array(n).fill(false), dist = new Array(n).fill(Infinity), from = new Array(n).fill(0);
  inTree[0] = true;
  for (let i = 1; i < n; i++){ const dx = reps[i].x-reps[0].x, dy = reps[i].y-reps[0].y; dist[i] = dx*dx+dy*dy; }
  for (let k = 1; k < n; k++){
    let best = -1, bd = Infinity;
    for (let i = 0; i < n; i++) if (!inTree[i] && dist[i] < bd){ bd = dist[i]; best = i; }
    if (best < 0) break;
    inTree[best] = true;
    const pr = schNearestPair(groups[from[best]], groups[best]);
    ctx.moveTo(pr[0].x, pr[0].y); ctx.lineTo(pr[1].x, pr[1].y);
    for (let i = 0; i < n; i++){
      if (inTree[i]) continue;
      const dx = reps[i].x-reps[best].x, dy = reps[i].y-reps[best].y;
      const d = dx*dx+dy*dy;
      if (d < dist[i]){ dist[i] = d; from[i] = best; }
    }
  }
}

/* nearest pin pair between two screen-space groups (capped for huge groups) */
function schNearestPair(ga, gb){
  const A = ga.length > 24 ? ga.slice(0, 24) : ga;
  const B = gb.length > 24 ? gb.slice(0, 24) : gb;
  let bd = Infinity, ra = A[0], rb = B[0];
  for (const p of A) for (const q of B){
    const dx = p.x-q.x, dy = p.y-q.y, d = dx*dx+dy*dy;
    if (d < bd){ bd = d; ra = p; rb = q; }
  }
  return [ra, rb];
}

/* fixed power symbols: a GND bar / supply tick + name on each pin of a power net —
   replaces their airwires entirely (KiCad-style, far fewer wires). The symbol
   extends OUTWARD in the pin's own direction (honouring rotation/flips), so a
   left/right pin gets a sideways-leading symbol instead of one drawn over the
   part; the net-name text itself stays upright. */
function schDrawPowerPins(ctx, comps, geo){
  const s = Sch.zoom;
  const showText = s > 2.2;
  ctx.lineWidth = Math.max(1, Math.min(2, 0.22 * s));
  for (const c of comps){
    const g = geo.get(c.id);
    for (let i = 0; i < c.pins.length; i++){
      const pin = c.pins[i];
      if (!pin.netId) continue;
      const net = getNet(pin.netId);
      if (!schIsPowerNet(net)) continue;
      const p = schPinPos(c, i, geo); if (!p) continue;
      const pg = g && g.pins[i];
      const X = schX2S(p.x), Y = schY2S(p.y);
      const gnd = schIsGroundNet(net);
      // pin angles point INWARD (toward the body) — the symbol leads the other way
      const out = pg ? (schPinEffAngle(c, pg) + 180) % 360 : (gnd ? 270 : 90);
      const dirX = Math.cos(out * Math.PI/180), dirY = -Math.sin(out * Math.PI/180);  // screen
      ctx.strokeStyle = ctx.fillStyle = gnd ? "#9aa3ad" : "#ff8080";
      // draw in a frame where local +y = the outward direction
      ctx.save();
      ctx.translate(X, Y);
      ctx.rotate(Math.atan2(-dirX, dirY));
      ctx.beginPath();
      let tipMm;                       // where (along the lead) the text hangs off
      if (gnd){                        // lead out + 3 shrinking bars
        ctx.moveTo(0, 0); ctx.lineTo(0, 1.5*s);
        ctx.moveTo(-1.1*s, 1.5*s); ctx.lineTo(1.1*s, 1.5*s);
        ctx.moveTo(-0.7*s, 2.0*s); ctx.lineTo(0.7*s, 2.0*s);
        ctx.moveTo(-0.3*s, 2.5*s); ctx.lineTo(0.3*s, 2.5*s);
        tipMm = 3.3;
      } else {                         // lead out + supply bar
        ctx.moveTo(0, 0); ctx.lineTo(0, 1.5*s);
        ctx.moveTo(-0.9*s, 1.5*s); ctx.lineTo(0.9*s, 1.5*s);
        tipMm = 2.0;
      }
      ctx.stroke();
      ctx.restore();
      // upright net name just past the symbol tip, out in the same direction
      if (showText && !(gnd && /^gnd$/i.test(net.name))){
        ctx.font = (gnd ? 1.1 : 1.2) * s + "px sans-serif";
        const tx = X + dirX * tipMm * s, ty = Y + dirY * tipMm * s;
        if (out === 0){        ctx.textAlign = "left";   ctx.fillText(net.name, tx + 0.3*s, ty + 0.4*s); }
        else if (out === 180){ ctx.textAlign = "right";  ctx.fillText(net.name, tx - 0.3*s, ty + 0.4*s); }
        else if (out === 90){  ctx.textAlign = "center"; ctx.fillText(net.name, tx, ty - 0.3*s); }        // up
        else {                 ctx.textAlign = "center"; ctx.fillText(net.name, tx, ty + 1.1*s); }        // down
      }
    }
  }
  ctx.textAlign = "left";
}

/* ---------- net labels ----------
   Auto labels (checkbox): every connected, non-power pin shows its net name just
   past the pin tip, sticking OUT in the pin's direction — faint, display only.
   Manual labels (N / context menu, State.schLabels): stronger, selectable, movable;
   they follow their pin when the part moves/rotates/flips. */
function schDrawNetLabels(ctx, comps, geo){
  Sch._labelRects = [];
  const s = Sch.zoom;
  if (s <= 2.2) return;
  const fpx = Math.max(8, 1.15 * s);
  ctx.font = fpx + "px sans-serif";
  const manual = new Set(State.schLabels.filter(l => l.wire == null).map(l => l.comp + ":" + l.pin));
  const auto = schAutoLabelsOn();

  // auto labels — a net whose pins all sit stacked on one point is connected by
  // contact, so its labels are suppressed (they come back the moment a third pin
  // elsewhere joins the net or the stack is pulled apart)
  if (auto){
    const touching = schFullyTouchingNets(comps, geo);
    const single = schSinglePinNets();
    // pins that a drawn wire already ties to another pin of their net: the wire says it all,
    // so neither end carries a label (labels only mark pins that are NOT wired together)
    const wired = new Set();
    for (const info of schConnectivity(comps, geo, true).values())
      for (const grp of info.groups) if (grp.length > 1) for (const q of grp) wired.add(q.key);
    // what the exports write: pins whose wire run (even an open-ended stub) carries the net name
    // by a label at the run — corner/open end — don't also get their own pin-tip label
    const plan = State.schWires.length ? schExportLabelPlan(schExportWires(), geo) : null;
    ctx.fillStyle = "rgba(111,146,184,0.62)";
    for (const c of comps){
      const g = geo.get(c.id);
      if (g && (g.isBox || g.isConn)) continue;      // ICs/connectors name pins inside the box instead
      for (let i = 0; i < c.pins.length; i++){
        const pin = c.pins[i];
        if (!pin.netId || manual.has(c.id + ":" + i)) continue;
        if (touching.has(pin.netId) || single.has(pin.netId) || wired.has(c.id + ":" + i)) continue;
        if (plan && plan.skip.has(c.id + ":" + i)) continue;
        const net = getNet(pin.netId);
        if (!net || schIsPowerNet(net)) continue;
        const pg = g.pins[i]; if (!pg) continue;
        const p = schPinPos(c, i, geo); if (!p) continue;
        schLabelText(ctx, net.name, schX2S(p.x), schY2S(p.y), schPinEffAngle(c, pg), s, false);
      }
    }
    // wired runs of a partially-wired net: ONE label per run at a wire corner/end (what the
    // exports write) instead of one on every pin — only where no manual label covers the run
    if (plan){
      for (const f of plan.free){
        if (!f.auto) continue;
        const net = getNet(f.netId); if (!net) continue;
        schLabelText(ctx, net.name, schX2S(f.x), schY2S(f.y), (f.dir + 180) % 360, s, false);
      }
    }
  }

  // manual labels (on a pin tip, or on a wire)
  for (const lab of State.schLabels){
    const p = schLabelAnchor(lab, geo); if (!p) continue;
    const net = p.netId ? getNet(p.netId) : null;
    const text = net ? net.name : "(no net)";
    const X = schX2S(p.x + lab.dx), Y = schY2S(p.y + lab.dy);
    const wpx = ctx.measureText(text).width;
    const sel = lab === Sch.selLabel;
    // leader line from the pin to the label plate (nearest point of the plate) when the text
    // has been moved away, so it's always clear which pin the label belongs to
    {
      const px = schX2S(p.x), py = schY2S(p.y);
      const rx0 = X - 3, ry0 = Y - fpx + 1, rx1 = X + wpx + 3, ry1 = Y + 6;
      const qx = Math.max(rx0, Math.min(rx1, px)), qy = Math.max(ry0, Math.min(ry1, py));
      if (Math.hypot(qx - px, qy - py) > 4){
        ctx.strokeStyle = sel ? "#4da3ff" : "rgba(143,208,255,0.75)";
        ctx.lineWidth = 1.1;
        ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(qx, qy); ctx.stroke();
      }
    }
    // leader dot on the pin + label text with a subtle plate
    ctx.fillStyle = sel ? "#4da3ff" : "#8fd0ff";
    ctx.beginPath(); ctx.arc(schX2S(p.x), schY2S(p.y), 2, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = sel ? "rgba(77,163,255,0.22)" : "rgba(20,28,38,0.75)";
    ctx.fillRect(X - 3, Y - fpx + 1, wpx + 6, fpx + 5);
    if (sel){ ctx.strokeStyle = "#4da3ff"; ctx.lineWidth = 1.2; ctx.strokeRect(X - 3, Y - fpx + 1, wpx + 6, fpx + 5); }
    ctx.fillStyle = net ? "#8fd0ff" : "#e0b34a";
    ctx.textAlign = "left";
    ctx.fillText(text, X, Y);
    Sch._labelRects.push({ lab, x: X - 3, y: Y - fpx + 1, w: wpx + 6, h: fpx + 5 });
  }
}

/* place label text sticking out along the pin's outward direction */
function schLabelText(ctx, text, X, Y, effAngle, s, plate){
  const out = (effAngle + 180) % 360;   // pins point inward — labels go the other way
  const gap = 0.7 * s;
  ctx.textAlign = "left";
  if (out === 0){ ctx.textAlign = "left";  ctx.fillText(text, X + gap, Y + 0.4*s); }
  else if (out === 180){ ctx.textAlign = "right"; ctx.fillText(text, X - gap, Y + 0.4*s); }
  else if (out === 90){  ctx.textAlign = "center"; ctx.fillText(text, X, Y - gap); }         // up
  else {                 ctx.textAlign = "center"; ctx.fillText(text, X, Y + gap + 0.9*s); } // down
  ctx.textAlign = "left";
}

/* ---------- schematic wires ---------- */
function schDrawWires(ctx, conn){
  const stat = conn || schConnectivity(null, Sch.geo());
  const boxWs = schBoxWires(), clash = schNetClashes().wires;
  for (const w of State.schWires){
    const pts = w.points;
    if (!pts || pts.length < 2) continue;
    const sel = w === Sch.selWire || (Sch.selWires && Sch.selWires.includes(w)) || boxWs.includes(w);
    // an end counts as landed when anchored to a pin OR sitting on another wire
    // of the same net (T junction — drawn as a filled dot). Net comparison uses the
    // EFFECTIVE net (re-derived from anchors) so a wire drawn while net-less still matches.
    const wn = schWireNet(w);
    const sameNet = State.schWires.filter(x => { if (x === w) return false; const xn = schWireNet(x); return !xn || !wn || xn === wn; });
    const aOn = !!w.a || !!schWireOnPoint(pts[0], w, sameNet);
    const bOn = !!w.b || !!schWireOnPoint(pts[pts.length-1], w, sameNet);
    const good = aOn && bOn && !clash.has(w) && (!wn || (stat.get(wn) || { complete: true }).complete);
    ctx.strokeStyle = sel ? "#4da3ff" : (good ? SCH_WIRE_OK : SCH_WIRE_BAD);
    ctx.lineWidth = sel ? 2.4 : 1.6;
    ctx.lineJoin = "round"; ctx.lineCap = "round";
    ctx.beginPath();
    pts.forEach((p, i) => i ? ctx.lineTo(schX2S(p.x), schY2S(p.y)) : ctx.moveTo(schX2S(p.x), schY2S(p.y)));
    ctx.stroke();
    // connection dots on anchored ends; an open end gets a hollow red ring
    ctx.fillStyle = ctx.strokeStyle;
    const endDot = (p, anchored) => {
      const X = schX2S(p.x), Y = schY2S(p.y);
      ctx.beginPath(); ctx.arc(X, Y, 2.2, 0, Math.PI*2);
      if (anchored) ctx.fill();
      else { ctx.strokeStyle = SCH_WIRE_BAD; ctx.lineWidth = 1.4; ctx.stroke(); ctx.strokeStyle = sel ? "#4da3ff" : (good ? SCH_WIRE_OK : SCH_WIRE_BAD); }
    };
    endDot(pts[0], aOn);
    endDot(pts[pts.length-1], bOn);
    // shift-selected single segment → highlight it (Delete removes just this leg)
    if (Sch.selSeg && Sch.selSeg.w === w && pts[Sch.selSeg.i + 1]){
      const a = pts[Sch.selSeg.i], b = pts[Sch.selSeg.i + 1];
      ctx.strokeStyle = "#ff9d3d"; ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(schX2S(a.x), schY2S(a.y)); ctx.lineTo(schX2S(b.x), schY2S(b.y));
      ctx.stroke();
    }
  }
}

/* junction dots where 3+ wire conductors meet — a small filled node, sized to about half a
   pin-name letter and scaling with zoom, so a real branch point reads clearly without the
   heavy blob. A point's incidence count decides it (≥3 → junction):
     · each wire SEGMENT contributes +1 at each of its two endpoints, so a polyline's
       interior VERTEX (a corner) accrues +2 and a plain end +1;
     · an ANCHORED wire end adds +1 more — the pin it lands on is itself a conductor, so a
       wire whose end merely TOUCHES another wire's anchored end still totals 3 (fixes the
       "no dot on a corner / anchor" case);
     · a wire vertex landing on the INTERIOR of another wire's straight run adds +2 (that
       run passes through — a T onto a mid-segment).
   Pins are never counted on their own, so two part pins touching (with a single wire on
   them) stay a plain 2-conductor node — no dot. Crossings with no shared vertex/end aren't
   junctions either (KiCad semantics). */
/* the junction points (schematic mm) for a set of wires — the single rule behind the editor's
   dots AND every schematic export (KiCad / EasyEDA Std / Pro). `wires` defaults to all of them;
   the exporters pass only the wires they actually write out. */
function schJunctionPoints(wires){
  wires = wires || State.schWires;
  if (!wires || wires.length < 2 || wires.length > 4000) return [];
  const key = (x, y) => Math.round(x * 10) + "," + Math.round(y * 10);
  // counts are tracked PER NET (null net = wildcard) so coincident vertices of
  // DIFFERENT nets never add up to a false junction dot between unconnected wires
  const netOf = new Map(wires.map(w => [w, schWireNet(w) || null]));
  const box = new Map(wires.filter(w => w.points && w.points.length > 1).map(w => [w, schWireBox(w)]));
  const inc = new Map();                              // key -> {x,y,by:Map(net->n)}
  const bump = (x, y, n, net) => {
    const k = key(x, y);
    let e = inc.get(k); if (!e) inc.set(k, e = { x, y, by: new Map() });
    e.by.set(net, (e.by.get(net) || 0) + n);
  };
  // (1) segment endpoints (corners score +2, ends +1) and (1b) the pin behind an anchor
  for (const w of wires){
    const p = w.points; if (!p || p.length < 2) continue;
    const wn = netOf.get(w);
    for (let i = 0; i + 1 < p.length; i++){
      if (Math.abs(p[i].x - p[i+1].x) < 0.005 && Math.abs(p[i].y - p[i+1].y) < 0.005) continue;   // zero-length step
      bump(p[i].x, p[i].y, 1, wn); bump(p[i+1].x, p[i+1].y, 1, wn);
    }
    if (w.a) bump(p[0].x, p[0].y, 1, wn);
    if (w.b) bump(p[p.length - 1].x, p[p.length - 1].y, 1, wn);
  }
  // (2) a vertex landing mid-segment of ANOTHER wire (same/wildcard net only) → that
  // wire passes through (+2)
  for (const w of wires){
    const p = w.points; if (!p || p.length < 2) continue;
    const wn = netOf.get(w);
    for (const v of p){
      const vk = key(v.x, v.y);
      for (const [o, b] of box){
        if (o === w || v.x < b.lx || v.x > b.hx || v.y < b.ly || v.y > b.hy) continue;
        const on = netOf.get(o);
        if (wn && on && wn !== on) continue;            // foreign net — a touch, not a join
        const op = o.points;
        let atVertex = false;
        for (const q of op){ if (key(q.x, q.y) === vk){ atVertex = true; break; } }
        if (atVertex) continue;                         // shared vertex — already counted in (1)
        for (let i = 0; i + 1 < op.length; i++)
          if (distToSeg(v.x, v.y, op[i], op[i+1]) <= 0.05){ bump(v.x, v.y, 2, wn || on); break; }
      }
    }
  }
  const out = [];
  for (const e of inc.values()){
    // a junction needs ≥3 conductors of ONE compatible net group (wildcards join any)
    const wild = e.by.get(null) || 0;
    let best = wild;
    for (const [net, n] of e.by) if (net) best = Math.max(best, n + wild);
    if (best >= 3) out.push({ x: e.x, y: e.y });
  }
  return out;
}

function schDrawJunctions(ctx){
  const pts = schJunctionPoints();
  if (!pts.length) return;
  // size: ~half a pin-name letter (font is 1.15·zoom px tall), scaling with zoom
  const r = Math.max(1.8, 0.3 * Sch.zoom);
  ctx.fillStyle = SCH_WIRE_OK;
  for (const e of pts){
    ctx.beginPath();
    ctx.arc(schX2S(e.x), schY2S(e.y), r, 0, Math.PI * 2);
    ctx.fill();
  }
}

function schDrawWireDraft(ctx){
  const d = Sch.wireDraft;
  if (Sch.mode !== "wire") return;
  if (d && d.points.length){
    ctx.strokeStyle = SCH_WIRE_OK;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    d.points.forEach((p, i) => i ? ctx.lineTo(schX2S(p.x), schY2S(p.y)) : ctx.moveTo(schX2S(p.x), schY2S(p.y)));
    ctx.stroke();
    if (d.preview && d.preview.length){
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      const last = d.points[d.points.length-1];
      ctx.moveTo(schX2S(last.x), schY2S(last.y));
      for (const p of d.preview) ctx.lineTo(schX2S(p.x), schY2S(p.y));
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // highlight the start anchor pin for the whole draft
    const a = d.points[0];
    ctx.strokeStyle = "#7ec3ff"; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(schX2S(a.x), schY2S(a.y), 5.5, 0, Math.PI*2); ctx.stroke();
  }
}

/* ring around the pin the wire tool would anchor to */
function schDrawHotPin(ctx){
  if (Sch.mode !== "wire" || !Sch.hotPin) return;
  const p = Sch.hotPin.pos;
  ctx.strokeStyle = "#ffd24d"; ctx.lineWidth = 1.8;
  ctx.beginPath(); ctx.arc(schX2S(p.x), schY2S(p.y), 6.5, 0, Math.PI*2); ctx.stroke();
}

function schDrawMarquee(ctx){
  const d = Sch.drag;
  // live marquee
  if (d && d.kind === "marquee" && d.moved){
    const x = Math.min(schX2S(d.sx), schX2S(d.x)), y = Math.min(schY2S(d.sy), schY2S(d.y));
    const w = Math.abs(schX2S(d.x) - schX2S(d.sx)), h = Math.abs(schY2S(d.y) - schY2S(d.sy));
    ctx.strokeStyle = "#4da3ff"; ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.fillStyle = "rgba(77,163,255,0.08)";
    ctx.fillRect(x, y, w, h); ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);
  }
}

/* collinear-overlap length between segment A-B and C-D (0 when they merely cross, are
   perpendicular, or don't share a line). Crossings are fine — only wires lying ON TOP of
   each other count. */
function schSegOverlapLen(a, b, c, d){
  const eps = 0.03;
  const aH = Math.abs(a.y - b.y) < eps, cH = Math.abs(c.y - d.y) < eps;
  const aV = Math.abs(a.x - b.x) < eps, cV = Math.abs(c.x - d.x) < eps;
  if (aH && cH && Math.abs(a.y - c.y) < eps){                 // both horizontal, same row
    const lo = Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x));
    const hi = Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x));
    return Math.max(0, hi - lo);
  }
  if (aV && cV && Math.abs(a.x - c.x) < eps){                 // both vertical, same column
    const lo = Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y));
    const hi = Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y));
    return Math.max(0, hi - lo);
  }
  return 0;
}

/* total length a candidate path (points starting from `start`) would lie on top of any
   existing schematic wire. Used to pick the elbow that avoids overlapping straights. */
function schPathOverlap(start, pathPts){
  let prev = start, total = 0;
  for (const q of pathPts){
    for (const w of State.schWires)
      for (let i = 0; i < w.points.length - 1; i++)
        total += schSegOverlapLen(prev, q, w.points[i], w.points[i + 1]);
    prev = q;
  }
  return total;
}

/* 90°-snapped path from L to target T: straight when aligned, else one corner.
   prevDir ("h"/"v"/null) = direction of the previous segment; Sch.axisPref (R while
   drafting) forces which leg comes first. With no forced preference the elbow that lies
   on top of existing wires the LEAST wins (crossings are fine, overlapping straights are
   not), falling back to prev-segment alternation / the long axis on a tie. */
function schOrthoPath(L, T, prevDir){
  if (Math.abs(L.x - T.x) < 0.01 || Math.abs(L.y - T.y) < 0.01) return [T];
  const hPath = [{ x: T.x, y: L.y }, T];   // horizontal leg first
  const vPath = [{ x: L.x, y: T.y }, T];   // vertical leg first
  if (Sch.axisPref === "h") return hPath;  // explicit R-key preference wins on every corner
  if (Sch.axisPref === "v") return vPath;
  const ho = schPathOverlap(L, hPath), vo = schPathOverlap(L, vPath);
  if (ho + 0.05 < vo) return hPath;        // clearly less overlap one way → take it
  if (vo + 0.05 < ho) return vPath;
  // tie (usually both zero) → old behaviour: alternate off the previous leg, else long axis
  const horizFirst = prevDir === "h" ? false : prevDir === "v" ? true
                   : Math.abs(T.x - L.x) >= Math.abs(T.y - L.y);
  return horizFirst ? hPath : vPath;
}
function schSegDir(a, b){ return Math.abs(a.y - b.y) < 0.01 ? "h" : Math.abs(a.x - b.x) < 0.01 ? "v" : null; }

/* nearest pin within `tol` screen px of a screen point, or null */
function schFindPin(sx, sy, tol){
  tol = tol || 15;
  const geo = Sch.geo();
  let best = null, bd = tol * tol;
  for (const c of State.components){
    const g = geo.get(c.id);
    if (!g || typeof c.schX !== "number") continue;
    for (let i = 0; i < c.pins.length; i++){
      const p = schPinPos(c, i, geo); if (!p) continue;
      const dx = schX2S(p.x) - sx, dy = schY2S(p.y) - sy;
      const d = dx*dx + dy*dy;
      if (d < bd){ bd = d; best = { comp: c, pin: i, pos: p }; }
    }
  }
  return best;
}

/* net of a wire anchor, or null */
function schNetOfAnchor(an){
  if (!an) return null;
  const c = getComp(an.comp);
  return c ? (c.pins[an.pin] || {}).netId || null : null;
}

/* a wire's EFFECTIVE net: its stored netId if set, else re-derived live from whichever
   end is anchored to a pin. A wire drawn from a then-netless pin keeps netId:null forever
   even after the pin gets a net in the Visual editor — trusting the stored value alone
   would leave the net reporting incomplete (ratlines linger, exporter never suppresses
   its labels). Deriving it lazily keeps connectivity + export honest without mutating the
   stored wire. */
function schWireNet(w){
  return (w && w.netId) || schNetOfAnchor(w && w.a) || schNetOfAnchor(w && w.b) || null;
}

/* the spots where two wires meet: an end or a corner of one lying on the other */
function schWireContacts(v, w){
  return v.points.filter(p => schWireOnPoint(p, null, [w])).concat(w.points.filter(p => schWireOnPoint(p, null, [v])));
}

/* Pins [{comp, pinIdx, was}] were just put on another net by hand, or taken off theirs; `was` = the net they
   had. The wires at such a pin were drawn for that net. Where they lead to a pin that is on a different net
   now, they would go on joining the two — on the sheet and in every export — so they come off the pin,
   back to the next spot where another wire or a pin meets them: the rest still connects the others. Where
   they lead nowhere else (open ends, pins without a net, pins that got the same net in the same step) they
   stay and take the new net. Works on whichever page a part is on; part of the caller's undo step. */
function schReleasePins(pins){
  boardsSyncScalars();
  const key = (an) => an.comp + ":" + an.pin;
  const near = (p, q) => Math.abs(p.x - q.x) < 0.05 && Math.abs(p.y - q.y) < 0.05;
  const endOf = (w, e) => w.points[e === "a" ? 0 : w.points.length - 1];
  const sameNet = (m, n) => !m || !n || m === n;                 // no net = wildcard, as everywhere on the sheet
  let off = 0;
  for (const bd of State.boards){
    const wires = (bd.schWires || []).filter(w => w.points && w.points.length > 1);
    const parts = new Map(bd.components.map(c => [c.id, c]));
    const netOf = (an) => { const c = an && parts.get(an.comp); return (c && c.pins[an.pin] || {}).netId || null; };
    const was = new Map();                                       // the changed pins of this page -> the net they had
    for (const p of pins){
      const an = { comp: p.comp.id, pin: p.pinIdx };
      if (parts.get(an.comp) === p.comp && netOf(an) !== (p.was || null)) was.set(key(an), p.was || null);
    }
    if (!wires.length || !was.size) continue;
    const before = (an) => an && was.has(key(an)) ? was.get(key(an)) : netOf(an);
    const old = new Map(wires.map(w => [w, w.netId || before(w.a) || before(w.b) || null]));   // each wire's net so far

    // the wire ends at those pins: anchored there, or an open end left lying on the pin's tip
    const ends = [], tips = [];
    for (const w of wires) for (const e of ["a", "b"]) if (w[e] && was.has(key(w[e]))){
      ends.push({ w, e, pin: w[e] });
      tips.push({ ...endOf(w, e), pin: w[e] });
    }
    for (const w of wires) for (const e of ["a", "b"]) if (!w[e]){
      const t = tips.find(t => near(t, endOf(w, e)) && sameNet(old.get(w), was.get(key(t.pin))));
      if (t) ends.push({ w, e, pin: t.pin });
    }
    // two wires are one run when they share a pin or meet somewhere — not counting the changed pins: what
    // only comes together there is decided wire by wire
    const joined = (v, w) => sameNet(old.get(v), old.get(w)) && (
      [v.a, v.b].some(p => p && !was.has(key(p)) && [w.a, w.b].some(q => q && key(q) === key(p))) ||
      schWireContacts(v, w).some(p => !tips.some(t => near(t, p))));
    const runs = new Map();                                      // wire -> all wires of its run
    for (const t of ends) if (!runs.has(t.w)){
      const run = new Set([t.w]);
      for (const v of run) for (const w of wires) if (!run.has(w) && joined(v, w)) run.add(w);
      for (const w of run) runs.set(w, [...run]);
    }
    const cut = [], torn = new Set();                            // wire ends that come off · all wires of their runs
    for (const t of ends){
      const now = netOf(t.pin), run = runs.get(t.w);
      if (run.some(w => [w.a, w.b].some(an => an && key(an) !== key(t.pin) && netOf(an) && netOf(an) !== now))){
        cut.push(t); run.forEach(w => torn.add(w));
      } else for (const w of run) w.netId = now;
    }
    if (!cut.length) continue;
    off += new Set(cut.map(t => t.w)).size;
    for (const t of cut){ t.w[t.e] = null; t.w.netId = old.get(t.w); }
    // an open end resting on a wire that goes is pulled back along with it
    for (const w of torn) for (const e of ["a", "b"])
      if (!w[e] && !cut.some(t => t.w === w && t.e === e) && [...torn].some(v => v !== w && schWireOnPoint(endOf(w, e), null, [v])))
        cut.push({ w, e, loose: true });

    // the other pins these wires lead to. Where a wire runs over one of their tips, it can end there
    const pinsAt = [...torn].flatMap(w => ["a", "b"].filter(e => w[e]).map(e => ({ ...endOf(w, e), an: w[e] })));

    // what is left of w only runs along v, from the same pins: two wires that had shared their first leg
    const doubles = (w, v) => v !== w && [w.a, w.b].every(p => !p || [v.a, v.b].some(q => q && key(q) === key(p))) &&
      w.points.every((p, i) => !i || v.points.some((q, j) => j && [w.points[i-1], p].every(r => distToSeg(r.x, r.y, v.points[j-1], q) < 0.05)));

    // shorten every end to the nearest spot where another wire of the run, or one of those pins, still
    // meets its wire, until nothing changes; a wire that meets nothing is dropped
    for (let again = true; again; ){
      again = false;
      for (const t of cut){
        if (!torn.has(t.w) || t.w[t.e]) continue;
        const pts = t.e === "a" ? t.w.points : t.w.points.slice().reverse();
        const mine = pinsAt.filter(q => sameNet(netOf(q.an), old.get(t.w)));
        const spots = [...torn].filter(v => v !== t.w && sameNet(old.get(v), old.get(t.w))).flatMap(v => schWireContacts(t.w, v)).concat(mine);
        let hit = null, run = 0;
        for (let i = 0; i + 1 < pts.length && !hit; i++){
          for (const s of spots){
            const q = projectOnSeg(s.x, s.y, pts[i], pts[i+1]), d = Math.hypot(q.x - pts[i].x, q.y - pts[i].y);
            if (q.d <= 0.05 && (t.loose || run + d > 0.05) && (!hit || d < hit.d)) hit = { d, i, x: q.x, y: q.y };
          }
          if (!hit) run += Math.hypot(pts[i+1].x - pts[i].x, pts[i+1].y - pts[i].y);
        }
        if (hit && near(hit, pts[pts.length - 1])) hit = null;   // nothing in between: only its own other end is left
        const pin = hit && mine.find(q => near(q, hit));
        if (pin) t.w[t.e] = { ...pin.an };
        if (hit && t.loose && run + hit.d <= 0.05) continue;     // it is connected right where it ends
        t.loose = again = true;
        const rest = hit ? pts.slice(hit.i + 1) : [];
        if (hit && !near(hit, rest[0])) rest.unshift({ x: hit.x, y: hit.y });
        if (rest.length > 1) t.w.points = t.e === "a" ? rest : rest.reverse();
        if (rest.length < 2 || [...torn].some(v => doubles(t.w, v))) torn.delete(t.w);
      }
    }
    const gone = new Set(cut.map(t => t.w).filter(w => !torn.has(w)));
    bd.schWires = bd.schWires.filter(w => !gone.has(w));
    if (bd === activeBoard()) State.schWires = bd.schWires;      // the top-level array is the live one
  }
  if (!off) return;
  Sch.selWire = null; Sch.selWires = null; Sch.selSeg = null;
  const one = pins.length === 1 && pins[0];
  UI.warn(off + " schematic wire" + (off === 1 ? "" : "s") + " taken off " +
    (one ? one.comp.ref + "." + one.comp.pins[one.pinIdx].num + " — its net changed" : "the pins — their net changed"));
}

/* a board component is being deleted — remove the schematic wires anchored to its pins
   and any manual net labels pinned to it, so nothing is left dangling on a ghost part.
   Called from the delete paths (inside their pushUndo, so it's part of that undo step). */
function schForgetComp(compId){
  if (State.schWires && State.schWires.length)
    State.schWires = State.schWires.filter(w =>
      !(w.a && w.a.comp === compId) && !(w.b && w.b.comp === compId));
  if (State.schLabels && State.schLabels.length)
    State.schLabels = State.schLabels.filter(l => l.comp !== compId);
}

/* may a dragged free wire end of `w` legally land on `pin` ({comp,pin})? Only when they
   share a net (or either side is still net-less). Keeps an end from snapping onto — or
   anchoring to — a different-net pin. */
function schWireEndPinOK(w, pin){
  const wireNet = w.netId || schNetOfAnchor(w.a) || schNetOfAnchor(w.b);
  const pinNet = schNetOfAnchor({ comp: pin.comp.id, pin: pin.pin });
  return !wireNet || !pinNet || wireNet === pinNet;
}

/* wires whose endpoint is anchored to a pin of `comp` follow the pin when the part
   moves/rotates/flips; the neighbouring point is shifted to keep every bend at 90° */
/* T-junctions on wire `h`: free wire ENDS (a/b not anchored to a pin) of other same-net wires
   that sit on h's path. Returned in order along h (start → end) as {v, key, p}. These are the
   "branches" that only stay connected while h keeps passing through their end point. */
function schJunctionsOn(h){
  const wn = schWireNet(h), out = [];
  const pts = h.points;
  for (const v of State.schWires){
    if (v === h) continue;
    const vn = schWireNet(v);
    if (wn && vn && wn !== vn) continue;
    for (const key of ["a", "b"]){
      if (v[key]) continue;                                   // anchored to a pin → not a free end
      const p = v.points[key === "a" ? 0 : v.points.length - 1];
      let along = -1, run = 0;
      for (let i = 0; i + 1 < pts.length; i++){
        const L = Math.hypot(pts[i+1].x - pts[i].x, pts[i+1].y - pts[i].y);
        if (distToSeg(p.x, p.y, pts[i], pts[i+1]) <= 0.05){
          along = run + Math.hypot(p.x - pts[i].x, p.y - pts[i].y); break;
        }
        run += L;
      }
      if (along >= 0) out.push({ v, key, p: { x: p.x, y: p.y }, along });
    }
  }
  out.sort((x, y) => x.along - y.along);
  return out;
}

/* Repair wires whose anchored end no longer sits on its pin tip: the symbol geometry changed
   after the wire was drawn (connector symbols got shorter pins, a symbol override changed…).
   Re-uses schUpdateWiresFor so the neighbouring segment follows and nothing goes diagonal.
   Cheap no-op when every anchor already matches (the normal case). Returns true if it fixed any. */
function schHealAnchoredWires(){
  const wires = State.schWires;
  if (!wires || !wires.length) return false;
  const geo = Sch.geo();
  const stale = new Set();
  let revived = false;
  for (const w of wires){
    if (w.points && w.points.length < 2 && schReviveWire(w, geo)) revived = true;   // collapsed 1-point wire between two pins
    const pts = w.points; if (!pts || pts.length < 2) continue;
    for (const key of ["a", "b"]){
      const an = w[key];
      if (!an || an.comp == null || stale.has(an.comp)) continue;
      const c = getComp(an.comp); if (!c) continue;
      const p = schPinPos(c, an.pin, geo); if (!p) continue;
      const e = key === "a" ? pts[0] : pts[pts.length - 1];
      if (Math.abs(e.x - p.x) > 0.05 || Math.abs(e.y - p.y) > 0.05) stale.add(an.comp);
    }
  }
  for (const id of stale){ const c = getComp(id); if (c) schUpdateWiresFor(c); }
  return stale.size > 0 || revived;
}

function schUpdateWiresFor(comp, movingIds){
  const geo = Sch.geo();
  const translating = !!movingIds;                   // a pure move (group / nudge / drag), not rotate / flip
  const moving = movingIds || new Set([comp.id]);   // comps being moved together with this one
  // a wire with BOTH ends on this part (a loop between two of its pins) moves as one rigid piece
  // when the part just translates — re-routing each end separately tears its bends apart.
  // Wires resting a free end on it ride along.
  for (const w of State.schWires){
    if (!w.a || !w.b || w.a.comp !== comp.id || w.b.comp !== comp.id) continue;
    const pa = schPinPos(comp, w.a.pin, geo), pb = schPinPos(comp, w.b.pin, geo);
    const pts = w.points; if (!pa || !pb || pts.length < 2) continue;
    const dxa = pa.x - pts[0].x, dya = pa.y - pts[0].y;
    const dxb = pb.x - pts[pts.length - 1].x, dyb = pb.y - pts[pts.length - 1].y;
    if (Math.abs(dxa - dxb) > 0.01 || Math.abs(dya - dyb) > 0.01) continue;      // rotated/flipped → re-route below
    schShiftWires([w], dxa, dya);
  }
  for (const w of State.schWires){
    let touched = false;
    if (w.points && w.points.length < 2) schReviveWire(w, geo);   // an old collapsed 1-point wire gets its geometry back
    // branches hanging off this wire BEFORE it is re-routed (see the repair below)
    let junctions = null, orig = null, movedKeys = [], hd = null;
    for (const key of ["a", "b"]){
      const an = w[key];
      if (!an || an.comp !== comp.id) continue;
      const p = schPinPos(comp, an.pin, geo);
      if (!p) continue;
      if (!junctions){ junctions = schJunctionsOn(w); orig = w.points.map(q => ({ x: q.x, y: q.y })); }
      movedKeys.push(key);
      const pts = w.points;
      const endIdx = key === "a" ? 0 : pts.length - 1;
      const old = pts[endIdx];
      if (!hd) hd = { x: p.x - old.x, y: p.y - old.y };       // how far this wire's pin moved
      if (pts.length > 2){
        const nb = pts[endIdx + (endIdx === 0 ? 1 : -1)];
        if (Math.abs(nb.y - old.y) < 0.01) nb.y = p.y;        // adjoining segment was horizontal
        else if (Math.abs(nb.x - old.x) < 0.01) nb.x = p.x;   // …or vertical
      }
      pts[endIdx] = { x: p.x, y: p.y };
      touched = true;
    }
    // Branches that move WITH this part (a branch wire anchored to a moving part and resting its
    // free end on this wire) must not be left behind: the junction RIDES the host leg it sits on
    // (that leg shifted with the pin) instead of the host being bent back through the old point.
    const rideJ = [];
    if (touched && junctions && junctions.length){
      const keepJ = [];
      for (const j of junctions){
        const bv = j.v;
        const withUs = (bv.a && moving.has(bv.a.comp)) || (bv.b && moving.has(bv.b.comp));
        let delta = null;
        if (withUs && w.points.length === orig.length){
          for (let i = 0; i + 1 < orig.length && !delta; i++){
            if (distToSeg(j.p.x, j.p.y, orig[i], orig[i+1]) > 0.05) continue;
            const A = w.points[i], B = w.points[i+1], dir = schSegDir(orig[i], orig[i+1]);
            const ddx = A.x - orig[i].x, ddy = A.y - orig[i].y, EPS = 0.005;
            if (dir === "h" && Math.abs(A.y - B.y) < 0.01){
              if (Math.abs(ddy) > EPS) delta = { x: 0, y: ddy };                         // the leg itself moved
              else if (translating && hd && Math.abs(hd.x) > EPS){                       // leg stays: slide ALONG it
                const nx = Math.min(Math.max(j.p.x + hd.x, Math.min(A.x, B.x)), Math.max(A.x, B.x));
                delta = { x: nx - j.p.x, y: 0 };
                if (Math.abs(delta.x - hd.x) > 0.005) delta = null;           // would run off the leg → keep the junction fixed
              }
            } else if (dir === "v" && Math.abs(A.x - B.x) < 0.01){
              if (Math.abs(ddx) > EPS) delta = { x: ddx, y: 0 };
              else if (translating && hd && Math.abs(hd.y) > EPS){
                const ny = Math.min(Math.max(j.p.y + hd.y, Math.min(A.y, B.y)), Math.max(A.y, B.y));
                delta = { x: 0, y: ny - j.p.y };
                if (Math.abs(delta.y - hd.y) > 0.005) delta = null;
              }
            }
          }
        }
        if (!delta){ keepJ.push(j); continue; }
        if (delta.x || delta.y) rideJ.push({ r: { w: bv, idx: j.key === "a" ? 0 : bv.points.length - 1 }, delta });
      }
      junctions = keepJ;
      for (const rj of rideJ) schMoveRider(rj.r, rj.delta.x, rj.delta.y);   // (a `continue` below would skip a later apply)
    }
    // short wire with a moved anchored end → re-route it as a clean straight/L run so it
    // never goes diagonal. This also covers a 2-point wire with ONE free end (every
    // T-junction branch is a:null,b:pin, or vice-versa): its free/T-landed end stays put
    // (keeping the junction) while an inserted elbow keeps the 90° invariant that
    // schWireSegPoint / schSegDir / the overlap tests all rely on. Only `touched` wires
    // reach here, so at least one end is anchored to the moved part.
    // …but only when the neighbour shift above couldn't keep every segment axis-aligned:
    // a 3-point wire whose pin-side leg just got longer/shorter (e.g. the part moved
    // sideways) already has the right shape — re-routing it would snap its elbow to the
    // far end's row/column instead of simply extending the leg.
    const diagonal = (pts) => pts.some((q, i) => i && Math.abs(q.x - pts[i-1].x) > 0.01 && Math.abs(q.y - pts[i-1].y) > 0.01);
    if (touched && w.points.length <= 3 && diagonal(w.points)){
      const A = w.points[0], B = w.points[w.points.length - 1];
      // a T-branch (far end free, resting on another wire) steps over near ITS PIN instead of
      // running along the pin's row to the host's column — that would lay the last leg on top of
      // the host wire (and fake junction dots there)
      const pinFirst = !!w.a && !w.b, pinLast = !w.a && !!w.b;
      if (w.points.length === 2 && (pinFirst || pinLast) && Math.abs(A.x-B.x) > 0.01 && Math.abs(A.y-B.y) > 0.01){
        const P = pinFirst ? A : B, F = pinFirst ? B : A;           // pin tip / free end
        const dx = F.x - P.x, g = SCH_GRID;
        const mx = Math.abs(dx) >= 2 * g ? P.x + Math.sign(dx) * g : F.x;
        const mid = mx !== F.x ? [{ x: mx, y: P.y }, { x: mx, y: F.y }] : [{ x: P.x, y: F.y }];
        w.points = pinFirst ? [A, ...mid, B] : [A, ...mid.reverse(), B];
      } else
      w.points = (Math.abs(A.x-B.x) < 0.01 || Math.abs(A.y-B.y) < 0.01)
        ? [A, B] : [A, { x: B.x, y: A.y }, B];
    }
    // longer wire: the neighbour shift can still leave one diagonal leg (e.g. two collinear
    // legs at the pin end) — give each such leg an elbow so every segment stays axis-aligned
    if (touched && w.points.length > 3 && diagonal(w.points)){
      const out = [w.points[0]];
      for (let i = 1; i < w.points.length; i++){
        const a = out[out.length - 1], b = w.points[i];
        if (Math.abs(a.x - b.x) > 0.01 && Math.abs(a.y - b.y) > 0.01){
          const prev = out.length > 1 ? schSegDir(out[out.length - 2], a) : null;
          for (const q of schOrthoPath(a, b, prev)) out.push({ x: q.x, y: q.y });
        } else out.push(b);
      }
      w.points = out;
    }
    // Re-routing can pull the wire off a T-junction: another wire that ENDED on this one
    // (a free end sitting on its path) would be left dangling, silently splitting the net
    // (e.g. a connector moved in the schematic broke every net that branched off its wires).
    // If any such branch point is no longer on the wire, rebuild the path from its two ends
    // THROUGH those junction points — they never move, so the result is stable frame to
    // frame while dragging and every branch stays attached.
    if (touched && junctions && junctions.length &&
        junctions.some(j => !schPointOnPath(j.p, w.points))){
      // 1st choice: keep the wire's ORIGINAL route and only patch the leg at the moved pin
      // with a small jog. Everything beyond the pin-side corner stays exactly where it was, so
      // every branch (and the wire's own far-away corners) is untouched. Rebuilding from just the
      // two ends + junction points (below) throws those corners away and can re-route a long
      // wire across the sheet (a vertical run snapping to the far end's column).
      if (orig.length >= 2 && movedKeys.length === 1){
        const alt = orig.map(q => ({ x: q.x, y: q.y }));
        const first = movedKeys[0] === "a";
        const pe = first ? 0 : alt.length - 1, ni = first ? 1 : alt.length - 2;
        const P = w.points[first ? 0 : w.points.length - 1];     // new pin tip
        const nb = alt[ni];
        alt[pe] = { x: P.x, y: P.y };
        const jog = [];
        if (Math.abs(P.x - nb.x) > 0.01 && Math.abs(P.y - nb.y) > 0.01){
          // leave the pin horizontally (toward nb), step to nb's row, then run to nb
          const dx = nb.x - P.x, g = SCH_GRID;
          const mx = Math.abs(dx) >= 2 * g ? P.x + Math.sign(dx) * g : nb.x;
          if (mx !== nb.x) jog.push({ x: mx, y: P.y }, { x: mx, y: nb.y });
          else jog.push({ x: P.x, y: nb.y });
        }
        if (jog.length){
          if (first) alt.splice(1, 0, ...jog); else alt.splice(alt.length - 1, 0, ...jog.reverse());
        }
        const clean = schCleanThrough(alt, junctions.map(j => j.p));
        if (junctions.every(j => schPointOnPath(j.p, clean)) && !diagonal(clean)){
          w.points = clean;
          continue;
        }
      }
      const A = w.points[0], B = w.points[w.points.length - 1];
      const path = [{ x: A.x, y: A.y }];
      let prevDir = null;
      for (const q of junctions.map(j => j.p).concat([B])){
        const last = path[path.length - 1];
        for (const r of schOrthoPath(last, q, prevDir)){
          const l2 = path[path.length - 1];
          prevDir = schSegDir(l2, r) || prevDir;
          path.push({ x: r.x, y: r.y });
        }
      }
      w.points = schCleanThrough(path, junctions.map(j => j.p));
    }
    // drop zero-length steps / redundant collinear vertices left by the shifts above (moving a
    // part up and back down leaves a degenerate jog); branch points are kept. Duplicate vertices
    // would otherwise be counted as extra wire ends and spawn phantom junction dots.
    if (touched) w.points = schCleanThrough(w.points, (junctions || []).map(j => j.p));
  }
}

/* a wire whose every point ended up on ONE spot (its two pins were pushed together) keeps TWO
   coincident points instead of collapsing to a single one: a one-point wire has no end left to
   follow its pins when they part again — it stayed anchored (net "complete": green wire, no
   ratline) but was invisible and never stretched. Two points follow the moving pin like any wire. */
function schKeepTwoPoints(out){
  const p = out[0];
  return [{ x: p.x, y: p.y }, { x: p.x, y: p.y }];
}

/* repair for projects that already hold such a collapsed wire: a wire anchored at BOTH ends but
   with fewer than two points is re-drawn between its two pin tips (clean 90° route). True if it
   was revived. */
function schReviveWire(w, geo){
  if (!w || !w.a || !w.b || !w.points || w.points.length >= 2) return false;
  const ca = getComp(w.a.comp), cb = getComp(w.b.comp);
  const pa = ca && schPinPos(ca, w.a.pin, geo), pb = cb && schPinPos(cb, w.b.pin, geo);
  if (!pa || !pb) return false;
  const pts = [{ x: pa.x, y: pa.y }];
  for (const q of schOrthoPath(pa, pb, null)) pts.push({ x: q.x, y: q.y });
  if (pts.length < 2) pts.push({ x: pb.x, y: pb.y });
  w.points = pts;
  return true;
}

/* like schCleanPoints (drop zero-length steps, merge collinear runs) but a vertex that is a
   required pass-through point — or the tip of a back-track spur that reaches one — is kept,
   so a rebuilt wire never "straightens away" the junction it was routed through */
function schCleanThrough(pts, keep){
  const eps = 0.001, same = (p, q) => Math.abs(p.x - q.x) < eps && Math.abs(p.y - q.y) < eps;
  const out = pts.filter((p, i) => !i || !same(p, pts[i-1]));
  if (out.length < 2 && pts.length >= 2) return schKeepTwoPoints(out);   // never collapse to a pointless 1-point wire
  for (let i = 1; i + 1 < out.length; ){
    const a = out[i-1], b = out[i], c = out[i+1];
    const abH = Math.abs(a.y - b.y) < eps, bcH = Math.abs(b.y - c.y) < eps;
    const abV = Math.abs(a.x - b.x) < eps, bcV = Math.abs(b.x - c.x) < eps;
    const straight = (abH && bcH) || (abV && bcV);
    const between = straight && ((abH && (b.x - a.x) * (c.x - b.x) > 0) || (abV && (b.y - a.y) * (c.y - b.y) > 0));
    if (straight && between && !keep.some(k => same(k, b))) out.splice(i, 1);
    else i++;
  }
  return out;
}

/* ---------- wires that travel with a box selection ----------
   A marquee picks up the symbols in the box AND every wire that belongs to that block: all of
   its points inside the box (or both ends anchored to box-selected symbols), with each anchored
   end belonging to a box-selected symbol. Those wires translate rigidly with the group; any other
   wire keeps following its anchored pins through schUpdateWiresFor as before. */
function schBoxWires(){
  const bw = Sch.boxWires;
  if (!bw || bw.sel !== Sch.boxSel) return [];
  return bw.wires.filter(w => State.schWires.includes(w));
}
function schComputeBoxWires(lx, hx, ly, hy, sel){
  const ids = new Set(sel.map(c => c.id));
  const inside = (q) => q.x >= lx && q.x <= hx && q.y >= ly && q.y <= hy;
  let set = State.schWires.filter(w => {
    const pts = w.points; if (!pts || pts.length < 2) return false;
    const anchors = [w.a, w.b].filter(Boolean);
    if (anchors.some(an => !ids.has(an.comp))) return false;
    return (w.a && w.b) || pts.every(inside);
  });
  // A rigid shift would tear a T junction apart: a boxed wire whose free end sits on a wire that
  // stays put must NOT translate (wires resting a free end on a moving wire simply ride along — see schShiftWires) — it keeps being
  // re-routed from its pins by schUpdateWiresFor, which holds the junction in place. Iterate
  // since dropping one wire can strand its neighbours.
  const freeEnds = (w) => [!w.a && w.points[0], !w.b && w.points[w.points.length - 1]].filter(Boolean);
  const onPath = (p, w) => { for (let i = 0; i + 1 < w.points.length; i++) if (distToSeg(p.x, p.y, w.points[i], w.points[i+1]) <= 0.05) return true; return false; };
  for (let changed = true; changed; ){
    changed = false;
    const inSet = new Set(set);
    const next = set.filter(w => {
      for (const o of State.schWires){
        if (o === w) continue;
        const oIn = inSet.has(o);
        if (!oIn && freeEnds(w).some(p => onPath(p, o))) return false;     // my free end rests on a fixed wire
      }
      return true;
    });
    if (next.length !== set.length){ set = next; changed = true; }
  }
  return set;
}
/* the box wires that actually move: an anchored end must belong to a symbol that moves */
function schMovingBoxWires(movableComps){
  const ids = new Set(movableComps.map(c => c.id));
  return schBoxWires().filter(w => [w.a, w.b].every(an => !an || ids.has(an.comp)));
}
/* free ends of wires NOT in `hosts` that rest on a hosts wire's path (T junctions onto them) —
   found BEFORE the hosts move so they can ride along */
function schFindRiders(hosts){
  const set = new Set(hosts), out = [];
  if (!set.size) return out;
  for (const o of State.schWires){
    if (set.has(o) || !o.points || o.points.length < 2) continue;
    for (const [idx, free] of [[0, !o.a], [o.points.length - 1, !o.b]]){
      if (!free) continue;
      const p = o.points[idx];
      let on = false;
      for (const h of set){
        for (let i = 0; i + 1 < h.points.length && !on; i++)
          if (distToSeg(p.x, p.y, h.points[i], h.points[i+1]) <= 0.05) on = true;
        if (on) break;
      }
      if (on) out.push({ w: o, idx });
    }
  }
  return out;
}
/* move a rider's free end by (dx,dy), keeping its own wire at 90° (its neighbouring corner
   follows along the shared axis; a pinned neighbour gets an elbow instead) */
function schMoveRider(r, dx, dy){
  const pts = r.w.points, last = pts.length - 1, q = pts[r.idx];
  const nbIdx = r.idx === 0 ? 1 : last - 1, nb = pts[nbIdx];
  const ox = q.x, oy = q.y;
  q.x += dx; q.y += dy;
  const nbPinned = (nbIdx === 0 && r.w.a) || (nbIdx === last && r.w.b);
  if (nb && !nbPinned){
    if (Math.abs(nb.y - oy) < 0.01) nb.y += dy;
    else if (Math.abs(nb.x - ox) < 0.01) nb.x += dx;
  }
  const diag = (a, b) => Math.abs(a.x - b.x) > 0.01 && Math.abs(a.y - b.y) > 0.01;
  if (pts.some((t, i) => i && diag(pts[i-1], t))){
    const out = [pts[0]];
    for (let i = 1; i < pts.length; i++){
      const a = out[out.length - 1], b = pts[i];
      if (diag(a, b)){
        const prev = out.length > 1 ? schSegDir(out[out.length - 2], a) : null;
        for (const t of schOrthoPath(a, b, prev)) out.push({ x: t.x, y: t.y });
      } else out.push(b);
    }
    r.w.points = out;
    if (r.idx !== 0) r.idx = out.length - 1;
  }
  r.w.points = schCleanPoints(r.w.points);   // drop zero-length steps / collinear leftovers a jog may have left
}
/* translate wires rigidly; wires resting a free end on them ride along so no T junction tears */
function schShiftWires(wires, dx, dy){
  if (!dx && !dy) return;
  const riders = schFindRiders(wires);
  for (const w of wires) for (const q of w.points){ q.x += dx; q.y += dy; }
  for (const r of riders) schMoveRider(r, dx, dy);
}

/* ---------- box-selection "stretch" move ----------
   Moving a marquee selection carries every wire VERTEX that lies inside the marquee rectangle
   (corners, junction points, free ends) together with the symbols, and ALWAYS the first vertex
   after a moving pin (the end of the pin's stub: a corner or a junction) so a stub keeps its
   length and the stretching happens further along the wire. Vertices outside stay put and their
   legs stretch (the neighbouring corner follows along the shared axis so nothing goes diagonal;
   a pinned neighbour gets an elbow). A free end resting on a wire that can't follow stays put
   (that branch re-routes instead), and free ends of OUTSIDE wires that rest on a shifting leg ride
   along. Built once per drag. */
function schBuildShiftCtx(movableIds, rect){
  if (!rect) return null;
  const E = 0.01;
  const inR = (q) => q.x >= rect.lx - E && q.x <= rect.hx + E && q.y >= rect.ly - E && q.y <= rect.hy + E;
  const M = new Set();
  const ancOf = (w, i) => i === 0 ? w.a : i === w.points.length - 1 ? w.b : null;
  for (const w of State.schWires){
    if (!w.points) continue;
    const last = w.points.length - 1;
    w.points.forEach((q, i) => { if (!ancOf(w, i) && inR(q)) M.add(q); });
    // the stub leaving a moving pin keeps its length: its far end (first corner / junction) moves too
    if (last >= 2){
      if (w.a && movableIds.has(w.a.comp) && !w.b) M.add(w.points[1]);
      else if (w.a && movableIds.has(w.a.comp) && 1 < last) M.add(w.points[1]);
      if (w.b && movableIds.has(w.b.comp) && last - 1 > 0) M.add(w.points[last - 1]);
    } else if (last === 1){
      if (w.a && movableIds.has(w.a.comp) && !w.b) M.add(w.points[1]);          // pin → free end (a T branch)
      if (w.b && movableIds.has(w.b.comp) && !w.a) M.add(w.points[0]);
    }
  }
  const isMoved = (w, i) => { const an = ancOf(w, i); return an ? movableIds.has(an.comp) : M.has(w.points[i]); };
  const hostOf = (w, q) => {
    for (const o of State.schWires){
      if (o === w || !o.points) continue;
      for (let k = 0; k + 1 < o.points.length; k++)
        if (distToSeg(q.x, q.y, o.points[k], o.points[k+1]) <= 0.05) return { o, k };
    }
    return null;
  };
  // a moving free end resting on a wire whose leg doesn't move at all can't follow → leave it
  for (let n = 0, changed = true; changed && n < 8; n++){
    changed = false;
    for (const w of State.schWires){
      if (!w.points) continue;
      for (const i of [0, w.points.length - 1]){
        if (ancOf(w, i) || !M.has(w.points[i])) continue;
        const h = hostOf(w, w.points[i]); if (!h) continue;
        if (!isMoved(h.o, h.k) && !isMoved(h.o, h.k + 1)){ M.delete(w.points[i]); changed = true; }
      }
    }
  }
  // outside wires whose free end rests on a leg that shifts ride along with it
  const riders = [], pinnedEnds = new Set();
  for (const w of State.schWires){
    if (!w.points || w.points.length < 2) continue;
    for (const [i, end] of [[0, "a"], [w.points.length - 1, "b"]]){
      if (w[end] || M.has(w.points[i])) continue;
      const h = hostOf(w, w.points[i]); if (!h) continue;
      const e1 = isMoved(h.o, h.k), e2 = isMoved(h.o, h.k + 1);
      if (!e1 && !e2){ pinnedEnds.add(w.points[i]); continue; }       // rests on a fixed wire → must stay put
      const dir = schSegDir(h.o.points[h.k], h.o.points[h.k+1]);
      if (!e1 !== !e2 && !dir) continue;
      riders.push({ w, end, full: e1 && e2, dir });
    }
  }
  // every free end resting on a wire (T junction): re-checked after each frame, and snapped back
  // onto its host if the move would have torn it off
  const tees = [];
  for (const w of State.schWires){
    if (!w.points || w.points.length < 2) continue;
    for (const end of ["a", "b"]){
      if (w[end]) continue;
      const h = hostOf(w, w.points[end === "a" ? 0 : w.points.length - 1]);
      if (h) tees.push({ w, end, o: h.o });
    }
  }
  const wires = State.schWires.filter(w => w.points && w.points.some((q, i) => isMoved(w, i)));
  return { ids: movableIds, M, riders, wires, pinnedEnds, tees,
    touched: () => wires.concat(riders.map(r => r.w)) };
}
/* one frame of the stretch move: shift by (dx,dy) */
function schApplyShift(ctx, dx, dy){
  if (!dx && !dy) return;
  const diag = (a, b) => Math.abs(a.x - b.x) > 0.01 && Math.abs(a.y - b.y) > 0.01;
  const applied = new Map();                       // vertex -> shift it already received this frame
  const note = (q, ax, ay) => { const e = applied.get(q) || { x: 0, y: 0 }; e.x += ax; e.y += ay; applied.set(q, e); };
  for (const w of ctx.wires){
    const pts = w.points, last = pts.length - 1;
    const ancOf = (i) => i === 0 ? w.a : i === last ? w.b : null;
    const moved = pts.map((q, i) => { const an = ancOf(i); return an ? ctx.ids.has(an.comp) : ctx.M.has(q); });
    const old = pts.map(q => ({ x: q.x, y: q.y }));
    pts.forEach((q, i) => { if (moved[i]){ q.x += dx; q.y += dy; note(q, dx, dy); } });
    const adjX = new Set(), adjY = new Set();
    pts.forEach((q, i) => {
      if (!moved[i]) return;
      for (const nb of [i - 1, i + 1]){
        if (nb < 0 || nb > last || moved[nb] || ancOf(nb) || ctx.pinnedEnds.has(pts[nb])) continue;      // moving / pinned neighbours stay as they are
        if (Math.abs(old[nb].y - old[i].y) < 0.01){ if (!adjY.has(nb)){ pts[nb].y += dy; adjY.add(nb); note(pts[nb], 0, dy); } }
        else if (Math.abs(old[nb].x - old[i].x) < 0.01){ if (!adjX.has(nb)){ pts[nb].x += dx; adjX.add(nb); note(pts[nb], dx, 0); } }
      }
    });
    if (pts.some((q, i) => i && diag(pts[i-1], q))){
      const out = [pts[0]];
      for (let i = 1; i < pts.length; i++){
        const a = out[out.length - 1], b = pts[i];
        if (diag(a, b)){
          const prev = out.length > 1 ? schSegDir(out[out.length - 2], a) : null;
          for (const t of schOrthoPath(a, b, prev)) out.push(t === b ? b : { x: t.x, y: t.y });
        } else out.push(b);
      }
      w.points = out;
    }
  }
  for (const r of ctx.riders){
    const w = r.w;
    const idx = r.end === "a" ? 0 : w.points.length - 1;
    const got = applied.get(w.points[idx]) || { x: 0, y: 0 };            // already moved as a neighbour of a moving vertex
    const rdx = (r.full ? dx : (r.dir === "h" ? 0 : dx)) - got.x, rdy = (r.full ? dy : (r.dir === "h" ? dy : 0)) - got.y;
    if (Math.abs(rdx) < 1e-9 && Math.abs(rdy) < 1e-9) continue;
    schMoveRider({ w, idx }, rdx, rdy);
  }
  // keep every T junction attached: an end torn off its host snaps to the nearest point on it
  for (const t of ctx.tees){
    const w = t.w, idx = t.end === "a" ? 0 : w.points.length - 1, q = w.points[idx];
    if (schPointOnPath(q, t.o.points)) continue;
    let best = null;
    for (let i = 0; i + 1 < t.o.points.length; i++){
      const pr = projectOnSeg(q.x, q.y, t.o.points[i], t.o.points[i+1]);
      const d = Math.hypot(pr.x - q.x, pr.y - q.y);
      if (!best || d < best.d) best = { d, x: pr.x, y: pr.y };
    }
    if (best && best.d < 25) schMoveRider({ w, idx }, best.x - q.x, best.y - q.y);
  }
}
/* tidy wires after a stretch move: collapse zero-length steps, back-track spurs (a leg that
   runs out and straight back) and redundant collinear vertices — except where another wire's
   end rests on the vertex (that vertex is a real connection point) */
function schTidyWires(list){
  const seen = new Set();
  for (const w of list){
    if (!w || seen.has(w) || !w.points || w.points.length < 2) continue;
    seen.add(w);
    const others = [];
    for (const o of State.schWires){
      if (o === w || !o.points || o.points.length < 2) continue;
      others.push(o.points[0], o.points[o.points.length - 1]);
    }
    const E = 0.01, same = (p, q) => Math.abs(p.x - q.x) < E && Math.abs(p.y - q.y) < E;
    const needed = (q) => others.some(t => Math.abs(t.x - q.x) < 0.06 && Math.abs(t.y - q.y) < 0.06);
    let pts = w.points.slice();
    for (let guard = 0; guard < 50; guard++){
      let changed = false;
      // zero-length steps (never drop an anchored end)
      for (let i = pts.length - 1; i >= 1 && pts.length > 2; i--){
        if (!same(pts[i], pts[i-1])) continue;
        const iEnd = i === pts.length - 1, jEnd = i - 1 === 0;
        const dropI = !(iEnd && w.b) && !(needed(pts[i]) && !needed(pts[i-1]));
        if (dropI && !(iEnd && w.b)) pts.splice(i, 1);
        else if (!(jEnd && w.a)) pts.splice(i - 1, 1);
        else continue;
        changed = true; break;
      }
      if (changed) continue;
      // back-track spurs: a → b → c collinear with b a turn-around
      for (let i = 1; i + 1 < pts.length; i++){
        const a = pts[i-1], b = pts[i], c = pts[i+1];
        const v = Math.abs(a.x - b.x) < E && Math.abs(b.x - c.x) < E, h = Math.abs(a.y - b.y) < E && Math.abs(b.y - c.y) < E;
        const back = (v && (b.y - a.y) * (c.y - b.y) < 0) || (h && (b.x - a.x) * (c.x - b.x) < 0);
        if (back && !needed(b)){ pts.splice(i, 1); changed = true; break; }
      }
      if (!changed) break;
    }
    w.points = schCleanThrough(pts, others);
  }
}

/* stretch context for the current box selection (null -> no marquee rectangle known) */
function schCtxForBox(movableComps){
  const bw = Sch.boxWires;
  if (!bw || bw.sel !== Sch.boxSel || !bw.rect) return null;
  return schBuildShiftCtx(new Set(movableComps.map(c => c.id)), bw.rect);
}
/* the marquee rectangle travels with the selection */
function schBoxRectShift(dx, dy){
  const r = Sch.boxWires && Sch.boxWires.rect;
  if (r){ r.lx += dx; r.hx += dx; r.ly += dy; r.hy += dy; }
}

/* ---------- junction dragging ----------
   Grab the dot where 3+ wires meet and move it: every wire VERTEX sitting on it moves to the
   new point (neighbouring legs follow to stay at 90°, re-elbowed where they can't). When the
   junction is a T onto the middle of a wire, that host wire stays put and the junction slides
   ALONG it. A junction on a pin (anchored end) can't be dragged. */
function schJunctionHit(sx, sy){
  const tol = 7;
  for (const j of schJunctionPoints()){
    const dx = schX2S(j.x) - sx, dy = schY2S(j.y) - sy;
    if (dx*dx + dy*dy <= tol*tol) return j;
  }
  return null;
}
function schJunctionGrab(J){
  const near = (q) => Math.abs(q.x - J.x) < 0.06 && Math.abs(q.y - J.y) < 0.06;
  let verts = [], hosts = [];
  for (const w of State.schWires){
    const pts = w.points; if (!pts || pts.length < 2) continue;
    let has = false;
    pts.forEach((q, idx) => { if (near(q)){ verts.push({ w, idx }); has = true; } });
    if (has) continue;
    for (let i = 0; i + 1 < pts.length; i++)
      if (distToSeg(J.x, J.y, pts[i], pts[i+1]) <= 0.05){ hosts.push({ w, i }); break; }
  }
  // only wires of the junction's own net move (touching foreign-net wires stay put)
  const tally = new Map();
  for (const t of verts.concat(hosts)){ const n = schWireNet(t.w); if (n) tally.set(n, (tally.get(n) || 0) + 1); }
  let ref = null, best = 0;
  for (const [n, c] of tally) if (c > best){ best = c; ref = n; }
  const compat = (t) => { const n = schWireNet(t.w); return !n || !ref || n === ref; };
  verts = verts.filter(compat); hosts = hosts.filter(compat);
  if (!verts.length) return null;
  for (const v of verts){
    const last = v.w.points.length - 1;
    if ((v.idx === 0 && v.w.a) || (v.idx === last && v.w.b)) return null;    // sits on a pin
  }
  let axis = null, lo = -Infinity, hi = Infinity;
  for (const h of hosts){
    const A = h.w.points[h.i], B = h.w.points[h.i + 1];
    const d = schSegDir(A, B);
    if (!d || (axis && axis !== d)) return null;
    axis = d;
    const l = d === "h" ? Math.min(A.x, B.x) : Math.min(A.y, B.y);
    const u = d === "h" ? Math.max(A.x, B.x) : Math.max(A.y, B.y);
    lo = Math.max(lo, l); hi = Math.min(hi, u);
  }
  if (lo > hi) return null;
  const byWire = new Map();
  for (const v of verts){
    let e = byWire.get(v.w);
    if (!e) byWire.set(v.w, e = { w: v.w, orig: v.w.points.map(q => ({ x: q.x, y: q.y })), idxs: [] });
    e.idxs.push(v.idx);
  }
  return { J: { x: J.x, y: J.y }, axis, lo, hi, items: [...byWire.values()] };
}
/* put every wire of the grabbed junction at its new point, rebuilt from the original points */
function schJunctionApply(g, T){
  const diagonal = (a, b) => Math.abs(a.x - b.x) > 0.01 && Math.abs(a.y - b.y) > 0.01;
  for (const it of g.items){
    const O = it.orig, w = it.w, last = O.length - 1;
    const pts = O.map(q => ({ x: q.x, y: q.y }));
    for (const idx of it.idxs) pts[idx] = { x: T.x, y: T.y };
    for (const idx of it.idxs) for (const nb of [idx - 1, idx + 1]){
      if (nb < 0 || nb > last || it.idxs.includes(nb)) continue;
      if ((nb === 0 && w.a) || (nb === last && w.b)) continue;              // pinned end stays
      if (Math.abs(O[nb].y - O[idx].y) < 0.01) pts[nb].y = T.y;              // horizontal leg stays horizontal
      else if (Math.abs(O[nb].x - O[idx].x) < 0.01) pts[nb].x = T.x;         // …vertical stays vertical
    }
    // a leg that couldn't follow (pinned neighbour) → give it an elbow so nothing goes diagonal
    const out = [pts[0]];
    for (let i = 1; i < pts.length; i++){
      const a = out[out.length - 1], b = pts[i];
      if (diagonal(a, b)){
        const prev = out.length > 1 ? schSegDir(out[out.length - 2], a) : null;
        for (const q of schOrthoPath(a, b, prev)) out.push({ x: q.x, y: q.y });
      } else out.push(b);
    }
    w.points = out;
  }
}

/* is point p on the polyline? */
function schPointOnPath(p, pts){
  for (let i = 0; i + 1 < pts.length; i++)
    if (distToSeg(p.x, p.y, pts[i], pts[i+1]) <= 0.05) return true;
  return false;
}

/* wire + segment index under a screen point (for click-select and segment dragging) */
function schWireSegHit(sx, sy){
  const tol = 5;
  let best = null;                                   // nearest segment within tol (ties → topmost wire)
  for (let k = State.schWires.length - 1; k >= 0; k--){
    const w = State.schWires[k];
    const pts = w.points;
    for (let i = 0; i + 1 < pts.length; i++){
      const ax = schX2S(pts[i].x), ay = schY2S(pts[i].y);
      const bx = schX2S(pts[i+1].x), by = schY2S(pts[i+1].y);
      const dx = bx - ax, dy = by - ay;
      const len2 = dx*dx + dy*dy || 1;
      let t = ((sx - ax)*dx + (sy - ay)*dy) / len2;
      t = Math.max(0, Math.min(1, t));
      const px = ax + t*dx - sx, py = ay + t*dy - sy;
      const d2 = px*px + py*py;
      if (d2 <= tol*tol && (!best || d2 < best.d2 - 0.01)) best = { w, i, d2 };
    }
  }
  return best ? { w: best.w, i: best.i } : null;
}

/* a wire endpoint within tol screen px, or null. Grabs EITHER a free/stray end OR one
   anchored to a pin — dragging a pin-anchored end pulls it off that pin (it re-anchors if
   dropped on another compatible pin, else becomes a free end), matching how a T-junction /
   free end already drags. */
function schWireEndHit(sx, sy){
  const tol = 7;
  for (let k = State.schWires.length - 1; k >= 0; k--){
    const w = State.schWires[k];
    const pts = w.points;
    for (const idx of [0, pts.length - 1]){
      if (idx < 0) continue;
      const dx = schX2S(pts[idx].x) - sx, dy = schY2S(pts[idx].y) - sy;
      if (dx*dx + dy*dy <= tol*tol) return { w, idx };
    }
  }
  return null;
}

/* the grid-snapped point (mm) on a hit wire segment nearest the cursor — where a
   branching wire attaches (clamped to stay on the segment) */
function schWireSegPoint(ws, mx, my){
  const A = ws.w.points[ws.i], B = ws.w.points[ws.i + 1];
  if (Math.abs(A.y - B.y) < 0.01){                                   // horizontal
    const lo = Math.min(A.x, B.x), hi = Math.max(A.x, B.x);
    return { x: Math.min(hi, Math.max(lo, schSnap(mx))), y: A.y };
  }
  if (Math.abs(A.x - B.x) < 0.01){                                   // vertical
    const lo = Math.min(A.y, B.y), hi = Math.max(A.y, B.y);
    return { x: A.x, y: Math.min(hi, Math.max(lo, schSnap(my))) };
  }
  const pr = projectOnSeg(mx, my, A, B);                             // diagonal (legacy)
  return { x: pr.x, y: pr.y };
}

/* distance (screen px) from a point to a wire, for click-select */
function schWireHit(sx, sy){
  const h = schWireSegHit(sx, sy);
  return h ? h.w : null;
}

/* manual label under a screen point (uses the rects captured during render) */
function schLabelHit(sx, sy){
  for (let i = Sch._labelRects.length - 1; i >= 0; i--){
    const r = Sch._labelRects[i];
    if (sx >= r.x && sx <= r.x + r.w && sy >= r.y && sy <= r.y + r.h) return r.lab;
  }
  return null;
}

/* Text size (mm) of an IC box's pin names. The box has a fixed size once it is wired (renaming a pin must
   never move the pins the wires are anchored to), so a name that has outgrown it can't widen the box — all
   the part's names shrink together instead, just enough that the left and right name of one row (same slot,
   opposite sides; each starts 0.6 mm inside its edge) keep a 0.8 mm gap. Parts whose names fit keep 1.15 mm.
   Measured with the canvas's own font, cached per box size + names. */
const SCH_NAME_FS = 1.15, SCH_NAME_FS_MIN = 0.5;
const _schNameFsCache = new Map();
function schBoxNameFs(ctx, c, g){
  const sig = g.w + "|" + c.fpId + "|" + c.pins.length + "|" + c.pins.map(p => p.name || "").join("\u0001");
  const hit = _schNameFsCache.get(c.id);
  if (hit && hit.sig === sig) return hit.fs;
  const pl = schPlacement(c);
  const rows = {};                                        // slot → [left width, right width] in em (font 1)
  ctx.save();
  ctx.font = "100px sans-serif";
  for (let i = 0; i < c.pins.length; i++){
    const nm = c.pins[i].name; if (!nm || g.hideNames) continue;
    const pp = pl.place[i] || { side: 0, slot: i };
    (rows[pp.slot] || (rows[pp.slot] = [0, 0]))[pp.side === 1 ? 1 : 0] = ctx.measureText(nm).width / 100;
  }
  ctx.restore();
  let need = 0;                                           // widest row, em
  for (const k in rows) need = Math.max(need, rows[k][0] + rows[k][1]);
  const avail = g.w - 2 * 0.6 - 0.8;
  const fs = (!need || need * SCH_NAME_FS <= avail) ? SCH_NAME_FS : Math.max(SCH_NAME_FS_MIN, Math.floor(avail / need * 100) / 100);
  _schNameFsCache.set(c.id, { sig, fs });
  return fs;
}

function schDrawSymbol(ctx, c, g){
  const s = Sch.zoom;
  const X = schX2S(c.schX), Y = schY2S(c.schY);
  const rot = schRotOf(c);
  // cull symbols fully outside the viewport
  const rx = (Math.max(g.bw, g.bh)/2 + 4) * s, ry = rx;
  if (X + rx < 0 || X - rx > Sch.width || Y + ry < 0 || Y - ry > Sch.height) return;

  const back = c.side === "back";
  const stroke = back ? "#7da0ff" : "#ffd24d";           // same side colours as the export preview
  const boxFill = back ? "rgba(43,58,102,0.45)" : "rgba(90,74,30,0.45)";
  ctx.lineWidth = Math.max(1, Math.min(2.2, 0.25 * s));
  ctx.strokeStyle = stroke;

  // geometry (body + pin stubs) is drawn inside a rotated+flipped frame; local mm +y up.
  // a CCW symbol rotation appears as a −θ canvas rotation because y is flipped; the
  // X/Y flips apply as a scale in symbol space (matching schXf's flip-then-rotate).
  ctx.save();
  ctx.translate(X, Y);
  ctx.rotate(-rot * Math.PI / 180);
  ctx.scale(c.schFlipH ? -1 : 1, c.schFlipV ? -1 : 1);
  const lx = (x) => x * s;
  const ly = (y) => -y * s;

  for (const str of g.body){
    const b = schParseBody(str);
    if (!b) continue;
    if (b.kind === "rect"){
      const x = Math.min(lx(b.x1), lx(b.x2)), y = Math.min(ly(b.y1), ly(b.y2));
      const w = Math.abs(lx(b.x2) - lx(b.x1)), h = Math.abs(ly(b.y2) - ly(b.y1));
      if (b.fill === "background"){ ctx.fillStyle = boxFill; ctx.fillRect(x, y, w, h); }
      ctx.strokeRect(x, y, w, h);
    } else if (b.kind === "poly"){
      ctx.beginPath();
      b.pts.forEach((p, i) => i ? ctx.lineTo(lx(p[0]), ly(p[1])) : ctx.moveTo(lx(p[0]), ly(p[1])));
      if (b.fill === "outline"){ ctx.closePath(); ctx.fillStyle = stroke; ctx.fill(); }
      ctx.stroke();
    } else if (b.kind === "arc"){
      // circle through start/mid/end (KiCad arc definition)
      const ax=b.sx, ay=b.sy, bx=b.mx, by=b.my, cx2=b.ex, cy2=b.ey;
      const d = 2 * (ax*(by-cy2) + bx*(cy2-ay) + cx2*(ay-by));
      if (Math.abs(d) < 1e-9){        // collinear → straight lines
        ctx.beginPath(); ctx.moveTo(lx(ax), ly(ay)); ctx.lineTo(lx(bx), ly(by)); ctx.lineTo(lx(cx2), ly(cy2)); ctx.stroke();
        continue;
      }
      const ux = ((ax*ax+ay*ay)*(by-cy2) + (bx*bx+by*by)*(cy2-ay) + (cx2*cx2+cy2*cy2)*(ay-by)) / d;
      const uy = ((ax*ax+ay*ay)*(cx2-bx) + (bx*bx+by*by)*(ax-cx2) + (cx2*cx2+cy2*cy2)*(bx-ax)) / d;
      const r = Math.hypot(ax-ux, ay-uy);
      const a0 = Math.atan2(ay-uy, ax-ux), am = Math.atan2(by-uy, bx-ux), a1 = Math.atan2(cy2-uy, cx2-ux);
      const norm = (a) => (a - a0 + Math.PI*4) % (Math.PI*2);
      const ccwLocal = norm(am) <= norm(a1);              // sweep through the mid point
      ctx.beginPath();
      // local +y-up angles map to canvas angles negated (y is flipped on screen)
      ctx.arc(lx(ux), ly(uy), r * s, -a0, -a1, ccwLocal);
      ctx.stroke();
    }
  }

  // pin stubs (rotate/flip with the body)
  for (let i = 0; i < c.pins.length; i++){
    const pg = g.pins[i]; if (!pg) continue;
    const a = (pg.angle || 0) * Math.PI / 180;
    ctx.beginPath();
    ctx.moveTo(lx(pg.x), ly(pg.y));
    ctx.lineTo(lx(pg.x + Math.cos(a) * pg.len), ly(pg.y + Math.sin(a) * pg.len));
    ctx.stroke();
  }
  ctx.restore();

  // no-connect pins get a KiCad-style X on the pin tip
  for (let i = 0; i < c.pins.length; i++){
    if (!c.pins[i].nc) continue;
    const pg = g.pins[i]; if (!pg) continue;
    const t = schXf(c, pg.x, pg.y), h = 0.7 * s;
    const tx = X + t.x * s, ty = Y - t.y * s;
    ctx.save();
    ctx.strokeStyle = "#e5484d";
    ctx.lineWidth = Math.max(1.2, Math.min(2.4, 0.2 * s));
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(tx - h, ty - h); ctx.lineTo(tx + h, ty + h);
    ctx.moveTo(tx - h, ty + h); ctx.lineTo(tx + h, ty - h);
    ctx.stroke();
    ctx.restore();
  }

  // pin numbers / names stay upright — positions rotated/flipped, text not
  const showText = s > 3.2;
  if (showText){
    const bothSides = new Set(g.pins.filter(Boolean).map(q => q.angle || 0)).size > 1;
    const boxFs = g.isBox ? schBoxNameFs(ctx, c, g) : 1.15;   // IC pin-name size: 1.15 mm, smaller only when the names would collide inside the (fixed-size) box
    for (let i = 0; i < c.pins.length; i++){
      const pg = g.pins[i]; if (!pg) continue;
      const a = (pg.angle || 0) * Math.PI / 180;
      const eff = schPinEffAngle(c, pg);
      if (!g.hideNums){
        const mid = schXf(c, pg.x + Math.cos(a)*pg.len/2, pg.y + Math.sin(a)*pg.len/2);
        ctx.fillStyle = "#8b96a5";
        ctx.font = (1.15 * s) + "px sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(c.pins[i].num, X + mid.x * s, Y - mid.y * s - 0.35 * s);
      }
      if (g.isBox || g.isConn){
        // ICs + connectors: the pin's name INSIDE the box — or, for an unnamed pin, its net name
        // (small text, always, even when the net touches no other pin). The outward auto net
        // labels are not drawn for these parts (see schDrawNetLabels).
        const pn = c.pins[i];
        const net = pn.netId ? getNet(pn.netId) : null;
        const fromName = !!pn.name && (g.isConn || !g.hideNames);
        const text = fromName ? pn.name : (net ? net.name : "");
        if (text){
          const conn = !!g.isConn;
          const bodyW = Math.max(1.5, g.w - (conn ? 2 * pg.len : 0));
          const avail = (bothSides ? bodyW / 2 : bodyW) - 0.4;
          let fs = (fromName && !conn) ? boxFs : Math.min(0.95, avail / (text.length * 0.55));
          if (fromName && !conn) fs = boxFs; else fs = Math.max(0.55, fs);
          const inn = schXf(c, pg.x + Math.cos(a)*(pg.len + (conn ? 0.2 : 0.6)), pg.y + Math.sin(a)*(pg.len + (conn ? 0.2 : 0.6)));
          ctx.fillStyle = fromName ? "#aeb7c2" : "rgba(111,146,184,0.9)";
          ctx.font = (fs * s) + "px sans-serif";
          const off = (conn ? -0.25 : 0.4) * s;
          if (eff === 90 || eff === 270){
            // pin on the top/bottom edge: neighbouring pins are only one pitch apart, so horizontal
            // text would collide — run it along the pin, into the body (rotated, KiCad-style)
            ctx.save();
            ctx.translate(X + inn.x * s, Y - inn.y * s);
            ctx.rotate(eff === 270 ? Math.PI / 2 : -Math.PI / 2);
            ctx.textAlign = "left";
            ctx.fillText(text, 0, off);
            ctx.restore();
          } else {
            ctx.textAlign = eff === 0 ? "left" : "right";
            ctx.fillText(text, X + inn.x * s, Y - inn.y * s + off);
          }
        }
      } else if (!g.hideNames && c.pins[i].name){
        const inn = schXf(c, pg.x + Math.cos(a)*(pg.len + 0.6), pg.y + Math.sin(a)*(pg.len + 0.6));
        ctx.fillStyle = "#aeb7c2";
        ctx.font = (1.15 * s) + "px sans-serif";
        ctx.textAlign = eff === 0 ? "left" : eff === 180 ? "right" : "center";
        ctx.fillText(c.pins[i].name, X + inn.x * s, Y - inn.y * s + 0.4 * s);
      }
    }
  }
  ctx.textAlign = "center";

  // reference + value stay upright. Horizontal symbols: ref above, value below.
  // Vertical (90/270) 2-pin parts have their pins — and net labels — sticking out of
  // the top/bottom, so the texts move BESIDE the body (ref left, value right) to keep
  // clear of the pin labels.
  // hw/hh = the grid box (layout cell). The click area + the dotted selection outline / lock badge key
  // off the symbol's drawn extent instead (schSymBounds, below). Passive LABELS key off the DRAWN
  // body: the grid box leaves them floating ~2mm off a thin resistor and colliding with the
  // neighbour's texts.
  const { hw, hh } = schHalfExt(c, g);
  const be = g.isBox ? null : schBodyHalfExt(c, g);
  if (showText){
    const vertical = schRotOf(c) % 180 !== 0;
    const val = c.value || c.part || "";
    ctx.fillStyle = stroke;
    ctx.font = "bold " + (1.6 * s) + "px sans-serif";
    if (g.isBox){
      // box/IC symbols: reference (prefix) centred inside the box, value just below it
      ctx.textAlign = "center";
      ctx.fillText(c.ref, X, Y + 0.55 * s);
      if (val){
        ctx.fillStyle = "#cfd6df";
        ctx.font = (1.35 * s) + "px sans-serif";
        ctx.fillText(val, X, Y + (hh + 1.6) * s);
      }
    } else if (vertical){
      // beside the body (ref left, value right), hugging the real outline
      ctx.textAlign = "right";
      ctx.fillText(c.ref, X - (be.hw + 0.9) * s, Y + (val ? -0.3 : 0.55) * s);
      if (val){
        ctx.fillStyle = "#cfd6df";
        ctx.font = (1.35 * s) + "px sans-serif";
        ctx.textAlign = "left";
        ctx.fillText(val, X + (be.hw + 0.9) * s, Y + 0.55 * s);
      }
    } else {
      // ref above / value below, snug: the gap clears the bold ref's descenders and
      // the value's ascenders against the real body edge by a hair without touching
      ctx.fillText(c.ref, X, Y - (be.hh + 0.9) * s);
      if (val){
        ctx.fillStyle = "#cfd6df";
        ctx.font = (1.35 * s) + "px sans-serif";
        ctx.fillText(val, X, Y + (be.hh + 1.5) * s);
      }
    }
  }
  ctx.textAlign = "left";

  // move-lock badge: a small padlock at the symbol's top-left so a locked part is
  // visible at a glance (mirrors the 🔒 in the inspector title)
  const sb = schSymBounds(c, g);                       // the symbol itself …
  const sel = { x0: sb.cx - sb.hw * SCH_SEL_SCALE, x1: sb.cx + sb.hw * SCH_SEL_SCALE,      // … and the dotted
                y0: sb.cy - sb.hh * SCH_SEL_SCALE, y1: sb.cy + sb.hh * SCH_SEL_SCALE };    // selection outline: 1.5× it
  if (compSchMoveLocked(c) && s > 2.5){
    ctx.font = (1.6 * s) + "px sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "bottom";
    ctx.fillText("🔒", X + (sel.x0 - 0.4) * s, Y + (sel.y0 - 0.4) * s);
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
  }

  // selection / hover outline (axis-aligned around the rotated symbol)
  const selected = (UI.sel && UI.sel.type === "comp" && UI.sel.comp === c) || Sch.boxSel.includes(c);
  if (selected || Sch.hover === c){
    ctx.save();
    ctx.strokeStyle = selected ? "#4da3ff" : "rgba(77,163,255,0.45)";
    ctx.lineWidth = selected ? 1.6 : 1.2;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(X + sel.x0 * s, Y + sel.y0 * s, (sel.x1 - sel.x0) * s, (sel.y1 - sel.y0) * s);
    ctx.restore();
  }
}

/* ---------- interaction ---------- */
Sch.hit = (mx, my) => {
  const geo = Sch.geo();
  for (let i = State.components.length - 1; i >= 0; i--){
    const c = State.components[i];
    const g = geo.get(c.id);
    if (!g || typeof c.schX !== "number") continue;
    // the click / hover area is the symbol itself (body + pins to their tips) — only a hair of slack
    // so a hairline stays grabbable when zoomed far out; the dotted selection outline is larger
    const b = schSymBounds(c, g), tol = 3 / Sch.zoom;
    if (mx >= c.schX + b.x0 - tol && mx <= c.schX + b.x1 + tol &&
        my >= c.schY + b.y0 - tol && my <= c.schY + b.y1 + tol) return c;
  }
  return null;
};

/* true when (mx,my) mm lands on a component's drawn BODY (no pin stubs, no margin) — used to let a
   wire routed over a part's pin stubs / bounding box still be picked when clicking off the body */
function schPtInBody(c, mx, my){
  const g = Sch.geo().get(c.id);
  if (!g) return false;
  const { hw, hh } = schBodyHalfExt(c, g);
  return Math.abs(mx - c.schX) <= hw && Math.abs(my - c.schY) <= hh;
}

/* rotate a symbol 90° CCW (R key) — wires anchored to its pins follow */
Sch.rotate = (c) => {
  if (!c) return;
  if (compSchMoveLocked(c)){ UI.toast(c.ref + " symbol is locked 🔒"); return; }
  pushUndo("rotate schematic symbol");
  const touch = schTouchingPairs([c]);
  c.schRot = (schRotOf(c) + 90) % 360;
  schUpdateWiresFor(c);
  if (touch.length) schSpawnTouchWires(touch);      // contact-joined pins rotated apart → wire instead of a ratline
  schWarnForeignPinWires([c]);
  Sch.render();
};

/* flip a symbol horizontally (X) or vertically (Y) — schematic only */
Sch.flip = (c, vert) => {
  if (!c) return;
  if (compSchMoveLocked(c)){ UI.toast(c.ref + " symbol is locked 🔒"); return; }
  pushUndo("flip schematic symbol");
  const touch = schTouchingPairs([c]);
  schFlipComp(c, vert);
  schUpdateWiresFor(c);
  if (touch.length) schSpawnTouchWires(touch);
  schWarnForeignPinWires([c]);
  Sch.render();
};

/* the point a multi-symbol rotate/flip pivots around: the selection's centroid, snapped
   so the transformed group lands back on the schematic grid */
function schGroupCentre(list){
  let cx = 0, cy = 0;
  for (const c of list){ cx += c.schX; cy += c.schY; }
  return { cx: schSnap(cx / list.length), cy: schSnap(cy / list.length) };
}

/* Rotate a selection as ONE rigid block: every symbol spins 90° AND its position orbits
   the group centre (not each part spinning in place). Locked symbols sit the transform
   out; if they ALL are, nothing happens and no undo step is pushed. Returns true when
   the group actually moved. */
Sch.rotateGroup = (list) => {
  const movable = list.filter(c => !compSchMoveLocked(c));
  if (!movable.length) return false;
  pushUndo("rotate schematic selection");
  const touch = schTouchingPairs(movable);
  const { cx, cy } = schGroupCentre(list);
  for (const c of movable){
    const dx = c.schX - cx, dy = c.schY - cy;
    c.schX = schSnap(cx + dy);   // 90° CCW on screen (y-down): (dx,dy) → (dy,−dx)
    c.schY = schSnap(cy - dx);
    c.schRot = (schRotOf(c) + 90) % 360;
    schUpdateWiresFor(c);
  }
  if (touch.length) schSpawnTouchWires(touch);
  schWarnForeignPinWires(movable);
  Sch.render();
  return true;
};

/* Mirror a selection as ONE rigid block across the group centre's vertical (X) or
   horizontal (Y) axis: each symbol's POSITION reflects as well as its artwork. Flipping
   every symbol in place left the layout untouched — pins swapped sides but the parts
   stayed put, which is not what mirroring a block means. */
Sch.flipGroup = (list, vert) => {
  const movable = list.filter(c => !compSchMoveLocked(c));
  if (!movable.length) return false;
  pushUndo("flip schematic selection");
  const touch = schTouchingPairs(movable);
  const { cx, cy } = schGroupCentre(list);
  for (const c of movable){
    if (vert) c.schY = schSnap(2*cy - c.schY);
    else      c.schX = schSnap(2*cx - c.schX);
    schFlipComp(c, vert);
    schUpdateWiresFor(c);
  }
  if (touch.length) schSpawnTouchWires(touch);
  schWarnForeignPinWires(movable);
  Sch.render();
  return true;
};

/* the component(s) the current keys act on: box selection, else selected, else hovered */
Sch.targets = () => {
  if (Sch.boxSel.length) return Sch.boxSel.slice();
  if (UI.sel && UI.sel.type === "comp" && typeof UI.sel.comp.schX === "number") return [UI.sel.comp];
  if (Sch.hover) return [Sch.hover];
  return [];
};

Sch.setMode = (mode) => {
  Sch.mode = mode;
  Sch.wireDraft = null;
  Sch.hotPin = null;
  const btn = $("#sch-wire");
  if (btn) btn.classList.toggle("active", mode === "wire");
  if (Sch.canvas) Sch.canvas.style.cursor = mode === "wire" ? "crosshair" : "default";
  if (mode !== "wire") schStopEdgeScroll();
  Sch.render();
};

/* add (or select) a manual net label on a pin */
Sch.addLabel = (comp, pin) => {
  const existing = State.schLabels.find(l => l.comp === comp.id && l.pin === pin);
  if (existing){ Sch.selLabel = existing; Sch.render(); return existing; }
  if (!comp.pins[pin] || !comp.pins[pin].netId){ UI.toast("That pin has no net — assign one in the Visual editor first"); return null; }
  const g = Sch.geo().get(comp.id);
  const pg = g && g.pins[pin];
  // default offset: stick out in the pin's outward direction
  let dx = 1.2, dy = 0;
  if (pg){
    const out = (schPinEffAngle(comp, pg) + 180) % 360;
    dx = Math.round(Math.cos(out * Math.PI/180)) * 1.6;
    dy = -Math.round(Math.sin(out * Math.PI/180)) * 1.6;   // schematic y is down
  }
  pushUndo("add net label");
  const lab = { id: nextId(), comp: comp.id, pin, dx, dy };
  State.schLabels.push(lab);
  Sch.selLabel = lab;
  Sch.selWire = null; Sch.selWires = null;
  Sch.render();
  return lab;
};

/* add (or select) a manual net label sitting ON a wire, at `pt` (mm, on the wire) — the label
   names that wire's net and is exported as a label right there */
Sch.addWireLabel = (w, pt) => {
  if (!w || !w.points || w.points.length < 2 || !pt) return null;
  const nid = schWireNet(w);
  if (!nid){ UI.toast("That wire has no net yet — connect it to a pin that has a net first"); return null; }
  // an existing label on this wire right at that spot → just select it
  const here = State.schLabels.find(l => {
    if (l.wire == null) return false;
    const an = schLabelAnchor(l); return an && an.w === w && Math.hypot(an.x - pt.x, an.y - pt.y) < 0.6;
  });
  if (here){ Sch.selLabel = here; Sch.render(); return here; }
  // text goes where the copper isn't: right first (reads best), then above, below, left
  const dir = schFreeDir(schArmsAt(pt, State.schWires, Sch.geo()), [0, 90, 270, 180]);
  const dx = Math.round(Math.cos((dir || 0) * Math.PI/180)) * 1.6;
  const dy = -Math.round(Math.sin((dir || 0) * Math.PI/180)) * 1.6;   // schematic y is down
  pushUndo("add net label");
  const lab = { id: nextId(), wire: w.id, x: pt.x, y: pt.y, dx, dy };
  State.schLabels.push(lab);
  Sch.selLabel = lab;
  Sch.selWire = null; Sch.selWires = null; Sch.selSeg = null;
  Sch.render();
  return lab;
};

/* delete a single wire segment (shift-selected): splits the polyline into the run
   before the cut and the run after it, dropping any piece too short to survive */
Sch.deleteSegment = (seg) => {
  const w = seg.w, i = seg.i;
  if (!w || !w.points || i + 1 >= w.points.length) return;
  // the selected segment may reference a wire that was already removed (undo/redo or an
  // arrange cleared State.schWires without this stale selSeg noticing) — splitting it
  // would push its fragments back in, resurrecting a deleted wire. Bail if it's gone.
  if (!State.schWires.includes(w)){ Sch.selSeg = null; Sch.selWire = null; Sch.selWires = null; return; }
  pushUndo("delete wire segment");
  const pts = w.points;
  const before = pts.slice(0, i + 1);      // keeps w.a
  const after  = pts.slice(i + 1);         // keeps w.b
  State.schWires = State.schWires.filter(x => x !== w);
  if (before.length >= 2)
    State.schWires.push({ id: nextId(), netId: w.netId, points: before, a: w.a || null, b: null });
  if (after.length >= 2)
    State.schWires.push({ id: nextId(), netId: w.netId, points: after, a: null, b: w.b || null });
  Sch.selSeg = null; Sch.selWire = null; Sch.selWires = null;
  Sch.render();
};

Sch.deleteLabel = (lab) => {
  if (!lab) return;
  pushUndo("delete net label");
  State.schLabels = State.schLabels.filter(l => l !== lab);
  if (Sch.selLabel === lab) Sch.selLabel = null;
  Sch.render();
};

/* edit a label's net = rename/reassign the pin's net (kept in sync with the board) */
Sch.editLabel = (lab) => {
  let c, pinIdx;
  if (lab.wire != null){
    // a wire label names the wire's net → edit it through a pin of that net (anchored end first)
    const an = schLabelAnchor(lab);
    if (!an || !an.netId) return;
    for (const e of [an.w.a, an.w.b]){
      const ec = e && getComp(e.comp);
      if (ec && ec.pins[e.pin] && ec.pins[e.pin].netId === an.netId){ c = ec; pinIdx = e.pin; break; }
    }
    if (!c) for (const ec of State.components){
      const i = ec.pins.findIndex(p => p.netId === an.netId);
      if (i >= 0){ c = ec; pinIdx = i; break; }
    }
    if (!c){ UI.toast("No pin on this page carries that net — rename it from the Nets list"); return; }
  } else {
    c = getComp(lab.comp);
    pinIdx = lab.pin;
  }
  if (!c) return;
  const pin = c.pins[pinIdx];
  const cur = pin && pin.netId ? (getNet(pin.netId)?.name || "") : "";
  UI.openNetPopup(c.ref + "." + (pin ? pin.num : "?") + " net", cur, (name) => {
    applyNetRename({ type: "pin", comp: c, pinIdx }, name);
    Sch.invalidate(); Sch.render();
  });
};

/* collapse consecutive collinear points in a polyline so a straight run is ONE
   segment (dragged as a whole, not split into pieces) — and drop zero-length steps */
function schCleanPoints(pts){
  const eps = 0.001;
  const out = pts.filter((p, i) => !i || Math.abs(p.x - pts[i-1].x) > eps || Math.abs(p.y - pts[i-1].y) > eps);
  if (out.length < 2 && pts.length >= 2) return schKeepTwoPoints(out);   // never collapse to a pointless 1-point wire
  for (let i = 1; i + 1 < out.length; ){
    const a = out[i-1], b = out[i], c = out[i+1];
    const abH = Math.abs(a.y - b.y) < eps, bcH = Math.abs(b.y - c.y) < eps;
    const abV = Math.abs(a.x - b.x) < eps, bcV = Math.abs(b.x - c.x) < eps;
    if ((abH && bcH && Math.abs(a.y - c.y) < eps) || (abV && bcV && Math.abs(a.x - c.x) < eps))
      out.splice(i, 1);          // b lies on the a-c straight → drop it
    else i++;
  }
  return out;
}
Sch.cleanWire = (w) => { if (w && w.points) w.points = schCleanPoints(w.points); };

/* finish the wire draft → a persisted State.schWires entry */
Sch.finishWire = (endAnchor) => {
  const d = Sch.wireDraft;
  Sch.wireDraft = null;
  if (!d || d.points.length < 2){ Sch.render(); return; }
  const na = schNetOfAnchor(d.a), nb = schNetOfAnchor(endAnchor);
  pushUndo("draw schematic wire");
  const nw = { id: nextId(), netId: na || nb || d.netId || null, points: schCleanPoints(d.points), a: d.a, b: endAnchor || null };
  State.schWires.push(nw);
  schFreezeWired(State.components, [nw]);   // a box a wire now ends on keeps its width — renaming pins must not move the pin under it
  Sch.render();
};

/* ---------- schematic edge auto-scroll ----------
   Active while the wire tool is enabled (not just mid-draft), while dragging a
   symbol/group/label and while box-selecting — shares the Options prefs with the
   board editor (UI.edgeScrollOn/edgeMargin/edgeSpeed). */
function schEdgeScrollAllowed(){
  if (!UI.edgeScrollOn()) return false;
  if (Sch.mode === "wire") return true;
  const d = Sch.drag;
  return !!(d && (d.kind === "comp" || d.kind === "group" || d.kind === "label" || d.kind === "marquee" || d.kind === "wireseg" || d.kind === "wireend" || d.kind === "junction" || d.kind === "wiregroup"));
}

function schUpdateEdgeScroll(p){
  if (!schEdgeScrollAllowed() || !p || p.x < 0 || p.x > Sch.width || p.y < 0 || p.y > Sch.height){
    schStopEdgeScroll(); return;
  }
  const m = UI.edgeMargin(), speed = UI.edgeSpeed(), W = Sch.width, H = Sch.height;
  const clamp = t => t < 0 ? 0 : t > 1 ? 1 : t;
  let vx = 0, vy = 0;
  if (p.x < m)          vx =  clamp((m - p.x) / m);
  else if (p.x > W - m) vx = -clamp((p.x - (W - m)) / m);
  if (p.y < m)          vy =  clamp((m - p.y) / m);
  else if (p.y > H - m) vy = -clamp((p.y - (H - m)) / m);
  if (!vx && !vy){ schStopEdgeScroll(); return; }
  Sch._edgeVel = { x: vx * speed, y: vy * speed };
  if (!Sch._edgeRAF) Sch._edgeRAF = requestAnimationFrame(schEdgeTick);
}

function schEdgeTick(){
  Sch._edgeRAF = 0;
  const v = Sch._edgeVel, p = Sch._lastP;
  // stop the moment the cursor is no longer inside the canvas (pointermove stops
  // firing once it leaves, so the tick must re-check the last known point itself)
  if (!schEdgeScrollAllowed() || !v || !p ||
      p.x < 0 || p.x > Sch.width || p.y < 0 || p.y > Sch.height) return;
  Sch.panX += v.x; Sch.panY += v.y;
  // re-drive the interaction from the stationary cursor so the dragged thing tracks it
  Sch.onMove(p, Sch._lastEvt || {});
  Sch.render();
  Sch._edgeRAF = requestAnimationFrame(schEdgeTick);
}

function schStopEdgeScroll(){
  if (Sch._edgeRAF){ cancelAnimationFrame(Sch._edgeRAF); Sch._edgeRAF = 0; }
  Sch._edgeVel = null;
}

/* pointer-move core, callable from both the event handler and the edge-scroll tick */
Sch.onMove = (p, e) => {
  const mx = schS2X(p.x), my = schS2Y(p.y);
  if (typeof AlignObj !== "undefined" && AlignObj.line && AlignObj.line.pane === "sch") Sch.requestRender();   // rubber-band line follows the cursor

  // an active pan (wheel-click / Space) works in EVERY mode, including wire mode
  if (Sch.drag && Sch.drag.kind === "pan"){
    Sch.panX = Sch.drag.px + (p.x - Sch.drag.sx);
    Sch.panY = Sch.drag.py + (p.y - Sch.drag.sy);
    Sch.render();
    return;
  }

  if (Sch.mode === "wire"){
    const pin = schFindPin(p.x, p.y);
    Sch.hotPin = pin;
    const d = Sch.wireDraft;
    if (d){
      const last = d.points[d.points.length - 1];
      const prevDir = d.points.length > 1 ? schSegDir(d.points[d.points.length-2], last) : null;
      const target = pin ? pin.pos : { x: schSnap(mx), y: schSnap(my) };
      d.preview = schOrthoPath(last, target, prevDir);
    }
    Sch.requestRender();
    return;
  }

  const d = Sch.drag;
  if (d){
    if (d.kind === "marquee"){
      d.moved = true;
      d.x = mx; d.y = my;
      Sch.render();
      return;
    }
    if (d.kind === "label"){
      const lab = d.lab;
      if (!d.armed){ pushUndo("move net label"); d.armed = true; }
      d.moved = true;
      lab.dx = mx - d.pin.x - d.offX;
      lab.dy = my - d.pin.y - d.offY;
      Sch.render();
      return;
    }
    if (d.kind === "wireseg"){
      const pts = d.w.points;
      const dir = schSegDir(pts[d.i], pts[d.i+1]);
      if (!dir) return;
      if (!d.armed){
        pushUndo("move wire segment");
        d.armed = true;
        // pin a copy of an endpoint in place when it can't shift with the segment —
        // an anchored wire end (stays on its pin), a COLLINEAR neighbouring segment
        // (shifting the shared corner would turn it diagonal), OR a free end sitting on
        // ANOTHER wire whose host runs PARALLEL to this segment (a perpendicular slide would
        // pull that T-end off its host, so a jog keeps it connected). A T-end whose host is
        // PERPENDICULAR to the segment simply slides ALONG the host — pinning it there would
        // leave a bridge wire lying on top of the host (the "two dots + trailing segment" bug).
        // The copy becomes a 90° jog, i.e. a new horizontal/vertical bridge wire in place.
        const startHostDir = (d.i === 0 && !d.w.a) ? schHostSegDirAt(pts[0], d.w) : null;
        const startJct = startHostDir === dir;
        if ((d.i === 0 && d.w.a) || startJct || (d.i > 0 && schSegDir(pts[d.i-1], pts[d.i]) === dir)){
          pts.splice(d.i, 0, { x: pts[d.i].x, y: pts[d.i].y });
          d.i++;
        }
        const j = d.i + 1;
        const endHostDir = (j === pts.length - 1 && !d.w.b) ? schHostSegDirAt(pts[pts.length-1], d.w) : null;
        const endJct = endHostDir === dir;
        if ((j === pts.length - 1 && d.w.b) || endJct || (j < pts.length - 1 && schSegDir(pts[j], pts[j+1]) === dir))
          pts.splice(j + 1, 0, { x: pts[j].x, y: pts[j].y });
        // OTHER wires whose free end lands ON this segment (a T junction into this wire):
        // record them so they ride along and the connection survives moving THIS wire
        // (the other-wire-moves case was already handled by the jct pin above)
        d.riders = [];
        const sa = pts[d.i], sb = pts[d.i+1];
        for (const ow of State.schWires){
          if (ow === d.w) continue;
          const op = ow.points;
          const ends = [[0, !ow.a], [op.length - 1, !ow.b]];
          for (const [idx, free] of ends){
            if (!free || idx < 0) continue;
            if (distToSeg(op[idx].x, op[idx].y, sa, sb) <= 0.05) d.riders.push({ ow, idx });
          }
        }
      }
      const A = pts[d.i], B = pts[d.i+1];
      // prospective new position, then reject it if the segment would lie ON TOP of a
      // DIFFERENT net's wire (crossings are fine, and same-net overlap is a legitimate
      // join — blocking it also trapped a jogged segment away from its original row,
      // since the row it came from still carries a same-net wire). Missing nets act as
      // wildcards, matching schConnectedWires' netEq.
      const nA = { x: A.x, y: A.y }, nB = { x: B.x, y: B.y };
      if (dir === "h"){ const y = schSnap(my); nA.y = y; nB.y = y; }
      else            { const x = schSnap(mx); nA.x = x; nB.x = x; }
      let overlaps = false;
      const myNet = schWireNet(d.w);
      for (const ow of State.schWires){
        if (ow === d.w) continue;
        const on = schWireNet(ow);
        if (!myNet || !on || on === myNet) continue;
        const op = ow.points;
        for (let k = 0; k + 1 < op.length && !overlaps; k++){
          if (schSegOverlapLen(nA, nB, op[k], op[k+1]) > 0.05) overlaps = true;
          // vertex-on-wire coincidences fake a junction without any parallel overlap:
          // the moved segment's ENDPOINT/CORNER landing ON the foreign wire, or one of
          // the foreign wire's own VERTICES landing on the moved segment (its corners
          // and ends — a plain mid-run crossing stays legal)
          else if (distToSeg(nA.x, nA.y, op[k], op[k+1]) <= 0.05 ||
                   distToSeg(nB.x, nB.y, op[k], op[k+1]) <= 0.05 ||
                   distToSeg(op[k].x, op[k].y, nA, nB) <= 0.05 ||
                   (k + 2 === op.length && distToSeg(op[k+1].x, op[k+1].y, nA, nB) <= 0.05)) overlaps = true;
        }
        if (overlaps) break;
      }
      if (overlaps) return;                 // keep the segment where it was
      const dX = nA.x - A.x, dY = nA.y - A.y;
      A.x = nA.x; A.y = nA.y; B.x = nB.x; B.y = nB.y;
      // drag every riding T-junction endpoint the same amount, re-squaring its own wire
      if (d.riders) for (const r of d.riders){
        const op = r.ow.points, pt = op[r.idx];
        pt.x += dX; pt.y += dY;
        if (op.length > 1){
          const nb = op[r.idx + (r.idx === 0 ? 1 : -1)];
          if (dir === "h"){ if (Math.abs(nb.y - (pt.y - dY)) < 0.01) nb.y = pt.y; }
          else            { if (Math.abs(nb.x - (pt.x - dX)) < 0.01) nb.x = pt.x; }
        }
      }
      d.moved = true;
      Sch.render();
      return;
    }
    if (d.kind === "junction"){
      const g = d.g;
      let tx = schSnap(mx), ty = schSnap(my);
      if (g.axis === "h"){ ty = g.J.y; tx = Math.min(g.hi, Math.max(g.lo, tx)); }
      else if (g.axis === "v"){ tx = g.J.x; ty = Math.min(g.hi, Math.max(g.lo, ty)); }
      if (!d.armed){
        if (tx === g.J.x && ty === g.J.y) return;
        pushUndo("move junction"); d.armed = true;
      }
      d.moved = true;
      schJunctionApply(g, { x: tx, y: ty });
      Sch.render();
      return;
    }
    if (d.kind === "wiregroup"){
      // the box selection grabbed by one of its WIRES: symbols + their wires move together
      const nx = schSnap(mx), ny = schSnap(my);
      const dx = nx - d.cx, dy = ny - d.cy;
      if (!dx && !dy) return;
      const movable = Sch.boxSel.filter(c => !compSchMoveLocked(c));
      if (!d.armed){ pushUndo("move schematic selection"); d.armed = true; d.vctx = schCtxForBox(movable); d.touchPairs = schTouchingPairs(movable); }
      d.moved = true; d.cx = nx; d.cy = ny;
      for (const c of movable){ c.schX += dx; c.schY += dy; }
      if (d.vctx){ schApplyShift(d.vctx, dx, dy); schBoxRectShift(dx, dy); }
      else {
        schShiftWires(schMovingBoxWires(movable), dx, dy);
        const mids = new Set(movable.map(c => c.id));
        for (const c of movable) schUpdateWiresFor(c, mids);
      }
      Sch.render();
      return;
    }
    if (d.kind === "wireend"){
      if (!d.armed){ pushUndo("move wire end"); d.armed = true; }
      const rawPin = schFindPin(p.x, p.y);   // snapping to a pin lets a stray end re-connect
      // only snap onto a pin the end may legally join — a different-net pin is ignored so
      // the end can't visually attach where it can't electrically connect
      const pin = (rawPin && schWireEndPinOK(d.w, rawPin)) ? rawPin : null;
      Sch.hotPin = pin;
      const pt = d.w.points[d.idx];
      const tgt = pin ? pin.pos : { x: schSnap(mx), y: schSnap(my) };
      pt.x = tgt.x; pt.y = tgt.y;
      d.moved = true;
      Sch.render();
      return;
    }
    if (d.kind === "comp" || d.kind === "group"){
      const items = d.kind === "comp" ? [{ c: d.comp, dx: d.dx, dy: d.dy }] : d.group;
      // the shift is measured from a LEAD item's position each frame, so the lead must be
      // one that actually moves — a locked lead never updates its schX, making shX grow
      // every frame and flinging the unlocked parts across the sheet. Lead off a movable one.
      const movable = items.filter(it => !compSchMoveLocked(it.c));
      if (!movable.length) return;                 // whole selection locked → nothing to move
      const lead = movable[0];
      const nx = schSnap(mx - lead.dx), ny = schSnap(my - lead.dy);
      if (nx === lead.c.schX && ny === lead.c.schY) return;
      if (!d.armed){
        pushUndo(d.kind === "group" ? "move schematic selection" : "move schematic symbol");
        d.armed = true;
        // record which pins are touching a stationary same-net pin right now, so pulling
        // them apart can drop a wire in the gap (see schSpawnTouchWires on release)
        d.touchPairs = schTouchingPairs(movable.map(it => it.c));
        d.vctx = d.kind === "group" ? schCtxForBox(movable.map(it => it.c)) : null;   // vertices inside the marquee travel too
      }
      d.moved = true;
      const shX = nx - lead.c.schX, shY = ny - lead.c.schY;
      for (const it of movable){ it.c.schX += shX; it.c.schY += shY; }
      if (d.vctx){
        schApplyShift(d.vctx, shX, shY); schBoxRectShift(shX, shY);
      } else {
        // wires boxed with the symbols travel with them (rigidly), then the rest re-route to pins
        if (d.kind === "group") schShiftWires(schMovingBoxWires(movable.map(it => it.c)), shX, shY);
        const mids = new Set(movable.map(it => it.c.id)); for (const it of movable) schUpdateWiresFor(it.c, mids);
      }
      Sch.render();
      return;
    }
    return;
  }

  const h = Sch.hit(mx, my);
  if (h !== Sch.hover){
    Sch.hover = h;
    Sch.canvas.style.cursor = h ? "move" : "default";
    Sch.requestRender();
  }
};

/* hover tooltip riding the cursor: the net of the pin or wire under it */
function schUpdateNetTip(p, e){
  let el = Sch._netTip;
  if (!el){
    el = Sch._netTip = document.createElement("div");
    el.style.cssText = "position:fixed;z-index:9999;pointer-events:none;display:none;padding:2px 7px;" +
      "font:12px sans-serif;color:#cfe8ff;background:rgba(18,26,38,0.92);border:1px solid #4da3ff;border-radius:4px;white-space:nowrap";
    document.body.appendChild(el);
  }
  let text = "";
  if (p && e && !Sch.drag){
    const pin = schFindPin(p.x, p.y, 9);
    if (pin){
      const pn = pin.comp.pins[pin.pin] || {};
      const net = pn.netId ? getNet(pn.netId) : null;
      text = (net ? net.name : "(no net)") + "  ·  " + pin.comp.ref + "." + (pn.name || pn.num);
    } else {
      const ws = schWireSegHit(p.x, p.y);
      const nid = ws && schWireNet(ws.w);
      const net = nid ? getNet(nid) : null;
      if (net) text = net.name;
      const clash = net && schNetClashes().wires.get(ws.w);
      if (clash) text = "⚠ ties " + clash.map(id => getNet(id)?.name || "?").join(" to ") + "  ·  not exported";
    }
  }
  if (!text){ el.style.display = "none"; return; }
  el.textContent = text;
  el.style.left = (e.clientX + 14) + "px"; el.style.top = (e.clientY + 18) + "px";
  el.style.display = "block";
}

/* one undo step for a burst of arrow presses. The burst is over after 1.5 s — or as soon as its step is
   no longer the newest thing in the history: after an Undo (or any other edit) the next press would
   otherwise move the selection without an entry, and leave a Redo in place that jumps past it. */
function schNudgeStep(){
  const now = Date.now(), top = Undo.stack[Undo.stack.length - 1];
  if (!top || top !== Sch._nudgeEntry || Undo.redo.length || now - Sch._nudgeAt > 1500){
    pushUndo("move schematic selection");
    Sch._nudgeEntry = Undo.stack[Undo.stack.length - 1];
  } else markDirty();                            // joins the step, but is still a change to save
  Sch._nudgeAt = now;
}

/* nudge the current selection (box selection or selected part) one grid step */
Sch.nudgeSelection = (dx, dy) => {
  const targets = Sch.boxSel.length ? Sch.boxSel
                : (UI.sel && UI.sel.type === "comp" && typeof UI.sel.comp.schX === "number") ? [UI.sel.comp] : [];
  if (!targets.length){
    // a wires-only box selection nudges too
    const ws = schBoxWires().filter(w => !w.a && !w.b);
    if (!ws.length) return false;
    schNudgeStep();
    const vc = schCtxForBox([]);
    if (vc){ schApplyShift(vc, dx * SCH_GRID, dy * SCH_GRID); schBoxRectShift(dx * SCH_GRID, dy * SCH_GRID); schTidyWires(vc.touched()); }
    else schShiftWires(ws, dx * SCH_GRID, dy * SCH_GRID);
    Sch.render();
    return true;
  }
  // skip locked symbols; an all-locked selection is still "consumed" (arrows don't pan
  // the view over it) but must NOT push an empty undo step
  const movable = targets.filter(c => !compSchMoveLocked(c));
  if (!movable.length) return true;
  schNudgeStep();
  const lead = movable[0], bx = lead.schX, by = lead.schY;
  const touch = schTouchingPairs(movable);                            // pins joined by contact right now
  for (const c of movable){
    c.schX = schSnap(c.schX + dx * SCH_GRID);
    c.schY = schSnap(c.schY + dy * SCH_GRID);
  }
  const vctx = Sch.boxSel.length ? schCtxForBox(movable) : null;      // built from the pre-move wire geometry
  if (vctx){ schApplyShift(vctx, lead.schX - bx, lead.schY - by); schBoxRectShift(lead.schX - bx, lead.schY - by); schTidyWires(vctx.touched()); }
  else {
    if (Sch.boxSel.length) schShiftWires(schMovingBoxWires(movable), lead.schX - bx, lead.schY - by);
    const mids = new Set(movable.map(c => c.id)); for (const c of movable) schUpdateWiresFor(c, mids);
  }
  if (touch.length) schSpawnTouchWires(touch);                        // pulled apart → a wire keeps them connected
  schWarnForeignPinWires(movable);
  Sch.render();
  return true;
};

/* schematic-pane context menu (right-click) */
function schContextMenu(clientX, clientY, p){
  const mx = schS2X(p.x), my = schS2Y(p.y);
  const items = [];
  const lab = schLabelHit(p.x, p.y);
  const pin = schFindPin(p.x, p.y, 12);
  const wsh = schWireSegHit(p.x, p.y);
  const w = wsh ? wsh.w : null;
  const c = Sch.hit(mx, my);
  const boxSel = (Sch.boxSel && Sch.boxSel.length) ? Sch.boxSel.slice() : null;
  // "Lock/Unlock movement" — pins the symbol's sheet position (schLockMove). Group form
  // toggles the whole box selection together (lock all unless every one is already locked).
  const groupLockItem = () => {
    const lockAll = boxSel.some(x => !x.schLockMove);
    return { label: (lockAll ? "Lock movement" : "Unlock movement") + " · " + boxSel.length + " symbol" + (boxSel.length===1?"":"s"),
      action: () => {
        pushUndo();
        for (const x of boxSel) x.schLockMove = lockAll;
        UI.toast(boxSel.length + " symbol" + (boxSel.length===1?"":"s") + (lockAll ? " locked 🔒" : " unlocked"));
        UI.refreshInspector(); Sch.render();
      } };
  };
  const singleLockItem = (cc) => ({ label: cc.schLockMove ? "Unlock movement" : "Lock movement",
    action: () => {
      pushUndo();
      cc.schLockMove = !cc.schLockMove;
      UI.toast(cc.ref + (cc.schLockMove ? " symbol locked 🔒" : " symbol unlocked"));
      UI.refreshInspector(); Sch.render();
    } });
  if (lab){
    Sch.selLabel = lab; Sch.render();
    items.push({ label: "Edit net name…", action: () => Sch.editLabel(lab) });
    items.push({ label: "Delete net label", danger: true, action: () => Sch.deleteLabel(lab) });
  } else if (pin){
    const pnum = pin.comp.pins[pin.pin] ? pin.comp.pins[pin.pin].num : "?";
    items.push({ label: "Add net label to " + pin.comp.ref + "." + pnum, action: () => Sch.addLabel(pin.comp, pin.pin) });
    items.push({ label: "Set net…", action: () => {
      const cur = pin.comp.pins[pin.pin].netId ? (getNet(pin.comp.pins[pin.pin].netId)?.name || "") : "";
      UI.openNetPopup(pin.comp.ref + "." + pnum + " net", cur, (name) => { applyNetRename({ type:"pin", comp:pin.comp, pinIdx:pin.pin }, name); Sch.invalidate(); Sch.render(); });
    }});
    if (Sch.mode === "wire") items.push({ label: "Start wire here", action: () => {
      Sch.wireDraft = { points: [{ x: pin.pos.x, y: pin.pos.y }], a: { comp: pin.comp.id, pin: pin.pin }, preview: null };
      UI.select(null); Sch.render();
    }});
  } else if (c){
    // right-clicking a boxed part keeps the box selection and acts on the whole group
    const inBox = boxSel && boxSel.length > 1 && boxSel.includes(c);
    if (!inBox){ UI.select({ type: "comp", comp: c }); Sch.render(); }
    // inside a box selection these transform the whole group as one block (same as the
    // R/X/Y keys); on a lone symbol they act on it alone
    const grp = inBox ? boxSel.slice() : null;
    items.push({ label: inBox ? "Rotate selection 90°  [R]" : "Rotate 90°  [R]",
                 action: () => grp ? Sch.rotateGroup(grp) : Sch.rotate(c) });
    items.push({ label: inBox ? "Flip selection horizontal  [X]" : "Flip horizontal  [X]",
                 action: () => grp ? Sch.flipGroup(grp, false) : Sch.flip(c, false) });
    items.push({ label: inBox ? "Flip selection vertical  [Y]" : "Flip vertical  [Y]",
                 action: () => grp ? Sch.flipGroup(grp, true) : Sch.flip(c, true) });
    if (inBox) items.push(...AlignObj.schMenuItems());
    items.push({ label: "Edit ref / value…", action: () => UI.openQuickEdit(c) });
    if (typeof Boards !== "undefined" && Boards.canLink(c))
      items.push({ label: "Page Linker…", action: () => Boards.openLinkDialog(c) });
    items.push({ sep: true });
    items.push(inBox ? groupLockItem() : singleLockItem(c));
    items.push({ sep: true });
    items.push({ label: "Show on board (Visual)", action: () => schJumpToVisual(c) });
  } else if (w){
    const net = schConnectedWires(w);
    Sch.selWire = w; Sch.selWires = net; Sch.render();
    const spot = schWireSegPoint(wsh, mx, my);          // grid-snapped point on the wire under the cursor
    items.push({ label: "Add net label here  [N]", action: () => Sch.addWireLabel(w, spot) });
    items.push({ sep: true });
    items.push({ label: "Delete wire", danger: true, action: () => {
      pushUndo("delete schematic wire");
      State.schWires = State.schWires.filter(x => x !== w);
      if (Sch.selWire === w){ Sch.selWire = null; Sch.selWires = null; }
      Sch.render();
    }});
    if (net.length > 1)
      items.push({ label: "Delete connected wires (" + net.length + ")", danger: true, action: () => {
        const kill = new Set(net);
        pushUndo("delete schematic wires");
        State.schWires = State.schWires.filter(x => !kill.has(x));
        Sch.selWire = null; Sch.selWires = null;
        Sch.render();
      }});
  } else {
    // empty space with a box selection → offer to lock/unlock the whole group
    if (boxSel){ items.push(...AlignObj.schMenuItems()); items.push(groupLockItem()); items.push({ sep: true }); }
    items.push({ label: Sch.mode === "wire" ? "Wire mode off  [W/Esc]" : "Wire mode  [W]", action: () => Sch.setMode(Sch.mode === "wire" ? "select" : "wire") });
    items.push({ label: "Zoom to fit", action: () => Sch.fit() });
  }
  if (items.length) UI.showContextMenu(clientX, clientY, items);
}

Sch.wire = () => {
  Sch.canvas = $("#sch-canvas");
  if (!Sch.canvas) return;
  Sch.ctx = Sch.canvas.getContext("2d");
  const cv = Sch.canvas;
  const pt = (e) => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

  cv.addEventListener("pointerdown", (e) => {
    const p = pt(e);
    Sch._lastP = p; Sch._lastEvt = e;
    const mx = schS2X(p.x), my = schS2Y(p.y);

    // middle button / space = pan (any mode) — unless it grabs the box selection
    if (e.button === 1 || Keys.space){
      e.preventDefault();
      try { cv.setPointerCapture(e.pointerId); } catch(ex){}
      const c = Sch.hit(mx, my);
      if (e.button === 1 && c && Sch.boxSel.includes(c)){
        // wheel-click drag moves the box-selected group
        Sch.drag = { kind: "group", group: Sch.boxSel.map(g => ({ c: g, dx: mx - g.schX, dy: my - g.schY })), armed: false, moved: false };
        return;
      }
      Sch.drag = { kind: "pan", sx: p.x, sy: p.y, px: Sch.panX, py: Sch.panY };
      cv.style.cursor = "grabbing";
      return;
    }
    if (e.button === 2) return;   // context menu handled separately
    if (typeof AlignObj !== "undefined" && AlignObj.line && AlignObj.line.pane === "sch"){ AlignObj.click({ x: mx, y: my }); return; }

    // off-page line: clicking the edge chevron / its label jumps to that page
    // (not while drawing a wire — the jump would silently destroy the draft)
    if (!Sch.wireDraft)
    for (const h of (Sch._xlinkHits || [])){
      if (p.x >= h.x && p.x <= h.x + h.w && p.y >= h.y && p.y <= h.y + h.h && typeof Boards !== "undefined"){
        Boards.jumpTo(h.target);
        return;
      }
    }

    if (Sch.mode === "wire"){
      // no panning / selecting with the wire tool — clicks only place wire points
      const pin = schFindPin(p.x, p.y);
      const d = Sch.wireDraft;
      if (!d){
        if (pin){
          Sch.wireDraft = { points: [{ x: pin.pos.x, y: pin.pos.y }],
                            a: { comp: pin.comp.id, pin: pin.pin }, netId: null, preview: null };
        } else {
          // no pin — an existing wire can also start a branch (T junction, same net)
          const ws = schWireSegHit(p.x, p.y);
          if (!ws){ UI.toast("Wires start on a pin or an existing wire"); return; }
          const q = schWireSegPoint(ws, mx, my);
          Sch.wireDraft = { points: [{ x: q.x, y: q.y }], a: null, netId: ws.w.netId || null, preview: null };
        }
        UI.select(null);           // drawing must not leave a part selected (stray R rotates it)
        Sch.boxSel = [];
      } else {
        const dNet = schNetOfAnchor(d.a) || d.netId;
        let target = null, endsWire = false;
        if (pin){
          // ending on a pin of a DIFFERENT net is refused
          const nb = schNetOfAnchor({ comp: pin.comp.id, pin: pin.pin });
          if (dNet && nb && dNet !== nb){
            UI.warn("Different net — " + (getNet(dNet)?.name || "?") + " can't connect to " + (getNet(nb)?.name || "?"));
            return;
          }
          target = pin.pos;
        } else {
          // ending on an existing wire of the same net makes a T junction
          const ws = schWireSegHit(p.x, p.y);
          if (ws){
            if (dNet && ws.w.netId && dNet !== ws.w.netId){
              UI.warn("Different net — " + (getNet(dNet)?.name || "?") + " can't connect to " + (getNet(ws.w.netId)?.name || "?"));
              return;
            }
            target = schWireSegPoint(ws, mx, my);
            endsWire = true;
          } else target = { x: schSnap(mx), y: schSnap(my) };
        }
        const last = d.points[d.points.length - 1];
        const prevDir = d.points.length > 1 ? schSegDir(d.points[d.points.length-2], last) : null;
        for (const q of schOrthoPath(last, target, prevDir)) d.points.push({ x: q.x, y: q.y });
        d.preview = null;
        if (pin){ Sch.finishWire({ comp: pin.comp.id, pin: pin.pin }); return; }
        if (endsWire){ Sch.finishWire(null); return; }
      }
      Sch.render();
      return;
    }

    try { cv.setPointerCapture(e.pointerId); } catch(ex){}
    if (e.button !== 0) return;

    // manual net label under the cursor → select + drag it
    const lab = schLabelHit(p.x, p.y);
    if (lab){
      const pinPos = schLabelAnchor(lab);           // the pin tip or the wire point the label hangs on
      Sch.selLabel = lab; Sch.selWire = null; Sch.selWires = null;
      Sch.drag = pinPos ? { kind: "label", lab, pin: pinPos, offX: mx - pinPos.x - lab.dx, offY: my - pinPos.y - lab.dy, armed: false, moved: false } : null;
      Sch.render();
      return;
    }
    if (Sch.selLabel){ Sch.selLabel = null; Sch.render(); }

    // a FREE wire endpoint under the cursor → grab it and move it freely (2-D, grid
    // snapped). Endpoints take priority over the segment grab so a stray end can be
    // repositioned / dropped back onto a pin. Only when NOT over a part body.
    // a wire of the box selection → drag the whole selection (symbols + wires) by it
    if (!e.shiftKey && schBoxWires().length){
      const bh = schWireSegHit(p.x, p.y);
      const cb = Sch.hit(mx, my);
      if (bh && schBoxWires().includes(bh.w) && !(cb && schPtInBody(cb, mx, my))){
        Sch.drag = { kind: "wiregroup", cx: schSnap(mx), cy: schSnap(my), armed: false, moved: false };
        Sch.render();
        return;
      }
    }

    // a junction dot → grab it and slide it (its wires follow); skipped when it sits on a pin
    const jHit = schJunctionHit(p.x, p.y);
    if (jHit){
      const cOverJ = Sch.hit(mx, my);
      const g = !(cOverJ && schPtInBody(cOverJ, mx, my)) ? schJunctionGrab(jHit) : null;
      if (g){
        Sch.selWire = g.items[0].w; Sch.selWires = schConnectedWires(g.items[0].w); Sch.selSeg = null;
        Sch.drag = { kind: "junction", g, armed: false, moved: false };
        UI.select(null);
        Sch.render();
        return;
      }
    }

    const endHit = schWireEndHit(p.x, p.y);
    if (endHit){
      const cOver = Sch.hit(mx, my);
      if (!(cOver && schPtInBody(cOver, mx, my))){
        Sch.selWire = endHit.w; Sch.selWires = schConnectedWires(endHit.w); Sch.selSeg = null;
        Sch.drag = { kind: "wireend", w: endHit.w, idx: endHit.idx, armed: false, moved: false };
        UI.select(null);
        Sch.render();
        return;
      }
    }

    // wire under the cursor? a wire only loses to a part when the click is over the
    // part's actual BODY — so wires routed under a symbol's bounding-box margin stay
    // selectable. Shift-click selects just this segment (to delete a single leg).
    const ws = schWireSegHit(p.x, p.y);
    const c = Sch.hit(mx, my);
    const wireWins = ws && (!c || !schPtInBody(c, mx, my));
    // ctrl-click a symbol → add it to / remove it from the multi-selection (same set a
    // marquee builds: drag moves the group, arrows / R / align / Delete act on all of it)
    if (c && !wireWins && (e.ctrlKey || e.metaKey) && !e.shiftKey){
      const cur = Sch.boxSel.slice();
      if (UI.sel && UI.sel.type === "comp" && !cur.includes(UI.sel.comp)) cur.push(UI.sel.comp);
      const i = cur.indexOf(c);
      if (i >= 0) cur.splice(i, 1); else cur.push(c);
      Sch.boxSel = cur;
      Sch.selWire = null; Sch.selWires = null; Sch.selLabel = null; Sch.selSeg = null;
      UI.select(null);
      UI.toast(cur.length + " symbol" + (cur.length === 1 ? "" : "s") + " selected");
      Sch.render();
      return;
    }
    if (c && !wireWins){
      // a symbol-locked part can be selected/inspected but not dragged on the sheet
      if (compSchMoveLocked(c) && !Sch.boxSel.includes(c)){
        Sch.boxSel = [];
        Sch.selWire = null; Sch.selWires = null; Sch.selLabel = null; Sch.selSeg = null;
        if (e.shiftKey){ schJumpToVisual(c); return; }
        if (!(UI.sel && UI.sel.type === "comp" && UI.sel.comp === c)) UI.select({ type: "comp", comp: c });
        UI.setHint && UI.setHint(c.ref + " symbol is locked — press " + (Keymap.keyFor ? Keymap.keyFor("edit.lock") : "L") + " to unlock");
        Sch.render();
        return;
      }
      if (Sch.boxSel.includes(c)){
        Sch.drag = { kind: "group", group: Sch.boxSel.map(g => ({ c: g, dx: mx - g.schX, dy: my - g.schY })), armed: false, moved: false, clickComp: c, shift: e.shiftKey };
      } else {
        // select the grabbed part right away so the previously-selected object doesn't
        // stay highlighted while this one is being dragged
        Sch.boxSel = [];
        Sch.selWire = null; Sch.selWires = null; Sch.selLabel = null; Sch.selSeg = null;
        if (!(UI.sel && UI.sel.type === "comp" && UI.sel.comp === c)) UI.select({ type: "comp", comp: c });
        Sch.drag = { kind: "comp", comp: c, dx: mx - c.schX, dy: my - c.schY, armed: false, moved: false, clickComp: c, shift: e.shiftKey };
        Sch.render();
      }
      return;
    }
    // wire under the cursor? select it (Delete removes) and grab the SEGMENT so a
    // drag slides it perpendicular (horizontal segments move up/down, vertical ones
    // left/right); anchored ends stay pinned via an inserted corner. Shift-click marks
    // ONLY the clicked segment (Delete then removes that leg, splitting the wire).
    if (ws){
      Sch.selWire = ws.w;
      Sch.selWires = schConnectedWires(ws.w);          // highlight the whole connected net
      Sch.selSeg = e.shiftKey ? { w: ws.w, i: ws.i } : null;
      Sch.drag = e.shiftKey ? null : { kind: "wireseg", w: ws.w, i: ws.i, armed: false, moved: false };
      UI.select(null);
      Sch.render();
      return;
    }
    if (Sch.selWire || Sch.selSeg){ Sch.selWire = null; Sch.selWires = null; Sch.selSeg = null; }
    // empty space: box select (left-drag pan is gone — pan with wheel-click / Space)
    Sch.boxSel = [];
    UI.select(null);
    Sch.drag = { kind: "marquee", sx: mx, sy: my, x: mx, y: my, moved: false };
    Sch.render();
  });

  cv.addEventListener("pointermove", (e) => {
    const p = pt(e);
    Sch._lastP = p; Sch._lastEvt = e;
    Sch.onMove(p, e);
    schUpdateEdgeScroll(p);
    schUpdateNetTip(p, e);
  });

  // no pointer capture in wire mode → move events stop at the canvas border; kill the
  // auto-pan (and invalidate the stale last point) the moment the cursor leaves
  cv.addEventListener("pointerleave", () => {
    Sch._lastP = null;
    schStopEdgeScroll();
    schUpdateNetTip(null);
    if (Sch.hotPin){ Sch.hotPin = null; Sch.requestRender(); }
  });

  const endDrag = (e) => {
    schStopEdgeScroll();
    if (!Sch.drag) return;
    const d = Sch.drag;
    Sch.drag = null;
    if (d.kind === "pan"){ cv.style.cursor = Sch.mode === "wire" ? "crosshair" : "default"; return; }
    if (d.kind === "marquee"){
      if (d.moved){
        const lx = Math.min(d.sx, d.x), hx = Math.max(d.sx, d.x);
        const ly = Math.min(d.sy, d.y), hy = Math.max(d.sy, d.y);
        Sch.boxSel = State.components.filter(c => typeof c.schX === "number" &&
          c.schX >= lx && c.schX <= hx && c.schY >= ly && c.schY <= hy);
        const bws = schComputeBoxWires(lx, hx, ly, hy, Sch.boxSel);
        Sch.boxWires = { sel: Sch.boxSel, wires: bws, rect: { lx, hx, ly, hy } };
        const nS = Sch.boxSel.length, nW = bws.length;
        UI.toast(nS || nW ? [nS && (nS + " symbol" + (nS===1?"":"s")), nW && (nW + " wire" + (nW===1?"":"s"))].filter(Boolean).join(" + ") + " selected — drag / arrows / wheel-click to move" : "Nothing in the box");
      }
      Sch.render();
      return;
    }
    if (d.kind === "wireend"){
      Sch.hotPin = null;
      if (!d.moved && d.armed){ cancelUndo(); Sch.render(); return; }
      // dropped on a pin? anchor the end to it (net-compatible only) so it re-connects.
      // The end may have STARTED anchored to a pin (we now allow grabbing those): if it
      // was dragged off, clear the old anchor so it doesn't snap back on the next part move.
      const key = d.idx === 0 ? "a" : "b";
      const wireNet = d.w.netId || schNetOfAnchor(d.w.a) || schNetOfAnchor(d.w.b);
      const pin = d.moved ? schFindPin(Sch._lastP ? Sch._lastP.x : -1, Sch._lastP ? Sch._lastP.y : -1) : null;
      if (pin && schWireEndPinOK(d.w, pin)){
        const pinNet = schNetOfAnchor({ comp: pin.comp.id, pin: pin.pin });
        d.w[key] = { comp: pin.comp.id, pin: pin.pin };
        d.w.points[d.idx] = { x: pin.pos.x, y: pin.pos.y };
        if (!d.w.netId) d.w.netId = wireNet || pinNet || null;
      } else if (d.moved){
        if (d.w[key]) d.w[key] = null;      // pulled off its old pin → now a free end
        if (pin){                            // dropped on an incompatible-net pin
          const pinNet = schNetOfAnchor({ comp: pin.comp.id, pin: pin.pin });
          UI.warn("Different net — " + (getNet(wireNet)?.name || "?") + " can't connect to " + (getNet(pinNet)?.name || "?"));
        } else {
          // not on a pin — did the end land on another wire? allow it, but warn (like pins
          // do) when that wire is a different net so a stray touch isn't mistaken for a join
          const ep = d.w.points[d.idx];
          const hit = ep ? schWireOnPoint(ep, d.w, State.schWires) : null;
          if (hit && wireNet && hit.netId && wireNet !== hit.netId)
            UI.warn("Different net — " + (getNet(wireNet)?.name || "?") + " is touching " + (getNet(hit.netId)?.name || "?") + " but won't connect");
        }
      }
      d.w.points = schCleanPoints(d.w.points);
      Sch.render();
      return;
    }
    if (d.kind === "junction"){
      if (d.moved) for (const it of d.g.items) it.w.points = schCleanPoints(it.w.points);
      Sch.render();
      return;
    }
    if (d.kind === "wiregroup"){
      if (d.vctx) schTidyWires(d.vctx.touched());
      if (d.moved && d.touchPairs && d.touchPairs.length) schSpawnTouchWires(d.touchPairs);   // pulled apart → wire, not a ratline
      if (d.moved) schWarnForeignPinWires(Sch.boxSel.filter(c => !compSchMoveLocked(c)));
      Sch.render();
      return;
    }
    if (d.kind === "wireseg"){
      if (!d.moved && d.armed) cancelUndo();
      if (d.moved){
        // drop zero-length + collinear points a move may have collapsed (keeps it clean,
        // and re-merges a leg dragged back into line with its neighbour into one segment)
        d.w.points = schCleanPoints(d.w.points);
      }
      Sch.render();
      return;
    }
    if ((d.kind === "comp" || d.kind === "group") && !d.moved){
      if (d.armed) cancelUndo();
      const c = d.clickComp;
      if (c && d.shift){ schJumpToVisual(c); return; }
      if (c){ Sch.boxSel = []; UI.select({ type: "comp", comp: c }); }
      Sch.render();
    } else if (d.moved){
      if (d.vctx) schTidyWires(d.vctx.touched());
      // a moved symbol/group that pulled touching pins apart leaves a wire behind
      if ((d.kind === "comp" || d.kind === "group") && d.touchPairs && d.touchPairs.length)
        schSpawnTouchWires(d.touchPairs);
      if (d.kind === "comp" || d.kind === "group")
        schWarnForeignPinWires(d.kind === "comp" ? [d.comp] : d.group.map(it => it.c));
      Sch.render();                  // drop the drag highlight
    } else if (d.kind === "label" && !d.moved && d.armed){
      cancelUndo();
    }
  };
  cv.addEventListener("pointerup", endDrag);
  cv.addEventListener("pointercancel", endDrag);

  cv.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const p = pt(e);
    schContextMenu(e.clientX, e.clientY, p);
  });

  cv.addEventListener("wheel", (e) => {
    e.preventDefault();
    const p = pt(e);
    const f = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const wx = schS2X(p.x), wy = schS2Y(p.y);
    Sch.zoom = Math.max(0.4, Math.min(40, Sch.zoom * f));
    Sch.panX = p.x - wx * Sch.zoom;
    Sch.panY = p.y - wy * Sch.zoom;
    Sch.render();
  }, { passive: false });

  cv.addEventListener("dblclick", (e) => {
    const p = pt(e);
    if (Sch.mode === "wire"){ Sch.finishWire(null); return; }   // end a wire mid-air (stays red)
    const lab = schLabelHit(p.x, p.y);
    if (lab){ Sch.editLabel(lab); return; }
    const mx = schS2X(p.x), my = schS2Y(p.y);
    const c = Sch.hit(mx, my);
    // double-click a wire → select just THAT segment (Delete removes / cuts only this leg)
    const ws = schWireSegHit(p.x, p.y);
    if (ws && !(c && schPtInBody(c, mx, my))){
      Sch.selSeg = { w: ws.w, i: ws.i };
      Sch.selWire = null; Sch.selWires = null; Sch.selLabel = null; Sch.boxSel = [];
      UI.select(null);
      UI.toast("Segment selected — Delete removes just this leg");
      Sch.render();
      return;
    }
    if (c) UI.openQuickEdit(c);
  });

  // schematic-local keys (capture phase, ahead of the global board hotkeys):
  // R rotate (or toggle wire H/V-first while drafting) · X/Y flip · W wire mode ·
  // N net label at cursor · arrows nudge selection / pan · Esc · Delete
  window.addEventListener("keydown", (e) => {
    if (EditorTabs.current !== "schematic") return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target && e.target.matches && e.target.matches("input,select,textarea")) return;
    if (document.querySelector("dialog[open]")) return;
    const k = e.key;
    if (k === "r" || k === "R"){
      if (Sch.mode === "wire"){
        // while tracing, R flips which leg is routed first (vertical ⇄ horizontal)
        Sch.axisPref = Sch.axisPref === "v" ? "h" : "v";
        UI.toast("Wire routing: " + (Sch.axisPref === "v" ? "vertical" : "horizontal") + " first");
        if (Sch.wireDraft && Sch._lastP) Sch.onMove(Sch._lastP, e);
      } else {
        const t = Sch.targets();
        if (!t.length){ /* consumed — R must never rotate the BOARD part from this tab */ }
        else if (t.length === 1) Sch.rotate(t[0]);
        else Sch.rotateGroup(t);
      }
    } else if (k === "x" || k === "X" || k === "y" || k === "Y"){
      const vert = (k === "y" || k === "Y");
      const t = Sch.targets();
      if (!t.length){ /* consumed — X must not toggle the board X-ray from this tab */ }
      else if (t.length > 1) Sch.flipGroup(t, vert);
      else Sch.flip(t[0], vert);
    } else if (k === "n" || k === "N"){
      if (!Sch._lastP) return;
      const pin = schFindPin(Sch._lastP.x, Sch._lastP.y, 16);
      if (pin) Sch.addLabel(pin.comp, pin.pin);
      else {
        // not on a pin → a wire under the cursor takes the label (at the grid point nearest it)
        const ws = schWireSegHit(Sch._lastP.x, Sch._lastP.y);
        if (ws) Sch.addWireLabel(ws.w, schWireSegPoint(ws, schS2X(Sch._lastP.x), schS2Y(Sch._lastP.y)));
        else UI.toast("Hover a pin or a wire and press N to put a net label on it");
      }
    } else if (k === "w" || k === "W"){
      Sch.setMode(Sch.mode === "wire" ? "select" : "wire");
      UI.toast(Sch.mode === "wire"
        ? "Wire mode — start on a pin, click corners (90° snapped), end on a same-net pin. R flips H/V-first, Esc exits."
        : "Wire mode off");
    } else if (k === "Escape"){
      if (Sch.mode === "wire"){ Sch.wireDraft = null; Sch.setMode("select"); UI.toast("Wire mode off"); }
      else if (Sch.selWire || Sch.selLabel || Sch.selSeg){ Sch.selWire = null; Sch.selWires = null; Sch.selLabel = null; Sch.selSeg = null; Sch.render(); }
      else if (Sch.boxSel.length){ Sch.boxSel = []; Sch.render(); }
      else return;   // let the global Esc (deselect) run
    } else if (k === "Delete"){
      if (Sch.selLabel){ Sch.deleteLabel(Sch.selLabel); }
      else if (Sch.selSeg){ Sch.deleteSegment(Sch.selSeg); }
      else if (Sch.selWire){
        const kill = new Set(Sch.selWires && Sch.selWires.length ? Sch.selWires : [Sch.selWire]);
        pushUndo(kill.size > 1 ? "delete schematic wires" : "delete schematic wire");
        State.schWires = State.schWires.filter(w => !kill.has(w));
        Sch.selWire = null; Sch.selWires = null;
        Sch.render();
      }
      // always consumed: Delete on this tab must never delete the part from the BOARD
    } else if (k === "Enter" && Sch.wireDraft){
      Sch.finishWire(null);
    } else if (k.startsWith("Arrow")){
      const dx = k === "ArrowLeft" ? -1 : k === "ArrowRight" ? 1 : 0;
      const dy = k === "ArrowUp" ? -1 : k === "ArrowDown" ? 1 : 0;
      if (!Sch.nudgeSelection(dx, dy)){
        // nothing selected → arrows pan the schematic view
        Sch.panX -= dx * 60; Sch.panY -= dy * 60;
        Sch.render();
      }
    } else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);

  $("#sch-arrange-go").addEventListener("click", async () => {
    const mode = $("#sch-arrange").value;
    if (mode === "ai"){ Sch.arrangeAI(); return; }
    // re-arranging moves every part, so any hand-drawn wires would be left dangling —
    // clear them, but warn first so the user can back out (undoable either way).
    const hadWires = State.schWires.length > 0;
    if (!Sch.confirmArrangeClearsWires()) return;
    pushUndo("arrange schematic");
    if (hadWires){ State.schWires = []; Sch.selWire = null; Sch.selWires = null; Sch.selSeg = null; }
    for (const c of State.components) delete c.schW;   // laid out afresh → boxes re-fit their names
    const geo = (Sch.invalidate(), Sch.geo());
    const pos = schArrange(mode, geo);
    for (const c of State.components){
      const p = pos.get(c.id);
      if (p){ c.schX = schSnap(p.x); c.schY = schSnap(p.y); }
      schUpdateWiresFor(c);
    }
    Sch.fit();
    UI.toast("Schematic re-arranged (" + $("#sch-arrange").selectedOptions[0].textContent.split("—")[0].trim() + ")" +
      (hadWires ? " — wires cleared" : "") + " — undoable");
  });
  $("#sch-fit").addEventListener("click", () => Sch.fit());
  $("#sch-wire").addEventListener("click", () => {
    Sch.setMode(Sch.mode === "wire" ? "select" : "wire");
  });
  $("#sch-export").addEventListener("click", () => {
    UI.openExport({ format: "sch", arrange: "manual" });   // this button always opens on the schematic as arranged here
  });
  const auto = $("#sch-autolabels");
  if (auto){
    auto.checked = schAutoLabelsOn();
    auto.addEventListener("change", () => {
      try { localStorage.setItem("pcbreveng.sch.autoLabels", auto.checked ? "on" : "off"); } catch(e){}
      Sch.render();
    });
  }

  window.addEventListener("resize", () => {
    if (EditorTabs.current === "schematic"){ Sch.resize(); Sch.render(); }
  });
};

/* every board mutation ends in a requestRender() — piggy-back on it so the schematic
   (geometry, nets, values) always reflects the live model while its tab is open */
const _schPrevRequestRender = window.requestRender;
window.requestRender = function(){
  _schPrevRequestRender();
  if (EditorTabs.current === "schematic"){ Sch.invalidate(); Sch.requestRender(); }
  else if (EditorTabs.current === "bom"){
    // keep the BOM table live too — but never rebuild it out from under an input the
    // user is typing in (their own cell edit re-renders on commit anyway)
    const ae = document.activeElement;
    if (!(ae && ae.classList && ae.classList.contains("bom-cell"))) UI._renderBomTable();
  }
};

window.addEventListener("DOMContentLoaded", () => {
  EditorTabs.wire();
  Sch.wire();
});

/* build indicator (top right) — shows which schematic.js the browser actually loaded, so a stale
   cache is obvious. Bump SCH_BUILD here AND the ?v= on the schematic.js <script> tag in index.html. */
const SCH_BUILD = 75;
(function(){
  const mount = () => {
    const bar = document.getElementById("editor-tabs");
    if (!bar || document.getElementById("build-badge")) return;
    const b = document.createElement("span");
    b.id = "build-badge";
    b.textContent = "build " + SCH_BUILD;
    b.title = "Schematic script version loaded in this browser — if it doesn't match the latest, hard-refresh (Ctrl+F5)";
    b.style.cssText = "align-self:center;margin-left:auto;padding:1px 7px;font-size:10px;color:var(--fg-dim);border:1px solid var(--line);border-radius:8px;white-space:nowrap;user-select:none";
    const ap = document.getElementById("active-project");
    if (ap) ap.style.marginLeft = "10px";            // let the badge take the right edge
    bar.appendChild(b);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount); else mount();
})();
