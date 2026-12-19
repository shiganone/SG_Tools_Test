# -*- coding: utf-8 -*-
import os
import re
import json
import pickle
import numpy as np
import torch
from comfy_api.latest import io

try:
    import folder_paths
except Exception:
    folder_paths = None

try:
    from server import PromptServer
    from aiohttp import web
except Exception:
    PromptServer = None
    web = None


# ================= 📂 官方根目录与路径解析引擎 =================
def _get_official_roots() -> tuple[str, str]:
    """获取官方 output 与 input 根目录的绝对路径"""
    if folder_paths is not None:
        out_dir = os.path.abspath(folder_paths.get_output_directory())
        in_dir = os.path.abspath(folder_paths.get_input_directory())
    else:
        out_dir = os.path.abspath(os.path.join(os.getcwd(), "output"))
        in_dir = os.path.abspath(os.path.join(os.getcwd(), "input"))
    return out_dir, in_dir


def _natural_sort_key(text: str):
    """自然数字排序键：确保 2 排在 10 前面"""
    parts = re.split(r"(\d+)", str(text))
    return [int(p) if p.isdigit() else p.lower() for p in parts]


def _scan_dir_tree(abs_dir: str, rel_prefix: str, ext: str = ".pkl", keep_empty_dirs: bool = True) -> dict:
    """
    递归扫描指定专属目录下的子文件夹与有效目标文件（按自然数字顺序排序）。
    """
    folders = []
    files = []

    if not os.path.isdir(abs_dir):
        return {
            "name": rel_prefix.split("/")[-1],
            "path": rel_prefix,
            "folders": folders,
            "files": files,
        }

    try:
        entries = list(os.scandir(abs_dir))
    except OSError:
        entries = []

    dir_entries = []
    file_entries = []
    for entry in entries:
        name = entry.name
        if name.startswith(".") or name == "__pycache__":
            continue
        try:
            if entry.is_dir(follow_symlinks=False):
                dir_entries.append(entry)
            elif entry.is_file(follow_symlinks=False) and name.lower().endswith(ext.lower()):
                file_entries.append(entry)
        except OSError:
            continue

    dir_entries.sort(key=lambda e: _natural_sort_key(e.name))
    file_entries.sort(key=lambda e: _natural_sort_key(e.name))

    for d in dir_entries:
        child_rel = f"{rel_prefix}/{d.name}"
        child_node = _scan_dir_tree(d.path, child_rel, ext=ext, keep_empty_dirs=keep_empty_dirs)
        if keep_empty_dirs or child_node["folders"] or child_node["files"]:
            folders.append(child_node)

    for f in file_entries:
        files.append({
            "name": f.name,
            "path": f"{rel_prefix}/{f.name}",
        })

    return {
        "name": rel_prefix.split("/")[-1],
        "path": rel_prefix,
        "folders": folders,
        "files": files,
    }


def build_root_trees(node_kind: str = "image") -> list[dict]:
    """构建最外层为 output 与 input（指向专属图像二进制张量目录）的可加载目录树"""
    out_dir, in_dir = _get_official_roots()
    sub_dir = "image_bin_tensor_data"

    out_target_dir = os.path.join(out_dir, sub_dir)
    output_tree = _scan_dir_tree(out_target_dir, f"output/{sub_dir}", ext=".pkl", keep_empty_dirs=True)
    output_tree["name"] = f"output/{sub_dir}"

    in_target_dir = os.path.join(in_dir, sub_dir)
    input_tree = _scan_dir_tree(in_target_dir, f"input/{sub_dir}", ext=".pkl", keep_empty_dirs=True)
    input_tree["name"] = f"input/{sub_dir}"

    return [output_tree, input_tree]


if PromptServer is not None and hasattr(PromptServer, "instance") and PromptServer.instance is not None and web is not None:
    @PromptServer.instance.routes.get("/tools_test/bin_loader/tree")
    async def get_bin_loader_tree_api(request):
        try:
            trees = build_root_trees(node_kind="image")
            return web.json_response({"roots": trees})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)


# ================= 🧭 路径解析与合法性校验 =================
_WIN_ABS_PATTERN = re.compile(r"^[a-zA-Z]:([\\/]|$)")


def _is_absolute_or_drive_path(path_str: str) -> bool:
    if os.path.isabs(path_str):
        return True
    if _WIN_ABS_PATTERN.match(path_str):
        return True
    if path_str.startswith("\\\\"):
        return True
    return False


