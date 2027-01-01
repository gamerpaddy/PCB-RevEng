/* ===== main.js — bootstrap, events, hotkeys, file I/O ===== */
"use strict";

const Keys = { space:false, c:false };

/* autosave (IndexedDB) lives in autosave.js — autosaveInit, markDirty,
   markImagesDirty, loadDefaultProject, updateSaveStatus, etc. are defined there */

window.addEventListener("DOMContentLoaded", () => {
  restorePanelWidths();                 // apply the saved panel widths BEFORE the canvas is sized
  viewInit(document.getElementById("canvas"));
  Keymap.load();
  UI.updateHotkeyHints();
  UI.buildHelp();
  UI.refreshLayerList();
  UI.refreshNets();
  UI.refreshInspector();
  setTool("select");
  View.panX = View.width/2; View.panY = View.height/2;

  UI.rebuildSideSelect();
  wireToolbar();
  wireButtonHotkeys();
  wireCanvas();
  wireDialogs();
  wireKeyboard();
  wireFiles();
  wireSettings();
  UI.applyDefaultSizes();               // empty startup board uses the Options default via/trace sizes (if enabled)
  restoreHideFlags();                  // re-apply persisted Hide toggles (View flag + checkbox)
  wirePanelResizer("#right-resizer", "#right-panel", "pcbreveng.inspW", "right");
  wirePanelResizer("#left-resizer",  "#left-panel",  "pcbreveng.leftW",  "left");
  Resolver.wire();
  QuickAdd.wire();
  UI.wireFpSearch();
  UI.wireNetSearch();
  UI.wireNetAutocomplete();
  UI.wirePartSearch();
  autosaveInit();
  // Backstop for an accidental tab/window close (Ctrl+W, the × button, a reload): the
  // browser shows its native "leave site?" prompt whenever the board has any content.
  window.addEventListener("beforeunload", e => {
    if (boardHasContent()){ e.preventDefault(); e.returnValue = ""; }
  });
  window.addEventListener("resize", viewResize);
  requestRender();
});

/* ---------------- toolbar ---------------- */
function wireToolbar(){
  document.querySelectorAll("#toolbar .tool").forEach(b =>
    b.addEventListener("click", () => setTool(b.dataset.tool)));

  $("#btn-flip").addEventListener("click", toggleFlip);
  $("#btn-options").addEventListener("click", ()=>{ syncSettings(); $("#options-dialog").showModal(); });
  $("#btn-undo").addEventListener("click", ()=>{ if (undo()) afterHistory(); });
  $("#btn-redo").addEventListener("click", ()=>{ if (redo()) afterHistory(); });
  $("#btn-help").addEventListener("click", ()=> $("#help-dialog").showModal());
  wireLab();

  $("#btn-new").addEventListener("click", ()=>{
    if (!confirm("Start a new project? Unsaved work will be lost.")) return;
    resetProject(); UI.select(null); UI.activeLayerId = null;   // (belongs to no project: autosaves to the Autosave slot)
    if (Autosave.ready){ storeDel("autosave"); storeDel("autosave_imgs"); storeDel("autosave_undo"); storeDel("autosave_meta"); }
    Autosave.dirty = false; Autosave.lastSaved = null; updateSaveStatus();
    UI.rebuildSideSelect(); syncSettings();
    UI.refreshLayerList(); UI.refreshNets(); requestRender();
  });
  $("#btn-save").addEventListener("click", saveProject);
  $("#btn-open").addEventListener("click", ()=> $("#file-project").click());
  $("#btn-export").addEventListener("click", ()=> UI.openExport());
  $("#btn-add-layer").addEventListener("click", ()=> $("#file-images").click());
  $("#btn-add-url").addEventListener("click", ()=> UI.openUrlDialog(null));
  $("#draw-side").addEventListener("change", e => {
    // in split view, the draw side controls the focused pane's trace/copper side
    if (View.split){
      const which = View.cursorPane || "left";
      View.paneSide[which] = e.target.value;
      UI.toast((which==="right"?"Right":"Left") + " view showing " + (SIDE_LABELS[e.target.value]||e.target.value) + " copper");
      UI.refreshSplitControls();
    }
    requestRender(); // visibility follows active side
  });
  $("#btn-xray").addEventListener("click", toggleXray);
  $("#btn-split").addEventListener("click", toggleSplit);
  $("#btn-ratsnest").addEventListener("click", toggleRatsnest);
  $("#chk-hidetraces").addEventListener("change", toggleHideTraces);
  $("#chk-hidevias").addEventListener("change", toggleHideVias);
  $("#chk-hidelabels").addEventListener("change", toggleHideLabels);
  $("#btn-stack3d").addEventListener("click", ()=> Stack3D.open());
  $("#btn-measure").addEventListener("click", ()=> setTool("measure"));
  $("#btn-calibrate").addEventListener("click", ()=> setTool("calibrate"));
  $("#btn-rotate").addEventListener("click", ()=> startRotate());
  $("#btn-align").addEventListener("click", ()=> startPointAlign());
  $("#btn-crop").addEventListener("click", ()=> startCrop());
  $("#btn-deskew").addEventListener("click", ()=> startQuadDeskew());
  $("#btn-resizexy").addEventListener("click", ()=> startResizeXY());
  $("#btn-history").addEventListener("click", ()=> UI.openHistory());
  $("#btn-check").addEventListener("click", ()=> UI.openChecker());
}

/* right-click any bindable toolbar button to set / change / clear its hotkey.
   Every button with a `btn` selector in KeyActions is covered; unbound ones just
   have no key until you assign one here. */
function wireButtonHotkeys(){
  for (const a of KeyActions){
    if (!a.btn) continue;
    document.querySelectorAll(a.btn).forEach(el => {
      el.addEventListener("contextmenu", e => {
        e.preventDefault(); e.stopPropagation();
        UI.openButtonHotkeyMenu(a.id, e.clientX, e.clientY);
      });
    });
  }
}

function toggleFlip(){
  // keep the world point at screen centre fixed. Clear any stale pane offset first —
  // in split mode _paneDX still holds the last-drawn pane's shift, which would otherwise
  // leak into the screen<->world round-trip and drift the view sideways on every flip.
  View._paneDX = 0;
  // reference point held fixed across the flip. In split view the whole-view centre
  // (width/2) sits on the pane boundary, so flipping around it slides the board out of
  // the pane — use the FOCUSED pane's own centre (and its pane offset) instead.
  let refX = View.width / 2;
  if (View.split){
    const which = View.cursorPane || "left";
    View._paneDX = which === "right" ? View.width / 2 : 0;
    refX = which === "right" ? View.width * 0.75 : View.width * 0.25;
  }
  const c = screenToWorld(refX, View.height/2);
  View.flip = !View.flip;
  const s = worldToScreen(c.x, c.y);
  View.panX += refX - s.x;
  View._paneDX = 0;
  $("#btn-flip").classList.toggle("active", View.flip);
  UI.setStatusPos(c);
  UI.toast(View.flip ? "Viewing board from the BACK" : "Viewing board from the FRONT");
  requestRender();
}

/* the three "Hide" status-bar checkboxes flip a View flag, keep the box in sync (so a
   hotkey and a click stay consistent), toast, and redraw. The flags are view preferences
   (not project data) so they live in localStorage and are restored on load — see
   restoreHideFlags(): otherwise the browser restores the *checkbox* state on reload but the
   View flag stays false, so the box looks ticked yet nothing is hidden. */
const HIDE_KEY = "pcbreveng.hide";
function saveHideFlags(){
  try { localStorage.setItem(HIDE_KEY, JSON.stringify({
    traces: View.hideTraces, vias: View.hideVias, labels: View.hideLabels })); } catch(e){}
}
function restoreHideFlags(){
  let s = {};
  try { s = JSON.parse(localStorage.getItem(HIDE_KEY) || "{}") || {}; } catch(e){}
  View.hideTraces = !!s.traces;
  View.hideVias   = !!s.vias;
  View.hideLabels = !!s.labels;
  $("#chk-hidetraces").checked = View.hideTraces;
  $("#chk-hidevias").checked   = View.hideVias;
  $("#chk-hidelabels").checked = View.hideLabels;
}

function toggleHideTraces(){
  View.hideTraces = !View.hideTraces;
  $("#chk-hidetraces").checked = View.hideTraces;
  saveHideFlags();
  UI.toast(View.hideTraces ? "Traces hidden — pads, vias & photo only (traces are non-selectable while hidden)" : "Traces shown");
  requestRender();
}

function toggleHideVias(){
  View.hideVias = !View.hideVias;
  $("#chk-hidevias").checked = View.hideVias;
  saveHideFlags();
  UI.toast(View.hideVias ? "Vias hidden (non-selectable while hidden)" : "Vias shown");
  requestRender();
}

function toggleHideLabels(){
  View.hideLabels = !View.hideLabels;
  $("#chk-hidelabels").checked = View.hideLabels;
  saveHideFlags();
  UI.toast(View.hideLabels ? "Component labels hidden (designators & values)" : "Component labels shown");
  requestRender();
}

