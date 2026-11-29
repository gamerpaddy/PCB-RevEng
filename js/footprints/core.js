/* ===== footprints/core.js — registry, generator, renderer (all dims in mm) =====
   A footprint definition:
     { id, name, prefix?, params:[{key,label,type:'int'|'select',def,min,max,step,options}], gen(params) }
   gen() returns:
     { pins:[{num,name,xmm,ymm,shape:'rect'|'circle',w,h}], body:{w,h,shape?}, kicad, label }
   Category files (passives.js, discrete.js, …) call Footprints.register(def) in load order.
*/
"use strict";

function _pin(num, x, y, opts){
  return Object.assign({ num:String(num), name:"", xmm:x, ymm:y, shape:"rect", w:1.0, h:0.6 }, opts);
}

const Footprints = {
  catalog: [],
  register(def){ this.catalog.push(def); return def; },
};

function getFootprintDef(id){ return Footprints.catalog.find(f => f.id === id) || null; }

/* an SMD footprint has no through-hole pads (a THT pad = a round pad that keeps its
   drill, i.e. shape "circle" and tht !== false). BGA balls (round, tht:false) still
   count as SMD. Used to gate the global pad-scale/length tuning. */
function isSmdFootprint(fp){
  return fp && fp.pins && fp.pins.length > 0 &&
         fp.pins.every(pin => !(pin.shape === "circle" && pin.tht !== false));
}

function _padMul(v, def){
  const n = parseFloat(v);
  if (!isFinite(n) || n <= 0) return def;
  return Math.max(0.1, Math.min(6, n));
}

/* Which axis a pad's LENGTH runs along ("x" | "y" | "none"). Generators that know declare it
   explicitly via pin.axis. Otherwise infer which body edge the pad sits on by comparing its
   position NORMALISED to the body half-size — raw |x| vs |y| is wrong for any wide package
   (e.g. a 16-pin SOIC has |x| up to 4.4 mm but its rows sit at only |y| = 3 mm). */
function _padAxis(pin, body){
  if (pin.axis === "x" || pin.axis === "y" || pin.axis === "none") return pin.axis;
  const hw = Math.max(0.01, (body && body.w || 0) / 2), hh = Math.max(0.01, (body && body.h || 0) / 2);
  if (!(body && body.w > 0 && body.h > 0)) return Math.abs(pin.xmm) >= Math.abs(pin.ymm) ? "x" : "y";
  return Math.abs(pin.xmm) / hw >= Math.abs(pin.ymm) / hh ? "x" : "y";
}

/* resize/reposition pads after gen():
   · padScale — scales every pad (SMD footprints only)
   · padLen   — scales each pad along its LENGTH axis, i.e. radially outward from the
                body centre (SMD only); round pads scale uniformly instead
   · padOv    — per-pin ABSOLUTE overrides { [pinNum]:{w,h,x,y} } from the visual pad
                editor (drag handles), for ANY generated footprint; whatever is set wins
                over the scaled base. (Free footprints carry their per-pad geometry in
                pinList instead, so they don't use padOv.) */
function applyPadAdjust(fp, p){
  const smd = isSmdFootprint(fp);
  const gScale = smd ? _padMul(p.padScale, 1) : 1;
  const gLen   = smd ? _padMul(p.padLen, 1) : 1;
  const ov = (p.padOv && typeof p.padOv === "object") ? p.padOv : null;
  if (gScale === 1 && gLen === 1 && !ov) return;
  for (const pin of fp.pins){
    let w = pin.w * gScale, h = pin.h * gScale;
    if (gLen !== 1){
      if (pin.shape === "circle"){ w *= gLen; h *= gLen; }            // round: no length axis
      else {
        const ax = _padAxis(pin, fp.body);
        if (ax === "x") w *= gLen;                                     // pad points along X
        else if (ax === "y") h *= gLen;                                // pad points along Y
        // "none" (e.g. an exposed centre pad): no outward direction → only padScale applies
      }
    }
    const o = ov && ov[pin.num];
    if (o){
      if (o.w != null) w = o.w;
      if (o.h != null) h = o.h;
      if (o.x != null) pin.xmm = o.x;
      if (o.y != null) pin.ymm = o.y;
    }
    pin.w = w; pin.h = h;
  }
}

