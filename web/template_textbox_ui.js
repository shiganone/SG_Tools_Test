import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const EXTENSION_NAME = "Tools_Test.TemplateTextboxNode";
const TARGET_CLASS = "TemplateTextboxNode";
const RESERVED_BLOCK_NAMES = new Set(["__template_state__"]);
const MIN_PANEL_HEIGHT = 270;
const BOTTOM_MARGIN = 16;

function chainCallback(object, property, callback) {
    if (object == undefined) return;
    if (property in object && object[property]) {
        const callbackOrig = object[property];
        object[property] = function () {
            const r = callbackOrig.apply(this, arguments);
            return callback.apply(this, arguments) ?? r;
        };
    } else {
        object[property] = callback;
    }
}

function getLinkFromGraph(graph, linkId) {
    if (!graph || linkId === null || linkId === undefined) return null;
    if (typeof graph.getLink === "function") {
        const l = graph.getLink(linkId);
        if (l) return l;
    }
    if (graph.links) {
        if (typeof graph.links.get === "function") {
            const l = graph.links.get(linkId);
            if (l) return l;
        }
        if (graph.links[linkId]) {
            return graph.links[linkId];
        }
    }
    if (graph._links && typeof graph._links.get === "function") {
        const l = graph._links.get(linkId);
        if (l) return l;
    }
    return null;
}

function getDefaultState() {
    return {
        version: 1,
        activeTemplateName: "",
        nextBlockSeq: 1,
        blocks: [],
        segments: [],
    };
}

function computeNextBlockSeq(blocks, fallbackSeq = 1) {
    let maxNum = 0;
    for (const blk of blocks || []) {
        if (blk && typeof blk.id === "string") {
            const m = /^b_(\d+)$/.exec(blk.id);
            if (m) {
                const n = parseInt(m[1], 10);
                if (n > maxNum) maxNum = n;
            }
        }
    }
    return Math.max(Number(fallbackSeq) || 1, maxNum + 1);
}

function normalizeStateObject(raw) {
    const base = getDefaultState();
    if (!raw || typeof raw !== "object") return base;

    const blocks = [];
    const seenIds = new Set();
    const seenNames = new Set();
    let seq = computeNextBlockSeq(raw.blocks, raw.nextBlockSeq || 1);

    if (Array.isArray(raw.blocks)) {
        for (const item of raw.blocks) {
            if (!item || typeof item !== "object") continue;
            const name = typeof item.name === "string" ? item.name.trim() : "";
            if (!name || RESERVED_BLOCK_NAMES.has(name) || seenNames.has(name)) continue;
            seenNames.add(name);

            let id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : "";
            if (!id || seenIds.has(id)) {
                id = `b_${seq++}`;
            }
            seenIds.add(id);

            blocks.push({
                id,
                name,
                value: item.value === undefined || item.value === null ? "" : String(item.value),
            });
        }
    }

    const validBlockIds = new Set(blocks.map((b) => b.id));
    const rawSegments = Array.isArray(raw.segments) ? raw.segments : [];
    const segments = normalizeSegments(rawSegments, validBlockIds);

    return {
        version: 1,
        activeTemplateName: typeof raw.activeTemplateName === "string" ? raw.activeTemplateName : "",
        nextBlockSeq: computeNextBlockSeq(blocks, seq),
        blocks,
        segments,
    };
}

function sanitizePlainText(text) {
    if (text === undefined || text === null) return "";
    return String(text)
        .replace(/\r\n?/g, "\n")
        .replace(/[\v\f\u0085\u2028\u2029]/g, "\n")
        .replace(/\u00a0/g, " ")
        .replace(/[\u200b-\u200d\ufeff]/g, "");
}

function normalizeSegments(rawSegments, validBlockIds) {
    const merged = [];
    for (const seg of rawSegments || []) {
        if (!seg || typeof seg !== "object") continue;
        if (seg.type === "text") {
            const text = sanitizePlainText(seg.text);
            if (!text) continue;
            if (merged.length > 0 && merged[merged.length - 1].type === "text") {
                merged[merged.length - 1].text += text;
            } else {
                merged.push({ type: "text", text });
            }
        } else if (seg.type === "block") {
            const blockId = seg.blockId === undefined || seg.blockId === null ? "" : String(seg.blockId);
            if (!blockId) continue;
            if (validBlockIds && !validBlockIds.has(blockId)) continue;
            merged.push({ type: "block", blockId });
        }
    }
    return merged;
}

function ensureStylesInjected() {
    if (document.getElementById("ttb-template-textbox-styles")) return;
    const style = document.createElement("style");
    style.id = "ttb-template-textbox-styles";
    style.textContent = `
        .ttb-panel-wrapper {
            width: 100%;
            display: flex;
            flex-direction: column;
            box-sizing: border-box;
        }
        .ttb-panel {
            display: flex;
            flex-direction: column;
            gap: 6px;
            padding: 7px 8px;
            box-sizing: border-box;
            width: 100%;
            flex: 1;
            min-height: 0;
            background: #1a1d24;
            border: 1px solid #2f3542;
            border-radius: 6px;
            color: #e5e7eb;
            font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
            font-size: 12px;
            overflow: hidden;
        }
        .ttb-row {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-shrink: 0;
        }
        .ttb-input {
            flex: 1;
            min-width: 0;
            height: 25px;
            padding: 0 8px;
            background: #111318;
            border: 1px solid #353b48;
            border-radius: 4px;
            color: #f3f4f6;
            font-size: 12px;
            outline: none;
            box-sizing: border-box;
        }
        .ttb-input:focus {
            border-color: #3b82f6;
        }
        .ttb-btn {
            height: 25px;
            padding: 0 10px;
            border-radius: 4px;
            border: 1px solid #3b82f6;
            background: #2563eb;
            color: #ffffff;
            font-size: 12px;
            font-weight: 500;
            cursor: pointer;
            flex-shrink: 0;
            white-space: nowrap;
            transition: background 0.15s, opacity 0.15s;
        }
        .ttb-btn:hover:not(:disabled) {
            background: #1d4ed8;
        }
        .ttb-btn:disabled {
            opacity: 0.42;
            cursor: not-allowed;
            background: #374151;
            border-color: #4b5563;
            color: #9ca3af;
        }
        .ttb-btn-save {
            background: #15803d;
            border-color: #22c55e;
        }
        .ttb-btn-save:hover:not(:disabled) {
            background: #166534;
        }
        .ttb-select-trigger {
            flex: 1;
            min-width: 0;
            height: 25px;
            padding: 0 8px;
            background: #111318;
            border: 1px solid #353b48;
            border-radius: 4px;
            color: #e5e7eb;
            font-size: 12px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            cursor: pointer;
            user-select: none;
            box-sizing: border-box;
        }
        .ttb-select-trigger:hover {
            border-color: #4b5563;
        }
        .ttb-select-label {
            flex: 1;
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .ttb-dropdown-portal {
            position: fixed;
            z-index: 100020;
            background: #1c2028;
            border: 1px solid #3b4252;
            border-radius: 5px;
            box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55);
            max-height: 210px;
            overflow-y: auto;
            padding: 4px;
            box-sizing: border-box;
            font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
            font-size: 12px;
            color: #e5e7eb;
        }
        .ttb-dropdown-item {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            padding: 5px 8px;
            border-radius: 4px;
            cursor: pointer;
            user-select: none;
        }
        .ttb-dropdown-item:hover {
            background: #2b313e;
        }
        .ttb-dropdown-item.ttb-active {
            background: #1e3a5f;
            color: #93c5fd;
        }
        .ttb-dropdown-item-name {
            flex: 1;
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .ttb-dropdown-del {
            background: transparent;
            border: 1px solid transparent;
            color: #f87171;
            border-radius: 3px;
            padding: 1px 5px;
            font-size: 11px;
            cursor: pointer;
            flex-shrink: 0;
            line-height: 1.3;
        }
        .ttb-dropdown-del:hover {
            background: #450a0a;
            border-color: #ef4444;
        }
        .ttb-dropdown-del.ttb-confirm {
            background: #dc2626;
            border-color: #f87171;
            color: #ffffff;
        }
        .ttb-dropdown-empty {
            padding: 8px;
            color: #9ca3af;
            text-align: center;
            font-size: 11px;
        }
        .ttb-pool {
            display: flex;
            flex-wrap: nowrap;
            align-items: center;
            gap: 6px;
            height: 34px;
            min-height: 34px;
            padding: 0 7px;
            background: #12141a;
            border: 1px solid #2b303c;
            border-radius: 4px;
            overflow-x: auto;
            overflow-y: hidden;
            flex-shrink: 0;
            box-sizing: border-box;
            scrollbar-width: thin;
            scrollbar-color: #3f4656 transparent;
        }
        .ttb-pool::-webkit-scrollbar {
            height: 5px;
        }
        .ttb-pool::-webkit-scrollbar-thumb {
            background: #3f4656;
            border-radius: 3px;
        }
        .ttb-pool-empty {
            color: #6b7280;
            font-size: 11px;
            white-space: nowrap;
            user-select: none;
        }
        .ttb-pool-chip {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            height: 22px;
            padding: 0 5px 0 9px;
            border-radius: 999px;
            background: #1e3a5f;
            border: 1px solid #3b82f6;
            color: #dbeafe;
            font-size: 11px;
            font-weight: 500;
            white-space: nowrap;
            flex-shrink: 0;
            cursor: grab;
            user-select: none;
            -webkit-user-select: none;
        }
        .ttb-pool-chip:hover {
            background: #254a78;
            border-color: #60a5fa;
        }
        .ttb-pool-chip-del {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 15px;
            height: 15px;
            border-radius: 50%;
            font-size: 12px;
            line-height: 1;
            color: #93c5fd;
            cursor: pointer;
            transition: background 0.12s, color 0.12s;
        }
        .ttb-pool-chip-del:hover {
            background: #dc2626;
            color: #ffffff;
        }
        .ttb-editor-wrap {
            position: relative;
            flex: 1;
            min-height: 82px;
            display: flex;
            flex-direction: column;
            overflow: hidden;
        }
        .ttb-editor {
            display: block;
            text-align: left;
            flex: 1;
            width: 100%;
            height: 100%;
            padding: 7px 8px;
            box-sizing: border-box;
            background: #101217;
            border: 1px solid #2e3440;
            border-radius: 4px;
            color: #f3f4f6;
            font-size: 12px;
            line-height: 1.65;
            overflow-y: auto;
            overflow-x: hidden;
            white-space: pre-wrap;
            word-break: break-word;
            outline: none;
            cursor: text;
        }
        .ttb-editor:focus {
            border-color: #3b82f6;
        }
        .ttb-editor-placeholder {
            position: absolute;
            top: 7px;
            left: 9px;
            right: 9px;
            color: #525968;
            font-size: 12px;
            line-height: 1.65;
            pointer-events: none;
            user-select: none;
        }
        .ttb-caret-indicator {
            position: absolute;
            width: 2px;
            background: #38bdf8;
            box-shadow: 0 0 6px rgba(56, 189, 248, 0.9);
            border-radius: 1px;
            pointer-events: none;
            display: none;
            z-index: 20;
        }
        .ttb-inline-chip {
            display: inline-block;
            height: 19px;
            padding: 0 4px 0 7px;
            margin: 0 2px;
            vertical-align: middle;
            border-radius: 999px;
            background: #1e3a5f;
            border: 1px solid #3b82f6;
            color: #dbeafe;
            font-size: 11px;
            font-weight: 500;
            line-height: 17px;
            white-space: nowrap;
            cursor: grab;
            user-select: none;
            -webkit-user-select: none;
        }
        .ttb-inline-chip.ttb-dragging-source {
            opacity: 0.35;
        }
        .ttb-inline-chip-del {
            display: inline-block;
            width: 13px;
            height: 13px;
            margin-left: 4px;
            border-radius: 50%;
            font-size: 11px;
            line-height: 13px;
            text-align: center;
            vertical-align: middle;
            color: #93c5fd;
            cursor: pointer;
        }
        .ttb-inline-chip-del:hover {
            background: #dc2626;
            color: #ffffff;
        }
        .ttb-ghost-chip {
            position: fixed;
            z-index: 100050;
            pointer-events: none;
            display: inline-flex;
            align-items: center;
            gap: 4px;
            height: 22px;
            padding: 0 8px;
            border-radius: 999px;
            background: rgba(37, 99, 235, 0.92);
            border: 1px solid #93c5fd;
            color: #ffffff;
            font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
            font-size: 11px;
            font-weight: 500;
            box-shadow: 0 4px 14px rgba(0, 0, 0, 0.5);
            transform: translate(-50%, -50%);
            white-space: nowrap;
        }
        .ttb-status-tip {
            font-size: 11px;
            color: #93c5fd;
            padding: 0 2px;
            min-height: 14px;
            line-height: 14px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            flex-shrink: 0;
            display: none;
        }
    `;
    document.head.appendChild(style);
}