/* the Ratsnest button cycles Off → Net (MST over the whole net) → Star (spokes from the
   selected pad to every connected pad) → Off */
function toggleRatsnest(){
  const btn = $("#btn-ratsnest");
  if (!View.ratsnest){                    // off → net (MST)
    View.ratsnest = true; View.ratsnestMode = "mst";
    UI.toast("Ratsnest: Net — airwires link every same-net pad/via (tree); hover or select a net to isolate it");
  } else if (View.ratsnestMode === "mst"){ // net → star
    View.ratsnestMode = "star";
    UI.toast("Ratsnest: Star — hover or select a pad to see spokes to every pad it connects to");
  } else {                                 // star → off
    View.ratsnest = false; View.ratsnestMode = "mst";
    UI.toast("Ratsnest off");
  }
  btn.classList.toggle("active", View.ratsnest);
  btn.textContent = View.ratsnest ? (View.ratsnestMode === "star" ? "Ratsnest: Star" : "Ratsnest: Net") : "Ratsnest";
  requestRender();
}

function toggleXray(){
  View.xray = !View.xray;
  View.xrayAuto = false;   // a manual toggle takes over — don't auto-disable later
  $("#btn-xray").classList.toggle("active", View.xray);
  const hasXrayImg = State.layers.some(l => l.side === "xray");
  UI.toast(View.xray
    ? "X-ray ON — both sides shown" + (hasXrayImg ? " (with X-ray image)" : "; other-side traces are dimmed")
    : "X-ray off");
  requestRender();
}

/* synced split view: front on the left half, back on the right, one shared camera.
   Recenter the pan so the current view slides into the left pane when turning it on. */
function toggleSplit(){
  View.split = !View.split;
  View.panX += View.split ? -View.width/4 : View.width/4;
  if (View.split){
    // seed each pane's image layer: left = active/front, right = a back-side layer
    const frontL = State.layers.find(l => l.side === "front");
    const backL  = State.layers.find(l => l.side === "back");
    if (View.paneLayer.left == null)
      View.paneLayer.left = UI.activeLayer()?.id ?? frontL?.id ?? State.layers[0]?.id ?? null;
    if (View.paneLayer.right == null)
      View.paneLayer.right = backL?.id ?? State.layers.find(l => l.id !== View.paneLayer.left)?.id ?? State.layers[0]?.id ?? null;
    // pane side defaults to the seeded layer's side
    View.paneSide.left  = getLayer(View.paneLayer.left)?.side  || "front";
    View.paneSide.right = getLayer(View.paneLayer.right)?.side || "back";
  }
  UI.refreshSplitControls();
  $("#btn-split").classList.toggle("active", View.split);
  UI.toast(View.split
    ? "Split view ON — one camera, two panes. Keys 1-9 set the LEFT view's layer, Shift+1-9 the RIGHT. The mirror crosshair shows your cursor in the other pane."
    : "Split view off");
  requestRender();
}

function afterHistory(){
  State.components.forEach(c => c._fp = null);
  // undo/redo swaps in freshly-deserialized objects, so any schematic-local selection
  // still points at wires/labels that no longer exist — clear them (a stale selSeg could
  // otherwise resurrect a deleted wire on the next Delete).
  if (typeof Sch !== "undefined" && Sch.clearSelection) Sch.clearSelection();
  markDirty();
  UI.select(null);
  UI.rebuildSideSelect(); syncSettings();
  UI.refreshLayerList(); UI.refreshNets(); UI.refreshInspector();
  requestRender();
}

/* ---------------- board / display settings ---------------- */
function wireSettings(){
  // tab strip: Board / Display / Input & snap / General
  document.querySelectorAll("#settings-tabs .dlg-tab").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#settings-tabs .dlg-tab").forEach(b => b.classList.toggle("active", b === btn));
      document.querySelectorAll("#settings-panel .set-tab").forEach(p => p.classList.toggle("active", p.dataset.tab === btn.dataset.tab));
    });
  });

  const lsel = $("#set-layers");
  lsel.innerHTML = LAYER_COUNTS.map(n => `<option value="${n}">${n} layer${n>1?"s":""}</option>`).join("");
  lsel.addEventListener("change", ()=> setLayerCount(parseInt(lsel.value,10)));

  // Snapshot once per slider drag so one undo restores the original value: arm on the
  // first `input` of a drag, disarm on `change` (pointer release).
  const armSliderUndo = (el, label) => { if (!el._sliderArmed){ pushUndo(label); el._sliderArmed = true; } };
  // these settings are persisted project state (diffSnapshots reports them), so they
  // get an undo entry too — otherwise their change is misattributed to the NEXT
  // action's history diff (pushUndo also marks the project dirty via autosave)
  $("#set-compview").addEventListener("change", e => {
    pushUndo("component view");
    State.compView = e.target.value;
    requestRender();
  });
  $("#set-traceview").addEventListener("change", e => {
    pushUndo("trace view");
    State.traceView = e.target.value;
    requestRender();
  });
  $("#set-reftext").addEventListener("change", e => { e.target._sliderArmed = false; });
  $("#set-reftext").addEventListener("input", e => {
    armSliderUndo(e.target, "label size");
    State.refTextSize = +e.target.value;
    $("#set-reftext-val").textContent = State.refTextSize + " px";
    requestRender();
  });
  $("#set-copper").addEventListener("change", e => {
    pushUndo("copper weight");
    State.copperOz = parseFloat(e.target.value) || 1;
    UI.refreshInspector();
  });
  $("#set-copper-inner").addEventListener("change", e => {
    pushUndo("inner copper weight");
    State.copperOzInner = parseFloat(e.target.value) || 0.5;
    UI.refreshInspector();
  });
  $("#set-focusdim").addEventListener("change", e => { e.target._sliderArmed = false; });
  $("#set-focusdim").addEventListener("input", e => {
    armSliderUndo(e.target, "focus dim");
    State.focusDim = (+e.target.value) / 100;
    $("#set-focusdim-val").textContent = Math.round(State.focusDim*100) + "%";
    requestRender();
  });
  $("#set-overlap").addEventListener("change", e => {
    State.overlapCheck = e.target.value === "on";
    markDirty();
  });
  $("#set-histlen").addEventListener("input", e => {
    Undo.max = +e.target.value;
    $("#set-histlen-val").textContent = Undo.max;
    while (Undo.stack.length > Undo.max) Undo.stack.shift();
    try { localStorage.setItem("pcbreveng.histLen", String(Undo.max)); } catch(ex){}
  });
  const autos = $("#set-autosave");
  if (autos){
    autos.value = String(readAutosaveInterval());  // autosaveInit runs later; read the stored value directly
    autos.addEventListener("change", e => {
      setAutosaveInterval(parseInt(e.target.value, 10) || 0);
      UI.toast(Autosave.interval === 0 ? "Autosave off — use Ctrl+S / Save to keep your work"
        : "Autosave " + (Autosave.interval/1000) + "s after a change");
    });
  }
  const units = document.getElementById("set-units");
  units.value = UI.unit();
  units.addEventListener("change", ()=>{
    try { localStorage.setItem("pcbreveng.unit", units.value); } catch(e){}
    UI.setStatusPos(Tools.cursor || {x:0,y:0});
    UI.toast("Units: " + (units.value === "mil" ? "mils (thou)" : "millimetres"));
    requestRender();
  });
  const zsens = $("#set-zoomsens");
  zsens.addEventListener("input", e => {
    const v = Math.max(5, Math.min(200, parseInt(e.target.value, 10) || 100));
    try { localStorage.setItem("pcbreveng.zoomSens", String(v)); } catch(ex){}
    $("#set-zoomsens-val").textContent = v + "%";
  });
  $("#set-snapfactor").addEventListener("input", e => {
    const v = Math.max(25, Math.min(400, parseInt(e.target.value, 10) || 100));
    try { localStorage.setItem("pcbreveng.snapFactor", String(v)); } catch(ex){}
    $("#set-snapfactor-val").textContent = v + "%";
  });
  $("#set-edgescroll").addEventListener("change", e => {
    try { localStorage.setItem("pcbreveng.edgeScroll", e.target.value === "off" ? "off" : "on"); } catch(ex){}
    syncEdgeScrollRows();
    UI.toast(UI.edgeScrollOn() ? "Edge auto-scroll on" : "Edge auto-scroll off");
  });
  $("#set-edge-margin").addEventListener("input", e => {
    const v = Math.max(20, Math.min(400, parseInt(e.target.value, 10) || 120));
    try { localStorage.setItem("pcbreveng.edgeMargin", String(v)); } catch(ex){}
    $("#set-edge-margin-val").textContent = v + " px";
  });
  $("#set-edge-speed").addEventListener("input", e => {
    const v = Math.max(2, Math.min(40, parseInt(e.target.value, 10) || 12));
    try { localStorage.setItem("pcbreveng.edgeSpeed", String(v)); } catch(ex){}
    $("#set-edge-speed-val").textContent = v + " px";
  });
  View.pinLabels = localStorage.getItem("pcbreveng.pinLabels") !== "off";   // default ON
  View.pinLabelMinZoom = (() => { const v = parseInt(localStorage.getItem("pcbreveng.pinLabelZoom"), 10); return (v >= 100 && v <= 500) ? v : 300; })();
  $("#set-pinlabels").addEventListener("change", e => {
    View.pinLabels = e.target.value === "on";
    try { localStorage.setItem("pcbreveng.pinLabels", View.pinLabels ? "on" : "off"); } catch(ex){}
    syncPinLabelRows();
    requestRender();
  });
  $("#set-pinlabels-zoom").addEventListener("input", e => {
    const v = Math.max(100, Math.min(500, parseInt(e.target.value, 10) || 300));
    View.pinLabelMinZoom = v;
    $("#set-pinlabels-zoom-val").textContent = v + "%";
    try { localStorage.setItem("pcbreveng.pinLabelZoom", String(v)); } catch(ex){}
    requestRender();
  });
  $("#set-defsizes").addEventListener("change", e => {
    try { localStorage.setItem("pcbreveng.defSizes", e.target.value === "on" ? "on" : "off"); } catch(ex){}
    syncDefSizeRows();
    UI.toast(UI.defSizesOn() ? "New projects start with your default via / trace sizes" : "New projects use the built-in via / trace sizes");
  });
  for (const [id, key] of [["#set-defvia", "via"], ["#set-defhole", "hole"], ["#set-deftrace", "trace"]]){
    $(id).addEventListener("change", e => {
      const v = parseFloat(e.target.value);
      if (v > 0 && v < 50) { try { localStorage.setItem("pcbreveng.defSize." + key, String(v)); } catch(ex){} }
      e.target.value = UI.defSizeMm(key);   // snap back to the stored value if the entry was invalid
    });
  }
  $("#set-inspdef").addEventListener("change", e => {
    try { localStorage.setItem("pcbreveng.inspSetsDef", e.target.value === "on" ? "on" : "off"); } catch(ex){}
    UI.toast(UI.inspSetsDefault() ? "Inspector size edits now also set the default for new vias / traces" : "Inspector size edits only change the selected object");
  });
  $("#set-qaswap").addEventListener("change", e => {
    try { localStorage.setItem("pcbreveng.qaSwap", e.target.value === "selector" ? "on" : "off"); } catch(ex){}
    UI.toast(UI.qaSwapped() ? "Component click → footprint selector (Shift = quick add)" : "Component click → quick add (Shift = footprint selector)");
  });
  $("#set-fpsearchfocus").addEventListener("change", e => {
    try { localStorage.setItem("pcbreveng.fpSearchFocus", e.target.value === "on" ? "on" : "off"); } catch(ex){}
    UI.toast(UI.fpSearchAutoFocus() ? "Footprint selector opens with the search box focused" : "Footprint selector opens with hotkeys 1–9 active");
  });
  const kmode = $("#set-keymode");
  kmode.value = UI.layerKeyMode();
  kmode.addEventListener("change", ()=>{
    try { localStorage.setItem("pcbreveng.layerKeyMode", kmode.value); } catch(e){}
    UI.toast(kmode.value === "switch"
      ? "Keys 1…0 now switch the view to that layer"
      : "Keys 1…0 now toggle layer visibility");
  });
  syncSettings();
}

