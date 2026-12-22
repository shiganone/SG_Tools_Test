import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

// ==============================================================================
// 0. 安全链式回调挂接（防止污染或覆盖 ComfyUI 原生回调）
// ==============================================================================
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

const VCL_PENDING_QUEUE_KEY = "__vclVideoClipPendingQueuePrompts";
const VCL_API_HOOK_KEY = "__vclVideoClipApiHookInstalled";

function getVclPendingQueue() {
    if (!window[VCL_PENDING_QUEUE_KEY]) {
        window[VCL_PENDING_QUEUE_KEY] = [];
    }
    return window[VCL_PENDING_QUEUE_KEY];
}

function ensureVclApiHook() {
    if (typeof api === "undefined" || !api || typeof api.queuePrompt !== "function") {
        return false;
    }
    if (api[VCL_API_HOOK_KEY]) {
        return true;
    }

    const origApiQueuePrompt = api.queuePrompt;
    api.queuePrompt = async function (index, prompt, ...args) {
        const queue = getVclPendingQueue();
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
            if (currentNodeOut && currentNodeOut.inputs) {
                let curClip = currentNodeOut.inputs.clip_data || "{}";
                let clipObj = {};
                try {
                    clipObj = typeof curClip === "string" ? JSON.parse(curClip) : (curClip || {});
                } catch (err) {
                    clipObj = {};
                }
                clipObj = {
                    ...clipObj,
                    __force_fetch__: Date.now(),
                    __force_fetch_req_id__: matchedTask.requestId
                };
                nextPrompt = {
                    ...prompt,
                    output: {
                        ...prompt.output,
                        [targetKey]: {
                            ...currentNodeOut,
                            inputs: {
                                ...currentNodeOut.inputs,
                                clip_data: JSON.stringify(clipObj)
                            }
                        }
                    }
                };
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

    api[VCL_API_HOOK_KEY] = true;
    return true;
}

// 统一强鲁棒指针拖拽绑定（使用指针捕获 + 捕获阶段全局监听 + 失焦/取消/按键状态兜底，确保拖出边界或窗口外松手必定释放）
function bindRobustPointerDrag(captureEl, downEvent, handlers) {
    const { onMove, onEnd } = handlers || {};
    if (!downEvent) return () => { };
    if (downEvent.pointerType !== "touch" && downEvent.button !== 0) return () => { };

    const activePointerId = downEvent.pointerId;
    const isTouch = downEvent.pointerType === "touch";
    let finished = false;

    if (captureEl && activePointerId !== undefined) {
        try {
            captureEl.setPointerCapture?.(activePointerId);
        } catch (_) { }
    }

    const cleanup = (isCancel, endEvent) => {
        if (finished) return;
        finished = true;

        window.removeEventListener("pointermove", handlePointerMove, true);
        window.removeEventListener("pointerup", handlePointerUp, true);
        window.removeEventListener("pointercancel", handlePointerCancel, true);
        window.removeEventListener("mouseup", handleMouseUp, true);
        window.removeEventListener("blur", handleWindowBlur, false);
        if (captureEl) {
            captureEl.removeEventListener("lostpointercapture", handleLostPointerCapture);
            if (activePointerId !== undefined && captureEl.isConnected) {
                try {
                    if (captureEl.hasPointerCapture?.(activePointerId)) {
                        captureEl.releasePointerCapture(activePointerId);
                    }
                } catch (_) { }
            }
        }

        onEnd?.(endEvent, { isCancel: !!isCancel });
    };

    const handlePointerMove = (ev) => {
        if (finished) return;
        if (activePointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== activePointerId) {
            return;
        }
        if (!isTouch && typeof ev.buttons === "number" && (ev.buttons & 1) === 0) {
            cleanup(false, ev);
            return;
        }
        onMove?.(ev);
    };

    const handlePointerUp = (ev) => {
        if (activePointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== activePointerId) {
            return;
        }
        cleanup(false, ev);
    };

    const handlePointerCancel = (ev) => {
        if (activePointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== activePointerId) {
            return;
        }
        cleanup(true, ev);
    };

    const handleMouseUp = (ev) => {
        if (isTouch) return;
        if (ev.button === 0 || (typeof ev.buttons === "number" && (ev.buttons & 1) === 0)) {
            cleanup(false, ev);
        }
    };

    const handleWindowBlur = () => {
        cleanup(true, null);
    };

    const handleLostPointerCapture = (ev) => {
        if (activePointerId !== undefined && ev.pointerId !== undefined && ev.pointerId !== activePointerId) {
            return;
        }
        // 若元素因局部重绘被从 DOM 卸载，交由 window 捕获阶段监听继续完成拖拽
        if (captureEl && !captureEl.isConnected) {
            return;
        }
        cleanup(false, ev);
    };

    window.addEventListener("pointermove", handlePointerMove, true);
    window.addEventListener("pointerup", handlePointerUp, true);
    window.addEventListener("pointercancel", handlePointerCancel, true);
    window.addEventListener("mouseup", handleMouseUp, true);
    window.addEventListener("blur", handleWindowBlur, false);
    if (captureEl) {
        captureEl.addEventListener("lostpointercapture", handleLostPointerCapture);
    }

    return cleanup;
}

// ==============================================================================
// 0.1 基础配置骨架生成器（前端纯净默认值，消除 undefined 与补齐缺失字段）
// ==============================================================================
function getDefaultClipConfig() {
    return {
        video_path: "",
        size_mode: "输出尺寸为主",
        output_width: 0,
        output_height: 0,
        crop_ratio_w: 1,
        crop_ratio_h: 1,
        output_multiple: 8,
        output_megapixels: 1.0,
        previewMegapixels: 0.5,
        align_mode: "最近",
        crop_x: 0,
        crop_y: 0,
        crop_w: 0,
        crop_h: 0,
        originalFps: 30.0,
        originalTotalFrames: 0,
        originalWidth: 0,
        originalHeight: 0,
        currentFps: 30.0,
        totalFrames: 0,
        appliedRuleA: 0,
        appliedRuleB: 1,
        appliedSyncOverlap: true,
        appliedCustomOverlapA: 0,
        appliedCustomOverlapB: 1,
        autoSegLength: 0,
        autoSegOverlap: 0,
        tailHandling: "pad_up",
        mergeShortTail: false,
        mergeShotOverlap: 0,
        shots: [],
        rawSegments: [],
        segments: []
    };
}

// ==============================================================================
// 0.2 裁切比例、倍数对齐与动态控件兼容查找工具
// ==============================================================================
function gcdInt(a, b) {
    let x = Math.max(1, Math.round(Math.abs(Number(a) || 1)));
    let y = Math.max(1, Math.round(Math.abs(Number(b) || 1)));
    while (y !== 0) {
        const t = x % y;
        x = y;
        y = t;
    }
    return Math.max(1, x);
}

function reduceAspectRatio(w, h) {
    const iw = Math.max(1, Math.round(Number(w) || 1));
    const ih = Math.max(1, Math.round(Number(h) || 1));
    const g = gcdInt(iw, ih);
    return [Math.max(1, Math.round(iw / g)), Math.max(1, Math.round(ih / g))];
}

function alignDimensionToMultiple(val, multiple, alignMode) {
    const m = Math.max(1, Math.round(Number(multiple) || 1));
    const lower = Math.floor(val / m) * m;
    const upper = Math.ceil(val / m) * m;
    let res;
    if (alignMode === "向上") {
        res = upper;
    } else if (alignMode === "向下") {
        res = lower;
    } else {
        res = (val - lower) <= (upper - val) ? lower : upper;
    }
    res = Math.max(m, Math.round(res));
    if (res % 2 !== 0) {
        res += 1;
    }
    return res;
}

function calcCropDrivenOutputSize(ratioW, ratioH, multiple, megapixels, alignMode = "最近") {
    const rw = Math.max(1, Number(ratioW) || 1);
    const rh = Math.max(1, Number(ratioH) || 1);
    const mp = Math.max(0.001, Number(megapixels) || 1.0);
    const totalPixels = mp * 1048576.0;
    const ratio = rw / rh;
    const idealW = Math.sqrt(totalPixels * ratio);
    const idealH = totalPixels / Math.max(1e-6, idealW);
    return {
        width: alignDimensionToMultiple(idealW, multiple, alignMode),
        height: alignDimensionToMultiple(idealH, multiple, alignMode)
    };
}

function fitCropBoxToRatio(curX, curY, curW, curH, origW, origH, ratio, expandToMax = false) {
    if (origW <= 0 || origH <= 0) {
        return { x: 0, y: 0, w: 0, h: 0 };
    }
    const safeRatio = Math.max(1e-4, Number(ratio) || (origW / Math.max(1, origH)));
    const useFull = expandToMax || curW <= 0 || curH <= 0;
    const baseW = useFull ? origW : Math.min(origW, Math.max(16, Math.round(curW)));

    let nw = baseW;
    let nh = Math.round(nw / safeRatio);
    if (nh > origH) {
        nh = origH;
        nw = Math.round(nh * safeRatio);
    }
    if (nw > origW) {
        nw = origW;
        nh = Math.round(nw / safeRatio);
    }

    const minW = Math.min(16, origW);
    const minH = Math.min(16, origH);
    nw = Math.max(minW, Math.min(origW, nw));
    nh = Math.max(minH, Math.min(origH, nh));

    const centerX = useFull ? (origW / 2) : ((Number(curX) || 0) + curW / 2);
    const centerY = useFull ? (origH / 2) : ((Number(curY) || 0) + curH / 2);
    const nx = Math.max(0, Math.min(origW - nw, Math.round(centerX - nw / 2)));
    const ny = Math.max(0, Math.min(origH - nh, Math.round(centerY - nh / 2)));
    return { x: nx, y: ny, w: nw, h: nh };
}

function computeEdgeHandleCropRect({
    edgeType,
    initX,
    initY,
    initW,
    initH,
    mouseX,
    mouseY,
    maxWidth,
    maxHeight,
    keepRatio = false,
    targetRatio = undefined
}) {
    const minW = Math.min(16, maxWidth);
    const minH = Math.min(16, maxHeight);
    const fixedR = initX + initW;
    const fixedB = initY + initH;

    if (!keepRatio) {
        if (edgeType === "t") {
            const ny = Math.max(0, Math.min(fixedB - minH, Math.round(mouseY)));
            return { x: initX, y: ny, w: initW, h: fixedB - ny };
        }
        if (edgeType === "b") {
            const nh = Math.max(minH, Math.min(maxHeight - initY, Math.round(mouseY - initY)));
            return { x: initX, y: initY, w: initW, h: nh };
        }
        if (edgeType === "l") {
            const nx = Math.max(0, Math.min(fixedR - minW, Math.round(mouseX)));
            return { x: nx, y: initY, w: fixedR - nx, h: initH };
        }
        const nw = Math.max(minW, Math.min(maxWidth - initX, Math.round(mouseX - initX)));
        return { x: initX, y: initY, w: nw, h: initH };
    }

    const ratio = Math.max(1e-4, Number(targetRatio) > 0 ? Number(targetRatio) : (initW / Math.max(1, initH)));
    const centerX = initX + initW / 2;
    const centerY = initY + initH / 2;

    if (edgeType === "t" || edgeType === "b") {
        const availH = edgeType === "t" ? fixedB : (maxHeight - initY);
        const maxSymW = Math.floor(Math.min(2 * centerX, 2 * (maxWidth - centerX)));
        const capMaxW = Math.max(minW, Math.min(maxWidth, maxSymW));
        const maxAllowedH = Math.max(1, Math.min(availH, capMaxW / ratio));
        const minAllowedH = Math.max(minH, minW / ratio);
        const effMinH = Math.min(minAllowedH, maxAllowedH);
        const rawH = edgeType === "t" ? (fixedB - mouseY) : (mouseY - initY);
        const targetH = Math.max(effMinH, Math.min(maxAllowedH, rawH));

        let newH = Math.max(minH, Math.min(availH, Math.round(targetH)));
        let newW = Math.round(newH * ratio);
        if (newW > capMaxW) {
            newW = capMaxW;
            newH = Math.max(minH, Math.min(availH, Math.round(newW / ratio)));
        }
        if (newW < minW) {
            newW = Math.min(capMaxW, minW);
        }
        const newX = Math.max(0, Math.min(maxWidth - newW, Math.round(centerX - newW / 2)));
        const newY = edgeType === "t" ? Math.max(0, fixedB - newH) : initY;
        return { x: newX, y: newY, w: newW, h: newH };
    }

    const availW = edgeType === "l" ? fixedR : (maxWidth - initX);
    const maxSymH = Math.floor(Math.min(2 * centerY, 2 * (maxHeight - centerY)));
    const capMaxH = Math.max(minH, Math.min(maxHeight, maxSymH));
    const maxAllowedW = Math.max(1, Math.min(availW, capMaxH * ratio));
    const minAllowedW = Math.max(minW, minH * ratio);
    const effMinW = Math.min(minAllowedW, maxAllowedW);
    const rawW = edgeType === "l" ? (fixedR - mouseX) : (mouseX - initX);
    const targetW = Math.max(effMinW, Math.min(maxAllowedW, rawW));

    let newW = Math.max(minW, Math.min(availW, Math.round(targetW)));
    let newH = Math.round(newW / ratio);
    if (newH > capMaxH) {
        newH = capMaxH;
        newW = Math.max(minW, Math.min(availW, Math.round(newH * ratio)));
    }
    if (newH < minH) {
        newH = Math.min(capMaxH, minH);
    }
    const newX = edgeType === "l" ? Math.max(0, fixedR - newW) : initX;
    const newY = Math.max(0, Math.min(maxHeight - newH, Math.round(centerY - newH / 2)));
    return { x: newX, y: newY, w: newW, h: newH };
}

function findVclWidget(node, name) {
    if (!node?.widgets || !name) return null;
    let w = node.widgets.find(item => item && item.name === name);
    if (w) return w;
    const suffix = `.${name}`;
    w = node.widgets.find(item => item && typeof item.name === "string" && item.name.endsWith(suffix));
    return w || null;
}

function findVclInput(node, name) {
    if (!node?.inputs || !name) return null;
    let inp = node.inputs.find(item => item && item.name === name);
    if (inp) return inp;
    const suffix = `.${name}`;
    inp = node.inputs.find(item => item && typeof item.name === "string" && item.name.endsWith(suffix));
    return inp || null;
}

function getVclSizeMode(node, cfg) {
    const modeW = findVclWidget(node, "size_mode");
    const raw = modeW?.value ?? cfg?.size_mode ?? "输出尺寸为主";
    if (raw === "裁切框为主" || raw === "完全自由" || raw === "输出尺寸为主") {
        return raw;
    }
    return "输出尺寸为主";
}

// ==============================================================================
// 1. 核心数学与对齐引擎：规则吸附、镜头内分段挤压吞并与链条咬合规范化
// ==============================================================================
function snapToRuleValue(val, a, b, minVal = 0) {
    const effA = Math.max(0, a);
    const effB = Math.max(1, b);
    if (val <= effA) {
        if (effA > 0 && val >= effA / 2) return Math.max(minVal, effA);
        return minVal;
    }
    const n = Math.round((val - effA) / effB);
    return Math.max(minVal, effA + Math.max(0, n) * effB);
}

function snapLengthToRule(len, rA, rB, minLen) {
    const actualMin = minLen ?? (rA > 0 ? rA : Math.max(1, rB));
    if (len <= rA) {
        if (rA > 0 && len >= rA / 2) return Math.max(actualMin, rA);
        return actualMin;
    }
    const n = Math.round((len - rA) / rB);
    return Math.max(actualMin, rA + Math.max(0, n) * rB);
}

function squeezeAndNormalizeShotSegments(shotStart, shotEnd, segList, rA, rB) {
    const minLen = rA > 0 ? rA : Math.max(1, rB);
    if (!segList || segList.length === 0) {
        return [{
            id: Date.now(),
            start: shotStart,
            offset: 0,
            length: Math.max(minLen, shotEnd - shotStart + 1),
            enabled: true
        }];
    }

    // 1. 规范化首段：首段重叠强制为 0，起点强制为 shotStart
    let workingList = segList.map((s, idx) => {
        if (idx === 0) {
            return { ...s, offset: 0, start: shotStart };
        }
        return { ...s, offset: Math.max(0, s.offset ?? 0) };
    });

    // 2. 头部吞并检查：若首段总长不足 minLen 且后续有分段，自动从头部吞掉首段，让下一段作为新首段
    while (workingList.length > 1) {
        const first = workingList[0];
        if (first.length < minLen) {
            workingList.shift();
            if (workingList.length > 0) {
                workingList[0] = { ...workingList[0], offset: 0, start: shotStart };
            }
        } else {
            break;
        }
    }

    // 3. 循环尾部挤压与吞并删除：
    // 若最后一个分段在当前镜头末尾剩余可用物理帧数 < minLen，直接从尾部吞并 (pop) 删除该分段
    while (workingList.length > 1) {
        let runningStart = shotStart;
        let lastActualStart = shotStart;

        for (let i = 0; i < workingList.length; i++) {
            const isFirst = i === 0;
            const isLast = i === workingList.length - 1;
            const seg = workingList[i];
            const thisStart = isFirst ? shotStart : runningStart;
            const effOverlap = isFirst ? 0 : Math.max(0, seg.offset ?? 0);
            const actualStart = Math.max(shotStart, thisStart - effOverlap);

            if (isLast) {
                lastActualStart = actualStart;
            } else {
                runningStart = actualStart + seg.length;
            }
        }

        const remainingTailSpace = shotEnd - lastActualStart + 1;
        if (remainingTailSpace < minLen) {
            workingList.pop();
        } else {
            break;
        }
    }

    // 4. 重新规范化整条链条的精确咬合点 (首尾相咬)
    let runningChainStart = shotStart;
    const normalized = workingList.map((seg, idx) => {
        const isFirst = idx === 0;
        const thisStart = isFirst ? shotStart : runningChainStart;
        const effOverlap = isFirst ? 0 : Math.max(0, seg.offset ?? 0);
        const actualStart = Math.max(shotStart, thisStart - effOverlap);
        runningChainStart = actualStart + seg.length;
        return {
            ...seg,
            start: thisStart,
            offset: effOverlap
        };
    });

    if (normalized.length === 0) {
        return [{
            id: Date.now(),
            start: shotStart,
            offset: 0,
            length: Math.max(minLen, shotEnd - shotStart + 1),
            enabled: true
        }];
    }

    return normalized;
}

function deriveShotsFromList(shotsList, totalFramesCount) {
    if (!Array.isArray(shotsList) || shotsList.length === 0 || totalFramesCount <= 0) {
        return [];
    }
    const sorted = [...shotsList].sort((a, b) => a.start - b.start);
    const valid = sorted.filter((shot, idx) => idx === 0 || (Number(shot?.start) || 0) < totalFramesCount);
    return valid.map((shot, idx) => {
        const isFirst = idx === 0;
        const nextShot = valid[idx + 1];
        const startVal = isFirst ? 0 : Math.max(0, Math.min(totalFramesCount - 1, shot.start));
        const endVal = nextShot
            ? Math.max(startVal, Math.min(totalFramesCount - 1, nextShot.start - 1))
            : Math.max(startVal, totalFramesCount - 1);
        return {
            id: shot.id,
            index: idx,
            start: startVal,
            end: endVal,
            enabled: shot.enabled !== false
        };
    });
}

function computeSegmentsFromState(derivedShots, rawSegsList, ruleA, ruleB, tailHandlingMode) {
    const result = [];
    let globalIndex = 0;
    let currentOutputNum = 0;
    const rA = Math.max(0, ruleA);
    const rB = Math.max(1, ruleB);

    derivedShots.forEach(shot => {
        const segsInShot = rawSegsList.filter(s => s.start >= shot.start && s.start <= shot.end);
        if (segsInShot.length === 0) return;

        let runningStart = shot.start;

        segsInShot.forEach((seg, idxInShot) => {
            const isFirstInShot = (idxInShot === 0);
            const isLastInShot = (idxInShot === segsInShot.length - 1);
            const thisStart = isFirstInShot ? shot.start : runningStart;
            const effectiveSegOverlap = isFirstInShot ? 0 : Math.max(0, seg.offset ?? 0);
            const actualStart = Math.max(shot.start, thisStart - effectiveSegOverlap);
            const theoreticalMaxLen = Math.max(1, shot.end - actualStart + 1);

            let paddedIdealLen = theoreticalMaxLen;
            if (theoreticalMaxLen <= rA) {
                paddedIdealLen = rA;
            } else {
                const n = Math.ceil((theoreticalMaxLen - rA) / rB);
                paddedIdealLen = rA + n * rB;
            }
            if (paddedIdealLen < theoreticalMaxLen) paddedIdealLen = theoreticalMaxLen;

            const minSegLen = rA > 0 ? rA : rB;
            const effectiveLength = isLastInShot
                ? (tailHandlingMode === "pad_up" ? paddedIdealLen : theoreticalMaxLen)
                : Math.max(minSegLen, seg.length || minSegLen);

            const validFramesCount = Math.min(effectiveLength, theoreticalMaxLen);
            const padFramesCount = (isLastInShot && tailHandlingMode === "pad_up" && effectiveLength > theoreticalMaxLen)
                ? (effectiveLength - theoreticalMaxLen)
                : 0;

            const actualEnd = Math.max(actualStart, Math.min(shot.end, actualStart + validFramesCount - 1));
            const vStart = isFirstInShot ? actualStart : thisStart;
            const vEnd = actualEnd;
            const effectiveRangeFrames = Math.max(0, vEnd - vStart + 1);

            const isShotActive = (shot.enabled !== false);
            const effectiveSegEnabled = isShotActive && (seg.enabled !== false);

            let outIdx = null;
            if (effectiveSegEnabled) {
                outIdx = currentOutputNum++;
            }

            result.push({
                id: seg.id,
                index: globalIndex++,
                shotIndex: shot.index,
                shotId: shot.id,
                start: thisStart,
                overlap: effectiveSegOverlap,
                length: effectiveLength,
                isFirstInShot,
                isLastInShot,
                actualStart,
                actualEnd,
                validRangeStart: vStart,
                validRangeEnd: vEnd,
                validLength: effectiveRangeFrames,
                padFrames: padFramesCount,
                maxAllowedLength: isLastInShot ? effectiveLength : Math.max(minSegLen, shot.end - actualStart + 1),
                enabled: effectiveSegEnabled,
                isShotEnabled: isShotActive,
                outputIndex: outIdx,
                text: (seg.text !== undefined && seg.text !== null) ? String(seg.text) : ""
            });

            runningStart = actualStart + effectiveLength;
        });
    });

    return result;
}

// ==============================================================================
// 2. 纯数值滑块输入框控件 (支持按住左右拖拽加减、单击打字编辑、方向键微调)
// ==============================================================================
function createDraggableNumberInput({
    value = 0,
    onChange = () => { },
    onCommit = () => { },
    min = undefined,
    max = undefined,
    step = 1,
    decimals = 0,
    baseA = undefined,
    allowZero = false,
    pixelsPerStep = 6,
    className = "",
    disabled = false,
    title = "",
    suffix = "",
    style = ""
}) {
    const effDecimals = Math.max(0, Math.round(Number(decimals) || 0));
    const formatDisplayVal = (v) => {
        if (effDecimals > 0) {
            return `${Number(Number(v).toFixed(effDecimals))}${suffix}`;
        }
        return `${v}${suffix}`;
    };
    const roundVal = (v) => {
        if (effDecimals > 0) {
            return Number(Number(v).toFixed(effDecimals));
        }
        return Math.round(Number(v) || 0);
    };

    const input = document.createElement("input");
    input.type = "text";
    input.readOnly = true;
    input.disabled = disabled;
    input.title = title || "按住左右拖拽调节数值，单击直接输入";
    input.value = formatDisplayVal(value);

    const defaultStyle = `
        box-sizing: border-box;
        height: 20px;
        width: 100%;
        text-align: center;
        font-size: 11px;
        font-family: monospace;
        font-weight: bold;
        border-radius: 3px;
        transition: border-color 0.15s, background-color 0.15s;
        outline: none;
        ${disabled ? "background:#181920; border:1px solid #2b2d38; color:#555a6d; cursor:not-allowed;" : "background:#1b1c23; border:1px solid #3e4152; color:#f3f4f6; cursor:ew-resize;"}
        ${style}
    `;
    input.style.cssText = defaultStyle;

    const effStep = effDecimals > 0 ? Math.max(Math.pow(10, -effDecimals), Number(step) || 0.001) : Math.max(1, step);
    const effA = baseA !== undefined ? Math.max(0, baseA) : 0;

    const getSlot = (v) => {
        if (v <= 0) return (effA > 0) ? -1 : 0;
        if (effA > 0) {
            if (v < effA) return (v >= effA / 2) ? 0 : -1;
            return Math.max(0, Math.round((v - effA) / effStep));
        } else {
            return Math.max(0, Math.round(v / effStep));
        }
    };

    const getVal = (s) => {
        if (effA > 0) {
            if (s <= -1) return 0;
            return effA + s * effStep;
        } else {
            if (s <= 0) return 0;
            return s * effStep;
        }
    };

    let isEditing = false;
    let isDragging = false;
    let startX = 0;
    let startVal = value;
    let hasMoved = false;

    input.onmouseenter = () => {
        if (!disabled && !isEditing && !isDragging) {
            input.style.background = "#252835";
            input.style.borderColor = "#4e546b";
        }
    };
    input.onmouseleave = () => {
        if (!disabled && !isEditing && !isDragging) {
            input.style.background = "#1b1c23";
            input.style.borderColor = "#3e4152";
        }
    };

    input.onpointerdown = (e) => {
        if (disabled || isEditing || (e.pointerType !== "touch" && e.button !== 0)) return;
        e.preventDefault();
        e.stopPropagation();

        startX = e.clientX;
        startVal = value;
        hasMoved = false;

        bindRobustPointerDrag(input, e, {
            onMove: (moveEvt) => {
                const dx = moveEvt.clientX - startX;
                if (!hasMoved && Math.abs(dx) > 3) {
                    hasMoved = true;
                    isDragging = true;
                    input.style.background = "#2d3244";
                    input.style.borderColor = "#7c88aa";
                    document.body.style.cursor = "ew-resize";
                    document.body.style.userSelect = "none";
                }

                if (hasMoved) {
                    const deltaSteps = Math.round(dx / pixelsPerStep);
                    let newVal;
                    if (baseA !== undefined) {
                        if (allowZero) {
                            const startSlot = getSlot(startVal);
                            let targetSlot = startSlot + deltaSteps;
                            if (min !== undefined) {
                                const minSlot = getSlot(min);
                                targetSlot = Math.max(minSlot, targetSlot);
                            }
                            if (max !== undefined) {
                                const maxSlot = getSlot(max);
                                targetSlot = Math.min(maxSlot, targetSlot);
                            }
                            newVal = getVal(targetSlot);
                        } else {
                            const startN = Math.round((startVal - baseA) / effStep);
                            let targetN = startN + deltaSteps;
                            if (min !== undefined) {
                                const minN = Math.ceil((min - baseA) / effStep);
                                targetN = Math.max(minN, targetN);
                            }
                            if (max !== undefined) {
                                const maxN = Math.floor((max - baseA) / effStep);
                                targetN = Math.min(maxN, targetN);
                            }
                            newVal = baseA + targetN * effStep;
                        }
                    } else {
                        newVal = roundVal(startVal + deltaSteps * effStep);
                        if (min !== undefined) newVal = Math.max(min, newVal);
                        if (max !== undefined) newVal = Math.min(max, newVal);
                        newVal = roundVal(newVal);
                    }
                    value = newVal;
                    input.value = formatDisplayVal(newVal);
                    onChange(newVal);
                }
            },
            onEnd: (_endEvt, meta) => {
                document.body.style.cursor = "default";
                document.body.style.userSelect = "auto";
                isDragging = false;

                if (!hasMoved && !meta?.isCancel) {
                    isEditing = true;
                    input.readOnly = false;
                    input.value = String(value);
                    input.style.background = "#0c0c0e";
                    input.style.borderColor = "#60a5fa";
                    input.style.cursor = "text";
                    setTimeout(() => {
                        input.focus();
                        input.select();
                    }, 10);
                } else {
                    input.style.background = "#1b1c23";
                    input.style.borderColor = "#3e4152";
                    if (hasMoved && value !== startVal) {
                        onCommit(value);
                    }
                }
            }
        });
    };

    const finishEdit = () => {
        if (!isEditing) return;
        isEditing = false;
        input.readOnly = true;
        input.style.background = "#1b1c23";
        input.style.borderColor = "#3e4152";
        input.style.cursor = "ew-resize";

        const parsed = effDecimals > 0 ? parseFloat(input.value) : parseInt(input.value, 10);
        let finalVal = isNaN(parsed) ? value : parsed;

        if (baseA !== undefined) {
            if (allowZero) {
                let slot = getSlot(finalVal);
                if (min !== undefined) {
                    const minSlot = getSlot(min);
                    slot = Math.max(minSlot, slot);
                }
                if (max !== undefined) {
                    const maxSlot = getSlot(max);
                    slot = Math.min(maxSlot, slot);
                }
                finalVal = getVal(slot);
            } else {
                let n = Math.round((finalVal - baseA) / effStep);
                if (min !== undefined) {
                    const minN = Math.ceil((min - baseA) / effStep);
                    n = Math.max(minN, n);
                }
                if (max !== undefined) {
                    const maxN = Math.floor((max - baseA) / effStep);
                    n = Math.min(maxN, n);
                }
                finalVal = baseA + n * effStep;
            }
        } else {
            if (min !== undefined) finalVal = Math.max(min, finalVal);
            if (max !== undefined) finalVal = Math.min(max, finalVal);
            finalVal = roundVal(finalVal);
        }

        const changed = finalVal !== startVal;
        value = finalVal;
        input.value = formatDisplayVal(finalVal);
        onChange(finalVal);
        if (changed) {
            onCommit(finalVal);
        }
    };

    input.onblur = finishEdit;
    input.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === "Escape") {
            e.preventDefault();
            input.blur();
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            let nextVal;
            if (baseA !== undefined) {
                if (allowZero) {
                    let slot = getSlot(value) + 1;
                    if (min !== undefined) slot = Math.max(getSlot(min), slot);
                    if (max !== undefined) slot = Math.min(getSlot(max), slot);
                    nextVal = getVal(slot);
                } else {
                    let n = Math.round((value - baseA) / effStep) + 1;
                    if (min !== undefined) n = Math.max(Math.ceil((min - baseA) / effStep), n);
                    if (max !== undefined) n = Math.min(Math.floor((max - baseA) / effStep), n);
                    nextVal = baseA + n * effStep;
                }
            } else {
                nextVal = roundVal(value + effStep);
                if (max !== undefined) nextVal = Math.min(max, nextVal);
                nextVal = roundVal(nextVal);
            }
            const changed = nextVal !== value;
            value = nextVal;
            input.value = formatDisplayVal(nextVal);
            onChange(nextVal);
            if (changed) onCommit(nextVal);
        } else if (e.key === "ArrowDown") {
            e.preventDefault();
            let nextVal;
            if (baseA !== undefined) {
                if (allowZero) {
                    let slot = getSlot(value) - 1;
                    if (min !== undefined) slot = Math.max(getSlot(min), slot);
                    if (max !== undefined) slot = Math.min(getSlot(max), slot);
                    nextVal = getVal(slot);
                } else {
                    let n = Math.round((value - baseA) / effStep) - 1;
                    if (min !== undefined) n = Math.max(Math.ceil((min - baseA) / effStep), n);
                    if (max !== undefined) n = Math.min(Math.floor((max - baseA) / effStep), n);
                    nextVal = baseA + n * effStep;
                }
            } else {
                nextVal = roundVal(value - effStep);
                if (min !== undefined) nextVal = Math.max(min, nextVal);
                nextVal = roundVal(nextVal);
            }
            const changed = nextVal !== value;
            value = nextVal;
            input.value = formatDisplayVal(nextVal);
            onChange(nextVal);
            if (changed) onCommit(nextVal);
        }
    };

    input.setValue = (newV) => {
        value = roundVal(newV);
        input.value = formatDisplayVal(value);
    };

    return input;
}

// ==============================================================================
// 3. 核心剪辑编辑器主模态工作台
// ==============================================================================
function openVideoClipEditor(node) {
    node?._pauseNodePanelVideo?.();
    const videoWidget = findVclWidget(node, "video_path");
    const algoWidget = findVclWidget(node, "scale_algorithm");
    const clipDataWidget = node.widgets?.find(w => w.name === "clip_data");

    const currentVideoPath = videoWidget?.value || "无";
    const hasVideo = Boolean(currentVideoPath && currentVideoPath !== "无");

    const fpsWidget = findVclWidget(node, "fps");

    let savedData = getDefaultClipConfig();
    try {
        if (clipDataWidget?.value && clipDataWidget.value.trim() && clipDataWidget.value.trim() !== "{}") {
            savedData = Object.assign(savedData, JSON.parse(clipDataWidget.value));
        }
    } catch (e) {
        console.error("[VideoClipLoader] 解析 clip_data 失败:", e);
    }

    // 检查缓存数据是否属于同一个视频文件（首次打开无历史 video_path 标记时视作同视频保留面板设置）
    const isSameVideo = !savedData.video_path || savedData.video_path === currentVideoPath;

    let originalFps = (isSameVideo && savedData.originalFps) ? savedData.originalFps : 30.0;
    let originalTotalFrames = (isSameVideo && savedData.originalTotalFrames) ? savedData.originalTotalFrames : 0;
    let originalWidth = (isSameVideo && savedData.originalWidth) ? savedData.originalWidth : 0;
    let originalHeight = (isSameVideo && savedData.originalHeight) ? savedData.originalHeight : 0;
    let currentFps = (fpsWidget && Number(fpsWidget.value) > 0) ? Number(fpsWidget.value) : ((isSameVideo && savedData.currentFps) ? savedData.currentFps : originalFps);
    let totalFrames = (hasVideo && originalTotalFrames > 0) ? Math.max(1, Math.round(originalTotalFrames * (currentFps / Math.max(1, originalFps)))) : 0;

    // 🌟 模式、输出与裁切比例参数：与节点面板双向联动，优先读取面板当前激活控件值 🌟
    let draftSizeMode = getVclSizeMode(node, savedData);
    let draftWidth = (() => {
        const w = findVclWidget(node, "width");
        return w ? Math.max(0, Number(w.value) || 0) : Math.max(0, Number(savedData.output_width) || 0);
    })();
    let draftHeight = (() => {
        const w = findVclWidget(node, "height");
        return w ? Math.max(0, Number(w.value) || 0) : Math.max(0, Number(savedData.output_height) || 0);
    })();
    let draftCropRatioW = (() => {
        const w = findVclWidget(node, "crop_ratio_w");
        return w ? Math.max(1, Math.round(Number(w.value) || 1)) : Math.max(1, Math.round(Number(savedData.crop_ratio_w) || 1));
    })();
    let draftCropRatioH = (() => {
        const w = findVclWidget(node, "crop_ratio_h");
        return w ? Math.max(1, Math.round(Number(w.value) || 1)) : Math.max(1, Math.round(Number(savedData.crop_ratio_h) || 1));
    })();
    let draftOutputMultiple = (() => {
        const w = findVclWidget(node, "output_multiple");
        return w ? Math.max(1, Math.round(Number(w.value) || 8)) : Math.max(1, Math.round(Number(savedData.output_multiple) || 8));
    })();
    let draftOutputMegapixels = (() => {
        const w = findVclWidget(node, "output_megapixels");
        return w ? Math.max(0.001, Number(w.value) || 1.0) : Math.max(0.001, Number(savedData.output_megapixels) || 1.0);
    })();
    let draftAlignMode = (() => {
        const w = findVclWidget(node, "align_mode");
        return (w && w.value) ? String(w.value) : String(savedData.align_mode || "最近");
    })();

    let draftFps = currentFps;
    let previewMegapixels = (() => {
        const raw = Number(savedData.previewMegapixels);
        if (savedData.previewMegapixels !== undefined && Number.isFinite(raw) && raw >= 0) {
            return Math.round(Math.min(100, raw) * 100) / 100;
        }
        return 0.5;
    })();
    const formatFpsLabel = (v) => Number((Number(v) || 0).toFixed(3));

    // 🌟 物理裁切区域 (crop_x, crop_y, crop_w, crop_h)：优先继承面板已选定参数 🌟
    let crop_x = (savedData.crop_x !== undefined) ? Number(savedData.crop_x) : 0;
    let crop_y = (savedData.crop_y !== undefined) ? Number(savedData.crop_y) : 0;
    let crop_w = (savedData.crop_w !== undefined && Number(savedData.crop_w) > 0) ? Number(savedData.crop_w) : (originalWidth > 0 ? originalWidth : 0);
    let crop_h = (savedData.crop_h !== undefined && Number(savedData.crop_h) > 0) ? Number(savedData.crop_h) : (originalHeight > 0 ? originalHeight : 0);

    let currentInpCropX = null;
    let currentInpCropY = null;
    let currentInpCropW = null;
    let currentInpCropH = null;
    let currentInpCropRatioW = null;
    let currentInpCropRatioH = null;

    function getEditorEffectiveCropRatio() {
        if (draftSizeMode === "输出尺寸为主") {
            const origW = originalWidth > 0 ? originalWidth : 512;
            const origH = originalHeight > 0 ? originalHeight : 288;
            if (draftWidth > 0 && draftHeight > 0) return draftWidth / draftHeight;
            if (draftWidth > 0) return draftWidth / origH;
            if (draftHeight > 0) return origW / draftHeight;
            return origW / origH;
        }
        return Math.max(1, draftCropRatioW) / Math.max(1, draftCropRatioH);
    }

    function getEditorComputedOutputSize() {
        if (draftSizeMode === "裁切框为主") {
            const cropOpSlot = findVclInput(node, "crop_op");
            const useUpstreamCropDims = Boolean(cropOpSlot && cropOpSlot.link != null && crop_w > 0 && crop_h > 0);
            return calcCropDrivenOutputSize(
                useUpstreamCropDims ? crop_w : draftCropRatioW,
                useUpstreamCropDims ? crop_h : draftCropRatioH,
                draftOutputMultiple,
                draftOutputMegapixels,
                draftAlignMode
            );
        }
        const effCW = crop_w > 0 ? crop_w : (originalWidth > 0 ? originalWidth : 512);
        const effCH = crop_h > 0 ? crop_h : (originalHeight > 0 ? originalHeight : 288);
        let outW, outH;
        if (draftWidth > 0 && draftHeight > 0) {
            outW = draftWidth;
            outH = draftHeight;
        } else if (draftWidth > 0) {
            outW = draftWidth;
            outH = Math.max(2, Math.round((effCH / Math.max(1, effCW)) * draftWidth));
        } else if (draftHeight > 0) {
            outH = draftHeight;
            outW = Math.max(2, Math.round((effCW / Math.max(1, effCH)) * draftHeight));
        } else {
            outW = effCW;
            outH = effCH;
        }
        if (outW % 2 !== 0) outW += 1;
        if (outH % 2 !== 0) outH += 1;
        return { width: outW, height: outH };
    }

    function updateEditorModeMetricsUI() {
        const calcOutEl = document.getElementById("vcl-calc-output-size");
        if (calcOutEl && draftSizeMode === "裁切框为主") {
            const outSz = getEditorComputedOutputSize();
            calcOutEl.textContent = `输出: ${outSz.width} × ${outSz.height}`;
        }
        const lbl = document.getElementById("vcl-crop-ratio-label");
        if (lbl) {
            if (draftSizeMode === "输出尺寸为主") {
                lbl.style.color = "#7dd3fc";
                lbl.textContent = `比例 ${getEditorEffectiveCropRatio().toFixed(2)}:1 (锁)`;
            } else if (draftSizeMode === "裁切框为主") {
                const effR = crop_w > 0 && crop_h > 0 ? (crop_w / crop_h) : (draftCropRatioW / Math.max(1, draftCropRatioH));
                lbl.style.color = "#34d399";
                lbl.textContent = `比例 ${draftCropRatioW}:${draftCropRatioH} (${effR.toFixed(2)}:1)`;
            } else {
                const cropR = crop_w > 0 && crop_h > 0 ? (crop_w / crop_h) : (draftCropRatioW / Math.max(1, draftCropRatioH));
                const outSz = getEditorComputedOutputSize();
                const outR = outSz.width / Math.max(1, outSz.height);
                const diff = Math.abs(cropR - outR) / Math.max(1e-4, outR);
                if (diff > 0.02) {
                    lbl.style.color = "#fbbf24";
                    lbl.textContent = `裁切 ${cropR.toFixed(2)}:1 → 输出 ${outR.toFixed(2)}:1 (⚠️ 拉伸)`;
                } else {
                    lbl.style.color = "#c4b5fd";
                    lbl.textContent = `裁切 ${draftCropRatioW}:${draftCropRatioH} (基本等比)`;
                }
            }
        }
    }

    function updateCropInputs() {
        if (currentInpCropX?.setValue) currentInpCropX.setValue(crop_x);
        if (currentInpCropY?.setValue) currentInpCropY.setValue(crop_y);
        if (currentInpCropW?.setValue) currentInpCropW.setValue(crop_w);
        if (currentInpCropH?.setValue) currentInpCropH.setValue(crop_h);
        if (currentInpCropRatioW?.setValue) currentInpCropRatioW.setValue(draftCropRatioW);
        if (currentInpCropRatioH?.setValue) currentInpCropRatioH.setValue(draftCropRatioH);
        updateEditorModeMetricsUI();
    }

    function pushDraftToNodeWidgets() {
        node._vcl_suppress_ratio_to_box = true;
        try {
            const setVal = (name, val) => {
                const inp = findVclInput(node, name);
                if (inp && inp.link != null) return;
                const w = findVclWidget(node, name);
                if (w) w.value = val;
            };
            setVal("width", draftWidth);
            setVal("height", draftHeight);
            setVal("crop_ratio_w", draftCropRatioW);
            setVal("crop_ratio_h", draftCropRatioH);
            setVal("output_multiple", draftOutputMultiple);
            setVal("output_megapixels", draftOutputMegapixels);
            setVal("align_mode", draftAlignMode);
        } finally {
            node._vcl_suppress_ratio_to_box = false;
        }
    }

    function alignCropToOutputRatio(anchor = "center", expandToMax = false) {
        if (originalWidth <= 0 || originalHeight <= 0) return;
        const ratio = getEditorEffectiveCropRatio();

        if (draftSizeMode === "输出尺寸为主" && draftWidth <= 0 && draftHeight <= 0 && (crop_w <= 0 || crop_h <= 0 || expandToMax)) {
            crop_x = 0;
            crop_y = 0;
            crop_w = originalWidth;
            crop_h = originalHeight;
            return;
        }

        const useMax = expandToMax || crop_w <= 0 || crop_h <= 0;
        if (anchor === "center" || useMax) {
            const fitted = fitCropBoxToRatio(crop_x, crop_y, crop_w > 0 ? crop_w : originalWidth, crop_h > 0 ? crop_h : originalHeight, originalWidth, originalHeight, ratio, useMax);
            crop_x = fitted.x;
            crop_y = fitted.y;
            crop_w = fitted.w;
            crop_h = fitted.h;
        } else {
            let newW = crop_w;
            let newH = Math.round(newW / ratio);
            if (newH > originalHeight) {
                newH = originalHeight;
                newW = Math.round(newH * ratio);
            }
            if (newW > originalWidth) {
                newW = originalWidth;
                newH = Math.round(newW / ratio);
            }
            newW = Math.max(Math.min(16, originalWidth), Math.min(originalWidth, newW));
            newH = Math.max(Math.min(16, originalHeight), Math.min(originalHeight, newH));
            crop_x = Math.max(0, Math.min(originalWidth - newW, crop_x));
            crop_y = Math.max(0, Math.min(originalHeight - newH, crop_y));
            crop_w = newW;
            crop_h = newH;
        }
    }

    // 反向单向锁：编辑裁切像素宽/高或拖动手柄松手后 -> 仅求 GCD 回填比例，绝不反向重构裁切框
    function syncEditorRatioFromCropBox() {
        if (draftSizeMode === "输出尺寸为主" || crop_w <= 0 || crop_h <= 0) return;
        const [rw, rh] = reduceAspectRatio(crop_w, crop_h);
        draftCropRatioW = rw;
        draftCropRatioH = rh;
        pushDraftToNodeWidgets();
        updateCropInputs();
    }

    if (originalWidth > 0 && originalHeight > 0) {
        if (crop_w <= 0 || crop_h <= 0) {
            alignCropToOutputRatio("center", true);
        } else {
            crop_w = Math.max(Math.min(16, originalWidth), Math.min(originalWidth, crop_w));
            crop_h = Math.max(Math.min(16, originalHeight), Math.min(originalHeight, crop_h));
            crop_x = Math.max(0, Math.min(originalWidth - crop_w, crop_x));
            crop_y = Math.max(0, Math.min(originalHeight - crop_h, crop_y));
        }
    }

    // 🌟 核心改进：分段规则与自动对齐等参数与具体视频解耦，切换视频时持久保持用户的设定，不随视频更换而重置 🌟
    let appliedRuleA = (savedData.appliedRuleA !== undefined) ? Number(savedData.appliedRuleA) : 0;
    let appliedRuleB = (savedData.appliedRuleB !== undefined) ? Number(savedData.appliedRuleB) : 1;
    let appliedSyncOverlap = (savedData.appliedSyncOverlap !== undefined) ? Boolean(savedData.appliedSyncOverlap) : true;
    let appliedCustomOverlapA = (savedData.appliedCustomOverlapA !== undefined) ? Number(savedData.appliedCustomOverlapA) : 0;
    let appliedCustomOverlapB = (savedData.appliedCustomOverlapB !== undefined) ? Number(savedData.appliedCustomOverlapB) : 1;

    let draftRuleA = appliedRuleA;
    let draftRuleB = appliedRuleB;
    let syncOverlapWithLength = appliedSyncOverlap;
    let draftCustomOverlapA = appliedCustomOverlapA;
    let draftCustomOverlapB = appliedCustomOverlapB;

    let autoSegLength = (savedData.autoSegLength !== undefined) ? Number(savedData.autoSegLength) : 0;
    let autoSegOverlap = (savedData.autoSegOverlap !== undefined) ? Number(savedData.autoSegOverlap) : 0;
    let tailHandling = (savedData.tailHandling !== undefined) ? String(savedData.tailHandling) : "pad_up";
    let mergeShortTail = (savedData.mergeShortTail !== undefined) ? Boolean(savedData.mergeShortTail) : false;
    node.properties = node.properties || {};
    let autoSplitOnNewVideo = (node.properties.autoSplitOnNewVideo !== undefined) ? Boolean(node.properties.autoSplitOnNewVideo) : true;
    let mergeShotOverlap = (savedData.mergeShotOverlap !== undefined) ? Number(savedData.mergeShotOverlap) : 0;

    let shots = (isSameVideo && savedData.shots) ? savedData.shots : (totalFrames > 0 ? [{ id: 0, start: 0, end: totalFrames - 1, enabled: true }] : []);
    const oldSavedTexts = Array.isArray(savedData?.rawSegments) ? savedData.rawSegments.map(s => (s && s.text !== undefined && s.text !== null) ? String(s.text) : "") : [];
    let rawSegments = (isSameVideo && savedData.rawSegments) ? savedData.rawSegments : (totalFrames > 0 ? [{ id: 1, start: 0, offset: 0, length: totalFrames, enabled: true, text: oldSavedTexts[0] || "" }] : []);
    rawSegments = rawSegments.map((s, idx) => ({
        ...s,
        text: (s.text !== undefined && s.text !== null && String(s.text) !== "") ? String(s.text) : (oldSavedTexts[idx] || "")
    }));

    let currentFrame = 0;
    let isPlaying = false;
    let isPlayingSelected = false;
    let playInterval = null;
    let activeTableTab = "segments";
    let selectedSegIds = rawSegments.length > 0 ? [rawSegments[0].id] : [];
    let lastClickedSegId = rawSegments.length > 0 ? rawSegments[0].id : null;
    let selectedShotIds = shots.map(s => s.id);
    let selectedShotIdsForMerge = shots.length > 0 ? [shots[0].id] : [];
    let lastClickedShotId = shots.length > 0 ? shots[0].id : null;
    let sidebarWidth = 560;
    let pxPerFrame = 8;

    let isEditorClosed = false;
    let previewErrorTimer = null;
    let previewErrorRetryCount = 0;
    let activePreviewStreamKey = "";
    const MAX_PREVIEW_ERROR_RETRIES = 3;
    let noticeTimer = null;

    // 🌟 面板参数与轨道变更统一持久化通知 🌟
    function autoPersistPanelSettings(options = {}) {
        let currentConfig = {};
        try {
            if (clipDataWidget?.value && clipDataWidget.value.trim() && clipDataWidget.value.trim() !== "{}") {
                currentConfig = JSON.parse(clipDataWidget.value);
            }
        } catch (e) { }

        const updated = {
            ...currentConfig,
            video_path: currentVideoPath,
            size_mode: draftSizeMode,
            output_width: draftWidth,
            output_height: draftHeight,
            crop_ratio_w: draftCropRatioW,
            crop_ratio_h: draftCropRatioH,
            output_multiple: draftOutputMultiple,
            output_megapixels: draftOutputMegapixels,
            align_mode: draftAlignMode,
            crop_x,
            crop_y,
            crop_w,
            crop_h,
            originalFps,
            originalTotalFrames,
            originalWidth,
            originalHeight,
            currentFps,
            totalFrames,
            appliedRuleA,
            appliedRuleB,
            appliedSyncOverlap,
            appliedCustomOverlapA,
            appliedCustomOverlapB,
            autoSegLength,
            autoSegOverlap,
            tailHandling,
            mergeShortTail,
            mergeShotOverlap,
            previewMegapixels
        };
        if (!options.lightweightCropOnly) {
            updated.shots = getDerivedShots();
            updated.rawSegments = rawSegments;
            updated.segments = calculateSegments();
        }
        delete updated.autoSplitOnNewVideo;
        delete updated.previewWidth;
        delete updated.previewHeight;

        if (clipDataWidget) {
            clipDataWidget.value = JSON.stringify(updated);
        }
        if (fpsWidget && currentFps > 0 && fpsWidget.value !== currentFps) {
            node._lastHandledFps = currentFps;
            fpsWidget.value = currentFps;
        }
        node.syncCropWidgets?.({ refreshSegments: options.refreshSegments !== false });
        node.graph?.setDirtyCanvas(true, true);
    }

    // ==============================================================================
    // 历史撤回与重做引擎 (Undo / Redo History Engine)
    // ==============================================================================
    const historyStack = [];
    const redoStack = [];
    const MAX_HISTORY = 50;

    function captureState(actionName = "") {
        return {
            shots: JSON.parse(JSON.stringify(shots)),
            rawSegments: JSON.parse(JSON.stringify(rawSegments)),
            currentFps: currentFps,
            totalFrames: totalFrames,
            currentFrame: currentFrame,
            draftSizeMode: draftSizeMode,
            draftWidth: draftWidth,
            draftHeight: draftHeight,
            draftCropRatioW: draftCropRatioW,
            draftCropRatioH: draftCropRatioH,
            draftOutputMultiple: draftOutputMultiple,
            draftOutputMegapixels: draftOutputMegapixels,
            draftAlignMode: draftAlignMode,
            crop_x: crop_x,
            crop_y: crop_y,
            crop_w: crop_w,
            crop_h: crop_h,
            selectedSegIds: [...selectedSegIds],
            selectedShotIds: [...selectedShotIds],
            selectedShotIdsForMerge: [...selectedShotIdsForMerge],
            activeTableTab: activeTableTab,
            actionName: actionName
        };
    }

    function isStateEqual(s1, s2) {
        if (!s1 || !s2) return false;
        if (
            s1.currentFps !== s2.currentFps ||
            s1.totalFrames !== s2.totalFrames ||
            s1.draftSizeMode !== s2.draftSizeMode ||
            s1.draftWidth !== s2.draftWidth ||
            s1.draftHeight !== s2.draftHeight ||
            s1.draftCropRatioW !== s2.draftCropRatioW ||
            s1.draftCropRatioH !== s2.draftCropRatioH ||
            s1.draftOutputMultiple !== s2.draftOutputMultiple ||
            s1.draftOutputMegapixels !== s2.draftOutputMegapixels ||
            s1.draftAlignMode !== s2.draftAlignMode ||
            s1.crop_x !== s2.crop_x ||
            s1.crop_y !== s2.crop_y ||
            s1.crop_w !== s2.crop_w ||
            s1.crop_h !== s2.crop_h
        ) return false;
        if (JSON.stringify(s1.shots) !== JSON.stringify(s2.shots)) return false;
        if (JSON.stringify(s1.rawSegments) !== JSON.stringify(s2.rawSegments)) return false;
        return true;
    }

    function recordHistory(actionName = "变动") {
        const curState = captureState(actionName);
        if (historyStack.length > 0) {
            const lastState = historyStack[historyStack.length - 1];
            if (isStateEqual(lastState, curState)) {
                return;
            }
        }
        if (historyStack.length >= MAX_HISTORY) {
            historyStack.shift();
        }
        historyStack.push(curState);
        redoStack.length = 0; // 新的手动操作清空重做栈
        updateUndoRedoButtons();
    }

    function updateUndoRedoButtons() {
        const uBtn = document.getElementById("vcl-btn-undo");
        const rBtn = document.getElementById("vcl-btn-redo");
        const canUndo = historyStack.length > 1;
        const canRedo = redoStack.length > 0;

        if (uBtn) {
            uBtn.disabled = !canUndo;
            uBtn.style.opacity = canUndo ? "1" : "0.35";
            uBtn.style.cursor = canUndo ? "pointer" : "not-allowed";
            uBtn.style.color = canUndo ? "#f3f4f6" : "#6b7280";
            uBtn.style.borderColor = canUndo ? "#4f5568" : "#2d303e";
            uBtn.style.background = canUndo ? "#2b2f3f" : "#1a1b22";
        }
        if (rBtn) {
            rBtn.disabled = !canRedo;
            rBtn.style.opacity = canRedo ? "1" : "0.35";
            rBtn.style.cursor = canRedo ? "pointer" : "not-allowed";
            rBtn.style.color = canRedo ? "#f3f4f6" : "#6b7280";
            rBtn.style.borderColor = canRedo ? "#4f5568" : "#2d303e";
            rBtn.style.background = canRedo ? "#2b2f3f" : "#1a1b22";
        }
    }

    function showFloatNotice(msg, duration = 1800) {
        const notice = document.getElementById("vcl-preview-notice");
        if (notice) {
            if (noticeTimer) {
                clearTimeout(noticeTimer);
                noticeTimer = null;
            }
            notice.textContent = msg;
            noticeTimer = setTimeout(() => {
                noticeTimer = null;
                if (!isEditorClosed && notice.textContent === msg) notice.textContent = "";
            }, duration);
        }
    }

    function applyHistorySnapshot(snapshot) {
        if (!snapshot) return;

        // 1. 若帧率改变：必须先恢复旧帧率，自动重新按比例更新总帧数与预览流
        const fpsChanged = snapshot.currentFps !== currentFps;
        if (fpsChanged) {
            currentFps = snapshot.currentFps;
            totalFrames = snapshot.totalFrames;
            draftFps = currentFps;

            if (fpsWidget) {
                node._lastHandledFps = currentFps;
                fpsWidget.value = currentFps;
            }

            const topCurFps = document.getElementById("vcl-top-curfps");
            if (topCurFps) topCurFps.textContent = `${formatFpsLabel(currentFps)}fps`;
            const topTotal = document.getElementById("vcl-top-totalframe");
            if (topTotal) topTotal.textContent = `/ ${totalFrames > 0 ? totalFrames - 1 : "--"}`;
            const metaSummary = document.getElementById("vcl-meta-summary");
            if (metaSummary) {
                metaSummary.textContent = `总帧数: ${totalFrames} | 镜头: ${snapshot.shots.length} | 生效帧率: ${formatFpsLabel(currentFps)}fps | 原始长宽: ${originalWidth > 0 ? `${originalWidth}×${originalHeight}` : "--"}`;
            }
            refreshPreviewStream();
        }

        // 2. 恢复模式、输出参数与裁切区域
        const modeChanged = snapshot.draftSizeMode && snapshot.draftSizeMode !== draftSizeMode;
        if (snapshot.draftSizeMode) draftSizeMode = snapshot.draftSizeMode;
        if (snapshot.draftWidth !== undefined) draftWidth = snapshot.draftWidth;
        if (snapshot.draftHeight !== undefined) draftHeight = snapshot.draftHeight;
        if (snapshot.draftCropRatioW !== undefined) draftCropRatioW = snapshot.draftCropRatioW;
        if (snapshot.draftCropRatioH !== undefined) draftCropRatioH = snapshot.draftCropRatioH;
        if (snapshot.draftOutputMultiple !== undefined) draftOutputMultiple = snapshot.draftOutputMultiple;
        if (snapshot.draftOutputMegapixels !== undefined) draftOutputMegapixels = snapshot.draftOutputMegapixels;
        if (snapshot.draftAlignMode !== undefined) draftAlignMode = snapshot.draftAlignMode;
        if (snapshot.crop_x !== undefined) crop_x = snapshot.crop_x;
        if (snapshot.crop_y !== undefined) crop_y = snapshot.crop_y;
        if (snapshot.crop_w !== undefined) crop_w = snapshot.crop_w;
        if (snapshot.crop_h !== undefined) crop_h = snapshot.crop_h;

        if (modeChanged && typeof node.setSizeModeFromEditor === "function") {
            node.setSizeModeFromEditor(draftSizeMode, {
                output_width: draftWidth,
                output_height: draftHeight,
                crop_ratio_w: draftCropRatioW,
                crop_ratio_h: draftCropRatioH,
                output_multiple: draftOutputMultiple,
                output_megapixels: draftOutputMegapixels,
                align_mode: draftAlignMode,
                crop_x,
                crop_y,
                crop_w,
                crop_h
            });
        } else {
            pushDraftToNodeWidgets();
        }

        // 3. 完整恢复镜头结构与分段结构
        shots = JSON.parse(JSON.stringify(snapshot.shots));
        rawSegments = JSON.parse(JSON.stringify(snapshot.rawSegments));
        currentFrame = Math.max(0, Math.min(totalFrames - 1, snapshot.currentFrame));
        selectedSegIds = [...(snapshot.selectedSegIds || [])];
        selectedShotIds = [...(snapshot.selectedShotIds || [])];
        selectedShotIdsForMerge = [...(snapshot.selectedShotIdsForMerge || [])];
        if (snapshot.activeTableTab) {
            activeTableTab = snapshot.activeTableTab;
        }

        // 4. 持久化并刷新所有面板
        autoPersistPanelSettings();
        renderRightPanels();
        updateCropOverlayUI();
        updateCropInputs();
        renderTrack();
        renderTable();
        seekToFrame(currentFrame);
        updateUndoRedoButtons();
    }

    function handleUndo() {
        if (historyStack.length <= 1) return;
        const currentSnapshot = historyStack.pop();
        redoStack.push(currentSnapshot);
        const prevSnapshot = historyStack[historyStack.length - 1];
        applyHistorySnapshot(prevSnapshot);
        showFloatNotice(`已撤回: ${currentSnapshot.actionName || "操作"}`);
    }

    function handleRedo() {
        if (redoStack.length === 0) return;
        const nextSnapshot = redoStack.pop();
        historyStack.push(nextSnapshot);
        applyHistorySnapshot(nextSnapshot);
        showFloatNotice(`已重做: ${nextSnapshot.actionName || "操作"}`);
    }

    // 模态外层蒙层 (参考 DataTool Pose 编辑器统一设计与视口自适应机制)
    const overlay = document.createElement("div");
    overlay.className = "video-clip-loader-modal-overlay";
    Object.assign(overlay.style, {
        position: "fixed",
        top: "0",
        left: "0",
        width: "100vw",
        height: "100vh",
        background: "rgba(0, 0, 0, 0.7)",
        zIndex: "99999",
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, monospace",
        color: "#e0e2ec",
        fontSize: "13px",
        userSelect: "none"
    });

    const modal = document.createElement("div");
    modal.className = "video-clip-loader-modal";
    Object.assign(modal.style, {
        width: "92%",
        height: "92%",
        minWidth: "860px",
        minHeight: "540px",
        background: "#141416",
        border: "1px solid #363845",
        borderRadius: "8px",
        boxShadow: "0 10px 30px rgba(0, 0, 0, 0.7)",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden"
    });
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    overlay.appendChild(modal);

    // ==========================================================================
    // 顶部导航栏
    // ==========================================================================
    const topBar = document.createElement("div");
    topBar.style.cssText = `
        height: 40px;
        background: #1b1c23;
        border-bottom: 1px solid #2d303d;
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0 14px;
        flex-shrink: 0;
    `;
    topBar.innerHTML = `
        <div style="display:flex; align-items:center; gap:10px;">
            <span style="font-size:14px; font-weight:bold; color:#f3f4f6;">🎞️ 视频剪辑加载器</span>
            <span style="font-size:11px; background:#242838; border:1px solid #3b4259; padding:2px 8px; border-radius:4px; color:${hasVideo ? "#93c5fd" : "#f87171"};">
                ${hasVideo ? `视频源: ${currentVideoPath}` : "未加载视频 (无)"}
            </span>
            <span id="vcl-meta-summary" style="font-size:11px; font-family:monospace; color:#9ca3af;">
                ${hasVideo ? `总帧数: ${totalFrames} | 镜头: ${shots.length} | 生效帧率: ${formatFpsLabel(currentFps)}fps | 原始长宽: ${originalWidth > 0 ? `${originalWidth}×${originalHeight}` : "--"}` : "未加载视频源"}
            </span>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
            <button id="vcl-btn-undo" disabled style="height:26px; padding:0 10px; background:#1e2029; color:#6b7280; border:1px solid #323544; border-radius:4px; font-size:11px; font-weight:bold; cursor:not-allowed; opacity:0.4; display:flex; align-items:center; gap:5px; transition:all 0.15s; outline:none;" title="撤回上一步操作 (Ctrl+Z)">
                <span style="font-size:12px;">↩</span><span>撤回</span>
            </button>
            <button id="vcl-btn-redo" disabled style="height:26px; padding:0 10px; background:#1e2029; color:#6b7280; border:1px solid #323544; border-radius:4px; font-size:11px; font-weight:bold; cursor:not-allowed; opacity:0.4; display:flex; align-items:center; gap:5px; transition:all 0.15s; outline:none;" title="重做操作 (Ctrl+Y / Ctrl+Shift+Z)">
                <span style="font-size:12px;">↪</span><span>重做</span>
            </button>
        </div>
    `;
    modal.appendChild(topBar);

    topBar.querySelector("#vcl-btn-undo").onclick = handleUndo;
    topBar.querySelector("#vcl-btn-redo").onclick = handleRedo;

    // ==========================================================================
    // 主工作区：左侧视口轨道 + 中间分隔条 + 右侧边栏
    // ==========================================================================
    const mainWorkspace = document.createElement("div");
    mainWorkspace.style.cssText = `
        flex: 1;
        display: flex;
        min-height: 0;
        background: #121318;
        position: relative;
    `;
    modal.appendChild(mainWorkspace);

    // --- 左侧大区域 ---
    const leftPanel = document.createElement("div");
    leftPanel.style.cssText = `
        flex: 1;
        display: flex;
        flex-direction: column;
        min-width: 0;
        background: #14151b;
        overflow: hidden;
    `;
    mainWorkspace.appendChild(leftPanel);

    // 1. 视频预览画面视口
    const previewViewport = document.createElement("div");
    previewViewport.style.cssText = `
        flex: 1;
        position: relative;
        background: #0f1015;
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
    `;
    leftPanel.appendChild(previewViewport);

    const videoEl = document.createElement("video");
    videoEl.style.cssText = `
        position: absolute;
        left: 0;
        top: 0;
        width: 100%;
        height: 100%;
        object-fit: fill;
        display: ${hasVideo ? "block" : "none"};
    `;
    videoEl.muted = false;
    videoEl.volume = 1.0;
    videoEl.playsInline = true;
    videoEl.preload = "metadata";
    previewViewport.appendChild(videoEl);

    // 视口无视频时的提示层
    const emptyNotice = document.createElement("div");
    emptyNotice.style.cssText = `
        display: ${hasVideo ? "none" : "flex"};
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 8px;
        color: #64748b;
        font-family: monospace;
    `;
    emptyNotice.innerHTML = `
        <span style="font-size:32px;">🎞️</span>
        <span style="font-size:13px; font-weight:bold; color:#838b9e;">未加载视频源</span>
        <span style="font-size:11px; color:#555a6d;">请在节点面板的“视频文件”下拉菜单中选择有效视频文件</span>
    `;
    previewViewport.appendChild(emptyNotice);

    // 🌟 可视化裁切框遮罩与热区容器 🌟
    const cropOverlayContainer = document.createElement("div");
    cropOverlayContainer.id = "vcl-crop-overlay-container";
    cropOverlayContainer.style.cssText = `
        position: absolute;
        pointer-events: none;
        overflow: hidden;
        display: ${hasVideo ? "block" : "none"};
        z-index: 20;
    `;
    previewViewport.appendChild(cropOverlayContainer);

    const createCropMask = () => {
        const el = document.createElement("div");
        el.style.cssText = `
            position: absolute;
            background: rgba(0, 0, 0, 0.65);
            pointer-events: none;
        `;
        cropOverlayContainer.appendChild(el);
        return el;
    };
    const cropMaskTop = createCropMask();
    const cropMaskBottom = createCropMask();
    const cropMaskLeft = createCropMask();
    const cropMaskRight = createCropMask();

    const cropBoxEl = document.createElement("div");
    cropBoxEl.id = "vcl-crop-box";
    cropBoxEl.style.cssText = `
        position: absolute;
        box-sizing: border-box;
        border: 2px solid #38bdf8;
        cursor: grab;
        pointer-events: auto;
        user-select: none;
        touch-action: none;
    `;
    cropOverlayContainer.appendChild(cropBoxEl);

    // 四角与四边中点调整手柄（仅非“输出尺寸为主”模式显示四边中点）
    const handleStyle = `
        position: absolute;
        width: 10px;
        height: 10px;
        background: #ffffff;
        border: 2px solid #0284c7;
        border-radius: 2px;
        box-sizing: border-box;
        pointer-events: auto;
        touch-action: none;
        z-index: 10;
    `;
    const edgeHandleStyle = `
        position: absolute;
        background: #ffffff;
        border: 2px solid #0284c7;
        border-radius: 2px;
        box-sizing: border-box;
        pointer-events: auto;
        touch-action: none;
        z-index: 10;
        display: none;
    `;
    const handleTL = document.createElement("div");
    handleTL.style.cssText = handleStyle + "top:-5px; left:-5px; cursor:nwse-resize;";
    const handleTR = document.createElement("div");
    handleTR.style.cssText = handleStyle + "top:-5px; right:-5px; cursor:nesw-resize;";
    const handleBL = document.createElement("div");
    handleBL.style.cssText = handleStyle + "bottom:-5px; left:-5px; cursor:nesw-resize;";
    const handleBR = document.createElement("div");
    handleBR.style.cssText = handleStyle + "bottom:-5px; right:-5px; cursor:nwse-resize;";

    const handleT = document.createElement("div");
    handleT.style.cssText = edgeHandleStyle + "width:16px; height:8px; top:-4px; left:50%; transform:translateX(-50%); cursor:ns-resize;";
    const handleB = document.createElement("div");
    handleB.style.cssText = edgeHandleStyle + "width:16px; height:8px; bottom:-4px; left:50%; transform:translateX(-50%); cursor:ns-resize;";
    const handleL = document.createElement("div");
    handleL.style.cssText = edgeHandleStyle + "width:8px; height:16px; left:-4px; top:50%; transform:translateY(-50%); cursor:ew-resize;";
    const handleR = document.createElement("div");
    handleR.style.cssText = edgeHandleStyle + "width:8px; height:16px; right:-4px; top:50%; transform:translateY(-50%); cursor:ew-resize;";

    cropBoxEl.appendChild(handleTL);
    cropBoxEl.appendChild(handleTR);
    cropBoxEl.appendChild(handleBL);
    cropBoxEl.appendChild(handleBR);
    cropBoxEl.appendChild(handleT);
    cropBoxEl.appendChild(handleB);
    cropBoxEl.appendChild(handleL);
    cropBoxEl.appendChild(handleR);

    function getVideoRenderBounds() {
        if (!hasVideo || originalWidth <= 0 || originalHeight <= 0) {
            return { left: 0, top: 0, width: 0, height: 0, scale: 1 };
        }
        const vpW = previewViewport.clientWidth || 1;
        const vpH = previewViewport.clientHeight || 1;
        const videoRatio = originalWidth / originalHeight;
        const vpRatio = vpW / vpH;

        let rW, rH, rL, rT;
        if (vpRatio > videoRatio) {
            rH = vpH;
            rW = rH * videoRatio;
            rL = (vpW - rW) / 2;
            rT = 0;
        } else {
            rW = vpW;
            rH = rW / videoRatio;
            rL = 0;
            rT = (vpH - rH) / 2;
        }
        const scale = rW / originalWidth;
        return { left: rL, top: rT, width: rW, height: rH, scale };
    }

    function updateCropOverlayUI() {
        if (!hasVideo || originalWidth <= 0 || originalHeight <= 0) {
            cropOverlayContainer.style.display = "none";
            return;
        }
        cropOverlayContainer.style.display = "block";
        const bounds = getVideoRenderBounds();
        videoEl.style.left = bounds.left + "px";
        videoEl.style.top = bounds.top + "px";
        videoEl.style.width = bounds.width + "px";
        videoEl.style.height = bounds.height + "px";
        cropOverlayContainer.style.left = bounds.left + "px";
        cropOverlayContainer.style.top = bounds.top + "px";
        cropOverlayContainer.style.width = bounds.width + "px";
        cropOverlayContainer.style.height = bounds.height + "px";

        const sx = crop_x * bounds.scale;
        const sy = crop_y * bounds.scale;
        const sw = crop_w * bounds.scale;
        const sh = crop_h * bounds.scale;

        cropBoxEl.style.left = sx + "px";
        cropBoxEl.style.top = sy + "px";
        cropBoxEl.style.width = sw + "px";
        cropBoxEl.style.height = sh + "px";

        const maskLeft = Math.max(0, Math.min(bounds.width, sx));
        const maskTop = Math.max(0, Math.min(bounds.height, sy));
        const maskRight = Math.max(maskLeft, Math.min(bounds.width, sx + sw));
        const maskBottom = Math.max(maskTop, Math.min(bounds.height, sy + sh));
        const maskMidH = Math.max(0, maskBottom - maskTop);

        cropMaskTop.style.left = "0px";
        cropMaskTop.style.top = "0px";
        cropMaskTop.style.width = "100%";
        cropMaskTop.style.height = maskTop + "px";

        cropMaskBottom.style.left = "0px";
        cropMaskBottom.style.top = maskBottom + "px";
        cropMaskBottom.style.width = "100%";
        cropMaskBottom.style.height = Math.max(0, bounds.height - maskBottom) + "px";

        cropMaskLeft.style.left = "0px";
        cropMaskLeft.style.top = maskTop + "px";
        cropMaskLeft.style.width = maskLeft + "px";
        cropMaskLeft.style.height = maskMidH + "px";

        cropMaskRight.style.left = maskRight + "px";
        cropMaskRight.style.top = maskTop + "px";
        cropMaskRight.style.width = Math.max(0, bounds.width - maskRight) + "px";
        cropMaskRight.style.height = maskMidH + "px";

        const showEdgeHandles = draftSizeMode !== "输出尺寸为主";
        handleT.style.display = showEdgeHandles ? "block" : "none";
        handleB.style.display = showEdgeHandles ? "block" : "none";
        handleL.style.display = showEdgeHandles ? "block" : "none";
        handleR.style.display = showEdgeHandles ? "block" : "none";
    }

    // 交互拖拽平移裁切框
    cropBoxEl.addEventListener("pointerdown", (e) => {
        if (e.target !== cropBoxEl) return;
        if (e.pointerType !== "touch" && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();

        const startMouseX = e.clientX;
        const startMouseY = e.clientY;
        const startCropX = crop_x;
        const startCropY = crop_y;
        let didMove = false;
        cropBoxEl.style.cursor = "grabbing";

        bindRobustPointerDrag(cropBoxEl, e, {
            onMove: (ev) => {
                const bounds = getVideoRenderBounds();
                if (bounds.scale <= 0) return;
                const dx = (ev.clientX - startMouseX) / bounds.scale;
                const dy = (ev.clientY - startMouseY) / bounds.scale;

                let nx = Math.round(startCropX + dx);
                let ny = Math.round(startCropY + dy);
                nx = Math.max(0, Math.min(originalWidth - crop_w, nx));
                ny = Math.max(0, Math.min(originalHeight - crop_h, ny));

                if (nx !== crop_x || ny !== crop_y) didMove = true;
                crop_x = nx;
                crop_y = ny;
                updateCropOverlayUI();
                updateCropInputs();
                autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
            },
            onEnd: () => {
                cropBoxEl.style.cursor = "grab";
                if (didMove) {
                    autoPersistPanelSettings();
                    recordHistory("移动裁切位置");
                }
            }
        });
    });

    // 交互拖拽四角调整裁切框尺寸（输出尺寸为主模式下锁定比例，自由模式下松手回填简化比例，按住 Shift 等比缩放）
    const setupCornerHandle = (handleEl, cornerType) => {
        handleEl.addEventListener("pointerdown", (e) => {
            if (e.pointerType !== "touch" && e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();

            const bounds = getVideoRenderBounds();
            if (bounds.scale <= 0) return;

            const panelRatio = getEditorEffectiveCropRatio();
            const boxRatio = crop_w / Math.max(1, crop_h);
            const startRatio = (draftSizeMode !== "输出尺寸为主" && Math.abs(crop_w - crop_h * panelRatio) <= 1.5)
                ? panelRatio
                : boxRatio;
            let fixedX = 0;
            let fixedY = 0;
            if (cornerType === "br") {
                fixedX = crop_x;
                fixedY = crop_y;
            } else if (cornerType === "tl") {
                fixedX = crop_x + crop_w;
                fixedY = crop_y + crop_h;
            } else if (cornerType === "tr") {
                fixedX = crop_x;
                fixedY = crop_y + crop_h;
            } else if (cornerType === "bl") {
                fixedX = crop_x + crop_w;
                fixedY = crop_y;
            }

            let didResize = false;
            let lastMoveHadShift = Boolean(e.shiftKey);

            bindRobustPointerDrag(handleEl, e, {
                onMove: (ev) => {
                    const curBounds = getVideoRenderBounds();
                    if (curBounds.scale <= 0) return;
                    const locked = draftSizeMode === "输出尺寸为主";
                    lastMoveHadShift = Boolean(ev.shiftKey);
                    const keepRatio = locked || lastMoveHadShift;
                    const ratio = locked ? getEditorEffectiveCropRatio() : startRatio;
                    const minW = Math.min(16, originalWidth);
                    const minH = Math.min(16, originalHeight);

                    const vpRect = previewViewport.getBoundingClientRect();
                    const mouseX = Math.max(0, Math.min(originalWidth, (ev.clientX - (curBounds.left + vpRect.left)) / curBounds.scale));
                    const mouseY = Math.max(0, Math.min(originalHeight, (ev.clientY - (curBounds.top + vpRect.top)) / curBounds.scale));

                    if (keepRatio) {
                        if (cornerType === "br") {
                            const maxW = originalWidth - fixedX;
                            const maxH = originalHeight - fixedY;
                            let rw = Math.max(minW, mouseX - fixedX);
                            let rh = rw / ratio;
                            if (rh > maxH) { rh = maxH; rw = rh * ratio; }
                            if (rw > maxW) { rw = maxW; rh = rw / ratio; }
                            crop_x = fixedX;
                            crop_y = fixedY;
                            crop_w = Math.max(minW, Math.min(maxW, Math.round(rw)));
                            crop_h = Math.max(minH, Math.min(maxH, Math.round(rh)));
                        } else if (cornerType === "tl") {
                            const maxW = fixedX;
                            const maxH = fixedY;
                            let rw = Math.max(minW, fixedX - mouseX);
                            let rh = rw / ratio;
                            if (rh > maxH) { rh = maxH; rw = rh * ratio; }
                            if (rw > maxW) { rw = maxW; rh = rw / ratio; }
                            const cw = Math.max(minW, Math.min(maxW, Math.round(rw)));
                            const ch = Math.max(minH, Math.min(maxH, Math.round(rh)));
                            crop_x = fixedX - cw;
                            crop_y = fixedY - ch;
                            crop_w = cw;
                            crop_h = ch;
                        } else if (cornerType === "tr") {
                            const maxW = originalWidth - fixedX;
                            const maxH = fixedY;
                            let rw = Math.max(minW, mouseX - fixedX);
                            let rh = rw / ratio;
                            if (rh > maxH) { rh = maxH; rw = rh * ratio; }
                            if (rw > maxW) { rw = maxW; rh = rw / ratio; }
                            const cw = Math.max(minW, Math.min(maxW, Math.round(rw)));
                            const ch = Math.max(minH, Math.min(maxH, Math.round(rh)));
                            crop_x = fixedX;
                            crop_y = fixedY - ch;
                            crop_w = cw;
                            crop_h = ch;
                        } else if (cornerType === "bl") {
                            const maxW = fixedX;
                            const maxH = originalHeight - fixedY;
                            let rw = Math.max(minW, fixedX - mouseX);
                            let rh = rw / ratio;
                            if (rh > maxH) { rh = maxH; rw = rh * ratio; }
                            if (rw > maxW) { rw = maxW; rh = rw / ratio; }
                            const cw = Math.max(minW, Math.min(maxW, Math.round(rw)));
                            const ch = Math.max(minH, Math.min(maxH, Math.round(rh)));
                            crop_x = fixedX - cw;
                            crop_y = fixedY;
                            crop_w = cw;
                            crop_h = ch;
                        }
                    } else {
                        if (cornerType === "br") {
                            crop_x = fixedX;
                            crop_y = fixedY;
                            crop_w = Math.max(minW, Math.min(originalWidth - fixedX, Math.round(mouseX - fixedX)));
                            crop_h = Math.max(minH, Math.min(originalHeight - fixedY, Math.round(mouseY - fixedY)));
                        } else if (cornerType === "tl") {
                            const cw = Math.max(minW, Math.min(fixedX, Math.round(fixedX - mouseX)));
                            const ch = Math.max(minH, Math.min(fixedY, Math.round(fixedY - mouseY)));
                            crop_x = fixedX - cw;
                            crop_y = fixedY - ch;
                            crop_w = cw;
                            crop_h = ch;
                        } else if (cornerType === "tr") {
                            const cw = Math.max(minW, Math.min(originalWidth - fixedX, Math.round(mouseX - fixedX)));
                            const ch = Math.max(minH, Math.min(fixedY, Math.round(fixedY - mouseY)));
                            crop_x = fixedX;
                            crop_y = fixedY - ch;
                            crop_w = cw;
                            crop_h = ch;
                        } else if (cornerType === "bl") {
                            const cw = Math.max(minW, Math.min(fixedX, Math.round(fixedX - mouseX)));
                            const ch = Math.max(minH, Math.min(originalHeight - fixedY, Math.round(mouseY - fixedY)));
                            crop_x = fixedX - cw;
                            crop_y = fixedY;
                            crop_w = cw;
                            crop_h = ch;
                        }
                    }

                    didResize = true;
                    updateCropOverlayUI();
                    updateCropInputs();
                    autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
                },
                onEnd: (endEvt) => {
                    if (didResize) {
                        const usedShiftKeepRatio = lastMoveHadShift || Boolean(endEvt?.shiftKey);
                        if (draftSizeMode !== "输出尺寸为主" && !usedShiftKeepRatio) {
                            syncEditorRatioFromCropBox();
                        }
                        autoPersistPanelSettings();
                        recordHistory("调整裁切区域");
                    }
                }
            });
        });
    };

    // 交互拖拽四边中点拉伸裁切框（非“输出尺寸为主”模式；按住 Shift 时以对边中点为中心等比缩放）
    const setupEdgeHandle = (handleEl, edgeType) => {
        handleEl.addEventListener("pointerdown", (e) => {
            if (draftSizeMode === "输出尺寸为主") return;
            if (e.pointerType !== "touch" && e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();

            const bounds = getVideoRenderBounds();
            if (bounds.scale <= 0) return;

            const initX = crop_x;
            const initY = crop_y;
            const initW = crop_w;
            const initH = crop_h;
            const panelRatio = getEditorEffectiveCropRatio();
            const targetEdgeRatio = Math.abs(initW - initH * panelRatio) <= 1.5
                ? panelRatio
                : (initW / Math.max(1, initH));
            let didResize = false;
            let lastMoveHadShift = Boolean(e.shiftKey);

            bindRobustPointerDrag(handleEl, e, {
                onMove: (ev) => {
                    const curBounds = getVideoRenderBounds();
                    if (curBounds.scale <= 0) return;

                    const vpRect = previewViewport.getBoundingClientRect();
                    const mouseX = Math.max(0, Math.min(originalWidth, (ev.clientX - (curBounds.left + vpRect.left)) / curBounds.scale));
                    const mouseY = Math.max(0, Math.min(originalHeight, (ev.clientY - (curBounds.top + vpRect.top)) / curBounds.scale));
                    lastMoveHadShift = Boolean(ev.shiftKey);

                    const nextRect = computeEdgeHandleCropRect({
                        edgeType,
                        initX,
                        initY,
                        initW,
                        initH,
                        mouseX,
                        mouseY,
                        maxWidth: originalWidth,
                        maxHeight: originalHeight,
                        keepRatio: lastMoveHadShift,
                        targetRatio: targetEdgeRatio
                    });
                    crop_x = nextRect.x;
                    crop_y = nextRect.y;
                    crop_w = nextRect.w;
                    crop_h = nextRect.h;

                    didResize = true;
                    updateCropOverlayUI();
                    updateCropInputs();
                    autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
                },
                onEnd: (endEvt) => {
                    if (didResize) {
                        const usedShiftKeepRatio = lastMoveHadShift || Boolean(endEvt?.shiftKey);
                        if (!usedShiftKeepRatio) {
                            syncEditorRatioFromCropBox();
                        }
                        autoPersistPanelSettings();
                        recordHistory("拉伸裁切边界");
                    }
                }
            });
        });
    };

    setupCornerHandle(handleTL, "tl");
    setupCornerHandle(handleTR, "tr");
    setupCornerHandle(handleBL, "bl");
    setupCornerHandle(handleBR, "br");
    setupEdgeHandle(handleT, "t");
    setupEdgeHandle(handleB, "b");
    setupEdgeHandle(handleL, "l");
    setupEdgeHandle(handleR, "r");

    // 🌟 交互滚轮缩放裁切框 (以鼠标位置为中心，按锁定或当前裁切长宽比等比缩放，平滑受限于视频画面边界) 🌟
    let cropWheelHistoryTimer = null;
    previewViewport.addEventListener("wheel", (e) => {
        if (!hasVideo || originalWidth <= 0 || originalHeight <= 0) return;
        e.preventDefault();
        e.stopPropagation();

        const bounds = getVideoRenderBounds();
        if (bounds.scale <= 0) return;
        const ratio = getEditorEffectiveCropRatio();
        if (ratio <= 0) return;

        // 计算鼠标相对于视频原始物理坐标的落点 (作为缩放中心锚点)
        const vpRect = previewViewport.getBoundingClientRect();
        const mouseVideoX = e.clientX - (vpRect.left + bounds.left);
        const mouseVideoY = e.clientY - (vpRect.top + bounds.top);
        const mouseOrigX = mouseVideoX / bounds.scale;
        const mouseOrigY = mouseVideoY / bounds.scale;

        const pivotX = Math.max(0, Math.min(originalWidth, mouseOrigX));
        const pivotY = Math.max(0, Math.min(originalHeight, mouseOrigY));

        // 鼠标相对于当前裁切框的位置比例 (0~1)
        const tX = crop_w > 0 ? Math.max(0, Math.min(1, (pivotX - crop_x) / crop_w)) : 0.5;
        const tY = crop_h > 0 ? Math.max(0, Math.min(1, (pivotY - crop_y) / crop_h)) : 0.5;

        // 滚轮缩放系数：平滑减缓步长，限制单次峰值，单次标准滚轮微调约 2.5%
        const normalizedDelta = Math.max(-120, Math.min(120, e.deltaY));
        const zoomFactor = Math.pow(0.99975, normalizedDelta);

        // 视频允许的最大合法裁切宽高
        let maxW = originalWidth;
        let maxH = Math.round(maxW / ratio);
        if (maxH > originalHeight) {
            maxH = originalHeight;
            maxW = Math.round(maxH * ratio);
        }
        maxW = Math.max(16, Math.min(originalWidth, maxW));
        maxH = Math.max(16, Math.min(originalHeight, maxH));

        let targetW = Math.round(crop_w * zoomFactor);
        targetW = Math.max(16, Math.min(maxW, targetW));
        let targetH = Math.round(targetW / ratio);
        if (targetH > maxH) {
            targetH = maxH;
            targetW = Math.round(targetH * ratio);
        }
        targetW = Math.max(16, Math.min(maxW, targetW));
        targetH = Math.max(16, Math.min(maxH, targetH));

        // 以 pivot 鼠标位置为锚点反算新起点
        let newX = Math.round(pivotX - tX * targetW);
        let newY = Math.round(pivotY - tY * targetH);

        // 视频画面物理边界限位
        newX = Math.max(0, Math.min(originalWidth - targetW, newX));
        newY = Math.max(0, Math.min(originalHeight - targetH, newY));

        if (newX !== crop_x || newY !== crop_y || targetW !== crop_w || targetH !== crop_h) {
            crop_x = newX;
            crop_y = newY;
            crop_w = targetW;
            crop_h = targetH;

            updateCropOverlayUI();
            updateCropInputs();
            autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });

            clearTimeout(cropWheelHistoryTimer);
            cropWheelHistoryTimer = setTimeout(() => {
                if (!isEditorClosed) {
                    recordHistory("滚轮缩放裁切框");
                }
            }, 300);
        }
    }, { passive: false });

    let resizeObserver = new ResizeObserver(() => {
        updateCropOverlayUI();
    });
    resizeObserver.observe(previewViewport);

    // ==========================================================================
    // 2. 轨道上方控制栏 (高 28px)
    // ==========================================================================
    const topControlBar = document.createElement("div");
    topControlBar.style.cssText = `
        height: 28px;
        background: #272933;
        border-top: 1px solid #3a3d4a;
        border-bottom: 1px solid #3a3d4a;
        position: relative;
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0 12px;
        font-size: 11px;
        font-family: monospace;
        flex-shrink: 0;
        user-select: none;
    `;
    topControlBar.innerHTML = `
        <div style="display:flex; align-items:center; gap:6px; z-index:10;">
            <span style="color:#8d93a5;">帧</span>
            <strong id="vcl-top-curframe" style="color:#f3f4f6; font-size:12px; font-weight:bold;">${hasVideo && totalFrames > 0 ? currentFrame : "--"}</strong>
            <span id="vcl-top-totalframe" style="color:#8d93a5;">/ ${hasVideo && totalFrames > 0 ? (totalFrames - 1) : "--"}</span>
        </div>

        <div style="position:absolute; left:50%; transform:translateX(-50%); display:flex; align-items:center; gap:6px; z-index:10;">
            <button id="vcl-btn-step-backward" ${!hasVideo ? "disabled" : ""} style="padding:2px 7px; background:#333644; color:#d1d5db; border:1px solid #4b5063; border-radius:3px; cursor:pointer; font-size:10px;" title="规则步退 (←)">
                ◀ 步退
            </button>
            <button id="vcl-btn-play-pause" ${!hasVideo ? "disabled" : ""} style="padding:2px 14px; background:#333644; color:#f3f4f6; border:1px solid #4b5063; border-radius:3px; cursor:pointer; font-size:11px; font-weight:bold;" title="播放 / 暂停 (Space)">
                ▶ 播放
            </button>
            <button id="vcl-btn-play-selected" ${!hasVideo ? "disabled" : ""} style="padding:2px 10px; background:#3b2d54; color:#e9d5ff; border:1px solid #7c3aed; border-radius:3px; cursor:pointer; font-size:11px; font-weight:bold;" title="仅在选中的分段实际范围内播放并在选中分段内循环 (自动跳过未选分段)">
                🔁 选段播放
            </button>
            <button id="vcl-btn-step-forward" ${!hasVideo ? "disabled" : ""} style="padding:2px 7px; background:#333644; color:#d1d5db; border:1px solid #4b5063; border-radius:3px; cursor:pointer; font-size:10px;" title="规则步进 (→)">
                步进 ▶
            </button>
            <div style="display:flex; align-items:center; gap:3px; margin-left:6px; background:#1a1b22; padding:1px 6px; border-radius:3px; border:1px solid #373a4a;" title="编辑器预览分辨率（百万像素，0 为原分辨率；仅影响编辑器预览画面与加载速度，不影响输出与裁切坐标精度）">
                <span style="color:#8d93a5; font-size:10px;">预览</span>
                <input id="vcl-input-preview-mp" type="number" min="0" max="100" step="0.01" value="${previewMegapixels.toFixed(2)}" ${!hasVideo ? "disabled" : ""} style="width:52px; padding:1px 3px; background:#11131a; color:#38bdf8; border:1px solid #3b4252; border-radius:2px; font-size:10px; font-family:monospace; text-align:right; outline:none;" />
                <span style="color:#8d93a5; font-size:10px;">MP</span>
            </div>
        </div>

        <div style="display:flex; align-items:center; gap:4px; z-index:10;">
            <div style="display:flex; align-items:center; gap:4px; background:#1a1b22; padding:2px 8px; border-radius:3px; border:1px solid #373a4a; color:#8d93a5;">
                <span id="vcl-top-curfps" style="color:#a78bfa; font-weight:bold;">${hasVideo ? `${formatFpsLabel(currentFps)}fps` : "--"}</span>
                <span>/</span>
                <span id="vcl-top-origfps" style="color:#9ca3af;">${hasVideo ? `${formatFpsLabel(originalFps)}fps` : "--"}</span>
            </div>
        </div>
    `;
    leftPanel.appendChild(topControlBar);

    // ==========================================================================
    // 3. 复合视频轨道容器 (总高 126px)
    // ==========================================================================
    const trackArea = document.createElement("div");
    trackArea.style.cssText = `
        height: 126px;
        background: #1a1b22;
        display: flex;
        flex-direction: column;
        position: relative;
        overflow: hidden;
        flex-shrink: 0;
    `;
    leftPanel.appendChild(trackArea);

    const customScrollTrack = document.createElement("div");
    customScrollTrack.style.cssText = `
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        height: 3px;
        background: rgba(42, 45, 60, 0.85);
        z-index: 50;
        cursor: pointer;
        transition: height 0.15s;
    `;
    const customScrollThumb = document.createElement("div");
    customScrollThumb.style.cssText = `
        position: absolute;
        top: 0;
        bottom: 0;
        background: rgba(99, 102, 241, 0.9);
        border-radius: 2px;
        cursor: grab;
        touch-action: none;
        transition: background-color 0.15s;
    `;
    customScrollTrack.appendChild(customScrollThumb);
    trackArea.appendChild(customScrollTrack);

    customScrollTrack.onmouseenter = () => { customScrollTrack.style.height = "5px"; };
    customScrollTrack.onmouseleave = () => { customScrollTrack.style.height = "3px"; };

    const trackScroll = document.createElement("div");
    trackScroll.style.cssText = `
        flex: 1;
        overflow-x: auto;
        overflow-y: hidden;
        position: relative;
        scrollbar-width: none;
    `;
    trackArea.appendChild(trackScroll);

    const trackContent = document.createElement("div");
    trackContent.style.cssText = `
        position: relative;
        height: 100%;
        min-width: 100%;
    `;
    trackScroll.appendChild(trackContent);

    function updateCustomScrollbar() {
        const clientW = trackScroll.clientWidth;
        const scrollW = trackScroll.scrollWidth;
        const scrollL = trackScroll.scrollLeft;
        const maxScroll = Math.max(0, scrollW - clientW);

        if (maxScroll <= 0 || clientW <= 0) {
            customScrollThumb.style.display = "none";
            return;
        }
        customScrollThumb.style.display = "block";
        const thumbW = Math.max(28, (clientW / scrollW) * clientW);
        const maxThumbL = clientW - thumbW;
        const thumbL = (scrollL / maxScroll) * maxThumbL;

        customScrollThumb.style.width = `${thumbW}px`;
        customScrollThumb.style.transform = `translateX(${thumbL}px)`;
    }

    trackScroll.onscroll = updateCustomScrollbar;

    customScrollTrack.onmousedown = (e) => {
        if (e.target === customScrollThumb) return;
        const rect = customScrollTrack.getBoundingClientRect();
        const clickRatio = (e.clientX - rect.left) / rect.width;
        trackScroll.scrollLeft = clickRatio * (trackScroll.scrollWidth - trackScroll.clientWidth);
    };

    customScrollThumb.onpointerdown = (e) => {
        if (e.pointerType !== "touch" && e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        const startX = e.clientX;
        const startScrollLeft = trackScroll.scrollLeft;
        const clientW = trackScroll.clientWidth;
        const maxScroll = trackScroll.scrollWidth - clientW;
        const thumbW = customScrollThumb.offsetWidth;
        const maxThumbL = clientW - thumbW;
        customScrollThumb.style.cursor = "grabbing";

        bindRobustPointerDrag(customScrollThumb, e, {
            onMove: (ev) => {
                const dx = ev.clientX - startX;
                if (maxThumbL > 0) {
                    const deltaScroll = (dx / maxThumbL) * maxScroll;
                    trackScroll.scrollLeft = startScrollLeft + deltaScroll;
                }
            },
            onEnd: () => {
                customScrollThumb.style.cursor = "grab";
            }
        });
    };

    // 🌟 鼠标在轨道区域直接通过滚轮横向左右滑动 🌟
    trackArea.addEventListener("wheel", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        trackScroll.scrollLeft += delta;
        updateCustomScrollbar();
    }, { passive: false });

    // ==========================================================================
    // 4. 轨道下方控制栏 (高 28px)
    // ==========================================================================
    const bottomControlBar = document.createElement("div");
    bottomControlBar.style.cssText = `
        height: 28px;
        background: #272933;
        border-top: 1px solid #3a3d4a;
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0 12px;
        font-size: 11px;
        font-family: monospace;
        flex-shrink: 0;
        user-select: none;
    `;
    bottomControlBar.innerHTML = `
        <div style="display:flex; align-items:center; gap:8px;">
            <button id="vcl-btn-split-shot" ${!hasVideo ? "disabled" : ""} style="padding:2px 8px; background:#363a48; color:#f3f4f6; border:1px solid #50576b; border-radius:3px; cursor:pointer; font-size:11px; display:flex; align-items:center; gap:4px;" title="在当前播放头切断镜头 (快捷键 X)">
                <span style="color:#d8b4fe;">🎬</span>
                <span>切镜头 (X)</span>
            </button>
            <button id="vcl-btn-split-seg" ${!hasVideo ? "disabled" : ""} style="padding:2px 8px; background:#333644; color:#e5e7eb; border:1px solid #4b5063; border-radius:3px; cursor:pointer; font-size:11px; display:flex; align-items:center; gap:4px;" title="在当前播放头切断分段 (快捷键 S)">
                <span style="color:#67e8f9;">✂️</span>
                <span>切分段 (S)</span>
            </button>
        </div>

        <div style="display:flex; align-items:center; gap:6px;">
            <span style="font-size:10px; color:#9ca3af;">缩放:</span>
            <button id="vcl-btn-zoom-out" style="padding:1px 5px; background:#333644; color:#d1d5db; border:1px solid #4b5063; border-radius:3px; cursor:pointer; font-size:10px;" title="缩小时间轴">
                －
            </button>
            <input id="vcl-slider-zoom" type="range" min="2" max="40" step="1" value="${pxPerFrame}" style="width:75px; height:4px; accent-color:#9ca3af; cursor:pointer;" />
            <button id="vcl-btn-zoom-in" style="padding:1px 5px; background:#333644; color:#d1d5db; border:1px solid #4b5063; border-radius:3px; cursor:pointer; font-size:10px;" title="放大时间轴">
                ＋
            </button>
            <span id="vcl-zoom-text" style="font-size:10px; font-family:monospace; color:#d1d5db; width:28px; text-align:right;">${pxPerFrame}px</span>
        </div>
    `;
    leftPanel.appendChild(bottomControlBar);

    // --- 中间可拖拽分割条 ---
    const splitter = document.createElement("div");
    splitter.style.cssText = `
        width: 6px;
        background: #2c2e3a;
        cursor: col-resize;
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 20;
        flex-shrink: 0;
        border-left: 1px solid #3a3d4a;
        border-right: 1px solid #3a3d4a;
        transition: background-color 0.15s;
    `;
    splitter.innerHTML = `<div style="width:1px; height:24px; background:#6b7280;"></div>`;
    mainWorkspace.appendChild(splitter);

    // --- 右侧边栏 ---
    const rightSidebar = document.createElement("div");
    rightSidebar.style.cssText = `
        width: ${sidebarWidth}px;
        background: #21232c;
        display: flex;
        flex-direction: column;
        flex-shrink: 0;
        min-width: 440px;
        max-width: 800px;
        overflow: hidden;
    `;
    mainWorkspace.appendChild(rightSidebar);

    splitter.onpointerdown = (e) => {
        if (e.pointerType !== "touch" && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const startClientX = e.clientX;
        const startW = sidebarWidth;
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";

        bindRobustPointerDrag(splitter, e, {
            onMove: (moveEvt) => {
                const dx = moveEvt.clientX - startClientX;
                sidebarWidth = Math.max(440, Math.min(800, startW - dx));
                rightSidebar.style.width = `${sidebarWidth}px`;
            },
            onEnd: () => {
                document.body.style.cursor = "default";
                document.body.style.userSelect = "auto";
            }
        });
    };

    // 右侧各板块
    const previewSettingsBlock = document.createElement("div");
    previewSettingsBlock.style.cssText = `padding:8px 12px; background:#20222a; border-bottom:1px solid #3a3d4a; display:flex; flex-direction:column; gap:8px; font-family:monospace; font-size:11px; flex-shrink:0;`;
    rightSidebar.appendChild(previewSettingsBlock);

    const ruleBlock = document.createElement("div");
    ruleBlock.style.cssText = `padding:8px 12px; background:#252732; border-bottom:1px solid #3a3d4a; display:flex; flex-direction:column; gap:6px; font-family:monospace; font-size:11px; flex-shrink:0;`;
    rightSidebar.appendChild(ruleBlock);

    const autoSegBlock = document.createElement("div");
    autoSegBlock.style.cssText = `padding:8px 12px; background:#20222a; border-bottom:1px solid #3a3d4a; display:flex; flex-direction:column; gap:6px; font-family:monospace; font-size:11px; flex-shrink:0;`;
    rightSidebar.appendChild(autoSegBlock);

    const tailBlock = document.createElement("div");
    tailBlock.style.cssText = `padding:6px 12px; background:#1a1c22; border-bottom:1px solid #353846; display:flex; align-items:center; justify-content:space-between; font-family:monospace; font-size:11px; flex-shrink:0;`;
    rightSidebar.appendChild(tailBlock);

    const mergeBlock = document.createElement("div");
    mergeBlock.style.cssText = `height:32px; padding:0 12px; background:#1e2027; border-bottom:1px solid #353846; display:flex; align-items:center; justify-content:space-between; font-family:monospace; font-size:11px; flex-shrink:0;`;
    rightSidebar.appendChild(mergeBlock);

    const tableTabBar = document.createElement("div");
    tableTabBar.style.cssText = `height:32px; padding:0 12px; background:#1e2028; border-bottom:1px solid #353847; display:flex; align-items:center; justify-content:space-between; font-family:monospace; font-size:11px; flex-shrink:0;`;
    rightSidebar.appendChild(tableTabBar);

    const tableScroll = document.createElement("div");
    tableScroll.style.cssText = `flex:1; overflow-y:auto; background:#16171e; position:relative;`;
    rightSidebar.appendChild(tableScroll);

    // 🌟 右侧面板独立底部操作栏：按钮全部右对齐，应用分段改为保存分段 🌟
    const sidebarBottomBar = document.createElement("div");
    sidebarBottomBar.style.cssText = `
        height: 36px;
        padding: 0 12px;
        background: #272933;
        border-top: 1px solid #3a3d4a;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 8px;
        font-size: 11px;
        font-family: monospace;
        flex-shrink: 0;
    `;
    sidebarBottomBar.innerHTML = `
        <button id="vcl-sidebar-btn-close" style="padding:4px 14px; background:#363847; color:#d1d5db; border:1px solid #4a4d61; border-radius:3px; cursor:pointer; font-size:11px; font-weight:500;">
            关闭
        </button>
        <button id="vcl-sidebar-btn-apply" style="padding:4px 16px; background:#2563eb; color:#ffffff; font-weight:bold; border:1px solid #60a5fa; border-radius:3px; cursor:pointer; font-size:11px;">
            保存分段
        </button>
    `;
    rightSidebar.appendChild(sidebarBottomBar);
    document.body.appendChild(overlay);
    // 状态推导辅助函数
    // ==========================================================================
    function getDerivedShots() {
        return deriveShotsFromList(shots, totalFrames);
    }

    function calculateSegments() {
        return computeSegmentsFromState(getDerivedShots(), rawSegments, appliedRuleA, appliedRuleB, tailHandling);
    }

    // 统一的自动分段切分算法（供初始化元数据校验、帧率重算与自动分段按钮共用）
    function splitShotIntoSegments(shot, getNextId) {
        const shotTotalFrames = (shot.end !== undefined ? shot.end : totalFrames - 1) - shot.start + 1;
        if (shotTotalFrames <= 0) return [];

        if (autoSegLength <= 0) {
            return [{
                id: getNextId(),
                start: shot.start,
                offset: 0,
                length: shotTotalFrames,
                enabled: true,
                text: ""
            }];
        }

        const segLen = Math.max(1, autoSegLength);
        const overlapVal = Math.max(0, Math.min(segLen - 1, autoSegOverlap));
        const netStep = Math.max(1, segLen - overlapVal);
        const rA = Math.max(0, appliedRuleA);
        const rB = Math.max(1, appliedRuleB);
        const minAllowedLen = rA > 0 ? rA : rB;
        const shotEnd = shot.end !== undefined ? shot.end : shot.start + shotTotalFrames - 1;

        const shotSegs = [];

        if (shotTotalFrames <= segLen) {
            shotSegs.push({
                id: getNextId(),
                start: shot.start,
                offset: 0,
                length: shotTotalFrames,
                enabled: true,
                text: ""
            });
        } else {
            shotSegs.push({
                id: getNextId(),
                start: shot.start,
                offset: 0,
                length: segLen,
                enabled: true,
                text: ""
            });

            let curValidStart = shot.start + segLen;
            let loopGuard = 0;

            while (curValidStart <= shotEnd) {
                if (++loopGuard > 10000) {
                    console.warn("[VideoClipLoader] 触发分段切分熔断保护");
                    break;
                }
                const remainingNewFrames = shotEnd - curValidStart + 1;

                if (remainingNewFrames >= netStep) {
                    shotSegs.push({
                        id: getNextId(),
                        start: curValidStart,
                        offset: overlapVal,
                        length: segLen,
                        enabled: true,
                        text: ""
                    });
                    curValidStart += netStep;
                } else {
                    const tailPhysicalLen = overlapVal + remainingNewFrames;

                    if (mergeShortTail && tailPhysicalLen < minAllowedLen && shotSegs.length > 0) {
                        const prevSeg = shotSegs[shotSegs.length - 1];
                        const prevActualStart = prevSeg.start - prevSeg.offset;
                        prevSeg.length = shotEnd - prevActualStart + 1;
                    } else {
                        shotSegs.push({
                            id: getNextId(),
                            start: curValidStart,
                            offset: overlapVal,
                            length: tailPhysicalLen,
                            enabled: true,
                            text: ""
                        });
                    }
                    break;
                }
            }
        }
        return shotSegs;
    }

    function isRuleDraftDirty() {
        const effDraftOverlapA = syncOverlapWithLength ? draftRuleA : draftCustomOverlapA;
        const effDraftOverlapB = syncOverlapWithLength ? draftRuleB : draftCustomOverlapB;
        const effAppliedOverlapA = appliedSyncOverlap ? appliedRuleA : appliedCustomOverlapA;
        const effAppliedOverlapB = appliedSyncOverlap ? appliedRuleB : appliedCustomOverlapB;

        return (
            draftRuleA !== appliedRuleA ||
            draftRuleB !== appliedRuleB ||
            syncOverlapWithLength !== appliedSyncOverlap ||
            (!syncOverlapWithLength && (
                effDraftOverlapA !== effAppliedOverlapA ||
                effDraftOverlapB !== effAppliedOverlapB
            ))
        );
    }

    // 🌟 按照长度规则 a + bn 吸附当前帧索引 (完全对齐 App.tsx snapFrameToRule) 🌟
    function snapFrameToRule(rawFrame) {
        const clamped = Math.max(0, Math.min(totalFrames - 1, rawFrame));
        const segments = calculateSegments();
        if (segments.length === 0) return clamped;

        const bStep = Math.max(1, appliedRuleB);
        const aBase = Math.max(0, appliedRuleA);

        let curSegIdx = -1;
        for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            const nextSeg = segments[i + 1];
            const boundaryEnd = nextSeg ? nextSeg.validRangeStart : totalFrames + 1;
            if (clamped >= seg.validRangeStart && clamped < boundaryEnd) {
                curSegIdx = i;
                break;
            }
        }

        if (curSegIdx === -1) {
            if (clamped < segments[0].validRangeStart) return segments[0].actualStart;
            curSegIdx = segments.length - 1;
        }

        const curSeg = segments[curSegIdx];
        const nextSeg = segments[curSegIdx + 1];
        const maxBoundary = nextSeg ? nextSeg.validRangeStart : totalFrames - 1;

        const basePoint = curSeg.actualStart;
        const delta = clamped - basePoint;

        if (delta <= 0) return basePoint;

        if (delta <= aBase) {
            if (aBase > 0 && delta >= aBase / 2) {
                return Math.min(maxBoundary, basePoint + aBase);
            }
            return basePoint;
        }

        const n = Math.round((delta - aBase) / bStep);
        const snappedDelta = aBase + Math.max(0, n) * bStep;

        return Math.min(maxBoundary, basePoint + snappedDelta);
    }

    // 🌟 核心双轨计算：获取当前播放头位置下，磁吸橙色裁切头所在的合法规则帧 🌟
    function getCropSnapperFrame(frame) {
        if (!hasVideo || totalFrames <= 0) return 0;
        return snapFrameToRule(frame !== undefined ? frame : currentFrame);
    }

    // 🌟 按照长度规则 a + bn 精准步进/步退播放头 (完全复刻 App.tsx stepPlayheadByRule) 🌟
    function stepPlayheadByRule(direction) {
        if (!hasVideo || totalFrames <= 0) return;
        pausePlayback(false);
        const segments = calculateSegments();
        if (segments.length === 0) return;

        const bStep = Math.max(1, appliedRuleB);
        const aBase = Math.max(0, appliedRuleA);

        let curSegIdx = -1;
        for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            const nextSeg = segments[i + 1];
            const boundaryEnd = nextSeg ? nextSeg.validRangeStart : totalFrames + 1;
            if (currentFrame >= seg.validRangeStart && currentFrame < boundaryEnd) {
                curSegIdx = i;
                break;
            }
        }

        if (curSegIdx === -1) {
            if (currentFrame < segments[0].validRangeStart) {
                seekToFrame(direction === "forward" ? segments[0].validRangeStart : segments[0].actualStart);
            } else {
                seekToFrame(totalFrames - 1);
            }
            return;
        }

        const curSeg = segments[curSegIdx];
        const nextSeg = segments[curSegIdx + 1];
        const basePoint = curSeg.actualStart;
        const maxBoundary = nextSeg ? nextSeg.validRangeStart : totalFrames - 1;

        if (direction === "forward") {
            const delta = currentFrame - basePoint;
            let candidate;
            if (delta < aBase) {
                candidate = basePoint + aBase;
            } else {
                const currentN = Math.floor((delta - aBase) / bStep);
                candidate = basePoint + aBase + (currentN + 1) * bStep;
            }

            if (candidate < maxBoundary) {
                seekToFrame(Math.min(totalFrames - 1, candidate));
            } else if (nextSeg) {
                const nextBase = nextSeg.actualStart;
                const nextTargetDelta = aBase > 0 ? aBase : bStep;
                seekToFrame(Math.max(nextSeg.validRangeStart, Math.min(totalFrames - 1, nextBase + nextTargetDelta)));
            } else {
                seekToFrame(totalFrames - 1);
            }
        } else {
            // backward（向左后退）
            const delta = currentFrame - basePoint;
            let targetFrame = null;

            if (delta > aBase) {
                const currentN = Math.ceil((delta - aBase) / bStep);
                const targetN = currentN - 1;
                const cand = targetN <= 0 ? basePoint + aBase : basePoint + aBase + targetN * bStep;
                // 如果计算出的候选点比当前帧小，且在当前分段有效范围内，则采用
                if (cand < currentFrame && cand >= curSeg.validRangeStart) {
                    targetFrame = cand;
                } else if (currentFrame > curSeg.validRangeStart) {
                    targetFrame = curSeg.validRangeStart;
                }
            } else if (delta === aBase && aBase > 0) {
                if (currentFrame > curSeg.validRangeStart) {
                    targetFrame = curSeg.validRangeStart;
                }
            } else if (currentFrame > curSeg.validRangeStart) {
                targetFrame = curSeg.validRangeStart;
            }

            // 当当前帧已经等于或小于 validRangeStart，或者在当前段内无法继续向左移动时，跨越到上一分段！
            if (targetFrame === null || targetFrame >= currentFrame) {
                if (curSegIdx > 0) {
                    const prevSeg = segments[curSegIdx - 1];
                    const prevBase = prevSeg.actualStart;
                    const prevMaxLimit = curSeg.validRangeStart;
                    const prevTotalDelta = prevMaxLimit - prevBase;

                    if (prevTotalDelta > aBase) {
                        const maxN = Math.floor((prevTotalDelta - aBase) / bStep);
                        const cand = prevBase + aBase + maxN * bStep;
                        if (cand < prevMaxLimit) {
                            targetFrame = Math.max(prevSeg.validRangeStart, cand);
                        } else if (maxN > 0) {
                            targetFrame = Math.max(prevSeg.validRangeStart, prevBase + aBase + (maxN - 1) * bStep);
                        } else {
                            targetFrame = Math.max(prevSeg.validRangeStart, prevBase + aBase);
                        }
                    } else if (prevBase + aBase < prevMaxLimit) {
                        targetFrame = Math.max(prevSeg.validRangeStart, prevBase + aBase);
                    } else {
                        targetFrame = prevSeg.validRangeStart;
                    }

                    // 兜底保护：若上述计算仍未小于当前帧，强制跳至前一分段的有效起点或末尾
                    if (targetFrame >= currentFrame) {
                        targetFrame = Math.max(0, currentFrame - 1);
                    }
                } else {
                    // 已经是第 0 分段，若大于实际起点则退到实际起点，否则停留在 0
                    if (currentFrame > curSeg.actualStart) {
                        targetFrame = curSeg.actualStart;
                    } else {
                        targetFrame = 0;
                    }
                }
            }

            seekToFrame(Math.max(0, targetFrame));
        }
    }

    function teardownPreviewVideo() {
        if (previewErrorTimer) {
            clearTimeout(previewErrorTimer);
            previewErrorTimer = null;
        }
        previewErrorRetryCount = 0;
        activePreviewStreamKey = "";
        try {
            videoEl.pause();
            videoEl.onloadeddata = null;
            videoEl.onerror = null;
            videoEl.ontimeupdate = null;
            videoEl.removeAttribute("src");
            videoEl.load();
        } catch (e) { }
    }

    function refreshPreviewStream(forceReload = false) {
        if (!hasVideo || isEditorClosed) {
            teardownPreviewVideo();
            videoEl.style.display = "none";
            emptyNotice.style.display = "flex";
            return;
        }
        const streamKey = `${currentVideoPath}|${currentFps}|${previewMegapixels.toFixed(2)}`;
        if (!forceReload && streamKey === activePreviewStreamKey && videoEl.getAttribute("src")) {
            return;
        }

        // 切换新流前先彻底销毁旧播放管线，避免旧解码/缓冲残留
        teardownPreviewVideo();
        activePreviewStreamKey = streamKey;

        const streamUrl = api.apiURL(`/tools_test/video_clip_loader/preview?video_path=${encodeURIComponent(currentVideoPath)}&fps=${currentFps}&mp=${previewMegapixels.toFixed(2)}&t=${Date.now()}`);

        // 当视频流第一批数据就绪时，重置重试计数并 seek 到当前播放头
        videoEl.onloadeddata = () => {
            if (isEditorClosed || activePreviewStreamKey !== streamKey) return;
            previewErrorRetryCount = 0;
            if (currentFps > 0) {
                seekToFrame(currentFrame);
            }
            updateCropOverlayUI();
            updateCropInputs();
        };

        // 监听错误并按有限次数退避恢复，忽略主动中断错误
        videoEl.onerror = () => {
            if (isEditorClosed || !hasVideo || activePreviewStreamKey !== streamKey) return;
            const errCode = videoEl.error ? videoEl.error.code : 0;
            if (errCode === 1) return; // MEDIA_ERR_ABORTED
            if (previewErrorRetryCount >= MAX_PREVIEW_ERROR_RETRIES) {
                console.warn("[VideoClipLoader] 预览视频流重试已达上限，停止自动重试");
                return;
            }
            previewErrorRetryCount += 1;
            const retryDelay = 300 * previewErrorRetryCount;
            console.warn(`[VideoClipLoader] 预览视频流遇到解码或边界异常，第 ${previewErrorRetryCount}/${MAX_PREVIEW_ERROR_RETRIES} 次重试`);
            if (previewErrorTimer) clearTimeout(previewErrorTimer);
            previewErrorTimer = setTimeout(() => {
                previewErrorTimer = null;
                if (!isEditorClosed && hasVideo && activePreviewStreamKey === streamKey && videoEl.error) {
                    videoEl.src = streamUrl;
                    videoEl.load();
                }
            }, retryDelay);
        };

        videoEl.src = streamUrl;
        videoEl.style.display = "block";
        emptyNotice.style.display = "none";
    }

    function updatePlayheadUI(f) {
        currentFrame = Math.max(0, Math.min(totalFrames - 1, f));
        const topCurFrame = document.getElementById("vcl-top-curframe");
        if (topCurFrame) topCurFrame.textContent = String(currentFrame);
        const topTotalFrame = document.getElementById("vcl-top-totalframe");
        if (topTotalFrame) topTotalFrame.textContent = `/ ${hasVideo && totalFrames > 0 ? totalFrames - 1 : "--"}`;

        const playhead = document.getElementById("vcl-playhead");
        if (playhead) playhead.style.left = `${currentFrame * pxPerFrame}px`;

        // 同步更新磁吸橙色裁切头位置
        const cropSnapper = document.getElementById("vcl-crop-snapper");
        if (cropSnapper) {
            const snapF = getCropSnapperFrame(currentFrame);
            cropSnapper.style.left = `${snapF * pxPerFrame}px`;
            // 若与播放头完全重合，隐藏提示游标，让其自然隐于红线下
            cropSnapper.title = `磁吸分段裁切点: 第 ${snapF} 帧 (当前播放头: ${currentFrame})`;
        }
    }

    function pausePlayback(snapToCurrentFrame = true) {
        if (!isPlaying && !isPlayingSelected) return;
        isPlaying = false;
        isPlayingSelected = false;
        videoEl.pause();
        if (playInterval) {
            cancelAnimationFrame(playInterval);
            clearInterval(playInterval);
            playInterval = null;
        }
        const playBtn = document.getElementById("vcl-btn-play-pause");
        if (playBtn) playBtn.textContent = "▶ 播放";
        const playSelBtn = document.getElementById("vcl-btn-play-selected");
        if (playSelBtn) {
            playSelBtn.textContent = "🔁 选段播放";
            playSelBtn.style.background = "#3b2d54";
            playSelBtn.style.borderColor = "#7c3aed";
            playSelBtn.style.color = "#e9d5ff";
        }
        if (snapToCurrentFrame && hasVideo && totalFrames > 0) {
            seekToFrame(currentFrame);
        }
    }

    function getSelectedRanges() {
        const segments = calculateSegments();
        const selSegs = segments.filter(s => selectedSegIds.includes(s.id) && s.enabled);
        if (selSegs.length === 0) return [];

        const sortedRanges = selSegs
            .map(s => ({ start: s.actualStart, end: s.actualEnd }))
            .sort((a, b) => a.start - b.start);

        const merged = [];
        for (const r of sortedRanges) {
            if (merged.length === 0) {
                merged.push({ start: r.start, end: r.end });
            } else {
                const last = merged[merged.length - 1];
                if (r.start <= last.end + 1) {
                    last.end = Math.max(last.end, r.end);
                } else {
                    merged.push({ start: r.start, end: r.end });
                }
            }
        }
        return merged;
    }

    function seekToFrame(f) {
        if (!hasVideo || totalFrames <= 0) return;
        currentFrame = Math.max(0, Math.min(totalFrames - 1, f));

        // 🌟 帧中点精准寻道与防越界保护 🌟
        if (currentFps > 0 && videoEl.readyState >= 1) {
            // 定位到当前帧区间的中点 (f + 0.5) / fps，避免 WebM 1ms 整数时间戳取整与浮点误差导致落回上一帧
            let targetTime = (currentFrame + 0.5) / currentFps;
            const clampToMaxEnd = (maxEnd) => {
                if (!(maxEnd > 0)) return;
                const fullLastMidpointGuard = (totalFrames - 0.25) / currentFps;
                const endMargin = maxEnd > fullLastMidpointGuard ? Math.min(0.0005, 0.1 / currentFps) : 0;
                targetTime = Math.min(targetTime, Math.max(0, maxEnd - endMargin));
            };
            if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
                clampToMaxEnd(videoEl.duration);
            } else if (videoEl.seekable && videoEl.seekable.length > 0) {
                const maxSeek = videoEl.seekable.end(videoEl.seekable.length - 1);
                clampToMaxEnd(maxSeek);
            }
            try {
                videoEl.currentTime = targetTime;
            } catch (e) {
                console.warn("[VideoClipLoader] seek 操作被浏览器拦截:", e);
            }
        }

        updatePlayheadUI(currentFrame);
    }

    function togglePlay() {
        if (!hasVideo || totalFrames <= 0) return;
        const playBtn = document.getElementById("vcl-btn-play-pause");
        if (isPlaying) {
            pausePlayback();
        } else {
            if (isPlayingSelected) {
                pausePlayback();
            }
            // 如果已经在最后一帧，自动从第 0 帧重头播放
            if (currentFrame >= totalFrames - 1) {
                seekToFrame(0);
            }
            isPlaying = true;
            if (playBtn) playBtn.textContent = "⏸ 暂停";
            videoEl.muted = false;
            videoEl.volume = 1.0;

            const playPromise = videoEl.play();
            if (playPromise !== undefined) {
                playPromise.catch(err => {
                    console.warn("[VideoClipLoader] 播放失败或被拦截:", err);
                    pausePlayback(false);
                });
            }

            const syncPlayheadLoop = () => {
                if (!isPlaying) return;
                if (currentFps > 0) {
                    const f = Math.min(totalFrames - 1, Math.floor(videoEl.currentTime * currentFps));
                    if (f !== currentFrame) {
                        updatePlayheadUI(f);
                    }
                }
                // 自动循环播放
                if (videoEl.ended || (totalFrames > 0 && currentFps > 0 && videoEl.currentTime >= (totalFrames / currentFps) - 0.03)) {
                    videoEl.currentTime = 0;
                    updatePlayheadUI(0);
                }
                playInterval = requestAnimationFrame(syncPlayheadLoop);
            };
            playInterval = requestAnimationFrame(syncPlayheadLoop);
        }
    }

    function togglePlaySelected() {
        if (!hasVideo || totalFrames <= 0) return;
        const playSelBtn = document.getElementById("vcl-btn-play-selected");
        const playBtn = document.getElementById("vcl-btn-play-pause");

        if (isPlayingSelected) {
            pausePlayback();
            return;
        }

        if (isPlaying) {
            pausePlayback();
        }

        let currentRanges = getSelectedRanges();
        if (currentRanges.length === 0) {
            const segments = calculateSegments();
            if (segments.length > 0) {
                selectedSegIds = [segments[0].id];
                renderTable();
                renderTrack();
                currentRanges = getSelectedRanges();
            }
        }
        if (currentRanges.length === 0) return;

        let inRange = false;
        for (const r of currentRanges) {
            if (currentFrame >= r.start && currentFrame <= r.end) {
                inRange = true;
                break;
            }
        }
        const firstRange = currentRanges[0];
        const lastRange = currentRanges[currentRanges.length - 1];
        if (!inRange || currentFrame >= lastRange.end) {
            seekToFrame(firstRange.start);
        }

        isPlayingSelected = true;
        if (playSelBtn) {
            playSelBtn.textContent = "⏸ 选段暂停";
            playSelBtn.style.background = "#7c3aed";
            playSelBtn.style.borderColor = "#c084fc";
            playSelBtn.style.color = "#ffffff";
        }
        if (playBtn) playBtn.textContent = "▶ 播放";

        videoEl.muted = false;
        videoEl.volume = 1.0;

        const playPromise = videoEl.play();
        if (playPromise !== undefined) {
            playPromise.catch(err => {
                console.warn("[VideoClipLoader] 选段播放被拦截:", err);
                pausePlayback(false);
            });
        }

        const syncSelectedLoop = () => {
            if (!isPlayingSelected) return;
            const ranges = getSelectedRanges();
            if (ranges.length === 0) {
                pausePlayback();
                return;
            }

            if (currentFps > 0) {
                const f = Math.min(totalFrames - 1, Math.floor(videoEl.currentTime * currentFps));

                let currentRangeIdx = -1;
                for (let i = 0; i < ranges.length; i++) {
                    if (f >= ranges[i].start && f <= ranges[i].end) {
                        currentRangeIdx = i;
                        break;
                    }
                }

                if (currentRangeIdx !== -1) {
                    if (f !== currentFrame) {
                        updatePlayheadUI(f);
                    }
                    if (f >= ranges[currentRangeIdx].end) {
                        if (currentRangeIdx + 1 < ranges.length) {
                            seekToFrame(ranges[currentRangeIdx + 1].start);
                        } else {
                            seekToFrame(ranges[0].start);
                        }
                    }
                } else {
                    const nextRange = ranges.find(r => r.start > f);
                    if (nextRange) {
                        seekToFrame(nextRange.start);
                    } else {
                        seekToFrame(ranges[0].start);
                    }
                }
            }

            if (videoEl.ended) {
                seekToFrame(ranges[0].start);
            }

            playInterval = requestAnimationFrame(syncSelectedLoop);
        };

        playInterval = requestAnimationFrame(syncSelectedLoop);
    }

    // 🌟 检查是否有可合并分段 (支持多选相邻或单选非首段，完全复刻 App.tsx canMerge) 🌟
    function canMergeSegments() {
        if (selectedSegIds.length === 0) return false;
        const derivedShots = getDerivedShots();
        const sorted = [...rawSegments].sort((a, b) => a.start - b.start);

        if (selectedSegIds.length > 1) {
            for (const shot of derivedShots) {
                const segsInShot = sorted.filter(s => s.start >= shot.start && s.start <= shot.end);
                for (let i = 0; i < segsInShot.length - 1; i++) {
                    if (selectedSegIds.includes(segsInShot[i].id) && selectedSegIds.includes(segsInShot[i + 1].id)) {
                        return true;
                    }
                }
            }
        }

        if (selectedSegIds.length === 1) {
            const segments = calculateSegments();
            const segObj = segments.find(s => s.id === selectedSegIds[0]);
            return segObj ? !segObj.isFirstInShot : false;
        }

        return false;
    }

    function canMergeShotsFunc() {
        const derivedShots = getDerivedShots();
        const selShots = derivedShots.filter(s => selectedShotIdsForMerge.includes(s.id));
        if (selShots.length < 2) return false;
        for (let i = 1; i < selShots.length; i++) {
            if (selShots[i].index !== selShots[i - 1].index + 1) {
                return false;
            }
        }
        return true;
    }

    // ==========================================================================
    // 🎨 渲染右侧所有参数板块
    // ==========================================================================
    function renderRightPanels() {
        const outSzPreview = getEditorComputedOutputSize();
        const modeOptions = [
            { id: "输出尺寸为主", label: "输出尺寸为主", color: "#2563eb", border: "#60a5fa" },
            { id: "裁切框为主", label: "裁切框为主", color: "#059669", border: "#34d399" },
            { id: "完全自由", label: "完全自由", color: "#7c3aed", border: "#c084fc" }
        ];
        const modeButtonsHtml = modeOptions.map(m => {
            const active = draftSizeMode === m.id;
            return `<button class="vcl-mode-switch-btn" data-mode="${m.id}" style="padding:2px 8px; border-radius:3px; font-size:10px; font-weight:${active ? "bold" : "500"}; cursor:pointer; border:1px solid ${active ? m.border : "transparent"}; background:${active ? m.color : "transparent"}; color:${active ? "#ffffff" : "#9ca3af"}; transition:all 0.15s;">${m.label}</button>`;
        }).join("");

        let outputRowHtml = "";
        if (draftSizeMode === "裁切框为主") {
            outputRowHtml = `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; background:#1b1c24; padding:4px 8px; border-radius:4px; border:1px solid #343746;">
                    <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
                        <span style="font-weight:bold; color:#34d399; font-size:11px;">输出计算:</span>
                        <span style="color:#9ca3af; font-size:10px;">倍数:</span>
                        <div id="vcl-wrap-multiple" style="width:42px; height:20px;"></div>
                        <span style="color:#9ca3af; font-size:10px;">百万像素:</span>
                        <div id="vcl-wrap-megapixels" style="width:54px; height:20px;"></div>
                        <span style="color:#9ca3af; font-size:10px;">对齐:</span>
                        <select id="vcl-sel-align-mode" style="height:20px; background:#1b1c23; border:1px solid #3e4152; color:#f3f4f6; border-radius:3px; font-size:10px; font-family:monospace; padding:0 4px; cursor:pointer; outline:none;">
                            <option value="最近" ${draftAlignMode === "最近" ? "selected" : ""}>最近</option>
                            <option value="向上" ${draftAlignMode === "向上" ? "selected" : ""}>向上</option>
                            <option value="向下" ${draftAlignMode === "向下" ? "selected" : ""}>向下</option>
                        </select>
                    </div>
                    <span id="vcl-calc-output-size" style="font-size:10px; font-weight:bold; color:#c084fc; background:#161421; border:1px solid #4c3b6b; padding:2px 7px; border-radius:3px; font-family:monospace; white-space:nowrap;" title="只读：根据裁切比例、倍数与百万像素自动计算">
                        输出: ${outSzPreview.width} × ${outSzPreview.height}
                    </span>
                </div>
            `;
        } else {
            outputRowHtml = `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; background:#1b1c24; padding:4px 8px; border-radius:4px; border:1px solid #343746;">
                    <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                        <span style="font-weight:bold; color:${draftSizeMode === "完全自由" ? "#c084fc" : "#93c5fd"}; font-size:11px;">输出分辨率:</span>
                        <span style="color:#9ca3af; font-size:10px;">输出宽:</span>
                        <div id="vcl-wrap-width" style="width:48px; height:20px;"></div>
                        <span style="color:#9ca3af; font-size:10px;">输出高:</span>
                        <div id="vcl-wrap-height" style="width:48px; height:20px;"></div>
                        <button id="vcl-btn-reset-res" style="padding:1px 5px; background:#2b263d; color:#93c5fd; border:1px solid #3b4259; border-radius:3px; font-size:11px; cursor:pointer;" title="复位为0×0（0为按裁切尺寸输出）">
                            ⟲
                        </button>
                    </div>
                    <span style="font-size:10px; color:#6b7280; white-space:nowrap;">
                        原视频: ${originalWidth > 0 && originalHeight > 0 ? `${originalWidth}×${originalHeight}` : "--"}
                    </span>
                </div>
            `;
        }

        const ratioControlRowHtml = (draftSizeMode === "输出尺寸为主")
            ? `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; padding-top:2px; border-top:1px dashed #2a2e3d;">
                    <span style="font-size:10px; color:#6b7280;">模式说明: 裁切框严格锁定输出尺寸纵横比</span>
                    <span id="vcl-crop-ratio-label" style="font-size:10px; color:#7dd3fc; font-family:monospace; white-space:nowrap;">
                        比例 ${getEditorEffectiveCropRatio().toFixed(2)}:1 (锁)
                    </span>
                </div>
            `
            : `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; padding-top:3px; border-top:1px dashed #2a2e3d;">
                    <div style="display:flex; align-items:center; gap:4px;">
                        <span style="font-weight:bold; color:#7dd3fc; font-size:10px;">裁切比例:</span>
                        <div id="vcl-wrap-crop-ratio-w" style="width:44px; height:20px;"></div>
                        <span style="color:#9ca3af; font-weight:bold;">:</span>
                        <div id="vcl-wrap-crop-ratio-h" style="width:44px; height:20px;"></div>
                        <button id="vcl-btn-reset-ratio-11" style="padding:1px 5px; background:#1e293b; color:#7dd3fc; border:1px solid #334155; border-radius:3px; font-size:10px; cursor:pointer;" title="快速重置比例为 1:1">
                            1:1
                        </button>
                    </div>
                    <span id="vcl-crop-ratio-label" style="font-size:10px; color:#34d399; font-family:monospace; white-space:nowrap;"></span>
                </div>
            `;

        previewSettingsBlock.innerHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
                <div style="display:flex; align-items:center; gap:6px; min-width:0;">
                    <span style="font-weight:bold; color:#e5e7eb; font-size:11px; white-space:nowrap;">尺寸与裁切</span>
                    <div style="display:flex; align-items:center; gap:2px; background:#14151b; padding:2px; border-radius:4px; border:1px solid #323543;">
                        ${modeButtonsHtml}
                    </div>
                </div>
                <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
                    <span id="vcl-preview-notice" style="font-size:10px; color:#34d399; font-weight:bold;"></span>
                    <button id="vcl-btn-fetch-workflow" style="padding:2px 8px; background:#252836; color:#93c5fd; border:1px solid rgba(59,130,246,0.5); border-radius:3px; font-size:10px; font-weight:bold; cursor:pointer; white-space:nowrap;" title="按当前模式开放端口从上游节点获取分辨率或比例">
                        从上游节点获取
                    </button>
                </div>
            </div>
            <!-- 输出分辨率行（随模式切换） -->
            ${outputRowHtml}
            <!-- 物理裁切行 -->
            <div style="display:flex; flex-direction:column; gap:5px; background:#181a22; padding:5px 8px; border-radius:4px; border:1px solid #323545;">
                <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">
                    <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
                        <span style="font-weight:bold; color:#38bdf8; font-size:11px;">物理裁切:</span>
                        <span style="color:#9ca3af; font-size:10px;">起点x:</span>
                        <div id="vcl-wrap-crop-x" style="width:44px; height:20px;"></div>
                        <span style="color:#9ca3af; font-size:10px;">起点y:</span>
                        <div id="vcl-wrap-crop-y" style="width:44px; height:20px;"></div>
                        <span style="color:#9ca3af; font-size:10px;">长度x:</span>
                        <div id="vcl-wrap-crop-w" style="width:48px; height:20px;"></div>
                        <span style="color:#9ca3af; font-size:10px;">长度y:</span>
                        <div id="vcl-wrap-crop-h" style="width:48px; height:20px;"></div>
                    </div>
                    <button id="vcl-btn-reset-crop" style="padding:1px 6px; background:#1e293b; color:#38bdf8; border:1px solid #0284c7; border-radius:3px; font-size:11px; cursor:pointer;" title="按当前比例重置为最大居中裁切范围">
                        ⟲
                    </button>
                </div>
                ${ratioControlRowHtml}
            </div>
            <!-- 帧率行 -->
            <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; background:#1b1c24; padding:4px 8px; border-radius:4px; border:1px solid #343746;">
                <div style="display:flex; align-items:center; gap:6px;">
                    <span style="font-weight:bold; color:#c084fc; font-size:11px;">帧率:</span>
                    <span style="color:#9ca3af; font-size:10px;">目标:</span>
                    <div id="vcl-wrap-fps" style="width:44px; height:20px;"></div>
                    <button id="vcl-btn-reset-fps" style="padding:1px 5px; background:#2b263d; color:#c084fc; border:1px solid #583c7d; border-radius:3px; font-size:11px; cursor:pointer;" title="复位为原始帧率">
                        ⟲
                    </button>
                    <span style="font-size:10px; color:#6b7280;">
                        当前生效: ${formatFpsLabel(currentFps)}fps (总长 ${totalFrames} 帧)
                    </span>
                </div>
                <button id="vcl-btn-apply-fps" style="padding:2px 10px; background:#7c3aed; color:#fff; border:1px solid #c084fc; border-radius:3px; font-size:10px; font-weight:bold; cursor:pointer;">
                    应用
                </button>
            </div>
        `;

        previewSettingsBlock.querySelectorAll(".vcl-mode-switch-btn").forEach(btn => {
            btn.onclick = () => {
                const targetMode = btn.dataset.mode;
                if (!targetMode || targetMode === draftSizeMode) return;
                const prevMode = draftSizeMode;
                draftSizeMode = targetMode;
                if (prevMode === "输出尺寸为主" && targetMode !== "输出尺寸为主" && crop_w > 0 && crop_h > 0) {
                    const [rw, rh] = reduceAspectRatio(crop_w, crop_h);
                    draftCropRatioW = rw;
                    draftCropRatioH = rh;
                }
                node.setSizeModeFromEditor?.(targetMode, {
                    output_width: draftWidth,
                    output_height: draftHeight,
                    crop_ratio_w: draftCropRatioW,
                    crop_ratio_h: draftCropRatioH,
                    output_multiple: draftOutputMultiple,
                    output_megapixels: draftOutputMegapixels,
                    align_mode: draftAlignMode
                });
                if (targetMode === "输出尺寸为主") {
                    alignCropToOutputRatio("center", false);
                }
                updateCropOverlayUI();
                autoPersistPanelSettings();
                renderRightPanels();
                recordHistory(`切换至${targetMode}`);
            };
        });

        currentInpCropRatioW = null;
        currentInpCropRatioH = null;

        if (draftSizeMode === "裁切框为主") {
            const inpMult = createDraggableNumberInput({
                value: draftOutputMultiple,
                min: 1,
                max: 1024,
                onChange: v => {
                    draftOutputMultiple = Math.max(1, Math.round(v));
                    pushDraftToNodeWidgets();
                    updateEditorModeMetricsUI();
                    autoPersistPanelSettings();
                },
                onCommit: () => recordHistory("调整输出倍数")
            });
            document.getElementById("vcl-wrap-multiple")?.appendChild(inpMult);

            const inpMp = createDraggableNumberInput({
                value: draftOutputMegapixels,
                min: 0.001,
                max: 10000.0,
                step: 0.001,
                decimals: 3,
                onChange: v => {
                    draftOutputMegapixels = Math.max(0.001, Number(Number(v).toFixed(3)));
                    pushDraftToNodeWidgets();
                    updateEditorModeMetricsUI();
                    autoPersistPanelSettings();
                },
                onCommit: () => recordHistory("调整输出百万像素")
            });
            document.getElementById("vcl-wrap-megapixels")?.appendChild(inpMp);

            const selAlign = document.getElementById("vcl-sel-align-mode");
            if (selAlign) {
                selAlign.onchange = (e) => {
                    draftAlignMode = e.target.value || "最近";
                    pushDraftToNodeWidgets();
                    updateEditorModeMetricsUI();
                    autoPersistPanelSettings();
                    recordHistory("调整对齐方式");
                };
            }
        } else {
            const inpWidth = createDraggableNumberInput({
                value: draftWidth,
                min: 0,
                max: 8192,
                onChange: v => {
                    draftWidth = Math.max(0, Math.round(v));
                    pushDraftToNodeWidgets();
                    if (draftSizeMode === "输出尺寸为主") {
                        alignCropToOutputRatio("center", false);
                        updateCropOverlayUI();
                        updateCropInputs();
                    } else {
                        updateEditorModeMetricsUI();
                    }
                    autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
                },
                onCommit: () => recordHistory("调整输出宽")
            });
            document.getElementById("vcl-wrap-width")?.appendChild(inpWidth);

            const inpHeight = createDraggableNumberInput({
                value: draftHeight,
                min: 0,
                max: 8192,
                onChange: v => {
                    draftHeight = Math.max(0, Math.round(v));
                    pushDraftToNodeWidgets();
                    if (draftSizeMode === "输出尺寸为主") {
                        alignCropToOutputRatio("center", false);
                        updateCropOverlayUI();
                        updateCropInputs();
                    } else {
                        updateEditorModeMetricsUI();
                    }
                    autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
                },
                onCommit: () => recordHistory("调整输出高")
            });
            document.getElementById("vcl-wrap-height")?.appendChild(inpHeight);
        }

        if (draftSizeMode !== "输出尺寸为主") {
            const inpRatioW = createDraggableNumberInput({
                value: draftCropRatioW,
                min: 1,
                max: 1000000,
                onChange: v => {
                    draftCropRatioW = Math.max(1, Math.round(v));
                    pushDraftToNodeWidgets();
                    alignCropToOutputRatio("center", true);
                    updateCropOverlayUI();
                    updateCropInputs();
                    autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
                },
                onCommit: () => recordHistory("调整裁切比例宽")
            });
            document.getElementById("vcl-wrap-crop-ratio-w")?.appendChild(inpRatioW);
            currentInpCropRatioW = inpRatioW;

            const inpRatioH = createDraggableNumberInput({
                value: draftCropRatioH,
                min: 1,
                max: 1000000,
                onChange: v => {
                    draftCropRatioH = Math.max(1, Math.round(v));
                    pushDraftToNodeWidgets();
                    alignCropToOutputRatio("center", true);
                    updateCropOverlayUI();
                    updateCropInputs();
                    autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
                },
                onCommit: () => recordHistory("调整裁切比例高")
            });
            document.getElementById("vcl-wrap-crop-ratio-h")?.appendChild(inpRatioH);
            currentInpCropRatioH = inpRatioH;

            const resetRatioBtn = document.getElementById("vcl-btn-reset-ratio-11");
            if (resetRatioBtn) {
                resetRatioBtn.onclick = () => {
                    draftCropRatioW = 1;
                    draftCropRatioH = 1;
                    pushDraftToNodeWidgets();
                    alignCropToOutputRatio("center", true);
                    updateCropOverlayUI();
                    updateCropInputs();
                    autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
                    recordHistory("重置裁切比例 1:1");
                };
            }
        }

        const inpCropX = createDraggableNumberInput({
            value: crop_x,
            min: 0,
            onChange: v => {
                crop_x = Math.max(0, Math.min(originalWidth - crop_w, Math.round(v)));
                updateCropOverlayUI();
                autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
            },
            onCommit: () => recordHistory("修改裁切起点 X")
        });
        document.getElementById("vcl-wrap-crop-x").appendChild(inpCropX);

        const inpCropY = createDraggableNumberInput({
            value: crop_y,
            min: 0,
            onChange: v => {
                crop_y = Math.max(0, Math.min(originalHeight - crop_h, Math.round(v)));
                updateCropOverlayUI();
                autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
            },
            onCommit: () => recordHistory("修改裁切起点 Y")
        });
        document.getElementById("vcl-wrap-crop-y").appendChild(inpCropY);

        const inpCropW = createDraggableNumberInput({
            value: crop_w,
            min: 16,
            max: originalWidth,
            onChange: v => {
                if (draftSizeMode === "输出尺寸为主") {
                    const ratio = getEditorEffectiveCropRatio();
                    let nw = Math.max(16, Math.min(originalWidth, Math.round(v)));
                    let nh = Math.round(nw / ratio);
                    if (nh > originalHeight) {
                        nh = originalHeight;
                        nw = Math.round(nh * ratio);
                    }
                    crop_w = nw;
                    crop_h = nh;
                } else {
                    crop_w = Math.max(Math.min(16, originalWidth), Math.min(originalWidth, Math.round(v)));
                }
                if (crop_x + crop_w > originalWidth) {
                    crop_x = Math.max(0, originalWidth - crop_w);
                }
                if (crop_y + crop_h > originalHeight) {
                    crop_y = Math.max(0, originalHeight - crop_h);
                }
                updateCropOverlayUI();
                if (draftSizeMode !== "输出尺寸为主") {
                    syncEditorRatioFromCropBox();
                } else {
                    updateCropInputs();
                }
                autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
            },
            onCommit: () => recordHistory("修改裁切长度 X")
        });
        document.getElementById("vcl-wrap-crop-w").appendChild(inpCropW);

        const inpCropH = createDraggableNumberInput({
            value: crop_h,
            min: 16,
            max: originalHeight,
            onChange: v => {
                if (draftSizeMode === "输出尺寸为主") {
                    const ratio = getEditorEffectiveCropRatio();
                    let nh = Math.max(16, Math.min(originalHeight, Math.round(v)));
                    let nw = Math.round(nh * ratio);
                    if (nw > originalWidth) {
                        nw = originalWidth;
                        nh = Math.round(nw / ratio);
                    }
                    crop_w = nw;
                    crop_h = nh;
                } else {
                    crop_h = Math.max(Math.min(16, originalHeight), Math.min(originalHeight, Math.round(v)));
                }
                if (crop_x + crop_w > originalWidth) {
                    crop_x = Math.max(0, originalWidth - crop_w);
                }
                if (crop_y + crop_h > originalHeight) {
                    crop_y = Math.max(0, originalHeight - crop_h);
                }
                updateCropOverlayUI();
                if (draftSizeMode !== "输出尺寸为主") {
                    syncEditorRatioFromCropBox();
                } else {
                    updateCropInputs();
                }
                autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
            },
            onCommit: () => recordHistory("修改裁切长度 Y")
        });
        document.getElementById("vcl-wrap-crop-h").appendChild(inpCropH);

        // 绑定全局更新引用
        currentInpCropX = inpCropX;
        currentInpCropY = inpCropY;
        currentInpCropW = inpCropW;
        currentInpCropH = inpCropH;
        updateEditorModeMetricsUI();

        const inpFps = createDraggableNumberInput({
            value: formatFpsLabel(draftFps),
            min: 1,
            max: 120,
            onChange: v => { draftFps = v; }
        });
        document.getElementById("vcl-wrap-fps").appendChild(inpFps);

        // --- 1. 分段规则板块 ---
        const dirty = isRuleDraftDirty();
        const effOverlapA = syncOverlapWithLength ? draftRuleA : draftCustomOverlapA;
        const effOverlapB = syncOverlapWithLength ? draftRuleB : draftCustomOverlapB;
        const appliedEffOverlapA = appliedSyncOverlap ? appliedRuleA : appliedCustomOverlapA;
        const appliedEffOverlapB = appliedSyncOverlap ? appliedRuleB : appliedCustomOverlapB;

        ruleBlock.innerHTML = `
            <div style="display:flex; align-items:center; gap:6px;">
                <span style="font-weight:bold; color:#e5e7eb; font-size:11px;">分段规则</span>
                <span style="font-size:10px; color:#9ca3af;">（最小长度+步长）</span>
            </div>
            <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">
                <div style="display:flex; align-items:center; gap:4px;">
                    <span style="font-weight:bold; color:#93c5fd; font-size:11px;">长度规则:</span>
                    <div style="display:flex; align-items:center; gap:3px; background:#1b1c23; border:1px solid #3e4152; border-radius:3px; padding:1px 4px;">
                        <div id="vcl-wrap-rule-a" style="width:36px; height:18px;"></div>
                        <span style="color:#6b7280;">+</span>
                        <div id="vcl-wrap-rule-b" style="width:36px; height:18px;"></div>
                        <span style="color:#9ca3af;">n</span>
                    </div>
                </div>
                <div style="font-size:10px; color:#9ca3af; background:#1a1c22; padding:2px 8px; border-radius:3px; border:1px solid #373a4a;">
                    生效长度: <strong style="color:#93c5fd;">${appliedRuleA}+${appliedRuleB}n</strong> | 生效重叠: <strong style="color:#c084fc;">${appliedEffOverlapA}+${appliedEffOverlapB}n</strong>
                </div>
            </div>
            <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">
                <div style="display:flex; align-items:center; gap:6px;">
                    <span style="font-weight:bold; color:#c084fc; font-size:11px;">重叠规则:</span>
                    <div style="display:flex; align-items:center; gap:3px; background:#1b1c23; border:1px solid ${syncOverlapWithLength ? "#323543; opacity:0.6;" : "#3e4152;"} border-radius:3px; padding:1px 4px;">
                        <div id="vcl-wrap-ov-a" style="width:36px; height:18px;"></div>
                        <span style="color:#6b7280;">+</span>
                        <div id="vcl-wrap-ov-b" style="width:36px; height:18px;"></div>
                        <span style="color:#9ca3af;">n</span>
                    </div>
                    <label style="display:flex; align-items:center; gap:3px; cursor:pointer; font-size:11px; color:#9ca3af;">
                        <input id="vcl-chk-sync-ov" type="checkbox" ${syncOverlapWithLength ? "checked" : ""} style="cursor:pointer;" />
                        <span>与长度规则同步</span>
                    </label>
                </div>
                <button id="vcl-btn-apply-rules" style="padding:2px 12px; border-radius:3px; font-size:10px; font-weight:bold; cursor:pointer; transition:all 0.15s; ${dirty ? "background:#059669; color:#fff; border:1px solid #34d399; box-shadow:0 0 8px rgba(16,185,129,0.5);" : "background:#2e313e; color:#d1d5db; border:1px solid #4b5063;"}" title="${dirty ? "草稿有变动，点击应用" : "当前已与生效规则一致"}">
                    <span>应用规则</span><span id="vcl-btn-apply-rules-dot" style="display:${dirty ? "inline-block" : "none"}; width:6px; height:6px; background:#6ee7b7; border-radius:50%; margin-left:4px;"></span>
                </button>
            </div>
        `;

        let inpOvA = null;
        let inpOvB = null;
        const updateRuleDraftUI = () => {
            if (syncOverlapWithLength) {
                inpOvA?.setValue?.(draftRuleA);
                inpOvB?.setValue?.(draftRuleB);
            }
            const nextDirty = isRuleDraftDirty();
            const applyBtn = document.getElementById("vcl-btn-apply-rules");
            const applyDot = document.getElementById("vcl-btn-apply-rules-dot");
            if (applyBtn) {
                applyBtn.title = nextDirty ? "草稿有变动，点击应用" : "当前已与生效规则一致";
                applyBtn.style.background = nextDirty ? "#059669" : "#2e313e";
                applyBtn.style.color = nextDirty ? "#fff" : "#d1d5db";
                applyBtn.style.borderColor = nextDirty ? "#34d399" : "#4b5063";
                applyBtn.style.boxShadow = nextDirty ? "0 0 8px rgba(16,185,129,0.5)" : "none";
            }
            if (applyDot) {
                applyDot.style.display = nextDirty ? "inline-block" : "none";
            }
        };

        const inpRuleA = createDraggableNumberInput({
            value: draftRuleA,
            min: 0,
            onChange: v => {
                draftRuleA = v;
                updateRuleDraftUI();
            }
        });
        document.getElementById("vcl-wrap-rule-a").appendChild(inpRuleA);

        const inpRuleB = createDraggableNumberInput({
            value: draftRuleB,
            min: 1,
            onChange: v => {
                draftRuleB = v;
                updateRuleDraftUI();
            }
        });
        document.getElementById("vcl-wrap-rule-b").appendChild(inpRuleB);

        inpOvA = createDraggableNumberInput({
            value: effOverlapA,
            min: 0,
            disabled: syncOverlapWithLength,
            onChange: v => {
                draftCustomOverlapA = v;
                updateRuleDraftUI();
            }
        });
        document.getElementById("vcl-wrap-ov-a").appendChild(inpOvA);

        inpOvB = createDraggableNumberInput({
            value: effOverlapB,
            min: 1,
            disabled: syncOverlapWithLength,
            onChange: v => {
                draftCustomOverlapB = v;
                updateRuleDraftUI();
            }
        });
        document.getElementById("vcl-wrap-ov-b").appendChild(inpOvB);

        // --- 2. 自动分段板块 ---
        const derivedShots = getDerivedShots();
        autoSegBlock.innerHTML = `
            <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">
                <div style="display:flex; align-items:center; gap:8px;">
                    <span style="font-weight:bold; color:#e5e7eb; font-size:11px;">自动分段:</span>
                    <span style="color:#9ca3af; font-size:10px;">单段长:</span>
                    <div id="vcl-wrap-autolen" style="width:52px; height:20px;"></div>
                    <span style="color:#9ca3af; font-size:10px;">重叠:</span>
                    <div id="vcl-wrap-autoov" style="width:52px; height:20px;"></div>
                </div>
                <button id="vcl-btn-apply-autoseg" style="padding:2px 12px; background:#3a3d4c; color:#f3f4f6; border:1px solid #52566b; border-radius:3px; font-size:10px; font-weight:bold; cursor:pointer;">
                    应用切分
                </button>
            </div>
            <div style="display:flex; align-items:center; flex-wrap:wrap; gap:6px 14px; padding:2px 0;">
                <label style="display:flex; align-items:center; gap:4px; cursor:pointer; font-size:10px; color:#9ca3af;">
                    <input id="vcl-chk-merge-short-tail" type="checkbox" ${mergeShortTail ? "checked" : ""} style="cursor:pointer;" />
                    <span>镜头内尾段小于最小长度时自动并入上一段</span>
                </label>
                <label style="display:flex; align-items:center; gap:4px; cursor:pointer; font-size:10px; color:#9ca3af;">
                    <input id="vcl-chk-auto-split-new-video" type="checkbox" ${autoSplitOnNewVideo ? "checked" : ""} style="cursor:pointer;" />
                    <span>切换新视频后执行自动分段</span>
                </label>
            </div>
            <div style="display:flex; align-items:center; gap:4px; flex-wrap:wrap; padding-top:2px;">
                <span style="font-size:10px; color:#9ca3af;">应用镜头:</span>
                <div id="vcl-shot-toggles" style="display:flex; gap:4px; flex-wrap:wrap;"></div>
            </div>
        `;

        const inpAutoLen = createDraggableNumberInput({
            value: autoSegLength,
            min: 0,
            step: Math.max(1, appliedRuleB),
            baseA: Math.max(0, appliedRuleA),
            allowZero: true,
            onChange: v => {
                autoSegLength = v;
                autoPersistPanelSettings();
            }
        });
        document.getElementById("vcl-wrap-autolen").appendChild(inpAutoLen);

        const inpAutoOv = createDraggableNumberInput({
            value: autoSegOverlap,
            min: 0,
            step: appliedEffOverlapB,
            baseA: appliedEffOverlapA,
            allowZero: true,
            onChange: v => {
                autoSegOverlap = v;
                autoPersistPanelSettings();
            }
        });
        document.getElementById("vcl-wrap-autoov").appendChild(inpAutoOv);

        const chkMergeShortTail = document.getElementById("vcl-chk-merge-short-tail");
        if (chkMergeShortTail) {
            chkMergeShortTail.onchange = (e) => {
                mergeShortTail = e.target.checked;
                autoPersistPanelSettings();
            };
        }

        const chkAutoSplitNewVideo = document.getElementById("vcl-chk-auto-split-new-video");
        if (chkAutoSplitNewVideo) {
            chkAutoSplitNewVideo.onchange = (e) => {
                autoSplitOnNewVideo = e.target.checked;
                node.properties = node.properties || {};
                node.properties.autoSplitOnNewVideo = autoSplitOnNewVideo;
            };
        }

        const togglesContainer = document.getElementById("vcl-shot-toggles");
        derivedShots.forEach(shot => {
            const isChecked = selectedShotIds.includes(shot.id);
            const btn = document.createElement("button");
            btn.style.cssText = `
                padding: 1px 6px;
                border-radius: 3px;
                font-size: 10px;
                font-family: monospace;
                border: 1px solid ${isChecked ? "#5f6580" : "#323543"};
                background: ${isChecked ? "#3b3f52" : "#1b1c23"};
                color: ${isChecked ? "#fff" : "#6b7280"};
                font-weight: ${isChecked ? "bold" : "normal"};
                cursor: pointer;
            `;
            btn.textContent = `镜头 ${shot.index}`;
            btn.onclick = () => {
                if (isChecked) {
                    selectedShotIds = selectedShotIds.filter(id => id !== shot.id);
                } else {
                    selectedShotIds.push(shot.id);
                }
                renderRightPanels();
            };
            togglesContainer.appendChild(btn);
        });

        // --- 3. 尾段处理控制栏 ---
        tailBlock.innerHTML = `
            <div style="display:flex; align-items:center; gap:8px;">
                <span style="font-weight:bold; color:#d1d5db; font-size:11px;">尾段处理:</span>
                <div style="display:flex; align-items:center; gap:2px; background:#14151b; padding:2px; border-radius:3px; border:1px solid #323543;">
                    <button id="vcl-btn-tail-orig" style="padding:2px 8px; border-radius:2px; font-size:10px; font-weight:bold; cursor:pointer; background:${tailHandling === "original" ? "#3b455b" : "transparent"}; color:${tailHandling === "original" ? "#fff" : "#8b91a0"}; border:none;">
                        原始 (不操作)
                    </button>
                    <button id="vcl-btn-tail-pad" style="padding:2px 8px; border-radius:2px; font-size:10px; font-weight:bold; cursor:pointer; background:${tailHandling === "pad_up" ? "#1e40af" : "transparent"}; color:${tailHandling === "pad_up" ? "#60a5fa" : "#8b91a0"}; border:none;">
                        向上补齐 (复制尾帧)
                    </button>
                </div>
            </div>
            <span style="font-size:10px; color:#717789;">
                ${tailHandling === "original" ? "尾段总长上限: 理论最大有效帧" : "尾段总长上限: 对齐至规则理想帧数"}
            </span>
        `;

        // --- 4. 独立合并操作区 (完全对齐 canMergeSegments 与 canMergeShotsFunc) ---
        const canMergeS = canMergeSegments();
        const canMergeSh = canMergeShotsFunc();

        mergeBlock.innerHTML = `
            <div style="display:flex; align-items:center; gap:8px;">
                <button id="vcl-btn-merge-seg" ${!canMergeS ? "disabled" : ""} style="padding:2px 10px; border-radius:3px; font-size:10px; font-weight:bold; cursor:${canMergeS ? "pointer" : "not-allowed"}; ${canMergeS ? "background:#2b3548; color:#60a5fa; border:1px solid #60a5fa;" : "background:#181920; color:#555a6d; border:1px solid #2b2d38; opacity:0.6;"}" title="${canMergeS ? (selectedSegIds.length > 1 ? "合并选中的相邻分段" : "将所选分段合并吞并到上一分段") : "请选中有相邻关系的分段进行合并 (快捷键 M)"}">
                    🔗 合并分段
                </button>
                <span style="font-size:10px; color:#858b9c;">已选 <strong style="color:#60a5fa;">${selectedSegIds.length}</strong> 段</span>
            </div>
            <div style="display:flex; align-items:center; gap:8px;">
                <div style="display:flex; align-items:center; gap:3px; background:#171820; border:1px solid #373b4d; border-radius:3px; padding:1px 6px;">
                    <span style="font-size:10px; color:#c4b5fd; font-weight:bold;">交界重叠:</span>
                    <div id="vcl-wrap-merge-ov" style="width:40px; height:18px;"></div>
                </div>
                <button id="vcl-btn-merge-shot" ${!canMergeSh ? "disabled" : ""} style="padding:2px 10px; border-radius:3px; font-size:10px; font-weight:bold; cursor:${canMergeSh ? "pointer" : "not-allowed"}; ${canMergeSh ? "background:#6d28d9; color:#fff; border:1px solid #a78bfa;" : "background:#181920; color:#555a6d; border:1px solid #2b2d38; opacity:0.6;"}" title="${canMergeSh ? "合并选中的相邻镜头" : "请在镜头表格中选择2个或以上相邻的镜头进行合并"}">
                    🎬 合并镜头
                </button>
                <span style="font-size:10px; color:#858b9c;">已选镜头: <strong style="color:#c4b5fd;">${selectedShotIdsForMerge.length}</strong></span>
            </div>
        `;

        const inpMergeOv = createDraggableNumberInput({
            value: mergeShotOverlap,
            min: 0,
            step: appliedEffOverlapB,
            baseA: appliedEffOverlapA,
            onChange: v => {
                mergeShotOverlap = v;
                autoPersistPanelSettings();
            }
        });
        document.getElementById("vcl-wrap-merge-ov").appendChild(inpMergeOv);

        // --- 5. 表格类型切换栏 ---
        const segments = calculateSegments();
        const totalOutputs = segments.filter(s => s.enabled).length;

        tableTabBar.innerHTML = `
            <div style="display:flex; align-items:center; gap:6px;">
                <span style="font-weight:bold; color:#9ca3af; font-size:11px;">表格类型:</span>
                <div style="display:flex; background:#14151b; padding:2px; border-radius:3px; border:1px solid #323543;">
                    <button id="vcl-tab-seg" style="padding:2px 8px; border-radius:2px; font-size:10px; font-weight:bold; cursor:pointer; border:none; ${activeTableTab === "segments" ? "background:#3b455b; color:#fff;" : "background:transparent; color:#8b91a0;"}">
                        分段表格
                    </button>
                    <button id="vcl-tab-text" style="padding:2px 8px; border-radius:2px; font-size:10px; font-weight:bold; cursor:pointer; border:none; ${activeTableTab === "texts" ? "background:#0f766e; color:#fff;" : "background:transparent; color:#8b91a0;"}">
                        分段文本表格
                    </button>
                    <button id="vcl-tab-shot" style="padding:2px 8px; border-radius:2px; font-size:10px; font-weight:bold; cursor:pointer; border:none; ${activeTableTab === "shots" ? "background:#5b3da0; color:#fff;" : "background:transparent; color:#8b91a0;"}">
                        镜头表格
                    </button>
                </div>
            </div>
            <span style="font-size:10px; color:#717789;">
                ${activeTableTab === "shots" ? `共 ${derivedShots.length} 个镜头` : `共 ${segments.length} 个分段`}
            </span>
        `;

        // 同步底部操作栏文案
        const bottomApplyBtn = document.getElementById("vcl-sidebar-btn-apply");
        if (bottomApplyBtn) {
            bottomApplyBtn.textContent = activeTableTab === "shots" ? `保存分段 (${derivedShots.length}镜头)` : `保存分段 (${totalOutputs}段)`;
        }

        // 绑定事件
        document.getElementById("vcl-chk-sync-ov").onchange = e => {
            syncOverlapWithLength = e.target.checked;
            if (!syncOverlapWithLength) {
                draftCustomOverlapA = draftRuleA;
                draftCustomOverlapB = draftRuleB;
            }
            appliedSyncOverlap = syncOverlapWithLength;
            autoPersistPanelSettings();
            renderRightPanels();
        };

        const resetResBtn = document.getElementById("vcl-btn-reset-res");
        if (resetResBtn) {
            resetResBtn.onclick = () => {
                draftWidth = 0;
                draftHeight = 0;
                pushDraftToNodeWidgets();
                if (draftSizeMode === "输出尺寸为主") {
                    alignCropToOutputRatio("center", true);
                    updateCropOverlayUI();
                    updateCropInputs();
                } else {
                    updateEditorModeMetricsUI();
                }
                autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
                renderRightPanels();
                recordHistory("重置输出分辨率");
            };
        }

        const resetCropBtn = document.getElementById("vcl-btn-reset-crop");
        if (resetCropBtn) {
            resetCropBtn.onclick = () => {
                crop_x = 0;
                crop_y = 0;
                crop_w = originalWidth;
                crop_h = originalHeight;
                alignCropToOutputRatio("center", true);
                updateCropOverlayUI();
                updateCropInputs();
                autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
                renderRightPanels();
                recordHistory("复位最大居中裁切");
            };
        }

        document.getElementById("vcl-btn-reset-fps").onclick = () => {
            draftFps = originalFps;
            renderRightPanels();
        };

        document.getElementById("vcl-btn-tail-orig").onclick = () => {
            tailHandling = "original";
            autoPersistPanelSettings();
            renderRightPanels();
            renderTrack();
            renderTable();
        };
        document.getElementById("vcl-btn-tail-pad").onclick = () => {
            tailHandling = "pad_up";
            autoPersistPanelSettings();
            renderRightPanels();
            renderTrack();
            renderTable();
        };

        document.getElementById("vcl-tab-seg").onclick = () => {
            activeTableTab = "segments";
            renderRightPanels();
            renderTable();
        };
        document.getElementById("vcl-tab-text").onclick = () => {
            activeTableTab = "texts";
            renderRightPanels();
            renderTable();
        };
        document.getElementById("vcl-tab-shot").onclick = () => {
            activeTableTab = "shots";
            renderRightPanels();
            renderTable();
        };

        // 🌟 应用帧率：等比重算总帧、镜头最邻近重映射对齐、分段按统一自动分段重构 🌟
        document.getElementById("vcl-btn-apply-fps").onclick = () => {
            const validFps = Math.max(1, Math.min(120, Number(draftFps) || originalFps));
            if (validFps === currentFps) return;

            const oldFps = currentFps;
            const newTotal = Math.max(1, Math.round(originalTotalFrames * (validFps / originalFps)));

            // 1. 镜头按起始帧重映射
            const sortedShots = [...shots].sort((a, b) => a.start - b.start);
            const remappedShots = sortedShots.map((shot, idx) => {
                const isFirst = idx === 0;
                const isLast = idx === sortedShots.length - 1;
                const newStart = isFirst ? 0 : Math.max(0, Math.min(newTotal - 1, Math.round(shot.start * (validFps / oldFps))));
                let newEnd;
                if (isLast) {
                    newEnd = newTotal - 1;
                } else if (shot.end !== undefined) {
                    newEnd = Math.max(newStart, Math.min(newTotal - 1, Math.round(shot.end * (validFps / oldFps))));
                }
                return { ...shot, start: newStart, end: newEnd };
            });

            for (let i = 0; i < remappedShots.length - 1; i++) {
                const cur = remappedShots[i];
                const next = remappedShots[i + 1];
                if (cur.end === undefined || cur.end >= next.start) {
                    cur.end = Math.max(cur.start, next.start - 1);
                }
            }
            if (remappedShots.length > 0) {
                remappedShots[remappedShots.length - 1].end = newTotal - 1;
            }

            // 2. 分段完全重构（保留原有分段文本内容，旧文本依序继承）
            const oldTexts = rawSegments.map(s => (s && s.text !== undefined && s.text !== null) ? String(s.text) : "");
            const newRaw = [];
            let segIdCounter = 1;
            const getNextId = () => segIdCounter++;

            remappedShots.forEach((shot) => {
                const shotSegs = splitShotIntoSegments(shot, getNextId);
                newRaw.push(...shotSegs);
            });

            newRaw.forEach((seg, idx) => {
                if (idx < oldTexts.length && oldTexts[idx] !== "") {
                    seg.text = oldTexts[idx];
                }
            });

            shots = remappedShots;
            rawSegments = newRaw;
            currentFps = validFps;
            totalFrames = newTotal;
            currentFrame = Math.max(0, Math.min(newTotal - 1, Math.round(currentFrame * (validFps / oldFps))));

            if (newRaw.length > 0) {
                selectedSegIds = [newRaw[0].id];
                lastClickedSegId = newRaw[0].id;
            }

            const topCurFps = document.getElementById("vcl-top-curfps");
            if (topCurFps) topCurFps.textContent = `${formatFpsLabel(currentFps)}fps`;
            const metaSummary = document.getElementById("vcl-meta-summary");
            if (metaSummary) {
                metaSummary.textContent = `总帧数: ${totalFrames} | 镜头: ${shots.length} | 生效帧率: ${formatFpsLabel(currentFps)}fps | 原始长宽: ${originalWidth > 0 ? `${originalWidth}×${originalHeight}` : "--"}`;
            }

            if (fpsWidget) {
                node._lastHandledFps = validFps;
                fpsWidget.value = validFps;
            }

            refreshPreviewStream();
            autoPersistPanelSettings();
            renderRightPanels();
            renderTrack();
            renderTable();

            showFloatNotice("目标帧率已应用并固定", 2000);
            recordHistory("应用帧率");
        };

        // 🌟 修复遗漏 10：应用规则 (完全复刻 App.tsx handleApplyRules 从首段顺着往后重算与对齐所有分段) 🌟
        document.getElementById("vcl-btn-apply-rules").onclick = () => {
            appliedRuleA = draftRuleA;
            appliedRuleB = draftRuleB;
            appliedSyncOverlap = syncOverlapWithLength;
            appliedCustomOverlapA = draftCustomOverlapA;
            appliedCustomOverlapB = draftCustomOverlapB;

            const newRA = Math.max(0, draftRuleA);
            const newRB = Math.max(1, draftRuleB);
            const newOA = Math.max(0, syncOverlapWithLength ? draftRuleA : draftCustomOverlapA);
            const newOB = Math.max(1, syncOverlapWithLength ? draftRuleB : draftCustomOverlapB);

            const nextRawList = [];
            const derivedShots = getDerivedShots();

            derivedShots.forEach(shot => {
                const segsInShot = rawSegments.filter(s => s.start >= shot.start && s.start <= shot.end);
                if (segsInShot.length === 0) return;

                let prevEnd = shot.start - 1;
                let runningChainStart = shot.start;

                segsInShot.forEach((seg, idxInShot) => {
                    const isFirst = idxInShot === 0;

                    let newOverlap = 0;
                    if (!isFirst) {
                        newOverlap = snapToRuleValue(seg.offset ?? 0, newOA, newOB, newOA);
                    }

                    const calculatedActualStart = isFirst
                        ? shot.start
                        : Math.max(shot.start, prevEnd + 1 - newOverlap);

                    const oldActualStart = isFirst ? shot.start : Math.max(shot.start, seg.start - (seg.offset ?? 0));
                    const oldEnd = oldActualStart + seg.length - 1;

                    const rawTargetSpan = Math.max(0, oldEnd - calculatedActualStart + 1);
                    const newLength = snapToRuleValue(rawTargetSpan, newRA, newRB, 0);

                    const calculatedEnd = calculatedActualStart + newLength - 1;
                    const hasEffectiveProgress = isFirst ? newLength > 0 : calculatedEnd > prevEnd;

                    if (newLength > 0 && hasEffectiveProgress) {
                        nextRawList.push({
                            id: seg.id,
                            start: runningChainStart,
                            offset: newOverlap,
                            length: newLength,
                            enabled: seg.enabled,
                            text: (seg.text !== undefined && seg.text !== null) ? String(seg.text) : ""
                        });
                        prevEnd = calculatedEnd;
                        runningChainStart = calculatedActualStart + newLength;
                    }
                });
            });

            if (nextRawList.length === 0) {
                rawSegments = [{ id: 1, start: 0, offset: 0, length: totalFrames, enabled: true, text: "" }];
            } else {
                rawSegments = nextRawList;
            }

            autoSegLength = autoSegLength === 0 ? 0 : snapLengthToRule(autoSegLength, newRA, newRB);
            autoSegOverlap = autoSegOverlap === 0 ? 0 : snapToRuleValue(autoSegOverlap, newOA, newOB, 0);

            autoPersistPanelSettings();
            renderRightPanels();
            renderTrack();
            renderTable();
            recordHistory("应用规则");
        };

        // 应用自动分段切分
        document.getElementById("vcl-btn-apply-autoseg").onclick = () => {
            if (autoSegLength <= 0) {
                showFloatNotice("⚠️ 单段长须大于0才能执行切分");
                return;
            }
            const newRaw = [];
            let newId = 1;
            const getNextId = () => newId++;

            const oldTexts = rawSegments.map(s => (s && s.text !== undefined && s.text !== null) ? String(s.text) : "");

            getDerivedShots().forEach(shot => {
                if (!selectedShotIds.includes(shot.id)) {
                    const existing = rawSegments.filter(s => s.start >= shot.start && s.start <= shot.end);
                    existing.forEach(s => {
                        newRaw.push({ ...s, id: getNextId() });
                    });
                    return;
                }

                const shotSegs = splitShotIntoSegments(shot, getNextId);
                newRaw.push(...shotSegs);
            });

            newRaw.forEach((seg, idx) => {
                if (idx < oldTexts.length && oldTexts[idx] !== "") {
                    seg.text = oldTexts[idx];
                }
            });

            rawSegments = newRaw;
            selectedSegIds = [newRaw[0]?.id || 1];
            lastClickedSegId = newRaw[0]?.id || 1;

            renderTrack();
            renderTable();
            recordHistory("自动分段");
        };

        // 🌟 修复遗漏 5：合并分段 (完全复刻 App.tsx mergeSegments：支持多选物理融合扣重叠帧、单选非首段并入上一段、挤压吞并) 🌟
        document.getElementById("vcl-btn-merge-seg").onclick = () => {
            if (!canMergeSegments()) return;
            const rA = Math.max(0, appliedRuleA);
            const rB = Math.max(1, appliedRuleB);
            const derivedShots = getDerivedShots();

            let hasAnyMerged = false;
            const resultRaw = [];

            derivedShots.forEach(shot => {
                const segsInShot = rawSegments.filter(s => s.start >= shot.start && s.start <= shot.end);
                if (segsInShot.length <= 1) {
                    resultRaw.push(...segsInShot);
                    return;
                }

                const shotResult = [];
                let i = 0;
                let shotMerged = false;

                while (i < segsInShot.length) {
                    const current = segsInShot[i];
                    const isCurrentSelected = selectedSegIds.includes(current.id);

                    if (isCurrentSelected && i + 1 < segsInShot.length && selectedSegIds.includes(segsInShot[i + 1].id)) {
                        let groupEnd = i + 1;
                        while (groupEnd < segsInShot.length && selectedSegIds.includes(segsInShot[groupEnd].id)) {
                            groupEnd++;
                        }

                        // 物理融合：累加长度，扣除被重叠帧数
                        let fusedLength = current.length;
                        for (let k = i + 1; k < groupEnd; k++) {
                            const segK = segsInShot[k];
                            const overlapK = Math.max(0, segK.offset ?? 0);
                            fusedLength = fusedLength + segK.length - overlapK;
                        }

                        const alignedLen = snapLengthToRule(fusedLength, rA, rB);

                        shotResult.push({
                            ...current,
                            length: alignedLen
                        });
                        hasAnyMerged = true;
                        shotMerged = true;
                        i = groupEnd;
                    } else {
                        shotResult.push(current);
                        i++;
                    }
                }

                if (shotMerged) {
                    const normalized = squeezeAndNormalizeShotSegments(shot.start, shot.end, shotResult, rA, rB);
                    resultRaw.push(...normalized);
                } else {
                    resultRaw.push(...shotResult);
                }
            });

            // 单选非首段并入上一段处理
            if (!hasAnyMerged && selectedSegIds.length === 1) {
                const targetId = selectedSegIds[0];
                const segIdx = rawSegments.findIndex(s => s.id === targetId);
                if (segIdx > 0) {
                    const prevSeg = rawSegments[segIdx - 1];
                    const targetSeg = rawSegments[segIdx];
                    const parentShot = derivedShots.find(s => prevSeg.start >= s.start && prevSeg.start <= s.end);
                    if (parentShot && targetSeg.start <= parentShot.end) {
                        const overlapTarget = Math.max(0, targetSeg.offset ?? 0);
                        const fusedLength = prevSeg.length + targetSeg.length - overlapTarget;
                        const alignedLen = snapLengthToRule(fusedLength, rA, rB);

                        const segsInShot = rawSegments
                            .filter(s => s.start >= parentShot.start && s.start <= parentShot.end && s.id !== targetId)
                            .map(s => (s.id === prevSeg.id ? { ...s, length: alignedLen } : s));

                        const normalized = squeezeAndNormalizeShotSegments(parentShot.start, parentShot.end, segsInShot, rA, rB);
                        const otherSegs = rawSegments.filter(s => s.start < parentShot.start || s.start > parentShot.end);
                        rawSegments = [...otherSegs, ...normalized].sort((a, b) => a.start - b.start);
                        hasAnyMerged = true;
                    }
                }
            } else if (hasAnyMerged) {
                rawSegments = resultRaw;
            }

            const allActiveIds = new Set(rawSegments.map(s => s.id));
            selectedSegIds = selectedSegIds.filter(id => allActiveIds.has(id));
            if (selectedSegIds.length === 0 && rawSegments.length > 0) {
                selectedSegIds = [rawSegments[0].id];
            }
            lastClickedSegId = selectedSegIds[0] || 0;

            renderRightPanels();
            renderTrack();
            renderTable();
            recordHistory("合并分段");
        };

        // 🌟 修复遗漏 6：合并镜头 (完全复刻 App.tsx handleMergeShots 前镜头尾段对齐规则，后镜头首段带交界重叠推算对齐) 🌟
        document.getElementById("vcl-btn-merge-shot").onclick = () => {
            if (!canMergeShotsFunc()) return;
            const derivedShots = getDerivedShots();
            const sortedShotsToMerge = derivedShots.filter(s => selectedShotIdsForMerge.includes(s.id)).sort((a, b) => a.start - b.start);
            if (sortedShotsToMerge.length < 2) return;

            const firstShot = sortedShotsToMerge[0];
            const lastShot = sortedShotsToMerge[sortedShotsToMerge.length - 1];
            const newRA = Math.max(0, appliedRuleA);
            const newRB = Math.max(1, appliedRuleB);

            let updatedRawSegs = [...rawSegments];
            const segments = calculateSegments();

            for (let i = 0; i < sortedShotsToMerge.length - 1; i++) {
                const shotA = sortedShotsToMerge[i];
                const shotB = sortedShotsToMerge[i + 1];

                const segsA = segments.filter(s => s.shotIndex === shotA.index);
                const segsB = segments.filter(s => s.shotIndex === shotB.index);
                if (segsA.length === 0 || segsB.length === 0) continue;

                const segALast = segsA[segsA.length - 1];
                const segBFirst = segsB[0];

                // 1. 前一个镜头的末尾分段向最近规则对齐总长
                const newLenA = snapLengthToRule(segALast.length, newRA, newRB);
                const newEndFrameA = segALast.actualStart + newLenA - 1;

                // 2. 后一个镜头的首段拼接上来，交界重叠帧设为 mergeShotOverlap
                const effectiveOverlapB = Math.max(0, mergeShotOverlap);
                const actualStartB = (newEndFrameA + 1) - effectiveOverlapB;

                // 3. 按照长度规则从起点向后计算，反向计算总长
                const oldEndFrameB = segBFirst.actualEnd;
                const targetDistanceB = Math.max(1, oldEndFrameB - actualStartB + 1);
                const newLenB = snapLengthToRule(targetDistanceB, newRA, newRB);

                updatedRawSegs = updatedRawSegs.map(seg => {
                    if (seg.id === segALast.id) {
                        return { ...seg, length: newLenA };
                    }
                    if (seg.id === segBFirst.id) {
                        return {
                            ...seg,
                            start: newEndFrameA + 1,
                            offset: effectiveOverlapB,
                            length: newLenB
                        };
                    }
                    return seg;
                });
            }

            const mergedStart = firstShot.start;
            const mergedEnd = lastShot.end;
            const segsInMergedShots = updatedRawSegs.filter(s => s.start >= mergedStart && s.start <= mergedEnd);
            const otherSegs = updatedRawSegs.filter(s => s.start < mergedStart || s.start > mergedEnd);

            const normalizedMergedSegs = squeezeAndNormalizeShotSegments(
                mergedStart,
                mergedEnd,
                segsInMergedShots,
                newRA,
                newRB
            );

            const mergedShotIdsToRemove = sortedShotsToMerge.slice(1).map(s => s.id);
            shots = shots
                .filter(s => !mergedShotIdsToRemove.includes(s.id))
                .map(s => {
                    if (s.id === firstShot.id) {
                        return { ...s, end: lastShot.end };
                    }
                    return s;
                })
                .sort((a, b) => a.start - b.start);

            rawSegments = [...otherSegs, ...normalizedMergedSegs].sort((a, b) => a.start - b.start);

            // 清理失效的分段与镜头选中态
            const allActiveSegIds = new Set(rawSegments.map(s => s.id));
            selectedSegIds = selectedSegIds.filter(id => allActiveSegIds.has(id));
            if (selectedSegIds.length === 0 && rawSegments.length > 0) {
                selectedSegIds = [rawSegments[0].id];
            }
            lastClickedSegId = selectedSegIds[0] || 0;

            selectedShotIdsForMerge = [firstShot.id];
            lastClickedShotId = firstShot.id;

            renderRightPanels();
            renderTrack();
            renderTable();
            recordHistory("合并镜头");
        };

        // 🌟 注册编辑器专属的分辨率与模式回调（供 node 面板 / 上游推送统一同步） 🌟
        node._onEditorResolutionUpdated = (detailOrW, maybeH) => {
            const detail = (detailOrW && typeof detailOrW === "object")
                ? detailOrW
                : { width: detailOrW, height: maybeH };

            if (detail.fromCropBoxDrag) {
                if (detail.crop_ratio_w !== undefined) draftCropRatioW = Math.max(1, Math.round(Number(detail.crop_ratio_w) || 1));
                if (detail.crop_ratio_h !== undefined) draftCropRatioH = Math.max(1, Math.round(Number(detail.crop_ratio_h) || 1));
                if (detail.crop_x !== undefined) crop_x = Number(detail.crop_x) || 0;
                if (detail.crop_y !== undefined) crop_y = Number(detail.crop_y) || 0;
                if (detail.crop_w !== undefined) crop_w = Number(detail.crop_w) || 0;
                if (detail.crop_h !== undefined) crop_h = Number(detail.crop_h) || 0;
                updateCropOverlayUI();
                updateCropInputs();
                return;
            }

            if (detail.size_mode) draftSizeMode = String(detail.size_mode);
            if (detail.width !== undefined && detail.width !== null) draftWidth = Math.max(0, Number(detail.width) || 0);
            else if (detail.output_width !== undefined) draftWidth = Math.max(0, Number(detail.output_width) || 0);
            if (detail.height !== undefined && detail.height !== null) draftHeight = Math.max(0, Number(detail.height) || 0);
            else if (detail.output_height !== undefined) draftHeight = Math.max(0, Number(detail.output_height) || 0);
            if (detail.crop_ratio_w !== undefined) draftCropRatioW = Math.max(1, Math.round(Number(detail.crop_ratio_w) || 1));
            if (detail.crop_ratio_h !== undefined) draftCropRatioH = Math.max(1, Math.round(Number(detail.crop_ratio_h) || 1));
            if (detail.output_multiple !== undefined) draftOutputMultiple = Math.max(1, Math.round(Number(detail.output_multiple) || 8));
            if (detail.output_megapixels !== undefined) draftOutputMegapixels = Math.max(0.001, Number(detail.output_megapixels) || 1.0);
            if (detail.align_mode !== undefined) draftAlignMode = String(detail.align_mode || "最近");

            if (detail.has_upstream_crop || ((detail.fromModeSwitch || detail.fromNodeSync) && Number(detail.crop_w) > 0 && Number(detail.crop_h) > 0)) {
                crop_x = Number(detail.crop_x) || 0;
                crop_y = Number(detail.crop_y) || 0;
                crop_w = Number(detail.crop_w) || 0;
                crop_h = Number(detail.crop_h) || 0;
            } else if (!detail.fromModeSwitch) {
                alignCropToOutputRatio("center", Boolean(detail.expandToMax));
            }

            updateCropOverlayUI();
            updateCropInputs();
            autoPersistPanelSettings();
            renderRightPanels();
        };

        // 🌟 注册编辑器专属的裁切回调（供上游串联裁切操作推送时实时同步） 🌟
        node._onEditorCropUpdated = (cx, cy, cw, ch) => {
            crop_x = cx;
            crop_y = cy;
            crop_w = cw;
            crop_h = ch;
            updateCropOverlayUI();
            updateCropInputs();
            autoPersistPanelSettings();
            renderRightPanels();
        };

        // 🌟 注册编辑器专属的剪辑数据同步回调（供上游 clip_op 强行覆写规则与三张表格时实时刷新） 🌟
        node._onEditorClipDataUpdated = (syncData) => {
            if (!syncData || typeof syncData !== "object") return;
            if (syncData.appliedRuleA !== undefined) appliedRuleA = Math.max(0, Number(syncData.appliedRuleA) || 0);
            if (syncData.appliedRuleB !== undefined) appliedRuleB = Math.max(1, Number(syncData.appliedRuleB) || 1);
            if (syncData.appliedSyncOverlap !== undefined) appliedSyncOverlap = Boolean(syncData.appliedSyncOverlap);
            if (syncData.appliedCustomOverlapA !== undefined) appliedCustomOverlapA = Math.max(0, Number(syncData.appliedCustomOverlapA) || 0);
            if (syncData.appliedCustomOverlapB !== undefined) appliedCustomOverlapB = Math.max(1, Number(syncData.appliedCustomOverlapB) || 1);

            draftRuleA = appliedRuleA;
            draftRuleB = appliedRuleB;
            syncOverlapWithLength = appliedSyncOverlap;
            draftCustomOverlapA = appliedCustomOverlapA;
            draftCustomOverlapB = appliedCustomOverlapB;

            if (syncData.autoSegLength !== undefined) autoSegLength = Math.max(0, Number(syncData.autoSegLength) || 0);
            if (syncData.autoSegOverlap !== undefined) autoSegOverlap = Math.max(0, Number(syncData.autoSegOverlap) || 0);
            if (syncData.tailHandling !== undefined) tailHandling = String(syncData.tailHandling || "pad_up");
            if (syncData.mergeShortTail !== undefined) mergeShortTail = Boolean(syncData.mergeShortTail);
            if (syncData.mergeShotOverlap !== undefined) mergeShotOverlap = Math.max(0, Number(syncData.mergeShotOverlap) || 0);

            if (Number(syncData.totalFrames) > 0) {
                totalFrames = Math.max(1, Number(syncData.totalFrames));
            }
            if (Array.isArray(syncData.shots) && syncData.shots.length > 0) {
                shots = JSON.parse(JSON.stringify(syncData.shots));
            }
            if (Array.isArray(syncData.rawSegments) && syncData.rawSegments.length > 0) {
                rawSegments = JSON.parse(JSON.stringify(syncData.rawSegments));
            }

            const validSegIds = new Set(rawSegments.map(s => s.id));
            selectedSegIds = selectedSegIds.filter(id => validSegIds.has(id));
            if (selectedSegIds.length === 0 && rawSegments.length > 0) {
                selectedSegIds = [rawSegments[0].id];
            }
            lastClickedSegId = selectedSegIds[0] ?? null;

            const validShotIds = new Set(shots.map(s => s.id));
            selectedShotIds = selectedShotIds.filter(id => validShotIds.has(id));
            if (selectedShotIds.length === 0) {
                selectedShotIds = shots.map(s => s.id);
            }
            selectedShotIdsForMerge = selectedShotIdsForMerge.filter(id => validShotIds.has(id));
            if (selectedShotIdsForMerge.length === 0 && shots.length > 0) {
                selectedShotIdsForMerge = [shots[0].id];
            }
            lastClickedShotId = selectedShotIdsForMerge[0] ?? null;

            const topTotal = document.getElementById("vcl-top-totalframe");
            if (topTotal) topTotal.textContent = `/ ${totalFrames > 0 ? totalFrames - 1 : "--"}`;
            const metaSummary = document.getElementById("vcl-meta-summary");
            if (metaSummary) {
                metaSummary.textContent = `总帧数: ${totalFrames} | 镜头: ${shots.length} | 生效帧率: ${formatFpsLabel(currentFps)}fps | 原始长宽: ${originalWidth > 0 ? `${originalWidth}×${originalHeight}` : "--"}`;
            }

            autoPersistPanelSettings();
            renderRightPanels();
            renderTrack();
            renderTable();
            showFloatNotice("已同步上游剪辑数据", 1800);
            recordHistory("同步上游剪辑数据");
        };

        // 🌟 从上游节点获取输出分辨率/剪辑数据（直接调用节点公共函数） 🌟
        const btnFetchUpstream = document.getElementById("vcl-btn-fetch-workflow");
        if (btnFetchUpstream) {
            btnFetchUpstream.onclick = () => {
                node.fetchResolutionFromUpstream?.();
            };
        }
    }

    // ==========================================================================
    // 🎨 渲染复合轨道工作区 (三层手柄体系、前置重叠边框、有效范围高亮、Scrubbing 规则吸附、实时拖拽形变)
    // ==========================================================================
    let activeTrackDrag = null;

    function renderTrack() {
        if (!hasVideo || totalFrames <= 0) {
            trackContent.innerHTML = `<div style="padding:40px; text-align:center; color:#555a6d; font-family:monospace; font-size:12px;">未加载视频：当前轨道无分段与镜头数据</div>`;
            return;
        }

        const segments = calculateSegments();
        const derivedShots = getDerivedShots();
        const totalW = (totalFrames + 1) * pxPerFrame;
        trackContent.style.width = `${totalW + 120}px`;

        let major = 10;
        let labelFreq = 10;
        if (pxPerFrame >= 24) {
            major = 5;
            labelFreq = 5;
        } else if (pxPerFrame >= 12) {
            major = 10;
            labelFreq = 10;
        } else if (pxPerFrame >= 6) {
            major = 10;
            labelFreq = 20;
        } else {
            major = 25;
            labelFreq = 50;
        }

        let html = `
            <!-- 1. 顶部标尺与帧索引区 (高 20px) -->
            <div class="vcl-track-ruler" style="height:20px; background:#22242e; border-bottom:1px solid #323543; position:relative; cursor:ew-resize;" title="按住左右拖拽连续滑动播放头 (规则吸附)">
        `;

        for (let f = 0; f <= totalFrames; f += major) {
            const x = f * pxPerFrame;
            const showLabel = f % labelFreq === 0;
            html += `
                <div style="position:absolute; left:${x}px; top:0; bottom:0; pointer-events:none; display:flex; flex-direction:column; align-items:flex-start;">
                    <div style="width:1px; height:8px; background:#555a6d;"></div>
                    ${showLabel ? `<span style="position:absolute; left:2px; top:8px; font-size:9px; color:#9ca3af; font-family:monospace; line-height:1; user-select:none;">${f}</span>` : ""}
                </div>
            `;
        }
        html += `</div>`;

        // 2. 标尺以下复合轨道工作区 (标尺以下 106px)
        html += `<div class="vcl-track-body" style="height:106px; position:relative; background:#181920; overflow:visible;">`;

        for (let f = 0; f <= totalFrames; f += major) {
            const x = f * pxPerFrame;
            const isMajorGrid = f % labelFreq === 0;
            html += `
                <div style="position:absolute; left:${x}px; top:0; bottom:0; width:1px; background:${isMajorGrid ? "rgba(50,53,67,0.7)" : "rgba(34,36,46,0.5)"}; pointer-events:none;"></div>
            `;
        }

        // --- A. 镜头块条 (top: 52px, 高度: 32px) ---
        derivedShots.forEach((shot, sIdx) => {
            const left = shot.start * pxPerFrame;
            const w = Math.max(pxPerFrame, (shot.end - shot.start + 1) * pxPerFrame);
            const isSel = selectedShotIdsForMerge.includes(shot.id);
            const isEven = sIdx % 2 === 0;
            const isShotActive = shot.enabled !== false;

            html += `
                <div class="vcl-track-shot-block" data-shotid="${shot.id}" title="镜头 ${shot.index} [${shot.start} ~ ${shot.end}] ${!isShotActive ? '(已停用)' : ''} (点击选中镜头，按住 Ctrl 切换多选，按住 Shift 范围连选)" style="position:absolute; left:${left}px; width:${w}px; top:52px; height:32px; background:${!isShotActive ? "#18151f" : (isSel ? "#3b1c68" : (isEven ? "#261b38" : "#1e152d"))}; border:1px solid ${!isShotActive ? "#2b2438" : (isSel ? "#c084fc" : (isEven ? "#533777" : "#442c63"))}; opacity:${!isShotActive ? "0.4" : "1"}; border-radius:3px; display:flex; align-items:center; justify-content:space-between; padding:0 8px; box-sizing:border-box; pointer-events:auto; cursor:pointer; transition:all 0.15s; z-index:15; ${isSel ? "box-shadow:0 0 10px rgba(192,132,252,0.6); outline:1px solid #d8b4fe;" : ""}">
                    <span style="font-size:10px; color:${!isShotActive ? "#6b627a" : (isSel ? "#ffffff" : "#d8b4fe")}; font-weight:bold; font-family:monospace; line-height:1;">镜头 ${shot.index} ${!isShotActive ? "(停用)" : ""}</span>
                    <span style="font-size:9px; color:${!isShotActive ? "#544d61" : (isSel ? "#f3e8ff" : "#c084fc")}; font-family:monospace; line-height:1;">${shot.end - shot.start + 1} 帧</span>
                </div>
            `;
        });

        // --- B. 分段视频块条 (top: 26px, 高度: 26px) ---
        segments.forEach((seg, idx) => {
            const left = seg.actualStart * pxPerFrame;
            const w = Math.max(pxPerFrame, (seg.actualEnd - seg.actualStart + 1) * pxPerFrame);
            const isSel = selectedSegIds.includes(seg.id);
            const hasOverlap = seg.overlap > 0 && !seg.isFirstInShot;
            const overlapWPx = seg.overlap * pxPerFrame;

            const exclusiveLeftPx = Math.max(0, (seg.validRangeStart - seg.actualStart) * pxPerFrame);
            const exclusiveWPx = Math.max(pxPerFrame, (seg.validRangeEnd - seg.validRangeStart + 1) * pxPerFrame);

            if (hasOverlap) {
                html += `
                    <div style="position:absolute; left:${left}px; width:${overlapWPx}px; top:26px; height:26px; border:2px dashed ${isSel ? "rgba(96,165,250,0.5)" : "rgba(71,85,105,0.6)"}; background:${isSel ? "rgba(59,130,246,0.1)" : "rgba(100,116,139,0.05)"}; border-radius:3px 0 0 3px; display:flex; align-items:center; justify-content:center; pointer-events:none; z-index:${isSel ? 35 : 25};">
                        ${overlapWPx >= 16 ? `<span style="font-size:8px; font-family:monospace; font-weight:bold; color:${isSel ? "#93c5fd" : "#64748b"};">-${seg.overlap}</span>` : ""}
                    </div>
                `;
            }

            html += `
                <div class="vcl-track-segment-block" data-segid="${seg.id}" style="position:absolute; left:${left}px; width:${w}px; top:26px; height:26px; background:${!seg.enabled ? "#1b2230" : (isSel ? "#1d3154" : "#182338")}; border:1px solid ${!seg.enabled ? "#2b3548" : (isSel ? "rgba(59,130,246,0.4)" : "#2c3d5e")}; opacity:${!seg.enabled ? "0.5" : "1"}; border-radius:3px; display:flex; align-items:stretch; pointer-events:auto; cursor:pointer; z-index:${isSel ? 30 : 20 - idx};">
                    <div style="margin-left:${exclusiveLeftPx}px; width:${exclusiveWPx}px; height:100%; display:flex; align-items:center; justify-content:space-between; padding:0 6px; box-sizing:border-box; border-radius:3px; position:relative; ${isSel && seg.enabled ? "border:1px solid #93c5fd; box-shadow:0 0 12px rgba(96,165,250,0.6); background:rgba(37,99,235,0.25); outline:2px solid #60a5fa;" : ""}">
                        <span style="font-size:10px; font-family:monospace; font-weight:bold; white-space:nowrap; display:flex; align-items:center; gap:3px;">
                            ${seg.enabled ? `<span style="color:${isSel ? "#93c5fd" : "#60a5fa"}; font-weight:800;">#${seg.outputIndex}</span>` : `<span style="color:#64748b;">[跳]</span>`}
                            <span style="color:${isSel ? "#fff" : "#d6e2f7"};">段${seg.index < 10 ? `0${seg.index}` : seg.index}</span>
                        </span>
                        <span style="font-size:9px; font-family:monospace; color:${isSel ? "#fff" : "#8ea3c7"}; font-weight:bold;">${seg.length}F</span>
                    </div>

                    ${seg.padFrames > 0 ? `
                        <div style="position:absolute; right:0; top:0; bottom:0; pointer-events:none;">
                            <div style="position:absolute; top:-24px; right:-6px; background:#0284c7; color:#fff; font-size:9px; font-family:monospace; font-weight:bold; padding:2px 5px; border-radius:3px; border:1px solid #38bdf8; white-space:nowrap; z-index:45; box-shadow:0 2px 8px rgba(0,0,0,0.5);">
                                补齐 ${seg.padFrames} 帧
                                <div style="position:absolute; bottom:-4px; right:8px; width:6px; height:6px; background:#0284c7; transform:rotate(45deg); border-right:1px solid #38bdf8; border-bottom:1px solid #38bdf8;"></div>
                            </div>
                        </div>
                    ` : ""}
                </div>
            `;
        });

        // --- 第一层手柄：重叠手柄 (top: 2px, 高 11px) ---
        derivedShots.forEach(shot => {
            const segsInShot = segments.filter(s => s.shotId === shot.id);
            if (segsInShot.length < 2) return;

            segsInShot.forEach((seg, idx) => {
                if (idx === 0) return;
                const overlapX = seg.actualStart * pxPerFrame;
                const isDrag = activeTrackDrag && activeTrackDrag.type === "overlap" && activeTrackDrag.segId === seg.id;
                const isShift = isDrag && activeTrackDrag.mode === "shift";
                const isLock = isDrag && activeTrackDrag.mode === "lock_tail";

                html += `
                    <div style="position:absolute; left:${overlapX}px; top:0; bottom:0; z-index:${isDrag ? 36 : 30}; pointer-events:none;">
                        <div style="position:absolute; top:13px; bottom:22px; left:-0.5px; width:1px; background:${isDrag ? "#ffffff" : "rgba(255,255,255,0.45)"}; ${isDrag ? "box-shadow:0 0 8px rgba(255,255,255,0.95);" : ""}"></div>
                        <div class="vcl-handle-overlap" data-segid="${seg.id}" style="position:absolute; left:-12px; width:24px; top:2px; height:11px; background:#1e2433; border:1px solid ${isDrag ? "#ffffff" : "#e2e8f0"}; ${isDrag ? "box-shadow:0 0 8px rgba(255,255,255,0.7);" : ""} border-radius:2px; pointer-events:auto; display:flex; cursor:col-resize;">
                            <div class="vcl-handle-ov-shift" style="flex:1; display:flex; align-items:center; justify-content:center; font-size:6.5px; font-weight:bold; ${isShift ? "background:#2563eb; color:#ffffff;" : "color:#cbd5e1;"}" title="◀ 白色重叠平移模式：后续分段整体平移">◀</div>
                            <div style="width:1px; background:#64748b;"></div>
                            <div class="vcl-handle-ov-lock" style="flex:1; display:flex; align-items:center; justify-content:center; font-size:6.5px; font-weight:bold; ${isLock ? "background:#d97706; color:#ffffff;" : "color:#cbd5e1;"}" title="▶ 白色重叠锁尾模式：当前分段尾帧固定，总长自适应">▶</div>
                        </div>
                    </div>
                `;
            });
        });

        // --- 第二层手柄：总长手柄 (top: 14px, 高 11px) ---
        derivedShots.forEach(shot => {
            const segsInShot = segments.filter(s => s.shotId === shot.id);
            if (segsInShot.length < 2) return;

            for (let i = 0; i < segsInShot.length - 1; i++) {
                const prev = segsInShot[i];
                const next = segsInShot[i + 1];
                const splitFrame = next.validRangeStart;
                const splitX = splitFrame * pxPerFrame;
                const isDrag = activeTrackDrag && activeTrackDrag.type === "boundary" && activeTrackDrag.prevId === prev.id;
                const isShift = isDrag && activeTrackDrag.mode === "shift";
                const isCompress = isDrag && activeTrackDrag.mode === "compress_next";

                const lineBg = isDrag ? (isShift ? "#3b82f6" : "#f59e0b") : "rgba(96,165,250,0.55)";
                const lineGlow = isDrag ? (isShift ? "box-shadow:0 0 8px rgba(59,130,246,0.9);" : "box-shadow:0 0 8px rgba(245,158,11,0.9);") : "";
                const boxBorder = isDrag ? (isShift ? "#60a5fa" : "#fbbf24") : "#4b5563";
                const boxGlow = isDrag ? (isShift ? "box-shadow:0 0 8px rgba(59,130,246,0.5);" : "box-shadow:0 0 8px rgba(245,158,11,0.5);") : "";

                html += `
                    <div style="position:absolute; left:${splitX}px; top:0; bottom:0; z-index:${isDrag ? 36 : 30}; pointer-events:none;">
                        <div style="position:absolute; top:25px; bottom:22px; left:-0.5px; width:1px; background:${lineBg}; ${lineGlow}"></div>
                        <div class="vcl-handle-boundary" data-previd="${prev.id}" data-nextid="${next.id}" style="position:absolute; left:-12px; width:24px; top:14px; height:11px; background:#1a1f2c; border:1px solid ${boxBorder}; ${boxGlow} border-radius:2px; pointer-events:auto; display:flex; cursor:col-resize;">
                            <div class="vcl-handle-bd-shift" style="flex:1; display:flex; align-items:center; justify-content:center; font-size:6.5px; font-weight:bold; ${isShift ? "background:#2563eb; color:#ffffff;" : "color:#93c5fd;"}" title="◀ 总长平移模式：前段拉大，后段整体顺推">◀</div>
                            <div style="width:1px; background:#374151;"></div>
                            <div class="vcl-handle-bd-compress" style="flex:1; display:flex; align-items:center; justify-content:center; font-size:6.5px; font-weight:bold; ${isCompress ? "background:#d97706; color:#ffffff;" : "color:#fcd34d;"}" title="▶ 总长压缩模式：后段尾帧不动，后段被压缩">▶</div>
                        </div>
                    </div>
                `;
            }
        });

        // --- 第三层手柄：紫色镜头手柄 (bottom: 3px, 高 18px) ---
        if (derivedShots.length >= 2) {
            for (let i = 0; i < derivedShots.length - 1; i++) {
                const prevShot = derivedShots[i];
                const nextShot = derivedShots[i + 1];
                const splitFrame = nextShot.start;
                const splitX = splitFrame * pxPerFrame;
                const isDrag = activeTrackDrag && activeTrackDrag.type === "shot" && activeTrackDrag.prevShotId === prevShot.id;

                html += `
                    <div style="position:absolute; left:${splitX}px; top:0; bottom:0; z-index:${isDrag ? 37 : 35}; pointer-events:none;">
                        <div style="position:absolute; top:52px; bottom:21px; left:-0.5px; width:1px; background:${isDrag ? "#c084fc" : "rgba(168,85,247,0.7)"}; ${isDrag ? "box-shadow:0 0 8px rgba(192,132,252,0.95);" : ""}"></div>
                        <div class="vcl-handle-shot" data-prevshot="${prevShot.id}" data-nextshot="${nextShot.id}" style="position:absolute; left:-13px; width:26px; bottom:3px; height:18px; background:${isDrag ? "#581c87" : "#24103c"}; border:1px solid ${isDrag ? "#f3e8ff" : "#9333ea"}; ${isDrag ? "box-shadow:0 0 10px rgba(168,85,247,0.8);" : ""} border-radius:3px; pointer-events:auto; display:flex; align-items:center; justify-content:center; cursor:col-resize; color:${isDrag ? "#ffffff" : "#e9d5ff"}; font-size:8px; font-weight:bold;" title="镜头交界手柄：左右拖拽调节前后镜头切分点">
                            ◀▶
                        </div>
                    </div>
                `;
            }
        }

        // 磁吸橙色裁切头垂直指针（受分段规则步长控制，仅向下画到视频块底部 top:0, height:52px，不侵入镜头块，重合时隐藏在红线下）
        const curSnapF = getCropSnapperFrame(currentFrame);
        html += `
                <div id="vcl-crop-snapper" style="position:absolute; left:${curSnapF * pxPerFrame}px; top:0; height:52px; width:1px; background:#f97316; z-index:38; pointer-events:none;" title="磁吸分段裁切点: 第 ${curSnapF} 帧">
                    <div style="position:absolute; top:-2px; left:-3px; width:7px; height:7px; background:#f97316; border-radius:2px; box-shadow:0 0 6px rgba(249,115,22,0.85);"></div>
                    <div style="position:absolute; bottom:0; left:-2px; width:5px; height:2px; background:#f97316;"></div>
                </div>
        `;

        // 红色播放头垂直指针 (脱离步长限制，贯穿全轨道)
        html += `
                <div id="vcl-playhead" style="position:absolute; left:${currentFrame * pxPerFrame}px; top:0; bottom:0; width:1px; background:#ef4444; z-index:40; pointer-events:none;">
                    <div style="position:absolute; top:-2px; left:-3px; width:7px; height:7px; background:#ef4444; border-radius:2px; box-shadow:0 0 6px rgba(239,68,68,0.8);"></div>
                </div>
            </div>
        `;

        trackContent.innerHTML = html;
        updateCustomScrollbar();

        // 挂载持久悬浮指示卡
        let tooltipCard = document.getElementById("vcl-track-tooltip");
        if (!tooltipCard) {
            tooltipCard = document.createElement("div");
            tooltipCard.id = "vcl-track-tooltip";
            tooltipCard.style.cssText = `position:absolute; z-index:90; pointer-events:none; display:none; transform:translateX(-50%);`;
        }
        trackContent.appendChild(tooltipCard);
        if (activeTrackDrag) {
            tooltipCard.style.display = "block";
        }

        // 🌟 修复遗漏 2：时间轴点击与拖拽播放头时经过 snapFrameToRule 规则吸附 🌟
        trackContent.onpointerdown = (e) => {
            if (e.target.closest(".vcl-handle-overlap") || e.target.closest(".vcl-handle-boundary") || e.target.closest(".vcl-handle-shot") || e.target.closest(".vcl-track-segment-block")) {
                return;
            }
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();

            if (isPlaying) {
                togglePlay();
            }

            const updateFrameByPointer = (clientX) => {
                const rect = trackContent.getBoundingClientRect();
                const clickX = clientX - rect.left;
                const rawFrame = Math.round(clickX / pxPerFrame);
                seekToFrame(rawFrame);
            };

            updateFrameByPointer(e.clientX);
            document.body.style.cursor = "ew-resize";
            document.body.style.userSelect = "none";

            bindRobustPointerDrag(trackContent, e, {
                onMove: (moveEvt) => {
                    updateFrameByPointer(moveEvt.clientX);
                },
                onEnd: () => {
                    document.body.style.cursor = "default";
                    document.body.style.userSelect = "auto";
                }
            });
        };

        // 绑定轨道分段块点击选中（完全对齐表格多选交互：支持 Shift 连续多选、Ctrl/Cmd 增减多选与普通单选）
        trackContent.querySelectorAll(".vcl-track-segment-block").forEach(el => {
            el.onclick = (e) => {
                e.stopPropagation();
                const segId = Number(el.dataset.segid);
                const segObj = segments.find(s => s.id === segId);

                if (e.shiftKey && lastClickedSegId !== null) {
                    const fromIdx = segments.findIndex(s => s.id === lastClickedSegId);
                    const toIdx = segments.findIndex(s => s.id === segId);
                    if (fromIdx !== -1 && toIdx !== -1) {
                        const minI = Math.min(fromIdx, toIdx);
                        const maxI = Math.max(fromIdx, toIdx);
                        selectedSegIds = segments.slice(minI, maxI + 1).map(s => s.id);
                    }
                } else if (e.ctrlKey || e.metaKey) {
                    if (selectedSegIds.includes(segId)) {
                        selectedSegIds = selectedSegIds.filter(id => id !== segId);
                    } else {
                        selectedSegIds.push(segId);
                    }
                    lastClickedSegId = segId;
                } else {
                    selectedSegIds = [segId];
                    lastClickedSegId = segId;
                    if (segObj) {
                        seekToFrame(segObj.validRangeStart);
                    }
                }

                renderRightPanels();
                renderTrack();
                renderTable();
            };
        });

        // 🌟 1. 重叠手柄拖拽 (实时更新轨道分段块与重叠区域) 🌟
        trackContent.querySelectorAll(".vcl-handle-overlap").forEach(el => {
            const segId = Number(el.dataset.segid);
            const segObj = segments.find(s => s.id === segId);
            if (!segObj) return;

            const bindDrag = (subEl, mode) => {
                subEl.onpointerdown = (e) => {
                    e.preventDefault();
                    e.stopPropagation();

                    const parentShot = derivedShots.find(s => segObj.actualStart >= s.start && segObj.actualStart <= s.end);
                    const shotStart = parentShot ? parentShot.start : 0;
                    const shotEnd = parentShot ? parentShot.end : totalFrames - 1;

                    activeTrackDrag = {
                        type: "overlap",
                        segId: segId,
                        segIndex: segObj.index,
                        shotId: segObj.shotId,
                        thisStart: segObj.start,
                        shotStart: shotStart,
                        shotEnd: shotEnd,
                        initOverlap: segObj.overlap,
                        initLength: segObj.length,
                        currentOverlap: segObj.overlap,
                        currentLength: segObj.length,
                        mode: mode
                    };

                    document.body.style.cursor = "col-resize";
                    document.body.style.userSelect = "none";
                    tooltipCard.style.display = "block";

                    const rA = Math.max(0, appliedSyncOverlap ? appliedRuleA : appliedCustomOverlapA);
                    const rB = Math.max(1, appliedSyncOverlap ? appliedRuleB : appliedCustomOverlapB);
                    const minOverlap = rA;

                    const snapOverlap = (val) => {
                        if (rA === 0) {
                            const n = Math.round(val / rB);
                            return Math.max(0, Math.max(0, n) * rB);
                        }
                        const n = Math.round((val - rA) / rB);
                        return Math.max(rA, rA + Math.max(0, n) * rB);
                    };

                    const onMove = (moveEvt) => {
                        if (!activeTrackDrag || activeTrackDrag.type !== "overlap") return;
                        const rect = trackContent.getBoundingClientRect();
                        const mouseX = moveEvt.clientX - rect.left;
                        const mouseFrame = Math.round(mouseX / pxPerFrame);

                        const rawTentativeOverlap = activeTrackDrag.thisStart - mouseFrame;
                        const snappedTentative = snapOverlap(rawTentativeOverlap);
                        const maxPhysicalOverlap = Math.max(minOverlap, activeTrackDrag.thisStart - activeTrackDrag.shotStart);

                        let hasChanged = false;
                        if (mode === "shift") {
                            const targetOverlap = Math.max(minOverlap, Math.min(maxPhysicalOverlap, snappedTentative));
                            if (targetOverlap !== activeTrackDrag.currentOverlap) {
                                activeTrackDrag.currentOverlap = targetOverlap;
                                rawSegments = rawSegments.map(s => {
                                    if (s.id === segId) return { ...s, offset: targetOverlap };
                                    return s;
                                });
                                hasChanged = true;
                            }
                        } else {
                            const minAllowedLen = appliedRuleA > 0 ? appliedRuleA : Math.max(1, appliedRuleB);
                            const minOverlapForLength = activeTrackDrag.initOverlap - (activeTrackDrag.initLength - minAllowedLen);
                            const effectiveMinOverlap = Math.max(minOverlap, minOverlapForLength);

                            const targetOverlap = Math.max(effectiveMinOverlap, Math.min(maxPhysicalOverlap, snappedTentative));
                            const targetLength = Math.max(minAllowedLen, activeTrackDrag.initLength + (targetOverlap - activeTrackDrag.initOverlap));

                            if (targetOverlap !== activeTrackDrag.currentOverlap || targetLength !== activeTrackDrag.currentLength) {
                                activeTrackDrag.currentOverlap = targetOverlap;
                                activeTrackDrag.currentLength = targetLength;
                                rawSegments = rawSegments.map(s => {
                                    if (s.id === segId) return { ...s, offset: targetOverlap, length: targetLength };
                                    return s;
                                });
                                hasChanged = true;
                            }
                        }

                        // 更新悬浮提示卡
                        const currentX = (activeTrackDrag.thisStart - activeTrackDrag.currentOverlap) * pxPerFrame;
                        tooltipCard.style.left = `${currentX}px`;
                        tooltipCard.style.top = "-4px";
                        const diff = activeTrackDrag.currentOverlap - activeTrackDrag.initOverlap;

                        tooltipCard.innerHTML = `
                            <div style="padding:2px 8px; border-radius:3px; font-size:9px; font-family:monospace; font-weight:bold; background:#0f172a; color:#f1f5f9; border:1px solid #ffffff; box-shadow:0 4px 12px rgba(0,0,0,0.6); white-space:nowrap;">
                                ${mode === "shift" ? "◀ 白色重叠平移 (后续平移)" : "▶ 白色重叠锁尾 (尾帧固定)"} | 段0${segObj.index} 重叠: ${activeTrackDrag.currentOverlap}F (${diff >= 0 ? "+" : ""}${diff})${mode === "lock_tail" ? ` · 总长适配: ${activeTrackDrag.currentLength}F` : ` · 总长固定: ${activeTrackDrag.initLength}F`}
                            </div>
                        `;

                        if (hasChanged) {
                            renderTrack();
                        }
                    };

                    bindRobustPointerDrag(null, e, {
                        onMove,
                        onEnd: () => {
                            if (!activeTrackDrag) return;
                            const curSeg = rawSegments.find(s => s.id === segId);
                            const changed = curSeg && (curSeg.offset !== activeTrackDrag.initOverlap || curSeg.length !== activeTrackDrag.initLength);
                            activeTrackDrag = null;
                            tooltipCard.style.display = "none";
                            document.body.style.cursor = "default";
                            document.body.style.userSelect = "auto";
                            renderTrack();
                            renderTable();
                            if (changed) {
                                recordHistory("拖拽调整分段重叠");
                            }
                        }
                    });
                    renderTrack();
                };
            };

            bindDrag(el.querySelector(".vcl-handle-ov-shift"), "shift");
            bindDrag(el.querySelector(".vcl-handle-ov-lock"), "lock_tail");
        });

        // 🌟 2. 总长手柄拖拽 (实时更新轨道分段块总长、拉伸、顺推与吞并) 🌟
        trackContent.querySelectorAll(".vcl-handle-boundary").forEach(el => {
            const prevId = Number(el.dataset.previd);
            const nextId = Number(el.dataset.nextid);
            const prevSeg = segments.find(s => s.id === prevId);
            const nextSeg = segments.find(s => s.id === nextId);
            if (!prevSeg || !nextSeg) return;

            const bindDrag = (subEl, mode) => {
                subEl.onpointerdown = (e) => {
                    e.preventDefault();
                    e.stopPropagation();

                    const parentShot = derivedShots.find(s => s.id === prevSeg.shotId);
                    const shotEnd = parentShot ? parentShot.end : totalFrames - 1;

                    activeTrackDrag = {
                        type: "boundary",
                        prevId: prevId,
                        nextId: nextId,
                        prevIndex: prevSeg.index,
                        nextIndex: nextSeg.index,
                        shotId: prevSeg.shotId,
                        shotEnd: shotEnd,
                        prevActualStart: prevSeg.actualStart,
                        initPrevLen: prevSeg.length,
                        initNextLen: nextSeg.length,
                        currentPrevLen: prevSeg.length,
                        currentNextLen: nextSeg.length,
                        isNextLastInShot: nextSeg.isLastInShot,
                        nextOverlap: nextSeg.overlap,
                        mode: mode
                    };

                    document.body.style.cursor = "col-resize";
                    document.body.style.userSelect = "none";
                    tooltipCard.style.display = "block";

                    const rA = Math.max(0, appliedRuleA);
                    const rB = Math.max(1, appliedRuleB);
                    const minLen = rA > 0 ? rA : rB;

                    const snapLength = (len) => {
                        if (rA === 0) {
                            const n = Math.round(len / rB);
                            return Math.max(minLen, Math.max(1, n) * rB);
                        }
                        const n = Math.round((len - rA) / rB);
                        return Math.max(minLen, rA + Math.max(0, n) * rB);
                    };

                    const onMove = (moveEvt) => {
                        if (!activeTrackDrag || activeTrackDrag.type !== "boundary") return;
                        const rect = trackContent.getBoundingClientRect();
                        const mouseX = moveEvt.clientX - rect.left;
                        const mouseFrame = Math.round(mouseX / pxPerFrame);
                        const tentativeLen = mouseFrame - activeTrackDrag.prevActualStart;

                        let hasChanged = false;
                        if (mode === "shift") {
                            const maxAvailable = activeTrackDrag.shotEnd - activeTrackDrag.prevActualStart + 1;
                            const snappedLen = Math.min(maxAvailable, snapLength(tentativeLen));

                            if (snappedLen !== activeTrackDrag.currentPrevLen) {
                                activeTrackDrag.currentPrevLen = snappedLen;

                                if (parentShot) {
                                    const segsInShot = rawSegments.filter(s => s.start >= parentShot.start && s.start <= parentShot.end);
                                    const targetIdx = segsInShot.findIndex(s => s.id === prevId);
                                    if (targetIdx !== -1) {
                                        const updatedSegs = segsInShot.map((s, idx) => idx === targetIdx ? { ...s, length: snappedLen } : { ...s });
                                        const normalized = squeezeAndNormalizeShotSegments(parentShot.start, parentShot.end, updatedSegs, rA, rB);
                                        const other = rawSegments.filter(s => s.start < parentShot.start || s.start > parentShot.end);
                                        rawSegments = [...other, ...normalized].sort((a, b) => a.start - b.start);

                                        const allActiveIds = new Set(rawSegments.map(s => s.id));
                                        selectedSegIds = selectedSegIds.filter(id => allActiveIds.has(id));
                                        if (selectedSegIds.length === 0 && rawSegments.length > 0) {
                                            selectedSegIds = [rawSegments[0].id];
                                        }
                                    }
                                } else {
                                    rawSegments = rawSegments.map(s => s.id === prevId ? { ...s, length: snappedLen } : s);
                                }
                                hasChanged = true;
                            }
                        } else {
                            const tentativeSnapped = snapLength(tentativeLen);
                            let maxAllowedPrev;
                            if (activeTrackDrag.isNextLastInShot) {
                                maxAllowedPrev = activeTrackDrag.shotEnd - activeTrackDrag.prevActualStart + activeTrackDrag.nextOverlap + 1 - minLen;
                            } else {
                                maxAllowedPrev = activeTrackDrag.initPrevLen + (activeTrackDrag.initNextLen - minLen);
                            }
                            const minAllowedPrev = minLen;
                            const boundedTarget = Math.max(minAllowedPrev, Math.min(maxAllowedPrev, tentativeSnapped));
                            const finalPrevLen = snapLength(boundedTarget);

                            if (finalPrevLen >= minAllowedPrev && finalPrevLen <= maxAllowedPrev && finalPrevLen !== activeTrackDrag.currentPrevLen) {
                                const delta = finalPrevLen - activeTrackDrag.initPrevLen;
                                const finalNextLen = activeTrackDrag.initNextLen - delta;

                                activeTrackDrag.currentPrevLen = finalPrevLen;
                                activeTrackDrag.currentNextLen = finalNextLen;

                                rawSegments = rawSegments.map(s => {
                                    if (s.id === prevId) return { ...s, length: finalPrevLen };
                                    if (!activeTrackDrag.isNextLastInShot && s.id === nextId) return { ...s, length: finalNextLen };
                                    return s;
                                });

                                if (parentShot) {
                                    const segsInShot = rawSegments.filter(s => s.start >= parentShot.start && s.start <= parentShot.end);
                                    const normalized = squeezeAndNormalizeShotSegments(parentShot.start, parentShot.end, segsInShot, rA, rB);
                                    const other = rawSegments.filter(s => s.start < parentShot.start || s.start > parentShot.end);
                                    rawSegments = [...other, ...normalized].sort((a, b) => a.start - b.start);

                                    const allActiveIds = new Set(rawSegments.map(s => s.id));
                                    selectedSegIds = selectedSegIds.filter(id => allActiveIds.has(id));
                                    if (selectedSegIds.length === 0 && rawSegments.length > 0) {
                                        selectedSegIds = [rawSegments[0].id];
                                    }
                                }

                                hasChanged = true;
                            }
                        }

                        // 更新悬浮提示卡
                        const currentX = (activeTrackDrag.prevActualStart + activeTrackDrag.currentPrevLen) * pxPerFrame;
                        tooltipCard.style.left = `${currentX}px`;
                        tooltipCard.style.top = "-4px";
                        const diff = activeTrackDrag.currentPrevLen - activeTrackDrag.initPrevLen;

                        tooltipCard.innerHTML = `
                            <div style="padding:2px 8px; border-radius:3px; font-size:9px; font-family:monospace; font-weight:bold; background:${mode === "shift" ? "#1e3a8a" : "#78350f"}; color:#fff; border:1px solid ${mode === "shift" ? "#60a5fa" : "#fbbf24"}; box-shadow:0 4px 12px rgba(0,0,0,0.6); white-space:nowrap;">
                                ${mode === "shift" ? "◀ 总长平移模式" : "▶ 总长压缩模式 (后段尾帧不动)"} | 前段0${prevSeg.index}: ${activeTrackDrag.currentPrevLen}F (${diff >= 0 ? "+" : ""}${diff})${mode === "compress_next" ? ` · 后段0${nextSeg.index}: ${activeTrackDrag.currentNextLen}F (${activeTrackDrag.currentNextLen - activeTrackDrag.initNextLen >= 0 ? "+" : ""}${activeTrackDrag.currentNextLen - activeTrackDrag.initNextLen})` : ""}
                            </div>
                        `;

                        if (hasChanged) {
                            renderTrack();
                        }
                    };

                    bindRobustPointerDrag(null, e, {
                        onMove,
                        onEnd: () => {
                            if (!activeTrackDrag) return;
                            const curPrev = rawSegments.find(s => s.id === prevId);
                            const changed = curPrev && curPrev.length !== activeTrackDrag.initPrevLen;
                            activeTrackDrag = null;
                            tooltipCard.style.display = "none";
                            document.body.style.cursor = "default";
                            document.body.style.userSelect = "auto";
                            renderTrack();
                            renderTable();
                            if (changed) {
                                recordHistory("拖拽调整分段长度");
                            }
                        }
                    });
                    renderTrack();
                };
            };

            bindDrag(el.querySelector(".vcl-handle-bd-shift"), "shift");
            bindDrag(el.querySelector(".vcl-handle-bd-compress"), "compress_next");
        });

        // 🌟 3. 紫色镜头交界手柄拖拽实时规范化与挤压吞并 (锁定前后镜头各自专属分段集合，彻底防止跨镜头分段错乱与吞并异常) 🌟
        trackContent.querySelectorAll(".vcl-handle-shot").forEach(el => {
            const prevShotId = Number(el.dataset.prevshot);
            const nextShotId = Number(el.dataset.nextshot);
            const prevShot = derivedShots.find(s => s.id === prevShotId);
            const nextShot = derivedShots.find(s => s.id === nextShotId);
            if (!prevShot || !nextShot) return;

            el.onpointerdown = (e) => {
                e.preventDefault();
                e.stopPropagation();

                activeTrackDrag = {
                    type: "shot",
                    prevShotId: prevShotId,
                    nextShotId: nextShotId,
                    prevShotIndex: prevShot.index,
                    nextShotIndex: nextShot.index,
                    prevShotStart: prevShot.start,
                    nextShotEnd: nextShot.end,
                    initSplitFrame: nextShot.start,
                    currentSplitFrame: nextShot.start,
                    prevInitLength: prevShot.end - prevShot.start + 1,
                    nextInitLength: nextShot.end - nextShot.start + 1,
                    currentPrevLength: prevShot.end - prevShot.start + 1,
                    currentNextLength: nextShot.end - nextShot.start + 1
                };

                document.body.style.cursor = "col-resize";
                document.body.style.userSelect = "none";
                tooltipCard.style.display = "block";

                const rA = Math.max(0, appliedRuleA);
                const rB = Math.max(1, appliedRuleB);
                const minLen = rA > 0 ? rA : rB;

                // 🌟 锁定拖拽开始瞬间属于前镜头与后镜头的原始分段快照，禁止动态硬切割造成分段在镜头间错乱跳跃 🌟
                const segsInPrev = rawSegments.filter(s => s.start >= prevShot.start && s.start <= prevShot.end);
                const segsInNext = rawSegments.filter(s => s.start >= nextShot.start && s.start <= nextShot.end);
                const otherSegs = rawSegments.filter(s => !segsInPrev.some(p => p.id === s.id) && !segsInNext.some(n => n.id === s.id));
                const initPrevSegs = segsInPrev.map(s => ({ ...s }));
                const initNextSegs = segsInNext.map(s => ({ ...s }));

                const onMove = (moveEvt) => {
                    if (!activeTrackDrag || activeTrackDrag.type !== "shot") return;
                    const rect = trackContent.getBoundingClientRect();
                    const mouseX = moveEvt.clientX - rect.left;
                    const mouseFrame = Math.round(mouseX / pxPerFrame);

                    // 最小帧长极限钳制保护，防止两端拉伸穿透
                    const minSplit = activeTrackDrag.prevShotStart + minLen;
                    const maxSplit = activeTrackDrag.nextShotEnd - minLen + 1;

                    let hasChanged = false;
                    if (minSplit <= maxSplit) {
                        const boundedSplit = Math.max(minSplit, Math.min(maxSplit, mouseFrame));
                        if (boundedSplit !== activeTrackDrag.currentSplitFrame) {
                            activeTrackDrag.currentSplitFrame = boundedSplit;
                            activeTrackDrag.currentPrevLength = boundedSplit - activeTrackDrag.prevShotStart;
                            activeTrackDrag.currentNextLength = activeTrackDrag.nextShotEnd - boundedSplit + 1;

                            shots = shots.map(s => {
                                if (s.id === prevShotId) return { ...s, end: boundedSplit - 1 };
                                if (s.id === nextShotId) return { ...s, start: boundedSplit };
                                return s;
                            });

                            // 针对前后各自镜头的原始分段快照分别进行规范化与挤压吞并
                            const normA = squeezeAndNormalizeShotSegments(prevShot.start, boundedSplit - 1, initPrevSegs, rA, rB);
                            const normB = squeezeAndNormalizeShotSegments(boundedSplit, nextShot.end, initNextSegs, rA, rB);
                            rawSegments = [...otherSegs, ...normA, ...normB].sort((a, b) => a.start - b.start);

                            // 剔除被吞并删除的分段选中态
                            const allActiveIds = new Set(rawSegments.map(s => s.id));
                            selectedSegIds = selectedSegIds.filter(id => allActiveIds.has(id));
                            if (selectedSegIds.length === 0 && rawSegments.length > 0) {
                                selectedSegIds = [rawSegments[0].id];
                            }

                            hasChanged = true;
                        }
                    }

                    // 更新悬浮提示卡
                    tooltipCard.style.left = `${activeTrackDrag.currentSplitFrame * pxPerFrame}px`;
                    tooltipCard.style.top = "70px";

                    const prevDiff = activeTrackDrag.currentPrevLength - activeTrackDrag.prevInitLength;
                    const nextDiff = activeTrackDrag.currentNextLength - activeTrackDrag.nextInitLength;

                    tooltipCard.innerHTML = `
                        <div style="padding:2px 8px; border-radius:3px; font-size:9px; font-family:monospace; font-weight:bold; background:#3b0764; color:#f3e8ff; border:1px solid #c084fc; box-shadow:0 4px 12px rgba(0,0,0,0.6); white-space:nowrap;">
                            镜头0${activeTrackDrag.prevShotIndex} ⇄ 镜头0${activeTrackDrag.nextShotIndex} | 前镜头: ${activeTrackDrag.currentPrevLength}F (${prevDiff >= 0 ? "+" : ""}${prevDiff}) · 后镜头: ${activeTrackDrag.currentNextLength}F (${nextDiff >= 0 ? "+" : ""}${nextDiff})
                        </div>
                    `;

                    if (hasChanged) {
                        renderTrack();
                    }
                };

                bindRobustPointerDrag(null, e, {
                    onMove,
                    onEnd: () => {
                        if (!activeTrackDrag) return;
                        const curNext = shots.find(s => s.id === nextShotId);
                        const changed = curNext && curNext.start !== activeTrackDrag.initSplitFrame;
                        activeTrackDrag = null;
                        tooltipCard.style.display = "none";
                        document.body.style.cursor = "default";
                        document.body.style.userSelect = "auto";
                        renderTrack();
                        renderTable();
                        if (changed) {
                            recordHistory("拖拽调整镜头边界");
                        }
                    }
                });
                renderTrack();
            };
        });

        // 🌟 4. 轨道镜头块点击交互 (完全向原始设计看齐：单选、Ctrl/Cmd增删多选、Shift连续范围多选，高亮同步联动表格) 🌟
        trackContent.querySelectorAll(".vcl-track-shot-block").forEach(shotEl => {
            const shotId = Number(shotEl.dataset.shotid);
            shotEl.onclick = (e) => {
                e.stopPropagation();
                if (e.shiftKey && lastClickedShotId !== null) {
                    const startIdx = derivedShots.findIndex(s => s.id === lastClickedShotId);
                    const endIdx = derivedShots.findIndex(s => s.id === shotId);
                    if (startIdx !== -1 && endIdx !== -1) {
                        const [low, high] = [Math.min(startIdx, endIdx), Math.max(startIdx, endIdx)];
                        selectedShotIdsForMerge = derivedShots.slice(low, high + 1).map(s => s.id);
                    }
                } else if (e.ctrlKey || e.metaKey) {
                    if (selectedShotIdsForMerge.includes(shotId)) {
                        selectedShotIdsForMerge = selectedShotIdsForMerge.filter(id => id !== shotId);
                    } else {
                        selectedShotIdsForMerge.push(shotId);
                    }
                    lastClickedShotId = shotId;
                } else {
                    selectedShotIdsForMerge = [shotId];
                    lastClickedShotId = shotId;
                }
                renderRightPanels();
                renderTrack();
                renderTable();
            };
        });
    }

    // ==========================================================================
    // 🎨 渲染表格区域 (完全支持多选、单选、父子启用联动)
    // ==========================================================================
    function renderTable() {
        if (!hasVideo || totalFrames <= 0) {
            tableScroll.innerHTML = `<div style="padding:50px; text-align:center; color:#555a6d; font-family:monospace; font-size:12px;">未加载视频，暂无分段/镜头数据</div>`;
            return;
        }

        const segments = calculateSegments();
        const derivedShots = getDerivedShots();
        const rA = Math.max(0, appliedRuleA);
        const rB = Math.max(1, appliedRuleB);
        const oA = Math.max(0, appliedSyncOverlap ? appliedRuleA : appliedCustomOverlapA);
        const oB = Math.max(1, appliedSyncOverlap ? appliedRuleB : appliedCustomOverlapB);

        if (activeTableTab === "segments") {
            let html = `
                <div style="position:sticky; top:0; z-index:20; height:28px; background:#272933; border-bottom:1px solid #3a3d4a; display:flex; align-items:stretch; font-size:11px; font-weight:bold; color:#9ca3af; font-family:monospace;">
                    <div style="width:36px; display:flex; align-items:center; justify-content:center; background:#1a1c22; color:#d1d5db; border-right:1px solid #3a3d4a;">镜头</div>
                    <div style="flex:1; display:flex; align-items:stretch; min-width:0;">
                        <div style="width:40px; display:flex; align-items:center; justify-content:center; background:#1e2028; color:#d1d5db; border-right:1px solid #3a3d4a;">索引</div>
                        <div style="width:36px; display:flex; align-items:center; justify-content:center; border-right:1px solid #3a3d4a; color:#d1d5db;">启用</div>
                        <div style="flex:1; min-width:50px; display:flex; align-items:center; justify-content:center; border-right:1px solid #3a3d4a; color:#d1d5db;">分段名</div>
                        <div style="width:56px; display:flex; align-items:center; justify-content:center; border-right:1px solid #3a3d4a; color:#d1d5db;">重叠</div>
                        <div style="width:56px; display:flex; align-items:center; justify-content:center; border-right:1px solid #3a3d4a; color:#d1d5db;">总长</div>
                        <div style="width:56px; display:flex; align-items:center; justify-content:center; border-right:1px solid #3a3d4a; color:#d1d5db;" title="有效范围对应的帧数：除去重叠帧后相对于上一段新增加的长度 (不含补齐帧)">有效帧</div>
                        <div style="width:96px; display:flex; align-items:center; justify-content:center; border-right:1px solid #3a3d4a; color:#d1d5db;" title="有效范围：除去重叠帧与补齐帧之后的纯净非重复画面区间">有效范围</div>
                        <div style="width:96px; display:flex; align-items:center; justify-content:center; color:#d1d5db;" title="物理画面区间与尾段补齐">实际范围</div>
                    </div>
                </div>
                <div id="vcl-seg-rows-container" style="display:flex; flex-direction:column;"></div>
            `;
            tableScroll.innerHTML = html;
            const container = document.getElementById("vcl-seg-rows-container");

            derivedShots.forEach(shot => {
                const segsInShot = segments.filter(s => s.shotIndex === shot.index);
                const shotRowGroup = document.createElement("div");
                shotRowGroup.style.cssText = `display:flex; align-items:stretch; background:#242630; border-bottom:1px solid #2d303d;`;

                const shotCell = document.createElement("div");
                shotCell.style.cssText = `
                    width: 36px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    background: #17181f;
                    border-right: 1px solid #353847;
                    font-weight: bold;
                    color: #d1d5db;
                    font-family: monospace;
                    font-size: 12px;
                    flex-shrink: 0;
                `;
                shotCell.textContent = String(shot.index);
                shotRowGroup.appendChild(shotCell);

                const segsCol = document.createElement("div");
                segsCol.style.cssText = `flex:1; display:flex; flex-direction:column; min-width:0;`;
                shotRowGroup.appendChild(segsCol);

                segsInShot.forEach(seg => {
                    const isSelected = selectedSegIds.includes(seg.id);
                    const row = document.createElement("div");
                    row.style.cssText = `
                        height: 32px;
                        display: flex;
                        align-items: stretch;
                        font-size: 11px;
                        font-family: monospace;
                        cursor: pointer;
                        border-bottom: 1px solid #282a35;
                        background: ${!seg.enabled ? "#1b1c23; opacity:0.5;" : isSelected ? "#2a3449;" : "#242630;"};
                    `;

                    row.onclick = (e) => {
                        if (e.shiftKey && lastClickedSegId !== null) {
                            const fromIdx = segments.findIndex(s => s.id === lastClickedSegId);
                            const toIdx = segments.findIndex(s => s.id === seg.id);
                            if (fromIdx !== -1 && toIdx !== -1) {
                                const minI = Math.min(fromIdx, toIdx);
                                const maxI = Math.max(fromIdx, toIdx);
                                selectedSegIds = segments.slice(minI, maxI + 1).map(s => s.id);
                            }
                        } else if (e.ctrlKey || e.metaKey) {
                            if (selectedSegIds.includes(seg.id)) {
                                selectedSegIds = selectedSegIds.filter(id => id !== seg.id);
                            } else {
                                selectedSegIds.push(seg.id);
                            }
                            lastClickedSegId = seg.id;
                        } else {
                            selectedSegIds = [seg.id];
                            lastClickedSegId = seg.id;
                            seekToFrame(seg.validRangeStart);
                        }
                        renderRightPanels();
                        renderTrack();
                        renderTable();
                    };

                    const idxCol = document.createElement("div");
                    idxCol.style.cssText = `width:40px; display:flex; align-items:center; justify-content:center; background:#1a1b22; border-right:1px solid #353847; font-weight:bold; color:${isSelected ? "#93c5fd" : "#f3f4f6"};`;
                    idxCol.textContent = seg.outputIndex !== null ? String(seg.outputIndex) : "-";
                    row.appendChild(idxCol);

                    // 启用复选框 (镜头停用时强制禁用)
                    const enCol = document.createElement("div");
                    enCol.style.cssText = `width:36px; display:flex; align-items:center; justify-content:center; border-right:1px solid #353847;`;
                    const chk = document.createElement("input");
                    chk.type = "checkbox";
                    chk.checked = seg.enabled;
                    chk.disabled = !seg.isShotEnabled;
                    chk.onclick = (e) => e.stopPropagation();
                    chk.onchange = () => {
                        if (!seg.isShotEnabled) return;
                        rawSegments = rawSegments.map(s => s.id === seg.id ? { ...s, enabled: chk.checked } : s);
                        renderRightPanels();
                        renderTrack();
                        renderTable();
                        recordHistory(chk.checked ? "启用分段" : "禁用分段");
                    };
                    enCol.appendChild(chk);
                    row.appendChild(enCol);

                    const nameCol = document.createElement("div");
                    nameCol.style.cssText = `flex:1; min-width:50px; display:flex; align-items:center; justify-content:center; border-right:1px solid #353847; font-weight:bold; color:${isSelected ? "#93c5fd" : "#f3f4f6"};`;
                    nameCol.textContent = `段 ${seg.index < 10 ? `0${seg.index}` : seg.index}`;
                    row.appendChild(nameCol);

                    const ovCol = document.createElement("div");
                    ovCol.style.cssText = `width:56px; display:flex; align-items:center; justify-content:center; border-right:1px solid #353847; padding:0 2px; box-sizing:border-box;`;
                    const ovInput = createDraggableNumberInput({
                        value: seg.overlap,
                        min: seg.isFirstInShot ? 0 : oA,
                        step: oB,
                        baseA: oA,
                        disabled: seg.isFirstInShot,
                        onChange: v => {
                            rawSegments = rawSegments.map(s => s.id === seg.id ? { ...s, offset: Math.max(seg.isFirstInShot ? 0 : oA, v) } : s);
                            renderTrack();
                            renderTable();
                        },
                        onCommit: () => {
                            recordHistory("修改分段重叠");
                        }
                    });
                    ovCol.appendChild(ovInput);
                    row.appendChild(ovCol);

                    const lenCol = document.createElement("div");
                    lenCol.style.cssText = `width:56px; display:flex; align-items:center; justify-content:center; border-right:1px solid #353847; padding:0 2px; box-sizing:border-box;`;
                    const lenInput = createDraggableNumberInput({
                        value: seg.length,
                        min: rA > 0 ? rA : rB,
                        step: Math.max(1, appliedRuleB),
                        baseA: Math.max(0, appliedRuleA),
                        disabled: seg.isLastInShot,
                        title: seg.isLastInShot ? `尾段总长锁定: ${seg.length} 帧` : "按住左右拖拽调节",
                        onChange: v => {
                            rawSegments = rawSegments.map(s => s.id === seg.id ? { ...s, length: v } : s);
                            const targetShot = derivedShots.find(s => s.id === seg.shotId);
                            if (targetShot) {
                                const segs = rawSegments.filter(s => s.start >= targetShot.start && s.start <= targetShot.end);
                                const normalized = squeezeAndNormalizeShotSegments(targetShot.start, targetShot.end, segs, rA, rB);
                                const other = rawSegments.filter(s => s.start < targetShot.start || s.start > targetShot.end);
                                rawSegments = [...other, ...normalized].sort((a, b) => a.start - b.start);

                                const allActiveIds = new Set(rawSegments.map(s => s.id));
                                selectedSegIds = selectedSegIds.filter(id => allActiveIds.has(id));
                                if (selectedSegIds.length === 0 && rawSegments.length > 0) {
                                    selectedSegIds = [rawSegments[0].id];
                                }
                            }
                            renderRightPanels();
                            renderTrack();
                            renderTable();
                        },
                        onCommit: () => {
                            recordHistory("修改分段长度");
                        }
                    });
                    lenCol.appendChild(lenInput);
                    row.appendChild(lenCol);

                    const validCol = document.createElement("div");
                    validCol.style.cssText = `width:56px; display:flex; align-items:center; justify-content:center; border-right:1px solid #353847; color:#9ca3af;`;
                    validCol.title = `有效范围帧数: ${seg.validLength} 帧`;
                    validCol.textContent = String(seg.validLength);
                    row.appendChild(validCol);

                    const rangeCol = document.createElement("div");
                    rangeCol.style.cssText = `width:96px; display:flex; align-items:center; justify-content:center; border-right:1px solid #353847; color:#f3f4f6;`;
                    rangeCol.textContent = `[${seg.validRangeStart} ~ ${seg.validRangeEnd}]`;
                    row.appendChild(rangeCol);

                    const actualCol = document.createElement("div");
                    actualCol.style.cssText = `width:96px; display:flex; align-items:center; justify-content:center; color:#9ca3af;`;
                    actualCol.innerHTML = `
                        [${seg.actualStart} ~ ${seg.actualEnd}]
                        ${seg.padFrames > 0 ? `<span style="color:#38bdf8; font-weight:bold; margin-left:2px;">+${seg.padFrames}</span>` : ""}
                    `;
                    row.appendChild(actualCol);

                    segsCol.appendChild(row);
                });

                container.appendChild(shotRowGroup);
            });
        } else if (activeTableTab === "texts") {
            // 分段文本表格：左侧两列为镜头和索引，右侧巨大单列为文本，点击可打字编辑
            let html = `
                <div style="position:sticky; top:0; z-index:20; height:28px; background:#272933; border-bottom:1px solid #3a3d4a; display:flex; align-items:stretch; font-size:11px; font-weight:bold; color:#9ca3af; font-family:monospace;">
                    <div style="width:36px; display:flex; align-items:center; justify-content:center; background:#1a1c22; color:#d1d5db; border-right:1px solid #3a3d4a;">镜头</div>
                    <div style="flex:1; display:flex; align-items:stretch; min-width:0;">
                        <div style="width:40px; display:flex; align-items:center; justify-content:center; background:#1e2028; color:#d1d5db; border-right:1px solid #3a3d4a;">索引</div>
                        <div style="flex:1; display:flex; align-items:center; justify-content:center; color:#d1d5db; min-width:0;" title="分段动作/场景描述文本（随视频分段一同输出）">文本</div>
                    </div>
                </div>
                <div id="vcl-text-rows-container" style="display:flex; flex-direction:column;"></div>
            `;
            tableScroll.innerHTML = html;
            const container = document.getElementById("vcl-text-rows-container");

            derivedShots.forEach(shot => {
                const segsInShot = segments.filter(s => s.shotIndex === shot.index);
                if (segsInShot.length === 0) return;

                const shotRowGroup = document.createElement("div");
                shotRowGroup.style.cssText = `display:flex; align-items:stretch; background:#242630; border-bottom:1px solid #2d303d;`;

                const shotCell = document.createElement("div");
                shotCell.style.cssText = `
                    width: 36px;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    background: #17181f;
                    border-right: 1px solid #353847;
                    font-weight: bold;
                    color: #d1d5db;
                    font-family: monospace;
                    font-size: 12px;
                    flex-shrink: 0;
                `;
                shotCell.textContent = String(shot.index);
                shotRowGroup.appendChild(shotCell);

                const segsCol = document.createElement("div");
                segsCol.style.cssText = `flex:1; display:flex; flex-direction:column; min-width:0;`;
                shotRowGroup.appendChild(segsCol);

                segsInShot.forEach(seg => {
                    const isSelected = selectedSegIds.includes(seg.id);
                    const row = document.createElement("div");
                    row.style.cssText = `
                        height: 32px;
                        display: flex;
                        align-items: stretch;
                        font-size: 11px;
                        font-family: monospace;
                        cursor: pointer;
                        border-bottom: 1px solid #282a35;
                        background: ${!seg.enabled ? "#1b1c23; opacity:0.5;" : isSelected ? "#2a3449;" : "#242630;"};
                    `;

                    row.onclick = (e) => {
                        if (e.shiftKey && lastClickedSegId !== null) {
                            const fromIdx = segments.findIndex(s => s.id === lastClickedSegId);
                            const toIdx = segments.findIndex(s => s.id === seg.id);
                            if (fromIdx !== -1 && toIdx !== -1) {
                                const minI = Math.min(fromIdx, toIdx);
                                const maxI = Math.max(fromIdx, toIdx);
                                selectedSegIds = segments.slice(minI, maxI + 1).map(s => s.id);
                            }
                        } else if (e.ctrlKey || e.metaKey) {
                            if (selectedSegIds.includes(seg.id)) {
                                selectedSegIds = selectedSegIds.filter(id => id !== seg.id);
                            } else {
                                selectedSegIds.push(seg.id);
                            }
                            lastClickedSegId = seg.id;
                        } else {
                            selectedSegIds = [seg.id];
                            lastClickedSegId = seg.id;
                            seekToFrame(seg.validRangeStart);
                        }
                        renderRightPanels();
                        renderTrack();
                        renderTable();
                    };

                    const idxCol = document.createElement("div");
                    idxCol.style.cssText = `width:40px; display:flex; align-items:center; justify-content:center; background:#1a1b22; border-right:1px solid #353847; font-weight:bold; color:${isSelected ? "#93c5fd" : "#f3f4f6"}; flex-shrink:0;`;
                    idxCol.textContent = seg.outputIndex !== null ? String(seg.outputIndex) : "-";
                    row.appendChild(idxCol);

                    const textCol = document.createElement("div");
                    textCol.style.cssText = `flex:1; min-width:0; display:flex; align-items:center; padding:0 8px; box-sizing:border-box;`;

                    const textInput = document.createElement("input");
                    textInput.type = "text";
                    textInput.value = seg.text || "";
                    textInput.placeholder = "点击输入此分段的动作或描述文本...";
                    textInput.style.cssText = `
                        width: 100%;
                        height: 24px;
                        background: #14151b;
                        color: #f3f4f6;
                        border: 1px solid #353849;
                        border-radius: 3px;
                        padding: 0 8px;
                        font-size: 11px;
                        font-family: inherit;
                        outline: none;
                        box-sizing: border-box;
                    `;
                    let initialTextValue = seg.text || "";
                    textInput.onfocus = () => {
                        initialTextValue = textInput.value;
                        textInput.style.borderColor = "#60a5fa";
                        textInput.style.background = "#1b1f2e";
                        if (!selectedSegIds.includes(seg.id)) {
                            selectedSegIds = [seg.id];
                            lastClickedSegId = seg.id;
                            row.style.background = "#2a3449";
                            renderTrack();
                        }
                    };
                    textInput.onkeydown = (e) => {
                        if (e.key === "Enter") {
                            e.preventDefault();
                            textInput.blur(); // 按回车键主动退出输入状态
                        }
                    };
                    textInput.onblur = () => {
                        textInput.style.borderColor = "#353849";
                        textInput.style.background = "#14151b";
                        const curVal = textInput.value;
                        const target = rawSegments.find(s => s.id === seg.id);
                        if (target) {
                            target.text = curVal;
                        }
                        if (curVal !== initialTextValue) {
                            initialTextValue = curVal;
                            recordHistory("修改分段文本");
                        }
                    };
                    textInput.onclick = (e) => {
                        e.stopPropagation();
                    };
                    textInput.oninput = () => {
                        const val = textInput.value;
                        const target = rawSegments.find(s => s.id === seg.id);
                        if (target) {
                            target.text = val;
                        }
                        autoPersistPanelSettings();
                    };
                    textInput.onchange = () => {
                        const val = textInput.value;
                        const target = rawSegments.find(s => s.id === seg.id);
                        if (target) {
                            target.text = val;
                        }
                        autoPersistPanelSettings();
                    };

                    textCol.appendChild(textInput);
                    row.appendChild(textCol);
                    segsCol.appendChild(row);
                });

                container.appendChild(shotRowGroup);
            });
        } else {
            // 镜头表格
            let html = `
                <div style="position:sticky; top:0; z-index:20; height:28px; background:#272933; border-bottom:1px solid #3a3d4a; display:flex; align-items:stretch; font-size:11px; font-weight:bold; color:#9ca3af; font-family:monospace;">
                    <div style="width:56px; display:flex; align-items:center; justify-content:center; background:#1a1c22; color:#d1d5db; border-right:1px solid #3a3d4a;">镜头</div>
                    <div style="width:36px; display:flex; align-items:center; justify-content:center; border-right:1px solid #3a3d4a; color:#d1d5db;">启用</div>
                    <div style="width:96px; display:flex; align-items:center; justify-content:center; background:#1e2028; color:#c4b5fd; border-right:1px solid #3a3d4a;">起始帧</div>
                    <div style="width:96px; display:flex; align-items:center; justify-content:center; background:#1e2028; color:#c4b5fd; border-right:1px solid #3a3d4a;">终止帧</div>
                    <div style="width:80px; display:flex; align-items:center; justify-content:center; border-right:1px solid #3a3d4a; color:#d1d5db;">镜头时长</div>
                    <div style="width:80px; display:flex; align-items:center; justify-content:center; border-right:1px solid #3a3d4a; color:#d1d5db;">包含分段</div>
                    <div style="flex:1; display:flex; align-items:center; justify-content:center; color:#d1d5db;">说明</div>
                </div>
                <div id="vcl-shot-rows-container" style="display:flex; flex-direction:column;"></div>
            `;
            tableScroll.innerHTML = html;
            const container = document.getElementById("vcl-shot-rows-container");

            const minAllowedLen = rA > 0 ? rA : rB;

            const moveShotBoundary = (prevShotId, nextShotId, targetSplitFrame) => {
                const curDerived = getDerivedShots();
                const curPrev = curDerived.find(s => s.id === prevShotId);
                const curNext = curDerived.find(s => s.id === nextShotId);
                if (!curPrev || !curNext) return;

                const minSplit = curPrev.start + minAllowedLen;
                const maxSplit = curNext.end - minAllowedLen + 1;
                if (minSplit > maxSplit) return;

                const boundedSplit = Math.max(minSplit, Math.min(maxSplit, targetSplitFrame));
                if (boundedSplit === curNext.start && curPrev.end === boundedSplit - 1) return;

                const segsInPrev = rawSegments.filter(s => s.start >= curPrev.start && s.start <= curPrev.end);
                const segsInNext = rawSegments.filter(s => s.start >= curNext.start && s.start <= curNext.end);
                const otherSegs = rawSegments.filter(s => !segsInPrev.some(p => p.id === s.id) && !segsInNext.some(n => n.id === s.id));

                shots = shots.map(s => {
                    if (s.id === prevShotId) return { ...s, end: boundedSplit - 1 };
                    if (s.id === nextShotId) return { ...s, start: boundedSplit };
                    return s;
                });

                const normPrev = squeezeAndNormalizeShotSegments(curPrev.start, boundedSplit - 1, segsInPrev, rA, rB);
                const normNext = squeezeAndNormalizeShotSegments(boundedSplit, curNext.end, segsInNext, rA, rB);
                rawSegments = [...otherSegs, ...normPrev, ...normNext].sort((a, b) => a.start - b.start);

                const activeSegIds = new Set(rawSegments.map(s => s.id));
                selectedSegIds = selectedSegIds.filter(id => activeSegIds.has(id));
                if (selectedSegIds.length === 0 && rawSegments.length > 0) {
                    selectedSegIds = [rawSegments[0].id];
                }

                renderRightPanels();
                renderTrack();
                renderTable();
            };

            derivedShots.forEach((shot, shotIdx) => {
                const isFirstShot = shotIdx === 0;
                const isLastShot = shotIdx === derivedShots.length - 1;
                const prevShotRef = !isFirstShot ? derivedShots[shotIdx - 1] : null;
                const nextShotRef = !isLastShot ? derivedShots[shotIdx + 1] : null;
                const isSelected = selectedShotIdsForMerge.includes(shot.id);
                const shotSegs = segments.filter(s => s.shotIndex === shot.index);
                const shotDur = shot.end - shot.start + 1;

                const row = document.createElement("div");
                row.style.cssText = `
                    height: 36px;
                    display: flex;
                    align-items: stretch;
                    font-size: 11px;
                    font-family: monospace;
                    cursor: pointer;
                    border-bottom: 1px solid #282a35;
                    background: ${!shot.enabled ? "#1a1b22; opacity:0.5;" : isSelected ? "#2d2545;" : "#242630;"};
                `;

                row.onclick = (e) => {
                    if (e.shiftKey && lastClickedShotId !== null) {
                        const startIdx = derivedShots.findIndex(s => s.id === lastClickedShotId);
                        const endIdx = derivedShots.findIndex(s => s.id === shot.id);
                        if (startIdx !== -1 && endIdx !== -1) {
                            const [low, high] = [Math.min(startIdx, endIdx), Math.max(startIdx, endIdx)];
                            selectedShotIdsForMerge = derivedShots.slice(low, high + 1).map(s => s.id);
                        }
                    } else if (e.ctrlKey || e.metaKey) {
                        if (selectedShotIdsForMerge.includes(shot.id)) {
                            selectedShotIdsForMerge = selectedShotIdsForMerge.filter(id => id !== shot.id);
                        } else {
                            selectedShotIdsForMerge.push(shot.id);
                        }
                        lastClickedShotId = shot.id;
                    } else {
                        selectedShotIdsForMerge = [shot.id];
                        lastClickedShotId = shot.id;
                    }
                    renderRightPanels();
                    renderTrack();
                    renderTable();
                };

                const numCol = document.createElement("div");
                numCol.style.cssText = `width:56px; display:flex; align-items:center; justify-content:center; border-right:1px solid #353847; font-weight:bold; background:${isSelected ? "#3b2d5a" : "#1b1c23"}; color:${isSelected ? "#ddd6fe" : "#d1d5db"};`;
                numCol.textContent = `镜头 ${shot.index}`;
                row.appendChild(numCol);

                // 🌟 修复遗漏 8：镜头关停时强制停用其下的分段 🌟
                const enCol = document.createElement("div");
                enCol.style.cssText = `width:36px; display:flex; align-items:center; justify-content:center; border-right:1px solid #353847;`;
                const chk = document.createElement("input");
                chk.type = "checkbox";
                chk.checked = shot.enabled;
                chk.onclick = (e) => e.stopPropagation();
                chk.onchange = () => {
                    const isEn = chk.checked;
                    shots = shots.map(s => s.id === shot.id ? { ...s, enabled: isEn } : s);
                    if (!isEn) {
                        rawSegments = rawSegments.map(seg => {
                            if (seg.start >= shot.start && seg.start <= shot.end) {
                                return { ...seg, enabled: false };
                            }
                            return seg;
                        });
                    }
                    renderRightPanels();
                    renderTrack();
                    renderTable();
                    recordHistory(isEn ? "启用镜头" : "禁用镜头");
                };
                enCol.appendChild(chk);
                row.appendChild(enCol);

                const startCol = document.createElement("div");
                startCol.style.cssText = `width:96px; display:flex; align-items:center; justify-content:center; border-right:1px solid #353847; padding:0 3px; box-sizing:border-box;`;
                const minStartBound = prevShotRef ? Math.min(shot.start, prevShotRef.start + minAllowedLen) : 0;
                const maxStartBound = Math.max(shot.start, shot.end - minAllowedLen + 1);
                const startInput = createDraggableNumberInput({
                    value: shot.start,
                    min: minStartBound,
                    max: maxStartBound,
                    disabled: !shot.enabled || isFirstShot,
                    title: isFirstShot ? "首镜头起始帧锁定为 0" : (!shot.enabled ? "镜头已停用" : "按住左右拖拽调节，或单击输入（与前一镜头同步联动）"),
                    onChange: v => {
                        if (!prevShotRef) return;
                        moveShotBoundary(prevShotRef.id, shot.id, v);
                    },
                    onCommit: () => {
                        recordHistory("修改镜头起始帧");
                    }
                });
                startCol.appendChild(startInput);
                row.appendChild(startCol);

                const endCol = document.createElement("div");
                endCol.style.cssText = `width:96px; display:flex; align-items:center; justify-content:center; border-right:1px solid #353847; padding:0 3px; box-sizing:border-box;`;
                const minEndBound = Math.min(shot.end, shot.start + minAllowedLen - 1);
                const maxEndBound = nextShotRef ? Math.max(shot.end, nextShotRef.end - minAllowedLen) : Math.max(0, totalFrames - 1);
                const endInput = createDraggableNumberInput({
                    value: shot.end,
                    min: minEndBound,
                    max: maxEndBound,
                    disabled: !shot.enabled || isLastShot,
                    title: isLastShot ? `尾镜头终止帧锁定为 ${Math.max(0, totalFrames - 1)}` : (!shot.enabled ? "镜头已停用" : "按住左右拖拽调节，或单击输入（与后一镜头同步联动）"),
                    onChange: v => {
                        if (!nextShotRef) return;
                        moveShotBoundary(shot.id, nextShotRef.id, v + 1);
                    },
                    onCommit: () => {
                        recordHistory("修改镜头终止帧");
                    }
                });
                endCol.appendChild(endInput);
                row.appendChild(endCol);

                const durCol = document.createElement("div");
                durCol.style.cssText = `width:80px; display:flex; align-items:center; justify-content:center; border-right:1px solid #353847; color:#e0e2ec;`;
                durCol.textContent = `${shotDur} 帧`;
                row.appendChild(durCol);

                const countCol = document.createElement("div");
                countCol.style.cssText = `width:80px; display:flex; align-items:center; justify-content:center; border-right:1px solid #353847; color:#9ca3af;`;
                countCol.textContent = `${shotSegs.length} 个分段`;
                row.appendChild(countCol);

                const descCol = document.createElement("div");
                descCol.style.cssText = `flex:1; display:flex; align-items:center; justify-content:center; color:#a78bfa;`;
                descCol.textContent = `[${shot.start} ~ ${shot.end}]`;
                row.appendChild(descCol);

                container.appendChild(row);
            });
        }
    }

    // ==========================================================================
    // 🌟 修复遗漏 3：切镜头核心逻辑 (完全复刻 App.tsx handleSplitShotAtCurrentFrame 精密拆分、后镜头首段反算对齐) 🌟
    // ==========================================================================
    function handleSplitShot() {
        if (!hasVideo || currentFrame <= 0 || currentFrame >= totalFrames) return;
        if (shots.some(s => s.start === currentFrame)) return;

        const derivedShots = getDerivedShots();
        const currentShot = derivedShots.find(s => currentFrame >= s.start && currentFrame <= s.end);
        if (!currentShot) return;

        const shotStart = currentShot.start;
        const shotEnd = currentShot.end;
        const nextShotId = Math.max(...shots.map(s => s.id), 0) + 1;

        const rA = Math.max(0, appliedRuleA);
        const rB = Math.max(1, appliedRuleB);
        const minLen = rA > 0 ? rA : rB;

        // 🌟 核心关键：必须在切镜头修改 shots 之前获取切分前当前镜头的全部衍生分段！🌟
        const segmentsBeforeSplit = calculateSegments();
        const segsInCurrentShot = segmentsBeforeSplit.filter(s => s.shotId === currentShot.id);

        let targetSegIdx = -1;
        for (let i = 0; i < segsInCurrentShot.length; i++) {
            const seg = segsInCurrentShot[i];
            const nextSeg = segsInCurrentShot[i + 1];
            const rangeEnd = nextSeg ? nextSeg.validRangeStart : (seg.actualStart + seg.length);
            if (currentFrame >= seg.validRangeStart && currentFrame < rangeEnd) {
                targetSegIdx = i;
                break;
            }
        }

        if (targetSegIdx === -1) {
            targetSegIdx = segsInCurrentShot.findIndex(s =>
                currentFrame >= s.actualStart && currentFrame < (s.actualStart + s.length)
            );
        }

        let nextSegIdCounter = Math.max(...rawSegments.map(s => s.id), 0) + 1;
        const prevShotSegs = [];
        let candidateNextSegs = [];

        if (targetSegIdx !== -1) {
            const targetSeg = segsInCurrentShot[targetSegIdx];

            // 1. targetSegIdx 之前的所有完整分段归属前镜头
            for (let i = 0; i < targetSegIdx; i++) {
                const s = segsInCurrentShot[i];
                prevShotSegs.push({
                    id: s.id,
                    offset: Math.max(0, s.overlap),
                    length: s.length,
                    enabled: s.enabled
                });
            }

            if (currentFrame > targetSeg.actualStart) {
                // targetSeg 被切分成前后两半：前半截归前镜头，物理长度精确截断至 currentFrame
                const prevPartLen = Math.max(1, currentFrame - targetSeg.actualStart);
                prevShotSegs.push({
                    id: targetSeg.id,
                    offset: Math.max(0, targetSeg.overlap),
                    length: prevPartLen,
                    enabled: targetSeg.enabled
                });

                // 后半截成为后镜头的首个候选分段
                const targetOrigTail = targetSeg.actualStart + targetSeg.length - 1;
                candidateNextSegs.push({
                    id: nextSegIdCounter++,
                    offset: 0,
                    length: Math.max(1, targetOrigTail - currentFrame + 1),
                    origTail: targetOrigTail,
                    enabled: targetSeg.enabled
                });
            } else {
                // currentFrame 恰好在 targetSeg 的起点，targetSeg 整体移入后镜头
                candidateNextSegs.push({
                    id: targetSeg.id,
                    offset: 0,
                    length: targetSeg.length,
                    origTail: targetSeg.actualStart + targetSeg.length - 1,
                    enabled: targetSeg.enabled
                });
            }

            // 2. targetSegIdx 之后的所有原有分段，依序作为后镜头的后续候选分段 (完整保留！)
            for (let i = targetSegIdx + 1; i < segsInCurrentShot.length; i++) {
                const s = segsInCurrentShot[i];
                candidateNextSegs.push({
                    id: s.id,
                    offset: Math.max(0, s.overlap),
                    length: s.length,
                    origTail: s.actualStart + s.length - 1,
                    enabled: s.enabled
                });
            }
        } else {
            // 容错兜底：若没有找到任何分段
            candidateNextSegs.push({
                id: nextSegIdCounter++,
                offset: 0,
                length: Math.max(1, shotEnd - currentFrame + 1),
                origTail: shotEnd,
                enabled: true
            });
        }

        // 3. 后镜头首段规则对齐与反向计算总长 (完全复刻 App.tsx)
        while (candidateNextSegs.length > 0) {
            const firstCand = candidateNextSegs[0];
            firstCand.offset = 0;
            const rawSpan = Math.max(0, firstCand.origTail - currentFrame + 1);

            let alignedLen = 0;
            if (rawSpan <= rA) {
                alignedLen = (rA > 0 && rawSpan >= rA / 2) ? rA : 0;
            } else {
                const n = Math.round((rawSpan - rA) / rB);
                alignedLen = rA + Math.max(0, n) * rB;
            }

            if (alignedLen < minLen) {
                // 总长小于规则最小值，直接吞掉这个分段，用下一个分段作为首段重新计算
                candidateNextSegs.shift();
            } else {
                firstCand.length = alignedLen;
                break;
            }
        }

        if (candidateNextSegs.length === 0) {
            candidateNextSegs.push({
                id: nextSegIdCounter++,
                offset: 0,
                length: Math.max(minLen, shotEnd - currentFrame + 1),
                origTail: shotEnd,
                enabled: true
            });
        }

        // 4. 前镜头与后镜头统一调用核心规范化引擎
        const normalizedNextSegs = squeezeAndNormalizeShotSegments(
            currentFrame,
            shotEnd,
            candidateNextSegs.map(s => ({
                id: s.id,
                start: currentFrame,
                offset: s.offset,
                length: s.length,
                enabled: s.enabled
            })),
            rA,
            rB
        );

        if (prevShotSegs.length === 0) {
            prevShotSegs.push({
                id: nextSegIdCounter++,
                offset: 0,
                length: Math.max(1, currentFrame - shotStart),
                enabled: true
            });
        }
        const normalizedPrevSegs = squeezeAndNormalizeShotSegments(
            shotStart,
            currentFrame - 1,
            prevShotSegs.map(s => ({
                id: s.id,
                start: shotStart,
                offset: s.offset,
                length: s.length,
                enabled: s.enabled
            })),
            rA,
            rB
        );

        // 5. 替换 rawSegments：干净剔除原镜头的所有旧分段 ID，替换为前、后镜头的规范化分段
        const idsInCurrentShot = new Set(segsInCurrentShot.map(s => s.id));
        const otherSegs = rawSegments.filter(s => !idsInCurrentShot.has(s.id));
        rawSegments = [...otherSegs, ...normalizedPrevSegs, ...normalizedNextSegs].sort((a, b) => a.start - b.start);

        // 6. 更新 shots 列表
        shots = shots.map(s => {
            if (s.id === currentShot.id) {
                return { ...s, end: currentFrame - 1 };
            }
            return s;
        });
        shots.push({ id: nextShotId, start: currentFrame, end: shotEnd, enabled: true });
        shots.sort((a, b) => a.start - b.start);

        // 7. 更新选中态与焦点高亮
        selectedSegIds = [normalizedNextSegs[0]?.id || 1];
        lastClickedSegId = normalizedNextSegs[0]?.id || 1;
        selectedShotIds = [nextShotId];
        selectedShotIdsForMerge = [nextShotId];
        lastClickedShotId = nextShotId;

        // 仅在内存更新与刷新界面，不自动保存镜头与分段
        renderRightPanels();
        renderTrack();
        renderTable();
        recordHistory("切割镜头");
    }

    // 🌟 修复与改进：切分分段核心逻辑 (切有效范围，由磁吸橙色裁切头 splitCutFrame 决定位置，后段实际起点左移自动分段重叠长度，对齐尾帧并自动平移后续分段) 🌟
    function handleSplitSegment() {
        const splitCutFrame = getCropSnapperFrame(currentFrame);
        if (!hasVideo || splitCutFrame <= 0 || splitCutFrame >= totalFrames) return;
        const segments = calculateSegments();
        if (segments.length === 0) return;

        // 1. 寻找被切分的目标分段：优先按有效范围匹配选中段或所有段
        let targetSeg = segments.find(s =>
            selectedSegIds.includes(s.id) &&
            splitCutFrame > s.validRangeStart &&
            splitCutFrame <= s.validRangeEnd
        );
        if (!targetSeg) {
            targetSeg = segments.find(s =>
                splitCutFrame > s.validRangeStart &&
                splitCutFrame <= s.validRangeEnd
            );
        }
        // 容错兜底：若落在有效范围边缘但处于实际物理区间内
        if (!targetSeg) {
            targetSeg = segments.find(s =>
                selectedSegIds.includes(s.id) &&
                splitCutFrame > s.actualStart &&
                splitCutFrame < (s.actualStart + s.length)
            );
        }
        if (!targetSeg) {
            targetSeg = segments.find(s =>
                splitCutFrame > s.actualStart &&
                splitCutFrame < (s.actualStart + s.length)
            );
        }
        if (!targetSeg) return;

        const parentShot = getDerivedShots().find(shot => shot.id === targetSeg.shotId);
        if (!parentShot) return;

        const rA = Math.max(0, appliedRuleA);
        const rB = Math.max(1, appliedRuleB);
        const minLen = rA > 0 ? rA : rB;

        // 2. 前半段物理截断：切分点为磁吸裁切头位置 splitCutFrame，物理长度从 actualStart 到 splitCutFrame
        const newPrevLength = Math.max(1, splitCutFrame - targetSeg.actualStart);

        // 3. 后半段重叠与物理起点：实际范围起点向左移动自动分段中的重叠长度 autoSegOverlap
        const targetOverlap = Math.max(0, autoSegOverlap);
        const maxPhysicalOverlap = Math.min(
            splitCutFrame - parentShot.start,
            splitCutFrame - targetSeg.actualStart
        );
        const effectiveOverlap = Math.max(0, Math.min(targetOverlap, maxPhysicalOverlap));
        const nextActualStart = splitCutFrame - effectiveOverlap;

        // 4. 保持并对齐尾帧：以左移后的实际起点 nextActualStart 为基准，找到距离原被切分分段尾帧最近的合法帧
        const origTail = targetSeg.actualStart + targetSeg.length - 1;
        const rawTargetSpan = Math.max(1, origTail - nextActualStart + 1);
        const newNextLength = targetSeg.isLastInShot ? rawTargetSpan : snapLengthToRule(rawTargetSpan, rA, rB, minLen);
        const nextId = Math.max(...rawSegments.map(s => s.id), 0) + 1;

        const segsInShot = rawSegments.filter(s => s.start >= parentShot.start && s.start <= parentShot.end);
        const targetIdx = segsInShot.findIndex(s => s.id === targetSeg.id);
        if (targetIdx === -1) return;

        // 5. 构建切分后的分段链条：前半段 + 后半段 (带新重叠) + 后续原有分段
        const newShotSegs = [];
        for (let i = 0; i < segsInShot.length; i++) {
            if (i === targetIdx) {
                newShotSegs.push({ ...segsInShot[i], length: newPrevLength });
                newShotSegs.push({
                    id: nextId,
                    start: splitCutFrame,
                    offset: effectiveOverlap,
                    length: newNextLength,
                    enabled: targetSeg.enabled,
                    text: ""
                });
            } else {
                newShotSegs.push(segsInShot[i]);
            }
        }

        // 6. 统一调用核心挤压吞并与链条咬合规范化引擎：后续分段顺次自动平移，尾部空间不足时自动吞并
        const normalizedSegs = squeezeAndNormalizeShotSegments(
            parentShot.start,
            parentShot.end,
            newShotSegs,
            rA,
            rB
        );

        const otherSegs = rawSegments.filter(s => s.start < parentShot.start || s.start > parentShot.end);
        const finalSegs = [...otherSegs, ...normalizedSegs].sort((a, b) => a.start - b.start);

        rawSegments = finalSegs;
        selectedSegIds = [nextId];
        lastClickedSegId = nextId;

        renderRightPanels();
        renderTrack();
        renderTable();
        recordHistory("切割分段");
    }

    // ==========================================================================
    // 全局快捷键处理
    // ==========================================================================
    const handleKeyDown = (e) => {
        // 如果焦点在输入控件内，不拦截基础编辑快捷键
        if (e.target && ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;

        if ((e.ctrlKey || e.metaKey) && !e.altKey) {
            const key = e.key.toUpperCase();
            if ((key === "Y" && !e.shiftKey) || (key === "Z" && e.shiftKey)) {
                e.preventDefault();
                handleRedo();
            } else if (key === "Z" && !e.shiftKey) {
                e.preventDefault();
                handleUndo();
            }
        } else if (e.key === " " || e.code === "Space") {
            e.preventDefault();
            togglePlay();
        } else if (e.code === "ArrowLeft") {
            e.preventDefault();
            pausePlayback(false);
            const delta = e.shiftKey ? 5 : 1;
            seekToFrame(Math.max(0, currentFrame - delta));
        } else if (e.code === "ArrowRight") {
            e.preventDefault();
            pausePlayback(false);
            const delta = e.shiftKey ? 5 : 1;
            seekToFrame(Math.min(totalFrames - 1, currentFrame + delta));
        } else if (e.key === "x" || e.key === "X") {
            e.preventDefault();
            handleSplitShot();
        } else if (e.key === "s" || e.key === "S") {
            e.preventDefault();
            handleSplitSegment();
        } else if (e.key === "m" || e.key === "M") {
            e.preventDefault();
            document.getElementById("vcl-btn-merge-seg")?.click();
        } else if (e.key === "Escape") {
            e.preventDefault();
            closeEditor();
        }
    };
    document.addEventListener("keydown", handleKeyDown);

    // 缩放控件绑定
    const sliderZoom = document.getElementById("vcl-slider-zoom");
    const zoomText = document.getElementById("vcl-zoom-text");

    const updateZoom = (newPx) => {
        pxPerFrame = Math.max(2, Math.min(40, newPx));
        if (sliderZoom) sliderZoom.value = String(pxPerFrame);
        if (zoomText) zoomText.textContent = `${pxPerFrame}px`;
        renderTrack();
    };

    if (sliderZoom) {
        sliderZoom.oninput = (e) => updateZoom(Number(e.target.value));
    }
    document.getElementById("vcl-btn-zoom-out").onclick = () => updateZoom(pxPerFrame - 3);
    document.getElementById("vcl-btn-zoom-in").onclick = () => updateZoom(pxPerFrame + 3);

    document.getElementById("vcl-btn-split-shot").onclick = handleSplitShot;
    document.getElementById("vcl-btn-split-seg").onclick = handleSplitSegment;
    document.getElementById("vcl-btn-play-pause").onclick = togglePlay;
    document.getElementById("vcl-btn-play-selected").onclick = togglePlaySelected;
    document.getElementById("vcl-btn-step-backward").onclick = () => {
        pausePlayback(false);
        seekToFrame(Math.max(0, currentFrame - 1));
    };
    document.getElementById("vcl-btn-step-forward").onclick = () => {
        pausePlayback(false);
        seekToFrame(Math.min(totalFrames - 1, currentFrame + 1));
    };

    const previewMpInput = document.getElementById("vcl-input-preview-mp");
    if (previewMpInput) {
        const commitPreviewMp = () => {
            const raw = Number(previewMpInput.value);
            const normalized = (Number.isFinite(raw) && raw >= 0)
                ? Math.round(Math.min(100, raw) * 100) / 100
                : 0.5;
            previewMpInput.value = normalized.toFixed(2);
            if (Math.abs(normalized - previewMegapixels) < 1e-6) return;
            previewMegapixels = normalized;
            autoPersistPanelSettings({ lightweightCropOnly: true, refreshSegments: false });
            pausePlayback(false);
            refreshPreviewStream();
        };
        previewMpInput.addEventListener("change", commitPreviewMp);
        previewMpInput.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
                previewMpInput.blur();
            }
        });
    }

    function handleSaveSegmentsAndClose() {
        autoPersistPanelSettings();
        closeEditor();
    }

    const onWindowResize = () => {
        updateCustomScrollbar();
    };
    window.addEventListener("resize", onWindowResize);

    function closeEditor() {
        isEditorClosed = true;
        pausePlayback(false);
        if (previewErrorTimer) {
            clearTimeout(previewErrorTimer);
            previewErrorTimer = null;
        }
        if (noticeTimer) {
            clearTimeout(noticeTimer);
            noticeTimer = null;
        }
        if (cropWheelHistoryTimer) clearTimeout(cropWheelHistoryTimer);
        if (resizeObserver) resizeObserver.disconnect();
        overlay.remove();
        document.removeEventListener("keydown", handleKeyDown);
        window.removeEventListener("resize", onWindowResize);
        teardownPreviewVideo();
        node._onEditorResolutionUpdated = null;
        node._onEditorCropUpdated = null;
        node._onEditorClipDataUpdated = null;
        node._onEditorFpsUpdated = null;
    }

    node._onEditorFpsUpdated = function (newFps, newTotal, newShots, newRaw) {
        currentFps = newFps;
        totalFrames = newTotal;
        draftFps = newFps;
        if (newShots) shots = JSON.parse(JSON.stringify(newShots));
        if (newRaw) rawSegments = JSON.parse(JSON.stringify(newRaw));
        const topCurFps = document.getElementById("vcl-top-curfps");
        if (topCurFps) topCurFps.textContent = `${formatFpsLabel(currentFps)}fps`;
        const metaSummary = document.getElementById("vcl-meta-summary");
        if (metaSummary) {
            metaSummary.textContent = `总帧数: ${totalFrames} | 镜头: ${shots.length} | 生效帧率: ${formatFpsLabel(currentFps)}fps | 原始长宽: ${originalWidth > 0 ? `${originalWidth}×${originalHeight}` : "--"}`;
        }
        renderRightPanels();
        renderTrack();
        renderTable();
        refreshPreviewStream();
    };

    document.getElementById("vcl-sidebar-btn-close").onclick = closeEditor;
    document.getElementById("vcl-sidebar-btn-apply").onclick = handleSaveSegmentsAndClose;

    // 初始渲染
    refreshPreviewStream();
    renderRightPanels();
    renderTrack();
    renderTable();
    updateCropOverlayUI();
    updateCropInputs();
    seekToFrame(0);
    recordHistory("初始状态");

    requestAnimationFrame(() => {
        updateCropOverlayUI();
        updateCropInputs();
    });
    setTimeout(() => {
        updateCropOverlayUI();
        updateCropInputs();
    }, 80);

    // ==========================================================================
    // 🌟 核心修复：异步获取真实视频元数据并强行校正总帧数与界面渲染 🌟
    // ==========================================================================
    if (hasVideo) {
        fetch(api.apiURL(`/tools_test/video_clip_loader/info?video_path=${encodeURIComponent(currentVideoPath)}`))
            .then(res => res.json())
            .then(data => {
                if (isEditorClosed) return;
                if (data && data.success) {
                    const realFps = Number(data.fps) || 30.0;
                    const realTotal = Math.max(1, Number(data.total_frames) || 1);
                    const realWidth = Number(data.width) || 0;
                    const realHeight = Number(data.height) || 0;

                    const hasSyncedSavedTables = isSameVideo && Array.isArray(savedData.shots) && savedData.shots.length > 0 && Array.isArray(savedData.rawSegments) && savedData.rawSegments.length > 0;
                    const needRealign = !isSameVideo || !savedData.shots || savedData.shots.length === 0 || ((originalTotalFrames === 300 || originalTotalFrames <= 0) && !hasSyncedSavedTables);

                    originalFps = realFps;
                    originalTotalFrames = realTotal;
                    originalWidth = realWidth;
                    originalHeight = realHeight;

                    // 严格保持用户在节点面板或已选定的裁切位置与尺寸，仅在未设置裁切时才按当前模式比例初始化居中最大框
                    if (crop_w <= 0 || crop_h <= 0) {
                        crop_x = 0;
                        crop_y = 0;
                        crop_w = 0;
                        crop_h = 0;
                        alignCropToOutputRatio("center", true);
                    } else {
                        crop_w = Math.max(Math.min(16, originalWidth), Math.min(originalWidth, crop_w));
                        crop_h = Math.max(Math.min(16, originalHeight), Math.min(originalHeight, crop_h));
                        crop_x = Math.max(0, Math.min(originalWidth - crop_w, crop_x));
                        crop_y = Math.max(0, Math.min(originalHeight - crop_h, crop_y));
                    }
                    updateCropOverlayUI();
                    updateCropInputs();

                    if (needRealign) {
                        const targetFps = (fpsWidget && Number(fpsWidget.value) > 0) ? Number(fpsWidget.value) : realFps;
                        currentFps = targetFps;
                        draftFps = targetFps;
                        totalFrames = Math.max(1, Math.round(realTotal * (targetFps / realFps)));
                        shots = [{ id: 0, start: 0, end: totalFrames - 1, enabled: true }];

                        const oldTexts = rawSegments.map(s => (s && s.text !== undefined && s.text !== null) ? String(s.text) : "");
                        let segIdCounter = 1;
                        const getNextId = () => segIdCounter++;
                        if (autoSplitOnNewVideo) {
                            rawSegments = splitShotIntoSegments(shots[0], getNextId);
                        } else {
                            rawSegments = [{
                                id: getNextId(),
                                start: 0,
                                offset: 0,
                                length: totalFrames,
                                enabled: true,
                                text: ""
                            }];
                        }

                        rawSegments.forEach((seg, idx) => {
                            if (idx < oldTexts.length && oldTexts[idx] !== "") {
                                seg.text = oldTexts[idx];
                            }
                        });

                        selectedShotIds = [0];
                        selectedShotIdsForMerge = [0];
                        selectedSegIds = rawSegments.length > 0 ? [rawSegments[0].id] : [];
                        lastClickedSegId = rawSegments.length > 0 ? rawSegments[0].id : null;
                    } else {
                        // 即使有历史数据，以真实帧率和总帧重新核算当前生效总帧数
                        totalFrames = Math.max(1, Math.round(originalTotalFrames * (currentFps / Math.max(1, originalFps))));
                        // 确保镜头末尾不越界
                        if (shots.length > 0) {
                            shots[shots.length - 1].end = totalFrames - 1;
                        }
                    }

                    // 刷新顶部与界面上的所有统计标签
                    const topCurFps = document.getElementById("vcl-top-curfps");
                    if (topCurFps) topCurFps.textContent = `${formatFpsLabel(currentFps)}fps`;
                    const topOrigFps = document.getElementById("vcl-top-origfps");
                    if (topOrigFps) topOrigFps.textContent = `${formatFpsLabel(originalFps)}fps`;
                    const topCurFrame = document.getElementById("vcl-top-curframe");
                    if (topCurFrame) topCurFrame.textContent = String(currentFrame);
                    const topTotalFrame = document.getElementById("vcl-top-totalframe");
                    if (topTotalFrame) topTotalFrame.textContent = `/ ${totalFrames > 0 ? totalFrames - 1 : "--"}`;
                    const summary = document.getElementById("vcl-meta-summary");
                    if (summary) summary.textContent = `总帧数: ${totalFrames} | 镜头: ${shots.length} | 生效帧率: ${formatFpsLabel(currentFps)}fps | 原始长宽: ${originalWidth > 0 ? `${originalWidth}×${originalHeight}` : "--"}`;

                    renderRightPanels();
                    renderTrack();
                    renderTable();
                    refreshPreviewStream();
                    updateCropOverlayUI();
                    updateCropInputs();
                    autoPersistPanelSettings();
                    node.syncCropWidgets?.();
                    if (needRealign) {
                        seekToFrame(0);
                    } else if (currentFrame >= totalFrames) {
                        seekToFrame(Math.max(0, totalFrames - 1));
                    }
                    if (needRealign) {
                        historyStack.length = 0;
                        redoStack.length = 0;
                        recordHistory("初始状态");
                    }
                } else {
                    console.warn("[VideoClipLoader] 后端返回错误:", data ? data.error : "未知错误");
                }
            })
            .catch(err => {
                console.warn("[VideoClipLoader] 获取视频真实元数据请求失败:", err);
            });
    }
}

// ==============================================================================
// 📤 视频拖拽上传核心逻辑 (对接 ComfyUI 标准 /upload/image 接口)
// ==============================================================================
async function uploadVideoFile(file, progressCallback) {
    const body = new FormData();
    body.append("image", file, file.name);
    body.append("overwrite", "true");

    let url = "/upload/image";
    if (typeof api !== "undefined" && api.apiURL) {
        url = api.apiURL("/upload/image");
    } else if (typeof window !== "undefined") {
        url = window.location.pathname.replace(/\/$/, "") + "/upload/image";
    }

    const resp = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        if (progressCallback && xhr.upload) {
            xhr.upload.onprogress = (e) => {
                if (e.lengthComputable) {
                    progressCallback(e.loaded / e.total);
                }
            };
        }
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                try {
                    resolve(JSON.parse(xhr.responseText));
                } catch (e) {
                    resolve({ name: file.name });
                }
            } else {
                reject(new Error("上传请求被拒绝: " + xhr.statusText));
            }
        };
        xhr.onerror = () => reject(new Error("网络传输异常"));
        xhr.open("POST", url, true);
        xhr.send(body);
    });

    return resp.subfolder ? `${resp.subfolder}/${resp.name}` : resp.name;
}

// ==============================================================================
// 🚀 注册 ComfyUI 前端扩展
// ==============================================================================
app.registerExtension({
    name: "ToolsTest.VideoClipLoader",

    async beforeRegisterNodeDef(nodeType, nodeData, app) {
        if (nodeData.name === "VideoClipLoader") {
            try {
                // 7. 使用 ComfyUI 原生 DOM Widget 挂载与编辑器外观完全一致的真实裁切预览面板
                function setupCropPreviewDOMWidget(targetNode) {
                    if (targetNode._cropPreviewDOMWidget) {
                        return;
                    }

                    targetNode.properties = targetNode.properties || {};
                    if (targetNode.properties.panelPreviewSegIndex === undefined) {
                        targetNode.properties.panelPreviewSegIndex = 0;
                    }

                    const wrapper = document.createElement("div");
                    wrapper.className = "vcl-node-crop-preview-wrapper";
                    wrapper.style.cssText = `
                        width: 100%;
                        display: flex;
                        flex-direction: column;
                        box-sizing: border-box;
                        padding: 0 4px 6px 4px;
                        user-select: none;
                    `;

                    const frameBox = document.createElement("div");
                    frameBox.style.cssText = `
                        width: 100%;
                        flex: 1;
                        min-height: 0;
                        background: #121319;
                        border: 1px solid #2e3242;
                        border-radius: 6px;
                        overflow: hidden;
                        display: flex;
                        flex-direction: column;
                        box-sizing: border-box;
                    `;
                    wrapper.appendChild(frameBox);

                    // 顶部模式切换与播放控制栏（位于裁切预览框内部顶部）
                    const topBar = document.createElement("div");
                    topBar.style.cssText = `
                        height: 28px;
                        flex-shrink: 0;
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        gap: 4px;
                        padding: 3px 6px;
                        background: #171923;
                        border-bottom: 1px solid #262a3a;
                        box-sizing: border-box;
                    `;
                    topBar.addEventListener("pointerdown", (e) => e.stopPropagation());
                    topBar.addEventListener("mousedown", (e) => e.stopPropagation());
                    frameBox.appendChild(topBar);

                    const tabGroup = document.createElement("div");
                    tabGroup.style.cssText = `
                        display: flex;
                        align-items: center;
                        gap: 2px;
                        background: #0e1017;
                        border: 1px solid #262a3a;
                        border-radius: 4px;
                        padding: 2px;
                        flex-shrink: 0;
                    `;
                    topBar.appendChild(tabGroup);

                    const tabCropBtn = document.createElement("button");
                    tabCropBtn.type = "button";
                    tabCropBtn.textContent = "✂ 预览裁切";
                    tabCropBtn.title = "查看并拖拽调整首帧裁切区域";
                    tabCropBtn.style.cssText = `
                        border: none;
                        border-radius: 3px;
                        padding: 2px 7px;
                        font-size: 11px;
                        line-height: 16px;
                        cursor: pointer;
                        white-space: nowrap;
                        transition: background-color 0.15s, color 0.15s;
                    `;
                    tabGroup.appendChild(tabCropBtn);

                    const tabVideoBtn = document.createElement("button");
                    tabVideoBtn.type = "button";
                    tabVideoBtn.textContent = "▶ 预览视频";
                    tabVideoBtn.title = "以 0.2MP 轻量化预览各分段视频";
                    tabVideoBtn.style.cssText = `
                        border: none;
                        border-radius: 3px;
                        padding: 2px 7px;
                        font-size: 11px;
                        line-height: 16px;
                        cursor: pointer;
                        white-space: nowrap;
                        transition: background-color 0.15s, color 0.15s;
                    `;
                    tabGroup.appendChild(tabVideoBtn);

                    const topRightControls = document.createElement("div");
                    topRightControls.style.cssText = `
                        display: none;
                        align-items: center;
                        gap: 4px;
                        min-width: 0;
                        overflow: hidden;
                    `;
                    topBar.appendChild(topRightControls);

                    const segRangeLabel = document.createElement("span");
                    segRangeLabel.style.cssText = `
                        font-size: 10px;
                        font-family: monospace;
                        color: #94a3b8;
                        white-space: nowrap;
                        overflow: hidden;
                        text-overflow: ellipsis;
                    `;
                    topRightControls.appendChild(segRangeLabel);

                    const topCtrlBtnStyle = `
                        border: 1px solid #334155;
                        background: #1e293b;
                        color: #e2e8f0;
                        border-radius: 3px;
                        height: 20px;
                        min-width: 22px;
                        padding: 0 5px;
                        font-size: 11px;
                        line-height: 18px;
                        cursor: pointer;
                        display: inline-flex;
                        align-items: center;
                        justify-content: center;
                        flex-shrink: 0;
                    `;

                    const playPauseBtn = document.createElement("button");
                    playPauseBtn.type = "button";
                    playPauseBtn.textContent = "▶";
                    playPauseBtn.title = "播放 / 暂停当前分段";
                    playPauseBtn.style.cssText = topCtrlBtnStyle;
                    topRightControls.appendChild(playPauseBtn);

                    const previewViewport = document.createElement("div");
                    previewViewport.style.cssText = `
                        position: relative;
                        width: 100%;
                        flex: 1;
                        min-height: 48px;
                        background: #121319;
                        overflow: hidden;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        box-sizing: border-box;
                        cursor: default;
                    `;
                    frameBox.appendChild(previewViewport);

                    const emptyNotice = document.createElement("div");
                    emptyNotice.style.cssText = `
                        color: #6b7280;
                        font-size: 11px;
                        font-family: monospace;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        text-align: center;
                        padding: 8px;
                        pointer-events: none;
                    `;
                    emptyNotice.textContent = "📹 请选择视频以加载裁切预览";
                    previewViewport.appendChild(emptyNotice);

                    const imgEl = document.createElement("img");
                    imgEl.style.cssText = `
                        width: 100%;
                        height: 100%;
                        object-fit: contain;
                        display: none;
                        pointer-events: none;
                        user-select: none;
                        -webkit-user-drag: none;
                    `;
                    previewViewport.appendChild(imgEl);

                    const videoEl = document.createElement("video");
                    videoEl.playsInline = true;
                    videoEl.loop = true;
                    videoEl.preload = "auto";
                    videoEl.muted = true;
                    videoEl.style.cssText = `
                        width: 100%;
                        height: 100%;
                        object-fit: contain;
                        display: none;
                        pointer-events: none;
                        user-select: none;
                        -webkit-user-drag: none;
                    `;
                    previewViewport.appendChild(videoEl);

                    const cropOverlayContainer = document.createElement("div");
                    cropOverlayContainer.style.cssText = `
                        position: absolute;
                        overflow: hidden;
                        pointer-events: none;
                        display: none;
                    `;
                    previewViewport.appendChild(cropOverlayContainer);

                    // 裁切框主体（与剪辑编辑器内完全一致的样式规范）
                    const cropBoxEl = document.createElement("div");
                    cropBoxEl.id = "vcl-node-crop-box";
                    cropBoxEl.style.cssText = `
                        position: absolute;
                        box-sizing: border-box;
                        border: 2px solid #38bdf8;
                        box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.65);
                        cursor: grab;
                        pointer-events: auto;
                        user-select: none;
                        touch-action: none;
                    `;
                    cropOverlayContainer.appendChild(cropBoxEl);

                    // 视频预览模式专用：底层实心黑线 + 顶层白色虚线，构成无透明间隙的黑白交替虚线边框
                    const videoDashBlackEl = document.createElement("div");
                    videoDashBlackEl.style.cssText = `
                        position: absolute;
                        inset: 0;
                        box-sizing: border-box;
                        border: 2px solid #000000;
                        pointer-events: none;
                        display: none;
                    `;
                    const videoDashWhiteEl = document.createElement("div");
                    videoDashWhiteEl.style.cssText = `
                        position: absolute;
                        inset: 0;
                        box-sizing: border-box;
                        border: 2px dashed #ffffff;
                        pointer-events: none;
                        display: none;
                    `;
                    cropBoxEl.appendChild(videoDashBlackEl);
                    cropBoxEl.appendChild(videoDashWhiteEl);

                    // 四角与四边中点手柄（仅在非“输出尺寸为主”模式下展示四边中点拉伸手柄）
                    const handleStyle = `
                        position: absolute;
                        width: 10px;
                        height: 10px;
                        background: #ffffff;
                        border: 2px solid #0284c7;
                        border-radius: 2px;
                        box-sizing: border-box;
                        pointer-events: auto;
                        touch-action: none;
                        z-index: 10;
                    `;
                    const edgeHandleStyle = `
                        position: absolute;
                        background: #ffffff;
                        border: 2px solid #0284c7;
                        border-radius: 2px;
                        box-sizing: border-box;
                        pointer-events: auto;
                        touch-action: none;
                        z-index: 10;
                        display: none;
                    `;
                    const handleTL = document.createElement("div");
                    handleTL.style.cssText = handleStyle + "top:-5px; left:-5px; cursor:nwse-resize;";
                    const handleTR = document.createElement("div");
                    handleTR.style.cssText = handleStyle + "top:-5px; right:-5px; cursor:nesw-resize;";
                    const handleBL = document.createElement("div");
                    handleBL.style.cssText = handleStyle + "bottom:-5px; left:-5px; cursor:nesw-resize;";
                    const handleBR = document.createElement("div");
                    handleBR.style.cssText = handleStyle + "bottom:-5px; right:-5px; cursor:nwse-resize;";

                    const handleT = document.createElement("div");
                    handleT.style.cssText = edgeHandleStyle + "width:14px; height:8px; top:-4px; left:50%; transform:translateX(-50%); cursor:ns-resize;";
                    const handleB = document.createElement("div");
                    handleB.style.cssText = edgeHandleStyle + "width:14px; height:8px; bottom:-4px; left:50%; transform:translateX(-50%); cursor:ns-resize;";
                    const handleL = document.createElement("div");
                    handleL.style.cssText = edgeHandleStyle + "width:8px; height:14px; left:-4px; top:50%; transform:translateY(-50%); cursor:ew-resize;";
                    const handleR = document.createElement("div");
                    handleR.style.cssText = edgeHandleStyle + "width:8px; height:14px; right:-4px; top:50%; transform:translateY(-50%); cursor:ew-resize;";

                    cropBoxEl.appendChild(handleTL);
                    cropBoxEl.appendChild(handleTR);
                    cropBoxEl.appendChild(handleBL);
                    cropBoxEl.appendChild(handleBR);
                    cropBoxEl.appendChild(handleT);
                    cropBoxEl.appendChild(handleB);
                    cropBoxEl.appendChild(handleL);
                    cropBoxEl.appendChild(handleR);

                    // 底部预览分段序号选择栏（仅在预览视频模式下显示）
                    const bottomBar = document.createElement("div");
                    bottomBar.style.cssText = `
                        height: 30px;
                        flex-shrink: 0;
                        display: none;
                        align-items: center;
                        gap: 4px;
                        padding: 3px 6px;
                        background: #171923;
                        border-top: 1px solid #262a3a;
                        overflow-x: auto;
                        overflow-y: hidden;
                        box-sizing: border-box;
                        scrollbar-width: thin;
                    `;
                    bottomBar.addEventListener("pointerdown", (e) => e.stopPropagation());
                    bottomBar.addEventListener("mousedown", (e) => e.stopPropagation());
                    bottomBar.addEventListener("wheel", (e) => {
                        if (bottomBar.scrollWidth > bottomBar.clientWidth) {
                            e.preventDefault();
                            e.stopPropagation();
                            bottomBar.scrollLeft += e.deltaY !== 0 ? e.deltaY : e.deltaX;
                        }
                    }, { passive: false });
                    frameBox.appendChild(bottomBar);

                    let naturalWidth = 0;
                    let naturalHeight = 0;
                    let hasImage = false;

                    // 视频预览局部状态（纯前端交互态，不写入 clip_data，防止触发节点缓存失效）
                    let previewMode = "crop"; // "crop" | "video"
                    let isPanelVideoPlaying = false;
                    let isPointerOverPreview = false;
                    let hasVideoReady = false;
                    let loadedStreamKey = "";
                    let streamReloadNonce = 0;
                    let cachedSegments = [];
                    let lastOverlaySignature = "";
                    let lastViewportLayoutKey = "";
                    let lastDrawLayoutKey = "";
                    let lastSegBarSignature = "";

                    function getEffectiveFps() {
                        const cfg = targetNode._peekClipDataConfig ? targetNode._peekClipDataConfig() : (targetNode._getClipDataConfig ? targetNode._getClipDataConfig() : {});
                        const fpsWidget = targetNode.widgets?.find(w => w.name === "fps");
                        const wFps = Number(fpsWidget?.value) || 0;
                        if (wFps > 0) return wFps;
                        if (Number(cfg.currentFps) > 0) return Number(cfg.currentFps);
                        if (Number(cfg.originalFps) > 0) return Number(cfg.originalFps);
                        return 30.0;
                    }

                    function getPreviewSegments() {
                        const cfg = targetNode._peekClipDataConfig ? targetNode._peekClipDataConfig() : (targetNode._getClipDataConfig ? targetNode._getClipDataConfig() : {});
                        if (Array.isArray(cfg.segments) && cfg.segments.length > 0) {
                            return cfg.segments;
                        }
                        const totalF = Math.max(1, Number(cfg.totalFrames) || Number(cfg.originalTotalFrames) || 1);
                        if (Array.isArray(cfg.shots) && cfg.shots.length > 0 && Array.isArray(cfg.rawSegments) && cfg.rawSegments.length > 0) {
                            const derived = deriveShotsFromList(cfg.shots, totalF);
                            const rA = Math.max(0, Number(cfg.appliedRuleA) || 0);
                            const rB = Math.max(1, Number(cfg.appliedRuleB) || 1);
                            const tailMode = cfg.tailHandling || "pad_up";
                            const computed = computeSegmentsFromState(derived, cfg.rawSegments, rA, rB, tailMode);
                            if (computed.length > 0) return computed;
                        }
                        return [{
                            id: 1,
                            index: 0,
                            outputIndex: 0,
                            actualStart: 0,
                            actualEnd: Math.max(0, totalF - 1),
                            length: totalF,
                            enabled: true
                        }];
                    }

                    function pausePanelVideo() {
                        isPanelVideoPlaying = false;
                        videoEl.muted = true;
                        try {
                            if (!videoEl.paused) {
                                videoEl.pause();
                            }
                        } catch (e) { }
                        playPauseBtn.textContent = "▶";
                    }

                    function resetPanelVideoSource() {
                        pausePanelVideo();
                        hasVideoReady = false;
                        loadedStreamKey = "";
                        videoEl.onloadeddata = null;
                        videoEl.onerror = null;
                        try {
                            videoEl.removeAttribute("src");
                            videoEl.load();
                        } catch (e) { }
                        videoEl.style.display = "none";
                    }

                    function updateTabButtonsUI() {
                        if (previewMode === "crop") {
                            tabCropBtn.style.background = "#0284c7";
                            tabCropBtn.style.color = "#ffffff";
                            tabCropBtn.style.fontWeight = "700";
                            tabVideoBtn.style.background = "transparent";
                            tabVideoBtn.style.color = "#94a3b8";
                            tabVideoBtn.style.fontWeight = "500";
                            topRightControls.style.display = "none";
                            bottomBar.style.display = "none";
                        } else {
                            tabVideoBtn.style.background = "#0284c7";
                            tabVideoBtn.style.color = "#ffffff";
                            tabVideoBtn.style.fontWeight = "700";
                            tabCropBtn.style.background = "transparent";
                            tabCropBtn.style.color = "#94a3b8";
                            tabCropBtn.style.fontWeight = "500";
                            topRightControls.style.display = "flex";
                            bottomBar.style.display = "flex";
                        }
                    }

                    function updateSelectedSegmentHeader() {
                        const segs = cachedSegments.length > 0 ? cachedSegments : getPreviewSegments();
                        let idx = Number(targetNode.properties.panelPreviewSegIndex) || 0;
                        if (idx < 0 || idx >= segs.length) idx = 0;
                        const seg = segs[idx];
                        if (seg) {
                            const statusSuffix = seg.enabled ? "" : " (禁用)";
                            segRangeLabel.textContent = `${seg.actualStart}-${seg.actualEnd}${statusSuffix}`;
                        } else {
                            segRangeLabel.textContent = "--";
                        }
                    }

                    function startPanelVideoPlayback() {
                        if (previewMode !== "video" || !hasVideoReady) return;
                        isPanelVideoPlaying = true;
                        playPauseBtn.textContent = "⏸";
                        videoEl.muted = !(previewMode === "video" && isPointerOverPreview);
                        const p = videoEl.play();
                        if (p && typeof p.catch === "function") {
                            p.catch(() => {
                                // 若浏览器策略拦截有声自动播放，自动回退为静音播放确保画面可用
                                if (!videoEl.muted) {
                                    videoEl.muted = true;
                                    videoEl.play().catch(() => pausePanelVideo());
                                } else {
                                    pausePanelVideo();
                                }
                            });
                        }
                    }

                    function renderSegmentBar() {
                        cachedSegments = getPreviewSegments();
                        let activeIdx = Number(targetNode.properties.panelPreviewSegIndex);
                        if (!Number.isInteger(activeIdx) || activeIdx < 0 || activeIdx >= cachedSegments.length) {
                            const firstEnabled = cachedSegments.findIndex(s => s && s.enabled !== false);
                            activeIdx = firstEnabled >= 0 ? firstEnabled : 0;
                            targetNode.properties.panelPreviewSegIndex = activeIdx;
                        }

                        const segSig = `${activeIdx}|` + cachedSegments.map(s =>
                            `${s?.index ?? ""}:${s?.outputIndex ?? ""}:${s?.actualStart ?? 0}-${s?.actualEnd ?? 0}:${s?.enabled !== false ? 1 : 0}`
                        ).join(",");
                        if (segSig === lastSegBarSignature) {
                            updateSelectedSegmentHeader();
                            return;
                        }
                        lastSegBarSignature = segSig;

                        bottomBar.innerHTML = "";
                        cachedSegments.forEach((seg, idx) => {
                            const isActive = (idx === activeIdx);
                            const isEnabled = (seg.enabled !== false);
                            const btn = document.createElement("button");
                            btn.type = "button";

                            const outLabel = isEnabled
                                ? String(seg.outputIndex !== null && seg.outputIndex !== undefined ? seg.outputIndex : idx)
                                : `${seg.index !== undefined ? seg.index : idx}关`;
                            btn.textContent = outLabel;
                            btn.title = isEnabled
                                ? `分段 ${seg.index !== undefined ? seg.index : idx} (输出索引 #${outLabel}) | 帧 ${seg.actualStart}-${seg.actualEnd} (${seg.length}帧)`
                                : `分段 ${seg.index !== undefined ? seg.index : idx} [已禁用] | 帧 ${seg.actualStart}-${seg.actualEnd} (${seg.length}帧)`;

                            let bg, border, color, borderStyle, opacity;
                            if (isActive) {
                                bg = isEnabled ? "#0284c7" : "#475569";
                                border = isEnabled ? "#38bdf8" : "#94a3b8";
                                color = "#ffffff";
                                borderStyle = "solid";
                                opacity = "1";
                            } else if (isEnabled) {
                                bg = "#232736";
                                border = "#383e54";
                                color = "#cbd5e1";
                                borderStyle = "solid";
                                opacity = "1";
                            } else {
                                bg = "#171923";
                                border = "#2c3042";
                                color = "#64748b";
                                borderStyle = "dashed";
                                opacity = "0.75";
                            }

                            btn.style.cssText = `
                                height: 22px;
                                min-width: 24px;
                                padding: 0 6px;
                                border-radius: 4px;
                                border: 1px ${borderStyle} ${border};
                                background: ${bg};
                                color: ${color};
                                opacity: ${opacity};
                                font-size: 11px;
                                font-family: monospace;
                                font-weight: ${isActive ? "700" : "500"};
                                cursor: pointer;
                                flex-shrink: 0;
                                display: inline-flex;
                                align-items: center;
                                justify-content: center;
                                transition: background-color 0.12s, border-color 0.12s;
                            `;
                            btn.addEventListener("pointerdown", (e) => e.stopPropagation());
                            btn.addEventListener("mousedown", (e) => e.stopPropagation());
                            btn.addEventListener("click", (e) => {
                                e.stopPropagation();
                                targetNode.properties.panelPreviewSegIndex = idx;
                                renderSegmentBar();
                                ensurePanelVideoLoaded(true);
                            });
                            bottomBar.appendChild(btn);
                            if (isActive) {
                                requestAnimationFrame(() => {
                                    try {
                                        btn.scrollIntoView({ block: "nearest", inline: "nearest" });
                                    } catch (e) { }
                                });
                            }
                        });
                        updateSelectedSegmentHeader();
                    }

                    function ensurePanelVideoLoaded(autoPlay = true) {
                        const pathWidget = targetNode.widgets?.find(w => w.name === "video_path");
                        const videoPath = pathWidget?.value;
                        if (!videoPath || videoPath === "无") {
                            resetPanelVideoSource();
                            cropOverlayContainer.style.display = "none";
                            lastOverlaySignature = "";
                            emptyNotice.style.display = "flex";
                            emptyNotice.textContent = "📹 请选择视频以加载视频预览";
                            return;
                        }

                        const segs = cachedSegments.length > 0 ? cachedSegments : getPreviewSegments();
                        let idx = Number(targetNode.properties.panelPreviewSegIndex) || 0;
                        if (idx < 0 || idx >= segs.length) idx = 0;
                        const seg = segs[idx];
                        const segStart = Math.max(0, Number(seg?.actualStart || 0));
                        const segEnd = Math.max(segStart, Number(seg?.actualEnd ?? segStart));

                        const targetFps = getEffectiveFps();
                        const nextKey = `${videoPath}__${targetFps}__${segStart}__${segEnd}__${streamReloadNonce}`;

                        if (nextKey === loadedStreamKey && hasVideoReady) {
                            emptyNotice.style.display = "none";
                            videoEl.style.display = "block";
                            updateCropOverlayUI();
                            if (autoPlay && videoEl.paused) {
                                startPanelVideoPlayback();
                            }
                            return;
                        }

                        pausePanelVideo();
                        hasVideoReady = false;
                        loadedStreamKey = nextKey;
                        videoEl.style.display = "none";
                        cropOverlayContainer.style.display = "none";
                        lastOverlaySignature = "";
                        emptyNotice.style.display = "flex";
                        emptyNotice.textContent = "⏳ 正在加载分段预览视频...";

                        const streamUrl = api.apiURL(
                            `/tools_test/video_clip_loader/panel_preview?video_path=${encodeURIComponent(videoPath)}&fps=${targetFps}&start_frame=${segStart}&end_frame=${segEnd}&t=${streamReloadNonce}`
                        );

                        const expectedKey = nextKey;
                        videoEl.onloadeddata = () => {
                            if (loadedStreamKey !== expectedKey) return;
                            hasVideoReady = true;
                            if (naturalWidth <= 0 || naturalHeight <= 0) {
                                const cfgDims = targetNode._peekClipDataConfig ? targetNode._peekClipDataConfig() : (targetNode._getClipDataConfig ? targetNode._getClipDataConfig() : {});
                                const origW = Number(targetNode._naturalWidth) || Number(cfgDims.originalWidth) || 0;
                                const origH = Number(targetNode._naturalHeight) || Number(cfgDims.originalHeight) || 0;
                                if (origW > 0 && origH > 0) {
                                    naturalWidth = origW;
                                    naturalHeight = origH;
                                } else if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
                                    naturalWidth = videoEl.videoWidth;
                                    naturalHeight = videoEl.videoHeight;
                                }
                            }
                            if (previewMode === "video") {
                                emptyNotice.style.display = "none";
                                videoEl.style.display = "block";
                                updateCropOverlayUI();
                                if (autoPlay) {
                                    startPanelVideoPlayback();
                                }
                            }
                        };
                        videoEl.onerror = () => {
                            if (loadedStreamKey !== expectedKey) return;
                            hasVideoReady = false;
                            videoEl.style.display = "none";
                            cropOverlayContainer.style.display = "none";
                            lastOverlaySignature = "";
                            if (previewMode === "video") {
                                emptyNotice.style.display = "flex";
                                emptyNotice.textContent = "❌ 预览视频流加载失败";
                            }
                        };

                        videoEl.muted = !(previewMode === "video" && isPointerOverPreview);
                        videoEl.src = streamUrl;
                        videoEl.load();
                    }

                    function setPreviewMode(nextMode) {
                        const targetMode = (nextMode === "video") ? "video" : "crop";
                        if (previewMode === targetMode) return;
                        previewMode = targetMode;
                        lastViewportLayoutKey = "";
                        lastDrawLayoutKey = "";
                        lastOverlaySignature = "";
                        updateTabButtonsUI();

                        if (previewMode === "crop") {
                            pausePanelVideo();
                            videoEl.style.display = "none";
                            const pathWidget = targetNode.widgets?.find(w => w.name === "video_path");
                            const videoPath = pathWidget?.value;
                            if (!videoPath || videoPath === "无") {
                                imgEl.style.display = "none";
                                emptyNotice.style.display = "flex";
                                emptyNotice.textContent = "📹 请选择视频以加载裁切预览";
                            } else if (hasImage) {
                                imgEl.style.display = "block";
                                emptyNotice.style.display = "none";
                            } else {
                                imgEl.style.display = "none";
                                emptyNotice.style.display = "flex";
                            }
                            updateViewportDimensions();
                            updateCropOverlayUI();
                        } else {
                            imgEl.style.display = "none";
                            renderSegmentBar();
                            updateViewportDimensions();
                            updateCropOverlayUI();
                            ensurePanelVideoLoaded(true);
                        }
                    }

                    tabCropBtn.addEventListener("click", (e) => {
                        e.stopPropagation();
                        setPreviewMode("crop");
                    });

                    tabVideoBtn.addEventListener("click", (e) => {
                        e.stopPropagation();
                        setPreviewMode("video");
                    });

                    playPauseBtn.addEventListener("click", (e) => {
                        e.stopPropagation();
                        if (previewMode !== "video") return;
                        if (!hasVideoReady) {
                            ensurePanelVideoLoaded(true);
                            return;
                        }
                        if (isPanelVideoPlaying) {
                            pausePanelVideo();
                        } else {
                            startPanelVideoPlayback();
                        }
                    });

                    previewViewport.addEventListener("mouseenter", () => {
                        isPointerOverPreview = true;
                        if (previewMode === "video") {
                            videoEl.muted = false;
                        }
                    });
                    previewViewport.addEventListener("mouseleave", () => {
                        isPointerOverPreview = false;
                        videoEl.muted = true;
                    });

                    let vpDownPos = null;
                    previewViewport.addEventListener("pointerdown", (e) => {
                        if (previewMode === "video" && e.button === 0) {
                            vpDownPos = { x: e.clientX, y: e.clientY };
                        } else {
                            vpDownPos = null;
                        }
                    });
                    previewViewport.addEventListener("pointerup", (e) => {
                        if (previewMode !== "video" || !vpDownPos || e.button !== 0) {
                            vpDownPos = null;
                            return;
                        }
                        const dist = Math.hypot(e.clientX - vpDownPos.x, e.clientY - vpDownPos.y);
                        vpDownPos = null;
                        if (dist < 5) {
                            if (!hasVideoReady) {
                                ensurePanelVideoLoaded(true);
                            } else if (isPanelVideoPlaying) {
                                pausePanelVideo();
                            } else {
                                startPanelVideoPlayback();
                            }
                        }
                    });

                    targetNode._pauseNodePanelVideo = pausePanelVideo;
                    targetNode._refreshNodePreviewSegments = function () {
                        renderSegmentBar();
                        if (previewMode === "video") {
                            const pathWidget = targetNode.widgets?.find(w => w.name === "video_path");
                            const videoPath = pathWidget?.value;
                            if (videoPath && videoPath !== "无") {
                                ensurePanelVideoLoaded(isPanelVideoPlaying);
                            }
                        } else {
                            loadedStreamKey = "";
                            hasVideoReady = false;
                        }
                    };
                    targetNode._destroyNodePanelPreview = function () {
                        resetPanelVideoSource();
                        try {
                            ro.disconnect();
                        } catch (e) { }
                        try {
                            styleGuardObserver?.disconnect();
                        } catch (e) { }
                    };

                    updateTabButtonsUI();

                    // 获取画布缩放比，保证在各种画布缩放级别下拖拽计算均精准对齐
                    function getCanvasZoom() {
                        const vpRect = previewViewport.getBoundingClientRect();
                        const clientW = previewViewport.clientWidth || 1;
                        return (vpRect.width > 0 && clientW > 0) ? (vpRect.width / clientW) : 1;
                    }

                    function getImageRenderBounds() {
                        if (naturalWidth <= 0 || naturalHeight <= 0) {
                            return { left: 0, top: 0, width: 0, height: 0, scale: 1 };
                        }
                        if (previewMode === "crop" && !hasImage) {
                            return { left: 0, top: 0, width: 0, height: 0, scale: 1 };
                        }
                        if (previewMode === "video" && !hasVideoReady) {
                            return { left: 0, top: 0, width: 0, height: 0, scale: 1 };
                        }
                        const vpW = previewViewport.clientWidth || 1;
                        const vpH = previewViewport.clientHeight || 1;
                        const imgRatio = naturalWidth / naturalHeight;
                        const vpRatio = vpW / vpH;

                        let rW, rH, rL, rT;
                        if (vpRatio > imgRatio) {
                            rH = vpH;
                            rW = rH * imgRatio;
                            rL = (vpW - rW) / 2;
                            rT = 0;
                        } else {
                            rW = vpW;
                            rH = rW / imgRatio;
                            rL = 0;
                            rT = (vpH - rH) / 2;
                        }
                        const scale = rW / naturalWidth;
                        return { left: rL, top: rT, width: rW, height: rH, scale };
                    }

                    function updateCropOverlayUI() {
                        const readyForMode = previewMode === "video"
                            ? (hasVideoReady && naturalWidth > 0 && naturalHeight > 0)
                            : (hasImage && naturalWidth > 0 && naturalHeight > 0);
                        if (!readyForMode) {
                            if (cropOverlayContainer.style.display !== "none") {
                                cropOverlayContainer.style.display = "none";
                            }
                            lastOverlaySignature = "";
                            return;
                        }
                        const bounds = getImageRenderBounds();
                        const cfg = targetNode._peekClipDataConfig ? targetNode._peekClipDataConfig() : targetNode._getClipDataConfig();
                        const sizeMode = getVclSizeMode(targetNode, cfg);
                        const curX = cfg.crop_x !== undefined ? Number(cfg.crop_x) : 0;
                        const curY = cfg.crop_y !== undefined ? Number(cfg.crop_y) : 0;
                        const curW = (cfg.crop_w !== undefined && Number(cfg.crop_w) > 0) ? Number(cfg.crop_w) : naturalWidth;
                        const curH = (cfg.crop_h !== undefined && Number(cfg.crop_h) > 0) ? Number(cfg.crop_h) : naturalHeight;

                        const sig = `${previewMode}_${sizeMode}_${bounds.left}_${bounds.top}_${bounds.width}_${bounds.height}_${curX}_${curY}_${curW}_${curH}`;
                        if (sig === lastOverlaySignature) {
                            return;
                        }
                        lastOverlaySignature = sig;

                        cropOverlayContainer.style.display = "block";
                        cropOverlayContainer.style.left = bounds.left + "px";
                        cropOverlayContainer.style.top = bounds.top + "px";
                        cropOverlayContainer.style.width = bounds.width + "px";
                        cropOverlayContainer.style.height = bounds.height + "px";

                        const sx = curX * bounds.scale;
                        const sy = curY * bounds.scale;
                        const sw = curW * bounds.scale;
                        const sh = curH * bounds.scale;

                        cropBoxEl.style.left = sx + "px";
                        cropBoxEl.style.top = sy + "px";
                        cropBoxEl.style.width = sw + "px";
                        cropBoxEl.style.height = sh + "px";

                        if (previewMode === "video") {
                            cropBoxEl.style.border = "none";
                            cropBoxEl.style.boxShadow = "none";
                            cropBoxEl.style.cursor = "default";
                            cropBoxEl.style.pointerEvents = "none";
                            videoDashBlackEl.style.display = "block";
                            videoDashWhiteEl.style.display = "block";
                            handleTL.style.display = "none";
                            handleTR.style.display = "none";
                            handleBL.style.display = "none";
                            handleBR.style.display = "none";
                            handleT.style.display = "none";
                            handleB.style.display = "none";
                            handleL.style.display = "none";
                            handleR.style.display = "none";
                        } else {
                            const showEdgeHandles = sizeMode !== "输出尺寸为主";
                            videoDashBlackEl.style.display = "none";
                            videoDashWhiteEl.style.display = "none";
                            cropBoxEl.style.border = "2px solid #38bdf8";
                            cropBoxEl.style.boxShadow = "0 0 0 9999px rgba(0, 0, 0, 0.65)";
                            cropBoxEl.style.cursor = "grab";
                            cropBoxEl.style.pointerEvents = "auto";
                            handleTL.style.display = "block";
                            handleTR.style.display = "block";
                            handleBL.style.display = "block";
                            handleBR.style.display = "block";
                            handleT.style.display = showEdgeHandles ? "block" : "none";
                            handleB.style.display = showEdgeHandles ? "block" : "none";
                            handleL.style.display = showEdgeHandles ? "block" : "none";
                            handleR.style.display = showEdgeHandles ? "block" : "none";
                        }
                    }

                    targetNode._updateNodeCropUI = updateCropOverlayUI;

                    function getSafePreviewGeometry(yCandidate, ignoreCachedY = false) {
                        const nodeW = (targetNode && targetNode.size && targetNode.size[0]) ? targetNode.size[0] : 280;
                        const nodeH = (targetNode && targetNode.size && targetNode.size[1]) ? targetNode.size[1] : 540;
                        const dw = targetNode?._cropPreviewDOMWidget;

                        if (!ignoreCachedY && typeof yCandidate === "number" && !isNaN(yCandidate) && yCandidate > 100 && yCandidate < Math.max(120, nodeH - 20)) {
                            if (dw) dw.last_y = yCandidate;
                        }

                        let realTopY = ignoreCachedY
                            ? 0
                            : ((dw && typeof dw.last_y === "number" && dw.last_y > 100 && dw.last_y < Math.max(120, nodeH - 20))
                                ? dw.last_y
                                : ((dw && typeof dw.y === "number" && dw.y > 100 && dw.y < Math.max(120, nodeH - 20)) ? dw.y : 0));

                        if (!realTopY || realTopY < 180) {
                            let slotOffset = 30;
                            if (targetNode.outputs && targetNode.outputs.length > 0) {
                                slotOffset = Math.max(slotOffset, 20 + targetNode.outputs.length * 20);
                            }
                            if (targetNode.inputs && targetNode.inputs.length > 0) {
                                slotOffset = Math.max(slotOffset, 20 + targetNode.inputs.length * 20);
                            }

                            let widgetsTotalH = slotOffset + 10;
                            if (targetNode.widgets) {
                                for (const w of targetNode.widgets) {
                                    if (w === dw) break;
                                    if (!w || w.type === "hidden" || w.hidden) continue;
                                    let h = 24;
                                    if (typeof w.computeSize === "function") {
                                        const sz = w.computeSize(nodeW);
                                        if (sz) {
                                            if (sz[1] <= 0) continue;
                                            h = sz[1];
                                        }
                                    } else if (w.name === "crop_info_display") {
                                        h = getVclSizeMode(targetNode, targetNode._peekClipDataConfig?.()) === "裁切框为主" ? 72 : 52;
                                    } else if (w.type === "button") {
                                        h = 28;
                                    }
                                    widgetsTotalH += h + 6;
                                }
                            }
                            realTopY = Math.max(220, widgetsTotalH);
                        }

                        const bottomMargin = 16;
                        const availH = Math.max(116, Math.floor(nodeH - realTopY - bottomMargin));
                        return { safeTopY: realTopY, availH };
                    }

                    let isApplyingWrapperStyle = false;
                    function applyLockedWrapperHeight(availH) {
                        const hStr = availH + "px";
                        targetNode._vcl_applied_preview_h = availH;
                        if (
                            wrapper.style.height === hStr &&
                            wrapper.style.maxHeight === hStr &&
                            wrapper.style.minHeight === "116px"
                        ) {
                            return false;
                        }
                        isApplyingWrapperStyle = true;
                        try {
                            wrapper.style.setProperty("height", hStr, "important");
                            wrapper.style.setProperty("max-height", hStr, "important");
                            wrapper.style.setProperty("min-height", "116px", "important");
                        } finally {
                            isApplyingWrapperStyle = false;
                        }
                        return true;
                    }

                    const styleGuardObserver = (typeof MutationObserver !== "undefined")
                        ? new MutationObserver(() => {
                            if (isApplyingWrapperStyle) return;
                            const targetH = targetNode._vcl_applied_preview_h;
                            if (typeof targetH === "number" && targetH >= 116) {
                                if (applyLockedWrapperHeight(targetH)) {
                                    updateCropOverlayUI();
                                }
                            }
                        })
                        : null;
                    if (styleGuardObserver) {
                        styleGuardObserver.observe(wrapper, { attributes: true, attributeFilter: ["style"] });
                    }

                    // 响应节点手动缩放与视口更新（仅在尺寸或布局实际变化时刷新，避免画布重绘期反复解析配置）
                    function updateViewportDimensions(forceUpdate = false) {
                        if (!targetNode || !targetNode.size) return;
                        const { availH } = getSafePreviewGeometry();
                        const hStr = availH + "px";
                        const styleDrifted = (
                            wrapper.style.height !== hStr ||
                            wrapper.style.maxHeight !== hStr ||
                            wrapper.style.minHeight !== "116px"
                        );

                        const vpW = previewViewport.clientWidth || 0;
                        const vpH = previewViewport.clientHeight || 0;
                        const layoutKey = `${availH}_${vpW}_${vpH}_${previewMode}`;

                        if (!forceUpdate && !styleDrifted && layoutKey === lastViewportLayoutKey) {
                            return;
                        }
                        lastViewportLayoutKey = layoutKey;

                        applyLockedWrapperHeight(availH);
                        updateCropOverlayUI();
                    }

                    targetNode._updateViewportDimensions = updateViewportDimensions;
                    targetNode._capturePreviewHeightBeforeModeSwitch = function () {
                        if (
                            typeof targetNode._vcl_pending_preview_h === "number" &&
                            targetNode._vcl_pending_preview_h >= 116 &&
                            Date.now() < (targetNode._vcl_mode_switch_guard_until || 0)
                        ) {
                            return targetNode._vcl_pending_preview_h;
                        }
                        let prevH = 0;
                        if (typeof targetNode._vcl_applied_preview_h === "number" && targetNode._vcl_applied_preview_h >= 116) {
                            prevH = targetNode._vcl_applied_preview_h;
                        } else if (wrapper && wrapper.clientHeight >= 116) {
                            prevH = wrapper.clientHeight;
                        } else {
                            prevH = getSafePreviewGeometry().availH;
                        }
                        prevH = Math.max(116, Math.round(prevH || 150));
                        targetNode._vcl_pending_preview_h = prevH;
                        targetNode._vcl_restore_preview_h_on_draw = prevH;
                        targetNode._vcl_mode_switch_guard_until = Date.now() + 260;
                        return prevH;
                    };

                    targetNode._resetPreviewLayoutForModeSwitch = function () {
                        lastViewportLayoutKey = "";
                        lastDrawLayoutKey = "";
                        lastOverlaySignature = "";
                        const dw = targetNode._cropPreviewDOMWidget;
                        if (dw) {
                            dw.last_y = 0;
                            dw.y = 0;
                        }
                        const { safeTopY } = getSafePreviewGeometry(undefined, true);
                        const pendingPreviewH = (
                            typeof targetNode._vcl_pending_preview_h === "number" &&
                            targetNode._vcl_pending_preview_h >= 116
                        ) ? targetNode._vcl_pending_preview_h : 0;

                        if (pendingPreviewH > 0) {
                            const targetNodeH = Math.round(safeTopY + pendingPreviewH + 16);
                            if (targetNode.size) {
                                targetNode._vcl_programmatic_resize = true;
                                try {
                                    targetNode.size[1] = targetNodeH;
                                    if (typeof targetNode.setSize === "function") {
                                        targetNode.setSize([targetNode.size[0], targetNodeH]);
                                    }
                                } finally {
                                    targetNode._vcl_programmatic_resize = false;
                                }
                            }
                        } else {
                            const minRequiredH = safeTopY + 150 + 16;
                            if (targetNode.size && targetNode.size[1] < minRequiredH) {
                                targetNode._vcl_programmatic_resize = true;
                                try {
                                    targetNode.size[1] = minRequiredH;
                                    if (typeof targetNode.setSize === "function") {
                                        targetNode.setSize([targetNode.size[0], minRequiredH]);
                                    }
                                } finally {
                                    targetNode._vcl_programmatic_resize = false;
                                }
                            }
                        }
                        updateViewportDimensions(true);
                        updateCropOverlayUI();
                        targetNode.graph?.setDirtyCanvas(true, true);
                    };

                    // 拖拽平移裁切框
                    cropBoxEl.addEventListener("pointerdown", (e) => {
                        if (previewMode !== "crop") return;
                        if (e.target !== cropBoxEl) return;
                        if (e.pointerType !== "touch" && e.button !== 0) return;
                        e.preventDefault();
                        e.stopPropagation();

                        const bounds = getImageRenderBounds();
                        if (bounds.scale <= 0) return;

                        const cfg = targetNode._getClipDataConfig();
                        const curCropX = cfg.crop_x !== undefined ? Number(cfg.crop_x) : 0;
                        const curCropY = cfg.crop_y !== undefined ? Number(cfg.crop_y) : 0;
                        const curCropW = (cfg.crop_w !== undefined && Number(cfg.crop_w) > 0) ? Number(cfg.crop_w) : naturalWidth;
                        const curCropH = (cfg.crop_h !== undefined && Number(cfg.crop_h) > 0) ? Number(cfg.crop_h) : naturalHeight;

                        const startMouseX = e.clientX;
                        const startMouseY = e.clientY;
                        const startCropX = curCropX;
                        const startCropY = curCropY;
                        cropBoxEl.style.cursor = "grabbing";

                        bindRobustPointerDrag(cropBoxEl, e, {
                            onMove: (ev) => {
                                const curBounds = getImageRenderBounds();
                                if (curBounds.scale <= 0) return;
                                const cz = getCanvasZoom();

                                const dx = (ev.clientX - startMouseX) / (curBounds.scale * cz);
                                const dy = (ev.clientY - startMouseY) / (curBounds.scale * cz);

                                let nx = Math.round(startCropX + dx);
                                let ny = Math.round(startCropY + dy);
                                nx = Math.max(0, Math.min(naturalWidth - curCropW, nx));
                                ny = Math.max(0, Math.min(naturalHeight - curCropH, ny));

                                cfg.crop_x = nx;
                                cfg.crop_y = ny;
                                cfg.crop_w = curCropW;
                                cfg.crop_h = curCropH;

                                const cw = targetNode.widgets?.find(w => w.name === "clip_data");
                                if (cw) cw.value = JSON.stringify(cfg);
                                targetNode.syncCropWidgets?.({ refreshSegments: false });
                            },
                            onEnd: () => {
                                cropBoxEl.style.cursor = "grab";
                            }
                        });
                    });

                    function getPanelCropRatioState(cfg) {
                        const sizeMode = getVclSizeMode(targetNode, cfg);
                        if (sizeMode === "输出尺寸为主") {
                            const wWidget = findVclWidget(targetNode, "width");
                            const hWidget = findVclWidget(targetNode, "height");
                            const outW = Number(wWidget?.value ?? cfg.output_width) || 0;
                            const outH = Number(hWidget?.value ?? cfg.output_height) || 0;
                            let ratio = naturalWidth / Math.max(1, naturalHeight);
                            if (outW > 0 && outH > 0) ratio = outW / outH;
                            else if (outW > 0) ratio = outW / Math.max(1, naturalHeight);
                            else if (outH > 0) ratio = naturalWidth / Math.max(1, outH);
                            return { sizeMode, lockedToOutput: true, ratio };
                        }
                        const rwW = findVclWidget(targetNode, "crop_ratio_w");
                        const rhW = findVclWidget(targetNode, "crop_ratio_h");
                        const rw = Math.max(1, Number(rwW?.value ?? cfg.crop_ratio_w) || 1);
                        const rh = Math.max(1, Number(rhW?.value ?? cfg.crop_ratio_h) || 1);
                        return { sizeMode, lockedToOutput: false, ratio: rw / rh };
                    }

                    // 拖拽四角缩放裁切框（“输出尺寸为主”模式锁死比例，其余两模式自由缩放，按住 Shift 锁定初始比例）
                    const setupCornerHandle = (handleEl, cornerType) => {
                        handleEl.addEventListener("pointerdown", (e) => {
                            if (previewMode !== "crop") return;
                            if (e.pointerType !== "touch" && e.button !== 0) return;
                            e.preventDefault();
                            e.stopPropagation();

                            const bounds = getImageRenderBounds();
                            if (bounds.scale <= 0) return;

                            const cfg = targetNode._getClipDataConfig();
                            const curCropX = cfg.crop_x !== undefined ? Number(cfg.crop_x) : 0;
                            const curCropY = cfg.crop_y !== undefined ? Number(cfg.crop_y) : 0;
                            const curCropW = (cfg.crop_w !== undefined && Number(cfg.crop_w) > 0) ? Number(cfg.crop_w) : naturalWidth;
                            const curCropH = (cfg.crop_h !== undefined && Number(cfg.crop_h) > 0) ? Number(cfg.crop_h) : naturalHeight;
                            const initModeState = getPanelCropRatioState(cfg);
                            const boxRatio = curCropW / Math.max(1, curCropH);
                            const startRatio = (!initModeState.lockedToOutput && Math.abs(curCropW - curCropH * initModeState.ratio) <= 1.5)
                                ? initModeState.ratio
                                : boxRatio;

                            let fixedX = 0;
                            let fixedY = 0;
                            if (cornerType === "br") {
                                fixedX = curCropX;
                                fixedY = curCropY;
                            } else if (cornerType === "tl") {
                                fixedX = curCropX + curCropW;
                                fixedY = curCropY + curCropH;
                            } else if (cornerType === "tr") {
                                fixedX = curCropX;
                                fixedY = curCropY + curCropH;
                            } else if (cornerType === "bl") {
                                fixedX = curCropX + curCropW;
                                fixedY = curCropY;
                            }

                            let didResize = false;
                            let lastMoveHadShift = Boolean(e.shiftKey);

                            bindRobustPointerDrag(handleEl, e, {
                                onMove: (ev) => {
                                    const curBounds = getImageRenderBounds();
                                    if (curBounds.scale <= 0) return;
                                    const cz = getCanvasZoom();

                                    const modeState = getPanelCropRatioState(cfg);
                                    lastMoveHadShift = Boolean(ev.shiftKey);
                                    const keepRatio = modeState.lockedToOutput || lastMoveHadShift;
                                    const ratio = modeState.lockedToOutput ? modeState.ratio : startRatio;
                                    const minW = Math.min(16, naturalWidth);
                                    const minH = Math.min(16, naturalHeight);

                                    const vpRect = previewViewport.getBoundingClientRect();
                                    const mouseX = Math.max(0, Math.min(naturalWidth, (ev.clientX - (curBounds.left * cz + vpRect.left)) / (curBounds.scale * cz)));
                                    const mouseY = Math.max(0, Math.min(naturalHeight, (ev.clientY - (curBounds.top * cz + vpRect.top)) / (curBounds.scale * cz)));

                                    let newCropX = curCropX;
                                    let newCropY = curCropY;
                                    let newCropW = curCropW;
                                    let newCropH = curCropH;

                                    if (keepRatio) {
                                        if (cornerType === "br") {
                                            const maxW = naturalWidth - fixedX;
                                            const maxH = naturalHeight - fixedY;
                                            let rw = Math.max(minW, mouseX - fixedX);
                                            let rh = rw / ratio;
                                            if (rh > maxH) { rh = maxH; rw = rh * ratio; }
                                            if (rw > maxW) { rw = maxW; rh = rw / ratio; }
                                            newCropX = fixedX;
                                            newCropY = fixedY;
                                            newCropW = Math.max(minW, Math.min(maxW, Math.round(rw)));
                                            newCropH = Math.max(minH, Math.min(maxH, Math.round(rh)));
                                        } else if (cornerType === "tl") {
                                            const maxW = fixedX;
                                            const maxH = fixedY;
                                            let rw = Math.max(minW, fixedX - mouseX);
                                            let rh = rw / ratio;
                                            if (rh > maxH) { rh = maxH; rw = rh * ratio; }
                                            if (rw > maxW) { rw = maxW; rh = rw / ratio; }
                                            const cw = Math.max(minW, Math.min(maxW, Math.round(rw)));
                                            const ch = Math.max(minH, Math.min(maxH, Math.round(rh)));
                                            newCropX = fixedX - cw;
                                            newCropY = fixedY - ch;
                                            newCropW = cw;
                                            newCropH = ch;
                                        } else if (cornerType === "tr") {
                                            const maxW = naturalWidth - fixedX;
                                            const maxH = fixedY;
                                            let rw = Math.max(minW, mouseX - fixedX);
                                            let rh = rw / ratio;
                                            if (rh > maxH) { rh = maxH; rw = rh * ratio; }
                                            if (rw > maxW) { rw = maxW; rh = rw / ratio; }
                                            const cw = Math.max(minW, Math.min(maxW, Math.round(rw)));
                                            const ch = Math.max(minH, Math.min(maxH, Math.round(rh)));
                                            newCropX = fixedX;
                                            newCropY = fixedY - ch;
                                            newCropW = cw;
                                            newCropH = ch;
                                        } else if (cornerType === "bl") {
                                            const maxW = fixedX;
                                            const maxH = naturalHeight - fixedY;
                                            let rw = Math.max(minW, fixedX - mouseX);
                                            let rh = rw / ratio;
                                            if (rh > maxH) { rh = maxH; rw = rh * ratio; }
                                            if (rw > maxW) { rw = maxW; rh = rw / ratio; }
                                            const cw = Math.max(minW, Math.min(maxW, Math.round(rw)));
                                            const ch = Math.max(minH, Math.min(maxH, Math.round(rh)));
                                            newCropX = fixedX - cw;
                                            newCropY = fixedY;
                                            newCropW = cw;
                                            newCropH = ch;
                                        }
                                    } else {
                                        if (cornerType === "br") {
                                            newCropX = fixedX;
                                            newCropY = fixedY;
                                            newCropW = Math.max(minW, Math.min(naturalWidth - fixedX, Math.round(mouseX - fixedX)));
                                            newCropH = Math.max(minH, Math.min(naturalHeight - fixedY, Math.round(mouseY - fixedY)));
                                        } else if (cornerType === "tl") {
                                            const cw = Math.max(minW, Math.min(fixedX, Math.round(fixedX - mouseX)));
                                            const ch = Math.max(minH, Math.min(fixedY, Math.round(fixedY - mouseY)));
                                            newCropX = fixedX - cw;
                                            newCropY = fixedY - ch;
                                            newCropW = cw;
                                            newCropH = ch;
                                        } else if (cornerType === "tr") {
                                            const cw = Math.max(minW, Math.min(naturalWidth - fixedX, Math.round(mouseX - fixedX)));
                                            const ch = Math.max(minH, Math.min(fixedY, Math.round(fixedY - mouseY)));
                                            newCropX = fixedX;
                                            newCropY = fixedY - ch;
                                            newCropW = cw;
                                            newCropH = ch;
                                        } else if (cornerType === "bl") {
                                            const cw = Math.max(minW, Math.min(fixedX, Math.round(fixedX - mouseX)));
                                            const ch = Math.max(minH, Math.min(naturalHeight - fixedY, Math.round(mouseY - fixedY)));
                                            newCropX = fixedX - cw;
                                            newCropY = fixedY;
                                            newCropW = cw;
                                            newCropH = ch;
                                        }
                                    }

                                    cfg.crop_x = newCropX;
                                    cfg.crop_y = newCropY;
                                    cfg.crop_w = newCropW;
                                    cfg.crop_h = newCropH;

                                    const cw = targetNode.widgets?.find(w => w.name === "clip_data");
                                    if (cw) cw.value = JSON.stringify(cfg);
                                    didResize = true;
                                    targetNode.syncCropWidgets?.({ refreshSegments: false });
                                },
                                onEnd: (endEvt) => {
                                    const usedShiftKeepRatio = lastMoveHadShift || Boolean(endEvt?.shiftKey);
                                    if (
                                        didResize &&
                                        !usedShiftKeepRatio &&
                                        getVclSizeMode(targetNode, targetNode._peekClipDataConfig?.() || targetNode._getClipDataConfig()) !== "输出尺寸为主"
                                    ) {
                                        targetNode._syncRatioWidgetsFromCropBox?.();
                                    }
                                }
                            });
                        });
                    };

                    // 拖拽四边中点拉伸裁切框（仅非“输出尺寸为主”模式；按住 Shift 时以对边中点为中心等比缩放）
                    const setupEdgeHandle = (handleEl, edgeType) => {
                        handleEl.addEventListener("pointerdown", (e) => {
                            if (previewMode !== "crop") return;
                            const initCfg = targetNode._getClipDataConfig();
                            if (getVclSizeMode(targetNode, initCfg) === "输出尺寸为主") return;
                            if (e.pointerType !== "touch" && e.button !== 0) return;
                            e.preventDefault();
                            e.stopPropagation();

                            const bounds = getImageRenderBounds();
                            if (bounds.scale <= 0) return;

                            const curCropX = initCfg.crop_x !== undefined ? Number(initCfg.crop_x) : 0;
                            const curCropY = initCfg.crop_y !== undefined ? Number(initCfg.crop_y) : 0;
                            const curCropW = (initCfg.crop_w !== undefined && Number(initCfg.crop_w) > 0) ? Number(initCfg.crop_w) : naturalWidth;
                            const curCropH = (initCfg.crop_h !== undefined && Number(initCfg.crop_h) > 0) ? Number(initCfg.crop_h) : naturalHeight;
                            const initModeState = getPanelCropRatioState(initCfg);
                            const targetEdgeRatio = Math.abs(curCropW - curCropH * initModeState.ratio) <= 1.5
                                ? initModeState.ratio
                                : (curCropW / Math.max(1, curCropH));
                            let didResize = false;
                            let lastMoveHadShift = Boolean(e.shiftKey);

                            bindRobustPointerDrag(handleEl, e, {
                                onMove: (ev) => {
                                    const curBounds = getImageRenderBounds();
                                    if (curBounds.scale <= 0) return;
                                    const cz = getCanvasZoom();

                                    const vpRect = previewViewport.getBoundingClientRect();
                                    const mouseX = Math.max(0, Math.min(naturalWidth, (ev.clientX - (curBounds.left * cz + vpRect.left)) / (curBounds.scale * cz)));
                                    const mouseY = Math.max(0, Math.min(naturalHeight, (ev.clientY - (curBounds.top * cz + vpRect.top)) / (curBounds.scale * cz)));
                                    lastMoveHadShift = Boolean(ev.shiftKey);

                                    const nextRect = computeEdgeHandleCropRect({
                                        edgeType,
                                        initX: curCropX,
                                        initY: curCropY,
                                        initW: curCropW,
                                        initH: curCropH,
                                        mouseX,
                                        mouseY,
                                        maxWidth: naturalWidth,
                                        maxHeight: naturalHeight,
                                        keepRatio: lastMoveHadShift,
                                        targetRatio: targetEdgeRatio
                                    });

                                    const cfg = initCfg;
                                    cfg.crop_x = nextRect.x;
                                    cfg.crop_y = nextRect.y;
                                    cfg.crop_w = nextRect.w;
                                    cfg.crop_h = nextRect.h;

                                    const cw = targetNode.widgets?.find(w => w.name === "clip_data");
                                    if (cw) cw.value = JSON.stringify(cfg);
                                    didResize = true;
                                    targetNode.syncCropWidgets?.({ refreshSegments: false });
                                },
                                onEnd: (endEvt) => {
                                    const usedShiftKeepRatio = lastMoveHadShift || Boolean(endEvt?.shiftKey);
                                    if (didResize && !usedShiftKeepRatio) {
                                        targetNode._syncRatioWidgetsFromCropBox?.();
                                    }
                                }
                            });
                        });
                    };

                    setupCornerHandle(handleTL, "tl");
                    setupCornerHandle(handleTR, "tr");
                    setupCornerHandle(handleBL, "bl");
                    setupCornerHandle(handleBR, "br");
                    setupEdgeHandle(handleT, "t");
                    setupEdgeHandle(handleB, "b");
                    setupEdgeHandle(handleL, "l");
                    setupEdgeHandle(handleR, "r");

                    // 滚轮缩放裁切框（居中对齐鼠标指针，按当前锁定/裁切比例等比缩放）
                    previewViewport.addEventListener("wheel", (e) => {
                        if (previewMode !== "crop") return;
                        if (!hasImage || naturalWidth <= 0 || naturalHeight <= 0) return;
                        e.preventDefault();
                        e.stopPropagation();

                        const bounds = getImageRenderBounds();
                        if (bounds.scale <= 0) return;
                        const cz = getCanvasZoom();

                        const cfg = targetNode._getClipDataConfig();
                        const curCropX = cfg.crop_x !== undefined ? Number(cfg.crop_x) : 0;
                        const curCropY = cfg.crop_y !== undefined ? Number(cfg.crop_y) : 0;
                        const curCropW = (cfg.crop_w !== undefined && Number(cfg.crop_w) > 0) ? Number(cfg.crop_w) : naturalWidth;
                        const curCropH = (cfg.crop_h !== undefined && Number(cfg.crop_h) > 0) ? Number(cfg.crop_h) : naturalHeight;

                        const modeState = getPanelCropRatioState(cfg);
                        const ratio = modeState.ratio;
                        if (ratio <= 0) return;

                        const vpRect = previewViewport.getBoundingClientRect();
                        const mouseVideoX = (e.clientX - (vpRect.left + bounds.left * cz)) / cz;
                        const mouseVideoY = (e.clientY - (vpRect.top + bounds.top * cz)) / cz;
                        const mouseOrigX = mouseVideoX / bounds.scale;
                        const mouseOrigY = mouseVideoY / bounds.scale;

                        const pivotX = Math.max(0, Math.min(naturalWidth, mouseOrigX));
                        const pivotY = Math.max(0, Math.min(naturalHeight, mouseOrigY));

                        const tX = curCropW > 0 ? Math.max(0, Math.min(1, (pivotX - curCropX) / curCropW)) : 0.5;
                        const tY = curCropH > 0 ? Math.max(0, Math.min(1, (pivotY - curCropY) / curCropH)) : 0.5;

                        const normalizedDelta = Math.max(-120, Math.min(120, e.deltaY));
                        const zoomFactor = Math.pow(0.99975, normalizedDelta);

                        let maxW = naturalWidth;
                        let maxH = Math.round(maxW / ratio);
                        if (maxH > naturalHeight) {
                            maxH = naturalHeight;
                            maxW = Math.round(maxH * ratio);
                        }
                        maxW = Math.max(16, Math.min(naturalWidth, maxW));
                        maxH = Math.max(16, Math.min(naturalHeight, maxH));

                        let targetW = Math.round(curCropW * zoomFactor);
                        targetW = Math.max(16, Math.min(maxW, targetW));
                        let targetH = Math.round(targetW / ratio);
                        if (targetH > maxH) {
                            targetH = maxH;
                            targetW = Math.round(targetH * ratio);
                        }
                        targetW = Math.max(16, Math.min(maxW, targetW));
                        targetH = Math.max(16, Math.min(maxH, targetH));

                        let newX = Math.round(pivotX - tX * targetW);
                        let newY = Math.round(pivotY - tY * targetH);
                        newX = Math.max(0, Math.min(naturalWidth - targetW, newX));
                        newY = Math.max(0, Math.min(naturalHeight - targetH, newY));

                        cfg.crop_x = newX;
                        cfg.crop_y = newY;
                        cfg.crop_w = targetW;
                        cfg.crop_h = targetH;

                        const cw = targetNode.widgets?.find(w => w.name === "clip_data");
                        if (cw) cw.value = JSON.stringify(cfg);
                        targetNode.syncCropWidgets?.({ refreshSegments: false });
                    }, { passive: false });

                    // 视口尺寸变化监听（跟随节点拖拽缩放自动调整裁切框）
                    const ro = new ResizeObserver(() => {
                        updateCropOverlayUI();
                    });
                    ro.observe(previewViewport);

                    // 加载首帧图像数据
                    targetNode.loadFirstFrame = async function () {
                        const pathWidget = targetNode.widgets?.find(w => w.name === "video_path");
                        const videoPath = pathWidget?.value;
                        streamReloadNonce += 1;
                        resetPanelVideoSource();

                        if (!videoPath || videoPath === "无") {
                            hasImage = false;
                            imgEl.style.display = "none";
                            cropOverlayContainer.style.display = "none";
                            emptyNotice.style.display = "flex";
                            emptyNotice.textContent = previewMode === "video" ? "📹 请选择视频以加载视频预览" : "📹 请选择视频以加载裁切预览";
                            renderSegmentBar();
                            return;
                        }

                        if (previewMode === "crop") {
                            emptyNotice.style.display = "flex";
                            emptyNotice.textContent = "⏳ 正在提取视频首帧...";
                        } else {
                            emptyNotice.style.display = "flex";
                            emptyNotice.textContent = "⏳ 正在加载视频信息与 0.2MP 预览...";
                        }

                        const cfg = targetNode._getClipDataConfig ? targetNode._getClipDataConfig() : {};
                        const forceReloadVideo = Boolean(targetNode._vcl_force_reload_video);
                        targetNode._vcl_force_reload_video = false;
                        const isNewVideo = forceReloadVideo || !cfg.video_path || cfg.video_path !== videoPath;
                        let pendingNewVideoFit = isNewVideo;
                        if (isNewVideo) {
                            naturalWidth = 0;
                            naturalHeight = 0;
                        } else if (Number(cfg.originalWidth) > 0 && Number(cfg.originalHeight) > 0) {
                            naturalWidth = Number(cfg.originalWidth);
                            naturalHeight = Number(cfg.originalHeight);
                        }

                        if (isNewVideo || !cfg.originalWidth || !cfg.originalHeight || !cfg.originalTotalFrames) {
                            try {
                                const resp = await api.fetchApi(`/tools_test/video_clip_loader/info?video_path=${encodeURIComponent(videoPath)}`);
                                if (resp.ok) {
                                    const info = await resp.json();
                                    if (info.success && info.width && info.height) {
                                        cfg.video_path = videoPath;
                                        cfg.originalWidth = info.width;
                                        cfg.originalHeight = info.height;
                                        cfg.originalFps = info.fps || 30.0;
                                        cfg.originalTotalFrames = info.total_frames || 0;
                                        targetNode._naturalWidth = info.width;
                                        targetNode._naturalHeight = info.height;
                                        naturalWidth = info.width;
                                        naturalHeight = info.height;

                                        const cropOpSlot = findVclInput(targetNode, "crop_op");
                                        const hasUpstreamCropLink = Boolean(cropOpSlot && cropOpSlot.link != null);
                                        if (!hasUpstreamCropLink && (isNewVideo || cfg.crop_w === undefined || cfg.crop_w === 0)) {
                                            cfg.crop_x = 0;
                                            cfg.crop_y = 0;
                                            cfg.crop_w = 0;
                                            cfg.crop_h = 0;
                                            pendingNewVideoFit = true;
                                        }

                                        if (isNewVideo || !cfg.shots || cfg.shots.length === 0) {
                                            cfg.shots = [{ id: 0, start: 0, end: Math.max(0, (info.total_frames || 1) - 1), enabled: true }];
                                            cfg.currentFps = info.fps || 30.0;
                                        }

                                        const cw = targetNode.widgets?.find(w => w.name === "clip_data");
                                        if (cw) cw.value = JSON.stringify(cfg);
                                        targetNode.handleOutputResolutionChange?.({ source: "new_video", expandToMax: true });

                                        const fpsWidget = targetNode.widgets?.find(w => w.name === "fps");
                                        const targetFps = (fpsWidget && Number(fpsWidget.value) > 0) ? Number(fpsWidget.value) : (info.fps || 30.0);
                                        const autoSplitEnabled = (targetNode.properties && targetNode.properties.autoSplitOnNewVideo !== undefined)
                                            ? Boolean(targetNode.properties.autoSplitOnNewVideo)
                                            : true;
                                        targetNode.applyAutoSegmentation?.(targetFps, { skipAutoSplit: !autoSplitEnabled });
                                    }
                                }
                            } catch (e) {
                                console.warn("[VideoClipLoader] 获取视频信息异常:", e);
                            }
                        }

                        if (isNewVideo) {
                            targetNode.properties.panelPreviewSegIndex = 0;
                        }
                        renderSegmentBar();
                        if (previewMode === "video") {
                            ensurePanelVideoLoaded(true);
                        }

                        imgEl.onload = () => {
                            naturalWidth = imgEl.naturalWidth || cfg.originalWidth || targetNode._naturalWidth || 512;
                            naturalHeight = imgEl.naturalHeight || cfg.originalHeight || targetNode._naturalHeight || 288;
                            targetNode._naturalWidth = naturalWidth;
                            targetNode._naturalHeight = naturalHeight;
                            hasImage = true;
                            if (previewMode === "crop") {
                                emptyNotice.style.display = "none";
                                imgEl.style.display = "block";
                            }

                            const curCfgAfterLoad = targetNode._getClipDataConfig ? targetNode._getClipDataConfig() : {};
                            const needMaxFit = pendingNewVideoFit || !curCfgAfterLoad.crop_w || Number(curCfgAfterLoad.crop_w) <= 0;
                            pendingNewVideoFit = false;
                            targetNode.handleOutputResolutionChange?.({ source: "image_load", expandToMax: needMaxFit });

                            // 智能贴合节点尺寸（当视频加载完成时适度展开节点高度容纳画面与工具栏）
                            if (!targetNode._userHasCustomResized && naturalWidth > 0 && naturalHeight > 0) {
                                const aspect = naturalWidth / naturalHeight;
                                const curW = Math.max(targetNode.size[0] || 280, 280);
                                const idealVpH = Math.max(160, Math.min(480, Math.round((curW - 16) / aspect)));
                                const { safeTopY } = getSafePreviewGeometry();
                                const idealNodeH = safeTopY + idealVpH + 20;
                                if (targetNode.size[1] < idealNodeH) {
                                    targetNode.size[0] = curW;
                                    targetNode.size[1] = idealNodeH;
                                    if (typeof targetNode.setSize === "function") {
                                        targetNode.setSize([curW, idealNodeH]);
                                    }
                                }
                            }

                            updateViewportDimensions();
                            updateCropOverlayUI();
                            targetNode.graph?.setDirtyCanvas(true, true);
                        };
                        imgEl.onerror = () => {
                            hasImage = false;
                            imgEl.style.display = "none";
                            if (previewMode === "crop") {
                                cropOverlayContainer.style.display = "none";
                                emptyNotice.style.display = "flex";
                                emptyNotice.textContent = "❌ 首帧提取失败，请检查视频文件";
                            }
                        };
                        imgEl.src = api.apiURL(`/tools_test/video_clip_loader/first_frame?video_path=${encodeURIComponent(videoPath)}&t=${Date.now()}`);
                    };

                    if (typeof targetNode.addDOMWidget === "function") {
                        const domWidget = targetNode.addDOMWidget("crop_preview", "crop_preview_dom", wrapper, {
                            serialize: false,
                            hideInPanel: true,
                            getHeight() {
                                return getSafePreviewGeometry().availH;
                            },
                            getMinHeight() {
                                return 116;
                            },
                            getValue() {
                                return "";
                            },
                            setValue(v) {
                            }
                        });

                        // 立即锁死初始尺寸，防止首帧与选中瞬间高度闪烁
                        const { availH: initAvailH } = getSafePreviewGeometry();
                        applyLockedWrapperHeight(initAvailH);

                        // computeSize 仅返回固定最小边界，避免与当前 node.size[1] 形成反馈环导致向上拖拽缩放限速卡顿
                        domWidget.computeSize = () => [280, 116];

                        const origWidgetDraw = domWidget.draw;
                        domWidget.draw = function (ctx, node, widget_width, y, widget_height) {
                            if (
                                typeof node._vcl_restore_preview_h_on_draw === "number" &&
                                node._vcl_restore_preview_h_on_draw >= 116 &&
                                typeof y === "number" && !isNaN(y) && y > 100
                            ) {
                                const desiredNodeH = Math.round(y + node._vcl_restore_preview_h_on_draw + 16);
                                if (node.size && Math.abs((node.size[1] || 0) - desiredNodeH) > 1) {
                                    node._vcl_programmatic_resize = true;
                                    try {
                                        node.size[1] = desiredNodeH;
                                        if (typeof node.setSize === "function") {
                                            node.setSize([node.size[0], desiredNodeH]);
                                        }
                                    } finally {
                                        node._vcl_programmatic_resize = false;
                                    }
                                }
                                if (Date.now() > (node._vcl_mode_switch_guard_until || 0)) {
                                    node._vcl_restore_preview_h_on_draw = null;
                                    node._vcl_pending_preview_h = null;
                                }
                            }
                            const { safeTopY, availH } = getSafePreviewGeometry(y);
                            if (origWidgetDraw) {
                                origWidgetDraw.call(this, ctx, node, widget_width, safeTopY, availH);
                            }
                            const hStr = availH + "px";
                            const styleDrifted = (
                                wrapper.style.height !== hStr ||
                                wrapper.style.maxHeight !== hStr ||
                                wrapper.style.minHeight !== "116px"
                            );
                            const drawKey = `${safeTopY}_${node.size?.[0] || 0}_${node.size?.[1] || 0}_${previewMode}`;
                            if (styleDrifted || drawKey !== lastDrawLayoutKey) {
                                lastDrawLayoutKey = drawKey;
                                updateViewportDimensions(styleDrifted);
                            }
                        };

                        targetNode._cropPreviewDOMWidget = domWidget;
                    } else {
                        console.warn("[VideoClipLoader] 当前 ComfyUI 环境不支持 addDOMWidget");
                    }

                    // 选中/取消选中瞬间立即重申并锁死高度，防止新版前端属性面板或选中重绘触发收缩
                    chainCallback(targetNode, "onSelected", function () {
                        lastDrawLayoutKey = "";
                        targetNode._updateViewportDimensions?.(true);
                        requestAnimationFrame(() => targetNode._updateViewportDimensions?.(true));
                    });
                    chainCallback(targetNode, "onDeselected", function () {
                        lastDrawLayoutKey = "";
                        targetNode._updateViewportDimensions?.(true);
                        requestAnimationFrame(() => targetNode._updateViewportDimensions?.(true));
                    });

                    // 监听节点拖拽缩放（对齐官方 LoadImage 行为）
                    const origOnResize = targetNode.onResize;
                    targetNode.onResize = function (size) {
                        if (!targetNode._vcl_programmatic_resize && Date.now() >= (targetNode._vcl_mode_switch_guard_until || 0)) {
                            targetNode._userHasCustomResized = true;
                            targetNode._vcl_restore_preview_h_on_draw = null;
                            targetNode._vcl_pending_preview_h = null;
                        }
                        lastDrawLayoutKey = "";
                        if (origOnResize) {
                            origOnResize.apply(this, arguments);
                        }
                        targetNode._updateViewportDimensions?.(true);
                        targetNode._updateNodeCropUI?.();
                    };
                }

                function bindNodeWidgetsAndCallbacks(node) {
                    // 清理旧版残留控件
                    ["scale_strategy", "裁切起点x", "裁切起点y", "裁切长度x", "裁切长度y"].forEach(oldName => {
                        const oldW = node.widgets?.find(w => w.name === oldName);
                        if (oldW) {
                            const idx = node.widgets.indexOf(oldW);
                            if (idx !== -1) node.widgets.splice(idx, 1);
                        }
                    });

                    const wFps = findVclWidget(node, "fps");
                    if (wFps) {
                        wFps.label = "输出帧率 (0为原始)";
                        if (!wFps._vclBound) {
                            wFps._vclBound = true;
                            const origFpsCb = wFps.callback;
                            wFps.callback = function (v) {
                                if (origFpsCb) origFpsCb.apply(this, arguments);
                                node.handleFpsChange?.(v);
                            };
                        }
                    }

                    const wSizeMode = findVclWidget(node, "size_mode");
                    if (wSizeMode) {
                        wSizeMode.label = "尺寸控制模式";
                        if (!wSizeMode._vclBound) {
                            wSizeMode._vclBound = true;
                            const origModeCb = wSizeMode.callback;
                            wSizeMode.callback = function (v) {
                                node._capturePreviewHeightBeforeModeSwitch?.();
                                if (origModeCb) origModeCb.apply(this, arguments);
                                node.handleSizeModeChange?.(v);
                            };
                        }
                    }

                    const bindSubWidget = (name, labelText, onChangeFn) => {
                        const w = findVclWidget(node, name);
                        if (!w) return;
                        if (labelText) w.label = labelText;
                        if (!w._vclBound) {
                            w._vclBound = true;
                            const origCb = w.callback;
                            w.callback = function (v) {
                                if (origCb) origCb.apply(this, arguments);
                                onChangeFn(v);
                            };
                        }
                    };

                    bindSubWidget("width", "输出宽", () => node.handleOutputResolutionChange?.({ source: "width" }));
                    bindSubWidget("height", "输出高", () => node.handleOutputResolutionChange?.({ source: "height" }));
                    bindSubWidget("crop_ratio_w", "裁切比例宽", () => node.handleOutputResolutionChange?.({ source: "crop_ratio_w" }));
                    bindSubWidget("crop_ratio_h", "裁切比例高", () => node.handleOutputResolutionChange?.({ source: "crop_ratio_h" }));
                    bindSubWidget("output_multiple", "输出边长倍数", () => node.handleOutputResolutionChange?.({ source: "output_multiple" }));
                    bindSubWidget("output_megapixels", "输出百万像素", () => node.handleOutputResolutionChange?.({ source: "output_megapixels" }));
                    bindSubWidget("align_mode", "对齐方式", () => node.handleOutputResolutionChange?.({ source: "align_mode" }));

                    const pathWidget = findVclWidget(node, "video_path");
                    if (pathWidget && !pathWidget._vclBound) {
                        pathWidget._vclBound = true;
                        const origPathCb = pathWidget.callback;
                        pathWidget.callback = function (v) {
                            if (origPathCb) origPathCb.apply(this, arguments);
                            node.loadFirstFrame?.();
                        };
                    }
                }

                chainCallback(nodeType.prototype, "onNodeCreated", function () {
                    const node = this;

                    // 1. 隐藏内部数据持久化文本框 clip_data
                    const clipWidget = node.widgets?.find(w => w.name === "clip_data");
                    if (clipWidget) {
                        clipWidget.type = "hidden";
                        clipWidget.computeSize = () => [0, -4];
                    }

                    // 2. 反向单向锁：拖动物理裁切框松手时计算最小公约数并回填裁切比例控件（不回弹裁切框）
                    node._syncRatioWidgetsFromCropBox = function () {
                        if (node._vcl_suppress_box_to_ratio) return;
                        const cfg = node._getClipDataConfig ? node._getClipDataConfig() : {};
                        const sizeMode = getVclSizeMode(node, cfg);
                        if (sizeMode === "输出尺寸为主") return;

                        const cwVal = Number(cfg.crop_w) || 0;
                        const chVal = Number(cfg.crop_h) || 0;
                        if (cwVal <= 0 || chVal <= 0) return;

                        const [rw, rh] = reduceAspectRatio(cwVal, chVal);
                        cfg.crop_ratio_w = rw;
                        cfg.crop_ratio_h = rh;

                        node._vcl_suppress_ratio_to_box = true;
                        try {
                            const rwW = findVclWidget(node, "crop_ratio_w");
                            const rhW = findVclWidget(node, "crop_ratio_h");
                            if (rwW) rwW.value = rw;
                            if (rhW) rhW.value = rh;
                            const cw = node.widgets?.find(w => w.name === "clip_data");
                            if (cw) cw.value = JSON.stringify(cfg);
                            node.syncCropWidgets?.();
                            node._onEditorResolutionUpdated?.({
                                size_mode: sizeMode,
                                crop_ratio_w: rw,
                                crop_ratio_h: rh,
                                crop_x: cfg.crop_x,
                                crop_y: cfg.crop_y,
                                crop_w: cfg.crop_w,
                                crop_h: cfg.crop_h,
                                fromCropBoxDrag: true
                            });
                        } finally {
                            node._vcl_suppress_ratio_to_box = false;
                        }
                    };

                    // 3. 模式切换联动（由面板 size_mode 下拉触发，或由编辑器同步调用）
                    node.handleSizeModeChange = function (newModeRaw, options = {}) {
                        const cfg = node._getClipDataConfig ? node._getClipDataConfig() : {};
                        const prevMode = cfg.size_mode || "输出尺寸为主";
                        const nextMode = (newModeRaw === "裁切框为主" || newModeRaw === "完全自由" || newModeRaw === "输出尺寸为主")
                            ? newModeRaw
                            : getVclSizeMode(node, cfg);

                        // 在旧子控件仍可读时保存其值
                        const oldW = findVclWidget(node, "width");
                        const oldH = findVclWidget(node, "height");
                        const oldRW = findVclWidget(node, "crop_ratio_w");
                        const oldRH = findVclWidget(node, "crop_ratio_h");
                        const oldMult = findVclWidget(node, "output_multiple");
                        const oldMp = findVclWidget(node, "output_megapixels");
                        const oldAlign = findVclWidget(node, "align_mode");
                        if (oldW) cfg.output_width = Math.max(0, Number(oldW.value) || 0);
                        if (oldH) cfg.output_height = Math.max(0, Number(oldH.value) || 0);
                        if (oldRW) cfg.crop_ratio_w = Math.max(1, Number(oldRW.value) || 1);
                        if (oldRH) cfg.crop_ratio_h = Math.max(1, Number(oldRH.value) || 1);
                        if (oldMult) cfg.output_multiple = Math.max(1, Number(oldMult.value) || 8);
                        if (oldMp) cfg.output_megapixels = Math.max(0.001, Number(oldMp.value) || 1.0);
                        if (oldAlign && oldAlign.value) cfg.align_mode = String(oldAlign.value);

                        // 如果是从“输出尺寸为主”首次切入自由裁切比例模式且当前已有有效裁切框，按当前裁切宽高简化出初始比例
                        if (
                            !options.skipAutoRatioFromCrop &&
                            prevMode === "输出尺寸为主" &&
                            nextMode !== "输出尺寸为主" &&
                            Number(cfg.crop_w) > 0 &&
                            Number(cfg.crop_h) > 0
                        ) {
                            const [rw, rh] = reduceAspectRatio(cfg.crop_w, cfg.crop_h);
                            cfg.crop_ratio_w = rw;
                            cfg.crop_ratio_h = rh;
                        }

                        cfg.size_mode = nextMode;
                        if (options.draftValues) {
                            Object.assign(cfg, options.draftValues);
                        }

                        const cw = node.widgets?.find(w => w.name === "clip_data");
                        if (cw) cw.value = JSON.stringify(cfg);

                        const applyRebindAndSync = () => {
                            bindNodeWidgetsAndCallbacks(node);
                            const latestCfg = node._getClipDataConfig ? node._getClipDataConfig() : cfg;
                            const syncValIfUnlinked = (name, val) => {
                                const inp = findVclInput(node, name);
                                if (inp && inp.link != null) return;
                                const w = findVclWidget(node, name);
                                if (w && val !== undefined) w.value = val;
                            };
                            syncValIfUnlinked("width", latestCfg.output_width ?? 0);
                            syncValIfUnlinked("height", latestCfg.output_height ?? 0);
                            syncValIfUnlinked("crop_ratio_w", Math.max(1, Number(latestCfg.crop_ratio_w) || 1));
                            syncValIfUnlinked("crop_ratio_h", Math.max(1, Number(latestCfg.crop_ratio_h) || 1));
                            syncValIfUnlinked("output_multiple", Math.max(1, Number(latestCfg.output_multiple) || 8));
                            syncValIfUnlinked("output_megapixels", Math.max(0.001, Number(latestCfg.output_megapixels) || 1.0));
                            syncValIfUnlinked("align_mode", latestCfg.align_mode || "最近");

                            node._resetPreviewLayoutForModeSwitch?.();
                            node.handleOutputResolutionChange?.({ source: "size_mode", expandToMax: false });
                            if (!node._vcl_internal_mode_sync && typeof node._onEditorResolutionUpdated === "function") {
                                node._onEditorResolutionUpdated({ size_mode: nextMode, ...latestCfg, fromModeSwitch: true });
                            }
                        };

                        applyRebindAndSync();
                        requestAnimationFrame(() => {
                            applyRebindAndSync();
                            setTimeout(applyRebindAndSync, 40);
                        });
                        if (node._vcl_clear_mode_switch_timer) {
                            clearTimeout(node._vcl_clear_mode_switch_timer);
                        }
                        node._vcl_clear_mode_switch_timer = setTimeout(() => {
                            node._vcl_pending_preview_h = null;
                            node._vcl_restore_preview_h_on_draw = null;
                            node._vcl_clear_mode_switch_timer = null;
                        }, 280);
                    };

                    node.setSizeModeFromEditor = function (nextMode, draftValues = {}) {
                        node._capturePreviewHeightBeforeModeSwitch?.();
                        const modeW = findVclWidget(node, "size_mode");
                        node._vcl_internal_mode_sync = true;
                        try {
                            if (modeW && modeW.value !== nextMode) {
                                modeW.value = nextMode;
                                if (typeof modeW.callback === "function") {
                                    modeW.callback(nextMode);
                                }
                            }
                            node.handleSizeModeChange?.(nextMode, { draftValues, skipAutoRatioFromCrop: true });
                        } finally {
                            setTimeout(() => {
                                node._vcl_internal_mode_sync = false;
                            }, 60);
                        }
                    };

                    // 4. 参数变更联动裁切框（正向单向锁：参数/新视频变更 -> 重算裁切框，绝不反向改写比例参数）
                    node.handleOutputResolutionChange = function (options = {}) {
                        if (node._vcl_suppress_ratio_to_box) return;
                        const cfg = node._getClipDataConfig ? node._getClipDataConfig() : {};
                        const sizeMode = getVclSizeMode(node, cfg);
                        cfg.size_mode = sizeMode;

                        const curWWidth = findVclWidget(node, "width");
                        const curWHeight = findVclWidget(node, "height");
                        const curWRW = findVclWidget(node, "crop_ratio_w");
                        const curWRH = findVclWidget(node, "crop_ratio_h");
                        const curWMult = findVclWidget(node, "output_multiple");
                        const curWMp = findVclWidget(node, "output_megapixels");
                        const curWAlign = findVclWidget(node, "align_mode");

                        const userW = curWWidth ? (Math.max(0, Number(curWWidth.value) || 0)) : (Number(cfg.output_width) || 0);
                        const userH = curWHeight ? (Math.max(0, Number(curWHeight.value) || 0)) : (Number(cfg.output_height) || 0);
                        const ratioW = curWRW ? Math.max(1, Math.round(Number(curWRW.value) || 1)) : Math.max(1, Number(cfg.crop_ratio_w) || 1);
                        const ratioH = curWRH ? Math.max(1, Math.round(Number(curWRH.value) || 1)) : Math.max(1, Number(cfg.crop_ratio_h) || 1);
                        const multiple = curWMult ? Math.max(1, Math.round(Number(curWMult.value) || 8)) : Math.max(1, Number(cfg.output_multiple) || 8);
                        const megapixels = curWMp ? Math.max(0.001, Number(curWMp.value) || 1.0) : Math.max(0.001, Number(cfg.output_megapixels) || 1.0);
                        const alignMode = curWAlign ? String(curWAlign.value || "最近") : String(cfg.align_mode || "最近");

                        cfg.output_width = userW;
                        cfg.output_height = userH;
                        cfg.crop_ratio_w = ratioW;
                        cfg.crop_ratio_h = ratioH;
                        cfg.output_multiple = multiple;
                        cfg.output_megapixels = megapixels;
                        cfg.align_mode = alignMode;

                        const source = options.source || "";
                        const onlyOutputFormulaChanged = (source === "output_multiple" || source === "output_megapixels" || source === "align_mode");
                        const inFreeModeOutputEdit = (sizeMode === "完全自由" && (source === "width" || source === "height"));

                        const origW = Number(cfg.originalWidth) || node._naturalWidth || 0;
                        const origH = Number(cfg.originalHeight) || node._naturalHeight || 0;

                        const cropOpSlot = findVclInput(node, "crop_op");
                        const hasUpstreamCropLink = Boolean(cropOpSlot && cropOpSlot.link != null);
                        const preserveUpstreamCrop = hasUpstreamCropLink && Number(cfg.crop_w) > 0 && Number(cfg.crop_h) > 0;

                        if (origW > 0 && origH > 0 && !onlyOutputFormulaChanged && !inFreeModeOutputEdit) {
                            cfg.originalWidth = origW;
                            cfg.originalHeight = origH;

                            const curW = (cfg.crop_w !== undefined && Number(cfg.crop_w) > 0) ? Number(cfg.crop_w) : 0;
                            const curH = (cfg.crop_h !== undefined && Number(cfg.crop_h) > 0) ? Number(cfg.crop_h) : 0;
                            const curX = Number(cfg.crop_x) || 0;
                            const curY = Number(cfg.crop_y) || 0;
                            const forceExpand = Boolean(options.expandToMax) || curW <= 0 || curH <= 0;

                            if (preserveUpstreamCrop) {
                                const clampedX = Math.max(0, Math.min(origW - 1, Math.round(curX)));
                                const clampedY = Math.max(0, Math.min(origH - 1, Math.round(curY)));
                                cfg.crop_x = clampedX;
                                cfg.crop_y = clampedY;
                                cfg.crop_w = Math.max(1, Math.min(origW - clampedX, Math.round(curW)));
                                cfg.crop_h = Math.max(1, Math.min(origH - clampedY, Math.round(curH)));
                            } else if (sizeMode === "输出尺寸为主") {
                                let ratio = origW / origH;
                                if (userW > 0 && userH > 0) ratio = userW / userH;
                                else if (userW > 0) ratio = userW / origH;
                                else if (userH > 0) ratio = origW / userH;

                                if (userW <= 0 && userH <= 0 && (curW <= 0 || (curW === origW && curH === origH))) {
                                    cfg.crop_x = 0;
                                    cfg.crop_y = 0;
                                    cfg.crop_w = origW;
                                    cfg.crop_h = origH;
                                } else {
                                    const fitted = fitCropBoxToRatio(curX, curY, curW > 0 ? curW : origW, curH > 0 ? curH : origH, origW, origH, ratio, forceExpand);
                                    cfg.crop_x = fitted.x;
                                    cfg.crop_y = fitted.y;
                                    cfg.crop_w = fitted.w;
                                    cfg.crop_h = fitted.h;
                                }
                            } else {
                                const ratio = ratioW / Math.max(1, ratioH);
                                const fitted = fitCropBoxToRatio(curX, curY, curW > 0 ? curW : origW, curH > 0 ? curH : origH, origW, origH, ratio, forceExpand);
                                cfg.crop_x = fitted.x;
                                cfg.crop_y = fitted.y;
                                cfg.crop_w = fitted.w;
                                cfg.crop_h = fitted.h;
                            }
                        }

                        const cw = node.widgets?.find(w => w.name === "clip_data");
                        if (cw) {
                            cw.value = JSON.stringify(cfg);
                        }
                        node.syncCropWidgets?.();
                    };

                    // 5. 多行只读参数展示卡片（输出尺寸为主/完全自由 展示 2 行，裁切框为主 额外展示第 3 行输出尺寸）
                    let wCropInfo = node.widgets?.find(w => w.name === "crop_info_display");
                    if (!wCropInfo) {
                        wCropInfo = node.addWidget("custom", "crop_info_display", "", () => { }, { serialize: false });
                    }
                    wCropInfo.label = "裁切参数 (仅参考)";
                    wCropInfo.computeSize = (width) => {
                        const mode = getVclSizeMode(node, node._peekClipDataConfig?.());
                        return [width || 280, mode === "裁切框为主" ? 72 : 52];
                    };
                    wCropInfo.mouse = () => false;
                    wCropInfo.crop_x = 0;
                    wCropInfo.crop_y = 0;
                    wCropInfo.crop_w = 0;
                    wCropInfo.crop_h = 0;
                    wCropInfo.draw = function (ctx, targetN, widget_width, y, widget_height) {
                        const margin = 10;
                        const w = (widget_width || targetN.size[0]) - margin * 2;
                        const cfg = targetN._peekClipDataConfig ? targetN._peekClipDataConfig() : (targetN._getClipDataConfig ? targetN._getClipDataConfig() : {});
                        const sizeMode = getVclSizeMode(targetN, cfg);

                        ctx.save();

                        // 第一行：裁切起点 (X, Y)
                        ctx.font = "11px monospace";
                        ctx.fillStyle = "#9ca3af";
                        ctx.textAlign = "left";
                        ctx.textBaseline = "middle";
                        ctx.fillText("📍 裁切起点 (X, Y):", margin + 8, y + 16);

                        ctx.font = "bold 11px monospace";
                        ctx.fillStyle = "#38bdf8";
                        ctx.textAlign = "right";
                        ctx.fillText(`${wCropInfo.crop_x ?? 0},  ${wCropInfo.crop_y ?? 0}`, margin + w - 8, y + 16);

                        // 第二行：裁切尺寸 (W, H)
                        ctx.font = "11px monospace";
                        ctx.fillStyle = "#9ca3af";
                        ctx.textAlign = "left";
                        ctx.fillText("📐 裁切尺寸 (W, H):", margin + 8, y + 36);

                        ctx.font = "bold 11px monospace";
                        ctx.fillStyle = "#34d399";
                        ctx.textAlign = "right";
                        ctx.fillText(`${wCropInfo.crop_w ?? 0} × ${wCropInfo.crop_h ?? 0}`, margin + w - 8, y + 36);

                        // 第三行（仅“裁切框为主”模式）：只读计算输出尺寸
                        if (sizeMode === "裁切框为主") {
                            const cropOpSlot = findVclInput(targetN, "crop_op");
                            const cwNum = Number(wCropInfo.crop_w) || 0;
                            const chNum = Number(wCropInfo.crop_h) || 0;
                            const useUpstreamCropDims = Boolean(cropOpSlot && cropOpSlot.link != null && cwNum > 0 && chNum > 0);
                            const rw = useUpstreamCropDims ? cwNum : Math.max(1, Number(findVclWidget(targetN, "crop_ratio_w")?.value ?? cfg.crop_ratio_w) || 1);
                            const rh = useUpstreamCropDims ? chNum : Math.max(1, Number(findVclWidget(targetN, "crop_ratio_h")?.value ?? cfg.crop_ratio_h) || 1);
                            const mult = Math.max(1, Number(findVclWidget(targetN, "output_multiple")?.value ?? cfg.output_multiple) || 8);
                            const mp = Math.max(0.001, Number(findVclWidget(targetN, "output_megapixels")?.value ?? cfg.output_megapixels) || 1.0);
                            const align = String(findVclWidget(targetN, "align_mode")?.value ?? cfg.align_mode ?? "最近");
                            const outSz = calcCropDrivenOutputSize(rw, rh, mult, mp, align);

                            ctx.font = "11px monospace";
                            ctx.fillStyle = "#9ca3af";
                            ctx.textAlign = "left";
                            ctx.fillText("🖥️ 输出尺寸 (W, H):", margin + 8, y + 56);

                            ctx.font = "bold 11px monospace";
                            ctx.fillStyle = "#c084fc";
                            ctx.textAlign = "right";
                            ctx.fillText(`${outSz.width} × ${outSz.height}`, margin + w - 8, y + 56);
                        }

                        ctx.restore();
                    };

                    node._applyUpstreamClipSync = function (syncData) {
                        if (!syncData || typeof syncData !== "object") return;
                        const cfg = node._getClipDataConfig ? node._getClipDataConfig() : {};

                        if (syncData.appliedRuleA !== undefined) cfg.appliedRuleA = Math.max(0, Number(syncData.appliedRuleA) || 0);
                        if (syncData.appliedRuleB !== undefined) cfg.appliedRuleB = Math.max(1, Number(syncData.appliedRuleB) || 1);
                        if (syncData.appliedSyncOverlap !== undefined) cfg.appliedSyncOverlap = Boolean(syncData.appliedSyncOverlap);
                        if (syncData.appliedCustomOverlapA !== undefined) cfg.appliedCustomOverlapA = Math.max(0, Number(syncData.appliedCustomOverlapA) || 0);
                        if (syncData.appliedCustomOverlapB !== undefined) cfg.appliedCustomOverlapB = Math.max(1, Number(syncData.appliedCustomOverlapB) || 1);
                        if (syncData.autoSegLength !== undefined) cfg.autoSegLength = Math.max(0, Number(syncData.autoSegLength) || 0);
                        if (syncData.autoSegOverlap !== undefined) cfg.autoSegOverlap = Math.max(0, Number(syncData.autoSegOverlap) || 0);
                        if (syncData.tailHandling !== undefined) cfg.tailHandling = String(syncData.tailHandling || "pad_up");
                        if (syncData.mergeShortTail !== undefined) cfg.mergeShortTail = Boolean(syncData.mergeShortTail);
                        if (syncData.mergeShotOverlap !== undefined) cfg.mergeShotOverlap = Math.max(0, Number(syncData.mergeShotOverlap) || 0);

                        if (Number(syncData.totalFrames) > 0) {
                            cfg.totalFrames = Math.max(1, Number(syncData.totalFrames));
                        }
                        if (syncData.video_path && syncData.video_path !== "无") {
                            cfg.video_path = String(syncData.video_path);
                        }
                        if (Number(syncData.originalWidth) > 0 && Number(syncData.originalHeight) > 0) {
                            cfg.originalWidth = Number(syncData.originalWidth);
                            cfg.originalHeight = Number(syncData.originalHeight);
                        }
                        if (Number(syncData.originalFps) > 0) {
                            cfg.originalFps = Number(syncData.originalFps);
                        }
                        if (Number(syncData.originalTotalFrames) > 0) {
                            cfg.originalTotalFrames = Number(syncData.originalTotalFrames);
                        }
                        if (Array.isArray(syncData.shots) && syncData.shots.length > 0) {
                            cfg.shots = JSON.parse(JSON.stringify(syncData.shots));
                        }
                        if (Array.isArray(syncData.rawSegments) && syncData.rawSegments.length > 0) {
                            cfg.rawSegments = JSON.parse(JSON.stringify(syncData.rawSegments));
                        }
                        if (Array.isArray(syncData.segments) && syncData.segments.length > 0) {
                            cfg.segments = JSON.parse(JSON.stringify(syncData.segments));
                        }

                        const cw = node.widgets?.find(w => w.name === "clip_data");
                        if (cw) cw.value = JSON.stringify(cfg);

                        node.syncCropWidgets?.({ refreshSegments: true });
                        if (typeof node._onEditorClipDataUpdated === "function") {
                            node._onEditorClipDataUpdated(syncData);
                        }
                    };

                    // 6. 定义从上游节点获取参数/分辨率/剪辑数据的通用方法（面板与编辑器共用，按当前模式自动检测开放端口连线）
                    node.fetchResolutionFromUpstream = async function () {
                        if (node._vcl_fetch_in_flight) return;

                        const sizeMode = getVclSizeMode(node, node._peekClipDataConfig?.());
                        const wSlot = findVclInput(node, "width");
                        const hSlot = findVclInput(node, "height");
                        const rwSlot = findVclInput(node, "crop_ratio_w");
                        const rhSlot = findVclInput(node, "crop_ratio_h");
                        const cropOpSlot = findVclInput(node, "crop_op");
                        const clipOpSlot = findVclInput(node, "clip_op");

                        let hasResOrRatioConn = false;
                        if (sizeMode === "输出尺寸为主") {
                            hasResOrRatioConn = Boolean((wSlot && wSlot.link != null) || (hSlot && hSlot.link != null));
                        } else if (sizeMode === "裁切框为主") {
                            hasResOrRatioConn = Boolean((rwSlot && rwSlot.link != null) || (rhSlot && rhSlot.link != null));
                        } else {
                            hasResOrRatioConn = Boolean(
                                (wSlot && wSlot.link != null) ||
                                (hSlot && hSlot.link != null) ||
                                (rwSlot && rwSlot.link != null) ||
                                (rhSlot && rhSlot.link != null)
                            );
                        }
                        const hasConn = hasResOrRatioConn || Boolean((cropOpSlot && cropOpSlot.link != null) || (clipOpSlot && clipOpSlot.link != null));

                        const panelBtn = node.widgets?.find(w => w.name === "fetch_res_btn" || w.name === "从上游节点获取分辨率");
                        const editorBtn = document.getElementById("vcl-btn-fetch-workflow");
                        const origPanelLabel = "从上游节点获取分辨率";
                        const origEditorLabel = "从上游节点获取";

                        const setButtonsState = (label, disabled) => {
                            if (panelBtn) {
                                panelBtn.label = label;
                                node.graph?.setDirtyCanvas(true, true);
                            }
                            if (editorBtn) {
                                editorBtn.textContent = label;
                                editorBtn.disabled = Boolean(disabled);
                            }
                        };

                        if (!hasConn) {
                            setButtonsState("⚠️ 未连接上游节点", false);
                            const notice = document.getElementById("vcl-preview-notice");
                            if (notice) {
                                notice.textContent = "未连接上游分辨率或比例节点";
                                setTimeout(() => {
                                    if (notice && notice.textContent === "未连接上游分辨率或比例节点") notice.textContent = "";
                                }, 2500);
                            }
                            setTimeout(() => {
                                if (panelBtn) panelBtn.label = origPanelLabel;
                                if (editorBtn) editorBtn.textContent = origEditorLabel;
                                node.graph?.setDirtyCanvas(true, true);
                            }, 2000);
                            return;
                        }

                        node._vcl_fetch_in_flight = true;
                        setButtonsState("⏳ 计算中...", true);

                        try {
                            const activeEl = document.activeElement;
                            if (activeEl && activeEl !== editorBtn && typeof activeEl.blur === "function") {
                                activeEl.blur();
                            }
                        } catch (e) { }
                        await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 35)));

                        const requestId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                        node._vcl_active_fetch_req_id = requestId;

                        const targetId = String(node.id);
                        const matchNodeId = (id) => {
                            if (id == null) return false;
                            const s = String(id);
                            return s === targetId || s.endsWith(`:${targetId}`);
                        };

                        let isCleanedUp = false;
                        let timeoutTimer = null;
                        let execGraceTimer = null;
                        let sentPromptId = null;
                        let pendingTask = null;

                        const cleanup = () => {
                            if (isCleanedUp) return;
                            isCleanedUp = true;
                            node._vcl_fetch_in_flight = false;
                            if (node._vcl_active_fetch_req_id === requestId) {
                                node._vcl_active_fetch_req_id = null;
                            }
                            if (node._vcl_abort_fetch === cleanup) {
                                node._vcl_abort_fetch = null;
                            }
                            if (timeoutTimer) {
                                clearTimeout(timeoutTimer);
                                timeoutTimer = null;
                            }
                            if (execGraceTimer) {
                                clearTimeout(execGraceTimer);
                                execGraceTimer = null;
                            }
                            if (pendingTask) {
                                const queue = getVclPendingQueue();
                                const idx = queue.indexOf(pendingTask);
                                if (idx !== -1) {
                                    queue.splice(idx, 1);
                                }
                                pendingTask = null;
                            }
                            if (typeof api !== "undefined" && api.removeEventListener) {
                                api.removeEventListener("video_clip_loader_params_update", paramsHandler);
                                api.removeEventListener("executed", executeHandler);
                                api.removeEventListener("execution_cached", executeHandler);
                                api.removeEventListener("execution_error", errorHandler);
                                api.removeEventListener("execution_interrupted", errorHandler);
                            }
                            setButtonsState(origPanelLabel, false);
                            if (editorBtn) editorBtn.textContent = origEditorLabel;
                        };
                        node._vcl_abort_fetch = cleanup;

                        const showFailureStatus = (msg) => {
                            cleanup();
                            setButtonsState(msg, false);
                            setTimeout(() => {
                                if (panelBtn) panelBtn.label = origPanelLabel;
                                if (editorBtn) editorBtn.textContent = origEditorLabel;
                                node.graph?.setDirtyCanvas(true, true);
                            }, 2500);
                        };

                        const paramsHandler = (e) => {
                            const detail = e.detail;
                            if (!detail) return;
                            const matchByReq = Boolean(detail.request_id && String(detail.request_id) === requestId);
                            const matchByNode = detail.node_id != null && matchNodeId(detail.node_id) && node._vcl_active_fetch_req_id === requestId;
                            if (!matchByReq && !matchByNode) return;

                            if (detail.request_id) {
                                node._vcl_last_handled_fetch_req_id = String(detail.request_id);
                            }
                            cleanup();

                            const cfg = node._getClipDataConfig ? node._getClipDataConfig() : {};
                            const activeMode = detail.size_mode || getVclSizeMode(node, cfg);
                            cfg.size_mode = activeMode;

                            const widthWidget = findVclWidget(node, "width");
                            const heightWidget = findVclWidget(node, "height");
                            const rwWidget = findVclWidget(node, "crop_ratio_w");
                            const rhWidget = findVclWidget(node, "crop_ratio_h");
                            const multWidget = findVclWidget(node, "output_multiple");
                            const mpWidget = findVclWidget(node, "output_megapixels");
                            const alignWidget = findVclWidget(node, "align_mode");

                            if (detail.width !== undefined) {
                                const newW = Math.max(0, Number(detail.width) || 0);
                                cfg.output_width = newW;
                                if (widthWidget) widthWidget.value = newW;
                            }
                            if (detail.height !== undefined) {
                                const newH = Math.max(0, Number(detail.height) || 0);
                                cfg.output_height = newH;
                                if (heightWidget) heightWidget.value = newH;
                            }
                            if (detail.crop_ratio_w !== undefined) {
                                const newRW = Math.max(1, Math.round(Number(detail.crop_ratio_w) || 1));
                                cfg.crop_ratio_w = newRW;
                                if (rwWidget) rwWidget.value = newRW;
                            }
                            if (detail.crop_ratio_h !== undefined) {
                                const newRH = Math.max(1, Math.round(Number(detail.crop_ratio_h) || 1));
                                cfg.crop_ratio_h = newRH;
                                if (rhWidget) rhWidget.value = newRH;
                            }
                            if (detail.output_multiple !== undefined) {
                                const newMult = Math.max(1, Math.round(Number(detail.output_multiple) || 8));
                                cfg.output_multiple = newMult;
                                if (multWidget) multWidget.value = newMult;
                            }
                            if (detail.output_megapixels !== undefined) {
                                const newMp = Math.max(0.001, Number(detail.output_megapixels) || 1.0);
                                cfg.output_megapixels = newMp;
                                if (mpWidget) mpWidget.value = newMp;
                            }
                            if (detail.align_mode !== undefined) {
                                const newAlign = String(detail.align_mode || "最近");
                                cfg.align_mode = newAlign;
                                if (alignWidget) alignWidget.value = newAlign;
                            }

                            const cw = node.widgets?.find(w => w.name === "clip_data");
                            if (cw) cw.value = JSON.stringify(cfg);

                            if (detail.has_upstream_clip && detail.clip_sync_data) {
                                node._applyUpstreamClipSync?.(detail.clip_sync_data);
                            }

                            if (detail.has_upstream_crop) {
                                const latestCfg = node._getClipDataConfig ? node._getClipDataConfig() : cfg;
                                latestCfg.crop_x = Number(detail.crop_x) || 0;
                                latestCfg.crop_y = Number(detail.crop_y) || 0;
                                latestCfg.crop_w = Number(detail.crop_w) || 0;
                                latestCfg.crop_h = Number(detail.crop_h) || 0;
                                if (cw) cw.value = JSON.stringify(latestCfg);
                                const ratioLinked = Boolean((rwSlot && rwSlot.link != null) || (rhSlot && rhSlot.link != null));
                                if (!ratioLinked && activeMode !== "输出尺寸为主" && latestCfg.crop_w > 0 && latestCfg.crop_h > 0) {
                                    node._syncRatioWidgetsFromCropBox?.();
                                } else {
                                    node.syncCropWidgets?.();
                                }
                                if (typeof node._onEditorCropUpdated === "function") {
                                    node._onEditorCropUpdated(latestCfg.crop_x, latestCfg.crop_y, latestCfg.crop_w, latestCfg.crop_h);
                                }
                            } else if (hasResOrRatioConn) {
                                node.handleOutputResolutionChange?.({ source: "upstream", expandToMax: true });
                            }

                            const syncedCfg = node._getClipDataConfig ? node._getClipDataConfig() : cfg;
                            if (typeof node._onEditorResolutionUpdated === "function") {
                                node._onEditorResolutionUpdated({
                                    ...detail,
                                    crop_x: syncedCfg.crop_x,
                                    crop_y: syncedCfg.crop_y,
                                    crop_w: syncedCfg.crop_w,
                                    crop_h: syncedCfg.crop_h,
                                    expandToMax: hasResOrRatioConn,
                                    fromNodeSync: true
                                });
                            }

                            setButtonsState("✅ 已获取上游参数", false);
                            if (editorBtn) editorBtn.textContent = "✅ 已获取";

                            const notice = document.getElementById("vcl-preview-notice");
                            if (notice) {
                                if (detail.has_upstream_clip && !hasResOrRatioConn && !detail.has_upstream_crop) {
                                    notice.textContent = `已获取上游剪辑数据 (${syncedCfg.segments?.length ?? 0} 段)`;
                                } else if (activeMode === "裁切框为主") {
                                    notice.textContent = `已获取上游比例: ${syncedCfg.crop_ratio_w}:${syncedCfg.crop_ratio_h} (输出 ${detail.computed_output_width ?? "--"}×${detail.computed_output_height ?? "--"})${detail.has_upstream_clip ? " | 已同步剪辑数据" : ""}`;
                                } else if (activeMode === "完全自由") {
                                    notice.textContent = `已获取上游参数: ${syncedCfg.output_width}×${syncedCfg.output_height} | ${syncedCfg.crop_ratio_w}:${syncedCfg.crop_ratio_h}${detail.has_upstream_clip ? " | 已同步剪辑数据" : ""}`;
                                } else {
                                    notice.textContent = `已获取上游分辨率: ${syncedCfg.output_width}×${syncedCfg.output_height}${detail.has_upstream_clip ? " | 已同步剪辑数据" : ""}`;
                                }
                                setTimeout(() => {
                                    if (notice && notice.textContent.startsWith("已获取上游")) notice.textContent = "";
                                }, 3000);
                            }

                            setTimeout(() => {
                                if (panelBtn) panelBtn.label = origPanelLabel;
                                if (editorBtn) editorBtn.textContent = origEditorLabel;
                                node.graph?.setDirtyCanvas(true, true);
                            }, 2000);
                        };

                        const executeHandler = (e) => {
                            const detail = e.detail;
                            if (!detail) return;
                            if (pendingTask && !pendingTask.dispatched) return;
                            if (sentPromptId && detail.prompt_id && String(detail.prompt_id) !== sentPromptId) return;

                            const matchedExec = (e.type === "executed" && (matchNodeId(detail.node) || matchNodeId(detail.display_node)));
                            const matchedCached = (e.type === "execution_cached" && Array.isArray(detail.nodes) && detail.nodes.some(matchNodeId));
                            if (matchedExec || matchedCached) {
                                if (!execGraceTimer) {
                                    execGraceTimer = setTimeout(() => {
                                        cleanup();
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
                            console.error("[VideoClipLoader] 工作流执行异常或中断:", detail);
                            showFailureStatus("❌ 计算失败");
                        };

                        if (typeof api !== "undefined" && api.addEventListener) {
                            api.addEventListener("video_clip_loader_params_update", paramsHandler);
                            api.addEventListener("executed", executeHandler);
                            api.addEventListener("execution_cached", executeHandler);
                            api.addEventListener("execution_error", errorHandler);
                            api.addEventListener("execution_interrupted", errorHandler);
                        }

                        timeoutTimer = setTimeout(() => {
                            console.warn("[VideoClipLoader] 从上游节点获取参数超时");
                            showFailureStatus("⚠️ 获取超时");
                        }, 30000);

                        try {
                            if (typeof app?.queuePrompt !== "function" || !ensureVclApiHook()) {
                                throw new Error("官方队列接口不可用");
                            }

                            const p = await app.graphToPrompt();
                            const oldOutput = p?.output || {};
                            const rawId = String(node.id);
                            const targetKey = oldOutput[rawId]
                                ? rawId
                                : Object.keys(oldOutput).find((k) => k === rawId || k.endsWith(`:${rawId}`));

                            if (!targetKey) {
                                throw new Error("未在当前工作流中找到目标节点");
                            }

                            pendingTask = {
                                targetKey,
                                requestId,
                                consumed: false,
                                dispatched: false,
                                onSubmitted: (resJson) => {
                                    if (resJson?.prompt_id) {
                                        sentPromptId = String(resJson.prompt_id);
                                    }
                                    if (resJson?.node_errors && Object.keys(resJson.node_errors).length > 0) {
                                        console.error("[VideoClipLoader] 节点校验错误:", resJson.node_errors);
                                        showFailureStatus("❌ 参数校验失败");
                                    }
                                },
                                onError: (err) => {
                                    console.error("[VideoClipLoader] 从上游节点获取失败:", err);
                                    showFailureStatus("❌ 触发失败");
                                },
                            };
                            getVclPendingQueue().push(pendingTask);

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

                            if (!isCleanedUp && pendingTask && !pendingTask.dispatched && !queuedAccepted && !ok) {
                                throw new Error("排队请求被前端拦截或未入队");
                            }
                        } catch (e) {
                            console.error("[VideoClipLoader] 从上游节点获取失败:", e);
                            showFailureStatus("❌ 触发失败");
                        }
                    };

                    // 7. 添加“从上游节点获取分辨率”按钮
                    let fetchResBtn = node.widgets?.find(w => w.name === "fetch_res_btn" || w.name === "从上游节点获取分辨率");
                    if (!fetchResBtn) {
                        fetchResBtn = node.addWidget("button", "从上游节点获取分辨率", "fetch_res_btn", () => {
                            node.fetchResolutionFromUpstream?.();
                        });
                    }

                    // 8. 添加“🎬 打开剪辑编辑器”主操作按钮
                    let openBtn = node.widgets?.find(w => w.name === "open");
                    if (!openBtn) {
                        openBtn = node.addWidget("button", "🎬 打开剪辑编辑器", "open", () => {
                            openVideoClipEditor(node);
                        });
                    }

                    node._getClipDataConfig = function () {
                        let cfg = getDefaultClipConfig();
                        try {
                            const cw = node.widgets?.find(w => w.name === "clip_data");
                            if (cw?.value && cw.value.trim() && cw.value.trim() !== "{}") {
                                const parsed = JSON.parse(cw.value);
                                cfg = Object.assign(cfg, parsed);
                            }
                        } catch (e) { }
                        const pathWidget = node.widgets?.find(w => w.name === "video_path");
                        if (pathWidget?.value && pathWidget.value !== "无" && !cfg.video_path) {
                            cfg.video_path = pathWidget.value;
                        }
                        return cfg;
                    };

                    node._peekClipDataConfig = function () {
                        const cw = node.widgets?.find(w => w.name === "clip_data");
                        const rawVal = cw?.value || "";
                        const pathWidget = node.widgets?.find(w => w.name === "video_path");
                        const pathVal = pathWidget?.value || "";
                        if (
                            node._vcl_cached_cfg &&
                            node._vcl_cached_cfg_raw === rawVal &&
                            node._vcl_cached_cfg_path === pathVal
                        ) {
                            return node._vcl_cached_cfg;
                        }
                        const cfg = node._getClipDataConfig();
                        node._vcl_cached_cfg = cfg;
                        node._vcl_cached_cfg_raw = rawVal;
                        node._vcl_cached_cfg_path = pathVal;
                        return cfg;
                    };

                    node.applyAutoSegmentation = function (targetFpsInput, options = {}) {
                        const cfg = node._getClipDataConfig();
                        const origFps = Number(cfg.originalFps) || 30.0;
                        const origTotal = Number(cfg.originalTotalFrames) || 0;
                        if (origTotal <= 0) return cfg;

                        let targetFps = targetFpsInput !== undefined ? Number(targetFpsInput) : (Number(cfg.currentFps) || origFps);
                        if (targetFps <= 0) targetFps = origFps;

                        const oldFps = Number(cfg.currentFps) || origFps;
                        const newTotal = Math.max(1, Math.round(origTotal * (targetFps / origFps)));

                        // 1. 镜头按比例重映射
                        let baseShots = (Array.isArray(cfg.shots) && cfg.shots.length > 0)
                            ? cfg.shots
                            : [{ id: 0, start: 0, end: origTotal - 1, enabled: true }];

                        const sortedShots = [...baseShots].sort((a, b) => a.start - b.start);
                        const remappedShots = sortedShots.map((shot, idx) => {
                            const isFirst = idx === 0;
                            const isLast = idx === sortedShots.length - 1;
                            const newStart = isFirst ? 0 : Math.max(0, Math.min(newTotal - 1, Math.round(shot.start * (targetFps / oldFps))));
                            let newEnd;
                            if (isLast) {
                                newEnd = newTotal - 1;
                            } else if (shot.end !== undefined) {
                                newEnd = Math.max(newStart, Math.min(newTotal - 1, Math.round(shot.end * (targetFps / oldFps))));
                            }
                            return { ...shot, start: newStart, end: newEnd };
                        });

                        for (let i = 0; i < remappedShots.length - 1; i++) {
                            const cur = remappedShots[i];
                            const next = remappedShots[i + 1];
                            if (cur.end === undefined || cur.end >= next.start) {
                                cur.end = Math.max(cur.start, next.start - 1);
                            }
                        }
                        if (remappedShots.length > 0) {
                            remappedShots[remappedShots.length - 1].end = newTotal - 1;
                        }

                        // 2. 分段切分判断
                        const autoLen = Number(cfg.autoSegLength) || 0;
                        const autoOv = Number(cfg.autoSegOverlap) || 0;
                        const rA = Math.max(0, Number(cfg.appliedRuleA) || 0);
                        const rB = Math.max(1, Number(cfg.appliedRuleB) || 1);
                        const tailMode = cfg.tailHandling || "pad_up";
                        const mergeTail = Boolean(cfg.mergeShortTail);
                        const skipAutoSplit = Boolean(options && options.skipAutoSplit);

                        const newRaw = [];
                        let segIdCounter = 1;

                        if (skipAutoSplit || autoLen <= 0) {
                            // 未启用切换新视频自动分段或规则为 0 时：保持每个镜头作为一个完整单分段
                            remappedShots.forEach((shot) => {
                                const shotLen = Math.max(1, shot.end - shot.start + 1);
                                newRaw.push({
                                    id: segIdCounter++,
                                    start: shot.start,
                                    offset: 0,
                                    length: shotLen,
                                    enabled: shot.enabled !== false,
                                    text: ""
                                });
                            });
                        } else {
                            const effA = cfg.appliedSyncOverlap ? rA : Math.max(0, Number(cfg.appliedCustomOverlapA) || 0);
                            const effB = cfg.appliedSyncOverlap ? rB : Math.max(1, Number(cfg.appliedCustomOverlapB) || 1);
                            const snappedLen = Math.max(1, snapLengthToRule(autoLen, rA, rB));
                            const snappedOv = Math.max(0, Math.min(snappedLen - 1, snapToRuleValue(autoOv, effA, effB, 0)));
                            const netStep = Math.max(1, snappedLen - snappedOv);
                            const minSegLen = rA > 0 ? rA : rB;

                            remappedShots.forEach((shot) => {
                                if (shot.enabled === false) return;
                                const shotStart = shot.start;
                                const shotEnd = shot.end;
                                const shotTotalFrames = shotEnd - shotStart + 1;
                                if (shotTotalFrames <= 0) return;

                                if (shotTotalFrames <= snappedLen) {
                                    newRaw.push({
                                        id: segIdCounter++,
                                        start: shotStart,
                                        offset: 0,
                                        length: shotTotalFrames,
                                        enabled: true,
                                        text: ""
                                    });
                                } else {
                                    newRaw.push({
                                        id: segIdCounter++,
                                        start: shotStart,
                                        offset: 0,
                                        length: snappedLen,
                                        enabled: true,
                                        text: ""
                                    });

                                    let curValidStart = shotStart + snappedLen;
                                    let loopSafety = 0;

                                    while (curValidStart <= shotEnd) {
                                        if (++loopSafety > 10000) {
                                            console.warn("[VideoClipLoader] 触发面板分段切分熔断保护");
                                            break;
                                        }
                                        const remainingNewFrames = shotEnd - curValidStart + 1;

                                        if (remainingNewFrames >= netStep) {
                                            newRaw.push({
                                                id: segIdCounter++,
                                                start: curValidStart,
                                                offset: snappedOv,
                                                length: snappedLen,
                                                enabled: true,
                                                text: ""
                                            });
                                            curValidStart += netStep;
                                        } else {
                                            const tailPhysicalLen = snappedOv + remainingNewFrames;

                                            if (mergeTail && tailPhysicalLen < minSegLen && newRaw.length > 0) {
                                                const prevSeg = newRaw[newRaw.length - 1];
                                                const prevActualStart = prevSeg.start - prevSeg.offset;
                                                prevSeg.length = snapLengthToRule(shotEnd - prevActualStart + 1, rA, rB);
                                            } else if (tailMode === "pad_up") {
                                                const paddedLen = snapLengthToRule(tailPhysicalLen, rA, rB, minSegLen);
                                                newRaw.push({
                                                    id: segIdCounter++,
                                                    start: curValidStart,
                                                    offset: snappedOv,
                                                    length: paddedLen,
                                                    enabled: true,
                                                    text: ""
                                                });
                                            } else {
                                                newRaw.push({
                                                    id: segIdCounter++,
                                                    start: curValidStart,
                                                    offset: snappedOv,
                                                    length: tailPhysicalLen,
                                                    enabled: true,
                                                    text: ""
                                                });
                                            }
                                            break;
                                        }
                                    }
                                }
                            });
                        }

                        const oldTexts = Array.isArray(cfg.rawSegments) ? cfg.rawSegments.map(s => (s && s.text !== undefined && s.text !== null) ? String(s.text) : "") : [];
                        newRaw.forEach((seg, idx) => {
                            if (idx < oldTexts.length && oldTexts[idx] !== "") {
                                seg.text = oldTexts[idx];
                            }
                        });

                        const derivedForCfg = deriveShotsFromList(remappedShots, newTotal);
                        cfg.shots = derivedForCfg;
                        cfg.rawSegments = newRaw;
                        cfg.segments = computeSegmentsFromState(derivedForCfg, newRaw, rA, rB, tailMode);
                        cfg.currentFps = targetFps;
                        cfg.totalFrames = newTotal;

                        const cw = node.widgets?.find(w => w.name === "clip_data");
                        if (cw) cw.value = JSON.stringify(cfg);

                        node.syncCropWidgets?.();

                        if (typeof node._onEditorFpsUpdated === "function") {
                            node._onEditorFpsUpdated(targetFps, newTotal, remappedShots, newRaw);
                        }
                        return cfg;
                    };

                    let fpsDebounceTimer = null;
                    node.handleFpsChange = function (newFpsVal) {
                        const v = Number(newFpsVal) || 0;
                        const cfg = node._peekClipDataConfig();
                        const origFps = Number(cfg.originalFps) || 30.0;
                        const targetFps = (v > 0) ? v : origFps;
                        if (node._lastHandledFps === targetFps) return;
                        if (fpsDebounceTimer) clearTimeout(fpsDebounceTimer);
                        fpsDebounceTimer = setTimeout(() => {
                            node._lastHandledFps = targetFps;
                            node.applyAutoSegmentation?.(targetFps);
                        }, 50);
                    };

                    node.syncCropWidgets = function (options = {}) {
                        const cfg = node._peekClipDataConfig ? node._peekClipDataConfig() : node._getClipDataConfig();
                        const cx = cfg.crop_x !== undefined ? cfg.crop_x : 0;
                        const cy = cfg.crop_y !== undefined ? cfg.crop_y : 0;
                        const cwVal = cfg.crop_w !== undefined ? cfg.crop_w : 0;
                        const chVal = cfg.crop_h !== undefined ? cfg.crop_h : 0;
                        if (wCropInfo) {
                            wCropInfo.crop_x = cx;
                            wCropInfo.crop_y = cy;
                            wCropInfo.crop_w = cwVal;
                            wCropInfo.crop_h = chVal;
                            wCropInfo.value = `起点: ${cx}, ${cy} | 尺寸: ${cwVal}×${chVal}`;
                        }
                        node._updateNodeCropUI?.();
                        if (options.refreshSegments !== false) {
                            node._refreshNodePreviewSegments?.();
                        }
                        node.graph?.setDirtyCanvas(true, true);
                    };

                    setupCropPreviewDOMWidget(node);
                    bindNodeWidgetsAndCallbacks(node);

                    node.syncCropWidgets();
                    node.loadFirstFrame?.();

                    // 8. 规范化节点初始外观尺寸（容纳全部参数与首帧裁切/视频预览）
                    setTimeout(() => {
                        node.size[0] = Math.max(node.size[0], 280);
                        node.size[1] = Math.max(node.size[1], 540);
                        node._updateViewportDimensions?.();
                        node._updateNodeCropUI?.();
                        node.graph?.setDirtyCanvas(true, true);
                    }, 50);

                    // 9. 支持直接将视频文件拖拽到画布节点上自动上传与切换 (对齐官方 LoadImage 与 VHS)
                    node.onDragOver = function (e) {
                        if (e?.dataTransfer?.types?.includes("Files")) {
                            return true;
                        }
                        return false;
                    };

                    node.onDragDrop = async function (e) {
                        if (!e?.dataTransfer?.files || e.dataTransfer.files.length === 0) {
                            return false;
                        }
                        const file = e.dataTransfer.files[0];
                        const validExts = [".mp4", ".mov", ".mkv", ".webm", ".avi", ".flv", ".wmv", ".m4v", ".gif", ".ts"];
                        const ext = file.name ? ("." + file.name.split(".").pop().toLowerCase()) : "";
                        const isVideo = validExts.includes(ext) || (file.type && file.type.startsWith("video/"));
                        if (!isVideo) {
                            console.warn("[VideoClipLoader] 拖拽的文件不是受支持的视频格式:", file.name);
                            return false;
                        }

                        const openBtn = node.widgets?.find(w => w.name === "open");
                        const origLabel = openBtn?.label || openBtn?.name || "🎬 打开剪辑编辑器";

                        try {
                            if (openBtn) {
                                openBtn.label = "⏳ 正在上传视频 0%...";
                                node.setDirtyCanvas?.(true, true);
                            }

                            const uploadedName = await uploadVideoFile(file, (p) => {
                                if (openBtn) {
                                    openBtn.label = `⏳ 正在上传视频 ${Math.round(p * 100)}%...`;
                                    node.setDirtyCanvas?.(true, true);
                                }
                            });

                            const pathWidget = node.widgets?.find(w => w.name === "video_path");
                            if (pathWidget && uploadedName) {
                                pathWidget.options = pathWidget.options || {};
                                pathWidget.options.values = pathWidget.options.values || [];
                                if (!pathWidget.options.values.includes(uploadedName)) {
                                    pathWidget.options.values.push(uploadedName);
                                }
                                pathWidget.value = uploadedName;
                                node._vcl_force_reload_video = true;
                                if (pathWidget.callback) {
                                    pathWidget.callback(uploadedName);
                                } else {
                                    node.loadFirstFrame?.();
                                }
                            }

                            if (openBtn) {
                                openBtn.label = "✅ 视频上传并应用成功!";
                                node.setDirtyCanvas?.(true, true);
                                setTimeout(() => {
                                    openBtn.label = origLabel;
                                    node.setDirtyCanvas?.(true, true);
                                }, 2000);
                            }
                            node.graph?.setDirtyCanvas?.(true, true);
                            return true;
                        } catch (err) {
                            console.error("[VideoClipLoader] 拖拽上传视频失败:", err);
                            if (openBtn) {
                                openBtn.label = "❌ 上传失败";
                                node.setDirtyCanvas?.(true, true);
                                setTimeout(() => {
                                    openBtn.label = origLabel;
                                    node.setDirtyCanvas?.(true, true);
                                }, 2500);
                            }
                        }
                    };

                    // 10. 监听上游串联裁切与剪辑数据更新（运行到该节点时强制写回并同步面板与编辑器）
                    if (typeof api !== "undefined" && api.addEventListener) {
                        const onUpstreamCropExecutionUpdate = (e) => {
                            const detail = e.detail;
                            if (!detail || detail.node_id == null) return;
                            const dId = String(detail.node_id);
                            const nId = String(node.id);
                            if (dId !== nId && !dId.endsWith(`:${nId}`)) return;
                            if (detail.request_id && String(detail.request_id) === node._vcl_last_handled_fetch_req_id) return;
                            if (detail.has_upstream_clip && detail.clip_sync_data) {
                                node._applyUpstreamClipSync?.(detail.clip_sync_data);
                            }
                            if (detail.has_upstream_crop) {
                                let cfg = node._getClipDataConfig();
                                cfg.crop_x = Number(detail.crop_x) || 0;
                                cfg.crop_y = Number(detail.crop_y) || 0;
                                cfg.crop_w = Number(detail.crop_w) || 0;
                                cfg.crop_h = Number(detail.crop_h) || 0;
                                const cw = node.widgets?.find(w => w.name === "clip_data");
                                if (cw) cw.value = JSON.stringify(cfg);

                                const activeMode = getVclSizeMode(node, cfg);
                                const rwSlot = findVclInput(node, "crop_ratio_w");
                                const rhSlot = findVclInput(node, "crop_ratio_h");
                                const ratioLinked = Boolean((rwSlot && rwSlot.link != null) || (rhSlot && rhSlot.link != null));
                                if (!ratioLinked && activeMode !== "输出尺寸为主" && cfg.crop_w > 0 && cfg.crop_h > 0) {
                                    node._syncRatioWidgetsFromCropBox?.();
                                } else {
                                    node.syncCropWidgets?.();
                                }
                                if (typeof node._onEditorCropUpdated === "function") {
                                    node._onEditorCropUpdated(cfg.crop_x, cfg.crop_y, cfg.crop_w, cfg.crop_h);
                                }
                            }
                        };
                        api.addEventListener("video_clip_loader_params_update", onUpstreamCropExecutionUpdate);
                        const origOnRemoved = node.onRemoved;
                        node.onRemoved = function () {
                            if (origOnRemoved) origOnRemoved.apply(this, arguments);
                            node._vcl_abort_fetch?.();
                            node._destroyNodePanelPreview?.();
                            if (typeof api !== "undefined" && api.removeEventListener) {
                                api.removeEventListener("video_clip_loader_params_update", onUpstreamCropExecutionUpdate);
                            }
                        };
                    } else {
                        const origOnRemovedNoApi = node.onRemoved;
                        node.onRemoved = function () {
                            if (origOnRemovedNoApi) origOnRemovedNoApi.apply(this, arguments);
                            node._destroyNodePanelPreview?.();
                        };
                    }
                });

                chainCallback(nodeType.prototype, "onConfigure", function () {
                    const node = this;
                    bindNodeWidgetsAndCallbacks(node);
                    setupCropPreviewDOMWidget(node);
                    node.syncCropWidgets?.();
                    node.loadFirstFrame?.();
                    setTimeout(() => {
                        bindNodeWidgetsAndCallbacks(node);
                        node._resetPreviewLayoutForModeSwitch?.();
                        node.syncCropWidgets?.();
                        node.graph?.setDirtyCanvas(true, true);
                    }, 60);
                });
            } catch (err) {
                console.error("[VideoClipLoader] 初始化节点原型回调失败:", err);
            }
        }
    }
});