async function fetchPresetList() {
    try {
        const res = await api.fetchApi("/tools_test/template_textbox/preset/list");
        if (res.ok) {
            const list = await res.json();
            return Array.isArray(list) ? list : [];
        }
    } catch (e) {
        console.warn("[TemplateTextbox] 读取模板列表失败:", e);
    }
    return [];
}

async function savePreset(name, data) {
    try {
        const res = await api.fetchApi("/tools_test/template_textbox/preset/save", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, data }),
        });
        if (res.ok) {
            return await res.json();
        }
    } catch (e) {
        console.warn("[TemplateTextbox] 保存模板失败:", e);
    }
    return null;
}

async function deletePreset(name) {
    try {
        const res = await api.fetchApi("/tools_test/template_textbox/preset/delete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
        });
        if (res.ok) {
            return await res.json();
        }
    } catch (e) {
        console.warn("[TemplateTextbox] 删除模板失败:", e);
    }
    return null;
}

function getCaretRangeFromPoint(clientX, clientY) {
    if (typeof document.caretPositionFromPoint === "function") {
        const pos = document.caretPositionFromPoint(clientX, clientY);
        if (pos && pos.offsetNode) {
            const range = document.createRange();
            try {
                range.setStart(pos.offsetNode, pos.offset);
                range.collapse(true);
                return range;
            } catch (e) {
                return null;
            }
        }
    }
    if (typeof document.caretRangeFromPoint === "function") {
        return document.caretRangeFromPoint(clientX, clientY);
    }
    return null;
}

function extractPlainTextFromFragment(rootNode) {
    let out = "";
    const walk = (n) => {
        if (!n) return;
        if (n.nodeType === Node.TEXT_NODE) {
            out += sanitizePlainText(n.nodeValue || "");
            return;
        }
        if (n.nodeType !== Node.ELEMENT_NODE) return;
        if (n.classList && n.classList.contains("ttb-inline-chip")) {
            return;
        }
        if (n.tagName === "BR") {
            if (n.dataset && n.dataset.ttbSentinel === "true") return;
            out += "\n";
            return;
        }
        const isBlockTag = n.tagName === "DIV" || n.tagName === "P" || n.tagName === "LI";
        for (let child = n.firstChild; child; child = child.nextSibling) {
            walk(child);
        }
        if (isBlockTag && n.nextSibling) {
            out += "\n";
        }
    };
    for (let child = rootNode.firstChild; child; child = child.nextSibling) {
        walk(child);
    }
    return sanitizePlainText(out);
}

function extractSegmentsFromEditor(editorEl, validBlockIds) {
    const raw = [];
    const walk = (n, isTopLevelBlock = false) => {
        if (!n) return;
        if (n.nodeType === Node.TEXT_NODE) {
            const clean = sanitizePlainText(n.nodeValue);
            if (clean) {
                raw.push({ type: "text", text: clean });
            }
            return;
        }
        if (n.nodeType !== Node.ELEMENT_NODE) return;
        if (n.classList && n.classList.contains("ttb-inline-chip")) {
            const blockId = n.dataset?.blockId;
            if (blockId) {
                raw.push({ type: "block", blockId });
            }
            return;
        }
        if (n.tagName === "BR") {
            if (n.dataset && n.dataset.ttbSentinel === "true") return;
            raw.push({ type: "text", text: "\n" });
            return;
        }
        const isBlockTag = n.tagName === "DIV" || n.tagName === "P" || n.tagName === "LI";
        if (isBlockTag && !isTopLevelBlock && raw.length > 0) {
            raw.push({ type: "text", text: "\n" });
        }
        for (let child = n.firstChild; child; child = child.nextSibling) {
            walk(child, false);
        }
        if (isBlockTag && n.nextSibling) {
            raw.push({ type: "text", text: "\n" });
        }
    };

    for (let child = editorEl.firstChild; child; child = child.nextSibling) {
        walk(child, true);
    }
    return normalizeSegments(raw, validBlockIds);
}