function syncSettings(){
  $("#set-layers").value = String(State.layerCount);
  $("#set-compview").value = State.compView;
  $("#set-traceview").value = State.traceView;
  $("#set-reftext").value = State.refTextSize;
  $("#set-reftext-val").textContent = State.refTextSize + " px";
  { const cs = $("#set-copper"); if (cs) cs.value = String(State.copperOz || 1); }
  { const ci = $("#set-copper-inner"); if (ci) ci.value = String(State.copperOzInner || 0.5); }
  { const fd = $("#set-focusdim"), fdv = $("#set-focusdim-val");
    if (fd){ fd.value = Math.round((State.focusDim!=null?State.focusDim:0.16)*100); }
    if (fdv){ fdv.textContent = Math.round((State.focusDim!=null?State.focusDim:0.16)*100) + "%"; } }
  $("#set-overlap").value = State.overlapCheck ? "on" : "off";
  $("#set-histlen").value = Undo.max;
  $("#set-histlen-val").textContent = Undo.max;
  { const zs = UI.zoomSens(); $("#set-zoomsens").value = zs; $("#set-zoomsens-val").textContent = zs + "%"; }
  { const sf = Math.round(UI.snapFactor()*100); $("#set-snapfactor").value = sf; $("#set-snapfactor-val").textContent = sf + "%"; }
  $("#set-edgescroll").value = UI.edgeScrollOn() ? "on" : "off";
  { const em = UI.edgeMargin(); $("#set-edge-margin").value = em; $("#set-edge-margin-val").textContent = em + " px"; }
  { const es = UI.edgeSpeed();  $("#set-edge-speed").value  = es; $("#set-edge-speed-val").textContent  = es + " px"; }
  syncEdgeScrollRows();
  $("#set-fpsearchfocus").value = UI.fpSearchAutoFocus() ? "on" : "off";
  $("#set-qaswap").value = UI.qaSwapped() ? "selector" : "quick";
  $("#set-pinlabels").value = View.pinLabels ? "on" : "off";
  $("#set-pinlabels-zoom").value = View.pinLabelMinZoom;
  $("#set-pinlabels-zoom-val").textContent = View.pinLabelMinZoom + "%";
  syncPinLabelRows();
  $("#set-defsizes").value = UI.defSizesOn() ? "on" : "off";
  $("#set-defvia").value = UI.defSizeMm("via");
  $("#set-defhole").value = UI.defSizeMm("hole");
  $("#set-deftrace").value = UI.defSizeMm("trace");
  $("#set-inspdef").value = UI.inspSetsDefault() ? "on" : "off";
  syncDefSizeRows();
}

/* grey out the min-zoom slider while pin labels are off */
function syncPinLabelRows(){
  const on = !!View.pinLabels;
  const row = $("#set-pinlabels-zoom-row"); if (row) row.style.opacity = on ? "" : "0.4";
  const sl = $("#set-pinlabels-zoom"); if (sl) sl.disabled = !on;
}

/* grey out the default-size inputs while that option is off */
function syncDefSizeRows(){
  const on = UI.defSizesOn();
  const row = $("#set-defsizes-row"); if (row) row.style.opacity = on ? "" : "0.4";
  for (const id of ["#set-defvia", "#set-defhole", "#set-deftrace"]){ const el = $(id); if (el) el.disabled = !on; }
}

/* grey out the margin/speed rows when edge auto-scroll is switched off */
function syncEdgeScrollRows(){
  const on = UI.edgeScrollOn();
  for (const id of ["#set-edge-margin-row", "#set-edge-speed-row"]){
    const el = $(id); if (el) el.style.opacity = on ? "" : "0.4";
  }
  const m = $("#set-edge-margin"), s = $("#set-edge-speed");
  if (m) m.disabled = !on;
  if (s) s.disabled = !on;
}

function setLayerCount(n){
  const innerMax = n - 2;
  const isRemoved = (side) => side.startsWith("inner") && parseInt(side.slice(5),10) > innerMax;
  const lostTraces = State.traces.filter(t => isRemoved(t.side));
  const lostLayers = State.layers.filter(l => isRemoved(l.side));
  if (lostTraces.length || lostLayers.length){
    const parts = [];
    if (lostTraces.length) parts.push(lostTraces.length + " trace(s) will be DELETED");
    if (lostLayers.length) parts.push(lostLayers.length + " image layer(s) will be reassigned to Front");
    if (!confirm("Reducing to " + n + " copper layers removes inner layers that are in use:\n\n· " +
                 parts.join("\n· ") + "\n\nContinue?")){
      $("#set-layers").value = String(State.layerCount);
      return;
    }
    pushUndo();
    State.traces = State.traces.filter(t => !isRemoved(t.side));
    for (const l of lostLayers) l.side = "front";
    pruneNets();
  } else {
    pushUndo();
  }
  State.layerCount = n;
  UI.rebuildSideSelect(); syncSettings();
  UI.refreshLayerList(); UI.refreshNets(); UI.refreshInspector();
  UI.toast("Board set to " + n + " copper layer" + (n>1?"s":""));
  requestRender();
}

/* ---------------- resizable side panels ---------------- */
const panelClampW = (w) => Math.max(200, Math.min(window.innerWidth - 360, w));

/* apply the saved panel widths up front, before viewInit sizes the canvas, so the
   canvas is never left squished on reload (only a viewResize fixes the backing store,
   and zoom/pan don't trigger one) */
function restorePanelWidths(){
  const apply = (sel, key) => {
    const panel = $(sel);
    if (!panel) return;
    try { const wv = parseInt(localStorage.getItem(key),10); if (wv) panel.style.width = panelClampW(wv) + "px"; } catch(e){}
  };
  apply("#right-panel", "pcbreveng.inspW");
  apply("#left-panel",  "pcbreveng.leftW");
}