function generateFootprint(fpId, params){
  const def = getFootprintDef(fpId);
  if (!def) return null;
  const p = Object.assign({}, params); // keep undeclared extras (e.g. freestyle pinList, pad tuning)
  for (const prm of def.params) p[prm.key] = params && params[prm.key] !== undefined ? params[prm.key] : prm.def;
  // sanitize ints
  for (const prm of def.params) if (prm.type === "int"){
    let v = parseInt(p[prm.key],10); if (isNaN(v)) v = prm.def;
    v = Math.max(prm.min, Math.min(prm.max, v));
    if (prm.step > 1) v = Math.round(v/prm.step)*prm.step;
    p[prm.key] = v;
  }
  const fp = def.gen(p);
  applyPadAdjust(fp, p);   // global pad scale/length + per-pin overrides
  fp.fpId = fpId; fp.params = p;
  return fp;
}

/* default refdes prefix per footprint family — each def may declare `prefix` */
function refPrefixFor(fpId, value){
  const v = (value||"").toLowerCase();
  if (fpId === "chip2" && /^\d|k$|m$|r/.test(v)) return "R";
  const def = getFootprintDef(fpId);
  return (def && def.prefix) || "U";
}

/* draw a generated footprint into a 2D ctx, centred at 0,0; scale = px per mm */
function drawFootprintShape(ctx, fp, pxPerMm, opts){
  opts = opts || {};
  const padFill   = opts.padFill   || "#d8b34a";
  const bodyLine  = opts.bodyLine  || "#cfd6df";
  const s = pxPerMm;
  ctx.lineWidth = Math.max(1/(opts.zoom||1), 1.2);
  // body
  ctx.strokeStyle = bodyLine;
  ctx.globalAlpha = (opts.alpha!==undefined?opts.alpha:1) * 0.9;
  if (fp.body.shape === "circle"){
    ctx.beginPath(); ctx.arc(0, 0, Math.max(fp.body.w, fp.body.h)*s/2, 0, Math.PI*2); ctx.stroke();
  } else {
    ctx.strokeRect(-fp.body.w*s/2, -fp.body.h*s/2, fp.body.w*s, fp.body.h*s);
  }
  // pads
  for (const pin of fp.pins){
    const x=pin.xmm*s, y=pin.ymm*s, w=pin.w*s, h=pin.h*s;
    ctx.fillStyle = padFill;
    ctx.globalAlpha = (opts.alpha!==undefined?opts.alpha:1) * 0.85;
    if (pin.shape==="circle"){
      ctx.beginPath(); ctx.arc(x,y,w/2,0,Math.PI*2); ctx.fill();
      if (pin.tht !== false){                          // through-hole drill; SMD round pads have none
        ctx.globalAlpha = (opts.alpha!==undefined?opts.alpha:1);
        ctx.fillStyle="#0d0f12";
        const hr = pin.hole ? Math.min(pin.hole, pin.w)*s/2 : w/5;   // explicit hole Ø, else default
        ctx.beginPath(); ctx.arc(x,y,hr,0,Math.PI*2); ctx.fill();
      }
    } else {
      ctx.fillRect(x-w/2,y-h/2,w,h);
    }
  }
  // overlay symbols (diode bar/triangle, polarity +) drawn on the body
  ctx.globalAlpha = (opts.alpha!==undefined?opts.alpha:1);
  if (fp.symbol === "diode") drawDiodeSymbol(ctx, fp, s, opts);
  if (fp.polar) drawPolaritySymbol(ctx, fp, s, opts);

  // pin-1 marker
  const p1 = fp.pins[0];
  if (p1){
    ctx.globalAlpha = (opts.alpha!==undefined?opts.alpha:1);
    ctx.fillStyle = "#ff5d5d";
    ctx.beginPath();
    ctx.arc(p1.xmm*s, p1.ymm*s, Math.max(p1.w,0.5)*s*0.22+2/(opts.zoom||1), 0, Math.PI*2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

/* diode schematic glyph (triangle → cathode bar) drawn between anode & cathode pads.
   Cathode = pin named "K" (else pin 1); anode = pin named "A" (else pin 2). */
function drawDiodeSymbol(ctx, fp, s, opts){
  const pins = fp.pins; if (pins.length < 2) return;
  const k = pins.find(p => p.name === "K") || pins[0];
  const a = pins.find(p => p.name === "A") || pins[1];
  const cx = (k.xmm + a.xmm)/2, cy = (k.ymm + a.ymm)/2;
  let dx = k.xmm - a.xmm, dy = k.ymm - a.ymm;          // toward cathode
  const len = Math.hypot(dx, dy) || 1; dx/=len; dy/=len;
  const px = -dy, py = dx;                              // perpendicular
  const r = Math.min(fp.body.w, fp.body.h) * 0.34;     // glyph half-size (mm)
  const baseX = cx - dx*r, baseY = cy - dy*r;          // triangle base (anode side)
  const apX = cx + dx*r,  apY = cy + dy*r;             // triangle apex (cathode side)
  ctx.strokeStyle = ctx.fillStyle = (opts.symbol || "#5ec8ff");
  ctx.lineWidth = Math.max(1.3/(opts.zoom||1), 1);
  ctx.beginPath();                                     // filled triangle
  ctx.moveTo((baseX + px*r)*s, (baseY + py*r)*s);
  ctx.lineTo((baseX - px*r)*s, (baseY - py*r)*s);
  ctx.lineTo(apX*s, apY*s);
  ctx.closePath(); ctx.fill();
  ctx.beginPath();                                     // cathode bar at apex
  ctx.moveTo((apX + px*r)*s, (apY + py*r)*s);
  ctx.lineTo((apX - px*r)*s, (apY - py*r)*s);
  ctx.stroke();
}

/* polarity "+" mark placed by the pin-1 (red marker) pad, nudged toward the body centre */
function drawPolaritySymbol(ctx, fp, s, opts){
  const p1 = fp.pins[0]; if (!p1) return;
  const r = Math.min(fp.body.w, fp.body.h) * 0.09 + 0.18;
  // sit just CLEAR of the pad (it used to land on small radial-cap pads, colliding with the
  // pin number): toward the body centre when there is room before the centre, else out the
  // far side of the pad
  let dx = -p1.xmm, dy = -p1.ymm;
  const dl = Math.hypot(dx, dy);
  if (dl < 1e-6){ dx = 1; dy = 0; } else { dx /= dl; dy /= dl; }
  const hw = (p1.w || 0) / 2, hh = (p1.shape === "circle" ? p1.w : p1.h) / 2 || 0;
  const padHalf = Math.abs(dx) * hw + Math.abs(dy) * hh;  // pad extent along that direction
  const clear = padHalf + 0.1 + r;
  const inside = dl - padHalf >= 2 * r + 0.3;
  const k = inside ? clear : -clear;
  const cx = p1.xmm + dx * k, cy = p1.ymm + dy * k;
  ctx.strokeStyle = (opts.symbol || "#ff8a4d");
  ctx.lineWidth = Math.max(1.4/(opts.zoom||1), 1.1);
  ctx.beginPath();
  ctx.moveTo((cx - r)*s, cy*s); ctx.lineTo((cx + r)*s, cy*s);
  ctx.moveTo(cx*s, (cy - r)*s); ctx.lineTo(cx*s, (cy + r)*s);
  ctx.stroke();
}