def _resolve_relative_root_path(rel_spec: str) -> str:
    """将 output/... 或 input/... 映射到对应的官方默认目录"""
    norm = rel_spec.replace("\\", "/").strip()
    lower = norm.lower()
    out_dir, in_dir = _get_official_roots()

    if lower == "output" or lower.startswith("output/"):
        base_dir = out_dir
        sub = norm[6:].lstrip("/")
    elif lower == "input" or lower.startswith("input/"):
        base_dir = in_dir
        sub = norm[5:].lstrip("/")
    else:
        raise ValueError(f"路径地址不合法: '{rel_spec}'。必须为带盘符的绝对路径，或以 output/ 、input/ 开头。")

    if not sub:
        raise ValueError(f"手动路径仅支持加载单个文件，不能直接指向根目录 '{norm}'。")

    sub_parts = [p for p in sub.split("/") if p]
    return os.path.abspath(os.path.join(base_dir, *sub_parts))


def resolve_manual_path(manual_path: str) -> str:
    """
    解析单行路径文本框：
    1. 支持带盘符/系统绝对路径；
    2. 非绝对路径则校验是否以 output/ 或 input/ 开头，否则报路径不合法；
    3. 省略 .pkl 后缀时自动补全 .pkl 进行查找；
    4. 不支持直接加载文件夹（若指向文件夹且无同名 .pkl 文件，明确报错）；
    5. 找不到文件时明确报错。
    """
    raw = str(manual_path).strip()
    if (raw.startswith('"') and raw.endswith('"')) or (raw.startswith("'") and raw.endswith("'")):
        raw = raw[1:-1].strip()

    if not raw:
        raise ValueError("手动路径为空。")

    if _is_absolute_or_drive_path(raw):
        candidate = os.path.abspath(raw)
    else:
        candidate = _resolve_relative_root_path(raw)

    if candidate.lower().endswith(".pkl"):
        if os.path.isdir(candidate):
            raise ValueError(f"手动路径仅支持加载单个文件，不能指向文件夹: '{candidate}'")
        if not os.path.isfile(candidate):
            raise FileNotFoundError(f"找不到指定的 .pkl 文件: '{candidate}'")
        return candidate

    # 省略扩展名时自动补全 .pkl 查找
    pkl_candidate = f"{candidate}.pkl"
    if os.path.isfile(pkl_candidate):
        return pkl_candidate

    if os.path.isdir(candidate):
        raise ValueError(f"手动路径仅支持加载单个文件，不能直接加载文件夹: '{candidate}'")

    raise FileNotFoundError(f"找不到指定的 .pkl 文件: '{pkl_candidate}'")


def parse_selected_files_json(selected_files_json: str) -> list[str]:
    if not isinstance(selected_files_json, str) or not selected_files_json.strip():
        return []
    try:
        parsed = json.loads(selected_files_json)
    except Exception:
        return []
    if not isinstance(parsed, list):
        return []
    result = []
    for item in parsed:
        if isinstance(item, str) and item.strip():
            result.append(item.strip())
    return result


def resolve_target_file_paths(manual_path: str = "", selected_files_json: str = "[]") -> list[str]:
    """根据优先级解析本次要加载的真实文件路径列表（手动路径非空时优先于下方列表）"""
    manual_raw = str(manual_path or "").strip()
    if manual_raw:
        return [resolve_manual_path(manual_raw)]

    selected_items = parse_selected_files_json(selected_files_json)
    if not selected_items:
        raise ValueError("未选择任何要加载的文件！请点击上方切换至「选择模式」选中文件，或在「manual_path」填入路径。")

    resolved_paths = []
    for rel_item in selected_items:
        full_p = resolve_manual_path(rel_item)
        resolved_paths.append(full_p)
    return resolved_paths


def compute_files_fingerprint(manual_path: str = "", selected_files_json: str = "[]"):
    try:
        paths = resolve_target_file_paths(manual_path, selected_files_json)
        sig = []
        for p in paths:
            st = os.stat(p)
            sig.append((p, st.st_mtime_ns, st.st_size))
        return tuple(sig)
    except Exception:
        return float("NaN")


# ================= 📦 二进制张量解压与合并核心引擎 =================
def _decompress_chunk(chunk_data: bytes, algo: str) -> bytes:
    if algo in ("blosc_zstd", "blosc"):
        try:
            import blosc
        except ImportError as e:
            raise ImportError(f"缺少 blosc 解压库，无法读取压缩数据 ({algo}): {e}")
        return blosc.decompress(chunk_data)
    elif algo == "zstd":
        try:
            import zstandard as zstd
        except ImportError as e:
            raise ImportError(f"缺少 zstandard 解压库，无法读取压缩数据 ({algo}): {e}")
        dctx = zstd.ZstdDecompressor()
        return dctx.decompress(chunk_data)
    return chunk_data


def _normalize_np_dtype(dtype_str: str) -> str:
    clean = str(dtype_str).replace("torch.", "").strip()
    if clean in ("bool", "bool_", "bool8"):
        return "bool"
    return clean


