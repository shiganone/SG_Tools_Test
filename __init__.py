from typing_extensions import override
import os
import sys
import math
import torch
from typing import TypedDict, Literal
from comfy_api.latest import ComfyExtension, io

# ================= 🧮 统一多适配万能通配符 =================
class AnyType(str):
    def __ne__(self, __value: object) -> bool:
        return False

any_type = AnyType("IMAGE,MASK,LATENT,POSE_KEYPOINT,NLFPRED,*")


# ================= 📦 分辨率选择节点 (Aspect Ratio Resolution Selector - V3) =================
class AspectRatioResolutionSelector(io.ComfyNode):
    """
    根据宽高比、像素模式、对齐模式（按宽高或按长短边）等，计算最终整数分辨率。
    """
    class PixelModeTypedDict(TypedDict):
        pixel_mode: Literal["边像素长", "百万像素"]
        target_length: int
        length_type: Literal["宽", "高", "最短边", "最长边"]
        megapixels: float

    class AlignModeTypedDict(TypedDict):
        align_mode: Literal["按宽高", "按长短"]
        width_align: Literal["向上", "向下", "最近", "最远"]
        height_align: Literal["向上", "向下", "最近", "最远"]
        long_align: Literal["向上", "向下", "最近", "最远"]
        short_align: Literal["向上", "向下", "最近", "最远"]
        treat_equal_as_long: bool

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="AspectRatioResolutionSelector",
            display_name="Aspect Ratio Resolution Selector",
            category="工具测试",
            inputs=[
                io.Int.Input("width_ratio", default=16, min=1, max=10000, step=1, tooltip="宽度比例"),
                io.Int.Input("height_ratio", default=9, min=1, max=10000, step=1, tooltip="高度比例"),
                io.DynamicCombo.Input(
                    "pixel_mode",
                    tooltip="选择像素计算模式：按边像素长或按百万像素总面积",
                    options=[
                        io.DynamicCombo.Option("边像素长", [
                            io.Int.Input("target_length", default=1024, min=1, max=100000, step=1, tooltip="目标边长（像素）"),
                            io.Combo.Input("length_type", options=["宽", "高", "最短边", "最长边"], default="宽", tooltip="指定目标边长对应的边"),
                        ]),
                        io.DynamicCombo.Option("百万像素", [
                            io.Float.Input("megapixels", default=1.0, min=0.001, max=10000.0, step=0.001, tooltip="目标总像素量（百万像素 MP）"),
                        ]),
                    ],
                ),
                io.Int.Input("multiple", default=8, min=1, max=1024, step=1, tooltip="分辨率对齐倍数，例如 8、16 或 64"),
                io.DynamicCombo.Input(
                    "align_mode",
                    tooltip="选择取整对齐规则：按宽高各自独立对齐，或按长短边对齐",
                    options=[
                        io.DynamicCombo.Option("按宽高", [
                            io.Combo.Input("width_align", options=["向上", "向下", "最近", "最远"], default="向上", tooltip="宽度对齐方向"),
                            io.Combo.Input("height_align", options=["向上", "向下", "最近", "最远"], default="向上", tooltip="高度对齐方向"),
                        ]),
                        io.DynamicCombo.Option("按长短", [
                            io.Combo.Input("long_align", options=["向上", "向下", "最近", "最远"], default="向上", tooltip="长边对齐方向"),
                            io.Combo.Input("short_align", options=["向上", "向下", "最近", "最远"], default="向上", tooltip="短边对齐方向"),
                            io.Boolean.Input("treat_equal_as_long", default=True, tooltip="正方形（等边）时是否视为长边处理"),
                        ]),
                    ],
                ),
            ],
            outputs=[
                io.Int.Output(display_name="width"),
                io.Int.Output(display_name="height"),
            ]
        )

    @classmethod
    def execute(
        cls,
        width_ratio: int,
        height_ratio: int,
        pixel_mode: PixelModeTypedDict,
        multiple: int,
        align_mode: AlignModeTypedDict,
    ) -> io.NodeOutput:
        pixel_mode_type = pixel_mode["pixel_mode"]

        # ---------- 1. 计算理想宽高（浮点） ----------
        if pixel_mode_type == "边像素长":
            target_length = pixel_mode["target_length"]
            length_type = pixel_mode["length_type"]
            if length_type == "宽":
                ideal_w = float(target_length)
                ideal_h = ideal_w * height_ratio / width_ratio
            elif length_type == "高":
                ideal_h = float(target_length)
                ideal_w = ideal_h * width_ratio / height_ratio
            elif length_type == "最短边":
                if width_ratio <= height_ratio:
                    ideal_w = float(target_length)
                    ideal_h = ideal_w * height_ratio / width_ratio
                else:
                    ideal_h = float(target_length)
                    ideal_w = ideal_h * width_ratio / height_ratio
            else:  # 最长边
                if width_ratio >= height_ratio:
                    ideal_w = float(target_length)
                    ideal_h = ideal_w * height_ratio / width_ratio
                else:
                    ideal_h = float(target_length)
                    ideal_w = ideal_h * width_ratio / height_ratio
        else:  # 百万像素模式
            megapixels = pixel_mode["megapixels"]
            total_pixels = megapixels * 1_048_576
            ratio = width_ratio / height_ratio
            ideal_w = math.sqrt(total_pixels * ratio)
            ideal_h = total_pixels / ideal_w

        # ---------- 2. 对齐函数 ----------
        def align(value, mode, m):
            if m <= 0:
                return round(value)
            lower = math.floor(value / m) * m
            upper = math.ceil(value / m) * m
            if mode == "向上":
                return upper
            elif mode == "向下":
                return lower
            elif mode == "最近":
                return lower if (value - lower) <= (upper - value) else upper
            else:  # 最远
                return upper if (value - lower) <= (upper - value) else lower

        align_mode_type = align_mode["align_mode"]

        # ---------- 3. 根据对齐模式分别对齐宽和高 ----------
        if align_mode_type == "按宽高":
            width_align = align_mode["width_align"]
            height_align = align_mode["height_align"]
            final_w = int(align(ideal_w, width_align, multiple))
            final_h = int(align(ideal_h, height_align, multiple))
        else:  # 按长短边对齐
            long_align = align_mode["long_align"]
            short_align = align_mode["short_align"]
            treat_equal_as_long = align_mode["treat_equal_as_long"]

            if ideal_w > ideal_h:
                long_val, short_val = ideal_w, ideal_h
                long_alignment, short_alignment = long_align, short_align
                w_is_long = True
            elif ideal_h > ideal_w:
                long_val, short_val = ideal_h, ideal_w
                long_alignment, short_alignment = long_align, short_align
                w_is_long = False
            else:  # 等边情况
                if treat_equal_as_long:
                    final_w = int(align(ideal_w, long_align, multiple))
                    final_h = int(align(ideal_h, long_align, multiple))
                    final_w = max(final_w, multiple)
                    final_h = max(final_h, multiple)
                    return io.NodeOutput(final_w, final_h)
                else:
                    final_w = int(align(ideal_w, short_align, multiple))
                    final_h = int(align(ideal_h, short_align, multiple))
                    final_w = max(final_w, multiple)
                    final_h = max(final_h, multiple)
                    return io.NodeOutput(final_w, final_h)

            if w_is_long:
                final_w = int(align(long_val, long_alignment, multiple))
                final_h = int(align(short_val, short_alignment, multiple))
            else:
                final_h = int(align(long_val, long_alignment, multiple))
                final_w = int(align(short_val, short_alignment, multiple))

        final_w = max(final_w, multiple)
        final_h = max(final_h, multiple)

        return io.NodeOutput(final_w, final_h)


# 尝试导入 PromptServer 以支持 WebSocket 推送与 HTTP API 路由
try:
    from server import PromptServer
    from aiohttp import web
except Exception:
    PromptServer = None
    web = None

SELECTED_ASPECT_RATIO_RECORDS: dict[str, tuple[int, int]] = {}

