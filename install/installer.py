"""NSFW Mask - single-file graphical setup wizard.

All program files (backend/frontend/desktop_app.py/requirements) are embedded
in this exe (PyInstaller --add-data). On install it extracts them to the
chosen path, creates a venv with the system Python, installs dependencies
(Tsinghua mirror), generates the API key, optionally creates a desktop
shortcut, and can launch the app right away.

Unattended self-test mode:
    NSFW-Mask-Setup.exe --auto gpu|cpu --root "D:\\target\\dir" [--no-shortcut]
"""
from __future__ import annotations

import ctypes
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import webbrowser

import webview

PIP_MIRROR = "https://pypi.tuna.tsinghua.edu.cn/simple"
PYTHON_DOWNLOAD = "https://www.python.org/downloads/"

# 无控制台 exe 的子进程：显式空 stdin + 禁止新建控制台窗口
# （继承无效 stdio 句柄会让控制台子进程 DLL 初始化失败 0xC0000142）
SUBPROCESS_KWARGS = {
    "stdin": subprocess.DEVNULL,
    "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0),
}

# 内嵌资源根（onefile 运行时为解压目录；源码运行时为项目根）
if getattr(sys, "frozen", False):
    RESOURCE_BASE = sys._MEIPASS
else:
    RESOURCE_BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

EMBED_ITEMS = [
    "backend",
    "frontend",
    "desktop_app.py",
    "requirements.txt",
    "requirements-gpu.txt",
    "app.ico",
    "NSFW-Mask.exe",
]

APP_VERSION = "2.2.4"
MANIFEST_NAME = "install_manifest.json"

TARGET_DEFAULT = os.path.join(
    os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "NSFW-Mask"
)


def get_target() -> str:
    if "--root" in sys.argv:
        return os.path.abspath(sys.argv[sys.argv.index("--root") + 1])
    return TARGET_DEFAULT


TARGET = get_target()
AUTO = "--auto" in sys.argv


def log_ui(line: str, kind: str = "info") -> None:
    if AUTO:
        print(line)
    try:
        payload = json.dumps(f"[{kind}] {line}")
        for w in webview.windows:
            w.evaluate_js(f"appendLog({payload}, {json.dumps(kind)})")
    except Exception:
        pass


def phase_ui(phase: str, text: str = "") -> None:
    try:
        for w in webview.windows:
            w.evaluate_js(f"setPhase({json.dumps(phase)}, {json.dumps(text)})")
    except Exception:
        pass


def find_python() -> tuple[str | None, str]:
    for cmd in (["py", "-3"], ["python"], ["python3"]):
        exe = cmd[0]
        if not shutil.which(exe):
            continue
        try:
            out = subprocess.run(
                cmd + ["-c", "import sys;print('%d.%d'%sys.version_info[:2])"],
                capture_output=True, text=True, timeout=20,
                stdin=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            ver = (out.stdout or "").strip()
            major, _, minor = ver.partition(".")
            if ver and (int(major), int(minor or 0)) >= (3, 10):
                return " ".join(cmd), ver
        except Exception:
            continue
    return None, ""


def python_too_new(ver: str) -> bool:
    """3.13+ 部分依赖（torch 等）可能尚无预编译包，安装易失败。"""
    try:
        major, minor = (int(x) for x in ver.split(".")[:2])
        return (major, minor) > (3, 12)
    except Exception:
        return False


def detect_gpu() -> bool:
    return bool(shutil.which("nvidia-smi"))


def _shortcut_target(lnk: str) -> str:
    """解析桌面快捷方式指向的目录（失败返回空串）。"""
    try:
        ps = (
            "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('"
            + lnk + "'); $s.TargetPath"
        )
        out = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps],
            capture_output=True, text=True, timeout=30,
            stdin=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        target = (out.stdout or "").strip()
        if target and os.path.isfile(target):
            return os.path.dirname(target)
    except Exception:
        pass
    return ""


def _detect_installed(path: str) -> dict | None:
    """判断 path 下是否是一份 NSFW Mask 安装，返回推断出的配置。"""
    if not path or not os.path.isdir(path):
        return None
    marker_app = os.path.join(path, "backend", "app.py")
    marker_exe = os.path.join(path, "NSFW-Mask.exe")
    if not (os.path.exists(marker_app) or os.path.exists(marker_exe)):
        return None

    version = "未知"
    manifest = os.path.join(path, MANIFEST_NAME)
    if os.path.exists(manifest):
        try:
            with open(manifest, encoding="utf-8") as f:
                version = json.load(f).get("version") or "未知"
        except Exception:
            pass

    gpu = False
    sp = os.path.join(path, "venv", "Lib", "site-packages")
    torch_dir = os.path.join(sp, "torch")
    if os.path.isdir(torch_dir):
        try:
            with open(os.path.join(torch_dir, "version.py"),
                      encoding="utf-8", errors="ignore") as f:
                gpu = "+cu" in f.read()
        except Exception:
            pass
        if not gpu and os.path.isdir(os.path.join(sp, "nvidia")):
            gpu = True

    model = "640m" if os.path.exists(os.path.join(path, "models", "640m.onnx")) else "320n"
    return {"path": path, "version": version, "gpu": gpu, "model": model}


def _registry_install_path() -> str:
    """读取上次安装记录的路径（新版安装/更新会写入）。"""
    try:
        import winreg

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\\NSFW-Mask") as k:
            return str(winreg.QueryValueEx(k, "InstallPath")[0])
    except Exception:
        return ""


