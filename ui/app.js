// 3DSort UI — plain JS. Talks to the Api via pywebview (app) or /api (--serve mode).
"use strict";

let S = null; // state coming from the backend
// pywebview's GTK backend (private mode, its default) removes web storage
// entirely: touching the bare global threw and left a blank window on Linux
// (issue #4). Without it prefs just last for the session.
const store = (() => { try { return window.localStorage || null; } catch (e) { return null; } })();
const P = Object.assign(
  { tab: "GRID", iconSize: "M", viewRows: 4, page: 1, showLabels: true,
    sortMode: "Manual", themeId: "cosmos" },
  JSON.parse((store && store.getItem("prefs")) || "{}"),
  { openFolder: null, selected: null, selectedKeys: [], selectionAnchor: null, selectionFolder: -1, dragKeys: [], sortMenu: false, dragKey: null,
    driveMenu: false, drives: null, guidePage: 1 }
);
const savePrefs = () => store && store.setItem("prefs", JSON.stringify({
  tab: P.tab, iconSize: P.iconSize, viewRows: P.viewRows, page: P.page, showLabels: P.showLabels,
  sortMode: P.sortMode, themeId: P.themeId }));

// raw result, {error} included: for callers that show the message themselves
async function callRaw(name, args = []) {
  if (window.pywebview && window.pywebview.api) {
    try { return await window.pywebview.api[name](...args); }
    catch (e) { return { error: String((e && e.message) || e) }; }
  }
  return await (await fetch("/api/" + name, { method: "POST", body: JSON.stringify({ args }) })).json();
}
async function call(name, args = []) {
  const r = await callRaw(name, args);
  if (r && r.error) { toast(r.error); return null; }
  return r;
}
async function refresh(name, args) {
  const r = await call(name, args);
  if (r) S = r;
  // Always re-render: a failed drop must not leave the source tile in its faded
  // "dragging" state (the toast already carries the error).
  render();
  return r;
}

