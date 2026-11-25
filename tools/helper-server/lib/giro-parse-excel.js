/*
 * etc/지로납부번호.xlsx 파싱
 * 컬럼: A=납부일자(10일자/20일자/25일자/말일자), B=거래처, C=금액, D=지로번호, E=전자납부번호
 * 규칙:
 *   - 거래처(B)가 비어있으면 바로 위 행의 거래처를 이어받는다 (병합 관행)
 *   - 지로번호(D)가 있으면 '지로번호' 방식으로 등록 — 이 경우 지로번호(기관 고유번호, "일반지로요금"
 *     화면 Step01에서 사용)와 전자납부번호(건별 고유번호, Step02에서 사용)가 둘 다 필요해서 같이 담는다
 *   - 지로번호가 없고 거래처가 '전기요금'이면 전자납부번호(E) 값을 '고객번호'로 등록 (다른 메뉴, 추후 별도 처리)
 *   - 지로번호가 없고 그 외(KT 등)면 전자납부번호(E) 값을 '전자납부번호'로 등록 (KT는 형식이 달라 추후 별도 처리)
 */
const ExcelJS = require('exceljs');

// 시트의 납부일자는 "10일자"/"20일자"/"25일자"/"말일자" 형태 -> 끝의 "자"만 제거해 "10일"/"말일"로 통일
function normalizeRowDate(v) {
  return String(v || '').trim().replace(/자$/, '');
}

// 사용자가 지정하는 날짜는 "10", "10일", "말일" 등 다양한 형태를 허용
function normalizeTargetDate(v) {
  const s = String(v || '').trim();
  if (/^\d+$/.test(s)) return s + '일';
  return s.replace(/자$/, '');
}

function cleanNumberStr(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/[\t\s]/g, '').trim();
}

// 셀 값이 서식 있는 텍스트/수식 결과 객체로 들어오는 경우까지 문자열로 펼친다
function cellText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if ('result' in v) return cellText(v.result);
    if ('text' in v) return String(v.text);
  }
  return String(v);
}

function classify(vendor, giroNo, epayNo) {
  if (giroNo) return { type: '지로번호', value: giroNo, epay: epayNo };
  if (vendor === '전기요금') return { type: '고객번호', value: epayNo };
  return { type: '전자납부번호', value: epayNo };
}

// 날짜 필터 없이 시트의 모든 행을 읽는다 (화면의 목록/수정용).
// 원본 지로번호(D)·전자납부번호(E) 값도 같이 담아 화면에서 그대로 수정할 수 있게 한다.
function readAllRows(ws) {
  const rows = [];
  let lastVendor = '';
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const dateText = cellText(row.getCell(1).value).trim();
    if (!dateText) continue;
    let vendor = cellText(row.getCell(2).value).trim();
    const vendorRaw = vendor;
    if (vendor) lastVendor = vendor;
    else vendor = lastVendor;
    const amount = Number(cellText(row.getCell(3).value).replace(/[,\s]/g, '')) || 0;
    const giroNo = cleanNumberStr(cellText(row.getCell(4).value));
    const epayNo = cleanNumberStr(cellText(row.getCell(5).value));
    rows.push({ row: r, 납부일자: dateText, 거래처: vendor, 거래처원본: vendorRaw, 금액: amount, giroNo, epayNo, ...classify(vendor, giroNo, epayNo) });
  }
  return rows;
}

async function parseAllGiroRows(filePath) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  return readAllRows(wb.worksheets[0]);
}

// 업로드된 엑셀이 지로납부번호 양식이 맞는지 확인 (아니면 예외)
async function validateGiroExcelBuffer(buf) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const ws = wb.worksheets[0];
  if (!ws) throw new Error('시트가 없는 엑셀입니다.');
  const rows = readAllRows(ws);
  if (rows.length === 0) throw new Error('2행부터 납부일자(A열)가 있는 행이 하나도 없습니다.');
  const bad = rows.filter((r) => !/^(\d+일|말일)$/.test(normalizeRowDate(r.납부일자)));
  if (bad.length === rows.length) throw new Error('A열 납부일자가 "10일자/20일자/25일자/말일자" 형식이 아닙니다. 지로납부번호 양식이 맞는지 확인해주세요.');
  return rows;
}

// ───────── 화면에서의 수정/추가/삭제 ─────────
// 원본 엑셀은 같은 값이 이어지는 칸을 셀 병합해 둔다(예: A3:A24 "20일자", B4:B22 "SK브로드밴드", D4:D22 지로번호).
// ExcelJS는 행 삽입/삭제 때 병합 범위를 제대로 옮겨주지 않고, 병합된 칸 하나를 고치면 그룹 전체가 바뀐다.
// 그래서 고치기 전에 병합을 전부 풀어 각 행에 값을 채워 넣고(unmergeAll), 작업 후 같은 값이 연속된
// 칸을 다시 병합한다(remerge) — 보기엔 원래 모양 그대로, 한 행만 다른 값으로 바꾸는 것도 가능해진다.
const MERGE_COLS = [1, 2, 4]; // 납부일자, 거래처, 지로번호

