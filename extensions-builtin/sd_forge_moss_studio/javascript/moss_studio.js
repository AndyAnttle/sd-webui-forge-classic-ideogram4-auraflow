// MOSS Studio - Layout editor for MOSS-Image, rendered inside the generation area.
// Data channel: one hidden textbox (#moss_studio_state_t2i|i2i) carrying an OFFICIAL
// MOSS-Image Layout draft (width/height/bbox_coord_space:"abs"/bbox_format:"xyxy"/summary/items).
// The Python side compiles it with the official OpenMOSS compiler; nothing here invents a format.
// compile/decompile are verbatim ports of the upstream sd_forge_json_builder ones, so the same
// code is exercised by the Node round-trip test against the official Python compiler.
(function () {
    "use strict";

    const LABELS = ["object", "character", "text"];
    const CANVAS_TYPES = ["single", "multi_panel", "collage"];
    const ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
    const MIN_ZOOM = 0.2, MAX_ZOOM = 8;

    const q = (sel, root) => (root || document).querySelector(sel);
    const qAll = (sel, root) => Array.from((root || document).querySelectorAll(sel));
    const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    const round16 = (v) => Math.max(16, Math.round(v / 16) * 16);

    // official compiler / inverse (upstream ports, namespaced so the upstream json_builder
    // extension cannot shadow them) - they throw with the model's own reason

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
        return { w: get(ids[0]) || 1024, h: get(ids[1]) || 1024, ids };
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
            studio: { disabled: [], showLabels: true },
        };
        try {
            const saved = JSON.parse(localStorage.getItem(LS_KEY) || "null");
            if (saved && Array.isArray(saved.items)) state = Object.assign(state, saved);
        } catch { }
        state.studio = Object.assign({ disabled: [], showLabels: true }, state.studio || {});

        const g0 = genSize(tab);
        if (!state.width) state.width = g0.w;
        if (!state.height) state.height = g0.h;

        let nextId = 1;
        const nid = () => (nextId++);
        for (const it of state.items) if (it._id >= nextId) nextId = it._id + 1;
        const disabledSet = () => new Set(state.studio.disabled);

        const newItem = (label = "object") => {
            const m = Math.round(Math.min(state.width, state.height) * 0.1);
            const s = Math.round(Math.min(state.width, state.height) * 0.3);
            return {
                _id: nid(), label, caption: "", text: "",
                bbox: [m, m, Math.min(state.width, m + s), Math.min(state.height, m + s)],
                tags: [], palette: [],
            };
        };

        // ---------------------------------------------------------------- undo
        const history = [], future = [];
        let lastSnapshot = null;
        const snap = () => JSON.stringify(state);
        function commit() {
            const s = snap();
            if (s === lastSnapshot) return;
            if (lastSnapshot !== null) history.push(lastSnapshot);
            if (history.length > 80) history.shift();
            lastSnapshot = s; future.length = 0;
            push();
        }
        function undo() { if (!history.length) return; future.push(snap()); state = JSON.parse(history.pop()); lastSnapshot = snap(); renderAll(); push(); }
        function redo() { if (!future.length) return; history.push(snap()); state = JSON.parse(future.pop()); lastSnapshot = snap(); renderAll(); push(); }

        // ---------------------------------------------------------------- output
        let pushTimer = null;
        function push() { clearTimeout(pushTimer); pushTimer = setTimeout(doPush, 150); }
        function doPush() {
            const out = {
                width: state.width, height: state.height,
                bbox_coord_space: "abs", bbox_format: "xyxy",
                summary: cleanSummary(),
                items: state.items.map(cleanItem),
                studio: { disabled: state.studio.disabled.slice(), showLabels: state.studio.showLabels },
            };
            setStudioState(tab, out);
            try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch { }
            updateStatus();
        }
        function cleanSummary() {
            const s = { caption: state.summary.caption };
            const meta = splitList(state.summary.meta); if (meta.length) s.meta = meta;
            const pal = splitList(state.summary.palette); if (pal.length) s.palette = pal;
            if (state.summary.canvas && state.summary.canvas !== "single") s.canvas = state.summary.canvas;
            return s;
        }
        function cleanItem(it) {
            const o = { label: it.label, caption: it.caption, bbox: it.bbox.map(v => Math.round(v)) };
            if (it.label === "text" || it.text) o.text = it.text;
            const tags = splitList(it.tags); if (tags.length) o.tags = tags;
            const pal = splitList(it.palette); if (pal.length) o.palette = pal;
            return o;
        }
        const splitList = (v) => (Array.isArray(v) ? v : String(v || "").split(","))
            .map(x => String(x).trim()).filter(Boolean);

        // ---------------------------------------------------------------- status line
        function compiledDraft() {
            const d = { width: state.width, height: state.height, bbox_coord_space: "abs", bbox_format: "xyxy", summary: cleanSummary(), items: state.items.filter((_, i) => !disabledSet().has(i)).map(cleanItem) };
            return compilePrompt(d);
        }
        function updateStatus() {
            const el = q("#ms-status", host);
            if (!el) return;
            const n = state.items.length - state.studio.disabled.length;
            if (!n) { el.textContent = "no enabled items - the normal prompt is used"; el.className = "ms-status warn"; return; }
            try {
                const out = compiledDraft();
                el.textContent = `layout ok: ${n} item(s), ${state.width}x${state.height}, prompt ${out.length} chars`;
                el.className = "ms-status ok";
            } catch (e) {
                el.textContent = `layout invalid: ${e.message}`;
                el.className = "ms-status bad";
            }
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
        const growObs = new ResizeObserver(() => growables.forEach(autoGrow));
        function autoGrow(el) {
            if (el?.tagName !== "TEXTAREA") return;
            el.style.height = "auto";
            const cs = getComputedStyle(el);
            el.style.height = `${el.scrollHeight + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth)}px`;
        }
        function addGrowable(el) { if (growables.has(el)) return; growables.add(el); growObs.observe(el); requestAnimationFrame(() => autoGrow(el)); }
        function pruneGrowables() { for (const el of growables) { if (el.isConnected) continue; growObs.unobserve(el); growables.delete(el); } }

        // ---------------------------------------------------------------- layout
        host.innerHTML = `
<div class="ms">
  <div class="ms-bar" id="ms-tb">
    <button class="ms-b" data-act="add-object" title="add object box">+ object</button>
    <button class="ms-b" data-act="add-character" title="add character box">+ character</button>
    <button class="ms-b" data-act="add-text" title="add text box">+ text</button>
    <span class="ms-sep"></span>
    <button class="ms-b" data-act="undo" title="Undo (Ctrl+Z)">&#8630;</button>
    <button class="ms-b" data-act="redo" title="Redo (Ctrl+Y)">&#8631;</button>
    <span class="ms-sep"></span>
    <button class="ms-b" data-act="settings" title="${esc("write the model card defaults into the normal controls")}">card settings</button>
    <button class="ms-b" data-act="copy" title="copy the compiled prompt to the prompt box">use as prompt</button>
    <button class="ms-b" data-act="loadprompt" title="rebuild boxes from a Layout prompt already in the prompt box">import prompt</button>
    <button class="ms-b" data-act="save" title="download the editable draft">save</button>
    <button class="ms-b" data-act="open" title="load a draft file">open</button>
    <span class="ms-sep"></span>
    <button class="ms-b" data-act="fit" title="fit canvas">fit</button>
    <button class="ms-b" data-act="reset" title="reset zoom">1:1</button>
    <span class="ms-status" id="ms-status"></span>
  </div>
  <div class="ms-main">
    <div class="ms-stage-wrap" id="ms-stage-wrap">
      <div class="ms-stage" id="ms-stage"></div>
    </div>
    <div class="ms-side">
      <div class="ms-sec">
        <div class="ms-h">Canvas</div>
        <div class="ms-row"><label>W</label><input type="number" id="ms-w" min="16" step="16"><label>H</label><input type="number" id="ms-h" min="16" step="16"></div>
        <div class="ms-row"><label>MP</label><input type="number" id="ms-mp" min="0.1" step="0.1" value="1"><label>AR</label><select id="ms-ar">${ASPECT_RATIOS.map(r => `<option>${r}</option>`).join("")}</select><button class="ms-b" data-act="setres">set</button></div>
        <label class="ms-f">summary caption<textarea id="ms-sum-cap" rows="2" placeholder="whole-image description"></textarea></label>
        <div class="ms-row2">
          <label class="ms-f">meta (comma separated)<input type="text" id="ms-sum-meta"></label>
          <label class="ms-f">palette<input type="text" id="ms-sum-pal" placeholder="#RRGGBB, ..."></label>
        </div>
        <div class="ms-row">${CANVAS_TYPES.map(t => `<label class="ms-r"><input type="radio" name="ms-canvas-${tab}" value="${t}"> ${t}</label>`).join("")}</div>
      </div>
      <div class="ms-sec ms-list-sec">
        <div class="ms-h">Items</div>
        <div id="ms-list"></div>
      </div>
    </div>
  </div>
  <input type="file" id="ms-file" accept=".json,application/json" hidden>
</div>`;

        const stage = q("#ms-stage", host);
        const stageWrap = q("#ms-stage-wrap", host);

        // ---------------------------------------------------------------- view
        const view = { scale: 1, panX: 0, panY: 0 };
        function applyView() {
            stage.style.transform = `translate(${view.panX}px, ${view.panY}px) scale(${view.scale})`;
        }
        function clampAxis(pan, outer, inner) { const d = (outer - inner) / 2; return d >= 0 ? clamp(pan, -d, d) : clamp(pan, d, -d); }
        function clampPan() {
            const c = stageWrap.getBoundingClientRect(), r = stage.getBoundingClientRect();
            view.panX = clampAxis(view.panX, c.width, r.width);
            view.panY = clampAxis(view.panY, c.height, r.height);
        }
        function zoomAt(cx, cy, f) {
            const next = clamp(view.scale * f, MIN_ZOOM, MAX_ZOOM);
            if (next === view.scale) return;
            const r = stage.getBoundingClientRect();
            const ratio = next / view.scale;
            view.panX += (cx - (r.left + r.width / 2)) * (1 - ratio);
            view.panY += (cy - (r.top + r.height / 2)) * (1 - ratio);
            view.scale = next; clampPan(); applyView();
        }
        function fitStage() {
            const inset = 24;
            const cw = Math.max(1, stageWrap.clientWidth - inset), ch = Math.max(1, stageWrap.clientHeight - inset);
            const ratio = state.width / state.height;
            let w = cw, hh = cw / ratio;
            if (hh > ch) { hh = ch; w = ch * ratio; }
            stage.style.width = w + "px"; stage.style.height = hh + "px";
            view.scale = 1; view.panX = 0; view.panY = 0; applyView();
            renderBoxes();
        }
        stage.addEventListener("wheel", (e) => { e.preventDefault(); zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.2 : 1 / 1.2); }, { passive: false });
        stage.addEventListener("pointerdown", (e) => {
            if (e.button !== 1 && !(e.button === 0 && e.target === stage)) return;
            e.preventDefault();
            const sx = e.clientX, sy = e.clientY, px = view.panX, py = view.panY;
            const mv = (ev) => { view.panX = px + ev.clientX - sx; view.panY = py + ev.clientY - sy; clampPan(); applyView(); };
            const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); };
            window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
        });

        // ---------------------------------------------------------------- boxes
        const boxRefs = new Map();
        function boxPos(it) {
            const ref = boxRefs.get(it._id); if (!ref) return;
            const [x1, y1, x2, y2] = it.bbox;
            ref.el.style.left = (x1 / state.width) * 100 + "%";
            ref.el.style.top = (y1 / state.height) * 100 + "%";
            ref.el.style.width = ((x2 - x1) / state.width) * 100 + "%";
            ref.el.style.height = ((y2 - y1) / state.height) * 100 + "%";
        }
        function createBox(it, idx) {
            const off = disabledSet().has(idx);
            const el = h("div", { class: "ms-box ms-" + it.label + (off ? " ms-off" : "") });
            el.appendChild(h("div", { class: "ms-tag" }, [`${idx + 1} ${it.label}`]));
            const cap = h("textarea", { class: "ms-box-cap", rows: "1", value: it.caption, readonly: "" });
            cap.addEventListener("dblclick", () => { cap.readOnly = false; cap.focus(); });
            cap.addEventListener("blur", () => { cap.readOnly = true; });
            cap.addEventListener("input", () => { it.caption = cap.value; autoGrow(cap); syncRow(it, "caption"); });
            el.appendChild(cap);
            if (it.label === "text") {
                const tx = h("textarea", { class: "ms-box-text", rows: "1", value: it.text, readonly: "" });
                tx.addEventListener("dblclick", () => { tx.readOnly = false; tx.focus(); });
                tx.addEventListener("blur", () => { tx.readOnly = true; });
                tx.addEventListener("input", () => { it.text = tx.value; autoGrow(tx); syncRow(it, "text"); });
                el.appendChild(tx);
            }
            const hd = h("div", { class: "ms-handle" });
            hd.addEventListener("pointerdown", (ev) => { if (ev.button === 0) startResize(it, ev); });
            el.appendChild(hd);
            el.addEventListener("pointerdown", (ev) => {
                if (ev.button !== 0 || ev.target === hd) return;
                if (ev.target.tagName === "TEXTAREA" && !ev.target.readOnly) return;
                ev.preventDefault(); startDrag(it, ev);
            });
            boxRefs.set(it._id, { el, cap, tx });
            addGrowable(cap); if (it.label === "text") addGrowable(tx);
            boxPos(it);
            return el;
        }
        function startDrag(it, e) {
            const rect = stage.getBoundingClientRect();
            const kx = state.width / rect.width, ky = state.height / rect.height;
            const sx = e.clientX, sy = e.clientY;
            const [x1, y1, x2, y2] = it.bbox; const w = x2 - x1, hh = y2 - y1;
            const mv = (ev) => {
                const nx1 = clamp(Math.round(x1 + (ev.clientX - sx) * kx), 0, state.width - w);
                const ny1 = clamp(Math.round(y1 + (ev.clientY - sy) * ky), 0, state.height - hh);
                it.bbox = [nx1, ny1, nx1 + w, ny1 + hh];
                boxPos(it); syncNums(it);
            };
            const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); commit(); };
            window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
        }
        function startResize(it, e) {
            e.stopPropagation();
            const rect = stage.getBoundingClientRect();
            const kx = state.width / rect.width, ky = state.height / rect.height;
            const sx = e.clientX, sy = e.clientY;
            const [x1, y1, x2, y2] = it.bbox;
            const mv = (ev) => {
                const nx2 = clamp(Math.round(x2 + (ev.clientX - sx) * kx), x1 + 16, state.width);
                const ny2 = clamp(Math.round(y2 + (ev.clientY - sy) * ky), y1 + 16, state.height);
                it.bbox = [x1, y1, nx2, ny2]; boxPos(it); syncNums(it);
            };
            const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); commit(); };
            window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
        }
        function renderBoxes() {
            stage.textContent = ""; boxRefs.clear(); pruneGrowables();
            state.items.forEach((it, i) => stage.appendChild(createBox(it, i)));
        }

        // ---------------------------------------------------------------- item list
        const listRefs = new Map();
        function syncRow(it, field) {
            const ref = listRefs.get(it._id); if (!ref) return;
            if (field === "caption" && ref.cap && document.activeElement !== ref.cap) { ref.cap.value = it.caption; autoGrow(ref.cap); }
            if (field === "text" && ref.tx && document.activeElement !== ref.tx) { ref.tx.value = it.text; }
        }
        function syncNums(it) {
            const ref = listRefs.get(it._id); if (!ref) return;
            ref.nums.forEach((inp, i) => { if (document.activeElement !== inp) inp.value = it.bbox[i]; });
        }
        function createRow(it, idx) {
            const off = disabledSet().has(idx);
            const row = h("div", { class: "ms-item" + (off ? " ms-off" : "") });

            const top = h("div", { class: "ms-item-top" });
            LABELS.forEach((lab) => {
                const id = `ms-${it._id}-${lab}`;
                const r = h("input", { type: "radio", name: `ms-lab-${it._id}`, value: lab, id, checked: it.label === lab });
                r.addEventListener("change", () => { if (r.checked) { it.label = lab; commit(); renderAll(); } });
                top.appendChild(h("label", { class: "ms-r", for: id }, [r, " " + lab]));
            });
            const en = h("input", { type: "checkbox", checked: !off, title: "include this item" });
            en.addEventListener("change", () => {
                if (en.checked) state.studio.disabled = state.studio.disabled.filter(i => i !== idx);
                else if (!state.studio.disabled.includes(idx)) state.studio.disabled.push(idx);
                commit(); renderAll();
            });
            top.appendChild(h("label", { class: "ms-r", title: "include" }, [en, " on"]));
            const dup = h("button", { class: "ms-b", title: "duplicate" }, ["dup"]);
            dup.addEventListener("click", () => {
                const c = JSON.parse(JSON.stringify(it)); c._id = nid();
                c.bbox = c.bbox.map((v, i) => i % 2 === 0 ? Math.min(state.width, v + 32) : Math.min(state.height, v + 32));
                state.items.push(c); commit(); renderAll();
            });
            top.appendChild(dup);
            const del = h("button", { class: "ms-b bad", title: "remove" }, ["x"]);
            del.addEventListener("click", () => { state.items.splice(idx, 1); state.studio.disabled = []; commit(); renderAll(); });
            top.appendChild(del);
            row.appendChild(top);

            const cap = h("textarea", { class: "ms-item-cap", rows: "1", placeholder: "what it looks like", value: it.caption });
            cap.addEventListener("input", () => { it.caption = cap.value; autoGrow(cap); const r = boxRefs.get(it._id); if (r && document.activeElement !== r.cap) r.cap.value = it.caption; });
            row.appendChild(cap); addGrowable(cap);

            let tx = null;
            if (it.label === "text") {
                tx = h("textarea", { class: "ms-item-text", rows: "1", placeholder: "the exact visible characters", value: it.text });
                tx.addEventListener("input", () => { it.text = tx.value; const r = boxRefs.get(it._id); if (r && document.activeElement !== r.tx) r.tx.value = it.text; });
                row.appendChild(tx); addGrowable(tx);
            }

            const nums = h("div", { class: "ms-nums" });
            const ph = ["x1", "y1", "x2", "y2"];
            const nums2 = it.bbox.map((v, i) => {
                const inp = h("input", { type: "number", placeholder: ph[i], value: v });
                inp.addEventListener("input", () => {
                    const val = parseFloat(inp.value);
                    if (Number.isFinite(val)) { it.bbox[i] = Math.round(val); boxPos(it); }
                });
                inp.addEventListener("change", () => commit());
                nums.appendChild(inp); return inp;
            });
            row.appendChild(nums);

            const tags = h("input", { type: "text", placeholder: "tags (comma separated)", value: Array.isArray(it.tags) ? it.tags.join(", ") : (it.tags || "") });
            tags.addEventListener("input", () => { it.tags = tags.value; });
            tags.addEventListener("change", () => commit());
            row.appendChild(tags);

            const pal = h("input", { type: "text", placeholder: "palette (#RRGGBB, comma separated)", value: Array.isArray(it.palette) ? it.palette.join(", ") : (it.palette || "") });
            pal.addEventListener("input", () => { it.palette = pal.value; });
            pal.addEventListener("change", () => commit());
            row.appendChild(pal);

            listRefs.set(it._id, { row, cap, tx, nums: nums2 });
            return row;
        }
        function renderList() {
            const list = q("#ms-list", host);
            list.textContent = ""; listRefs.clear();
            state.items.forEach((it, i) => list.appendChild(createRow(it, i)));
        }

        // ---------------------------------------------------------------- summary fields
        const sumCap = q("#ms-sum-cap", host), sumMeta = q("#ms-sum-meta", host), sumPal = q("#ms-sum-pal", host);
        sumCap.value = state.summary.caption || "";
        sumMeta.value = Array.isArray(state.summary.meta) ? state.summary.meta.join(", ") : (state.summary.meta || "");
        sumPal.value = Array.isArray(state.summary.palette) ? state.summary.palette.join(", ") : (state.summary.palette || "");
        addGrowable(sumCap);
        sumCap.addEventListener("input", () => { state.summary.caption = sumCap.value; push(); });
        sumMeta.addEventListener("input", () => { state.summary.meta = sumMeta.value; push(); });
        sumPal.addEventListener("input", () => { state.summary.palette = sumPal.value; push(); });
        qAll(`input[name="ms-canvas-${tab}"]`, host).forEach(r => {
            r.checked = r.value === (state.summary.canvas || "single");
            r.addEventListener("change", () => { if (r.checked) { state.summary.canvas = r.value; commit(); } });
        });

        // ---------------------------------------------------------------- resolution
        const wIn = q("#ms-w", host), hIn = q("#ms-h", host), mpIn = q("#ms-mp", host), arSel = q("#ms-ar", host);
        function syncRes() { wIn.value = state.width; hIn.value = state.height; mpIn.value = ((state.width * state.height) / (1024 * 1024)).toFixed(2); fitStage(); }
        syncRes();
        function applyRes() {
            state.width = round16(parseInt(wIn.value) || 1024);
            state.height = round16(parseInt(hIn.value) || 1024);
            for (const it of state.items) it.bbox = [clamp(it.bbox[0], 0, state.width), clamp(it.bbox[1], 0, state.height), clamp(it.bbox[2], 0, state.width), clamp(it.bbox[3], 0, state.height)];
            syncRes(); commit();
        }
        wIn.addEventListener("change", applyRes); hIn.addEventListener("change", applyRes);
        mpIn.addEventListener("change", () => {
            const mp = parseFloat(mpIn.value) || 1;
            const ratio = state.width / state.height;
            const w = round16(Math.sqrt(mp * 1024 * 1024 * ratio));
            apply2(w, round16(w / ratio));
        });
        function apply2(w, hh) { state.width = w; state.height = hh; syncRes(); commit(); }
        for (const id of (tab === "i2i" ? ["#img2img_width", "#img2img_height"] : ["#txt2img_width", "#txt2img_height"])) {
            const el = q(id + " input") || q(id);
            if (!el) continue;
            el.addEventListener("change", () => {
                const g = genSize(tab);
                if (g.w !== state.width || g.h !== state.height) { state.width = g.w; state.height = g.h; syncRes(); push(); }
            });
        }

        // ---------------------------------------------------------------- toolbar
        function promptArea() { return q(`#${tab === "i2i" ? "img2img" : "txt2img"}_prompt textarea`); }
        host.addEventListener("click", (ev) => {
            const act = ev.target.dataset.act;
            if (!act) return;
            if (act === "add-object") { state.items.push(newItem("object")); commit(); renderAll(); }
            else if (act === "add-character") { state.items.push(newItem("character")); commit(); renderAll(); }
            else if (act === "add-text") { state.items.push(newItem("text")); commit(); renderAll(); }
            else if (act === "undo") undo();
            else if (act === "redo") redo();
            else if (act === "fit") fitStage();
            else if (act === "reset") { view.scale = 1; view.panX = view.panY = 0; applyView(); }
            else if (act === "copy") {
                try {
                    const ta = promptArea();
                    if (!ta) throw new Error("prompt box not found");
                    const out = compiledDraft();
                    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
                    if (setter) setter.call(ta, out); else ta.value = out;
                    ta.dispatchEvent(new Event("input", { bubbles: true }));
                    setStatus("compiled layout written into the prompt box");
                } catch (e) { setStatus(`cannot compile: ${e.message}`, true); }
            }
            else if (act === "loadprompt") {
                const ta = promptArea();
                const txt = ta?.value?.trim();
                if (!txt) { setStatus("prompt box is empty - nothing to import", true); return; }
                try {
                    const draft = decompilePrompt(txt, state.width, state.height);
                    loadDraft(draft);
                    setStatus("imported from the prompt box");
                } catch (e) { setStatus(`cannot import: ${e.message}`, true); }
            }
            else if (act === "save") {
                const blob = new Blob([JSON.stringify({ ...state }, null, 2)], { type: "application/json" });
                const url = URL.createObjectURL(blob);
                const a = h("a", { href: url, download: "moss-layout.json" });
                document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
            }
            else if (act === "open") { q("#ms-file", host).click(); }
            else if (act === "setres") {
                const [a, b] = String(arSel.value).split(":").map(Number);
                const mp = parseFloat(mpIn.value) || 1;
                if (!(a > 0 && b > 0)) return;
                const w = round16(Math.sqrt(mp * 1024 * 1024 * (a / b)));
                apply2(w, round16(w * b / a));
            }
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
                        setStatus(missing.length ? `card settings partly set, NOT found in UI: ${missing.join(", ")}`
                            : "card settings written: Euler / Simple / 50 / CFG 3 / Shift 5. Negative-branch layer skipping is not implemented here.", !missing.length);
                    });
                });
            }
        });
        function setStatus(msg, bad) {
            const el = q("#ms-status", host);
            if (el) { el.textContent = msg; el.className = "ms-status " + (bad ? "bad" : "ok"); }
        }
        q("#ms-file", host).addEventListener("change", (ev) => {
            const f = ev.target.files?.[0]; if (!f) return;
            const r = new FileReader();
            r.addEventListener("load", () => {
                try { loadDraft(decompilePrompt(r.result, NaN, NaN)); setStatus("draft loaded"); }
                catch (e) { setStatus(`cannot load file: ${e.message}`, true); }
            });
            r.readAsText(f);
        });

        function loadDraft(d) {
            state.width = d.width; state.height = d.height;
            state.summary = { caption: d.summary.caption, meta: (d.summary.meta || []).join(", "), palette: (d.summary.palette || []).join(", "), canvas: d.summary.canvas || "single" };
            state.items = d.items.map(it => ({
                _id: nid(), label: it.label, caption: it.caption, text: it.text || "",
                bbox: it.bbox.slice(), tags: (it.tags || []).join(", "), palette: (it.palette || []).join(", "),
            }));
            state.studio.disabled = [];
            sumCap.value = state.summary.caption; sumMeta.value = state.summary.meta; sumPal.value = state.summary.palette;
            qAll(`input[name="ms-canvas-${tab}"]`, host).forEach(r => { r.checked = r.value === state.summary.canvas; });
            syncRes(); commit(); renderAll();
        }

        function renderAll() { renderBoxes(); renderList(); }

        // ---------------------------------------------------------------- keys
        document.addEventListener("keydown", (ev) => {
            if (!host.isConnected) return;
            const inField = /TEXTAREA|INPUT/.test(document.activeElement?.tagName || "");
            if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z" && !inField) { ev.preventDefault(); ev.shiftKey ? redo() : undo(); }
        });

        new ResizeObserver(() => { clampPan(); applyView(); renderBoxes(); }).observe(stageWrap);
        lastSnapshot = snap();
        renderAll(); doPush();
    }

    const boot = () => { bootStudio("t2i"); bootStudio("i2i"); };
    const whenBody = (fn) => { if (document.body) return fn(); document.addEventListener("DOMContentLoaded", fn, { once: true }); };
    whenBody(() => {
        boot();
        // Gradio re-renders HTML blocks (accordion toggle, tab switch) and wipes injected DOM;
        // re-mount when a host appears without our app - state restores from localStorage.
        new MutationObserver(() => boot()).observe(document.body, { childList: true, subtree: true });
    });
})();