/* side "right": handle sits on the panel's LEFT edge → drag left = wider.
   side "left":  handle sits on the panel's RIGHT edge → drag right = wider. */
function wirePanelResizer(rzSel, panelSel, key, side){
  const rz = $(rzSel), panel = $(panelSel);
  if (!rz || !panel) return;
  let drag = null;
  rz.addEventListener("pointerdown", e => {
    rz.setPointerCapture(e.pointerId);
    drag = { x:e.clientX, w:panel.getBoundingClientRect().width };
    rz.classList.add("dragging");
    e.preventDefault();
  });
  rz.addEventListener("pointermove", e => {
    if (!drag) return;
    const dx = side === "left" ? (e.clientX - drag.x) : (drag.x - e.clientX);
    panel.style.width = panelClampW(drag.w + dx) + "px";
    viewResize(); // canvas fills the remaining space
  });
  const end = () => {
    if (!drag) return;
    drag = null; rz.classList.remove("dragging"); viewResize();
    try { localStorage.setItem(key, String(parseInt(panel.style.width,10) || Math.round(panel.getBoundingClientRect().width))); } catch(ex){}
  };
  rz.addEventListener("pointerup", end);
  rz.addEventListener("pointercancel", end);
}

/* The "Drop … photos here" hint (shown while there are no image layers) recedes once
   the user starts working on the canvas without adding photos, and eases back in after
   a spell of inactivity so it stays discoverable. No-op once a layer exists. */
let _dropHintIdle = null;
function nudgeDropHint(){
  const el = document.getElementById("drop-hint");
  if (!el || State.layers.length) return;   // hidden entirely once photos are loaded
  el.classList.add("faded");
  clearTimeout(_dropHintIdle);
  _dropHintIdle = setTimeout(() => el.classList.remove("faded"), 12000);
}

/* ---------------- canvas events ---------------- */
function wireCanvas(){
  const cv = View.canvas;
  ["pointerdown","wheel"].forEach(ev => cv.addEventListener(ev, nudgeDropHint, { passive:true }));
  cv.addEventListener("pointerdown", e => { cv.setPointerCapture(e.pointerId); onPointerDown(e); });
  cv.addEventListener("pointermove", onPointerMove);
  cv.addEventListener("pointerup", onPointerUp);
  // ghost tools (via/component/trace) hold no pointer capture, so no move events fire once
  // the cursor leaves the canvas — the auto-pan RAF would otherwise keep scrolling from the
  // last in-canvas point. Stop it on leave. (A real drag captures the pointer, so leave
  // doesn't fire and dragging an object off-screen still auto-pans.)
  cv.addEventListener("pointerleave", () => { if (!Tools.drag) stopEdgeScroll(); UI.setStatusPad(""); Tools._readout = ""; if (View.cursorLabel){ View.cursorLabel = null; requestRender(); } });
  cv.addEventListener("dblclick", onDoubleClick);
  cv.addEventListener("contextmenu", e => {
    e.preventDefault();
    if (Tools.name === "trace" && Tools.tracePts){ finishTrace(); return; }
    // while a component is armed for placement, a right-click resets the tool exactly like
    // pressing Esc and then C: the armed part is dropped and the component tool is re-armed
    // fresh (footprint selector / quick add again), instead of opening the context menu
    if (Tools.name === "component" && Tools.pending){
      UI.hideContextMenu();
      setTool("select");      // = Esc
      setTool("component");   // = C
      return;
    }
    const pt = canvasPoint(e);
    updatePane(pt);
    const w = screenToWorld(pt.x, pt.y);
    showCanvasContextMenu(e.clientX, e.clientY, w);
  });
  cv.addEventListener("wheel", e => {
    e.preventDefault();
    const pt = canvasPoint(e);
    updatePane(pt);
    if (e.altKey && Tools.name === "align"){
      const l = UI.activeLayer();
      if (l && !l.locked){
        const k = e.deltaY < 0 ? 1.02 : 1/1.02;
        if (l.warp){ l.warp.a*=k; l.warp.b*=k; l.warp.c*=k; l.warp.d*=k; }
        else l.scale *= k;
        markDirty();
        UI.refreshLayerList(); requestRender();
      }
      return;
    }
    const zf = 1 + 0.15 * (UI.zoomSens()/100);   // 100% == original 1.15 factor (Options)
    zoomAt(pt.x, pt.y, e.deltaY < 0 ? zf : 1/zf);
    UI.setStatusPos(screenToWorld(pt.x, pt.y));
  }, { passive:false });

  // drag & drop images / projects
  const wrap = document.getElementById("canvas-wrap");
  ["dragenter","dragover"].forEach(ev => wrap.addEventListener(ev, e => {
    e.preventDefault(); wrap.classList.add("dragover");
  }));
  ["dragleave","drop"].forEach(ev => wrap.addEventListener(ev, e => {
    e.preventDefault(); wrap.classList.remove("dragover");
  }));
  wrap.addEventListener("drop", e => {
    const files = [...(e.dataTransfer?.files || [])];
    for (const f of files){
      if (f.type.startsWith("image/")) addImageLayer(f);
      else if (/\.(brd|cad)$/i.test(f.name)) importBoardFile(f);
      else if (/\.kicad_mod$/i.test(f.name)) importCustomFpFile(f);
      else if (/\.json$/i.test(f.name)) openProjectFile(f);
    }
  });
}

/* build the right-click menu from whatever is under the cursor (pad-aware) */
function showCanvasContextMenu(cx, cy, w){
  const h = hitTest(w.x, w.y);
  const items = [];
  // multi-selection (marquee) → alignment tools. Right-clicking one of the boxed objects keeps
  // the box (instead of collapsing the selection onto that single object).
  const alignItems = (typeof AlignObj !== "undefined") ? AlignObj.visMenuItems() : [];
  if (alignItems.length){
    const hObj = h ? (h.type === "pin" ? h.comp : h[h.type]) : null, hType = h ? (h.type === "pin" ? "comp" : h.type) : null;
    const inBox = !!h && UI.boxSel.some(s => s.type === hType && s[hType] === hObj);
    if (inBox || !h){
      items.push(...alignItems, { sep:true },
        { label:"Delete selection (" + UI.boxSelCount() + ")", danger:true, action:()=>deleteSelection() });
      if (!h) items.push({ sep:true }, { label:"Add note here…", action:()=>{ noteDown(w, {}); } });
      UI.showContextMenu(cx, cy, items);
      return;
    }
  }
  if (h && h.type === "pin"){
    const c = h.comp, p = c.pins[h.pinIdx];
    UI.select(h);
    items.push({ label:"Set net…", action:()=>promptNetName(h) });
    if (p.netId){
      const nn = getNet(p.netId)?.name || "?";
      items.push({ label:"Clear net at selected", action:()=>clearNetScope(h, "one") });
      items.push({ label:"Clear whole net “"+nn+"”", action:()=>clearNetScope(h, "all") });
    }
    items.push({ label: p.nc ? "Unset no-connect" : "Mark no-connect (NC)", action:()=>{ pushUndo("pin NC"); p.nc=!p.nc; if(p.nc) setPinNets([h], null); pruneNets(); UI.refreshNets(); UI.refreshInspector(); requestRender(); } });
    // visual pad editor — drag handles to resize / move this pad (free & generated alike)
    items.push({ sep:true });
    items.push({ label:"Edit pad size / position (drag)", action:()=>enterPadEdit(c, h.pinIdx) });
    if (c.fpId !== "free" && c.fpParams && c.fpParams.padOv && c.fpParams.padOv[p.num])
      items.push({ label:"Reset pad to default", action:()=>padResetOverride(c, h.pinIdx) });
    if (c.fpId === "free"){
      const pl = ensureFreePin(c, h.pinIdx);
      items.push({ label: pl.shape==="rect" ? "Pad → THT (round)" : "Pad → SMD (rect)", action:()=>{ pushUndo("pad type"); pl.shape = pl.shape==="rect"?"circle":"rect"; pl.tht = pl.shape==="circle"; delete pl.w; delete pl.h; c._fp=null; UI.refreshInspector(); requestRender(); } });
      items.push({ label:"Remove this pad", danger:true, action:()=>{ pushUndo("remove pad"); removeFreePin(c, h.pinIdx); UI.select({type:"comp",comp:c}); UI.refreshInspector(); UI.refreshNets(); requestRender(); } });
    }
    items.push({ sep:true });
    items.push({ label:"Select component "+c.ref, action:()=>{ UI.select({type:"comp",comp:c}); requestRender(); } });
  } else if (h && h.type === "comp"){
    const c = h.comp; UI.select(h);
    items.push({ label:"Edit ref / value…", action:()=>UI.openQuickEdit(c) });
    items.push({ label:"Duplicate", action:()=>duplicateSelection() });
    items.push({ label:"Rotate 90°", action:()=>rotateSelection(90) });
    items.push({ label:"Flip to other side", action:()=>flipSelectionSide() });
    items.push({ label: compMoveLocked(c) ? "Unlock" : "Lock (move)", action:()=>toggleLockSelection() });
    if (compPolarParam(c)) items.push({ label: compIsPolarized(c) ? "Make non-polarized" : "Make polarized (+)", action:()=>setCompPolarized(c, !compIsPolarized(c)) });
    if (typeof Boards !== "undefined" && Boards.canLink(c))
      items.push({ label:"Page Linker…", action:()=>Boards.openLinkDialog(c) });
    items.push({ sep:true });
    items.push({ label:"Delete component "+c.ref, danger:true, action:()=>deleteSelection() });
  } else if (h && h.type === "via"){
    UI.select(h);
    items.push({ label:"Set net…", action:()=>promptNetName(h) });
    if (h.via.netId){
      const nn = getNet(h.via.netId)?.name || "?";
      items.push({ label:"Clear net at selected", action:()=>clearNetScope(h, "one") });
      items.push({ label:"Clear whole net “"+nn+"”", action:()=>clearNetScope(h, "all") });
    }
    items.push({ label:"Set blind/buried span…", action:()=>UI.openViaSpanEditor(h.via) });
    items.push({ label: h.via.kind==="pth" ? "Change to via" : "Change to PTH", action:()=>{ pushUndo("via type"); h.via.kind = h.via.kind==="pth"?"via":"pth"; UI.refreshInspector(); requestRender(); } });
    items.push({ sep:true });
    items.push({ label: h.via.kind==="pth"?"Delete PTH":"Delete via", danger:true, action:()=>deleteSelection() });
  } else if (h && h.type === "trace"){
    UI.select(h);
    items.push({ label:"Set net…", action:()=>promptNetName(h) });
    items.push({ label:"Cut here", action:()=>{ setTool("cut"); cutDown(w,{}); } });
    items.push({ label:"Disconnect this trace", action:()=>disconnectTrace(h.trace, "one") });
    items.push({ label:"Disconnect all traces", action:()=>disconnectTrace(h.trace) });
    items.push({ sep:true });
    items.push({ label:"Delete trace", danger:true, action:()=>deleteSelection() });
  } else if (h && h.type === "note"){
    UI.select(h);
    items.push({ label:"Edit note text", action:()=>{ UI.select(h); UI.focusNoteText(); } });
    items.push({ sep:true });
    items.push({ label:"Delete note", danger:true, action:()=>deleteSelection() });
  } else {
    items.push({ label:"Add note here…", action:()=>{ noteDown(w, {}); } });
    items.push({ label:"Place component here…", action:()=>{ Tools.pending=null; setTool("component"); } });
  }
  if (items.length) UI.showContextMenu(cx, cy, items);
}