let toastTimer;
function toast(msg) {
  clearTimeout(toastTimer);
  document.getElementById("toast").innerHTML = `<div class="toast">${esc(msg)}</div>`;
  toastTimer = setTimeout(() => (document.getElementById("toast").innerHTML = ""), 2200);
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ---- derived state ----------------------------------------------------------
const homeItems = () => S.items.filter(i => i.folder === -1);
const systemItems = () => (S.system || []).filter(s => s.folder === -1);
const folderIds = () => [...new Set([
  ...S.items.filter(i => i.folder >= 0).map(i => i.folder),
  ...Object.keys(S.folderPos || {}).map(Number)
])].sort((a, b) => a - b);
const folderItems = id => S.items.filter(i => i.folder === id);
const systemInFolder = id => (S.system || []).filter(s => s.folder === id);
// folder members as shown on the console: SD games + pinned NAND apps, by position
const folderMembers = id => [
  ...folderItems(id).map(i => ({ kind: "game", it: i })),
  ...systemInFolder(id).map(s => ({ kind: "system", it: s }))
].sort((a, b) => a.it.pos - b.it.pos);
const fname = id => (S.folderNames && S.folderNames[id]) || `Folder ${id + 1}`;
const finitial = id => (fname(id).trim()[0] || "?").toUpperCase();
// home grid sequence as shown on the console: games + NAND apps (pinned) + folders, by position
const homeSeq = () => containerSequence(-1);
// WHOLE columns visible per view mode (1-6 rows), counted on the real photos in sample/ (2026-08-14)
const COLS = [3, 3, 5, 7, 9, 10];
// Folders are always blue, like on the real 3DS (no color picking there).
const FOLDER_BLUE = "#3b4cca";
// WebKitGTK (Linux) cancels a drag with an empty dataTransfer (issue #4). Our
// own type, so a tile dropped on a text field never pastes its key.
const DRAG_MIME = "application/x-3dsort";
const selectableTitles = () => [...S.items, ...(S.system || [])].filter(i =>
  i.folder === currentContainer() && i.key && /^(g|n):/.test(i.key) && !i.pinned);
function syncSelection() {
  if (P.selectionFolder !== currentContainer()) {
    P.selectedKeys = []; P.selectionAnchor = null; P.selectionFolder = currentContainer();
  }
  const keys = new Set(selectableTitles().map(i => i.key));
  P.selectedKeys = P.selectedKeys.filter(k => keys.has(k));
  if (!keys.has(P.selectionAnchor)) P.selectionAnchor = null;
}
function paintSelection() {
  document.querySelectorAll('#grid .item[data-ekey]').forEach(el => {
    const selected = P.selectedKeys.includes(el.dataset.ekey);
    el.classList.toggle('sel', selected);
    el.setAttribute('aria-selected', String(selected));
  });
  const status = document.getElementById('selectionStatus');
  if (status) status.textContent = P.selectedKeys.length > 1 ? `${P.selectedKeys.length} selected · drag onto a title to insert before it, an empty cell to move, or a folder · Esc clears` : 'Click a title, then Shift-click another to select a range · Ctrl-click toggles titles';
}
function selectTitle(key, event) {
  const keys = selectableTitles().sort((a, b) => a.pos - b.pos).map(i => i.key);
  if (event.shiftKey && keys.includes(P.selectionAnchor)) {
    const a = keys.indexOf(P.selectionAnchor), b = keys.indexOf(key);
    const range = keys.slice(Math.min(a, b), Math.max(a, b) + 1);
    P.selectedKeys = event.ctrlKey || event.metaKey ? [...new Set([...P.selectedKeys, ...range])] : range;
  } else if (event.ctrlKey || event.metaKey) {
    P.selectedKeys = P.selectedKeys.includes(key) ? P.selectedKeys.filter(k => k !== key) : [...P.selectedKeys, key];
    P.selectionAnchor = key;
  } else {
    P.selectedKeys = [key]; P.selectionAnchor = key;
  }
  P.selected = key.startsWith('g:') ? +key.split(':')[1] : null;
  render();
}
const dark = h => {
  const n = parseInt(h.slice(1), 16), f = .62;
  return "#" + ((1 << 24) | (Math.round((n >> 16) * f) << 16) | (Math.round(((n >> 8) & 255) * f) << 8) | Math.round((n & 255) * f)).toString(16).slice(1);
};
const PALETTE = ["#e60012", "#7ac70c", "#0aa0d6", "#c9a227", "#3b4cca", "#d31e40", "#2f9e44", "#ff6fa5", "#ffb400", "#8a6d3b", "#ff5e8a", "#4a6fa5"];
const hashColor = name => PALETTE[[...String(name)].reduce((a, c) => a + c.charCodeAt(0), 0) % PALETTE.length];

const THEMES = [
  { id: "cosmos", n: "Cosmos Red", g: ["#ffd98a", "#ffb400", "#e08900"] },
  { id: "aqua", n: "Aqua Blue", g: ["#7ad0f5", "#00a0e9", "#0077b6"] },
  { id: "mint", n: "Mint", g: ["#b8f2c9", "#57c46a", "#2f9e44"] },
  { id: "night", n: "Purple Night", g: ["#7a6fd0", "#4a3f8f", "#1d1b2e"] },
  { id: "gum", n: "Bubblegum", g: ["#ffd3e2", "#ff9dc0", "#ff6fa5"] },
  { id: "white", n: "Plain White", g: ["#faf7ee", "#ede8da", "#cfc7b8"] }
];
const theme = () => THEMES.find(t => t.id === P.themeId) || THEMES[0];

let presetLibrary = { presets: [], warning: null };
let ruleDraft = null, ruleSaved = null, ruleError = "";
const criterionLabels = { internal_title: "Internal title", official_title: "Official title", release_date: "Release date" };
function rulesDirty() { return JSON.stringify(ruleDraft) !== JSON.stringify(ruleSaved); }
// What a layout file import could not reproduce exactly. Every list is shown
// in full: a title quietly landing somewhere else is what this report is for.
function layoutImportReport(rep) {
  const m = document.getElementById("modal"), close = () => (m.innerHTML = "");
  const list = (title, names, note) => names.length ? `<div style="font-size:12.5px;line-height:1.5">
      <b>${esc(title)} (${names.length})</b>${note ? ` <span style="color:var(--mut)">· ${esc(note)}</span>` : ""}
      <div style="color:var(--mut2);max-height:96px;overflow:auto">${names.map(esc).join(", ")}</div></div>` : "";
  const exact = !rep.moved.length && !rep.notInFile.length;
  m.innerHTML = `<div class="modal-bg" id="modalBg"><div class="modal" id="layoutImportReport">
    <h2 style="margin:0">Layout imported</h2>
    <div class="hint" style="font-size:12.5px;line-height:1.5">${rep.titles} titles and ${rep.folders} folders in the file.
      ${exact ? `Every ${rep.missing.length ? "installed " : ""}title is on its original cell.` : "Most titles are on their original cell. Check the ones below."}
      The changes are staged: review them in GRID, then WRITE. Undo reverts the whole import.</div>
    ${list("Folders created", rep.createdFolders)}
    ${list("Not installed on this console", rep.missing, "skipped")}
    ${list("Moved to the next free cell", rep.moved, "their cell was taken by a badge or an unknown item")}
    ${list("Not in the file", rep.notInFile, "kept, in the first free cells")}
    ${rep.badgesKept ? `<div style="font-size:12px;color:var(--mut)">${rep.badgesKept} badge cells kept where they are: layout files do not carry badges.</div>` : ""}
    <div style="display:flex;justify-content:flex-end"><div class="btn primary" id="layoutReportOk" style="padding:9px 18px;font-size:12.5px;border-radius:9px">OK</div></div>
  </div></div>`;
  document.getElementById("layoutReportOk").onclick = close;
  document.getElementById("modalBg").onclick = e => { if (e.target.id === "modalBg") close(); };
}

// Same markup and behavior as the folder/compact confirmations (Cancel, primary action, click outside closes).
function confirmModal(title, text, okLabel, onOk) {
  const m = document.getElementById("modal"), close = () => (m.innerHTML = "");
  m.innerHTML = `<div class="modal-bg" id="modalBg"><div class="modal">
    <h2>${esc(title)}</h2>
    <div class="hint">${esc(text)}</div>
    <div style="display:flex;gap:10px;justify-content:flex-end">
      <div class="btn" id="confirmModalCancel" style="padding:8px 16px;font-size:12.5px;border-radius:9px">Cancel</div>
      <div class="btn primary" id="confirmModalOk" style="padding:9px 18px;font-size:12.5px;border-radius:9px">${esc(okLabel)}</div>
    </div></div></div>`;
  document.getElementById("confirmModalCancel").onclick = close;
  document.getElementById("modalBg").onclick = e => { if (e.target.id === "modalBg") close(); };
  document.getElementById("confirmModalOk").onclick = () => { close(); onOk(); };
}
function confirmDiscardRule(then) {
  if (!rulesDirty()) return then();
  confirmModal("Discard unsaved changes?", "The changes to this preset have not been saved and will be lost.", "Discard", then);
}
function selectRule(preset) {
  confirmDiscardRule(() => {
    ruleDraft = JSON.parse(JSON.stringify(preset));
    ruleSaved = JSON.parse(JSON.stringify(preset));
    ruleError = ""; render();
  });
}
const BADGES = [
  { m: "★", c: "#ffb400" }, { m: "♥", c: "#ff6fa5" }, { m: "M", c: "#e60012" }, { m: "?", c: "#ffb400" },
  { m: "▲", c: "#7ac70c" }, { m: "♪", c: "#5a4fcf" }, { m: "✿", c: "#ff7d00" }, { m: "◆", c: "#00a0e9" }
];

// ---- render ----------------------------------------------------------------
// FLIP: animates #grid tiles between renders (the innerHTML is replaced whole,
// so positions are measured before/after by data-key and the delta is animated).
function captureGrid() {
  const g = document.getElementById("grid");
  if (!g) return null;
  const m = new Map();
  for (const el of g.children) if (el.dataset.key) m.set(el.dataset.key, el.getBoundingClientRect());
  return m;
}
function playFlip(before) {
  if (!before) return;
  const g = document.getElementById("grid");
  if (!g) return;
  for (const el of g.children) {
    const b = el.dataset.key && before.get(el.dataset.key);
    if (!b) continue;
    const a = el.getBoundingClientRect();
    const dx = b.left - a.left, dy = b.top - a.top;
    if (dx || dy) el.animate(
      [{ transform: `translate(${dx}px,${dy}px)` }, { transform: "none" }],
      { duration: 180, easing: "ease-out" });
  }
}

// render() replaces #screen wholesale, so the panes that scroll (.grid and
// .preview-col, see index.html) are destroyed and rebuilt at scrollTop 0. Every
// staged change would jump the user back to the top of the grid.
const SCROLL_PANES = [".grid", ".preview-col", ".badge-panel"];

function captureScroll() {
  return SCROLL_PANES.map(sel => {
    const el = document.querySelector(sel);
    return el ? el.scrollTop : 0;
  });
}

function restoreScroll(tops) {
  SCROLL_PANES.forEach((sel, i) => {
    const el = document.querySelector(sel);
    if (el) el.scrollTop = tops[i];
  });
}

function render() {
  if (P.tab === "THEMES") {
    P.tab = "GRID"; savePrefs(); toast("Coming in a future version");
  }
  renderTop();
  const before = captureGrid();
  const tops = captureScroll();
  const el = document.getElementById("screen");
  if (P.tab === "GRID") el.innerHTML = gridScreen() + badgePanel();
  else if (P.tab === "RULES") el.innerHTML = rulesScreen();
  else if (P.tab === "THEMES") el.innerHTML = themesScreen();
  else if (P.tab === "SYNC") el.innerHTML = syncScreen();
  else if (P.tab === "INSTRUCTIONS") el.innerHTML = instructionsScreen();
  else el.innerHTML = settingsScreen();
  restoreScroll(tops);   // before playFlip: the FLIP deltas are viewport-relative
  bind();
  bindSpatial();
  playFlip(before);
}

function renderTop() {
  document.getElementById("tabs").innerHTML = ["GRID", "RULES", "SYNC", "INSTRUCTIONS"].map(t =>
    `<div class="tab ${P.tab === t ? "on" : ""}" data-tab="${t}">${t}</div>`).join("");
  const n = S.staged.length;
  document.getElementById("writeBtn").textContent = n ? `WRITE (${n}) ▸` : "WRITE ▸";
  document.getElementById("gearBtn").className = "gear" + (P.tab === "SETTINGS" ? " on" : "");
  const sd = S.sd;
  document.getElementById("sdinfo").textContent =
    sd.free_blocks != null ? `SD: ${sd.free_blocks} BLOCKS FREE`
    : sd.region ? `SD ${sd.root || ""} · ${sd.region}` : "SD NOT FOUND";
}

function iconHtml(it, px) {
  if (it.icon)
    return `<div class="icon" style="width:${px}px;height:${px}px"><img src="data:image/png;base64,${it.icon}" alt=""></div>`;
  const c = hashColor(it.name);
  return `<div class="icon" style="width:${px}px;height:${px}px;font-size:${Math.round(px * .27)}px;background:linear-gradient(145deg,${c},${dark(c)})">${esc(it.name.slice(0, 3).toUpperCase())}</div>`;
}

function tileHtml(it, px) {
  const sel = P.selected === it.slot;
  return `<div class="item ${sel ? "sel" : ""}" draggable="true" data-slot="${it.slot}" data-ekey="${it.key}" data-key="s${it.slot}">
    ${iconHtml(it, px)}
    ${P.showLabels ? `<div class="label">${esc(it.name)}</div>` : ""}
  </div>`;
}

function systemTileHtml(it, px) {
  if (it.hole)  // free grid slot: the console shows an empty space here
    return `<div class="item" data-key="h${it.pos}" style="cursor:default" title="Empty slot on the console grid">
      <div class="icon" style="width:${px}px;height:${px}px;background:none;border:2px dashed var(--line2);opacity:.5"></div>
    </div>`;
  const icon = it.icon
    ? `<div class="icon" style="width:${px}px;height:${px}px"><img src="data:image/png;base64,${it.icon}" alt=""></div>`
    : `<div class="icon" style="width:${px}px;height:${px}px;background:none;border:2px dashed var(--line2);color:var(--mut);font-size:${Math.round(px * .4)}px">⚙</div>`;
  // FLIP key: n<slot> / cart for identified apps; h<pos> for placeholders (no collision)
  const key = it.key ? it.key.replace(":", "") : `h${it.pos}`;
  const drag = it.pinned ? "" : ` draggable="true" data-ekey="${it.key}"`;
  const tip = it.pinned ? "System app: fixed on the console (lives in NAND)"
    : "System app: drag to move it. Writing needs a GodMode9 inject step";
  return `<div class="item" data-key="${key}"${drag}${it.pinned ? ` style="cursor:default"` : ""} title="${tip}">
    ${icon}
    ${P.showLabels ? `<div class="label" style="color:var(--mut)">${esc(it.name)}</div>` : ""}
  </div>`;
}

function folderTileHtml(id, px) {
  const c = FOLDER_BLUE;
  const drag = S.launcherWritable ? ` draggable="true" data-ekey="f:${id}"` : "";
  const decoration = (S.badges?.placed || []).find(b => b.decoration === id);
  return `<div class="item" data-folder-tile="${id}"${drag} data-key="f${id}">
    <div class="folder-tile" style="position:relative;width:${px}px;height:${px}px;border:2.5px solid ${c}">
      ${decoration ? `<div class="folder-decoration">${badgeImage(decoration.badge, px - 12)}</div>`
        : `<div class="dot" style="font-size:${Math.round(px * .52)}px;line-height:1;color:${c}">${esc(finitial(id))}</div>`}
      <div class="badge" style="background:${c}">${folderMembers(id).length}</div>
    </div>
    ${P.showLabels ? `<div class="label">${esc(fname(id))}</div>` : ""}
  </div>`;
}

// square icon side on the preview's bottom screen (fixed inner area 232x172, gap 3)
function pvIcon(rows, cols) {
  return Math.floor(Math.min((232 - (cols - 1) * 3) / cols, (172 - (rows - 1) * 3) / rows));
}

function previewCol() {
  const rows = P.viewRows, cols = COLS[rows - 1], per = rows * cols, side = pvIcon(rows, cols);
  const ordered = homeSeq();
  const pages = Math.max(1, Math.ceil(ordered.length / per));
  P.page = Math.min(P.page, pages);
  const slice = ordered.slice((P.page - 1) * per, (P.page - 1) * per + per);
  const cells = [];
  // the console fills column-major (pos n -> col n/rows, row n%rows); CSS grid emits row-major, so transpose
  for (let g = 0; g < per; g++) {
    const cell = slice[(g % cols) * rows + Math.floor(g / cols)];
    if (!cell) cells.push(`<div class="pv-cell" style="background:linear-gradient(145deg,rgba(255,255,255,.25),rgba(255,255,255,.1));border:1px dashed rgba(90,77,58,.3)"></div>`);
    else if (cell.kind === "folder") {
      const cur = P.openFolder === cell.id;
      cells.push(`<div class="pv-cell dot" style="display:grid;place-items:center;background:linear-gradient(145deg,#fffdf8,#efe6d6);border:${cur ? "2px solid #7ac70c" : `1.5px solid ${FOLDER_BLUE}`};color:${FOLDER_BLUE};font-size:${Math.max(7, Math.round(side * .6))}px;line-height:1">${folderArt(cell.id, side)}</div>`);
    } else if (cell.kind === "badge") {
      cells.push(`<div class="pv-cell">${badgeImage(cell.it.badge, side)}</div>`);
    } else if (cell.kind === "system") {
      if (cell.it.hole) cells.push(`<div class="pv-cell" style="background:linear-gradient(145deg,rgba(255,255,255,.25),rgba(255,255,255,.1));border:1px dashed rgba(90,77,58,.3)"></div>`);
      else if (cell.it.icon) cells.push(`<div class="pv-cell" style="border:1px solid rgba(0,0,0,.15)"><img src="data:image/png;base64,${cell.it.icon}"></div>`);
      else cells.push(`<div class="pv-cell" style="border:1px dashed rgba(90,77,58,.4);background:rgba(90,77,58,.15)"></div>`);
    } else {
      const it = cell.it;
      const cur = P.selected === it.slot;
      const bd = cur ? "2px solid #7ac70c" : "1px solid rgba(0,0,0,.15)";
      if (it.icon) cells.push(`<div class="pv-cell" style="border:${bd}"><img src="data:image/png;base64,${it.icon}"></div>`);
      else { const c = hashColor(it.name); cells.push(`<div class="pv-cell" style="border:${bd};background:linear-gradient(145deg,${c},${dark(c)})"></div>`); }
    }
  }
  const viewBtns = [1, 2, 3, 4, 5, 6].map(r => {
    const gcols = Math.min(r + 1, 7);
    return `<div class="vthumb ${r === rows ? "on" : ""}" data-rows="${r}">
      <div class="vgrid" style="grid-template-columns:repeat(${gcols},1fr)">${`<div></div>`.repeat(r * gcols)}</div>
    </div>`;
  }).join("");
  const d = new Date();
  const clock = `${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })} · ${d.toLocaleDateString("en-US", { weekday: "short" })} ${d.getMonth() + 1}/${d.getDate()}`;
  const [tg1, tg2, tg3] = theme().g;
  const n = S.staged.length;
  return `<div class="preview-col">
    <div class="dot" style="font-size:11px;color:var(--mut);letter-spacing:2px;margin-bottom:10px">LIVE PREVIEW</div>
    <div style="display:flex;align-items:center;gap:3px;background:var(--card);border:1px solid var(--line2);border-radius:8px;padding:3px;margin-bottom:14px" id="viewSeg">${viewBtns}</div>
    <div class="console-top">
      <div style="width:100%;aspect-ratio:5/3;border-radius:3px;background:linear-gradient(160deg,${tg1} 0%,${tg2} 55%,${tg3} 100%);position:relative;overflow:hidden">
        <div style="position:absolute;inset:0;background:repeating-linear-gradient(0deg,transparent 0 3px,rgba(255,255,255,.06) 3px 4px)"></div>
        <div class="dot" style="position:absolute;top:8px;left:10px;font-size:10px;color:rgba(0,0,0,.45)">${clock}</div>
        <div class="dot" style="position:absolute;bottom:10px;left:10px;right:10px;display:flex;justify-content:space-between;font-size:9px;color:rgba(0,0,0,.4)"><span>${esc(selName())}</span><span>★ 12 friends online</span></div>
      </div>
    </div>
    <div class="console-hinge"></div>
    <div class="console-bot">
      <div style="width:100%;aspect-ratio:4/3;border-radius:3px;background:linear-gradient(180deg,#e8e2d2 0%,#d8d0bc 100%);position:relative;overflow:hidden;display:flex;flex-direction:column">
        <div style="flex:1;display:grid;grid-template-columns:repeat(${cols},${side}px);grid-auto-rows:${side}px;gap:3px;padding:4px;align-content:center;justify-content:center">${cells.join("")}</div>
      </div>
    </div>
    <div class="dot" style="margin-top:12px;font-size:9px;color:var(--mut);text-align:center;line-height:1.6">VIEW SETTING ${rows}×${60 / rows} · ${cols} COLUMNS ON SCREEN<br>EXACTLY AS SHOWN ON THE CONSOLE</div>
    <div class="pager" style="left:8px" id="prevPage">‹</div>
    <div class="pager" style="right:8px" id="nextPage">›</div>
    <div class="dot" style="margin-top:12px;display:flex;gap:10px;font-size:10px;color:var(--mut)">
      <span class="pvchip">PAGE ${P.page}/${pages}</span>
      <span class="pvchip" style="color:${n > 0 ? "var(--red)" : "#5f9e17"}">${n > 0 ? n + " AHEAD" : "SYNCED"}</span>
    </div>
  </div>`;
}

function selName() {
  const it = S.items.find(i => i.slot === P.selected);
  return (it ? it.name : "HOME").toUpperCase();
}

function sortControl() {
  return `      <div class="sortchip chip-lav" id="sortChip" title="System apps, Game Card, folders and badges first, then the games in this order. Closes every gap.">⇅ Sort: ${esc(P.sortMode)} <span style="opacity:.6">▾</span>
        ${P.sortMenu ? `<div class="menu" id="sortMenu">
          ${presetLibrary.presets.map(p => `<div data-preset="${esc(p.id)}">${esc(p.name)}</div>`).join("") }
        </div>` : ""}
      </div>`;
}

function gridScreen() {
  const px = { S: 46, M: 60, L: 76 }[P.iconSize];
  if (P.openFolder !== null) return previewCol() + folderScreen(px);
  // same visual order as the preview/console: pages of rows x columns filled
  // column-major (pos n -> col n/rows). CSS grid emits row-major, so transpose.
  const rows = P.viewRows, cols = COLS[rows - 1], per = rows * cols;
  const seq = homeSeq();
  const pages = Math.max(1, Math.ceil(Math.max(seq.length, B.shown[-1] || 0) / per));
  let tiles = "";
  for (let pg = 0; pg < pages; pg++) {
    if (pg) tiles += `<div class="page-sep dot" data-key="p${pg}">PAGE ${pg + 1}</div>`;
    const slice = seq.slice(pg * per, pg * per + per);
    for (let g = 0; g < per; g++) {
      const c = slice[(g % cols) * rows + Math.floor(g / cols)];
      const pos = pg * per + (g % cols) * rows + Math.floor(g / cols);
      tiles += pos < 360 ? spatialTile(c, -1, pos, px) : '<div></div>';
    }
  }
  const sizeBtns = ["S", "M", "L"].map(s => `<span class="${P.iconSize === s ? "on" : ""}" data-size="${s}">${s}</span>`).join("");
  return previewCol() + `<div class="main-col">
    <div class="grid-head">
      <div style="font-weight:900;font-size:16px">Home grid</div>
      <div style="font-size:12px;color:var(--mut)">drag to swap · drop onto an empty position to move · drop onto a folder to move inside</div>
      <div style="flex:1"></div>
      ${S.launcherWritable ? `<div class="chipbtn" id="newFolderBtn" style="border-width:1.5px;border-radius:8px;padding:6px 12px;font-size:12px;font-weight:800">+ Folder</div>` : ""}
      <div class="seg" id="sizeSeg">${sizeBtns}</div>
      ${sortControl()}
    </div>
    ${spatialControls(-1)}
    <div id="selectionStatus" class="selection-status" role="status"></div>
    <div class="grid" id="grid" style="grid-template-columns:repeat(${cols},minmax(0,1fr))">${tiles}</div>
    ${statusBar()}
  </div>`;
}

function folderScreen(px) {
  const id = P.openFolder, c = FOLDER_BLUE;
  const members = folderMembers(id);
  const empties = `<div style="display:flex;flex-direction:column;align-items:center;gap:6px"><div style="width:56px;height:56px;border-radius:12px;border:2px dashed var(--line2)"></div></div>`
    .repeat(Math.max(0, 16 - members.length));
  return `<div class="main-col" style="padding:18px 26px">
    <div class="crumb">
      <span class="link" id="closeFolder">◂ Home grid</span><span>▸</span>
      <span style="color:var(--ink)">🗀 ${esc(fname(id))}</span>
      <div style="flex:1"></div>
      <div class="link" id="closeFolderX" style="width:30px;height:30px;border-radius:8px;border:1px solid var(--line2);display:grid;place-items:center;font-size:13px">✕</div>
    </div>
    <div style="display:flex;align-items:center;gap:16px;margin:16px 0 4px">
      <div id="folderArtDrop" class="folder-art-drop" data-folder="${id}" title="${S.badges?.writable ? "Drop a badge here to make it this folder's icon" : ""}" style="width:72px;height:72px;flex:none;border-radius:16px;background:var(--card);border:3px solid ${c};display:grid;place-items:center;box-shadow:0 4px 0 rgba(74,63,53,.12)">
        <div class="dot" style="font-size:38px;line-height:1;color:${c}">${folderArt(id, 60)}</div>
      </div>
      <div style="flex:1;display:flex;flex-direction:column;gap:8px">
        ${S.launcherWritable
          ? `<input id="folderNameInput" maxlength="16" value="${esc(fname(id))}" title="Press Enter to rename (staged)" style="font-size:17px;font-weight:900;font-family:inherit;color:var(--ink);background:transparent;border:none;border-bottom:2px dashed var(--line2);padding:2px 0;max-width:260px;outline:none">`
          : `<div style="font-size:17px;font-weight:900">${esc(fname(id))}</div>`}
      </div>
    </div>
    <div style="display:flex;align-items:baseline;gap:10px;margin:18px 0 10px">
      <div style="font-weight:800;font-size:13px;color:var(--mut);text-transform:uppercase;letter-spacing:1.2px">In this folder · ${members.length} of 60</div>
      <div style="font-size:12px;color:#cbb694;font-weight:600">drag titles in from the home grid, or out to remove</div>
      ${sortControl()}
    </div>
    ${spatialControls(id)}
    <div id="selectionStatus" class="selection-status" role="status"></div>
    <div class="grid" id="grid" data-in-folder="${id}" style="grid-template-columns:repeat(${COLS[(S.folderRows[id] || 2) - 1]},minmax(0,1fr))">
      ${spatialFolderGrid(id, 56)}
    </div>
    <div class="btn" id="removeZone" style="margin:10px 0">⌂ drop a title here to send it back to the home grid</div>
    <div style="display:flex;gap:10px;padding-top:14px;border-top:1px solid var(--line)">
      <div id="emptyFolderBtn" style="border:2px solid var(--line2);color:var(--mut2);font-weight:800;font-size:12.5px;padding:8px 16px;border-radius:9px;cursor:pointer">Empty folder</div>
      <div id="deleteFolderBtn" style="background:#fde8ec;color:var(--red);font-weight:800;font-size:12.5px;padding:9px 16px;border-radius:9px;cursor:pointer">Delete folder</div>
      <div style="align-self:center;font-size:11.5px;color:#cbb694;font-weight:600">deleting returns its titles to the home grid</div>
    </div>
    ${statusBar()}
  </div>`;
}

function statusBar() {
  const n = S.staged.length;
  return `<div class="statusbar">
    <span style="color:var(--red)">${"▮".repeat(Math.min(n, 8)) || "▯"}</span>
    <span>${n} CHANGE${n === 1 ? "" : "S"} STAGED</span>
    <span class="chipbtn" id="undoBtn">↩ UNDO</span>
    <span class="chipbtn" id="redoBtn">↪ REDO</span>
    <span class="chipbtn" id="resetBtn" title="Discard all staged changes (each recoverable with redo)">✕ RESET</span>
    ${S.pendingInject ? `<span class="dot" style="color:var(--red);font-size:10px">NAND INJECT PENDING</span>` : ""}
    <span style="flex:1"></span>
    <span>${S.items.length} TITLES · ${(S.system || []).filter(s => !s.hole).length} SYSTEM · ${folderIds().length} FOLDERS · ${esc(S.version)}</span>
  </div>`;
}

function rulesScreen() {
  const d = ruleDraft, locked = d && d.builtin;
  return `<div class="rules-page">
    <aside class="rules-library"><h2>Sorting presets</h2><p>Define your presets here. Use them from Sort in GRID.</p>
    <button id="newSortPreset">+ New preset</button>
    ${presetLibrary.warning ? `<p role="alert">${esc(presetLibrary.warning)}</p>` : ""}
    ${presetLibrary.presets.map(p => `<button data-select-preset="${esc(p.id)}" class="${d && d.id === p.id ? 'active' : ''}">${esc(p.name)}${p.builtin ? '<small>Built-in</small>' : ''}</button>`).join("")}</aside>
    <section class="rules-editor"><h2>${d ? (locked ? 'Built-in preset' : 'Preset editor') : 'Your sorting, in priority order'}</h2>
    ${d ? `<label>Preset name<input id="sortPresetName" maxlength="80" value="${esc(d.name)}" ${locked ? 'disabled' : ''}></label>
    <p>First criterion takes priority. The next criterion resolves ties. Unknown dates always go last.</p>
    <div class="rules-criteria">${d.criteria.map((c, i) => `<div class="rules-criterion"><strong>${i + 1}</strong>
      <select aria-label="Criterion ${i + 1}" data-criterion="${i}" ${locked ? 'disabled' : ''}>${Object.entries(criterionLabels).map(([key,label]) => `<option value="${key}" ${key === c.field ? 'selected' : ''}>${label}</option>`).join('')}</select>
      <select aria-label="Direction ${i + 1}" data-direction="${i}" ${locked ? 'disabled' : ''}><option value="asc" ${c.direction === 'asc' ? 'selected' : ''}>${c.field === 'release_date' ? 'Oldest first' : 'A \u2192 Z'}</option><option value="desc" ${c.direction === 'desc' ? 'selected' : ''}>${c.field === 'release_date' ? 'Newest first' : 'Z \u2192 A'}</option></select>
      ${locked ? '' : `<button data-rule-up="${i}" aria-label="Move criterion ${i + 1} up" ${i === 0 ? 'disabled' : ''}>&#8593;</button><button data-rule-down="${i}" aria-label="Move criterion ${i + 1} down" ${i === d.criteria.length - 1 ? 'disabled' : ''}>&#8595;</button><button data-rule-remove="${i}" aria-label="Remove criterion ${i + 1}" title="Remove criterion"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14M10 10v6M14 10v6"/></svg></button>`}</div>`).join('')}</div>
    <div class="rules-actions">${locked ? '' : `<button id="addSortCriterion" aria-label="Add criterion" title="Add criterion" ${d.criteria.length >= 3 ? 'disabled' : ''}>+</button><button id="saveSortPreset">Save</button><button id="cancelSortPreset">Cancel</button>`}<button id="duplicateSortPreset">Duplicate</button>${d.id && !locked ? '<button id="deleteSortPreset">Delete Preset</button>' : ''}</div>
    <p role="alert" id="sortPresetError">${esc(ruleError)}</p>
    <p>Save defines this preset without changing your layout. Use Sort in GRID to apply it: HOME sorts each container independently; inside a folder, only that folder is sorted. GRID labels stay unchanged.</p>` : '<p>Create a preset or select one from the library.</p>'}
    </section></div>`;
}

function bindRules() {
  const byId = id => document.getElementById(id);
  document.querySelectorAll('[data-select-preset]').forEach(el => el.onclick = () => selectRule(presetLibrary.presets.find(p => p.id === el.dataset.selectPreset)));
  if (!byId('newSortPreset')) return;
  byId('newSortPreset').onclick = () => selectRule({name: '', criteria: [{field: 'internal_title', direction: 'asc'}]});
  if (!ruleDraft) return;
  byId('sortPresetName').oninput = e => { ruleDraft.name = e.target.value; };
  document.querySelectorAll('[data-criterion]').forEach(el => el.onchange = () => { ruleDraft.criteria[+el.dataset.criterion].field = el.value; render(); });
  document.querySelectorAll('[data-direction]').forEach(el => el.onchange = () => { ruleDraft.criteria[+el.dataset.direction].direction = el.value; });
  for (const [attr, delta] of [['ruleUp', -1], ['ruleDown', 1]]) {
    document.querySelectorAll(`[data-${attr === 'ruleUp' ? 'rule-up' : 'rule-down'}]`).forEach(el => el.onclick = () => {
      const i = +el.dataset[attr], j = i + delta;
      [ruleDraft.criteria[i], ruleDraft.criteria[j]] = [ruleDraft.criteria[j], ruleDraft.criteria[i]]; render();
    });
  }
  document.querySelectorAll('[data-rule-remove]').forEach(el => el.onclick = () => { ruleDraft.criteria.splice(+el.dataset.ruleRemove, 1); render(); });
  if (byId('addSortCriterion')) byId('addSortCriterion').onclick = () => { const field = Object.keys(criterionLabels).find(f => !ruleDraft.criteria.some(c => c.field === f)); if (field) ruleDraft.criteria.push({field, direction: 'asc'}); render(); };
  if (byId('cancelSortPreset')) byId('cancelSortPreset').onclick = () => { ruleDraft = JSON.parse(JSON.stringify(ruleSaved)); ruleError = ''; render(); };
  byId('duplicateSortPreset').onclick = () => { const copy = {name: ruleDraft.name + ' copy', criteria: ruleDraft.criteria}; selectRule(copy); };
  if (byId('saveSortPreset')) byId('saveSortPreset').onclick = async () => {
    const result = await callRaw('save_sort_preset', [ruleDraft]);
    if (result.error) { ruleError = result.error; return render(); }
    presetLibrary = result;
    ruleDraft = JSON.parse(JSON.stringify(result.presets.find(p => p.id === ruleDraft.id) || result.presets[result.presets.length - 1]));
    ruleSaved = JSON.parse(JSON.stringify(ruleDraft)); ruleError = ''; render(); toast('Preset saved');
  };
  if (byId('deleteSortPreset')) byId('deleteSortPreset').onclick = () =>
    confirmModal(`Delete preset ${ruleSaved.name}?`, 'The preset is removed from this computer. Your layout does not change.', 'DELETE', async () => {
      const result = await call('delete_sort_preset', [ruleDraft.id]);
      if (result) { presetLibrary = result; ruleDraft = ruleSaved = null; render(); }
    });
}

// Static v2 preview — only the LIVE PREVIEW gradient follows the chosen theme.
function themesScreen() {
  const cards = THEMES.map(t => `
    <div data-theme="${t.id}" style="display:flex;flex-direction:column;gap:8px;background:var(--card);border:${t.id === P.themeId ? "2.5px solid var(--red)" : "2px solid var(--line)"};border-radius:12px;padding:10px;box-shadow:0 3px 0 rgba(222,206,186,.5);cursor:pointer">
      <div style="width:100%;aspect-ratio:5/3;border-radius:4px;background:linear-gradient(160deg,${t.g[0]},${t.g[2]})"></div>
      <div style="width:72%;align-self:center;aspect-ratio:4/3;border-radius:3px;background:linear-gradient(180deg,#e8e2d2,#d8d0bc);border:1px solid rgba(74,63,53,.12)"></div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:4px">
        <div style="font-size:11.5px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(t.n)}</div>
        <div class="dot" style="font-size:8px;color:#fff;background:${t.id === P.themeId ? "var(--red)" : "transparent"};border-radius:4px;padding:2px 4px">${t.id === P.themeId ? "IN USE" : ""}</div>
      </div>
    </div>`).join("");
  const badges = BADGES.map(b => `
    <div style="width:52px;height:52px;border-radius:10px;background:var(--card);border:2px solid var(--line);display:grid;place-items:center;box-shadow:0 3px 0 rgba(222,206,186,.5);cursor:grab">
      <div style="width:34px;height:34px;border-radius:8px;background:${b.c};display:grid;place-items:center;color:#fff;font-weight:900;font-size:16px;box-shadow:inset 0 -5px 8px rgba(0,0,0,.2)">${b.m}</div>
    </div>`).join("");
  return `<div style="flex:1;min-height:0;display:flex;flex-direction:column;padding:20px 26px;gap:16px;max-width:940px;overflow:auto">
    <div>
      <div style="font-weight:900;font-size:17px">Themes</div>
      <div style="font-size:12.5px;color:var(--mut);font-weight:600">themes installed on the SD card. The live preview follows your pick</div>
    </div>
    <div style="display:grid;grid-template-columns:repeat(6,1fr);gap:14px">${cards}</div>
    <div style="border-top:1px solid var(--line);padding-top:16px">
      <div style="display:flex;align-items:baseline;gap:10px">
        <div style="font-weight:900;font-size:17px">Badges · 24 owned</div>
        <div style="font-size:12.5px;color:var(--mut);font-weight:600">badges take up home-grid slots. Drag them straight into the grid</div>
      </div>
      <div style="display:flex;gap:12px;margin-top:14px">
        ${badges}
        <div style="width:52px;height:52px;border-radius:10px;border:2px dashed var(--line2);display:grid;place-items:center;color:#cbb694;font-size:12px;font-weight:800">+16</div>
      </div>
    </div>
    <div style="margin-top:auto;display:flex;align-items:center;gap:10px;background:#faecd4;border:1px solid var(--line2);border-radius:12px;padding:12px 18px;font-size:12.5px;font-weight:700;color:#7a6a58">
      <span class="dot" style="font-size:12px;color:var(--mut2)">NOTE</span>
      3DSort can't install new themes or badges. It arranges the ones already on your card.
    </div>
  </div>`;
}

function fmtGB(bytes) { return (bytes / 1e9).toFixed(1); }

function syncScreen() {
  const hist = S.history.map(h => `
    <div class="card" style="display:flex;align-items:center;gap:12px">
      <div style="width:10px;height:10px;flex:none;border-radius:50%;background:${h.kind === "auto" ? "#7ac70c" : "#00a0e9"}"></div>
      <div style="flex:1;min-width:0">
        <div style="font-weight:800;font-size:13.5px">${h.kind === "auto" ? "Backup created (auto)" : "Backup created"}</div>
        <div style="font-size:11.5px;color:var(--mut);font-weight:700">${esc(h.note)} · ${esc(h.file)}</div>
      </div>
      <div class="dot" style="font-size:10px;color:var(--mut);white-space:nowrap">${esc(h.when)}</div>
      <div class="chipbtn" data-restore="${h.id}" style="border-width:1.5px;border-radius:8px;padding:5px 12px;font-size:11.5px;font-weight:800;color:#7a6a58">Restore</div>
    </div>`).join("");
  const n = S.staged.length, sd = S.sd;
  const cap = sd.total_bytes != null ? `${Math.round(sd.total_bytes / 1e9)}GB` : "";
  const usage = sd.total_bytes != null ? `
    <div style="width:100%">
      <div style="height:8px;border-radius:4px;background:var(--line);overflow:hidden"><div style="width:${Math.round(sd.used_bytes / sd.total_bytes * 100)}%;height:100%;background:linear-gradient(90deg,var(--red),#ffb400)"></div></div>
      <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--mut);font-weight:700;margin-top:6px"><span>${fmtGB(sd.used_bytes)} GB used</span><span>${sd.free_blocks.toLocaleString("en-US")} blocks free</span></div>
    </div>` : "";
  return `<div style="flex:1;min-height:0;display:flex;gap:20px;padding:20px 26px;max-width:940px;overflow:auto">
    <div style="width:330px;flex:none;display:flex;flex-direction:column;gap:14px">
      <div class="card" style="display:flex;flex-direction:column;align-items:center;gap:12px;padding:22px">
        <div style="width:74px;height:92px;background:linear-gradient(160deg,#4a5a6b,#2b3440);border-radius:6px 14px 6px 6px;position:relative;box-shadow:0 6px 14px rgba(74,63,53,.25)">
          <div style="position:absolute;top:10px;left:8px;right:8px;height:20px;border-radius:3px;background:#c9a227;opacity:.85"></div>
          <div class="dot" style="position:absolute;bottom:12px;left:0;right:0;text-align:center;font-size:9px;color:#fff">${cap}</div>
        </div>
        <div style="text-align:center">
          <div style="font-weight:900;font-size:15px">${sd.root ? `SDHC card · ${esc(sd.root)}` : "SD not found"}</div>
          <div style="font-size:12px;color:var(--mut);font-weight:700">${sd.region ? `<span style="color:#5f9e17">●</span> mounted · ${esc(sd.region)} HOME menu` : "insert the console's SD card"}</div>
          ${sd.regionChoices > 1 ? `<div class="chipbtn" id="changeRegionBtn" style="margin-top:8px;border-width:1.5px;border-radius:8px;padding:5px 12px;font-size:11.5px;font-weight:800">Change region…</div>` : ""}
        </div>
        ${usage}
      </div>
      ${recoveryPanel()}
      ${S.launcherError ? `<div style="display:flex;gap:8px;background:#fde8ec;border:1px solid var(--red);border-radius:10px;padding:10px 12px;font-size:11.5px;font-weight:700;color:var(--red);line-height:1.45"><span class="dot">!</span> ${esc(S.launcherError)}</div>` : ""}
      <div class="btn" id="importBtn">⇣ Import layout from SD</div>
      <div class="btn" id="backupBtn">⛉ Back up current layout</div>
      <div style="display:flex;gap:8px">
        <div class="btn" id="exportLayoutBtn" style="flex:1" title="Save the layout on screen to a file, to rebuild it on another console">⇪ ${BTN_EXPORT_FILE}</div>
        <div class="btn" id="importLayoutBtn" style="flex:1" title="Rebuild a layout from a file on this card. Staged: nothing is written until WRITE">⇣ ${BTN_IMPORT_FILE}</div>
      </div>
      <div class="btn primary" id="writeBtn2">${n ? `WRITE ${n} STAGED CHANGE${n === 1 ? "" : "S"} ▸` : "NOTHING STAGED"}</div>
      <div style="display:flex;gap:8px;background:#eef7e2;border:1px solid #b7d894;border-radius:10px;padding:10px 12px;font-size:11.5px;font-weight:700;color:#3d6b12;line-height:1.45">
        <span class="dot">✓</span> ${esc(GM9_SCRIPT_ON_CARD)}
      </div>
      <div style="display:flex;gap:8px;background:#faecd4;border:1px solid var(--line2);border-radius:10px;padding:10px 12px;font-size:11.5px;font-weight:700;color:var(--mut2);line-height:1.45">
        <span class="dot">!</span> A backup is taken automatically before every write. Eject the card safely before putting it back in the console.
      </div>
    </div>
    <div style="flex:1;min-width:0;display:flex;flex-direction:column">
      ${S.pendingInject ? `
      <div class="card" style="border:2px solid var(--red);margin-bottom:14px;display:flex;flex-direction:column;gap:10px">
        <div style="font-weight:900;font-size:14px;color:var(--red)">NAND inject pending · ${esc(S.pendingInject.when)}</div>
        <div style="font-size:12.5px;font-weight:700;color:#7a6a58;line-height:1.6">
          The system layout was written to the SD card, but the console NAND still has the old one.<br>
          1. Put the SD card back in the console and boot GodMode9.<br>
          2. Run the script 3DSort_inject (HOME button, then Scripts...).<br>
          3. Do NOT boot the HOME menu before the script finishes.<br>
          4. Put the SD card back in the PC and press ${esc(BTN_VERIFY_INJECT)}.
        </div>
        <div style="display:flex;gap:10px">
          <div class="btn primary" id="verifyInjectBtn" style="padding:8px 16px;font-size:12.5px;border-radius:9px">${esc(BTN_VERIFY_INJECT)}</div>
          <div class="btn" id="confirmInjectBtn" style="padding:8px 16px;font-size:12.5px;border-radius:9px" title="Skip verification. Only if you are sure the script ran">Mark as done</div>
          <div class="btn" id="cancelInjectBtn" style="padding:8px 16px;font-size:12.5px;border-radius:9px;margin-left:auto" title="Discard the pending system changes">${BTN_CANCEL_INJECT}</div>
        </div>
      </div>` : ""}
      <div style="font-weight:900;font-size:17px;margin-bottom:4px">History</div>
      <div style="font-size:12.5px;color:var(--mut);font-weight:600;margin-bottom:14px">every import, backup and write. Restore any point</div>
      <div style="display:flex;flex-direction:column;gap:8px;overflow:auto">${hist || '<div style="color:var(--mut);font-size:13px">no backups yet</div>'}</div>
    </div>
  </div>`;
}

// ---- guidance content (single source) ---------------------------------------
// Button labels live here because instruction text refers to them by name. A
// literal in prose plus a different literal on the button is how the wizard grew
// a "press Verify below" under a button that said DONE.
const BTN_IMPORT = "Import layout from SD";
const BTN_EXPORT_FILE = "Export to file";
const BTN_IMPORT_FILE = "Import from file";
const BTN_CANCEL_INJECT = "Cancel inject";
const BTN_VERIFY_INJECT = "Verify";
const BTN_WIZ_VERIFY = "I RAN IT, VERIFY";

const GM9_ENTER = "Power the console off. Hold START while turning it on. That boots GodMode9 instead of the HOME menu.";
const GM9_RUN_SCRIPT = "In GodMode9, press the HOME button, choose Scripts..., pick the script and follow the prompts on screen.";
const GM9_DUMP_WHAT = "3DSort_dump copies the HOME menu system save, movable.sed and boot9.bin to the 3DSort folder on the SD card. Those are what this app reads. Run it before the first import, and again before every system layout edit.";
// app.py::_publish_dump_script writes the script on every import and every
// write, so it is always on the card already. Users kept hunting for a file to
// download, so this is stated wherever the dump is asked for, from one const.
const GM9_SCRIPT_ON_CARD = "3DSort already put the script on your SD card, in the gm9/scripts folder. There is nothing to download or copy: it is refreshed every time this app reads the card.";

// The INSTRUCTIONS tab and the setup guide render THIS array, so the two can
// never drift apart.
const INSTRUCTION_PAGES = [
  { title: "What you need",
    body: "A 3DS with custom firmware (Luma3DS) and GodMode9 installed, plus the console's SD card in this PC. This app does not install custom firmware. If your console does not have it yet, follow the 3ds.hacks.guide site first." },
  { title: "Entering GodMode9", body: GM9_ENTER },
  { title: "Running a script", body: GM9_RUN_SCRIPT },
  { title: "The dump script (3DSort_dump)",
    body: GM9_DUMP_WHAT + `<br><br><b>${GM9_SCRIPT_ON_CARD}</b><br><br>After it runs, put the card back in the PC and press ${BTN_IMPORT} on the SYNC tab.` },
  { title: "The inject script (3DSort_inject)",
    body: "Moving system apps, folders or the Game Card tile changes the console NAND, which this app never touches directly. Writing publishes a payload to the SD card and the SYNC tab shows a pending banner. Run 3DSort_inject in GodMode9 to apply it.<br><br>The script checks three things before writing: the payload is intact, the console NAND still matches the dump, and the copy is bit perfect. If any check fails the script aborts and nothing is written.<br><br>Do not boot the HOME menu between writing on the PC and running the inject. Booting it changes the NAND and the second check aborts on purpose." },
  { title: "If something goes wrong",
    body: `<b>movable.sed does not match this SD card</b>: if this console has never used this card, boot the HOME menu once with the card inserted so the console creates its data folder, then press ${BTN_IMPORT} on the SYNC tab. Otherwise the keys are from an older console state: run 3DSort_dump again and import.<br><br><b>The system apps are not draggable</b>: the card has no HOME menu save dumped for this console yet. Run 3DSort_dump on the console it belongs to, then press ${BTN_IMPORT} on the SYNC tab.<br><br><b>The inject aborted</b>: nothing was harmed. Run 3DSort_dump again, press ${BTN_IMPORT} on the SYNC tab, redo the system changes (or restore the auto backup from the SYNC tab) and write again.<br><br><b>A title still looks gift wrapped</b>: that is console side state. Open it once and it goes away.` },
];

// INSTRUCTIONS tab only: the setup guide above is about the first dump.
const LAYOUT_TRANSFER_PAGE = { title: "Copying a layout to another console",
  body: `Both consoles need custom firmware and GodMode9. Open each card in 3DSort once first, so the scripts are on it.<br><br>
    1. On the new console, install the games and NDS forwarders you want placed. The import only arranges what is installed. You can install more later and import again.<br>
    2. On the old console, run 3DSort_dump. Put its card in the PC, press ${BTN_IMPORT}, then ${BTN_EXPORT_FILE} on the SYNC tab.<br>
    3. On the new console, run 3DSort_dump and power off. From here until step 6 is done, do not boot its HOME menu.<br>
    4. Put the new console's card in the PC, press ${BTN_IMPORT}, then ${BTN_IMPORT_FILE}, and pick the file. Read the report.<br>
    5. Check the layout in GRID, then press WRITE.<br>
    6. If the SYNC tab shows a pending inject, run 3DSort_inject on the new console. Otherwise there is nothing to inject.<br>
    7. Boot the HOME menu and check the folders and their titles.<br><br>
    <b>The inject stops at line 7, sha does not match</b>: usually the HOME menu booted after the dump. Nothing was written to the NAND. Run 3DSort_dump again, press ${BTN_CANCEL_INJECT} on the SYNC tab, then repeat from step 4.<br><br>
    <b>What is not copied</b>: badges, themes, save data and the games themselves. Badges already placed on the new console keep their cells.` };

const insCard = (title, body) => `<div class="card" style="display:flex;flex-direction:column;gap:7px">
  <div style="font-weight:900;font-size:14px">${title}</div>
  <div style="font-size:12.5px;font-weight:700;color:#7a6a58;line-height:1.6">${body}</div>
</div>`;

function instructionsScreen() {
  return `<div style="flex:1;min-height:0;display:flex;flex-direction:column;padding:20px 26px;gap:10px;max-width:760px;overflow:auto">
    <div style="font-weight:900;font-size:17px">Instructions</div>
    <div style="font-size:12.5px;color:var(--mut);font-weight:600;margin-bottom:6px">how to get the console data in and out. Keep this tab for reference</div>
    ${INSTRUCTION_PAGES.map(p => insCard(p.title, p.body)).join("")}
    ${insCard(LAYOUT_TRANSFER_PAGE.title, LAYOUT_TRANSFER_PAGE.body)}
  </div>`;
}

function settingsScreen() {
  return `<div style="flex:1;min-height:0;display:flex;flex-direction:column;padding:20px 26px;gap:10px;max-width:640px;overflow:auto">
    <div style="font-weight:900;font-size:17px;margin-bottom:6px">Settings</div>
    <div class="card setrow">
      <div><div style="font-weight:800;font-size:13.5px">SD card drive</div><div style="font-size:11.5px;color:var(--mut);font-weight:700">where your console's card is mounted</div></div>
      <div class="chipbtn" id="sdDriveChip" style="position:relative;border-width:1.5px;border-radius:8px;padding:6px 14px;font-size:12.5px;font-weight:800">${esc(S.sd.root || "not found")} <span style="color:var(--mut)">▾</span>
        ${P.driveMenu ? `<div class="menu">${(P.drives || []).map(d =>
          `<div data-drive="${esc(d.root)}">${esc(d.root)}${d.current ? ' <span style="color:var(--red)">●</span>' : ""}</div>`).join("")
          || '<div style="color:var(--mut);cursor:default">no 3DS card found</div>'}</div>` : ""}
      </div>
    </div>
    <div class="card setrow">
      <div><div style="font-weight:800;font-size:13.5px">Backup folder</div><div style="font-size:11.5px;color:var(--mut);font-weight:700">${esc(S.backups_dir || "")}</div></div>
      <div class="chipbtn" id="backupChange" style="border-width:1.5px;border-radius:8px;padding:6px 14px;font-size:12.5px;font-weight:800">Change…</div>
    </div>
    <div class="card setrow">
      <div><div style="font-weight:800;font-size:13.5px">Auto-backup before every write</div><div style="font-size:11.5px;color:var(--mut);font-weight:700">keeps the last 20 backups</div></div>
      <div class="toggle on" id="autoBackupToggle"><div></div></div>
    </div>
    <div class="card setrow">
      <div><div style="font-weight:800;font-size:13.5px">Confirm before writing to SD</div><div style="font-size:11.5px;color:var(--mut);font-weight:700">shows a summary of staged changes first</div></div>
      <div class="toggle on" id="confirmToggle"><div></div></div>
    </div>
    <div class="card setrow">
      <div><div style="font-weight:800;font-size:13.5px">Icon labels in the grid</div><div style="font-size:11.5px;color:var(--mut);font-weight:700">show titles under every icon</div></div>
      <div class="toggle ${P.showLabels ? "on" : ""}" id="labelsToggle"><div></div></div>
    </div>
    <div class="card setrow">
      <div><div style="font-weight:800;font-size:13.5px">Install updates automatically</div><div style="font-size:11.5px;color:var(--mut);font-weight:700">when off, a notice offers each new version on startup</div></div>
      <div class="toggle ${S.updateMode === "auto" ? "on" : ""}" id="autoUpdateToggle"><div></div></div>
    </div>
    <div class="card setrow">
      <div><div style="font-weight:800;font-size:13.5px">Setup guide</div><div style="font-size:11.5px;color:var(--mut);font-weight:700">how to dump the console data, step by step</div></div>
      <div class="chipbtn" id="setupGuideBtn" style="border-width:1.5px;border-radius:8px;padding:6px 14px;font-size:12.5px;font-weight:800">Open…</div>
    </div>
    <div class="dot" style="margin-top:auto;display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--mut);padding-top:12px;border-top:1px solid var(--line)">
      <span>3DSORT ${esc(S.version)}</span>
      <span class="chipbtn" id="checkUpdates" style="padding:5px 10px;background:var(--card)">CHECK FOR UPDATES</span>
    </div>
  </div>`;
}

function writeModal() {
  const list = S.staged.slice(-8).map(s => `<div style="font-size:12.5px;font-weight:700;color:#7a6a58;background:#faecd4;border-radius:8px;padding:7px 12px">${esc(s)}</div>`).join("");
  const nand = S.launcherDirty ? `<div style="font-size:11.5px;color:var(--red);font-weight:700;background:#fde8ec;border-radius:8px;padding:8px 12px">This includes system layout changes. After writing, run the 3DSort_inject script in GodMode9 BEFORE booting the HOME menu (see the SYNC tab).</div>` : "";
  return `<div class="modal-bg" id="modalBg"><div class="modal">
    <div style="font-weight:900;font-size:16px">Write ${S.staged.length} staged changes to SD?</div>
    <div style="display:flex;flex-direction:column;gap:5px;max-height:180px;overflow:auto">${list}</div>
    ${nand}
    <div style="font-size:11.5px;color:var(--mut);font-weight:700">A backup will be taken first.</div>
    <div id="writeError" style="display:none"></div>
    <div style="display:flex;gap:10px;justify-content:flex-end">
      <div class="btn" id="cancelWrite" style="padding:8px 16px;font-size:12.5px;border-radius:9px">Cancel</div>
      <div class="btn primary" id="confirmWrite" style="padding:9px 18px;font-size:12.5px;border-radius:9px">WRITE ▸</div>
    </div>
  </div></div>`;
}

// Blocking: the console must not boot the HOME menu before the inject runs,
// or gate 2 of the GM9 script aborts and a fresh dump is needed.
function postWriteWarning() {
  const $ = id => document.getElementById(id);
  $("modal").innerHTML = `<div class="modal-bg"><div class="modal">
    <div style="font-weight:900;font-size:16px;color:var(--red)">Do not boot the HOME menu yet</div>
    <div style="font-size:12.5px;color:#7a6a58;font-weight:700;line-height:1.5">The SD card is written, but the system layout still has to be injected into the console NAND.</div>
    <div style="font-size:12.5px;font-weight:800;background:#faecd4;border-radius:8px;padding:10px 12px;line-height:1.6">
      1. Put the SD card back in the console.<br>
      2. ${esc(GM9_ENTER)}<br>
      3. ${esc(GM9_RUN_SCRIPT)} Choose 3DSort_inject.<br>
      4. Back here, press ${esc(BTN_VERIFY_INJECT)} on the SYNC tab.
    </div>
    <div style="font-size:11.5px;color:var(--red);font-weight:700">If the HOME menu boots first, the inject aborts on its safety gate and you will need a fresh 3DSort_dump.</div>
    <div style="display:flex;justify-content:flex-end">
      <div class="btn primary" id="pwOk" style="padding:9px 18px;font-size:12.5px;border-radius:9px">I UNDERSTAND</div>
    </div>
  </div></div>`;
  $("pwOk").onclick = () => {
    $("modal").innerHTML = "";
    P.tab = "SYNC"; P.openFolder = null; savePrefs(); render();
  };
}

// ---- events -------------------------------------------------------------------
function bind() {
  const $ = id => document.getElementById(id);
  document.querySelectorAll("[data-tab]").forEach(el => el.onclick = () => {
    const go = () => { if (P.tab === "RULES") { ruleDraft = JSON.parse(JSON.stringify(ruleSaved)); ruleError = ""; } P.tab = el.dataset.tab; P.openFolder = null; savePrefs(); render(); };
    P.tab === "RULES" ? confirmDiscardRule(go) : go();
  });
  $("gearBtn").onclick = () => { P.tab = "SETTINGS"; render(); };
  const openWrite = () => {
    if (!S.staged.length) return toast("Nothing staged to write");
    $("modal").innerHTML = writeModal();
    $("cancelWrite").onclick = () => ($("modal").innerHTML = "");
    $("modalBg").onclick = e => { if (e.target.id === "modalBg") $("modal").innerHTML = ""; };
    $("confirmWrite").onclick = async () => {
      $("confirmWrite").textContent = "WRITING…";
      const r = await callRaw("write_sd");
      if (r && r.error) {   // stays on screen: a toast here already cost console trips
        const e = $("writeError");
        e.style.display = "block";
        e.innerHTML = `<div style="font-size:12.5px;font-weight:800;color:var(--red);background:#fde8ec;border:1.5px solid var(--red);border-radius:8px;padding:10px 12px;line-height:1.5">Write failed: ${esc(r.error)}</div>`;
        $("confirmWrite").textContent = "RETRY ▸";
        return;
      }
      S = r;
      $("modal").innerHTML = "";
      render();
      if (S.pendingInject) postWriteWarning();
      else toast("Written to SD ✓");
    };
  };
  $("writeBtn").onclick = openWrite;
  if ($("writeBtn2")) $("writeBtn2").onclick = openWrite;
  if ($("undoBtn")) $("undoBtn").onclick = () => refresh("undo");
  if ($("redoBtn")) $("redoBtn").onclick = () => refresh("redo");
  if ($("resetBtn")) $("resetBtn").onclick = () => {
    if (!S.staged.length) return toast("Nothing staged");
    refresh("reset_staging").then(r => { if (r) toast("All staged changes discarded. Redo recovers them"); });
  };
  if ($("importBtn")) $("importBtn").onclick = async () => { if (await refresh("import_sd")) toast("Layout imported from SD"); };
  if ($("backupBtn")) $("backupBtn").onclick = async () => { if (await refresh("backup_manual")) toast("Backup saved"); };
  if ($("exportLayoutBtn")) $("exportLayoutBtn").onclick = async () => {
    const r = await refresh("export_layout");
    if (r && r.layoutExported) toast(`Layout saved: ${r.layoutExported.path}`);
  };
  if ($("importLayoutBtn")) $("importLayoutBtn").onclick = async () => {
    const r = await refresh("import_layout");
    if (r && r.layoutImport) layoutImportReport(r.layoutImport);
  };
  // reuses the wizard screen rather than duplicating it as a modal, so the
  // choice is presented in exactly one place
  if ($("changeRegionBtn")) $("changeRegionBtn").onclick = () => {
    wizChrome(true, "HOME MENU REGION");
    renderWizard("pick_region", null);
  };
  if ($("prevPage")) $("prevPage").onclick = () => { P.page = Math.max(1, P.page - 1); savePrefs(); render(); };
  if ($("nextPage")) $("nextPage").onclick = () => { P.page++; savePrefs(); render(); };
  if ($("viewSeg")) $("viewSeg").querySelectorAll("[data-rows]").forEach(el => el.onclick = () => { P.viewRows = +el.dataset.rows; savePrefs(); render(); });
  if ($("sizeSeg")) $("sizeSeg").querySelectorAll("[data-size]").forEach(el => el.onclick = () => { P.iconSize = el.dataset.size; savePrefs(); render(); });
  if ($("sortChip")) $("sortChip").onclick = e => {
    if (P.openFolder !== null && (!S.spatialWritable || S.recovery || S.layoutErrors?.length)) return;
    const preset = e.target.dataset && e.target.dataset.preset;
    if (preset) {
      P.sortMenu = false;
      P.sortMode = e.target.textContent;
      savePrefs();
      refresh("sort_preset", P.openFolder === null ? [preset, P.viewRows] : [preset, rowsOf(P.openFolder), P.openFolder]).then(r => { if (r) toast(P.openFolder === null ? "Sorted and compacted (staged)" : "Folder sorted and compacted (staged)"); });
    } else { P.sortMenu = !P.sortMenu; render(); }
  };
  if ($("closeFolder")) $("closeFolder").onclick = () => { P.openFolder = null; render(); };
  if ($("closeFolderX")) $("closeFolderX").onclick = () => { P.openFolder = null; render(); };
  const needsDump = () => toast("Needs a system save dump. See the SYNC tab");
  if ($("newFolderBtn")) $("newFolderBtn").onclick = () => {
    // The icon picker only appears when the card has an editable badge collection.
    const withIcon = hasBadges() && S.badges.writable;
    let icon = null;
    $("modal").innerHTML = `<div class="modal-bg" id="modalBg"><div class="modal" ${withIcon ? 'style="width:520px"' : ""}>
      <div style="font-weight:900;font-size:16px">New folder</div>
      <div style="font-size:12.5px;color:var(--mut);font-weight:700">Name it now or keep the default. The folder stays staged until you write.</div>
      <input id="newFolderName" maxlength="16" placeholder="New folder" style="font-size:14px;font-weight:800;font-family:inherit;color:var(--ink);background:#faecd4;border:1px solid var(--line2);border-radius:9px;padding:10px 12px;outline:none">
      ${withIcon ? `<div style="font-size:12.5px;color:var(--mut);font-weight:700">Icon (optional): a badge from your collection, or the first letter of the name.</div>${badgePickList("data-new-folder-icon", null, "No icon", "N")}` : ""}
      <div style="display:flex;gap:10px;justify-content:flex-end">
        <div class="btn" id="cancelNewFolder" style="padding:8px 16px;font-size:12.5px;border-radius:9px">Cancel</div>
        <div class="btn primary" id="confirmNewFolder" style="padding:9px 18px;font-size:12.5px;border-radius:9px">Save</div>
      </div>
    </div></div>`;
    const inp = $("newFolderName");
    inp.focus();
    inp.oninput = () => { const l = document.querySelector(".pick-none"); if (l) l.textContent = (inp.value.trim()[0] || "N").toUpperCase(); };
    document.querySelectorAll("[data-new-folder-icon]").forEach(el => el.onclick = () => {
      icon = el.dataset.newFolderIcon === "none" ? null : +el.dataset.newFolderIcon;
      document.querySelectorAll("[data-new-folder-icon]").forEach(x => x.classList.toggle("chosen", x === el));
    });
    if (withIcon) loadBadgeImages();
    const save = () => {
      const name = inp.value.trim();
      $("modal").innerHTML = "";
      refresh("folder_create", [name || null, icon]).then(r => { if (r) toast(icon === null ? "Folder created (staged)" : "Folder created with its icon (staged)"); });
    };
    inp.onkeydown = e => { if (e.key === "Enter") save(); };
    $("cancelNewFolder").onclick = () => ($("modal").innerHTML = "");
    $("modalBg").onclick = e => { if (e.target.id === "modalBg") $("modal").innerHTML = ""; };
    $("confirmNewFolder").onclick = save;
  };
  if ($("folderNameInput")) {
    const inp = $("folderNameInput");
    inp.onkeydown = e => { if (e.key === "Enter") inp.blur(); };
    inp.onblur = () => {
      const name = inp.value.trim();
      if (name && name !== fname(P.openFolder))
        refresh("folder_rename", [P.openFolder, name]).then(r => { if (r) toast("Folder renamed (staged)"); });
      else render();
    };
  }
  if ($("emptyFolderBtn")) $("emptyFolderBtn").onclick = () => {
    if (!S.launcherWritable) return needsDump();
    refresh("folder_empty", [P.openFolder, P.viewRows]).then(r => { if (r) toast("Folder emptied (staged)"); });
  };
  if ($("deleteFolderBtn")) $("deleteFolderBtn").onclick = () => {
    if (!S.launcherWritable) return needsDump();
    const id = P.openFolder, n = folderMembers(id).length;
    $("modal").innerHTML = `<div class="modal-bg" id="modalBg"><div class="modal">
      <div style="font-weight:900;font-size:16px">Delete folder ${esc(fname(id))}?</div>
      <div style="font-size:12.5px;color:var(--mut);font-weight:700">Its ${n} title${n === 1 ? "" : "s"} will return to the home grid. The change stays staged until you write.</div>
      <div style="display:flex;gap:10px;justify-content:flex-end">
        <div class="btn" id="cancelDelete" style="padding:8px 16px;font-size:12.5px;border-radius:9px">Cancel</div>
        <div class="btn primary" id="confirmDelete" style="padding:9px 18px;font-size:12.5px;border-radius:9px">DELETE</div>
      </div>
    </div></div>`;
    $("cancelDelete").onclick = () => ($("modal").innerHTML = "");
    $("modalBg").onclick = e => { if (e.target.id === "modalBg") $("modal").innerHTML = ""; };
    $("confirmDelete").onclick = async () => {
      $("modal").innerHTML = "";
      P.openFolder = null;
      if (await refresh("folder_delete", [id, P.viewRows])) toast("Folder deleted (staged)");
    };
  };
  if ($("verifyInjectBtn")) $("verifyInjectBtn").onclick = () =>
    refresh("verify_inject").then(() => { if (S && !S.pendingInject) toast("Inject confirmed ✓"); });
  if ($("confirmInjectBtn")) $("confirmInjectBtn").onclick = () =>
    refresh("confirm_inject").then(r => { if (r) toast("Marked as done. Re-dump before the next system edit"); });
  if ($("cancelInjectBtn")) $("cancelInjectBtn").onclick = () => {
    $("modal").innerHTML = `<div class="modal-bg" id="modalBg"><div class="modal">
      <div style="font-weight:900;font-size:16px">Cancel the pending inject?</div>
      <div style="font-size:12.5px;color:var(--mut);font-weight:700;line-height:1.5">The system changes published to the SD card will be discarded. Game layout changes already written stay in place. You will need a fresh 3DSort_dump before the next system edit.</div>
      <div style="font-size:12.5px;color:var(--red);font-weight:700">If you already ran 3DSort_inject on the console, press ${esc(BTN_VERIFY_INJECT)} instead.</div>
      <div style="display:flex;gap:10px;justify-content:flex-end">
        <div class="btn" id="keepInject" style="padding:8px 16px;font-size:12.5px;border-radius:9px">Keep it</div>
        <div class="btn primary" id="doCancelInject" style="padding:9px 18px;font-size:12.5px;border-radius:9px">CANCEL INJECT</div>
      </div>
    </div></div>`;
    $("keepInject").onclick = () => ($("modal").innerHTML = "");
    $("modalBg").onclick = e => { if (e.target.id === "modalBg") $("modal").innerHTML = ""; };
    $("doCancelInject").onclick = async () => {
      $("modal").innerHTML = "";
      if (await refresh("cancel_inject")) toast("Inject cancelled. System changes discarded");
    };
  };
  document.querySelectorAll("[data-restore]").forEach(el => el.onclick = async () => {
    await refresh("restore_backup", [el.dataset.restore]);
    toast("Backup restored (staged state reset)");
  });

  bindRules();

  // THEMES (preview v2)
  document.querySelectorAll("[data-theme]").forEach(el => el.onclick = () => {
    P.themeId = el.dataset.theme; savePrefs(); render();
  });

  // SETTINGS
  if ($("setupGuideBtn")) $("setupGuideBtn").onclick = () => renderGuide(1);
  if ($("sdDriveChip")) $("sdDriveChip").onclick = async e => {
    const root = e.target.dataset && e.target.dataset.drive;
    if (root) {
      P.driveMenu = false; P.drives = null;
      const st = await call("set_sd_root", [root]);
      if (st) { S = st; render(); toast("SD drive: " + root); } else render();
    } else if (P.driveMenu) { P.driveMenu = false; render(); }
    else {
      const r = await call("list_drives");
      if (!r) return;
      P.drives = r.drives; P.driveMenu = true; render();
    }
  };
  if ($("backupChange")) $("backupChange").onclick = async () => {
    const before = S.backups_dir;
    const st = await call("pick_backups_dir");  // native folder dialog on the backend
    if (st) {
      S = st; render();
      if (S.backups_dir !== before) toast("Backup folder changed");
    }
  };
  if ($("autoBackupToggle")) $("autoBackupToggle").onclick = () => toast("Always on (safety rule)");
  if ($("confirmToggle")) $("confirmToggle").onclick = () => toast("Always on (safety rule)");
  if ($("labelsToggle")) $("labelsToggle").onclick = () => { P.showLabels = !P.showLabels; savePrefs(); render(); };
  if ($("checkUpdates")) $("checkUpdates").onclick = () => checkUpdates(false);
  if ($("autoUpdateToggle")) $("autoUpdateToggle").onclick = async () => {
    const r = await call("set_update_mode", [S.updateMode === "auto" ? "manual" : "auto"]);
    if (r) { S.updateMode = r.updateMode; render(); }
  };

  // Selection follows console cell order (down a column, then across).
  syncSelection();
  const selectable = new Set(selectableTitles().map(i => i.key));
  document.querySelectorAll('#grid .item[data-ekey]').forEach(el => {
    if (!selectable.has(el.dataset.ekey)) return;
    el.onclick = e => selectTitle(el.dataset.ekey, e);
    el.tabIndex = 0;
    el.onkeydown = e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); selectTitle(el.dataset.ekey, e); } };
  });
  paintSelection();
  document.querySelectorAll("[data-folder-tile]").forEach(el => {
    el.onclick = () => { P.openFolder = +el.dataset.folderTile; render(); };
  });
  const dragKind = () => P.dragKey === "cart" ? "cart" : P.dragKey.split(":")[0];
  document.querySelectorAll(".item[data-ekey]").forEach(el => {
    el.ondragstart = e => {
      P.dragKey = el.dataset.ekey;
      if (selectable.has(P.dragKey)) {
        if (!P.selectedKeys.includes(P.dragKey)) { P.selectedKeys = [P.dragKey]; P.selectionAnchor = P.dragKey; }
        P.dragKeys = [...P.selectedKeys];
        paintSelection();
      } else P.dragKeys = [];
      e.dataTransfer.setData(DRAG_MIME, P.dragKey);
      e.dataTransfer.effectAllowed = "move";
      setTimeout(() => document.querySelectorAll('.item[data-ekey]').forEach(tile => {
        if (tile === el || P.dragKeys.includes(tile.dataset.ekey)) tile.classList.add('dragging');
      })); // after the browser captures the drag ghost
    };
    el.ondragend = () => {
      document.querySelectorAll('.dragging').forEach(tile => tile.classList.remove('dragging'));
      P.dragKeys = [];
      if (P.dragKey !== null) { P.dragKey = null; render(); } // cancelled: restore the order from S
    };
  });
  const grid = document.getElementById("grid");
  if (grid) {
    const clearMarks = () => grid.querySelectorAll(".drop-into,.swap-with,.move-here,.badge-area").forEach(x =>
      x.classList.remove("drop-into", "swap-with", "move-here", "badge-area"));
    // Edge-scroll while dragging (issue #2). dragover stops firing while the
    // pointer sits still, so the scroll runs on a rAF loop keyed off the last
    // known Y. The loop exits when the drag is over: P.dragKey is nulled on
    // drop even when dragend never fires (drop re-renders the source node
    // away), and isConnected catches this grid being replaced by a render.
    let edgeY = null; // null = loop not running
    const edgeScroll = () => {
      if (P.dragKey === null || !grid.isConnected) { edgeY = null; return; }
      const EDGE = 60; // px hot zone at top/bottom; max speed EDGE/3 px per frame
      const r = grid.getBoundingClientRect();
      if (edgeY < r.top + EDGE) grid.scrollTop -= (r.top + EDGE - edgeY) / 3;
      else if (edgeY > r.bottom - EDGE) grid.scrollTop += (edgeY - r.bottom + EDGE) / 3;
      requestAnimationFrame(edgeScroll);
    };
    grid.ondragover = e => {
      if (P.dragKey === null) return;
      e.preventDefault();
      if (edgeY === null) requestAnimationFrame(edgeScroll);
      edgeY = e.clientY;
      clearMarks();
      const t = e.target.closest(".item");
      if (!t || t.classList.contains("dragging")) return;
      const k = dragKind();
      if (t.dataset.empty !== undefined) {
        t.classList.add("move-here");
        if (k === "b" || k === "collection") markBadgeArea(grid, P.dragKey, +t.dataset.cell);
      } else if (t.dataset.folderTile !== undefined && (k === "g" || k === "n" || k === "b" || k === "collection")) {
        t.classList.add("drop-into");                  // title over a folder = move it inside
      } else if (t.dataset.ekey !== undefined && k !== "collection") {       // any pair of tiles = swap places
        if (P.dragKeys.length < 2 || selectable.has(t.dataset.ekey)) t.classList.add("swap-with");
      }                                                // pinned tile/placeholder: invalid target
    };
    grid.ondrop = e => {
      e.preventDefault();
      if (P.dragKey === null) return;
      const key = P.dragKey;
      P.dragKey = null;
      const keys = P.dragKeys; P.dragKeys = [];
      if (keys.length > 1) {
        const target = e.target.closest('.item');
        if (!target || keys.includes(target.dataset.ekey)) { render(); return; }
        if (target.dataset.folderTile !== undefined) refresh('move_games', [keys, +target.dataset.folderTile]);
        else if (target.dataset.empty !== undefined) refresh('move_games', [keys, +target.dataset.container, +target.dataset.cell]);
        else if (selectable.has(target.dataset.ekey)) refresh('move_games', [keys, currentContainer(), null, target.dataset.ekey]);
        else { render(); toast('Drop the selected titles onto a game, folder or empty cell'); }
        return;
      }
      const empty = grid.querySelector(".move-here");
      if (empty) {
        if (key.startsWith("collection:")) refresh("place_badge", [+key.split(":")[1], +empty.dataset.container, +empty.dataset.cell, gridRows()]).then(r => { if (r) toast("Badge placed (staged)"); });
        else refresh("move_to_position", [key, +empty.dataset.container, +empty.dataset.cell, gridRows()]);
        return;
      }
      const into = grid.querySelector(".drop-into");
      const swap = grid.querySelector(".swap-with");
      if (into && key.startsWith("collection:")) refresh("place_badge_in_folder", [+key.split(":")[1], +into.dataset.folderTile, P.viewRows]).then(r => { if (r) toast("Badge placed inside the folder (staged)"); });
      else if (into) refresh("set_folder", [key, +into.dataset.folderTile, P.viewRows]).then(r => { if (r) toast("Moved into folder (staged)"); });
      else if (swap) refresh("swap_items", [key, swap.dataset.ekey]);
    };
  }
  const rz = document.getElementById("removeZone");
  if (rz) {
    rz.ondragover = e => { e.preventDefault(); rz.classList.add("dragover"); };
    rz.ondragleave = () => rz.classList.remove("dragover");
    rz.ondrop = e => {
      e.preventDefault();
      if (P.dragKey === null) return;
      const key = P.dragKey;
      P.dragKey = null;
      const keys = P.dragKeys; P.dragKeys = [];
      if (keys.length > 1) { refresh('move_games', [keys, -1]); return; }
      refresh("set_folder", [key, -1, P.viewRows]).then(r => { if (r) toast("Sent back to home grid (staged)"); });
    };
  }
}

