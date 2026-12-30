/**
 * 尚合雅 庫存系統（測試版）後端 — Apps Script ＋ Google 試算表
 * 只放測試資料；正式資料前要加登入（同分潤系統）。
 *
 * 分頁：商品、異動、預訂單、訂單對照、Health
 * 讀：GET  ?a=state | ?a=lookup&code=… | ?a=order&no=…
 * 寫：POST text/plain JSON {a:'move'|'batch'|'count'|'void'|'product'|'bind'|'note'|'import'|'reserve'|'cancel'|'ocr', …, test?:true}
 *
 * 1229 版：整批進出貨（batch）、作廢（void）、新增／修改商品（product）、條碼對應（bind）。
 * 部署後第一次有人開網頁時，會自動補上新欄位與 6 個範例商品（upgrade_），不用另外執行 setup。
 */

var SHEET_NAME = '尚合雅 庫存系統（測試）';
var TABS = {
  '商品': ['型號', '品名', '類別', '安全庫存', '條碼', '備註', '過去進出'],
  '異動': ['時間', '類型', '型號', '數量', '序號', '訂單號', '預訂單號', '操作人', '備註', '批次', '狀態', '原因', '對象'],
  '預訂單': ['預訂單號', '建立時間', '型號', '數量', '客戶', '訂單號', '狀態', '更新時間', '操作人'],
  '訂單對照': ['訂單編號', '型號', '業務', '狀態'],
  'Health': ['日期', '請求', '寫入', '錯誤']
};
var TYPES_MOVE = ['進貨', '退貨', '銷貨', '盤點調整'];

/* ---------- 純函式（可在本機測試） ---------- */

/* 過去進出：「20261203-2 20261110+1」（日期、進貨為 +、出貨為 -），由客戶庫存表帶入；之後的由異動接著算 */
function pastMoves_(s) {
  var out = [], re = /(\d{8})([+-])(\d+)/g, x;
  while ((x = re.exec(String(s || '')))) out.push({ d: Number(x[1]), out: x[2] === '-' ? Number(x[3]) : 0 });
  return out;
}
/* 單位：配件算「個」，其他算「台」，混在一起算「件」 */
function unit_(x) { return /^配件耗材/.test(String(x && x.cat || '')) ? '個' : '台'; }
function units_(stock, models) {
  var u = {}; stock.forEach(function (x) { if (models.indexOf(x.model) > -1) u[unit_(x)] = 1; });
  u = Object.keys(u); return u.length > 1 ? '件' : u[0] || '台';
}
function ymd_(t) { return Number(day_(t).replace(/-/g, '')) || 0; }