if PromptServer is not None and hasattr(PromptServer, "instance") and PromptServer.instance is not None:
    @PromptServer.instance.routes.post("/tools_test/aspect_ratio/select")
    async def select_aspect_ratio_api(request):
        try:
            data = await request.json()
            n_id = str(data.get("node_id", ""))
            w = int(data.get("width", 0))
            h = int(data.get("height", 0))
            if n_id and w > 0 and h > 0:
                SELECTED_ASPECT_RATIO_RECORDS[n_id] = (w, h)
            return web.json_response({"status": "ok"})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)


# ================= 📦 正比例分辨率选择器 (AspectRatioTableResolutionSelector - V3) =================
class AspectRatioTableResolutionSelector(io.ComfyNode):
    """
    根据宽、高比例基数及对齐倍数，在动态上下限（最短边或百万像素）内计算所有严格符合正比例的分辨率条目，
    支持辗转相除法最简比例化，供前端表格滚动面板展示与高亮选中输出。
    """
    class FilterModeTypedDict(TypedDict):
        filter_mode: Literal["最短边", "百万像素"]
        min_edge_lower: int
        min_edge_upper: int
        mp_lower: float
        mp_upper: float

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="AspectRatioTableResolutionSelector",
            display_name="📐 正比例分辨率选择器 (AspectRatioTableResolutionSelector)",
            category="工具测试",
            is_output_node=True,
            inputs=[
                io.Int.Input("width", default=16, min=1, max=100000, step=1, tooltip="宽比例 / 宽度基数"),
                io.Int.Input("height", default=9, min=1, max=100000, step=1, tooltip="高比例 / 高度基数"),
                io.Int.Input("multiple", default=16, min=1, max=1024, step=1, tooltip="对齐倍数（如 8、16、32、64，默认 16 或 64）"),
                io.Boolean.Input("use_simplest_ratio", default=True, tooltip="是否使用最简比例（默认开启，欧几里得辗转相除）"),
                io.DynamicCombo.Input(
                    "filter_mode",
                    tooltip="过滤模式：包含 最短边 (Shortest Edge) 和 百万像素 (Megapixels)",
                    options=[
                        io.DynamicCombo.Option("最短边", [
                            io.Int.Input("min_edge_lower", default=512, min=1, max=100000, step=8, tooltip="最短边下限（像素）"),
                            io.Int.Input("min_edge_upper", default=2048, min=1, max=100000, step=8, tooltip="最短边上限（像素）"),
                        ]),
                        io.DynamicCombo.Option("百万像素", [
                            io.Float.Input("mp_lower", default=0.25, min=0.001, max=1000.0, step=0.01, tooltip="百万像素下限（MP）"),
                            io.Float.Input("mp_upper", default=4.0, min=0.001, max=1000.0, step=0.01, tooltip="百万像素上限（MP）"),
                        ]),
                    ],
                ),
                io.String.Input("selected_resolution", default="", tooltip="内部纯变量：存储用户选中的分辨率"),
            ],
            outputs=[
                io.Int.Output(display_name="width"),
                io.Int.Output(display_name="height"),
            ],
            hidden=[
                io.Hidden.unique_id,
            ],
        )

    @classmethod
    def IS_CHANGED(cls, width: int, height: int, multiple: int, use_simplest_ratio: bool, filter_mode: FilterModeTypedDict, selected_resolution: str = ""):
        # 当点击更新按钮时，前端会往 selected_resolution 附带 #__FORCE_UPDATE__:请求ID，使其始终能触发后端重算
        return f"{width}_{height}_{multiple}_{use_simplest_ratio}_{filter_mode}_{selected_resolution}"

    @classmethod
    def execute(
        cls,
        width: int,
        height: int,
        multiple: int,
        use_simplest_ratio: bool,
        filter_mode: FilterModeTypedDict,
        selected_resolution: str = "",
    ) -> io.NodeOutput:
        # 检查是否由前端“更新分辨率”按钮主动触发（携带一次性请求令牌）
        raw_sel_str = selected_resolution if isinstance(selected_resolution, str) else ""
        force_update_req_id = None
        if "#__FORCE_UPDATE__:" in raw_sel_str:
            force_update_req_id = raw_sel_str.split("#__FORCE_UPDATE__:", 1)[1].strip() or "1"

        # 决定当前锁定的选中分辨率（优先从前端绑定的纯变量 selected_resolution 读取）
        target_w, target_h = None, None
        if raw_sel_str:
            clean_res = raw_sel_str.split("#")[0].strip().lower().replace("×", "x").replace("*", "x").replace(",", "x")
            if "x" in clean_res:
                parts = clean_res.split("x")
                if len(parts) >= 2:
                    try:
                        tw = int(parts[0].strip())
                        th = int(parts[1].strip())
                        if tw > 0 and th > 0:
                            target_w, target_h = tw, th
                    except Exception:
                        pass

        # 非主动点击更新按钮的常规工作流运行：严格锁定已选分辨率输出，绝不刷新前端列表条目
        if force_update_req_id is None and target_w is not None and target_h is not None:
            return io.NodeOutput(target_w, target_h)

        # 1. 计算基准比例（若开启最简比，使用辗转相除法化简）
        base_w = max(1, int(width))
        base_h = max(1, int(height))
        if use_simplest_ratio:
            common_divisor = math.gcd(base_w, base_h)
            base_w //= common_divisor
            base_h //= common_divisor

        mult = max(1, int(multiple))
        unit_w = base_w * mult
        unit_h = base_h * mult

        resolutions = []
        filter_mode_type = filter_mode.get("filter_mode", "最短边")

        # 2. 根据筛选模式生成分辨率条目列表
        if filter_mode_type == "最短边":
            min_edge_lower = int(filter_mode.get("min_edge_lower", 512))
            min_edge_upper = int(filter_mode.get("min_edge_upper", 2048))
            actual_min = min(min_edge_lower, min_edge_upper)
            actual_max = max(min_edge_lower, min_edge_upper)

            unit_short = min(unit_w, unit_h)
            if unit_short > 0:
                k_min = math.ceil(actual_min / unit_short)
                k_max = math.floor(actual_max / unit_short)
                k_min = max(1, int(k_min))
                k_max = max(k_min - 1, int(k_max))

                for k in range(k_min, k_max + 1):
                    w = k * unit_w
                    h = k * unit_h
                    short_edge = min(w, h)
                    mp = (w * h) / (1024.0 * 1024.0)
                    resolutions.append({
                        "width": w,
                        "height": h,
                        "mp": round(mp, 4),
                        "short_edge": short_edge,
                        "k": k
                    })
        else:
            # 百万像素模式 (1 MP = 1024 * 1024 像素)
            mp_lower = float(filter_mode.get("mp_lower", 0.25))
            mp_upper = float(filter_mode.get("mp_upper", 4.0))
            actual_min = min(mp_lower, mp_upper)
            actual_max = max(mp_lower, mp_upper)

            unit_pixels = float(unit_w * unit_h)
            if unit_pixels > 0:
                min_pixels = actual_min * 1024.0 * 1024.0
                max_pixels = actual_max * 1024.0 * 1024.0

                k_min_float = math.sqrt(max(0.0, min_pixels) / unit_pixels)
                k_max_float = math.sqrt(max(0.0, max_pixels) / unit_pixels)

                k_min = max(1, math.ceil(k_min_float))
                k_max = max(k_min - 1, math.floor(k_max_float))

                for k in range(k_min, k_max + 1):
                    w = k * unit_w
                    h = k * unit_h
                    mp = (w * h) / (1024.0 * 1024.0)
                    resolutions.append({
                        "width": w,
                        "height": h,
                        "mp": round(mp, 4),
                        "short_edge": min(w, h),
                        "k": k
                    })

        # 3. 最终确定输出尺寸
        out_w, out_h = None, None
        if target_w is not None and target_h is not None:
            if len(resolutions) == 0 or any(item["width"] == target_w and item["height"] == target_h for item in resolutions):
                out_w, out_h = target_w, target_h
            else:
                # 主动点击更新且原选中项已不在新候选列表时，切换到新列表首项
                out_w = resolutions[0]["width"]
                out_h = resolutions[0]["height"]
        elif len(resolutions) > 0:
            out_w = resolutions[0]["width"]
            out_h = resolutions[0]["height"]
        else:
            out_w = unit_w
            out_h = unit_h

        # 若非主动点击更新按钮（例如尚未选过任何条目时的常规工作流运行），绝不刷新前端列表
        if force_update_req_id is None:
            return io.NodeOutput(out_w, out_h)

        # 4. 仅在主动点击更新时，通过 WebSocket 定向通道 + 标准 ui 字典回传最新列表
        ui_data = {
            "resolutions": resolutions,
            "selected_width": out_w,
            "selected_height": out_h,
            "base_ratio": f"{base_w}:{base_h}",
            "filter_mode": filter_mode_type,
            "count": len(resolutions),
            "request_id": force_update_req_id,
        }

        if PromptServer is not None and hasattr(PromptServer, "instance") and PromptServer.instance is not None:
            try:
                node_unique_id = getattr(getattr(cls, "hidden", None), "unique_id", None)
                PromptServer.instance.send_sync("tools_test_aspect_ratio_update", {
                    "node_id": str(node_unique_id) if node_unique_id is not None else None,
                    "request_id": force_update_req_id,
                    "resolution_data": ui_data,
                })
            except Exception as e:
                print(f"[AspectRatioTableResolutionSelector] WebSocket 推送失败: {e}")

        return io.NodeOutput(out_w, out_h, ui={"resolution_data": [ui_data]})


