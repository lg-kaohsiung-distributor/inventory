/**
 * 尚合雅 庫存系統（測試版）後端 — Apps Script ＋ Google 試算表
 * 只放測試資料；正式資料前要加登入（同分潤系統）。
 *
 * 分頁：商品、異動、預訂單、訂單對照、Health
 * 讀：GET  ?a=state | ?a=lookup&code=… | ?a=order&no=…
 * 寫：POST text/plain JSON {a:'move'|'reserve'|'cancel'|'ocr', …, test?:true}
 */

var SHEET_NAME = '尚合雅 庫存系統（測試）';
var TABS = {
  '商品': ['型號', '品名', '類別', '安全庫存'],
  '異動': ['時間', '類型', '型號', '數量', '序號', '訂單號', '預訂單號', '操作人', '備註'],
  '預訂單': ['預訂單號', '建立時間', '型號', '數量', '客戶', '訂單號', '狀態', '更新時間', '操作人'],
  '訂單對照': ['訂單編號', '型號', '業務', '狀態'],
  'Health': ['日期', '請求', '寫入', '錯誤']
};
var TYPES_MOVE = ['進貨', '退貨', '銷貨', '盤點調整'];

/* ---------- 純函式（可在本機測試） ---------- */

function calcStock(products, moves, resvs) {
  var m = {};
  products.forEach(function (p) {
    m[p.model] = { model: p.model, name: p.name, cat: p.cat, safe: Number(p.safe) || 0, on: 0, rs: 0, serials: [] };
  });
  moves.forEach(function (x) {
    var r = m[x.model]; if (!r) return;
    var q = Number(x.qty) || 0;
    if (x.type === '進貨' || x.type === '退貨') { r.on += q; if (x.serial) r.serials.push(String(x.serial)); }
    else if (x.type === '銷貨') { r.on -= q; if (x.serial) { var i = r.serials.indexOf(String(x.serial)); if (i > -1) r.serials.splice(i, 1); } }
    else if (x.type === '盤點調整') r.on += q;
  });
  resvs.forEach(function (x) { if (x.status === '保留中' && m[x.model]) m[x.model].rs += Number(x.qty) || 0; });
  return Object.keys(m).map(function (k) { var r = m[k]; r.av = r.on - r.rs; r.low = r.av <= r.safe; return r; });
}

function findSerial(stock, serial) {
  serial = String(serial).toUpperCase();
  for (var i = 0; i < stock.length; i++) if (stock[i].serials.map(String).map(function (s) { return s.toUpperCase(); }).indexOf(serial) > -1) return stock[i];
  return null;
}

/* 條碼可能是序號，也可能是型號（含 .後綴） */
function lookupCode(stock, code) {
  code = String(code || '').trim().toUpperCase();
  if (!code) return null;
  var s = findSerial(stock, code);
  if (s) return { kind: 'serial', model: s.model, name: s.name, serial: code, inStock: true };
  for (var i = 0; i < stock.length; i++) {
    var md = String(stock[i].model).toUpperCase();
    if (code === md || code.split('.')[0] === md.split('.')[0]) return { kind: 'model', model: stock[i].model, name: stock[i].name };
  }
  if (/^[0-9A-Z]{12}$/.test(code)) return { kind: 'newSerial', serial: code };
  return null;
}

/* 檢查一筆異動能不能做，回傳錯誤訊息或 null */
function checkMove(stock, resvs, p) {
  if (TYPES_MOVE.indexOf(p.type) < 0) return '類型不對';
  var r = stock.filter(function (x) { return x.model === p.model; })[0];
  if (!r) return '查不到型號 ' + p.model;
  var q = Number(p.qty);
  if (p.type === '盤點調整') { if (!q || Math.abs(q) > 999) return '調整數量要是 −999 到 999 的非 0 整數'; if (r.on + q < 0) return '調整後現有會小於 0'; return null; }
  if (!(q >= 1 && q <= 999 && Math.floor(q) === q)) return '數量要是 1 到 999 的整數';
  if (p.serial && q !== 1) return '有序號時數量只能是 1';
  if ((p.type === '進貨' || p.type === '退貨') && p.serial && findSerial(stock, p.serial)) return '序號 ' + p.serial + ' 已經在庫，不能重複入庫';
  if (p.type === '銷貨') {
    if (r.on < q) return '現有只有 ' + r.on + ' 台，不能出貨 ' + q + ' 台';
    if (p.serial) { var s = findSerial(stock, p.serial); if (!s || s.model !== p.model) return '序號 ' + p.serial + ' 不在這個型號的庫存裡'; }
    if (p.resv) {
      var v = resvs.filter(function (x) { return x.id === p.resv; })[0];
      if (!v) return '查不到預訂單 ' + p.resv;
      if (v.status !== '保留中') return '預訂單 ' + p.resv + ' 狀態是「' + v.status + '」';
      if (v.model !== p.model) return '預訂單的型號是 ' + v.model;
      if (q > v.qty) return '預訂單只有 ' + v.qty + ' 台';
    } else if (r.av < q) return '可賣只有 ' + r.av + ' 台（其餘已被預訂），請選對應的預訂單出貨';
  }
  return null;
}

