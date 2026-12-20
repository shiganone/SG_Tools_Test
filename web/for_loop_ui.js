import { app } from "../../scripts/app.js";

const MAX_LOOP_VALUES = 20;
const START_NODE_NAME = "ToolsTestForLoopStart";
const END_NODE_NAME = "ToolsTestForLoopEnd";

function clampValueCount(raw) {
    const num = Math.round(Number(raw));
    if (!Number.isFinite(num)) return 0;
    return Math.max(0, Math.min(MAX_LOOP_VALUES, num));
}

function getManagedSlots(list, pattern) {
    const result = [];
    if (!Array.isArray(list)) return result;
    for (let i = 0; i < list.length; i++) {
        const slot = list[i];
        if (!slot || typeof slot.name !== "string") continue;
        const m = pattern.exec(slot.name);
        if (m) {
            result.push({ index: i, num: Number(m[1]), name: slot.name });
        }
    }
    return result;
}

function syncSlots(node, isInput, prefix, targetCount) {
    const pattern = new RegExp(`^${prefix}_(\\d+)$`);
    const listProp = isInput ? "inputs" : "outputs";

    // 1. 从高索引向低索引移除超出 targetCount 的受管端口
    let existing = getManagedSlots(node[listProp], pattern);
    const toRemove = existing
        .filter((item) => item.num > targetCount)
        .sort((a, b) => b.index - a.index);

    for (const item of toRemove) {
        if (isInput) {
            node.removeInput(item.index);
        } else {
            node.removeOutput(item.index);
        }
    }

    // 2. 按顺序补齐缺失的 1..targetCount 端口（确保输出索引顺序与后端 RETURN_TYPES 严格一致）
    existing = getManagedSlots(node[listProp], pattern);
    const presentNums = new Set(existing.map((item) => item.num));
    for (let n = 1; n <= targetCount; n++) {
        if (!presentNums.has(n)) {
            const slotName = `${prefix}_${n}`;
            if (isInput) {
                node.addInput(slotName, "*");
            } else {
                node.addOutput(slotName, "*");
            }
        }
    }
}

function applyLoopValueCount(node, isStart) {
    if (!node) return;
    const countWidget = node.widgets?.find((w) => w.name === "value_count");
    const targetCount = clampValueCount(countWidget ? countWidget.value : 1);
    if (countWidget && countWidget.value !== targetCount) {
        countWidget.value = targetCount;
    }

    if (isStart) {
        // 开始节点：输入保留 start_index/end_index/step/value_count，受管端口为 initial_value_1..N；
        // 输出保留 flow(0) 和 index(1)，index 下方紧跟 value_1..N
        syncSlots(node, true, "initial_value", targetCount);
        syncSlots(node, false, "value", targetCount);
    } else {
        // 结束节点：输入保留 flow(0)，受管端口为 value_1..N；输出为 value_1..N
        syncSlots(node, true, "value", targetCount);
        syncSlots(node, false, "value", targetCount);
    }

    if (typeof node.computeSize === "function" && typeof node.setSize === "function") {
        const minSize = node.computeSize();
        const nextW = Math.max(node.size?.[0] ?? 0, minSize[0]);
        node.setSize([nextW, minSize[1]]);
    }
    node.graph?.setDirtyCanvas(true, true);
}

app.registerExtension({
    name: "ToolsTest.ForLoop",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        const isStart = nodeData.name === START_NODE_NAME;
        const isEnd = nodeData.name === END_NODE_NAME;
        if (!isStart && !isEnd) return;

        const origOnNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const res = origOnNodeCreated ? origOnNodeCreated.apply(this, arguments) : undefined;

            // 仅通过按钮手动触发增减端口，不在 onConnectionsChange / onConfigure 中修改端口结构，
            // 彻底避免工作流重载时的前端动态端口崩溃。
            const existingBtn = this.widgets?.find((w) => w.name === "更新接口");
            if (!existingBtn && typeof this.addWidget === "function") {
                const btn = this.addWidget("button", "更新接口", "update_ports", () => {
                    applyLoopValueCount(this, isStart);
                });
                if (btn) {
                    btn.serialize = false;
                }
            }

            // 同步初始化默认端口数（新建节点生效；加载工作流时随后会被 onConfigure 原样覆盖）
            applyLoopValueCount(this, isStart);
            return res;
        };
    },
});