/* ---------------- keyboard ---------------- */
function wireKeyboard(){
  // Ctrl held = free-angle trace placement; refresh the rubber-band without needing a mouse move
  const syncFreeAngle = e => {
    if (e.key !== "Control" && e.key !== "Meta") return;
    const f = e.type === "keydown";
    if (Tools.freeAngle !== f){ Tools.freeAngle = f; if (Tools.name === "trace" && Tools.tracePts) requestRender(); }
  };
  window.addEventListener("keydown", syncFreeAngle);
  window.addEventListener("keyup", syncFreeAngle);
  window.addEventListener("keydown", e => {
    if (e.target.matches("input,select,textarea")) return;
    if (document.querySelector("dialog[open]")) return; // dialogs own the keyboard (Esc closes natively)

    if (e.code === "Space"){ Keys.space = true; if (!Tools.drag) View.canvas.style.cursor="grab"; e.preventDefault(); return; }
    if (e.code === "KeyC" && !e.ctrlKey && !e.metaKey && !e.altKey) Keys.c = true;   // hold C + click (component tool) → Custom part

    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl){
      switch (e.key.toLowerCase()){
        case "s": e.preventDefault(); saveProject(); return;
        case "o": e.preventDefault(); $("#file-project").click(); return;
        case "e": e.preventDefault(); UI.openExport(); return;
        case "z": e.preventDefault(); if (e.shiftKey ? redo() : undo()) afterHistory(); return;
        case "y": e.preventDefault(); if (redo()) afterHistory(); return;
        case "d": e.preventDefault(); duplicateSelection(); return;
        // copy/paste is a visual-editor feature only (paste places on the board)
        case "c": if (EditorTabs.current === "visual"){ e.preventDefault(); copySelection(); } return;
        case "v": if (EditorTabs.current === "visual"){ e.preventDefault(); pasteClipboard(); } return;
        case "f": e.preventDefault(); UI.openPartsDialog(); return;
        // Guard the browser's Ctrl+W (close tab) / Ctrl+T (new tab) so a mis-hit while
        // routing doesn't nuke the tab. preventDefault is best-effort (most browsers reserve
        // these), so a beforeunload prompt (see below) is the real backstop for Ctrl+W.
        case "w": e.preventDefault(); return;
        case "t": e.preventDefault(); return;
      }
      return;
    }

    // number keys: layer view (use e.code so Shift+digit works)
    if (/^Digit\d$/.test(e.code)){
      const base = e.code === "Digit0" ? 9 : parseInt(e.code.slice(5),10) - 1; // 0..9
      // split view: 1-9/0 pick the LEFT pane's layer, Shift+1-9/0 pick the RIGHT pane's
      if (View.split){
        const l = State.layers[base];
        if (l){
          const which = e.shiftKey ? "right" : "left";
          View.paneLayer[which] = l.id;
          View.paneSide[which] = l.side;   // pane's copper/trace side follows the chosen image
          if (which === "left") UI.activeLayerId = l.id;
          UI.toast((which==="right"?"Right":"Left") + " view → “" + l.name + "” (" + (SIDE_LABELS[l.side]||l.side) + ")");
          UI.refreshSplitControls(); UI.refreshLayerList(); requestRender();
        }
        return;
      }
      const idx = base;   // Shift no longer adds +10 (kept simple — no 10+ layer boards)
      const l = State.layers[idx];
      if (l){
        if (UI.layerKeyMode() === "toggle"){
          l.visible = !l.visible;
        } else {
          for (const x of State.layers) x.visible = (x === l);
          l.opacity = Math.max(l.opacity, 0.9);
          UI.activeLayerId = l.id;
          UI.setDrawSide(l.side);
          UI.autoXrayForLayer(l);   // viewing the X-ray image turns on X-ray view
          UI.toast("Viewing layer “" + l.name + "” (" + (SIDE_LABELS[l.side]||l.side) + ")");
        }
        markDirty();   // which layers show is part of the saved project
        UI.refreshLayerList(); requestRender();
      }
      return;
    }

    // "^" (German-layout dedicated key = Backquote code, or a literal caret) →
    // switch this view to NO image (black). Shift = the right split pane.
    if (e.code === "Backquote" || e.key === "^"){
      e.preventDefault();
      blankView(e.shiftKey);
      return;
    }

    // Shift+W — quick trace-width picker (only with the trace tool). Must run BEFORE the
    // rebindable actions: "W" is the trace-tool hotkey and Shift doesn't change normKey.
    if (e.shiftKey && e.code === "KeyW" && Tools.name === "trace"){
      e.preventDefault();
      const evt = Tools._lastEvt;
      const x = evt ? evt.clientX : window.innerWidth/2, y = evt ? evt.clientY : window.innerHeight/2;
      UI.openTraceWidthMenu(x, y);
      return;
    }

    // rebindable actions first. Prefer an exact modifier combo (e.g. "Shift+K"); fall back
    // to the base key so shift-reading actions (R = rotate, Shift+R = 15°) still work.
    if (["Shift","Control","Alt","Meta"].includes(e.key)){ /* lone modifier: never a global action */ }
    else {
      // exact modifier combo first (e.g. "Shift+K"), else the base key; skip `local` actions
      // (context-only bindings like quick-add's, handled inside their own dialog)
      const pick = (k) => { const a = Keymap.actionForKey(k); return (a && !a.local) ? a : null; };
      const act = pick(comboKey(e)) || pick(normKey(e));
      // preventDefault so a hotkey that focuses an input (e.g. N → net-name prompt) doesn't
      // also leak its character into that field
      if (act){ e.preventDefault(); act.run(e); return; }
    }

    // arrow keys pan the view (Shift = half a screen per press). Handled AFTER the
    // rebindable actions so a user-assigned arrow binding wins over panning.
    if (e.key.startsWith("Arrow")){
      e.preventDefault();
      const stepX = e.shiftKey ? View.width/2  : 60;   // Shift = half a screen on that axis
      const stepY = e.shiftKey ? View.height/2 : 60;
      if (e.key === "ArrowLeft")  View.panX += stepX;   // look left → content shifts right
      else if (e.key === "ArrowRight") View.panX -= stepX;
      else if (e.key === "ArrowUp")    View.panY += stepY;
      else if (e.key === "ArrowDown")  View.panY -= stepY;
      requestRender();
      return;
    }

    // fixed keys (Backspace intentionally does NOT delete — it's the page-back key in
    // some browsers; deletion is the rebindable edit.delete action, default Delete)
    switch (e.key){
      case "Enter":
        if (Tools.name==="trace") finishTrace();
        else if (Tools.deskewPts){
          e.preventDefault();   // a focused toolbar button (e.g. Deskew itself) must not ALSO fire a click on Enter
          applyQuadDeskew(Tools.deskewLayer);
        }
        break;
      case "Escape":
        if (Tools.padEdit){ Tools.padEdit=null; UI.toast("Pad editing finished"); requestRender(); }
        else if (Tools.name==="crop"){ Tools.cropLayer=null; Tools.cropA=Tools.cropB=null; setTool("select"); UI.toast("Crop cancelled"); requestRender(); }
        else if (Tools.addPinFor){ Tools.addPinFor=null; UI.setHint(TOOL_HINTS[Tools.name]||""); UI.refreshInspector(); }
        else if (Tools.tracePts) cancelTrace();
        else if (Tools.name==="align"){ setTool("select"); UI.toast("Align mode off"); }   // setTool clears align/deskew markers
        else if (Tools.name==="rotate"){ setTool("select"); UI.toast("Rotate mode off"); }   // setTool clears the gizmo
        else if (Tools.name==="resizexy"){ setTool("select"); UI.toast("Resize cancelled"); }   // setTool clears the resize state
        else if (Tools.name==="component"){ setTool("select"); }
        else { UI.select(null); View.hoverNetId=null; requestRender(); }
        break;
      case "Home": zoomToFit(); break;
      case "?": $("#help-dialog").showModal(); break;
      case "+": case "=": zoomAt(View.width/2, View.height/2, 1.25); break;
      case "-": zoomAt(View.width/2, View.height/2, 1/1.25); break;
    }
  });
  window.addEventListener("blur", () => { Keys.c = false; Keys.space = false; });
  window.addEventListener("keyup", e => {
    if (e.code === "KeyC") Keys.c = false;
    if (e.code === "Space"){
      Keys.space = false;
      if (!Tools.drag) View.canvas.style.cursor = toolCursor(Tools.name);
    }
  });
}

