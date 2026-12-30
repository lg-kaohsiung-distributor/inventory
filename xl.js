/* Excel（.xlsx）讀寫：只處理庫存範本需要的部分。解壓縮用 fflate */
window.xl = (function () {
  var COLS = [['型號', 'model', 24], ['品名', 'name', 30], ['大類', 'big', 12], ['品牌', 'br', 10], ['小類', 'kind', 16], ['商品條碼', 'code', 17], ['現有數量', 'qty', 10], ['序號', 'sn', 20], ['安全庫存', 'safe', 10], ['備註', 'note', 30]];
  function X(v) { return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function L(i) { return String.fromCharCode(65 + i); }
  function cell(i, r, v, s) { return typeof v === 'number' ? '<c r="' + L(i) + r + '" s="' + s + '"><v>' + v + '</v></c>' : '<c r="' + L(i) + r + '" s="' + s + '" t="inlineStr"><is><t xml:space="preserve">' + X(v) + '</t></is></c>'; }
  var H = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n', NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main', OD = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', PK = 'http://schemas.openxmlformats.org/package/2006/';
  function sheet(widths, rows, freeze) {
    return H + '<worksheet xmlns="' + NS + '"><sheetViews><sheetView workbookViewId="0">' + (freeze ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' : '') + '</sheetView></sheetViews><cols>'
      + widths.map(function (w, i) { return '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" style="1" customWidth="1"/>'; }).join('') + '</cols><sheetData>'
      + rows.map(function (r, k) { return '<row r="' + (k + 1) + '">' + r.map(function (v, i) { return v === '' || v == null ? '' : cell(i, k + 1, v, !k ? 2 : typeof v === 'number' ? 3 : 1); }).join('') + '</row>'; }).join('') + '</sheetData></worksheet>';
  }
  /* sheets：[{name, widths, rows}]，第一列是標題 */
  function book(sheets) {
    var each = function (f) { return sheets.map(f).join(''); }, S = OD + '/worksheet';
    var f = {
      '[Content_Types].xml': H + '<Types xmlns="' + PK + 'content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' + each(function (x, i) { return '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'; }) + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
      '_rels/.rels': H + '<Relationships xmlns="' + PK + 'relationships"><Relationship Id="rId1" Type="' + OD + '/officeDocument" Target="xl/workbook.xml"/></Relationships>',
      'xl/workbook.xml': H + '<workbook xmlns="' + NS + '" xmlns:r="' + OD + '"><sheets>' + each(function (x, i) { return '<sheet name="' + X(x.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>'; }) + '</sheets></workbook>',
      'xl/_rels/workbook.xml.rels': H + '<Relationships xmlns="' + PK + 'relationships">' + each(function (x, i) { return '<Relationship Id="rId' + (i + 1) + '" Type="' + S + '" Target="worksheets/sheet' + (i + 1) + '.xml"/>'; }) + '<Relationship Id="rId99" Type="' + OD + '/styles" Target="styles.xml"/></Relationships>',
      /* 樣式 1：文字格式（長條碼不會變成科學記號）、自動換行；2：標題 */
      'xl/styles.xml': H + '<styleSheet xmlns="' + NS + '"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F3A68"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="49" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyNumberFormat="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
    }, z = {};
    sheets.forEach(function (x, i) { f['xl/worksheets/sheet' + (i + 1) + '.xml'] = sheet(x.widths, x.rows, true); });
    Object.keys(f).forEach(function (k) { z[k] = fflate.strToU8(f[k]); });
    return new Blob([fflate.zipSync(z)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }
  function build(rows, bigs) {
    var help = [['欄位', '怎麼填'], ['型號', '必填，不能重複。已經有的型號會更新，沒有的會新增。'], ['品名', '新增時空白就用型號。'], ['大類', '可用：' + bigs.join('、')], ['品牌', '例：LG、國際牌、東元'], ['小類', '例：2026電視、冷氣、滾筒洗衣機'], ['商品條碼', '箱上的國際條碼；有好幾個用空白隔開。'], ['現有數量', '這個型號總共幾台（或幾個），包含沒有序號的。填 0 表示沒有庫存。'], ['序號', '一台一個，用換行或空白隔開。有填就以這裡為準，少掉的序號會從庫存移除。'], ['安全庫存', '低於這個數量時提醒，不用就填 0。'], ['備註', '最多 500 字。'],
      ['空白的格子', '不會改。'], ['檔案裡沒有的型號', '不會動，也不會刪除。'], ['範例', '型號 ABC-123｜大類 冰箱冷凍｜品牌 LG｜小類 冰箱｜現有數量 3｜序號 填 2 個，代表 3 台裡有 2 台登記序號']];
    return book([{ name: '庫存', widths: COLS.map(function (c) { return c[2]; }), rows: [COLS.map(function (c) { return c[0]; })].concat(rows) }, { name: '填寫說明', widths: [18, 90], rows: help }]);
  }
  function save(name, blob) {
    /* 在 Claude 的預覽頁裡要由外層存檔；正式網頁直接下載 */
    if (window.claude && window.claude.use) return window.claude.use('downloads').then(function (d) { if (!d) throw new Error('unavailable'); return d.save({ filename: name, data: blob }); });
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(a.href); }, 60000);
    return Promise.resolve();
  }
  function els(n, t) { return [].slice.call(n.getElementsByTagNameNS('*', t)); }
  function xml(u) { var d = new DOMParser().parseFromString(fflate.strFromU8(u), 'application/xml'); if (d.getElementsByTagName('parsererror').length) throw new Error('這個 Excel 檔讀不出來，請另存新檔再試'); return d; }
  function text(n) { return els(n, 't').filter(function (t) { return t.parentNode.localName !== 'rPh'; }).map(function (t) { return t.textContent; }).join(''); }
  function read(file) {
    if (!/\.xlsx$/i.test(file.name)) return Promise.reject(new Error('請選 .xlsx 檔；其他格式請先另存成 Excel 活頁簿'));
    if (file.size > 8e6) return Promise.reject(new Error('檔案太大，請只留庫存這一頁'));
    return file.arrayBuffer().then(function (b) {
      var z, big = false;
      try { z = fflate.unzipSync(new Uint8Array(b), { filter: function (f) { if (f.originalSize > 4e7) { big = true; return false; } return /^\/?xl\/(workbook\.xml|sharedStrings\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^\/]+\.xml)$/i.test(f.name); } }); } catch (e) { throw new Error('這個檔案不是 Excel，或已經損壞'); }
      if (big) throw new Error('檔案太大，請只留庫存這一頁');
      var wb = z['xl/workbook.xml'], rl = z['xl/_rels/workbook.xml.rels']; if (!wb || !rl) throw new Error('這個檔案不是 Excel，或已經損壞');
      var to = {}; els(xml(rl), 'Relationship').forEach(function (r) { to[r.getAttribute('Id')] = r.getAttribute('Target').replace(/^\/?(xl\/)?/, 'xl/'); });
      var ss = z['xl/sharedStrings.xml'] ? els(xml(z['xl/sharedStrings.xml']), 'si').map(text) : [], list = els(xml(wb), 'sheet');
      list.sort(function (a, c) { return (c.getAttribute('name') === '庫存') - (a.getAttribute('name') === '庫存'); });
      for (var i = 0; i < list.length; i++) {
        var u = z[to[list[i].getAttributeNS(OD, 'id') || list[i].getAttribute('r:id')]]; if (!u) continue;
        var got = table(xml(u), ss); if (got) return got;
      }
      throw new Error('找不到「型號」和「現有數量」欄位，請用下載的範本填寫');
    });
  }
  function table(d, ss) {
    var map = null, out = [], prev = 0;
    els(d, 'row').forEach(function (r) {
      var n = Number(r.getAttribute('r')) || prev + 1, v = {}, k = -1; prev = n;
      els(r, 'c').forEach(function (c) {
        var ref = /^[A-Z]+/.exec(c.getAttribute('r') || ''), t = c.getAttribute('t'), y = els(c, 'v')[0], s = y ? y.textContent : '';
        if (ref) { k = 0; ref[0].split('').forEach(function (h) { k = k * 26 + h.charCodeAt(0) - 64; }); k--; } else k++;
        if (t === 's') s = ss[Number(s)] || ''; else if (t === 'inlineStr') s = text(c); else if (t === 'e') s = ''; else if (t !== 'str' && s !== '' && !/^\d+$/.test(s) && isFinite(s)) s = Math.abs(Number(s)) >= 1e6 ? Number(s).toFixed(0) : String(Number(s));
        v[k] = s.replace(/\r/g, '').trim();
      });
      if (!map) {
        if (n > 10) return; var m = {}; Object.keys(v).forEach(function (i) { var c = COLS.filter(function (c) { return c[0] === v[i].replace(/[\s*＊]/g, '').replace('現有台數', '現有數量'); })[0]; if (c && m[c[1]] == null) m[c[1]] = i; });
        if (m.model != null && m.qty != null) map = m; return;
      }
      var o = { n: n }, any = false; COLS.forEach(function (c) { o[c[1]] = map[c[1]] == null ? '' : v[map[c[1]]] || ''; if (o[c[1]]) any = true; });
      if (any) out.push(o);
    });
    return map ? out : null;
  }
  return { build: build, book: book, read: read, save: save };
})();