# ================= 📦 保亮对称加噪节点 (Image Add Noise Balanced) =================
class ImageAddNoiseBalanced(io.ComfyNode):
    """
    基于官方 ImageAddNoise 进行动态对称钳制与可控极性改造。
    计算每个通道数值到 0.0 与 1.0 的更小距离作为动态幅度限制（±limit），
    将高斯彩噪钳制在该对称区间内，从而杜绝由于单边截断造成的整体亮度和均值偏移，
    同时支持 positive_ratio（正向加值比例）调节，在保持颗粒细腻度和彩噪特性的同时自由控制增亮与压暗偏向。
    """
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="ImageAddNoiseBalanced",
            search_aliases=["film grain", "color noise", "balanced noise", "minimax", "keyframe noise"],
            display_name="保亮对称加噪 (Image Add Noise Balanced)",
            category="工具测试",
            inputs=[
                io.Image.Input("image"),
                io.Int.Input(
                    "seed",
                    default=0,
                    min=0,
                    max=0xFFFFFFFFFFFFFFFF,
                    control_after_generate=True,
                    tooltip="用于创建噪声的随机种子 (The random seed used for creating the noise)",
                ),
                io.Float.Input(
                    "strength",
                    default=0.1,
                    min=0.0,
                    max=1.0,
                    step=0.01,
                    tooltip="加噪强度 (Strength of the added noise)",
                ),
                io.Float.Input(
                    "positive_ratio",
                    default=0.5,
                    min=0.0,
                    max=1.0,
                    step=0.01,
                    tooltip="正向加值噪点比例 (Positive Noise Ratio)。0.5 为默认完全对称双向平衡；1.0 为纯加值（纯增亮颗粒）；0.0 为纯减值（纯压暗颗粒）。",
                ),
            ],
            outputs=[
                io.Image.Output(display_name="image"),
            ],
        )

    @classmethod
    def execute(cls, image: torch.Tensor, seed: int, strength: float, positive_ratio: float = 0.5) -> io.NodeOutput:
        generator = torch.manual_seed(seed)
        noise = strength * torch.randn(image.size(), generator=generator, device="cpu").to(image.device)

        # 计算距离 0.0 与 1.0 的最近单边安全边距（值大于 0.5 距离 1.0 更近，小于等于 0.5 距离 0.0 更近）
        limit = torch.clamp(torch.minimum(image, 1.0 - image), min=0.0)

        # 将随机噪声严格限制在 [-limit, limit] 范围内，保证正负扰动完全对称，杜绝单边截断
        clamped_noise = torch.clamp(noise, -limit, limit)

        # 当为 0.5 时，保持原本天然高斯正负分布，确保与原对称加噪算法 100% 像素级一致
        if abs(positive_ratio - 0.5) < 1e-6:
            final_noise = clamped_noise
        elif positive_ratio >= 1.0:
            final_noise = torch.abs(clamped_noise)
        elif positive_ratio <= 0.0:
            final_noise = -torch.abs(clamped_noise)
        else:
            # 采用伯努利随机试验决定每个像素通道的独立极性（正/负号）
            rand_sign = torch.rand(image.size(), generator=generator, device="cpu").to(image.device)
            sign = torch.where(rand_sign < positive_ratio, 1.0, -1.0)
            final_noise = torch.abs(clamped_noise) * sign

        # 叠加噪声并进行数值安全防越界
        s = torch.clip(image + final_noise, 0.0, 1.0)
        return io.NodeOutput(s)


# ==================== 歌词与发音可视化纠错节点 (SoulX-Singer Equal-Length Editor) ====================
import json
import copy

# 尝试导入 PromptServer 以支持执行时向前端实时推送元数据及提供 API 路由
try:
    from server import PromptServer
    from aiohttp import web
except Exception:
    PromptServer = None
    web = None

# 尝试导入 pypinyin，若无则优雅降级
try:
    from pypinyin import Style, pinyin as py_pinyin
    HAS_PYPINYIN = True
except Exception:
    HAS_PYPINYIN = False

def auto_char_to_phoneme(char: str, lang: str = "Mandarin") -> str:
    """将单个汉字自动转换为 SoulX-Singer 所需的音素格式 (如 zh_zuo2)"""
    if char == "<SP>" or not char:
        return "<SP>"
    if lang == "Mandarin" and HAS_PYPINYIN:
        try:
            res = py_pinyin(char, style=Style.TONE3, neutral_tone_with_five=True)
            if res and len(res) > 0 and len(res[0]) > 0:
                py = res[0][0].strip()
                return f"zh_{py}"
        except Exception:
            pass
    # 基础前缀回退
    return f"zh_{char}" if lang == "Mandarin" else char

# 🌟 注册 ComfyUI Web API：供前端 JS 实时请求获取拼音音素 (如中 -> zh_zhong1) 🌟
if PromptServer is not None and hasattr(PromptServer, "instance") and PromptServer.instance is not None:
    @PromptServer.instance.routes.post("/soulx_singer/pinyin")
    async def get_pinyin_api(request):
        try:
            data = await request.json()
            text = data.get("text", "")
            lang = data.get("lang", "Mandarin")
            if not text:
                return web.json_response({"phonemes": []})
            
            # 支持传入单字或空格分隔的多字
            chars = text.split(" ") if " " in text else list(text)
            phonemes = []
            for ch in chars:
                if not ch:
                    continue
                if ch == "<SP>":
                    phonemes.append("<SP>")
                elif lang == "Mandarin" and HAS_PYPINYIN:
                    try:
                        res = py_pinyin(ch, style=Style.TONE3, neutral_tone_with_five=True)
                        if res and len(res) > 0 and len(res[0]) > 0:
                            py = res[0][0].strip()
                            phonemes.append(f"zh_{py}" if py else f"zh_{ch}")
                        else:
                            phonemes.append(f"zh_{ch}")
                    except Exception:
                        phonemes.append(f"zh_{ch}")
                else:
                    phonemes.append(f"zh_{ch}" if lang == "Mandarin" else ch)
            return web.json_response({"phonemes": phonemes})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