def _write_registry_install_path(target: str) -> None:
    """记录安装路径，供以后的更新直接定位（reg.exe 在本机被安全策略禁用，
    这里用 winreg 直接写注册表）。"""
    try:
        import winreg

        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\\NSFW-Mask") as k:
            winreg.SetValueEx(k, "InstallPath", 0, winreg.REG_SZ, target)
            winreg.SetValueEx(k, "Version", 0, winreg.REG_SZ, APP_VERSION)
    except Exception:
        pass


def _running_app_dir() -> str:
    """若 NSFW Mask 正在运行，从窗口拿到进程 exe 所在目录（最准确的当前安装位置）。"""
    try:
        u32 = ctypes.windll.user32
        u32.FindWindowW.restype = ctypes.c_void_p
        hwnd = 0
        for title in ("NSFW Mask", "NSFW Mask by yumng"):
            hwnd = u32.FindWindowW(None, title)
            if hwnd:
                break
        if not hwnd:
            return ""
        pid = ctypes.c_ulong()
        u32.GetWindowThreadProcessId(ctypes.c_void_p(hwnd), ctypes.byref(pid))
        k32 = ctypes.windll.kernel32
        k32.OpenProcess.restype = ctypes.c_void_p
        handle = k32.OpenProcess(0x1000, False, pid.value)  # QUERY_LIMITED_INFORMATION
        if not handle:
            return ""
        try:
            buf = ctypes.create_unicode_buffer(1024)
            size = ctypes.c_ulong(1024)
            if k32.QueryFullProcessImageNameW(
                ctypes.c_void_p(handle), 0, buf, ctypes.byref(size)
            ):
                folder = os.path.dirname(buf.value)
                # 只接受真正像 NSFW Mask 安装的目录（避免匹配到同名窗口）
                if (
                    os.path.exists(os.path.join(folder, "NSFW-Mask.exe"))
                    or os.path.exists(os.path.join(folder, "backend", "app.py"))
                ):
                    return folder
        finally:
            k32.CloseHandle(ctypes.c_void_p(handle))
    except Exception:
        pass
    return ""


def _start_menu_links() -> list[str]:
    links = []
    appdata = os.environ.get("APPDATA", "")
    if appdata:
        base = os.path.join(appdata, "Microsoft", "Windows", "Start Menu", "Programs")
        links.append(os.path.join(base, "NSFW Mask.lnk"))
        links.append(os.path.join(base, "NSFW Mask", "NSFW Mask.lnk"))
    programdata = os.environ.get("ProgramData", "")
    if programdata:
        base = os.path.join(programdata, "Microsoft", "Windows", "Start Menu", "Programs")
        links.append(os.path.join(base, "NSFW Mask.lnk"))
    return links


def _drive_candidates() -> list[str]:
    """各固定/可移动盘的常见目录（网络盘跳过，避免卡顿）。"""
    out = []
    try:
        k32 = ctypes.windll.kernel32
        mask = k32.GetLogicalDrives()
        for i in range(26):
            if not (mask >> i) & 1:
                continue
            root = f"{chr(65 + i)}:\\"
            # 只跳过网络盘（DRIVE_REMOTE=4），固定盘/可移动盘都要查
            if k32.GetDriveTypeW(ctypes.c_wchar_p(root)) == 4:
                continue
            out.append(os.path.join(root, "NSFW-Mask"))
    except Exception:
        pass
    return out


def _find_existing() -> dict | None:
    """查找已安装的 NSFW Mask，按可靠性排序：
    1) 上次安装记录（注册表）
    2) 正在运行的进程目录
    3) 桌面 / 开始菜单快捷方式
    4) 默认路径、各盘根目录、Program Files
    """
    candidates: list[str] = []

    reg_path = _registry_install_path()
    if reg_path:
        candidates.append(reg_path)

    running = _running_app_dir()
    if running:
        candidates.append(running)

    home = os.environ.get("USERPROFILE", os.path.expanduser("~"))
    desktop_dirs = [
        os.path.join(home, "Desktop"),
        os.path.join(home, "桌面"),
        os.path.join(home, "OneDrive", "Desktop"),
        os.path.join(home, "OneDrive", "桌面"),
    ]
    desktop_lnks = [os.path.join(d, "NSFW Mask.lnk") for d in desktop_dirs]
    for lnk in desktop_lnks + _start_menu_links():
        if os.path.exists(lnk):
            target = _shortcut_target(lnk)
            if target:
                candidates.append(target)

    if TARGET:
        candidates.append(TARGET)
    candidates.extend(_drive_candidates())
    program_files = os.environ.get("ProgramFiles", "")
    local_appdata = os.environ.get("LOCALAPPDATA", "")
    if program_files:
        candidates.append(os.path.join(program_files, "NSFW-Mask"))
    if local_appdata:
        candidates.append(os.path.join(local_appdata, "NSFW-Mask"))

    seen = set()
    for cand in candidates:
        norm = os.path.normcase(os.path.abspath(cand))
        if norm in seen:
            continue
        seen.add(norm)
        info = _detect_installed(cand)
        if info:
            return info
    return None


def _prune_extra_files(target_dir: str, src_dir: str) -> int:
    """删除旧目录中"新版本已不存在"的程序文件（只在该程序目录范围内）。"""
    removed = 0
    for root, dirs, files in os.walk(target_dir):
        if "__pycache__" in root:
            continue
        rel = os.path.relpath(root, target_dir)
        src_sub = os.path.join(src_dir, rel) if rel != "." else src_dir
        for name in files:
            if name.endswith(".pyc"):
                continue
            if not os.path.exists(os.path.join(src_sub, name)):
                try:
                    os.unlink(os.path.join(root, name))
                    removed += 1
                except Exception:
                    pass
    return removed


