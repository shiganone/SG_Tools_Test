import os
import json
import copy
import math
import subprocess
import asyncio
import numpy as np
import torch

import shutil
import hashlib
from collections.abc import Mapping
from typing import TypedDict, Literal
from comfy_api.latest import io

try:
    import folder_paths
except Exception:
    folder_paths = None

try:
    import av
except ImportError:
    av = None

try:
    from server import PromptServer
    from aiohttp import web
except Exception:
    PromptServer = None
    web = None


def find_executable(name: str) -> str:
    """智能查找可执行文件路径 (优先系统 PATH, 次选 imageio_ffmpeg, 后选当前目录)"""
    sys_path = shutil.which(name)
    if sys_path:
        return sys_path
    if name == "ffmpeg":
        try:
            import imageio_ffmpeg
            exe = imageio_ffmpeg.get_ffmpeg_exe()
            if exe and os.path.isfile(exe):
                return exe
        except Exception:
            pass
    for cand in [name, f"{name}.exe", f"./{name}", f"./{name}.exe"]:
        if os.path.isfile(cand):
            return os.path.abspath(cand)
    return name


FFMPEG_PATH = find_executable("ffmpeg")
FFPROBE_PATH = find_executable("ffprobe")

# FFmpeg swscale 缩放算法映射表（FFmpeg swscale 的最近邻插值 flag 关键字为 neighbor 而非 nearest）
FFMPEG_SCALE_ALGO_MAP = {
    "nearest": "neighbor",
    "bilinear": "bilinear",
    "bicubic": "bicubic",
    "lanczos": "lanczos",
    "fast_bilinear": "fast_bilinear",
}


def get_video_full_path(video_filename: str) -> str:
    """解析视频文件的完整物理路径（全面兼容前导/尾随空格、特殊字符、子目录以及多种 ComfyUI 目录）"""
    if not video_filename or video_filename == "无":
        return ""
    
    raw_name = str(video_filename)
    # 去除外层包裹的单双引号，但保留真实空格
    unquoted = raw_name.strip('"').strip("'")
    if os.path.isabs(unquoted) and os.path.isfile(unquoted):
        return unquoted

    candidates_names = [raw_name, unquoted]
    stripped = unquoted.strip()
    if stripped not in candidates_names:
        candidates_names.append(stripped)

    # 1. 尝试 ComfyUI 原生 folder_paths.get_annotated_filepath
    if folder_paths is not None:
        for cname in candidates_names:
            try:
                if hasattr(folder_paths, "get_annotated_filepath"):
                    annotated = folder_paths.get_annotated_filepath(cname)
                    if annotated and os.path.isfile(annotated):
                        return annotated
            except Exception:
                pass

    # 2. 收集所有可能的目录
    base_dirs = []
    if folder_paths is not None:
        try:
            in_dir = folder_paths.get_input_directory()
            if in_dir and os.path.isdir(in_dir) and in_dir not in base_dirs:
                base_dirs.append(in_dir)
        except Exception:
            pass
        try:
            out_dir = folder_paths.get_output_directory()
            if out_dir and os.path.isdir(out_dir) and out_dir not in base_dirs:
                base_dirs.append(out_dir)
        except Exception:
            pass
        try:
            tmp_dir = folder_paths.get_temp_directory()
            if tmp_dir and os.path.isdir(tmp_dir) and tmp_dir not in base_dirs:
                base_dirs.append(tmp_dir)
        except Exception:
            pass

    for default_name in ["input", "output", "temp"]:
        d = os.path.join(os.getcwd(), default_name)
        if os.path.isdir(d) and d not in base_dirs:
            base_dirs.append(d)
    if os.getcwd() not in base_dirs:
        base_dirs.append(os.getcwd())

    # 3. 直接在各基础目录下拼接匹配
    for bdir in base_dirs:
        for cname in candidates_names:
            p = os.path.join(bdir, cname)
            if os.path.isfile(p):
                return p

    # 4. 递归搜索各目录及子文件夹，支持模糊匹配空格
    for bdir in base_dirs:
        if not os.path.isdir(bdir):
            continue
        try:
            for root, dirs, files in os.walk(bdir):
                for f in files:
                    for cname in candidates_names:
                        if f == cname or f == cname.strip() or f.strip() == cname.strip():
                            full_p = os.path.join(root, f)
                            if os.path.isfile(full_p):
                                return full_p
        except Exception:
            pass

    return ""


_video_dims_cache = {}
_video_meta_cache = {}
_video_start_time_cache = {}


def _get_preview_temp_dir() -> str:
    """获取并确保预览缓存临时目录存在"""
    temp_dir = ""
    if folder_paths is not None:
        try:
            temp_dir = folder_paths.get_temp_directory()
        except Exception:
            temp_dir = ""
    if not temp_dir or not os.path.isdir(temp_dir):
        temp_dir = os.path.join(os.getcwd(), "temp")
    os.makedirs(temp_dir, exist_ok=True)
    return temp_dir


def _get_video_dimensions_cached(full_path: str):
    """缓存获取视频原始宽高与帧率，供面板预览与节点执行共用"""
    try:
        mtime = os.path.getmtime(full_path)
    except Exception:
        mtime = 0
    cached = _video_dims_cache.get(full_path)
    if cached and cached[0] == mtime:
        return cached[1], cached[2], cached[3]

    w, h, fps = 0, 0, 30.0
    if av is not None:
        try:
            container = av.open(full_path)
            if container.streams.video:
                v = container.streams.video[0]
                w = int(v.codec_context.width or 0)
                h = int(v.codec_context.height or 0)
                if v.average_rate is not None and float(v.average_rate) > 0:
                    fps = float(v.average_rate)
                elif v.base_rate is not None and float(v.base_rate) > 0:
                    fps = float(v.base_rate)
            container.close()
        except Exception:
            pass

    if w <= 0 or h <= 0:
        try:
            cmd = [
                FFPROBE_PATH, "-v", "error", "-select_streams", "v:0",
                "-show_entries", "stream=width,height,r_frame_rate",
                "-of", "json", full_path
            ]
            proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
            if proc.returncode == 0:
                info = json.loads(proc.stdout)
                streams = info.get("streams", [])
                if streams:
                    s0 = streams[0]
                    w = int(s0.get("width", 0))
                    h = int(s0.get("height", 0))
                    r_fps = s0.get("r_frame_rate", "")
                    if "/" in r_fps:
                        num, den = r_fps.split("/")
                        if float(den) > 0:
                            fps = float(num) / float(den)
        except Exception:
            pass

    if w > 0 and h > 0:
        if len(_video_dims_cache) >= 512:
            _video_dims_cache.clear()
        _video_dims_cache[full_path] = (mtime, w, h, fps)
    return w, h, fps


def _get_video_start_time_cached(full_path: str) -> float:
    """缓存获取视频首帧展示起始时间（秒），用于消除音视频偏移导致的抽帧错位"""
    try:
        mtime = os.path.getmtime(full_path)
    except Exception:
        mtime = 0
    cached = _video_start_time_cache.get(full_path)
    if cached and cached[0] == mtime:
        return cached[1]

    vstart = 0.0
    probed = False
    if av is not None:
        try:
            container = av.open(full_path)
            if container.streams.video:
                v = container.streams.video[0]
                if v.start_time is not None and v.time_base is not None:
                    vstart = float(v.start_time * v.time_base)
                    probed = True
            container.close()
        except Exception:
            pass

    if not probed:
        try:
            cmd = [
                FFPROBE_PATH, "-v", "error", "-select_streams", "v:0",
                "-show_entries", "stream=start_time",
                "-of", "csv=p=0", full_path
            ]
            proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
            if proc.returncode == 0:
                txt = (proc.stdout or "").strip()
                if txt and txt != "N/A":
                    vstart = float(txt.splitlines()[0].strip())
        except Exception:
            pass

    if len(_video_start_time_cache) >= 512:
        _video_start_time_cache.clear()
    _video_start_time_cache[full_path] = (mtime, vstart)
    return vstart


def _probe_video_info_sync(full_path: str) -> tuple[float, int, int, int, float]:
    """同步探测视频元数据（供异步 HTTP 路由通过线程池调用，避免阻塞事件循环）"""
    fps = 30.0
    width = 512
    height = 288
    total_frames = 0
    duration = 0.0

    if av is not None:
        try:
            container = av.open(full_path)
            if container.streams.video:
                v = container.streams.video[0]
                width = v.codec_context.width or 512
                height = v.codec_context.height or 288
                if v.average_rate is not None and float(v.average_rate) > 0:
                    fps = float(v.average_rate)
                elif v.base_rate is not None and float(v.base_rate) > 0:
                    fps = float(v.base_rate)

                if v.frames is not None and v.frames > 0:
                    total_frames = int(v.frames)
                if container.duration is not None and container.duration > 0:
                    duration = float(container.duration) / float(av.time_base)
                    if total_frames <= 0 and fps > 0:
                        total_frames = max(1, int(round(duration * fps)))
            container.close()
        except Exception as e:
            print(f"[VideoClipLoader] 读取视频元数据异常 (av): {e}")

    if total_frames <= 0 or duration <= 0:
        try:
            cmd = [
                FFPROBE_PATH, "-v", "error", "-select_streams", "v:0",
                "-show_entries", "stream=width,height,r_frame_rate,duration,nb_frames",
                "-show_entries", "format=duration",
                "-of", "json", full_path
            ]
            proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
            if proc.returncode == 0:
                info = json.loads(proc.stdout)
                streams = info.get("streams", [])
                if streams:
                    s0 = streams[0]
                    width = int(s0.get("width", width))
                    height = int(s0.get("height", height))
                    r_fps = s0.get("r_frame_rate", "")
                    if "/" in r_fps:
                        num, den = r_fps.split("/")
                        if float(den) > 0:
                            fps = float(num) / float(den)
                    if "nb_frames" in s0 and int(s0["nb_frames"]) > 0:
                        total_frames = int(s0["nb_frames"])
                if "format" in info and "duration" in info["format"]:
                    duration = float(info["format"]["duration"])
                    if total_frames <= 0 and fps > 0:
                        total_frames = max(1, int(round(duration * fps)))
        except Exception as e:
            print(f"[VideoClipLoader] ffprobe 探测异常: {e}")

    return fps, width, height, total_frames, duration


def _probe_video_meta_cached(full_path: str) -> tuple[float, int, int, int, float]:
    """带 mtime 缓存的视频元数据探测（供执行阶段动态适配剪辑分段长度与输出参数使用）"""
    if not full_path or not os.path.isfile(full_path):
        return 30.0, 0, 0, 0, 0.0
    try:
        mtime = os.path.getmtime(full_path)
    except Exception:
        mtime = 0
    cached = _video_meta_cache.get(full_path)
    if cached and cached[0] == mtime:
        return cached[1], cached[2], cached[3], cached[4], cached[5]

    fps, w, h, total_frames, duration = _probe_video_info_sync(full_path)
    if len(_video_meta_cache) >= 512:
        _video_meta_cache.clear()
    _video_meta_cache[full_path] = (mtime, fps, w, h, total_frames, duration)
    return fps, w, h, total_frames, duration