function checkReserve(stock, p) {
  var r = stock.filter(function (x) { return x.model === p.model; })[0];
  if (!r) return '查不到型號 ' + p.model;
  var q = Number(p.qty);
  if (!(q >= 1 && q <= 99 && Math.floor(q) === q)) return '數量要是 1 到 99 的整數';
  if (r.av < q) return '可賣只有 ' + r.av + ' 台，預訂會超賣';
  return null;
}

/* OCR 文字 → 訂單號／合約號；數字段常見錯字自動修正 */
var FIX = { O: '0', D: '0', Q: '0', I: '1', L: '1', '|': '1', Z: '2', S: '5', B: '8', G: '6' };
function extractNos(text) {
  var t = String(text || '').toUpperCase().replace(/[\s\-_:：]/g, '');
  function grab(prefix) {
    var out = [];
    var re = new RegExp(prefix + '[0-9ODQIL|ZSBG]{13}', 'g'), m;
    while ((m = re.exec(t))) {
      var fixed = prefix + m[0].slice(2).replace(/[ODQIL|ZSBG]/g, function (c) { return FIX[c]; });
      if (/^[A-Z]{2}\d{13}$/.test(fixed) && out.indexOf(fixed) < 0) out.push(fixed);
    }
    return out;
  }
  return { orders: grab('OR'), contracts: grab('CT') };
}

function clean(v, max) {
  v = String(v == null ? '' : v).slice(0, max || 100).replace(/[\u0000-\u001f]/g, ' ');
  return /^[=+\-@]/.test(v) ? "'" + v : v;
}

function nextId(prefix, existing, now) {
  var d = Utilities_fmt(now, 'yyMMdd');
  var n = existing.filter(function (x) { return String(x).indexOf(prefix + d) === 0; }).length + 1;
  return prefix + d + ('00' + n).slice(-3);
}
function Utilities_fmt(d, f) {
  if (typeof Utilities !== 'undefined') return Utilities.formatDate(d, 'Asia/Taipei', f);
  var p = function (x) { return ('0' + x).slice(-2); };
  return f === 'yyMMdd' ? String(d.getFullYear()).slice(2) + p(d.getMonth() + 1) + p(d.getDate()) : d.toISOString();
}

if (typeof module !== 'undefined') module.exports = { calcStock: calcStock, lookupCode: lookupCode, checkMove: checkMove, checkReserve: checkReserve, extractNos: extractNos, clean: clean, nextId: nextId };

/* ---------- 試算表讀寫 ---------- */

function ss_() {
  var id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActive();
}
function rows_(tab) {
  var sh = ss_().getSheetByName(tab), v = sh.getDataRange().getValues();
  return v.slice(1).filter(function (r) { return r.join('') !== ''; });
}
function readAll_() {
  var products = rows_('商品').map(function (r) { return { model: String(r[0]), name: r[1], cat: r[2], safe: r[3] }; });
  var moves = rows_('異動').map(function (r) { return { t: r[0], type: r[1], model: String(r[2]), qty: r[3], serial: String(r[4] || ''), order: r[5], resv: r[6], who: r[7], note: r[8] }; });
  var resvs = rows_('預訂單').map(function (r) { return { id: String(r[0]), t: r[1], model: String(r[2]), qty: Number(r[3]), cust: r[4], order: r[5], status: r[6], u: r[7], who: r[8] }; });
  return { products: products, moves: moves, resvs: resvs, stock: calcStock(products, moves, resvs) };
}
function fmt_(d) { return d instanceof Date ? Utilities.formatDate(d, 'Asia/Taipei', 'MM/dd HH:mm') : String(d || ''); }
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function health_(kind) {
  try {
    var sh = ss_().getSheetByName('Health'), day = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
    var last = sh.getLastRow(), row;
    if (last > 1 && sh.getRange(last, 1).getDisplayValue() === day) row = last;
    else { sh.appendRow([day, 0, 0, 0]); row = sh.getLastRow(); }
    var col = { req: 2, write: 3, err: 4 }[kind];
    var c = sh.getRange(row, col); c.setValue((Number(c.getValue()) || 0) + 1);
  } catch (e) {}
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  try {
    health_('req');
    var d = readAll_();
    if (p.a === 'lookup') return out_({ ok: true, hit: lookupCode(d.stock, p.code) });
    if (p.a === 'order') {
      var no = String(p.no || '').toUpperCase();
      var o = rows_('訂單對照').filter(function (r) { return String(r[0]).toUpperCase() === no; })[0];
      return out_({ ok: true, order: o ? { no: o[0], model: String(o[1]), sales: o[2], state: o[3] } : null });
    }
    var today = Utilities.formatDate(new Date(), 'Asia/Taipei', 'MM/dd');
    var cnt = { 進貨: 0, 退貨: 0, 銷貨: 0, 預訂: 0 };
    d.moves.forEach(function (x) { if (fmt_(x.t).indexOf(today) === 0 && cnt[x.type] != null) cnt[x.type] += Number(x.qty) || 0; });
    d.resvs.forEach(function (x) { if (fmt_(x.t).indexOf(today) === 0) cnt['預訂'] += x.qty; });
    return out_({
      ok: true,
      stock: d.stock.map(function (r) { return { model: r.model, name: r.name, cat: r.cat, safe: r.safe, on: r.on, rs: r.rs, av: r.av, low: r.low, serials: r.serials.slice(-50) }; }),
      resvs: d.resvs.filter(function (x) { return x.status === '保留中'; }).map(function (x) { return { id: x.id, t: fmt_(x.t), model: x.model, qty: x.qty, cust: x.cust, order: x.order }; }),
      log: d.moves.slice(-40).reverse().map(function (x) { return { t: fmt_(x.t), type: x.type, model: x.model, qty: x.qty, serial: x.serial, order: x.order, resv: x.resv, who: x.who }; }),
      today: cnt
    });
  } catch (err) { health_('err'); return out_({ ok: false, msg: String(err) }); }
}