// ---- setup screens ----------------------------------------------------------
// Two separate render paths on purpose. renderWizard DOES the setup and only
// exists when the app cannot open; renderGuide READS the same material and has
// no action buttons at all. They used to be one function with `review ? a : b`
// scattered through labels, body and handlers, which is how instruction text
// ended up naming a button the other mode had renamed.
// Both run with S === null possible, so renderTop/bind must not be called.
function wizChrome(on, label) {
  document.getElementById("writeBtn").style.display = on ? "none" : "";
  document.getElementById("gearBtn").style.display = on ? "none" : "";
  if (on) {
    document.getElementById("tabs").innerHTML = `<div class="tab on">${esc(label)}</div>`;
    document.getElementById("sdinfo").textContent = label;
  }
}

function wizCard(title, sub, body, buttons) {
  return `<div style="flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:26px;overflow:auto">
    <div class="card" style="max-width:560px;display:flex;flex-direction:column;gap:12px">
      <div style="font-weight:900;font-size:18px">${title}</div>
      <div style="font-size:12.5px;color:var(--mut);font-weight:700;line-height:1.5">${sub}</div>
      ${body}
      <div style="display:flex;gap:10px;justify-content:flex-end;align-items:center">${buttons}</div>
    </div>
  </div>`;
}

