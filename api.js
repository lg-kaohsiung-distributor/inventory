/* 尚合雅庫存（測試版）共用：後端網址與讀寫 */
window.API_URL = '';
window.inv = (function () {
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function get(params) {
    if (!window.API_URL) return Promise.reject(new Error('尚未接上後端'));
    var q = Object.keys(params || {}).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
    return fetch(window.API_URL + (q ? '?' + q : '')).then(function (r) { return r.json(); });
  }
  function post(obj) {
    if (!window.API_URL) return Promise.reject(new Error('尚未接上後端'));
    return fetch(window.API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(obj) }).then(function (r) { return r.json(); });
  }
  function who() { try { return localStorage.getItem('inv-who') || ''; } catch (e) { return ''; } }
  function setWho(v) { try { localStorage.setItem('inv-who', v); } catch (e) {} }
  return { esc: esc, get: get, post: post, who: who, setWho: setWho };
})();