def _extract_first_frame_pyav_sync(full_path: str, tmp_cache_file: str) -> bool:
    """使用 PyAV 提取首帧到临时 JPEG 文件"""
    if av is None:
        return False
    try:
        container = av.open(full_path)
        try:
            for frame in container.decode(video=0):
                img = frame.to_image()
                img.save(tmp_cache_file, format="JPEG", quality=85)
                return os.path.isfile(tmp_cache_file) and os.path.getsize(tmp_cache_file) > 100
        finally:
            container.close()
    except Exception as e:
        print(f"[VideoClipLoader] PyAV 提取首帧异常: {e}")
    return False


async def _run_webm_transcode_with_fallback(
    cmd: list,
    fallback_cmd: list,
    tmp_cache_file: str,
    cache_file: str,
    min_size: int,
    label: str
):
    """执行带取消清理与无音频降级重试的异步 WebM 转码并原子写入缓存文件"""
    for idx, cur_cmd in enumerate((cmd, fallback_cmd)):
        if os.path.isfile(tmp_cache_file):
            try:
                os.remove(tmp_cache_file)
            except Exception:
                pass
        proc = None
        try:
            proc = await asyncio.create_subprocess_exec(
                *cur_cmd,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
                stdin=asyncio.subprocess.DEVNULL
            )
            await proc.wait()
        except asyncio.CancelledError:
            if proc is not None:
                try:
                    proc.kill()
                except Exception:
                    pass
            if os.path.isfile(tmp_cache_file):
                try:
                    os.remove(tmp_cache_file)
                except Exception:
                    pass
            raise
        except Exception as e:
            suffix = "无音频降级转码异常" if idx == 1 else "转码异常"
            print(f"[VideoClipLoader] {label}{suffix}: {e}")

        if os.path.isfile(tmp_cache_file) and os.path.getsize(tmp_cache_file) >= min_size:
            os.replace(tmp_cache_file, cache_file)
            return True
    return False


