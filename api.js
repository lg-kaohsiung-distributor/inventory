/* 尚合雅庫存（測試版）共用：後端網址與讀寫 */
window.API_URL = 'https://script.google.com/macros/s/AKfycbyEOMXwiNpFS5KuKna1Y3R9561BfoHe-Inp-IUwjKwnyUt9GK0VBtwa-eEq3Bq4OxuNeA/exec';
window.inv = (function () {
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function get(params) {
    if (!window.API_URL) return Promise.reject(new Error('尚未接上後端'));
    params = Object.assign({}, params); if (key()) params.k = key();
    var q = Object.keys(params).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
    return fetch(window.API_URL + (q ? '?' + q : '')).then(function (r) { return r.json(); });
  }
  function post(obj) {
    if (!window.API_URL) return Promise.reject(new Error('尚未接上後端'));
    return fetch(window.API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(Object.assign({ k: key() }, obj)) }).then(function (r) { return r.json(); });
  }
  /* 測試密碼：網址帶 ?k=… 或輸入一次，之後記在這台裝置 */
  try { var m = /[?&]k=([^&#]+)/.exec(location.search); if (m) { localStorage.setItem('inv-k', decodeURIComponent(m[1])); history.replaceState(null, '', location.pathname + location.search.replace(/([?&])k=[^&#]*&?/, '$1').replace(/[?&]$/, '') + location.hash); } } catch (e) {}
  function key() { try { return localStorage.getItem('inv-k') || ''; } catch (e) { return ''; } }
  function setKey(v) { try { localStorage.setItem('inv-k', v); } catch (e) {} }
  function who() { try { return localStorage.getItem('inv-who') || ''; } catch (e) { return ''; } }
  function setWho(v) { try { localStorage.setItem('inv-who', v); } catch (e) {} }
  return { esc: esc, get: get, post: post, who: who, setWho: setWho, setKey: setKey };
})();
