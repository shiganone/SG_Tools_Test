import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

// 🌟 辅助函数：安全挂接/链式回调（参考 VHS/ComfyUI 扩展标准实现） 🌟
function chainCallback(object, property, callback) {
    if (object == undefined) return;
    if (property in object && object[property]) {
        const callback_orig = object[property];
        object[property] = function () {
            const r = callback_orig.apply(this, arguments);
            return callback.apply(this, arguments) ?? r;
        };
    } else {
        object[property] = callback;
    }
}

const TOOLS_TEST_PENDING_QUEUE_KEY = "__ttToolsTestPendingQueuePrompts";
const TOOLS_TEST_API_HOOK_KEY = "__ttToolsTestApiHookInstalled";

function getToolsTestPendingQueue() {
    if (!window[TOOLS_TEST_PENDING_QUEUE_KEY]) {
        window[TOOLS_TEST_PENDING_QUEUE_KEY] = [];
    }
    return window[TOOLS_TEST_PENDING_QUEUE_KEY];
}

function ensureToolsTestApiHook() {
    if (typeof api === "undefined" || !api || typeof api.queuePrompt !== "function") {
        return false;
    }
    if (api[TOOLS_TEST_API_HOOK_KEY]) {
        return true;
    }

    const origApiQueuePrompt = api.queuePrompt;
    api.queuePrompt = async function (index, prompt, ...args) {
        const queue = getToolsTestPendingQueue();
        const options = args[0];
        const targets = options && Array.isArray(options.partialExecutionTargets)
            ? options.partialExecutionTargets.map((id) => String(id))
            : null;

        let matchedIdx = -1;
        if (queue.length > 0 && targets && targets.length === 1 && prompt && prompt.output) {
            const targetId = targets[0];
            matchedIdx = queue.findIndex((task) => !task.consumed && task.targetKey === targetId);
        }

        let matchedTask = null;
        let nextPrompt = prompt;
        if (matchedIdx !== -1) {
            matchedTask = queue[matchedIdx];
            matchedTask.consumed = true;
            matchedTask.dispatched = true;
            queue.splice(matchedIdx, 1);

            const targetKey = matchedTask.targetKey;
            const currentNodeOut = prompt.output[targetKey];
            if (currentNodeOut && currentNodeOut.inputs && typeof matchedTask.patchInputs === "function") {
                const patchedInputs = matchedTask.patchInputs(currentNodeOut.inputs);
                if (patchedInputs && patchedInputs !== currentNodeOut.inputs) {
                    nextPrompt = {
                        ...prompt,
                        output: {
                            ...prompt.output,
                            [targetKey]: {
                                ...currentNodeOut,
                                inputs: patchedInputs
                            }
                        }
                    };
                }
            }
        }

        try {
            const res = await origApiQueuePrompt.apply(api, [index, nextPrompt, ...args]);
            if (matchedTask) {
                matchedTask.onSubmitted?.(res);
            }
            return res;
        } catch (err) {
            if (matchedTask) {
                matchedTask.onError?.(err);
            }
            throw err;
        }
    };

    api[TOOLS_TEST_API_HOOK_KEY] = true;
    return true;
}

app.registerExtension({
    name: "ToolsTest.UI",

    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        // 🌟 万能通配符转换器 (Universal Wildcard Passthrough) 🌟
        // 确保无论输入端连了什么，输出端始终死锁为 "*"，绝不变身，随时随地插进任意下游节点
        if (nodeData.name === "UniversalWildcardPassthrough") {
            chainCallback(nodeType.prototype, "onNodeCreated", function () {
                const node = this;
                if (node.outputs && node.outputs[0]) {
                    node.outputs[0].type = "*";
                    node.outputs[0].name = "*";
                }
                chainCallback(node, "onConnectionsChange", function () {
                    // 彻底阻断变身行为，永远锁定输出端为通配符 *
                    if (this.outputs && this.outputs[0]) {
                        this.outputs[0].type = "*";
                        this.outputs[0].name = "*";
                    }
                });
            });

            chainCallback(nodeType.prototype, "onConfigure", function () {
                const node = this;
                if (node.outputs && node.outputs[0]) {
                    node.outputs[0].type = "*";
                    node.outputs[0].name = "*";
                }
            });
        }

        if (nodeData.name === "SoulXSinger_Lyric_Editor") {
            chainCallback(nodeType.prototype, "onNodeCreated", function () {
                const node = this;
                setupSoulXEditorUI(node);
            });

            chainCallback(nodeType.prototype, "onConfigure", function () {
                const node = this;
                setTimeout(() => {
                    if (node.size && node.size[1] < 660) {
                        node.size[1] = Math.max(node.size[1], 660);
                        node.graph?.setDirtyCanvas(true, true);
                    }
                    if (node.soulx_refresh) {
                        node.soulx_refresh();
                    }
                }, 100);
            });

            // 🎯 核心原则：仅在用户主动点击“更新数据”按钮并收到匹配响应时，才更新音频与覆盖歌词！
            chainCallback(nodeType.prototype, "onExecuted", function (message) {
                if (!message || !this.properties?.force_update_lyrics) return;
                if (this.soulx_apply_fetched_data) {
                    const msgReqId = Array.isArray(message.request_id) ? message.request_id[0] : message.request_id;
                    this.soulx_apply_fetched_data(message, {
                        requestId: msgReqId || this._soulx_active_req_id || undefined,
                        expectMetadata: Boolean(this.inputs?.find(i => i.name === "metadata")?.link != null)
                    });
                }
                if (this.properties) {
                    this.properties.force_update_lyrics = false;
                }
            });

            // 🎯 节点从画布移除或销毁时的彻底内存与事件释放
            chainCallback(nodeType.prototype, "onRemoved", function () {
                const node = this;
                if (node._soulx_abort_fetch) {
                    try { node._soulx_abort_fetch(); } catch (e) { }
                    node._soulx_abort_fetch = null;
                }
                if (node.soulx_stop_play) {
                    try { node.soulx_stop_play(); } catch (e) { }
                }
                if (node._soulx_adv_cleanup) {
                    try { node._soulx_adv_cleanup(); } catch (e) { }
                    node._soulx_adv_cleanup = null;
                }
                if (node._soulx_keydown_handler) {
                    window.removeEventListener("keydown", node._soulx_keydown_handler);
                    node._soulx_keydown_handler = null;
                }
                if (node.soulx_play_source) {
                    try {
                        this.soulx_play_source.onended = null;
                        this.soulx_play_source.stop();
                        this.soulx_play_source.disconnect();
                    } catch (e) { }
                    node.soulx_play_source = null;
                }
                if (node.soulx_audio_ctx) {
                    try {
                        if (node.soulx_audio_ctx.state !== "closed") {
                            node.soulx_audio_ctx.close();
                        }
                    } catch (e) { }
                    node.soulx_audio_ctx = null;
                }
                node.soulx_audio_buffer = null;
                node.soulx_audio_b64 = null;
                if (window.__SOULX_AUDIO_MANAGER__ && window.__SOULX_AUDIO_MANAGER__.activeNode === node) {
                    window.__SOULX_AUDIO_MANAGER__.activeNode = null;
                }
            });
        }
        if (nodeData.name === "AudioSlicerPreviewNode") {
            chainCallback(nodeType.prototype, "onExecuted", function (message) {
                if (message && message.b64_audio && message.b64_audio.length > 0) {
                    this.audio_preview_b64 = message.b64_audio[0];
                }
            });

            chainCallback(nodeType.prototype, "onNodeCreated", function () {
                const node = this;

                // 将底层的 EDL JSON 控件变成半透明只读，防止小白乱动
                setTimeout(() => {
                    const edlWidget = node.widgets?.find(w => w.name === "edl_json");
                    if (edlWidget && edlWidget.inputEl) {
                        edlWidget.inputEl.style.opacity = "0.5";
                        edlWidget.inputEl.readOnly = true;
                    }
                }, 100);

                this.addWidget("button", "✂️ 唤出剪辑器 (Edit Audio)", "edit", () => {
                    if (!node.audio_preview_b64) {
                        alert("🔊 请先点击「Queue Prompt」运行一次节点以生成音频预览！\nPlease run 'Queue Prompt' once to generate the audio preview base64.");
                        return;
                    }
                    const edlWidget = node.widgets?.find(w => w.name === "edl_json");
                    openAudioEditorModal(node, edlWidget);
                });
            });
        }

        // ================= 📐 正比例分辨率选择面板 (AspectRatioTableResolutionSelector) =================
        if (nodeData.name === "AspectRatioTableResolutionSelector") {
            chainCallback(nodeType.prototype, "onNodeCreated", function () {
                const node = this;
                setupAspectRatioTableUI(node);
            });

            chainCallback(nodeType.prototype, "onConfigure", function () {
                const node = this;
                const resWidget = node.widgets?.find(w => w.name === "selected_resolution");
                if (resWidget) {
                    resWidget.type = "hidden";
                    resWidget.computeSize = () => [0, -4];
                    if (resWidget.element) resWidget.element.style.display = "none";
                }
                setTimeout(() => {
                    if (node.size && node.size[1] < 420) {
                        node.size[1] = Math.max(node.size[1], 420);
                        node.size[0] = Math.max(node.size[0], 340);
                        node.graph?.setDirtyCanvas(true, true);
                    }
                    if (node.aspect_ratio_table_refresh) {
                        node.aspect_ratio_table_refresh();
                    }
                }, 80);
            });

            chainCallback(nodeType.prototype, "onExecuted", function (message) {
                if (message && message.resolution_data && message.resolution_data[0]) {
                    const data = message.resolution_data[0];
                    const reqId = data?.request_id ? String(data.request_id) : null;
                    const alreadyApplied = Boolean(reqId && this._ar_last_applied_req_id === reqId);
                    if (this.properties?.force_update_resolutions && !alreadyApplied && this.aspect_ratio_table_load_data) {
                        if (reqId) {
                            this._ar_last_applied_req_id = reqId;
                        }
                        this.aspect_ratio_table_load_data(data);
                    }
                    if (this.properties) {
                        this.properties.force_update_resolutions = false;
                    }
                }
            });
        }
    }
});

// ================= ✂️ 音频剪辑器 (Audio Slicer) 模态窗实现 (DAW Logic) =================
async function openAudioEditorModal(node, edlWidget) {
    const modal = document.createElement("div");
    modal.style.cssText = "position:fixed; top:0; left:0; width:100vw; height:100vh; background:rgba(0,0,0,0.85); z-index:10000; display:flex; justify-content:center; align-items:center; backdrop-filter: blur(5px); font-family: sans-serif; user-select: none;";

    const content = document.createElement("div");
    content.style.cssText = "background:#1e293b; padding: 25px; border-radius: 12px; width: 90%; min-width: 800px; color: white; border: 1px solid #334155; box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);";

    content.innerHTML = `
        <h3 style="margin:0 0 15px 0; font-size:18px; display:flex; justify-content:space-between; align-items:flex-end;">
            <span>✂️ 可视化音频轨道剪辑器 (DAW Timeline)</span>
            <span style="font-size:12px; color:#94a3b8; font-weight:normal;">操作提示：点击空白处跳转播放头 | 拖拽色块移动 | <strong>S</strong> 键切割 | <strong>Delete</strong> 键删除 | 轨道空白处 = 静音</span>
        </h3>
        <div style="display:flex; gap:15px; margin-bottom: 15px; align-items:center; justify-content: space-between;">
            <div style="display:flex; gap:15px; align-items:center;">
                <button id="daw-play-btn" style="padding: 6px 16px; background:#3b82f6; border:none; border-radius:6px; color:white; cursor:pointer; font-weight:bold; transition: background 0.2s;">▶ 播放 (Space)</button>
                <div style="display:flex; align-items:center; gap:8px;">
                    <label style="font-size:12px; color:#cbd5e1;">波形缩放:</label>
                    <input type="range" id="daw-zoom-slider" min="20" max="400" value="100" style="width:150px; cursor:pointer;">
                </div>
                <button id="daw-drag-toggle-btn" style="padding: 5px 12px; background: #334155; border: 1px solid #475569; border-radius: 6px; color: #cbd5e1; cursor: pointer; font-size: 12px; display: flex; align-items: center; gap: 6px; transition: all 0.2s;">
                    <span id="daw-drag-icon">🔒</span>
                    <span id="daw-drag-status-text">拖拽移动: 已锁定</span>
                </button>
            </div>
            <div style="font-size:12px; color:#94a3b8; font-family:monospace;" id="daw-time-display">00:00.000 / 00:00.000</div>
        </div>
        
        <div id="daw-loading" style="text-align:center; padding: 50px; color: #94a3b8;">🎧 正在解码音频与渲染波形，请稍候...</div>
        
        <div id="daw-timeline-container" style="display:none; position:relative; width:100%; height: 160px; overflow-x: auto; overflow-y: hidden; background: #0f172a; border: 1px solid #475569; border-radius: 8px;">
            <div id="daw-track" style="position:absolute; top:0; left:0; height: 100%; min-width: 100%; cursor: text;">
                <!-- Clips will be appended here -->
                <div id="daw-playhead" style="position:absolute; top:0; left:0; bottom:0; width:2px; background: #ef4444; z-index: 100; pointer-events:none; box-shadow: 0 0 5px rgba(239,68,68,0.5);">
                    <div style="position:absolute; top:0; left:-4px; width:10px; height:10px; background:#ef4444; border-radius:50%;"></div>
                </div>
            </div>
        </div>
        
        <div style="margin-top: 20px; text-align: right; display:flex; justify-content:space-between; align-items:center;">
            <button id="daw-extend-btn" style="padding: 6px 12px; background:#334155; border:none; border-radius:6px; color:white; cursor:pointer; font-size: 12px;">+ 增加轨道尾部空间</button>
            <div style="display:flex; gap:12px;">
                <button id="daw-cancel-btn" style="padding: 8px 20px; background:#475569; border:none; border-radius:6px; color:white; cursor:pointer; transition: background 0.2s;">取消 (Cancel)</button>
                <button id="daw-save-btn" style="padding: 8px 20px; background:#10b981; border:none; border-radius:6px; color:white; cursor:pointer; font-weight:bold; transition: background 0.2s;">保存并应用 (Save & Apply)</button>
            </div>
        </div>
    `;
    modal.appendChild(content);
    document.body.appendChild(modal);

    const AudioContext = window.AudioContext || window.webkitAudioContext;
    const audioCtx = new AudioContext();
    let originalBuffer = null;
    let mixBuffer = null;
    let playSource = null;
    let waveformImgUrl = "";

    // Core DAW State
    const state = {
        totalDuration: 0,
        zoom: 100, // pixels per second
        playhead: 0,
        isPlaying: false,
        activeClipId: null,
        allowDrag: false, // 默认锁定拖动，需点击按钮启用
        clips: []
        // clip schema: { id: string, start: number, offset: number, duration: number }
    };

    const container = document.getElementById('daw-timeline-container');
    const trackEl = document.getElementById('daw-track');
    const playheadEl = document.getElementById('daw-playhead');
    const timeDisplay = document.getElementById('daw-time-display');
    const loadingEl = document.getElementById('daw-loading');
    let playStartTimeStamp = 0;

    // 1. Decode Audio
    try {
        const res = await fetch(node.audio_preview_b64);
        const arrayBuffer = await res.arrayBuffer();
        originalBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    } catch (e) {
        alert("音频解码失败！\n" + e.message);
        modal.remove();
        return;
    }

    // 2. Generate Waveform Sprite
    const canvas = document.createElement('canvas');
    // Using a fixed resolution for the sprite to save memory, scalable via CSS
    const spritePxPerSec = 100;
    canvas.width = Math.ceil(originalBuffer.duration * spritePxPerSec);
    canvas.height = 140;
    const ctx = canvas.getContext('2d');
    const data = originalBuffer.getChannelData(0);
    const step = Math.ceil(data.length / canvas.width);
    const amp = canvas.height / 2;

    ctx.fillStyle = '#60a5fa'; // Blue waveform
    for (let i = 0; i < canvas.width; i++) {
        let min = 1.0, max = -1.0;
        for (let j = 0; j < step; j++) {
            const datum = data[(i * step) + j];
            if (datum < min) min = datum;
            if (datum > max) max = datum;
        }
        ctx.fillRect(i, amp * (1 + min), 1, Math.max(1, amp * (max - min)));
    }
    waveformImgUrl = canvas.toDataURL();

    // 3. Initialize State from JSON
    let edl = { total_duration: originalBuffer.duration, clips: [] };
    try {
        const parsed = JSON.parse(edlWidget.value);
        if (parsed && parsed.total_duration) edl = parsed;
    } catch (e) { }

    state.totalDuration = edl.total_duration || originalBuffer.duration;
    if (edl.clips && edl.clips.length > 0) {
        state.clips = edl.clips.map((c, i) => ({ ...c, id: Date.now() + i + "" }));
    } else {
        // Initial full clip
        state.clips = [{ id: "c1", start: 0, offset: 0, duration: originalBuffer.duration }];
    }

    loadingEl.style.display = 'none';
    container.style.display = 'block';

    // 4. Mixing Engine (Dynamic RAM render)
    function buildMixBuffer() {
        if (!originalBuffer) return;
        const sr = originalBuffer.sampleRate;
        const frames = Math.max(1, Math.ceil(state.totalDuration * sr));
        mixBuffer = audioCtx.createBuffer(originalBuffer.numberOfChannels, frames, sr);

        for (const clip of state.clips) {
            const outS = Math.floor(clip.start * sr);
            const inS = Math.floor(clip.offset * sr);
            const dur = Math.floor(clip.duration * sr);

            for (let c = 0; c < originalBuffer.numberOfChannels; c++) {
                const src = originalBuffer.getChannelData(c);
                const dst = mixBuffer.getChannelData(c);
                for (let i = 0; i < dur; i++) {
                    if (outS + i < dst.length && inS + i < src.length) {
                        dst[outS + i] += src[inS + i]; // mix tracks natively
                    }
                }
            }
        }
    }

    // 5. UI Rendering
    function formatTime(secs) {
        const m = Math.floor(secs / 60).toString().padStart(2, '0');
        const s = Math.floor(secs % 60).toString().padStart(2, '0');
        const ms = Math.floor((secs % 1) * 1000).toString().padStart(3, '0');
        return `${m}:${s}.${ms}`;
    }

    function updateUI() {
        trackEl.style.width = (state.totalDuration * state.zoom) + 'px';
        playheadEl.style.left = (state.playhead * state.zoom) + 'px';
        timeDisplay.textContent = `${formatTime(state.playhead)} / ${formatTime(state.totalDuration)}`;

        // Sync DOM clips
        const existingDomIds = Array.from(trackEl.querySelectorAll('.daw-clip')).map(el => el.dataset.id);
        const stateIds = state.clips.map(c => c.id);

        // Remove deleted
        existingDomIds.forEach(id => {
            if (!stateIds.includes(id)) document.querySelector(`.daw-clip[data-id="${id}"]`)?.remove();
        });

        // Add/Update
        state.clips.forEach(clip => {
            let el = document.querySelector(`.daw-clip[data-id="${clip.id}"]`);
            if (!el) {
                el = document.createElement('div');
                el.className = 'daw-clip';
                el.dataset.id = clip.id;
                el.style.cssText = "position:absolute; top:20px; height:120px; background:rgba(59, 130, 246, 0.1); border-radius:4px; overflow:hidden; box-sizing:border-box; cursor:grab;";

                const img = document.createElement('div');
                img.className = 'daw-bg';
                img.style.cssText = `position:absolute; top:0; left:0; height:100%; background-image:url(${waveformImgUrl}); background-repeat:no-repeat; pointer-events:none;`;
                el.appendChild(img);
                trackEl.appendChild(el);
            }

            // Layout Update
            el.style.left = (clip.start * state.zoom) + 'px';
            el.style.width = (clip.duration * state.zoom) + 'px';
            el.style.border = state.activeClipId === clip.id ? '2px solid #fef08a' : '1px solid #3b82f6';
            el.style.zIndex = state.activeClipId === clip.id ? '10' : '5';
            el.style.backgroundColor = state.activeClipId === clip.id ? 'rgba(234, 179, 8, 0.2)' : 'rgba(59, 130, 246, 0.1)';
            el.style.cursor = state.allowDrag ? 'grab' : 'pointer';

            // Sprite mapping logic
            const bg = el.querySelector('.daw-bg');
            bg.style.width = (originalBuffer.duration * state.zoom) + 'px';
            bg.style.transform = `translateX(-${clip.offset * state.zoom}px)`;
            bg.style.backgroundSize = `${originalBuffer.duration * state.zoom}px 100%`;
        });
    }

    // 6. Interaction Logic
    let isDragging = false;
    let dragTarget = null;
    let dragOffsetX = 0;

    trackEl.addEventListener('mousedown', (e) => {
        const rect = trackEl.getBoundingClientRect();
        const clickX = e.clientX - rect.left;

        const clipEl = e.target.closest('.daw-clip');
        if (clipEl) {
            // Clicked clip
            state.activeClipId = clipEl.dataset.id;
            if (state.allowDrag) {
                isDragging = true;
                dragTarget = state.clips.find(c => c.id === state.activeClipId);
                dragOffsetX = clickX - (dragTarget.start * state.zoom);
                clipEl.style.cursor = 'grabbing';
            }
            updateUI();
        } else {
            // Clicked background, seek playhead
            state.playhead = Math.max(0, clickX / state.zoom);
            state.activeClipId = null;
            if (state.isPlaying) {
                stopPlay();
                startPlay();
            }
            updateUI();
        }
    });

    document.addEventListener('mousemove', (e) => {
        if (!isDragging || !dragTarget) return;
        const rect = trackEl.getBoundingClientRect();
        const x = e.clientX - rect.left;
        let newStart = (x - dragOffsetX) / state.zoom;
        newStart = Math.max(0, newStart);
        dragTarget.start = newStart;

        // Auto expand track
        if (newStart + dragTarget.duration > state.totalDuration) {
            state.totalDuration = newStart + dragTarget.duration + 2;
        }
        updateUI();
    });

    document.addEventListener('mouseup', (e) => {
        if (isDragging) {
            isDragging = false;
            dragTarget = null;
            document.querySelectorAll('.daw-clip').forEach(el => el.style.cursor = state.allowDrag ? 'grab' : 'pointer');
            buildMixBuffer();
        }
    });

    // 7. Playback Control
    let animFrame = null;
    const playBtn = document.getElementById('daw-play-btn');

    function startPlay() {
        if (!mixBuffer) buildMixBuffer();
        if (state.playhead >= state.totalDuration) state.playhead = 0;

        playSource = audioCtx.createBufferSource();
        playSource.buffer = mixBuffer;
        playSource.connect(audioCtx.destination);
        playSource.start(0, state.playhead);

        playStartTimeStamp = audioCtx.currentTime - state.playhead;
        state.isPlaying = true;
        playBtn.textContent = '⏸ 暂停 (Space)';

        const loop = () => {
            if (!state.isPlaying) return;
            state.playhead = audioCtx.currentTime - playStartTimeStamp;

            if (state.playhead >= state.totalDuration) {
                stopPlay();
                state.playhead = state.totalDuration;
            } else {
                // Auto scroll timeline
                const playX = state.playhead * state.zoom;
                const scrollX = container.scrollLeft;
                const viewW = container.clientWidth;
                if (playX < scrollX || playX > scrollX + viewW - 50) {
                    container.scrollLeft = playX - viewW / 2;
                }
            }
            updateUI();
            if (state.isPlaying) animFrame = requestAnimationFrame(loop);
        };
        animFrame = requestAnimationFrame(loop);

        playSource.onended = () => {
            if (state.isPlaying && state.playhead >= state.totalDuration) {
                stopPlay();
            }
        };
    }

    function stopPlay() {
        if (playSource) {
            try { playSource.stop(); } catch (e) { }
            playSource.disconnect();
            playSource = null;
        }
        state.isPlaying = false;
        playBtn.textContent = '▶ 播放 (Space)';
        cancelAnimationFrame(animFrame);
        updateUI();
    }

    playBtn.onclick = () => state.isPlaying ? stopPlay() : startPlay();

    document.getElementById('daw-zoom-slider').oninput = (e) => {
        state.zoom = Number(e.target.value);
        updateUI();
    };

    const dragToggleBtn = document.getElementById('daw-drag-toggle-btn');
    const dragIcon = document.getElementById('daw-drag-icon');
    const dragStatusText = document.getElementById('daw-drag-status-text');

    dragToggleBtn.onclick = () => {
        state.allowDrag = !state.allowDrag;
        if (state.allowDrag) {
            dragToggleBtn.style.background = '#0284c7';
            dragToggleBtn.style.borderColor = '#38bdf8';
            dragToggleBtn.style.color = '#ffffff';
            dragIcon.textContent = '✋';
            dragStatusText.textContent = '拖拽移动: 已启用';
        } else {
            dragToggleBtn.style.background = '#334155';
            dragToggleBtn.style.borderColor = '#475569';
            dragToggleBtn.style.color = '#cbd5e1';
            dragIcon.textContent = '🔒';
            dragStatusText.textContent = '拖拽移动: 已锁定';
        }
        updateUI();
    };

    document.getElementById('daw-extend-btn').onclick = () => {
        state.totalDuration += 5;
        buildMixBuffer();
        updateUI();
    };

    // 8. Keybindings (S for Split, Delete)
    const keyHandler = (e) => {
        if (e.target.tagName === 'INPUT') return;

        if (e.code === 'Space') {
            e.preventDefault();
            state.isPlaying ? stopPlay() : startPlay();
        }
        else if (e.code === 'KeyS') {
            if (!state.activeClipId) return;
            const clipIdx = state.clips.findIndex(c => c.id === state.activeClipId);
            const clip = state.clips[clipIdx];

            // Check if playhead intersects clip
            if (state.playhead > clip.start + 0.01 && state.playhead < clip.start + clip.duration - 0.01) {
                const splitTime = state.playhead - clip.start;
                const newClip = {
                    id: Date.now() + "",
                    start: state.playhead,
                    offset: clip.offset + splitTime,
                    duration: clip.duration - splitTime
                };
                clip.duration = splitTime; // Shorten original
                state.clips.push(newClip);
                state.activeClipId = newClip.id; // Select the new right part

                buildMixBuffer();
                updateUI();
            }
        }
        else if (e.code === 'Delete' || e.code === 'Backspace') {
            if (state.activeClipId) {
                state.clips = state.clips.filter(c => c.id !== state.activeClipId);
                state.activeClipId = null;
                buildMixBuffer();
                updateUI();
            }
        }
    };
    document.addEventListener('keydown', keyHandler);

    // 9. Cleanup and Save
    const cleanup = () => {
        document.removeEventListener('keydown', keyHandler);
        document.removeEventListener('mousemove', null);
        document.removeEventListener('mouseup', null);
        stopPlay();
        if (audioCtx.state !== 'closed') audioCtx.close();
        modal.remove();
    };

    document.getElementById("daw-cancel-btn").onclick = cleanup;

    document.getElementById("daw-save-btn").onclick = () => {
        // Prepare output JSON
        const outData = {
            total_duration: Number(state.totalDuration.toFixed(3)),
            clips: state.clips.map(c => ({
                start: Number(c.start.toFixed(3)),
                offset: Number(c.offset.toFixed(3)),
                duration: Number(c.duration.toFixed(3))
            })).sort((a, b) => a.start - b.start)
        };
        edlWidget.value = JSON.stringify(outData);
        app.graph.setDirtyCanvas(true, true);
        cleanup();
    };

    // Initial render
    buildMixBuffer();
    updateUI();
}