class SoulXSinger_Lyric_Editor:
    """
    SoulX-Singer 等字数歌词与发音精确纠错节点
    支持：
    1. 前端表格式可视化交互界面（一字一格，第一排字，第二排发音，自适应折行）
    2. 底部一键【⚡ 仅运行到此节点并载入歌词】按钮，执行上游并将数据秒拉取到前端 UI
    3. 方案 A：基于【段落号 + 单元格索引 (Segment & Token Index)】的 AI 纠错补丁一键导入与校验
    4. 改字时自动关联拼音与声调
    5. 严格保持 duration, note_pitch, note_type, f0 及 <SP> 结构完整与 1:1 时序咬合
    """
    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {
                "base_data_json": ("STRING", {
                    "multiline": True, 
                    "default": "", 
                    "placeholder": "【基础数据区】请点击下方的『更新数据』按钮从输入接口拉取数据覆盖此处。"
                }),
            },
            "optional": {
                "metadata": ("SoulXSinger_Audio_Metadata", {"tooltip": "来自 SoulX-Singer 预处理器或识别节点的音频元数据（可选，支持断开连线独立工作）"}),
                "audio": ("AUDIO", {"tooltip": "输入的待对比/参考音频（纯内存转码供高级模式实时听音对齐 F0 播放）"}),
            },
            "hidden": {
                "prompt": "PROMPT",
                "extra_pnginfo": "EXTRA_PNGINFO",
                "unique_id": "UNIQUE_ID"
            }
        }

    RETURN_TYPES = ("SoulXSinger_Audio_Metadata", "STRING", "STRING", "STRING")
    RETURN_NAMES = ("metadata", "lyrics_text", "phoneme_text", "ai_prompt_template")
    FUNCTION = "apply_edits"
    CATEGORY = "工具测试"
    OUTPUT_NODE = True

    @classmethod
    def IS_CHANGED(s, base_data_json="", **kwargs):
        # 仅在前端“更新数据”按钮附带一次性令牌时返回 NaN 强制穿透缓存；其余常规运行由实际编辑内容与上游输入决定缓存
        if base_data_json and "#__SOULX_FORCE_UPDATE__:" in str(base_data_json):
            return float("nan")
        return str(base_data_json or "")

    def apply_edits(self, base_data_json="", metadata=None, audio=None, prompt=None, extra_pnginfo=None, unique_id=None, **kwargs):
        raw_base_str = base_data_json if isinstance(base_data_json, str) else ""
        force_update_req_id = None
        clean_base_json = raw_base_str
        if "#__SOULX_FORCE_UPDATE__:" in raw_base_str:
            clean_part, req_part = raw_base_str.split("#__SOULX_FORCE_UPDATE__:", 1)
            force_update_req_id = req_part.strip() or "1"
            clean_base_json = clean_part

        use_base = False
        new_meta = None
        if clean_base_json and clean_base_json.strip():
            try:
                new_meta = json.loads(clean_base_json.strip())
                use_base = True
            except Exception as e:
                print(f"[SoulX-Singer Editor] JSON 解析基础数据文本框失败: {e}")

        if not use_base:
            if metadata is not None:
                new_meta = copy.deepcopy(metadata)
            else:
                new_meta = []
            if isinstance(new_meta, str):
                try:
                    new_meta = json.loads(new_meta)
                except Exception as e:
                    print(f"[SoulX-Singer Editor] JSON 解析 metadata 失败: {e}")

        # 统一格式化为分段列表
        is_single_dict = False
        if isinstance(new_meta, dict):
            is_single_dict = True
            segments = [new_meta]
        elif isinstance(new_meta, list):
            segments = new_meta
        else:
            segments = []

        # ---------------- 生成便于用户发送给 AI 的精准 Prompt 模板 ----------------
        ai_prompt_lines = [
            "【SoulX-Singer 歌词纠错任务 (方案 A: 精准索引对齐)】",
            "请对比以下识别结果与歌曲的标准歌词，找出所有错别字，严格只输出 JSON 补丁列表，格式如下：",
            "```json",
            "[",
            '  {"segment": 0, "index": 14, "old": "梅", "new_text": "玫", "new_phoneme": "zh_mei2"},',
            '  {"segment": 0, "index": 15, "old": "规", "new_text": "瑰", "new_phoneme": "zh_gui1"}',
            "]",
            "```",
            "【当前各段识别详情 (含绝对索引)】:"
        ]

        full_lyrics_list = []
        full_phoneme_list = []

        for s_idx, seg in enumerate(segments):
            t_tokens = seg.get("text", "").split(" ")
            p_tokens = seg.get("phoneme", "").split(" ")
            full_lyrics_list.append(seg.get("text", ""))
            full_phoneme_list.append(seg.get("phoneme", ""))

            time_info = seg.get("time", [0, 0])
            time_str = f"{time_info[0]/1000.0:.2f}s - {time_info[1]/1000.0:.2f}s" if len(time_info) >= 2 else "未知时间"

            ai_prompt_lines.append(f"\n--- Segment {s_idx} ({time_str}, 语言: {seg.get('language', 'Mandarin')}, 共 {len(t_tokens)} 个 Token) ---")

            row_items = []
            for i, (txt, ph) in enumerate(zip(t_tokens, p_tokens)):
                row_items.append(f"[{i}:{txt}({ph})]")
                if len(row_items) == 6 or i == len(t_tokens) - 1:
                    ai_prompt_lines.append(" ".join(row_items))
                    row_items = []

        ai_prompt_template = "\n".join(ai_prompt_lines)
        combined_lyrics = "\n\n".join(full_lyrics_list)
        combined_phonemes = "\n\n".join(full_phoneme_list)

        final_result = segments[0] if is_single_dict and len(segments) > 0 else segments

        # 统一输出格式：SoulX-Singer 下游采样/SVS 处理器 (RunningHub SoulX-Singer SVS Processor)
        # 会直接调用 json.loads(metadata)，因此必须输出标准的 JSON 字符串 (str)，确保与上游输出类型完全一致
        if isinstance(final_result, (list, dict)):
            final_output_meta = json.dumps(final_result, ensure_ascii=False)
        else:
            final_output_meta = str(final_result)

        # 严格模式隔离：常规工作流运行（未携带一次性更新令牌）时，仅输出端口结果，不做内存音频转码与 WebSocket/UI 推送
        if force_update_req_id is None:
            return (final_output_meta, combined_lyrics, combined_phonemes, ai_prompt_template)

        # ---------------- 仅在“更新数据”模式下执行：纯内存音频 Base64 转码 + 提取上游纯净元数据 ----------------
        b64_audio_list = []
        if audio is not None and isinstance(audio, dict):
            waveform = audio.get("waveform")
            sample_rate = audio.get("sample_rate")
            if waveform is not None and sample_rate is not None:
                try:
                    import io as py_io
                    import base64
                    import wave
                    import numpy as np

                    wf_for_save = waveform[0]
                    buff = py_io.BytesIO()
                    channels = wf_for_save.shape[0]
                    audio_np = (wf_for_save.cpu().numpy() * 32767.0).clip(-32768, 32767).astype(np.int16)
                    with wave.open(buff, "wb") as wf:
                        wf.setnchannels(channels)
                        wf.setsampwidth(2)
                        wf.setframerate(sample_rate)
                        if channels > 1:
                            audio_np = audio_np.T.flatten()
                        else:
                            audio_np = audio_np.flatten()
                        wf.writeframes(audio_np.tobytes())
                    b64 = base64.b64encode(buff.getvalue()).decode("utf-8")
                    b64_audio_list.append(f"data:audio/wav;base64,{b64}")
                except Exception as e:
                    print(f"[SoulX-Singer Editor] 纯内存音频 Base64 转码失败: {e}")

        raw_upstream = copy.deepcopy(metadata)
        if isinstance(raw_upstream, str):
            try:
                raw_upstream = json.loads(raw_upstream)
            except Exception:
                pass
        raw_upstream_segments = [raw_upstream] if isinstance(raw_upstream, dict) else raw_upstream if isinstance(raw_upstream, list) else []

        # 同时支持 PromptServer WebSocket 实时定向通道推送与 ComfyUI 标准 ui 字典回传
        if PromptServer is not None and hasattr(PromptServer, "instance") and PromptServer.instance is not None:
            try:
                PromptServer.instance.send_sync("soulx_editor_data_update", {
                    "node_id": str(unique_id) if unique_id is not None else None,
                    "request_id": force_update_req_id,
                    "segments": raw_upstream_segments,
                    "raw_segments": raw_upstream_segments,
                    "b64_audio": b64_audio_list
                })
            except Exception as e:
                print(f"[SoulX-Singer Editor] WebSocket 推送失败: {e}")

        ui_dict = {
            "request_id": [force_update_req_id],
            "soulx_segments": raw_upstream_segments,
            "soulx_raw_segments": raw_upstream_segments,
            "lyrics_text": [combined_lyrics],
            "phoneme_text": [combined_phonemes]
        }
        if b64_audio_list:
            ui_dict["b64_audio"] = b64_audio_list

        return {
            "ui": ui_dict,
            "result": (final_output_meta, combined_lyrics, combined_phonemes, ai_prompt_template)
        }