function mergeKey(ws, r, col) {
  const val = cleanNumberStr(cellText(ws.getRow(r).getCell(col).value));
  const date = normalizeRowDate(cellText(ws.getRow(r).getCell(1).value).trim());
  return `${col}|${date}|${val}`;
}

// 원래 병합돼 있던 묶음(열+납부일자+값)을 기억해둔다 — 다시 병합할 때 원래 병합 안 돼 있던 칸은 그대로 둔다
function collectMergeKeys(ws) {
  const keys = new Set();
  for (const range of ws.model.merges || []) {
    const m = range.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/);
    if (!m || m[1] !== m[3]) continue;
    keys.add(mergeKey(ws, Number(m[2]), ws.getColumn(m[1]).number));
  }
  return keys;
}

function unmergeAll(ws) {
  const ranges = [...(ws.model.merges || [])];
  for (const range of ranges) {
    const [tl] = range.split(':');
    const master = ws.getCell(tl);
    const value = master.value;
    const style = JSON.parse(JSON.stringify(master.style || {}));
    ws.unMergeCells(range);
    const m = range.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/);
    if (!m) continue;
    const c1 = ws.getColumn(m[1]).number, c2 = ws.getColumn(m[3]).number;
    for (let r = Number(m[2]); r <= Number(m[4]); r++) {
      for (let c = c1; c <= c2; c++) {
        const cell = ws.getRow(r).getCell(c);
        cell.value = value;
        cell.style = JSON.parse(JSON.stringify(style));
      }
    }
  }
}

function lastDataRow(ws) {
  let last = 1;
  for (let r = 2; r <= ws.rowCount; r++) {
    if (cellText(ws.getRow(r).getCell(1).value).trim()) last = r;
  }
  return last;
}

function remerge(ws, keys) {
  const last = lastDataRow(ws);
  const key = (r, c) => cleanNumberStr(cellText(ws.getRow(r).getCell(c).value));
  for (const col of MERGE_COLS) {
    let start = 2;
    for (let r = 3; r <= last + 1; r++) {
      // 다른 날짜 묶음을 넘어서 병합하지 않도록 납부일자(A)가 같을 때만 이어붙인다
      const same = r <= last && key(r, col) !== '' && key(r, col) === key(start, col) &&
        (col === 1 || normalizeRowDate(key(r, 1)) === normalizeRowDate(key(start, 1)));
      if (!same) {
        if (r - 1 > start && keys.has(mergeKey(ws, start, col))) ws.mergeCells(start, col, r - 1, col);
        start = r;
      }
    }
  }
}

// 숫자(앞자리 0 없음, 15자리 이하)는 숫자로, 그 외(0으로 시작하는 고객번호 등)는 글자로 저장
function setNoCell(cell, v) {
  const s = cleanNumberStr(v);
  if (!s) cell.value = null;
  else if (/^[1-9]\d{0,14}$/.test(s)) cell.value = Number(s);
  else cell.value = s;
}

function parseAmount(v) {
  const n = Number(String(v === undefined || v === null ? '' : v).replace(/[,\s원]/g, ''));
  if (!Number.isFinite(n) || n < 0 || String(v).trim() === '') throw new Error('금액이 올바른 숫자가 아닙니다.');
  return n;
}

// 화면이 보고 있던 행과 지금 파일의 행이 같은지 확인 (그 사이 엑셀이 바뀌었으면 엉뚱한 행을 고치지 않도록)
function assertExpected(ws, rowNumber, expect) {
  const all = readAllRows(ws);
  const cur = all.find((r) => r.row === rowNumber);
  if (!cur) throw Object.assign(new Error(`엑셀 ${rowNumber}행을 찾을 수 없습니다. 목록을 새로고침해주세요.`), { status: 409 });
  if (expect && (cleanNumberStr(expect.giroNo) !== cur.giroNo || cleanNumberStr(expect.epayNo) !== cur.epayNo)) {
    throw Object.assign(new Error('그 사이 엑셀 내용이 바뀌었습니다. 목록을 새로고침한 뒤 다시 시도해주세요.'), { status: 409 });
  }
  return cur;
}

async function modifyGiroExcel(filePath, fn) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const ws = wb.worksheets[0];
  const result = fn(ws);
  const keys = collectMergeKeys(ws);
  unmergeAll(ws);
  if (result && typeof result.afterUnmerge === 'function') result.afterUnmerge();
  remerge(ws, keys);
  await wb.xlsx.writeFile(filePath);
  return result;
}