function doPost(e) {
  var p;
  try { p = JSON.parse(e.postData.contents); } catch (x) { return out_({ ok: false, msg: '格式錯誤' }); }
  if (p.hp) return out_({ ok: true });
  if (p.a === 'ocr') return out_(ocr_(p));
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return out_({ ok: false, msg: '系統忙碌，請再按一次' });
  try {
    health_('req');
    var d = readAll_(), now = new Date(), who = clean(p.who || '測試人員', 20);
    if (p.a === 'move') {
      var q = { type: String(p.type), model: String(p.model), qty: Number(p.qty), serial: String(p.serial || '').toUpperCase().trim(), resv: String(p.resv || ''), order: String(p.order || '').toUpperCase() };
      var err = checkMove(d.stock, d.resvs, q);
      if (err) return out_({ ok: false, msg: err });
      if (p.test) return out_({ ok: true, test: true });
      ss_().getSheetByName('異動').appendRow([now, q.type, q.model, q.qty, clean(q.serial, 20), clean(q.order, 20), clean(q.resv, 20), who, clean(p.note, 100)]);
      if (q.type === '銷貨' && q.resv) setResv_(q.resv, '已出貨', now);
      health_('write');
      return out_({ ok: true, msg: q.type + ' ' + q.model + ' ' + q.qty + ' 台' });
    }
    if (p.a === 'reserve') {
      var r = { model: String(p.model), qty: Number(p.qty) };
      var err2 = checkReserve(d.stock, r);
      if (err2) return out_({ ok: false, msg: err2 });
      if (p.test) return out_({ ok: true, test: true });
      var id = nextId('RS', d.resvs.map(function (x) { return x.id; }), now);
      ss_().getSheetByName('預訂單').appendRow([id, now, r.model, r.qty, clean(p.cust, 30), clean(String(p.order || '').toUpperCase(), 20), '保留中', now, who]);
      health_('write');
      return out_({ ok: true, id: id, msg: '已建立預訂單 ' + id });
    }
    if (p.a === 'cancel') {
      var v = d.resvs.filter(function (x) { return x.id === String(p.id); })[0];
      if (!v || v.status !== '保留中') return out_({ ok: false, msg: '這張預訂單不能取消' });
      if (p.test) return out_({ ok: true, test: true });
      setResv_(v.id, '已取消', now);
      health_('write');
      return out_({ ok: true, msg: '已取消 ' + v.id });
    }
    return out_({ ok: false, msg: '不認得的動作' });
  } catch (err3) { health_('err'); return out_({ ok: false, msg: String(err3) }); }
  finally { lock.releaseLock(); }
}

function setResv_(id, status, now) {
  var sh = ss_().getSheetByName('預訂單'), v = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
  for (var i = 1; i < v.length; i++) if (String(v[i][0]) === id) { sh.getRange(i + 1, 7, 1, 2).setValues([[status, now]]); return; }
}