# ================= 🌟 万能通配符接口转换器 (Universal Wildcard Passthrough) =================
class UniversalWildcardPassthrough:
    """
    万能通配转换器 (Universal Wildcard Passthrough)
    【核心特性】：
    1. 输入端：接收任何类型的数据 (IMAGE, MASK, LATENT, STRING, 甚至任意特殊自定义接口类型)。
    2. 输出端：【永远死锁为固定通配符 *】，绝不跟随输入端点类型变化！
    3. 功能：无论上游接入什么数据，输出端点始终保持原汁原味的 '*' 通配形态，可随意插进任何下游节点的任意专属输入接口。
    """
    @classmethod
    def INPUT_TYPES(s):
        return {
            "required": {
                "any_input": (any_type, {"tooltip": "接入任何类型的数据（图片、文本、潜空间、特殊自定义类型等）"}),
            }
        }

    RETURN_TYPES = (any_type,)
    RETURN_NAMES = ("*",)
    FUNCTION = "passthrough"
    CATEGORY = "工具测试"

    def passthrough(self, any_input):
        return (any_input,)


# ================= 🎧 音频片段剪辑与预览器 (Audio Slicer & Preview) =================
class AudioSlicerPreviewNode:
    """
    可视化音频裁剪器 (Audio Slicer & Preview)
    支持从原音频生成 Base64 进行前端可视化呈现，并在后端无损处理裁剪/拼接/静音。
    """
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "audio": ("AUDIO",),
                "edl_json": ("STRING", {"default": "{}", "multiline": True}),
            }
        }
    
    RETURN_TYPES = ("AUDIO",)
    RETURN_NAMES = ("sliced_audio",)
    OUTPUT_NODE = True
    FUNCTION = "process"
    CATEGORY = "工具测试"

    def process(self, audio, edl_json):
        import io
        import base64
        import json
        import torch

        waveform = audio.get("waveform")
        sample_rate = audio.get("sample_rate")

        if waveform is None:
            return {"ui": {"b64_audio": []}, "result": (audio,)}
        
        # 1. 转换为 Base64 供前端预览（固定取原始输入音频）
        wf_for_save = waveform[0] # 取 batch 0, shape 可能是 [channels, samples]
        buff = io.BytesIO()
        
        # 绕过 torchaudio 和 FFmpeg，直接用 python 内置库写 WAV
        import wave
        import numpy as np
        channels = wf_for_save.shape[0]
        # float32 转 int16
        audio_np = (wf_for_save.cpu().numpy() * 32767.0).clip(-32768, 32767).astype(np.int16)
        
        with wave.open(buff, 'wb') as wf:
            wf.setnchannels(channels)
            wf.setsampwidth(2) # 16位音频 = 2 bytes
            wf.setframerate(sample_rate)
            # 交错声道排列 (如果是立体声的话)
            if channels > 1:
                audio_np = audio_np.T.flatten()
            else:
                audio_np = audio_np.flatten()
            wf.writeframes(audio_np.tobytes())
            
        b64 = base64.b64encode(buff.getvalue()).decode("utf-8")
        b64_audio = f"data:audio/wav;base64,{b64}"

        # 2. 解析专业 DAW 逻辑的 EDL (Edit Decision List)
        out_waveform = waveform
        if edl_json and edl_json.strip() and edl_json.strip() not in ["[]", "{}"]:
            try:
                edl = json.loads(edl_json)
                if isinstance(edl, dict) and "clips" in edl:
                    total_dur = float(edl.get("total_duration", 0))
                    clips = edl.get("clips", [])
                    
                    if total_dur > 0:
                        new_total_samples = int(total_dur * sample_rate)
                        # 创建底板：全 0 张量（实打实的静音空间）
                        out_waveform = torch.zeros((waveform.shape[0], waveform.shape[1], new_total_samples), device=waveform.device)
                        
                        for clip in clips:
                            start_time = float(clip.get("start", 0.0))
                            offset_time = float(clip.get("offset", 0.0))
                            dur_time = float(clip.get("duration", 0.0))
                            
                            s_out = int(start_time * sample_rate)
                            s_in = int(offset_time * sample_rate)
                            frames = int(dur_time * sample_rate)
                            
                            e_out = s_out + frames
                            e_in = s_in + frames
                            
                            # 越界保护
                            if s_in < waveform.shape[2] and s_out < out_waveform.shape[2]:
                                e_in = min(e_in, waveform.shape[2])
                                actual_len = e_in - s_in
                                e_out = min(s_out + actual_len, out_waveform.shape[2])
                                actual_len = e_out - s_out
                                e_in = s_in + actual_len
                                
                                # 将音频片段混音写入底板对应的位置
                                if actual_len > 0:
                                    out_waveform[:, :, s_out:e_out] += waveform[:, :, s_in:e_in]
            except Exception as e:
                print(f"[AudioSlicer] EDL 解析发生错误: {e}")
        
        out_audio = {"waveform": out_waveform, "sample_rate": sample_rate}
        return {"ui": {"b64_audio": [b64_audio]}, "result": (out_audio,)}