def mirror_program_files(target: str, include_640m: bool = False) -> None:
    """增量更新：覆盖新包程序文件，删除旧包多余文件，保留 venv/models/data/output。"""
    log_ui(f"增量更新程序文件到 {target}")
    items = list(EMBED_ITEMS)
    if include_640m:
        items.append(os.path.join("models", "640m.onnx"))
    removed_total = 0
    written = 0
    for item in items:
        src = os.path.join(RESOURCE_BASE, item)
        dst = os.path.join(target, item)
        if not os.path.exists(src):
            continue
        if os.path.isdir(src):
            for root, dirs, files in os.walk(src):
                if "__pycache__" in root:
                    continue
                rel = os.path.relpath(root, src)
                dst_dir = os.path.join(dst, rel) if rel != "." else dst
                os.makedirs(dst_dir, exist_ok=True)
                for name in files:
                    if name.endswith(".pyc"):
                        continue
                    shutil.copy2(os.path.join(root, name),
                                 os.path.join(dst_dir, name))
                    written += 1
            removed_total += _prune_extra_files(dst, src)
        else:
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
            written += 1
    for root, dirs, files in os.walk(target):
        if "venv" in root.split(os.sep):
            continue
        if os.path.basename(root) == "__pycache__":
            try:
                shutil.rmtree(root, ignore_errors=True)
            except Exception:
                pass
    log_ui(f"程序文件已更新（写入 {written} 个，删除旧文件 {removed_total} 个）", "ok")


def write_manifest(target: str, gpu: bool, model: str) -> None:
    """记录安装清单，供以后的更新做更精确的对比。"""
    files = []
    for item in list(EMBED_ITEMS) + [os.path.join("models", "640m.onnx")]:
        root = os.path.join(target, item)
        if os.path.isdir(root):
            for sub_root, _dirs, names in os.walk(root):
                if "__pycache__" in sub_root:
                    continue
                for name in names:
                    rel = os.path.relpath(os.path.join(sub_root, name), target)
                    try:
                        files.append({"path": rel, "size": os.path.getsize(os.path.join(sub_root, name))})
                    except Exception:
                        pass
        elif os.path.exists(root):
            try:
                files.append({"path": item, "size": os.path.getsize(root)})
            except Exception:
                pass
    manifest = {
        "version": APP_VERSION,
        "installed_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "gpu": bool(gpu),
        "model": model,
        "files": files,
    }
    try:
        with open(os.path.join(target, MANIFEST_NAME), "w", encoding="utf-8") as f:
            json.dump(manifest, f, ensure_ascii=False, indent=1)
    except Exception as exc:
        log_ui(f"写入安装清单失败（不影响使用）：{exc}", "error")


def extract_program_files(target: str, include_640m: bool = False) -> None:
    log_ui(f"释放程序文件到 {target}")
    items = list(EMBED_ITEMS)
    if include_640m:
        # 640m 大模型内嵌在安装器里（选增强版才释放，体积 +99MB）
        items.append(os.path.join("models", "640m.onnx"))
    for item in items:
        src = os.path.join(RESOURCE_BASE, item)
        dst = os.path.join(target, item)
        if os.path.isdir(src):
            shutil.copytree(src, dst, dirs_exist_ok=True,
                            ignore=shutil.ignore_patterns("__pycache__"))
        else:
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
    log_ui(f"程序文件释放完成（{len(items)} 项）")