const wizDetail = d => d
  ? `<div style="font-size:11px;color:var(--mut);font-weight:700;line-height:1.45;border-top:1px solid var(--line);padding-top:9px">${esc(d)}</div>`
  : "";
const wizSteps = body => `<div style="font-size:12.5px;font-weight:800;background:#faecd4;border-radius:8px;padding:11px 13px;line-height:1.7">${body}</div>`;
const guideLink = '<div class="chipbtn" id="wizGuide" style="margin-right:auto;padding:6px 12px;font-size:12px;font-weight:800">Read the guide</div>';

// ---- the guide: reading only, no backend, no actions ------------------------
function renderGuide(page) {
  const $ = id => document.getElementById(id);
  const total = INSTRUCTION_PAGES.length;
  P.guidePage = Math.min(Math.max(page, 1), total);
  const p = INSTRUCTION_PAGES[P.guidePage - 1];
  wizChrome(true, "SETUP GUIDE");
  const dim = n => n ? "" : "opacity:.4;pointer-events:none;";
  $("screen").innerHTML = `<div style="flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:26px;overflow:auto">
    <div class="card" style="max-width:600px;width:100%;display:flex;flex-direction:column;gap:12px">
      <div style="font-size:11.5px;font-weight:800;color:var(--red)">${P.guidePage} OF ${total}</div>
      <div style="font-weight:900;font-size:18px">${esc(p.title)}</div>
      <div style="font-size:12.5px;font-weight:700;color:#7a6a58;line-height:1.6;min-height:150px">${p.body}</div>
      <div style="display:flex;gap:10px;align-items:center;border-top:1px solid var(--line);padding-top:12px">
        <div class="chipbtn" id="guidePrev" style="padding:7px 14px;font-size:12.5px;font-weight:800;${dim(P.guidePage > 1)}">‹ Back</div>
        <div class="chipbtn" id="guideNext" style="padding:7px 14px;font-size:12.5px;font-weight:800;${dim(P.guidePage < total)}">Next ›</div>
        <div class="btn primary" id="guideClose" style="margin-left:auto;padding:8px 18px;font-size:12.5px;border-radius:9px">CLOSE</div>
      </div>
    </div>
  </div>`;
  $("guidePrev").onclick = () => renderGuide(P.guidePage - 1);
  $("guideNext").onclick = () => renderGuide(P.guidePage + 1);
  $("guideClose").onclick = () => {
    P.guidePage = 1;
    if (S) { wizChrome(false); render(); }   // came from the app
    else wizAdvance();                       // came from the wizard: re-check
  };
}