# ================= 🎬 视频帧索引音频切片节点 (Video Frame Audio Slicer) =================
class VideoFrameAudioSlicer:
    @classmethod
    def INPUT_TYPES(cls):
        try:
            import folder_paths
            input_dir = folder_paths.get_input_directory()
        except Exception:
            input_dir = os.path.join(os.getcwd(), "input")
        
        valid_extensions = {
            ".mp4", ".mkv", ".mov", ".avi", ".webm",
            ".flv", ".ts", ".m4v", ".wmv", ".mpeg", ".mpg"
        }
        
        files = []
        if os.path.exists(input_dir):
            for root, _, filenames in os.walk(input_dir):
                for filename in filenames:
                    ext = os.path.splitext(filename)[1].lower()
                    if ext in valid_extensions:
                        rel_path = os.path.relpath(os.path.join(root, filename), input_dir)
                        files.append(rel_path.replace(os.sep, "/"))
        
        files.sort()
        if not files:
            files = ["none"]
            
        return {
            "required": {
                "video_file": (files, {"tooltip": "从 ComfyUI input 文件夹中选择视频文件"}),
                "fps_mode": (["目标帧率(自定义)", "视频原生帧率"], {
                    "default": "目标帧率(自定义)",
                    "tooltip": "选择帧率参考模式：\n1. 目标帧率(自定义)：将输入帧索引按你指定的目标帧率（如 24fps）进行时间换算，无需解码视频画面，瞬间完成切片且零爆内存；\n2. 视频原生帧率：严格按原视频内部的实际帧序列定位时间戳。"
                }),
                "target_fps": ("FLOAT", {
                    "default": 24.0,
                    "min": 0.01,
                    "max": 240.0,
                    "step": 0.01,
                    "tooltip": "自定义目标帧率（例如 24、25、30、16 等）。在目标帧率模式下，起始帧与结束帧均基于该帧率计算时间。"
                }),
                "start_frame": ("INT", {"default": 0, "min": 0, "max": 1000000, "step": 1, "tooltip": "起始帧索引 (从0开始计数)"}),
                "end_frame": ("INT", {"default": 0, "min": 0, "max": 1000000, "step": 1, "tooltip": "结束帧索引。包含结束帧自身时长 (右闭区间)"}),
            }
        }

    RETURN_TYPES = ("AUDIO",)
    RETURN_NAMES = ("audio",)
    FUNCTION = "slice_audio"
    CATEGORY = "工具测试"

    def slice_audio(self, video_file, fps_mode, target_fps, start_frame, end_frame):
        import numpy as np
        import torch

        try:
            import av
        except ImportError:
            raise ImportError(
                "未检测到 av 库 (PyAV)，请在环境中使用 pip install av 进行安装后重试。"
            )

        if not video_file or video_file == "none":
            raise ValueError("未指定有效的视频文件或 input 目录下无可用视频！")

        try:
            import folder_paths
            input_dir = folder_paths.get_input_directory()
        except Exception:
            input_dir = os.path.join(os.getcwd(), "input")

        full_video_path = os.path.join(input_dir, video_file)
        if not os.path.isfile(full_video_path):
            raise FileNotFoundError(f"无法找到视频文件: {full_video_path}")

        container = av.open(full_video_path)

        if not container.streams.audio:
            container.close()
            raise ValueError(f"视频文件不包含音频流，无法提取音频: {video_file}")

        if start_frame < 0:
            container.close()
            raise IndexError(f"起始帧索引不能为负数！输入的起始帧为: {start_frame}")

        if start_frame > end_frame:
            container.close()
            raise ValueError(
                f"起始帧 ({start_frame}) 大于结束帧 ({end_frame})！请检查输入的帧范围。"
            )

        # ---------------- 模式 1: 目标帧率（自定义换算模式，推荐） ----------------
        if fps_mode == "目标帧率(自定义)":
            if target_fps <= 0:
                container.close()
                raise ValueError("目标帧率 target_fps 必须大于 0！")

            # 换算时间戳（右闭区间，包含 end_frame 这一帧的完整持续时间）
            frame_duration = 1.0 / float(target_fps)
            t_start = float(start_frame) * frame_duration
            t_end = float(end_frame + 1) * frame_duration

            # 获取容器/流总时长做边界防护
            video_duration = None
            if container.duration is not None:
                video_duration = float(container.duration) / float(av.time_base)
            elif container.streams.video:
                v_stream = container.streams.video[0]
                if v_stream.duration is not None and v_stream.time_base is not None:
                    video_duration = float(v_stream.duration * v_stream.time_base)

            if video_duration is not None:
                if t_start > video_duration:
                    print(f"[VideoFrameAudioSlicer] 警告：起始时间 ({t_start:.2f}s) 已超出视频总时长 ({video_duration:.2f}s)。")
                t_end = min(t_end, video_duration)

        # ---------------- 模式 2: 原生帧率（逐帧探测模式） ----------------
        else:
            if not container.streams.video:
                container.close()
                raise ValueError(f"原生帧率模式下要求文件必须包含视频流: {video_file}")

            video_stream = container.streams.video[0]
            video_time_base = float(video_stream.time_base)

            pts_list = []
            dur_list = []

            for packet in container.demux(video_stream):
                for frame in packet.decode():
                    if frame.pts is not None:
                        t = float(frame.pts) * video_time_base
                        d = float(frame.duration * video_time_base) if frame.duration else 0.0
                        pts_list.append((t, d))

            if not pts_list:
                container.close()
                raise ValueError("未能成功解出任何视频帧信息！")

            total_frames = len(pts_list)
            max_frame_idx = total_frames - 1

            if start_frame > max_frame_idx:
                container.close()
                raise IndexError(
                    f"起始帧超出视频最大有效范围！视频总帧数为 {total_frames} (帧索引范围 0 ~ {max_frame_idx})，输入的起始帧为: {start_frame}"
                )

            start_idx = start_frame
            if end_frame > max_frame_idx:
                print(f"[VideoFrameAudioSlicer] 结束帧索引 ({end_frame}) 超过视频最大帧索引 ({max_frame_idx})，已自动按最大帧索引 {max_frame_idx} 计算。")
                end_idx = max_frame_idx
            else:
                end_idx = max(0, end_frame)

            t_start, _ = pts_list[start_idx]
            t_end_frame, frame_dur = pts_list[end_idx]
            if end_idx + 1 < total_frames:
                t_end = pts_list[end_idx + 1][0]
            else:
                if frame_dur > 0:
                    t_end = t_end_frame + frame_dur
                else:
                    v_dur = float(video_stream.duration * video_time_base) if video_stream.duration else (float(container.duration) / float(av.time_base) if container.duration else t_end_frame + 1.0 / 24.0)
                    t_end = max(t_end_frame, v_dur)

        # ---------------- 解码音频并切片 ----------------
        container.seek(0)
        audio_stream = container.streams.audio[0]

        audio_frames_data = []
        sample_rate = audio_stream.codec_context.sample_rate

        for packet in container.demux(audio_stream):
            for frame in packet.decode():
                arr = frame.to_ndarray()
                if arr.dtype != np.float32:
                    if arr.dtype == np.int16:
                        arr = arr.astype(np.float32) / 32768.0
                    elif arr.dtype == np.int32:
                        arr = arr.astype(np.float32) / 2147483648.0
                    elif arr.dtype == np.uint8:
                        arr = (arr.astype(np.float32) - 128.0) / 128.0
                    else:
                        arr = arr.astype(np.float32)
                if arr.ndim == 1:
                    arr = arr[np.newaxis, :]
                audio_frames_data.append(arr)

        container.close()

        if not audio_frames_data:
            raise ValueError("未能从音频流中解码出音频数据！")

        full_audio = np.concatenate(audio_frames_data, axis=1)

        start_sample = max(0, int(round(t_start * sample_rate)))
        end_sample = min(full_audio.shape[1], int(round(t_end * sample_rate)))

        if start_sample >= end_sample:
            sliced_audio = full_audio[:, start_sample:start_sample + 1]
        else:
            sliced_audio = full_audio[:, start_sample:end_sample]

        waveform_tensor = torch.from_numpy(sliced_audio).unsqueeze(0)

        return ({
            "waveform": waveform_tensor,
            "sample_rate": sample_rate
        },)


# ================= 🔀 分步双模引导器 (Step Split Dual Model Guider) =================
_STEP_SPLIT_GUIDER_CLASS = None