def create_shortcut(target: str) -> None:
    """桌面快捷方式：直接指向 NSFW-Mask.exe 启动器，图标 app.ico。"""
    try:
        desktop = os.path.join(
            os.environ.get("USERPROFILE", os.path.expanduser("~")), "Desktop"
        )
        lnk = os.path.join(desktop, "NSFW Mask.lnk")
        launcher = os.path.join(target, "NSFW-Mask.exe")
        ico = os.path.join(target, "app.ico")
        ps = (
            f"$s=(New-Object -ComObject WScript.Shell).CreateShortcut('{lnk}');"
            f"$s.TargetPath='{launcher}';"
            f"$s.WorkingDirectory='{target}';"
            f"$s.IconLocation='{ico}';"
            "$s.Save()"
        )
        shell_cmd = ["powershell", "-NoProfile", "-Command", ps]
        subprocess.run(shell_cmd, capture_output=True, timeout=30,
                       stdin=subprocess.DEVNULL,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        log_ui("已创建桌面快捷方式", "ok")
    except Exception as exc:
        log_ui(f"快捷方式创建失败（不影响使用）：{exc}", "error")


def launch_app(target: str) -> None:
    launcher = os.path.join(target, "NSFW-Mask.exe")
    if os.path.exists(launcher):
        subprocess.Popen([launcher], cwd=target, close_fds=True)
        log_ui("NSFW Mask 已启动", "ok")
        return
    pythonw = os.path.join(target, "venv", "Scripts", "pythonw.exe")
    app_py = os.path.join(target, "desktop_app.py")
    if os.path.exists(pythonw) and os.path.exists(app_py):
        subprocess.Popen([pythonw, app_py], cwd=target, close_fds=True)
        log_ui("NSFW Mask 已启动", "ok")


class Api:
    def choose_dir(self) -> str:
        """弹系统文件夹选择框（PowerShell 子进程，稳定可靠）。"""
        ps = (
            "Add-Type -AssemblyName System.Windows.Forms | Out-Null;"
            "$f = New-Object System.Windows.Forms.FolderBrowserDialog;"
            "$f.Description = '选择 NSFW Mask 安装位置';"
            "$f.ShowNewFolderButton = $true;"
            "$f.ShowDialog() | Out-Null; $f.SelectedPath"
        )
        try:
            out = subprocess.run(
                ["powershell", "-NoProfile", "-STA", "-Command", ps],
                capture_output=True, text=True, timeout=120,
                stdin=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            path = (out.stdout or "").strip()
            return path
        except Exception as exc:
            log_ui(f"打开文件夹选择框失败：{exc}", "error")
            return ""

    def env_check(self) -> str:
        py, ver = find_python()
        existing = _find_existing()
        return json.dumps({
            "python_found": py is not None,
            "python_ver": ver,
            "python_warn": python_too_new(ver) if py else False,
            "gpu": detect_gpu(),
            "default_path": existing["path"] if existing else TARGET,
            "existing": existing,
            "app_version": APP_VERSION,
        })

    def check_path(self, path: str = "") -> str:
        """探测指定目录是否是一份已安装的 NSFW Mask（供手动选择路径时用）。"""
        info = _detect_installed(path or "")
        return json.dumps(info)

    def open_python_download(self) -> None:
        webbrowser.open(PYTHON_DOWNLOAD)

    def start_install(self, gpu: bool = False, path: str = "", shortcut: bool = True,
                      run_after: bool = True, model: str = "320n") -> str:
        threading.Thread(
            target=_run_install,
            args=(bool(gpu), path or TARGET, bool(shortcut), bool(run_after),
                  model if model in ("320n", "640m") else "320n"),
            daemon=True,
        ).start()
        return "started"

    def run_app(self, path: str = "") -> str:
        launch_app(path or TARGET)
        return "ok"


def _run_install(gpu: bool, target: str, shortcut: bool, run_after: bool,
                 model: str = "320n") -> None:
    try:
        _install(gpu, model, target, shortcut, run_after)
    except Exception as exc:
        log_ui(f"安装失败：{exc}", "error")
        phase_ui("error", str(exc))


def _run_step(title: str, cmd: list[str], cwd: str | None = None) -> tuple[int, list[str]]:
    """执行子命令，实时推送日志。返回 (退出码, 最后几行输出)。"""
    log_ui("$ " + " ".join(cmd), "cmd")
    proc = subprocess.Popen(
        cmd, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL, text=True, bufsize=1, errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    assert proc.stdout is not None
    tail: list[str] = []
    for line in proc.stdout:
        text = line.rstrip()
        tail.append(text)
        if len(tail) > 8:
            tail.pop(0)
        log_ui(text)
    code = proc.wait()
    return code, tail


def _download_640m(target: str) -> bool:
    """下载 640m.onnx（约 100 MB）到 <target>/models/。失败返回 False（降级 320n）。

    多源轮询：GitHub 直连在部分网络下会被重定向到登录页（49KB HTML），
    依次尝试官方源与加速镜像，用体积校验拦截坏响应。
    """
    import tempfile
    import urllib.request

    base = "https://github.com/notAI-tech/NudeNet/releases/download/v3.4-weights/640m.onnx"
    url_list = [
        base,
        "https://ghproxy.net/" + base,
        "https://gh-proxy.com/" + base,
    ]
    dest = os.path.join(target, "models", "640m.onnx")
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    if os.path.exists(dest) and os.path.getsize(dest) > 10 * 1024 * 1024:
        log_ui("640m 模型已存在，跳过下载", "ok")
        return True

    log_ui("$ 下载 640m.onnx（约 100 MB，取决于网络可能较慢）", "cmd")
    total = 0
    ok = False
    final_tmp = None
    for idx, url in enumerate(url_list):
        tmp_path = None
        try:
            log_ui(f"  尝试下载源：{url.split('/')[2]}")
            req = urllib.request.Request(
                url, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) NSFW-Mask"}
            )
            tmp_path = os.path.join(target, "models", f".640m.part{idx}")
            total = 0
            with urllib.request.urlopen(req, timeout=60) as resp, open(tmp_path, "wb") as f:
                while True:
                    chunk = resp.read(1024 * 512)
                    if not chunk:
                        break
                    f.write(chunk)
                    total += len(chunk)
                    if total % (10 * 1024 * 1024) < 512 * 1024:
                        log_ui(f"  已下载 {total / 1024 / 1024:.0f} MB")
            if total < 10 * 1024 * 1024:
                log_ui(f"  该源返回异常内容（{total} 字节），换下一个源…", "error")
                os.unlink(tmp_path)
                tmp_path = None
                continue
            ok = True
            final_tmp = tmp_path
            break
        except Exception as exc:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except Exception:
                    pass
            log_ui(f"  该源失败：{exc}", "error")
            continue
    if not ok:
        log_ui("640m 模型下载失败：所有下载源均不可用", "error")
        log_ui("安装将继续使用 320n 轻量模型（功能完整，检出稍弱）。", "error")
        log_ui("稍后可重新运行本安装器选择 640m，或手动下载 640m.onnx 放入 models\\ 目录。", "error")
        return False
    os.replace(final_tmp, dest)
    log_ui(f"640m 模型下载完成（{total / 1024 / 1024:.0f} MB）", "ok")
    return True


def _install(gpu: bool, model: str, target: str, shortcut: bool, run_after: bool) -> None:
    os.makedirs(target, exist_ok=True)

    # 自动判定增量更新：目标目录已是一份安装（有 backend/app.py 或启动器）
    existing = _detect_installed(target)
    update = existing is not None
    if update:
        log_ui(f"检测到已安装版本（{existing['version']}），执行增量更新", "ok")

    if update:
        phase_ui("extract", "增量更新程序文件…")
        mirror_program_files(target, include_640m=(model == "640m"))
    else:
        phase_ui("extract", "释放程序文件…")
        extract_program_files(target, include_640m=(model == "640m"))

    vpy = os.path.join(target, "venv", "Scripts", "python.exe")
    need_env = not (update and os.path.exists(vpy))

    if need_env:
        py, ver = find_python()
        if not py:
            phase_ui("error", "未找到 Python 3.10+")
            log_ui("未检测到 Python 3.10+，请先安装 Python 并勾选 Add to PATH。", "error")
            return
        log_ui(f"使用 Python {ver}（{py}）")

        phase_ui("venv", "创建虚拟环境…")
        venv_dir = os.path.join(target, "venv")
        py_parts = py.split(" ")
        _run_step("创建 venv", py_parts + ["-m", "venv", venv_dir], cwd=target)
        if not os.path.exists(vpy):
            raise RuntimeError("venv 创建异常：未找到 venv\\Scripts\\python.exe")

        phase_ui("pip", "安装依赖（几分钟，取决于网络）…")
        req = "requirements-gpu.txt" if gpu else "requirements.txt"
        code, tail = _run_step("安装依赖",
                               [vpy, "-m", "pip", "install", "-r", req, "-i", PIP_MIRROR],
                               cwd=target)
        if code != 0:
            log_ui("镜像源安装失败，改用官方源重试…", "error")
            code, tail = _run_step("安装依赖（官方源）",
                                   [vpy, "-m", "pip", "install", "-r", req],
                                   cwd=target)
            if code != 0:
                raise RuntimeError("依赖安装失败，pip 输出末尾：\n" + "\n".join(tail))
    else:
        phase_ui("venv", "保留现有运行环境（增量更新跳过依赖安装）")
        log_ui("已检测到可用的 venv，跳过虚拟环境与依赖安装（更新更快）。", "ok")

    if model == "640m":
        builtin = os.path.join(target, "models", "640m.onnx")
        if os.path.exists(builtin) and os.path.getsize(builtin) > 10 * 1024 * 1024:
            phase_ui("model", "检测模型：640m 增强版（安装器内置，无需下载）")
            log_ui("已内置 640m 检测模型（约 99 MB），离线即用。", "ok")
        else:
            phase_ui("model", "下载 640m 检测模型（约 100 MB，检出更强）…")
            if not _download_640m(target):
                log_ui("已降级为 320n 轻量模型（安装继续，不影响使用）。", "error")

    key_file = os.path.join(target, "data", "api_key")
    if update and os.path.exists(key_file):
        phase_ui("key", "保留现有 API 密钥")
        log_ui("已有 API 密钥，增量更新保留不变。", "ok")
    else:
        phase_ui("key", "生成 API 密钥…")
        key_script = (
            "from backend import config; from backend.security import SecretStore; "
            "config.ensure_dirs(); "
            "SecretStore(config.API_KEY_FILE, config.SIGNING_KEY_FILE).api_key"
        )
        _run_step("生成密钥", [vpy, "-c", key_script], cwd=target)

    if shortcut:
        phase_ui("shortcut", "创建/更新桌面快捷方式…")
        create_shortcut(target)

    write_manifest(target, gpu, model)
    _write_registry_install_path(target)
    phase_ui("done", "更新完成" if update else "安装完成")
    log_ui(f"全部完成！安装位置：{target}", "ok")
    if update:
        log_ui("增量更新完成：运行环境、模型与输出图片均保留。", "ok")
    if run_after:
        log_ui("正在启动 NSFW Mask…", "ok")
        launch_app(target)


PAGE = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing:border-box; }
  body { margin:0; height:100vh; display:flex; flex-direction:column;
         background:#0f172a; color:#e2e8f0;
         font-family:"Segoe UI","Microsoft YaHei",sans-serif; }
  header { padding:18px 24px 10px; flex:none; }
  h1 { font-size:20px; font-weight:500; margin:0 0 2px; }
  h1 span { color:#94a3b8; font-size:13px; margin-left:8px; }
  header p { margin:0; color:#94a3b8; font-size:12px; }
  main { flex:1; display:flex; flex-direction:column; padding:0 24px 16px;
         gap:12px; min-height:0; overflow-y:auto; }
  .card { background:#111c33; border:1px solid #1e2d4d; border-radius:10px;
          padding:14px 16px; }
  .row { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
  .tag { font-size:12px; padding:2px 10px; border-radius:20px;
         background:#1e293b; color:#94a3b8; }
  .tag.ok { background:#052e1c; color:#34d399; }
  .tag.bad { background:#3b0d12; color:#f87171; }
  .tag.warn { background:#3b2f0d; color:#fbbf24; }
  .btn { border:1px solid #2b426b; background:#16233f; color:#e2e8f0;
         padding:8px 18px; border-radius:8px; font-size:14px; cursor:pointer; }
  .btn:hover { background:#1d2f55; }
  .btn.primary { background:#2563eb; border-color:#2563eb; }
  .btn.primary:hover { background:#1d4ed8; }
  .btn:disabled { opacity:.45; cursor:not-allowed; }
  .btn.small { padding:6px 12px; font-size:13px; }
  .phase { font-size:14px; color:#93c5fd; min-height:20px; }
  #log { height:150px; flex:none; background:#0a1120; border:1px solid #1e2d4d;
         border-radius:10px; padding:10px 12px; overflow-y:auto;
         font:12px/1.5 Consolas,monospace; color:#9fb3c8; white-space:pre-wrap;
         word-break:break-all; }
  #log .error { color:#f87171; }
  #log .ok { color:#34d399; }
  #log .cmd { color:#7dd3fc; }
  input[type=text] { flex:1; min-width:280px; background:#0a1120;
                     border:1px solid #2b426b; border-radius:8px;
                     color:#e2e8f0; padding:8px 10px; font-size:13px; }
  label.chk { display:flex; align-items:center; gap:6px; font-size:13px;
              color:#cbd5e1; cursor:pointer; }
  label.chk input { accent-color:#2563eb; }
  .note { color:#64748b; font-size:12px; }
  .hidden { display:none; }
  .modal { position:fixed; inset:0; background:rgba(5,10,20,.72);
           display:flex; align-items:center; justify-content:center; z-index:50; }
  .modal.hidden { display:none; }
  .modal-box { width:min(560px, 88vw); background:#131d31; color:#e2e8f0;
               border:1px solid #2b426b; border-radius:12px; padding:20px 22px; }
  .modal-box h3 { margin:0 0 10px; font-size:16px; font-weight:500; }
  .modal-box ul { margin:0 0 12px; padding-left:20px; color:#cbd5e1; font-size:13px; line-height:1.7; }
  .modal-box .row { justify-content:flex-end; gap:10px; margin-top:6px; }
  a { color:#60a5fa; }
</style></head><body>
<header>
  <h1>NSFW Mask 安装向导</h1>
  <p>单文件安装器：释放程序、创建运行环境、安装依赖（首次安装约需 2-5 GB 磁盘空间）</p>
</header>
<main>
  <div class="card">
    <div class="row" id="envRow"><span class="tag">正在检测环境…</span></div>
  </div>
  <div class="card" id="pathCard">
    <div class="row">
      <span style="font-size:14px;flex:none">安装位置：</span>
      <input type="text" id="installPath">
      <button class="btn small" onclick="pickDir()">浏览…</button>
    </div>
  </div>
  <div class="card" id="optCard">
    <div class="row">
      <span style="font-size:14px;flex:none">显卡模式：</span>
      <button class="btn" id="btnGpu">NVIDIA GPU 加速</button>
      <button class="btn" id="btnCpu">仅 CPU</button>
      <span class="note" id="gpuNote"></span>
    </div>
    <div class="row" style="margin-top:10px">
      <span style="font-size:14px;flex:none">检测模型：</span>
      <button class="btn" id="btn320">320n 轻量版</button>
      <button class="btn" id="btn640">640m 增强版</button>
    </div>
    <div class="note" style="margin-top:8px" id="modelDesc"></div>
    <div class="row" style="margin-top:10px">
      <label class="chk"><input type="checkbox" id="chkShortcut" checked>创建桌面快捷方式</label>
      <label class="chk"><input type="checkbox" id="chkRun" checked>安装完成后立即运行</label>
    </div>
    <div class="row" style="margin-top:10px">
      <button class="btn primary" id="btnInstall" disabled>开始安装</button>
      <span class="note" id="installHint">请先确认显卡模式</span>
    </div>
  </div>
  <div class="phase" id="phase"></div>
  <div id="log" class="hidden"></div>
  <div class="modal hidden" id="confirmModal">
    <div class="modal-box">
      <h3>确认更新设置</h3>
      <p class="note" style="margin:0 0 8px">检测到以下设置改动，更新时会替换：</p>
      <ul id="confirmChanges"></ul>
      <p class="note" style="margin:0 0 4px">程序文件按版本差异增量替换；运行环境、API 密钥与输出图片保留。</p>
      <div class="row">
        <button class="btn primary" id="btnConfirmYes">确认</button>
        <button class="btn" id="btnConfirmNo">取消</button>
      </div>
    </div>
  </div>
  <div class="row hidden" id="dlRow">
    <span class="note">未检测到 Python 3.10+：</span>
    <button class="btn" onclick="pywebview.api.open_python_download()">打开 Python 下载页</button>
    <span class="note">安装时勾选 “Add python.exe to PATH”，装好后重新运行本向导</span>
  </div>
</main>
<script>
let chosenGpu = null;
let existingInstall = null;   // 已安装版本信息（检测到旧版时用于增量更新）
function appendLog(line, kind) {
  const box = document.getElementById('log');
  box.classList.remove('hidden');
  const div = document.createElement('div');
  if (kind) div.className = kind;
  div.textContent = line;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}
function setPhase(phase, text) {
  const el = document.getElementById('phase');
  if (phase === 'done') { el.textContent = '✔ 安装完成'; el.style.color = '#34d399'; }
  else if (phase === 'error') { el.textContent = '✖ ' + text; el.style.color = '#f87171'; }
  else { el.textContent = text || phase; el.style.color = '#93c5fd'; }
}
function renderEnv(info) {
  const row = document.getElementById('envRow');
  row.innerHTML = '';
  const mk = (t, ok) => { const s = document.createElement('span');
    s.className = 'tag ' + (ok ? 'ok' : 'bad'); s.textContent = t; row.appendChild(s); };
  mk(info.python_found ? 'Python ' + info.python_ver + ' ✓' : 'Python 3.10+ 未找到',
     info.python_found);
  if (info.python_warn) mk('版本较新，部分依赖可能安装失败', false);
  mk(info.gpu ? '检测到 NVIDIA GPU（推荐 GPU 模式）' : '未检测到 NVIDIA GPU（用 CPU 模式）',
     info.gpu);
  if (!info.python_found) {
    document.getElementById('dlRow').classList.remove('hidden');
    document.getElementById('btnInstall').disabled = true;
    document.getElementById('installHint').textContent = '缺少 Python，无法安装';
  } else {
    // 检测到已安装版本：预填路径、预选显卡模式与检测模型，按钮改为"开始更新"
    existingInstall = info.existing || null;
    if (existingInstall) {
      chosenGpu = !!existingInstall.gpu;
      chosenModel = existingInstall.model || '320n';
      document.getElementById('installPath').value = existingInstall.path;
      document.getElementById('btnInstall').textContent = '开始更新';
      document.getElementById('installHint').textContent =
        '检测到已安装版本 ' + (existingInstall.version || '未知') +
        '：增量更新只替换程序文件，保留运行环境、模型与输出图片';
    } else {
      chosenGpu = info.gpu;  // 默认跟随检测结果，用户可改
      document.getElementById('btnInstall').textContent = '开始安装';
      document.getElementById('installHint').textContent = '';
    }
    highlight();
    modelHighlight();
    document.getElementById('btnInstall').disabled = false;
  }
}

/** 路径改动后探测该目录是否已安装：是 → "开始更新"并预选配置；否 → "开始安装" */
let pathProbeTimer = null;
function refreshInstallMode() {
  const path = (document.getElementById('installPath').value || '').trim();
  const btn = document.getElementById('btnInstall');
  const hint = document.getElementById('installHint');
  if (pathProbeTimer) clearTimeout(pathProbeTimer);
  if (!path) { btn.textContent = '开始安装'; hint.textContent = '请选择安装位置'; return; }
  pathProbeTimer = setTimeout(async () => {
    try {
      const detected = JSON.parse(await pywebview.api.check_path(path));
      existingInstall = detected || null;
      if (detected) {
        chosenGpu = !!detected.gpu;
        chosenModel = detected.model || '320n';
        highlight();
        modelHighlight();
        btn.textContent = '开始更新';
        hint.textContent = '检测到已安装版本 ' + (detected.version || '未知') +
          '：增量更新只替换程序文件，保留运行环境、模型与输出图片';
      } else {
        btn.textContent = '开始安装';
        hint.textContent = '';
      }
    } catch (err) {
      /* 探测失败保持当前文案 */
    }
  }, 400);
}
function highlight() {
  document.getElementById('btnGpu').style.borderColor =
    chosenGpu === true ? '#7c3aed' : '#2b426b';
  document.getElementById('btnGpu').style.background =
    chosenGpu === true ? '#241a4d' : '#16233f';
  document.getElementById('btnCpu').style.borderColor =
    chosenGpu === false ? '#7c3aed' : '#2b426b';
  document.getElementById('btnCpu').style.background =
    chosenGpu === false ? '#241a4d' : '#16233f';
}
let chosenModel = '320n';
const MODEL_DESC = {
  '320n': '320n 轻量版：即装即用、推理速度快；特写姿势（如口交）可能漏检，后续可随时升级。',
  '640m': '640m 增强版：检出明显更强（特写姿势显著改善）；需额外下载约 100 MB 模型文件' +
          '（GitHub 直连，网络不佳会自动降级为 320n），推理速度慢 2-3 倍。'
};
function modelHighlight() {
  document.getElementById('btn320').style.borderColor =
    chosenModel === '320n' ? '#2563eb' : '#2b426b';
  document.getElementById('btn320').style.background =
    chosenModel === '320n' ? '#16233f' : '#16233f';
  document.getElementById('btn640').style.borderColor =
    chosenModel === '640m' ? '#2563eb' : '#2b426b';
  document.getElementById('btn640').style.background =
    chosenModel === '640m' ? '#16233f' : '#16233f';
  document.getElementById('modelDesc').textContent = MODEL_DESC[chosenModel] || '';
}
function pickDir() {
  pywebview.api.choose_dir().then((p) => {
    if (p) document.getElementById('installPath').value = p;
  });
}
function samePath(a, b) {
  return (a || '').toLowerCase().replace(/[\\/]+$/, '') ===
    (b || '').toLowerCase().replace(/[\\/]+$/, '');
}

/** 与已安装版本对比，返回改动列表；null 表示按全新安装处理 */
function collectChanges() {
  const path = document.getElementById('installPath').value.trim();
  if (!existingInstall || !samePath(path, existingInstall.path)) return null;
  const changes = [];
  if (chosenGpu !== existingInstall.gpu) {
    changes.push('显卡模式：' + (existingInstall.gpu ? 'NVIDIA GPU 加速' : '仅 CPU') +
      ' → ' + (chosenGpu ? 'NVIDIA GPU 加速' : '仅 CPU'));
  }
  if (chosenModel !== existingInstall.model) {
    let line = '检测模型：' + existingInstall.model + ' → ' + chosenModel;
    if (chosenModel === '640m') line += '（将释放/下载模型文件）';
    changes.push(line);
  }
  return changes;
}

function doInstall() {
  const path = document.getElementById('installPath').value.trim();
  document.getElementById('btnInstall').disabled = true;
  document.getElementById('btnGpu').disabled = true;
  document.getElementById('btnCpu').disabled = true;
  document.getElementById('btn320').disabled = true;
  document.getElementById('btn640').disabled = true;
  const shortcut = document.getElementById('chkShortcut').checked;
  const runAfter = document.getElementById('chkRun').checked;
  pywebview.api.start_install(chosenGpu, path, shortcut, runAfter, chosenModel);
}

function beginInstall() {
  const path = document.getElementById('installPath').value.trim();
  if (!path) { alert('请选择安装位置'); return; }
  if (chosenGpu === null) { alert('请选择显卡模式'); return; }
  const changes = collectChanges();
  if (changes && changes.length > 0) {
    // 与旧版本相比改动了模式或模型：先让用户确认再替换
    const list = document.getElementById('confirmChanges');
    list.textContent = '';
    changes.forEach((text) => {
      const li = document.createElement('li');
      li.textContent = text;
      list.appendChild(li);
    });
    document.getElementById('confirmModal').classList.remove('hidden');
    return;
  }
  doInstall();
}
window.addEventListener('pywebviewready', async () => {
  const info = JSON.parse(await pywebview.api.env_check());
  document.getElementById('installPath').value = info.default_path;
  renderEnv(info);
  modelHighlight();
  document.getElementById('installPath').addEventListener('input', refreshInstallMode);
  document.getElementById('btnGpu').onclick = () => { chosenGpu = true; highlight(); };
  document.getElementById('btnCpu').onclick = () => { chosenGpu = false; highlight(); };
  document.getElementById('btn320').onclick = () => { chosenModel = '320n'; modelHighlight(); };
  document.getElementById('btn640').onclick = () => { chosenModel = '640m'; modelHighlight(); };
  document.getElementById('btnInstall').onclick = beginInstall;
  document.getElementById('btnConfirmYes').onclick = () => {
    document.getElementById('confirmModal').classList.add('hidden');
    doInstall();
  };
  document.getElementById('btnConfirmNo').onclick = () => {
    document.getElementById('confirmModal').classList.add('hidden');
  };
});
</script></body></html>"""


def _dress_titlebar(delay: float = 0.4) -> None:
    """把安装向导的标题栏染成深色主题色（与桌面端一致；Win11 22H2+）。"""
    title = "NSFW Mask 安装向导"

    def run() -> None:
        try:
            u32 = ctypes.windll.user32
            dwm = ctypes.windll.dwmapi
            hwnd = 0
            for _ in range(12):
                time.sleep(delay)
                hwnd = u32.FindWindowW(None, title)
                if hwnd:
                    break
            if not hwnd:
                return

            def setv(attr: int, val: int) -> None:
                v = ctypes.c_int(val)
                dwm.DwmSetWindowAttribute(ctypes.c_void_p(hwnd), attr, ctypes.byref(v), 4)

            # 安装向导页固定深色 —— 标题栏用系统深色模式（原生绘制，
            # 无自定义颜色，避免 Win11 25H2 的窗口外缘描边）
            setv(20, 1)
            while True:
                time.sleep(2.0)
                setv(20, 1)
        except Exception:
            pass

    threading.Thread(target=run, daemon=True).start()


def _wait_pid(pid: int, timeout: float = 150.0) -> None:
    """被桌面端自更新拉起时，等待旧进程退出（文件句柄释放）后再替换文件。"""
    if os.name != "nt" or pid <= 0:
        return
    try:
        import ctypes

        k32 = ctypes.windll.kernel32
        SYNCHRONIZE = 0x00100000
        handle = k32.OpenProcess(SYNCHRONIZE, False, int(pid))
        if not handle:
            return
        try:
            deadline = time.time() + timeout
            while time.time() < deadline:
                if k32.WaitForSingleObject(handle, 200) == 0:
                    break
        finally:
            k32.CloseHandle(handle)
        time.sleep(0.5)   # 留出句柄收尾时间
    except Exception:
        pass


def main() -> None:
    webview.create_window(
        "NSFW Mask 安装向导",
        html=PAGE,
        js_api=Api(),
        width=780,
        height=680,
        min_size=(660, 560),
        background_color="#0f172a",
    )
    _dress_titlebar()

    def _polish() -> None:
        # native 此时可能还是 None（窗口未创建完）：延迟设置顶层窗口底色
        def _apply() -> None:
            time.sleep(1.2)
            try:
                import clr

                clr.AddReference("System.Drawing")
                clr.AddReference("System.Windows.Forms")
                from System.Drawing import Color
                import System.Windows.Forms as WF

                dark = Color.FromArgb(0x13, 0x1C, 0x31)
                view = webview.windows[0].native   # BrowserForm（顶层窗口）
                if view is not None:
                    view.BackColor = dark
                    try:
                        view.Padding = WF.Padding(0)
                    except Exception:
                        pass
            except Exception:
                pass

        threading.Thread(target=_apply, daemon=True).start()

    webview.start(func=_polish, private_mode=False)


if __name__ == "__main__":
    if AUTO:  # 无人值守自测/自更新：--auto gpu|cpu --root DIR [--model 640m|320n] [--no-shortcut] [--no-run] [--wait-pid PID]
        gpu = "gpu" in sys.argv
        shortcut = "--no-shortcut" not in sys.argv
        run_after = "--no-run" not in sys.argv
        model = "640m" if "--model" in sys.argv and "640m" in sys.argv else "320n"
        if "--wait-pid" in sys.argv:
            try:
                wait_pid = int(sys.argv[sys.argv.index("--wait-pid") + 1])
            except Exception:
                wait_pid = 0
            _wait_pid(wait_pid)
        print(f"[auto] target={TARGET} gpu={gpu} model={model}")
        _run_install(gpu, TARGET, shortcut, run_after, model)
        sys.exit(0)
    main()
