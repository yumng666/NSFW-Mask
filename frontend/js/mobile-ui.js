// 自定义下拉组件：把页面上所有原生 <select>（语言 / 打码规则 / 检测灵敏度 /
// 遮罩形状）替换为统一主题的下拉菜单。原 select 留在 DOM 中隐藏，值与 change
// 事件完全同步，app.js / i18n.js 无感知。桌面与手机端通用。
(function () {
  'use strict';

  var SELECTORS = ['#langSelect', '#ruleset', '#sensitivity', '#shapeMask'];
  var upgraded = [];

  function selectedText(select) {
    var opt = select.options[select.selectedIndex];
    return opt ? opt.textContent : '';
  }

  function closeAll(except) {
    upgraded.forEach(function (u) {
      if (u.wrapper !== except) {
        u.wrapper.classList.remove('open');
        u.btn.setAttribute('aria-expanded', 'false');
      }
    });
  }

  function upgrade(select) {
    var wrapper = document.createElement('div');
    wrapper.className = 'tree-select';

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tree-btn';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    var label = document.createElement('span');
    label.className = 'tree-label';
    label.textContent = selectedText(select);
    var caret = document.createElement('span');
    caret.className = 'caret';
    caret.setAttribute('aria-hidden', 'true');
    btn.appendChild(label);
    btn.appendChild(caret);

    var panel = document.createElement('div');
    panel.className = 'tree-panel';
    panel.setAttribute('role', 'listbox');
    if (select.id) {
      panel.id = select.id + 'Menu';
      btn.setAttribute('aria-controls', panel.id);
    }

    function rebuild() {
      panel.textContent = '';
      Array.prototype.forEach.call(select.options, function (opt) {
        var item = document.createElement('button');
        item.type = 'button';
        item.className = 'tree-opt' + (opt.selected ? ' active' : '');
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', opt.selected ? 'true' : 'false');
        item.textContent = opt.textContent;
        item.addEventListener('click', function (e) {
          e.stopPropagation();
          if (select.value !== opt.value) {
            select.value = opt.value;
            select.dispatchEvent(new Event('change', { bubbles: true }));
          }
          label.textContent = selectedText(select);
          closeAll(null);
          btn.focus();
        });
        panel.appendChild(item);
      });
    }

    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      var willOpen = !wrapper.classList.contains('open');
      closeAll(wrapper);
      if (willOpen) {
        rebuild(); // 展开前重建，保证高亮与当前值/语言一致
        wrapper.classList.add('open');
        btn.setAttribute('aria-expanded', 'true');
      } else {
        wrapper.classList.remove('open');
        btn.setAttribute('aria-expanded', 'false');
      }
    });
    btn.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!wrapper.classList.contains('open')) btn.click();
      }
    });

    select.addEventListener('change', function () {
      label.textContent = selectedText(select);
    });

    // 点 label 文字也能展开下拉
    var lab = select.id ? document.querySelector('label[for="' + select.id + '"]') : null;
    if (lab) {
      lab.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (!wrapper.classList.contains('open')) btn.click();
        else closeAll(null);
      });
    }

    select.style.display = 'none';
    select.parentNode.insertBefore(wrapper, select);
    wrapper.appendChild(btn);
    wrapper.appendChild(select);
    wrapper.appendChild(panel);

    upgraded.push({ select: select, wrapper: wrapper, btn: btn, label: label, panel: panel, rebuild: rebuild });
  }

  /** 模型加载横幅：仅 App 内启用（桌面版服务就绪后才打开页面，无需轮询）。 */
  function pollModelReady() {
    if (!window.AndroidSaver) return; // 桌面浏览器：/api/health 没有 models_ready，横幅会永远挂着
    if (document.getElementById('model-bar')) return;
    var bar = document.createElement('div');
    bar.id = 'model-bar';
    bar.textContent = '模型加载中，首次启动需拷贝约 380MB，请稍候…';
    document.body.insertBefore(bar, document.body.firstChild);
    var t = setInterval(function () {
      fetch('/api/health').then(function (r) { return r.json(); }).then(function (d) {
        if (d && d.models_ready) {
          bar.remove();
          clearInterval(t);
        } else if (d && d.error) {
          bar.textContent = '模型加载失败：' + d.error;
          clearInterval(t);
        }
      }).catch(function () { /* 服务未起，继续等 */ });
    }, 500);
  }

  function init() {
    SELECTORS.forEach(function (sel) {
      var el = document.querySelector(sel);
      if (el && !upgraded.some(function (u) { return u.select === el; })) upgrade(el);
    });
    document.addEventListener('click', function () { closeAll(null); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeAll(null);
    });
    document.addEventListener('i18n:changed', function () {
      upgraded.forEach(function (u) {
        u.label.textContent = selectedText(u.select);
        if (u.wrapper.classList.contains('open')) u.rebuild();
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
  pollModelReady();
})();