// ---- the wizard: doing the setup, one screen per stage ----------------------
// Only ever shown when the app cannot open. No modes: the stage picks the
// screen, and each screen owns its own buttons.
async function renderWizard(stage, detail) {
  const $ = id => document.getElementById(id);
  wizChrome(true, "FIRST-RUN SETUP");

  if (stage === "no_keys" || stage === "stale_keys") {
    const stale = stage === "stale_keys"
      ? `<div style="font-size:12px;color:var(--red);font-weight:800;background:#fde8ec;border-radius:8px;padding:9px 12px;line-height:1.5">The keys on the card are from an older console state, so they cannot read it. Run 3DSort_dump again to replace them.</div>` : "";
    $("screen").innerHTML = wizCard("Dump your console data",
      "3DSort needs the console's own keys and HOME menu save. A GodMode9 script does that for you.",
      `${stale}<div style="font-size:12.5px;font-weight:800;color:#3d6b12;background:#eef7e2;border:1.5px solid #b7d894;border-radius:8px;padding:10px 12px;line-height:1.5">✓ ${esc(GM9_SCRIPT_ON_CARD)}</div>
       ${wizSteps(`1. Put the SD card back in the console.<br>
        2. ${esc(GM9_ENTER)}<br>
        3. ${esc(GM9_RUN_SCRIPT)} Choose 3DSort_dump.<br>
        4. Put the SD card back in this PC and press ${esc(BTN_WIZ_VERIFY)} below.`)}
       <div style="font-size:11.5px;color:var(--mut);font-weight:700;line-height:1.5">${esc(GM9_DUMP_WHAT)}</div>
       ${wizDetail(detail)}`,
      `${guideLink}<div class="btn primary" id="wizVerify" style="padding:9px 18px;font-size:12.5px;border-radius:9px">${esc(BTN_WIZ_VERIFY)}</div>`);
    $("wizVerify").onclick = () => wizAdvance();

  } else if (stage === "error") {
    $("screen").innerHTML = wizCard("3DSort could not read the SD card",
      "The card was found, but something failed while reading it. This is not a normal setup step.",
      `${wizDetail(detail) || '<div style="font-size:12px;color:var(--mut);font-weight:700">No further detail was reported.</div>'}
       <div style="font-size:12px;color:var(--mut);font-weight:700;line-height:1.5">Check that the card is fully inserted and try again. If it keeps failing, run 3DSort_dump on the console to refresh the console data.</div>`,
      `${guideLink}<div class="btn primary" id="wizRetry" style="padding:9px 18px;font-size:12.5px;border-radius:9px">TRY AGAIN</div>`);
    $("wizRetry").onclick = () => wizAdvance();

  } else if (stage === "pick_region") {
    // A region-changed console (CTRTransfer) leaves the pre-change layout on the
    // card beside the live one. The app ranks them by last write, but that is a
    // suggestion: the counts are on screen so the user recognises their own
    // library rather than trusting a heuristic.
    const r = await callRaw("region_candidates") || { candidates: [] };
    const rows = (r.candidates || []).map(c => `
      <div class="card" data-region="${esc(c.region)}" style="display:flex;align-items:center;gap:12px;cursor:pointer;border:${c.suggested ? "2px solid var(--red)" : "1.5px solid var(--line)"}">
        <div style="flex:1;min-width:0">
          <div style="font-weight:900;font-size:14px">${esc(c.region)}${c.suggested ? ` <span style="color:var(--red);font-size:11px">SUGGESTED</span>` : ""}</div>
          <div style="font-size:11.5px;color:var(--mut);font-weight:700">${c.error
            ? esc("could not be read: " + c.error)
            : `${c.games} game${c.games === 1 ? "" : "s"} · ${c.folders} folder${c.folders === 1 ? "" : "s"}`}</div>
        </div>
        <div class="dot" style="font-size:10px;color:var(--mut);white-space:nowrap">last used<br>${esc(c.lastUsed)}</div>
        <div class="btn primary" style="padding:7px 14px;font-size:12px;border-radius:9px">USE ${esc(c.region)}</div>
      </div>`).join("");
    $("screen").innerHTML = wizCard("Two HOME menu layouts on this card",
      "This console's region was changed, so the layout from before the change is still on the card. Only one of them is the one the console uses.",
      `<div style="display:flex;flex-direction:column;gap:8px">${rows}</div>
       <div style="font-size:11.5px;color:var(--mut);font-weight:700;line-height:1.5">The suggested one was written most recently, which is almost always the live one. Pick the one that looks like your library. 3DSort only ever writes to the one you pick; the other is left untouched.</div>
       ${wizDetail(detail)}`,
      `${guideLink}`);
    document.querySelectorAll("[data-region]").forEach(el => el.onclick = async () => {
      // the backend refuses a switch that would silently drop staged edits and
      // answers with needsConfirm; it refuses outright when a payload is waiting
      let res = await callRaw("set_region", [el.dataset.region]);
      if (res && res.needsConfirm &&
          confirm(res.error + "\n\nDiscard them and switch?")) {
        res = await callRaw("set_region", [el.dataset.region, true]);
      }
      if (res && !res.error) { S = res; wizChrome(false); return render(); }
      if (res && res.error) return toast(res.error);
      wizAdvance();
    });

  } else {   // no_sd, and anything unrecognised: ask for the card
    const r = await callRaw("list_drives");
    const drives = (r && r.drives) || [];
    const list = drives.map(d => `<div class="chipbtn" data-wizdrive="${esc(d.root)}" style="border-width:1.5px;border-radius:8px;padding:9px 14px;font-size:13px;font-weight:800">${esc(d.root)}</div>`).join("")
      || `<div style="font-size:12.5px;color:var(--mut);font-weight:700;line-height:1.5">No SD card with a Nintendo 3DS folder was found. Insert the card, then press Rescan.</div>`;
    $("screen").innerHTML = wizCard("Welcome to 3DSort",
      "Rearrange your console's HOME menu from the PC. First, point the app at your console's SD card.",
      `<div style="display:flex;flex-direction:column;gap:8px">${list}</div>
       <div style="font-size:11.5px;color:var(--mut);font-weight:700;line-height:1.5">Your console needs custom firmware (Luma3DS) with GodMode9 installed. 3DSort does not install it.</div>
       ${wizDetail(detail)}`,
      `${guideLink}<div class="chipbtn" id="wizRescan" style="padding:8px 14px;font-size:12.5px;font-weight:800">Rescan</div>`);
    document.querySelectorAll("[data-wizdrive]").forEach(el => el.onclick = async () => {
      // set_sd_root returns the FULL state on success (app.py), so use it
      // instead of asking again. On failure, move to the screen for whatever is
      // missing: an error here used to strand the user on this screen, with the
      // screen that explains the fix one step away.
      const res = await callRaw("set_sd_root", [el.dataset.wizdrive]);
      if (res && !res.error) { S = res; wizChrome(false); return render(); }
      wizAdvance();
    });
    $("wizRescan").onclick = () => wizAdvance();
  }
  const g = $("wizGuide");
  if (g) g.onclick = () => renderGuide(1);
}