/* Cycle the active draw side. withImage (Shift+D) also switches the shown image to
   that side's layer — or to a black backdrop when that side has no photo. */
function cycleDrawSide(withImage){
  const order = availableSides();
  // in split view, cycle the focused pane's copper/trace side instead of the global one
  if (View.split){
    const which = View.cursorPane || "left";
    const cur = View.paneSide[which] || (which==="left"?"front":"back");
    const next = order[(order.indexOf(cur)+1) % order.length];
    View.paneSide[which] = next;
    if (withImage){
      const layerForSide = State.layers.find(l => l.side === next);
      View.paneLayer[which] = layerForSide ? layerForSide.id : null;
    }
    UI.toast((which==="right"?"Right":"Left") + " view showing " + (SIDE_LABELS[next]||next) + " copper" +
             (withImage ? (State.layers.some(l=>l.side===next) ? "" : " (no image — black)") : ""));
    UI.refreshSplitControls(); requestRender();
    return;
  }
  const sel = $("#draw-side");
  sel.value = order[(order.indexOf(sel.value)+1) % order.length];
  if (withImage) viewSideImage(sel.value);   // Shift+D: also swap the displayed image
  UI.toast("Drawing on " + SIDE_LABELS[sel.value] +
           (withImage && !State.layers.some(l=>l.side===sel.value) ? " (no image — black)" : ""));
  requestRender(); // trace/component visibility follows the active side
}

/* show only the image layer(s) of `side` (others hidden); no matching image → black */
function viewSideImage(side){
  let found = null;
  for (const l of State.layers){
    const match = l.side === side;
    l.visible = match;
    if (match && !found) found = l;
  }
  if (found){ UI.activeLayerId = found.id; found.opacity = Math.max(found.opacity, 0.9); }
  markDirty();
  UI.refreshLayerList();
}

/* "no image" view (black). Split: left pane (or right with Shift); single: hide all. */
function blankView(rightPane){
  if (View.split){
    const which = rightPane ? "right" : (View.cursorPane || "left");
    View.paneLayer[which] = null;
    UI.refreshSplitControls();
    UI.toast((which==="right"?"Right":"Left") + " view → no image (black)");
  } else {
    for (const l of State.layers) l.visible = false;
    markDirty();
    UI.refreshLayerList();
    UI.toast("View → no image (black)");
  }
  requestRender();
}

/* ---------------- dialogs ---------------- */
function wireDialogs(){
  $("#fp-ok").addEventListener("click", ()=> UI.confirmFootprint());
  $("#fp-dialog").addEventListener("keydown", fpDialogKey);
  $("#fp-resolve").addEventListener("click", ()=>{
    const inp = $("#fp-value");
    const dec = decodeSMD(inp.value);
    if (dec){ inp.value = dec.text; UI.toast("Decoded: " + dec.text + "Ω (" + dec.how + ")"); return; }
    Resolver.open(val => { inp.value = val; });
  });
  $("#fp-cancel").addEventListener("click", ()=>{
    $("#fp-dialog").close();
    if (Tools.name === "component" && !Tools.pending) setTool("select");
  });
  // clicking the backdrop (outside the dialog box) closes the footprint selector
  $("#fp-dialog").addEventListener("click", e => {
    if (e.target === $("#fp-dialog")){
      $("#fp-dialog").close();
      if (Tools.name === "component" && !Tools.pending) setTool("select");
    }
  });
  $("#options-close").addEventListener("click", ()=> $("#options-dialog").close());
  $("#history-close").addEventListener("click", ()=> $("#history-dialog").close());
  $("#checker-close").addEventListener("click", ()=>{ $("#checker-dialog").close(); stopCheckMarks(); });
  // also clear the rings when the dialog is dismissed with Esc (native cancel → close event)
  $("#checker-dialog").addEventListener("close", ()=> stopCheckMarks());
  $("#export-close").addEventListener("click", ()=> $("#export-dialog").close());
  $("#export-copy").addEventListener("click", ()=>{
    UI.rememberExport();
    navigator.clipboard?.writeText($("#export-preview").value);
    UI.toast("Copied to clipboard");
  });
  $("#export-download").addEventListener("click", ()=>{
    UI.rememberExport();
    const fmt = $("#export-format").value;
    if (fmt === "gerber"){ downloadGerbers(); return; }   // multi-file → zip
    if (fmt === "easyepro"){                               // .epro2 = a zip (project2.json + .epru)
      const blob = makeZipBlob(exportEasyEDAProFiles($("#export-arrange").value));
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "Schematic.epro2";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
      UI.toast("Exported Schematic.epro2");
      return;
    }
    const f = netlistFor(fmt, $("#export-arrange").value);
    downloadFile((f.base || "netlist") + "." + f.ext, f.text, f.mime);
  });
  // KiCad has no multi-page schematic file — one .kicad_sch per PCB page, zipped
  $("#export-allpages").addEventListener("click", ()=>{
    UI.rememberExport();
    const orig = State.boardIdx;
    const arrange = $("#export-arrange").value;
    const safe = (s) => (s || "page").replace(/[^\w.-]+/g, "_");
    const files = [], used = new Set(), clash = [];
    try {
      State.boards.forEach((b, i) => {
        setActiveBoard(i);
        let name = "schematic-" + safe(b.name), n = 2;
        while (used.has(name)) name = "schematic-" + safe(b.name) + "_" + n++;
        used.add(name);
        files.push({ name: name + ".kicad_sch", text: netlistFor("sch", arrange).text });
        if (arrange === "manual" && schClashNotes().length) clash.push(b.name);
      });
    } finally {
      setActiveBoard(orig);   // the export walk must never leave us on another page
      Sch.invalidate();       // …nor the editor with another page's symbols
      requestRender();
    }
    const blob = makeZipBlob(files);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "schematics.zip";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
    UI.toast("Exported " + files.length + " schematic pages");
    if (clash.length) UI.warn("Different nets touch in the schematic of " + clash.join(", ") + " — open the Export dialog on that page for details");
  });
  $("#bom-addcol").addEventListener("click", ()=> UI.addBomColumn());
  $("#bom-export").addEventListener("click", ()=>{
    const f = netlistFor("bom");
    downloadFile("bom.csv", f.text, f.mime);
  });
  $("#help-close").addEventListener("click", ()=> $("#help-dialog").close());
  $("#help-sample").addEventListener("click", ()=>{
    if (!confirm("Load the sample project? This replaces the current board. Unsaved work will be lost.")) return;
    $("#help-dialog").close();
    loadDefaultProject();
  });

  $("#btn-keys").addEventListener("click", ()=> UI.openKeysDialog());
  $("#keys-close").addEventListener("click", ()=> $("#keys-dialog").close());
  $("#keys-reset").addEventListener("click", ()=>{
    Keymap.reset();
    UI.buildKeysList();
    UI.updateHotkeyHints();
    UI.buildHelp();
    UI.toast("Hotkeys reset to defaults");
  });
}