def _get_step_split_guider_class():
    global _STEP_SPLIT_GUIDER_CLASS
    if _STEP_SPLIT_GUIDER_CLASS is not None:
        return _STEP_SPLIT_GUIDER_CLASS

    import comfy.model_patcher
    import comfy.sampler_helpers
    import comfy.samplers

    class Guider_StepSplitDualModel(comfy.samplers.CFGGuider):
        """
        分步双模引导器（单循环原地换模版）：
        - 全程仅运行一次完整的官方 CFGGuider 采样循环，不拆断采样器步进历史、随机数序列、遮罩锚点与时间步表；
        - 前 split_step 步（索引 0 ~ split_step - 1）使用 model_1；
        - 刚走完第 split_step - 1 步回调、进入第 split_step 步前，直接在循环内调用官方清理与加载函数将 model_1 卸载并切换为 model_2；
        - 若总步数 <= split_step，全程仅使用 model_1，绝不触碰或加载 model_2。
        """

        def __init__(self, model_1, model_2, split_step: int):
            self.model_1 = model_1
            self.model_2 = model_2
            self.split_step = max(0, int(split_step))
            self._swap_ctx = None
            self._has_cond_hooks = False

            initial_model = self.model_2 if self.split_step <= 0 else self.model_1
            super().__init__(initial_model)

        def inner_set_conds(self, conds):
            self._has_cond_hooks = bool(
                hasattr(comfy.sampler_helpers, "cond_has_hooks")
                and any(comfy.sampler_helpers.cond_has_hooks(v) for v in conds.values())
            )
            return super().inner_set_conds(conds)

        def set_conds(self, positive):
            self.inner_set_conds({"positive": positive})

        def _switch_to_model_2(self):
            ctx = getattr(self, "_swap_ctx", None)
            if ctx is None or ctx["swapped"]:
                return
            ctx["swapped"] = True

            # 1. 完全按官方 CFGGuider.outer_sample 收尾流程清理并释放 model_1 相关缓存
            try:
                thread_pool = self.model_options.pop("multigpu_thread_pool", None)
                if thread_pool is not None:
                    thread_pool.shutdown()
                multigpu_clones = self.model_options.get("multigpu_clones", {})
                if self.model_patcher is not None:
                    self.model_patcher.cleanup()
                for mgpu_p in multigpu_clones.values():
                    mgpu_p.cleanup()
            finally:
                comfy.sampler_helpers.cleanup_models(self.conds, self.loaded_models)

            # 2. 原地切换模型引用与选项到 model_2
            next_model = self.model_2
            if (
                hasattr(next_model, "is_dynamic")
                and next_model.is_dynamic()
                and self._has_cond_hooks
            ):
                next_model = next_model.get_non_dynamic_delegate()

            self.model_patcher = next_model
            self.model_options = comfy.model_patcher.create_model_options_clone(next_model.model_options)

            # 3. 从原始未污染条件重建字典副本，再按官方 outer_sample 顺序执行 prepare_sampling + cast + pre_run
            conds_copy = {}
            for k, v in self.original_conds.items():
                if isinstance(v, list):
                    conds_copy[k] = [item.copy() if hasattr(item, "copy") else item for item in v]
                else:
                    conds_copy[k] = v

            self.inner_model, self.conds, self.loaded_models = comfy.sampler_helpers.prepare_sampling(
                self.model_patcher,
                ctx["noise"].shape,
                conds_copy,
                self.model_options,
            )

            if hasattr(comfy.samplers, "cast_to_load_options"):
                comfy.samplers.cast_to_load_options(
                    self.model_options,
                    device=ctx["device"],
                    dtype=self.model_patcher.model_dtype(),
                )

            if hasattr(self.model_patcher, "pre_run"):
                self.model_patcher.pre_run()
            for mgpu_p in self.model_options.get("multigpu_clones", {}).values():
                mgpu_p.pre_run()

            if ctx["has_latent_shapes"] and hasattr(self.inner_model, "latent_shapes"):
                self.inner_model.latent_shapes = ctx["latent_shapes"]

            # 4. 对齐官方 inner_sample：处理输入潜空间并按 model_2 重新预处理条件
            li = ctx["raw_latent_image"]
            if li is not None and torch.count_nonzero(li) > 0:
                li = self.inner_model.process_latent_in(li)

            if ctx["has_latent_shapes"]:
                self.conds = comfy.samplers.process_conds(
                    self.inner_model,
                    ctx["noise"],
                    self.conds,
                    ctx["device"],
                    li,
                    ctx["denoise_mask"],
                    ctx["seed"],
                    latent_shapes=ctx["latent_shapes"],
                )
            else:
                self.conds = comfy.samplers.process_conds(
                    self.inner_model,
                    ctx["noise"],
                    self.conds,
                    ctx["device"],
                    li,
                    ctx["denoise_mask"],
                    ctx["seed"],
                )

            # 5. 生成 model_2 运行期选项副本并保留完整 sample_sigmas
            m2_opts = comfy.model_patcher.create_model_options_clone(self.model_options)
            m2_opts.setdefault("transformer_options", {})["sample_sigmas"] = ctx["sigmas"]
            ctx["model2_options"] = m2_opts

        def sample(
            self,
            noise,
            latent_image,
            sampler,
            sigmas,
            denoise_mask=None,
            callback=None,
            disable_pbar=False,
            seed=None,
        ):
            total_steps = max(0, int(sigmas.shape[-1]) - 1) if sigmas.shape[-1] > 0 else 0
            eff_split = max(0, min(total_steps, self.split_step))

            start_model = self.model_2 if eff_split <= 0 else self.model_1
            if (
                hasattr(start_model, "is_dynamic")
                and start_model.is_dynamic()
                and self._has_cond_hooks
            ):
                start_model = start_model.get_non_dynamic_delegate()

            self.model_patcher = start_model
            self.model_options = comfy.model_patcher.create_model_options_clone(start_model.model_options)

            need_swap = (0 < eff_split < total_steps) and (self.model_1 is not self.model_2)
            split_sigma = float(sigmas[eff_split].item()) if need_swap else 0.0
            is_descending = (float(sigmas[0].item()) >= float(sigmas[-1].item())) if sigmas.shape[-1] > 1 else True

            self._swap_ctx = {
                "need_swap": need_swap,
                "swapped": False,
                "saw_callback": False,
                "eff_split": eff_split,
                "split_sigma": split_sigma,
                "is_descending": is_descending,
            }
            try:
                return super().sample(
                    noise,
                    latent_image,
                    sampler,
                    sigmas,
                    denoise_mask=denoise_mask,
                    callback=callback,
                    disable_pbar=disable_pbar,
                    seed=seed,
                )
            finally:
                self._swap_ctx = None

        def inner_sample(
            self,
            noise,
            latent_image,
            device,
            sampler,
            sigmas,
            denoise_mask,
            callback,
            disable_pbar,
            seed,
            **kwargs,
        ):
            ctx = getattr(self, "_swap_ctx", None)
            effective_callback = callback
            if ctx is not None and ctx["need_swap"]:
                ctx["noise"] = noise
                ctx["raw_latent_image"] = latent_image
                ctx["device"] = device
                ctx["sigmas"] = sigmas
                ctx["denoise_mask"] = denoise_mask
                ctx["seed"] = seed
                ctx["has_latent_shapes"] = "latent_shapes" in kwargs
                ctx["latent_shapes"] = kwargs.get("latent_shapes", None)

                orig_callback = callback

                def _step_callback(step, x0, x, total_steps_cb):
                    ctx["saw_callback"] = True
                    if orig_callback is not None:
                        orig_callback(step, x0, x, total_steps_cb)
                    if not ctx["swapped"] and (step + 1) >= ctx["eff_split"]:
                        self._switch_to_model_2()

                effective_callback = _step_callback

            return super().inner_sample(
                noise,
                latent_image,
                device,
                sampler,
                sigmas,
                denoise_mask,
                effective_callback,
                disable_pbar,
                seed,
                **kwargs,
            )

        def outer_predict_noise(self, x, timestep, model_options={}, seed=None):
            ctx = getattr(self, "_swap_ctx", None)
            effective_opts = model_options
            if ctx is not None and ctx["need_swap"]:
                if not ctx["swapped"] and not ctx["saw_callback"] and timestep is not None:
                    try:
                        cur_sigma = float(timestep.reshape(-1)[0].item())
                        crossed = (
                            cur_sigma < ctx["split_sigma"]
                            if ctx["is_descending"]
                            else cur_sigma > ctx["split_sigma"]
                        )
                        if crossed:
                            self._switch_to_model_2()
                    except Exception:
                        pass
                if ctx["swapped"] and ctx.get("model2_options") is not None:
                    effective_opts = ctx["model2_options"]

            return super().outer_predict_noise(x, timestep, model_options=effective_opts, seed=seed)

    _STEP_SPLIT_GUIDER_CLASS = Guider_StepSplitDualModel
    return _STEP_SPLIT_GUIDER_CLASS