app.registerExtension({
    name: EXTENSION_NAME,

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== TARGET_CLASS) return;

        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            const node = this;
            ensureStylesInjected();

            node._ttbState = getDefaultState();
            node._ttbPresetsCache = [];
            node._ttbDropdownPortal = null;
            node._ttbPendingInputLinks = null;
            node._ttbNeedsAfterConfigureSync = false;
            let lastDrawLayoutKey = "";
            let lastPanelLayoutKey = "";
            let appliedPanelH = 0;
            let isApplyingWrapperStyle = false;

            const stateWidget = node.widgets?.find((w) => w.name === "__template_state__");
            if (stateWidget) {
                stateWidget.type = "hidden";
                stateWidget.computeSize = () => [0, -4];
                stateWidget.serializeValue = async () => {
                    node._ttbSyncNativeWidgetsToState?.();
                    return JSON.stringify(node._ttbState);
                };
            }

            if (!node.size || node.size[0] < 380 || node.size[1] < 340) {
                node.size = [Math.max(380, node.size?.[0] || 380), Math.max(340, node.size?.[1] || 340)];
            }

            // ==================================================================
            // 构建一体化底部网页面板（5排）
            // ==================================================================
            const panelWrapper = document.createElement("div");
            panelWrapper.className = "ttb-panel-wrapper";
            const panel = document.createElement("div");
            panel.className = "ttb-panel";
            panelWrapper.appendChild(panel);

            // 第1排：保存名输入框 + 保存并覆盖按钮
            const row1 = document.createElement("div");
            row1.className = "ttb-row";
            const saveNameInput = document.createElement("input");
            saveNameInput.type = "text";
            saveNameInput.className = "ttb-input";
            saveNameInput.placeholder = "输入模板保存名称";
            const saveBtn = document.createElement("button");
            saveBtn.type = "button";
            saveBtn.className = "ttb-btn ttb-btn-save";
            saveBtn.textContent = "保存并覆盖";
            row1.appendChild(saveNameInput);
            row1.appendChild(saveBtn);

            // 第2排：加载模板下拉选择框
            const row2 = document.createElement("div");
            row2.className = "ttb-row";
            const selectTrigger = document.createElement("div");
            selectTrigger.className = "ttb-select-trigger";
            const selectLabel = document.createElement("span");
            selectLabel.className = "ttb-select-label";
            selectLabel.textContent = "选择加载模板...";
            const selectArrow = document.createElement("span");
            selectArrow.textContent = "▾";
            selectArrow.style.fontSize = "11px";
            selectArrow.style.color = "#9ca3af";
            selectTrigger.appendChild(selectLabel);
            selectTrigger.appendChild(selectArrow);
            row2.appendChild(selectTrigger);

            // 第3排：添加块名称输入框 + 新建块按钮
            const row3 = document.createElement("div");
            row3.className = "ttb-row";
            const blockNameInput = document.createElement("input");
            blockNameInput.type = "text";
            blockNameInput.className = "ttb-input";
            blockNameInput.placeholder = "输入新块名称";
            const addBlockBtn = document.createElement("button");
            addBlockBtn.type = "button";
            addBlockBtn.className = "ttb-btn";
            addBlockBtn.textContent = "新建块";
            addBlockBtn.disabled = true;
            row3.appendChild(blockNameInput);
            row3.appendChild(addBlockBtn);

            // 状态提示条（仅出错或提示重名时短暂显示）
            const statusTip = document.createElement("div");
            statusTip.className = "ttb-status-tip";

            // 第4排：胶囊池区域（单行横向滚动，鼠标滚轮直接横向滚动）
            const poolEl = document.createElement("div");
            poolEl.className = "ttb-pool";

            // 第5排：自定义多行富文本文本框
            const editorWrap = document.createElement("div");
            editorWrap.className = "ttb-editor-wrap";

            const editorEl = document.createElement("div");
            editorEl.className = "ttb-editor";
            try {
                editorEl.contentEditable = "plaintext-only";
            } catch (e) {
                editorEl.contentEditable = "true";
            }
            if (!editorEl.isContentEditable) {
                editorEl.contentEditable = "true";
            }
            editorEl.spellcheck = false;

            const placeholderEl = document.createElement("div");
            placeholderEl.className = "ttb-editor-placeholder";
            placeholderEl.textContent = "在此输入文本，或从上方胶囊区拖入块...";

            const caretIndicator = document.createElement("div");
            caretIndicator.className = "ttb-caret-indicator";

            editorWrap.appendChild(editorEl);
            editorWrap.appendChild(placeholderEl);
            editorWrap.appendChild(caretIndicator);

            panel.appendChild(row1);
            panel.appendChild(row2);
            panel.appendChild(row3);
            panel.appendChild(statusTip);
            panel.appendChild(poolEl);
            panel.appendChild(editorWrap);

            // 阻止输入组件键盘事件冒泡到 ComfyUI 画布（防止按 Backspace 删掉整个节点）
            const stopKeyboardPropagation = (el) => {
                ["keydown", "keyup", "keypress"].forEach((evt) => {
                    el.addEventListener(evt, (e) => {
                        e.stopPropagation();
                    });
                });
            };
            [saveNameInput, blockNameInput, editorEl].forEach(stopKeyboardPropagation);

            // 阻止面板内点击拖拽误拖动整个节点
            [saveNameInput, saveBtn, selectTrigger, blockNameInput, addBlockBtn, editorEl].forEach((el) => {
                el.addEventListener("pointerdown", (e) => e.stopPropagation());
                el.addEventListener("mousedown", (e) => e.stopPropagation());
            });

            // 第4排胶囊池鼠标滚轮横向滚动 + 拦截画布缩放
            poolEl.addEventListener(
                "wheel",
                (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
                    poolEl.scrollLeft += delta;
                },
                { passive: false }
            );
            poolEl.addEventListener("pointerdown", (e) => e.stopPropagation());
            poolEl.addEventListener("mousedown", (e) => e.stopPropagation());

            // 第5排编辑器垂直滚轮拦截画布缩放
            editorEl.addEventListener(
                "wheel",
                (e) => {
                    e.stopPropagation();
                },
                { passive: true }
            );

            let tipTimer = null;
            function showTip(msg, isWarn = false) {
                if (!msg) {
                    statusTip.style.display = "none";
                    statusTip.textContent = "";
                    return;
                }
                statusTip.style.display = "block";
                statusTip.style.color = isWarn ? "#fca5a5" : "#86efac";
                statusTip.textContent = msg;
                if (tipTimer) clearTimeout(tipTimer);
                tipTimer = setTimeout(() => {
                    statusTip.style.display = "none";
                }, 2600);
            }

            function updatePlaceholderVisibility() {
                const hasContent =
                    node._ttbState.segments.length > 0 &&
                    node._ttbState.segments.some(
                        (s) => s.type === "block" || (s.type === "text" && s.text.length > 0)
                    );
                placeholderEl.style.display = hasContent ? "none" : "block";
            }

            function syncStateToHiddenWidget() {
                const sw = node.widgets?.find((w) => w.name === "__template_state__");
                if (sw) {
                    sw.value = JSON.stringify(node._ttbState);
                }
            }

            node._ttbSyncNativeWidgetsToState = function () {
                const blkById = new Map(node._ttbState.blocks.map((b) => [b.id, b]));
                for (const w of node.widgets || []) {
                    if (w && w._isTtbBlockWidget && w._ttbBlockId && blkById.has(w._ttbBlockId)) {
                        blkById.get(w._ttbBlockId).value = w.value === undefined || w.value === null ? "" : String(w.value);
                    }
                }
                syncStateToHiddenWidget();
            };

            function updateAddBlockBtnState() {
                const rawName = blockNameInput.value.trim();
                const exists = node._ttbState.blocks.some((b) => b.name === rawName);
                const invalid = !rawName || exists || RESERVED_BLOCK_NAMES.has(rawName);
                addBlockBtn.disabled = invalid;
                if (exists && rawName) {
                    addBlockBtn.title = "已存在重名块";
                } else if (RESERVED_BLOCK_NAMES.has(rawName)) {
                    addBlockBtn.title = "名称不可为系统保留字";
                } else {
                    addBlockBtn.title = "";
                }
            }

            // ==================================================================
            // 创建正文内部胶囊元素
            // ==================================================================
            function createInlineChipElement(block) {
                const chip = document.createElement("span");
                chip.className = "ttb-inline-chip";
                chip.contentEditable = "false";
                chip.dataset.blockId = block.id;
                chip.dataset.blockName = block.name;

                const labelSpan = document.createElement("span");
                labelSpan.textContent = block.name;

                const delSpan = document.createElement("span");
                delSpan.className = "ttb-inline-chip-del";
                delSpan.textContent = "×";
                delSpan.title = "删除此块";

                delSpan.addEventListener("pointerdown", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                });
                delSpan.addEventListener("mousedown", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                });
                delSpan.addEventListener("click", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    chip.remove();
                    syncSegmentsFromEditor();
                });

                chip.addEventListener("pointerdown", (e) => {
                    if (e.target === delSpan) return;
                    e.preventDefault();
                    e.stopPropagation();
                    startChipDrag(e, { mode: "move", block, sourceChip: chip });
                });

                chip.appendChild(labelSpan);
                chip.appendChild(delSpan);
                return chip;
            }

            // ==================================================================
            // 渲染第5排富文本编辑器 & 同步 segments
            // ==================================================================
            function ensureTrailingSentinelIfNeeded() {
                // 仅在必要时维护末尾占位 <br>，避免每次输入拆掉重建导致光标跳动
                const validIds = new Set(node._ttbState.blocks.map((b) => b.id));
                const segs = extractSegmentsFromEditor(editorEl, validIds);
                const lastSeg = segs[segs.length - 1];
                const needsSentinel = Boolean(lastSeg && lastSeg.type === "text" && lastSeg.text.endsWith("\n"));

                const existingSentinels = Array.from(editorEl.querySelectorAll('br[data-ttb-sentinel="true"]'));
                if (!needsSentinel) {
                    existingSentinels.forEach((br) => br.remove());
                    return;
                }

                const lastChild = editorEl.lastChild;
                const alreadyValidAtEnd =
                    existingSentinels.length === 1 &&
                    lastChild === existingSentinels[0];
                if (alreadyValidAtEnd) {
                    return;
                }

                existingSentinels.forEach((br) => br.remove());
                const br = document.createElement("br");
                br.dataset.ttbSentinel = "true";
                editorEl.appendChild(br);
            }

            function renderEditorFromState() {
                const blockMap = new Map(node._ttbState.blocks.map((b) => [b.id, b]));
                editorEl.innerHTML = "";
                for (const seg of node._ttbState.segments) {
                    if (seg.type === "text") {
                        if (seg.text) {
                            editorEl.appendChild(document.createTextNode(seg.text));
                        }
                    } else if (seg.type === "block") {
                        const blk = blockMap.get(seg.blockId);
                        if (blk) {
                            editorEl.appendChild(createInlineChipElement(blk));
                        }
                    }
                }
                ensureTrailingSentinelIfNeeded();
                updatePlaceholderVisibility();
            }

            function syncSegmentsFromEditor() {
                const validIds = new Set(node._ttbState.blocks.map((b) => b.id));
                node._ttbState.segments = extractSegmentsFromEditor(editorEl, validIds);
                updatePlaceholderVisibility();
                syncStateToHiddenWidget();
            }

            // ==================================================================
            // 渲染第4排胶囊池
            // ==================================================================
            function renderPool() {
                poolEl.innerHTML = "";
                if (node._ttbState.blocks.length === 0) {
                    const empty = document.createElement("span");
                    empty.className = "ttb-pool-empty";
                    empty.textContent = "暂无块，请在上方输入名称并点击“新建块”";
                    poolEl.appendChild(empty);
                    return;
                }

                for (const blk of node._ttbState.blocks) {
                    const chip = document.createElement("span");
                    chip.className = "ttb-pool-chip";
                    chip.dataset.blockId = blk.id;

                    const textSpan = document.createElement("span");
                    textSpan.textContent = blk.name;

                    const delSpan = document.createElement("span");
                    delSpan.className = "ttb-pool-chip-del";
                    delSpan.textContent = "×";
                    delSpan.title = "删除该块及对应文本框";

                    delSpan.addEventListener("pointerdown", (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                    });
                    delSpan.addEventListener("mousedown", (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                    });
                    delSpan.addEventListener("click", (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        removeBlockById(blk.id);
                    });

                    chip.addEventListener("pointerdown", (e) => {
                        if (e.target === delSpan) return;
                        e.preventDefault();
                        e.stopPropagation();
                        startChipDrag(e, { mode: "insert", block: blk });
                    });

                    chip.appendChild(textSpan);
                    chip.appendChild(delSpan);
                    poolEl.appendChild(chip);
                }
            }

            // ==================================================================
            // 同步原生单行文本框控件与左侧输入插槽（保持从上到下排序且保留同名连线）
            // ==================================================================
            function estimateTopWidgetsAndSlotsHeight() {
                const nodeW = node.size?.[0] || 360;
                let slotH = 26;
                if (Array.isArray(node.inputs) && node.inputs.length > 0) {
                    // 注意现代前端里 widget 绑定的 slot 可能与 widget 同行，但经典模式可能占顶部槽位
                    let unlinkedStandalone = 0;
                    for (const inp of node.inputs) {
                        if (inp && !inp.widget) unlinkedStandalone++;
                    }
                    if (unlinkedStandalone > 0) {
                        slotH = Math.max(slotH, 22 + unlinkedStandalone * 20);
                    }
                }
                if (Array.isArray(node.outputs) && node.outputs.length > 0) {
                    slotH = Math.max(slotH, 22 + node.outputs.length * 20);
                }
                let widgetsH = slotH + 8;
                for (const w of node.widgets || []) {
                    if (w === node._ttbDomWidget) break;
                    if (!w || w.type === "hidden") continue;
                    let h = 24;
                    if (typeof w.computeSize === "function") {
                        const sz = w.computeSize(nodeW);
                        if (sz && sz[1] > 0) h = sz[1];
                    }
                    widgetsH += h + 6;
                }
                return widgetsH;
            }

            function syncBlocksToNodeNativeControls({ preserveLinks = true, syncInputs = true, syncWidgets = true, heightDelta = 0, pendingInputLinks = null } = {}) {
                node._ttbSyncNativeWidgetsToState?.();

                const blocks = node._ttbState.blocks;
                const graph = node.graph || app.graph;

                // 1. 同步输入插槽（按块名匹配保留连线，兼容新版 graph.links Map/getLink API）
                if (syncInputs) {
                    const oldInputs = Array.isArray(node.inputs) ? [...node.inputs] : [];
                    const hasPendingAuthoritative = pendingInputLinks instanceof Map;
                    const namesOrderMatch =
                        oldInputs.length === blocks.length &&
                        oldInputs.every((inp, idx) => inp && inp.name === blocks[idx].name);

                    const linksMatchPending = !hasPendingAuthoritative || oldInputs.every((inp) => {
                        const expectedLink = pendingInputLinks.has(inp.name) ? pendingInputLinks.get(inp.name) : null;
                        const actualLink = inp && inp.link !== null && inp.link !== undefined ? inp.link : null;
                        return actualLink === expectedLink;
                    });

                    const pendingAllInOld = !hasPendingAuthoritative || Array.from(pendingInputLinks.keys()).every((name) =>
                        oldInputs.some((inp) => inp && inp.name === name)
                    );

                    const exactMatch = namesOrderMatch && linksMatchPending && pendingAllInOld;

                    const isPureAppend =
                        oldInputs.length < blocks.length &&
                        oldInputs.every((inp, idx) => inp && inp.name === blocks[idx].name) &&
                        linksMatchPending &&
                        pendingAllInOld;

                    if (exactMatch) {
                        // 顺序、名称与连线归属完全一致，补齐缺失的 widget 绑定描述即可，不动任何连线
                        for (let i = 0; i < oldInputs.length; i++) {
                            if (!oldInputs[i].widget) {
                                oldInputs[i].widget = {
                                    name: blocks[i].name,
                                    config: ["STRING", { default: blocks[i].value ?? "", multiline: false }],
                                };
                            }
                        }
                    } else if (isPureAppend) {
                        for (let i = oldInputs.length; i < blocks.length; i++) {
                            const blk = blocks[i];
                            if (typeof node.addInput === "function") {
                                node.addInput(blk.name, "STRING", {
                                    widget: {
                                        name: blk.name,
                                        config: ["STRING", { default: blk.value ?? "", multiline: false }],
                                    },
                                });
                            }
                        }
                    } else {
                        const preservedLinks = new Map();
                        const usedLinkIds = new Set();
                        const blockNameSet = new Set(blocks.map((b) => b.name));

                        if (preserveLinks && graph) {
                            // 若处于工作流重载阶段，优先严格以存档 info.inputs 的块名->连线ID为唯一依据，
                            // 不与可能已被前端向上偏移的 oldInputs 做并集，并按 linkId 去重防止一根线传染到多行
                            let usedPendingSource = false;
                            if (hasPendingAuthoritative) {
                                for (const [inpName, linkId] of pendingInputLinks.entries()) {
                                    if (!blockNameSet.has(inpName)) continue;
                                    const linkKey = String(linkId);
                                    if (usedLinkIds.has(linkKey)) continue;
                                    const linkObj = getLinkFromGraph(graph, linkId);
                                    if (
                                        linkObj &&
                                        linkObj.origin_id !== undefined &&
                                        linkObj.origin_slot !== undefined &&
                                        (linkObj.target_id === undefined || String(linkObj.target_id) === String(node.id))
                                    ) {
                                        usedLinkIds.add(linkKey);
                                        preservedLinks.set(inpName, {
                                            origin_id: linkObj.origin_id,
                                            origin_slot: linkObj.origin_slot,
                                        });
                                        usedPendingSource = true;
                                    }
                                }
                            }

                            // 仅在非重载（增删块/切换模板）或复制粘贴导致存档旧 linkId 全部失效时，才从当前 oldInputs 读取
                            if (!hasPendingAuthoritative || (pendingInputLinks.size > 0 && !usedPendingSource)) {
                                for (const inp of oldInputs) {
                                    if (!inp || !blockNameSet.has(inp.name)) continue;
                                    if (inp.link === null || inp.link === undefined) continue;
                                    const linkKey = String(inp.link);
                                    if (usedLinkIds.has(linkKey)) continue;
                                    const linkObj = getLinkFromGraph(graph, inp.link);
                                    if (
                                        linkObj &&
                                        linkObj.origin_id !== undefined &&
                                        linkObj.origin_slot !== undefined &&
                                        (linkObj.target_id === undefined || String(linkObj.target_id) === String(node.id))
                                    ) {
                                        usedLinkIds.add(linkKey);
                                        preservedLinks.set(inp.name, {
                                            origin_id: linkObj.origin_id,
                                            origin_slot: linkObj.origin_slot,
                                        });
                                    }
                                }
                            }
                        }

                        // 非重载阶段若仍有现存连线未能解析出源节点信息，说明图连线表尚未就绪，绝不贸然拆除旧槽位
                        const hasUnresolvedLiveLink =
                            preserveLinks &&
                            !hasPendingAuthoritative &&
                            oldInputs.some(
                                (inp) =>
                                    inp &&
                                    blockNameSet.has(inp.name) &&
                                    inp.link !== null &&
                                    inp.link !== undefined &&
                                    !preservedLinks.has(inp.name)
                            );

                        if (hasUnresolvedLiveLink) {
                            return false;
                        }

                        for (let i = oldInputs.length - 1; i >= 0; i--) {
                            if (oldInputs[i]?.link != null && typeof node.disconnectInput === "function") {
                                node.disconnectInput(i);
                            }
                            if (typeof node.removeInput === "function") {
                                node.removeInput(i);
                            }
                        }

                        for (let i = 0; i < blocks.length; i++) {
                            const blk = blocks[i];
                            if (typeof node.addInput === "function") {
                                node.addInput(blk.name, "STRING", {
                                    widget: {
                                        name: blk.name,
                                        config: ["STRING", { default: blk.value ?? "", multiline: false }],
                                    },
                                });
                            }
                        }

                        if (preserveLinks && graph) {
                            for (let i = 0; i < blocks.length; i++) {
                                const conn = preservedLinks.get(blocks[i].name);
                                if (conn) {
                                    const originNode = graph.getNodeById(conn.origin_id);
                                    if (originNode && typeof originNode.connect === "function") {
                                        originNode.connect(conn.origin_slot, node, i);
                                    }
                                }
                            }
                        }
                    }
                }

                // 2. 就地复用原生单行文本框控件，仅增删变更项并保持 blocks 从上到下顺序
                if (syncWidgets) {
                    const currentWidgets = Array.isArray(node.widgets) ? node.widgets : [];
                    const reusableById = new Map();
                    const reusableByName = new Map();
                    for (const w of currentWidgets) {
                        if (!w) continue;
                        if (w._isTtbBlockWidget) {
                            if (w._ttbBlockId) reusableById.set(w._ttbBlockId, w);
                            if (w.name) reusableByName.set(w.name, w);
                        }
                    }

                    const keptDynamicWidgets = [];
                    const usedSet = new Set();

                    const bindWidgetHandlers = (w) => {
                        if (w._ttbBoundHandlers) return;
                        w._ttbBoundHandlers = true;
                        const origCb = w.callback;
                        w.callback = function (val) {
                            if (origCb) origCb.apply(this, arguments);
                            const target = node._ttbState.blocks.find((b) => b.id === w._ttbBlockId);
                            if (target) {
                                target.value = val === undefined || val === null ? "" : String(val);
                                syncStateToHiddenWidget();
                            }
                        };

                        if (w.inputEl) {
                            w.inputEl.addEventListener("input", () => {
                                const target = node._ttbState.blocks.find((b) => b.id === w._ttbBlockId);
                                if (target) {
                                    target.value = String(w.inputEl.value ?? "");
                                    syncStateToHiddenWidget();
                                }
                            });
                        }
                    };

                    for (const blk of blocks) {
                        let w = reusableById.get(blk.id) || reusableByName.get(blk.name) || null;
                        if (w && usedSet.has(w)) {
                            w = null;
                        }
                        if (!w) {
                            if (app.widgets?.STRING) {
                                const created = app.widgets.STRING(
                                    node,
                                    blk.name,
                                    ["STRING", { default: blk.value ?? "", multiline: false }],
                                    app
                                );
                                w = created && created.widget ? created.widget : node.widgets[node.widgets.length - 1];
                            } else if (typeof node.addWidget === "function") {
                                w = node.addWidget("text", blk.name, blk.value ?? "", () => { }, { multiline: false });
                            }
                        }

                        if (w) {
                            usedSet.add(w);
                            const nextVal = blk.value ?? "";
                            w.name = blk.name;
                            w.value = nextVal;
                            if (w.inputEl && w.inputEl.value !== String(nextVal)) {
                                w.inputEl.value = String(nextVal);
                            }
                            w.options = w.options || {};
                            w.options.multiline = false;
                            w._isTtbBlockWidget = true;
                            w._ttbBlockId = blk.id;
                            bindWidgetHandlers(w);
                            keptDynamicWidgets.push(w);
                        }
                    }

                    // 仅移除已删除块对应的旧动态控件
                    const obsoleteWidgets = (node.widgets || []).filter((w) => w && w._isTtbBlockWidget && !usedSet.has(w));
                    for (const w of obsoleteWidgets) {
                        if (typeof node.removeWidget === "function") {
                            node.removeWidget(w);
                        } else {
                            const idx = node.widgets.indexOf(w);
                            if (idx !== -1) node.widgets.splice(idx, 1);
                        }
                    }

                    // 重排 widgets：系统隐藏控件在前 -> 动态块控件严格按 blocks 顺序 -> domWidget 始终在最末尾
                    if (Array.isArray(node.widgets)) {
                        const leadingWidgets = node.widgets.filter((w) => w && !w._isTtbBlockWidget && w !== node._ttbDomWidget);
                        const ordered = [...leadingWidgets, ...keptDynamicWidgets];
                        if (node._ttbDomWidget) {
                            ordered.push(node._ttbDomWidget);
                        }
                        node.widgets.length = 0;
                        node.widgets.push(...ordered);
                    }
                }

                // 3. 按剪辑加载器同款逻辑联动调整节点高度，防止挤压底部 5 排面板
                const expectedTopY = estimateTopWidgetsAndSlotsHeight();
                const neededMinH = expectedTopY + MIN_PANEL_HEIGHT + BOTTOM_MARGIN;
                const curW = Math.max(360, node.size?.[0] || 360);
                let nextH = node.size?.[1] || neededMinH;
                if (heightDelta > 0) {
                    nextH = Math.max(nextH + heightDelta, neededMinH);
                } else if (heightDelta < 0) {
                    nextH = Math.max(neededMinH, nextH + heightDelta);
                } else {
                    nextH = Math.max(nextH, neededMinH);
                }
                if (nextH !== node.size?.[1] || curW !== node.size?.[0]) {
                    node.size[0] = curW;
                    node.size[1] = nextH;
                    if (typeof node.setSize === "function") {
                        node.setSize([curW, nextH]);
                    }
                }

                if (node._ttbDomWidget && (syncInputs || syncWidgets)) {
                    node._ttbDomWidget.last_y = 0;
                }
                lastDrawLayoutKey = "";
                updatePanelDimensions(true);
                node.graph?.setDirtyCanvas(true, true);
                return true;
            }

            // ==================================================================
            // 底部面板动态高度计算与强锁保护（完全对齐 VideoClipLoader 逻辑）
            // ==================================================================
            function getSafePanelGeometry(yCandidate, ignoreCachedY = false) {
                const nodeW = (node && node.size && node.size[0]) ? node.size[0] : 380;
                const nodeH = (node && node.size && node.size[1]) ? node.size[1] : 340;
                const dw = node._ttbDomWidget;
                const maxValidY = Math.max(40, nodeH - 20);

                if (!ignoreCachedY && typeof yCandidate === "number" && !isNaN(yCandidate) && yCandidate > 16 && yCandidate < maxValidY) {
                    if (dw) dw.last_y = yCandidate;
                }

                let realTopY = ignoreCachedY
                    ? 0
                    : (dw && typeof dw.last_y === "number" && dw.last_y > 16 && dw.last_y < maxValidY
                        ? dw.last_y
                        : (dw && typeof dw.y === "number" && dw.y > 16 && dw.y < maxValidY ? dw.y : 0));

                if (!realTopY || realTopY < 20) {
                    realTopY = estimateTopWidgetsAndSlotsHeight();
                }

                const availH = Math.max(MIN_PANEL_HEIGHT, Math.floor(nodeH - realTopY - BOTTOM_MARGIN));
                return { safeTopY: realTopY, availH, nodeW };
            }

            function applyLockedPanelHeight(availH) {
                const hStr = `${availH}px`;
                const minStr = `${MIN_PANEL_HEIGHT}px`;
                appliedPanelH = availH;
                if (
                    panelWrapper.style.height === hStr &&
                    panelWrapper.style.maxHeight === hStr &&
                    panelWrapper.style.minHeight === minStr
                ) {
                    return false;
                }
                isApplyingWrapperStyle = true;
                try {
                    panelWrapper.style.setProperty("height", hStr, "important");
                    panelWrapper.style.setProperty("max-height", hStr, "important");
                    panelWrapper.style.setProperty("min-height", minStr, "important");
                } finally {
                    isApplyingWrapperStyle = false;
                }
                return true;
            }

            const styleGuardObserver = (typeof MutationObserver !== "undefined")
                ? new MutationObserver(() => {
                    if (isApplyingWrapperStyle) return;
                    if (appliedPanelH >= MIN_PANEL_HEIGHT) {
                        applyLockedPanelHeight(appliedPanelH);
                    }
                })
                : null;
            if (styleGuardObserver) {
                styleGuardObserver.observe(panelWrapper, { attributes: true, attributeFilter: ["style"] });
            }

            function updatePanelDimensions(forceUpdate = false) {
                if (!node || !node.size) return;
                const { availH, nodeW } = getSafePanelGeometry();
                const hStr = `${availH}px`;
                const minStr = `${MIN_PANEL_HEIGHT}px`;
                const styleDrifted = (
                    panelWrapper.style.height !== hStr ||
                    panelWrapper.style.maxHeight !== hStr ||
                    panelWrapper.style.minHeight !== minStr
                );
                const layoutKey = `${availH}_${nodeW}_${node._ttbState.blocks.length}`;
                if (!forceUpdate && !styleDrifted && layoutKey === lastPanelLayoutKey) {
                    return;
                }
                lastPanelLayoutKey = layoutKey;
                applyLockedPanelHeight(availH);
            }

            // ==================================================================
            // 添加块 & 删除块逻辑
            // ==================================================================
            function addNewBlock() {
                const name = blockNameInput.value.trim();
                if (!name) return;
                if (RESERVED_BLOCK_NAMES.has(name)) {
                    showTip("该名称为系统保留字，请更换名称", true);
                    return;
                }
                if (node._ttbState.blocks.some((b) => b.name === name)) {
                    showTip(`已存在名为「${name}」的块`, true);
                    return;
                }

                node._ttbSyncNativeWidgetsToState?.();
                const seq = computeNextBlockSeq(node._ttbState.blocks, node._ttbState.nextBlockSeq);
                node._ttbState.nextBlockSeq = seq + 1;
                node._ttbState.blocks.push({
                    id: `b_${seq}`,
                    name,
                    value: "",
                });

                blockNameInput.value = "";
                updateAddBlockBtnState();
                renderPool();
                syncBlocksToNodeNativeControls({ preserveLinks: true, syncInputs: true, heightDelta: 28 });
                syncStateToHiddenWidget();
            }

            function removeBlockById(blockId) {
                node._ttbSyncNativeWidgetsToState?.();
                const idx = node._ttbState.blocks.findIndex((b) => b.id === blockId);
                if (idx === -1) return;

                node._ttbState.blocks.splice(idx, 1);
                const validIds = new Set(node._ttbState.blocks.map((b) => b.id));
                node._ttbState.segments = normalizeSegments(node._ttbState.segments, validIds);

                renderPool();
                renderEditorFromState();
                syncBlocksToNodeNativeControls({ preserveLinks: true, syncInputs: true, heightDelta: -28 });
                syncStateToHiddenWidget();
            }

            blockNameInput.addEventListener("input", () => {
                updateAddBlockBtnState();
            });
            blockNameInput.addEventListener("keydown", (e) => {
                if (e.key === "Enter" && !e.isComposing) {
                    e.preventDefault();
                    if (!addBlockBtn.disabled) {
                        addNewBlock();
                    }
                }
            });
            addBlockBtn.addEventListener("click", () => {
                addNewBlock();
            });

            // ==================================================================
            // 第5排编辑器交互：纯文本洗刷、换行、粘贴纯文本、复制纯文本、拖拽放置与移动胶囊
            // ==================================================================
            function getLogicalCaretOffsetInEditor() {
                const sel = window.getSelection();
                if (!sel || sel.rangeCount === 0) return null;
                const range = sel.getRangeAt(0);
                if (!editorEl.contains(range.startContainer)) return null;

                let units = 0;
                let found = false;

                const countNode = (n) => {
                    if (found) return;
                    if (n === range.startContainer) {
                        if (n.nodeType === Node.TEXT_NODE) {
                            units += sanitizePlainText((n.nodeValue || "").slice(0, range.startOffset)).length;
                            found = true;
                            return;
                        }
                        if (n.nodeType === Node.ELEMENT_NODE) {
                            const children = n.childNodes;
                            const limit = Math.min(range.startOffset, children.length);
                            for (let i = 0; i < limit; i++) {
                                countNode(children[i]);
                                if (found) return;
                            }
                            found = true;
                            return;
                        }
                    }

                    if (n.nodeType === Node.TEXT_NODE) {
                        units += sanitizePlainText(n.nodeValue || "").length;
                        return;
                    }
                    if (n.nodeType !== Node.ELEMENT_NODE) return;
                    if (n.classList && n.classList.contains("ttb-inline-chip")) {
                        if (n.contains(range.startContainer)) {
                            found = true;
                            return;
                        }
                        units += 1;
                        return;
                    }
                    if (n.tagName === "BR") {
                        if (!(n.dataset && n.dataset.ttbSentinel === "true")) {
                            units += 1;
                        }
                        return;
                    }
                    const isBlockTag = n.tagName === "DIV" || n.tagName === "P" || n.tagName === "LI";
                    for (let child = n.firstChild; child; child = child.nextSibling) {
                        countNode(child);
                        if (found) return;
                    }
                    if (isBlockTag && n.nextSibling) {
                        units += 1;
                    }
                };

                countNode(editorEl);
                return units;
            }

            function restoreLogicalCaretOffsetInEditor(targetUnits) {
                if (targetUnits === null || targetUnits === undefined) return;
                const sel = window.getSelection();
                if (!sel) return;

                let remaining = Math.max(0, targetUnits);
                const range = document.createRange();

                for (let child = editorEl.firstChild; child; child = child.nextSibling) {
                    if (child.nodeType === Node.TEXT_NODE) {
                        const len = (child.nodeValue || "").length;
                        if (remaining <= len) {
                            range.setStart(child, remaining);
                            range.collapse(true);
                            sel.removeAllRanges();
                            sel.addRange(range);
                            return;
                        }
                        remaining -= len;
                    } else if (child.nodeType === Node.ELEMENT_NODE && child.classList?.contains("ttb-inline-chip")) {
                        if (remaining === 0) {
                            range.setStartBefore(child);
                            range.collapse(true);
                            sel.removeAllRanges();
                            sel.addRange(range);
                            return;
                        }
                        remaining -= 1;
                        if (remaining === 0) {
                            range.setStartAfter(child);
                            range.collapse(true);
                            sel.removeAllRanges();
                            sel.addRange(range);
                            return;
                        }
                    }
                }

                const sentinel = editorEl.querySelector('br[data-ttb-sentinel="true"]');
                if (sentinel) {
                    range.setStartBefore(sentinel);
                } else {
                    range.selectNodeContents(editorEl);
                    range.collapse(false);
                }
                range.collapse(true);
                sel.removeAllRanges();
                sel.addRange(range);
            }

            function hasDirtyDomInEditor() {
                for (let child = editorEl.firstChild; child; child = child.nextSibling) {
                    if (child.nodeType === Node.TEXT_NODE) {
                        const val = child.nodeValue || "";
                        if (/[\r\v\f\u0085\u2028\u2029\u00a0\u200b-\u200d\ufeff]/.test(val)) {
                            return true;
                        }
                        continue;
                    }
                    if (child.nodeType === Node.ELEMENT_NODE) {
                        if (child.classList?.contains("ttb-inline-chip")) continue;
                        if (child.tagName === "BR" && child.dataset?.ttbSentinel === "true") continue;
                        return true;
                    }
                    return true;
                }
                return false;
            }

            function scrubEditorToPlainTextIfDirty() {
                if (!hasDirtyDomInEditor()) return false;
                const caretUnits = getLogicalCaretOffsetInEditor();
                const validIds = new Set(node._ttbState.blocks.map((b) => b.id));
                node._ttbState.segments = extractSegmentsFromEditor(editorEl, validIds);
                renderEditorFromState();
                restoreLogicalCaretOffsetInEditor(caretUnits);
                return true;
            }

            function insertTextNodeAtSelection(rawText) {
                const text = sanitizePlainText(rawText);
                const sel = window.getSelection();
                if (!sel || sel.rangeCount === 0) return;
                const range = sel.getRangeAt(0);
                if (!editorEl.contains(range.commonAncestorContainer)) return;

                // 防止光标落在 sentinel <br> 之后
                const sentinel = editorEl.querySelector('br[data-ttb-sentinel="true"]');
                if (sentinel && range.startContainer === editorEl) {
                    const sentinelIdx = Array.prototype.indexOf.call(editorEl.childNodes, sentinel);
                    if (sentinelIdx !== -1 && range.startOffset > sentinelIdx) {
                        range.setStartBefore(sentinel);
                        range.collapse(true);
                    }
                }

                if (!range.collapsed) {
                    range.deleteContents();
                }

                if (range.startContainer.nodeType === Node.TEXT_NODE) {
                    const tn = range.startContainer;
                    const off = range.startOffset;
                    const val = tn.nodeValue || "";
                    tn.nodeValue = val.slice(0, off) + text + val.slice(off);
                    const nextOff = off + text.length;
                    range.setStart(tn, nextOff);
                    range.collapse(true);
                    sel.removeAllRanges();
                    sel.addRange(range);
                    return;
                }

                const textNode = document.createTextNode(text);
                range.insertNode(textNode);

                // 如果紧挨着前后 TextNode，就地合并，避免产生零散文本片段卡住左右键
                let finalNode = textNode;
                let finalOffset = text.length;
                if (textNode.previousSibling && textNode.previousSibling.nodeType === Node.TEXT_NODE) {
                    const prev = textNode.previousSibling;
                    const prevLen = (prev.nodeValue || "").length;
                    prev.nodeValue = (prev.nodeValue || "") + (textNode.nodeValue || "");
                    textNode.remove();
                    finalNode = prev;
                    finalOffset = prevLen + text.length;
                }
                if (finalNode.nextSibling && finalNode.nextSibling.nodeType === Node.TEXT_NODE) {
                    const nxt = finalNode.nextSibling;
                    finalNode.nodeValue = (finalNode.nodeValue || "") + (nxt.nodeValue || "");
                    nxt.remove();
                }

                range.setStart(finalNode, finalOffset);
                range.collapse(true);
                sel.removeAllRanges();
                sel.addRange(range);
            }

            editorEl.addEventListener("keydown", (e) => {
                if ((e.ctrlKey || e.metaKey) && !e.altKey) {
                    const lower = e.key.toLowerCase();
                    if (lower === "b" || lower === "i" || lower === "u") {
                        e.preventDefault();
                        return;
                    }
                }
                if (e.key === "Enter" && !e.isComposing) {
                    e.preventDefault();
                    insertTextNodeAtSelection("\n");
                    ensureTrailingSentinelIfNeeded();
                    syncSegmentsFromEditor();
                }
            });

            editorEl.addEventListener("beforeinput", (e) => {
                const it = e.inputType || "";
                if (it.startsWith("format") || it === "insertLink") {
                    e.preventDefault();
                }
            });

            editorEl.addEventListener("input", () => {
                scrubEditorToPlainTextIfDirty();
                ensureTrailingSentinelIfNeeded();
                syncSegmentsFromEditor();
            });

            editorEl.addEventListener("paste", (e) => {
                e.preventDefault();
                const raw = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
                const txt = sanitizePlainText(raw);
                if (txt) {
                    insertTextNodeAtSelection(txt);
                    ensureTrailingSentinelIfNeeded();
                    syncSegmentsFromEditor();
                }
            });

            editorEl.addEventListener("dragover", (e) => {
                if (e.dataTransfer) {
                    e.preventDefault();
                }
            });

            editorEl.addEventListener("drop", (e) => {
                e.preventDefault();
                const raw = e.dataTransfer ? e.dataTransfer.getData("text/plain") : "";
                const txt = sanitizePlainText(raw);
                if (!txt) return;
                const dropRange = computeDropRange(e.clientX, e.clientY);
                if (dropRange) {
                    const sel = window.getSelection();
                    sel?.removeAllRanges();
                    sel?.addRange(dropRange);
                }
                insertTextNodeAtSelection(txt);
                ensureTrailingSentinelIfNeeded();
                syncSegmentsFromEditor();
            });

            editorEl.addEventListener("copy", (e) => {
                const sel = window.getSelection();
                if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
                const range = sel.getRangeAt(0);
                if (!editorEl.contains(range.commonAncestorContainer)) return;
                const frag = range.cloneContents();
                const pureText = extractPlainTextFromFragment(frag);
                if (e.clipboardData) {
                    e.clipboardData.setData("text/plain", pureText);
                    e.preventDefault();
                }
            });

            editorEl.addEventListener("cut", (e) => {
                const sel = window.getSelection();
                if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
                const range = sel.getRangeAt(0);
                if (!editorEl.contains(range.commonAncestorContainer)) return;
                const frag = range.cloneContents();
                const pureText = extractPlainTextFromFragment(frag);
                if (e.clipboardData) {
                    e.clipboardData.setData("text/plain", pureText);
                    e.preventDefault();
                    range.deleteContents();
                    ensureTrailingSentinelIfNeeded();
                    syncSegmentsFromEditor();
                }
            });

            function computeDropRange(clientX, clientY) {
                const edRect = editorEl.getBoundingClientRect();
                if (
                    clientX < edRect.left ||
                    clientX > edRect.right ||
                    clientY < edRect.top ||
                    clientY > edRect.bottom
                ) {
                    return null;
                }

                let range = getCaretRangeFromPoint(clientX, clientY);
                if (range && editorEl.contains(range.startContainer)) {
                    const containerEl =
                        range.startContainer.nodeType === Node.ELEMENT_NODE
                            ? range.startContainer
                            : range.startContainer.parentElement;
                    const insideChip = containerEl?.closest?.(".ttb-inline-chip");
                    if (insideChip && editorEl.contains(insideChip)) {
                        const chipRect = insideChip.getBoundingClientRect();
                        const newRange = document.createRange();
                        if (clientX < chipRect.left + chipRect.width / 2) {
                            newRange.setStartBefore(insideChip);
                        } else {
                            newRange.setStartAfter(insideChip);
                        }
                        newRange.collapse(true);
                        return newRange;
                    }
                    // 禁止插入到 sentinel br 之后
                    const sentinel = editorEl.querySelector('br[data-ttb-sentinel="true"]');
                    if (
                        sentinel &&
                        range.startContainer === editorEl &&
                        range.startOffset > Array.prototype.indexOf.call(editorEl.childNodes, sentinel)
                    ) {
                        const fixed = document.createRange();
                        fixed.setStartBefore(sentinel);
                        fixed.collapse(true);
                        return fixed;
                    }
                    return range;
                }

                // 如果点击落在文本下方空白区域，落点贴到编辑器内容末尾
                const fallback = document.createRange();
                const sentinel = editorEl.querySelector('br[data-ttb-sentinel="true"]');
                if (sentinel) {
                    fallback.setStartBefore(sentinel);
                } else {
                    fallback.selectNodeContents(editorEl);
                    fallback.collapse(false);
                }
                fallback.collapse(true);
                return fallback;
            }

            function updateCaretIndicatorForRange(range) {
                if (!range) {
                    caretIndicator.style.display = "none";
                    return;
                }

                let caretRect = null;
                const rects = range.getClientRects();
                if (rects && rects.length > 0 && rects[0].height > 0) {
                    caretRect = rects[0];
                } else {
                    const probe = document.createElement("span");
                    probe.textContent = "\u200b";
                    probe.style.display = "inline";
                    const cloned = range.cloneRange();
                    cloned.insertNode(probe);
                    const pRect = probe.getBoundingClientRect();
                    probe.remove();
                    if (pRect && pRect.height > 0) {
                        caretRect = pRect;
                    }
                }

                if (!caretRect) {
                    caretIndicator.style.display = "none";
                    return;
                }

                const wrapRect = editorWrap.getBoundingClientRect();
                const scaleX = wrapRect.width > 0 ? editorWrap.offsetWidth / wrapRect.width : 1;
                const scaleY = wrapRect.height > 0 ? editorWrap.offsetHeight / wrapRect.height : 1;

                const localX = (caretRect.left - wrapRect.left) * scaleX;
                const localY = (caretRect.top - wrapRect.top) * scaleY;
                const localH = Math.max(14, caretRect.height * scaleY);

                caretIndicator.style.left = `${Math.max(4, Math.min(editorWrap.offsetWidth - 6, localX))}px`;
                caretIndicator.style.top = `${Math.max(4, Math.min(editorWrap.offsetHeight - localH - 4, localY))}px`;
                caretIndicator.style.height = `${localH}px`;
                caretIndicator.style.display = "block";
            }

            function startChipDrag(startEvent, { mode, block, sourceChip = null }) {
                const startX = startEvent.clientX;
                const startY = startEvent.clientY;
                let hasMoved = mode === "insert";
                let ghostEl = null;
                let activeDropRange = null;

                const ensureGhost = (x, y) => {
                    if (!ghostEl) {
                        ghostEl = document.createElement("div");
                        ghostEl.className = "ttb-ghost-chip";
                        ghostEl.textContent = block.name;
                        document.body.appendChild(ghostEl);
                        if (mode === "move" && sourceChip) {
                            sourceChip.classList.add("ttb-dragging-source");
                        }
                    }
                    ghostEl.style.left = `${x}px`;
                    ghostEl.style.top = `${y}px`;
                };

                if (hasMoved) {
                    ensureGhost(startX, startY);
                }

                const onPointerMove = (e) => {
                    const dx = e.clientX - startX;
                    const dy = e.clientY - startY;
                    if (!hasMoved && Math.hypot(dx, dy) < 4) return;
                    hasMoved = true;
                    ensureGhost(e.clientX, e.clientY);

                    activeDropRange = computeDropRange(e.clientX, e.clientY);
                    updateCaretIndicatorForRange(activeDropRange);
                };

                const cleanup = () => {
                    window.removeEventListener("pointermove", onPointerMove, true);
                    window.removeEventListener("pointerup", onPointerUp, true);
                    window.removeEventListener("pointercancel", onPointerUp, true);
                    if (ghostEl) {
                        ghostEl.remove();
                        ghostEl = null;
                    }
                    if (sourceChip) {
                        sourceChip.classList.remove("ttb-dragging-source");
                    }
                    caretIndicator.style.display = "none";
                };

                const onPointerUp = (e) => {
                    const finalRange = hasMoved ? computeDropRange(e.clientX, e.clientY) : null;
                    cleanup();

                    if (!hasMoved || !finalRange) return;

                    if (mode === "insert") {
                        const newChip = createInlineChipElement(block);
                        finalRange.insertNode(newChip);
                        const after = document.createRange();
                        after.setStartAfter(newChip);
                        after.collapse(true);
                        const sel = window.getSelection();
                        sel?.removeAllRanges();
                        sel?.addRange(after);
                    } else if (mode === "move" && sourceChip) {
                        // 用临时锚点标记精确目标落位，避免移除原胶囊后索引偏移
                        const marker = document.createElement("span");
                        finalRange.insertNode(marker);
                        if (marker !== sourceChip && !sourceChip.contains(marker)) {
                            sourceChip.remove();
                            marker.parentNode?.insertBefore(sourceChip, marker);
                        }
                        marker.remove();

                        const after = document.createRange();
                        after.setStartAfter(sourceChip);
                        after.collapse(true);
                        const sel = window.getSelection();
                        sel?.removeAllRanges();
                        sel?.addRange(after);
                    }

                    ensureTrailingSentinelIfNeeded();
                    syncSegmentsFromEditor();
                };

                window.addEventListener("pointermove", onPointerMove, true);
                window.addEventListener("pointerup", onPointerUp, true);
                window.addEventListener("pointercancel", onPointerUp, true);
            }

            // ==================================================================
            // 第1 & 2排：模板保存、下拉切换、删除模板（presets/template_textbox）
            // ==================================================================
            function closeTemplateDropdown() {
                if (node._ttbDropdownPortal) {
                    node._ttbDropdownPortal.remove();
                    node._ttbDropdownPortal = null;
                }
                if (node._ttbOutsideClickHandler) {
                    window.removeEventListener("pointerdown", node._ttbOutsideClickHandler, true);
                    node._ttbOutsideClickHandler = null;
                }
            }

            function applyTemplateData(presetName, templateData) {
                const oldCount = node._ttbState.blocks.length;
                const normalized = normalizeStateObject(templateData);
                normalized.activeTemplateName = presetName || "";
                node._ttbState = normalized;

                const newCount = node._ttbState.blocks.length;
                const deltaH = (newCount - oldCount) * 28;

                selectLabel.textContent = presetName || "选择加载模板...";
                if (presetName) {
                    saveNameInput.value = presetName;
                }

                renderPool();
                renderEditorFromState();
                syncBlocksToNodeNativeControls({ preserveLinks: true, syncInputs: true, heightDelta: deltaH });
                syncStateToHiddenWidget();
                updateAddBlockBtnState();
            }

            async function refreshPresetsList(showDropdownAfter = false) {
                const list = await fetchPresetList();
                node._ttbPresetsCache = list;
                if (
                    node._ttbState.activeTemplateName &&
                    list.some((p) => p.name === node._ttbState.activeTemplateName)
                ) {
                    selectLabel.textContent = node._ttbState.activeTemplateName;
                } else if (!node._ttbState.activeTemplateName) {
                    selectLabel.textContent = "选择加载模板...";
                }
                if (showDropdownAfter && node._ttbDropdownPortal) {
                    renderDropdownItems(node._ttbDropdownPortal);
                }
            }

            function renderDropdownItems(portalEl) {
                portalEl.innerHTML = "";
                const presets = node._ttbPresetsCache || [];
                if (presets.length === 0) {
                    const emptyEl = document.createElement("div");
                    emptyEl.className = "ttb-dropdown-empty";
                    emptyEl.textContent = "暂无已保存模板";
                    portalEl.appendChild(emptyEl);
                    return;
                }

                for (const preset of presets) {
                    const item = document.createElement("div");
                    item.className = "ttb-dropdown-item";
                    if (preset.name === node._ttbState.activeTemplateName) {
                        item.classList.add("ttb-active");
                    }

                    const nameSpan = document.createElement("span");
                    nameSpan.className = "ttb-dropdown-item-name";
                    nameSpan.textContent = preset.name;

                    const delBtn = document.createElement("button");
                    delBtn.type = "button";
                    delBtn.className = "ttb-dropdown-del";
                    delBtn.textContent = "删除";
                    delBtn.title = "删除该模板文件";

                    let confirmPending = false;
                    let confirmResetTimer = null;

                    delBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
                    delBtn.addEventListener("click", async (e) => {
                        e.stopPropagation();
                        if (!confirmPending) {
                            confirmPending = true;
                            delBtn.classList.add("ttb-confirm");
                            delBtn.textContent = "确认删除";
                            confirmResetTimer = setTimeout(() => {
                                confirmPending = false;
                                delBtn.classList.remove("ttb-confirm");
                                delBtn.textContent = "删除";
                            }, 2500);
                            return;
                        }
                        if (confirmResetTimer) clearTimeout(confirmResetTimer);
                        const res = await deletePreset(preset.name);
                        if (res && res.success) {
                            if (node._ttbState.activeTemplateName === preset.name) {
                                node._ttbState.activeTemplateName = "";
                                selectLabel.textContent = "选择加载模板...";
                                syncStateToHiddenWidget();
                            }
                            showTip(`已删除模板「${preset.name}」`);
                            await refreshPresetsList(true);
                        } else {
                            showTip("删除模板失败", true);
                        }
                    });

                    item.addEventListener("click", () => {
                        applyTemplateData(preset.name, preset.data);
                        closeTemplateDropdown();
                        showTip(`已加载模板「${preset.name}」`);
                    });

                    item.appendChild(nameSpan);
                    item.appendChild(delBtn);
                    portalEl.appendChild(item);
                }
            }

            selectTrigger.addEventListener("click", async (e) => {
                e.stopPropagation();
                if (node._ttbDropdownPortal) {
                    closeTemplateDropdown();
                    return;
                }

                await refreshPresetsList(false);

                const rect = selectTrigger.getBoundingClientRect();
                const portal = document.createElement("div");
                portal.className = "ttb-dropdown-portal";
                portal.style.left = `${rect.left}px`;
                portal.style.top = `${rect.bottom + 3}px`;
                portal.style.width = `${Math.max(160, rect.width)}px`;

                portal.addEventListener("pointerdown", (ev) => ev.stopPropagation());
                portal.addEventListener("wheel", (ev) => ev.stopPropagation(), { passive: true });

                renderDropdownItems(portal);
                document.body.appendChild(portal);
                node._ttbDropdownPortal = portal;

                node._ttbOutsideClickHandler = (ev) => {
                    if (
                        node._ttbDropdownPortal &&
                        !node._ttbDropdownPortal.contains(ev.target) &&
                        !selectTrigger.contains(ev.target)
                    ) {
                        closeTemplateDropdown();
                    }
                };
                window.addEventListener("pointerdown", node._ttbOutsideClickHandler, true);
            });

            saveBtn.addEventListener("click", async () => {
                const tplName = saveNameInput.value.trim();
                if (!tplName) {
                    showTip("请先输入模板保存名称", true);
                    saveNameInput.focus();
                    return;
                }

                node._ttbSyncNativeWidgetsToState?.();
                const payload = {
                    version: 1,
                    blocks: node._ttbState.blocks.map((b) => ({
                        id: b.id,
                        name: b.name,
                        value: b.value ?? "",
                    })),
                    segments: node._ttbState.segments.map((s) =>
                        s.type === "text" ? { type: "text", text: s.text } : { type: "block", blockId: s.blockId }
                    ),
                };

                const res = await savePreset(tplName, payload);
                if (res && res.success) {
                    node._ttbState.activeTemplateName = res.name;
                    saveNameInput.value = res.name;
                    selectLabel.textContent = res.name;
                    syncStateToHiddenWidget();
                    showTip(`模板「${res.name}」已保存并覆盖`);
                    await refreshPresetsList(false);
                } else {
                    showTip("模板保存失败，请检查名称是否合法", true);
                }
            });

            // ==================================================================
            // 注册 DOMWidget 并挂接尺寸、重绘、重载与销毁生命周期
            // ==================================================================
            if (typeof node.addDOMWidget === "function") {
                const domWidget = node.addDOMWidget("template_textbox_panel", "custom_ui", panelWrapper, {
                    serialize: false,
                    hideInPanel: true,
                    getHeight() {
                        return getSafePanelGeometry().availH;
                    },
                    getMinHeight() {
                        return MIN_PANEL_HEIGHT;
                    },
                    getValue() {
                        return "";
                    },
                    setValue() { },
                });

                node._ttbDomWidget = domWidget;

                // 立即锁死初始尺寸，防止首帧与选中瞬间高度闪烁
                applyLockedPanelHeight(getSafePanelGeometry().availH);

                // computeSize 仅返回固定最小边界，避免与当前 node.size[1] 形成反馈环
                domWidget.computeSize = () => [340, MIN_PANEL_HEIGHT];

                const origDraw = domWidget.draw;
                domWidget.draw = function (ctx, targetNode, widgetWidth, y, widgetHeight) {
                    const { safeTopY, availH } = getSafePanelGeometry(y);
                    if (origDraw) {
                        origDraw.call(this, ctx, targetNode, widgetWidth, safeTopY, availH);
                    }
                    const hStr = `${availH}px`;
                    const minStr = `${MIN_PANEL_HEIGHT}px`;
                    const styleDrifted = (
                        panelWrapper.style.height !== hStr ||
                        panelWrapper.style.maxHeight !== hStr ||
                        panelWrapper.style.minHeight !== minStr
                    );
                    const drawKey = `${safeTopY}_${node.size?.[0] || 0}_${node.size?.[1] || 0}_${node._ttbState.blocks.length}`;
                    if (styleDrifted || drawKey !== lastDrawLayoutKey) {
                        lastDrawLayoutKey = drawKey;
                        updatePanelDimensions(styleDrifted);
                    }
                };
            }

            // 选中/取消选中瞬间立即重申并锁死高度，防止新版前端重绘触发底边收缩
            chainCallback(node, "onSelected", function () {
                lastDrawLayoutKey = "";
                updatePanelDimensions(true);
                requestAnimationFrame(() => updatePanelDimensions(true));
            });
            chainCallback(node, "onDeselected", function () {
                lastDrawLayoutKey = "";
                updatePanelDimensions(true);
                requestAnimationFrame(() => updatePanelDimensions(true));
            });

            node._ttbRunDeferredConfigureSync = function () {
                if (!node._ttbNeedsAfterConfigureSync) return;
                const pending = node._ttbPendingInputLinks;
                const ok = syncBlocksToNodeNativeControls({
                    preserveLinks: true,
                    syncInputs: true,
                    syncWidgets: true,
                    heightDelta: 0,
                    pendingInputLinks: pending,
                });
                if (ok) {
                    node._ttbNeedsAfterConfigureSync = false;
                    node._ttbPendingInputLinks = null;
                }
            };

            node._ttbRestoreFromStateJson = function (rawJson, info = null) {
                let parsed = {};
                if (typeof rawJson === "string" && rawJson.trim()) {
                    try {
                        parsed = JSON.parse(rawJson);
                    } catch (e) {
                        parsed = {};
                    }
                } else if (rawJson && typeof rawJson === "object") {
                    parsed = rawJson;
                }

                node._ttbState = normalizeStateObject(parsed);
                if (node._ttbState.activeTemplateName) {
                    selectLabel.textContent = node._ttbState.activeTemplateName;
                    saveNameInput.value = node._ttbState.activeTemplateName;
                } else {
                    selectLabel.textContent = "选择加载模板...";
                }

                // 仅以存档 info.inputs 的块名->连线ID为唯一来源，并按 linkId 去重，避免与 node.inputs 合并产生重复连线
                const pendingLinks = new Map();
                const seenLinkIds = new Set();
                if (info && Array.isArray(info.inputs)) {
                    for (const inp of info.inputs) {
                        if (inp && inp.name && inp.link !== null && inp.link !== undefined) {
                            const linkKey = String(inp.link);
                            if (seenLinkIds.has(linkKey)) continue;
                            seenLinkIds.add(linkKey);
                            pendingLinks.set(inp.name, inp.link);
                        }
                    }
                } else if (Array.isArray(node.inputs)) {
                    for (const inp of node.inputs) {
                        if (inp && inp.name && inp.link !== null && inp.link !== undefined) {
                            const linkKey = String(inp.link);
                            if (seenLinkIds.has(linkKey)) continue;
                            seenLinkIds.add(linkKey);
                            pendingLinks.set(inp.name, inp.link);
                        }
                    }
                }
                node._ttbPendingInputLinks = pendingLinks;
                node._ttbNeedsAfterConfigureSync = true;

                renderPool();
                renderEditorFromState();
                // 仅就地同步文本框控件；输入槽与连线的对齐推迟到全图连线加载完成后的 onAfterGraphConfigured
                syncBlocksToNodeNativeControls({ preserveLinks: true, syncInputs: false, syncWidgets: true, heightDelta: 0 });
                updateAddBlockBtnState();
                syncStateToHiddenWidget();

                // 兼容复制粘贴单节点（不会触发 onAfterGraphConfigured）的情况
                setTimeout(() => {
                    if (node._ttbNeedsAfterConfigureSync) {
                        node._ttbRunDeferredConfigureSync?.();
                    }
                }, 0);
            };

            chainCallback(node, "onResize", function () {
                lastDrawLayoutKey = "";
                updatePanelDimensions(true);
            });

            const origOnSerialize = node.onSerialize;
            node.onSerialize = function (o) {
                node._ttbSyncNativeWidgetsToState?.();
                if (origOnSerialize) {
                    origOnSerialize.apply(this, arguments);
                }
                if (o && Array.isArray(o.widgets_values)) {
                    const swIdx = (node.widgets || []).findIndex((w) => w && w.name === "__template_state__");
                    if (swIdx !== -1) {
                        o.widgets_values[swIdx] = JSON.stringify(node._ttbState);
                    }
                }
            };

            const origOnRemoved = node.onRemoved;
            node.onRemoved = function () {
                styleGuardObserver?.disconnect();
                closeTemplateDropdown();
                if (origOnRemoved) {
                    origOnRemoved.apply(this, arguments);
                }
            };

            // 初始化空白节点界面并后台拉取模板列表
            renderPool();
            renderEditorFromState();
            refreshPresetsList(false);
        });

        chainCallback(nodeType.prototype, "onConfigure", function (info) {
            const node = this;
            const sw = node.widgets?.find((w) => w.name === "__template_state__");
            let raw = sw?.value;
            if ((!raw || raw === "{}") && info && Array.isArray(info.widgets_values) && info.widgets_values.length > 0) {
                raw = info.widgets_values[0];
            }
            if (typeof node._ttbRestoreFromStateJson === "function") {
                node._ttbRestoreFromStateJson(raw, info);
            }
        });

        chainCallback(nodeType.prototype, "onAfterGraphConfigured", function () {
            if (typeof this._ttbRunDeferredConfigureSync === "function") {
                this._ttbRunDeferredConfigureSync();
            }
        });
    },
});
