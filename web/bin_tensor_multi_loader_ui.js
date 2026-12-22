import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const TARGET_NODE_KINDS = {
    LoadImageBinTensorTest: "image",
};

const DEFAULT_WIDTH = 370;
const DEFAULT_HEIGHT = 480;
const MIN_PANEL_HEIGHT = 310;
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

function ensureStylesInjected() {
    if (document.getElementById("tt-bin-multi-loader-styles")) return;
    const style = document.createElement("style");
    style.id = "tt-bin-multi-loader-styles";
    style.textContent = `
        .tt-bml-panel-wrapper {
            width: 100%;
            display: flex;
            flex-direction: column;
            box-sizing: border-box;
        }
        .tt-bml-panel {
            display: flex;
            flex-direction: column;
            gap: 6px;
            padding: 7px;
            width: 100%;
            flex: 1;
            min-height: 0;
            box-sizing: border-box;
            background: #131722;
            border: 1px solid #2b3345;
            border-radius: 6px;
            color: #e2e8f0;
            font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
            font-size: 12px;
            user-select: none;
            overflow: hidden;
        }
        .tt-bml-tabs {
            display: flex;
            align-items: stretch;
            gap: 4px;
            padding: 3px;
            background: #0c0f17;
            border: 1px solid #222938;
            border-radius: 5px;
            flex-shrink: 0;
        }
        .tt-bml-tab {
            flex: 1;
            min-width: 0;
            height: 28px;
            padding: 0 8px;
            border-radius: 4px;
            border: 1px solid transparent;
            background: transparent;
            color: #94a3b8;
            font-size: 12px;
            font-weight: 500;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 5px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            transition: all 0.15s ease;
        }
        .tt-bml-tab:hover:not(.active) {
            color: #e2e8f0;
            background: #171e2e;
        }
        .tt-bml-tab.active {
            background: linear-gradient(180deg, #1e3a8a 0%, #1d4ed8 100%);
            border-color: #60a5fa;
            color: #ffffff;
            font-weight: 600;
            box-shadow: 0 1px 4px rgba(29, 78, 216, 0.4);
        }
        .tt-bml-body {
            flex: 1;
            min-height: 0;
            display: flex;
            flex-direction: column;
            gap: 6px;
            overflow: hidden;
        }
        .tt-bml-scroll {
            flex: 1;
            min-height: 0;
            overflow-y: auto;
            overflow-x: hidden;
            background: #0c0f17;
            border: 1px solid #222938;
            border-radius: 5px;
            padding: 4px;
            display: flex;
            flex-direction: column;
            gap: 4px;
        }
        .tt-bml-scroll::-webkit-scrollbar {
            width: 6px;
        }
        .tt-bml-scroll::-webkit-scrollbar-thumb {
            background: #334155;
            border-radius: 3px;
        }
        .tt-bml-scroll::-webkit-scrollbar-track {
            background: transparent;
        }
        .tt-bml-empty {
            margin: auto;
            padding: 20px 12px;
            text-align: center;
            color: #64748b;
            font-size: 12px;
            line-height: 1.6;
        }
        .tt-bml-entry-bar {
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 5px 7px;
            background: #1a2130;
            border: 1px solid #2c374d;
            border-radius: 4px;
            cursor: grab;
            transition: background 0.12s, border-color 0.12s, opacity 0.12s;
            flex-shrink: 0;
        }
        .tt-bml-entry-bar:hover {
            background: #212a3d;
            border-color: #475569;
        }
        .tt-bml-entry-bar.dragging {
            opacity: 0.55;
            border-color: #60a5fa;
            background: #1e3a8a;
            cursor: grabbing;
        }
        .tt-bml-drag-grip {
            color: #64748b;
            font-size: 13px;
            line-height: 1;
            flex-shrink: 0;
        }
        .tt-bml-index-badge {
            min-width: 22px;
            height: 18px;
            padding: 0 4px;
            border-radius: 3px;
            background: #0f172a;
            border: 1px solid #334155;
            color: #38bdf8;
            font-family: monospace;
            font-size: 11px;
            display: flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
        }
        .tt-bml-entry-info {
            flex: 1;
            min-width: 0;
            display: flex;
            flex-direction: column;
            gap: 1px;
        }
        .tt-bml-entry-name {
            color: #f1f5f9;
            font-size: 12px;
            font-weight: 500;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .tt-bml-entry-dir {
            color: #64748b;
            font-size: 10px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            font-family: monospace;
        }
        .tt-bml-remove-btn {
            width: 20px;
            height: 20px;
            border: none;
            border-radius: 3px;
            background: transparent;
            color: #94a3b8;
            font-size: 12px;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
        }
        .tt-bml-remove-btn:hover {
            background: #7f1d1d;
            color: #fecaca;
        }
        .tt-bml-footer-bar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            padding: 0 2px;
            font-size: 11px;
            color: #94a3b8;
            flex-shrink: 0;
        }
        .tt-bml-mini-btn {
            height: 22px;
            padding: 0 8px;
            border-radius: 4px;
            border: 1px solid #334155;
            background: #1e293b;
            color: #cbd5e1;
            font-size: 11px;
            cursor: pointer;
            flex-shrink: 0;
        }
        .tt-bml-mini-btn:hover {
            background: #334155;
            color: #ffffff;
        }
        .tt-bml-tree-folder {
            display: flex;
            align-items: center;
            gap: 5px;
            padding: 4px 6px;
            border-radius: 4px;
            cursor: pointer;
            color: #e2e8f0;
            font-weight: 500;
            flex-shrink: 0;
        }
        .tt-bml-tree-folder:hover {
            background: #1a2333;
        }
        .tt-bml-tree-folder.pick-target:hover {
            background: #1e3a8a;
            outline: 1px dashed #60a5fa;
        }
        .tt-bml-tree-file {
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 4px 6px;
            border-radius: 4px;
            border: 1px solid transparent;
            cursor: pointer;
            color: #cbd5e1;
            flex-shrink: 0;
            transition: background 0.1s, border-color 0.1s;
        }
        .tt-bml-tree-file:hover {
            background: #182132;
        }
        .tt-bml-tree-file.pick-target:hover {
            background: #312e81;
            outline: 1px dashed #a78bfa;
        }
        .tt-bml-tree-file.selected {
            background: linear-gradient(90deg, rgba(30, 58, 138, 0.85) 0%, rgba(29, 78, 216, 0.65) 100%);
            border-color: #60a5fa;
            color: #ffffff;
            font-weight: 500;
        }
        .tt-bml-tree-label {
            flex: 1;
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .tt-bml-tree-count {
            font-size: 10px;
            color: #64748b;
            font-family: monospace;
            flex-shrink: 0;
        }
        .tt-bml-batch-box {
            display: flex;
            flex-direction: column;
            gap: 5px;
            padding: 6px;
            background: #171d2b;
            border: 1px solid #2b3548;
            border-radius: 5px;
            flex-shrink: 0;
        }
        .tt-bml-batch-row {
            display: flex;
            align-items: center;
            gap: 5px;
        }
        .tt-bml-input {
            flex: 1;
            min-width: 0;
            height: 24px;
            padding: 0 7px;
            background: #0b0e15;
            border: 1px solid #334155;
            border-radius: 4px;
            color: #f1f5f9;
            font-size: 11px;
            outline: none;
            box-sizing: border-box;
        }
        .tt-bml-input:focus {
            border-color: #3b82f6;
        }
        .tt-bml-pick-btn {
            height: 24px;
            padding: 0 8px;
            border-radius: 4px;
            border: 1px solid #475569;
            background: #1e293b;
            color: #e2e8f0;
            font-size: 11px;
            cursor: pointer;
            white-space: nowrap;
            flex-shrink: 0;
        }
        .tt-bml-pick-btn:hover {
            border-color: #60a5fa;
            background: #273549;
        }
        .tt-bml-pick-btn.picking {
            background: #b45309;
            border-color: #fbbf24;
            color: #ffffff;
            font-weight: 600;
        }
        .tt-bml-batch-btn {
            flex: 1;
            height: 25px;
            padding: 0 10px;
            border-radius: 4px;
            border: 1px solid #3b82f6;
            background: #2563eb;
            color: #ffffff;
            font-size: 11px;
            font-weight: 600;
            cursor: pointer;
        }
        .tt-bml-batch-btn:hover {
            background: #1d4ed8;
        }
    `;
    document.head.appendChild(style);
}