// ================= 🎵 SoulX-Singer 可视化歌词与发音纠错编辑器前端 =================

// 全局唯一音频播放互斥管理器 (保证全画布同时最多仅有 1 个音频在播放，彻底杜绝叠音多响)
window.__SOULX_AUDIO_MANAGER__ = window.__SOULX_AUDIO_MANAGER__ || {
    activeNode: null,
    stopAll() {
        if (this.activeNode && this.activeNode.soulx_stop_play) {
            try {
                this.activeNode.soulx_stop_play();
            } catch (e) { }
        }
        this.activeNode = null;
    },
    registerPlay(node) {
        if (this.activeNode && this.activeNode !== node) {
            this.stopAll();
        }
        this.activeNode = node;
    }
};

// 拼音实时缓存池（优先命中缓存，无延迟）
const pinyinCache = new Map();

// 内置常用汉字拼音映射 (前端即时快速命中)
const PINYIN_SAMPLE_MAP = {
    "昨": "zh_zuo2", "日": "zh_ri4", "一": "zh_yi1", "去": "zh_qu4", "不": "zh_bu4",
    "复": "zh_fu4", "回": "zh_hui2", "熬": "zh_ao2", "夜": "zh_ye4", "开": "zh_kai1",
    "心": "zh_xin1", "比": "zh_bi3", "什": "zh_shen2", "么": "zh_me5", "都": "zh_dou1",
    "贵": "zh_gui4", "似": "zh_si4", "水": "zh_shui3", "留": "zh_liu2", "在": "zh_zai4",
    "手": "zh_shou3", "里": "zh_li3", "冬": "zh_dong1", "月": "zh_yue4", "桃": "zh_tao2",
    "花": "zh_hua1", "谢": "zh_xie4", "了": "zh_le5", "有": "zh_you3", "玫": "zh_mei2",
    "瑰": "zh_gui1", "规": "zh_gui1", "梅": "zh_mei2", "人": "zh_ren2", "生": "zh_sheng1",
    "几": "zh_ji3", "十": "zh_shi2", "年": "zh_nian2", "总": "zh_zong3", "会": "zh_hui4",
    "风": "zh_feng1", "雨": "zh_yu3", "来": "zh_lai2", "陪": "zh_pei2", "潇": "zh_xiao1",
    "洒": "zh_sa3", "悔": "zh_hui3", "今": "zh_jin1", "醉": "zh_zui4", "归": "zh_gui1",
    "是": "zh_shi4", "后": "zh_hou4", "慢": "zh_man4", "体": "zh_ti3", "此": "zh_ci3",
    "刻": "zh_ke4", "这": "zh_zhe4", "爱": "zh_ai4", "就": "zh_jiu4", "最": "zh_zui4",
    "珍": "zh_zhen1", "太": "zh_tai4", "把": "zh_ba3", "酒": "zh_jiu3", "杯": "zh_bei1",
    "胸": "zh_xiong1", "盛": "zh_sheng4", "我": "zh_wo3", "大": "zh_da4", "的": "zh_de5",
    "好": "zh_hao3", "朋": "zh_peng2", "友": "zh_you3", "你": "zh_ni3", "想": "zh_xiang3",
    "听": "zh_ting1", "到": "zh_dao4", "奔": "zh_ben1", "走": "zh_zou3", "见": "zh_jian4",
    "过": "zh_guo4", "可": "zh_ke3", "以": "zh_yi3", "前": "zh_qian2", "方": "zh_fang1",
    "光": "zh_guang1", "放": "zh_fang4", "下": "zh_xia4", "双": "zh_shuang1", "带": "zh_dai4",
    "头": "zh_tou2", "边": "zh_bian1", "伤": "zh_shang1", "痛": "zh_tong4", "苦": "zh_ku3",
    "责": "zh_ze2", "备": "zh_bei4", "烈": "zh_lie4", "藏": "zh_cang2", "上": "zh_shang4",
    "魂": "zh_hun2", "还": "zh_hai2", "别": "zh_bie2", "再": "zh_zai4", "弃": "zh_qi4",
    "天": "zh_tian1", "们": "zh_men5", "相": "zh_xiang1", "随": "zh_sui2", "深": "zh_shen1",
    "情": "zh_qing2", "斟": "zh_zhen1", "满": "zh_man3", "岁": "zh_sui4", "匆": "zh_cong1",
    "如": "zh_ru2", "流": "zh_liu2", "哦": "zh_o4", "也": "zh_ye3", "管": "zh_guan3",
    "他": "zh_ta1", "谁": "zh_shei2"
};

// 预填充初始缓存
for (const [k, v] of Object.entries(PINYIN_SAMPLE_MAP)) {
    pinyinCache.set(k, v);
}

// 异步从后端 pypinyin 库转换单个或多个汉字为 SoulX 标准带声调音素 (如 zh_zhong1)
async function requestPinyinFromBackend(text) {
    if (!text || text === "<SP>") return ["<SP>"];
    try {
        const res = await fetch("/soulx_singer/pinyin", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: text })
        });
        if (res.ok) {
            const data = await res.json();
            if (data && data.phonemes) {
                return data.phonemes;
            }
        }
    } catch (e) {
        console.warn("[SoulX] 后端拼音服务请求失败:", e);
    }
    return [];
}

// 同步优先 + 异步后端 pypinyin 自动更新
function quickPinyin(char) {
    if (!char || char === "<SP>") return "<SP>";
    if (pinyinCache.has(char)) return pinyinCache.get(char);
    return `zh_${char}`;
}

