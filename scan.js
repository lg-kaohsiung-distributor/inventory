/* 掃碼：讀條碼（zxing-wasm，放在 vendor/，不連外部網站）＋看懂條碼是型號還是序號 */
window.scanKit = (function () {
  var base = (document.currentScript && document.currentScript.src || '').replace(/[^/]*$/, '');
  if (window.ZXingWASM) ZXingWASM.prepareZXingModule({ overrides: { locateFile: function (p, pre) { return /\.wasm$/.test(p) ? (window.ZXING_WASM_URL || base + 'vendor/zxing_reader.wasm') : pre + p; } } });

  function up(v) { return String(v == null ? '' : v).toUpperCase().trim(); }
  function norm(v) { return up(v).replace(/[^0-9A-Z]/g, ''); }
  function serialKey(s) { var m = /^(\d{3})[A-Z*]{4}([0-9A-Z]{5})$/.exec(up(s)); return m ? m[1] + m[2] : up(s); }
  function sameSerial(a, b) { a = up(a); b = up(b); return a === b || ((a.indexOf('*') > -1 || b.indexOf('*') > -1) && serialKey(a) === serialKey(b)); }
  function isEan(s) {
    if (!/^(\d{8}|\d{12,13})$/.test(s)) return false;
    var d = s.split('').map(Number), c = d.pop(), t = 0;
    d.reverse().forEach(function (x, i) { t += x * (i % 2 ? 1 : 3); });
    return (10 - t % 10) % 10 === c;
  }
  var LG = /^\d{3}[A-Z]{4}[0-9A-Z]{5}$/;

  function byCode(ps, c) { return ps.filter(function (p) { return (p.codes || []).indexOf(c) > -1; })[0]; }
  function byModel(ps, c) {
    var n = norm(c); if (n.length < 5) return null;
    return ps.filter(function (p) { return norm(p.model) === n; })[0] || ps.filter(function (p) { return norm(p.model.split('.')[0]) === norm(c.split('.')[0]); })[0];
  }
  function bySerial(ps, s) { return ps.filter(function (p) { return (p.serials || []).some(function (x) { return up(x) === s; }); })[0]; }

  /* 一個條碼 → {model} {serial} {ean}(沒看過的商品條碼) {newModel}(沒看過的型號) 的組合；看不懂回 null */
  function parse(raw, ps) {
    var c = up(raw).replace(/^(S\/?N(O\.?)?|製造號碼)\s*[:：.]\s*/, ''), p, m;
    if (!c || /:\/\//.test(c) || !/^[\x20-\x7e]+$/.test(c)) return null;
    if ((p = byCode(ps, c)) || (p = byModel(ps, c))) return { model: p.model };
    if ((p = bySerial(ps, c))) return { model: p.model, serial: c, lg: LG.test(c), inStock: true };   /* 已登記的序號，什麼格式都認 */
    if (/^\d{3}[A-Z]-[0-9A-Z]{4,6}-\d{4}$/.test(c)) return { serial: c, lg: false };               /* 東元電視 604T-65QU1-0102 */
    m = /^([0-9A-Z][0-9A-Z.\-_\/]{2,38})[;,|\s]+([0-9A-Z]{6,25})$/.exec(c);         /* YDC-FR50;67UC08058 */
    if (m) { p = byCode(ps, m[1]) || byModel(ps, m[1]); return p ? { model: p.model, serial: m[2] } : { newModel: m[1], serial: m[2] }; }
    if (isEan(c)) return { ean: c };
    m = /^(\d{5})(\d{3})([0-9A-Z]{5})R\d{6}$/.exec(c);                             /* LG 內部條碼：商品 5 碼＋製造號碼頭 3 尾 5 */
    if (m) {
      p = ps.filter(function (x) { return (x.codes || []).some(function (k) { return /^8806\d{9}$/.test(k) && k.slice(7, 12) === m[1]; }); }); p = p.length === 1 ? p[0] : null;   /* 5 碼撞號就不猜 */
      var o = { serial: m[2] + '****' + m[3], lg: true }; if (p) o.model = p.model; return o;
    }
    if (/^[0-9A-Z*]{6,25}$/.test(c) && /\d/.test(c)) {
      return { serial: c, lg: LG.test(c) };
    }
    if (/^[0-9A-Z]{2,}-[0-9A-Z.\-]{3,30}$/.test(c) && /\d/.test(c)) return { newModel: c };
    return null;
  }

  /* 同一個畫面看到的多個條碼 → 一台 */
  function merge(raws, ps) {
    var u = {}, list = raws.map(function (r) { return parse(r, ps); }).filter(Boolean);
    list.forEach(function (x) { if (x.model && !u.model) u.model = x.model; if (x.ean) u.ean = x.ean; if (x.newModel) u.newModel = x.newModel; });
    var pd = ps.filter(function (p) { return p.model === u.model; })[0];
    var lgOnly = (pd && (pd.codes || []).some(function (k) { return k.indexOf('8806') === 0; })) || (u.ean || '').indexOf('8806') === 0;
    var sn = list.filter(function (x) { return x.serial && (x.lg || !lgOnly || raws.length === 1); });
    sn.sort(function (a, b) { return (b.lg ? 2 : 0) - (a.lg ? 2 : 0) + (a.serial.indexOf('*') > -1 ? 1 : 0) - (b.serial.indexOf('*') > -1 ? 1 : 0); });
    if (sn[0]) u.serial = sn[0].serial;
    if (u.model) { delete u.ean; delete u.newModel; }
    return u;
  }

  var OPT = { formats: ['Code128', 'EAN13', 'EAN8', 'UPCA', 'UPCE', 'Code39', 'QRCode', 'DataMatrix'], tryHarder: true, tryRotate: true, maxNumberOfSymbols: 12 };
  function read(img) {
    if (!window.ZXingWASM) return Promise.reject(new Error('讀條碼的元件沒有載入，請重新整理'));
    return ZXingWASM.readBarcodes(img, OPT).then(function (a) { return a.filter(function (r) { return r.isValid !== false && r.text; }).map(function (r) { return r.text.trim(); }); });
  }

  /* 照片：先看整張，讀不齊再放大、切塊重讀 */
  function readPhoto(file, done) {
    return new Promise(function (ok, no) {
      var im = new Image(); im.onload = function () { ok(im); }; im.onerror = function () { no(new Error('這個檔案不是圖片')); }; im.src = URL.createObjectURL(file);
    }).then(function (im) {
      URL.revokeObjectURL(im.src);
      var k = Math.min(1, 2000 / Math.max(im.width, im.height)), W = im.width * k, H = im.height * k, jobs = [], seen = {};
      [[1, 1], [1, 2], [2, 2], [2, 3]].forEach(function (s) {
        var n = s[0], z = s[1], w = W / n, h = H / n;
        for (var a = 0; a < 2 * n - 1; a++) for (var b = 0; b < 2 * n - 1; b++) jobs.push([a * w / 2, b * h / 2, w, h, z]);
      });
      var cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
      function step(i) {
        var got = Object.keys(seen);
        if (i >= jobs.length || (got.length && done(got))) return got;
        var j = jobs[i], z = Math.min(j[4], 3200 / Math.max(j[2], j[3])); cv.width = Math.round(j[2] * z); cv.height = Math.round(j[3] * z);
        cx.imageSmoothingQuality = 'high';
        cx.drawImage(im, j[0] / k, j[1] / k, j[2] / k, j[3] / k, 0, 0, cv.width, cv.height);
        return read(cx.getImageData(0, 0, cv.width, cv.height)).then(function (r) { r.forEach(function (t) { seen[t] = 1; }); return new Promise(function (f) { setTimeout(f, 0); }).then(function () { return step(i + 1); }); });
      }
      return step(0);
    });
  }

  /* 相機：同一個條碼 2 秒內看到兩次才算數，避免誤讀 */
  var cam = null;
  function start(video, onCodes) {
    stop();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return Promise.reject(new Error('這個瀏覽器不能開相機'));
    var me = cam = { on: true, seen: {} };
    return navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } }).then(function (st) {
      if (!me.on) { st.getTracks().forEach(function (t) { t.stop(); }); return {}; }
      me.st = st; video.srcObject = st; video.setAttribute('playsinline', ''); video.muted = true;
      var tr = st.getVideoTracks()[0], cap = tr.getCapabilities ? tr.getCapabilities() : {};
      if (cap.focusMode && cap.focusMode.indexOf('continuous') > -1) tr.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(function () {});
      var cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
      function tick() {
        if (!me.on) return;
        var w = video.videoWidth, h = video.videoHeight;
        if (!w || video.paused) return setTimeout(tick, 150);
        var k = Math.min(1, 1600 / Math.max(w, h)); cv.width = w * k; cv.height = h * k; cx.drawImage(video, 0, 0, cv.width, cv.height);
        read(cx.getImageData(0, 0, cv.width, cv.height)).then(function (r) {
          var now = Date.now(), good = r.filter(function (t) { var p = me.seen[t]; me.seen[t] = now; return p && now - p < 2000; });
          if (me.on && good.length) onCodes(good);
        }).catch(function () {}).then(function () { setTimeout(tick, 90); });
      }
      return video.play().then(function () { tick(); return { torch: cap.torch ? function (v) { return tr.applyConstraints({ advanced: [{ torch: v }] }); } : null }; });
    }).catch(function (e) { if (cam === me) stop(); throw e; });
  }
  function stop() { if (cam) { cam.on = false; if (cam.st) cam.st.getTracks().forEach(function (t) { t.stop(); }); cam = null; } }

  var ac;
  function beep(good) {
    if (navigator.vibrate) navigator.vibrate(good ? 60 : [60, 60, 60]);
    try { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); var o = ac.createOscillator(), g = ac.createGain(); o.frequency.value = good ? 1200 : 320; g.gain.value = .12; o.connect(g); g.connect(ac.destination); o.start(); o.stop(ac.currentTime + (good ? .09 : .22)); } catch (e) {}
  }
  return { parse: parse, merge: merge, sameSerial: sameSerial, isEan: isEan, readPhoto: readPhoto, start: start, stop: stop, beep: beep, up: up };
})();