def _read_pkl_payload(file_path: str) -> dict:
    with open(file_path, "rb") as f:
        payload = pickle.load(f)
    if not isinstance(payload, dict) or "chunks" not in payload or "shape" not in payload:
        raise ValueError(f"文件格式不合法，缺少必要的张量结构信息: '{file_path}'")
    return payload


def _decode_chunks_from_payload(payload: dict, file_path: str) -> tuple[list[torch.Tensor], tuple[int, ...], int]:
    comp_algo = payload.get("compression", "none")
    shape = tuple(int(x) for x in payload["shape"])
    if len(shape) == 0:
        raise ValueError(f"张量形状信息无效: '{file_path}'")
    dtype_str = _normalize_np_dtype(payload.get("dtype", "float32"))
    np_dtype = np.dtype(dtype_str)

    chunk_tensors = []
    frame_count = 0
    for chunk_data in payload.get("chunks", []):
        decompressed = _decompress_chunk(chunk_data, comp_algo)
        chunk_np = np.frombuffer(decompressed, dtype=np_dtype).copy()
        chunk_np = chunk_np.reshape(-1, *shape[1:])
        t = torch.from_numpy(chunk_np)
        frame_count += int(t.shape[0])
        chunk_tensors.append(t)

    if not chunk_tensors:
        raise ValueError(f"文件内不包含任何有效的张量帧数据: '{file_path}'")

    return chunk_tensors, shape, frame_count


def _to_float32_image_tensor(t: torch.Tensor) -> torch.Tensor:
    if t.dtype == torch.uint8:
        return t.float() / 255.0
    if t.dtype != torch.float32:
        return t.float()
    return t


def load_and_merge_images(file_paths: list[str]) -> torch.Tensor:
    """
    加载并按顺序合并多个图像 .pkl 文件：
    - 校验除第0维外的空间分辨率与通道数完全一致，不一致直接报错；
    - 采用紧凑类型暂存 + 预分配 float32 目标张量填充，降低多文件合并瞬间内存峰值。
    """
    if len(file_paths) == 1:
        payload = _read_pkl_payload(file_paths[0])
        chunks, _, _ = _decode_chunks_from_payload(payload, file_paths[0])
        if len(chunks) == 1:
            return _to_float32_image_tensor(chunks[0])
        merged = torch.cat(chunks, dim=0)
        return _to_float32_image_tensor(merged)

    base_spatial = None
    total_frames = 0
    all_compact_chunks: list[torch.Tensor] = []

    for fp in file_paths:
        payload = _read_pkl_payload(fp)
        chunks, shape, f_count = _decode_chunks_from_payload(payload, fp)
        spatial = shape[1:]
        if base_spatial is None:
            base_spatial = spatial
        elif spatial != base_spatial:
            raise ValueError(
                f"多图像文件尺寸或通道数不一致！基准尺寸为 {base_spatial}，"
                f"文件 '{os.path.basename(fp)}' 为 {spatial}。"
            )
        total_frames += f_count
        all_compact_chunks.extend(chunks)

    output = torch.empty((total_frames, *base_spatial), dtype=torch.float32)
    cursor = 0
    for idx in range(len(all_compact_chunks)):
        c = all_compact_chunks[idx]
        all_compact_chunks[idx] = None
        n = int(c.shape[0])
        if c.dtype == torch.uint8:
            output[cursor:cursor + n].copy_(c).div_(255.0)
        else:
            output[cursor:cursor + n].copy_(c)
        cursor += n

    return output


# ================= 🧪 测试多文件加载节点 (V3 ComfyNode) =================
class LoadImageBinTensorTest(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="LoadImageBinTensorTest",
            display_name="🧪 图像多重加载 (Multi Load Image Bin Tensor)",
            category="工具测试",
            inputs=[
                io.String.Input(
                    "manual_path",
                    default="",
                    multiline=False,
                    tooltip="可选单行路径（非空时优先于下方列表，仅加载单个文件）：支持带盘符绝对路径，或以 output/ 、input/ 开头；可省略 .pkl 后缀。",
                ),
                io.String.Input(
                    "selected_files_json",
                    default="[]",
                    multiline=False,
                    tooltip="内部有序已选文件清单（由节点交互框自动同步维护）",
                ),
            ],
            outputs=[
                io.Image.Output(display_name="image"),
            ],
        )

    @classmethod
    def fingerprint_inputs(cls, manual_path: str = "", selected_files_json: str = "[]", **kwargs) -> any:
        return compute_files_fingerprint(manual_path, selected_files_json)

    @classmethod
    def execute(cls, manual_path: str = "", selected_files_json: str = "[]") -> io.NodeOutput:
        file_paths = resolve_target_file_paths(manual_path, selected_files_json)
        images = load_and_merge_images(file_paths)
        return io.NodeOutput(images)
