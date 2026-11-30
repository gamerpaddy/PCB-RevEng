/* ===== easyeda.js — export to EasyEDA / JLCEDA Standard Edition v6 PCB (.json) =====
   The container is JSON; primitives live as `~`-delimited strings inside `shape[]`
   ("TRACK~w~layer~net~x1 y1 …", "VIA~x~y~d~net~drill…", "LIB~x~y~…#@$PAD~…").
   Coord unit is EasyEDA's "10 mil" = 0.254 mm; Y grows downward (same as our world),
   so no Y-flip. Origin is offset so the board bbox lands near (4000, 3000). */
"use strict";

function _eeRound(n){ return Math.round(n * 10000) / 10000; }
function _eeSafe(s){ return String(s == null ? "" : s).replace(/[~`#@$|]/g, "_"); }

function _eeLayers(nInner){
  const L = [
    "1~TopLayer~#FF0000~true~true~true~",
    "2~BottomLayer~#0000FF~true~false~true~",
    "3~TopSilkLayer~#FFCC00~true~false~true~",
    "4~BottomSilkLayer~#66CC33~true~false~true~",
    "5~TopPasteMaskLayer~#808080~true~false~true~",
    "6~BottomPasteMaskLayer~#800000~true~false~true~",
    "7~TopSolderMaskLayer~#800080~true~false~true~0.3",
    "8~BottomSolderMaskLayer~#AA00FF~true~false~true~0.3",
    "9~Ratlines~#6464FF~true~false~true~",
    "10~BoardOutLine~#FF00FF~true~false~true~",
    "11~Multi-Layer~#C0C0C0~true~false~true~",
    "12~Document~#FFFFFF~true~false~true~",
    "13~TopAssembly~#33CC99~false~false~false~",
    "14~BottomAssembly~#5555FF~false~false~false~",
    "15~Mechanical~#F022F0~false~false~false~",
    "19~3DModel~#66CCFF~false~false~false~",
  ];
  const cols = ["#999966","#008000","#00FF00","#BC8E00","#70DBFA","#00CC66","#9966FF","#800080",
                "#008080","#15935F","#000080","#00B400","#2E4756","#99842F","#FFFFAA","#99842F"];
  for (let i = 0; i < nInner && i < 32; i++)
    L.push((21 + i) + "~Inner" + (i + 1) + "~" + (cols[i % cols.length]) + "~false~false~false~~");
  L.push("99~ComponentShapeLayer~#00CCCC~false~false~false~0.4");
  L.push("100~LeadShapeLayer~#CC9999~false~false~false~");
  L.push("101~ComponentMarkingLayer~#66FFCC~false~false~false~");
  L.push("Hole~Hole~#222222~false~false~true~");
  L.push("DRCError~DRCError~#FAD609~false~false~true~");
  return L;
}

/* copper layer id for a State side string ("top"/"bottom"/"front"/"back"/"innerN") */
function _eeCopperLayer(side){
  if (side === "back" || side === "bottom") return 2;
  const m = /^inner(\d+)$/i.exec(side || "");
  if (m) return 20 + parseInt(m[1], 10);
  return 1;
}
function _eeSilkLayer(side){ return (side === "back" || side === "bottom") ? 4 : 3; }

function exportEasyEDAPCB(){
  const pxpm = State.pxPerMm || 10;
  // world px → EasyEDA units (1 unit = 0.254 mm)
  const U = v => v / (pxpm * 0.254);

  // board bbox in world px
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = (x, y) => {
    if (x < minX) minX = x; if (y < minY) minY = y;
    if (x > maxX) maxX = x; if (y > maxY) maxY = y;
  };
  for (const c of State.components){
    const fp = compFootprint(c);
    const pins = (fp.pins && fp.pins.length) ? fp.pins : c.pins;
    for (const p of pins){ const w = pinWorldPos(c, p); grow(w.x, w.y); }
  }
  for (const t of State.traces) for (const p of t.points) grow(p.x, p.y);
  for (const v of State.vias) grow(v.x, v.y);
  if (!isFinite(minX)){ minX = minY = 0; maxX = maxY = 100; }
  const margin = 5 * pxpm;                          // 5 mm border
  minX -= margin; minY -= margin; maxX += margin; maxY += margin;

  // shift board so bbox top-left sits at (4000, 3000) EasyEDA units
  const OX = 4000 - U(minX), OY = 3000 - U(minY);
  const X = x => _eeRound(U(x) + OX);
  const Y = y => _eeRound(U(y) + OY);
  const D = v => _eeRound(U(v));                    // length (no offset)
  const MM = mm => _eeRound(mm / 0.254);            // mm → units

  let ggeSeq = 1000;
  const gge = () => "gge" + (ggeSeq++);

  // unique, sanitized net names (empty string = unassigned)
  const netName = new Map();
  const seen = new Set([""]);
  for (const n of State.nets){
    let base = (n.name || ("NET" + n.id)).replace(/[~`#@$|\s]/g, "_");
    let nm = base, i = 1;
    while (seen.has(nm)) nm = base + "_" + (i++);
    seen.add(nm); netName.set(n.id, nm);
  }
  const netOf = id => (id != null && netName.get(id)) || "";

  const shapes = [];

  // board outline on layer 10
  const bx1 = X(minX), by1 = Y(minY), bx2 = X(maxX), by2 = Y(maxY);
  shapes.push("TRACK~1~10~~" +
    [bx1, by1, bx2, by1, bx2, by2, bx1, by2, bx1, by1].join(" ") + "~" + gge() + "~0");

  const ts = Math.floor(Date.now() / 1000);

  // components → LIB with PAD children
  for (const c of State.components){
    const fp = compFootprint(c);
    const cx = X(c.x), cy = Y(c.y);
    const rot = ((c.rot || 0) % 360 + 360) % 360;
    const rotStr = rot ? String(_eeRound(rot)) : "";

    const pkg = _eeSafe(c.kicad || fp.label || ("PKG_" + (c.ref || ("U" + c.id))));
    const refPrefix = ((c.ref || "U").match(/^[A-Za-z]+/) || ["U"])[0];
    const head = "package`" + pkg +
                 "`Manufacturer Part`" + _eeSafe(c.part || "") +
                 "`Value`" + _eeSafe(c.value || "") +
                 "`spicePre`" + _eeSafe(refPrefix) + "`";
    const compGge = "gge" + "c" + c.id.toString(16);
    const puid = "puid" + c.id.toString(16);

    let lib = "LIB~" + cx + "~" + cy + "~" + head + "~" + rotStr + "~~" +
              compGge + "~1~" + puid + "~" + ts + "~0~~yes~~" + _eeSafe(c.ref || "");

    // ref designator text on silk
    const silk = _eeSilkLayer(c.side);
    lib += "#@$TEXT~P~" + cx + "~" + (cy - 20) + "~0.6~" + (rot || 0) + "~0~" + silk +
           "~~4.5~" + _eeSafe(c.ref || "") + "~none~" + gge() + "~~0~";

    // pads
    const back = c.side === "back";
    const s = pxpm * (c.scale || 1);                        // px per pad-mm
    const a = (c.rot || 0) * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
    // merge fp geometry with c.pins net data (free footprints keep pin geometry on c.pins)
    const fpByNum = new Map();
    for (const fpp of (fp.pins || [])) fpByNum.set(String(fpp.num), fpp);
    const pinsIter = (fp.pins && fp.pins.length) ? fp.pins.map(fpp => {
      const cp = c.pins.find(x => String(x.num) === String(fpp.num));
      return Object.assign({}, fpp, cp ? { netId: cp.netId } : {});
    }) : c.pins;
    for (const p of pinsIter){
      const wp = pinWorldPos(c, p);
      const px2 = X(wp.x), py2 = Y(wp.y);
      const isTHT = p.tht !== false && p.shape === "circle";
      const layer = isTHT ? 11 : _eeCopperLayer(c.side);
      const net = _eeSafe(netOf(p.netId));
      const num = _eeSafe(p.num || p.name || "");
      const pw = p.w || p.size || 1.6, ph = p.h || p.size || 1.6;
      const wU = MM(pw), hU = MM(ph);

      // hole in EasyEDA PAD field is a RADIUS in units (matches sample: 2.1654 ≈ 0.55mm for a 1.1mm-drill header)
      const drillMm = isTHT ? (p.hole > 0 ? p.hole : Math.min(pw, ph) * 0.5) : 0;
      const holeR = _eeRound((drillMm / 2) / 0.254);

      // pad rotation in EasyEDA = comp rotation (works for RECT axis alignment)
      const padRot = _eeRound(rot);

      let shape, poly = "";
      if (p.shape === "rect" || p.shape === "roundrect" || p.shape === "oval"){
        shape = p.shape === "oval" ? "OVAL" : "RECT";
        // 4 corners of the pad rectangle rotated around the pin centre
        const hw = pw * s / 2, hh = ph * s / 2;
        const corners = [[-hw,-hh],[hw,-hh],[hw,hh],[-hw,hh]].map(([lx, ly]) => {
          if (back) lx = -lx;
          return [X(wp.x + lx * ca - ly * sa), Y(wp.y + lx * sa + ly * ca)];
        });
        poly = corners.map(pt => pt[0] + " " + pt[1]).join(" ");
      } else {
        shape = "ELLIPSE";
      }

      lib += "#@$PAD~" + shape + "~" + px2 + "~" + py2 + "~" + wU + "~" + hU +
             "~" + layer + "~" + net + "~" + num + "~" + holeR + "~" + poly +
             "~" + padRot + "~" + gge() + "~0~~Y~0~0~0.2~" + px2 + "," + py2;
    }
    shapes.push(lib);
  }

  // routing traces
  for (const t of State.traces){
    if (!t.points || t.points.length < 2) continue;
    const layer = _eeCopperLayer(t.side);
    // trace width: State stores it in display px; convert px → mm → units
    const wMm = (t.width || State.traceW || 6) / pxpm;
    const w = _eeRound(wMm / 0.254);
    const net = _eeSafe(netOf(t.netId));
    const pts = t.points.map(p => X(p.x) + " " + Y(p.y)).join(" ");
    shapes.push("TRACK~" + w + "~" + layer + "~" + net + "~" + pts + "~" + gge() + "~0");
  }

  // vias (through). v.r is display px radius.
  // EasyEDA VIA fields: outer DIAMETER, drill RADIUS (matches PAD holeR).
  // Our state has no drill; use a 0.25 mm annular ring or half-outer, whichever is smaller.
  for (const v of State.vias){
    const outerMm = (v.r || State.viaR || 5) * 2 / pxpm;
    const drillMm = Math.round(Math.max(0.2, Math.min(outerMm * 0.5, outerMm - 0.5)) * 10) / 10;
    const outer = _eeRound(outerMm / 0.254);
    const drillR = _eeRound((drillMm / 2) / 0.254);
    const net = _eeSafe(netOf(v.netId));
    shapes.push("VIA~" + X(v.x) + "~" + Y(v.y) + "~" + outer + "~" + net + "~" + drillR +
                "~" + gge() + "~0");
  }

  const nInner = Math.max(0, (State.layerCount || 2) - 2);
  const doc = {
    head: {
      docType: "3",
      editorVersion: "6.5.57",
      newgId: true,
      c_para: { Prefix: "U" },
      x: String(_eeRound(OX)),
      y: String(_eeRound(OY)),
      importFlag: 0,
      transformList: ""
    },
    canvas: "CA~1000~1000~#000000~yes~#FFFFFF~10~1000~1000~line~0.5~mm~1~45~visible~0.5~" +
            _eeRound(OX) + "~" + _eeRound(OY) + "~1~yes",
    shape: shapes,
    layers: _eeLayers(nInner),
    objects: [
      "All~true~false","Component~true~true","Prefix~true~true","Name~true~false",
      "Track~true~true","Pad~true~true","Via~true~true","Hole~true~true",
      "Copper_Area~true~true","Circle~true~true","Arc~true~true","Solid_Region~true~true",
      "Text~true~true","Image~true~true","Rect~true~true","Dimension~true~true","Protractor~true~true"
    ],
    BBox: { x: bx1, y: by1, width: _eeRound(bx2 - bx1), height: _eeRound(by2 - by1) },
    netColors: []
  };
  return JSON.stringify(doc, null, 2);
}

/* ===== EasyEDA / JLCEDA Standard Edition v6 SCHEMATIC (.json, docType 5 project wrapper) =====
   Same layout engine as the KiCad schematic export (schGeometry + schArrange + the Schematic
   tab's flips/rotation), written as EasyEDA primitives:
     LIB  one symbol per part (body + pins are absolute, already rotated/flipped); its id is the
          same "gge" + "c" + hex(comp.id) the PCB export uses, so "Update PCB from Schematic" pairs them
     P    pins   · R/PL/PG  body   · T  designator + value
     F    net flags (GND / supply / port) placed on each connected pin tip  · O  no-connect X
     W/J  hand-drawn schematic wires (manual arrangement) + junction dots
   Units: 1 px = 10 mil = 0.254 mm, y down, grid 5 px (the KiCad 1.27 mm grid maps onto it). */
function exportEasyEDASch(mode){
  const U = 0.254, OFF = 100;                       // mm per px, sheet offset (multiple of the 5 px grid)
  const r2 = v => Math.round(v * 100) / 100;
  // grid snap (5 px): a part's origin and every wire point land on the grid. Pin offsets are whole
  // multiples of 5 px, so a snapped origin keeps every pin tip on the grid AND on the same point a
  // pin-anchored wire end snaps to (round(o + 5k) === round(o) + 5k).
  const SN = v => Math.round((v / U + OFF) / 5) * 5;
  const geo = schGeometry();
  const pos = schArrange(mode || "type", geo);
  if (typeof schHealAnchoredWires === "function") schHealAnchoredWires();   // wires follow pins that moved
  const ts = Math.floor(Date.now() / 1000);

  let seq = 2000;
  const gge = () => "gge" + (seq++);
  const hex32 = () => "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx".replace(/x/g, () => (Math.random() * 16 | 0).toString(16));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = (x, y) => { if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y; };
  const pts2s = pts => pts.map(p => r2(p[0]) + " " + r2(p[1])).join(" ");

  // CCW-on-screen rotation of a (dx,dy) offset (y down), exact for multiples of 90°
  const rotv = (dx, dy, deg) => {
    const a = ((deg % 360) + 360) % 360;
    const c = a === 0 ? 1 : a === 180 ? -1 : a === 90 || a === 270 ? 0 : Math.cos(a * Math.PI / 180);
    const s = a === 90 ? 1 : a === 270 ? -1 : a === 0 || a === 180 ? 0 : Math.sin(a * Math.PI / 180);
    return [dx * c + dy * s, -dx * s + dy * c];
  };

  // power flag kinds (same net classification as the KiCad export)
  const isPwr = net => typeof schIsPowerNet === "function" && schIsPowerNet(net);
  const isGnd = net => typeof schIsGroundNet === "function" && schIsGroundNet(net);

  // nets that hand-drawn wires carry completely need no flags on their pins
  const exportWires = mode === "manual" && typeof schNetStatus === "function" && State.schWires && State.schWires.length;
  const wNet = w => (typeof schWireNet === "function") ? schWireNet(w) : (w.netId || null);
  const wiredNets = new Set();
  if (exportWires){
    const stat = schNetStatus();
    for (const w of State.schWires){
      const nid = wNet(w);
      if (nid && w.a && w.b && (stat.get(nid) || {}).complete) wiredNets.add(nid);
    }
  }

  const symbols = [], items = [];
  const singlePin = typeof schSinglePinNets === "function" ? schSinglePinNets() : new Set();

  /* net flag with its anchor at (x,y); `rot` as EasyEDA: port body trails LEFT at 0, supply bar
     extends UP at 0, ground extends DOWN at 0 (all CCW) */
  const flag = (net, x, y, rot, kind) => {
    const R = (dx, dy) => { const r = rotv(dx, dy, rot); return [x + r[0], y + r[1]]; };
    const w = 5.4 * net.length;
    let nm, col, fs, pls, tx, ty, trot = 0, anch = "start";
    if (kind === "port"){
      nm = "part_netLabel_netPort"; col = "#0000FF"; fs = "8pt";
      pls = ["PL~" + pts2s([R(0,0), R(-5,5), R(-20,5), R(-20,-5), R(-5,-5), R(0,0)]) + "~" + col + "~1~0~transparent~" + gge() + "~0"];
      const b = { 0: [x - 22, y + 3.6, 0, "end"], 180: [x + 22, y + 3.6, 0, "start"],
                  270: [x + 3.4, y - 22, 270, "start"], 90: [x + 3.4, y + 22, 270, "end"] }[rot];
      [tx, ty, trot, anch] = b;
    } else if (kind === "vcc"){
      nm = "part_netLabel_+5V"; col = "#000000"; fs = "9pt";
      pls = [[R(0,-10), R(0,0)], [R(-5,-10), R(5,-10)]].map(s => "PL~" + pts2s(s) + "~" + col + "~1~0~transparent~" + gge() + "~0");
      [tx, ty] = { 0: [x - w/2, y - 13], 90: [x - 11.3 - w, y + 4], 180: [x - w/2, y + 21.3], 270: [x + 10.5, y + 4] }[rot];
    } else {
      nm = "part_netLabel_gnD"; col = "#000000"; fs = "9pt";
      pls = [[R(0,0), R(0,10)], [R(-9,10), R(9,10)], [R(-6,12), R(6,12)], [R(-3,14), R(3,14)], [R(-1,16), R(1,16)]]
              .map(s => "PL~" + pts2s(s) + "~" + col + "~1~0~transparent~" + gge() + "~0");
      [tx, ty] = { 0: [x - w/2, y + 26], 90: [x + 17, y + 4], 180: [x - w/2, y - 19.4], 270: [x - 17 - w, y + 4] }[rot];
    }
    items.push("F~" + nm + "~" + r2(x) + "~" + r2(y) + "~" + rot + "~" + gge() + "~~0^^" + r2(x) + "~" + r2(y) + "^^" +
               net + "~" + col + "~" + r2(tx) + "~" + r2(ty) + "~" + trot + "~" + anch + "~1~Times New Roman~" + fs +
               "~flag_" + gge() + "^^" + pls.join("^^"));
    grow(x - 22, y - 22); grow(x + 22, y + 22);
  };

  for (const c of State.components){
    const g = geo.get(c.id);
    const p = pos.get(c.id) || { x: 30, y: 30 };
    let rot = schRotOf(c), fh = !!c.schFlipH, fv = !!c.schFlipV;
    if (fh && fv){ rot = (rot + 180) % 360; fh = fv = false; }
    const sx = fh ? -1 : 1, sy = fv ? -1 : 1;
    const ox = SN(p.x), oy = SN(p.y);
    const tf = (x, y) => { const r = schRot2d(x * sx, y * sy, rot); return [r2(ox + r.x / U), r2(oy - r.y / U)]; };
    const subs = [];
    const bb = [];                                   // body/pin points for the text anchor
    const bodyBB = [];                               // body outline only (no pin tips)
    const bpush = pt => { bb.push(pt); grow(pt[0], pt[1]); };
    const bpushB = pt => { bodyBB.push(pt); bpush(pt); };

    // ----- body -----
    for (const str of g.body){
      const b = schParseBody(str);
      if (!b) continue;
      if (b.kind === "rect"){
        const a = tf(b.x1, b.y1), d = tf(b.x2, b.y2);
        bpushB(a); bpushB(d);
        subs.push("R~" + Math.min(a[0], d[0]) + "~" + Math.min(a[1], d[1]) + "~~~" + r2(Math.abs(d[0] - a[0])) + "~" +
                  r2(Math.abs(d[1] - a[1])) + "~#880000~1~0~none~" + gge() + "~0~");
      } else if (b.kind === "poly"){
        const pts = b.pts.map(q => tf(q[0], q[1]));
        pts.forEach(bpushB);
        subs.push((b.fill === "outline" ? "PG~" : "PL~") + pts2s(pts) + "~#880000~1~0~" + (b.fill === "outline" ? "#880000" : "none") + "~" + gge() + "~0");
      } else if (b.kind === "arc"){
        // circle through start/mid/end → sampled polyline
        const ax = b.sx, ay = b.sy, bx = b.mx, by = b.my, cx = b.ex, cy = b.ey;
        const d = 2 * (ax*(by-cy) + bx*(cy-ay) + cx*(ay-by));
        let loc;
        if (Math.abs(d) < 1e-9) loc = [[ax, ay], [bx, by], [cx, cy]];
        else {
          const ux = ((ax*ax+ay*ay)*(by-cy) + (bx*bx+by*by)*(cy-ay) + (cx*cx+cy*cy)*(ay-by)) / d;
          const uy = ((ax*ax+ay*ay)*(cx-bx) + (bx*bx+by*by)*(ax-cx) + (cx*cx+cy*cy)*(bx-ax)) / d;
          const rr = Math.hypot(ax-ux, ay-uy);
          const a0 = Math.atan2(ay-uy, ax-ux), am = Math.atan2(by-uy, bx-ux), a1 = Math.atan2(cy-uy, cx-ux);
          const norm = a => (a - a0 + Math.PI*4) % (Math.PI*2);
          const sweep = norm(am) <= norm(a1) ? norm(a1) : norm(a1) - Math.PI*2;
          loc = [];
          for (let k = 0; k <= 16; k++){ const an = a0 + sweep * k / 16; loc.push([ux + rr*Math.cos(an), uy + rr*Math.sin(an)]); }
        }
        const pts = loc.map(q => tf(q[0], q[1]));
        pts.forEach(bpushB);
        subs.push("PL~" + pts2s(pts) + "~#880000~1~0~none~" + gge() + "~0");
      }
    }

    // ----- pins -----
    for (let i = 0; i < c.pins.length; i++){
      const pg = g.pins[i]; if (!pg) continue;
      const pin = c.pins[i];
      const [tx, ty] = tf(pg.x, pg.y);
      bpush([tx, ty]);
      const len = r2((pg.len || 2.54) / U);
      let effA = pg.angle || 0;                      // KiCad: direction from tip toward the body
      if (fh) effA = 180 - effA;
      if (fv) effA = -effA;
      const out = (((((effA + rot) % 360) + 360) % 360) + 180) % 360;   // outward = EasyEDA pin DIR
      const body = rotv(-len, 0, out);               // tip → body edge
      const path = (out === 0 || out === 180) ? "h " + r2(body[0]) : "v " + r2(body[1]);
      const tr = out === 90 || out === 270 ? 270 : 0;
      const nAnch = { 0: "end", 180: "start", 90: "end", 270: "start" }[out] || "start";
      const uAnch = { 0: "start", 180: "end", 90: "start", 270: "end" }[out] || "end";
      const at = (dx, dy) => { const r = rotv(dx, dy, out); return [r2(tx + r[0]), r2(ty + r[1])]; };
      const num = _eeSafe(pin.num || String(i + 1));
      const nm = _eeSafe(pin.name || pin.num || "");
      const pN = at(-len - 2, 3), pU = at(-0.75 * len, -1), pI = at(-len + 3, 0);
      const m1 = at(-len, -3), m2 = at(-len - 3, 0), m3 = at(-len, 3);
      subs.push("P~show~0~" + num + "~" + tx + "~" + ty + "~" + out + "~" + gge() + "~0^^" + tx + "~" + ty +
        "^^M " + tx + " " + ty + " " + path + "~#880000" +
        "^^" + (g.hideNames ? 0 : 1) + "~" + pN[0] + "~" + pN[1] + "~" + tr + "~" + nm + "~" + nAnch + "~~~#0000FF" +
        "^^" + (g.hideNums ? 0 : 1) + "~" + pU[0] + "~" + pU[1] + "~" + tr + "~" + num + "~" + uAnch + "~~~#0000FF" +
        "^^0~" + pI[0] + "~" + pI[1] +
        "^^0~M " + m1[0] + " " + m1[1] + " L " + m2[0] + " " + m2[1] + " L " + m3[0] + " " + m3[1]);

      // connection: no-connect X, or a net flag on the pin tip (unless drawn wires carry the net)
      if (pin.nc){
        items.push("O~" + tx + "~" + ty + "~" + gge() + "~M " + r2(tx-4) + " " + r2(ty-4) + " L " + r2(tx+4) + " " + r2(ty+4) +
                   " M " + r2(tx+4) + " " + r2(ty-4) + " L " + r2(tx-4) + " " + r2(ty+4) + "~#33cc33~0");
      } else if (pin.netId && !wiredNets.has(pin.netId)){
        const net = getNet(pin.netId);
        if (net){
          const kind = isPwr(net) ? (isGnd(net) ? "gnd" : "vcc") : "port";
          if (kind === "port" && singlePin.has(pin.netId)) continue;   // a label on a one-pin net names nothing
          const frot = kind === "port" ? (out + 180) % 360 : kind === "vcc" ? (out + 270) % 360 : (out + 90) % 360;
          flag(_eeSafe(net.name), tx, ty, frot, kind);
        }
      }
    }

    // ----- texts + LIB -----
    let x0 = Infinity, y0 = Infinity;
    for (const q of bb){ if (q[0] < x0) x0 = q[0]; if (q[1] < y0) y0 = q[1]; }
    if (!isFinite(x0)){ const o = tf(0, 0); x0 = o[0]; y0 = o[1]; }
    const origin = tf(0, 0);
    const fp = compFootprint(c);
    const pkg = _eeSafe(c.kicad || fp.label || ("PKG_" + (c.ref || ("U" + c.id))));
    const refPrefix = ((c.ref || "U").match(/^[A-Za-z]+/) || ["U"])[0];
    const head = "package`" + pkg + "`Manufacturer Part`" + _eeSafe(c.part || "") +
                 "`Value`" + _eeSafe(c.value || "") + "`spicePre`" + _eeSafe(refPrefix) + "`";
    // designator + value: above the part; beside a vertical 2-pin part so they clear the pin-tip flags
    let tx0 = x0, tyN = y0 - 5, tyP = y0 - 14;
    if (rot % 180 === 90 && !g.isBox && bodyBB.length){
      let xr = -Infinity, ya = Infinity, yb = -Infinity;
      for (const q of bodyBB){ xr = Math.max(xr, q[0]); ya = Math.min(ya, q[1]); yb = Math.max(yb, q[1]); }
      tx0 = xr + 6; tyP = (ya + yb) / 2 - 3; tyN = tyP + 10;
    }
    const texts = [
      "T~N~" + r2(tx0) + "~" + r2(tyN) + "~0~#000080~Arial~~~~~comment~" + _eeSafe(c.value || c.part || "") + "~1~start~" + gge() + "~0~pinpart",
      "T~P~" + r2(tx0) + "~" + r2(tyP) + "~0~#000080~Arial~~~~~comment~" + _eeSafe(c.ref || "") + "~1~start~" + gge() + "~0~pinpart",
    ];
    symbols.push("LIB~" + origin[0] + "~" + origin[1] + "~" + head + "~" + (rot ? rot : "") + "~0~ggec" + c.id.toString(16) +
                 "~~~0~~yes~yes~~" + ts + "~#@$" + texts.concat(subs).join("#@$"));
    grow(x0, y0 - 16);
  }

  // ----- hand-drawn wires (manual arrangement): both ends must be landed, as in the KiCad export -----
  const expWires = [];
  if (exportWires){
    for (const w of State.schWires){
      const pts = w.points;
      if (!pts || pts.length < 2) continue;
      const wn = wNet(w);
      const sameNet = State.schWires.filter(x => { if (x === w) return false; const xn = wNet(x); return !xn || !wn || xn === wn; });
      const aOn = !!w.a || (typeof schWireOnPoint === "function" && !!schWireOnPoint(pts[0], w, sameNet));
      const bOn = !!w.b || (typeof schWireOnPoint === "function" && !!schWireOnPoint(pts[pts.length-1], w, sameNet));
      if (!aOn || !bOn) continue;
      const pp = pts.map(q => [SN(q.x), SN(q.y)]).filter((q, i, a) => !i || q[0] !== a[i-1][0] || q[1] !== a[i-1][1]);
      if (pp.length < 2) continue;
      expWires.push(w);
      items.push("W~" + pts2s(pp) + "~#008800~1~0~none~" + gge() + "~0");
      pp.forEach(q => grow(q[0], q[1]));
    }
  }
  // junction dots — the editor's own rule (corners, a T onto a wire's interior, anchored ends), so
  // the file shows exactly the dots drawn on screen
  const jun = new Set();
  if (typeof schJunctionPoints === "function")
    for (const j of schJunctionPoints(expWires)) jun.add(r2(SN(j.x)) + "," + r2(SN(j.y)));
  for (const k of jun){ const p = k.split(","); items.push("J~" + p[0] + "~" + p[1] + "~2.5~#CC0000~" + gge() + "~0"); }

  if (!isFinite(minX)){ minX = 0; minY = 0; maxX = 1149; maxY = 800; }
  const sheet = {
    docType: "1", title: "Sheet1", description: "",
    dataStr: {
      head: { docType: "1", editorVersion: "6.5.61", newgId: true, c_para: { "Prefix Start": "1" }, c_spiceCmd: "null",
              hasIdFlag: true, uuid: hex32(), x: "0", y: "0", portOfADImportHack: "", importFlag: 0, transformList: "" },
      canvas: "CA~1000~1000~#FFFFFF~yes~#CCCCCC~5~1000~1000~line~5~pixel~5~0~0",
      shape: symbols.concat(items),
      BBox: { x: r2(minX), y: r2(minY), width: r2(maxX - minX), height: r2(maxY - minY) },
      colors: {}
    }
  };
  return JSON.stringify({ editorVersion: "6.5.61", docType: "5", title: "Schematic", description: "", colors: {},
                          schematics: [sheet] }, null, 2);
}

/* ===== EasyEDA PRO schematic project (.epro2) =====
   An .epro2 is a zip: project2.json + <name>.epru. The .epru is line-based
     {"type":T,"ticket":N,"id":ID}||{json body}|
   grouped in documents: SCH (the schematic) → SCH_PAGE (the sheet) → DEVICE / SYMBOL docs it
   uses (every part gets its own symbol + device, with its Schematic-tab rotation/flips baked in).
   Page content is COMPONENT + ATTR (designator, device, symbol…), WIRE + LINE (+ NET attr),
   net flags = components of three shared symbols (Ground / Power / Netport), no-connect = a
   NO_CONNECT attr on "<componentId>-<symbolPinId>". Pro draws junction dots by itself where
   three wire ends meet, so wires are split at every junction point the editor shows.
   Units match Standard: 1 px = 10 mil, y down, pin rotation points from the tip toward the body.
   Returns [{name,text}] for makeZipBlob. NOT yet confirmed by opening in EasyEDA Pro. */
function exportEasyEDAProFiles(mode){
  const U = 0.254, OFF = 100;
  const r2 = v => Math.round(v * 100) / 100;
  const SN = v => Math.round((v / U + OFF) / 5) * 5;
  const geo = schGeometry();
  const pos = schArrange(mode || "type", geo);
  if (typeof schHealAnchoredWires === "function") schHealAnchoredWires();
  const rnd = n => { let s = ""; for (let i = 0; i < n; i++) s += (Math.random() * 16 | 0).toString(16); return s; };
  const now = Date.now();
  const client = rnd(16);
  const rotv = (dx, dy, deg) => {
    const a = ((deg % 360) + 360) % 360;
    const c = a === 0 ? 1 : a === 180 ? -1 : a === 90 || a === 270 ? 0 : Math.cos(a * Math.PI / 180);
    const s = a === 90 ? 1 : a === 270 ? -1 : a === 0 || a === 180 ? 0 : Math.sin(a * Math.PI / 180);
    return [dx * c + dy * s, -dx * s + dy * c];
  };
  const isPwr = net => typeof schIsPowerNet === "function" && schIsPowerNet(net);
  const isGnd = net => typeof schIsGroundNet === "function" && schIsGroundNet(net);
  const safeName = s => String(s == null ? "" : s);

  /* one document: lines + running ticket; DOCHEAD gets its ticket when finished */
  const mkDoc = (docType, uuid) => {
    const d = { docType, uuid, lines: [], t: 0 };
    d.add = (type, id, body) => {
      d.lines.push(JSON.stringify(id == null ? { type, ticket: ++d.t } : { type, ticket: ++d.t, id }) + "||" + JSON.stringify(body) + "|");
    };
    d.text = () => {
      const head = JSON.stringify({ type: "DOCHEAD", ticket: d.t + 1 }) + "||" + JSON.stringify({
        docType, client, uuid, updateTime: now, version: String(now), editVersion: "3.2.209",
        user: { uuid: "", nickname: "", username: "" } }) + "|";
      return [head].concat(d.lines).join("\n");
    };
    return d;
  };
  const attrBody = (o) => Object.assign({}, o.partId != null ? { partId: o.partId } : {}, {
    groupId: "", locked: false, zIndex: o.z, parentId: o.parent, key: o.key, value: o.value,
    keyVisible: o.kv == null ? null : o.kv, valueVisible: o.vv == null ? null : o.vv,
    x: o.x == null ? null : o.x, y: o.y == null ? null : o.y, rotation: o.rot == null ? null : o.rot,
    color: null, fillColor: null, fontFamily: null, fontSize: o.fs == null ? null : o.fs, strikeout: null,
    underline: null, italic: null, fontWeight: null, align: o.align || null, version: "2.0" });

  const docs = [];                                   // DEVICE + SYMBOL docs
  const sheetUuid = rnd(32), schUuid = rnd(32);

  /* ---------- shared flag symbols (Ground / Power / Netport) ---------- */
  const flagSyms = {};
  const mkFlagSym = (kind) => {
    const title = { gnd: "Ground-GND", vcc: "Power-VCC", port: "Netport-BI" }[kind];
    const sUuid = rnd(32), dUuid = rnd(32), pid = "pid" + rnd(14);
    const d = mkDoc("SYMBOL", sUuid); let z = 0, e = 0;
    const meta = { title, description: "", tags: [], docType: kind === "port" ? 19 : 18 };
    const pt = (x, y) => ({ x, y });
    const poly = pts => d.add("POLY", "e" + (++e), { partId: pid, groupId: "", locked: false, zIndex: ++z, points: pts, closed: false,
      strokeColor: null, strokeStyle: null, fillColor: null, strokeWidth: null, fillStyle: null });
    d.add("CANVAS", "CANVAS", { originX: 0, originY: 0 });
    let bbox, pinRot, pinLen, pinPos = [0, 0];
    if (kind === "gnd"){ bbox = [-10, -10, 10, -19]; pinRot = 270; pinLen = 10; }
    else if (kind === "vcc"){ bbox = [-5, 10, 5, 5]; pinRot = 90; pinLen = 5; }
    else { bbox = [10, 5, 40, -5]; pinRot = 0; pinLen = 10; }
    d.add("PART", pid, { BBOX: bbox, title: "" });
    d.add("ATTR", "e" + (++e), attrBody({ partId: pid, z: ++z, parent: "", key: "Symbol", value: title, kv: false, vv: false, x: 0, y: 30, rot: 0, align: "LEFT_BOTTOM" }));
    if (kind === "port") d.add("ATTR", "e" + (++e), attrBody({ partId: pid, z: ++z, parent: "", key: "Name", value: "", kv: false, vv: true, x: 45, y: 0, rot: 0, fs: 10, align: "LEFT_MIDDLE" }));
    else d.add("ATTR", "e" + (++e), attrBody({ partId: pid, z: ++z, parent: "", key: "Global Net Name", value: kind === "gnd" ? "GND" : "", kv: false, vv: true,
      x: 0, y: kind === "gnd" ? 25 : -15, rot: 0, fs: 10, align: "CENTER_MIDDLE" }));
    const pe = "e" + (++e);
    d.add("PIN", pe, { partId: pid, groupId: "", locked: false, zIndex: ++z, display: true, x: 0, y: 0, length: pinLen, rotation: pinRot, color: null, pinShape: "NONE" });
    for (const [k, v] of [["Pin Name", kind === "port" ? "BI" : "Pin1"], ["Pin Number", "1"], ["Pin Type", kind === "port" ? "BI" : "IN"]])
      d.add("ATTR", "e" + (++e), attrBody({ partId: pid, z: ++z, parent: pe, key: k, value: v, kv: false, vv: false, x: 0, y: 0, rot: 0, align: "LEFT_BOTTOM" }));
    if (kind === "gnd"){ poly([pt(-10, 10), pt(10, 10)]); poly([pt(-1, 19), pt(1, 19)]); poly([pt(-4, 16), pt(4, 16)]); poly([pt(-7, 13), pt(7, 13)]); }
    else if (kind === "vcc"){ poly([pt(-5, -10), pt(5, -10)]); poly([pt(0, -10), pt(0, -5)]); }
    else d.add("POLY", "e" + (++e), { partId: pid, groupId: "", locked: false, zIndex: ++z,
      points: [pt(10, 0), pt(20, -5), pt(40, -5), pt(40, 5), pt(20, 5), pt(10, 0)], closed: true,
      strokeColor: null, strokeStyle: null, fillColor: null, strokeWidth: null, fillStyle: null });
    d.add("META", "META", meta);
    const dev = mkDoc("DEVICE", dUuid);
    dev.add("META", "META", { title, tags: [], images: [""], attributes: Object.assign({ Symbol: sUuid, Footprint: "", Description: "" }, kind === "vcc" ? { "Global Net Name": "VCC", Name: "" } : {}) });
    docs.push(dev, d);
    return { sUuid, dUuid, pid, pinRot };
  };

  /* ---------- page ---------- */
  const page = mkDoc("SCH_PAGE", sheetUuid);
  let pe = 0, pz = 0;
  const nid = () => "e" + (++pe);
  page.add("CANVAS", "CANVAS", { originX: 0, originY: 0 });
  const comp = (partId, x, y, rotation) => {
    const id = nid();
    page.add("COMPONENT", id, { locked: false, zIndex: ++pz, partId, groupId: "", x: r2(x), y: r2(y), rotation, isMirror: false, attrs: {} });
    return id;
  };
  const pattr = (parent, key, value, o) => page.add("ATTR", nid(), attrBody(Object.assign({ z: ++pz, parent, key, value }, o || {})));
  const hidden = { kv: false, vv: false, rot: 0 };

  /* net flag instance anchored on (x,y); `out` = direction pointing AWAY from the part */
  const flag = (name, x, y, out, kind) => {
    const fs = flagSyms[kind] || (flagSyms[kind] = mkFlagSym(kind));
    const R = ((out - fs.pinRot) % 360 + 360) % 360;             // symbol's pin must point toward the flag body
    const id = comp(fs.pid, x, y, R);
    pattr(id, "Symbol", fs.sUuid);
    if (kind === "port"){
      const t = rotv(45, 0, R);
      pattr(id, "Name", name, { vv: true, x: r2(x + t[0]), y: r2(y + t[1]), align: R === 0 ? "LEFT_MIDDLE" : R === 180 ? "RIGHT_MIDDLE" : "CENTER_MIDDLE" });
    } else {
      const t = rotv(0, kind === "gnd" ? 25 : -15, R);
      pattr(id, "Global Net Name", name, { vv: true, x: r2(x + t[0]), y: r2(y + t[1]), align: "CENTER_MIDDLE" });
      pattr(id, "Name", name, hidden);
    }
    pattr(id, "Device", fs.dUuid, hidden);
  };

  // nets that hand-drawn wires carry completely need no flags on their pins
  const exportWires = mode === "manual" && typeof schNetStatus === "function" && State.schWires && State.schWires.length;
  const wNet = w => (typeof schWireNet === "function") ? schWireNet(w) : (w.netId || null);
  const wiredNets = new Set();
  if (exportWires){
    const stat = schNetStatus();
    for (const w of State.schWires){
      const nid2 = wNet(w);
      if (nid2 && w.a && w.b && (stat.get(nid2) || {}).complete) wiredNets.add(nid2);
    }
  }

  /* ---------- parts ---------- */
  const noConnects = [];                              // deferred: need the page ids
  const singlePin = typeof schSinglePinNets === "function" ? schSinglePinNets() : new Set();
  for (const c of State.components){
    const g = geo.get(c.id);
    const p = pos.get(c.id) || { x: 30, y: 30 };
    let rot = schRotOf(c), fh = !!c.schFlipH, fv = !!c.schFlipV;
    if (fh && fv){ rot = (rot + 180) % 360; fh = fv = false; }
    const sx = fh ? -1 : 1, sy = fv ? -1 : 1;
    const ox = SN(p.x), oy = SN(p.y);
    const lt = (x, y) => { const r = schRot2d(x * sx, y * sy, rot); return [r2(r.x / U), r2(-r.y / U)]; };   // symbol-local px

    const prefix = ((c.ref || "U").match(/^[A-Za-z]+/) || ["U"])[0];
    const sUuid = rnd(32), dUuid = rnd(32), pid = "pid" + rnd(14);
    const sd = mkDoc("SYMBOL", sUuid); let sz = 0, se = 0;
    const title = safeName(c.value || c.part || c.ref || "part");
    const bb = [1e9, 1e9, -1e9, -1e9];
    const grow = (x, y) => { bb[0] = Math.min(bb[0], x); bb[1] = Math.min(bb[1], y); bb[2] = Math.max(bb[2], x); bb[3] = Math.max(bb[3], y); };
    const shapes = [], pinsOut = [];
    for (const str of g.body){
      const b = schParseBody(str); if (!b) continue;
      if (b.kind === "rect"){
        const a = lt(b.x1, b.y1), d2 = lt(b.x2, b.y2); grow(a[0], a[1]); grow(d2[0], d2[1]);
        shapes.push(["RECT", { dotX1: Math.min(a[0], d2[0]), dotY1: Math.min(a[1], d2[1]), dotX2: Math.max(a[0], d2[0]), dotY2: Math.max(a[1], d2[1]), radiusX: 0, radiusY: 0, rotation: 0 }]);
      } else {
        let loc;
        if (b.kind === "poly") loc = b.pts;
        else {
          const ax = b.sx, ay = b.sy, bx = b.mx, by = b.my, cx = b.ex, cy = b.ey;
          const d0 = 2 * (ax*(by-cy) + bx*(cy-ay) + cx*(ay-by));
          if (Math.abs(d0) < 1e-9) loc = [[ax, ay], [bx, by], [cx, cy]];
          else {
            const ux = ((ax*ax+ay*ay)*(by-cy) + (bx*bx+by*by)*(cy-ay) + (cx*cx+cy*cy)*(ay-by)) / d0;
            const uy = ((ax*ax+ay*ay)*(cx-bx) + (bx*bx+by*by)*(ax-cx) + (cx*cx+cy*cy)*(bx-ax)) / d0;
            const rr = Math.hypot(ax-ux, ay-uy);
            const a0 = Math.atan2(ay-uy, ax-ux), am = Math.atan2(by-uy, bx-ux), a1 = Math.atan2(cy-uy, cx-ux);
            const norm = a => (a - a0 + Math.PI*4) % (Math.PI*2);
            const sweep = norm(am) <= norm(a1) ? norm(a1) : norm(a1) - Math.PI*2;
            loc = [];
            for (let k = 0; k <= 16; k++){ const an = a0 + sweep * k / 16; loc.push([ux + rr*Math.cos(an), uy + rr*Math.sin(an)]); }
          }
        }
        const pts = loc.map(q => { const m = lt(q[0], q[1]); grow(m[0], m[1]); return { x: m[0], y: m[1] }; });
        shapes.push(["POLY", { points: pts, closed: b.kind === "poly" && b.fill === "outline" }]);
      }
    }
    sd.add("CANVAS", "CANVAS", { originX: 0, originY: 0 });
    const partIdx = sd.lines.length;                  // PART is inserted once the BBOX is known
    sd.add("ATTR", "e" + (++se), attrBody({ partId: pid, z: ++sz, parent: "", key: "Symbol", value: title, kv: false, vv: false, rot: 0, align: "LEFT_BOTTOM" }));
    sd.add("ATTR", "e" + (++se), attrBody({ partId: pid, z: ++sz, parent: "", key: "Designator", value: prefix + "?", kv: false, vv: false, rot: 0, align: "LEFT_BOTTOM" }));
    for (const [type, body] of shapes)
      sd.add(type, "e" + (++se), Object.assign({ partId: pid, groupId: "", locked: false, zIndex: ++sz }, body,
        { strokeColor: null, strokeStyle: null, fillColor: null, strokeWidth: null, fillStyle: null }));
    for (let i = 0; i < c.pins.length; i++){
      const pg = g.pins[i]; if (!pg) continue;
      const pin = c.pins[i];
      const [tx, ty] = lt(pg.x, pg.y); grow(tx, ty);
      const len = r2((pg.len || 2.54) / U);
      let effA = pg.angle || 0;
      if (fh) effA = 180 - effA;
      if (fv) effA = -effA;
      const toBody = ((((effA + rot) % 360) + 360) % 360);          // tip → body (Pro pin rotation)
      const pId = "e" + (++se);
      sd.add("PIN", pId, { partId: pid, groupId: "", locked: false, zIndex: ++sz, display: true, x: tx, y: ty, length: len, rotation: toBody, color: null, pinShape: "NONE" });
      const showN = !g.hideNames, showU = !g.hideNums;
      let nx, ny, nAl, ux, uy, uAl;
      if (toBody === 0){ nx = tx + len + 3.7; ny = ty + 5.9; nAl = "LEFT_BOTTOM"; ux = tx + len - 0.5; uy = ty + 0.9; uAl = "RIGHT_BOTTOM"; }
      else if (toBody === 180){ nx = tx - len - 3.7; ny = ty + 5.9; nAl = "RIGHT_BOTTOM"; ux = tx - len + 0.5; uy = ty + 0.9; uAl = "LEFT_BOTTOM"; }
      else { const s2 = toBody === 270 ? 1 : -1; nx = tx; ny = ty + s2 * (len + 6); nAl = "CENTER_MIDDLE"; ux = tx + 3; uy = ty + s2 * len / 2; uAl = "LEFT_MIDDLE"; }
      const nm = safeName(pin.name || pin.num || "");
      const num = safeName(pin.num || String(i + 1));
      sd.add("ATTR", "e" + (++se), attrBody({ partId: pid, z: ++sz, parent: pId, key: "Pin Name", value: nm, kv: false, vv: showN, x: showN ? r2(nx) : null, y: showN ? r2(ny) : null, rot: 0, align: showN ? nAl : "LEFT_BOTTOM" }));
      sd.add("ATTR", "e" + (++se), attrBody({ partId: pid, z: ++sz, parent: pId, key: "Pin Number", value: num, kv: false, vv: showU, x: showU ? r2(ux) : null, y: showU ? r2(uy) : null, rot: 0, align: showU ? uAl : "RIGHT_BOTTOM" }));
      sd.add("ATTR", "e" + (++se), attrBody({ partId: pid, z: ++sz, parent: pId, key: "Pin Type", value: "Undefined", kv: false, vv: false, x: tx, y: ty, rot: 0, align: "LEFT_BOTTOM" }));
      pinsOut.push({ i, pId, tx: ox + tx, ty: oy + ty, out: (toBody + 180) % 360 });
    }
    if (!isFinite(bb[0])){ bb[0] = bb[1] = -10; bb[2] = bb[3] = 10; }
    // PART record goes first (right after CANVAS) with the finished BBOX
    sd.lines.splice(partIdx, 0, JSON.stringify({ type: "PART", ticket: 0, id: pid }) + "||" + JSON.stringify({ BBOX: [bb[0], bb[1], bb[2], bb[3]], title: "" }) + "|");
    sd.add("META", "META", { title, description: "", tags: [], docType: 2 });
    // re-number tickets (PART was spliced in)
    sd.lines = sd.lines.map((l, k) => l.replace(/"ticket":\d+/, '"ticket":' + (k + 1))); sd.t = sd.lines.length;

    const dev = mkDoc("DEVICE", dUuid);
    dev.add("META", "META", { title, tags: [], images: [""], attributes: {
      "Convert to PCB": "yes", "Add into BOM": "yes", Designator: prefix + "?", Symbol: sUuid,
      "Manufacturer Part": safeName(c.part || ""), Value: safeName(c.value || ""), Name: "={Value}", Description: "" } });
    docs.push(dev, sd);

    // placed instance
    const id = comp(pid, ox, oy, 0);
    const top = ox + bb[0], topY = oy + bb[1];
    pattr(id, "Symbol", sUuid);
    pattr(id, "Designator", safeName(c.ref), { vv: true, x: r2(top), y: r2(topY - 14) });
    if (c.value) pattr(id, "Value", safeName(c.value));
    pattr(id, "Name", safeName(c.value || c.part || ""), { vv: true, x: r2(top), y: r2(topY - 5) });
    pattr(id, "Device", dUuid, hidden);
    pattr(id, "Reuse Block", "", hidden);
    pattr(id, "Group ID", "", hidden);
    pattr(id, "Channel ID", "", hidden);
    pattr(id, "Unique ID", "gge" + c.id.toString(16), hidden);
    for (const po of pinsOut){
      const pin = c.pins[po.i];
      if (pin.nc) noConnects.push({ parent: id + "-" + po.pId, x: po.tx, y: po.ty });
      else if (pin.netId && !wiredNets.has(pin.netId)){
        const net = getNet(pin.netId);
        if (net && !(singlePin.has(pin.netId) && !isPwr(net)))   // a label on a one-pin net names nothing
          flag(safeName(net.name), po.tx, po.ty, po.out, isPwr(net) ? (isGnd(net) ? "gnd" : "vcc") : "port");
      }
    }
  }

  /* ---------- hand-drawn wires (manual) + junction splits ---------- */
  if (exportWires){
    const expW = [];
    for (const w of State.schWires){
      const pts = w.points;
      if (!pts || pts.length < 2) continue;
      const wn = wNet(w);
      const sameNet = State.schWires.filter(x => { if (x === w) return false; const xn = wNet(x); return !xn || !wn || xn === wn; });
      const aOn = !!w.a || (typeof schWireOnPoint === "function" && !!schWireOnPoint(pts[0], w, sameNet));
      const bOn = !!w.b || (typeof schWireOnPoint === "function" && !!schWireOnPoint(pts[pts.length-1], w, sameNet));
      if (aOn && bOn) expW.push(w);
    }
    const J = (typeof schJunctionPoints === "function" ? schJunctionPoints(expW) : []).map(j => [SN(j.x), SN(j.y)]);
    for (const w of expW){
      let pp = w.points.map(q => [SN(q.x), SN(q.y)]).filter((q, i, a) => !i || q[0] !== a[i-1][0] || q[1] !== a[i-1][1]);
      if (pp.length < 2) continue;
      // split at junction points lying inside a segment, so three line ends meet there
      const sp = [pp[0]];
      for (let i = 0; i + 1 < pp.length; i++){
        const a = pp[i], b = pp[i+1];
        const on = J.filter(q => (q[0] !== a[0] || q[1] !== a[1]) && (q[0] !== b[0] || q[1] !== b[1]) &&
          Math.abs((b[0]-a[0])*(q[1]-a[1]) - (b[1]-a[1])*(q[0]-a[0])) < 1e-6 &&
          q[0] >= Math.min(a[0], b[0]) - 1e-6 && q[0] <= Math.max(a[0], b[0]) + 1e-6 &&
          q[1] >= Math.min(a[1], b[1]) - 1e-6 && q[1] <= Math.max(a[1], b[1]) + 1e-6)
          .sort((m, n) => Math.hypot(m[0]-a[0], m[1]-a[1]) - Math.hypot(n[0]-a[0], n[1]-a[1]));
        for (const q of on) sp.push(q);
        sp.push(b);
      }
      const wid = nid();
      page.add("WIRE", wid, { groupId: "", locked: false, zIndex: ++pz });
      for (let i = 0; i + 1 < sp.length; i++)
        page.add("LINE", rnd(16), { lineGroup: wid, startX: sp[i][0], startY: sp[i][1], endX: sp[i+1][0], endY: sp[i+1][1],
          strokeColor: null, strokeStyle: null, fillColor: null, strokeWidth: null, fillStyle: null });
      const wnId = wNet(w);
      const net = wnId ? getNet(wnId) : null;
      pattr(wid, "NET", net ? safeName(net.name) : "", { kv: false, vv: false, rot: 0 });
    }
  }
  for (const n of noConnects) pattr(n.parent, "NO_CONNECT", "yes", { kv: false, vv: false, x: r2(n.x), y: r2(n.y), rot: 0 });
  page.add("META", "META", { title: "P1", schematic: schUuid, zIndex: 1 });

  /* ---------- assemble ---------- */
  const title = "Schematic";
  const sch = mkDoc("SCH", schUuid);
  sch.add("META", "META", { title, board: "", zIndex: null });
  const epru = [sch.text(), page.text()].concat(docs.map(d => d.text())).join("\n") + "\n";
  const project = JSON.stringify({ title, cbb_project: false, editorVersion: "4.1.117", introduction: "", description: "", custom_tags: "" }, null, 2);
  return [{ name: "project2.json", text: project }, { name: title + ".epru", text: epru }];
}