# ==============================================================================
# 🚀 HTTP 实时流式预览与元数据 API 路由（零落盘、全关键帧 GOP=1、轻量不走队列）
# ==============================================================================
if PromptServer is not None and hasattr(PromptServer, "instance") and PromptServer.instance is not None:

    @PromptServer.instance.routes.get("/tools_test/video_clip_loader/info")
    async def get_video_info_api(request):
        """轻量获取视频元数据（宽高、fps、总帧数、时长）"""
        # 绝不调用 .strip()，完整保留文件名可能自带的首尾空格
        video_name = request.query.get("video_path", "")
        full_path = get_video_full_path(video_name)

        if not full_path or not os.path.isfile(full_path):
            return web.json_response({
                "success": False,
                "error": f"找不到视频文件: {video_name}",
                "fps": 30.0,
                "total_frames": 0,
                "width": 512,
                "height": 288,
                "duration": 0.0
            })

        fps, width, height, total_frames, duration = await asyncio.to_thread(_probe_video_info_sync, full_path)

        return web.json_response({
            "success": True,
            "video_path": video_name,
            "full_path": full_path,
            "fps": round(fps, 6),
            "total_frames": max(1, total_frames),
            "width": width,
            "height": height,
            "duration": duration
        })


    _preview_transcode_locks = {}

    def _get_preview_lock(cache_key: str) -> asyncio.Lock:
        lock = _preview_transcode_locks.get(cache_key)
        if lock is None:
            if len(_preview_transcode_locks) >= 256:
                stale_keys = [k for k, lk in _preview_transcode_locks.items() if not lk.locked()]
                for k in stale_keys[:128]:
                    _preview_transcode_locks.pop(k, None)
            lock = asyncio.Lock()
            _preview_transcode_locks[cache_key] = lock
        return lock

    @PromptServer.instance.routes.get("/tools_test/video_clip_loader/preview")
    async def video_preview_stream_api(request):
        """
        剪辑编辑器专用全关键帧预览视频流（GOP=1，毫秒级逐帧寻道）
        """
        video_name = request.query.get("video_path", "")
        full_path = get_video_full_path(video_name)

        if not full_path or not os.path.isfile(full_path):
            return web.Response(status=404, text=f"视频文件不存在: {video_name}")

        try:
            target_fps = max(1.0, float(request.query.get("fps", 30)))
        except Exception:
            target_fps = 30.0

        try:
            preview_mp = float(request.query.get("mp", 0.5))
            if not math.isfinite(preview_mp) or preview_mp < 0:
                preview_mp = 0.5
            preview_mp = round(preview_mp, 2)
        except Exception:
            preview_mp = 0.5

        orig_w, orig_h, orig_fps = await asyncio.to_thread(_get_video_dimensions_cached, full_path)
        effective_fps = orig_fps if (orig_fps > 0 and abs(target_fps - orig_fps) < 0.001) else target_fps

        vf_filters = ["setpts=PTS-STARTPTS"]
        scale_filter = ""
        target_w = 0
        if preview_mp > 0 and orig_w > 0 and orig_h > 0:
            target_pixels = preview_mp * 1_000_000.0
            if (orig_w * orig_h) > target_pixels:
                scale_ratio = math.sqrt(target_pixels / float(orig_w * orig_h))
                target_w = max(2, (int(orig_w * scale_ratio) // 2) * 2)
                scale_filter = f"scale={target_w}:-2:flags=fast_bilinear"

        fps_filter = f"fps=fps={effective_fps}"
        if scale_filter:
            if effective_fps > max(1.0, orig_fps):
                vf_filters.extend([scale_filter, fps_filter])
            else:
                vf_filters.extend([fps_filter, scale_filter])
        else:
            vf_filters.append(fps_filter)
        vf_str = ",".join(vf_filters)

        temp_dir = _get_preview_temp_dir()
        mtime = os.path.getmtime(full_path) if os.path.isfile(full_path) else 0
        cache_key = hashlib.md5(f"{full_path}_{mtime}_{effective_fps:.6f}_w{target_w}_audio_v4".encode()).hexdigest()
        cache_file = os.path.join(temp_dir, f"vcl_preview_{cache_key}.webm")

        if os.path.isfile(cache_file) and os.path.getsize(cache_file) > 1024:
            return web.FileResponse(cache_file)

        async with _get_preview_lock(cache_key):
            if os.path.isfile(cache_file) and os.path.getsize(cache_file) > 1024:
                return web.FileResponse(cache_file)

            tmp_cache_file = os.path.join(temp_dir, f"vcl_preview_{cache_key}.{os.getpid()}.tmp.webm")
            base_cmd = [
                FFMPEG_PATH, "-v", "error", "-nostats",
                "-i", full_path,
                "-vf", vf_str,
                "-g", "1", "-keyint_min", "1",
                "-c:v", "libvpx-vp9",
                "-deadline", "realtime",
                "-cpu-used", "8",
                "-row-mt", "1",
                "-b:v", "0",
                "-crf", "38",
            ]
            cmd = base_cmd + ["-c:a", "libopus", "-b:a", "128k", "-f", "webm", "-y", tmp_cache_file]
            fallback_cmd = base_cmd + ["-an", "-f", "webm", "-y", tmp_cache_file]
            await _run_webm_transcode_with_fallback(cmd, fallback_cmd, tmp_cache_file, cache_file, 1025, "编辑器预览")

        if os.path.isfile(cache_file) and os.path.getsize(cache_file) > 1024:
            return web.FileResponse(cache_file)
        return web.Response(status=500, text="无法生成预览视频文件")

    @PromptServer.instance.routes.get("/tools_test/video_clip_loader/panel_preview")
    async def panel_video_preview_api(request):
        """
        节点面板专用轻量化分段视频预览接口（与编辑器预览流完全分离）：
        - 仅截取并转码当前选中分段 [start_frame, end_frame]，不整片转码
        - 使用普通关键帧间隔编码（非全关键帧），大幅降低编码与浏览器解码功耗
        - 自动按不超过 0.2MP（200,000 像素）等比缩小，不放大原视频
        """
        video_name = request.query.get("video_path", "")
        full_path = get_video_full_path(video_name)

        if not full_path or not os.path.isfile(full_path):
            return web.Response(status=404, text=f"视频文件不存在: {video_name}")

        try:
            target_fps = max(1.0, float(request.query.get("fps", 30)))
        except Exception:
            target_fps = 30.0

        try:
            start_frame = max(0, int(request.query.get("start_frame", 0)))
        except Exception:
            start_frame = 0

        try:
            end_frame = max(start_frame, int(request.query.get("end_frame", start_frame)))
        except Exception:
            end_frame = start_frame

        orig_w, orig_h, orig_fps = await asyncio.to_thread(_get_video_dimensions_cached, full_path)
        video_start_time = await asyncio.to_thread(_get_video_start_time_cached, full_path)
        effective_fps = orig_fps if (orig_fps > 0 and abs(target_fps - orig_fps) < 0.001) else target_fps

        vf_filters = ["setpts=PTS-STARTPTS"]
        scale_filter = ""
        target_w = 0
        if orig_w > 0 and orig_h > 0 and (orig_w * orig_h) > 200000:
            scale_ratio = math.sqrt(200000.0 / float(orig_w * orig_h))
            target_w = max(2, (int(orig_w * scale_ratio) // 2) * 2)
            scale_filter = f"scale={target_w}:-2:flags=fast_bilinear"

        fps_filter = f"fps=fps={effective_fps}"
        if scale_filter:
            if effective_fps > max(1.0, orig_fps):
                vf_filters.extend([scale_filter, fps_filter])
            else:
                vf_filters.extend([fps_filter, scale_filter])
        else:
            vf_filters.append(fps_filter)
        vf_str = ",".join(vf_filters)

        start_time = float(start_frame) / float(effective_fps)
        duration_time = max(0.05, float(end_frame - start_frame + 1) / float(effective_fps))

        pre_seek = []
        post_seek = []
        if start_time > 0:
            seek_time = start_time + video_start_time
            if seek_time > 4.0:
                pre_seek = ["-ss", f"{seek_time - 4.0:.6f}"]
                post_seek = ["-ss", "4.0"]
            elif seek_time > 0:
                post_seek = ["-ss", f"{seek_time:.6f}"]

        temp_dir = _get_preview_temp_dir()
        mtime = os.path.getmtime(full_path) if os.path.isfile(full_path) else 0
        cache_key = hashlib.md5(
            f"panel_v2_{full_path}_{mtime}_{effective_fps:.6f}_{start_frame}_{end_frame}_{target_w}".encode()
        ).hexdigest()
        cache_file = os.path.join(temp_dir, f"vcl_panel_{cache_key}.webm")

        if os.path.isfile(cache_file) and os.path.getsize(cache_file) > 512:
            return web.FileResponse(cache_file)

        async with _get_preview_lock(cache_key):
            if os.path.isfile(cache_file) and os.path.getsize(cache_file) > 512:
                return web.FileResponse(cache_file)

            tmp_cache_file = os.path.join(temp_dir, f"vcl_panel_{cache_key}.{os.getpid()}.tmp.webm")
            base_cmd = [
                FFMPEG_PATH, "-v", "error", "-nostats",
            ] + pre_seek + [
                "-i", full_path,
            ] + post_seek + [
                "-t", f"{duration_time:.6f}",
                "-vf", vf_str,
                "-c:v", "libvpx-vp9",
                "-deadline", "realtime",
                "-cpu-used", "8",
                "-crf", "36",
                "-b:v", "0",
            ]
            cmd = base_cmd + ["-c:a", "libopus", "-b:a", "96k", "-f", "webm", "-y", tmp_cache_file]
            fallback_cmd = base_cmd + ["-an", "-f", "webm", "-y", tmp_cache_file]
            await _run_webm_transcode_with_fallback(cmd, fallback_cmd, tmp_cache_file, cache_file, 513, "面板预览")

        if os.path.isfile(cache_file) and os.path.getsize(cache_file) > 512:
            return web.FileResponse(cache_file)
        return web.Response(status=500, text="无法生成面板预览视频文件")

    @PromptServer.instance.routes.get("/tools_test/video_clip_loader/first_frame")
    async def video_first_frame_api(request):
        """
        极速提取视频第 0 帧并返回 JPEG 图片（供节点面板裁切预览 Widget 使用）
        """
        video_name = request.query.get("video_path", "")
        full_path = get_video_full_path(video_name)

        if not full_path or not os.path.isfile(full_path):
            return web.Response(status=404, text=f"视频文件不存在: {video_name}")

        temp_dir = _get_preview_temp_dir()
        mtime = os.path.getmtime(full_path)
        cache_key = hashlib.md5(f"first_frame_{full_path}_{mtime}".encode("utf-8")).hexdigest()
        cache_file = os.path.join(temp_dir, f"vcl_thumb_{cache_key}.jpg")

        if os.path.isfile(cache_file) and os.path.getsize(cache_file) > 100:
            return web.FileResponse(cache_file)

        async with _get_preview_lock(f"thumb_{cache_key}"):
            if os.path.isfile(cache_file) and os.path.getsize(cache_file) > 100:
                return web.FileResponse(cache_file)

            tmp_cache_file = os.path.join(temp_dir, f"vcl_thumb_{cache_key}.{os.getpid()}.tmp.jpg")
            try:
                if await asyncio.to_thread(_extract_first_frame_pyav_sync, full_path, tmp_cache_file):
                    os.replace(tmp_cache_file, cache_file)
                    return web.FileResponse(cache_file)

                cmd = [
                    FFMPEG_PATH, "-v", "error",
                    "-ss", "00:00:00",
                    "-i", full_path,
                    "-vframes", "1",
                    "-q:v", "3",
                    "-f", "image2",
                    "-y",
                    tmp_cache_file
                ]
                proc = None
                try:
                    proc = await asyncio.create_subprocess_exec(
                        *cmd,
                        stdout=asyncio.subprocess.DEVNULL,
                        stderr=asyncio.subprocess.DEVNULL,
                        stdin=asyncio.subprocess.DEVNULL
                    )
                    await proc.wait()
                except asyncio.CancelledError:
                    if proc is not None:
                        try:
                            proc.kill()
                        except Exception:
                            pass
                    raise
                except Exception as e:
                    print(f"[VideoClipLoader] FFmpeg 提取首帧异常: {e}")

                if os.path.isfile(tmp_cache_file) and os.path.getsize(tmp_cache_file) > 100:
                    os.replace(tmp_cache_file, cache_file)
                    return web.FileResponse(cache_file)
            finally:
                if os.path.isfile(tmp_cache_file):
                    try:
                        os.remove(tmp_cache_file)
                    except Exception:
                        pass

        return web.Response(status=500, text="无法生成首帧预览图")


def _align_dimension_to_multiple(val: float, multiple: int, align_mode: str) -> int:
    """按对齐方式（最近/向上/向下）向倍数取整，结果至少为一倍倍数且强制对齐偶数"""
    m = max(1, int(multiple))
    lower = math.floor(val / m) * m
    upper = math.ceil(val / m) * m
    if align_mode == "向上":
        res = upper
    elif align_mode == "向下":
        res = lower
    else:
        res = lower if (val - lower) <= (upper - val) else upper
    res = max(m, int(res))
    if res % 2 != 0:
        res += 1
    return res


def _calc_crop_driven_output_size(
    ratio_w: int,
    ratio_h: int,
    multiple: int,
    megapixels: float,
    align_mode: str = "最近",
) -> tuple[int, int]:
    """在裁切框为主模式下，根据裁切比例、百万像素与倍数对齐规则计算输出宽高"""
    rw = max(1, int(ratio_w))
    rh = max(1, int(ratio_h))
    mp = max(0.001, float(megapixels))
    total_pixels = mp * 1048576.0
    ratio = float(rw) / float(rh)
    ideal_w = math.sqrt(total_pixels * ratio)
    ideal_h = total_pixels / max(1e-6, ideal_w)
    out_w = _align_dimension_to_multiple(ideal_w, multiple, align_mode)
    out_h = _align_dimension_to_multiple(ideal_h, multiple, align_mode)
    return out_w, out_h


def _fit_crop_box_to_ratio(
    cur_x: int,
    cur_y: int,
    cur_w: int,
    cur_h: int,
    orig_w: int,
    orig_h: int,
    ratio: float,
    expand_to_max: bool = False,
) -> tuple[int, int, int, int]:
    """在原视频范围内按目标比例居中拟合最大不越界裁切框"""
    if orig_w <= 0 or orig_h <= 0:
        return 0, 0, 0, 0
    safe_ratio = max(1e-4, float(ratio))
    base_w = orig_w if (expand_to_max or cur_w <= 0 or cur_h <= 0) else min(orig_w, max(16, int(cur_w)))
    base_h = orig_h if (expand_to_max or cur_w <= 0 or cur_h <= 0) else min(orig_h, max(16, int(cur_h)))

    nw = base_w
    nh = int(round(nw / safe_ratio))
    if nh > orig_h:
        nh = orig_h
        nw = int(round(nh * safe_ratio))
    if nw > orig_w:
        nw = orig_w
        nh = int(round(nw / safe_ratio))

    nw = max(min(16, orig_w), min(orig_w, nw))
    nh = max(min(16, orig_h), min(orig_h, nh))

    if expand_to_max or cur_w <= 0 or cur_h <= 0:
        center_x = orig_w / 2.0
        center_y = orig_h / 2.0
    else:
        center_x = cur_x + cur_w / 2.0
        center_y = cur_y + cur_h / 2.0

    nx = max(0, min(orig_w - nw, int(round(center_x - nw / 2.0))))
    ny = max(0, min(orig_h - nh, int(round(center_y - nh / 2.0))))
    return nx, ny, nw, nh


def _js_round(val: float) -> int:
    return int(math.floor(float(val) + 0.5))


def _snap_to_rule_value(val: int, a: int, b: int, min_val: int = 0) -> int:
    eff_a = max(0, int(a))
    eff_b = max(1, int(b))
    v = int(val)
    if v <= eff_a:
        if eff_a > 0 and v >= eff_a / 2.0:
            return max(min_val, eff_a)
        return min_val
    n = _js_round((v - eff_a) / float(eff_b))
    return max(min_val, eff_a + max(0, n) * eff_b)


def _derive_shots_from_list(shots_list: list, total_frames_count: int) -> list[dict]:
    if not isinstance(shots_list, list) or len(shots_list) == 0 or total_frames_count <= 0:
        return []
    sorted_shots = sorted(shots_list, key=lambda s: int((s or {}).get("start", 0) or 0))
    # 过滤掉起点超出当前视频总帧数的后续镜头（首镜头始终保留并锁定起点为 0）
    valid_shots = []
    for idx, shot in enumerate(sorted_shots):
        if not isinstance(shot, dict):
            continue
        raw_start = int(shot.get("start", 0) or 0)
        if idx == 0 or raw_start < total_frames_count:
            valid_shots.append(shot)

    derived = []
    for idx, shot in enumerate(valid_shots):
        is_first = (idx == 0)
        next_shot = valid_shots[idx + 1] if (idx + 1 < len(valid_shots)) else None
        raw_start = int(shot.get("start", 0) or 0)
        start_val = 0 if is_first else max(0, min(total_frames_count - 1, raw_start))
        if next_shot is not None:
            next_start = max(0, min(total_frames_count - 1, int(next_shot.get("start", 0) or 0)))
            end_val = max(start_val, min(total_frames_count - 1, next_start - 1))
        else:
            end_val = max(start_val, total_frames_count - 1)
        derived.append({
            "id": shot.get("id", idx),
            "index": idx,
            "start": start_val,
            "end": end_val,
            "enabled": shot.get("enabled", True) is not False,
        })
    return derived


def _squeeze_and_normalize_shot_segments(shot_start: int, shot_end: int, seg_list: list, rA: int, rB: int) -> list[dict]:
    min_len = rA if rA > 0 else max(1, rB)
    if not seg_list:
        return [{
            "id": 1,
            "start": shot_start,
            "offset": 0,
            "length": max(min_len, shot_end - shot_start + 1),
            "enabled": True,
            "text": "",
        }]

    working_list = []
    for idx, s in enumerate(seg_list):
        item = copy.deepcopy(s) if isinstance(s, dict) else {}
        if idx == 0:
            item["offset"] = 0
            item["start"] = shot_start
        else:
            item["offset"] = max(0, int(item.get("offset", 0) or 0))
        item["length"] = max(1, int(item.get("length", min_len) or min_len))
        item["enabled"] = item.get("enabled", True) is not False
        item["text"] = "" if item.get("text") is None else str(item.get("text"))
        working_list.append(item)

    while len(working_list) > 1:
        first = working_list[0]
        if int(first.get("length", 0)) < min_len:
            working_list.pop(0)
            if working_list:
                working_list[0]["offset"] = 0
                working_list[0]["start"] = shot_start
        else:
            break

    while len(working_list) > 1:
        running_start = shot_start
        last_this_start = shot_start
        last_actual_start = shot_start
        for i, seg in enumerate(working_list):
            is_first = (i == 0)
            is_last = (i == len(working_list) - 1)
            this_start = shot_start if is_first else running_start
            eff_ov = 0 if is_first else max(0, int(seg.get("offset", 0) or 0))
            actual_start = max(shot_start, this_start - eff_ov)
            if is_last:
                last_this_start = this_start
                last_actual_start = actual_start
            else:
                running_start = actual_start + int(seg.get("length", min_len))

        remaining_tail_space = shot_end - last_actual_start + 1
        # 若尾段逻辑起点已越过镜头末尾，或剩余物理帧不足最小分段长度，从尾部剔除
        if last_this_start > shot_end or remaining_tail_space < min_len:
            working_list.pop()
        else:
            break

    running_chain_start = shot_start
    normalized = []
    for idx, seg in enumerate(working_list):
        is_first = (idx == 0)
        this_start = shot_start if is_first else running_chain_start
        eff_ov = 0 if is_first else max(0, int(seg.get("offset", 0) or 0))
        actual_start = max(shot_start, this_start - eff_ov)
        seg["start"] = this_start
        seg["offset"] = eff_ov
        running_chain_start = actual_start + int(seg.get("length", min_len))
        normalized.append(seg)

    return normalized


def _compute_segments_from_state(
    derived_shots: list[dict],
    raw_segs_list: list[dict],
    ruleA: int,
    ruleB: int,
    tail_handling_mode: str,
) -> list[dict]:
    result = []
    global_index = 0
    current_output_num = 0
    rA = max(0, int(ruleA))
    rB = max(1, int(ruleB))
    min_seg_len = rA if rA > 0 else rB

    for shot in derived_shots:
        shot_start = int(shot.get("start", 0))
        shot_end = int(shot.get("end", shot_start))
        segs_in_shot = [
            s for s in raw_segs_list
            if isinstance(s, dict) and shot_start <= int(s.get("start", 0) or 0) <= shot_end
        ]
        if not segs_in_shot:
            continue

        running_start = shot_start
        total_in_shot = len(segs_in_shot)
        for idx_in_shot, seg in enumerate(segs_in_shot):
            is_first_in_shot = (idx_in_shot == 0)
            is_last_in_shot = (idx_in_shot == total_in_shot - 1)
            this_start = shot_start if is_first_in_shot else running_start
            eff_overlap = 0 if is_first_in_shot else max(0, int(seg.get("offset", 0) or 0))
            actual_start = max(shot_start, this_start - eff_overlap)
            theoretical_max_len = max(1, shot_end - actual_start + 1)

            if theoretical_max_len <= rA:
                padded_ideal_len = rA
            else:
                n = math.ceil((theoretical_max_len - rA) / float(rB))
                padded_ideal_len = rA + n * rB
            if padded_ideal_len < theoretical_max_len:
                padded_ideal_len = theoretical_max_len

            if is_last_in_shot:
                effective_length = padded_ideal_len if tail_handling_mode == "pad_up" else theoretical_max_len
            else:
                effective_length = max(min_seg_len, int(seg.get("length", min_seg_len) or min_seg_len))

            valid_frames_count = min(effective_length, theoretical_max_len)
            pad_frames_count = (
                (effective_length - theoretical_max_len)
                if (is_last_in_shot and tail_handling_mode == "pad_up" and effective_length > theoretical_max_len)
                else 0
            )

            actual_end = max(actual_start, min(shot_end, actual_start + valid_frames_count - 1))
            v_start = actual_start if is_first_in_shot else this_start
            v_end = actual_end
            effective_range_frames = max(0, v_end - v_start + 1)

            is_shot_active = (shot.get("enabled", True) is not False)
            effective_seg_enabled = is_shot_active and (seg.get("enabled", True) is not False)

            out_idx = None
            if effective_seg_enabled:
                out_idx = current_output_num
                current_output_num += 1

            raw_text = seg.get("text", "")
            result.append({
                "id": seg.get("id", global_index + 1),
                "index": global_index,
                "shotIndex": int(shot.get("index", 0)),
                "shotId": shot.get("id", 0),
                "start": this_start,
                "overlap": eff_overlap,
                "length": effective_length,
                "isFirstInShot": is_first_in_shot,
                "isLastInShot": is_last_in_shot,
                "actualStart": actual_start,
                "actualEnd": actual_end,
                "validRangeStart": v_start,
                "validRangeEnd": v_end,
                "validLength": effective_range_frames,
                "padFrames": pad_frames_count,
                "maxAllowedLength": effective_length if is_last_in_shot else max(min_seg_len, shot_end - actual_start + 1),
                "enabled": effective_seg_enabled,
                "isShotEnabled": is_shot_active,
                "outputIndex": out_idx,
                "text": "" if raw_text is None else str(raw_text),
            })
            global_index += 1
            running_start = actual_start + effective_length

    return result


def _build_clip_op_payload(parsed_config: dict, resolved_segments: list, total_frames: int) -> dict:
    cfg = parsed_config if isinstance(parsed_config, dict) else {}
    rA = max(0, int(cfg.get("appliedRuleA", 0) or 0))
    rB = max(1, int(cfg.get("appliedRuleB", 1) or 1))
    sync_ov = cfg.get("appliedSyncOverlap", True) is not False
    c_oA = max(0, int(cfg.get("appliedCustomOverlapA", 0) or 0))
    c_oB = max(1, int(cfg.get("appliedCustomOverlapB", 1) or 1))
    auto_len = max(0, int(cfg.get("autoSegLength", 0) or 0))
    auto_ov = max(0, int(cfg.get("autoSegOverlap", 0) or 0))
    tail_mode = str(cfg.get("tailHandling", "pad_up") or "pad_up")
    if tail_mode not in ("pad_up", "original"):
        tail_mode = "pad_up"
    merge_short_tail = bool(cfg.get("mergeShortTail", False))
    merge_shot_overlap = max(0, int(cfg.get("mergeShotOverlap", 0) or 0))

    eff_total = max(0, int(total_frames or cfg.get("totalFrames", 0) or 0))
    if eff_total <= 0 and resolved_segments:
        eff_total = max(int(s.get("actualEnd", 0) or 0) + 1 for s in resolved_segments)

    shots = copy.deepcopy(cfg.get("shots")) if isinstance(cfg.get("shots"), list) and cfg.get("shots") else []
    raw_segs = copy.deepcopy(cfg.get("rawSegments")) if isinstance(cfg.get("rawSegments"), list) and cfg.get("rawSegments") else []
    segs = copy.deepcopy(cfg.get("segments")) if isinstance(cfg.get("segments"), list) and cfg.get("segments") else []

    if not segs and resolved_segments:
        segs = copy.deepcopy(resolved_segments)
    if not shots and eff_total > 0:
        shots = [{"id": 0, "index": 0, "start": 0, "end": max(0, eff_total - 1), "enabled": True}]
    if not raw_segs and segs:
        raw_segs = [
            {
                "id": s.get("id", idx + 1),
                "start": int(s.get("start", 0) or 0),
                "offset": int(s.get("overlap", 0) or 0),
                "length": max(1, int(s.get("length", 1) or 1)),
                "enabled": s.get("enabled", True) is not False,
                "text": "" if s.get("text") is None else str(s.get("text")),
            }
            for idx, s in enumerate(segs)
        ]

    return {
        "appliedRuleA": rA,
        "appliedRuleB": rB,
        "appliedSyncOverlap": sync_ov,
        "appliedCustomOverlapA": c_oA,
        "appliedCustomOverlapB": c_oB,
        "autoSegLength": auto_len,
        "autoSegOverlap": auto_ov,
        "tailHandling": tail_mode,
        "mergeShortTail": merge_short_tail,
        "mergeShotOverlap": merge_shot_overlap,
        "totalFrames": eff_total,
        "shots": shots,
        "rawSegments": raw_segs,
        "segments": segs,
    }


def _adapt_clip_data_to_video(upstream_clip: dict, downstream_total_frames: int) -> dict:
    """
    将上游 clip_op 数据（分段规则、自动分段设置、尾段处理及三张表格数据）强行覆写到本节点，
    并根据本节点视频实际总帧数与上游尾段总长的差异执行动态适配。
    """
    up = copy.deepcopy(upstream_clip) if isinstance(upstream_clip, dict) else {}
    rA = max(0, int(up.get("appliedRuleA", 0) or 0))
    rB = max(1, int(up.get("appliedRuleB", 1) or 1))
    sync_ov = up.get("appliedSyncOverlap", True) is not False
    c_oA = max(0, int(up.get("appliedCustomOverlapA", 0) or 0))
    c_oB = max(1, int(up.get("appliedCustomOverlapB", 1) or 1))
    eff_oA = rA if sync_ov else c_oA
    eff_oB = rB if sync_ov else c_oB
    auto_len = max(0, int(up.get("autoSegLength", 0) or 0))
    auto_ov = max(0, int(up.get("autoSegOverlap", 0) or 0))
    tail_mode = str(up.get("tailHandling", "pad_up") or "pad_up")
    if tail_mode not in ("pad_up", "original"):
        tail_mode = "pad_up"
    merge_short_tail = bool(up.get("mergeShortTail", False))
    merge_shot_overlap = max(0, int(up.get("mergeShotOverlap", 0) or 0))
    min_seg_len = rA if rA > 0 else rB

    up_total = max(0, int(up.get("totalFrames", 0) or 0))
    up_shots = up.get("shots") if isinstance(up.get("shots"), list) else []
    up_raw = up.get("rawSegments") if isinstance(up.get("rawSegments"), list) else []
    up_segs = up.get("segments") if isinstance(up.get("segments"), list) else []

    if not up_raw and up_segs:
        up_raw = [
            {
                "id": s.get("id", idx + 1),
                "start": int(s.get("start", 0) or 0),
                "offset": int(s.get("overlap", 0) or 0),
                "length": max(1, int(s.get("length", min_seg_len) or min_seg_len)),
                "enabled": s.get("enabled", True) is not False,
                "text": "" if s.get("text") is None else str(s.get("text")),
            }
            for idx, s in enumerate(up_segs)
        ]

    if not up_segs and up_raw and up_total > 0:
        ref_shots = _derive_shots_from_list(up_shots or [{"id": 0, "start": 0, "end": up_total - 1, "enabled": True}], up_total)
        up_segs = _compute_segments_from_state(ref_shots, up_raw, rA, rB, tail_mode)

    up_seg_count = len(up_segs)
    up_last_seg_len = int(up_segs[-1].get("length", 0) or 0) if up_segs else 0

    result_base = {
        "appliedRuleA": rA,
        "appliedRuleB": rB,
        "appliedSyncOverlap": sync_ov,
        "appliedCustomOverlapA": c_oA,
        "appliedCustomOverlapB": c_oB,
        "autoSegLength": auto_len,
        "autoSegOverlap": auto_ov,
        "tailHandling": tail_mode,
        "mergeShortTail": merge_short_tail,
        "mergeShotOverlap": merge_shot_overlap,
    }

    if downstream_total_frames <= 0:
        result_base["totalFrames"] = up_total
        result_base["shots"] = up_shots
        result_base["rawSegments"] = up_raw
        result_base["segments"] = up_segs
        return result_base

    n_down = max(1, int(downstream_total_frames))
    if not up_shots:
        up_shots = [{"id": 0, "start": 0, "end": n_down - 1, "enabled": True}]
    derived_shots = _derive_shots_from_list(up_shots, n_down)
    if not derived_shots:
        derived_shots = [{"id": 0, "index": 0, "start": 0, "end": n_down - 1, "enabled": True}]

    if not up_raw:
        adapted_raw = [{
            "id": 1,
            "start": 0,
            "offset": 0,
            "length": max(min_seg_len, n_down) if tail_mode == "pad_up" else n_down,
            "enabled": derived_shots[0].get("enabled", True),
            "text": "",
        }]
    else:
        adapted_raw = []
        for shot in derived_shots:
            s_start = shot["start"]
            s_end = shot["end"]
            segs_in_shot = [
                s for s in up_raw
                if isinstance(s, dict) and s_start <= int(s.get("start", 0) or 0) <= s_end
            ]
            if not segs_in_shot:
                new_id = max((int(x.get("id", 0) or 0) for x in up_raw + adapted_raw), default=0) + 1
                shot_len = max(1, s_end - s_start + 1)
                adapted_raw.append({
                    "id": new_id,
                    "start": s_start,
                    "offset": 0,
                    "length": max(min_seg_len, shot_len) if tail_mode == "pad_up" else shot_len,
                    "enabled": True,
                    "text": "",
                })
            else:
                norm_shot_segs = _squeeze_and_normalize_shot_segments(s_start, s_end, segs_in_shot, rA, rB)
                adapted_raw.extend(norm_shot_segs)

    adapted_raw.sort(key=lambda x: int(x.get("start", 0) or 0))
    down_segs = _compute_segments_from_state(derived_shots, adapted_raw, rA, rB, tail_mode)
    down_seg_count = len(down_segs)
    down_last_len = int(down_segs[-1].get("length", 0) or 0) if down_segs else 0

    # 本节点视频总长超出上游尾段总长时：锁定原尾段长度，将多出部分按新自动分段重叠规则切为单独 1 个新尾段
    if up_seg_count > 0 and down_seg_count == up_seg_count and up_last_seg_len > 0 and down_last_len > up_last_seg_len and adapted_raw:
        locked_len = max(min_seg_len, up_last_seg_len)
        last_raw = adapted_raw[-1]
        last_actual_start = int(down_segs[-1].get("actualStart", 0) or 0)
        new_seg_start = last_actual_start + locked_len
        last_shot = derived_shots[-1]

        if new_seg_start <= last_shot["end"]:
            last_raw["length"] = locked_len
            snapped_ov = _snap_to_rule_value(auto_ov, eff_oA, eff_oB, 0)
            if snapped_ov >= locked_len:
                snapped_ov = max(0, locked_len - 1)
            new_actual_start = max(last_shot["start"], new_seg_start - snapped_ov)
            tail_phys_len = max(1, last_shot["end"] - new_actual_start + 1)

            if tail_mode == "pad_up":
                if tail_phys_len <= rA:
                    new_raw_len = rA
                else:
                    n = math.ceil((tail_phys_len - rA) / float(rB))
                    new_raw_len = rA + n * rB
                new_raw_len = max(min_seg_len, tail_phys_len, new_raw_len)
            else:
                new_raw_len = tail_phys_len

            new_id = max((int(x.get("id", 0) or 0) for x in adapted_raw), default=0) + 1
            adapted_raw.append({
                "id": new_id,
                "start": new_seg_start,
                "offset": snapped_ov,
                "length": new_raw_len,
                "enabled": True,
                "text": "",
            })
            down_segs = _compute_segments_from_state(derived_shots, adapted_raw, rA, rB, tail_mode)

    result_base["totalFrames"] = n_down
    result_base["shots"] = derived_shots
    result_base["rawSegments"] = adapted_raw
    result_base["segments"] = down_segs
    return result_base


# ==============================================================================
# 🎞️ 视频剪辑加载器节点定义 (VideoClipLoader - V3)
# ==============================================================================
class VideoClipLoader(io.ComfyNode):
    """
    ComfyUI 专用视频剪辑与加载节点（V3 架构）：
    - 支持输出尺寸为主 / 裁切框为主 / 完全自由三种尺寸控制模式
    - 集成沉浸式逐帧微调剪辑工作台
    - 严格根据分段配置输出对应范围的 VIDEO_DATA 集束与 AUDIO 音频字典
    """

    class SizeModeTypedDict(TypedDict, total=False):
        size_mode: Literal["输出尺寸为主", "裁切框为主", "完全自由"]
        width: int
        height: int
        crop_ratio_w: int
        crop_ratio_h: int
        output_multiple: int
        output_megapixels: float
        align_mode: Literal["最近", "向上", "向下"]

    @classmethod
    def _scan_video_files(cls) -> list[str]:
        video_files = ["无"]
        try:
            input_dir = ""
            if folder_paths is not None:
                try:
                    input_dir = folder_paths.get_input_directory()
                except Exception:
                    input_dir = ""
            if not input_dir or not os.path.isdir(input_dir):
                input_dir = os.path.join(os.getcwd(), "input")

            if os.path.isdir(input_dir):
                for f in sorted(os.listdir(input_dir)):
                    if f.lower().endswith((".mp4", ".mov", ".mkv", ".webm", ".avi", ".flv", ".wmv", ".m4v", ".gif", ".ts")):
                        video_files.append(f)
        except Exception as e:
            print(f"[VideoClipLoader] 扫描 input 视频目录失败: {e}")
        return video_files

    @classmethod
    def define_schema(cls) -> io.Schema:
        video_files = cls._scan_video_files()
        return io.Schema(
            node_id="VideoClipLoader",
            display_name="🎞️ 视频剪辑加载器 (Video Clip Loader)",
            category="工具测试",
            is_output_node=True,
            inputs=[
                io.Combo.Input(
                    "video_path",
                    options=video_files,
                    default=video_files[0],
                    tooltip="选择 input 目录中的视频文件",
                ),
                io.Float.Input(
                    "fps",
                    display_name="输出帧率 (0为原始)",
                    default=0.0,
                    min=0.0,
                    max=120.0,
                    step=0.1,
                    tooltip="输出目标帧率（0为保持视频原始帧率）",
                ),
                io.DynamicCombo.Input(
                    "size_mode",
                    display_name="尺寸控制模式",
                    tooltip="选择裁切框比例与输出分辨率之间的控制模式",
                    options=[
                        io.DynamicCombo.Option(
                            "输出尺寸为主",
                            [
                                io.Int.Input("width", display_name="输出宽", default=0, min=0, max=8192, step=1, tooltip="输出目标宽（0为原始视频或裁切宽）"),
                                io.Int.Input("height", display_name="输出高", default=0, min=0, max=8192, step=1, tooltip="输出目标高（0为原始视频或裁切高）"),
                            ],
                        ),
                        io.DynamicCombo.Option(
                            "裁切框为主",
                            [
                                io.Int.Input("crop_ratio_w", display_name="裁切比例宽", default=1, min=1, max=1000000, step=1, tooltip="裁切比例宽基数（最小为1，默认1:1）"),
                                io.Int.Input("crop_ratio_h", display_name="裁切比例高", default=1, min=1, max=1000000, step=1, tooltip="裁切比例高基数（最小为1，默认1:1）"),
                                io.Int.Input("output_multiple", display_name="输出边长倍数", default=8, min=1, max=1024, step=1, tooltip="输出宽高对齐倍数，结果至少为1倍倍数"),
                                io.Float.Input("output_megapixels", display_name="输出百万像素", default=1.0, min=0.001, max=10000.0, step=0.001, tooltip="目标输出总像素量（百万像素）"),
                                io.Combo.Input("align_mode", display_name="对齐方式", options=["最近", "向上", "向下"], default="最近", tooltip="向输出边长倍数取整的对齐方向"),
                            ],
                        ),
                        io.DynamicCombo.Option(
                            "完全自由",
                            [
                                io.Int.Input("width", display_name="输出宽", default=0, min=0, max=8192, step=1, tooltip="输出目标宽（0为按裁切物理宽）"),
                                io.Int.Input("height", display_name="输出高", default=0, min=0, max=8192, step=1, tooltip="输出目标高（0为按裁切物理高）"),
                                io.Int.Input("crop_ratio_w", display_name="裁切比例宽", default=1, min=1, max=1000000, step=1, tooltip="裁切比例宽基数（最小为1，默认1:1）"),
                                io.Int.Input("crop_ratio_h", display_name="裁切比例高", default=1, min=1, max=1000000, step=1, tooltip="裁切比例高基数（最小为1，默认1:1）"),
                            ],
                        ),
                    ],
                ),
                io.Combo.Input(
                    "scale_algorithm",
                    options=["lanczos", "bicubic", "bilinear", "nearest", "fast_bilinear"],
                    default="lanczos",
                    tooltip="FFmpeg 缩放算法",
                ),
                io.Int.Input(
                    "output_index",
                    default=0,
                    min=-1,
                    max=999999,
                    step=1,
                    tooltip="输出分段索引，-1 为输出全部列表容器",
                ),
                io.String.Input(
                    "clip_data",
                    default="{}",
                    multiline=True,
                    optional=True,
                    tooltip="分段与剪辑数据（编辑器内部自动同步）",
                ),
                io.Custom("CROP_OP").Input(
                    "crop_op",
                    display_name="裁切数据",
                    optional=True,
                    tooltip="裁切数据输入（可选连接上游剪辑加载器，强制同步裁切起点和尺寸）",
                ),
                io.Custom("CLIP_OP").Input(
                    "clip_op",
                    display_name="剪辑数据",
                    optional=True,
                    tooltip="剪辑数据输入（可选连接上游剪辑加载器，强制同步分段规则、镜头及三张分段表格数据，并按视频长度差异动态适配）",
                ),
            ],
            outputs=[
                io.Custom("VIDEO_DATA").Output(display_name="video_data"),
                io.Audio.Output(display_name="total_audio"),
                io.Float.Output(display_name="fps"),
                io.Custom("CROP_OP").Output(display_name="裁切数据"),
                io.Custom("CLIP_OP").Output(display_name="剪辑数据"),
            ],
            hidden=[
                io.Hidden.prompt,
                io.Hidden.extra_pnginfo,
                io.Hidden.unique_id,
            ],
        )

    @classmethod
    def fingerprint_inputs(
        cls,
        video_path="",
        fps=0.0,
        size_mode=None,
        scale_algorithm="lanczos",
        output_index=0,
        clip_data="{}",
        crop_op=None,
        clip_op=None,
        **kwargs,
    ):
        if clip_data and ("__force_fetch__" in str(clip_data)):
            return float("NaN")

        file_info = ""
        try:
            full_path = get_video_full_path(video_path)
            if full_path and os.path.isfile(full_path):
                stat = os.stat(full_path)
                file_info = f"{stat.st_mtime}_{stat.st_size}"
            else:
                file_info = str(video_path)
        except Exception:
            file_info = str(video_path)

        hasher = hashlib.sha256()
        hasher.update(file_info.encode("utf-8"))
        hasher.update(str(fps).encode("utf-8"))
        hasher.update(json.dumps(size_mode, sort_keys=True, ensure_ascii=False).encode("utf-8") if isinstance(size_mode, dict) else str(size_mode).encode("utf-8"))
        hasher.update(str(scale_algorithm).encode("utf-8"))
        hasher.update(str(output_index).encode("utf-8"))
        hasher.update(str(clip_data).encode("utf-8"))
        hasher.update(str(crop_op).encode("utf-8"))
        hasher.update(json.dumps(clip_op, sort_keys=True, ensure_ascii=False).encode("utf-8") if isinstance(clip_op, (dict, list)) else str(clip_op).encode("utf-8"))
        return hasher.hexdigest()

    @classmethod
    def execute(
        cls,
        video_path: str,
        fps: float,
        size_mode: SizeModeTypedDict,
        scale_algorithm: str,
        output_index: int,
        clip_data: str = "{}",
        crop_op=None,
        clip_op=None,
    ) -> io.NodeOutput:
        unique_id = getattr(getattr(cls, "hidden", None), "unique_id", None)

        mode_dict = size_mode if isinstance(size_mode, dict) else {}
        mode_name = str(mode_dict.get("size_mode", "输出尺寸为主") or "输出尺寸为主")
        width = int(mode_dict.get("width", 0) or 0)
        height = int(mode_dict.get("height", 0) or 0)
        crop_ratio_w = max(1, int(mode_dict.get("crop_ratio_w", 1) or 1))
        crop_ratio_h = max(1, int(mode_dict.get("crop_ratio_h", 1) or 1))
        output_multiple = max(1, int(mode_dict.get("output_multiple", 8) or 8))
        output_megapixels = max(0.001, float(mode_dict.get("output_megapixels", 1.0) or 1.0))
        align_mode = str(mode_dict.get("align_mode", "最近") or "最近")

        # 1. 解析分段与裁切配置数据
        parsed_config = {}
        try:
            if clip_data and str(clip_data).strip():
                parsed_config = json.loads(str(clip_data).strip())
        except Exception as e:
            print(f"[VideoClipLoader] 解析 clip_data JSON 失败: {e}")

        full_path = get_video_full_path(video_path)
        same_video_in_cfg = isinstance(parsed_config, dict) and (not parsed_config.get("video_path") or parsed_config.get("video_path") == video_path)
        probed_fps, probed_w, probed_h, probed_total = 30.0, 0, 0, 0
        if full_path and os.path.isfile(full_path):
            probed_fps, probed_w, probed_h, probed_total, _ = _probe_video_meta_cached(full_path)

        orig_w = int(parsed_config.get("originalWidth") or 0) if same_video_in_cfg else 0
        orig_h = int(parsed_config.get("originalHeight") or 0) if same_video_in_cfg else 0
        if (orig_w <= 0 or orig_h <= 0) and probed_w > 0 and probed_h > 0:
            orig_w = probed_w
            orig_h = probed_h

        orig_fps = probed_fps if probed_fps > 0 else (float(parsed_config.get("originalFps") or 30.0) if same_video_in_cfg else 30.0)
        orig_total = probed_total if probed_total > 0 else (int(parsed_config.get("originalTotalFrames") or 0) if same_video_in_cfg else 0)

        target_fps = 30.0
        if fps is not None and float(fps) > 0:
            target_fps = float(fps)
        elif same_video_in_cfg and parsed_config.get("currentFps") and float(parsed_config.get("currentFps")) > 0:
            target_fps = float(parsed_config.get("currentFps"))
        elif orig_fps > 0:
            target_fps = float(orig_fps)

        if orig_total > 0 and orig_fps > 0:
            downstream_total_frames = max(1, _js_round(orig_total * (target_fps / float(orig_fps))))
        elif same_video_in_cfg and isinstance(parsed_config, dict) and int(parsed_config.get("totalFrames") or 0) > 0:
            downstream_total_frames = int(parsed_config.get("totalFrames"))
        else:
            downstream_total_frames = 0

        crop_x = 0
        crop_y = 0
        crop_w = 0
        crop_h = 0
        if isinstance(parsed_config, dict):
            try:
                crop_x = max(0, int(parsed_config.get("crop_x", 0) or 0))
                crop_y = max(0, int(parsed_config.get("crop_y", 0) or 0))
                crop_w = max(0, int(parsed_config.get("crop_w", 0) or 0))
                crop_h = max(0, int(parsed_config.get("crop_h", 0) or 0))
            except Exception:
                pass

        # 检查是否连接了上游裁切操作：若连接，强制采用上游数据作为物理裁切参数
        has_upstream_crop = False
        if crop_op is not None:
            ux, uy, uw, uh = None, None, None, None
            if isinstance(crop_op, dict):
                ux = crop_op.get("crop_x")
                uy = crop_op.get("crop_y")
                uw = crop_op.get("crop_w")
                uh = crop_op.get("crop_h")
            elif isinstance(crop_op, (list, tuple)) and len(crop_op) >= 4:
                ux, uy, uw, uh = crop_op[0], crop_op[1], crop_op[2], crop_op[3]

            if uw is not None and uh is not None and int(uw) > 0 and int(uh) > 0:
                has_upstream_crop = True
                crop_x = max(0, int(ux if ux is not None else 0))
                crop_y = max(0, int(uy if uy is not None else 0))
                crop_w = max(16, int(uw))
                crop_h = max(16, int(uh))
                if isinstance(parsed_config, dict):
                    parsed_config["crop_x"] = crop_x
                    parsed_config["crop_y"] = crop_y
                    parsed_config["crop_w"] = crop_w
                    parsed_config["crop_h"] = crop_h

        # 检查是否连接了上游剪辑数据：若连接，强制用上游剪辑数据覆写本地规则、设置及三张表格，并按本视频长度动态适配
        has_upstream_clip = False
        adapted_clip_sync = None
        if isinstance(clip_op, dict) and len(clip_op) > 0:
            has_upstream_clip = True
            adapted_clip_sync = _adapt_clip_data_to_video(clip_op, downstream_total_frames)
            if not isinstance(parsed_config, dict):
                parsed_config = {}
            parsed_config.update(adapted_clip_sync)
            parsed_config["currentFps"] = float(target_fps)
            if video_path and video_path != "无":
                parsed_config["video_path"] = video_path
            if orig_w > 0 and orig_h > 0:
                parsed_config["originalWidth"] = orig_w
                parsed_config["originalHeight"] = orig_h
            if orig_fps > 0:
                parsed_config["originalFps"] = orig_fps
            if orig_total > 0:
                parsed_config["originalTotalFrames"] = orig_total

        # 非上游强制裁切且视频尺寸已知时，校验裁切框边界与模式比例同步
        if not has_upstream_crop and orig_w > 0 and orig_h > 0:
            if mode_name == "输出尺寸为主":
                if width > 0 and height > 0:
                    target_ratio = width / float(height)
                elif width > 0:
                    target_ratio = width / float(orig_h)
                elif height > 0:
                    target_ratio = orig_w / float(height)
                else:
                    target_ratio = orig_w / float(orig_h)
            else:
                target_ratio = float(crop_ratio_w) / float(crop_ratio_h)

            if crop_w <= 0 or crop_h <= 0:
                if mode_name == "输出尺寸为主" and width <= 0 and height <= 0:
                    crop_x, crop_y, crop_w, crop_h = 0, 0, orig_w, orig_h
                else:
                    crop_x, crop_y, crop_w, crop_h = _fit_crop_box_to_ratio(0, 0, orig_w, orig_h, orig_w, orig_h, target_ratio, True)
            else:
                crop_x = max(0, min(orig_w - 1, crop_x))
                crop_y = max(0, min(orig_h - 1, crop_y))
                crop_w = max(1, min(orig_w - crop_x, crop_w))
                crop_h = max(1, min(orig_h - crop_y, crop_h))
                cur_ratio = crop_w / float(max(1, crop_h))
                if abs(cur_ratio - target_ratio) / max(1e-6, target_ratio) > 0.02:
                    crop_x, crop_y, crop_w, crop_h = _fit_crop_box_to_ratio(crop_x, crop_y, crop_w, crop_h, orig_w, orig_h, target_ratio, False)
        elif has_upstream_crop and orig_w > 0 and orig_h > 0:
            crop_x = max(0, min(orig_w - 1, crop_x))
            crop_y = max(0, min(orig_h - 1, crop_y))
            crop_w = max(1, min(orig_w - crop_x, crop_w))
            crop_h = max(1, min(orig_h - crop_y, crop_h))
            if isinstance(parsed_config, dict):
                parsed_config["crop_x"] = crop_x
                parsed_config["crop_y"] = crop_y
                parsed_config["crop_w"] = crop_w
                parsed_config["crop_h"] = crop_h

        # 计算最终输出像素宽高
        if mode_name == "裁切框为主":
            eff_rw, eff_rh = (crop_w, crop_h) if (has_upstream_crop and crop_w > 0 and crop_h > 0) else (crop_ratio_w, crop_ratio_h)
            resolved_w, resolved_h = _calc_crop_driven_output_size(
                eff_rw, eff_rh, output_multiple, output_megapixels, align_mode
            )
        else:
            eff_cw = crop_w if crop_w > 0 else (orig_w if orig_w > 0 else 512)
            eff_ch = crop_h if crop_h > 0 else (orig_h if orig_h > 0 else 288)
            if width > 0 and height > 0:
                resolved_w = width
                resolved_h = height
            elif width > 0:
                resolved_w = width
                resolved_h = max(2, int(round((eff_ch / max(1, eff_cw)) * width)))
            elif height > 0:
                resolved_h = height
                resolved_w = max(2, int(round((eff_cw / max(1, eff_ch)) * height)))
            else:
                resolved_w = eff_cw
                resolved_h = eff_ch
            if resolved_w % 2 != 0:
                resolved_w += 1
            if resolved_h % 2 != 0:
                resolved_h += 1

        crop_output = {"crop_x": crop_x, "crop_y": crop_y, "crop_w": crop_w, "crop_h": crop_h}
        all_segments = parsed_config.get("segments", []) if isinstance(parsed_config, dict) else []
        clip_output = _build_clip_op_payload(parsed_config, all_segments, downstream_total_frames)

        # 立即通过 WebSocket 向前端推送当前计算得到的模式参数、缩放参数与强制同步的裁切/剪辑数据
        if PromptServer is not None and hasattr(PromptServer, "instance") and PromptServer.instance is not None:
            try:
                push_payload = {
                    "node_id": str(unique_id) if unique_id is not None else None,
                    "size_mode": mode_name,
                    "fps": float(target_fps),
                    "width": int(width),
                    "height": int(height),
                    "crop_ratio_w": int(crop_ratio_w),
                    "crop_ratio_h": int(crop_ratio_h),
                    "output_multiple": int(output_multiple),
                    "output_megapixels": float(output_megapixels),
                    "align_mode": str(align_mode),
                    "computed_output_width": int(resolved_w),
                    "computed_output_height": int(resolved_h),
                    "scale_algorithm": str(scale_algorithm) if scale_algorithm else "lanczos",
                }
                if isinstance(parsed_config, dict) and parsed_config.get("__force_fetch_req_id__"):
                    push_payload["request_id"] = str(parsed_config.get("__force_fetch_req_id__"))
                if has_upstream_crop:
                    push_payload["has_upstream_crop"] = True
                    push_payload["crop_x"] = crop_x
                    push_payload["crop_y"] = crop_y
                    push_payload["crop_w"] = crop_w
                    push_payload["crop_h"] = crop_h
                if has_upstream_clip and adapted_clip_sync is not None:
                    sync_packet = copy.deepcopy(adapted_clip_sync)
                    if video_path and video_path != "无":
                        sync_packet["video_path"] = video_path
                    if orig_w > 0 and orig_h > 0:
                        sync_packet["originalWidth"] = orig_w
                        sync_packet["originalHeight"] = orig_h
                    if orig_fps > 0:
                        sync_packet["originalFps"] = orig_fps
                    if orig_total > 0:
                        sync_packet["originalTotalFrames"] = orig_total
                    push_payload["has_upstream_clip"] = True
                    push_payload["clip_sync_data"] = sync_packet
                PromptServer.instance.send_sync("video_clip_loader_params_update", push_payload)
            except Exception as e:
                print(f"[VideoClipLoader] WebSocket 参数推送失败: {e}")

        # 若本次执行仅为前端主动拉取参数，推送完 WebSocket 后直接极速返回安全占位数据
        if clip_data and ("__force_fetch__" in str(clip_data)):
            return cls._build_empty_node_output(resolved_w, resolved_h, float(target_fps), output_index, crop_output, clip_output)

        # -------------------------------------------------------------
        # 2. 安全兜底处理：无视频状态
        # -------------------------------------------------------------
        if not full_path or not os.path.isfile(full_path):
            print("[VideoClipLoader] 当前未指定有效视频源，输出安全空数据。")
            return cls._build_empty_node_output(resolved_w, resolved_h, 30.0, output_index, crop_output, clip_output)

        # -------------------------------------------------------------
        # 3. 提取分段列表
        # -------------------------------------------------------------
        segments = parsed_config.get("segments", []) if isinstance(parsed_config, dict) else []
        enabled_segments = [s for s in segments if s.get("enabled", True)]

        if not enabled_segments:
            fallback_total = downstream_total_frames if downstream_total_frames > 0 else 300
            enabled_segments = [{
                "id": 1,
                "outputIndex": 0,
                "actualStart": 0,
                "actualEnd": max(0, fallback_total - 1),
                "length": fallback_total,
                "overlap": 0,
                "validLength": fallback_total,
                "padFrames": 0,
                "enabled": True
            }]
            if not segments:
                clip_output = _build_clip_op_payload(parsed_config, enabled_segments, fallback_total)

        # -------------------------------------------------------------
        # 4. 确定需要生产的目标分段清单
        # -------------------------------------------------------------
        is_all_mode = (output_index == -1)
        if is_all_mode:
            targets_to_build = enabled_segments
        else:
            matched = [s for s in enabled_segments if s.get("outputIndex") == output_index]
            if not matched:
                if 0 <= output_index < len(enabled_segments):
                    matched = [enabled_segments[output_index]]
                else:
                    matched = [enabled_segments[0]]
            targets_to_build = matched

        # -------------------------------------------------------------
        # 5. 最终兜底原视频宽高与裁切范围，并生产张量与音频
        # -------------------------------------------------------------
        if orig_w <= 0 or orig_h <= 0:
            orig_w = 512
            orig_h = 288
        if crop_w <= 0 or crop_h <= 0:
            crop_x, crop_y, crop_w, crop_h = 0, 0, orig_w, orig_h
        else:
            crop_x = max(0, min(orig_w - 1, crop_x))
            crop_y = max(0, min(orig_h - 1, crop_y))
            crop_w = max(1, min(orig_w - crop_x, crop_w))
            crop_h = max(1, min(orig_h - crop_y, crop_h))

        crop_output = {"crop_x": crop_x, "crop_y": crop_y, "crop_w": crop_w, "crop_h": crop_h}

        result_images = []
        result_audios = []
        result_overlaps = []
        result_valids = []
        result_texts = []
        result_actual_starts = []

        for seg in targets_to_build:
            actual_start = max(0, int(seg.get("actualStart", 0)))
            actual_end = max(actual_start, int(seg.get("actualEnd", actual_start)))
            pad_frames = max(0, int(seg.get("padFrames", 0)))
            overlap_val = max(0, int(seg.get("overlap", 0)))
            valid_len = max(0, int(seg.get("validLength", actual_end - actual_start + 1)))
            seg_text = str(seg.get("text", "") or "")

            expected_valid_frames = actual_end - actual_start + 1
            target_total_frames = int(seg.get("length", expected_valid_frames + pad_frames))

            start_time = float(actual_start) / float(target_fps)
            end_time = float(actual_end + 1) / float(target_fps)
            duration_time = max(0.001, end_time - start_time)

            frames_tensor = cls._extract_video_frames(
                full_path=full_path,
                start_time=start_time,
                duration_time=duration_time,
                fps=target_fps,
                crop_x=crop_x,
                crop_y=crop_y,
                crop_w=crop_w,
                crop_h=crop_h,
                resolved_w=resolved_w,
                resolved_h=resolved_h,
                scale_algorithm=scale_algorithm,
                expected_frames=expected_valid_frames
            )

            if frames_tensor.shape[0] > 0:
                if frames_tensor.shape[0] < target_total_frames:
                    need_pad = target_total_frames - frames_tensor.shape[0]
                    last_frame = frames_tensor[-1:, ...].repeat(need_pad, 1, 1, 1)
                    frames_tensor = torch.cat([frames_tensor, last_frame], dim=0)
                elif frames_tensor.shape[0] > target_total_frames:
                    frames_tensor = frames_tensor[:target_total_frames]

            audio_dict = cls._extract_audio_clip(
                full_path=full_path,
                start_time=start_time,
                duration_time=duration_time,
                target_total_frames=target_total_frames,
                fps=target_fps
            )

            result_images.append(frames_tensor)
            result_audios.append(audio_dict)
            result_overlaps.append(overlap_val)
            result_valids.append(valid_len)
            result_texts.append(seg_text)
            result_actual_starts.append(actual_start)

        total_audio_dict = cls._extract_union_total_audio(
            full_path=full_path,
            segments=targets_to_build,
            fps=target_fps
        )

        out_fps = float(target_fps)
        if is_all_mode:
            bundled_list = []
            for i in range(len(targets_to_build)):
                bundled_list.append({
                    "IMAGE": result_images[i],
                    "AUDIO": result_audios[i],
                    "overlap_frames": result_overlaps[i],
                    "valid_frames": result_valids[i],
                    "text": result_texts[i],
                    "actual_start": result_actual_starts[i]
                })
            return io.NodeOutput(bundled_list, total_audio_dict, out_fps, crop_output, clip_output)
        else:
            final_img = result_images[0] if result_images else torch.zeros((1, 288, 512, 3), dtype=torch.float32)
            final_aud = result_audios[0] if result_audios else {"waveform": torch.zeros((1, 2, 44100), dtype=torch.float32), "sample_rate": 44100}
            final_ov = result_overlaps[0] if result_overlaps else 0
            final_vl = result_valids[0] if result_valids else 0
            final_txt = result_texts[0] if result_texts else ""
            final_start = result_actual_starts[0] if result_actual_starts else 0
            bundled_single = {
                "IMAGE": final_img,
                "AUDIO": final_aud,
                "overlap_frames": final_ov,
                "valid_frames": final_vl,
                "text": final_txt,
                "actual_start": final_start
            }
            return io.NodeOutput(bundled_single, total_audio_dict, out_fps, crop_output, clip_output)

    @staticmethod
    def _extract_video_frames(
        full_path: str,
        start_time: float,
        duration_time: float,
        fps: float,
        crop_x: int,
        crop_y: int,
        crop_w: int,
        crop_h: int,
        resolved_w: int,
        resolved_h: int,
        scale_algorithm: str,
        expected_frames: int = 0
    ) -> torch.Tensor:
        """
        使用 FFmpeg 高精度物理裁切与缩放特定时间段的视频帧为 [N, H, W, 3] 归一化浮点张量
        借鉴 VHS 架构优化：采用流式 Popen 逐块管道读取 + 原地归一化转换，杜绝巨量原始字节在管道死锁或堆积
        """
        algo_flag = FFMPEG_SCALE_ALGO_MAP.get(scale_algorithm, "lanczos")
        video_start_time = _get_video_start_time_cached(full_path)

        vf_filters = ["setpts=PTS-STARTPTS"]
        # 1. 物理裁剪
        if crop_w > 0 and crop_h > 0:
            vf_filters.append(f"crop={crop_w}:{crop_h}:{crop_x}:{crop_y}")

        # 2. 缩放到目标输出分辨率
        if resolved_w > 0 and resolved_h > 0 and (resolved_w != crop_w or resolved_h != crop_h):
            vf_filters.append(f"scale={resolved_w}:{resolved_h}:flags={algo_flag}")

        vf_filters.append(f"fps=fps={fps}")
        vf_str = ",".join(vf_filters)

        # 双重 seek 优化（对齐 VHS 技巧）：针对非 0 起点时间，结合视频流自身起始偏移精确定位
        args_input = []
        post_seek = []
        if start_time > 0:
            seek_time = start_time + video_start_time
            if seek_time > 4.0:
                args_input = ["-ss", f"{seek_time - 4.0:.6f}", "-i", full_path]
                post_seek = ["-ss", "4.0"]
            elif seek_time > 0:
                args_input = ["-ss", f"{seek_time:.6f}", "-i", full_path]
            else:
                args_input = ["-i", full_path]
        else:
            args_input = ["-i", full_path]

        cmd = [
            FFMPEG_PATH, "-v", "error", "-an"
        ] + args_input + post_seek + [
            "-t", f"{duration_time + 0.5:.6f}",
            "-vf", vf_str
        ]
        if expected_frames > 0:
            cmd.extend(["-frames:v", str(expected_frames)])
        cmd.extend([
            "-f", "rawvideo",
            "-pix_fmt", "rgb24",
            "-"
        ])

        out_w = resolved_w if resolved_w > 0 else 512
        out_h = resolved_h if resolved_h > 0 else 288
        bytes_per_frame = out_w * out_h * 3

        # 预先分配或以固定 chunk 流式读取，避免 subprocess.run 全量缓冲带来的内存与等待峰值
        chunks = []
        try:
            with subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                stdin=subprocess.DEVNULL
            ) as proc:
                read_chunk_size = max(bytes_per_frame, 1024 * 1024)
                while True:
                    data = proc.stdout.read(read_chunk_size)
                    if not data:
                        break
                    chunks.append(data)
                proc.stdout.close()
                proc.wait()
        except Exception as e:
            print(f"[VideoClipLoader] 流式提取视频帧失败: {e}")
            return torch.zeros((1, out_h, out_w, 3), dtype=torch.float32)

        if not chunks:
            return torch.zeros((1, out_h, out_w, 3), dtype=torch.float32)

        raw_bytes = b"".join(chunks)
        num_frames = len(raw_bytes) // bytes_per_frame
        if num_frames <= 0:
            return torch.zeros((1, out_h, out_w, 3), dtype=torch.float32)

        usable_bytes = raw_bytes[:num_frames * bytes_per_frame]
        np_arr = np.frombuffer(usable_bytes, dtype=np.uint8).reshape((num_frames, out_h, out_w, 3))
        # 内存优化：直接转换浮点后使用 div_ 原地除法，消除二次临时张量拷贝
        tensor = torch.from_numpy(np_arr).to(dtype=torch.float32)
        tensor.div_(255.0)
        return tensor

    @staticmethod
    def _build_empty_node_output(resolved_w: int, resolved_h: int, out_fps: float, output_index: int, crop_output: dict, clip_output: dict = None) -> io.NodeOutput:
        dummy_w = max(64, resolved_w if resolved_w > 0 else 512)
        dummy_h = max(64, resolved_h if resolved_h > 0 else 288)
        empty_img = torch.zeros((1, dummy_h, dummy_w, 3), dtype=torch.float32)
        empty_audio = {"waveform": torch.zeros((1, 2, 44100), dtype=torch.float32), "sample_rate": 44100}
        empty_bundle = {"IMAGE": empty_img, "AUDIO": empty_audio, "overlap_frames": 0, "valid_frames": 0, "text": ""}
        safe_clip_output = clip_output if isinstance(clip_output, dict) else {}
        if output_index == -1:
            return io.NodeOutput([empty_bundle], empty_audio, out_fps, crop_output, safe_clip_output)
        return io.NodeOutput(empty_bundle, empty_audio, out_fps, crop_output, safe_clip_output)

    @staticmethod
    def _decode_audio_segment_ffmpeg(
        full_path: str,
        start_time: float,
        duration_time: float,
        target_samples: int,
        sample_rate: int = 44100,
        channels: int = 2
    ) -> torch.Tensor:
        """使用 FFmpeg 直接导出 f32le 音频流并严格补齐或截断至目标采样点数"""
        waveform = None
        cmd = [
            FFMPEG_PATH, "-v", "error",
            "-ss", f"{max(0.0, start_time):.6f}",
            "-t", f"{max(0.001, duration_time):.6f}",
            "-i", full_path,
            "-vn",
            "-ac", str(channels),
            "-ar", str(sample_rate),
            "-f", "f32le",
            "-"
        ]
        try:
            res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, check=True)
            if res.stdout and len(res.stdout) > 0:
                audio_raw = np.frombuffer(res.stdout, dtype=np.float32)
                num_samples = len(audio_raw) // channels
                if num_samples > 0:
                    audio_reshaped = audio_raw[:num_samples * channels].reshape((num_samples, channels)).T
                    waveform = torch.from_numpy(audio_reshaped).unsqueeze(0)
        except Exception:
            pass

        if waveform is None:
            return torch.zeros((1, channels, target_samples), dtype=torch.float32)

        if waveform.shape[2] < target_samples:
            gap = target_samples - waveform.shape[2]
            silent_tail = torch.zeros((1, waveform.shape[1], gap), dtype=torch.float32)
            waveform = torch.cat([waveform, silent_tail], dim=-1)
        elif waveform.shape[2] > target_samples:
            waveform = waveform[:, :, :target_samples]
        return waveform

    @staticmethod
    def _extract_audio_clip(
        full_path: str,
        start_time: float,
        duration_time: float,
        target_total_frames: int,
        fps: float
    ) -> dict:
        """
        截取视频对应区间的音频，借鉴 VHS LazyAudioMap 模式：
        采用惰性映射包装，只有下游节点真正访问音频属性时才触发解码；若下游不连接音频端子，解码耗时直接归零
        """
        sample_rate = 44100
        channels = 2
        target_total_samples = max(1, int(round((float(target_total_frames) / float(fps)) * sample_rate))) if (target_total_frames > 0 and fps > 0) else max(1, int(round(duration_time * sample_rate)))

        class LazyAudioClip(Mapping):
            def __init__(self, full_path, start_time, duration_time, target_total_samples, sample_rate, channels):
                self.full_path = full_path
                self.start_time = start_time
                self.duration_time = duration_time
                self.target_total_samples = target_total_samples
                self.sample_rate = sample_rate
                self.channels = channels
                self._cached_dict = None

            def _realize(self):
                if self._cached_dict is not None:
                    return self._cached_dict

                full_waveform = VideoClipLoader._decode_audio_segment_ffmpeg(
                    self.full_path,
                    self.start_time,
                    self.duration_time,
                    self.target_total_samples,
                    self.sample_rate,
                    self.channels,
                )
                self._cached_dict = {
                    "waveform": full_waveform,
                    "sample_rate": self.sample_rate
                }
                return self._cached_dict

            def __getitem__(self, key):
                return self._realize()[key]

            def __iter__(self):
                return iter(self._realize())

            def __len__(self):
                return len(self._realize())

        return LazyAudioClip(full_path, start_time, duration_time, target_total_samples, sample_rate, channels)

    @staticmethod
    def _extract_union_total_audio(
        full_path: str,
        segments: list,
        fps: float
    ) -> dict:
        """
        计算所有选中分段在视频时间轴上的真实区间并集 (Union)，并无重叠、无缝拼装为总输出音频。
        - 对有交叠或重合的区间进行区间合并（如 [0, 100] 与 [80, 200] 合并为 [0, 200]），消除重复声音
        - 若两段中间有未选中的空白，直接前后拼接
        - 同样采用惰性 LazyAudio 架构，下游不接音频时 0 开销
        """
        sample_rate = 44100
        channels = 2

        if not segments or not full_path or not os.path.isfile(full_path) or fps <= 0:
            return {
                "waveform": torch.zeros((1, channels, 44100), dtype=torch.float32),
                "sample_rate": sample_rate
            }

        # 1. 提取所有选中分段在视频时间轴上的真实起止帧
        raw_intervals = []
        for s in segments:
            st = max(0, int(s.get("actualStart", 0)))
            ed = max(st, int(s.get("actualEnd", st)))
            raw_intervals.append((st, ed))

        if not raw_intervals:
            return {
                "waveform": torch.zeros((1, channels, 44100), dtype=torch.float32),
                "sample_rate": sample_rate
            }

        # 2. 按时间轴起点排序
        raw_intervals.sort(key=lambda x: x[0])

        # 3. 区间合并（求并集 Union）：相邻或重叠的帧区间融合成一个连续大区间
        merged_intervals = []
        cur_start, cur_end = raw_intervals[0]
        for next_start, next_end in raw_intervals[1:]:
            if next_start <= cur_end + 1:
                cur_end = max(cur_end, next_end)
            else:
                merged_intervals.append((cur_start, cur_end))
                cur_start, cur_end = next_start, next_end
        merged_intervals.append((cur_start, cur_end))

        # 4. 构建惰性音频映射
        class LazyUnionAudio(Mapping):
            def __init__(self, full_path, intervals, fps, sample_rate, channels):
                self.full_path = full_path
                self.intervals = intervals
                self.fps = fps
                self.sample_rate = sample_rate
                self.channels = channels
                self._cached_dict = None

            def _realize(self):
                if self._cached_dict is not None:
                    return self._cached_dict

                waveforms = []
                for st_frame, ed_frame in self.intervals:
                    frame_count = ed_frame - st_frame + 1
                    if frame_count <= 0:
                        continue
                    st_time = float(st_frame) / float(self.fps)
                    dur_time = float(frame_count) / float(self.fps)
                    target_samples = max(1, int(round(dur_time * self.sample_rate)))

                    seg_wave = VideoClipLoader._decode_audio_segment_ffmpeg(
                        self.full_path,
                        st_time,
                        dur_time,
                        target_samples,
                        self.sample_rate,
                        self.channels,
                    )
                    waveforms.append(seg_wave)

                if waveforms:
                    final_waveform = torch.cat(waveforms, dim=-1)
                else:
                    final_waveform = torch.zeros((1, self.channels, 44100), dtype=torch.float32)

                self._cached_dict = {
                    "waveform": final_waveform,
                    "sample_rate": self.sample_rate
                }
                return self._cached_dict

            def __getitem__(self, key):
                return self._realize()[key]

            def __iter__(self):
                return iter(self._realize())

            def __len__(self):
                return len(self._realize())

        return LazyUnionAudio(full_path, merged_intervals, fps, sample_rate, channels)



# ==============================================================================
# 📦 视频数据分离节点 (VideoDataSplitter)
# ==============================================================================
class VideoDataSplitter:
    """
    视频数据分离节点：
    - 接收剪辑加载器输出的集束【video_data / 视频数据】包
    - 若输入是单字典（单分段模式）：索引参数自动忽略，直接解出该分段的数据
    - 若输入是列表（-1 模式输出的全部列表容器）：按指定的 index 提取对应分段数据；支持循环越界保护
    - 输出解构后的 6 个标准数据流：IMAGE, AUDIO, overlap_frames, valid_frames, text, actual_start
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "video_data": ("VIDEO_DATA", {"tooltip": "连接来自剪辑加载器的【视频数据】集束输出接口"}),
                "index": ("INT", {"default": 0, "min": 0, "max": 999999, "step": 1, "tooltip": "分段提取索引。当输入数据为列表容器（即上游为-1模式）时生效；若上游为单分段数据则此参数自动忽略"}),
            }
        }

    RETURN_TYPES = ("IMAGE", "AUDIO", "INT", "INT", "STRING", "INT")
    RETURN_NAMES = ("IMAGE", "AUDIO", "overlap_frames", "valid_frames", "text", "actual_start")
    FUNCTION = "split"
    CATEGORY = "工具测试"

    def split(self, video_data, index=0):
        # 1. 默认安全兜底数据
        default_img = torch.zeros((1, 64, 64, 3), dtype=torch.float32)
        default_aud = {"waveform": torch.zeros((1, 2, 44100), dtype=torch.float32), "sample_rate": 44100}
        default_ov = 0
        default_vl = 0
        default_txt = ""
        default_start = 0

        if not video_data:
            return (default_img, default_aud, default_ov, default_vl, default_txt, default_start)

        target_dict = None

        # 2. 判断最外层是否为列表（即上游为 -1 全部模式）
        if isinstance(video_data, (list, tuple)):
            total_items = len(video_data)
            if total_items == 0:
                return (default_img, default_aud, default_ov, default_vl, default_txt, default_start)
            # 索引保护：限制在合法下标范围内
            safe_idx = max(0, min(total_items - 1, int(index)))
            target_dict = video_data[safe_idx]
        elif isinstance(video_data, dict):
            # 单分段直接使用该字典，index 参数自动无效
            target_dict = video_data
        else:
            return (default_img, default_aud, default_ov, default_vl, default_txt, default_start)

        if not isinstance(target_dict, dict):
            return (default_img, default_aud, default_ov, default_vl, default_txt, default_start)

        # 3. 提取 6 个核心字段
        img = target_dict.get("images", target_dict.get("IMAGE", default_img))
        aud = target_dict.get("audio", target_dict.get("AUDIO", default_aud))
        ov = int(target_dict.get("overlap_frames", default_ov))
        vl = int(target_dict.get("valid_frames", default_vl))
        txt = str(target_dict.get("text", default_txt) or "")
        act_st = int(target_dict.get("actual_start", default_start))

        return (img, aud, ov, vl, txt, act_st)

