// Aplica el tema guardado antes del primer pintado (archivo externo: compatible con CSP script-src 'self').
(function () {
  try {
    var t = localStorage.getItem('dp-theme');
    if (t !== 'light' && t !== 'dark') t = null;
    if (!t) t = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    document.documentElement.dataset.theme = t;
  } catch (e) {}
})();