/* Experimental features dialog. Every option here is off by default and only mutates its own
   View flags, so leaving it untouched changes nothing. */
/* every experimental setting is remembered across sessions in localStorage under a
   pcbreveng.lab.* key — add future toggles to this same retained scheme. */
const LAB_LS = { viaHi:"pcbreveng.lab.viaHi", viaMin:"pcbreveng.lab.viaMin", viaMax:"pcbreveng.lab.viaMax" };
function labRestore(){
  try {
    View.labViaHi  = localStorage.getItem(LAB_LS.viaHi) === "on";
    const m = parseInt(localStorage.getItem(LAB_LS.viaMax), 10);
    if (isFinite(m)) View.labViaMax = Math.max(0, Math.min(9, m));
    const lo = parseInt(localStorage.getItem(LAB_LS.viaMin), 10);
    if (isFinite(lo)) View.labViaMin = Math.max(0, Math.min(View.labViaMax, lo));
  } catch(e){}
}
function wireLab(){
  const chk = $("#lab-viaconn"), minIn = $("#lab-viaconn-min"), maxIn = $("#lab-viaconn-max");
  labRestore();
  chk.checked = !!View.labViaHi; minIn.value = View.labViaMin; maxIn.value = View.labViaMax;
  const apply = () => {
    View.labViaHi  = chk.checked;
    View.labViaMax = Math.max(0, Math.min(9, parseInt(maxIn.value, 10) || 0));
    View.labViaMin = Math.max(0, Math.min(View.labViaMax, parseInt(minIn.value, 10) || 0));
    minIn.value = View.labViaMin;   // reflect the clamp (min can't exceed max)
    try { localStorage.setItem(LAB_LS.viaHi, chk.checked ? "on" : "off");
          localStorage.setItem(LAB_LS.viaMin, String(View.labViaMin));
          localStorage.setItem(LAB_LS.viaMax, String(View.labViaMax)); } catch(e){}
    requestRender();
  };
  // Quick-add components and the Schematic tab are standard features now (on by
  // default), no longer gated here — see QuickAdd.enabled / SchEnabled.
  $("#btn-lab").addEventListener("click", ()=>{ chk.checked = !!View.labViaHi; minIn.value = View.labViaMin; maxIn.value = View.labViaMax; $("#lab-dialog").showModal(); });
  $("#lab-close").addEventListener("click", ()=> $("#lab-dialog").close());
  chk.addEventListener("change", apply);
  minIn.addEventListener("input", apply);
  maxIn.addEventListener("input", apply);

  // clear/remove-all: bulk-delete every object of the ticked kinds (undoable)
  $("#lab-clear-go").addEventListener("click", () => {
    if (typeof mpDenied === "function" && mpDenied("clearAll", "use Clear-all")) return;
    const comp = $("#lab-clear-comp").checked, via = $("#lab-clear-via").checked, trace = $("#lab-clear-trace").checked;
    if (!comp && !via && !trace){ UI.toast("Tick at least one kind to remove"); return; }
    const counts = [];
    if (comp)  counts.push(State.components.length + " components");
    if (via)   counts.push(State.vias.length + " vias");
    if (trace) counts.push(State.traces.length + " traces");
    if (!confirm("Remove ALL of: " + counts.join(", ") + "?\nThis clears them from the whole board (undoable).")) return;
    pushUndo("clear all (" + [comp?"comp":"", via?"via":"", trace?"trace":""].filter(Boolean).join("/") + ")");
    if (comp)  State.components = [];
    if (via)   State.vias = [];
    if (trace) State.traces = [];
    UI.select(null);
    pruneNets();
    UI.refreshNets(); UI.refreshInspector(); UI.refreshParts(); requestRender();
    UI.toast("Removed " + counts.join(", "));
    $("#lab-clear-comp").checked = $("#lab-clear-via").checked = $("#lab-clear-trace").checked = false;
  });
}

/* ---------------- file I/O ---------------- */
function wireFiles(){
  $("#file-images").addEventListener("change", e => {
    for (const f of e.target.files) addImageLayer(f);
    e.target.value = "";
  });
  $("#file-project").addEventListener("change", e => {
    const f = e.target.files[0];
    if (f) openProjectFile(f);
    e.target.value = "";
  });
  $("#file-layer-replace").addEventListener("change", e => {
    const f = e.target.files[0];
    const l = getLayer(UI._replaceLayerId);
    if (f && l) replaceLayerImage(l, f);
    e.target.value = "";
  });
  $("#opt-export").addEventListener("click", exportOptions);
  $("#opt-import").addEventListener("click", ()=> $("#file-options").click());
  $("#file-options").addEventListener("change", e => {
    const f = e.target.files[0];
    if (f) importOptions(f);
    e.target.value = "";
  });
  // add-image-from-URL dialog. The dialog is shared: normally the URL becomes a NEW
  // hosted layer, but openUrlDialog(action) can point one showing at something else
  // (the layer "replace from URL" path) — the override is consumed on use and every
  // open resets it, so a cancelled dialog can't leak its action into the next one.
  const urlDlg = $("#url-dialog"), urlInput = $("#url-input");
  const loadUrl = () => {
    const u = urlInput.value; urlDlg.close();
    const act = UI._urlDialogAction || addImageLayerFromURL;
    UI._urlDialogAction = null;
    act(u);
  };
  UI.openUrlDialog = (action) => {
    UI._urlDialogAction = action || null;
    urlInput.value = "";
    urlDlg.showModal();
    urlInput.focus();
  };
  $("#url-ok").addEventListener("click", loadUrl);
  $("#url-cancel").addEventListener("click", ()=> urlDlg.close());
  urlInput.addEventListener("keydown", e => { if (e.key === "Enter"){ e.preventDefault(); loadUrl(); } });
}

/* guess a copper side from a file/layer name, clamped to a side that exists at the
   current layer count (don't assign Inner 1 on a 2-layer board) */
function guessLayerSide(name){
  const n = (name || "").toLowerCase();
  let side = "front";
  if (/x-?ray/.test(n)) side = "xray";
  else if (/back|bottom|b\.|_b/.test(n)) side = "back";
  else if (/inner|in1|l2/.test(n)) side = "inner1";
  if (side !== "xray" && !availableSides().includes(side)) side = "front";
  return side;
}

/* build the LOD tile pyramid for a big UPLOADED image (hosted/URL layers are left plain) */
function buildLayerTiles(layer){
  if (!layer || layer.url || !layer.img) return;              // URL layers are never tiled
  if (!ImageTiles.shouldTile(layer.img)) return;
  const tiles = ImageTiles.build(layer.img);
  if (tiles) layer.tiles = tiles;
}

/* shared layer construction for both uploaded files and hosted URLs.
   `dataURL` holds the bytes for uploaded layers (persisted); `url` is set for hosted
   layers (only the link is persisted — the image is fetched live at load). */
function addLayerFromImage(img, name, dataURL, url){
  const side = guessLayerSide(name);
  const center = screenToWorld(View.width/2, View.height/2);
  const layer = {
    id: nextId(), name: (name || "layer").replace(/\.[^.]+$/,""),
    side, dataURL: url ? "" : (dataURL || ""), url: url || null, img,
    visible: true, opacity: side === "front" || State.layers.length===0 ? 1 : 0.6,
    tx: center.x, ty: center.y, scale: 1, rot: 0,
    mirror: side === "back", locked: false,
  };
  buildLayerTiles(layer);
  State.layers.push(layer);
  UI.activeLayerId = layer.id;
  markImagesDirty();
  UI.refreshLayerList();
  if (State.layers.length === 1) zoomToFit(); else requestRender();
  UI.toast("Added layer “" + layer.name + "” as " + SIDE_LABELS[side] +
           (layer.mirror ? " (mirrored)" : "") + (layer.tiles ? " · tiled (LOD)" : "") +
           (url ? " · hosted" : ""));
  return layer;
}