async function wizAdvance() {
  const setup = await callRaw("get_setup_state") || { stage: "error", detail: "backend unreachable" };
  if (setup.stage === "ready") return enterApp();
  renderWizard(setup.stage, setup.detail);
}

// ---- updates ----------------------------------------------------------------
// Non-modal corner notice: fades out on its own, hover pauses the fade.
let upd = null;  // last check_update result
function updateNote(msg, buttons, fade) {
  const el = document.getElementById("updateNote");
  if (!msg) { el.innerHTML = ""; return; }
  el.innerHTML = `<div class="upnote${fade ? " fade" : ""}" role="status">
    <div class="uphead"><span class="uptext">${esc(msg)}</span>${buttons ? '<button id="upClose" aria-label="Dismiss">×</button>' : ""}</div>
    ${buttons ? `<div class="upbtns">${buttons}</div>` : ""}
    <div id="upNotes" class="upnotes hidden">${esc((upd && upd.notes) || "")}</div>
  </div>`;
  const card = el.firstElementChild;
  card.onanimationend = () => updateNote("");
  const $ = id => document.getElementById(id);
  if ($("upClose")) $("upClose").onclick = () => updateNote("");
  if ($("upGo")) $("upGo").onclick = runUpdate;
  if ($("upRestart")) $("upRestart").onclick = installUpdate;
  if ($("upLog")) $("upLog").onclick = () => {
    card.classList.remove("fade");  // reading the changelog keeps the notice up
    $("upNotes").classList.toggle("hidden");
  };
}

