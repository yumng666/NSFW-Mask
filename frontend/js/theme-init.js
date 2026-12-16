/* 首屏渲染前应用主题，避免深浅色闪烁：优先已保存选择，其次跟随系统。
   独立外部脚本：页面 CSP 只允许 script-src 'self'，不能用内联脚本。 */
(function () {
  try {
    var t = localStorage.getItem('nsfw_theme_v1');
    if (t !== 'dark' && t !== 'light') {
      t = (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark';
    }
    document.documentElement.setAttribute('data-theme', t);
  } catch (e) {}
})();