function setupSoulXEditorUI(node) {
    if (node.soulx_ui_ready) return;
    node.soulx_ui_ready = true;

    // 1. 设置合理的节点初始尺寸与底部拓宽（确保 UI 面板与节点底边有适度、优雅的留白）
    if (!node.size || node.size[0] < 840 || node.size[1] < 660) {
        node.size = [840, 660];
    }

    // 挂钩节点的 computeSize：严格返回基准最小尺寸 [840, 660]
    // 彻底解决节点只能放大不能缩小的问题（允许用户自由缩小至 840x660），同时保证纯幂等不自增
    node.computeSize = function (out) {
        return [840, 660];
    };

    // 保护 node.setSize，防止被缩减到 840x660 基础安全尺寸之下，允许在 840x660 以上任意拉大或缩小
    const origSetSize = node.setSize;
    node.setSize = function (size) {
        if (!size) return;
        size[0] = Math.max(840, size[0]);
        size[1] = Math.max(660, size[1]);
        if (origSetSize) {
            origSetSize.call(this, size);
        } else {
            this.size = size;
        }
    };

    // 2. 把基础数据区完全暴露出来，但死死锁死其高度在默认尺寸（88px），杜绝节点缩放时拉伸文本框
    const FIXED_TEXTBOX_HEIGHT = 88;
    const baseDataWidget = node.widgets?.find(w => w.name === "base_data_json");

    function enforceLockedTextBox(el) {
        if (!el || el._soulx_strictly_locked) return;
        el._soulx_strictly_locked = true;

        el.setAttribute("data-soulx-locked", "true");
        el.classList.add("soulx-fixed-textbox");
        el.style.setProperty("height", `${FIXED_TEXTBOX_HEIGHT}px`, "important");
        el.style.setProperty("max-height", `${FIXED_TEXTBOX_HEIGHT}px`, "important");
        el.style.setProperty("min-height", `${FIXED_TEXTBOX_HEIGHT}px`, "important");
        el.style.setProperty("resize", "none", "important");
        el.style.setProperty("box-sizing", "border-box", "important");
        el.style.setProperty("overflow-y", "auto", "important");

        // 1. MutationObserver 同步防御任何外部代码（如 ComfyUI focus/blur 展开逻辑）修改 style，微任务级别立即拉回
        const observer = new MutationObserver(() => {
            if (el.style.height !== `${FIXED_TEXTBOX_HEIGHT}px`) {
                el.style.setProperty("height", `${FIXED_TEXTBOX_HEIGHT}px`, "important");
                el.style.setProperty("max-height", `${FIXED_TEXTBOX_HEIGHT}px`, "important");
                el.style.setProperty("min-height", `${FIXED_TEXTBOX_HEIGHT}px`, "important");
            }
        });
        observer.observe(el, { attributes: true, attributeFilter: ["style", "class", "rows"] });

        // 2. 在事件捕获最前沿（capture: true）直接截击所有点击与聚焦动作，杜绝点击瞬间文本框膨胀
        ["focus", "focusin", "click", "pointerdown", "mousedown"].forEach(evt => {
            el.addEventListener(evt, () => {
                el.style.setProperty("height", `${FIXED_TEXTBOX_HEIGHT}px`, "important");
                el.style.setProperty("max-height", `${FIXED_TEXTBOX_HEIGHT}px`, "important");
                el.style.setProperty("min-height", `${FIXED_TEXTBOX_HEIGHT}px`, "important");
            }, { capture: true, passive: true });
        });
    }

    function lockTextBoxSize() {
        if (!baseDataWidget) return;
        baseDataWidget.computedHeight = FIXED_TEXTBOX_HEIGHT;
        baseDataWidget.dynamicHeight = false;
        if (baseDataWidget.inputEl && !baseDataWidget.inputEl._soulx_strictly_locked) {
            enforceLockedTextBox(baseDataWidget.inputEl);
        }
    }

    if (baseDataWidget) {
        // 彻底锁死 computeSize，绝不允许返回动态拉伸的高度
        // 同时在高度上附加 14px，让 LiteGraph 在排版下一个 Widget（即我们的 UI 面板）时自动产生标准的节点间距，杜绝紧贴
        baseDataWidget.computeSize = function (width) {
            return [width || (node.size ? node.size[0] : 840), FIXED_TEXTBOX_HEIGHT + 14];
        };
        baseDataWidget.dynamicHeight = false;
        baseDataWidget.computedHeight = FIXED_TEXTBOX_HEIGHT + 14;
        lockTextBoxSize();

        // 拦截文本框自身的 draw 方法，确保传递给原生引擎的高度恒定为 FIXED_TEXTBOX_HEIGHT
        // 这样多出来的 14px 就会变成纯净的空白间距，完美模拟 ComfyUI 原生布局
        const origBaseDraw = baseDataWidget.draw;
        baseDataWidget.draw = function (ctx, n, widget_width, y, widget_height) {
            if (origBaseDraw) {
                origBaseDraw.call(this, ctx, n, widget_width, y, FIXED_TEXTBOX_HEIGHT);
            }
        };

        // 拦截文本框自身的 mouse 点击事件，杜绝点击节点或文本框瞬间触发多行展开
        const origBaseMouse = baseDataWidget.mouse;
        baseDataWidget.mouse = function (event, pos, n) {
            lockTextBoxSize();
            const res = origBaseMouse ? origBaseMouse.apply(this, arguments) : undefined;
            return res;
        };

        // Add callback so if user manually edits the text box, it syncs to table
        if (!baseDataWidget.callback_injected) {
            baseDataWidget.callback_injected = true;
            const originalCallback = baseDataWidget.callback;
            baseDataWidget.callback = function (v) {
                if (originalCallback) originalCallback.apply(this, arguments);
                if (node._is_syncing) return; // Prevent loop from programmatic set
                if (v && typeof v === "string" && v.startsWith("[")) {
                    try {
                        const parsed = JSON.parse(v);
                        if (node.soulx_load_metadata) {
                            node.soulx_load_metadata(parsed, true); // this updates the table
                        }
                    } catch (e) { }
                }
            };
        }
    }

    // 存储当前解析出的段落数据
    node.soulx_segments = [];
    node.soulx_current_seg_idx = 0;
    node.soulx_modified_cells = new Map(); // key: `${seg_idx}_${token_idx}` => { text, phoneme }
    node.soulx_modified_f0 = new Map(); // key: seg_idx => Array<number>

    // 🎵 纯内存音频与时间绝对对齐播放引擎状态 (完全在内存中解码与播放，绝不落地磁盘)
    node.soulx_audio_b64 = node.soulx_audio_b64 || null;
    node.soulx_audio_buffer = null;
    node.soulx_audio_ctx = null;
    node.soulx_play_source = null;
    node.soulx_is_playing = false;
    node.soulx_playhead_frame = 0;
    node._soulx_is_hovered = false;
    node._soulx_keydown_handler = null;

    const getAudioContext = () => {
        if (!node.soulx_audio_ctx) {
            const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
            if (AudioCtxClass) {
                node.soulx_audio_ctx = new AudioCtxClass();
            }
        }
        if (node.soulx_audio_ctx && node.soulx_audio_ctx.state === "suspended") {
            node.soulx_audio_ctx.resume();
        }
        return node.soulx_audio_ctx;
    };

    node.soulx_decode_audio = async (b64) => {
        if (!b64) return;
        try {
            // 🎯 解码新音频前：立刻切断旧播放源，彻底释放旧内存占用
            if (node.soulx_stop_play) {
                try { node.soulx_stop_play(); } catch (e) { }
            }
            if (node.soulx_play_source) {
                try {
                    node.soulx_play_source.onended = null;
                    node.soulx_play_source.stop();
                    node.soulx_play_source.disconnect();
                } catch (e) { }
                node.soulx_play_source = null;
            }
            node.soulx_audio_buffer = null; // 显式丢弃旧 Buffer 引用，交由 GC 回收内存

            const ctx = getAudioContext();
            if (!ctx) return;
            const res = await fetch(b64);
            const arrayBuffer = await res.arrayBuffer();
            ctx.decodeAudioData(arrayBuffer, (decoded) => {
                node.soulx_audio_buffer = decoded;
                if (node.soulx_update_audio_status) {
                    node.soulx_update_audio_status();
                }
            }, (err) => {
                console.warn("[SoulX] 音频解码失败:", err);
            });
        } catch (err) {
            console.warn("[SoulX] 音频转换异常:", err);
        }
    };

    if (node.soulx_audio_b64 && !node.soulx_audio_buffer) {
        node.soulx_decode_audio(node.soulx_audio_b64);
    }

    // 注入浮动覆盖滚动条专用样式（不占用布局空间，悬浮于图表底层之上）
    if (typeof document !== "undefined" && !document.getElementById("soulx-floating-scrollbar-style")) {
        const styleTag = document.createElement("style");
        styleTag.id = "soulx-floating-scrollbar-style";
        styleTag.textContent = `
            /* 锁死基础数据多行文本框在默认尺寸（88px），杜绝 ComfyUI 展开事件或任何动态重绘造成点击瞬间炸开 */
            .soulx-fixed-textbox,
            textarea[data-soulx-locked="true"] {
                height: 88px !important;
                min-height: 88px !important;
                max-height: 88px !important;
                resize: none !important;
                box-sizing: border-box !important;
                overflow-y: auto !important;
                transition: none !important;
                animation: none !important;
            }
            .soulx-panel-container {
                transition: none !important;
                animation: none !important;
                box-sizing: border-box !important;
            }
            .soulx-advanced-container {
                overflow: hidden !important;
            }
            .soulx-advanced-scroll {
                overflow-x: overlay !important;
                overflow-y: hidden !important;
                scrollbar-width: thin !important;
                scrollbar-color: rgba(96, 165, 250, 0.45) transparent !important;
            }
            .soulx-advanced-scroll::-webkit-scrollbar {
                height: 6px !important;
                background: transparent !important;
            }
            .soulx-advanced-scroll::-webkit-scrollbar-track {
                background: transparent !important;
                margin: 0 4px !important;
            }
            .soulx-advanced-scroll::-webkit-scrollbar-thumb {
                background: rgba(96, 165, 250, 0.4) !important;
                border-radius: 9999px !important;
                transition: background 0.2s ease !important;
            }
            .soulx-advanced-scroll::-webkit-scrollbar-thumb:hover {
                background: rgba(96, 165, 250, 0.85) !important;
            }
            .soulx-simple-scroll {
                scrollbar-width: thin !important;
                scrollbar-color: #3b82f6 #111218 !important;
            }
            .soulx-simple-scroll::-webkit-scrollbar {
                width: 6px !important;
                background: transparent !important;
            }
            .soulx-simple-scroll::-webkit-scrollbar-track {
                background: transparent !important;
            }
            .soulx-simple-scroll::-webkit-scrollbar-thumb {
                background: rgba(96, 165, 250, 0.4) !important;
                border-radius: 9999px !important;
            }
            .soulx-simple-scroll::-webkit-scrollbar-thumb:hover {
                background: rgba(96, 165, 250, 0.85) !important;
            }
        `;
        document.head.appendChild(styleTag);
    }

    // 创建 DOM 容器 (自始至终具备受控的安全高度，杜绝任何阶段由内容撑爆)
    const container = document.createElement("div");
    container.classList.add("soulx-panel-container");
    container.style.cssText = `
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 480px;
        max-height: 100%;
        background: #181920;
        border-radius: 8px;
        padding: 8px;
        box-sizing: border-box;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        color: #e2e8f0;
        user-select: none;
        gap: 6px;
        overflow: hidden;
        transition: none !important;
        animation: none !important;
    `;

    // 阻止内部所有鼠标和指针交互事件冒泡到 LiteGraph Canvas，杜绝误触发画布拖拽、节点重测或右下角 Resize
    ["pointerdown", "mousedown", "click", "dblclick"].forEach(evtName => {
        container.addEventListener(evtName, (e) => {
            e.stopPropagation();
        });
    });

    // 顶部工具栏
    const toolbar = document.createElement("div");
    toolbar.style.cssText = `
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        background: #20222e;
        padding: 8px 12px;
        border-radius: 6px;
        border: 1px solid #2e3245;
        box-sizing: border-box;
        flex-shrink: 0;
    `;

    const leftControls = document.createElement("div");
    leftControls.style.cssText = `display: flex; align-items: center; gap: 8px; flex-wrap: wrap;`;

    // 段落选择器
    const segSelect = document.createElement("select");
    segSelect.style.cssText = `
        background: #111218;
        color: #60a5fa;
        border: 1px solid #3b82f6;
        padding: 4px 8px;
        border-radius: 4px;
        font-size: 12px;
        font-weight: bold;
        outline: none;
        cursor: pointer;
    `;
    segSelect.onchange = (e) => {
        if (node.soulx_stop_play) node.soulx_stop_play();
        node.soulx_playhead_frame = 0;
        node.soulx_selected_indices = [];
        node._soulx_pending_scroll_anchor = null;
        node.soulx_current_seg_idx = parseInt(e.target.value) || 0;
        renderGrid();
    };

    // 自动拼音开关
    const autoPinyinLabel = document.createElement("label");
    autoPinyinLabel.style.cssText = `
        display: flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        color: #cbd5e1;
        cursor: pointer;
    `;
    const autoPinyinCheckbox = document.createElement("input");
    autoPinyinCheckbox.type = "checkbox";
    autoPinyinCheckbox.checked = (node.properties && node.properties.auto_pinyin !== undefined) ? node.properties.auto_pinyin : true;
    autoPinyinCheckbox.style.cursor = "pointer";
    autoPinyinCheckbox.onchange = (e) => {
        node.properties = node.properties || {};
        node.properties.auto_pinyin = e.target.checked;
    };
    autoPinyinLabel.appendChild(autoPinyinCheckbox);
    autoPinyinLabel.appendChild(document.createTextNode("自动发音"));

    leftControls.appendChild(segSelect);
    leftControls.appendChild(autoPinyinLabel);

    // 🎧 中间：音频同步播放控制栏（与 F0 离散帧绝对对齐）
    const playerControls = document.createElement("div");
    playerControls.className = "soulx-player-controls";
    playerControls.style.cssText = `display: flex; align-items: center; gap: 5px; flex-wrap: wrap; background: #131722; padding: 2px 8px; border-radius: 5px; border: 1px solid #1e293b;`;

    const playToggleBtn = document.createElement("button");
    playToggleBtn.innerHTML = "▶ 播放 <span style='font-size:10px;opacity:0.75;'>(Space)</span>";
    playToggleBtn.style.cssText = `
        background: #2563eb;
        color: #ffffff;
        border: none;
        padding: 3px 10px;
        border-radius: 4px;
        font-size: 11px;
        font-weight: bold;
        cursor: pointer;
        transition: all 0.15s;
        display: flex;
        align-items: center;
        gap: 4px;
    `;

    const rewindBtn = document.createElement("button");
    rewindBtn.innerHTML = "⏮";
    rewindBtn.title = "复位播放头到当前分段起点";
    rewindBtn.style.cssText = `
        background: #1e293b;
        color: #cbd5e1;
        border: 1px solid #334155;
        padding: 3px 6px;
        border-radius: 4px;
        font-size: 11px;
        cursor: pointer;
    `;

    const prevFrameBtn = document.createElement("button");
    prevFrameBtn.innerHTML = "◀";
    prevFrameBtn.title = "向左跳跃 F0 帧 (快捷键: ←，按住 Shift 跳 5 帧)";
    prevFrameBtn.style.cssText = `
        background: #1e293b;
        color: #cbd5e1;
        border: 1px solid #334155;
        padding: 3px 6px;
        border-radius: 4px;
        font-size: 11px;
        cursor: pointer;
    `;

    const nextFrameBtn = document.createElement("button");
    nextFrameBtn.innerHTML = "▶";
    nextFrameBtn.title = "向右跳跃 F0 帧 (快捷键: →，按住 Shift 跳 5 帧)";
    nextFrameBtn.style.cssText = `
        background: #1e293b;
        color: #cbd5e1;
        border: 1px solid #334155;
        padding: 3px 6px;
        border-radius: 4px;
        font-size: 11px;
        cursor: pointer;
    `;

    const playerTimeDisplay = document.createElement("span");
    playerTimeDisplay.style.cssText = `
        font-size: 11px;
        font-family: monospace;
        color: #f59e0b;
        font-weight: bold;
        padding: 0 4px;
        white-space: nowrap;
    `;
    playerTimeDisplay.textContent = "0.00s / 0.00s (#0)";

    const playerAudioStatus = document.createElement("span");
    playerAudioStatus.style.cssText = `
        font-size: 10px;
        font-family: monospace;
        padding: 1px 6px;
        border-radius: 3px;
        white-space: nowrap;
        background: #1c1917;
        color: #a8a29e;
        border: 1px solid #44403c;
    `;
    playerAudioStatus.textContent = "🔇 未连音频";

    node.soulx_update_audio_status = () => {
        if (node.soulx_audio_buffer) {
            playerAudioStatus.textContent = "🔊 音频已对齐";
            playerAudioStatus.style.background = "#064e3b";
            playerAudioStatus.style.color = "#6ee7b7";
            playerAudioStatus.style.borderColor = "#059669";
        } else {
            playerAudioStatus.textContent = "🔇 未连音频(标尺可动)";
            playerAudioStatus.style.background = "#1c1917";
            playerAudioStatus.style.color = "#a8a29e";
            playerAudioStatus.style.borderColor = "#44403c";
        }
    };
    node.soulx_update_audio_status();

    playerControls.appendChild(playToggleBtn);
    playerControls.appendChild(rewindBtn);
    playerControls.appendChild(prevFrameBtn);
    playerControls.appendChild(nextFrameBtn);
    playerControls.appendChild(playerTimeDisplay);
    playerControls.appendChild(playerAudioStatus);

    // 右侧操作按钮组
    const rightControls = document.createElement("div");
    rightControls.style.cssText = `display: flex; align-items: center; gap: 6px; flex-wrap: wrap;`;

    const copyPromptBtn = document.createElement("button");
    copyPromptBtn.textContent = "📋 复制 Prompt";
    copyPromptBtn.title = "复制包含绝对索引的 AI 纠错 Prompt";
    copyPromptBtn.style.cssText = `
        background: #1e3a8a;
        color: #bfdbfe;
        border: 1px solid #3b82f6;
        padding: 4px 8px;
        border-radius: 4px;
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.2s;
    `;
    copyPromptBtn.onmouseover = () => copyPromptBtn.style.background = "#2563eb";
    copyPromptBtn.onmouseout = () => copyPromptBtn.style.background = "#1e3a8a";

    const importPatchBtn = document.createElement("button");
    importPatchBtn.textContent = "📥 导入补丁";
    importPatchBtn.title = "导入 AI 返回的 JSON 纠错补丁";
    importPatchBtn.style.cssText = `
        background: #065f46;
        color: #a7f3d0;
        border: 1px solid #10b981;
        padding: 4px 8px;
        border-radius: 4px;
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.2s;
    `;
    importPatchBtn.onmouseover = () => importPatchBtn.style.background = "#059669";
    importPatchBtn.onmouseout = () => importPatchBtn.style.background = "#065f46";

    rightControls.appendChild(copyPromptBtn);
    rightControls.appendChild(importPatchBtn);

    toolbar.appendChild(leftControls);
    toolbar.appendChild(playerControls);
    toolbar.appendChild(rightControls);
    container.appendChild(toolbar);

    // 模态弹窗区：用于粘贴导入 AI 补丁
    const patchModal = document.createElement("div");
    patchModal.style.cssText = `
        display: none;
        flex-direction: column;
        gap: 6px;
        background: #1e2029;
        border: 1px solid #3b82f6;
        border-radius: 6px;
        padding: 10px;
        box-sizing: border-box;
        flex-shrink: 0;
    `;
    const patchModalTitle = document.createElement("div");
    patchModalTitle.style.cssText = `font-size: 12px; font-weight: bold; color: #93c5fd; display: flex; justify-content: space-between;`;
    patchModalTitle.innerHTML = `<span>📥 粘贴 JSON 纠错补丁</span> <span style="color:#94a3b8; font-weight:normal; font-size:11px;">格式: [{"segment":0,"index":1,"old":"昨","new_text":"往","new_phoneme":"zh_wang3"}]</span>`;

    const patchTextarea = document.createElement("textarea");
    patchTextarea.placeholder = `在此粘贴 JSON 补丁代码，例如：\n[\n  {"segment": 0, "index": 14, "old": "梅", "new_text": "玫", "new_phoneme": "zh_mei2"}\n]`;
    patchTextarea.style.cssText = `
        width: 100%;
        height: 80px;
        background: #0f1117;
        color: #f8fafc;
        border: 1px solid #334155;
        border-radius: 4px;
        padding: 6px;
        font-family: monospace;
        font-size: 11px;
        box-sizing: border-box;
        resize: vertical;
    `;

    const patchBtnRow = document.createElement("div");
    patchBtnRow.style.cssText = `display: flex; justify-content: flex-end; gap: 6px;`;

    const applyPatchBtn = document.createElement("button");
    applyPatchBtn.textContent = "✅ 应用补丁";
    applyPatchBtn.style.cssText = `background: #2563eb; color: #fff; border: none; padding: 4px 12px; border-radius: 4px; font-size: 11px; cursor: pointer; font-weight: bold;`;
    applyPatchBtn.onclick = () => {
        applyAIPatch(patchTextarea.value);
        patchModal.style.display = "none";
    };

    const cancelPatchBtn = document.createElement("button");
    cancelPatchBtn.textContent = "取消";
    cancelPatchBtn.style.cssText = `background: #475569; color: #fff; border: none; padding: 4px 8px; border-radius: 4px; font-size: 11px; cursor: pointer;`;
    cancelPatchBtn.onclick = () => patchModal.style.display = "none";

    patchBtnRow.appendChild(cancelPatchBtn);
    patchBtnRow.appendChild(applyPatchBtn);
    patchModal.appendChild(patchModalTitle);
    patchModal.appendChild(patchTextarea);
    patchModal.appendChild(patchBtnRow);
    container.appendChild(patchModal);

    importPatchBtn.onclick = () => {
        patchModal.style.display = patchModal.style.display === "none" ? "flex" : "none";
    };

    // 表格/时间轴区域 (Grid Area，严格限制溢出与尺寸)
    const gridContainer = document.createElement("div");
    gridContainer.style.cssText = `
        flex: 1 1 0%;
        min-height: 0;
        overflow: hidden;
        display: flex;
        box-sizing: border-box;
        width: 100%;
        position: relative;
    `;
    container.appendChild(gridContainer);

    // 🎯 焦点与悬停追踪：只有当鼠标位于当前节点的 UI 范围内，或节点被 ComfyUI 选中时，才响应快捷键
    container.addEventListener("pointerenter", () => { node._soulx_is_hovered = true; });
    container.addEventListener("pointerleave", () => { node._soulx_is_hovered = false; });

    // 状态栏
    const statusBar = document.createElement("div");
    statusBar.style.cssText = `
        display: flex;
        justify-content: space-between;
        font-size: 11px;
        color: #94a3b8;
        padding: 2px 4px;
        box-sizing: border-box;
        flex-shrink: 0;
    `;
    statusBar.innerHTML = `<span>状态: 就绪 (等待载入数据)</span> <span>已纠错: 0 处</span>`;
    container.appendChild(statusBar);

    // 🌟 底部核心操作栏：包含【🔄 更新数据】按钮与视图模式切换
    const bottomBar = document.createElement("div");
    bottomBar.style.cssText = `
        display: flex;
        align-items: center;
        gap: 8px;
        background: #191c26;
        padding: 6px 10px;
        border-radius: 6px;
        border: 1px solid #2d3348;
        box-sizing: border-box;
        flex-shrink: 0;
    `;

    // 核心按钮：🔄 更新数据
    const runFetchBtn = document.createElement("button");
    runFetchBtn.innerHTML = `<span>🔄 更新数据</span>`;
    runFetchBtn.style.cssText = `
        flex: 1;
        background: linear-gradient(135deg, #1d4ed8 0%, #3730a3 100%);
        color: #ffffff;
        border: 1px solid #60a5fa;
        padding: 6px 12px;
        border-radius: 5px;
        font-size: 12px;
        font-weight: bold;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        box-shadow: 0 2px 6px rgba(37, 99, 235, 0.3);
        transition: all 0.2s ease;
    `;
    runFetchBtn.onmouseover = () => {
        if (!runFetchBtn.disabled) runFetchBtn.style.background = "linear-gradient(135deg, #2563eb 0%, #4338ca 100%)";
    };
    runFetchBtn.onmouseout = () => {
        if (!runFetchBtn.disabled) runFetchBtn.style.background = "linear-gradient(135deg, #1d4ed8 0%, #3730a3 100%)";
    };

    const modeSelector = document.createElement("div");
    modeSelector.style.cssText = "display:flex; gap: 6px; align-items:center; margin-left: auto;";

    const modeLabel = document.createElement("span");
    modeLabel.style.cssText = "font-size:11px; color:#94a3b8; font-weight:bold;";
    modeLabel.textContent = "视图:";
    modeSelector.appendChild(modeLabel);

    const modeTabGroup = document.createElement("div");
    modeTabGroup.style.cssText = `
        display: inline-flex;
        background: #090d16;
        border: 1px solid #1e293b;
        border-radius: 6px;
        padding: 2px;
        gap: 2px;
        box-sizing: border-box;
    `;

    const simpleBtn = document.createElement("button");
    simpleBtn.type = "button";
    simpleBtn.id = `soulx-mode-btn-simple-${node.id}`;
    simpleBtn.textContent = "📝 简易";

    const advBtn = document.createElement("button");
    advBtn.type = "button";
    advBtn.id = `soulx-mode-btn-adv-${node.id}`;
    advBtn.textContent = "📊 高级 (音高/F0)";

    function updateModeButtons() {
        const isSimple = node.soulx_mode === "simple";

        simpleBtn.style.cssText = `
            border: none;
            border-radius: 4px;
            padding: 4px 10px;
            font-size: 11px;
            font-weight: 700;
            cursor: pointer;
            outline: none;
            transition: all 0.15s ease;
            background: ${isSimple ? "linear-gradient(135deg, #059669 0%, #10b981 100%)" : "transparent"};
            color: ${isSimple ? "#ffffff" : "#94a3b8"};
            box-shadow: ${isSimple ? "0 1px 3px rgba(0,0,0,0.3)" : "none"};
        `;
        advBtn.style.cssText = `
            border: none;
            border-radius: 4px;
            padding: 4px 10px;
            font-size: 11px;
            font-weight: 700;
            cursor: pointer;
            outline: none;
            transition: all 0.15s ease;
            background: ${!isSimple ? "linear-gradient(135deg, #2563eb 0%, #3b82f6 100%)" : "transparent"};
            color: ${!isSimple ? "#ffffff" : "#94a3b8"};
            box-shadow: ${!isSimple ? "0 1px 3px rgba(0,0,0,0.3)" : "none"};
        `;
    }

    node.soulx_mode = node.soulx_mode || "simple";
    updateModeButtons();

    simpleBtn.onclick = (e) => {
        e.stopPropagation();
        if (node.soulx_mode !== "simple") {
            if (node.soulx_stop_play) node.soulx_stop_play();
            node.soulx_selected_indices = [];
            node._soulx_pending_scroll_anchor = null;
            node.soulx_mode = "simple";
            updateModeButtons();
            if (node.soulx_refresh) node.soulx_refresh();
        }
    };

    advBtn.onclick = (e) => {
        e.stopPropagation();
        if (node.soulx_mode !== "advanced") {
            if (node.soulx_stop_play) node.soulx_stop_play();
            node.soulx_selected_indices = [];
            node._soulx_pending_scroll_anchor = null;
            node.soulx_mode = "advanced";
            updateModeButtons();
            if (node.soulx_refresh) node.soulx_refresh();
        }
    };

    ["pointerdown", "mousedown", "click", "dblclick"].forEach(evtName => {
        modeSelector.addEventListener(evtName, (e) => {
            e.stopPropagation();
        });
    });

    modeTabGroup.appendChild(simpleBtn);
    modeTabGroup.appendChild(advBtn);
    modeSelector.appendChild(modeTabGroup);
    bottomBar.appendChild(runFetchBtn);
    bottomBar.appendChild(modeSelector);

    container.appendChild(bottomBar);

    const resetFetchButton = () => {
        runFetchBtn.disabled = false;
        runFetchBtn.innerHTML = `<span>🔄 更新数据</span>`;
        runFetchBtn.style.background = "linear-gradient(135deg, #1d4ed8 0%, #3730a3 100%)";
        runFetchBtn.style.borderColor = "#60a5fa";
    };

    // 统一应用后端返回的数据（支持 WebSocket 定向推送与 executed 双通道且带请求 ID 去重）
    node.soulx_apply_fetched_data = (payload, options = {}) => {
        if (!payload) return false;
        const reqId = options.requestId || (Array.isArray(payload.request_id) ? payload.request_id[0] : payload.request_id);
        if (reqId) {
            if (node._soulx_last_applied_req_id === String(reqId)) {
                return true;
            }
            node._soulx_last_applied_req_id = String(reqId);
        }

        let appliedSomething = false;

        if (payload.b64_audio && payload.b64_audio.length > 0) {
            if (node.soulx_stop_play) {
                try { node.soulx_stop_play(); } catch (e) { }
            }
            if (node.soulx_play_source) {
                try {
                    node.soulx_play_source.onended = null;
                    node.soulx_play_source.stop();
                    node.soulx_play_source.disconnect();
                } catch (e) { }
                node.soulx_play_source = null;
            }
            node.soulx_audio_buffer = null;
            node.soulx_playhead_frame = 0;
            node.soulx_audio_b64 = payload.b64_audio[0];
            if (node.soulx_decode_audio) {
                node.soulx_decode_audio(node.soulx_audio_b64);
            }
            appliedSomething = true;
        }

        let rawSeg = payload.raw_segments ?? payload.soulx_raw_segments ?? payload.segments ?? payload.soulx_segments;
        if (Array.isArray(rawSeg) && rawSeg.length === 1 && Array.isArray(rawSeg[0])) {
            rawSeg = rawSeg[0];
        }
        const segList = Array.isArray(rawSeg)
            ? rawSeg
            : (rawSeg && typeof rawSeg === "object" ? [rawSeg] : []);

        if (segList.length > 0 || options.expectMetadata) {
            if (node.soulx_modified_cells) node.soulx_modified_cells.clear();
            if (node.soulx_modified_f0) node.soulx_modified_f0.clear();

            if (baseDataWidget) {
                const newJson = segList.length > 0 ? JSON.stringify(segList, null, 2) : "";
                node._is_syncing = true;
                baseDataWidget.value = newJson;
                if (baseDataWidget.inputEl) baseDataWidget.inputEl.value = newJson;
                node._is_syncing = false;
            }

            if (segList.length > 0 && node.soulx_load_metadata) {
                node.soulx_load_metadata(segList, true);
            } else if (segList.length === 0) {
                node.soulx_segments = [];
                node.soulx_current_seg_idx = 0;
                segSelect.innerHTML = "";
                renderGrid();
            }

            if (node.soulx_notify_load_success) {
                node.soulx_notify_load_success(segList.length);
            }
            appliedSomething = true;
        } else if (appliedSomething) {
            runFetchBtn.disabled = false;
            runFetchBtn.innerHTML = `<span>✅ 音频已更新</span>`;
            runFetchBtn.style.background = "linear-gradient(135deg, #059669 0%, #047857 100%)";
            runFetchBtn.style.borderColor = "#34d399";
            setTimeout(() => {
                runFetchBtn.innerHTML = `<span>🔄 重新更新数据</span>`;
                runFetchBtn.style.background = "linear-gradient(135deg, #1d4ed8 0%, #3730a3 100%)";
                runFetchBtn.style.borderColor = "#60a5fa";
            }, 2500);
        }

        node.graph?.setDirtyCanvas(true, true);
        return appliedSomething;
    };

    // 🎯 核心逻辑：走官方 app.queuePrompt + queueNodeIds 局部执行 + 发送阶段一次性令牌注入 + PromptServer WebSocket 定向通道
    runFetchBtn.onclick = async () => {
        if (runFetchBtn.disabled || node._soulx_fetch_in_flight) return;

        const metaSlot = node.inputs?.find(i => i.name === "metadata");
        const audioSlot = node.inputs?.find(i => i.name === "audio");
        const hasMetaConn = Boolean(metaSlot && metaSlot.link != null);
        const hasAudioConn = Boolean(audioSlot && audioSlot.link != null);

        if (!hasMetaConn && !hasAudioConn) {
            runFetchBtn.innerHTML = `<span>⚠️ 未连接上游节点</span>`;
            runFetchBtn.style.background = "#92400e";
            runFetchBtn.style.borderColor = "#f59e0b";
            setTimeout(() => resetFetchButton(), 2200);
            return;
        }

        node._soulx_fetch_in_flight = true;
        runFetchBtn.disabled = true;
        runFetchBtn.innerHTML = `<span>⏳ 正在更新...</span>`;
        runFetchBtn.style.background = "#374151";
        runFetchBtn.style.borderColor = "#6b7280";

        // 提交前先失焦并等待一帧，确保刚输入的参数已写入控件
        try {
            const activeEl = document.activeElement;
            if (activeEl && activeEl !== runFetchBtn && typeof activeEl.blur === "function") {
                activeEl.blur();
            }
        } catch (e) { }
        await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 35)));

        const requestId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        node._soulx_active_req_id = requestId;

        node.properties = node.properties || {};
        node.properties.force_update_lyrics = true;

        const targetId = String(node.id);
        const matchNodeId = (id) => {
            if (id == null) return false;
            const s = String(id);
            return s === targetId || s.endsWith(`:${targetId}`);
        };

        let safetyTimer = null;
        let execGraceTimer = null;
        let finished = false;
        let sentPromptId = null;
        let pendingTask = null;

        const cleanup = () => {
            if (safetyTimer) {
                clearTimeout(safetyTimer);
                safetyTimer = null;
            }
            if (execGraceTimer) {
                clearTimeout(execGraceTimer);
                execGraceTimer = null;
            }
            if (pendingTask) {
                const queue = getToolsTestPendingQueue();
                const idx = queue.indexOf(pendingTask);
                if (idx !== -1) {
                    queue.splice(idx, 1);
                }
                pendingTask = null;
            }
            if (typeof api !== "undefined" && api.removeEventListener) {
                api.removeEventListener("soulx_editor_data_update", wsHandler);
                api.removeEventListener("executed", executeHandler);
                api.removeEventListener("execution_cached", executeHandler);
                api.removeEventListener("execution_error", errorHandler);
                api.removeEventListener("execution_interrupted", errorHandler);
            }
        };

        const onFinish = (clearForceFlag = true, restoreBtn = true) => {
            if (finished) return;
            finished = true;
            node._soulx_fetch_in_flight = false;
            if (node._soulx_abort_fetch === onFinish) {
                node._soulx_abort_fetch = null;
            }
            cleanup();
            if (restoreBtn) {
                resetFetchButton();
            }
            if (node._soulx_active_req_id === requestId) {
                node._soulx_active_req_id = null;
            }
            if (clearForceFlag && node.properties) {
                node.properties.force_update_lyrics = false;
            }
        };
        node._soulx_abort_fetch = onFinish;

        const wsHandler = (e) => {
            const detail = e.detail;
            if (!detail) return;
            const matchByReq = Boolean(detail.request_id && String(detail.request_id) === requestId);
            const matchByNode = detail.node_id != null && matchNodeId(detail.node_id) && node._soulx_active_req_id === requestId;
            if (!matchByReq && !matchByNode) return;

            const applied = node.soulx_apply_fetched_data(detail, {
                requestId,
                expectMetadata: hasMetaConn
            });
            onFinish(true, !applied);
        };

        const executeHandler = (e) => {
            const detail = e.detail;
            if (!detail) return;
            if (pendingTask && !pendingTask.dispatched) return;
            if (sentPromptId && detail.prompt_id && String(detail.prompt_id) !== sentPromptId) return;

            const matchedExec = (e.type === "executed" && (matchNodeId(detail.node) || matchNodeId(detail.display_node)));
            const matchedCached = (e.type === "execution_cached" && Array.isArray(detail.nodes) && detail.nodes.some(matchNodeId));
            if (matchedExec) {
                const msgData = detail.output;
                if (msgData && (msgData.soulx_raw_segments || msgData.soulx_segments || msgData.b64_audio)) {
                    const applied = node.soulx_apply_fetched_data(msgData, {
                        requestId,
                        expectMetadata: hasMetaConn
                    });
                    onFinish(true, !applied);
                    return;
                }
            }
            if (matchedExec || matchedCached) {
                if (!execGraceTimer) {
                    execGraceTimer = setTimeout(() => {
                        onFinish(true, true);
                    }, 250);
                }
            }
        };

        const errorHandler = (e) => {
            const detail = e.detail;
            if (pendingTask && !pendingTask.dispatched) return;
            if (sentPromptId && detail?.prompt_id && String(detail.prompt_id) !== sentPromptId) {
                return;
            }
            console.error("[SoulX-Singer Editor] 执行异常或中断:", detail);
            onFinish(true, true);
        };

        safetyTimer = setTimeout(() => {
            console.warn("[SoulX-Singer Editor] 拉取上游数据超时");
            onFinish(true, true);
        }, 30000);

        try {
            if (typeof app?.queuePrompt !== "function" || !ensureToolsTestApiHook()) {
                throw new Error("官方队列接口不可用");
            }

            if (typeof api !== "undefined" && api.addEventListener) {
                api.addEventListener("soulx_editor_data_update", wsHandler);
                api.addEventListener("executed", executeHandler);
                api.addEventListener("execution_cached", executeHandler);
                api.addEventListener("execution_error", errorHandler);
                api.addEventListener("execution_interrupted", errorHandler);
            }

            const p = await app.graphToPrompt();
            const oldOutput = p?.output || {};
            const targetKey = oldOutput[targetId]
                ? targetId
                : Object.keys(oldOutput).find((k) => k === targetId || k.endsWith(`:${targetId}`));

            if (!targetKey) {
                throw new Error("未在当前工作流中找到目标节点");
            }

            const basePrefix = hasMetaConn ? "" : (baseDataWidget?.value || "");

            pendingTask = {
                targetKey,
                consumed: false,
                dispatched: false,
                patchInputs: (inputs) => ({
                    ...inputs,
                    base_data_json: `${basePrefix}#__SOULX_FORCE_UPDATE__:${requestId}`
                }),
                onSubmitted: (resJson) => {
                    if (resJson?.prompt_id) {
                        sentPromptId = String(resJson.prompt_id);
                    }
                    if (resJson?.node_errors && Object.keys(resJson.node_errors).length > 0) {
                        console.error("[SoulX-Singer Editor] 节点校验错误:", resJson.node_errors);
                        onFinish(true, true);
                    }
                },
                onError: (err) => {
                    console.error("[SoulX-Singer Editor] 请求执行失败:", err);
                    onFinish(true, true);
                },
            };
            getToolsTestPendingQueue().push(pendingTask);

            let queuedAccepted = false;
            const queueingListener = () => {
                queuedAccepted = true;
            };
            api?.addEventListener?.("promptQueueing", queueingListener, { once: true });
            let ok = false;
            try {
                ok = await app.queuePrompt(0, 1, { queueNodeIds: [targetKey] });
            } finally {
                api?.removeEventListener?.("promptQueueing", queueingListener);
            }

            if (!finished && pendingTask && !pendingTask.dispatched && !queuedAccepted && !ok) {
                throw new Error("排队请求被前端拦截或未入队");
            }
        } catch (e) {
            console.error("请求执行失败:", e);
            onFinish(true, true);
        }
    };

    // 数据载入成功的提示回调
    node.soulx_notify_load_success = (segCount) => {
        runFetchBtn.disabled = false;
        runFetchBtn.innerHTML = `<span>✅ 已更新 (${segCount}段)</span>`;
        runFetchBtn.style.background = "linear-gradient(135deg, #059669 0%, #047857 100%)";
        runFetchBtn.style.borderColor = "#34d399";

        setTimeout(() => {
            runFetchBtn.innerHTML = `<span>🔄 重新更新数据</span>`;
            runFetchBtn.style.background = "linear-gradient(135deg, #1d4ed8 0%, #3730a3 100%)";
            runFetchBtn.style.borderColor = "#60a5fa";
        }, 3000);
    };

    // 动态记忆上一次稳定的真实起始 Y 坐标（默认安全估值 170px）
    node._soulx_widget_top = 170;

    // 计算当前可用的真实像素高度：严格由节点的当前物理高度和面板实际起始 Y 驱动
    // 确保无论在任何节点尺寸下，面板底边都始终在节点底板内部保留 20px 的安全留白，绝不超出节点底板
    function getSafeWidgetHeight(yOffset) {
        const startY = (typeof yOffset === "number" && !isNaN(yOffset) && yOffset >= 80 && yOffset <= 350)
            ? yOffset
            : (node._soulx_widget_top || 170);
        const BOTTOM_MARGIN = 20;
        const currentH = (node && node.size && node.size[1]) ? node.size[1] : 660;
        return Math.max(220, Math.floor(currentH - startY - BOTTOM_MARGIN));
    }

    // 挂载到 ComfyUI Node Widget 并提供官方 getHeight / getMinHeight 根治尺寸测量
    const domWidget = node.addDOMWidget("soulx_lyric_grid", "SoulX_Grid", container, {
        getHeight() {
            return getSafeWidgetHeight();
        },
        getMinHeight() {
            return 220;
        },
        getValue() {
            return baseDataWidget ? baseDataWidget.value : "";
        },
        setValue(v) {
            if (v && typeof v === "string" && v.startsWith("[")) {
                try {
                    const parsed = JSON.parse(v);
                    node.soulx_load_metadata(parsed);
                } catch (e) { }
            }
        }
    });

    // 提供 DOMWidget 基准尺寸，返回固定基准防止 node.computeSize 递归自增震荡
    domWidget.computeSize = function (width) {
        return [width || 840, 450];
    };

    // 立即执行一次初值锁定，从 DOM 装载的第一瞬间起杜绝尺寸闪烁
    const initHeight = getSafeWidgetHeight();
    container.style.setProperty("height", initHeight + "px", "important");
    container.style.setProperty("max-height", initHeight + "px", "important");
    container.style.setProperty("min-height", "220px", "important");

    // 挂钩 draw 方法：在原生 draw 执行前预先锁定高度，并将精确高度同步传递给原生引擎，原生执行后坚决锁定
    const origDraw = domWidget.draw;
    domWidget.draw = function (ctx, node, widget_width, y, widget_height) {
        // 捕获 LiteGraph 传递的当前 widget 实际起始 Y 坐标
        if (typeof y === "number" && !isNaN(y) && y >= 80 && y <= 350) {
            node._soulx_widget_top = y;
        }
        const safeTop = node._soulx_widget_top || (y >= 80 ? y : 170);
        const availableHeight = getSafeWidgetHeight(safeTop);

        if (origDraw) {
            // 将真实的起始 y 坐标与计算出的可用高度传递给原生 draw 进行精准布局
            origDraw.call(this, ctx, node, widget_width, safeTop, availableHeight);
        }
        // 🚀 核心性能优化：仅当计算出的可用高度真切改变时才设置 DOM style，避免 60fps 强制同步重排
        if (node._soulx_applied_h !== availableHeight) {
            node._soulx_applied_h = availableHeight;
            container.style.setProperty("height", availableHeight + "px", "important");
            container.style.setProperty("max-height", availableHeight + "px", "important");
        }
    };

    // 监听节点被选中事件：在用户点击节点选中的第 0 毫秒立即重申锁死状态
    chainCallback(node, "onSelected", function () {
        const availableHeight = getSafeWidgetHeight();
        if (node._soulx_applied_h !== availableHeight) {
            node._soulx_applied_h = availableHeight;
            container.style.setProperty("height", availableHeight + "px", "important");
            container.style.setProperty("max-height", availableHeight + "px", "important");
        }
    });

    // 监听节点拖动缩放：将高度缩放完全转移给 UI 面板（瞬时极速跟随，拖动中不重建内部 DOM）
    chainCallback(node, "onResize", function (size) {
        if (size[0] < 840) size[0] = 840;
        if (size[1] < 660) size[1] = 660;

        const availableHeight = getSafeWidgetHeight();
        if (node._soulx_applied_h !== availableHeight) {
            node._soulx_applied_h = availableHeight;
            container.style.setProperty("height", availableHeight + "px", "important");
            container.style.setProperty("max-height", availableHeight + "px", "important");
        }
    });

    chainCallback(node, "onRemoved", function () {
        if (node._soulx_resize_timer) {
            clearTimeout(node._soulx_resize_timer);
            node._soulx_resize_timer = null;
        }
        if (node._soulx_resize_observer) {
            node._soulx_resize_observer.disconnect();
            node._soulx_resize_observer = null;
        }
    });

    // ---------------- 核心逻辑函数 ----------------

    // 1. 同步修改到 ComfyUI 内部 Widget (序列化保存到 workflow)
    function syncToNodeWidget() {
        const fullMetadata = [];
        for (let sIdx = 0; sIdx < node.soulx_segments.length; sIdx++) {
            const seg = Object.assign({}, node.soulx_segments[sIdx]);
            delete seg.raw_text_tokens;
            delete seg.raw_phoneme_tokens;
            delete seg.raw_duration_tokens;
            delete seg.raw_pitch_tokens;

            const textTokens = [...node.soulx_segments[sIdx].raw_text_tokens];
            const phonemeTokens = [...node.soulx_segments[sIdx].raw_phoneme_tokens];

            for (let tIdx = 0; tIdx < textTokens.length; tIdx++) {
                const key = `${sIdx}_${tIdx}`;
                if (node.soulx_modified_cells.has(key)) {
                    const mod = node.soulx_modified_cells.get(key);
                    textTokens[tIdx] = mod.text;
                    phonemeTokens[tIdx] = mod.phoneme;
                }
            }

            seg.text = textTokens.join(" ");
            seg.phoneme = phonemeTokens.join(" ");
            if (node.soulx_modified_f0 && node.soulx_modified_f0.has(sIdx)) {
                const modF0 = node.soulx_modified_f0.get(sIdx);
                seg.f0 = modF0.map(v => Number(v.toFixed(1))).join(" ");
            }
            fullMetadata.push(seg);
        }

        const jsonStr = fullMetadata.length > 0 ? JSON.stringify(fullMetadata, null, 2) : "";
        if (baseDataWidget) {
            node._is_syncing = true;
            baseDataWidget.value = jsonStr;
            if (baseDataWidget.inputEl) {
                baseDataWidget.inputEl.value = jsonStr;
            }
            node._is_syncing = false;
        }

        node.graph?.setDirtyCanvas(true, true);
    }

    // 2. 渲染当前段落的字格与发音格
    function renderGrid() {
        if (node._soulx_adv_cleanup) {
            node._soulx_adv_cleanup();
            node._soulx_adv_cleanup = null;
        }
        if (playerControls) {
            playerControls.style.display = (node.soulx_mode === "advanced") ? "flex" : "none";
        }
        node._soulx_last_rendered_h = gridContainer.clientHeight;
        gridContainer.innerHTML = "";
        if (!node.soulx_segments || node.soulx_segments.length === 0) {
            gridContainer.innerHTML = `<div style="color:#64748b; font-size:12px; padding:20px; width:100%; text-align:center;">暂无元数据，请将 SoulX-Singer 识别结果连接至本节点输入插槽。</div>`;
            return;
        }

        if (node.soulx_mode === "advanced") {
            const segIdx = node.soulx_current_seg_idx;
            const segment = node.soulx_segments[segIdx];
            if (!segment) {
                gridContainer.innerHTML = `<div style="color:#64748b; font-size:12px; padding:20px; width:100%; text-align:center;">分段数据异常。</div>`;
                return;
            }

            const midiToHz = (midi) => {
                if (midi === 0) return 0;
                return 440 * Math.pow(2, (midi - 69) / 12);
            };

            const hzToMidiInfo = (hz) => {
                if (!hz || hz <= 0) return { midi: 0, noteName: "-", cents: "+0c" };
                const exactMidi = 69 + 12 * Math.log2(hz / 440);
                const roundMidi = Math.round(exactMidi);
                const cents = Math.round((exactMidi - roundMidi) * 100);
                const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
                const name = names[((roundMidi % 12) + 12) % 12] + (Math.floor(roundMidi / 12) - 1);
                const centsStr = cents >= 0 ? `+${cents}c` : `${cents}c`;
                return { midi: roundMidi, noteName: name, cents: centsStr };
            };

            const textTokens = segment.raw_text_tokens || (segment.text || "").split(" ");
            const phonemeTokens = segment.raw_phoneme_tokens || (segment.phoneme || "").split(" ");
            const durationTokens = (segment.raw_duration_tokens || (segment.duration || "").split(" ")).map(Number);
            const pitchTokens = (segment.raw_pitch_tokens || (segment.note_pitch || "").split(" ")).map(Number);

            if (!node.soulx_modified_f0) {
                node.soulx_modified_f0 = new Map();
            }

            let f0Tokens = [];
            if (node.soulx_modified_f0.has(segIdx)) {
                f0Tokens = node.soulx_modified_f0.get(segIdx);
            } else if (segment.f0) {
                f0Tokens = (typeof segment.f0 === 'string') ? segment.f0.trim().split(" ").map(Number) : segment.f0;
            }

            const totalDuration = durationTokens.reduce((a, b) => a + b, 0);
            const pixelsPerSecond = node.soulx_zoom_pps || 200;
            const width = Math.max(120, Math.round(totalDuration * pixelsPerSecond));

            // 🎯 核心物理尺寸约束：
            // 底层文本发音栏拥有严格固定的 60px 绝对物理高度，绝对不受任何垂直拉伸影响！
            // 顶边即为纵坐标 0 基线横轴，剩余的所有垂直空间赋给上层音轨！
            const FOOTER_HEIGHT = 60;
            const realClientH = gridContainer.clientHeight;
            const containerPixelH = realClientH > 80 ? realClientH : Math.max(200, (node.size && node.size[1] ? (node.size[1] - (node._soulx_widget_top || 170) - 20) : 450) - 145);
            // 音轨实际物理像素高度：减去外层边框留白与固定 60px 发音栏
            const trackHeight = Math.max(80, (containerPixelH - 6) - FOOTER_HEIGHT);

            // 纵坐标 0 (发音基线) 的绝对物理位置：绝对锁死在最底部文本发音区域的顶边！
            // 在 SVG 坐标系中，发音栏顶边即为 trackHeight - 1
            const BASELINE_Y = trackHeight - 1;
            const TOP_MARGIN = 14;
            const usableH = Math.max(40, BASELINE_Y - TOP_MARGIN);

            if (f0Tokens.length === 0) {
                for (let i = 0; i < durationTokens.length; i++) {
                    const dur = durationTokens[i];
                    const pitch = pitchTokens[i];
                    const baseHz = midiToHz(pitch);
                    const numFrames = Math.round(dur * 100);
                    for (let j = 0; j < numFrames; j++) {
                        if (baseHz > 0) {
                            f0Tokens.push(baseHz + Math.sin(j * 0.3) * 3);
                        } else {
                            f0Tokens.push(0);
                        }
                    }
                }
            }

            const validMidis = pitchTokens.filter(p => p > 0);
            const validF0s = f0Tokens.filter(f => f > 0);

            // 严禁非零 minHz 吞噬原点刻度！
            // 纵坐标基线明确为 0Hz，从 0Hz 到 maxHz 为严格均分的 100% 均匀绝对线性坐标系
            let maxHz = 500;
            if (validF0s.length > 0 || validMidis.length > 0) {
                const allHz = [
                    ...validF0s,
                    ...validMidis.map(midiToHz)
                ];
                const dataMax = Math.max(...allHz);
                maxHz = Math.max(250, Math.ceil(dataMax * 1.15));
            }

            const minHz = 0;
            const hzRange = maxHz;
            const getY = (hz) => {
                if (hz <= 0) return BASELINE_Y;
                const clamped = Math.min(maxHz, hz);
                return BASELINE_Y - (clamped / maxHz) * usableH;
            };
            const getX = (t) => (t / totalDuration) * width;

            // 🌟 纵轴动态细化刻度系统：
            // 根据当前音轨实际的像素高度 trackHeight，智能计算最舒适的刻度密度（每格维持在 35px ~ 60px）
            const idealSteps = Math.max(2, Math.floor(trackHeight / 42));
            const rawStep = hzRange / idealSteps;
            const candidateSteps = [200, 100, 50, 25, 20, 10, 5];
            let stepHz = 50;
            let minDiff = Infinity;
            for (let c of candidateSteps) {
                const diff = Math.abs(c - rawStep);
                if (diff < minDiff) {
                    minDiff = diff;
                    stepHz = c;
                }
            }

            // 绘制动态刻度网格线与两侧独立纵轴刻度 (左侧 F0 绿色，右侧音高蓝色)
            let gridLinesSvg = "";
            let leftAxisSvg = "";
            let rightAxisSvg = "";
            const noteNames = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
            const firstHz = stepHz;

            for (let hz = firstHz; hz < maxHz; hz += stepHz) {
                const y = Math.round(getY(hz));
                if (y < TOP_MARGIN || y > BASELINE_Y - 10) continue;
                const midi = Math.round(69 + 12 * Math.log2(hz / 440));
                const octave = Math.floor(midi / 12) - 1;
                const noteName = noteNames[((midi % 12) + 12) % 12] + octave;
                const isMajor = noteName.startsWith("C") || noteName.startsWith("A4");
                const strokeColor = isMajor ? "rgba(96, 165, 250, 0.35)" : "#1e293b";
                const strokeDash = isMajor ? "none" : "3 3";

                // 🎯 内框：仅绘制横向参考虚线，文字标签已移至内框两侧外部
                gridLinesSvg += `<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="${strokeColor}" stroke-width="1" stroke-dasharray="${strokeDash}" />`;

                // 🟢 左侧：F0 频率刻度 (绿色)
                leftAxisSvg += `
                    <line x1="36" y1="${y}" x2="44" y2="${y}" stroke="rgba(16, 185, 129, 0.7)" stroke-width="1" />
                    <text x="33" y="${y + 3}" fill="#34d399" font-size="8.5" font-family="monospace" text-anchor="end">${hz}</text>
                `;

                // 🔵 右侧：音高标记 (蓝色)
                rightAxisSvg += `
                    <line x1="0" y1="${y}" x2="8" y2="${y}" stroke="rgba(59, 130, 246, 0.7)" stroke-width="1" />
                    <text x="11" y="${y + 3}" fill="${isMajor ? '#93c5fd' : '#60a5fa'}" font-size="8.5" font-family="monospace" font-weight="${isMajor ? 'bold' : 'normal'}" text-anchor="start">${noteName}</text>
                `;
            }

            // 0Hz 基线在两侧对应的刻度标注
            leftAxisSvg += `
                <line x1="26" y1="${BASELINE_Y}" x2="44" y2="${BASELINE_Y}" stroke="#10b981" stroke-width="2" />
                <text x="23" y="${BASELINE_Y + 3}" fill="#10b981" font-size="9" font-family="monospace" font-weight="bold" text-anchor="end">0</text>
            `;
            rightAxisSvg += `
                <line x1="0" y1="${BASELINE_Y}" x2="12" y2="${BASELINE_Y}" stroke="#3b82f6" stroke-width="2" />
                <text x="14" y="${BASELINE_Y + 3}" fill="#60a5fa" font-size="8.5" font-family="monospace" font-weight="bold" text-anchor="start">基线</text>
            `;

            // 🌟 横轴动态精细化时间刻度 & 逐帧 F0 纵线刻度体系：
            const f0Count = f0Tokens.length;
            const timeStep = f0Count > 1 ? totalDuration / (f0Count - 1) : totalDuration;
            const pxPerF0 = timeStep * pixelsPerSecond;

            // 当缩放接近最大，或者相邻 F0 点间隔 >= 5px 时，开启逐帧 F0 专属纵线刻度！
            const isMicroF0Zoom = pxPerF0 >= 5 || pixelsPerSecond >= 450;

            let timeRulerSvg = "";
            let timeGridLinesSvg = "";

            if (isMicroF0Zoom) {
                // 🔍 超精细模式：为每一个 F0 参数绘制专属纵线刻度与顶部标尺
                for (let i = 0; i < f0Count; i++) {
                    const t = i * timeStep;
                    const x = Math.round(getX(t));
                    const isMajorFrame = (i % 10 === 0);
                    const isMidFrame = (i % 5 === 0);

                    // 贯穿音轨全高度的专属纵线刻度
                    const strokeColor = isMajorFrame ? "rgba(16, 185, 129, 0.32)" : (isMidFrame ? "rgba(16, 185, 129, 0.18)" : "rgba(16, 185, 129, 0.08)");
                    const strokeDash = isMajorFrame ? "none" : "2 3";
                    const strokeW = isMajorFrame ? "1.5" : "1";

                    timeGridLinesSvg += `<line x1="${x}" y1="14" x2="${x}" y2="${BASELINE_Y}" stroke="${strokeColor}" stroke-width="${strokeW}" stroke-dasharray="${strokeDash}" />`;

                    // 顶部时间标尺小刻度
                    const tickH = isMajorFrame ? 8 : (isMidFrame ? 5 : 3);
                    const tickColor = isMajorFrame ? "#34d399" : (isMidFrame ? "#10b981" : "#059669");
                    timeRulerSvg += `<line x1="${x}" y1="0" x2="${x}" y2="${tickH}" stroke="${tickColor}" stroke-width="1" />`;

                    // 帧序号标注 (随像素密度自适应显示)
                    if (pxPerF0 >= 16) {
                        timeRulerSvg += `<text x="${x}" y="11" fill="#34d399" font-size="8" font-family="monospace" text-anchor="middle">#${i}</text>`;
                    } else if (pxPerF0 >= 8 && isMidFrame) {
                        timeRulerSvg += `<text x="${x}" y="11" fill="#34d399" font-size="8" font-family="monospace" text-anchor="middle">#${i}</text>`;
                    } else if (isMajorFrame) {
                        timeRulerSvg += `<text x="${x}" y="11" fill="#34d399" font-size="8" font-family="monospace" text-anchor="middle">#${i}</text>`;
                    }
                }
            } else {
                // 🌐 常规时间刻度模式 (根据当前缩放自适应分度: 1.0s, 0.5s, 0.2s, 0.1s, 0.05s...)
                const candidateTimeSteps = [5.0, 2.0, 1.0, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01];
                let timeTickStep = 0.5;
                for (let s of candidateTimeSteps) {
                    if (s * pixelsPerSecond >= 50) {
                        timeTickStep = s;
                    }
                }
                const dec = timeTickStep < 0.1 ? 2 : (timeTickStep < 1 ? 1 : 0);

                for (let t = 0; t <= totalDuration + 0.0001; t += timeTickStep) {
                    const x = Math.round(getX(t));
                    if (x > width) break;
                    timeGridLinesSvg += `<line x1="${x}" y1="14" x2="${x}" y2="${BASELINE_Y}" stroke="rgba(148, 163, 184, 0.12)" stroke-width="1" stroke-dasharray="2 3" />`;
                    timeRulerSvg += `
                        <line x1="${x}" y1="0" x2="${x}" y2="6" stroke="#475569" stroke-width="1" />
                        <text x="${x + 2}" y="11" fill="#64748b" font-size="8" font-family="monospace">${t.toFixed(dec)}s</text>
                    `;
                }
            }

            // 绘制音节垂直边界线、音符方块 (零形变矢量) 以及底部固定发音栏
            let notesSvg = "";
            let separatorsSvg = "";
            let footerHtml = "";

            let currentX = 0;
            for (let i = 0; i < durationTokens.length; i++) {
                const dur = durationTokens[i];
                const pitch = pitchTokens[i];

                // 🎯 核心解决对齐偏差：
                // 1. 严禁使用 Math.round(getX(dur)) 独立累加！浮点四舍五入累加必然导致几十像素的累积漂移！
                // 2. 必须以绝对全局时间轴作为锚点：startX = round(getX(t)), nextX = round(getX(t + dur))
                // 3. cellWidth 严格等于 nextX - startX，全段所有单元格宽度之和必定 100% 精确恒等于总宽 width！
                const startX = Math.round(getX(currentX));
                const nextX = (i === durationTokens.length - 1) ? width : Math.round(getX(currentX + dur));
                const cellWidth = Math.max(1, nextX - startX);

                // 🔑 核心支持：读取已纠错数据（AI JSON 补丁或此前的手动修改）
                const cellKey = `${segIdx}_${i}`;
                const isMod = node.soulx_modified_cells.has(cellKey);
                const modData = isMod ? node.soulx_modified_cells.get(cellKey) : null;
                const text = isMod ? modData.text : (textTokens[i] || "");
                const ph = isMod ? modData.phoneme : (phonemeTokens[i] || "");
                const isSp = text === "<SP>";

                currentX += dur;

                // 🎯 垂直时间分割线：
                // 上方坐标区与下方发音区必须在同一个像素坐标对齐！
                // 下方发音单元格宽度为 [startX, nextX)，其 border-right 落在像素 nextX - 1 上；
                // 上方 SVG 垂直虚线以 x1 = nextX - 0.5 绘制，中心落在同一物理像素列，上下完全贯通对齐！
                separatorsSvg += `<line x1="${nextX - 0.5}" y1="0" x2="${nextX - 0.5}" y2="${BASELINE_Y}" stroke="#334155" stroke-width="1" stroke-dasharray="2 3" />`;

                // 音符条：固定物理高度 14px，圆角 3px，水平宽度严丝合缝对齐 cellWidth
                if (!isSp && pitch > 0) {
                    const hz = midiToHz(pitch);
                    const py = Math.round(getY(hz) - 7);
                    const midi = pitch;
                    const noteName = noteNames[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
                    const noteFill = isMod ? "rgba(16, 185, 129, 0.5)" : "rgba(59, 130, 246, 0.45)";
                    const noteStroke = isMod ? "#34d399" : "#60a5fa";
                    notesSvg += `
                        <g>
                            <rect x="${startX}" y="${py}" width="${cellWidth}" height="14" fill="${noteFill}" stroke="${noteStroke}" stroke-width="1" rx="3" />
                            ${cellWidth > 26 ? `<text x="${startX + 4}" y="${py + 10}" fill="#e0f2fe" font-size="9" font-family="monospace" font-weight="bold">${noteName}</text>` : ""}
                        </g>
                    `;
                }

                // 底部发音栏项目（宽度绝对死锁为 cellWidth，与上方音符与分割线 0 误差对齐）
                const cellBg = isSp ? '#0d1322' : (isMod ? '#0f291e' : 'transparent');
                const cellBorder = isMod ? '1px solid #10b981' : '1px dashed #334155';
                const textColor = isSp ? "#a78bfa" : (isMod ? "#a7f3d0" : "#f1f5f9");
                const phColor = isSp ? "#c4b5fd" : (isMod ? "#6ee7b7" : "#94a3b8");
                const tooltip = `序号: #${i} | 时长: ${Number(dur).toFixed(2)}s` +
                    (isMod ? `\n[已纠错] 原值: ${textTokens[i] || ''} [${phonemeTokens[i] || ''}] -> 现值: ${text} [${ph}]` : '');

                footerHtml += `
                    <div class="soulx-adv-cell" data-sidx="${segIdx}" data-tidx="${i}" title="${tooltip}"
                         style="flex:0 0 ${cellWidth}px; width:${cellWidth}px; min-width:${cellWidth}px; max-width:${cellWidth}px; height:60px; box-sizing:border-box; display:flex; flex-direction:column; justify-content:space-between; align-items:center; border-right:${cellBorder}; padding:2px 1px; background:${cellBg}; position:relative; ${isMod ? 'box-shadow:inset 0 0 6px rgba(16,185,129,0.3);' : ''}">
                        
                        <!-- 顶部角标：索引序号与纠错小标 -->
                        <div style="width:100%; display:flex; justify-content:space-between; align-items:center; padding:0 2px; line-height:10px; pointer-events:none;">
                            <span class="soulx-adv-badge" style="font-size:8px; color:${isMod ? '#34d399' : '#475569'}; font-family:monospace; font-weight:${isMod ? 'bold' : 'normal'};">#${i}</span>
                            <span class="soulx-adv-check" style="font-size:8px; color:#34d399; font-weight:bold; display:${isMod ? 'inline' : 'none'};">✓</span>
                        </div>

                        <!-- 汉字文本 (直接支持双向编辑纠错与AI补丁更新) -->
                        <input type="text" class="soulx-adv-text" data-sidx="${segIdx}" data-tidx="${i}" value="${text}"
                               title="点击修改字词 (支持自动同步发音)"
                               style="width:100%; height:20px; text-align:center; font-size:${isSp ? '10px' : '13px'}; font-weight:bold; color:${textColor}; background:${isSp ? '#2e1065' : (isMod ? '#064e3b' : 'transparent')}; border:${isMod ? '1px solid #059669' : '1px solid transparent'}; border-radius:3px; outline:none; box-sizing:border-box; padding:0; cursor:text;" />

                        <!-- 拼音/发音 (直接支持双向编辑纠错与AI补丁更新) -->
                        <input type="text" class="soulx-adv-phoneme" data-sidx="${segIdx}" data-tidx="${i}" value="${isSp ? '' : ph}" placeholder="${isSp ? '-' : ''}"
                               title="点击修改发音/拼音"
                               style="width:100%; height:16px; text-align:center; font-size:9px; font-family:monospace; color:${phColor}; background:transparent; border:${isMod ? '1px solid #047857' : '1px solid transparent'}; border-radius:2px; outline:none; box-sizing:border-box; padding:0; cursor:text;" />

                        <!-- 底部时间标注 -->
                        <div style="font-size:8px; color:#64748b; line-height:10px; text-align:center; white-space:nowrap; pointer-events:none;">${Number(dur).toFixed(2)}s</div>
                    </div>
                `;
            }

            // 🎯 F0 连续频率折线与每一个准确的 F0 参数点绘制：
            let f0Svg = "";
            if (f0Tokens.length > 0) {
                let f0Path = "";
                let f0PointsSvg = "";

                // 🎯 实心圆半径设置：改小且使用实心圆填充，彻底杜绝空心大圆堆叠遮挡
                let dotRadius = 1.2;
                if (pxPerF0 >= 14) {
                    dotRadius = 2.2;
                } else if (pxPerF0 >= 8) {
                    dotRadius = 1.8;
                } else if (pxPerF0 >= 5) {
                    dotRadius = 1.5;
                } else {
                    dotRadius = 1.2;
                }

                for (let i = 0; i < f0Tokens.length; i++) {
                    const f0 = f0Tokens[i];
                    const t = i * timeStep;
                    const x = Math.round(getX(t));

                    // 🎯 忠实反映 F0 真实采样曲线：遇到 0 时直接连接到 0 点 (BASELINE_Y)，绝不跨过 0
                    const isZero = (f0 <= 0);
                    const y = isZero ? BASELINE_Y : Math.round(getY(f0));
                    f0Path += (f0Path === "" ? `M ${x} ${y} ` : `L ${x} ${y} `);

                    const midiInfo = isZero ? null : hzToMidiInfo(f0);
                    const tooltip = isZero
                        ? `[F0 帧 #${i}]\n时间: ${t.toFixed(3)}s\n频率: 0.0 Hz (基线)`
                        : `[F0 帧 #${i}]\n时间: ${t.toFixed(3)}s\n频率: ${f0.toFixed(1)} Hz\n音高: ${midiInfo.noteName} (${midiInfo.cents})`;

                    // 只有点距 >= 2.5px 或微观放大时显示实心圆点，避免极小缩放下视觉杂乱
                    if (isMicroF0Zoom || pxPerF0 >= 2.5) {
                        const dotFill = isZero ? "#475569" : "#34d399";
                        f0PointsSvg += `
                            <circle cx="${x}" cy="${y}" r="${dotRadius}" fill="${dotFill}"
                                    class="soulx-f0-dot" data-f0-idx="${i}" data-f0="${f0.toFixed(1)}" data-t="${t.toFixed(3)}" data-note="${midiInfo ? midiInfo.noteName : '-'}">
                                <title>${tooltip}</title>
                            </circle>
                        `;

                        // 极大幅度放大时（点距 >= 22px），直接在参数点上方标注精确数值
                        if (pxPerF0 >= 22) {
                            f0PointsSvg += `<text x="${x}" y="${Math.max(22, y - 5)}" fill="${isZero ? '#94a3b8' : '#6ee7b7'}" font-size="8" font-family="monospace" text-anchor="middle" font-weight="bold" pointer-events="none">${f0.toFixed(1)}</text>`;
                        }
                    }
                }

                if (f0Path !== "") {
                    f0Svg = `
                        <g class="soulx-f0-group">
                            <path class="soulx-f0-path" d="${f0Path}" fill="none" stroke="#10b981" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                            ${f0PointsSvg}
                        </g>
                    `;
                }
            }

            // 纵坐标 0 基线横轴：绝对锁死在最底部文本发音区域的顶边
            const baselineSvg = `
                <g class="soulx-baseline-axis">
                    <line x1="0" y1="${BASELINE_Y}" x2="${width}" y2="${BASELINE_Y}" stroke="#3b82f6" stroke-width="1.5" />
                </g>
            `;

            // 切换为高级模式容器
            gridContainer.className = "soulx-advanced-container";
            gridContainer.style.overflow = "hidden";
            gridContainer.style.padding = "0";
            gridContainer.style.border = "none";
            gridContainer.style.background = "transparent";
            gridContainer.style.display = "flex";
            gridContainer.style.flexDirection = "column";
            gridContainer.style.flex = "1 1 0%";
            gridContainer.style.minHeight = "0";
            gridContainer.style.position = "relative";

            const zoomValRatio = ((node.soulx_zoom_pps || 200) / 200).toFixed(1);

            gridContainer.innerHTML = `
                <div style="width:100%; height:100%; flex:1 1 0%; min-height:0; background:#080c14; border:1px solid #1b2234; border-radius:8px; overflow:hidden; position:relative; display:flex; flex-direction:column; box-sizing:border-box; padding:2px;">
                    <!-- 主工作区：两侧独立纵坐标轴 + 中间精简内框 -->
                    <div style="width:100%; height:100%; flex:1 1 0%; min-height:0; display:flex; flex-direction:row; align-items:stretch; box-sizing:border-box; overflow:hidden;">
                        <!-- 🟢 左侧纵轴：F0 频率刻度 (独立于横向滚动，绿色高对比度) -->
                        <div class="soulx-left-axis" style="width:44px; min-width:44px; max-width:44px; flex-shrink:0; height:100%; display:flex; flex-direction:column; background:#090d16; border-right:1px solid #1e293b; box-sizing:border-box; overflow:hidden;">
                            <svg width="44" height="${trackHeight}" style="display:block; width:44px; height:${trackHeight}px; flex-shrink:0;">
                                <rect x="0" y="0" width="44" height="14" fill="#090d16" />
                                <line x1="0" y1="14" x2="44" y2="14" stroke="#1e293b" stroke-width="1" />
                                <text x="22" y="10" fill="#34d399" font-size="8" font-family="monospace" font-weight="bold" text-anchor="middle">F0(Hz)</text>
                                ${leftAxisSvg}
                            </svg>
                            <div style="width:44px; height:60px; min-height:60px; max-height:60px; flex-shrink:0; background:#0d1322; border-top:1px solid #1e293b; display:flex; align-items:center; justify-content:center; box-sizing:border-box;">
                                <span style="font-size:9px; color:#475569; font-family:monospace; font-weight:bold;">歌词</span>
                            </div>
                        </div>

                        <!-- 🔲 中间内框：音轨绘制与发音栏滚动区域 -->
                        <div class="soulx-inner-frame" style="flex:1 1 0%; min-width:0; height:100%; display:flex; flex-direction:column; background:#070a12; overflow:hidden; position:relative; box-sizing:border-box;">
                            <!-- 🎛️ 顶部 F0 交互塑形控制栏：选中 F0 点时自动滑入浮现 -->
                            <div class="soulx-f0-edit-bar" style="display:none; position:absolute; top:4px; left:6px; z-index:35; align-items:center; gap:6px; background:rgba(15,23,42,0.96); border:1px solid #3b82f6; padding:2px 8px; border-radius:5px; box-shadow:0 3px 12px rgba(0,0,0,0.65); backdrop-filter:blur(6px);">
                                <span class="soulx-sel-info" style="font-size:10px; font-weight:bold; color:#60a5fa; background:#1e293b; padding:1px 5px; border-radius:3px; font-family:monospace; white-space:nowrap;">已选 0 帧</span>
                                <div style="width:1px; height:14px; background:#334155;"></div>
                                <!-- 控制项 1：加减 (Offset 数值框滑块，左减右加，无上下限制) -->
                                <div style="display:flex; align-items:center; gap:2px;" title="加减频率：按住数值框左右拖动调节(左减右加)，双击直接输入数值，无上下限制">
                                    <span style="font-size:10px; color:#cbd5e1; font-weight:bold; white-space:nowrap;">加减:</span>
                                    <button class="soulx-offset-dec" title="减小 1 Hz" style="border:none; background:#1e293b; color:#cbd5e1; border-radius:3px; padding:0 5px; font-size:11px; cursor:pointer; font-weight:bold; line-height:16px;">-</button>
                                    <input type="text" class="soulx-offset-val" value="+0.0" style="width:52px; background:#1e293b; border:1px solid #475569; color:#34d399; font-size:11px; font-family:monospace; font-weight:bold; text-align:center; border-radius:3px; padding:1px 0; cursor:ew-resize; user-select:none;" title="按住左右拖动调节(左减右加)，双击直接输入数值，无上下限制">
                                    <button class="soulx-offset-inc" title="增加 1 Hz" style="border:none; background:#1e293b; color:#cbd5e1; border-radius:3px; padding:0 5px; font-size:11px; cursor:pointer; font-weight:bold; line-height:16px;">+</button>
                                </div>
                                <div style="width:1px; height:14px; background:#334155;"></div>
                                <!-- 控制项 2：左端/右端倾斜微调 (Left / Right 端点数值框滑块，左减右加，无上下限制) -->
                                <div style="display:flex; align-items:center; gap:2px;" title="调节选区左端高度：右端完全不动，从左到右线性衰减。按住左右拖动(左减右加)，双击直接输入">
                                    <span style="font-size:10px; color:#f59e0b; font-weight:bold; white-space:nowrap;">左端:</span>
                                    <button class="soulx-left-dec" title="左端减小 1 Hz" style="border:none; background:#1e293b; color:#cbd5e1; border-radius:3px; padding:0 4px; font-size:11px; cursor:pointer; font-weight:bold; line-height:16px;">-</button>
                                    <input type="text" class="soulx-left-val" value="+0.0" style="width:48px; background:#1e293b; border:1px solid #475569; color:#fbbf24; font-size:11px; font-family:monospace; font-weight:bold; text-align:center; border-radius:3px; padding:1px 0; cursor:ew-resize; user-select:none;" title="按住左右拖动调节(左减右加)，双击直接输入数值，无上下限制">
                                    <button class="soulx-left-inc" title="左端增加 1 Hz" style="border:none; background:#1e293b; color:#cbd5e1; border-radius:3px; padding:0 4px; font-size:11px; cursor:pointer; font-weight:bold; line-height:16px;">+</button>
                                </div>
                                <div style="width:1px; height:14px; background:#334155;"></div>
                                <div style="display:flex; align-items:center; gap:2px;" title="调节选区右端高度：左端完全不动，从右到左线性衰减。按住左右拖动(左减右加)，双击直接输入">
                                    <span style="font-size:10px; color:#f59e0b; font-weight:bold; white-space:nowrap;">右端:</span>
                                    <button class="soulx-right-dec" title="右端减小 1 Hz" style="border:none; background:#1e293b; color:#cbd5e1; border-radius:3px; padding:0 4px; font-size:11px; cursor:pointer; font-weight:bold; line-height:16px;">-</button>
                                    <input type="text" class="soulx-right-val" value="+0.0" style="width:48px; background:#1e293b; border:1px solid #475569; color:#fbbf24; font-size:11px; font-family:monospace; font-weight:bold; text-align:center; border-radius:3px; padding:1px 0; cursor:ew-resize; user-select:none;" title="按住左右拖动调节(左减右加)，双击直接输入数值，无上下限制">
                                    <button class="soulx-right-inc" title="右端增加 1 Hz" style="border:none; background:#1e293b; color:#cbd5e1; border-radius:3px; padding:0 4px; font-size:11px; cursor:pointer; font-weight:bold; line-height:16px;">+</button>
                                </div>
                                <div style="width:1px; height:14px; background:#334155;"></div>
                                <!-- 控制项 3：缩放 (Scale 数值框滑块，左减右加，无上下限制) -->
                                <div style="display:flex; align-items:center; gap:2px;" title="以两端为基准等比例缩放：按住数值框左右拖动调节(左减右加)，双击直接输入数值，无上下限制">
                                    <span style="font-size:10px; color:#cbd5e1; font-weight:bold; white-space:nowrap;">缩放:</span>
                                    <button class="soulx-scale-dec" title="缩小 0.05x" style="border:none; background:#1e293b; color:#cbd5e1; border-radius:3px; padding:0 4px; font-size:11px; cursor:pointer; font-weight:bold; line-height:16px;">-</button>
                                    <input type="text" class="soulx-scale-val" value="1.00x" style="width:46px; background:#1e293b; border:1px solid #475569; color:#60a5fa; font-size:11px; font-family:monospace; font-weight:bold; text-align:center; border-radius:3px; padding:1px 0; cursor:ew-resize; user-select:none;" title="按住左右拖动调节(左减右加)，双击直接输入数值，无上下限制">
                                    <button class="soulx-scale-inc" title="放大 0.05x" style="border:none; background:#1e293b; color:#cbd5e1; border-radius:3px; padding:0 4px; font-size:11px; cursor:pointer; font-weight:bold; line-height:16px;">+</button>
                                </div>
                                <div style="width:1px; height:14px; background:#334155;"></div>
                                <!-- 重置与清除 -->
                                <button class="soulx-reset-btn" title="恢复选中时的原始值" style="border:none; background:#1e293b; color:#94a3b8; border-radius:3px; padding:1px 5px; font-size:10px; cursor:pointer; font-weight:bold; line-height:15px;">↺</button>
                                <button class="soulx-clear-sel-btn" title="取消选区 (Esc)" style="border:none; background:#334155; color:#f1f5f9; border-radius:3px; padding:1px 5px; font-size:10px; cursor:pointer; font-weight:bold; line-height:15px;">✕</button>
                            </div>

                            <!-- 🌟 右上角专属 HUD 悬浮时间轴缩放条：轻量紧凑，随心缩放 -->
                            <div class="soulx-zoom-hud" style="position:absolute; top:4px; right:6px; z-index:30; display:flex; align-items:center; gap:4px; background:rgba(15,23,42,0.92); border:1px solid #334155; padding:2px 6px; border-radius:5px; box-shadow:0 2px 8px rgba(0,0,0,0.5); backdrop-filter:blur(4px);">
                                <span style="font-size:10px; color:#94a3b8; font-weight:bold; white-space:nowrap;">🔍:</span>
                                <button class="soulx-hud-zoom-out" title="缩小时间轴 (看全景)" style="border:none; background:#1e293b; color:#cbd5e1; border-radius:3px; padding:0 5px; font-size:11px; cursor:pointer; font-weight:bold; line-height:16px;">-</button>
                                <input type="range" class="soulx-hud-zoom-slider" min="40" max="1500" step="15" value="${node.soulx_zoom_pps || 200}" style="width:65px; height:4px; accent-color:#3b82f6; cursor:pointer;" title="时间轴缩放 (支持 Ctrl+滚轮)">
                                <button class="soulx-hud-zoom-in" title="放大时间轴 (看细节)" style="border:none; background:#1e293b; color:#cbd5e1; border-radius:3px; padding:0 5px; font-size:11px; cursor:pointer; font-weight:bold; line-height:16px;">+</button>
                                <span class="soulx-hud-zoom-badge" title="点击恢复 1.0x 默认缩放" style="font-size:10px; color:#60a5fa; font-family:monospace; font-weight:bold; background:#1e293b; padding:1px 4px; border-radius:3px; cursor:pointer; min-width:24px; text-align:center;">${zoomValRatio}x</span>
                            </div>

                            <!-- 核心滚动视口 -->
                            <div class="soulx-advanced-scroll" style="width:100%; height:100%; flex:1 1 0%; min-height:0; overflow-x:auto; overflow-y:hidden; box-sizing:border-box; position:relative;">
                                <div class="soulx-advanced-band" style="width:${width}px; min-width:100%; height:100%; display:flex; flex-direction:column; box-sizing:border-box;">
                                    <!-- 上部分：音轨绘制区 (物理高度绝对死锁) -->
                                    <div style="width:${width}px; height:${trackHeight}px; min-height:${trackHeight}px; max-height:${trackHeight}px; flex-shrink:0; position:relative; overflow:hidden;">
                                        <svg width="${width}" height="${trackHeight}" class="soulx-track-svg" style="display:block; width:${width}px; height:${trackHeight}px;">
                                            <rect width="100%" height="100%" fill="#070a12" />
                                            ${gridLinesSvg}
                                            ${timeGridLinesSvg}
                                            ${separatorsSvg}
                                            ${notesSvg}
                                            ${f0Svg}
                                            ${baselineSvg}
                                            <!-- 🎯 被选中的 F0 区段背景矩形高亮 -->
                                            <rect id="soulx-selection-bg-highlight" x="0" y="14" width="0" height="${BASELINE_Y - 14}" fill="rgba(56, 189, 248, 0.12)" stroke="rgba(56, 189, 248, 0.4)" stroke-width="1" stroke-dasharray="2 2" style="display:none; pointer-events:none;" />
                                            <!-- 🎯 横向拖选时间带指示矩形 (吸附 F0 点位，充满音轨全高) -->
                                            <rect id="soulx-select-marquee" x="0" y="14" width="0" height="${BASELINE_Y - 14}" fill="rgba(56, 189, 248, 0.18)" stroke="#38bdf8" stroke-width="1" stroke-dasharray="3 3" style="display:none; pointer-events:none;" />
                                            <!-- 顶部时间与逐帧 F0 标尺背景与刻度 -->
                                            <g class="soulx-time-ruler">
                                                <rect x="0" y="0" width="${width}" height="14" fill="rgba(7, 10, 18, 0.9)" />
                                                <line x1="0" y1="14" x2="${width}" y2="14" stroke="#1e293b" stroke-width="1" />
                                                ${timeRulerSvg}
                                            </g>
                                            <!-- 实时 F0 准星纵线 -->
                                            <line id="soulx-crosshair-line" x1="0" y1="14" x2="0" y2="${BASELINE_Y}" stroke="#60a5fa" stroke-width="1" stroke-dasharray="3 3" style="display:none; pointer-events:none;" />
                                            <!-- 🎯 从 F0 点向左延伸至内框左端点的水平辅助线 -->
                                            <line id="soulx-f0-hline" x1="0" y1="0" x2="0" y2="0" stroke="#10b981" stroke-width="1.2" stroke-dasharray="3 3" style="display:none; pointer-events:none;" />
                                            <!-- F0 参数点高亮圆点 -->
                                            <circle id="soulx-crosshair-point" cx="0" cy="0" r="3" fill="#34d399" stroke="#ffffff" stroke-width="1.5" style="display:none; pointer-events:none; filter:drop-shadow(0 0 3px rgba(52,211,153,0.9));" />
                                            <!-- 🎯 水平轴左侧端点悬浮显示实时 Hz 数 -->
                                            <g id="soulx-f0-hz-tag" style="display:none; pointer-events:none;">
                                                <rect id="soulx-f0-hz-rect" x="0" y="0" width="56" height="18" rx="3" fill="#064e3b" stroke="#34d399" stroke-width="1" filter="drop-shadow(0 2px 5px rgba(0,0,0,0.7))" />
                                                <text id="soulx-f0-hz-text" x="0" y="0" fill="#a7f3d0" font-size="9.5" font-family="monospace" font-weight="bold" text-anchor="middle">0.0 Hz</text>
                                            </g>
                                            <!-- 🎯 绝对对齐 F0 帧位置的音频同步播放头 -->
                                            <g id="soulx-audio-playhead" style="pointer-events:none;">
                                                <line id="soulx-playhead-line" x1="0" y1="0" x2="0" y2="${BASELINE_Y}" stroke="#f97316" stroke-width="2" style="filter:drop-shadow(0 0 4px rgba(249,115,22,0.9));" />
                                                <polygon id="soulx-playhead-cap" points="-5,0 5,0 0,9" fill="#f97316" style="filter:drop-shadow(0 0 3px rgba(249,115,22,1));" />
                                                <circle id="soulx-playhead-dot" cx="0" cy="${BASELINE_Y}" r="3.5" fill="#f97316" />
                                            </g>
                                        </svg>
                                    </div>
                                    <!-- 下部分：发音与时间栏 -->
                                    <div class="soulx-advanced-footer" style="width:${width}px; height:60px; min-height:60px; max-height:60px; flex-shrink:0; background:#0d1322; border-top:1px solid #1d4ed8; display:flex; flex-direction:row; box-sizing:border-box; overflow:hidden;">
                                        ${footerHtml}
                                    </div>
                                </div>
                            </div>
                        </div>

                        <!-- 🔵 右侧纵轴：音高标记 (独立于横向滚动，蓝色高对比度) -->
                        <div class="soulx-right-axis" style="width:38px; min-width:38px; max-width:38px; flex-shrink:0; height:100%; display:flex; flex-direction:column; background:#090d16; border-left:1px solid #1e293b; box-sizing:border-box; overflow:hidden;">
                            <svg width="38" height="${trackHeight}" style="display:block; width:38px; height:${trackHeight}px; flex-shrink:0;">
                                <rect x="0" y="0" width="38" height="14" fill="#090d16" />
                                <line x1="0" y1="14" x2="38" y2="14" stroke="#1e293b" stroke-width="1" />
                                <text x="19" y="10" fill="#60a5fa" font-size="8" font-family="monospace" font-weight="bold" text-anchor="middle">音高</text>
                                ${rightAxisSvg}
                            </svg>
                            <div style="width:38px; height:60px; min-height:60px; max-height:60px; flex-shrink:0; background:#0d1322; border-top:1px solid #1e293b; display:flex; align-items:center; justify-content:center; box-sizing:border-box;">
                                <span style="font-size:9px; color:#475569; font-family:monospace; font-weight:bold;">发音</span>
                            </div>
                        </div>
                    </div>
                </div>
            `;

            // 绑定右上角 HUD 交互与全面防冒泡
            const hud = gridContainer.querySelector(".soulx-zoom-hud");
            const hudSlider = gridContainer.querySelector(".soulx-hud-zoom-slider");
            const hudOutBtn = gridContainer.querySelector(".soulx-hud-zoom-out");
            const hudInBtn = gridContainer.querySelector(".soulx-hud-zoom-in");
            const hudBadge = gridContainer.querySelector(".soulx-hud-zoom-badge");

            if (hud) {
                ["pointerdown", "mousedown", "click", "dblclick", "wheel", "touchstart"].forEach(evtName => {
                    hud.addEventListener(evtName, (e) => e.stopPropagation());
                });
            }

            const applyZoomChange = (val, clientXInViewport = null) => {
                const clamped = Math.min(1500, Math.max(40, val));
                if (clamped === (node.soulx_zoom_pps || 200)) return;

                // 🎯 核心计算：在重新 renderGrid 之前，先锁定当前的锚点帧与视口相对偏移
                const currentScrollEl = gridContainer.querySelector(".soulx-advanced-scroll");
                if (currentScrollEl && f0Tokens && f0Tokens.length > 0) {
                    const curScrollLeft = currentScrollEl.scrollLeft;
                    const curClientW = currentScrollEl.clientWidth;
                    let anchorFrame = -1;
                    let offsetInViewport = 0;

                    const selList = (node.soulx_selected_indices && node.soulx_selected_indices.length > 0)
                        ? node.soulx_selected_indices
                        : [];

                    if (selList.length > 0) {
                        // 🎯 场景 1：用户有选中的帧 -> 绝对锁定选中的帧（取选中区域中位帧）
                        anchorFrame = selList[Math.floor(selList.length / 2)];
                        const oldFrameX = Math.round(getX(anchorFrame * timeStep));
                        offsetInViewport = oldFrameX - curScrollLeft;
                    } else if (clientXInViewport !== null && typeof clientXInViewport === "number") {
                        // 🎯 场景 2：Ctrl+滚轮缩放，以鼠标当前悬停在视口内的坐标为锚点
                        offsetInViewport = clientXInViewport;
                        const mouseSvgX = curScrollLeft + clientXInViewport;
                        const mouseTime = width > 0 ? (mouseSvgX / width) * totalDuration : 0;
                        anchorFrame = Math.max(0, Math.min(f0Tokens.length - 1, Math.round(mouseTime / timeStep)));
                    } else if (node.soulx_playhead_frame !== undefined && node.soulx_playhead_frame > 0) {
                        // 🎯 场景 3：若有播放头且播放头不在最开始，以播放头为锚点
                        anchorFrame = node.soulx_playhead_frame;
                        const oldFrameX = Math.round(getX(anchorFrame * timeStep));
                        offsetInViewport = oldFrameX - curScrollLeft;
                    } else {
                        // 🎯 场景 4：没有任何选中帧与播放头，以视口当前中心点对应的帧为锚点，绝不归位到 0！
                        const centerSvgX = curScrollLeft + curClientW / 2;
                        const centerTime = width > 0 ? (centerSvgX / width) * totalDuration : 0;
                        anchorFrame = Math.max(0, Math.min(f0Tokens.length - 1, Math.round(centerTime / timeStep)));
                        offsetInViewport = curClientW / 2;
                    }

                    node._soulx_pending_scroll_anchor = {
                        frame: anchorFrame,
                        offsetInViewport: offsetInViewport
                    };
                }

                node.soulx_zoom_pps = clamped;
                renderGrid();
            };

            if (hudSlider) {
                hudSlider.oninput = (e) => {
                    applyZoomChange(parseInt(e.target.value) || 200);
                };
            }

            if (hudOutBtn) {
                hudOutBtn.onclick = (e) => {
                    e.stopPropagation();
                    applyZoomChange((node.soulx_zoom_pps || 200) - 25);
                };
            }

            if (hudInBtn) {
                hudInBtn.onclick = (e) => {
                    e.stopPropagation();
                    applyZoomChange((node.soulx_zoom_pps || 200) + 25);
                };
            }

            if (hudBadge) {
                hudBadge.onclick = (e) => {
                    e.stopPropagation();
                    applyZoomChange(200);
                };
            }

            const scrollEl = gridContainer.querySelector(".soulx-advanced-scroll");
            const trackSvg = gridContainer.querySelector(".soulx-track-svg");
            const crossLine = gridContainer.querySelector("#soulx-crosshair-line");
            const crossPoint = gridContainer.querySelector("#soulx-crosshair-point");
            const f0HLine = gridContainer.querySelector("#soulx-f0-hline");
            const f0HzTag = gridContainer.querySelector("#soulx-f0-hz-tag");
            const f0HzRect = gridContainer.querySelector("#soulx-f0-hz-rect");
            const f0HzText = gridContainer.querySelector("#soulx-f0-hz-text");

            // 🎛️ 获取 F0 交互塑形控制栏及元素 (数值框滑块，左减右加)
            const editBar = gridContainer.querySelector(".soulx-f0-edit-bar");
            const selInfo = gridContainer.querySelector(".soulx-sel-info");
            const offsetValInput = gridContainer.querySelector(".soulx-offset-val");
            const offsetDecBtn = gridContainer.querySelector(".soulx-offset-dec");
            const offsetIncBtn = gridContainer.querySelector(".soulx-offset-inc");
            const leftValInput = gridContainer.querySelector(".soulx-left-val");
            const leftDecBtn = gridContainer.querySelector(".soulx-left-dec");
            const leftIncBtn = gridContainer.querySelector(".soulx-left-inc");
            const rightValInput = gridContainer.querySelector(".soulx-right-val");
            const rightDecBtn = gridContainer.querySelector(".soulx-right-dec");
            const rightIncBtn = gridContainer.querySelector(".soulx-right-inc");
            const scaleValInput = gridContainer.querySelector(".soulx-scale-val");
            const scaleDecBtn = gridContainer.querySelector(".soulx-scale-dec");
            const scaleIncBtn = gridContainer.querySelector(".soulx-scale-inc");
            const resetBtn = gridContainer.querySelector(".soulx-reset-btn");
            const clearSelBtn = gridContainer.querySelector(".soulx-clear-sel-btn");

            const marqueeRect = gridContainer.querySelector("#soulx-select-marquee");
            const selBgHighlight = gridContainer.querySelector("#soulx-selection-bg-highlight");

            if (editBar) {
                ["pointerdown", "mousedown", "click", "dblclick", "wheel", "touchstart", "keydown"].forEach(evtName => {
                    editBar.addEventListener(evtName, (e) => e.stopPropagation());
                });
            }

            // ---------------- 选区状态与塑形变换核心 ----------------
            let selectedIndices = (node.soulx_selected_indices && Array.isArray(node.soulx_selected_indices))
                ? node.soulx_selected_indices.filter(idx => idx >= 0 && idx < f0Tokens.length)
                : [];
            let selectionSnapshot = new Map(); // key: idx, val: snapshot F0
            let currentOffset = 0.0;
            let currentLeftOffset = 0.0;  // 🎯 选区左端偏移量 (Hz)
            let currentRightOffset = 0.0; // 🎯 选区右端偏移量 (Hz)
            let currentScale = 1.0; // 🎯 开放负数值，允许关于端点连线进行镜像反转

            // 🚀 性能优化 1：一次性缓存所有 F0 圆点 DOM 元素引用，杜绝在动画与滑动循环中千万次 querySelector
            const f0PathEl = trackSvg.querySelector(".soulx-f0-path");
            const f0DotElements = new Array(f0Tokens.length);
            const allDots = trackSvg.querySelectorAll(".soulx-f0-dot");
            for (let i = 0; i < allDots.length; i++) {
                const dotEl = allDots[i];
                const idx = parseInt(dotEl.getAttribute("data-f0-idx"), 10);
                if (!isNaN(idx)) f0DotElements[idx] = dotEl;
            }

            // 🚀 性能优化 2：连续内存 Int32Array 预计算缓存所有帧的 X 与 Y 坐标，零 GC 压力
            const f0Xs = new Int32Array(f0Tokens.length);
            const f0Ys = new Int32Array(f0Tokens.length);
            for (let i = 0; i < f0Tokens.length; i++) {
                f0Xs[i] = Math.round(getX(i * timeStep));
                const f0 = f0Tokens[i];
                f0Ys[i] = (f0 <= 0) ? BASELINE_Y : Math.round(getY(f0));
            }

            // 🎯 若存在记忆选区，恢复快照
            if (selectedIndices.length > 0) {
                for (let k = 0; k < selectedIndices.length; k++) {
                    const idx = selectedIndices[k];
                    selectionSnapshot.set(idx, f0Tokens[idx]);
                }
            }

            // 🚀 性能优化 3：极速构建 Path 路径字符串，避免高频循环中产生字符串碎片
            const rebuildF0PathString = () => {
                if (!f0PathEl) return;
                const len = f0Tokens.length;
                if (len === 0) { f0PathEl.setAttribute("d", ""); return; }
                const parts = [];
                for (let i = 0; i < len; i++) {
                    parts.push(i === 0 ? "M " : "L ", f0Xs[i], " ", f0Ys[i], " ");
                }
                f0PathEl.setAttribute("d", parts.join(""));
            };

            const getSvgCoords = (e) => {
                let mouseX, mouseY;
                if (trackSvg.getScreenCTM) {
                    const ctm = trackSvg.getScreenCTM();
                    if (ctm) {
                        const pt = trackSvg.createSVGPoint();
                        pt.x = e.clientX;
                        pt.y = e.clientY;
                        const p = pt.matrixTransform(ctm.inverse());
                        mouseX = p.x;
                        mouseY = p.y;
                    }
                }
                if (mouseX === undefined) {
                    const rect = trackSvg.getBoundingClientRect();
                    const scaleX = rect.width > 0 ? (rect.width / width) : 1;
                    const scaleY = rect.height > 0 ? (rect.height / trackHeight) : 1;
                    mouseX = (e.clientX - rect.left) / scaleX;
                    mouseY = (e.clientY - rect.top) / scaleY;
                }
                return { x: mouseX, y: mouseY };
            };

            // 🚀 性能优化 4：选区视觉差量更新，仅修改发生变化的圆点颜色，复杂度从 O(N) 降为 O(K)
            let prevSelectedIndices = [];
            const updateSelectionVisuals = () => {
                const currentSet = new Set(selectedIndices);
                // 仅复原上一次被选中、但当前未被选中的圆点
                for (let i = 0; i < prevSelectedIndices.length; i++) {
                    const idx = prevSelectedIndices[i];
                    if (!currentSet.has(idx)) {
                        const dot = f0DotElements[idx];
                        if (dot) dot.setAttribute("fill", f0Tokens[idx] <= 0 ? "#475569" : "#34d399");
                    }
                }
                // 仅对当前被选中的圆点染纯黄
                for (let i = 0; i < selectedIndices.length; i++) {
                    const idx = selectedIndices[i];
                    const dot = f0DotElements[idx];
                    if (dot) dot.setAttribute("fill", "#facc15");
                }
                prevSelectedIndices = selectedIndices.slice();

                if (selectedIndices.length === 0) {
                    if (selBgHighlight) selBgHighlight.style.display = "none";
                    if (editBar) editBar.style.display = "none";
                    return;
                }

                // 🎯 矩形背景高亮：覆盖选中的 F0 区段
                if (selBgHighlight) {
                    const firstIdx = selectedIndices[0];
                    const lastIdx = selectedIndices[selectedIndices.length - 1];
                    const pxPerStep = Math.max(1, (timeStep / totalDuration) * width);
                    const bgLeftX = Math.max(0, Math.round(f0Xs[firstIdx] - pxPerStep / 2));
                    const bgRightX = Math.min(width, Math.round(f0Xs[lastIdx] + pxPerStep / 2));
                    const bgW = Math.max(pxPerStep, bgRightX - bgLeftX);

                    selBgHighlight.setAttribute("x", bgLeftX);
                    selBgHighlight.setAttribute("y", 14);
                    selBgHighlight.setAttribute("width", bgW);
                    selBgHighlight.setAttribute("height", BASELINE_Y - 14);
                    selBgHighlight.style.display = "block";
                }

                if (editBar) editBar.style.display = "flex";
                if (selInfo) {
                    if (selectedIndices.length === 1) {
                        selInfo.textContent = `已选 #帧${selectedIndices[0]}`;
                    } else {
                        const spanT = (selectedIndices.length * timeStep).toFixed(2);
                        selInfo.textContent = `已选 ${selectedIndices.length} 帧 (${spanT}s)`;
                    }
                }
            };

            // 🚀 性能优化 5：局部脏区运算 + 移出复杂音高 Tooltip 计算，60fps 极限丝滑
            const applyTransform = (newOffset, newScale, persist = false, newLeftOffset = currentLeftOffset, newRightOffset = currentRightOffset) => {
                if (selectedIndices.length === 0) return;
                currentOffset = Number(newOffset);
                currentScale = Number(newScale); // 🎯 允许负数，支持镜像反转！
                currentLeftOffset = Number(newLeftOffset);
                currentRightOffset = Number(newRightOffset);

                const firstIdx = selectedIndices[0];
                const lastIdx = selectedIndices[selectedIndices.length - 1];
                const origFirstF0 = selectionSnapshot.get(firstIdx) || 0;
                const origLastF0 = selectionSnapshot.get(lastIdx) || 0;
                const hasSpan = (lastIdx > firstIdx);
                const spanLen = lastIdx - firstIdx;

                // 🎯 端点位移后的新基线端点值（左端偏移只加在左端，右端偏移只加在右端）
                const tiltedFirstF0 = origFirstF0 + currentLeftOffset;
                const tiltedLastF0 = origLastF0 + currentRightOffset;

                // 仅遍历与修改选中的关键点，未选中的上千个点完全跳过！
                for (let k = 0; k < selectedIndices.length; k++) {
                    const idx = selectedIndices[k];
                    const origF0 = selectionSnapshot.get(idx) !== undefined ? selectionSnapshot.get(idx) : (f0Tokens[idx] || 0);
                    let valAfterScale = origF0;

                    if (hasSpan) {
                        const u = (idx - firstIdx) / spanLen; // 从左到右 0.0 -> 1.0

                        // 1. 原始两端连线基线
                        const origChordF0 = (1 - u) * origFirstF0 + u * origLastF0;
                        // 2. 原始形态相对于两端基线的起伏偏离
                        const diff = origF0 - origChordF0;

                        // 3. 🎯 端点倾斜后的新基线判定（移动两端后，连线基线同步跟随倾斜）
                        const newChordF0 = (1 - u) * tiltedFirstF0 + u * tiltedLastF0;

                        // 4. 🎯 缩放基于倾斜后的新连线基线：
                        // scale = 1: 继承两端线性增量，波峰波谷起伏完全保持
                        // scale = 0: 所有点完全落在移动两端后的新倾斜基线上
                        // scale < 0: 以倾斜基线为对称轴镜像反转
                        valAfterScale = newChordF0 + diff * currentScale;
                    } else {
                        // 单帧选中时，左端/右端任何一个移动均等同于平移
                        valAfterScale = origF0 + currentLeftOffset + currentRightOffset;
                    }

                    // 叠加全局加减，最低为基线 0 Hz
                    const finalF0 = Math.max(0, valAfterScale + currentOffset);
                    f0Tokens[idx] = Number(finalF0.toFixed(1));

                    const isZero = (finalF0 <= 0);
                    const newY = isZero ? BASELINE_Y : Math.round(getY(finalF0));
                    f0Ys[idx] = newY;

                    const dot = f0DotElements[idx];
                    if (dot) {
                        dot.setAttribute("cy", newY);
                        dot.setAttribute("data-f0", finalF0.toFixed(1));
                    }
                }

                // 快速重构折线
                rebuildF0PathString();

                if (!node.soulx_modified_f0) node.soulx_modified_f0 = new Map();
                node.soulx_modified_f0.set(segIdx, f0Tokens);

                // 🎯 只要非键盘敲字输入中，数值框文字必须即时跟随变动
                if (offsetValInput && !offsetValInput._isTyping) {
                    offsetValInput.value = (currentOffset >= 0 ? "+" : "") + currentOffset.toFixed(1);
                }
                if (leftValInput && !leftValInput._isTyping) {
                    leftValInput.value = (currentLeftOffset >= 0 ? "+" : "") + currentLeftOffset.toFixed(1);
                }
                if (rightValInput && !rightValInput._isTyping) {
                    rightValInput.value = (currentRightOffset >= 0 ? "+" : "") + currentRightOffset.toFixed(1);
                }
                if (scaleValInput && !scaleValInput._isTyping) {
                    scaleValInput.value = currentScale.toFixed(2) + "x";
                }

                // 仅在松手持久化时才更新消耗较大的 hover tooltip
                if (persist) {
                    for (let k = 0; k < selectedIndices.length; k++) {
                        const idx = selectedIndices[k];
                        const dot = f0DotElements[idx];
                        if (dot) {
                            const val = f0Tokens[idx];
                            const t = idx * timeStep;
                            const isZero = (val <= 0);
                            const midiInfo = isZero ? null : hzToMidiInfo(val);
                            const titleEl = dot.querySelector("title");
                            if (titleEl) {
                                titleEl.textContent = isZero
                                    ? `[F0 帧 #${idx}]\n时间: ${t.toFixed(3)}s\n频率: 0.0 Hz (基线)`
                                    : `[F0 帧 #${idx}]\n时间: ${t.toFixed(3)}s\n频率: ${val.toFixed(1)} Hz\n音高: ${midiInfo.noteName} (${midiInfo.cents})`;
                            }
                        }
                    }
                    syncToNodeWidget();
                }
            };

            const setSelection = (newIndices) => {
                selectedIndices = Array.from(new Set(newIndices)).sort((a, b) => a - b);
                node.soulx_selected_indices = selectedIndices.slice();
                selectionSnapshot.clear();
                for (let k = 0; k < selectedIndices.length; k++) {
                    const idx = selectedIndices[k];
                    selectionSnapshot.set(idx, f0Tokens[idx]);
                }
                currentOffset = 0.0;
                currentLeftOffset = 0.0;
                currentRightOffset = 0.0;
                currentScale = 1.0;
                if (offsetValInput) offsetValInput.value = "+0.0";
                if (leftValInput) leftValInput.value = "+0.0";
                if (rightValInput) rightValInput.value = "+0.0";
                if (scaleValInput) scaleValInput.value = "1.00x";
                updateSelectionVisuals();
            };

            const clearSelection = () => {
                selectedIndices = [];
                node.soulx_selected_indices = [];
                selectionSnapshot.clear();
                currentOffset = 0.0;
                currentLeftOffset = 0.0;
                currentRightOffset = 0.0;
                currentScale = 1.0;
                updateSelectionVisuals();
            };

            // 🎯 数值框滑块底层封装：按住左右拖拽 (左减右加，无上下限制)，单击编辑输入
            const bindScrubBox = (inputEl, onDrag, onCommit, getDisplayVal) => {
                if (!inputEl) return;
                let startX = 0;
                let startVal = 0;
                let isDragging = false;
                let hasMoved = false;

                inputEl.addEventListener("mousedown", (e) => {
                    if (e.button !== 0) return;
                    startX = e.clientX;
                    startVal = Number(getDisplayVal()) || 0;
                    isDragging = true;
                    hasMoved = false;
                    e.stopPropagation();
                    e.preventDefault(); // 关键：阻止默认文本选区与失焦，确保拖动手感纯粹

                    const onMouseMove = (moveEvt) => {
                        if (!isDragging) return;
                        const deltaX = moveEvt.clientX - startX;
                        if (Math.abs(deltaX) >= 1) {
                            hasMoved = true;
                            document.body.style.cursor = "ew-resize";
                            inputEl.style.cursor = "ew-resize";
                            moveEvt.preventDefault();
                            onDrag(startVal, deltaX, moveEvt);
                        }
                    };

                    const onMouseUp = (upEvt) => {
                        if (!isDragging) return;
                        isDragging = false;
                        document.body.style.cursor = "";
                        inputEl.style.cursor = "ew-resize";
                        window.removeEventListener("mousemove", onMouseMove);
                        window.removeEventListener("mouseup", onMouseUp);

                        if (hasMoved) {
                            onCommit();
                        } else {
                            // 单纯点击未拖拽，聚焦并全选文字，供直接键盘输入
                            inputEl._isTyping = true;
                            inputEl.focus();
                            inputEl.select();
                        }
                    };

                    window.addEventListener("mousemove", onMouseMove);
                    window.addEventListener("mouseup", onMouseUp);
                });

                inputEl.addEventListener("blur", () => {
                    inputEl._isTyping = false;
                });

                inputEl.addEventListener("keydown", (e) => {
                    if (e.key === "Enter") {
                        inputEl._isTyping = false;
                        inputEl.blur();
                    } else if (e.key === "Escape") {
                        inputEl._isTyping = false;
                        inputEl.value = getDisplayVal();
                        inputEl.blur();
                    }
                });
            };

            // 1) 绑定加减数值框滑块：左减右加，无上下限制
            bindScrubBox(
                offsetValInput,
                (startVal, deltaX, e) => {
                    // 左减右加，按住 Shift 微调 0.1，Ctrl/Alt 加速 2.0，默认步进 0.5
                    const step = e.shiftKey ? 0.1 : (e.ctrlKey || e.altKey ? 2.0 : 0.5);
                    const nextVal = startVal + deltaX * step;
                    applyTransform(nextVal, currentScale, false);
                },
                () => {
                    applyTransform(currentOffset, currentScale, true);
                },
                () => currentOffset
            );

            if (offsetValInput) {
                offsetValInput.onchange = (e) => {
                    const parsed = parseFloat(e.target.value.replace("Hz", "").replace("+", "").trim());
                    if (!isNaN(parsed)) {
                        applyTransform(parsed, currentScale, true);
                    } else {
                        offsetValInput.value = (currentOffset >= 0 ? "+" : "") + currentOffset.toFixed(1);
                    }
                };
            }
            if (offsetDecBtn) {
                offsetDecBtn.onclick = (e) => {
                    e.stopPropagation();
                    applyTransform(currentOffset - 1, currentScale, true);
                };
            }
            if (offsetIncBtn) {
                offsetIncBtn.onclick = (e) => {
                    e.stopPropagation();
                    applyTransform(currentOffset + 1, currentScale, true);
                };
            }

            // 2) 绑定左端微调数值框滑块：左减右加，无上下限制
            bindScrubBox(
                leftValInput,
                (startVal, deltaX, e) => {
                    const step = e.shiftKey ? 0.1 : (e.ctrlKey || e.altKey ? 2.0 : 0.5);
                    const nextVal = startVal + deltaX * step;
                    applyTransform(currentOffset, currentScale, false, nextVal, currentRightOffset);
                },
                () => {
                    applyTransform(currentOffset, currentScale, true, currentLeftOffset, currentRightOffset);
                },
                () => currentLeftOffset
            );

            if (leftValInput) {
                leftValInput.onchange = (e) => {
                    const parsed = parseFloat(e.target.value.replace("Hz", "").replace("+", "").trim());
                    if (!isNaN(parsed)) {
                        applyTransform(currentOffset, currentScale, true, parsed, currentRightOffset);
                    } else {
                        leftValInput.value = (currentLeftOffset >= 0 ? "+" : "") + currentLeftOffset.toFixed(1);
                    }
                };
            }
            if (leftDecBtn) {
                leftDecBtn.onclick = (e) => {
                    e.stopPropagation();
                    applyTransform(currentOffset, currentScale, true, currentLeftOffset - 1, currentRightOffset);
                };
            }
            if (leftIncBtn) {
                leftIncBtn.onclick = (e) => {
                    e.stopPropagation();
                    applyTransform(currentOffset, currentScale, true, currentLeftOffset + 1, currentRightOffset);
                };
            }

            // 3) 绑定右端微调数值框滑块：左减右加，无上下限制
            bindScrubBox(
                rightValInput,
                (startVal, deltaX, e) => {
                    const step = e.shiftKey ? 0.1 : (e.ctrlKey || e.altKey ? 2.0 : 0.5);
                    const nextVal = startVal + deltaX * step;
                    applyTransform(currentOffset, currentScale, false, currentLeftOffset, nextVal);
                },
                () => {
                    applyTransform(currentOffset, currentScale, true, currentLeftOffset, currentRightOffset);
                },
                () => currentRightOffset
            );

            if (rightValInput) {
                rightValInput.onchange = (e) => {
                    const parsed = parseFloat(e.target.value.replace("Hz", "").replace("+", "").trim());
                    if (!isNaN(parsed)) {
                        applyTransform(currentOffset, currentScale, true, currentLeftOffset, parsed);
                    } else {
                        rightValInput.value = (currentRightOffset >= 0 ? "+" : "") + currentRightOffset.toFixed(1);
                    }
                };
            }
            if (rightDecBtn) {
                rightDecBtn.onclick = (e) => {
                    e.stopPropagation();
                    applyTransform(currentOffset, currentScale, true, currentLeftOffset, currentRightOffset - 1);
                };
            }
            if (rightIncBtn) {
                rightIncBtn.onclick = (e) => {
                    e.stopPropagation();
                    applyTransform(currentOffset, currentScale, true, currentLeftOffset, currentRightOffset + 1);
                };
            }

            // 4) 绑定缩放数值框滑块：左减右加，🎯 全面开放负数值支持
            bindScrubBox(
                scaleValInput,
                (startVal, deltaX, e) => {
                    // 左减右加，按住 Shift 微调 0.002，Ctrl/Alt 加速 0.05，默认步进 0.01
                    const step = e.shiftKey ? 0.002 : (e.ctrlKey || e.altKey ? 0.05 : 0.01);
                    const nextVal = startVal + deltaX * step; // 开放负数值
                    applyTransform(currentOffset, nextVal, false, currentLeftOffset, currentRightOffset);
                },
                () => {
                    applyTransform(currentOffset, currentScale, true, currentLeftOffset, currentRightOffset);
                },
                () => currentScale
            );

            if (scaleValInput) {
                scaleValInput.onchange = (e) => {
                    const parsed = parseFloat(e.target.value.replace("x", "").trim());
                    if (!isNaN(parsed)) {
                        applyTransform(currentOffset, parsed, true, currentLeftOffset, currentRightOffset); // 开放负数值
                    } else {
                        scaleValInput.value = currentScale.toFixed(2) + "x";
                    }
                };
            }
            if (scaleDecBtn) {
                scaleDecBtn.onclick = (e) => {
                    e.stopPropagation();
                    applyTransform(currentOffset, currentScale - 0.05, true, currentLeftOffset, currentRightOffset); // 开放负数值
                };
            }
            if (scaleIncBtn) {
                scaleIncBtn.onclick = (e) => {
                    e.stopPropagation();
                    applyTransform(currentOffset, currentScale + 0.05, true, currentLeftOffset, currentRightOffset);
                };
            }

            if (resetBtn) {
                resetBtn.onclick = (e) => {
                    e.stopPropagation();
                    applyTransform(0, 1, true, 0, 0);
                };
            }

            if (clearSelBtn) {
                clearSelBtn.onclick = (e) => {
                    e.stopPropagation();
                    clearSelection();
                };
            }

            // 🎯 音频同步播放引擎与 F0 对齐播放头 (严格对齐离散 F0 帧)
            const playheadLine = gridContainer.querySelector("#soulx-playhead-line");
            const playheadCap = gridContainer.querySelector("#soulx-playhead-cap");
            const playheadDot = gridContainer.querySelector("#soulx-playhead-dot");

            const updatePlayheadPos = (frameIdx, scrollIntoView = false) => {
                frameIdx = Math.max(0, Math.min(f0Tokens.length - 1, frameIdx));
                node.soulx_playhead_frame = frameIdx;
                const px = f0Xs[frameIdx] !== undefined ? f0Xs[frameIdx] : 0;

                if (playheadLine) {
                    playheadLine.setAttribute("x1", px);
                    playheadLine.setAttribute("x2", px);
                }
                if (playheadCap) {
                    playheadCap.setAttribute("transform", `translate(${px}, 0)`);
                }
                if (playheadDot) {
                    playheadDot.setAttribute("cx", px);
                }

                const curT = (frameIdx * timeStep).toFixed(2);
                const totalT = totalDuration.toFixed(2);
                if (playerTimeDisplay) {
                    playerTimeDisplay.textContent = `${curT}s / ${totalT}s (#${frameIdx}/${f0Tokens.length - 1})`;
                }

                if (scrollIntoView && scrollEl) {
                    const viewLeft = scrollEl.scrollLeft;
                    const viewRight = viewLeft + scrollEl.clientWidth;
                    if (px < viewLeft + 40 || px > viewRight - 40) {
                        scrollEl.scrollLeft = Math.max(0, px - scrollEl.clientWidth / 2);
                    }
                }
            };

            if (node.soulx_playhead_frame === undefined || node.soulx_playhead_frame >= f0Tokens.length) {
                node.soulx_playhead_frame = 0;
            }
            updatePlayheadPos(node.soulx_playhead_frame, false);

            // 🎯 若初次加载或缩放重绘时存在已选帧，即时更新高亮与浮动工具栏
            if (selectedIndices.length > 0) {
                updateSelectionVisuals();
            }

            // 🎯 绝对恢复横向视口滚动位置：严格保持选中的帧在窗口内的相对像素位置，绝不归位到开头！
            if (node._soulx_pending_scroll_anchor && scrollEl) {
                const anchor = node._soulx_pending_scroll_anchor;
                const targetFrame = anchor.frame;
                if (targetFrame >= 0 && targetFrame < f0Tokens.length) {
                    const newFrameX = (f0Xs && f0Xs[targetFrame] !== undefined)
                        ? f0Xs[targetFrame]
                        : Math.round(getX(targetFrame * timeStep));
                    const newScrollLeft = Math.round(newFrameX - anchor.offsetInViewport);
                    const maxScroll = Math.max(0, width - scrollEl.clientWidth);
                    const targetScroll = Math.max(0, Math.min(maxScroll, newScrollLeft));
                    scrollEl.scrollLeft = targetScroll;

                    // 异步双重巩固，防止 layout 异步回流导致位置被覆盖
                    requestAnimationFrame(() => {
                        if (scrollEl) {
                            const maxS = Math.max(0, width - scrollEl.clientWidth);
                            scrollEl.scrollLeft = Math.max(0, Math.min(maxS, targetScroll));
                        }
                    });
                }
                node._soulx_pending_scroll_anchor = null;
            }

            let animFrameId = null;

            const stopPlay = () => {
                if (node.soulx_play_source) {
                    try {
                        node.soulx_play_source.onended = null;
                        node.soulx_play_source.stop();
                        node.soulx_play_source.disconnect();
                    } catch (e) { }
                    node.soulx_play_source = null;
                }
                node.soulx_is_playing = false;
                if (animFrameId) {
                    cancelAnimationFrame(animFrameId);
                    animFrameId = null;
                }
                if (playToggleBtn) {
                    playToggleBtn.innerHTML = "▶ 播放 <span style='font-size:10px;opacity:0.75;'>(Space)</span>";
                    playToggleBtn.style.background = "#2563eb";
                }
                if (window.__SOULX_AUDIO_MANAGER__ && window.__SOULX_AUDIO_MANAGER__.activeNode === node) {
                    window.__SOULX_AUDIO_MANAGER__.activeNode = null;
                }
            };
            node.soulx_stop_play = stopPlay;

            const startPlay = () => {
                // 🎯 1. 全局互斥检查：强制停止全画布任何其他正在发声的节点，确保绝无叠音
                if (window.__SOULX_AUDIO_MANAGER__) {
                    window.__SOULX_AUDIO_MANAGER__.registerPlay(node);
                }

                // 🎯 2. 停止自身可能残留的播放源
                if (node.soulx_play_source) {
                    try {
                        node.soulx_play_source.onended = null;
                        node.soulx_play_source.stop();
                        node.soulx_play_source.disconnect();
                    } catch (e) { }
                    node.soulx_play_source = null;
                }

                if (node.soulx_playhead_frame >= f0Tokens.length - 1) {
                    node.soulx_playhead_frame = 0;
                    updatePlayheadPos(0, false);
                }

                const ctx = getAudioContext();
                const segStartSec = (segment.time && segment.time[0] !== undefined) ? (segment.time[0] / 1000.0) : 0.0;
                const curOffsetSec = node.soulx_playhead_frame * timeStep;
                const absAudioTime = Math.max(0, segStartSec + curOffsetSec);
                const remainSec = Math.max(0, totalDuration - curOffsetSec);

                if (node.soulx_audio_buffer && ctx) {
                    try {
                        const src = ctx.createBufferSource();
                        src.buffer = node.soulx_audio_buffer;
                        src.connect(ctx.destination);
                        node.soulx_play_source = src;
                        if (absAudioTime < node.soulx_audio_buffer.duration) {
                            src.start(0, absAudioTime, remainSec);
                        }
                        src.onended = () => {
                            if (node.soulx_is_playing) {
                                stopPlay();
                            }
                        };
                    } catch (err) {
                        console.warn("[SoulX] 音频播放启动异常:", err);
                    }
                }

                node.soulx_is_playing = true;
                if (playToggleBtn) {
                    playToggleBtn.innerHTML = "⏸ 暂停 <span style='font-size:10px;opacity:0.75;'>(Space)</span>";
                    playToggleBtn.style.background = "#d97706";
                }

                const playStartRealTime = ctx ? ctx.currentTime : (performance.now() / 1000.0);
                const baseFrame = node.soulx_playhead_frame;
                const baseRelTime = baseFrame * timeStep;

                const stepLoop = () => {
                    if (!node.soulx_is_playing) return;
                    const now = ctx ? ctx.currentTime : (performance.now() / 1000.0);
                    const elapsed = now - playStartRealTime;
                    const currentRelTime = baseRelTime + elapsed;

                    if (currentRelTime >= totalDuration) {
                        stopPlay();
                        updatePlayheadPos(f0Tokens.length - 1, false);
                        return;
                    }

                    // 🎯 核心：对齐 F0 帧运动
                    const targetFrame = Math.max(0, Math.min(f0Tokens.length - 1, Math.round(currentRelTime / timeStep)));
                    if (targetFrame !== node.soulx_playhead_frame) {
                        updatePlayheadPos(targetFrame, true);
                    }

                    animFrameId = requestAnimationFrame(stepLoop);
                };
                animFrameId = requestAnimationFrame(stepLoop);
            };

            const seekToFrame = (frameIdx) => {
                const wasPlaying = node.soulx_is_playing;
                if (wasPlaying) {
                    stopPlay();
                }
                updatePlayheadPos(frameIdx, false);
                if (wasPlaying) {
                    startPlay();
                }
            };

            playToggleBtn.onclick = (e) => {
                e.stopPropagation();
                if (node.soulx_is_playing) {
                    stopPlay();
                } else {
                    startPlay();
                }
            };

            rewindBtn.onclick = (e) => {
                e.stopPropagation();
                seekToFrame(0);
            };

            prevFrameBtn.onclick = (e) => {
                e.stopPropagation();
                const step = e.shiftKey ? 5 : 1;
                const nextF = Math.max(0, (node.soulx_playhead_frame || 0) - step);
                seekToFrame(nextF);
            };

            nextFrameBtn.onclick = (e) => {
                e.stopPropagation();
                const step = e.shiftKey ? 5 : 1;
                const nextF = Math.min(f0Tokens.length - 1, (node.soulx_playhead_frame || 0) + step);
                seekToFrame(nextF);
            };

            // ---------------- 🎯 吸附拖选与直接点击单选 (无上下判定) ----------------
            let isHorizontalDragging = false;
            let dragStartX = 0;
            let snapStartIdx = 0;
            let snapEndIdx = 0;
            let lastPreviewStart = -1;
            let lastPreviewEnd = -1;

            trackSvg.addEventListener("mousedown", (e) => {
                if (e.button !== 0) return;
                const target = e.target;
                if (target.classList && target.classList.contains("soulx-f0-dot")) {
                    e.stopPropagation();
                    const dotIdx = parseInt(target.getAttribute("data-f0-idx"));
                    if (!isNaN(dotIdx)) {
                        if (e.shiftKey && selectedIndices.length > 0) {
                            const anchor = selectedIndices[0];
                            const start = Math.min(anchor, dotIdx);
                            const end = Math.max(anchor, dotIdx);
                            const range = [];
                            for (let k = start; k <= end; k++) range.push(k);
                            setSelection(range);
                        } else {
                            setSelection([dotIdx]);
                        }
                        // 🎯 点击 F0 圆点定位并吸附播放头
                        seekToFrame(dotIdx);
                    }
                    return;
                }

                const coords = getSvgCoords(e);
                dragStartX = coords.x;
                isHorizontalDragging = true;
                lastPreviewStart = -1;
                lastPreviewEnd = -1;
            });

            const onGlobalMouseMove = (e) => {
                if (!isHorizontalDragging) return;
                const coords = getSvgCoords(e);
                const moveDist = Math.abs(coords.x - dragStartX);

                if (moveDist > 3) {
                    crossLine.style.display = "none";
                    crossPoint.style.display = "none";
                    if (f0HLine) f0HLine.style.display = "none";
                    if (f0HzTag) f0HzTag.style.display = "none";

                    // 🎯 磁性吸附计算：将拖拽区间两端自动吸附到最近的 F0 帧点位上
                    const tA = (dragStartX / width) * totalDuration;
                    const tB = (coords.x / width) * totalDuration;
                    const idxA = Math.max(0, Math.min(f0Tokens.length - 1, Math.round(tA / timeStep)));
                    const idxB = Math.max(0, Math.min(f0Tokens.length - 1, Math.round(tB / timeStep)));
                    snapStartIdx = Math.min(idxA, idxB);
                    snapEndIdx = Math.max(idxA, idxB);

                    const pxPerStep = Math.max(1, (timeStep / totalDuration) * width);
                    const snapX1 = Math.max(0, Math.round(f0Xs[snapStartIdx] - pxPerStep / 2));
                    const snapX2 = Math.min(width, Math.round(f0Xs[snapEndIdx] + pxPerStep / 2));
                    const snapW = Math.max(pxPerStep, snapX2 - snapX1);

                    if (marqueeRect) {
                        marqueeRect.setAttribute("x", snapX1);
                        marqueeRect.setAttribute("y", 14);
                        marqueeRect.setAttribute("width", snapW);
                        marqueeRect.setAttribute("height", BASELINE_Y - 14);
                        marqueeRect.style.display = "block";
                    }

                    // 🚀 性能优化 6：仅当吸附帧发生跨帧改变时才进行差量点位变色，避免鼠标微动触发上千次 DOM 刷新
                    if (snapStartIdx !== lastPreviewStart || snapEndIdx !== lastPreviewEnd) {
                        if (lastPreviewStart !== -1) {
                            const cleanFrom = Math.min(lastPreviewStart, snapStartIdx);
                            const cleanTo = Math.max(lastPreviewEnd, snapEndIdx);
                            for (let i = cleanFrom; i <= cleanTo; i++) {
                                const dot = f0DotElements[i];
                                if (dot) {
                                    if (i >= snapStartIdx && i <= snapEndIdx) {
                                        dot.setAttribute("fill", "#facc15");
                                    } else {
                                        dot.setAttribute("fill", f0Tokens[i] <= 0 ? "#475569" : "#34d399");
                                    }
                                }
                            }
                        } else {
                            for (let i = snapStartIdx; i <= snapEndIdx; i++) {
                                const dot = f0DotElements[i];
                                if (dot) dot.setAttribute("fill", "#facc15");
                            }
                        }
                        lastPreviewStart = snapStartIdx;
                        lastPreviewEnd = snapEndIdx;
                    }
                }
            };

            const onGlobalMouseUp = (e) => {
                if (!isHorizontalDragging) return;
                isHorizontalDragging = false;
                if (marqueeRect) marqueeRect.style.display = "none";
                lastPreviewStart = -1;
                lastPreviewEnd = -1;

                const coords = getSvgCoords(e);
                const moveDist = Math.abs(coords.x - dragStartX);

                if (moveDist > 3) {
                    // 🎯 拖拽超过阈值：确定吸附选区
                    const matched = [];
                    for (let k = snapStartIdx; k <= snapEndIdx; k++) {
                        matched.push(k);
                    }
                    if (matched.length > 0) {
                        setSelection(matched);
                    } else {
                        clearSelection();
                    }
                } else {
                    // 🎯 移动距离极小（直接点击）：横向吸附单选一个 F0 点，无上下判定
                    const clickT = (coords.x / width) * totalDuration;
                    const targetIdx = Math.max(0, Math.min(f0Tokens.length - 1, Math.round(clickT / timeStep)));
                    if (e.shiftKey && selectedIndices.length > 0) {
                        const anchor = selectedIndices[0];
                        const start = Math.min(anchor, targetIdx);
                        const end = Math.max(anchor, targetIdx);
                        const range = [];
                        for (let k = start; k <= end; k++) range.push(k);
                        setSelection(range);
                    } else {
                        setSelection([targetIdx]);
                    }
                    // 🎯 点击跳转播放头：点哪播放头就对齐哪的 f0！
                    seekToFrame(targetIdx);
                }
            };

            window.addEventListener("mousemove", onGlobalMouseMove);
            window.addEventListener("mouseup", onGlobalMouseUp);

            const onKeyDown = (e) => {
                const isEditingInput = (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA"));
                if (isEditingInput) return;

                // 🎯 核心焦点门禁：仅在鼠标悬停在当前节点容器内，或当前节点在 ComfyUI 画布中被选中时才响应快捷键
                // 彻底杜绝全局其他节点、历史残留实例或后台隐藏节点响应空格造成多音频并发！
                const isNodeSelected = Boolean(app?.canvas?.selected_nodes && app.canvas.selected_nodes[node.id]);
                const isHovered = Boolean(node._soulx_is_hovered);
                if (!isNodeSelected && !isHovered) {
                    return;
                }

                if (e.key === "Escape" && selectedIndices.length > 0) {
                    clearSelection();
                    return;
                }

                if (e.code === "Space") {
                    e.preventDefault();
                    e.stopPropagation();
                    if (node.soulx_is_playing) {
                        stopPlay();
                    } else {
                        startPlay();
                    }
                    return;
                }

                if (e.code === "ArrowLeft") {
                    e.preventDefault();
                    e.stopPropagation();
                    const step = e.shiftKey ? 5 : 1;
                    const nextF = Math.max(0, (node.soulx_playhead_frame || 0) - step);
                    seekToFrame(nextF);
                    return;
                }

                if (e.code === "ArrowRight") {
                    e.preventDefault();
                    e.stopPropagation();
                    const step = e.shiftKey ? 5 : 1;
                    const nextF = Math.min(f0Tokens.length - 1, (node.soulx_playhead_frame || 0) + step);
                    seekToFrame(nextF);
                    return;
                }
            };

            // 🎯 防重绑定与单实例监听管理：绑定前强制注销旧的监听器，确保全局无孤儿闭包
            if (node._soulx_keydown_handler) {
                window.removeEventListener("keydown", node._soulx_keydown_handler);
                node._soulx_keydown_handler = null;
            }
            node._soulx_keydown_handler = onKeyDown;
            window.addEventListener("keydown", onKeyDown);

            node._soulx_adv_cleanup = () => {
                stopPlay();
                window.removeEventListener("mousemove", onGlobalMouseMove);
                window.removeEventListener("mouseup", onGlobalMouseUp);
                if (node._soulx_keydown_handler) {
                    window.removeEventListener("keydown", node._soulx_keydown_handler);
                    node._soulx_keydown_handler = null;
                }
            };

            if (scrollEl) {
                // 鼠标滚轮直接横向平移；按住 Ctrl 滚轮可连续平滑缩放时间轴
                scrollEl.addEventListener("wheel", (e) => {
                    if (e.ctrlKey) {
                        e.preventDefault();
                        const step = (e.deltaY < 0 ? 25 : -25);
                        const rect = scrollEl.getBoundingClientRect();
                        const mouseXInViewport = e.clientX - rect.left;
                        applyZoomChange((node.soulx_zoom_pps || 200) + step, mouseXInViewport);
                    } else if (e.deltaY !== 0 && !e.shiftKey) {
                        e.preventDefault();
                        scrollEl.scrollLeft += e.deltaY;
                    }
                }, { passive: false });

                // 视口横向滚动时，保持当前 F0 横轴端点与 Hz 标签动态紧贴可视区域左边缘
                scrollEl.addEventListener("scroll", () => {
                    if (f0HLine && f0HLine.style.display !== "none" && crossPoint && crossPoint.style.display !== "none") {
                        const leftX = scrollEl.scrollLeft;
                        f0HLine.setAttribute("x1", leftX);
                        if (f0HzRect && f0HzText) {
                            const badgeW = 56;
                            f0HzRect.setAttribute("x", leftX + 2);
                            f0HzText.setAttribute("x", leftX + 2 + badgeW / 2);
                        }
                    }
                });
            }

            // 🎯 鼠标悬停 F0 探针：画横轴并在左侧端点浮动显示 Hz (带 lastProbeIdx 防抖优化)
            let lastProbeIdx = -1;
            if (trackSvg && crossLine && crossPoint && f0Tokens.length > 0) {
                trackSvg.addEventListener("mousemove", (e) => {
                    if (isHorizontalDragging) return;
                    let mouseX, mouseY;
                    if (trackSvg.getScreenCTM) {
                        const ctm = trackSvg.getScreenCTM();
                        if (ctm) {
                            const pt = trackSvg.createSVGPoint();
                            pt.x = e.clientX;
                            pt.y = e.clientY;
                            const p = pt.matrixTransform(ctm.inverse());
                            mouseX = p.x;
                            mouseY = p.y;
                        }
                    }
                    if (mouseX === undefined) {
                        const rect = trackSvg.getBoundingClientRect();
                        const scaleX = rect.width > 0 ? (rect.width / width) : 1;
                        const scaleY = rect.height > 0 ? (rect.height / trackHeight) : 1;
                        mouseX = (e.clientX - rect.left) / scaleX;
                        mouseY = (e.clientY - rect.top) / scaleY;
                    }

                    if (mouseX < 0 || mouseX > width || mouseY < 0 || mouseY > trackHeight) {
                        lastProbeIdx = -1;
                        crossLine.style.display = "none";
                        crossPoint.style.display = "none";
                        if (f0HLine) f0HLine.style.display = "none";
                        if (f0HzTag) f0HzTag.style.display = "none";
                        return;
                    }

                    const t = Math.max(0, Math.min(totalDuration, (mouseX / width) * totalDuration));
                    const idx = Math.max(0, Math.min(f0Tokens.length - 1, Math.round(t / timeStep)));

                    // 🚀 性能优化 7：同一帧内微动无需重复触碰 DOM 属性
                    if (idx === lastProbeIdx) return;
                    lastProbeIdx = idx;

                    const frameX = f0Xs[idx];
                    const frameY = f0Ys[idx];
                    const val = f0Tokens[idx];

                    crossLine.setAttribute("x1", frameX);
                    crossLine.setAttribute("x2", frameX);
                    crossLine.style.display = "block";

                    const isZero = (val <= 0);
                    crossPoint.setAttribute("cx", frameX);
                    crossPoint.setAttribute("cy", frameY);
                    crossPoint.setAttribute("fill", isZero ? "#64748b" : "#34d399");
                    crossPoint.style.display = "block";

                    // 🎯 从 F0 点向左画水平横轴，并在左端点浮动显示准确 Hz 数 (含 0.0 Hz)
                    const leftX = scrollEl ? scrollEl.scrollLeft : 0;
                    if (f0HLine) {
                        f0HLine.setAttribute("x1", leftX);
                        f0HLine.setAttribute("y1", frameY);
                        f0HLine.setAttribute("x2", frameX);
                        f0HLine.setAttribute("y2", frameY);
                        f0HLine.setAttribute("stroke", isZero ? "#475569" : "#10b981");
                        f0HLine.style.display = "block";
                    }

                    if (f0HzTag && f0HzRect && f0HzText) {
                        const badgeW = 56;
                        const badgeH = 18;
                        const badgeY = Math.max(16, Math.min(BASELINE_Y - badgeH, frameY - 9));
                        f0HzRect.setAttribute("x", leftX + 2);
                        f0HzRect.setAttribute("y", badgeY);
                        f0HzRect.setAttribute("width", badgeW);
                        f0HzRect.setAttribute("height", badgeH);
                        f0HzRect.setAttribute("fill", isZero ? "#1e293b" : "#064e3b");
                        f0HzRect.setAttribute("stroke", isZero ? "#475569" : "#34d399");
                        f0HzText.setAttribute("x", leftX + 2 + badgeW / 2);
                        f0HzText.setAttribute("y", badgeY + 13);
                        f0HzText.setAttribute("fill", isZero ? "#cbd5e1" : "#a7f3d0");
                        f0HzText.textContent = (isZero ? 0 : val).toFixed(1) + " Hz";
                        f0HzTag.style.display = "block";
                    }
                });

                trackSvg.addEventListener("mouseleave", () => {
                    lastProbeIdx = -1;
                    crossLine.style.display = "none";
                    crossPoint.style.display = "none";
                    if (f0HLine) f0HLine.style.display = "none";
                    if (f0HzTag) f0HzTag.style.display = "none";
                });
            }

            // 🎯 高级模式发音栏：绑定双向纠错交互事件
            const updateAdvStatus = () => {
                const totalMod = node.soulx_modified_cells.size;
                statusBar.innerHTML = `
                    <span>时长: ${totalDuration.toFixed(2)}s (${textTokens.length}字)</span>
                    <span style="color:${totalMod > 0 ? '#34d399' : '#94a3b8'}; font-weight:bold;">
                        ${totalMod > 0 ? `已纠错: ${totalMod} 处` : "与原谱一致"}
                    </span>
                `;
            };

            const advFooter = gridContainer.querySelector(".soulx-advanced-footer");
            if (advFooter) {
                ["pointerdown", "mousedown", "click", "dblclick", "wheel"].forEach(evtName => {
                    advFooter.addEventListener(evtName, (e) => e.stopPropagation());
                });
            }

            const advTextInputs = gridContainer.querySelectorAll(".soulx-adv-text");
            advTextInputs.forEach(input => {
                ["pointerdown", "mousedown", "click", "dblclick", "keydown", "keyup"].forEach(evtName => {
                    input.addEventListener(evtName, (e) => e.stopPropagation());
                });

                input.onfocus = () => {
                    input.style.borderColor = "#3b82f6";
                    input.style.background = "#1e293b";
                };

                input.onblur = () => {
                    const sIdx = parseInt(input.dataset.sidx);
                    const tIdx = parseInt(input.dataset.tidx);
                    const key = `${sIdx}_${tIdx}`;
                    const isMod = node.soulx_modified_cells.has(key);
                    const isSp = input.value.trim() === "<SP>";
                    input.style.borderColor = isMod ? "#059669" : "transparent";
                    input.style.background = isSp ? "#2e1065" : (isMod ? "#064e3b" : "transparent");
                };

                input.oninput = (e) => {
                    const sIdx = parseInt(input.dataset.sidx);
                    const tIdx = parseInt(input.dataset.tidx);
                    const key = `${sIdx}_${tIdx}`;
                    const cellBox = input.closest(".soulx-adv-cell");
                    const phInput = cellBox?.querySelector(".soulx-adv-phoneme");
                    const checkSpan = cellBox?.querySelector(".soulx-adv-check");
                    const badgeSpan = cellBox?.querySelector(".soulx-adv-badge");
                    const newChar = e.target.value.trim();
                    let newPh = phInput ? phInput.value.trim() : "";

                    if (autoPinyinCheckbox.checked && newChar && newChar !== "<SP>") {
                        if (pinyinCache.has(newChar)) {
                            newPh = pinyinCache.get(newChar);
                            if (phInput) phInput.value = newPh;
                        } else {
                            requestPinyinFromBackend(newChar).then(resList => {
                                if (resList && resList[0]) {
                                    const realPh = resList[0];
                                    pinyinCache.set(newChar, realPh);
                                    if (input.value.trim() === newChar) {
                                        if (phInput) phInput.value = realPh;
                                        node.soulx_modified_cells.set(key, { text: newChar, phoneme: realPh });
                                        if (cellBox) {
                                            cellBox.style.background = "#0f291e";
                                            cellBox.style.borderRight = "1px solid #10b981";
                                            cellBox.style.boxShadow = "inset 0 0 6px rgba(16,185,129,0.3)";
                                        }
                                        if (checkSpan) checkSpan.style.display = "inline";
                                        if (badgeSpan) badgeSpan.style.color = "#34d399";
                                        syncToNodeWidget();
                                        updateAdvStatus();
                                    }
                                }
                            });
                        }
                    }

                    node.soulx_modified_cells.set(key, { text: newChar || "<SP>", phoneme: newPh });
                    if (cellBox) {
                        cellBox.style.background = "#0f291e";
                        cellBox.style.borderRight = "1px solid #10b981";
                        cellBox.style.boxShadow = "inset 0 0 6px rgba(16,185,129,0.3)";
                    }
                    if (checkSpan) checkSpan.style.display = "inline";
                    if (badgeSpan) badgeSpan.style.color = "#34d399";
                    syncToNodeWidget();
                    updateAdvStatus();
                };
            });

            const advPhInputs = gridContainer.querySelectorAll(".soulx-adv-phoneme");
            advPhInputs.forEach(input => {
                ["pointerdown", "mousedown", "click", "dblclick", "keydown", "keyup"].forEach(evtName => {
                    input.addEventListener(evtName, (e) => e.stopPropagation());
                });

                input.onfocus = () => {
                    input.style.borderColor = "#3b82f6";
                    input.style.background = "#1e293b";
                };

                input.onblur = () => {
                    const sIdx = parseInt(input.dataset.sidx);
                    const tIdx = parseInt(input.dataset.tidx);
                    const key = `${sIdx}_${tIdx}`;
                    const isMod = node.soulx_modified_cells.has(key);
                    input.style.borderColor = isMod ? "#047857" : "transparent";
                    input.style.background = "transparent";
                };

                input.oninput = (e) => {
                    const sIdx = parseInt(input.dataset.sidx);
                    const tIdx = parseInt(input.dataset.tidx);
                    const key = `${sIdx}_${tIdx}`;
                    const cellBox = input.closest(".soulx-adv-cell");
                    const txtInput = cellBox?.querySelector(".soulx-adv-text");
                    const checkSpan = cellBox?.querySelector(".soulx-adv-check");
                    const badgeSpan = cellBox?.querySelector(".soulx-adv-badge");
                    const newPh = e.target.value.trim();
                    const curTxt = txtInput ? (txtInput.value.trim() || "<SP>") : "<SP>";

                    node.soulx_modified_cells.set(key, { text: curTxt, phoneme: newPh });
                    if (cellBox) {
                        cellBox.style.background = "#0f291e";
                        cellBox.style.borderRight = "1px solid #10b981";
                        cellBox.style.boxShadow = "inset 0 0 6px rgba(16,185,129,0.3)";
                    }
                    if (checkSpan) checkSpan.style.display = "inline";
                    if (badgeSpan) badgeSpan.style.color = "#34d399";
                    syncToNodeWidget();
                    updateAdvStatus();
                };
            });

            updateAdvStatus();
            return;
        }

        // === SIMPLE MODE LOGIC ===
        gridContainer.className = "soulx-simple-scroll";
        gridContainer.style.overflowY = "auto";
        gridContainer.style.overflowX = "hidden";
        gridContainer.style.padding = "8px";
        gridContainer.style.border = "1px solid #1e2230";
        gridContainer.style.background = "#111218";
        gridContainer.style.display = "flex";
        gridContainer.style.flexDirection = "row";
        gridContainer.style.flexWrap = "wrap";
        gridContainer.style.alignContent = "flex-start";
        gridContainer.style.flex = "1 1 0%";
        gridContainer.style.minHeight = "0";
        const segIdx = node.soulx_current_seg_idx;
        const seg = node.soulx_segments[segIdx];
        if (!seg) return;
        const textTokens = seg.raw_text_tokens;
        const phonemeTokens = seg.raw_phoneme_tokens;
        const durationTokens = seg.raw_duration_tokens;
        const pitchTokens = seg.raw_pitch_tokens;
        let modCountInSeg = 0;
        for (let i = 0; i < textTokens.length; i++) {
            const key = `${segIdx}_${i}`;
            const isMod = node.soulx_modified_cells.has(key);
            if (isMod) modCountInSeg++;
            const currentText = isMod ? node.soulx_modified_cells.get(key).text : textTokens[i];
            const currentPhoneme = isMod ? node.soulx_modified_cells.get(key).phoneme : phonemeTokens[i];
            const dur = durationTokens[i] ? `${durationTokens[i]}s` : "";
            const pitch = pitchTokens[i] || "0";
            const isSp = currentText === "<SP>";
            // 单元格包装卡片 (上下两排)
            const cell = document.createElement("div");
            cell.style.cssText = `
                display: flex;
                flex-direction: column;
                align-items: center;
                background: ${isSp ? "#181d28" : (isMod ? "#122a27" : "#1a1d27")};
                border: 1px solid ${isMod ? "#10b981" : (isSp ? "#334155" : "#2d3345")};
                border-radius: 5px;
                padding: 4px;
                width: 58px;
                box-sizing: border-box;
                gap: 3px;
                position: relative;
                box-shadow: ${isMod ? "0 0 6px rgba(16, 185, 129, 0.4)" : "none"};
                transition: all 0.15s;
            `;
            // 顶部小标：索引序号
            const idxBadge = document.createElement("div");
            idxBadge.textContent = `#${i}`;
            idxBadge.style.cssText = `
                font-size: 9px;
                color: ${isMod ? "#34d399" : "#64748b"};
                font-weight: bold;
                line-height: 1;
            `;
            cell.appendChild(idxBadge);
            // 第一排：汉字输入框
            const textInput = document.createElement("input");
            textInput.type = "text";
            textInput.value = currentText;
            textInput.style.cssText = `
                width: 100%;
                text-align: center;
                font-size: ${isSp ? "10px" : "14px"};
                font-weight: bold;
                color: ${isSp ? "#a78bfa" : (isMod ? "#a7f3d0" : "#f1f5f9")};
                background: ${isSp ? "#2e1065" : "#0b0d13"};
                border: 1px solid ${isMod ? "#059669" : "#334155"};
                border-radius: 3px;
                padding: 2px 0;
                outline: none;
                box-sizing: border-box;
            `;
            // 第二排：拼音/发音输入框
            const phonemeInput = document.createElement("input");
            phonemeInput.type = "text";
            phonemeInput.value = currentPhoneme;
            phonemeInput.style.cssText = `
                width: 100%;
                text-align: center;
                font-size: 9px;
                color: ${isSp ? "#c4b5fd" : (isMod ? "#6ee7b7" : "#94a3b8")};
                background: #0b0d13;
                border: 1px solid #282f42;
                border-radius: 3px;
                padding: 1px 0;
                outline: none;
                box-sizing: border-box;
                font-family: monospace;
            `;
            // 改字事件：自动同步拼音
            textInput.oninput = (e) => {
                const newChar = e.target.value.trim();
                let newPh = phonemeInput.value;
                if (autoPinyinCheckbox.checked && newChar && newChar !== "<SP>") {
                    if (pinyinCache.has(newChar)) {
                        newPh = pinyinCache.get(newChar);
                        phonemeInput.value = newPh;
                    } else {
                        // 触发后端 pypinyin 实时异步转换，毫秒级就绪
                        requestPinyinFromBackend(newChar).then(resList => {
                            if (resList && resList[0]) {
                                const realPh = resList[0];
                                pinyinCache.set(newChar, realPh);
                                if (textInput.value.trim() === newChar) {
                                    phonemeInput.value = realPh;
                                    node.soulx_modified_cells.set(key, { text: newChar, phoneme: realPh });
                                    cell.style.borderColor = "#10b981";
                                    cell.style.background = "#122a27";
                                    syncToNodeWidget();
                                }
                            }
                        });
                    }
                }
                node.soulx_modified_cells.set(key, { text: newChar || "<SP>", phoneme: newPh });
                cell.style.borderColor = "#10b981";
                cell.style.background = "#122a27";
                syncToNodeWidget();
            };
            // 改拼音事件
            phonemeInput.oninput = (e) => {
                const newPh = e.target.value.trim();
                const curTxt = textInput.value.trim() || "<SP>";
                node.soulx_modified_cells.set(key, { text: curTxt, phoneme: newPh });
                cell.style.borderColor = "#10b981";
                cell.style.background = "#122a27";
                syncToNodeWidget();
            };
            cell.appendChild(textInput);
            cell.appendChild(phonemeInput);
            // 底部元数据标注：时长 + 音高
            const metaInfo = document.createElement("div");
            metaInfo.textContent = `${dur} | ${pitch}`;
            metaInfo.style.cssText = `font-size: 8px; color: #475569; text-align: center; white-space: nowrap;`;
            cell.appendChild(metaInfo);
            gridContainer.appendChild(cell);
        }
        // 更新状态栏
        const totalModified = node.soulx_modified_cells.size;
        statusBar.innerHTML = `
            <span>字数: ${textTokens.length}</span>
            <span style="color:${totalModified > 0 ? '#34d399' : '#94a3b8'}; font-weight:bold;">
                ${totalModified > 0 ? `已纠错: ${totalModified} 处` : "与原谱一致"}
            </span>
        `;
    }
    // 3. 应用 AI 补丁 (方案 A)
    async function applyAIPatch(jsonText) {
        if (!jsonText || !jsonText.trim()) return;
        try {
            let clean = jsonText.trim();
            if (clean.startsWith("```json")) clean = clean.slice(7);
            if (clean.startsWith("```")) clean = clean.slice(3);
            if (clean.endsWith("```")) clean = clean.slice(0, -3);

            const patchList = JSON.parse(clean.trim());
            if (!Array.isArray(patchList)) return;

            // 提取所有没有拼音的汉字，批量向后端 pypinyin 查音
            const missingPinyinChars = [];
            for (let p of patchList) {
                if (p.new_text && !p.new_phoneme && autoPinyinCheckbox.checked && !pinyinCache.has(p.new_text)) {
                    missingPinyinChars.push(p.new_text);
                }
            }

            if (missingPinyinChars.length > 0) {
                const batchRes = await requestPinyinFromBackend(missingPinyinChars.join(" "));
                for (let i = 0; i < missingPinyinChars.length; i++) {
                    if (batchRes && batchRes[i]) {
                        pinyinCache.set(missingPinyinChars[i], batchRes[i]);
                    }
                }
            }

            let applied = 0;
            for (let p of patchList) {
                const sIdx = p.segment ?? node.soulx_current_seg_idx;
                const tIdx = p.index;
                const newTxt = p.new_text;
                let newPh = p.new_phoneme;

                if (tIdx !== undefined && newTxt) {
                    if (!newPh && autoPinyinCheckbox.checked) {
                        newPh = quickPinyin(newTxt);
                    }
                    node.soulx_modified_cells.set(`${sIdx}_${tIdx}`, {
                        text: newTxt,
                        phoneme: newPh || quickPinyin(newTxt)
                    });
                    applied++;
                }
            }

            syncToNodeWidget();
            renderGrid();
            alert(`🎉 成功应用 AI 纠错补丁！共更新了 ${applied} 处字音。`);
        } catch (err) {
            alert(`❌ 补丁 JSON 格式解析失败: ${err.message}`);
        }
    }

    // 4. 复制 AI 纠错 Prompt (带绝对索引表)
    copyPromptBtn.onclick = () => {
        if (!node.soulx_segments || node.soulx_segments.length === 0) {
            alert("暂无数据可复制！");
            return;
        }

        const lines = [
            "【SoulX-Singer 歌词纠错任务 (方案 A: 精准索引对齐)】",
            "请对比以下识别结果与歌曲的标准歌词，找出所有错别字，严格只输出 JSON 补丁列表，格式如下：",
            "```json",
            "[",
            '  {"segment": 0, "index": 14, "old": "梅", "new_text": "玫", "new_phoneme": "zh_mei2"},',
            '  {"segment": 0, "index": 15, "old": "规", "new_text": "瑰", "new_phoneme": "zh_gui1"}',
            "]",
            "```",
            "【当前各段识别详情 (含绝对索引)】:"
        ];

        node.soulx_segments.forEach((seg, sIdx) => {
            const tTokens = seg.raw_text_tokens;
            const pTokens = seg.raw_phoneme_tokens;
            const timeStr = seg.time ? `${seg.time[0] / 1000}s - ${seg.time[1] / 1000}s` : "";
            lines.push(`\n--- Segment ${sIdx} (${timeStr}, 共 ${tTokens.length} 字) ---`);

            let row = [];
            for (let i = 0; i < tTokens.length; i++) {
                row.push(`[${i}:${tTokens[i]}(${pTokens[i]})]`);
                if (row.length === 6 || i === tTokens.length - 1) {
                    lines.push(row.join(" "));
                    row = [];
                }
            }
        });

        navigator.clipboard.writeText(lines.join("\n")).then(() => {
            const orig = copyPromptBtn.textContent;
            copyPromptBtn.textContent = "✅ 已复制";
            setTimeout(() => copyPromptBtn.textContent = orig, 1800);
        });
    };

    // 5. 载入并解析数据
    node.soulx_load_metadata = function (meta, clearModifications = false) {
        if (!meta) return;
        if (clearModifications) {
            node.soulx_modified_cells.clear();
        }
        let data = meta;
        if (typeof data === "string") {
            try { data = JSON.parse(data); } catch (e) { return; }
        }
        const segList = Array.isArray(data) ? data : [data];
        node.soulx_segments = segList.map(s => ({
            ...s,
            raw_text_tokens: (s.text || "").split(" "),
            raw_phoneme_tokens: (s.phoneme || "").split(" "),
            raw_duration_tokens: (s.duration || "").split(" "),
            raw_pitch_tokens: (s.note_pitch || "").split(" ")
        }));

        if (node.soulx_current_seg_idx >= node.soulx_segments.length || clearModifications) {
            node.soulx_current_seg_idx = 0;
        }

        // 更新段落下拉列表
        segSelect.innerHTML = "";
        node.soulx_segments.forEach((seg, idx) => {
            const opt = document.createElement("option");
            opt.value = idx;
            const timeStr = seg.time ? `${(seg.time[0] / 1000).toFixed(1)}s-${(seg.time[1] / 1000).toFixed(1)}s` : "";
            opt.textContent = `段落 ${idx} (${timeStr}, ${seg.raw_text_tokens.length}字)`;
            segSelect.appendChild(opt);
        });
        segSelect.value = node.soulx_current_seg_idx;

        renderGrid();
    };

    node.soulx_refresh = function () {
        renderGrid();
    };

    // 自动监听 UI 视口物理尺寸变化：防抖处理，用户连续拉伸节点时不打断拖动，拉伸停顿 120ms 后平滑更新音轨刻度
    if (typeof ResizeObserver !== "undefined" && !node._soulx_resize_observer) {
        node._soulx_resize_observer = new ResizeObserver((entries) => {
            if (node.soulx_mode === "advanced") {
                let curHeight = 0;
                if (entries && entries[0] && entries[0].contentRect) {
                    curHeight = Math.round(entries[0].contentRect.height);
                } else {
                    curHeight = gridContainer.clientHeight;
                }
                // 仅在垂直可用高度发生超过 8px 变化时才需要重绘纵轴，横向拉宽或细微抖动直接忽略
                const prevH = node._soulx_last_rendered_h || 0;
                if (Math.abs(curHeight - prevH) <= 8) {
                    return;
                }
                if (node._soulx_resize_timer) clearTimeout(node._soulx_resize_timer);
                node._soulx_resize_timer = setTimeout(() => {
                    node._soulx_resize_timer = null;
                    node._soulx_last_rendered_h = gridContainer.clientHeight;
                    renderGrid();
                }, 120);
            }
        });
        node._soulx_resize_observer.observe(gridContainer);
    }

    // 初始渲染一次
    renderGrid();
}

// 后端 soulx_editor_data_update WebSocket 推送已收敛至各节点按 request_id 精确作用域监听与释放

// ================= 📐 正比例分辨率选择器前端 UI (Aspect Ratio Table UI) =================
function setupAspectRatioTableUI(node) {
    node.properties = node.properties || {};
    node.properties.cached_resolutions = node.properties.cached_resolutions || [];
    node.properties.selected_res = node.properties.selected_res || null;

    // 隐藏内部专属参数 selected_resolution，确保其在前端完全不可见（纯变量通道）
    const hideSelectedResolutionWidget = () => {
        if (!node.widgets) return;
        const resWidget = node.widgets.find(w => w.name === "selected_resolution");
        if (resWidget) {
            resWidget.type = "hidden";
            resWidget.computeSize = () => [0, -4];
            if (resWidget.element) {
                resWidget.element.style.display = "none";
            }
        }
    };
    hideSelectedResolutionWidget();

    // 1. 创建双层 UI 容器（外层透明无边框 wrapper 对齐 VideoClipLoader / 模板文本框）
    const panelWrapper = document.createElement("div");
    panelWrapper.style.cssText = "width:100%; display:flex; flex-direction:column; box-sizing:border-box;";

    const container = document.createElement("div");
    container.style.cssText = "display:flex; flex-direction:column; gap:8px; width:100%; flex:1; min-height:0; box-sizing:border-box; padding:6px; font-family:sans-serif; user-select:none; overflow:hidden;";
    panelWrapper.appendChild(container);

    // 2. 状态信息栏与更新按钮栏
    const headerBar = document.createElement("div");
    headerBar.style.cssText = "display:flex; justify-content:space-between; align-items:center; flex-shrink:0; background:#0f172a; padding:6px 10px; border-radius:6px; border:1px solid #1e293b; font-size:12px; color:#cbd5e1;";

    const infoSpan = document.createElement("span");
    infoSpan.style.cssText = "font-family:monospace; color:#38bdf8;";
    infoSpan.textContent = "请点击右侧更新分辨率";

    const updateBtn = document.createElement("button");
    updateBtn.textContent = "⚡ 更新分辨率";
    updateBtn.style.cssText = "padding:5px 12px; background:linear-gradient(135deg, #0284c7 0%, #2563eb 100%); border:1px solid #60a5fa; border-radius:5px; color:white; font-size:12px; font-weight:bold; cursor:pointer; transition:all 0.2s;";

    headerBar.appendChild(infoSpan);
    headerBar.appendChild(updateBtn);
    container.appendChild(headerBar);

    // 5. 列表滚动区域（取消 240px 高度上限，随节点高度自由拉伸）
    const listContainer = document.createElement("div");
    listContainer.style.cssText = "display:flex; flex-direction:column; gap:4px; flex:1; min-height:0; overflow-y:auto; overflow-x:hidden; background:#0b0f19; border:1px solid #1e293b; border-radius:6px; padding:4px; box-sizing:border-box;";
    container.appendChild(listContainer);

    // 自定义美化滚动条与高亮样式
    const styleEl = document.createElement("style");
    styleEl.textContent = `
        .ar-res-item {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 6px 10px;
            background: #131d31;
            border: 1px solid #1e293b;
            border-radius: 5px;
            color: #e2e8f0;
            font-size: 12px;
            cursor: pointer;
            transition: all 0.15s ease-in-out;
        }
        .ar-res-item:hover {
            background: #1e293b;
            border-color: #38bdf8;
            transform: translateX(2px);
        }
        .ar-res-item.selected {
            background: linear-gradient(90deg, #1e3a8a 0%, #1e40af 100%);
            border: 1px solid #60a5fa;
            color: #ffffff;
            box-shadow: 0 0 10px rgba(59, 130, 246, 0.4);
            font-weight: bold;
        }
        .ar-res-item.selected .ar-badge {
            background: #3b82f6;
            color: #ffffff;
        }
        .ar-badge {
            background: #1e293b;
            padding: 2px 6px;
            border-radius: 4px;
            font-size: 11px;
            color: #94a3b8;
            font-family: monospace;
        }
    `;
    container.appendChild(styleEl);

    // 6. 刷新渲染列表逻辑（完全根据后端推送或持久化的 cached_resolutions 渲染）
    function renderList() {
        listContainer.innerHTML = "";
        let list = node.properties.cached_resolutions || [];

        const resWidget = node.widgets?.find(w => w.name === "selected_resolution");
        // 若从工作流恢复或已有内部纯变量，优先与 properties 同步
        const selW = node.properties.selected_res?.width;
        const selH = node.properties.selected_res?.height;
        if ((!selW || !selH) && resWidget && typeof resWidget.value === "string" && resWidget.value.includes("x")) {
            const parts = resWidget.value.toLowerCase().split("x");
            const rw = parseInt(parts[0], 10);
            const rh = parseInt(parts[1], 10);
            if (rw > 0 && rh > 0) {
                node.properties.selected_res = { width: rw, height: rh };
            }
        }

        if (list.length === 0) {
            const emptyEl = document.createElement("div");
            emptyEl.style.cssText = "text-align:center; padding:24px 10px; color:#64748b; font-size:12px;";
            emptyEl.textContent = "暂无分辨率列表，请设置参数后点击上方「⚡ 更新分辨率」";
            listContainer.appendChild(emptyEl);
            infoSpan.textContent = "未生成列表";
            return;
        }

        // 若当前尚无选中项，仅在首次有列表时初始化为第一项
        const curW = node.properties.selected_res?.width;
        const curH = node.properties.selected_res?.height;
        let matched = list.some(item => item.width === curW && item.height === curH);
        if (!matched && (!curW || !curH) && list.length > 0) {
            node.properties.selected_res = { width: list[0].width, height: list[0].height };
            if (resWidget) {
                resWidget.value = `${list[0].width}x${list[0].height}`;
            }
            syncSelectionToBackend(list[0].width, list[0].height);
        } else if (node.properties.selected_res && resWidget && !resWidget.value) {
            resWidget.value = `${node.properties.selected_res.width}x${node.properties.selected_res.height}`;
        }

        const activeW = node.properties.selected_res?.width;
        const activeH = node.properties.selected_res?.height;

        infoSpan.textContent = `共 ${list.length} 个比例分辨率`;

        list.forEach((item) => {
            const isSelected = (item.width === activeW && item.height === activeH);
            const row = document.createElement("div");
            row.className = `ar-res-item ${isSelected ? "selected" : ""}`;

            const leftSpan = document.createElement("span");
            leftSpan.style.cssText = "display:flex; align-items:center; gap:6px; font-family:monospace;";
            leftSpan.innerHTML = `<span>${isSelected ? "🔘" : "⚪"}</span><span>${item.width} × ${item.height}</span>`;

            const rightSpan = document.createElement("span");
            rightSpan.className = "ar-badge";
            rightSpan.textContent = `${item.mp.toFixed(2)} MP`;

            row.appendChild(leftSpan);
            row.appendChild(rightSpan);

            row.onclick = () => {
                selectResolution(item.width, item.height);
            };

            listContainer.appendChild(row);
        });
    }

    // 7. 同步选中分辨率到服务端
    function syncSelectionToBackend(w, h) {
        if (!node.id || !w || !h) return;
        try {
            fetch("/tools_test/aspect_ratio/select", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    node_id: String(node.id),
                    width: w,
                    height: h
                })
            }).catch(() => { });
        } catch (e) { }
    }

    // 8. 选中条目并持久化存储
    function selectResolution(w, h) {
        node.properties.selected_res = { width: w, height: h };
        const resWidget = node.widgets?.find(w => w.name === "selected_resolution");
        if (resWidget) {
            resWidget.value = `${w}x${h}`;
        }
        syncSelectionToBackend(w, h);
        renderList();
        node.graph?.setDirtyCanvas(true, true);
    }

    // 9. 加载数据（由后端回传或 WebSocket 触发）
    function resetButton() {
        if (!updateBtn) return;
        updateBtn.disabled = false;
        updateBtn.innerHTML = "⚡ 更新分辨率";
        updateBtn.style.background = "linear-gradient(135deg, #0284c7 0%, #2563eb 100%)";
        updateBtn.style.borderColor = "#60a5fa";
    }
    node.reset_aspect_ratio_update_btn = resetButton;

    node.aspect_ratio_table_load_data = function (data) {
        if (!data) return;
        const resWidget = node.widgets?.find(w => w.name === "selected_resolution");
        if (Array.isArray(data.resolutions)) {
            node.properties.cached_resolutions = data.resolutions;
            if (data.resolutions.length > 0) {
                // 校验当前选中项是否依然在新的候选列表中
                const curW = node.properties.selected_res?.width;
                const curH = node.properties.selected_res?.height;
                const stillExists = data.resolutions.some(item => item.width === curW && item.height === curH);
                if (!stillExists) {
                    // 如果原选中项不在新列表中，重置为推荐项或第一项并同步后端
                    const newW = data.selected_width || data.resolutions[0].width;
                    const newH = data.selected_height || data.resolutions[0].height;
                    node.properties.selected_res = { width: newW, height: newH };
                    if (resWidget) {
                        resWidget.value = `${newW}x${newH}`;
                    }
                    syncSelectionToBackend(newW, newH);
                }
            }
        }
        renderList();
        node.graph?.setDirtyCanvas(true, true);
        resetButton();
    };

    node.aspect_ratio_table_refresh = () => {
        hideSelectedResolutionWidget();
        renderList();
        resetButton();
    };

    // 10. 更新按钮点击事件（走官方 app.queuePrompt + queueNodeIds 局部执行 + 发送阶段一次性令牌注入 + PromptServer WebSocket 定向通道自收刷新）
    updateBtn.onclick = async () => {
        if (updateBtn.disabled) return;
        updateBtn.disabled = true;
        updateBtn.innerHTML = "<span>⏳ 计算中...</span>";
        updateBtn.style.background = "#374151";
        updateBtn.style.borderColor = "#6b7280";

        // 若用户刚在节点输入数字且光标尚未移出，先主动失焦并等待一帧确保新参数已写入控件
        try {
            const activeEl = document.activeElement;
            if (activeEl && activeEl !== updateBtn && typeof activeEl.blur === "function") {
                activeEl.blur();
            }
        } catch (e) { }
        await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 35)));

        const requestId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        node._ar_active_req_id = requestId;

        // 标记主动点击触发更新
        node.properties = node.properties || {};
        node.properties.force_update_resolutions = true;

        let safetyTimer = null;
        let finished = false;
        let sentPromptId = null;
        let pendingTask = null;

        const targetId = String(node.id);
        const matchNodeId = (id) => {
            if (id == null) return false;
            const s = String(id);
            return s === targetId || s.endsWith(`:${targetId}`);
        };

        const cleanup = () => {
            if (safetyTimer) {
                clearTimeout(safetyTimer);
                safetyTimer = null;
            }
            if (pendingTask) {
                const queue = getToolsTestPendingQueue();
                const idx = queue.indexOf(pendingTask);
                if (idx !== -1) {
                    queue.splice(idx, 1);
                }
                pendingTask = null;
            }
            if (typeof api !== "undefined" && api.removeEventListener) {
                api.removeEventListener("tools_test_aspect_ratio_update", wsHandler);
                api.removeEventListener("executed", executeHandler);
                api.removeEventListener("execution_error", errorHandler);
                api.removeEventListener("execution_interrupted", errorHandler);
            }
        };

        const onFinish = (clearForceFlag = true) => {
            if (finished) return;
            finished = true;
            cleanup();
            resetButton();
            if (node._ar_active_req_id === requestId) {
                node._ar_active_req_id = null;
            }
            if (clearForceFlag && node.properties) {
                node.properties.force_update_resolutions = false;
            }
        };

        const applyUpdateData = (data) => {
            if (!data) return;
            const reqId = data.request_id ? String(data.request_id) : requestId;
            if (node._ar_last_applied_req_id === reqId) return;
            node._ar_last_applied_req_id = reqId;
            if (node.aspect_ratio_table_load_data) {
                node.aspect_ratio_table_load_data(data);
            }
            onFinish(true);
        };

        const wsHandler = (e) => {
            const detail = e.detail;
            if (!detail) return;
            const matchByReq = Boolean(detail.request_id && String(detail.request_id) === requestId);
            const matchByNode = detail.node_id != null && matchNodeId(detail.node_id) && node._ar_active_req_id === requestId;
            if (!matchByReq && !matchByNode) return;
            if (detail.resolution_data) {
                applyUpdateData(detail.resolution_data);
            }
        };

        const executeHandler = (e) => {
            const detail = e.detail;
            if (!detail) return;
            if (pendingTask && !pendingTask.dispatched) return;
            if (sentPromptId && detail.prompt_id && String(detail.prompt_id) !== sentPromptId) return;
            if (matchNodeId(detail.node) || matchNodeId(detail.display_node)) {
                const msgData = detail.output?.resolution_data?.[0];
                if (msgData) {
                    applyUpdateData(msgData);
                }
            }
        };

        const errorHandler = (e) => {
            const detail = e.detail;
            if (pendingTask && !pendingTask.dispatched) return;
            if (sentPromptId && detail?.prompt_id && String(detail.prompt_id) !== sentPromptId) {
                return;
            }
            if (e.type === "execution_error" && detail?.node_id && !matchNodeId(detail.node_id)) {
                // 上游节点报错同样需要中止等待
            }
            console.error("[AspectRatioTableResolutionSelector] 执行中断或异常:", detail);
            onFinish(true);
        };

        // 兜底安全定时器（上游包含视频/图像节点时可能耗时较长）
        safetyTimer = setTimeout(() => {
            onFinish(true);
        }, 30000);

        try {
            if (typeof app?.queuePrompt !== "function" || !ensureToolsTestApiHook()) {
                throw new Error("官方队列接口不可用");
            }

            if (typeof api !== "undefined" && api.addEventListener) {
                api.addEventListener("tools_test_aspect_ratio_update", wsHandler);
                api.addEventListener("executed", executeHandler);
                api.addEventListener("execution_error", errorHandler);
                api.addEventListener("execution_interrupted", errorHandler);
            }

            const p = await app.graphToPrompt();
            const oldOutput = p?.output || {};
            const targetKey = oldOutput[targetId]
                ? targetId
                : Object.keys(oldOutput).find((k) => k === targetId || k.endsWith(`:${targetId}`));

            if (!targetKey) {
                throw new Error("未在当前工作流中找到目标节点");
            }

            const baseSel = node.properties?.selected_res
                ? `${node.properties.selected_res.width}x${node.properties.selected_res.height}`
                : "";

            pendingTask = {
                targetKey,
                consumed: false,
                dispatched: false,
                patchInputs: (inputs) => ({
                    ...inputs,
                    selected_resolution: `${baseSel}#__FORCE_UPDATE__:${requestId}`
                }),
                onSubmitted: (resJson) => {
                    if (resJson?.prompt_id) {
                        sentPromptId = String(resJson.prompt_id);
                    }
                    if (resJson?.node_errors && Object.keys(resJson.node_errors).length > 0) {
                        console.error("[AspectRatioTableResolutionSelector] 节点校验错误:", resJson.node_errors);
                        onFinish(true);
                    }
                },
                onError: (err) => {
                    console.error("[AspectRatioTableResolutionSelector] 更新分辨率请求失败:", err);
                    onFinish(true);
                },
            };
            getToolsTestPendingQueue().push(pendingTask);

            let queuedAccepted = false;
            const queueingListener = () => {
                queuedAccepted = true;
            };
            api?.addEventListener?.("promptQueueing", queueingListener, { once: true });
            let ok = false;
            try {
                ok = await app.queuePrompt(0, 1, { queueNodeIds: [targetKey] });
            } finally {
                api?.removeEventListener?.("promptQueueing", queueingListener);
            }

            if (!finished && pendingTask && !pendingTask.dispatched && !queuedAccepted && !ok) {
                throw new Error("排队请求被前端拦截或未入队");
            }
        } catch (e) {
            console.error("更新分辨率请求失败:", e);
            onFinish(true);
        }
    };

    // 12. 挂载到 ComfyUI 节点 DOM 并对齐 VideoClipLoader / 模板文本框的防收缩高度锁定
    const AR_DEFAULT_WIDTH = 350;
    const AR_DEFAULT_HEIGHT = 440;
    const AR_MIN_PANEL_HEIGHT = 180;
    const AR_BOTTOM_MARGIN = 16;

    let arDomWidget = null;
    let arLastDrawLayoutKey = "";
    let arLastPanelLayoutKey = "";
    let arIsApplyingStyle = false;
    let arAppliedPanelH = 0;

    function getArSafePanelGeometry(yCandidate, ignoreCachedY = false) {
        const nodeW = (node && node.size && node.size[0]) ? node.size[0] : AR_DEFAULT_WIDTH;
        const nodeH = (node && node.size && node.size[1]) ? node.size[1] : AR_DEFAULT_HEIGHT;
        const dw = arDomWidget;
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

        const availH = Math.max(AR_MIN_PANEL_HEIGHT, Math.floor(nodeH - realTopY - AR_BOTTOM_MARGIN));
        return { safeTopY: realTopY, availH, nodeW };
    }

    function applyArLockedPanelHeight(availH) {
        const hStr = `${availH}px`;
        const minStr = `${AR_MIN_PANEL_HEIGHT}px`;
        arAppliedPanelH = availH;
        if (
            panelWrapper.style.height === hStr &&
            panelWrapper.style.maxHeight === hStr &&
            panelWrapper.style.minHeight === minStr
        ) {
            return false;
        }
        arIsApplyingStyle = true;
        try {
            panelWrapper.style.setProperty("height", hStr, "important");
            panelWrapper.style.setProperty("max-height", hStr, "important");
            panelWrapper.style.setProperty("min-height", minStr, "important");
        } finally {
            arIsApplyingStyle = false;
        }
        return true;
    }

    const arStyleGuardObserver = (typeof MutationObserver !== "undefined")
        ? new MutationObserver(() => {
            if (arIsApplyingStyle) return;
            if (arAppliedPanelH >= AR_MIN_PANEL_HEIGHT) {
                applyArLockedPanelHeight(arAppliedPanelH);
            }
        })
        : null;
    if (arStyleGuardObserver) {
        arStyleGuardObserver.observe(panelWrapper, { attributes: true, attributeFilter: ["style"] });
    }

    function updateArPanelDimensions(forceUpdate = false) {
        if (!node || !node.size) return;
        const { availH, nodeW } = getArSafePanelGeometry();
        const hStr = `${availH}px`;
        const minStr = `${AR_MIN_PANEL_HEIGHT}px`;
        const styleDrifted = (
            panelWrapper.style.height !== hStr ||
            panelWrapper.style.maxHeight !== hStr ||
            panelWrapper.style.minHeight !== minStr
        );
        const layoutKey = `${availH}_${nodeW}`;
        if (!forceUpdate && !styleDrifted && layoutKey === arLastPanelLayoutKey) {
            return;
        }
        arLastPanelLayoutKey = layoutKey;
        applyArLockedPanelHeight(availH);
    }

    if (typeof node.addDOMWidget === "function") {
        arDomWidget = node.addDOMWidget("aspect_ratio_table_panel", "custom_ui", panelWrapper, {
            serialize: false,
            hideInPanel: true,
            getHeight() {
                return getArSafePanelGeometry().availH;
            },
            getMinHeight() {
                return AR_MIN_PANEL_HEIGHT;
            },
            getValue() {
                return "";
            },
            setValue() { }
        });

        applyArLockedPanelHeight(getArSafePanelGeometry().availH);
        arDomWidget.computeSize = () => [330, AR_MIN_PANEL_HEIGHT];

        const origDraw = arDomWidget.draw;
        arDomWidget.draw = function (ctx, targetNode, widgetWidth, y, widgetHeight) {
            const { safeTopY, availH } = getArSafePanelGeometry(y);
            if (origDraw) {
                origDraw.call(this, ctx, targetNode, widgetWidth, safeTopY, availH);
            }
            const hStr = `${availH}px`;
            const minStr = `${AR_MIN_PANEL_HEIGHT}px`;
            const styleDrifted = (
                panelWrapper.style.height !== hStr ||
                panelWrapper.style.maxHeight !== hStr ||
                panelWrapper.style.minHeight !== minStr
            );
            const drawKey = `${safeTopY}_${node.size?.[0] || 0}_${node.size?.[1] || 0}`;
            if (styleDrifted || drawKey !== arLastDrawLayoutKey) {
                arLastDrawLayoutKey = drawKey;
                updateArPanelDimensions(styleDrifted);
            }
        };

        chainCallback(node, "onSelected", function () {
            arLastDrawLayoutKey = "";
            updateArPanelDimensions(true);
            requestAnimationFrame(() => updateArPanelDimensions(true));
        });

        chainCallback(node, "onDeselected", function () {
            arLastDrawLayoutKey = "";
            updateArPanelDimensions(true);
            requestAnimationFrame(() => updateArPanelDimensions(true));
        });

        chainCallback(node, "onResize", function (size) {
            if (size) {
                size[0] = Math.max(size[0], 330);
                size[1] = Math.max(size[1], 320);
            }
            arLastDrawLayoutKey = "";
            updateArPanelDimensions(true);
        });

        chainCallback(node, "onRemoved", function () {
            arStyleGuardObserver?.disconnect();
        });
    }

    // 默认执行初次渲染（恢复已持久化保存的数据）
    renderList();

    // 调整节点默认尺寸并同步底部框高度
    setTimeout(() => {
        if (node.size) {
            const nextW = Math.max(node.size[0], AR_DEFAULT_WIDTH);
            const nextH = Math.max(node.size[1], AR_DEFAULT_HEIGHT);
            if (nextW !== node.size[0] || nextH !== node.size[1]) {
                node.size[0] = nextW;
                node.size[1] = nextH;
                if (typeof node.setSize === "function") {
                    node.setSize([nextW, nextH]);
                }
            }
            arLastDrawLayoutKey = "";
            updateArPanelDimensions(true);
            node.graph?.setDirtyCanvas(true, true);
        }
    }, 60);
}
