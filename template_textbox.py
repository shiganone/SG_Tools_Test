import json
import os
import re

try:
    from aiohttp import web
    import server
    PromptServer = server.PromptServer
except Exception:
    web = None
    PromptServer = None


class AnyStringType(str):
    def __ne__(self, __value: object) -> bool:
        return False


any_string = AnyStringType("STRING")


class FlexibleOptionalInputType(dict):
    """允许接收前端动态增删的任意命名文本参数或连线。"""

    def __init__(self, type_, data=None):
        self.type_ = type_
        self.data = data or {}
        super().__init__(self.data)

    def __getitem__(self, key):
        if key in self.data:
            return self.data[key]
        return (self.type_,)

    def __contains__(self, key):
        return True


BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PRESETS_ROOT_DIR = os.path.join(BASE_DIR, "presets")
TEMPLATE_TEXTBOX_PRESETS_DIR = os.path.join(PRESETS_ROOT_DIR, "template_textbox")
os.makedirs(TEMPLATE_TEXTBOX_PRESETS_DIR, exist_ok=True)


def sanitize_preset_filename(name: str) -> str:
    if not isinstance(name, str):
        return ""
    cleaned = name.strip()
    cleaned = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", cleaned)
    cleaned = cleaned.strip(". ")
    if not cleaned or cleaned in (".", ".."):
        return ""
    return cleaned


if PromptServer is not None and hasattr(PromptServer, "instance") and PromptServer.instance is not None and web is not None:
    @PromptServer.instance.routes.get("/tools_test/template_textbox/preset/list")
    async def list_template_textbox_presets(request):
        os.makedirs(TEMPLATE_TEXTBOX_PRESETS_DIR, exist_ok=True)
        presets = []
        for file_name in sorted(os.listdir(TEMPLATE_TEXTBOX_PRESETS_DIR)):
            if not file_name.endswith(".json"):
                continue
            file_path = os.path.join(TEMPLATE_TEXTBOX_PRESETS_DIR, file_name)
            if not os.path.isfile(file_path):
                continue
            try:
                with open(file_path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                presets.append({
                    "name": file_name[:-5],
                    "filename": file_name,
                    "data": data,
                })
            except Exception as err:
                print(f"[Tools_Test] 读取模板文本框预设失败 ({file_name}): {err}")
        return web.json_response(presets)

    @PromptServer.instance.routes.post("/tools_test/template_textbox/preset/save")
    async def save_template_textbox_preset(request):
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)

        preset_name = body.get("name")
        preset_data = body.get("data")
        if not preset_name or preset_data is None:
            return web.json_response({"error": "Missing name or data"}, status=400)

        safe_name = sanitize_preset_filename(preset_name)
        if not safe_name:
            return web.json_response({"error": "Invalid preset name"}, status=400)

        os.makedirs(TEMPLATE_TEXTBOX_PRESETS_DIR, exist_ok=True)
        file_name = f"{safe_name}.json"
        file_path = os.path.join(TEMPLATE_TEXTBOX_PRESETS_DIR, file_name)
        try:
            with open(file_path, "w", encoding="utf-8") as f:
                json.dump(preset_data, f, indent=2, ensure_ascii=False)
            return web.json_response({"success": True, "name": safe_name, "filename": file_name})
        except Exception as err:
            return web.json_response({"error": str(err)}, status=500)

    @PromptServer.instance.routes.post("/tools_test/template_textbox/preset/delete")
    async def delete_template_textbox_preset(request):
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)

        preset_name = body.get("name")
        if not preset_name:
            return web.json_response({"error": "Missing name"}, status=400)

        safe_name = sanitize_preset_filename(preset_name)
        if not safe_name:
            return web.json_response({"error": "Invalid preset name"}, status=400)

        file_path = os.path.join(TEMPLATE_TEXTBOX_PRESETS_DIR, f"{safe_name}.json")
        if os.path.exists(file_path):
            try:
                os.remove(file_path)
            except Exception as err:
                return web.json_response({"error": str(err)}, status=500)

        return web.json_response({"success": True, "name": safe_name})


class TemplateTextboxNode:
    """
    模板文本框节点：
    支持动态增删原生可连线单行块参数、胶囊拖拽插入与重排、纯文本复制隔离、整体模板持久化读写。
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {},
            "optional": FlexibleOptionalInputType(
                any_string,
                {
                    "__template_state__": (
                        "STRING",
                        {
                            "default": "{}",
                            "multiline": False,
                            "tooltip": "内部结构化状态数据（由前端自动同步）",
                        },
                    ),
                },
            ),
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("text",)
    FUNCTION = "execute"
    CATEGORY = "工具测试"

    def execute(self, __template_state__="{}", **kwargs):
        state = {}
        if isinstance(__template_state__, str) and __template_state__.strip():
            try:
                parsed = json.loads(__template_state__)
                if isinstance(parsed, dict):
                    state = parsed
            except Exception:
                state = {}

        blocks = state.get("blocks", [])
        if not isinstance(blocks, list):
            blocks = []

        segments = state.get("segments", [])
        if not isinstance(segments, list):
            segments = []

        block_by_id = {}
        for blk in blocks:
            if not isinstance(blk, dict):
                continue
            blk_id = blk.get("id")
            if blk_id:
                block_by_id[str(blk_id)] = blk

        resolved_values = {}
        for blk_id, blk in block_by_id.items():
            blk_name = blk.get("name", "")
            if blk_name and blk_name in kwargs and kwargs[blk_name] is not None:
                resolved_values[blk_id] = str(kwargs[blk_name])
            else:
                local_val = blk.get("value", "")
                resolved_values[blk_id] = "" if local_val is None else str(local_val)

        parts = []
        for seg in segments:
            if not isinstance(seg, dict):
                continue
            seg_type = seg.get("type")
            if seg_type == "text":
                txt = seg.get("text", "")
                if txt is not None:
                    parts.append(str(txt))
            elif seg_type == "block":
                blk_id = seg.get("blockId")
                if blk_id is not None:
                    parts.append(resolved_values.get(str(blk_id), ""))

        return ("".join(parts),)