// 한 행의 금액(C)/지로번호(D)/전자납부번호(E)를 고친다. 거래처(B)를 주면 거래처도 고친다.
async function updateGiroRow(filePath, rowNumber, fields, expect) {
  return modifyGiroExcel(filePath, (ws) => {
    assertExpected(ws, rowNumber, expect);
    const amount = fields.amount !== undefined ? parseAmount(fields.amount) : undefined;
    return {
      afterUnmerge() {
        const row = ws.getRow(rowNumber);
        if (fields.vendor !== undefined && String(fields.vendor).trim()) row.getCell(2).value = String(fields.vendor).trim();
        if (amount !== undefined) row.getCell(3).value = amount;
        if (fields.giroNo !== undefined) setNoCell(row.getCell(4), fields.giroNo);
        if (fields.epayNo !== undefined) setNoCell(row.getCell(5), fields.epayNo);
        row.commit();
      },
    };
  });
}

const DATE_ORDER = (d) => (d === '말일' ? 99 : parseInt(d, 10) || 98);

// 새 항목 추가 — 같은 납부일자 묶음의 맨 뒤(같은 거래처가 있으면 그 거래처 묶음의 맨 뒤)에 넣는다.
// 서식은 바로 위 행을 그대로 물려받는다. 반환값: 새 행 번호
async function addGiroRow(filePath, { date, vendor, amount, giroNo, epayNo }) {
  const target = normalizeTargetDate(date);
  if (!/^(\d+일|말일)$/.test(target)) throw new Error('납부일자가 올바르지 않습니다.');
  const v = String(vendor || '').trim();
  if (!v) throw new Error('거래처를 입력해주세요.');
  const amt = parseAmount(amount);
  if (!cleanNumberStr(giroNo) && !cleanNumberStr(epayNo)) throw new Error('지로번호나 전자납부번호 중 하나는 입력해야 합니다.');

  let newRow = null;
  await modifyGiroExcel(filePath, (ws) => ({
    afterUnmerge() {
      const all = readAllRows(ws);
      const sameDate = all.filter((r) => normalizeRowDate(r.납부일자) === target);
      let pos, dateText;
      if (sameDate.length > 0) {
        const sameVendor = sameDate.filter((r) => r.거래처 === v);
        pos = (sameVendor.length > 0 ? sameVendor[sameVendor.length - 1].row : sameDate[sameDate.length - 1].row) + 1;
        dateText = sameDate[0].납부일자;
      } else {
        const after = all.find((r) => DATE_ORDER(normalizeRowDate(r.납부일자)) > DATE_ORDER(target));
        pos = after ? after.row : lastDataRow(ws) + 1;
        dateText = `${target}자`;
      }
      ws.insertRow(pos, [], pos > 2 ? 'i' : 'o');
      const row = ws.getRow(pos);
      row.getCell(1).value = dateText;
      row.getCell(2).value = v;
      row.getCell(3).value = amt;
      setNoCell(row.getCell(4), giroNo);
      setNoCell(row.getCell(5), epayNo);
      row.commit();
      newRow = pos;
    },
  }));
  return newRow;
}

// 항목 삭제 — 행을 통째로 지우고 아래 행들을 한 칸씩 올린다
async function deleteGiroRow(filePath, rowNumber, expect) {
  await modifyGiroExcel(filePath, (ws) => {
    assertExpected(ws, rowNumber, expect);
    return { afterUnmerge() { ws.spliceRows(rowNumber, 1); } };
  });
}

async function parseGiroExcel(filePath, targetDate) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const ws = wb.worksheets[0];

  const target = normalizeTargetDate(targetDate);
  const rows = [];
  let lastVendor = '';

  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const dateVal = row.getCell(1).value;
    if (!dateVal) continue;

    let vendor = row.getCell(2).value;
    vendor = vendor ? String(vendor).trim() : '';
    if (vendor) lastVendor = vendor;
    else vendor = lastVendor;

    const amount = Number(row.getCell(3).value) || 0;
    const giroNo = cleanNumberStr(row.getCell(4).value);
    const epayNo = cleanNumberStr(row.getCell(5).value);

    if (normalizeRowDate(dateVal) !== target) continue;

    let type, value, epay;
    if (giroNo) {
      type = '지로번호';
      value = giroNo;
      epay = epayNo; // Step02(납부정보 입력)에서 필요한 건별 전자납부번호
    } else if (vendor === '전기요금') {
      type = '고객번호';
      value = epayNo;
    } else {
      type = '전자납부번호';
      value = epayNo;
    }

    rows.push({ row: r, 납부일자: String(dateVal).trim(), 거래처: vendor, 금액: amount, type, value, epay });
  }

  return rows;
}

module.exports = { parseGiroExcel, parseAllGiroRows, validateGiroExcelBuffer, updateGiroRow, addGiroRow, deleteGiroRow, normalizeRowDate, normalizeTargetDate };
