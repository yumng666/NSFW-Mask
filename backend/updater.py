# -*- coding: utf-8 -*-
"""桌面端版本更新：检查 GitHub Release、下载安装包、拉起安装器做增量更新。

设计要点：
- 版本源固定为本项目 GitHub 仓库的 latest Release（tag 形如 v2.2.3），
  当前版本取 config.APP_VERSION。
- 网络请求同时尝试系统代理与直连；安装包下载失败再依次尝试镜像源。
- 下载在后台线程完成，/api/update/status 暴露进度；
  下载完成后启动安装器 `--auto ... --wait-pid`，由前端在收到 restarting
  状态后关闭当前窗口，新安装器等旧进程退出后增量替换并自动打开新版本。
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
import urllib.request

from backend import config

REPO = "yumng666/NSFW-Mask"
API_LATEST = f"https://api.github.com/repos/{REPO}/releases/latest"
RELEASE_URL = f"https://github.com/{REPO}/releases/tag/{{tag}}"
DOWNLOAD_URL = f"https://github.com/{REPO}/releases/download/v{{ver}}/{{name}}"
MIRROR_PREFIXES = ("https://ghfast.top/", "https://gh-proxy.com/")
USER_AGENT = "NSFW-Mask-Updater/1.0 (Windows desktop)"
CACHE_SECONDS = 90

_lock = threading.Lock()
_state: dict = {
    "state": "idle",       # idle | downloading | launching | restarting | error
    "version": "",
    "progress": 0,         # 0..100
    "received": 0,
    "total": 0,
    "message": "",
}
_release_cache: dict = {"ts": 0.0, "data": None}


class UpdateError(Exception):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code
        self.message = message or code


# --------------------------------------------------------------------------
# HTTP 基础
# --------------------------------------------------------------------------
def _openers() -> list[urllib.request.OpenerDirector]:
    """优先走系统/环境代理，失败再直连。"""
    return [
        urllib.request.build_opener(),
        urllib.request.build_opener(urllib.request.ProxyHandler({})),
    ]


def _headers(accept: str = "application/vnd.github+json") -> dict:
    return {
        "User-Agent": USER_AGENT,
        "Accept": accept,
        "Cache-Control": "no-cache",
    }


def _http_get_json(url: str, timeout: float = 8.0) -> dict:
    last: Exception | None = None
    for opener in _openers():
        try:
            req = urllib.request.Request(url, headers=_headers())
            with opener.open(req, timeout=timeout) as resp:
                raw = resp.read()
            return json.loads(raw.decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            last = exc
    raise RuntimeError(str(last) if last else "network error")


def _parse_version(value: str) -> tuple[int, ...] | None:
    m = re.search(r"(\d+)(?:\.(\d+))?(?:\.(\d+))?", str(value or ""))
    if not m:
        return None
    return tuple(int(x or 0) for x in m.groups())


def _clean_notes(body: str) -> str:
    """把 Release 正文压成简短纯文本（最多 6 行、约 360 字）。"""
    if not body:
        return ""
    text = re.sub(r"```.*?```", "", str(body), flags=re.S)
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    text = re.sub(r"!\[([^\]]*)\]\([^)]*\)", "", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    lines: list[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("<"):
            continue
        line = re.sub(r"^#{1,6}\s*", "", line)
        line = re.sub(r"^[-*+]\s+", "• ", line)
        line = line.replace("**", "").replace("__", "").replace("`", "")
        if not line:
            continue
        lines.append(line)
        if len(lines) >= 6:
            break
    out = "\n".join(lines)
    if len(out) > 360:
        out = out[:357].rstrip() + "…"
    return out


# --------------------------------------------------------------------------
# 检查更新
# --------------------------------------------------------------------------
def check_for_update(force: bool = False) -> dict:
    """查询 GitHub 最新 Release，返回当前版本、最新版本与是否有更新。"""
    now = time.time()
    with _lock:
        if (not force and _release_cache["data"] is not None
                and now - _release_cache["ts"] < CACHE_SECONDS):
            return dict(_release_cache["data"])

    data = _http_get_json(API_LATEST)
    if not isinstance(data, dict) or "tag_name" not in data:
        msg = data.get("message") if isinstance(data, dict) else ""
        raise RuntimeError(msg or "GitHub 未返回版本信息")

    tag = str(data.get("tag_name") or data.get("name") or "").strip()
    latest = tag.lstrip("vV").strip()
    lv = _parse_version(latest)
    cv = _parse_version(config.APP_VERSION)
    if lv is None or cv is None:
        raise RuntimeError(f"无法识别的版本号：{tag or '(空)'}")

    assets = data.get("assets") or []
    wanted = f"NSFW-Mask-Setup-v{latest}.exe"
    asset = None
    for item in assets:
        if str(item.get("name") or "") == wanted:
            asset = item
            break
    if asset is None:
        for item in assets:
            name = str(item.get("name") or "")
            if name.lower().startswith("nsfw-mask-setup") and name.lower().endswith(".exe"):
                asset = item
                break

    result = {
        "current": config.APP_VERSION,
        "latest": latest,
        "has_update": lv > cv,
        "notes": _clean_notes(data.get("body") or ""),
        "name": data.get("name") or tag,
        "html_url": data.get("html_url") or RELEASE_URL.format(tag=tag),
        "published_at": data.get("published_at") or "",
        "asset": {
            "name": str(asset.get("name")),
            "size": int(asset.get("size") or 0),
        } if asset else None,
    }
    with _lock:
        _release_cache["ts"] = now
        _release_cache["data"] = result
    return dict(result)


# --------------------------------------------------------------------------
# 下载与安装
# --------------------------------------------------------------------------
def get_status() -> dict:
    with _lock:
        return dict(_state)


def _set_state(**kwargs) -> None:
    with _lock:
        _state.update(kwargs)


def start_update(version: str) -> dict:
    """开始后台下载安装包；下载完成后自动拉起安装器。"""
    ver = str(version or "").strip().lstrip("vV")
    if not re.match(r"^\d+(?:\.\d+){1,3}$", ver):
        raise UpdateError("bad_version", f"无效的版本号：{version}")
    with _lock:
        if _state["state"] in ("downloading", "launching", "restarting"):
            return dict(_state)
        _state.update(
            state="downloading", version=ver, progress=0,
            received=0, total=0, message="",
        )
    threading.Thread(target=_download_worker, args=(ver,), daemon=True).start()
    return get_status()


def _download_worker(version: str) -> None:
    try:
        setup = _download_installer(version)
        _set_state(state="launching", progress=100)
        _launch_installer(setup)
        _set_state(state="restarting")
    except Exception as exc:  # noqa: BLE001
        _set_state(state="error", message=str(exc) or "更新失败")


def _download_installer(version: str) -> str:
    name = f"NSFW-Mask-Setup-v{version}.exe"
    dest_dir = config.TMP_DIR / "update"
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / name
    part = dest_dir / (name + ".part")

    urls = [DOWNLOAD_URL.format(ver=version, name=name)]
    for prefix in MIRROR_PREFIXES:
        urls.append(prefix + DOWNLOAD_URL.format(ver=version, name=name))

    last_err: Exception | None = None
    for url in urls:
        try:
            _download_one(url, part)
            size = part.stat().st_size if part.exists() else 0
            if size < 20 * 1024 * 1024:
                raise RuntimeError(f"安装包大小异常（{size} 字节）")
            with open(part, "rb") as f:
                magic = f.read(2)
            if magic != b"MZ":
                raise RuntimeError("下载内容不是有效的 Windows 安装程序")
            os.replace(part, dest)
            return str(dest)
        except Exception as exc:  # noqa: BLE001
            last_err = exc
            try:
                if part.exists():
                    part.unlink()
            except Exception:
                pass
    raise RuntimeError(str(last_err) if last_err else "下载安装包失败")


def _download_one(url: str, part) -> None:
    last: Exception | None = None
    for opener in _openers():
        try:
            req = urllib.request.Request(
                url, headers=_headers("application/octet-stream")
            )
            with opener.open(req, timeout=25) as resp:
                total = int(resp.headers.get("Content-Length") or 0)
                _set_state(total=total, received=0, progress=0)
                got = 0
                with open(part, "wb") as f:
                    while True:
                        chunk = resp.read(256 * 1024)
                        if not chunk:
                            break
                        f.write(chunk)
                        got += len(chunk)
                        pct = int(got * 100 / total) if total > 0 else 0
                        _set_state(received=got, progress=max(0, min(99, pct)))
            return
        except Exception as exc:  # noqa: BLE001
            last = exc
    raise last if last else RuntimeError("下载失败")


def _launch_installer(setup_path: str) -> None:
    """启动安装器（无人值守增量更新，等当前进程退出后替换并自动打开新版本）。"""
    gpu_arg = "cpu" if config.DEVICE == "cpu" else "gpu"
    model_arg = config.current_model_key()
    args = [
        setup_path,
        "--auto", gpu_arg,
        "--root", str(config.BASE_DIR),
        "--model", model_arg,
        "--no-shortcut",
        "--wait-pid", str(os.getpid()),
    ]
    creationflags = 0
    if os.name == "nt":
        creationflags = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    subprocess.Popen(
        args,
        cwd=os.path.dirname(setup_path),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
        creationflags=creationflags,
    )
