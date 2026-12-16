"""NSFW Mask - desktop window entry (pywebview shell, native titlebar).

Window opens instantly with a loading page; the FastAPI backend (heavy
imports) is brought up in a background thread and the window switches to the
app once it is ready. Uses the native system titlebar.

Closing the window terminates the process immediately (os._exit) so the
single-instance lock is released at once and the app can be relaunched
right away.

Launched via venv pythonw (no console): see NSFW-Mask.exe bootstrap.
"""
from __future__ import annotations

import ctypes
import json
import os
import socket
import sys
import threading
import time
import webbrowser

ROOT = os.path.dirname(os.path.abspath(__file__))
os.chdir(ROOT)
sys.path.insert(0, ROOT)

# 无边框窗口使用自实现的“最大化到工作区”（避免 WinForms 无边框最大化盖住任务栏）
_CUSTOM_MAXIMIZED = False

# 系统代理可能拦截 127.0.0.1 导致窗口白屏 —— WebView2 强制直连本地服务
os.environ.setdefault("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--no-proxy-server")

# 男性检出增强：候选下限与男性门槛降到检测下限，救回极低分检出。
# 代价是误检增多 —— 界面灵敏度档位与手动涂抹可补救；已用
# setdefault，用户显式设置的同名变量优先。
os.environ.setdefault("NSFW_DETECTOR_SCORE_FLOOR", "0.05")
os.environ.setdefault("NSFW_MG_THRESHOLD", "0.05")

# ViT 分类器首次运行需从 HuggingFace 下载约 340 MB —— 国内直连通常失败，
# 与 start.bat 保持一致默认走镜像（用户可用环境变量覆盖）。
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")


# pythonw（无控制台）下 sys.stdout/stderr 是 None，或从 GUI 启动器继承到
# 无效句柄 —— 后端导入期的 print 会让进程静默崩溃。
# 探测可写性，不可写一律重定向到日志文件。
# 注意：替换物必须是"普通文件对象"——pythonnet 会把 .NET Console 桥接到
# Python 流，自定义包装类可能引发 WebView2 宿主崩溃（实测）。
def _safe_streams() -> None:
    log_dir = os.path.join(ROOT, "data")
    os.makedirs(log_dir, exist_ok=True)
    log_stream = open(os.path.join(log_dir, "desktop.log"), "a", encoding="utf-8", buffering=1)

    for name in ("stdout", "stderr"):
        stream = getattr(sys, name, None)
        usable = False
        try:
            if stream is not None:
                stream.write("")
                stream.flush()
                usable = True
        except Exception:
            usable = False
        if not usable:
            setattr(sys, name, log_stream)


_safe_streams()


def _activate_existing_window() -> bool:
    """找到已运行实例的主窗口并置前（已最小化则还原）。

    第二次双击启动时调用：代替旧版的"已在运行"弹窗 —— 直接把用户
    带回已经打开的那个窗口。窗口标题由 create_window 固定为 "NSFW Mask"。

    Windows 有前台锁：后台进程的 SetForegroundWindow 可能被拒绝。
    按 常规 → SwitchToThisWindow → AttachThreadInput 三级尝试，
    仍失败则闪任务栏提示（FlashWindowEx）。
    """
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    found: list[int] = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
    def _enum_cb(hwnd, _lparam):
        length = user32.GetWindowTextLengthW(hwnd)
        if length > 0:
            buf = ctypes.create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, buf, length + 1)
            if buf.value.startswith("NSFW Mask"):
                found.append(hwnd)
        return True

    try:
        user32.EnumWindows(_enum_cb, 0)
    except Exception:
        return False
    if not found:
        return False
    hwnd = found[0]

    try:
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
        user32.ShowWindow(hwnd, 5)      # SW_SHOW
        user32.SetForegroundWindow(hwnd)
        user32.BringWindowToTop(hwnd)

        # 一级：未抢到前台 → SwitchToThisWindow（无视前台锁的常用 API）
        if user32.GetForegroundWindow() != hwnd:
            try:
                user32.SwitchToThisWindow(hwnd, True)
            except Exception:
                pass

        # 二级：仍未抢到 → 附加到当前前台线程再置前
        if user32.GetForegroundWindow() != hwnd:
            fg = user32.GetForegroundWindow()
            if fg:
                tid_self = kernel32.GetCurrentThreadId()
                tid_fg = user32.GetWindowThreadProcessId(fg, None)
                if tid_fg and tid_fg != tid_self:
                    user32.AttachThreadInput(tid_self, tid_fg, True)
                    try:
                        user32.SetForegroundWindow(hwnd)
                    finally:
                        user32.AttachThreadInput(tid_self, tid_fg, False)

        # 兜底：闪任务栏（至少让用户注意到窗口在哪）
        if user32.GetForegroundWindow() != hwnd:
            class FLASHWINFO(ctypes.Structure):
                _fields_ = [
                    ("cbSize", ctypes.c_uint),
                    ("hwnd", ctypes.c_void_p),
                    ("dwFlags", ctypes.c_uint),
                    ("uCount", ctypes.c_uint),
                    ("dwTimeout", ctypes.c_uint),
                ]

            fi = FLASHWINFO(ctypes.sizeof(FLASHWINFO), hwnd, 0x3, 3, 0)  # FLASHW_ALL
            user32.FlashWindowEx(ctypes.byref(fi))
        return True
    except Exception:
        return False