function splitPathParts(relPath) {
    const clean = String(relPath || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const idx = clean.lastIndexOf("/");
    if (idx === -1) {
        return { dir: "", name: clean };
    }
    return {
        dir: clean.slice(0, idx),
        name: clean.slice(idx + 1),
    };
}

function extractPrefixFromFilename(filename) {
    const stem = String(filename || "").replace(/\.pkl$/i, "");
    return stem.replace(/\d+$/, "");
}

function naturalCompare(a, b) {
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

function findFolderNode(roots, targetFolderPath) {
    const norm = String(targetFolderPath || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!norm) return null;
    const normLower = norm.toLowerCase();

    function dfs(node, shortPath) {
        if (!node) return null;
        if (String(node.path || "").toLowerCase() === normLower) {
            return node;
        }
        if (shortPath && shortPath.toLowerCase() === normLower) {
            return node;
        }
        for (const child of node.folders || []) {
            const childShort = shortPath ? `${shortPath}/${child.name}` : child.name;
            const hit = dfs(child, childShort);
            if (hit) return hit;
        }
        return null;
    }

    for (const r of roots || []) {
        const rootAlias = String(r?.path || "").split("/")[0] || "";
        const hit = dfs(r, rootAlias);
        if (hit) return hit;
    }
    return null;
}

const activeLoaderInstances = new Set();

function setupBinMultiLoaderUI(node, nodeKind) {
    ensureStylesInjected();
    activeLoaderInstances.add(node);
    const subDataFolder = "image_bin_tensor_data";

    const state = {
        mode: "list", // "list" (加载条目) | "select" (选择条目)
        selectedFiles: [],
        treeRoots: [],
        treeLoaded: false,
        loadingTree: false,
        expandedPaths: new Set([`output/${subDataFolder}`, `input/${subDataFolder}`]),
        pickerMode: null, // null | "folder" | "prefix"
    };
    node._ttBmlState = state;

    const hideStateWidget = () => {
        if (!node.widgets) return;
        const w = node.widgets.find((item) => item && item.name === "selected_files_json");
        if (w) {
            w.type = "hidden";
            w.computeSize = () => [0, -4];
            if (w.element) w.element.style.display = "none";
            if (w.inputEl) w.inputEl.style.display = "none";
        }
    };
    hideStateWidget();

    const syncStateToWidget = () => {
        const w = node.widgets?.find((item) => item && item.name === "selected_files_json");
        const serialized = JSON.stringify(state.selectedFiles);
        if (w) {
            w.value = serialized;
        }
        node.properties = node.properties || {};
        node.properties.selected_files_json = serialized;
    };

    const loadStateFromRaw = (raw) => {
        let arr = [];
        if (Array.isArray(raw)) {
            arr = raw;
        } else if (typeof raw === "string" && raw.trim()) {
            try {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) arr = parsed;
            } catch (e) {
                arr = [];
            }
        }
        const seen = new Set();
        const cleaned = [];
        for (const item of arr) {
            if (typeof item === "string") {
                const norm = item.replace(/\\/g, "/").trim();
                if (norm && !seen.has(norm)) {
                    seen.add(norm);
                    cleaned.push(norm);
                }
            }
        }
        state.selectedFiles = cleaned;
        syncStateToWidget();
    };

    // ---------------- DOM 结构构建 ----------------
    const panelWrapper = document.createElement("div");
    panelWrapper.className = "tt-bml-panel-wrapper";
    const panel = document.createElement("div");
    panel.className = "tt-bml-panel";
    panelWrapper.appendChild(panel);

    // 阻止滚动事件在可滚动容器内部触发画布缩放
    panel.addEventListener("wheel", (e) => {
        const scrollEl = e.target.closest?.(".tt-bml-scroll");
        if (scrollEl && scrollEl.scrollHeight > scrollEl.clientHeight) {
            e.stopPropagation();
        }
    }, { passive: true });

    const tabsBar = document.createElement("div");
    tabsBar.className = "tt-bml-tabs";

    const tabListBtn = document.createElement("button");
    tabListBtn.type = "button";
    tabListBtn.className = "tt-bml-tab active";

    const tabSelectBtn = document.createElement("button");
    tabSelectBtn.type = "button";
    tabSelectBtn.className = "tt-bml-tab";
    tabSelectBtn.textContent = "📂 选择条目";

    tabsBar.appendChild(tabListBtn);
    tabsBar.appendChild(tabSelectBtn);
    panel.appendChild(tabsBar);

    const bodyArea = document.createElement("div");
    bodyArea.className = "tt-bml-body";
    panel.appendChild(bodyArea);

    const listScroll = document.createElement("div");
    listScroll.className = "tt-bml-scroll";

    const listFooter = document.createElement("div");
    listFooter.className = "tt-bml-footer-bar";
    const listCountInfo = document.createElement("span");
    const clearAllBtn = document.createElement("button");
    clearAllBtn.type = "button";
    clearAllBtn.className = "tt-bml-mini-btn";
    clearAllBtn.textContent = "🗑️ 清空列表";
    listFooter.appendChild(listCountInfo);
    listFooter.appendChild(clearAllBtn);

    const treeScroll = document.createElement("div");
    treeScroll.className = "tt-bml-scroll";

    const batchBox = document.createElement("div");
    batchBox.className = "tt-bml-batch-box";

    const folderRow = document.createElement("div");
    folderRow.className = "tt-bml-batch-row";
    const folderInput = document.createElement("input");
    folderInput.type = "text";
    folderInput.className = "tt-bml-input";
    folderInput.placeholder = `文件夹路径 (如 output/${subDataFolder})`;
    const folderPickBtn = document.createElement("button");
    folderPickBtn.type = "button";
    folderPickBtn.className = "tt-bml-pick-btn";
    folderPickBtn.textContent = "🎯 拾取文件夹";
    folderRow.appendChild(folderInput);
    folderRow.appendChild(folderPickBtn);

    const prefixRow = document.createElement("div");
    prefixRow.className = "tt-bml-batch-row";
    const prefixInput = document.createElement("input");
    prefixInput.type = "text";
    prefixInput.className = "tt-bml-input";
    prefixInput.placeholder = "前缀名 (留空则选中该文件夹下全部文件)";
    const prefixPickBtn = document.createElement("button");
    prefixPickBtn.type = "button";
    prefixPickBtn.className = "tt-bml-pick-btn";
    prefixPickBtn.textContent = "🎯 拾取前缀";
    prefixRow.appendChild(prefixInput);
    prefixRow.appendChild(prefixPickBtn);

    const actionRow = document.createElement("div");
    actionRow.className = "tt-bml-batch-row";
    const batchLoadBtn = document.createElement("button");
    batchLoadBtn.type = "button";
    batchLoadBtn.className = "tt-bml-batch-btn";
    batchLoadBtn.textContent = "⚡ 批量选中匹配文件";
    const refreshTreeBtn = document.createElement("button");
    refreshTreeBtn.type = "button";
    refreshTreeBtn.className = "tt-bml-mini-btn";
    refreshTreeBtn.title = "刷新目录树";
    refreshTreeBtn.textContent = "🔄 刷新";
    actionRow.appendChild(batchLoadBtn);
    actionRow.appendChild(refreshTreeBtn);

    batchBox.appendChild(folderRow);
    batchBox.appendChild(prefixRow);
    batchBox.appendChild(actionRow);

    // 阻止文本框事件被画布快捷键劫持
    for (const inp of [folderInput, prefixInput]) {
        inp.addEventListener("pointerdown", (e) => e.stopPropagation());
        inp.addEventListener("keydown", (e) => e.stopPropagation());
    }

    function updatePickerButtons() {
        folderPickBtn.classList.toggle("picking", state.pickerMode === "folder");
        folderPickBtn.textContent = state.pickerMode === "folder" ? "🎯 点击文件夹 (取消)" : "🎯 拾取文件夹";
        prefixPickBtn.classList.toggle("picking", state.pickerMode === "prefix");
        prefixPickBtn.textContent = state.pickerMode === "prefix" ? "🎯 点击文件 (取消)" : "🎯 拾取前缀";
    }

    function updateTabs() {
        const count = state.selectedFiles.length;
        tabListBtn.textContent = `📋 加载条目 (${count})`;
        tabSelectBtn.textContent = "📂 选择条目";
        tabListBtn.classList.toggle("active", state.mode === "list");
        tabSelectBtn.classList.toggle("active", state.mode === "select");
    }

    // ---------------- 加载条目模式：指针拖拽重排渲染 ----------------
    let dragInfo = null;

    function attachDragToBar(bar, fileIdx) {
        bar.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            if (e.target.closest(".tt-bml-remove-btn")) return;
            e.stopPropagation();

            const startY = e.clientY;
            let moved = false;
            let currentIdx = fileIdx;

            const onPointerMove = (moveEvent) => {
                const dy = moveEvent.clientY - startY;
                if (!moved && Math.abs(dy) < 4) return;
                if (!moved) {
                    moved = true;
                    bar.classList.add("dragging");
                    dragInfo = { currentIdx };
                }

                const bars = Array.from(listScroll.querySelectorAll(".tt-bml-entry-bar"));
                const mouseY = moveEvent.clientY;
                let targetIdx = currentIdx;

                for (let i = 0; i < bars.length; i++) {
                    if (i === currentIdx) continue;
                    const rect = bars[i].getBoundingClientRect();
                    const mid = rect.top + rect.height / 2;
                    if (i < currentIdx && mouseY < mid) {
                        targetIdx = i;
                        break;
                    }
                    if (i > currentIdx && mouseY > mid) {
                        targetIdx = i;
                    }
                }

                if (targetIdx !== currentIdx) {
                    const [movedItem] = state.selectedFiles.splice(currentIdx, 1);
                    state.selectedFiles.splice(targetIdx, 0, movedItem);
                    currentIdx = targetIdx;
                    syncStateToWidget();
                    renderLoadedList(currentIdx);
                }
            };

            const onPointerUp = () => {
                window.removeEventListener("pointermove", onPointerMove);
                window.removeEventListener("pointerup", onPointerUp);
                window.removeEventListener("pointercancel", onPointerUp);
                if (dragInfo) {
                    dragInfo = null;
                    renderLoadedList(-1);
                } else {
                    bar.classList.remove("dragging");
                }
            };

            window.addEventListener("pointermove", onPointerMove);
            window.addEventListener("pointerup", onPointerUp);
            window.addEventListener("pointercancel", onPointerUp);
        });
    }

    function renderLoadedList(draggingIdx = -1) {
        updateTabs();
        listScroll.innerHTML = "";

        if (state.selectedFiles.length === 0) {
            const empty = document.createElement("div");
            empty.className = "tt-bml-empty";
            empty.innerHTML = "暂无已选文件<br>请点击右上角「选择条目」选项卡勾选文件<br>或直接在上方手动路径框中填入单个文件";
            listScroll.appendChild(empty);
            listCountInfo.textContent = "共 0 个文件";
            return;
        }

        state.selectedFiles.forEach((relPath, idx) => {
            const { dir, name } = splitPathParts(relPath);
            const bar = document.createElement("div");
            bar.className = `tt-bml-entry-bar ${idx === draggingIdx ? "dragging" : ""}`;
            bar.title = relPath;

            const grip = document.createElement("span");
            grip.className = "tt-bml-drag-grip";
            grip.textContent = "⋮⋮";

            const badge = document.createElement("span");
            badge.className = "tt-bml-index-badge";
            badge.textContent = String(idx + 1);

            const info = document.createElement("div");
            info.className = "tt-bml-entry-info";

            const nameEl = document.createElement("div");
            nameEl.className = "tt-bml-entry-name";
            nameEl.textContent = name;

            const dirEl = document.createElement("div");
            dirEl.className = "tt-bml-entry-dir";
            dirEl.textContent = dir || "/";

            info.appendChild(nameEl);
            info.appendChild(dirEl);

            const rmBtn = document.createElement("button");
            rmBtn.type = "button";
            rmBtn.className = "tt-bml-remove-btn";
            rmBtn.title = "从加载列表移除";
            rmBtn.textContent = "✕";
            rmBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
            rmBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                state.selectedFiles.splice(idx, 1);
                syncStateToWidget();
                renderLoadedList();
                node.graph?.setDirtyCanvas(true, true);
            });

            bar.appendChild(grip);
            bar.appendChild(badge);
            bar.appendChild(info);
            bar.appendChild(rmBtn);

            attachDragToBar(bar, idx);
            listScroll.appendChild(bar);
        });

        listCountInfo.textContent = `共 ${state.selectedFiles.length} 个文件 · 按住上下拖动排序`;
    }

    // ---------------- 选择条目：可折叠目录树渲染 ----------------
    function renderTree() {
        updateTabs();
        updatePickerButtons();
        treeScroll.innerHTML = "";

        if (state.loadingTree && !state.treeLoaded) {
            const loadingEl = document.createElement("div");
            loadingEl.className = "tt-bml-empty";
            loadingEl.textContent = `⏳ 正在扫描专属目录 (${subDataFolder})...`;
            treeScroll.appendChild(loadingEl);
            return;
        }

        if (!state.treeRoots || state.treeRoots.length === 0) {
            const emptyEl = document.createElement("div");
            emptyEl.className = "tt-bml-empty";
            emptyEl.textContent = "未扫描到可展示的目录";
            treeScroll.appendChild(emptyEl);
            return;
        }

        const selectedSet = new Set(state.selectedFiles);

        function appendFolderNode(folderNode, depth) {
            const isExpanded = state.expandedPaths.has(folderNode.path);
            const row = document.createElement("div");
            row.className = `tt-bml-tree-folder ${state.pickerMode === "folder" ? "pick-target" : ""}`;
            row.style.paddingLeft = `${6 + depth * 14}px`;
            row.title = folderNode.path;

            const arrow = document.createElement("span");
            arrow.style.cssText = "width:12px; text-align:center; color:#94a3b8; flex-shrink:0;";
            arrow.textContent = isExpanded ? "▾" : "▸";

            const icon = document.createElement("span");
            icon.textContent = isExpanded ? "📂" : "📁";
            icon.style.flexShrink = "0";

            const label = document.createElement("span");
            label.className = "tt-bml-tree-label";
            label.textContent = folderNode.name;

            const childCount = (folderNode.folders?.length || 0) + (folderNode.files?.length || 0);
            const countSpan = document.createElement("span");
            countSpan.className = "tt-bml-tree-count";
            countSpan.textContent = String(childCount);

            row.appendChild(arrow);
            row.appendChild(icon);
            row.appendChild(label);
            row.appendChild(countSpan);

            row.addEventListener("pointerdown", (e) => e.stopPropagation());
            row.addEventListener("click", (e) => {
                e.stopPropagation();
                if (state.pickerMode === "folder") {
                    folderInput.value = folderNode.path;
                    state.pickerMode = null;
                    renderTree();
                    return;
                }
                if (state.pickerMode === "prefix") {
                    return;
                }
                if (isExpanded) {
                    state.expandedPaths.delete(folderNode.path);
                } else {
                    state.expandedPaths.add(folderNode.path);
                }
                renderTree();
            });

            treeScroll.appendChild(row);

            if (isExpanded) {
                for (const sub of folderNode.folders || []) {
                    appendFolderNode(sub, depth + 1);
                }
                for (const fileItem of folderNode.files || []) {
                    appendFileNode(fileItem, depth + 1);
                }
                if ((folderNode.folders?.length || 0) === 0 && (folderNode.files?.length || 0) === 0) {
                    const emptySub = document.createElement("div");
                    emptySub.style.cssText = `padding: 3px 6px 3px ${22 + (depth + 1) * 14}px; color: #475569; font-size: 11px; font-style: italic;`;
                    emptySub.textContent = "(暂无 .pkl 文件)";
                    treeScroll.appendChild(emptySub);
                }
            }
        }

        function appendFileNode(fileItem, depth) {
            const isSelected = selectedSet.has(fileItem.path);
            const row = document.createElement("div");
            row.className = `tt-bml-tree-file ${isSelected ? "selected" : ""} ${state.pickerMode === "prefix" ? "pick-target" : ""}`;
            row.style.paddingLeft = `${10 + depth * 14}px`;
            row.title = fileItem.path;

            const check = document.createElement("span");
            check.style.cssText = "font-size:12px; flex-shrink:0;";
            check.textContent = isSelected ? "☑" : "☐";

            const label = document.createElement("span");
            label.className = "tt-bml-tree-label";
            label.textContent = fileItem.name;

            row.appendChild(check);
            row.appendChild(label);

            row.addEventListener("pointerdown", (e) => e.stopPropagation());
            row.addEventListener("click", (e) => {
                e.stopPropagation();
                if (state.pickerMode === "folder") {
                    return;
                }
                if (state.pickerMode === "prefix") {
                    const extracted = extractPrefixFromFilename(fileItem.name);
                    prefixInput.value = extracted;
                    state.pickerMode = null;
                    renderTree();
                    return;
                }

                const existingIdx = state.selectedFiles.indexOf(fileItem.path);
                if (existingIdx !== -1) {
                    state.selectedFiles.splice(existingIdx, 1);
                } else {
                    state.selectedFiles.push(fileItem.path);
                }
                syncStateToWidget();
                renderTree();
                node.graph?.setDirtyCanvas(true, true);
            });

            treeScroll.appendChild(row);
        }

        for (const rootNode of state.treeRoots) {
            appendFolderNode(rootNode, 0);
        }
    }

    function renderView() {
        bodyArea.innerHTML = "";
        if (state.mode === "select") {
            bodyArea.appendChild(treeScroll);
            bodyArea.appendChild(batchBox);
            renderTree();
        } else {
            bodyArea.appendChild(listScroll);
            bodyArea.appendChild(listFooter);
            renderLoadedList();
        }
    }

    async function fetchTreeData(silent = false) {
        if (state.loadingTree) return;
        state.loadingTree = true;
        if (!silent && state.mode === "select") {
            renderTree();
        }
        try {
            const resp = await api.fetchApi(`/tools_test/bin_loader/tree?kind=${encodeURIComponent(nodeKind)}`);
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}`);
            }
            const data = await resp.json();
            if (Array.isArray(data.roots)) {
                state.treeRoots = data.roots;
                state.treeLoaded = true;
            }
        } catch (err) {
            console.warn("[Tools_Test] 目录刷新失败:", err);
        } finally {
            state.loadingTree = false;
            if (state.mode === "select") {
                renderTree();
            }
        }
    }
    node._ttBmlRefreshTree = fetchTreeData;

    // ---------------- 事件绑定 ----------------
    tabListBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    tabListBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (state.mode === "list") return;
        state.pickerMode = null;
        state.mode = "list";
        renderView();
    });

    tabSelectBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    tabSelectBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (state.mode === "select") return;
        state.pickerMode = null;
        state.mode = "select";
        renderView();
        fetchTreeData(state.treeLoaded);
    });

    clearAllBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    clearAllBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (state.selectedFiles.length === 0) return;
        state.selectedFiles = [];
        syncStateToWidget();
        renderLoadedList();
        node.graph?.setDirtyCanvas(true, true);
    });

    folderPickBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    folderPickBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.pickerMode = state.pickerMode === "folder" ? null : "folder";
        renderTree();
    });

    prefixPickBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    prefixPickBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.pickerMode = state.pickerMode === "prefix" ? null : "prefix";
        renderTree();
    });

    refreshTreeBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    refreshTreeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        fetchTreeData(false);
    });

    batchLoadBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    batchLoadBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        state.pickerMode = null;

        if (!state.treeLoaded) {
            await fetchTreeData(false);
        }

        const folderVal = folderInput.value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
        const prefixVal = prefixInput.value.trim();

        if (!folderVal) {
            renderTree();
            return;
        }

        const folderNode = findFolderNode(state.treeRoots, folderVal);
        if (!folderNode) {
            renderTree();
            return;
        }

        // 仅检查当前文件夹下的直接可加载文件（不递归检查子文件夹）
        const directFiles = Array.isArray(folderNode.files) ? [...folderNode.files] : [];
        const matched = directFiles.filter((f) => {
            const stem = String(f.name || "").replace(/\.pkl$/i, "");
            return prefixVal === "" ? true : stem.startsWith(prefixVal);
        });

        matched.sort((a, b) => naturalCompare(a.name, b.name));

        if (matched.length === 0) {
            renderTree();
            return;
        }

        // 自动展开目标文件夹及其上级路径方便查看高亮状态
        const rootPrefix = `output/${subDataFolder}`;
        const inPrefix = `input/${subDataFolder}`;
        if (folderNode.path.startsWith(rootPrefix)) {
            state.expandedPaths.add(rootPrefix);
            const rest = folderNode.path.slice(rootPrefix.length).split("/").filter(Boolean);
            let acc = rootPrefix;
            for (const p of rest) {
                acc = `${acc}/${p}`;
                state.expandedPaths.add(acc);
            }
        } else if (folderNode.path.startsWith(inPrefix)) {
            state.expandedPaths.add(inPrefix);
            const rest = folderNode.path.slice(inPrefix.length).split("/").filter(Boolean);
            let acc = inPrefix;
            for (const p of rest) {
                acc = `${acc}/${p}`;
                state.expandedPaths.add(acc);
            }
        } else {
            state.expandedPaths.add(folderNode.path);
        }

        const selectedSet = new Set(state.selectedFiles);
        for (const item of matched) {
            if (!selectedSet.has(item.path)) {
                selectedSet.add(item.path);
                state.selectedFiles.push(item.path);
            }
        }

        syncStateToWidget();
        renderTree();
        node.graph?.setDirtyCanvas(true, true);
    });

    // ---------------- DOMWidget 挂载与防收缩高度锁定（对齐 VideoClipLoader） ----------------
    let lastDrawLayoutKey = "";
    let lastPanelLayoutKey = "";
    let isApplyingPanelStyle = false;
    let appliedPanelH = 0;

    function getSafePanelGeometry(yCandidate, ignoreCachedY = false) {
        const nodeW = (node && node.size && node.size[0]) ? node.size[0] : DEFAULT_WIDTH;
        const nodeH = (node && node.size && node.size[1]) ? node.size[1] : DEFAULT_HEIGHT;
        const dw = node._ttBmlDomWidget;
        const maxValidY = Math.max(60, nodeH - 20);

        if (!ignoreCachedY && typeof yCandidate === "number" && !isNaN(yCandidate) && yCandidate > 30 && yCandidate < maxValidY) {
            if (dw) dw.last_y = yCandidate;
        }

        let realTopY = ignoreCachedY
            ? 0
            : ((dw && typeof dw.last_y === "number" && dw.last_y > 30 && dw.last_y < maxValidY)
                ? dw.last_y
                : ((dw && typeof dw.y === "number" && dw.y > 30 && dw.y < maxValidY) ? dw.y : 0));

        if (!realTopY || realTopY < 30) {
            let slotOffset = 28;
            if (node.outputs && node.outputs.length > 0) {
                slotOffset = Math.max(slotOffset, 20 + node.outputs.length * 20);
            }
            if (node.inputs && node.inputs.length > 0) {
                slotOffset = Math.max(slotOffset, 20 + node.inputs.length * 20);
            }
            let widgetsTotalH = slotOffset + 8;
            if (node.widgets) {
                for (const w of node.widgets) {
                    if (w === dw) break;
                    if (!w || w.type === "hidden" || w.hidden) continue;
                    let h = 24;
                    if (typeof w.computeSize === "function") {
                        const sz = w.computeSize(nodeW);
                        if (sz) {
                            if (sz[1] <= 0) continue;
                            h = sz[1];
                        }
                    }
                    widgetsTotalH += h + 6;
                }
            }
            realTopY = Math.max(58, widgetsTotalH);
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
        isApplyingPanelStyle = true;
        try {
            panelWrapper.style.setProperty("height", hStr, "important");
            panelWrapper.style.setProperty("max-height", hStr, "important");
            panelWrapper.style.setProperty("min-height", minStr, "important");
        } finally {
            isApplyingPanelStyle = false;
        }
        return true;
    }

    const styleGuardObserver = (typeof MutationObserver !== "undefined")
        ? new MutationObserver(() => {
            if (isApplyingPanelStyle) return;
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
        const layoutKey = `${availH}_${nodeW}`;
        if (!forceUpdate && !styleDrifted && layoutKey === lastPanelLayoutKey) {
            return;
        }
        lastPanelLayoutKey = layoutKey;
        applyLockedPanelHeight(availH);
    }

    let domWidget = null;
    if (typeof node.addDOMWidget === "function") {
        domWidget = node.addDOMWidget("multi_loader_panel", "custom_ui", panelWrapper, {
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
        node._ttBmlDomWidget = domWidget;

        applyLockedPanelHeight(getSafePanelGeometry().availH);

        // computeSize 仅返回固定最小边界，避免与当前 node.size[1] 形成反馈环导致缩放卡顿或选中重绘收缩
        domWidget.computeSize = () => [330, MIN_PANEL_HEIGHT];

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
            const drawKey = `${safeTopY}_${node.size?.[0] || 0}_${node.size?.[1] || 0}`;
            if (styleDrifted || drawKey !== lastDrawLayoutKey) {
                lastDrawLayoutKey = drawKey;
                updatePanelDimensions(styleDrifted);
            }
        };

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

        chainCallback(node, "onResize", function (size) {
            if (size) {
                size[0] = Math.max(size[0], 330);
                size[1] = Math.max(size[1], 390);
            }
            lastDrawLayoutKey = "";
            updatePanelDimensions(true);
        });
    }

    node._ttBmlRestoreState = (raw) => {
        hideStateWidget();
        loadStateFromRaw(raw);
        renderView();
    };

    chainCallback(node, "onSerialize", function (o) {
        syncStateToWidget();
        if (o && Array.isArray(o.widgets_values)) {
            const idx = (node.widgets || []).findIndex((w) => w && w.name === "selected_files_json");
            if (idx !== -1) {
                o.widgets_values[idx] = JSON.stringify(state.selectedFiles);
            }
        }
    });

    chainCallback(node, "onRemoved", function () {
        if (styleGuardObserver) {
            styleGuardObserver.disconnect();
        }
        activeLoaderInstances.delete(node);
    });

    // 初始化：恢复已有状态并调整节点默认大小
    const initWidget = node.widgets?.find((w) => w && w.name === "selected_files_json");
    if (initWidget?.value) {
        loadStateFromRaw(initWidget.value);
    }
    renderView();

    setTimeout(() => {
        hideStateWidget();
        if (node.size) {
            const nextW = Math.max(node.size[0], DEFAULT_WIDTH);
            const nextH = Math.max(node.size[1], DEFAULT_HEIGHT);
            if (nextW !== node.size[0] || nextH !== node.size[1]) {
                node.size[0] = nextW;
                node.size[1] = nextH;
                if (typeof node.setSize === "function") {
                    node.setSize([nextW, nextH]);
                }
            }
            lastDrawLayoutKey = "";
            updatePanelDimensions(true);
            node.graph?.setDirtyCanvas(true, true);
        }
    }, 60);
    node._ttBmlKind = nodeKind;
}

app.registerExtension({
    name: "ToolsTest.BinTensorMultiLoader",

    setup() {
        api.addEventListener("datatool.file_saved", (event) => {
            const savedFolder = event?.detail?.folder;
            for (const node of activeLoaderInstances) {
                const expectedFolder = "image_bin_tensor_data";
                if (savedFolder && savedFolder !== expectedFolder) continue;
                if (typeof node?._ttBmlRefreshTree === "function") {
                    node._ttBmlRefreshTree(true);
                }
            }
        });
    },

    async beforeRegisterNodeDef(nodeType, nodeData) {
        const nodeKind = TARGET_NODE_KINDS[nodeData?.name];
        if (!nodeKind) return;

        chainCallback(nodeType.prototype, "onNodeCreated", function () {
            setupBinMultiLoaderUI(this, nodeKind);
        });

        chainCallback(nodeType.prototype, "onConfigure", function (info) {
            const node = this;
            const sw = node.widgets?.find((w) => w && w.name === "selected_files_json");
            let raw = sw?.value;
            if ((!raw || raw === "[]") && info && Array.isArray(info.widgets_values)) {
                const idx = (node.widgets || []).findIndex((w) => w && w.name === "selected_files_json");
                if (idx !== -1 && info.widgets_values[idx] !== undefined) {
                    raw = info.widgets_values[idx];
                }
            }
            if (typeof node._ttBmlRestoreState === "function") {
                node._ttBmlRestoreState(raw);
            }
        });
    },
});