/* 截圖 → Google 文件（自動文字辨識）→ 抓單號 → 刪檔 */
function ocr_(p) {
  try {
    if (!p.data || String(p.data).length > 6000000) return { ok: false, msg: '圖片太大或沒有圖片' };
    var mime = /^image\/(png|jpeg|webp|gif)$/.test(p.mime) ? p.mime : 'image/jpeg';
    var bytes = Utilities.base64Decode(String(p.data).replace(/^data:[^,]+,/, ''));
    var boundary = 'xxinvxx', meta = JSON.stringify({ name: 'ocr_' + Date.now(), mimeType: 'application/vnd.google-apps.document' });
    var body = Utilities.newBlob('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta + '\r\n--' + boundary + '\r\nContent-Type: ' + mime + '\r\n\r\n').getBytes()
      .concat(bytes).concat(Utilities.newBlob('\r\n--' + boundary + '--').getBytes());
    var res = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
      method: 'post', contentType: 'multipart/related; boundary=' + boundary, payload: body,
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true
    });
    if (res.getResponseCode() >= 300) return { ok: false, msg: '辨識服務錯誤 ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 300) };
    var fid = JSON.parse(res.getContentText()).id;
    var text = DocumentApp.openById(fid).getBody().getText();
    DriveApp.getFileById(fid).setTrashed(true);
    var nos = extractNos(text), order = null;
    if (nos.orders.length) {
      var o = rows_('訂單對照').filter(function (r) { return String(r[0]).toUpperCase() === nos.orders[0]; })[0];
      if (o) order = { no: o[0], model: String(o[1]), sales: o[2], state: o[3] };
    }
    health_('req');
    return { ok: true, orders: nos.orders, contracts: nos.contracts, order: order, text: text.slice(0, 400) };
  } catch (err) { health_('err'); return { ok: false, msg: String(err) }; }
}

/* ---------- 第一次執行：建分頁＋測試資料 ---------- */
function setup() {
  var ss = SpreadsheetApp.getActive() || ss_();
  PropertiesService.getScriptProperties().setProperty('SHEET_ID', ss.getId());
  ss.rename(SHEET_NAME);
  ss.setSpreadsheetTimeZone('Asia/Taipei');
  Object.keys(TABS).forEach(function (t) {
    var sh = ss.getSheetByName(t) || ss.insertSheet(t);
    if (sh.getLastRow() === 0) { sh.appendRow(TABS[t]); sh.setFrozenRows(1); sh.getRange(1, 1, 1, TABS[t].length).setFontWeight('bold'); }
  });
  ss.getSheets().forEach(function (s) { if (!TABS[s.getName()] && ss.getSheets().length > 1) ss.deleteSheet(s); });
  if (rows_('商品').length === 0) {
    ss.getSheetByName('商品').getRange(2, 1, 5, 4).setValues([
      ['WD-S18NW.AEWBTST', '蒸氣變頻滾筒洗衣機（測試）', '洗衣機', 2],
      ['LS-41DDHST.AC2GTT1', 'WiFi 雙迴轉變頻空調（測試）', '空調', 2],
      ['WU525BS.ABKGTST', '廚下型淨水器（測試）', '淨水器', 1],
      ['AS101DBY0.ATT', '360° 空氣清淨機（測試）', '清淨機', 1],
      ['R723MB.ABMBTST', '蒸氣電子衣櫥（測試）', '衣櫥', 1]
    ]);
    var t0 = new Date();
    ss.getSheetByName('異動').getRange(2, 1, 5, 9).setValues([
      [t0, '進貨', 'WD-S18NW.AEWBTST', 6, '', '', '', '測試資料', '期初'],
      [t0, '進貨', 'LS-41DDHST.AC2GTT1', 4, '', '', '', '測試資料', '期初'],
      [t0, '進貨', 'WU525BS.ABKGTST', 1, 'T00WU0000001', '', '', '測試資料', '期初'],
      [t0, '進貨', 'AS101DBY0.ATT', 3, '', '', '', '測試資料', '期初'],
      [t0, '進貨', 'R723MB.ABMBTST', 2, '', '', '', '測試資料', '期初']
    ]);
    ss.getSheetByName('預訂單').getRange(2, 1, 2, 9).setValues([
      ['RS000000001', t0, 'WD-S18NW.AEWBTST', 2, '測試客戶 A', 'OR2612150400001', '保留中', t0, '測試資料'],
      ['RS000000002', t0, 'LS-41DDHST.AC2GTT1', 3, '測試客戶 B', 'OR2612150400002', '保留中', t0, '測試資料']
    ]);
    ss.getSheetByName('訂單對照').getRange(2, 1, 3, 4).setValues([
      ['OR2612150400001', 'WD-S18NW.AEWBTST', '測試業務 A', '待安裝'],
      ['OR2612150400002', 'LS-41DDHST.AC2GTT1', '測試業務 B', '已預約'],
      ['OR2612150400003', 'WU525BS.ABKGTST', '測試業務 A', '已完成']
    ]);
  }
  Logger.log('setup 完成：' + ss.getUrl());
}