function calcStock(products, moves, resvs, now) {
  var from = ymd_(new Date(+(now || new Date()) - 90 * 864e5));
  var m = {};
  products.forEach(function (p) {
    m[p.model] = { model: p.model, name: p.name, cat: p.cat, safe: Number(p.safe) || 0, codes: p.codes || [], note: p.note || '', on: 0, rs: 0, serials: [], o90: 0, last: 0 };
    pastMoves_(p.past).forEach(function (x) { var r = m[p.model]; if (x.d > r.last) r.last = x.d; if (x.d > from) r.o90 += x.out; });
  });
  moves.forEach(function (x) {
    var r = m[x.model]; if (!r || x.state === '作廢') return;
    var q = Number(x.qty) || 0, dy = x.batch === 'opening' ? 0 : ymd_(x.t);
    if (dy > r.last) r.last = dy;
    if (x.type === '銷貨' && dy > from) r.o90 += q;
    if (x.type === '進貨' || x.type === '退貨') { r.on += q; if (x.serial) r.serials.push(String(x.serial)); }
    else if (x.type === '銷貨') { r.on -= q; if (x.serial) { var i = r.serials.indexOf(String(x.serial)); if (i > -1) r.serials.splice(i, 1); } }
    else if (x.type === '盤點調整') { r.on += q; if (q > 0 && x.serial) r.serials.push(String(x.serial)); if (q < 0 && x.serial) { var j = r.serials.indexOf(String(x.serial)); if (j > -1) r.serials.splice(j, 1); } }
  });
  resvs.forEach(function (x) { if (x.status === '保留中' && m[x.model]) m[x.model].rs += Number(x.qty) || 0; });
  return Object.keys(m).map(function (k) { var r = m[k]; r.av = r.on - r.rs; r.low = r.safe > 0 && r.av < r.safe; return r; });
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

/* ---------- 整批進出貨 ---------- */

var TYPES_BATCH = ['進貨', '退貨', '銷貨'];
function up_(v) { return String(v == null ? '' : v).toUpperCase().trim(); }

/* LG 箱上的內部條碼只含製造號碼的前 3 碼與後 5 碼，存成 605****63990；同型號比對時視為同一台 */
function serialKey(s) {
  var m = /^(\d{3})[A-Z*]{4}([0-9A-Z]{5})$/.exec(up_(s));
  return m ? m[1] + m[2] : up_(s);
}
function sameSerial(a, b) {
  a = up_(a); b = up_(b);
  return a === b || ((a.indexOf('*') > -1 || b.indexOf('*') > -1) && serialKey(a) === serialKey(b));
}
function stockSerial(r, serial) {
  for (var i = 0; i < r.serials.length; i++) if (sameSerial(r.serials[i], serial)) return String(r.serials[i]);
  return '';
}

/* 檢查整批，有任何一筆不行就整批不寫。回傳 {errors:[{model,serial,msg}], rows:[{model,qty,serial}]} */
function checkBatch(stock, resvs, p) {
  var errors = [], rows = [], byModel = {}, need = {}, loose = {};
  function bad(it, msg) { errors.push({ model: it ? String(it.model || '') : '', serial: it ? up_(it.serial) : '', msg: msg }); }
  if (TYPES_BATCH.indexOf(p.type) < 0) { bad(null, '類型不對'); return { errors: errors, rows: [] }; }
  var items = p.items;
  if (!items || !items.length) { bad(null, '清單是空的'); return { errors: errors, rows: [] }; }
  if (items.length > 200) { bad(null, '一次最多 200 筆，請分批'); return { errors: errors, rows: [] }; }
  stock.forEach(function (r) { byModel[r.model] = r; });
  var out = p.type === '銷貨';
  items.forEach(function (it) {
    var r = byModel[String(it.model)], q = Number(it.qty), sn = up_(it.serial);
    if (!r) return bad(it, '查不到型號 ' + it.model);
    if (!(q >= 1 && q <= 999 && Math.floor(q) === q)) return bad(it, '數量要是 1 到 999 的整數');
    if (sn && q !== 1) return bad(it, '有序號時數量只能是 1');
    if (sn && rows.some(function (x) { return x.serial && x.model === r.model && sameSerial(x.serial, sn); })) return bad(it, '序號 ' + sn + ' 在清單裡重複');
    if (sn && !out) {
      if (stockSerial(r, sn) || findSerial(stock, sn)) return bad(it, '序號 ' + sn + ' 已經在庫，不能重複入庫');
    }
    if (out) {
      need[r.model] = (need[r.model] || 0) + q;
      var hit = sn ? stockSerial(r, sn) : '';
      if (hit) sn = hit;
      else {
        var other = sn ? findSerial(stock, sn) : null;
        if (other) return bad(it, '序號 ' + sn + ' 登記在「' + other.name + '」，不是這個型號');
        loose[r.model] = (loose[r.model] || 0) + q;
      }
    }
    /* 原因、對象、單號、備註：每一台可以不同；沒有寫就用整批共用的 */
    var own = function (k) { return String((it[k] == null ? p[k] : it[k]) || '').trim(); }, why = own('why'), note = own('note');
    if (/^其他/.test(why) && !note) return bad(it, '原因選「其他」時，請在備註寫一下是什麼情況');
    if (it.note != null && p.note) note = [note, String(p.note)].filter(String).join('；');
    rows.push({ model: r.model, qty: q, serial: sn, why: why, to: own('to'), order: own('order'), note: note });
  });
  if (out) {
    var v = null;
    if (p.resv) {
      v = resvs.filter(function (x) { return x.id === String(p.resv); })[0];
      if (!v) bad(null, '查不到預訂單 ' + p.resv);
      else if (v.status !== '保留中') { bad(null, '預訂單 ' + p.resv + ' 狀態是「' + v.status + '」'); v = null; }
      else if (need[v.model] !== v.qty) bad({ model: v.model }, '預訂單是 ' + v.qty + ' ' + unit_(byModel[v.model]) + '，清單是 ' + (need[v.model] || 0) + ' ' + unit_(byModel[v.model]));
    }
    Object.keys(need).forEach(function (m) {
      var r = byModel[m], av = r.av + (v && v.model === m ? v.qty : 0), free = Math.max(0, r.on - r.serials.length);
      if (r.on < need[m]) bad({ model: m }, '現有只有 ' + r.on + ' ' + unit_(r) + '，不能出貨 ' + need[m] + ' ' + unit_(r));
      else if (av < need[m]) bad({ model: m }, '可賣只有 ' + av + ' ' + unit_(r) + '（另外 ' + (r.on - av) + ' ' + unit_(r) + '已被預訂）');
      else if ((loose[m] || 0) > free) bad({ model: m }, free ? '沒有登記序號的只有 ' + free + ' ' + unit_(r) + '，其他請掃序號或從在庫序號點選' : '這個型號在庫的每一台都有序號，請掃序號或從在庫序號點選');
    });
  }
  return { errors: errors, rows: rows };
}

/* 能不能作廢一批：拿掉這批之後，庫存不能變成不合理 */
function checkVoid(products, moves, resvs, batch) {
  var mine = moves.filter(function (x) { return x.batch && x.batch === batch; });
  if (batch === 'opening') return '期初數量不能作廢';
  if (!batch || !mine.length) return '找不到這筆紀錄';
  if (mine[0].state === '作廢') return '這筆已經作廢過了';
  var now = calcStock(products, moves, resvs), by = {};
  now.forEach(function (r) { by[r.model] = r; });
  var i, x, r;
  for (i = 0; i < mine.length; i++) {
    x = mine[i]; r = by[x.model];
    if (!r || !x.serial) continue;
    if (x.type === '銷貨' || (x.type === '盤點調整' && Number(x.qty) < 0)) { if (stockSerial(r, x.serial)) return '序號 ' + x.serial + ' 之後又入庫了，要先作廢那一筆'; }
    else if (!stockSerial(r, x.serial)) return '序號 ' + x.serial + ' 已經不在庫，要先作廢後面那一筆';
  }
  var id = mine[0].type === '銷貨' ? String(mine[0].resv || '') : '';
  var after = calcStock(products, moves.filter(function (m) { return m.batch !== batch; }),
    resvs.map(function (v) { return v.id === id && v.status === '已出貨' ? { id: v.id, model: v.model, qty: v.qty, status: '保留中' } : v; }));
  for (i = 0; i < after.length; i++) {
    r = after[i];
    var was = by[r.model];
    if (r.on === was.on && r.av === was.av) continue;
    if (r.on < 0 || r.on < r.serials.length) return '「' + r.name + '」已經出貨一部分，作廢後數量會不對，請改用盤點調整';
    if (r.av < 0) return '「' + r.name + '」有 ' + r.rs + ' ' + unit_(r) + '被預訂，作廢後會不夠';
  }
  return null;
}

/* 盤點：填實際剩下的（沒序號幾台、哪些序號不見了），算出要調整的列 */
function countRows(stock, p) {
  var r = stock.filter(function (x) { return x.model === String(p.model); })[0];
  if (!r) return { err: '查不到型號 ' + p.model };
  var loose = Number(p.loose), miss = (p.missing || []).map(up_), rows = [], i;
  if (!(loose >= 0 && loose <= 999 && Math.floor(loose) === loose)) return { err: '數量要是 0 到 999 的整數' };
  for (i = 0; i < miss.length; i++) {
    if (r.serials.map(up_).indexOf(miss[i]) < 0 || miss.indexOf(miss[i]) !== i) return { err: '序號 ' + miss[i] + ' 已經不在庫，請重新整理' };
    rows.push({ model: r.model, qty: -1, serial: miss[i] });
  }
  var diff = loose - (r.on - r.serials.length);
  if (diff) rows.push({ model: r.model, qty: diff, serial: '' });
  if (!rows.length) return { err: '跟系統數量一樣，不用調整' };
  var left = loose + r.serials.length - miss.length;
  if (left < r.rs) return { err: '有 ' + r.rs + ' ' + unit_(r) + '已被預訂，盤點後只剩 ' + left + ' ' + unit_(r) + '，請先處理預訂單' };
  return { rows: rows, left: left };
}

/* 新增或修改商品 */
function checkProduct(products, p) {
  var model = up_(p.model), name = String(p.name || '').trim(), safe = Number(p.safe);
  if (!p.edit && !/^[^\s=+@'"<>\-][^\s'"<>]{1,39}$/.test(model)) return '型號要 2 到 40 個字，中間不能有空白';
  if (!name) return '請填品名';
  if (!(safe >= 0 && safe <= 999 && Math.floor(safe) === safe)) return '安全庫存要是 0 到 999 的整數';
  var ex = products.filter(function (x) { return up_(x.model) === model; })[0];
  if (p.edit && !ex) return '查不到型號 ' + model;
  if (!p.edit && ex) return '型號 ' + model + ' 已經有了';
  if (p.code) return checkCode(products, model, p.code);
  return null;
}
function checkCode(products, model, code) {
  code = up_(code);
  if (!/^[0-9A-Z.\-_\/]{4,40}$/.test(code)) return '條碼格式不對';
  var o = products.filter(function (x) { return up_(x.model) !== up_(model) && x.codes.indexOf(code) > -1; })[0];
  return o ? '這個條碼已經對應到「' + o.name + '」' : null;
}

/* Excel 匯入：算出要新增、修改哪些商品，台數與序號要怎麼調整。
   空白的格子不改；檔案裡沒有的型號不動。有任何一列錯就整份不寫 */
function planImport(d, rows) {
  var out = { errors: [], add: [], edit: [], move: [], moves: [], same: 0 }, seen = {}, seenSn = {}, codeOf = {}, by = {}, st = {};
  function txt(v) { return String(v == null ? '' : v).replace(/\r/g, '').trim(); }
  d.products.forEach(function (x) { by[up_(x.model)] = x; x.codes.forEach(function (c) { codeOf[c] = up_(x.model); }); });
  d.stock.forEach(function (x) { st[up_(x.model)] = x; });
  if (!rows || !rows.length) { out.errors.push({ n: 0, model: '', msg: '檔案裡沒有商品' }); return out; }
  if (rows.length > 3000) { out.errors.push({ n: 0, model: '', msg: '一次最多 3000 列，請分批' }); return out; }
  rows.forEach(function (w) {
    var md = up_(w.model), x = by[md], r = st[md] || { on: 0, rs: 0, serials: [] }, er = [];
    function bad(m) { er.push(m); }
    if (!md) return out.errors.push({ n: w.n, model: '', msg: '沒有填型號' });
    if (seen[md]) return out.errors.push({ n: w.n, model: md, msg: '型號重複，第 ' + seen[md] + ' 列已經有了' });
    seen[md] = w.n;
    if (!x && !/^[^\s=+@'"<>\-][^\s'"<>]{1,39}$/.test(md)) bad('型號要 2 到 40 個字，中間不能有空白');
    var name = txt(w.name), note = txt(w.note), safe = txt(w.safe), cat0 = x ? x.cat.split('｜') : [], c = [txt(w.big), txt(w.br), txt(w.kind)];
    if (name.length > 60) bad('品名最多 60 個字');
    if (note.length > 500) bad('備註最多 500 字');
    if (c.join('').indexOf('｜') > -1) bad('分類不能有「｜」');
    if (safe && !(Number(safe) >= 0 && Number(safe) <= 999 && Math.floor(Number(safe)) === Number(safe))) bad('安全庫存要是 0 到 999 的整數');
    var codes = up_(w.code).split(/[\s,，、]+/).filter(String);
    codes.forEach(function (k) {
      if (!/^[0-9A-Z.\-_\/]{4,40}$/.test(k)) bad('商品條碼 ' + k + ' 格式不對');
      else if (codeOf[k] && codeOf[k] !== md) bad('商品條碼 ' + k + ' 已經對應到 ' + codeOf[k]);
      else codeOf[k] = md;
    });
    /* 台數與序號 */
    var qt = txt(w.qty), sn = up_(w.sn).split(/[\s,，、;；]+/).filter(String), cur = r.serials.map(String), loose0 = r.on - cur.length, loose = loose0, plus = [], minus = [];
    if (qt && !(Number(qt) >= 0 && Number(qt) <= 999 && Math.floor(Number(qt)) === Number(qt))) bad('現有數量要是 0 到 999 的整數');
    else {
      sn.forEach(function (k, i) {
        if (!/^[0-9A-Z*\-]{4,25}$/.test(k)) return bad('序號 ' + k + ' 格式不對');
        if (seenSn[k]) return bad('序號 ' + k + ' 重複了');
        seenSn[k] = 1;
        var o = findSerial(d.stock, k); if (o && up_(o.model) !== md) return bad('序號 ' + k + ' 已經登記在 ' + o.model);
      });
      if (sn.length) {
        plus = sn.filter(function (k) { return !cur.some(function (y) { return sameSerial(y, k); }); });
        minus = cur.filter(function (y) { return !sn.some(function (k) { return sameSerial(y, k); }); });
        if (qt && Number(qt) < sn.length) bad('現有數量 ' + qt + ' 比序號 ' + sn.length + ' 個還少');
        else loose = qt ? Number(qt) - sn.length : 0;
      } else if (qt) {
        if (Number(qt) === 0) { minus = cur; loose = 0; }
        else if (Number(qt) < cur.length) bad('要減到 ' + qt + ' ' + unit_(x) + '，請在序號欄留下還在的序號');
        else loose = Number(qt) - cur.length;
      }
    }
    var to = cur.length + plus.length - minus.length + loose;
    if (!er.length && to < r.rs) bad('有 ' + r.rs + ' ' + unit_(x) + '已被預訂，不能改成 ' + to + ' ' + unit_(x));
    if (er.length) return out.errors.push({ n: w.n, model: md, msg: er.join('；') });
    var cat = c.join('') ? [0, 1, 2].map(function (i) { return c[i] || cat0[i] || ''; }).join('｜').replace(/｜+$/, '') : (x ? x.cat : '其他');
    if (/^｜/.test(cat)) cat = '其他' + cat;
    var ch = [];
    if (!x) out.add.push({ model: md, name: name || md, cat: cat, safe: Number(safe) || 0, codes: codes, note: note, to: to });
    else {
      var nw = { model: x.model, name: name || x.name, cat: cat, safe: safe ? Number(safe) : Number(x.safe) || 0, codes: codes.length ? codes : x.codes, note: note || x.note };
      if (nw.name !== x.name.trim()) ch.push('品名'); if (nw.cat !== x.cat) ch.push('分類'); if (nw.safe !== (Number(x.safe) || 0)) ch.push('安全庫存');
      if (nw.codes.join(' ') !== x.codes.join(' ')) ch.push('商品條碼'); if (nw.note !== x.note) ch.push('備註');
      if (ch.length) { nw.fields = ch; out.edit.push(nw); }
    }
    var m = x ? x.model : md;
    minus.forEach(function (k) { out.moves.push({ model: m, qty: -1, serial: k }); });
    plus.forEach(function (k) { out.moves.push({ model: m, qty: 1, serial: k }); });
    if (loose !== loose0) out.moves.push({ model: m, qty: loose - loose0, serial: '' });
    if (x && (plus.length || minus.length || loose !== loose0)) out.move.push({ model: m, name: x.name, from: r.on, to: to, plus: plus.length, minus: minus.length });
    else if (x && !ch.length) out.same++;
  });
  return out;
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
    if (r.on < q) return '現有只有 ' + r.on + ' ' + unit_(r) + '，不能出貨 ' + q + ' ' + unit_(r);
    if (p.serial) { var s = findSerial(stock, p.serial); if (!s || s.model !== p.model) return '序號 ' + p.serial + ' 不在這個型號的庫存裡'; }
    if (p.resv) {
      var v = resvs.filter(function (x) { return x.id === p.resv; })[0];
      if (!v) return '查不到預訂單 ' + p.resv;
      if (v.status !== '保留中') return '預訂單 ' + p.resv + ' 狀態是「' + v.status + '」';
      if (v.model !== p.model) return '預訂單的型號是 ' + v.model;
      if (q > v.qty) return '預訂單只有 ' + v.qty + ' ' + unit_(r);
    } else if (r.av < q) return '可賣只有 ' + r.av + ' ' + unit_(r) + '（其餘已被預訂），請選對應的預訂單出貨';
  }
  return null;
}

function checkReserve(stock, p) {
  var r = stock.filter(function (x) { return x.model === p.model; })[0];
  if (!r) return '查不到型號 ' + p.model;
  var q = Number(p.qty);
  if (!(q >= 1 && q <= 99 && Math.floor(q) === q)) return '數量要是 1 到 99 的整數';
  if (r.av < q) return '可賣只有 ' + r.av + ' ' + unit_(r) + '，預訂會超賣';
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

if (typeof module !== 'undefined') module.exports = { calcStock: calcStock, lookupCode: lookupCode, checkMove: checkMove, checkReserve: checkReserve, extractNos: extractNos, clean: clean, nextId: nextId, checkBatch: checkBatch, checkVoid: checkVoid, checkProduct: checkProduct, planImport: planImport, countRows: countRows, sameSerial: sameSerial };

/* ---------- 測試密碼與客戶資料 ----------
 * 這份放在公開的 GitHub，所以密碼和客戶庫存都不寫在這裡；
 * 部署用的那份檔案最下面會多兩段：ACCESS_CODE 與 CLIENT_STOCK。
 */
var NEED = { ok: false, need: 'code', msg: '請輸入測試密碼' };
function pass_(k) { return typeof ACCESS_CODE === 'undefined' || !ACCESS_CODE || String(k || '').trim().toLowerCase() === String(ACCESS_CODE).toLowerCase(); }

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
  var products = rows_('商品').map(function (r) { return { model: String(r[0]), name: String(r[1]), cat: String(r[2]), safe: r[3], codes: up_(r[4]).split(/[\s,、]+/).filter(String), note: String(r[5] == null ? '' : r[5]).trim(), past: r[6] }; });
  var moves = rows_('異動').map(function (r) { return { t: r[0], type: r[1], model: String(r[2]), qty: r[3], serial: String(r[4] || ''), order: r[5], resv: r[6], who: r[7], note: r[8], batch: String(r[9] || ''), state: String(r[10] || ''), why: String(r[11] || ''), to: String(r[12] || '') }; });
  var resvs = rows_('預訂單').map(function (r) { return { id: String(r[0]), t: r[1], model: String(r[2]), qty: Number(r[3]), cust: r[4], order: r[5], status: r[6], u: r[7], who: r[8] }; });
  return { products: products, moves: moves, resvs: resvs, stock: calcStock(products, moves, resvs) };
}
function fmt_(d) { return d instanceof Date ? Utilities.formatDate(d, 'Asia/Taipei', 'MM/dd HH:mm') : String(d || ''); }
function day_(d) { return d instanceof Date ? Utilities.formatDate(d, 'Asia/Taipei', 'yyyy-MM-dd') : ''; }
function logRow_(x) { return { t: fmt_(x.t), ym: day_(x.t).slice(0, 7), type: x.type, model: x.model, qty: x.qty, serial: x.serial, order: x.order, resv: x.resv, who: x.who, note: x.note, batch: x.batch, state: x.state, why: x.why, to: x.to }; }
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
    if (!pass_(p.k)) return out_(NEED);
    health_('req');
    upgrade_(true);
    var d = readAll_();
    if (p.a === 'lookup') return out_({ ok: true, hit: lookupCode(d.stock, p.code) });
    if (p.a === 'order') {
      var no = String(p.no || '').toUpperCase();
      var o = rows_('訂單對照').filter(function (r) { return String(r[0]).toUpperCase() === no; })[0];
      return out_({ ok: true, order: o ? { no: o[0], model: String(o[1]), sales: o[2], state: o[3] } : null });
    }
    var moved = d.moves.filter(function (x) { return x.batch !== 'opening'; });
    /* 某年或某月的紀錄：ym 是 2026 或 2026-12，空白是全部；最多 3000 列（從新的算） */
    if (p.a === 'log') {
      var ym = String(p.ym || ''), hitL = moved.filter(function (x) { return !ym || day_(x.t).indexOf(ym) === 0; });
      return out_({ ok: true, cut: hitL.length > 3000, log: hitL.slice(-3000).reverse().map(logRow_) });
    }
    var months = {}; moved.forEach(function (x) { var k = day_(x.t).slice(0, 7); if (k) months[k] = (months[k] || 0) + 1; });
    var today = day_(new Date());
    var cnt = { 進貨: 0, 退貨: 0, 銷貨: 0, 預訂: 0 };
    d.moves.forEach(function (x) { if (x.state !== '作廢' && day_(x.t) === today && cnt[x.type] != null) cnt[x.type] += Number(x.qty) || 0; });
    d.resvs.forEach(function (x) { if (day_(x.t) === today) cnt['預訂'] += x.qty; });
    return out_({
      ok: true, ver: 2,
      stock: d.stock.map(function (r) { return { model: r.model, name: r.name, cat: r.cat, safe: r.safe, on: r.on, rs: r.rs, av: r.av, low: r.low, codes: r.codes, note: r.note, serials: r.serials.slice(-300), o90: r.o90, last: r.last }; }),
      resvs: d.resvs.filter(function (x) { return x.status === '保留中'; }).map(function (x) { return { id: x.id, t: fmt_(x.t), model: x.model, qty: x.qty, cust: x.cust, order: x.order }; }),
      months: months,
      log: moved.slice(-150).reverse().map(logRow_),
      today: cnt
    });
  } catch (err) { health_('err'); return out_({ ok: false, msg: String(err) }); }
}

function doPost(e) {
  var p;
  try { p = JSON.parse(e.postData.contents); } catch (x) { return out_({ ok: false, msg: '格式錯誤' }); }
  if (p.hp) return out_({ ok: true });
  if (!pass_(p.k)) return out_(NEED);
  if (p.a === 'ocr') return out_(ocr_(p));
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return out_({ ok: false, msg: '系統忙碌，請再按一次' });
  try {
    health_('req');
    upgrade_();
    var d = readAll_(), now = new Date(), who = clean(p.who || '測試人員', 20);
    if (p.a === 'move') {
      var q = { type: String(p.type), model: String(p.model), qty: Number(p.qty), serial: String(p.serial || '').toUpperCase().trim(), resv: String(p.resv || ''), order: String(p.order || '').toUpperCase() };
      var err = checkMove(d.stock, d.resvs, q);
      if (err) return out_({ ok: false, msg: err });
      if (p.test) return out_({ ok: true, test: true });
      ss_().getSheetByName('異動').appendRow([now, q.type, q.model, q.qty, clean(q.serial, 20), clean(q.order, 20), clean(q.resv, 20), who, clean(p.note, 100)]);
      if (q.type === '銷貨' && q.resv) setResv_(q.resv, '已出貨', now);
      health_('write');
      return out_({ ok: true, msg: q.type + ' ' + q.model + ' ' + q.qty + ' ' + unit_(d.stock.filter(function (x) { return x.model === q.model; })[0]) });
    }
    if (p.a === 'batch' || p.a === 'count' || p.a === 'import') {
      var rid = String(p.rid || '').replace(/[^0-9A-Za-z\-]/g, '').slice(0, 40);
      if (rid.length < 8) return out_({ ok: false, msg: '缺少批次編號，請重新整理網頁' });
      /* 同一批重複送出（連點、網路斷線重送）只記一次 */
      if (d.moves.some(function (x) { return x.batch === rid; })) return out_({ ok: true, dup: true, msg: '這批已經記錄過了，沒有重複計算' });
      if (p.a === 'count') {
        var cr = countRows(d.stock, p);
        if (cr.err) return out_({ ok: false, msg: cr.err });
        if (p.test) return out_({ ok: true, test: true });
        append_('異動', cr.rows.map(function (x) { return [now, '盤點調整', x.model, x.qty, x.serial, '', '', who, clean(p.note, 100), rid, '']; }), [3, 5]);
        health_('write');
        return out_({ ok: true, msg: '盤點完成，現有 ' + cr.left + ' ' + unit_(d.stock.filter(function (x) { return x.model === String(p.model); })[0]) });
      }
      if (p.a === 'import') {
        var im = planImport(d, p.rows), sum = { add: im.add, edit: im.edit.map(function (x) { return { model: x.model, name: x.name, fields: x.fields }; }), move: im.move, same: im.same, errors: im.errors };
        if (im.errors.length) return out_({ ok: false, plan: sum, msg: '有 ' + im.errors.length + ' 列要修正，整份都還沒匯入' });
        if (p.test) return out_({ ok: true, test: true, plan: sum });
        if (im.edit.length) {
          var shp = ss_().getSheetByName('商品'), rg = shp.getRange(2, 1, shp.getLastRow() - 1, 6), pv = rg.getValues(), eb0 = {};
          im.edit.forEach(function (x) { eb0[up_(x.model)] = x; });
          pv = pv.map(function (r) { var x = eb0[up_(r[0])]; return x ? [r[0], clean(x.name, 60), clean(x.cat, 60), x.safe, x.codes.join(' '), lead_(x.note)] : r; });
          shp.getRange(2, 5, pv.length, 2).setNumberFormat('@'); rg.setValues(pv);
        }
        if (im.add.length) append_('商品', im.add.map(function (x) { return [x.model, clean(x.name, 60), clean(x.cat, 60), x.safe, x.codes.join(' '), lead_(x.note)]; }), [1, 2, 5, 6]);
        if (im.moves.length) append_('異動', im.moves.map(function (x) { return [now, '盤點調整', x.model, x.qty, x.serial, '', '', who, 'Excel 匯入', rid, '', '', '']; }), [3, 5, 6, 13]);
        health_('write');
        return out_({ ok: true, msg: '匯入完成：新增 ' + im.add.length + ' 個型號，修改 ' + im.edit.length + ' 個，調整數量或序號 ' + im.move.length + ' 個' });
      }
      var c = checkBatch(d.stock, d.resvs, p);
      if (c.errors.length) return out_({ ok: false, msg: c.errors[0].msg, errors: c.errors });
      if (p.test) return out_({ ok: true, test: true });
      var n = 0, rs = p.type === '銷貨' ? String(p.resv || '') : '';
      append_('異動', c.rows.map(function (x) { n += x.qty; return [now, String(p.type), x.model, x.qty, x.serial, clean(up_(x.order), 30), clean(rs, 20), who, clean(x.note, 100), rid, '', clean(x.why, 30), clean(x.to, 40)]; }), [3, 5, 6, 13]);
      if (rs) setResv_(rs, '已出貨', now);
      health_('write');
      return out_({ ok: true, n: n, msg: (p.type === '銷貨' ? '出貨' : p.type) + '完成，共 ' + n + ' ' + units_(d.stock, c.rows.map(function (x) { return x.model; })) });
    }
    if (p.a === 'void') {
      var ev = checkVoid(d.products, d.moves, d.resvs, String(p.batch || ''));
      if (ev) return out_({ ok: false, msg: ev });
      if (p.test) return out_({ ok: true, test: true });
      var mv = ss_().getSheetByName('異動'), all = mv.getRange(1, 10, mv.getLastRow(), 1).getValues(), first = null;
      for (var i = 1; i < all.length; i++) if (String(all[i][0]) === String(p.batch)) mv.getRange(i + 1, 11).setValue('作廢');
      first = d.moves.filter(function (x) { return x.batch === String(p.batch); })[0];
      if (first.type === '銷貨' && first.resv) setResv_(first.resv, '保留中', now);
      health_('write');
      return out_({ ok: true, msg: '已作廢，庫存已還原' });
    }
    if (p.a === 'product') {
      var ep = checkProduct(d.products, p);
      if (ep) return out_({ ok: false, msg: ep });
      if (p.test) return out_({ ok: true, test: true });
      var md = up_(p.model), nm = clean(String(p.name).trim(), 60), ct = clean(String(p.cat || '').trim(), 60) || '未分類', cd = up_(p.code);
      if (p.edit) {
        var k = productRow_(md);
        ss_().getSheetByName('商品').getRange(k, 2, 1, 3).setValues([[nm, ct, Number(p.safe)]]);
      } else append_('商品', [[md, nm, ct, Number(p.safe), cd]], [1, 5]);
      health_('write');
      return out_({ ok: true, model: md, msg: (p.edit ? '已更新 ' : '已新增 ') + nm });
    }
    if (p.a === 'note') {
      var np = d.products.filter(function (x) { return x.model === String(p.model); })[0], nt = String(p.note == null ? '' : p.note).replace(/\r/g, '').trim();
      if (!np) return out_({ ok: false, msg: '查不到型號 ' + p.model });
      if (nt.length > 500) return out_({ ok: false, msg: '備註最多 500 字' });
      if (p.old != null && String(p.old) !== np.note) return out_({ ok: false, msg: '這個備註剛被別人改過，請關掉重新開啟再改' });
      if (p.test) return out_({ ok: true, test: true });
      ss_().getSheetByName('商品').getRange(productRow_(np.model), 6).setNumberFormat('@').setValue(lead_(nt));
      health_('write');
      return out_({ ok: true, msg: nt ? '備註已儲存' : '備註已清空' });
    }
    if (p.a === 'bind') {
      var t = d.products.filter(function (x) { return x.model === String(p.model); })[0], code = up_(p.code);
      var eb = t ? checkCode(d.products, t.model, code) : '查不到型號 ' + p.model;
      if (eb) return out_({ ok: false, msg: eb });
      if (p.test) return out_({ ok: true, test: true });
      if (t.codes.indexOf(code) < 0) {
        ss_().getSheetByName('商品').getRange(productRow_(t.model), 5).setNumberFormat('@').setValue(t.codes.concat(code).join(' '));
        health_('write');
      }
      return out_({ ok: true, msg: '已記住，下次掃這個條碼就是「' + t.name + '」' });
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

/* 一次寫入多列；textCols 的欄位先設成純文字，避免條碼、序號被試算表改成數字 */
function append_(tab, rows, textCols) {
  var sh = ss_().getSheetByName(tab), at = sh.getLastRow() + 1, lack = at + rows.length - 1 - sh.getMaxRows();
  if (lack > 0) sh.insertRowsAfter(sh.getMaxRows(), lack);
  textCols.forEach(function (c) { sh.getRange(at, c, rows.length, 1).setNumberFormat('@'); });
  sh.getRange(at, 1, rows.length, rows[0].length).setValues(rows);
}
/* 開頭空一格，避免被當成公式 */
function lead_(t) { return /^[=+\-@]/.test(t) ? ' ' + t : t; }
function productRow_(model) {
  var sh = ss_().getSheetByName('商品'), v = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
  for (var i = 1; i < v.length; i++) if (up_(v[i][0]) === up_(model)) return i + 1;
  throw new Error('查不到型號 ' + model);
}

/* 舊試算表自動補欄位，並放進 6 個客戶實際商品當範例；只會做一次 */
var SAMPLES = [
  ['GR-HL600MBN.AMCBTST', 'LG 冰箱 GR-HL600MBN 霧黑', '冰箱冷凍｜LG｜冰箱', 1, '8806087950977'],
  ['GN-HL567SVN.APZBTST', 'LG 冰箱 GN-HL567SVN 銀', '冰箱冷凍｜LG｜冰箱', 1, '8806087951011'],
  ['GN-L243SVN.APYBTST', 'LG 冰箱 GN-L243SVN 銀', '冰箱冷凍｜LG｜冰箱', 1, '8806096561904'],
  ['NR-B171TV-S1', 'Panasonic 冰箱 NR-B171TV 晶鈦銀', '冰箱冷凍｜國際牌｜國際牌冰箱', 1, '8887549854897'],
  ['AU-50BESH', 'SHARP 變頻室外機 AU-50BESH', '空調風扇｜夏普｜夏普冷專極致室外機', 1, ''],
  ['YDC-FR50', 'YAMADA YDC-FR50', '其他', 1, '']
];
function upgrade_(needLock) {
  var pr = PropertiesService.getScriptProperties();
  if (pr.getProperty('SCHEMA') === '2') return;
  if (needLock) {
    var lock = LockService.getScriptLock();
    if (!lock.tryLock(20000)) return;
    try { upgrade_(); } finally { lock.releaseLock(); }
    return;
  }
  var ss = ss_(), a = ss.getSheetByName('商品'), b = ss.getSheetByName('異動');
  if (typeof CLIENT_STOCK !== 'undefined') {
    /* 舊分頁先改名，另開新的放客戶庫存表的商品與期初數量；都寫好之後，確定是測試資料才刪掉舊的 */
    var old = rows_('商品'), isTest = old.every(function (r) { return /測試/.test(String(r[1])) || SAMPLES.some(function (x) { return x[0] === up_(r[0]); }); }), TB = ['商品', '異動', '預訂單', '訂單對照'];
    TB.forEach(function (t) {
      var o = ss.getSheetByName(t); if (o) o.setName(t + '_舊測試');
      var n = ss.insertSheet(t); n.appendRow(TABS[t]); n.setFrozenRows(1); n.getRange(1, 1, 1, TABS[t].length).setFontWeight('bold');
    });
    append_('商品', CLIENT_STOCK.map(function (r) { return [r[0], r[1], r[2], 0, r[3], r[6] || '', r[7] || '']; }), [1, 2, 5, 6, 7]);
    var t0 = new Date(), open = CLIENT_STOCK.filter(function (r) { return r[4]; });
    var row = function (m, q, s) { return [t0, '盤點調整', m, q, s, '', '', '系統匯入', '期初數量（12/15 庫存表）', 'opening', '', '', '']; }, all = [];
    open.forEach(function (r) {
      var sn = r[5] || []; sn.forEach(function (s) { all.push(row(r[0], 1, s)); });
      if (r[4] > sn.length) all.push(row(r[0], r[4] - sn.length, ''));
    });
    append_('異動', all, [3, 5]);
    SpreadsheetApp.flush();
    pr.setProperty('SCHEMA', '2');
    if (isTest) TB.forEach(function (t) { var o = ss.getSheetByName(t + '_舊測試'); if (o) ss.deleteSheet(o); });
    return;
  }
  a.getRange(1, 5, 1, 2).setValues([['條碼', '備註']]).setFontWeight('bold');
  b.getRange(1, 10, 1, 4).setValues([['批次', '狀態', '原因', '對象']]).setFontWeight('bold');
  var have = rows_('商品').map(function (r) { return up_(r[0]); });
  var add = SAMPLES.filter(function (r) { return have.indexOf(r[0]) < 0; });
  if (add.length) append_('商品', add, [1, 5]);
  SpreadsheetApp.flush();
  pr.setProperty('SCHEMA', '2');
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
