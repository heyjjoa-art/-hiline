/*
 * 상품별 매출액
 * 결산보고용 "YYYY년 상품별매출액.xls"(통합 시트 "YYYY 회계사랑기준" + "월보고서(N월)" 12장)를
 * 화면에서 통합/월별로 나눠 보여주고, 같은 양식의 xlsx로 내려받는다.
 *
 * - 데이터 입력(여러 파일 한 번에): 회계사랑은 PC에 설치된 프로그램이고 데이터가 외부 DB 서버에 있어
 *   직접 접근하지 않는다. 사용자가 직접 로그인해 조회 후 "엑셀 저장"한 파일을 올린다.
 *   · 기존 상품별매출액 파일(.xls/.xlsx) → 지난 달까지 숫자 (parseExistingReport)
 *   · 회계사랑 회계원장 → 그 달 상품별 전표 건수/대변−차변 (parseLedger, 계정명 → ACCOUNT_MAP)
 *   · 회계사랑 기간별손익계산서 → 월별 합계 대조 + 잡이익 금액 (parsePnl)
 * - 다운로드: tools/templates/상품별매출액_template.xlsx(원본에서 숫자만 지운 빈 양식, 1~12월 시트
 *   포함)를 base64로 내장(product-sales-data.js)해서 ExcelJS로 채운다. 통합 시트의 입력 칸
 *   (B4:O15, B20:O31)에만 숫자를 넣고, 나머지는 템플릿의 수식이 계산한다. ExcelJS는 수식을
 *   계산하지 못하므로 아래 evalFormula()로 결과값을 미리 넣어둔다(열자마자 숫자가 보이도록).
 * - 파일은 서버로 전송되지 않고 브라우저 안에서만 처리된다. 매출 숫자는 어디에도 저장하지 않는다
 *   → 2026-11-25 변경: 집계 결과를 도우미 서버 파일(data/store/hiline_product_sales_<연도>.json, 덮어쓰기 전 값은
 *   data/store-backups/)에 저장해서, 메뉴를 열면 마지막 저장본이 바로 보이고 언제든 다운로드할 수 있다.
 *   (CLAUDE.md 규칙: 중요한 데이터는 localStorage가 아니라 서버 파일)
 */
