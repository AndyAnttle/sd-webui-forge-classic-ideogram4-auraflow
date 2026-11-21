// MOSS Studio - Layout editor for MOSS-Image, rendered inside the generation area.
// Data channel: one hidden textbox (#moss_studio_state_t2i|i2i) carrying an OFFICIAL
// MOSS-Image Layout draft (width/height/bbox_coord_space:"abs"/bbox_format:"xyxy"/summary/items).
// The Python side compiles it with the official OpenMOSS compiler; nothing here invents a format.
// compile/decompile are ports of the upstream sd_forge_json_builder ones (namespaced), so the same
// code is exercised by the Node round-trip test against the official Python compiler.
//
// Canvas model follows ideogram4_studio, deliberately:
//  * the stage size is CSS aspect-ratio only - it is NEVER measured in pixels, so the studio
//    works inside a collapsed accordion (clientWidth is 0 there);
//  * boxes are positioned in % of the draft resolution;
//  * drag on empty canvas draws a box, click selects, 8 handles resize, Delete removes,
//    double-click opens the inline editor; the list and the canvas highlight the same item.
(function () {
    "use strict";

    const LABELS = ["object", "character", "text"];
    const CANVAS_TYPES = ["single", "multi_panel", "collage"];
    const ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
    // per-label colors: same three hues the model format distinguishes, kept readable on any theme
    const LABEL_COLOR = { object: "#60a5fa", character: "#34d399", text: "#fbbf24" };

    const q = (sel, root) => (root || document).querySelector(sel);
    const qAll = (sel, root) => Array.from((root || document).querySelectorAll(sel));
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    const round16 = (v) => Math.max(16, Math.round(v / 16) * 16);
    const hexRgba = (hex, a) => {
        const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
        if (!m) return "rgba(96,165,250," + a + ")";
        const n = parseInt(m[1], 16);
        return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
    };

    function setStudioState(tab, obj) {
        const tb = q(`#moss_studio_state_${tab} textarea`) || q(`#moss_studio_state_${tab} input`);
        if (!tb) return false;
        tb.value = JSON.stringify(obj);
        tb.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
    }

    function genSize(tab) {
        const ids = tab === "i2i" ? ["#img2img_width", "#img2img_height"] : ["#txt2img_width", "#txt2img_height"];
        const get = (id) => { const el = q(id + " input") || q(id); const v = parseInt(el?.value); return Number.isFinite(v) && v > 0 ? v : 0; };
        return { w: get(ids[0]) || 1024, h: get(ids[1]) || 1024 };
    }
    function setGenSize(tab, w, h) {
        // the studio resolution IS the generation size; the tab sliders keep the truth
        const ok1 = setTabField(tab, "width", w);
        const ok2 = setTabField(tab, "height", h);
        return ok1 && ok2;
    }
    function setTabField(tab, name, value) {
        const base = tab === "i2i" ? "img2img" : "txt2img";
        const el = q(`#${base}_${name} input`) || q(`#${base}_${name}`);
        if (!el) return false;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        if (setter) setter.call(el, String(value)); else el.value = String(value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
    }
    // Gradio (Svelte) dropdowns filter on input; the reliable path is type, wait for the
    // filtered list, then click the exact option. Same approach as Ideogram4 Studio.
    function setTabDropdown(tab, name, value, cb) {
        const block = q(`#${tab === "i2i" ? "img2img" : "txt2img"}_${name}`);
        const inp = block && (block.querySelector("input") || block.querySelector("textarea"));
        if (!inp) { if (cb) cb(false); return; }
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        inp.focus();
        inp.dispatchEvent(new Event("focus", { bubbles: true }));
        if (setter) setter.call(inp, String(value)); else inp.value = String(value);
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        const attempt = (left) => {
            const opts = qAll('[role="option"]', block);
            let target = null;
            for (const o of opts) {
                const t = (o.textContent || "").trim();
                if (t === String(value)) { target = o; break; }
                if (!target && t.toLowerCase().includes(String(value).toLowerCase())) target = o;
            }
            if (target) {
                ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach(t =>
                    target.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true })));
                inp.blur(); if (cb) cb(true);
            } else if (left > 0) setTimeout(() => attempt(left - 1), 200);
            else { inp.blur(); if (cb) cb(false); }
        };
        setTimeout(() => attempt(8), 150);
    }

    function bootStudio(tab) {
        const host = q(`#moss_studio_canvas_${tab}`);
        if (!host || host.querySelector(":scope > .ms")) return;
        const ms = window.mossStudio;
        if (!ms || typeof ms.compile !== "function" || typeof ms.decompile !== "function") return;
        const compilePrompt = ms.compile, decompilePrompt = ms.decompile;
        const LS_KEY = "moss_studio_" + tab;

        // ---------------------------------------------------------------- state (official draft + studio-only keys)
        let state = {
            width: 1024, height: 1024,
            bbox_coord_space: "abs", bbox_format: "xyxy",
            summary: { caption: "", canvas: "single" },
            items: [],
        };
        // studio-only: which items are switched off (by item id, so deleting one cannot re-enable
        // another), and the label shown on the boxes
        let disabledIds = new Set();
        let showLabels = true;
        let restored = false;
        try {
            const saved = JSON.parse(localStorage.getItem(LS_KEY) || "null");
            if (saved && Array.isArray(saved.items)) {
                state = Object.assign(state, saved);
                restored = true;
            }
        } catch { }
        if (!Array.isArray(state.items)) state.items = [];

        // first run: the studio follows the tab's current size. Once it has been configured it
        // keeps its own choice, and any change there is written back into the tab sliders.
        const g0 = genSize(tab);
        if (!restored) { state.width = g0.w; state.height = g0.h; }
        if (!state.width || !state.height) { state.width = g0.w; state.height = g0.h; }

        let nextId = 1;
        const nid = () => (nextId++);
        // An older build keyed items with "_id" and stored the off-state as INDEXES. Normalize
        // the ids FIRST: the index mapping below reads them, so doing it the other way round
        // silently loses which boxes the user had switched off.
        for (const it of state.items) {
            if (it.id === undefined && it._id !== undefined) it.id = it._id;
            delete it._id;                       // do not keep the legacy key alive
            if (typeof it.id !== "number" || it.id < 1) it.id = 0;
            if (it.id >= nextId) nextId = it.id + 1;
        }
        for (const it of state.items) if (!it.id) it.id = nid();
        if (restored) {
            const st = state.studio || {};
            showLabels = st.showLabels !== false;
            if (Array.isArray(st.disabledIds)) disabledIds = new Set(st.disabledIds);
            else if (Array.isArray(st.disabled))
                disabledIds = new Set(st.disabled.map(i => (state.items[i] || {}).id).filter(x => x));
        }
        delete state.studio;                     // UI state never belongs to the draft

        let selected = null;                     // item id
        let newType = "object";                  // what a drawn / added box becomes

        const on = (it) => !disabledIds.has(it.id);
        const byId = (id) => state.items.find(it => it.id === id) || null;

        const newItem = (label, bbox) => ({
            id: nid(), label,
            caption: "", text: "",
            bbox: bbox || defaultBox(),
            tags: [], palette: [],
        });
        function defaultBox() {
            const m = Math.round(Math.min(state.width, state.height) * 0.1);
            const s = Math.round(Math.min(state.width, state.height) * 0.3);
            return [m, m, Math.min(state.width, m + s), Math.min(state.height, m + s)];
        }

        // ---------------------------------------------------------------- undo
        const history = [], future = [];
        let lastSnapshot = null;
        const snap = () => JSON.stringify({ state, disabledIds: [...disabledIds], showLabels });
        function commit() {
            const s = snap();
            if (s === lastSnapshot) return;
            if (lastSnapshot !== null) history.push(lastSnapshot);
            if (history.length > 80) history.shift();
            lastSnapshot = s; future.length = 0;
            push();
        }
        function restore(s) {
            const d = JSON.parse(s);
            state = d.state; disabledIds = new Set(d.disabledIds); showLabels = d.showLabels;
            if (selected !== null && !byId(selected)) selected = null;
            lastSnapshot = snap(); renderAll(); push();
        }
        function undo() { if (history.length) { const s = history.pop(); future.push(snap()); restore(s); } }
        function redo() { if (future.length) { const s = future.pop(); history.push(snap()); restore(s); } }

        // ---------------------------------------------------------------- output (the data channel)
        let pushTimer = null;
        function push() { clearTimeout(pushTimer); pushTimer = setTimeout(doPush, 150); }
        // The Python side reads "studio.disabled" as INDICES into items, so indices are
        // recomputed here from ids - the UI never stores them by position. The SAME block goes
        // into the state channel, save/open and localStorage: a file written by "save" must be
        // readable by "open", and ids alone are useless after a load (ids get regenerated).
        function studioBlock() {
            return { disabled: state.items.map((it, i) => on(it) ? -1 : i).filter(i => i >= 0),
                     disabledIds: [...disabledIds], showLabels };
        }
        function doPush() {
            const out = {
                width: state.width, height: state.height,
                bbox_coord_space: "abs", bbox_format: "xyxy",
                summary: cleanSummary(),
                items: state.items.map(cleanItem),
                studio: studioBlock(),
            };
            setStudioState(tab, out);
            try { localStorage.setItem(LS_KEY, JSON.stringify(Object.assign({}, state, { studio: studioBlock() }))); } catch { }
            updateStatus(); updateCounts();
        }
        function cleanSummary() {
            const s = { caption: String(state.summary.caption || "") };
            const meta = splitList(state.summary.meta); if (meta.length) s.meta = meta;
            const pal = splitList(state.summary.palette); if (pal.length) s.palette = pal;
            if (state.summary.canvas && state.summary.canvas !== "single") s.canvas = state.summary.canvas;
            return s;
        }
        function cleanItem(it) {
            // no invented fallback here: the official compiler requires a nonempty caption on
            // EVERY item, text items included (compiler.py fields(..., required={"label","caption",
            // "bbox"})). Inventing one would silently change what the model is told, so an empty
            // description is surfaced in the UI instead (the row shows ms-miss, the status line
            // quotes the compiler).
            const o = { label: it.label, caption: String(it.caption || ""), bbox: it.bbox.map(v => Math.round(v)) };
            if (it.label === "text" || it.text) o.text = it.text;
            const tags = splitList(it.tags); if (tags.length) o.tags = tags;
            const pal = splitList(it.palette); if (pal.length) o.palette = pal;
            return o;
        }
        const splitList = (v) => (Array.isArray(v) ? v : String(v || "").split(","))
            .map(x => String(x).trim()).filter(Boolean);

        // ---------------------------------------------------------------- status line
        function compiledDraft() {
            const d = {
                width: state.width, height: state.height, bbox_coord_space: "abs", bbox_format: "xyxy",
                summary: cleanSummary(), items: state.items.filter(on).map(cleanItem),
            };
            return compilePrompt(d);
        }
        function setStatus(msg, cls) {
            const el = q("#ms-status", host);
            if (el) { el.textContent = msg; el.className = "ms-status " + (cls || ""); }
        }
        function updateStatus() {
            const n = state.items.filter(on).length;
            if (!n) { setStatus("no active boxes - the normal prompt is used", "warn"); return; }
            try {
                const out = compiledDraft();
                setStatus(`layout ok: ${n} box(es), ${state.width}x${state.height}, prompt ${out.length} chars`, "ok");
            } catch (e) {
                setStatus(`layout invalid: ${e.message}`, "bad");
            }
        }
        function updateCounts() {
            const el = q("#ms-count", host);
            if (el) el.textContent = `${state.items.filter(on).length}/${state.items.length} active`;
        }

        // ---------------------------------------------------------------- DOM helpers
        function h(tag, attrs = {}, children = []) {
            const el = document.createElement(tag);
            for (const [k, v] of Object.entries(attrs)) {
                if (k === "class") el.className = v;
                else if (k === "dataset") Object.assign(el.dataset, { ...v });
                else if (k === "value" || k === "checked" || k === "hidden") el[k] = v;
                else if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
                else el.setAttribute(k, v);
            }
            for (const c of [].concat(children)) {
                if (c === null || c === undefined) continue;
                el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
            }
            return el;
        }
        const growables = new Set();
        let growObs = null;
        function autoGrow(el) {
            if (!el || el.tagName !== "TEXTAREA") return;
            el.style.height = "auto";
            const cs = (typeof getComputedStyle === "function") ? getComputedStyle(el) : null;
            const bt = cs ? (parseFloat(cs.borderTopWidth) || 0) : 0;
            const bb = cs ? (parseFloat(cs.borderBottomWidth) || 0) : 0;
            el.style.height = `${(el.scrollHeight || 0) + bt + bb}px`;
        }
        function addGrowable(el) {
            if (growables.has(el)) return;
            growables.add(el);
            if (!growObs && typeof ResizeObserver === "function") growObs = new ResizeObserver(() => growables.forEach(autoGrow));
            if (growObs) growObs.observe(el);
            autoGrow(el);
        }
        function pruneGrowables() {
            for (const el of growables) {
                if (el.isConnected) continue;
                if (growObs) growObs.unobserve(el);
                growables.delete(el);
            }
        }

        // ---------------------------------------------------------------- layout
        // The stage never measures itself: CSS aspect-ratio gives it the draft's proportions and
        // boxes are placed in %. That is what makes it survive the collapsed accordion, where the
        // container width is 0 at mount time.
        host.innerHTML = `
<div class="ms">
  <div class="ms-bar">
    <button class="ms-ic on" data-act="newtype" id="ms-nt" title="type of a new box - click to switch">▢ obj</button>
    <button class="ms-ic" data-act="add" title="add a box in the middle">+ box</button>
    <span class="ms-div"></span>
    <button class="ms-ic" data-act="undo" title="Undo (Ctrl+Z)">&#8630;</button>
    <button class="ms-ic" data-act="redo" title="Redo (Ctrl+Shift+Z / Ctrl+Y)">&#8631;</button>
    <span class="ms-div"></span>
    <button class="ms-txt" data-act="settings" title="write the model card sampling defaults into the normal controls">card settings</button>
    <button class="ms-txt" data-act="copy" title="put the compiled layout prompt into the prompt box">use as prompt</button>
    <button class="ms-txt" data-act="loadprompt" title="rebuild boxes from a layout prompt already in the prompt box">import prompt</button>
    <button class="ms-txt" data-act="labels" title="show or hide the tags on boxes">labels</button>
    <span class="ms-div"></span>
    <button class="ms-txt" data-act="save" title="download the editable draft">save</button>
    <button class="ms-txt" data-act="open" title="load a draft file">open</button>
    <span class="ms-spacer"></span>
    <span class="ms-count" id="ms-count"></span>
  </div>
  <div class="ms-main">
    <div class="ms-stage-col">
      <div class="ms-row">
        <button class="ms-txt" id="ms-res-btn">1024×1024</button>
        <input type="number" id="ms-w" min="16" step="16" class="ms-num" title="width, written into the generation width">
        <input type="number" id="ms-h" min="16" step="16" class="ms-num" title="height, written into the generation height">
        <button class="ms-ic" id="ms-res-swap" title="swap width and height">&#8646;</button>
        <span class="ms-aspects" id="ms-aspects">${ASPECT_RATIOS.map(r => `<button class="ms-achip" data-ratio="${r}">${r}</button>`).join("")}</span>
      </div>
      <div class="ms-stage" id="ms-stage" tabindex="0">
        <div class="ms-grid"></div>
        <div class="ms-world" id="ms-world"></div>
      </div>
      <div class="ms-hint">Drag on canvas — draw a box · click — select · double-click — edit text · handles — resize · Delete — remove · W/H also write into the generation size</div>
      <div class="ms-status" id="ms-status"></div>
    </div>
    <div class="ms-side">
      <div class="ms-card">
        <div class="ms-cardhead">Summary</div>
        <label class="ms-f">caption<textarea id="ms-sum-cap" rows="2" placeholder="whole-image description"></textarea></label>
        <label class="ms-f">meta<textarea id="ms-sum-meta" rows="1" placeholder="style / medium, comma separated"></textarea></label>
        <label class="ms-f">palette<input type="text" id="ms-sum-pal" placeholder="#RRGGBB, ..."></label>
        <div class="ms-row">${CANVAS_TYPES.map(t => `<label class="ms-r"><input type="radio" name="ms-canvas-${tab}" value="${t}"> ${t}</label>`).join("")}</div>
      </div>
      <div class="ms-card ms-list-card">
        <div class="ms-cardhead">Boxes <span class="ms-count" id="ms-list-count"></span></div>
        <div id="ms-list" class="ms-list"></div>
      </div>
    </div>
  </div>
  <input type="file" id="ms-file" accept=".json,application/json" hidden>
</div>`;

        const stage = q("#ms-stage", host);
        const world = q("#ms-world", host);

        // ---------------------------------------------------------------- resolution
        const wIn = q("#ms-w", host), hIn = q("#ms-h", host), resBtn = q("#ms-res-btn", host);
        function syncRes() {
            // CSS drives the stage proportions - no measuring, no fit step
            stage.style.aspectRatio = `${state.width} / ${state.height}`;
            resBtn.textContent = `${state.width}×${state.height}`;
            if (document.activeElement !== wIn) wIn.value = state.width;
            if (document.activeElement !== hIn) hIn.value = state.height;
            markAspectChip();
            updateStatus();
        }
        function markAspectChip() {
            const want = (state.width / state.height).toFixed(3);
            for (const b of qAll("#ms-aspects .ms-achip", host))
                b.classList.toggle("on", (parseFloat(b.dataset.ratio) || 0).toFixed(3) === want);
        }
        function applyRes(w, hh) {
            state.width = round16(parseInt(w, 10) || 1024);
            state.height = round16(parseInt(hh, 10) || 1024);
            // keep existing coordinates inside the new frame
            for (const it of state.items) {
                it.bbox = [clamp(it.bbox[0], 0, state.width - 16), clamp(it.bbox[1], 0, state.height - 16),
                           clamp(it.bbox[2], 16, state.width), clamp(it.bbox[3], 16, state.height)];
            }
            // the canvas resolution IS the generation size - write it into the tab sliders.
            // Their own change-listener compares values first, so this cannot loop.
            setGenSize(tab, state.width, state.height);
            syncRes(); commit(); renderBoxes();
        }
        wIn.addEventListener("change", () => applyRes(wIn.value, hIn.value));
        hIn.addEventListener("change", () => applyRes(wIn.value, hIn.value));
        // same swap control as the reference studio: portrait<->landscape keeps the boxes'
        // relative layout mirrored along the swapped axis
        q("#ms-res-swap", host).addEventListener("click", () => {
            // transpose the frame: x runs along the old height, y mirrors along the old width,
            // so every box stays inside the new frame and keeps its relative arrangement
            const W = state.width, H = state.height;
            if (W === H) return;
            state.items.forEach(it => {
                const [x1, y1, x2, y2] = it.bbox;
                it.bbox = [y1, W - x2, y2, W - x1];
            });
            applyRes(H, W);
        });
        host.addEventListener("click", (ev) => {
            const chip = ev.target.closest ? ev.target.closest(".ms-achip") : null;
            if (!chip) return;
            const [a, b] = String(chip.dataset.ratio).split(":").map(Number);
            if (!(a > 0 && b > 0)) return;
            const area = state.width * state.height;         // keep the current pixel budget
            const w = round16(Math.sqrt(area * (a / b)));
            applyRes(w, round16(w * b / a));
        });
        // generation size -> canvas follows it (and the studio never fights the user's typing)
        for (const id of (tab === "i2i" ? ["#img2img_width", "#img2img_height"] : ["#txt2img_width", "#txt2img_height"])) {
            const el = q(id + " input") || q(id);
            if (!el) continue;
            el.addEventListener("change", () => {
                const g = genSize(tab);
                if (g.w !== state.width || g.h !== state.height) applyRes(g.w, g.h);
            });
        }

        // ---------------------------------------------------------------- canvas: boxes
        const boxRefs = new Map();
        function styleOf(it) {
            const c = LABEL_COLOR[it.label] || LABEL_COLOR.object;
            return `--c:${c};--fill:${hexRgba(c, .16)};`;
        }
        function place(el, it) {
            const [x1, y1, x2, y2] = it.bbox;
            el.style.cssText = styleOf(it) +
                `left:${(x1 / state.width) * 100}%;top:${(y1 / state.height) * 100}%;` +
                `width:${((x2 - x1) / state.width) * 100}%;height:${((y2 - y1) / state.height) * 100}%;`;
        }
        function createBox(it) {
            const el = h("div", { class: "ms-box" + (it.id === selected ? " sel" : "") + (on(it) ? "" : " muted"), dataset: { box: String(it.id) } });
            place(el, it);
            if (showLabels) {
                const snippet = it.label === "text" ? (it.text || "text") : (it.caption || it.label);
                const idx = state.items.indexOf(it) + 1;
                el.appendChild(h("span", { class: "ms-tag", style: `background:${hexRgba(LABEL_COLOR[it.label], .88)}` },
                    [h("b", { class: "tagn" }, [String(idx)]), h("span", { class: "tagt" }, [" " + String(snippet).slice(0, 40)])]));
            }
            if (it.id === selected) {
                for (const dir of ["nw", "n", "ne", "e", "se", "s", "sw", "w"]) {
                    const hd = h("i", { class: "ms-h h-" + dir, dataset: { handle: dir } });
                    hd.addEventListener("pointerdown", (ev) => { if (ev.button === 0) startResize(it, dir, ev); });
                    el.appendChild(hd);
                }
            }
            boxRefs.set(it.id, el);
            return el;
        }
        function renderBoxes() {
            world.textContent = ""; boxRefs.clear();
            state.items.forEach(it => world.appendChild(createBox(it)));
        }
        function syncBox(it) { const el = boxRefs.get(it.id); if (el) place(el, it); }

        // draft a new box by dragging on the empty canvas
        function startDraft(e) {
            const rect = stage.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            const kx = state.width / rect.width, ky = state.height / rect.height;
            const ax = e.clientX - rect.left, ay = e.clientY - rect.top;
            const draft = h("div", { class: "ms-draft" });
            world.appendChild(draft);
            const toPx = (cx, cy) => {
                const x1 = clamp(Math.round((ax) * kx), 0, state.width);
                const y1 = clamp(Math.round((ay) * ky), 0, state.height);
                const x2 = clamp(Math.round((cx - rect.left) * kx), 0, state.width);
                const y2 = clamp(Math.round((cy - rect.top) * ky), 0, state.height);
                return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
            };
            const mv = (ev) => {
                const [x1, y1, x2, y2] = toPx(ev.clientX, ev.clientY);
                draft.style.cssText = `left:${(x1 / state.width) * 100}%;top:${(y1 / state.height) * 100}%;` +
                    `width:${((x2 - x1) / state.width) * 100}%;height:${((y2 - y1) / state.height) * 100}%;`;
            };
            const up = (ev) => {
                window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
                draft.remove();
                const [x1, y1, x2, y2] = toPx(ev.clientX, ev.clientY);
                if (x2 - x1 < 16 || y2 - y1 < 16) return;   // a click, not a box
                const it = newItem(newType, [x1, y1, x2, y2]);
                state.items.push(it); selected = it.id; commit(); renderAll();
            };
            mv(e);
            window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
        }
        function startMove(it, e) {
            const rect = stage.getBoundingClientRect();
            const kx = state.width / rect.width, ky = state.height / rect.height;
            const sx = e.clientX, sy = e.clientY;
            const [x1, y1, x2, y2] = it.bbox; const w = x2 - x1, hh = y2 - y1;
            const mv = (ev) => {
                const nx1 = clamp(Math.round(x1 + (ev.clientX - sx) * kx), 0, state.width - w);
                const ny1 = clamp(Math.round(y1 + (ev.clientY - sy) * ky), 0, state.height - hh);
                it.bbox = [nx1, ny1, nx1 + w, ny1 + hh];
                syncBox(it); syncNums(it);
            };
            const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); commit(); };
            window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
        }
        function startResize(it, dir, e) {
            e.stopPropagation();
            const rect = stage.getBoundingClientRect();
            const kx = state.width / rect.width, ky = state.height / rect.height;
            const sx = e.clientX, sy = e.clientY;
            const [x1, y1, x2, y2] = it.bbox;
            const mv = (ev) => {
                const dx = Math.round((ev.clientX - sx) * kx), dy = Math.round((ev.clientY - sy) * ky);
                let nx1 = x1, ny1 = y1, nx2 = x2, ny2 = y2;
                if (dir.includes("w")) nx1 = x1 + dx;
                if (dir.includes("e")) nx2 = x2 + dx;
                if (dir.includes("n")) ny1 = y1 + dy;
                if (dir.includes("s")) ny2 = y2 + dy;
                nx1 = clamp(nx1, 0, state.width - 16); nx2 = clamp(nx2, 16, state.width);
                ny1 = clamp(ny1, 0, state.height - 16); ny2 = clamp(ny2, 16, state.height);
                if (nx2 - nx1 < 16 || ny2 - ny1 < 16) return;
                it.bbox = [Math.min(nx1, nx2), Math.min(ny1, ny2), Math.max(nx1, nx2), Math.max(ny1, ny2)];
                syncBox(it); syncNums(it);
            };
            const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); commit(); };
            window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
        }
        stage.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            const boxEl = e.target.closest ? e.target.closest(".ms-box") : null;
            if (boxEl) {
                const id = Number(boxEl.dataset.box);
                const it = byId(id); if (!it) return;
                if (id !== selected) { selected = id; renderAll(); }
                if (e.target.tagName === "TEXTAREA" && !e.target.readOnly) return;
                e.preventDefault();
                startMove(it, e);
                return;
            }
            if (selected !== null) { selected = null; renderAll(); }
            e.preventDefault();
            startDraft(e);
        });
        stage.addEventListener("dblclick", (e) => {
            const boxEl = e.target.closest ? e.target.closest(".ms-box") : null;
            if (!boxEl) return;
            const it = byId(Number(boxEl.dataset.box)); if (!it) return;
            selected = it.id; renderAll(); openEditor(it);
        });

        // inline editor on the canvas (same idea as ideogram4: it sits inside the box)
        let editor = null;
        function closeEditor() { if (editor) { editor.remove(); editor = null; } }
        function openEditor(it) {
            closeEditor();
            const ta = h("textarea", { class: "ms-inline", rows: "3", value: it.label === "text" ? it.text : it.caption, placeholder: it.label === "text" ? "the exact visible characters" : "what it looks like" });
            world.appendChild(ta); editor = ta;
            place(ta, it);
            ta.focus();
            const commitBoth = () => {
                if (it.label === "text") it.text = ta.value; else it.caption = ta.value;
                closeEditor(); commit(); renderAll();
            };
            ta.addEventListener("blur", commitBoth);
            ta.addEventListener("keydown", (ev) => {
                if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); ta.blur(); }
                if (ev.key === "Escape") { ev.preventDefault(); closeEditor(); }
                ev.stopPropagation();
            });
        }

        // ---------------------------------------------------------------- item list
        const listRefs = new Map();
        function syncNums(it) {
            const ref = listRefs.get(it.id); if (!ref) return;
            ref.nums.forEach((inp, i) => { if (document.activeElement !== inp) inp.value = it.bbox[i]; });
        }
        function createRow(it, idx) {
            const row = h("div", { class: "ms-li" + (it.id === selected ? " sel" : "") + (on(it) ? "" : " muted"), dataset: { row: String(it.id) } });

            const top = h("div", { class: "ms-li-top" });
            top.appendChild(h("span", { class: "ms-idx", style: `background:${LABEL_COLOR[it.label]}` }, [String(idx + 1)]));
            LABELS.forEach((lab) => {
                const radio = h("input", { type: "radio", name: `ms-lab-${it.id}`, value: lab, checked: it.label === lab });
                radio.addEventListener("change", () => {
                    if (!radio.checked) return;
                    it.label = lab; commit(); renderAll();
                });
                top.appendChild(h("label", { class: "ms-type", title: "type: " + lab }, [radio, lab[0].toUpperCase()]));
            });
            const en = h("input", { type: "checkbox", checked: on(it), title: "include this box" });
            en.addEventListener("change", () => {
                if (en.checked) disabledIds.delete(it.id); else disabledIds.add(it.id);
                commit(); renderAll();
            });
            top.appendChild(en);
            const dup = h("button", { class: "ms-tiny", title: "duplicate" }, ["dup"]);
            dup.addEventListener("click", (ev) => {
                ev.stopPropagation();
                const c = JSON.parse(JSON.stringify(it)); c.id = nid();
                c.bbox = c.bbox.map((v, i) => i % 2 === 0 ? Math.min(state.width, v + 32) : Math.min(state.height, v + 32));
                state.items.push(c); selected = c.id; commit(); renderAll();
            });
            top.appendChild(dup);
            const del = h("button", { class: "ms-tiny bad", title: "remove" }, ["x"]);
            del.addEventListener("click", (ev) => {
                ev.stopPropagation();
                state.items = state.items.filter(x => x.id !== it.id);
                disabledIds.delete(it.id);
                if (selected === it.id) selected = null;
                commit(); renderAll();
            });
            top.appendChild(del);
            row.appendChild(top);

            const snip = h("div", { class: "ms-snip" }, [it.label === "text" ? (it.text || "(no text)") : (it.caption || "(no description)")]);
            row.appendChild(snip);

            const nums = h("div", { class: "ms-nums" });
            const ph = ["x1", "y1", "x2", "y2"];
            const inputs = it.bbox.map((v, i) => {
                const inp = h("input", { type: "number", placeholder: ph[i], value: v, title: ph[i] });
                inp.addEventListener("input", () => {
                    const val = parseFloat(inp.value);
                    if (Number.isFinite(val)) { it.bbox[i] = Math.round(val); syncBox(it); }
                });
                inp.addEventListener("change", () => commit());
                nums.appendChild(inp); return inp;
            });
            row.appendChild(nums);

            // the format requires a description on every item, text items included - a missing one
            // is marked, not silently filled in
            const cap = h("textarea", { class: "ms-li-f" + (String(it.caption || "").trim() ? "" : " ms-miss"), rows: "1", placeholder: "what it looks like (required)", value: it.caption });
            cap.addEventListener("input", () => { it.caption = cap.value; autoGrow(cap); const b = boxRefs.get(it.id); if (b) renderBoxTag(b, it); syncSnip(row, it); });
            cap.addEventListener("change", () => commit());
            row.appendChild(cap); addGrowable(cap);

            if (it.label === "text") {
                const tx = h("textarea", { class: "ms-li-f ms-li-text", rows: "1", placeholder: "the exact visible characters", value: it.text });
                tx.addEventListener("input", () => { it.text = tx.value; autoGrow(tx); syncSnip(row, it); });
                tx.addEventListener("change", () => commit());
                row.appendChild(tx); addGrowable(tx);
            }

            const tags = h("input", { type: "text", placeholder: "tags (comma separated)", value: Array.isArray(it.tags) ? it.tags.join(", ") : (it.tags || "") });
            tags.addEventListener("input", () => { it.tags = tags.value; });
            tags.addEventListener("change", () => commit());
            row.appendChild(tags);

            const pal = h("input", { type: "text", placeholder: "palette (#RRGGBB, comma separated)", value: Array.isArray(it.palette) ? it.palette.join(", ") : (it.palette || "") });
            pal.addEventListener("input", () => { it.palette = pal.value; });
            pal.addEventListener("change", () => commit());
            row.appendChild(pal);

            // one click on the row selects the box on the canvas (and scrolls it into view)
            row.addEventListener("click", (ev) => {
                if (ev.target.closest("input,textarea,button")) return;
                selected = it.id; renderAll();
            });

            listRefs.set(it.id, { row, snip, nums: inputs });
            return row;
        }
        function syncSnip(row, it) {
            const el = q(".ms-snip", row);
            if (el) el.textContent = it.label === "text" ? (it.text || "(no text)") : (it.caption || "(no description)");
        }
        function renderBoxTag(boxEl, it) {
            const tag = q(".ms-tag", boxEl); if (!tag) return;
            const snippet = it.label === "text" ? (it.text || "text") : (it.caption || it.label);
            const t = q(".tagt", tag);
            if (t) t.textContent = " " + String(snippet).slice(0, 40);
        }
        function renderList() {
            const list = q("#ms-list", host);
            list.textContent = ""; listRefs.clear(); pruneGrowables();
            if (!state.items.length) {
                list.appendChild(h("div", { class: "ms-empty" }, ["No boxes yet — drag on the canvas, or + box."]));
            } else {
                state.items.forEach((it, i) => list.appendChild(createRow(it, i)));
            }
            const c = q("#ms-list-count", host);
            if (c) c.textContent = String(state.items.length);
        }
        function renderAll() { closeEditor(); renderBoxes(); renderList(); }

        // ---------------------------------------------------------------- summary fields
        const sumCap = q("#ms-sum-cap", host), sumMeta = q("#ms-sum-meta", host), sumPal = q("#ms-sum-pal", host);
        function fillSummaryFields() {
            sumCap.value = state.summary.caption || "";
            sumMeta.value = Array.isArray(state.summary.meta) ? state.summary.meta.join(", ") : (state.summary.meta || "");
            sumPal.value = Array.isArray(state.summary.palette) ? state.summary.palette.join(", ") : (state.summary.palette || "");
        }
        fillSummaryFields();
        addGrowable(sumCap); addGrowable(sumMeta);
        sumCap.addEventListener("input", () => { state.summary.caption = sumCap.value; push(); });
        sumMeta.addEventListener("input", () => { state.summary.meta = sumMeta.value; push(); });
        sumPal.addEventListener("input", () => { state.summary.palette = sumPal.value; push(); });
        function fillCanvasType() {
            qAll(`input[name="ms-canvas-${tab}"]`, host).forEach(r => { r.checked = r.value === (state.summary.canvas || "single"); });
        }
        fillCanvasType();
        qAll(`input[name="ms-canvas-${tab}"]`, host).forEach(r => {
            r.addEventListener("change", () => { if (r.checked) { state.summary.canvas = r.value; commit(); } });
        });

        // ---------------------------------------------------------------- toolbar
        function promptArea() { return q(`#${tab === "i2i" ? "img2img" : "txt2img"}_prompt textarea`); }
        const TYPE_LABEL = { object: "▢ obj", character: "◉ char", text: "T text" };
        function paintNewType() {
            const btn = q("#ms-nt", host);
            btn.textContent = TYPE_LABEL[newType];
            btn.title = "type of a new box - click to switch (a dragged box or + box uses it)";
        }
        host.addEventListener("click", (ev) => {
            const btn = ev.target.closest ? ev.target.closest("[data-act]") : null;
            if (!btn) return;
            const act = btn.dataset.act;
            if (act === "newtype") {
                const i = LABELS.indexOf(newType);
                newType = LABELS[(i + 1) % LABELS.length];
                paintNewType();
            }
            else if (act === "add") { const it = newItem(newType); state.items.push(it); selected = it.id; commit(); renderAll(); }
            else if (act === "undo") undo();
            else if (act === "redo") redo();
            else if (act === "labels") { showLabels = !showLabels; commit(); renderAll(); }
            else if (act === "copy") {
                try {
                    const ta = promptArea();
                    if (!ta) throw new Error("prompt box not found");
                    const out = compiledDraft();
                    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
                    if (setter) setter.call(ta, out); else ta.value = out;
                    ta.dispatchEvent(new Event("input", { bubbles: true }));
                    setStatus("compiled layout written into the prompt box", "ok");
                } catch (e) { setStatus(`cannot compile: ${e.message}`, "bad"); }
            }
            else if (act === "loadprompt") {
                const ta = promptArea();
                const txt = ta?.value?.trim();
                if (!txt) { setStatus("prompt box is empty - nothing to import", "warn"); return; }
                try {
                    const draft = decompilePrompt(txt, state.width, state.height);
                    loadDraft(draft);
                    setStatus("imported from the prompt box", "ok");
                } catch (e) { setStatus(`cannot import: ${e.message}`, "bad"); }
            }
            else if (act === "save") {
                const blob = new Blob([JSON.stringify(Object.assign({}, state, { studio: studioBlock() }), null, 2)], { type: "application/json" });
                const url = URL.createObjectURL(blob);
                const a = h("a", { href: url, download: "moss-layout.json" });
                document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
            }
            else if (act === "open") { q("#ms-file", host).click(); }
            else if (act === "settings") {
                // model card defaults go into the NORMAL controls; the user stays free to change them
                const missing = [];
                if (!setTabField(tab, "steps", 50)) missing.push("steps");
                if (!setTabField(tab, "cfg_scale", 3.0)) missing.push("cfg");
                if (!setTabField(tab, "distilled_cfg_scale", 5.0)) missing.push("shift");
                setTabDropdown(tab, "sampling", "Euler", (ok1) => {
                    if (!ok1) missing.push("sampling");
                    setTabDropdown(tab, "scheduler", "Simple", (ok2) => {
                        if (!ok2) missing.push("scheduler");
                        setStatus(missing.length ? `card settings partly set, NOT found in the UI: ${missing.join(", ")}`
                            : "card settings written: Euler / Simple / 50 / CFG 3 / Shift 5 (model card values). Negative-branch layer skipping is not implemented in this codebase.", !missing.length);
                    });
                });
            }
        });

        q("#ms-file", host).addEventListener("change", (ev) => {
            const f = ev.target.files?.[0]; if (!f) return;
            const r = new FileReader();
            r.addEventListener("load", () => {
                try {
                    const obj = JSON.parse(r.result);
                    // "save" writes an editable DRAFT (+ our studio block). A compiled layout prompt
                    // is a different shape (abs_centralized / yxyx) and needs the inverse port.
                    // Feeding our own draft to that port would be wrong: it validates the COMPILED
                    // contract, so a box the user has not described yet ("caption": "") - which a
                    // draft may legitimately hold - would be rejected and the file unopenable.
                    const isDraft = obj && typeof obj === "object" && !Array.isArray(obj)
                        && Number.isFinite(obj.width) && Number.isFinite(obj.height) && Array.isArray(obj.items);
                    loadDraft(isDraft ? obj : decompilePrompt(obj, state.width, state.height), obj.studio);
                    setStatus("draft loaded", "ok");
                } catch (e) { setStatus(`cannot load file: ${e.message}`, "bad"); }
            });
            r.readAsText(f);
        });

        function loadDraft(d, studio) {
            if (studio) {
                showLabels = studio.showLabels !== false;
                disabledIds = new Set(Array.isArray(studio.disabledIds) ? studio.disabledIds : []);
            }
            state.width = d.width || state.width; state.height = d.height || state.height;
            state.bbox_coord_space = d.bbox_coord_space || "abs";
            state.bbox_format = d.bbox_format || "xyxy";
            const sm = d.summary || {};
            state.summary = { caption: sm.caption || "", meta: (sm.meta || []).join(", "), palette: (sm.palette || []).join(", "), canvas: sm.canvas || "single" };
            state.items = (d.items || []).map(it => ({
                id: nid(), label: LABELS.includes(it.label) ? it.label : "object",
                caption: it.caption || "", text: it.text || "",
                bbox: (it.bbox || [0, 0, 64, 64]).slice(0, 4),
                tags: (it.tags || []).join(", "), palette: (it.palette || []).join(", "),
            }));
            // ids are freshly generated here, so the off-state is restored by INDEX, which is
            // the contract both the saved file and the Python side use
            disabledIds = new Set();
            if (studio && Array.isArray(studio.disabled)) {
                for (const i of studio.disabled) if (state.items[i]) disabledIds.add(state.items[i].id);
            }
            selected = state.items.length ? state.items[0].id : null;
            fillSummaryFields(); fillCanvasType(); syncRes(); commit(); renderAll();
        }

        // ---------------------------------------------------------------- keys
        document.addEventListener("keydown", (ev) => {
            if (!host.isConnected) return;
            const ae = document.activeElement || {};
            const inField = /TEXTAREA|INPUT|SELECT/.test(ae.tagName || "");
            if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z") {
                if (inField && !ev.shiftKey) return;         // let the field undo its own text
                ev.preventDefault(); ev.shiftKey ? redo() : undo(); return;
            }
            if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "y") { ev.preventDefault(); redo(); return; }
            if (inField) return;
            if ((ev.key === "Delete" || ev.key === "Backspace") && selected !== null) {
                const it = byId(selected); if (!it) return;
                ev.preventDefault();
                state.items = state.items.filter(x => x.id !== selected);
                disabledIds.delete(selected); selected = null;
                commit(); renderAll();
            } else if (ev.key === "Escape") { selected = null; renderAll(); }
        });

        paintNewType();
        syncRes();
        renderAll(); doPush();
    }

    // A throw while mounting one tab must not cost the other tab (it did: an undefined variable
    // in the box renderer killed both studios, silently, on every re-render), and it must be
    // visible in the console instead of looking like "the extension does nothing".
    const boot = () => {
        for (const tab of ["t2i", "i2i"]) {
            try { bootStudio(tab); }
            catch (e) { console.error(`[MOSS Studio] cannot mount the ${tab} canvas: ${e && e.message}`, e); }
        }
    };
    const whenBody = (fn) => { if (document.body) return fn(); document.addEventListener("DOMContentLoaded", fn, { once: true }); };
    // Forge injects extension JS in <head>; Gradio creates the host blocks later. Retry for a
    // while in addition to the observer - the same belt as ideogram4_studio.
    let tries = 0;
    const iv = setInterval(() => { boot(); if (++tries > 40) clearInterval(iv); }, 1000);
    whenBody(() => {
        boot();
        // Gradio re-renders HTML blocks (accordion toggle, tab switch) and wipes injected DOM;
        // re-mount when a host appears without our app - state restores from localStorage.
        new MutationObserver(() => boot()).observe(document.body, { childList: true, subtree: true });
    });
})();