def _single_instance() -> None:
    """Windows 命名互斥体：已有实例在跑时，把它的窗口调到前台并退出本实例。"""
    if sys.platform != "win32":
        return
    ctypes.windll.kernel32.CreateMutexW(None, False, "NSFW-Mask-Desktop-SingleInstance")
    if ctypes.windll.kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
        if not _activate_existing_window():
            # 窗口还没出现（对方仍在加载中）或找不到：简短提示后退出
            ctypes.windll.user32.MessageBoxW(
                0, "NSFW Mask 已经在运行（请查看任务栏窗口）。", "NSFW Mask", 0x40
            )
        sys.exit(0)


_single_instance()

LOADING_HTML = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
  html, body { margin:0; padding:0; height:100%; overflow:hidden; }
  body { display:flex; flex-direction:column;
         background:#0a0f1a; color:#e9effa;
         font-family:"Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
  .winbar { height:34px; flex:none; display:flex; align-items:stretch;
            background:#0b1220; border-bottom:1px solid #1f2c44; user-select:none; }
  .wdrag { flex:1; display:flex; align-items:center; padding:0 12px;
           font-size:12px; font-weight:600; letter-spacing:.02em; color:#93a4bf; }
  .wbtns { display:flex; }
  .wbtns button { width:44px; height:100%; border:0; background:transparent;
                  color:#93a4bf; font-size:12px; cursor:pointer; }
  .wbtns button:hover { background:#182338; color:#e9effa; }
  .wbtns button.wclose:hover { background:#e5484d; color:#fff; }
  .load-body { flex:1; display:flex; flex-direction:column;
               align-items:center; justify-content:center; gap:16px; }
  .logo { display:grid; grid-template-columns:repeat(3, 12px); gap:3px; }
  .logo i { width:12px; height:12px; border-radius:3px; animation:pulse 1.4s infinite; }
  .logo i:nth-child(1){ background:#38bdf8; animation-delay:0s }
  .logo i:nth-child(2){ background:#22d3ee; animation-delay:.08s }
  .logo i:nth-child(3){ background:#2dd4bf; animation-delay:.16s }
  .logo i:nth-child(4){ background:#6366f1; animation-delay:.24s }
  .logo i:nth-child(5){ background:#fb923c; animation-delay:.32s }
  .logo i:nth-child(6){ background:#8b5cf6; animation-delay:.40s }
  .logo i:nth-child(7){ background:#a78bfa; animation-delay:.48s }
  .logo i:nth-child(8){ background:#818cf8; animation-delay:.56s }
  .logo i:nth-child(9){ background:#60a5fa; animation-delay:.64s }
  @keyframes pulse { 0%,100%{opacity:.3} 50%{opacity:1} }
  h1 { font-size:22px; font-weight:800; letter-spacing:-.01em; margin:0; }
  h1 span { font-family: ui-monospace, Consolas, monospace; font-weight:500;
            color:#93a4bf; font-size:10px; letter-spacing:.04em; margin-left:8px; }
  p { color:#93a4bf; font-size:12px; margin:0; }
  @media (prefers-color-scheme: light) {
    body { background:#eef3fa; color:#152238; }
    .winbar { background:#f4f8fd; border-bottom-color:#dbe5f1; }
    .wdrag, .wbtns button, h1 span, p { color:#546a8c; }
    .wbtns button:hover { background:#e9f0f9; color:#152238; }
  }
</style></head><body>
  <div class="winbar">
    <div class="wdrag" id="wdrag">NSFW Mask</div>
    <div class="wbtns">
      <button type="button" onclick="winMin()" aria-label="minimize">&#8211;</button>
      <button type="button" onclick="winMax()" aria-label="maximize">&#9633;</button>
      <button type="button" class="wclose" onclick="winClose()" aria-label="close">&#10005;</button>
    </div>
  </div>
  <div class="load-body">
    <div class="logo"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>
    <h1>NSFW Mask<span>by yumng</span></h1>
    <p>正在启动，首次运行约需 1 分钟，请稍候…</p>
  </div>
<script>
  function _api(){ return window.pywebview && window.pywebview.api; }
  function winMin(){ var a=_api(); if(a && a.minimize_window) a.minimize_window(); }
  function winMax(){ var a=_api(); if(a && a.toggle_maximize_window) a.toggle_maximize_window(); }
  function winClose(){ var a=_api(); if(a && a.close_window) a.close_window(); }
  (function(){
    var d=document.getElementById('wdrag'), drag=null;
    d.addEventListener('pointerdown', function(e){
      if(e.button!==0) return;
      d.setPointerCapture(e.pointerId);
      drag={offX:e.screenX-e.clientX, offY:e.screenY-e.clientY};
      e.preventDefault();
    });
    window.addEventListener('pointermove', function(e){
      if(!drag) return;
      var x=e.screenX-drag.offX, y=e.screenY-drag.offY;
      if(window.pywebview && window.pywebview._jsApiCallback){
        window.pywebview._jsApiCallback('pywebviewMoveWindow', [x,y], 'move');
      } else { var a=_api(); if(a && a.move_window) a.move_window(x,y); }
    });
    window.addEventListener('pointerup', function(){ drag=null; });
    window.addEventListener('pointercancel', function(){ drag=null; });
    d.addEventListener('dblclick', winMax);
  })();
</script>
</body></html>"""


def find_port(start: int = 8000, tries: int = 20) -> int:
    for port in range(start, start + tries):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    return start


def wait_ready(port: int, timeout: float = 300.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.25):
                return True
        except OSError:
            time.sleep(0.2)
    return False


def _set_window_icon(window) -> None:
    """把窗口/任务栏图标换成 app.ico。

    任务栏图标跟随窗口进程（pythonw 显示 Python 图标），pywebview 无直接 API。
    通过 pythonnet 设置 Form.Icon —— 必须经 form.Invoke 封送到 UI 线程执行
    （直接跨线程赋值会破坏 WebView2 稳定性，实测）。失败静默，不影响功能。
    """
    ico = os.path.join(ROOT, "app.ico")
    if not os.path.exists(ico):
        return

    def try_set(tries: int = 0) -> None:
        form = None
        try:
            form = getattr(window, "native", None)
        except Exception:
            form = None
        if form is None:
            if tries < 60:  # native Form 在窗口创建后才出现，轮询等待
                threading.Timer(0.5, try_set, args=(tries + 1,)).start()
            return

        def _apply():
            try:
                import clr

                clr.AddReference("System.Drawing")
                from System.Drawing import Icon

                form.Icon = Icon(ico)
                form.ShowIcon = True
                print("[desktop] window icon set from app.ico")
            except Exception as exc:
                print(f"[desktop] set icon error: {exc}")

        try:
            from System import Action

            form.Invoke(Action(_apply))  # 封送到 UI 线程执行
        except Exception as exc:
            print(f"[desktop] icon invoke failed: {exc}")

    threading.Thread(target=try_set, daemon=True).start()


WINDOW_STATE_FILE = os.path.join(ROOT, "data", "window_state.json")


def _load_window_pos() -> tuple[int, int] | None:
    """读取上次关闭时的窗口位置（pywebview 逻辑坐标）。

    注意：这里必须与 create_window(x=, y=) 使用同一坐标系（逻辑像素）。
    屏幕缩放 150% 时 Win32 物理坐标是逻辑坐标的 1.5 倍，混用会导致重启
    后位置偏移 —— 统一走 pywebview 的 window.x / window.y 即可对称。
    """
    try:
        with open(WINDOW_STATE_FILE, encoding="utf-8") as f:
            state = json.load(f)
        x, y = int(state["x"]), int(state["y"])
    except Exception:
        return None
    # 宽松校验：明显越界（例如改过分辩率/拔掉外接屏）就不恢复
    if not (-4000 <= x <= 12000 and -4000 <= y <= 12000):
        return None
    return x, y


def _save_window_pos(window) -> None:
    """窗口关闭前记录位置（data/window_state.json，安装更新时该目录保留）。"""
    try:
        if _CUSTOM_MAXIMIZED:
            return              # 自实现最大化状态下不覆盖上次的正常位置
        hwnd = _main_hwnd()
        if hwnd:
            u32 = ctypes.windll.user32
            if u32.IsZoomed(hwnd) or u32.IsIconic(hwnd):
                return          # 最大化/最小化状态下不覆盖上次的正常位置
    except Exception:
        pass
    try:
        pos = (int(window.x), int(window.y))
    except Exception:
        return
    try:
        os.makedirs(os.path.dirname(WINDOW_STATE_FILE), exist_ok=True)
        with open(WINDOW_STATE_FILE, "w", encoding="utf-8") as f:
            json.dump({"x": pos[0], "y": pos[1]}, f)
    except Exception:
        pass


def _system_ui_lang() -> str:
    """系统界面语言 → zh / ja / en（其他语言一律 en）。"""
    try:
        langid = int(ctypes.windll.kernel32.GetUserDefaultUILanguage())
    except Exception:
        return "en"
    primary = langid & 0x3FF
    if primary == 0x04:      # 中文（简/繁）
        return "zh"
    if primary == 0x11:      # 日语
        return "ja"
    return "en"


def _system_is_light() -> bool:
    """读取系统"应用主题"：True = 浅色模式。失败时按深色处理。"""
    try:
        import winreg

        key = winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        )
        try:
            val, _ = winreg.QueryValueEx(key, "AppsUseLightTheme")
            return bool(val)
        finally:
            key.Close()
    except Exception:
        return False


def _theme_colors() -> tuple[int, int]:
    """返回 (窗口底色的 COLORREF, 系统主题是否深色)。

    浅色主题 #F4F7FB，深色主题 #131C31（COLORREF = 0x00BBGGRR）。
    """
    if _system_is_light():
        return 0x00FBF7F4, 0          # #F4F7FB
    return 0x00311C13, 1              # #131C31


def _dress_titlebar(delay: float = 0.4) -> None:
    """标题栏跟随系统深浅色（不再自定义颜色）。

    之前用 DWMWA_CAPTION_COLOR 把标题栏染成主题蓝，但 Win11 25H2 会在
    窗口最外缘画一圈压不掉的系统描边（就是用户看到的"白边"，且该版本
    DWMWA_BORDER_COLOR 实测不生效）。改为让系统按深浅色模式原生绘制
    标题栏（深色=深灰、浅色=白），配合页面主题自动跟随 —— 无白边。
    """
    title = "NSFW Mask"

    def run() -> None:
        try:
            u32 = ctypes.windll.user32
            dwm = ctypes.windll.dwmapi
            hwnd = 0
            for _ in range(12):          # 等窗口创建出来，最多约 5 秒
                time.sleep(delay)
                hwnd = u32.FindWindowW(None, title)
                if hwnd:
                    break
            if not hwnd:
                return

            def apply() -> None:
                # 20 = DWMWA_USE_IMMERSIVE_DARK_MODE：1 深色标题栏 / 0 浅色
                _, dark = _theme_colors()
                v = ctypes.c_int(1 if dark else 0)
                dwm.DwmSetWindowAttribute(ctypes.c_void_p(hwnd), 20, ctypes.byref(v), 4)
                # 清掉之前版本可能残留的自定义色，恢复系统绘制
                for attr, val in ((35, 0xFFFFFFFF), (36, 0xFFFFFFFF), (34, 0xFFFFFFFF)):
                    v2 = ctypes.c_int(val)
                    dwm.DwmSetWindowAttribute(ctypes.c_void_p(hwnd), attr, ctypes.byref(v2), 4)

            apply()
            # 系统切换深浅色时同步标题栏
            while True:
                time.sleep(2.0)
                apply()
        except Exception:
            pass

    threading.Thread(target=run, daemon=True).start()


def _main_hwnd() -> int:
    """当前主窗口句柄（标题固定为 NSFW Mask，单实例保证唯一）。"""
    try:
        return int(ctypes.windll.user32.FindWindowW(None, "NSFW Mask"))
    except Exception:
        return 0


class ShellBridge:
    """暴露给前端 window.pywebview.api 的桌面壳桥：窗口控制 / 外链 / 主题底色。

    前后端同一进程，方法在 pywebview 的 js_api 线程执行；涉及 WinForms 的
    调用都经由 pywebview 自身的 Window 方法封送到 UI 线程。
    """

    def __init__(self) -> None:
        # 注意：属性必须以下划线开头——pywebview 的 js_api 反射（get_functions）
        # 会递归遍历所有公开的非可调用属性；公开持有 Window 会钻进整个 WebView2
        # 对象图，导致 js_api 初始化极慢甚至卡在加载页。
        self._shell_window = None
        self._maximized = False
        self._normal_rect: tuple[int, int, int, int] | None = None

    @staticmethod
    def _get_rect(hwnd: int):
        u32 = ctypes.windll.user32

        class RECT(ctypes.Structure):
            _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                        ("right", ctypes.c_long), ("bottom", ctypes.c_long)]

        r = RECT()
        if not u32.GetWindowRect(hwnd, ctypes.byref(r)):
            return None
        return int(r.left), int(r.top), int(r.right - r.left), int(r.bottom - r.top)

    @staticmethod
    def _work_area(hwnd: int):
        """当前显示器的工作区（物理像素，排除任务栏）。"""
        u32 = ctypes.windll.user32

        class RECT(ctypes.Structure):
            _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                        ("right", ctypes.c_long), ("bottom", ctypes.c_long)]

        class MONITORINFO(ctypes.Structure):
            _fields_ = [("cbSize", ctypes.c_ulong), ("rcMonitor", RECT),
                        ("rcWork", RECT), ("dwFlags", ctypes.c_ulong)]

        hmon = u32.MonitorFromWindow(hwnd, 2)  # MONITOR_DEFAULTTONEAREST
        if not hmon:
            return None
        mi = MONITORINFO()
        mi.cbSize = ctypes.sizeof(MONITORINFO)
        if not u32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
            return None
        w = mi.rcWork
        return int(w.left), int(w.top), int(w.right - w.left), int(w.bottom - w.top)

    @staticmethod
    def _set_window_rect(hwnd: int, left: int, top: int, width: int, height: int) -> None:
        ctypes.windll.user32.SetWindowPos(
            hwnd, 0, int(left), int(top), int(width), int(height),
            0x0004 | 0x0010,  # SWP_NOZORDER | SWP_NOACTIVATE
        )

    def _win(self):
        if self._shell_window is not None:
            return self._shell_window
        try:
            import webview

            return webview.windows[0] if webview.windows else None
        except Exception:
            return None

    def get_window_state(self):
        w = self._win()
        state = {"maximized": False, "x": 0, "y": 0, "width": 0, "height": 0}
        if w is None:
            return state
        state["maximized"] = bool(self._maximized)
        try:
            hwnd = _main_hwnd()
            if hwnd and ctypes.windll.user32.IsZoomed(hwnd):
                state["maximized"] = True
        except Exception:
            pass
        try:
            state["x"] = int(w.x)
            state["y"] = int(w.y)
            state["width"] = int(w.width)
            state["height"] = int(w.height)
        except Exception:
            pass
        return state

    def minimize_window(self):
        w = self._win()
        if w is None:
            return False
        try:
            w.minimize()
            return True
        except Exception:
            return False

    def toggle_maximize_window(self):
        global _CUSTOM_MAXIMIZED
        if self._maximized:
            return self.restore_window()
        w = self._win()
        hwnd = _main_hwnd()
        if w is None or not hwnd:
            return self.get_window_state()
        try:
            rect = self._get_rect(hwnd)
            work = self._work_area(hwnd)
            if rect and work:
                self._normal_rect = rect
                self._set_window_rect(hwnd, work[0], work[1], work[2], work[3])
                self._maximized = True
                _CUSTOM_MAXIMIZED = True
                time.sleep(0.08)
        except Exception:
            pass
        return self.get_window_state()

    def restore_window(self):
        global _CUSTOM_MAXIMIZED
        hwnd = _main_hwnd()
        w = self._win()
        if w is None or not hwnd:
            return self.get_window_state()
        try:
            if self._maximized and self._normal_rect:
                l, t, wd, ht = self._normal_rect
                self._set_window_rect(hwnd, l, t, wd, ht)
            elif ctypes.windll.user32.IsZoomed(hwnd):
                w.restore()
            self._maximized = False
            _CUSTOM_MAXIMIZED = False
            time.sleep(0.08)
        except Exception:
            pass
        return self.get_window_state()

    def move_window(self, x, y):
        w = self._win()
        if w is None:
            return False
        try:
            w.move(int(round(float(x))), int(round(float(y))))
            return True
        except Exception:
            return False

    def resize_window(self, width, height, from_left: bool = False, from_top: bool = False):
        """按逻辑像素改窗口大小；拖左/上边时对应固定右/下边（锚点不动）。"""
        w = self._win()
        if w is None:
            return {"error": True}
        try:
            from webview.window import FixPoint

            fp = FixPoint.NORTH | FixPoint.WEST
            if from_left:
                fp |= FixPoint.EAST
            if from_top:
                fp |= FixPoint.SOUTH
            w.resize(int(round(float(width))), int(round(float(height))), fp)
            return self.get_window_state()
        except Exception:
            return {"error": True}

    def close_window(self):
        w = self._win()
        if w is None:
            return False
        try:
            if not _CUSTOM_MAXIMIZED:
                _save_window_pos(w)
        except Exception:
            pass
        try:
            w.destroy()
            return True
        except Exception:
            return False

    def open_github(self):
        try:
            webbrowser.open("https://github.com/yumng666/NSFW-Mask", new=2)
            return True
        except Exception:
            return False

    def set_window_theme(self, dark: bool):
        """同步无边框窗口的底色（窗口缩放瞬间露出的背景色与页面一致）。"""
        try:
            import clr

            clr.AddReference("System.Drawing")
            from System.Drawing import Color
            from System import Action

            w = self._win()
            form = getattr(w, "native", None) if w is not None else None
            if form is None:
                return False
            color = Color.FromArgb(0x0A, 0x0F, 0x1A) if dark else Color.FromArgb(0xEE, 0xF3, 0xFA)

            def _apply():
                try:
                    form.BackColor = color
                except Exception:
                    pass

            try:
                form.Invoke(Action(_apply))
            except Exception:
                _apply()
            return True
        except Exception:
            return False


def main() -> None:
    import webview  # 轻量导入；重型的 backend 留到后台线程

    storage_dir = os.path.join(ROOT, "data", "webview")
    os.makedirs(storage_dir, exist_ok=True)

    # 无边框窗口 + 页面内自制标题栏（拖动/缩放/最小化/最大化/关闭由 ShellBridge 提供）
    saved_pos = _load_window_pos()
    bridge = ShellBridge()
    window = webview.create_window(
        "NSFW Mask",
        html=LOADING_HTML,
        width=1280,
        height=860,
        min_size=(960, 640),
        frameless=True,
        easy_drag=False,
        js_api=bridge,
        background_color="#eef3fa" if _system_is_light() else "#0a0f1a",
        **({"x": saved_pos[0], "y": saved_pos[1]} if saved_pos else {}),
    )
    bridge._shell_window = window

    def backend() -> None:
        try:
            import uvicorn

            from backend.app import app

            port = find_port()
            config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
            server = uvicorn.Server(config)
            threading.Thread(target=server.run, daemon=True).start()
            if wait_ready(port):
                # 带 cache-bust：绕过 WebView2 可能残留的旧页面缓存
                window.load_url(f"http://127.0.0.1:{port}/?v={int(time.time())}&lang={_system_ui_lang()}")
                # 页面已可操作：后台预热模型（640m 检测器 + ViT 分类器 + SAM，
                # 共约 800MB）—— 用户还在选图时加载完，首次处理无需等待。
                def _warmup() -> None:
                    try:
                        from backend.app import _load_engines_sync

                        print("[NSFW Mask] 后台预热模型…", flush=True)
                        _load_engines_sync()
                        print("[NSFW Mask] 预热完成。", flush=True)
                    except Exception as exc:
                        print(f"[NSFW Mask] 预热失败（首次处理时将重试）: {exc}", flush=True)

                threading.Thread(target=_warmup, daemon=True).start()
            else:
                window.load_html(
                    '<body style="background:#0a0f1a;color:#f87171;display:flex;'
                    'height:100vh;align-items:center;justify-content:center;'
                    'font-family:sans-serif">后端启动失败，请重启程序</body>'
                )
        except Exception:
            import traceback

            print(traceback.format_exc())

    def _start_backend() -> None:
        # （窗口位置由 events.closing 直接读取 window.x/y 保存）
        # 注意：start 回调触发时 window.native 可能还没挂上（None），
        # 需要等窗口创建完成后再设置背景/布局。
        def _polish_window() -> None:
            time.sleep(1.5)
            try:
                import clr

                clr.AddReference("System.Drawing")
                clr.AddReference("System.Windows.Forms")
                from System.Drawing import Color
                import System.Windows.Forms as WF

                view = webview.windows[0].native   # BrowserForm（顶层窗口）
                print(f"[desktop] native={type(view).__name__}", flush=True)
                if view is None:
                    return
                try:
                    view.Padding = WF.Padding(0)
                except Exception:
                    pass
                light = _system_is_light()
                bg = Color.FromArgb(0xEE, 0xF3, 0xFA) if light else Color.FromArgb(0x0A, 0x0F, 0x1A)
                try:
                    view.BackColor = bg
                    print(f"[desktop] form_bg={view.BackColor}", flush=True)
                except Exception as exc:
                    print(f"[desktop] backdrop set failed: {exc!r}", flush=True)
            except Exception as exc:
                print(f"[desktop] polish failed: {exc!r}", flush=True)

        threading.Thread(target=_polish_window, daemon=True).start()
        # 后端线程在 GUI 就绪后再起：避免 .NET/clr（winforms）初始化与
        # torch CUDA DLL 加载并发，偶发 "System.Windows.Forms 未找到" 崩溃
        threading.Thread(target=backend, daemon=True).start()

    _set_window_icon(window)

    # 窗口位置记忆：移动时记到内存，关闭前落盘
    def _on_closing(*_args: object) -> None:
        _save_window_pos(window)

    try:
        window.events.closing += _on_closing
    except Exception:
        pass

    # private_mode=False + 固定 storage 目录：localStorage（API Key 等）跨启动保留
    webview.start(private_mode=False, storage_path=storage_dir, func=_start_backend)

    # 窗口已关闭：立即终止进程（含所有后台线程），不再等待 uvicorn 优雅退出 ——
    # 否则单实例锁迟迟不释放，用户马上重开会被"已经在运行"挡住。
    print("[desktop] window closed - exit now")
    sys.stdout.flush()
    os._exit(0)


if __name__ == "__main__":
    main()