(function () {
  const TEMPLATE_SHEET = "2026 회계사랑기준"; // 템플릿 안의 통합 시트 이름(수식이 이 이름을 참조)

  // 통합 시트 상품 칸 배치: 위 표(4~15행 = 1~12월), 아래 표(20~31행 = 1~12월)
  // countCol/amountCol = 고객수/매출액 열
  const PRODUCTS = [
    { key: "line", name: "전용선이용료", block: "top", countCol: "B", amountCol: "C" },
    { key: "gigaVpn", name: "GIGA_VPN", block: "top", countCol: "D", amountCol: "E" },
    { key: "gigaMetro", name: "GIGA_METRO", block: "top", countCol: "F", amountCol: "G" },
    { key: "dataline", name: "데이타라인", block: "top", countCol: "H", amountCol: "I" },
    { key: "myVpn", name: "MY_VPN", block: "top", countCol: "J", amountCol: "K" },
    { key: "idc", name: "IDC이용료", block: "top", countCol: "L", amountCol: "M" },
    { key: "secRental", name: "보안장비임대료", block: "top", countCol: "N", amountCol: "O" },
    { key: "lineRental", name: "회선장비임대료", block: "bottom", countCol: "B", amountCol: "C" },
    { key: "secService", name: "보안서비스", block: "bottom", countCol: "D", amountCol: "E" },
    { key: "install", name: "설치비", block: "bottom", countCol: "F", amountCol: "G" },
    { key: "maintenance", name: "유지수수료", block: "bottom", countCol: "H", amountCol: "I" },
    { key: "goods", name: "상품매출", block: "bottom", countCol: "J", amountCol: "K" },
    { key: "software", name: "소프트웨어매출", block: "bottom", countCol: "L", amountCol: "M" },
    { key: "misc", name: "잡이익(기타)", block: "bottom", countCol: "N", amountCol: "O" },
  ];
  const SERVICE_KEYS = ["line", "gigaVpn", "gigaMetro", "dataline", "myVpn", "idc", "secRental",
    "lineRental", "secService", "install", "maintenance"]; // 용역매출
  // 원본 양식과 같게: 고객수 합계는 용역+상품+소프트웨어, 잡이익은 총매출에서 제외
  const TOTAL_KEYS = SERVICE_KEYS.concat(["goods", "software"]);

  // 월보고서 오른쪽 묶음 표 (원본 수식 G3=SUM(B3:B7) 등과 같게)
  const GROUPS = [
    { name: "회선", keys: ["line", "gigaVpn", "gigaMetro", "dataline", "myVpn"], note: "전용선+Gigavpn+myvpn+데이타라인" },
    { name: "IDC", keys: ["idc"] },
    { name: "장비임대", keys: ["secRental", "lineRental"], note: "보안장비+라우터장비임대" },
    { name: "보안서비스", keys: ["secService"] },
    { name: "유지수수료", keys: ["install", "maintenance"], note: "설치비+유지수수료" },
  ];

  const rowOf = (p, m) => (p.block === "top" ? 3 : 19) + m;

  // ── 데이터 모델: { year, months: { 1: { line: {count, amount}, ... } | null, ... } }
  function emptyData(year) {
    const months = {};
    for (let m = 1; m <= 12; m++) months[m] = null;
    return { year, months, source: "" };
  }
  const val = (data, m, key, f) => {
    const md = data.months[m];
    return md && md[key] ? Number(md[key][f]) || 0 : 0;
  };
  const sum = (data, m, keys, f) => keys.reduce((s, k) => s + val(data, m, k, f), 0);
  const hasMonth = (data, m) => !!data.months[m];

  // ── 업로드 파싱 ─────────────────────────────────────────────
  function toNum(v) {
    if (v === null || v === undefined || v === "") return null;
    if (typeof v === "number") return v;
    const n = Number(String(v).replace(/[,\s원]/g, ""));
    return Number.isFinite(n) ? n : null;
  }

  // 기존 상품별매출액 파일(통합 시트 "YYYY 회계사랑기준")에서 숫자를 읽는다
  function parseExistingReport(wb) {
    const sheetName = wb.SheetNames.find((n) => n.includes("회계사랑"));
    if (!sheetName) return null;
    const ws = wb.Sheets[sheetName];
    const cell = (addr) => (ws[addr] ? ws[addr].v : null);
    const yearMatch = String(sheetName).match(/(20\d{2})/) || String(cell("A1") || "").match(/(20\d{2})/);
    const data = emptyData(yearMatch ? Number(yearMatch[1]) : new Date().getFullYear());
    for (let m = 1; m <= 12; m++) {
      const md = {};
      let any = false;
      PRODUCTS.forEach((p) => {
        const c = toNum(cell(p.countCol + rowOf(p, m)));
        const a = toNum(cell(p.amountCol + rowOf(p, m)));
        if (c !== null || a !== null) any = true;
        md[p.key] = { count: c || 0, amount: a || 0 };
      });
      data.months[m] = any ? md : null;
    }
    data.source = "기존 상품별매출액 파일";
    return data;
  }

  const sheetRows = (wb) => XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: "" });
  const norm = (s) => String(s).replace(/[\s_()\d]/g, "").toLowerCase();

  // 회계사랑 계정명 → 상품 (공백/밑줄/대소문자 무시)
  const ACCOUNT_MAP = {
    "전용선이용료": "line", "giga_vpn": "gigaVpn", "giga_metro": "gigaMetro", "데이타라인": "dataline",
    "my_vpn": "myVpn", "idc이용료": "idc", "보안장비임대료": "secRental", "회선장비임대료": "lineRental",
    "보안서비스": "secService", "설치비": "install", "유지수수료": "maintenance", "상품매출": "goods",
    "소프트웨어매출": "software", "잡이익": "misc",
  };
  const ACCOUNT_LOOKUP = Object.fromEntries(Object.entries(ACCOUNT_MAP).map(([k, v]) => [norm(k), v]));

  // 회계사랑 "회계원장" 엑셀 저장본: 헤더 [일자, 전표번호, 사용부서, 관리코드1, 관리코드2, 적요, 차변, 대변, 잔액]
  // 계정마다 ["<계정명>", " (45001) 전용선이용료", ...] 행으로 시작하고, 거래 1건 = 전표 1행, 월마다 <소계>/<누계> 행.
  // 매출액 = 대변 − 차변, 고객수 = 전표 건수 (월은 전표번호 앞 YYYYMMDD로 판단).
  // 반환: { year, entries: { month: { productKey: {count, amount} } }, unknown: [계정명...] }
  function parseLedger(wb) {
    const rows = sheetRows(wb);
    const header = (rows[0] || []).map((v) => String(v).trim());
    if (header[1] !== "전표번호" || !rows.some((r) => String(r[0]).includes("계정명"))) return null;
    const out = { year: null, entries: {}, unknown: [] };
    let key = null;
    for (const r of rows.slice(1)) {
      if (String(r[0]).includes("계정명")) {
        const name = String(r[1]).replace(/^\s*\(\d+\)\s*/, "").trim();
        key = ACCOUNT_LOOKUP[norm(name)] || null;
        if (!key) out.unknown.push(name);
        continue;
      }
      const m = String(r[1]).match(/^(20\d{2})(\d{2})\d{2}-/);
      if (!key || !m) continue; // 소계/누계/빈 행
      const year = Number(m[1]), month = Number(m[2]);
      if (out.year && out.year !== year) throw new Error(`한 파일에 ${out.year}년과 ${year}년 자료가 섞여 있습니다.`);
      out.year = year;
      const md = (out.entries[month] = out.entries[month] || {});
      const e = (md[key] = md[key] || { count: 0, amount: 0 });
      e.count += 1;
      e.amount += (toNum(r[7]) || 0) - (toNum(r[6]) || 0);
    }
    return out.year ? out : (out.unknown.length ? out : null);
  }

  // 회계사랑 "기간별손익계산서": 첫 행 [과목, 2026년01월, ...], 매출액/소프트웨어/상품/용역매출, 잡이익 행
  // 반환: { year, months: { month: {sales, software, goods, service, misc} } }
  function parsePnl(wb) {
    const rows = sheetRows(wb);
    if (!rows.length || norm(rows[0][0]) !== "과목") return null;
    const cols = [];
    rows[0].forEach((h, i) => { const m = String(h).match(/(20\d{2})년\s*(\d{1,2})월/); if (m) cols.push({ i, year: +m[1], month: +m[2] }); });
    if (!cols.length) return null;
    const find = (re) => rows.find((r) => re.test(String(r[0]).replace(/\s/g, "")));
    const lines = {
      sales: find(/^\[\d+\]매출액$/), software: find(/소프트웨어매출$/), goods: find(/상품매출$/),
      service: find(/용역매출$/), misc: find(/잡이익$/),
    };
    const out = { year: cols[0].year, months: {} };
    cols.forEach((c) => {
      if (c.year !== out.year) return;
      const o = {};
      Object.entries(lines).forEach(([k, r]) => { o[k] = r ? toNum(r[c.i]) : null; });
      out.months[c.month] = o;
    });
    return out;
  }

  // ── 화면 ────────────────────────────────────────────────────
  const fmt = (n) => (n ? Math.round(n).toLocaleString("ko-KR") : "-");
  const pct = (a, total) => (total ? (a / total * 100).toFixed(1) + "%" : "-");
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function blockTable(data, block, title) {
    const ps = PRODUCTS.filter((p) => p.block === block);
    let h = `<table class="ps-table"><thead><tr><th rowspan="2">${esc(title)}</th>`;
    ps.forEach((p) => { h += `<th colspan="2">${esc(p.name)}</th>`; });
    h += "</tr><tr>" + ps.map(() => "<th>고객수</th><th>매출액</th>").join("") + "</tr></thead><tbody>";
    for (let m = 1; m <= 12; m++) {
      h += `<tr class="${hasMonth(data, m) ? "" : "ps-empty"}"><th>${m}월</th>`;
      ps.forEach((p) => { h += `<td>${fmt(val(data, m, p.key, "count"))}</td><td>${fmt(val(data, m, p.key, "amount"))}</td>`; });
      h += "</tr>";
    }
    h += `<tr class="ps-total"><th>합계</th>`;
    ps.forEach((p) => {
      let c = 0, a = 0;
      for (let m = 1; m <= 12; m++) { c += val(data, m, p.key, "count"); a += val(data, m, p.key, "amount"); }
      h += `<td>${fmt(c)}</td><td>${fmt(a)}</td>`;
    });
    return h + "</tr></tbody></table>";
  }

  function summaryTable(data) {
    let h = `<table class="ps-table ps-summary"><thead><tr><th>${data.year}</th><th>용역매출</th><th>상품매출</th><th>소프트웨어매출</th><th>고객수</th><th>매출액</th></tr></thead><tbody>`;
    const tot = [0, 0, 0, 0, 0];
    for (let m = 1; m <= 12; m++) {
      const r = [sum(data, m, SERVICE_KEYS, "amount"), val(data, m, "goods", "amount"), val(data, m, "software", "amount"),
        sum(data, m, TOTAL_KEYS, "count"), sum(data, m, TOTAL_KEYS, "amount")];
      r.forEach((v, i) => { tot[i] += v; });
      h += `<tr class="${hasMonth(data, m) ? "" : "ps-empty"}"><th>${m}월</th>${r.map((v) => `<td>${fmt(v)}</td>`).join("")}</tr>`;
    }
    h += `<tr class="ps-total"><th>총 매출액</th>${tot.map((v) => `<td>${fmt(v)}</td>`).join("")}</tr>`;
    return h + "</tbody></table>";
  }

  function renderIntegrated(data) {
    return `
      <h3 class="ps-h">${data.year}년 용역매출 (1)</h3>
      <div class="ps-scroll">${blockTable(data, "top", data.year + "년")}</div>
      <h3 class="ps-h">용역매출 (2) · 상품매출 · 소프트웨어 매출 · 잡이익</h3>
      <div class="ps-scroll">${blockTable(data, "bottom", "")}</div>
      <h3 class="ps-h">월별 요약</h3>
      <div class="ps-scroll">${summaryTable(data)}</div>`;
  }

  function renderMonth(data, m) {
    if (!hasMonth(data, m)) return `<p class="desc">${data.year}년 ${m}월 자료가 없습니다.</p>`;
    const total = sum(data, m, TOTAL_KEYS, "amount");
    const svcC = sum(data, m, SERVICE_KEYS, "count"), svcA = sum(data, m, SERVICE_KEYS, "amount");
    const row = (name, c, a, cls = "") => `<tr class="${cls}"><th>${esc(name)}</th><td>${fmt(c)}</td><td>${fmt(a)}</td><td>${pct(a, total)}</td></tr>`;
    const head = "<thead><tr><th>상품명</th><th>건수</th><th>매출액</th><th>비중</th></tr></thead>";
    const tail = (cls) =>
      row("용역매출", svcC, svcA, cls) +
      row("상품매출", val(data, m, "goods", "count"), val(data, m, "goods", "amount")) +
      row("소프트웨어매출", val(data, m, "software", "count"), val(data, m, "software", "amount")) +
      `<tr class="ps-total"><th>총매출액</th><td>${fmt(sum(data, m, TOTAL_KEYS, "count"))}</td><td>${fmt(total)}</td><td></td></tr>`;

    let left = `<table class="ps-table ps-month">${head}<tbody>`;
    PRODUCTS.filter((p) => SERVICE_KEYS.includes(p.key)).forEach((p) => {
      left += row(p.name, val(data, m, p.key, "count"), val(data, m, p.key, "amount"));
    });
    left += tail("ps-sub") + "</tbody></table>";

    let right = `<table class="ps-table ps-month">${head.replace("</tr>", "<th>비고</th></tr>")}<tbody>`;
    const withNote = (html, note) => html.replace("</tr>", `<td class="ps-note">${esc(note || "")}</td></tr>`);
    GROUPS.forEach((g) => {
      right += withNote(row(g.name, sum(data, m, g.keys, "count"), sum(data, m, g.keys, "amount")), g.note);
    });
    right += tail("ps-sub").split("</tr>").filter(Boolean)
      .map((r, i) => withNote(r + "</tr>", i === 1 ? "1회성 매출" : "")).join("");
    right += "</tbody></table>";

    const misc = val(data, m, "misc", "amount");
    return `
      <h3 class="ps-h">${data.year}년 ${m}월</h3>
      <div class="ps-month-wrap"><div class="ps-scroll">${left}</div><div class="ps-scroll">${right}</div></div>
      ${misc ? `<p class="desc">잡이익(기타) ${fmt(misc)}원은 원본 양식과 같이 총매출액에 포함하지 않습니다.</p>` : ""}`;
  }

  // 이번 업로드의 회계원장이 기존 보고서 값을 바꾼 칸 (어디가 달라졌는지 확인용)
  function renderChanges(changes) {
    if (!changes.length) return "";
    const sign = (n) => (n > 0 ? "+" : n < 0 ? "−" : "") + fmt(Math.abs(n));
    let h = `<h3 class="ps-h">기존 보고서 대비 바뀐 칸 (회계원장 기준으로 수정됨)</h3><div class="ps-scroll"><table class="ps-table ps-summary">
      <thead><tr><th>월</th><th>상품</th><th>기존 고객수</th><th>기존 매출액</th><th>원장 고객수</th><th>원장 매출액</th><th>고객수 차이</th><th>매출액 차이</th></tr></thead><tbody>`;
    changes.slice().sort((a, b) => a.m - b.m).forEach((c) => {
      h += `<tr><th>${c.m}월</th><th>${esc(c.name)}</th><td>${fmt(c.oldC)}</td><td>${fmt(c.oldA)}</td><td>${fmt(c.newC)}</td><td>${fmt(c.newA)}</td>
        <td class="${c.newC !== c.oldC ? "ps-diff" : ""}">${sign(c.newC - c.oldC)}</td><td class="${Math.round(c.newA) !== Math.round(c.oldA) ? "ps-diff" : ""}">${sign(c.newA - c.oldA)}</td></tr>`;
    });
    return h + "</tbody></table></div>";
  }

  // 손익계산서와 월별 합계 대조 (원장을 반영한 달만 의미 있음. 지난 달은 결산 후 수정으로 차이 날 수 있음)
  function renderPnlCheck(data, pnl) {
    if (!pnl || pnl.year !== data.year) return "";
    const items = [
      ["용역매출", "service", (m) => sum(data, m, SERVICE_KEYS, "amount")],
      ["상품매출", "goods", (m) => val(data, m, "goods", "amount")],
      ["소프트웨어매출", "software", (m) => val(data, m, "software", "amount")],
    ];
    let h = `<h3 class="ps-h">기간별손익계산서 대조</h3><div class="ps-scroll"><table class="ps-table ps-summary"><thead><tr><th>월</th>`;
    items.forEach(([n]) => { h += `<th>${n} (이 표)</th><th>손익계산서</th>`; });
    h += "<th>결과</th></tr></thead><tbody>";
    Object.keys(pnl.months).map(Number).sort((a, b) => a - b).forEach((m) => {
      if (!hasMonth(data, m)) return;
      let ok = true;
      h += `<tr><th>${m}월</th>`;
      items.forEach(([, k, f]) => {
        const mine = f(m), theirs = pnl.months[m][k] || 0;
        const same = Math.round(mine) === Math.round(theirs);
        if (!same) ok = false;
        h += `<td>${fmt(mine)}</td><td class="${same ? "" : "ps-diff"}">${fmt(theirs)}</td>`;
      });
      h += `<td class="${ok ? "ps-ok" : "ps-diff"}">${ok ? "일치" : "차이 있음"}</td></tr>`;
    });
    return h + `</tbody></table></div>
      <p class="desc">이번에 회계원장으로 반영한 달은 일치해야 합니다. 예전에 작성한 달은 그 뒤 결산 수정으로 차이가 날 수 있습니다.</p>`;
  }

  // ── 엑셀 다운로드 ───────────────────────────────────────────
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  const colNum = (letters) => letters.split("").reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
  const colLetters = (n) => { let s = ""; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };

  // 템플릿에 쓰인 단순 수식(셀 참조, '시트'!셀, SUM(범위), + - * /, 괄호, 숫자)만 계산하는 작은 계산기
  function makeEvaluator(wb) {
    const memo = new Map();
    function cellValue(ws, addr) {
      const key = ws.name + "!" + addr;
      if (memo.has(key)) return memo.get(key);
      memo.set(key, 0); // 순환 참조 방지
      const v = ws.getCell(addr).value;
      let r;
      if (v && typeof v === "object" && v.formula) r = evalFormula(ws, v.formula);
      else if (v && typeof v === "object" && v.sharedFormula) r = evalFormula(ws, ws.getCell(addr).formula);
      else r = typeof v === "number" ? v : 0;
      memo.set(key, r);
      return r;
    }
    function evalFormula(ws, f) {
      const toks = f.match(/'[^']+'!\$?[A-Z]+\$?\d+(?::\$?[A-Z]+\$?\d+)?|[A-Za-z]+\(|\$?[A-Z]+\$?\d+(?::\$?[A-Z]+\$?\d+)?|\d+(?:\.\d+)?|[-+*/()]/g) || [];
      let i = 0;
      const ref = (t) => {
        let sheet = ws, a = t;
        const m = t.match(/^'([^']+)'!(.*)$/);
        if (m) { sheet = wb.getWorksheet(m[1]); a = m[2]; }
        a = a.replace(/\$/g, "");
        if (!sheet) return [NaN];
        if (!a.includes(":")) return [cellValue(sheet, a)];
        const [p, q] = a.split(":").map((x) => x.match(/([A-Z]+)(\d+)/));
        const vals = [];
        for (let c = colNum(p[1]); c <= colNum(q[1]); c++)
          for (let r = Number(p[2]); r <= Number(q[2]); r++) vals.push(cellValue(sheet, colLetters(c) + r));
        return vals;
      };
      function primary() {
        const t = toks[i++];
        if (t === "(") { const v = expr(); i++; return v; }
        if (t === "-") return -primary();
        if (/^SUM\($/i.test(t)) {
          let s = 0;
          while (toks[i] !== ")" && i < toks.length) { const tt = toks[i++]; if (tt !== ",") s += ref(tt).reduce((x, y) => x + y, 0); }
          i++;
          return s;
        }
        if (/^\d/.test(t)) return Number(t);
        return ref(t)[0];
      }
      function term() {
        let v = primary();
        while (toks[i] === "*" || toks[i] === "/") { const op = toks[i++]; const w = primary(); v = op === "*" ? v * w : v / w; }
        return v;
      }
      function expr() {
        let v = term();
        while (toks[i] === "+" || toks[i] === "-") { const op = toks[i++]; const w = term(); v = op === "+" ? v + w : v - w; }
        return v;
      }
      return expr();
    }
    return { cellValue };
  }

  async function buildWorkbook(data) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(b64ToBytes(window.HILINE_PRODUCT_SALES_TEMPLATE_B64));
    const y = wb.getWorksheet(TEMPLATE_SHEET);
    const newSheet = `${data.year} 회계사랑기준`;

    // 연도 반영: 시트 이름 + 이 시트를 참조하는 수식 + 제목
    if (newSheet !== TEMPLATE_SHEET) {
      y.name = newSheet;
      wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((c) => {
        const v = c.value;
        if (v && typeof v === "object" && v.formula && v.formula.includes(TEMPLATE_SHEET))
          c.value = { formula: v.formula.split(TEMPLATE_SHEET).join(newSheet) };
      })));
    }
    y.getCell("A1").value = `${data.year}년`;
    y.getCell("Q1").value = data.year;
    for (let m = 1; m <= 12; m++) {
      const ws = wb.getWorksheet(`월보고서(${m}월)`);
      if (ws) ws.getCell("A1").value = `${data.year}년 ${m}월`;
    }

    // 입력 칸 채우기 (자료 없는 달은 원본처럼 빈칸)
    for (let m = 1; m <= 12; m++) {
      PRODUCTS.forEach((p) => {
        const md = data.months[m];
        y.getCell(p.countCol + rowOf(p, m)).value = md ? val(data, m, p.key, "count") : null;
        y.getCell(p.amountCol + rowOf(p, m)).value = md ? val(data, m, p.key, "amount") : null;
      });
    }

    // 원본에서 숫자 0으로 박혀 있던 소프트웨어 비중도 수식으로
    for (let m = 1; m <= 12; m++) {
      const ws = wb.getWorksheet(`월보고서(${m}월)`);
      if (!ws) continue;
      ws.getCell("D16").value = { formula: "C16/C17" };
      ws.getCell("I16").value = { formula: "H16/H17" };
    }

    // 수식 결과 미리 계산해서 넣기 (ExcelJS는 수식을 계산하지 않음)
    const ev = makeEvaluator(wb);
    wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((c) => {
      const v = c.value;
      if (v && typeof v === "object" && (v.formula || v.sharedFormula)) {
        const r = ev.cellValue(ws, c.address);
        const formula = v.formula || c.formula;
        c.value = { formula, result: Number.isFinite(r) ? r : { error: "#DIV/0!" } };
      }
    })));
    wb.calcProperties = Object.assign(wb.calcProperties || {}, { fullCalcOnLoad: true });
    return wb;
  }

  async function download(data, setStatus) {
    setStatus("다운로드 준비 중...");
    try {
      const wb = await buildWorkbook(data);
      const buf = await wb.xlsx.writeBuffer();
      const blob = new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${data.year}년 상품별매출액.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus("다운로드했습니다.", "success");
    } catch (e) {
      console.error(e);
      setStatus("엑셀 만들기 실패: " + e.message, "error");
    }
  }

  // ── 서버 저장 (data/store/) ─────────────────────────────────
  const STORE_PREFIX = "hiline_product_sales_";
  const SERVER = /^https?:$/.test(location.protocol) ? location.origin
    : location.protocol === "file:" ? "http://localhost:8787" : null;

  async function loadSavedAll() {
    if (!SERVER) throw new Error("서버 주소를 알 수 없음");
    const h = await fetch(`${SERVER}/__hiline/health`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null), () => null);
    if (!h) throw new Error("도우미 서버에 연결할 수 없습니다. tools/helper-server/start-server-now.bat을 실행해주세요");
    if (!(h.features || []).includes("store:product_sales"))
      throw new Error("도우미 서버가 예전 코드로 떠 있어 저장된 자료를 읽을 수 없습니다. tools/helper-server/start-server-now.bat을 다시 실행하면 새 코드로 자동 교체됩니다");
    const r = await fetch(`${SERVER}/__hiline/store`, { cache: "no-store" });
    if (!r.ok) throw new Error("서버 응답 " + r.status);
    const items = (await r.json()).items || {};
    const out = {};
    Object.entries(items).forEach(([k, v]) => {
      const m = k.match(/^hiline_product_sales_(\d{4})$/);
      if (!m) return;
      try { out[m[1]] = JSON.parse(v); } catch (e) { console.error("저장본 형식 오류", k, e); }
    });
    return out;
  }

  async function saveToServer(data) {
    if (!SERVER) throw new Error("서버 주소를 알 수 없음");
    const body = JSON.stringify({ year: data.year, months: data.months, savedAt: new Date().toISOString() });
    const r = await fetch(`${SERVER}/__hiline/store/${STORE_PREFIX}${data.year}`, {
      method: "PUT", headers: { "Content-Type": "text/plain;charset=utf-8" }, body,
    });
    if (!r.ok) {
      let msg = "서버 응답 " + r.status;
      try { msg = (await r.json()).error || msg; } catch { /* 무시 */ }
      throw new Error(msg);
    }
  }

  // ── 초기화 ──────────────────────────────────────────────────
  function init(root) {
    let data = null;
    let pnl = null; // 마지막으로 올린 기간별손익계산서 (대조용)
    let changes = []; // 마지막 업로드에서 회계원장이 기존 값을 바꾼 칸 [{m, name, oldC, oldA, newC, newA}]
    let tab = "all";
    const statusEl = root.querySelector("#ps-status");
    const resultEl = root.querySelector("#ps-result");
    const setStatus = (msg, type) => {
      statusEl.textContent = msg || "";
      statusEl.className = "status-msg" + (type ? " " + type : "");
    };
    const saveStateEl = root.querySelector("#ps-save-state");
    const yearSel = root.querySelector("#ps-year");
    let saved = {}; // 연도 → 저장본
    const setSaveState = (msg, warn) => {
      saveStateEl.textContent = msg;
      saveStateEl.classList.toggle("ps-save-warn", !!warn);
    };
    const fmtTime = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString("ko-KR"); };

    function fillYears() {
      const years = Object.keys(saved).sort().reverse();
      yearSel.innerHTML = years.map((y) => `<option value="${y}">${y}년</option>`).join("");
      yearSel.style.display = years.length > 1 ? "" : "none";
      if (data) yearSel.value = String(data.year);
    }
    function showSaved(year) {
      const sv = saved[year];
      if (!sv) return;
      data = { year: Number(sv.year), months: sv.months, source: "저장본" };
      pnl = null; changes = []; tab = "all";
      downloadBtn.style.display = "";
      renderResult();
      setSaveState(`저장된 자료: ${data.year}년 (마지막 저장 ${fmtTime(sv.savedAt)})`);
    }
    async function persist() {
      try {
        await saveToServer(data);
        saved[data.year] = { year: data.year, months: data.months, savedAt: new Date().toISOString() };
        fillYears();
        setSaveState(`저장됨: ${data.year}년 (${fmtTime(saved[data.year].savedAt)}) — 다음에 열면 이 자료가 바로 보입니다.`);
      } catch (e) {
        setSaveState(`⚠ 저장 실패(${e.message}) — 도우미 서버(start-server-now.bat)가 켜져 있어야 저장됩니다. 지금 화면의 다운로드는 가능합니다.`, true);
      }
    }

    function renderResult() {
      if (!data) { resultEl.innerHTML = ""; return; }
      let tabs = `<div class="pdf-tabs ps-tabs"><button class="pdf-tab ${tab === "all" ? "active" : ""}" data-tab="all">통합 (${data.year} 회계사랑기준)</button>`;
      for (let m = 1; m <= 12; m++)
        tabs += `<button class="pdf-tab ${String(m) === tab ? "active" : ""} ${hasMonth(data, m) ? "" : "ps-tab-empty"}" data-tab="${m}">${m}월</button>`;
      tabs += "</div>";
      const body = tab === "all" ? renderChanges(changes) + renderIntegrated(data) + renderPnlCheck(data, pnl) : renderMonth(data, Number(tab));
      resultEl.innerHTML = `${tabs}<div class="card ps-pane">${body}</div>`;
      resultEl.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => { tab = b.dataset.tab; renderResult(); }));
    }

    // 여러 파일을 한 번에 받는다. 순서: 기존 보고서(기준) → 회계원장(해당 월 덮어쓰기) → 손익계산서(대조·잡이익)
    async function handleFiles(fileList) {
      const files = Array.from(fileList || []);
      if (!files.length) return;
      setStatus("파일 읽는 중...");
      const msgs = [], warns = [];
      changes = [];
      try {
        const parsed = [];
        for (const f of files) {
          const wb = XLSX.read(new Uint8Array(await f.arrayBuffer()), { type: "array" });
          const report = parseExistingReport(wb);
          if (report) { parsed.push({ kind: "report", f, v: report }); continue; }
          const ledger = parseLedger(wb);
          if (ledger) { parsed.push({ kind: "ledger", f, v: ledger }); continue; }
          const pnl = parsePnl(wb);
          if (pnl) { parsed.push({ kind: "pnl", f, v: pnl }); continue; }
          warns.push(`"${f.name}": 알 수 없는 형식이라 건너뜀 (회계원장·기간별손익계산서·상품별매출액 파일만 가능)`);
        }
        const order = { report: 0, ledger: 1, pnl: 2 };
        parsed.sort((a, b) => order[a.kind] - order[b.kind]);

        // 같은 업로드 안의 회계원장은 월·상품별로 합친다(같은 계정이 두 파일에 있으면 합산)
        const ledgerMonths = {};
        const touched = new Set(); // 이번 업로드에서 회계원장으로 채운 달
        for (const p of parsed) {
          const year = p.v.year;
          if (p.kind === "report") {
            data = p.v; pnl = null;
            msgs.push(`"${p.f.name}"에서 ${year}년 기존 자료를 불러옴`);
            continue;
          }
          if (!year) { warns.push(`"${p.f.name}": 날짜를 찾지 못함`); continue; }
          if (data && data.year !== year) {
            warns.push(`"${p.f.name}"는 ${year}년 자료라 ${data.year}년 화면에 넣지 않음`);
            continue;
          }
          if (!data) data = emptyData(year);
          if (p.kind === "ledger") {
            if (p.v.unknown.length) warns.push(`"${p.f.name}": 상품에 연결되지 않은 계정 ${p.v.unknown.join(", ")} (제외됨)`);
            Object.entries(p.v.entries).forEach(([m, md]) => {
              const acc = (ledgerMonths[m] = ledgerMonths[m] || {});
              Object.entries(md).forEach(([k, e]) => {
                const t = (acc[k] = acc[k] || { count: 0, amount: 0 });
                t.count += e.count; t.amount += e.amount;
              });
            });
            msgs.push(`"${p.f.name}" 회계원장 반영 (${Object.keys(p.v.entries).map((m) => m + "월").join(", ")})`);
          } else {
            // 원장보다 나중에 적용: 해당 월의 원장 결과가 먼저 data에 들어가 있어야 잡이익 보충/대조가 맞다
            applyLedgerMonths();
            pnl = p.v;
            Object.entries(pnl.months).forEach(([m, o]) => {
              if (!touched.has(m)) return; // 예전 달은 기존 보고서 값 그대로
              const md = data.months[m];
              if (md && o.misc !== null && !(md.misc && (md.misc.amount || md.misc.count)))
                md.misc = { count: 0, amount: o.misc }; // 잡이익 원장이 없으면 손익계산서 금액으로
            });
            msgs.push(`"${p.f.name}" 손익계산서로 월별 합계 대조`);
          }
        }
        applyLedgerMonths();

        function applyLedgerMonths() {
          Object.entries(ledgerMonths).forEach(([m, md]) => {
            const cur = data.months[m] || Object.fromEntries(PRODUCTS.map((p) => [p.key, { count: 0, amount: 0 }]));
            const hadData = !!data.months[m];
            Object.entries(md).forEach(([k, e]) => {
              const old = cur[k] || { count: 0, amount: 0 };
              if (hadData && (old.count !== e.count || Math.round(old.amount) !== Math.round(e.amount))) {
                const p = PRODUCTS.find((x) => x.key === k);
                changes.push({ m: Number(m), name: p ? p.name : k, oldC: old.count, oldA: old.amount, newC: e.count, newA: e.amount });
              }
              cur[k] = { count: e.count, amount: e.amount };
            });
            data.months[m] = cur;
            touched.add(m);
            delete ledgerMonths[m];
          });
        }

        if (!data) { setStatus(warns.join(" / ") || "불러온 자료가 없습니다.", "error"); return; }
        tab = "all";
        downloadBtn.style.display = "";
        renderResult();
        setStatus([...msgs, ...warns.map((w) => "⚠ " + w)].join(" / "), warns.length ? "error" : "success");
        await persist();
      } catch (e) {
        console.error(e);
        setStatus("파일을 읽지 못했습니다: " + e.message, "error");
      } finally {
        fileInput.value = "";
      }
    }

    const dropZone = root.querySelector("#ps-dropzone");
    const fileInput = root.querySelector("#ps-file");
    const downloadBtn = root.querySelector("#ps-download-btn");
    dropZone.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", (e) => handleFiles(e.target.files));
    ["dragenter", "dragover"].forEach((evt) => dropZone.addEventListener(evt, (e) => { e.preventDefault(); dropZone.classList.add("dragover"); }));
    ["dragleave", "drop"].forEach((evt) => dropZone.addEventListener(evt, (e) => { e.preventDefault(); dropZone.classList.remove("dragover"); }));
    dropZone.addEventListener("drop", (e) => handleFiles(e.dataTransfer.files));
    yearSel.addEventListener("change", () => showSaved(yearSel.value));

    // 열 때 저장본 불러오기 (가장 최근 연도)
    setSaveState("저장된 자료 확인 중...");
    loadSavedAll().then((all) => {
      saved = all;
      const years = Object.keys(saved).sort();
      fillYears();
      if (years.length) showSaved(years[years.length - 1]);
      else setSaveState("저장된 자료가 없습니다. 파일을 올리면 자동으로 저장되고, 다운로드 버튼이 나타납니다.");
    }).catch((e) => {
      setSaveState(`⚠ 저장된 자료를 불러오지 못했습니다 — ${e.message}. 그 뒤 이 메뉴를 다시 열면 저장된 자료와 다운로드 버튼이 나타납니다. (파일을 직접 올려서 보고 받는 것은 지금도 가능)`, true);
    });
    downloadBtn.addEventListener("click", () => data && download(data, setStatus));
  }

  window.HilineProductSalesTool = { init, _buildWorkbook: buildWorkbook, _parseExistingReport: parseExistingReport, _parseLedger: parseLedger, _parsePnl: parsePnl };
})();