class StepSplitDualModelGuider:
    """
    分步双模引导器节点：
    适用于同一个底模在采样前后阶段挂载不同 LoRA 的场景。
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model_1": ("MODEL", {"tooltip": "前 split_step 步使用的模型（建议仅同底模挂载不同 LoRA）"}),
                "model_2": ("MODEL", {"tooltip": "第 split_step 步及之后使用的模型（总步数 <= split_step 时不会使用和加载）"}),
                "conditioning": ("CONDITIONING", {"tooltip": "单条件输入（与官方 BasicGuider 一致）"}),
                "split_step": ("INT", {
                    "default": 10,
                    "min": 0,
                    "max": 10000,
                    "step": 1,
                    "tooltip": "分步位置：前 split_step 步走 model_1，其余步走 model_2；总步数小于等于该值时全程仅用 model_1",
                }),
            }
        }

    RETURN_TYPES = ("GUIDER",)
    RETURN_NAMES = ("guider",)
    FUNCTION = "get_guider"
    CATEGORY = "工具测试"

    def get_guider(self, model_1, model_2, conditioning, split_step):
        guider_cls = _get_step_split_guider_class()
        guider = guider_cls(model_1, model_2, split_step)
        guider.set_conds(conditioning)
        return (guider,)


# ================= 🔗 文本拼接节点 (V3 Autogrow) =================
class StringConcatAutogrow(io.ComfyNode):
    """
    基于 ComfyUI V3 原生 Autogrow 的文本拼接节点：
    支持自动追加字符串输入接口，并按接口序号顺序直接拼接输出。
    """

    @classmethod
    def define_schema(cls):
        template = io.Autogrow.TemplatePrefix(
            input=io.String.Input(
                "text",
                default="",
                optional=True,
                force_input=True,
                tooltip="输入要拼接的字符串，连线后会自动追加下一个输入接口",
            ),
            prefix="text_",
            min=1,
        )
        return io.Schema(
            node_id="ToolsTestStringConcat",
            display_name="🔗 文本拼接",
            category="工具测试",
            description="自动追加字符串输入接口，按顺序将所有输入的字符串直接拼接为一个字符串输出。",
            inputs=[
                io.Autogrow.Input("texts", optional=True, template=template),
            ],
            outputs=[
                io.String.Output(display_name="text"),
            ],
        )

    @classmethod
    def execute(cls, texts: io.Autogrow.Type = None) -> io.NodeOutput:
        if not texts:
            return io.NodeOutput("")

        def _sort_key(item):
            key = str(item[0])
            tail = key.rsplit("_", 1)[-1]
            try:
                return (0, int(tail), key)
            except ValueError:
                return (1, 0, key)

        parts = []
        for _, val in sorted(texts.items(), key=_sort_key):
            if val is None:
                continue
            parts.append(val if isinstance(val, str) else str(val))
        return io.NodeOutput("".join(parts))


try:
    from .video_clip_loader import VideoClipLoader, VideoDataSplitter
except Exception as e:
    print(f"[Tools_Test] 导入 VideoClipLoader / VideoDataSplitter 失败: {e}")
    VideoClipLoader = None
    VideoDataSplitter = None

try:
    from .bin_tensor_multi_loader import LoadImageBinTensorTest
except Exception as e:
    print(f"[Tools_Test] 导入 LoadImageBinTensorTest 失败: {e}")
    LoadImageBinTensorTest = None

try:
    from .for_loop import ToolsTestForLoopStart, ToolsTestForLoopEnd, ToolsTestForLoopStep
except Exception as e:
    print(f"[Tools_Test] 导入 ForLoop 节点失败: {e}")
    ToolsTestForLoopStart = None
    ToolsTestForLoopEnd = None
    ToolsTestForLoopStep = None

class ToolsTestExtension(ComfyExtension):
    @override
    async def get_node_list(self) -> list[type[io.ComfyNode]]:
        nodes: list[type[io.ComfyNode]] = [
            AspectRatioResolutionSelector,
            AspectRatioTableResolutionSelector,
            ImageAddNoiseBalanced,
            StringConcatAutogrow,
        ]
        if VideoClipLoader is not None:
            nodes.append(VideoClipLoader)
        if LoadImageBinTensorTest is not None:
            nodes.append(LoadImageBinTensorTest)
        return nodes

async def comfy_entrypoint() -> ToolsTestExtension:
    return ToolsTestExtension()

try:
    from .template_textbox import TemplateTextboxNode
except Exception as e:
    print(f"[Tools_Test] 导入 TemplateTextboxNode 失败: {e}")
    TemplateTextboxNode = None

NODE_CLASS_MAPPINGS = {
    "AspectRatioResolutionSelector": AspectRatioResolutionSelector,
    "AspectRatioTableResolutionSelector": AspectRatioTableResolutionSelector,
    "ImageAddNoiseBalanced": ImageAddNoiseBalanced,
    "SoulXSinger_Lyric_Editor": SoulXSinger_Lyric_Editor,
    "UniversalWildcardPassthrough": UniversalWildcardPassthrough,
    "AudioSlicerPreviewNode": AudioSlicerPreviewNode,
    "VideoFrameAudioSlicer": VideoFrameAudioSlicer,
    "StepSplitDualModelGuider": StepSplitDualModelGuider,
    "ToolsTestStringConcat": StringConcatAutogrow,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "AspectRatioResolutionSelector": "Aspect Ratio Resolution Selector",
    "AspectRatioTableResolutionSelector": "📐 正比例分辨率选择器 (AspectRatioTableResolutionSelector)",
    "ImageAddNoiseBalanced": "保亮对称加噪 (Image Add Noise Balanced)",
    "SoulXSinger_Lyric_Editor": "SoulX-Singer 歌词与发音可视化纠错器 (SoulX-Singer Lyric Editor)",
    "UniversalWildcardPassthrough": "万能通配符转换器 (Universal Wildcard Passthrough)",
    "AudioSlicerPreviewNode": "✂️ 音频裁剪与预览器 (Audio Slicer)",
    "VideoFrameAudioSlicer": "🎞️ 视频帧索引音频切片 (Video Frame Audio Slicer)",
    "StepSplitDualModelGuider": "🔀 分步双模引导器",
    "ToolsTestStringConcat": "🔗 文本拼接",
}

if VideoClipLoader is not None:
    NODE_CLASS_MAPPINGS["VideoClipLoader"] = VideoClipLoader
    NODE_DISPLAY_NAME_MAPPINGS["VideoClipLoader"] = "🎞️ 视频剪辑加载器 (Video Clip Loader)"

if VideoDataSplitter is not None:
    NODE_CLASS_MAPPINGS["VideoDataSplitter"] = VideoDataSplitter
    NODE_DISPLAY_NAME_MAPPINGS["VideoDataSplitter"] = "📦 视频数据分离器 (Video Data Splitter)"

if TemplateTextboxNode is not None:
    NODE_CLASS_MAPPINGS["TemplateTextboxNode"] = TemplateTextboxNode
    NODE_DISPLAY_NAME_MAPPINGS["TemplateTextboxNode"] = "模板文本框"

if LoadImageBinTensorTest is not None:
    NODE_CLASS_MAPPINGS["LoadImageBinTensorTest"] = LoadImageBinTensorTest
    NODE_DISPLAY_NAME_MAPPINGS["LoadImageBinTensorTest"] = "🧪 图像多重加载 (Multi Load Image Bin Tensor)"

if ToolsTestForLoopStart is not None and ToolsTestForLoopEnd is not None:
    NODE_CLASS_MAPPINGS["ToolsTestForLoopStart"] = ToolsTestForLoopStart
    NODE_CLASS_MAPPINGS["ToolsTestForLoopEnd"] = ToolsTestForLoopEnd
    NODE_CLASS_MAPPINGS["ToolsTestForLoopStep"] = ToolsTestForLoopStep
    NODE_DISPLAY_NAME_MAPPINGS["ToolsTestForLoopStart"] = "🔁 For 循环开始 (ToolsTest)"
    NODE_DISPLAY_NAME_MAPPINGS["ToolsTestForLoopEnd"] = "🔁 For 循环结束 (ToolsTest)"
    NODE_DISPLAY_NAME_MAPPINGS["ToolsTestForLoopStep"] = "For 循环步进 (内部)"

WEB_DIRECTORY = "./web"
__all__ = ['NODE_CLASS_MAPPINGS', 'NODE_DISPLAY_NAME_MAPPINGS', 'WEB_DIRECTORY', 'comfy_entrypoint']

