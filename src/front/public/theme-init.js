/*
 * Sets the colour theme before the first paint, so a light-theme user never sees a dark flash.
 * An external file on purpose: the CSP (script-src 'self') blocks inline scripts. Keep it tiny and
 * in step with ThemeService (storage key, modes, colours).
 */
(function () {
    var theme = 'dark';
    try {
        var saved = localStorage.getItem('mg.theme.v1');
        if (saved === 'dark' || saved === 'light') {
            theme = saved;
        } else if (window.matchMedia && !window.matchMedia('(prefers-color-scheme: dark)').matches) {
            theme = 'light';
        }
    } catch (e) {
        /* storage blocked: system default below */
        if (window.matchMedia && !window.matchMedia('(prefers-color-scheme: dark)').matches) {
            theme = 'light';
        }
    }
    var root = document.documentElement;
    root.setAttribute('data-theme', theme);
    var metas = { 'color-scheme': theme, 'theme-color': theme === 'light' ? '#ffffff' : '#0a090d' };
    for (var name in metas) {
        var el = document.querySelector('meta[name="' + name + '"]');
        if (el) {
            el.setAttribute('content', metas[name]);
        }
    }
})();
