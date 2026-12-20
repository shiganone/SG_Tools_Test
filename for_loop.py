from comfy_execution.graph_utils import GraphBuilder, is_link

try:
    from server import PromptServer
except Exception:
    PromptServer = None


class AnyType(str):
    def __ne__(self, __value: object) -> bool:
        return False


any_type = AnyType("*")
MAX_LOOP_VALUES = 20


def _send_loop_progress(current_index: int, start_index: int, end_index: int, step: int, unique_id, dynprompt):
    if PromptServer is None or getattr(PromptServer, "instance", None) is None:
        return
    try:
        total = max(0, len(range(int(start_index), int(end_index), int(step))))
        pos = ((int(current_index) - int(start_index)) // int(step)) + 1
        display_id = dynprompt.get_display_node_id(str(unique_id)) if dynprompt is not None and unique_id is not None else str(unique_id)
        PromptServer.instance.send_progress_text(
            f"循环进度: {pos} / {total} (index={current_index})",
            display_id,
        )
    except Exception:
        pass


def _collect_loop_body(dynprompt, start_id: str, end_id: str) -> set[str]:
    """收集位于 start_id 下游、end_id 之前的全部循环体节点 ID。"""
    all_ids = {str(nid) for nid in dynprompt.all_node_ids()}
    children: dict[str, set[str]] = {nid: set() for nid in all_ids}

    for nid in all_ids:
        node = dynprompt.get_node(nid)
        for val in node.get("inputs", {}).values():
            if is_link(val):
                src_id = str(val[0])
                if src_id in children:
                    children[src_id].add(nid)

    body: set[str] = set()
    stack = list(children.get(start_id, ()))
    while stack:
        nid = stack.pop()
        if nid == end_id or nid == start_id or nid in body:
            continue
        body.add(nid)
        stack.extend(children.get(nid, ()))
    return body


def _make_optional_inputs(prefix: str, tooltip_prefix: str) -> dict:
    return {
        f"{prefix}_{i}": (any_type, {"tooltip": f"{tooltip_prefix} {i}（可选）"})
        for i in range(1, MAX_LOOP_VALUES + 1)
    }


def _make_value_outputs() -> tuple[tuple, tuple]:
    return (
        (any_type,) * MAX_LOOP_VALUES,
        tuple(f"value_{i}" for i in range(1, MAX_LOOP_VALUES + 1)),
    )


_VALUE_RETURN_TYPES, _VALUE_RETURN_NAMES = _make_value_outputs()


class ToolsTestForLoopStart:
    """
    工具测试 For 循环开始节点。
    采用递归子图展开（配合 ToolsTestForLoopEnd），支持起始索引、结束索引（不含）、步长，
    并通过前端「value_count + 更新接口」按钮手动调整传递值端口数量，避免动态端口重载崩溃。
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "start_index": ("INT", {
                    "default": 0,
                    "min": -1000000,
                    "max": 1000000,
                    "step": 1,
                    "tooltip": "起始索引（包含此值）",
                }),
                "end_index": ("INT", {
                    "default": 4,
                    "min": -1000000,
                    "max": 1000000,
                    "step": 1,
                    "tooltip": "结束索引（不包含此值，例如 start=0、end=4、step=1 执行 0,1,2,3）",
                }),
                "step": ("INT", {
                    "default": 1,
                    "min": -1000000,
                    "max": 1000000,
                    "step": 1,
                    "tooltip": "步长（支持正数或负数，不能为 0）",
                }),
                "value_count": ("INT", {
                    "default": 1,
                    "min": 0,
                    "max": MAX_LOOP_VALUES,
                    "step": 1,
                    "tooltip": f"循环传递值接口数量（0~{MAX_LOOP_VALUES}），修改后点击「更新接口」按钮生效",
                }),
            },
            "optional": _make_optional_inputs("initial_value", "循环初始值"),
            "hidden": {
                "unique_id": "UNIQUE_ID",
                "dynprompt": "DYNPROMPT",
            },
        }

    RETURN_TYPES = ("FLOW_CONTROL", "INT") + _VALUE_RETURN_TYPES
    RETURN_NAMES = ("flow", "index") + _VALUE_RETURN_NAMES
    FUNCTION = "start_loop"
    CATEGORY = "工具测试"

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("NaN")

    def start_loop(self, start_index, end_index, step, value_count=1, unique_id=None, dynprompt=None, **kwargs):
        start_index = int(start_index)
        end_index = int(end_index)
        step = int(step)

        if step == 0:
            raise ValueError("For 循环步长 step 不能为 0。")

        if (step > 0 and start_index >= end_index) or (step < 0 and start_index <= end_index):
            raise ValueError(
                f"For 循环范围为空：start_index={start_index}, end_index={end_index}, step={step}（结束索引不含末尾）。"
            )

        _send_loop_progress(start_index, start_index, end_index, step, unique_id, dynprompt)

        flow_state = {
            "start_id": str(unique_id),
            "start_index": start_index,
            "end_index": end_index,
            "step": step,
            "current_index": start_index,
        }
        values = [kwargs.get(f"initial_value_{i}", None) for i in range(1, MAX_LOOP_VALUES + 1)]
        return tuple([flow_state, start_index] + values)


class ToolsTestForLoopStep:
    """内部辅助节点：供 ToolsTestForLoopEnd 递归展开下一轮迭代使用。"""

    DEV_ONLY = True

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "start_index": ("INT", {"default": 0, "min": -1000000, "max": 1000000, "step": 1}),
                "end_index": ("INT", {"default": 4, "min": -1000000, "max": 1000000, "step": 1}),
                "step": ("INT", {"default": 1, "min": -1000000, "max": 1000000, "step": 1}),
                "current_index": ("INT", {"default": 0, "min": -1000000, "max": 1000000, "step": 1}),
            },
            "optional": _make_optional_inputs("initial_value", "上一轮传递值"),
            "hidden": {
                "unique_id": "UNIQUE_ID",
                "dynprompt": "DYNPROMPT",
            },
        }

    RETURN_TYPES = ("FLOW_CONTROL", "INT") + _VALUE_RETURN_TYPES
    RETURN_NAMES = ("flow", "index") + _VALUE_RETURN_NAMES
    FUNCTION = "step_loop"
    CATEGORY = "工具测试/_internal"

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("NaN")

    def step_loop(self, start_index, end_index, step, current_index, unique_id=None, dynprompt=None, **kwargs):
        start_index = int(start_index)
        end_index = int(end_index)
        step = int(step)
        current_index = int(current_index)

        _send_loop_progress(current_index, start_index, end_index, step, unique_id, dynprompt)

        flow_state = {
            "start_id": str(unique_id),
            "start_index": start_index,
            "end_index": end_index,
            "step": step,
            "current_index": current_index,
        }
        values = [kwargs.get(f"initial_value_{i}", None) for i in range(1, MAX_LOOP_VALUES + 1)]
        return tuple([flow_state, current_index] + values)


class ToolsTestForLoopEnd:
    """
    工具测试 For 循环结束节点。
    每轮执行结束时检查下一轮索引是否仍在 [start_index, end_index) 范围内；
    若未结束，则用 GraphBuilder 复制循环体并递归展开下一轮迭代。
    """

    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "flow": ("FLOW_CONTROL", {
                    "tooltip": "连接自「For 循环开始」节点的 flow 输出",
                }),
                "value_count": ("INT", {
                    "default": 1,
                    "min": 0,
                    "max": MAX_LOOP_VALUES,
                    "step": 1,
                    "tooltip": f"循环传递值接口数量（0~{MAX_LOOP_VALUES}），修改后点击「更新接口」按钮生效",
                }),
            },
            "optional": _make_optional_inputs("value", "循环回传/输出值"),
            "hidden": {
                "unique_id": "UNIQUE_ID",
                "dynprompt": "DYNPROMPT",
            },
        }

    RETURN_TYPES = _VALUE_RETURN_TYPES
    RETURN_NAMES = _VALUE_RETURN_NAMES
    FUNCTION = "end_loop"
    CATEGORY = "工具测试"

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("NaN")

    def end_loop(self, flow, value_count=1, unique_id=None, dynprompt=None, **kwargs):
        if not isinstance(flow, dict) or "start_id" not in flow:
            raise ValueError("For 循环结束节点的 flow 输入无效，请连接「For 循环开始」节点的 flow 输出。")

        start_id = str(flow["start_id"])
        start_index = int(flow["start_index"])
        end_index = int(flow["end_index"])
        step = int(flow["step"])
        current_index = int(flow["current_index"])

        if step == 0:
            raise ValueError("For 循环步长 step 不能为 0。")

        next_index = current_index + step
        has_next = (next_index < end_index) if step > 0 else (next_index > end_index)

        if not has_next:
            return tuple(kwargs.get(f"value_{i}", None) for i in range(1, MAX_LOOP_VALUES + 1))

        if dynprompt is None:
            raise RuntimeError("无法获取动态图 dynprompt，当前 ComfyUI 环境不支持递归展开循环。")

        end_id = str(unique_id)
        body = _collect_loop_body(dynprompt, start_id, end_id)

        start_node_info = dynprompt.get_node(start_id)
        end_node_info = dynprompt.get_node(end_id)
        start_inputs = start_node_info.get("inputs", {})
        end_inputs = end_node_info.get("inputs", {})

        graph = GraphBuilder()

        next_step_inputs = {
            "start_index": start_index,
            "end_index": end_index,
            "step": step,
            "current_index": next_index,
        }
        for i in range(1, MAX_LOOP_VALUES + 1):
            end_key = f"value_{i}"
            start_key = f"initial_value_{i}"
            end_val = end_inputs.get(end_key)
            start_val = start_inputs.get(start_key)
            if is_link(end_val):
                next_step_inputs[start_key] = end_val
            elif is_link(start_val):
                next_step_inputs[start_key] = start_val

        next_step = graph.node("ToolsTestForLoopStep", "step", **next_step_inputs)
        next_step.set_override_display_id(dynprompt.get_display_node_id(start_id))

        copies = {}
        for node_id in sorted(body):
            original = dynprompt.get_node(node_id)
            copy = graph.node(original["class_type"], f"b_{node_id}")
            copy.set_override_display_id(dynprompt.get_display_node_id(node_id))
            copies[node_id] = copy

        def map_link(val):
            if not is_link(val):
                return val
            src_id = str(val[0])
            src_slot = val[1]
            if src_id == start_id:
                return next_step.out(src_slot)
            if src_id in copies:
                return copies[src_id].out(src_slot)
            return val

        for node_id, copy in copies.items():
            original = dynprompt.get_node(node_id)
            for inp_name, inp_val in original.get("inputs", {}).items():
                copy.set_input(inp_name, map_link(inp_val))

        next_end = graph.node("ToolsTestForLoopEnd", "end")
        next_end.set_override_display_id(dynprompt.get_display_node_id(end_id))
        next_end.set_input("flow", next_step.out(0))
        next_end.set_input("value_count", value_count)
        for i in range(1, MAX_LOOP_VALUES + 1):
            key = f"value_{i}"
            if key in end_inputs:
                next_end.set_input(key, map_link(end_inputs[key]))

        result_links = tuple(next_end.out(i) for i in range(MAX_LOOP_VALUES))
        return {
            "expand": graph.finalize(),
            "result": result_links,
        }