async function checkUpdates(startup) {
  const r = await callRaw("check_update");
  if (!r || r.error) { if (!startup) toast((r && r.error) || "Update check failed"); return; }
  upd = r;
  if (!r.newer) { if (!startup) toast(`You're on the latest version (${r.current})`); return; }
  if (startup && S.updateMode === "auto" && r.canInstall && !S.staged.length) return runUpdate();
  updateNote(`3DSort ${r.latest} is available`,
    '<button id="upGo">Update</button><button id="upLog">Changelog</button>', true);
}

async function runUpdate() {
  if (!upd.canInstall) return call("open_release_page");  // source runs, read-only installs
  if (!await call("start_update")) return;
  const poll = async () => {
    const st = await callRaw("update_status");
    if (st && st.state === "downloading") {
      updateNote(`Downloading ${upd.latest}… ${Math.round(st.progress * 100)}%`, "", false);
      return setTimeout(poll, 500);
    }
    if (!st || st.state !== "ready") { updateNote(""); return toast((st && st.error) || "Update failed"); }
    if (S && S.staged.length) {
      return updateNote(`${upd.latest} is ready. Write or discard the staged changes, then restart`,
        '<button id="upRestart">Restart</button>', false);
    }
    installUpdate();
  };
  poll();
}

async function installUpdate() {
  updateNote(`Restarting into ${upd.latest}…`, "", false);
  if (!await call("install_update")) updateNote(`${upd.latest} is ready`, '<button id="upRestart">Restart</button>', false);
}

// ---- boot -------------------------------------------------------------------
async function enterApp() {
  presetLibrary = await call("list_sort_presets") || {presets: [], warning: "Preset library unavailable"};
  S = await call("get_state");
  if (!S) return;
  wizChrome(false);
  render();
  // --serve is dev/tests: no network on startup there; Settings still checks.
  if (!window.SERVE_MODE) checkUpdates(true);
}

async function boot() {
  // In the native window app.js runs BEFORE pywebview injects window.pywebview,
  // and the page is served by pywebview's own HTTP server, which has no /api
  // route: falling through to fetch there gets a 405 and the app renders
  // nothing. window.pywebview may still be undefined at this point and the user
  // agent is plain Edge, so neither tells us where we are. What does: --serve
  // sets this flag in the HTML it generates. Everything else waits for the
  // pywebview bridge.
  if (!window.SERVE_MODE && !(window.pywebview && window.pywebview.api)) {
    window.addEventListener("pywebviewready", boot, { once: true });
    return;
  }
  const forced = new URLSearchParams(location.search).get("wizard"); // UI-test hook
  if (forced) return renderWizard(forced, "(forced for UI tests)");
  wizAdvance();
}
boot();