function addImageLayer(file){
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => addLayerFromImage(img, file.name, reader.result, null);
    img.onerror = () => UI.toast("Could not read image “" + file.name + "”");
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

/* Swap a layer's image for a new file, keeping its transform (position, scale,
   rotation, mirror, warp/alignment) and settings. Undoable: pushUndo BEFORE the
   bake captures the old bitmap in the image vault, commitLayerImage AFTER the
   assignment mints a fresh vault id for the new one (see state.js). A hosted
   (URL) layer becomes a normal uploaded layer — its bytes persist again. */
function replaceLayerImage(layer, file){
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      pushUndo("replace layer image");
      const wasUrl = !!layer.url;
      layer.img = img;
      layer.dataURL = reader.result;
      layer.url = null;
      layer.tiles = null;
      buildLayerTiles(layer);
      commitLayerImage(layer);
      markImagesDirty();
      UI.refreshLayerList(); requestRender();
      UI.toast("Layer “" + layer.name + "” image replaced (" + img.width + "×" + img.height +
               (layer.tiles ? " · tiled (LOD)" : "") + (wasUrl ? " · no longer hosted — saved in the project" : "") + ")");
    };
    img.onerror = () => UI.toast("Could not read image “" + file.name + "”");
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

/* URL flavour of replaceLayerImage: the layer becomes a HOSTED layer (only the link
   is persisted, the image is re-fetched on every load — same rules as “+ URL”).
   CORS-first load with plain fallback, transform kept, undoable via the image vault. */
function replaceLayerImageFromURL(layer, url){
  url = (url || "").trim();
  if (!url) return;
  if (!/^https?:\/\//i.test(url)){ UI.toast("Enter a full http(s):// image URL"); return; }
  const attempt = (useCors) => {
    const img = new Image();
    if (useCors) img.crossOrigin = "anonymous";
    img.onload = () => {
      if (!img.width){ UI.toast("That URL didn’t return a usable image"); return; }
      pushUndo("replace layer image");
      layer.img = img;
      layer.dataURL = "";
      layer.url = url;
      layer.tiles = null;          // hosted layers are never tiled
      commitLayerImage(layer);
      markImagesDirty();
      UI.refreshLayerList(); requestRender();
      UI.toast("Layer “" + layer.name + "” image replaced (" + img.width + "×" + img.height + " · hosted)");
      UI.warn("⚠ This layer now loads live from a URL — the image is NOT saved in your project. If the "
        + "link changes or goes down, the layer will disappear. For anything important, "
        + "download the image and replace from a file instead.");
    };
    img.onerror = () => {
      if (useCors) attempt(false);   // server may just lack CORS headers — retry taint-mode
      else UI.toast("Could not load image from that URL (blocked, offline, or not an image)");
    };
    img.src = url;
  };
  attempt(true);
}

/* Load a background image from a live URL. The bytes are NOT downloaded into the project
   — only the URL is remembered and the image is fetched again on every load. Tries with
   CORS first (so align/warp/export can read the pixels); falls back to a plain load
   (image shows, but canvas becomes tainted) so the layer still appears on servers that
   don't send CORS headers. */
function addImageLayerFromURL(url){
  url = (url || "").trim();
  if (!url) return;
  if (!/^https?:\/\//i.test(url)){ UI.toast("Enter a full http(s):// image URL"); return; }
  const attempt = (useCors) => {
    const img = new Image();
    if (useCors) img.crossOrigin = "anonymous";
    img.onload = () => {
      if (!img.width){ UI.toast("That URL didn’t return a usable image"); return; }
      const name = (url.split(/[?#]/)[0].split("/").pop() || "hosted image");
      addLayerFromImage(img, name, "", url);
      UI.warn("⚠ Hosted image loaded from a URL — it is NOT saved in your project. If the "
        + "link changes or goes down, this layer will disappear. For anything important, "
        + "download the image and add it as a file instead.");
    };
    img.onerror = () => {
      if (useCors) attempt(false);   // server may just lack CORS headers — retry taint-mode
      else UI.toast("Could not load image from that URL (blocked, offline, or not an image)");
    };
    img.src = url;
  };
  attempt(true);
}

function saveProject(){
  downloadFile("project.pcbrev.json", serializeProject(), "application/json");
  UI.toast("Project downloaded");
}

/* Options / preferences are stored per-browser in localStorage under the "pcbreveng."
   prefix (hotkeys, units, key mode, history length, autosave interval, panel widths, the
   Hide toggles, …) — deliberately NOT in the project file, so a board you share doesn't
   carry your personal hotkeys. These two helpers let you move that whole set between
   browsers/machines as a small JSON file. */
const OPTIONS_PREFIX = "pcbreveng.";
function exportOptions(){
  const opts = {};
  try {
    for (let i = 0; i < localStorage.length; i++){
      const k = localStorage.key(i);
      if (k && k.startsWith(OPTIONS_PREFIX)) opts[k] = localStorage.getItem(k);
    }
  } catch(e){}
  downloadFile("pcb-reveng-options.json", JSON.stringify(
    { app:"pcb-reveng-options", version:1, options:opts }, null, 2), "application/json");
  UI.toast("Options exported (hotkeys, units, view toggles… — not project data)");
}

function importOptions(file){
  const reader = new FileReader();
  reader.onload = () => {
    let data;
    try { data = JSON.parse(reader.result); }
    catch(err){ alert("Could not read options file: " + err.message); return; }
    const opts = data && data.options;
    if (!opts || typeof opts !== "object"){ alert("That file is not a PCB RevEng options export."); return; }
    if (!confirm("Import these options? Your current hotkeys, units and view preferences in this browser will be replaced.")) return;
    try {
      // drop the browser's existing preference keys, then write the imported ones
      const drop = [];
      for (let i = 0; i < localStorage.length; i++){
        const k = localStorage.key(i);
        if (k && k.startsWith(OPTIONS_PREFIX)) drop.push(k);
      }
      for (const k of drop) localStorage.removeItem(k);
      for (const k in opts) if (k.startsWith(OPTIONS_PREFIX)) localStorage.setItem(k, opts[k]);
    } catch(e){ alert("Could not write options to this browser: " + e.message); return; }
    // reload so every subsystem (keymap, panel widths, units…) re-reads the new prefs cleanly
    location.reload();
  };
  reader.readAsText(file);
}

/* anything in the project — on ANY page — worth a "this replaces your work" confirm? */
const CONTENT_COLS = ["components", "traces", "vias", "layers", "notes"];
function boardHasContent(){ return CONTENT_COLS.some(col => allOf(col).length); }
/* anything to see on the page being viewed? */
function pageHasContent(){ return CONTENT_COLS.some(col => State[col].length); }

function openProjectFile(file){
  if (/\.(brd|cad)$/i.test(file.name)){ importBoardFile(file); return; }
  if (boardHasContent() && !confirm("Open “" + file.name + "”? This replaces the current board. Unsaved work will be lost.")) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      loadProject(reader.result, () => {
        UI.activeLayerId = State.layers[0]?.id ?? null;
        UI.ensureVisibleLayer();   // all-hidden board (e.g. saved by a multiplayer guest) → show layer 1
        UI.select(null);
        UI.rebuildSideSelect(); syncSettings();
        UI.refreshLayerList(); UI.refreshNets(); UI.refreshInspector();
        zoomToFit();
        UI.toast("Project loaded — " + State.components.length + " components, " + State.nets.length + " nets");
      });
      markImagesDirty(); // adopt the loaded project (incl. images) into the autosave slot
    } catch (err){
      alert("Could not open file: " + err.message);
    }
  };
  reader.readAsText(file);
}

/* drop a .kicad_mod file → store it as a custom footprint and go straight into place
   mode with it armed on the component tool (same mechanics as placing any new part) */
function importCustomFpFile(file){
  const reader = new FileReader();
  reader.onload = () => {
    const entry = CustomFPs.importKicadMod(file.name, reader.result);
    if (!entry) return;   // importKicadMod already toasts on failure
    Tools.pending = { fpId:"customfp", fpParams:{ name: entry.name }, ref:"", value:"", part:"", kicad:"" };
    Tools.ghostFp = generateFootprint("customfp", { name: entry.name });
    Tools.ghostRot = 0;
    Tools.ghostScale = 1;
    Tools.ghostSide = UI.copperSide() === "back" ? "back" : "front";
    setTool("component");
    UI.toast("Imported " + entry.name + " — click to place · also in the Custom category & quick-add custom:" + entry.name);
    if ($("#fp-dialog").open && FPD.catId === "customfp"){ FPD.params.name = entry.name; buildFpParams(); }
  };
  reader.onerror = () => UI.toast("Could not read " + file.name);
  reader.readAsText(file);
}

/* import a boardview file — EAGLE .brd or GENCAD .cad — replacing the current board
   (there are no image layers to keep). The parser is chosen by extension. */
function importBoardFile(file){
  if (boardHasContent() && !confirm("Import “" + file.name + "”? This replaces the current board. Unsaved work will be lost.")) return;
  const isCad = /\.cad$/i.test(file.name);
  const reader = new FileReader();
  reader.onload = () => {
    let sum;
    try { sum = isCad ? importGencadCAD(reader.result) : importEagleBRD(reader.result); }
    catch (err){ alert("Could not import board: " + err.message); return; }
    UI.activeLayerId = null;
    UI.select(null);
    UI.rebuildSideSelect(); syncSettings();
    UI.refreshLayerList(); UI.refreshNets(); UI.refreshInspector();
    zoomToFit();
    markDirty();
    const layerNote = (sum.emptyInner > 0)
      ? sum.layers + " layers (" + sum.emptyInner + " inner plane layer" + (sum.emptyInner>1?"s":"") + " have no copper geometry in the file)"
      : sum.layers + " layers";
    UI.toast("Imported " + file.name + " — " + sum.components + " parts · " + sum.nets +
             " nets · " + sum.traces + " traces · " + sum.vias + " vias · " + layerNote);
  };
  reader.readAsText(file);
}
