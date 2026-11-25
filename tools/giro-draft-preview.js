/*
 * 지로청구서 자동기안 — 오늘 기안 대상 미리보기
 * 목록의 원본은 도우미 서버가 읽는 etc/지로납부번호.xlsx(자동기안이 실제로 쓰는 파일)다.
 * 서버가 켜져 있으면 열 때마다 그 파일을 읽어 오늘 날짜(10일/20일/25일/말일) 항목을 보여주고,
 * 각 행의 지로번호/전자납부번호/금액을 화면에서 바로 고치면 그 엑셀 파일에 저장된다.
 * "다시 업로드"도 서버의 엑셀 파일을 통째로 교체한다(덮어쓰기 전 파일은 data/giro-backups/에 보관).
 * localStorage는 서버가 꺼져 있을 때 미리보기만 보여주기 위한 캐시다
 * (예전엔 업로드가 localStorage에만 저장돼 자동기안에 반영되지 않는 문제가 있었다).
 * 로그인·실제 기안 자동화는 브라우저 페이지에서 할 수 없어(외부 사이트 로그인 세션을 다뤄야 함),
 * tools/helper-server/server.js(로컬 Node + Playwright 통합 도우미 서버)가 담당한다. 이 화면은 미리보기만 한다.
 */
(function () {
  const STORAGE_KEY = "hiline-giro-rows-v1";
  const STORAGE_META_KEY = "hiline-giro-meta-v1";

  function cleanNumberStr(v) {
    if (v === null || v === undefined) return "";
    return String(v).replace(/[\t\s]/g, "").trim();
  }

  // 서식 있는 텍스트/수식 셀도 문자열로 펼친다 (그냥 String()하면 "[object Object]"가 됨)
  function cellText(v) {
    if (v === null || v === undefined) return "";
    if (typeof v === "object") {
      if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join("");
      if ("result" in v) return cellText(v.result);
      if ("text" in v) return String(v.text);
    }
    return String(v);
  }

  function escapeHtml(v) {
    return String(v === null || v === undefined ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function normalizeRowDate(v) {
    return String(v || "").trim().replace(/자$/, "");
  }

  // 오늘이 10일/20일/25일/말일 중 하나면 "10일"/"20일"/"25일"/"말일"을, 아니면 null을 반환
  function todayTargetDate() {
    const today = new Date();
    const dom = today.getDate();
    const lastDom = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
    if (dom === lastDom) return "말일";
    if (dom === 10 || dom === 20 || dom === 25) return `${dom}일`;
    return null;
  }

  // 날짜 필터 없이 시트의 모든 행을 파싱해서 저장해둔다 (매번 업로드하지 않고도 다른 날짜를 다시 계산할 수 있도록)
  async function parseAllRows(file) {
    const buf = await file.arrayBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.worksheets[0];

    const rows = [];
    let lastVendor = "";
    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const dateVal = cellText(row.getCell(1).value).trim();
      if (!dateVal) continue;

      let vendor = cellText(row.getCell(2).value).trim();
      if (vendor) lastVendor = vendor;
      else vendor = lastVendor;

      const amount = Number(row.getCell(3).value) || 0;
      const giroNo = cleanNumberStr(cellText(row.getCell(4).value));
      const epayNo = cleanNumberStr(cellText(row.getCell(5).value));

      let type, value;
      if (giroNo) {
        type = "지로번호";
        value = giroNo;
      } else if (vendor === "전기요금") {
        type = "고객번호";
        value = epayNo;
      } else {
        type = "전자납부번호";
        value = epayNo;
      }

      rows.push({ row: r, 납부일자: normalizeRowDate(dateVal), 거래처: vendor, 금액: amount, giroNo, epayNo, type, value });
    }
    return rows;
  }

  function saveRows(rows, fileName) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(rows));
    localStorage.setItem(STORAGE_META_KEY, JSON.stringify({ fileName, savedAt: new Date().toISOString() }));
  }

  function loadRows() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function loadMeta() {
    try {
      const raw = localStorage.getItem(STORAGE_META_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  // 수정/추가 칸 하나 (라벨 + 입력칸)
  function fieldHtml(label, cls, value, extra = "") {
    return `<label class="gd-field">${label}
      <input class="${cls}" value="${escapeHtml(value)}" autocomplete="off" ${extra}></label>`;
  }

  // 수정·추가 행이 같은 모양이라 같이 쓴다 (r이 없으면 새 항목 추가용 빈 행)
  function editRowHtml(r, { isNew = false } = {}) {
    const vendor = r ? r.거래처 : "";
    const epayLabel = vendor === "전기요금" ? "고객번호 (엑셀 전자납부번호 칸)" : "전자납부번호";
    return `<tr ${isNew ? 'data-new="1"' : `data-row="${r.row}"`} class="gd-editing">
      <td>
        ${fieldHtml("거래처", "gd-edit-vendor", vendor, 'list="gd-vendor-list"')}
        ${isNew ? '<div class="gd-sub" style="margin-top:4px;">새 항목</div>' : `<div class="gd-sub" style="margin-top:4px;">엑셀 ${r.row}행</div>`}
      </td>
      <td>
        ${fieldHtml('지로번호 <span style="opacity:.8;">(없으면 비워두기)</span>', "gd-edit-giro", r ? r.giroNo : "", 'inputmode="numeric"')}
        ${fieldHtml(epayLabel, "gd-edit-epay", r ? r.epayNo : "", 'inputmode="numeric"')}
      </td>
      <td>${fieldHtml("금액(원)", "gd-edit-amount", r ? r.금액 : "", 'inputmode="numeric" style="text-align:right;"')}</td>
      <td class="gd-center"><span class="gd-sub">${isNew ? "저장하면 목록에 추가" : "수정 중"}</span></td>
      <td>
        <div class="gd-actions">
          <button type="button" class="btn ${isNew ? "gd-add-save" : "gd-edit-save"}">${isNew ? "추가" : "저장"}</button>
          <button type="button" class="btn gd-edit-cancel" style="background:#6b7280;">취소</button>
        </div>
      </td>
    </tr>`;
  }

  // editable: 서버 엑셀과 연결돼 있어 수정/추가/삭제가 가능한지
  // editingRow: 수정 중인 엑셀 행번호 / adding: 새 항목 입력 중 / confirmDeleteRow: 삭제 확인 대기 중인 행
  function renderTable(rows, { editable = false, editingRow = null, adding = false, confirmDeleteRow = null, vendors = [], highlightRow = null } = {}) {
    const busy = editingRow !== null || adding;
    const addBtn = editable && !busy
      ? `<button type="button" class="btn gd-add-btn" style="margin:8px 0 0; padding:5px 12px; font-size:13px;">+ 항목 추가</button>`
      : "";
    if (rows.length === 0 && !adding) {
      return `<p class="desc">해당 날짜에 등록할 항목이 없습니다.</p>${addBtn}`;
    }
    const body = rows
      .map((r) => {
        if (editable && editingRow === r.row) return editRowHtml(r);
        const auto = r.type === "지로번호" || r.type === "고객번호" || r.type === "전자납부번호";
        const tag = auto
          ? `<span class="badge" style="background:#dcfce7; color:#166534; white-space:nowrap;">자동 기안 대상</span>`
          : `<span class="badge" style="white-space:nowrap;">수동(추후 지원)</span>`;
        let numText;
        if (r.type === "지로번호") {
          numText = `<div>지로번호 ${escapeHtml(r.value)}</div>` +
            (r.epay ? `<div class="gd-sub">전자납부번호 ${escapeHtml(r.epay)}</div>` : "");
        } else {
          numText = `<div>${escapeHtml(r.type)} ${escapeHtml(r.value)}</div>`;
        }
        let actionCell = "";
        if (editable) {
          const dis = busy ? "disabled" : "";
          actionCell = confirmDeleteRow === r.row
            ? `<td><div class="gd-actions">
                <button type="button" class="btn gd-del-confirm" style="background:#b91c1c;">삭제 확인</button>
                <button type="button" class="btn gd-del-cancel" style="background:#6b7280;">취소</button>
              </div></td>`
            : `<td><div class="gd-actions">
                <button type="button" class="btn gd-edit-btn" ${dis}>수정</button>
                <button type="button" class="btn gd-del-btn" style="background:#fff; color:#b91c1c; border:1px solid #fecaca;" ${dis}>삭제</button>
              </div></td>`;
        }
        const rowStyle = confirmDeleteRow === r.row ? ' style="background:#fef2f2;"' : highlightRow === r.row ? ' style="background:#f0fdf4;"' : "";
        return `<tr data-row="${r.row}"${rowStyle}>
          <td>${escapeHtml(r.거래처)}${r.row ? `<div class="gd-sub">엑셀 ${r.row}행</div>` : ""}</td>
          <td class="gd-num">${numText}</td>
          <td class="gd-amount">${r.금액.toLocaleString()}원</td>
          <td class="gd-center">${tag}</td>${actionCell}
        </tr>`;
      })
      .join("") + (editable && adding ? editRowHtml(null, { isNew: true }) : "");
    const total = rows.reduce((s, r) => s + r.금액, 0);
    const datalist = `<datalist id="gd-vendor-list">${vendors.map((v) => `<option value="${escapeHtml(v)}">`).join("")}</datalist>`;
    return `<div style="overflow-x:auto;">
    <table class="gd-table" style="min-width:${editable ? 680 : 560}px;">
      <colgroup>
        <col style="width:20%;"><col><col style="width:17%;"><col style="width:118px;">${editable ? '<col style="width:84px;">' : ""}
      </colgroup>
      <thead><tr><th>거래처</th><th>번호</th><th>금액</th><th>처리</th>${editable ? "<th>관리</th>" : ""}</tr></thead>
      <tbody>${body}</tbody>
    </table></div>${datalist}
    <p class="desc" style="margin-top:8px;">총 ${rows.length}건 / 합계 ${total.toLocaleString()}원</p>${addBtn}`;
  }

  const HELPER_URL = "http://localhost:8787";
  const BUSY_STATES = ["launching-chrome", "waiting-login", "running"];
  const STATE_LABEL = {
    idle: "대기 중",
    "launching-chrome": "Chrome 실행 중...",
    "waiting-login": "로그인 대기 중 — 열린 Chrome 창에서 biz.giro.or.kr에 로그인해주세요",
    running: "자동 기안 진행 중...",
    done: "완료",
    error: "오류 발생",
  };

  async function fetchHelperStatus() {
    const res = await fetch(`${HELPER_URL}/giro/status`, { cache: "no-store" });
    if (!res.ok) throw new Error("status fetch failed");
    return res.json();
  }

  function initGiroDraftTool(root) {
    const dropZone = root.querySelector("#gd-dropzone");
    const fileInput = root.querySelector("#gd-file-input");
    const status = root.querySelector("#gd-status");
    const resultEl = root.querySelector("#gd-result");
    const metaEl = root.querySelector("#gd-meta");
    const dateSelect = root.querySelector("#gd-date-select");
    const runBtn = root.querySelector("#gd-run-btn");
    const helperStatusEl = root.querySelector("#gd-helper-status");
    const runStatusEl = root.querySelector("#gd-run-status");
    const runLogEl = root.querySelector("#gd-run-log");
    const unregisteredEl = root.querySelector("#gd-unregistered");
    const unregisteredListEl = root.querySelector("#gd-unregistered-list");
    const retryBtn = root.querySelector("#gd-retry-btn");
    const dismissBtn = root.querySelector("#gd-dismiss-btn");
    const retryShiftedNote = root.querySelector("#gd-retry-shifted-note");
    const abortWarningEl = root.querySelector("#gd-abort-warning");

    const autoTarget = todayTargetDate();
    let pollTimer = null;
    let lastJob = null;

    function currentTarget() {
      const picked = dateSelect.value;
      return picked === "auto" ? autoTarget : picked;
    }

    function setStatus(msg, isError) {
      status.textContent = msg;
      status.style.color = isError ? "#b91c1c" : "#374151";
    }

    // 서버의 엑셀 파일과 연결돼 있으면 true (행 수정/업로드가 자동기안에 실제 반영되는 상태)
    let serverLinked = false;
    let editingRow = null;
    let adding = false;
    let confirmDeleteRow = null;
    let highlightRow = null; // 방금 추가/수정한 행 (잠깐 초록색 표시)
    let saving = false;

    function resetEditState() {
      editingRow = null;
      adding = false;
      confirmDeleteRow = null;
    }

    function normalizeServerRows(rows) {
      return rows.map((r) => ({ ...r, 납부일자: normalizeRowDate(r.납부일자) }));
    }

    function applyServerData(data) {
      serverLinked = true;
      const rows = normalizeServerRows(data.rows || []);
      saveRows(rows, data.fileName);
      localStorage.setItem(
        STORAGE_META_KEY,
        JSON.stringify({ fileName: data.fileName, savedAt: data.modifiedAt || new Date().toISOString(), fromServer: true })
      );
    }

    async function loadFromServer() {
      try {
        const res = await fetch(`${HELPER_URL}/giro/rows`, { cache: "no-store" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(data.error || `요청 실패 (${res.status})`);
        applyServerData(data);
        return true;
      } catch (err) {
        // 서버가 꺼져 있거나 옛 버전(이 경로가 없음)이면 캐시로 미리보기만 한다
        console.warn("[giro] 서버 엑셀 읽기 실패:", err);
        serverLinked = false;
        return false;
      }
    }

    function renderFromCache() {
      const target = currentTarget();
      const isManualPick = dateSelect.value !== "auto";

      const rows = loadRows();
      const meta = loadMeta();
      if (serverLinked && meta) {
        metaEl.textContent = `자동기안이 쓰는 파일: ${meta.fileName} (마지막 수정 ${new Date(meta.savedAt).toLocaleString("ko-KR")})`;
      } else {
        metaEl.textContent = meta
          ? `⚠ 도우미 서버에 연결되지 않아 이 브라우저에 저장된 사본(${meta.fileName}, ${new Date(meta.savedAt).toLocaleString("ko-KR")})을 보여줍니다. 수정/업로드는 서버가 켜져 있어야 자동기안에 반영됩니다.`
          : "아직 업로드된 엑셀이 없습니다.";
      }

      if (!rows) {
        resultEl.innerHTML = "";
        setStatus("지로납부번호.xlsx를 아직 업로드하지 않았습니다. 아래 \"다시 업로드\"를 열어서 한 번만 올려주세요.", true);
        return;
      }
      if (!target) {
        resultEl.innerHTML = "";
        setStatus("오늘은 지정된 지로 납부일(10일/20일/25일/말일)이 아닙니다. 위에서 날짜를 직접 골라 확인할 수 있습니다.");
        return;
      }
      const targetRows = rows.filter((r) => r.납부일자 === target);
      if (editingRow !== null && !targetRows.some((r) => r.row === editingRow)) editingRow = null;
      if (confirmDeleteRow !== null && !targetRows.some((r) => r.row === confirmDeleteRow)) confirmDeleteRow = null;
      const vendors = [...new Set(rows.map((r) => r.거래처).filter(Boolean))];
      resultEl.innerHTML = renderTable(targetRows, {
        editable: serverLinked, editingRow, adding, confirmDeleteRow, vendors, highlightRow,
      });
      const label = isManualPick ? `선택한 날짜(${target})` : `오늘(${target})`;
      setStatus(
        `${label} 대상 ${targetRows.length}건` +
          (serverLinked ? " (자동기안이 쓰는 엑셀 기준 — 각 행에서 바로 수정/삭제, 아래 \"+ 항목 추가\"로 추가할 수 있습니다)" : " (브라우저에 저장된 사본 기준)")
      );
    }

    async function handleFile(file) {
      fileInput.value = ""; // 같은 파일을 다시 골라도 change 이벤트가 나도록
      if (!file) return;
      if (!/\.xlsx$/i.test(file.name)) {
        setStatus("xlsx 파일만 업로드할 수 있습니다.", true);
        return;
      }
      setStatus("확인 중...");
      try {
        // 먼저 브라우저에서 읽어봐서 양식이 맞는지 확인 (깨진 파일로 서버 원본을 덮지 않도록)
        const rows = await parseAllRows(file);
        if (rows.length === 0) throw new Error("2행부터 납부일자(A열)가 있는 행이 없습니다. 지로납부번호 양식이 맞는지 확인해주세요.");

        setStatus("자동기안이 쓰는 엑셀 파일을 교체하는 중...");
        let uploaded = false;
        let serverError = null;
        try {
          const res = await fetch(`${HELPER_URL}/giro/excel`, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: await file.arrayBuffer(),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) throw new Error(data.error || `요청 실패 (${res.status})`);
          applyServerData(data);
          uploaded = true;
        } catch (err) {
          serverError = err;
        }

        resetEditState();
        if (uploaded) {
          renderFromCache();
          setStatus(`업로드 완료 — 자동기안이 쓰는 엑셀을 ${file.name} 내용으로 교체했습니다 (이전 파일은 data/giro-backups/에 백업). ` + status.textContent);
          return;
        }
        // 서버 연결 실패(꺼짐) vs 서버가 거절(파일 잠김 등)을 구분해서 안내
        if (serverError && /fetch|NetworkError|Failed/i.test(serverError.message)) {
          serverLinked = false;
          saveRows(rows, file.name);
          renderFromCache();
          setStatus("⚠ 도우미 서버에 연결할 수 없어 이 브라우저에만 저장했습니다 — 자동기안에는 반영되지 않습니다. 서버를 켠 뒤 다시 업로드해주세요.", true);
        } else {
          setStatus("업로드 실패: " + (serverError ? serverError.message : "알 수 없는 오류"), true);
        }
      } catch (err) {
        console.error(err);
        setStatus("확인 실패: " + err.message, true);
      }
    }

    function findCachedRow(rowNumber) {
      return (loadRows() || []).find((r) => r.row === rowNumber) || null;
    }

    // 수정/추가 행의 입력값을 읽어 검사한다 (문제가 있으면 상태줄에 표시하고 null)
    function readForm(tr) {
      const vendor = tr.querySelector(".gd-edit-vendor").value.trim();
      const giroNo = tr.querySelector(".gd-edit-giro").value.replace(/[\s-]/g, "");
      const epayNo = tr.querySelector(".gd-edit-epay").value.replace(/[\s-]/g, "");
      const amountRaw = tr.querySelector(".gd-edit-amount").value.replace(/[,\s원]/g, "");
      if (!vendor) return setStatus("거래처를 입력해주세요.", true), null;
      if (giroNo && !/^\d+$/.test(giroNo)) return setStatus("지로번호는 숫자만 입력해주세요.", true), null;
      if (epayNo && !/^\d+$/.test(epayNo)) return setStatus("전자납부번호는 숫자만 입력해주세요.", true), null;
      if (!/^\d+$/.test(amountRaw)) return setStatus("금액은 숫자만 입력해주세요.", true), null;
      if (!giroNo && !epayNo) return setStatus("지로번호와 전자납부번호가 둘 다 비어 있으면 기안할 수 없습니다.", true), null;
      return { vendor, giroNo, epayNo, amount: Number(amountRaw) };
    }

    // 서버에 변경 요청 → 성공하면 서버가 돌려준 최신 목록으로 다시 그린다
    async function sendChange(path, payload, { tr, busyMsg, doneMsg, highlight }) {
      if (saving) return;
      saving = true;
      if (tr) tr.querySelectorAll("button, input").forEach((el) => (el.disabled = true));
      setStatus(busyMsg);
      try {
        const res = await fetch(`${HELPER_URL}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          const err = new Error(data.error || `요청 실패 (${res.status})`);
          err.status = res.status;
          throw err;
        }
        applyServerData(data);
        resetEditState();
        highlightRow = typeof highlight === "function" ? highlight(data) : null;
        renderFromCache();
        setStatus(doneMsg(data) + " " + status.textContent);
        if (lastJob && lastJob.summary && (path.endsWith("/add") || path.endsWith("/delete"))) {
          lastJob.rowsShifted = true;
          renderJob(lastJob);
        }
      } catch (err) {
        if (tr) tr.querySelectorAll("button, input").forEach((el) => (el.disabled = false));
        if (err.status === 409 && /바뀌었습니다/.test(err.message)) {
          // 그 사이 엑셀이 바뀜 → 최신 목록을 다시 불러와 보여준다
          resetEditState();
          await loadFromServer();
          renderFromCache();
        }
        setStatus("실패: " + err.message, true);
      } finally {
        saving = false;
      }
    }

    function saveEdit(tr) {
      const rowNumber = Number(tr.dataset.row);
      const form = readForm(tr);
      if (!form) return;
      const before = findCachedRow(rowNumber);
      sendChange(
        "/giro/rows/update",
        { row: rowNumber, ...form, expect: before ? { giroNo: before.giroNo, epayNo: before.epayNo } : undefined },
        {
          tr,
          busyMsg: `엑셀 ${rowNumber}행 저장 중...`,
          doneMsg: () => `엑셀 ${rowNumber}행을 저장했습니다 (자동기안에 바로 반영됨).`,
          highlight: () => rowNumber,
        }
      );
    }

    function saveAdd(tr) {
      const form = readForm(tr);
      if (!form) return;
      const target = currentTarget();
      sendChange(
        "/giro/rows/add",
        { date: target, ...form },
        {
          tr,
          busyMsg: "항목 추가 중...",
          doneMsg: (data) => `${form.vendor} 항목을 엑셀 ${data.addedRow}행에 추가했습니다.`,
          highlight: (data) => data.addedRow,
        }
      );
    }

    function confirmDelete(tr) {
      const rowNumber = Number(tr.dataset.row);
      const before = findCachedRow(rowNumber);
      sendChange(
        "/giro/rows/delete",
        { row: rowNumber, expect: before ? { giroNo: before.giroNo, epayNo: before.epayNo } : undefined },
        {
          tr,
          busyMsg: `엑셀 ${rowNumber}행 삭제 중...`,
          doneMsg: () => `${before ? before.거래처 + " " : ""}항목(엑셀 ${rowNumber}행)을 삭제했습니다 (이전 파일은 data/giro-backups/에 백업).`,
        }
      );
    }

    function focusFirstInput(selector) {
      const el = resultEl.querySelector(selector);
      if (el) el.focus();
    }

    resultEl.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn || btn.disabled) return;
      const tr = btn.closest("tr");
      highlightRow = null;
      if (btn.classList.contains("gd-add-btn")) {
        resetEditState();
        adding = true;
        renderFromCache();
        focusFirstInput("tr[data-new] .gd-edit-vendor");
      } else if (btn.classList.contains("gd-edit-btn")) {
        resetEditState();
        editingRow = Number(tr.dataset.row);
        renderFromCache();
        focusFirstInput(".gd-editing .gd-edit-giro");
      } else if (btn.classList.contains("gd-del-btn")) {
        resetEditState();
        confirmDeleteRow = Number(tr.dataset.row);
        renderFromCache();
        setStatus(`엑셀 ${confirmDeleteRow}행을 삭제하려면 "삭제 확인"을 한 번 더 눌러주세요.`, true);
      } else if (btn.classList.contains("gd-edit-cancel") || btn.classList.contains("gd-del-cancel")) {
        resetEditState();
        renderFromCache();
      } else if (btn.classList.contains("gd-edit-save")) {
        saveEdit(tr);
      } else if (btn.classList.contains("gd-add-save")) {
        saveAdd(tr);
      } else if (btn.classList.contains("gd-del-confirm")) {
        confirmDelete(tr);
      }
    });
    resultEl.addEventListener("keydown", (e) => {
      const tr = e.target.closest("tr.gd-editing");
      if (!tr || !e.target.matches("input")) return;
      if (e.key === "Enter") {
        e.preventDefault();
        if (tr.dataset.new) saveAdd(tr);
        else saveEdit(tr);
      }
      if (e.key === "Escape") {
        resetEditState();
        renderFromCache();
      }
    });

    dropZone.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", (e) => handleFile(e.target.files[0]));

    ["dragenter", "dragover"].forEach((evt) =>
      dropZone.addEventListener(evt, (e) => {
        e.preventDefault();
        dropZone.classList.add("dragover");
      })
    );
    ["dragleave", "drop"].forEach((evt) =>
      dropZone.addEventListener(evt, (e) => {
        e.preventDefault();
        dropZone.classList.remove("dragover");
      })
    );
    dropZone.addEventListener("drop", (e) => handleFile(e.dataTransfer.files[0]));

    dateSelect.addEventListener("change", () => {
      resetEditState();
      highlightRow = null;
      renderFromCache();
    });

    function renderJob(job) {
      lastJob = job;
      const busy = BUSY_STATES.includes(job.state);
      runBtn.disabled = busy;
      runBtn.textContent = busy ? "진행 중..." : "자동 기안 시작";
      retryBtn.disabled = busy;
      dismissBtn.disabled = busy;

      runStatusEl.textContent = STATE_LABEL[job.state] || job.state;
      runStatusEl.style.color = job.state === "error" ? "#b91c1c" : "#374151";

      unregisteredEl.style.display = "none";
      abortWarningEl.style.display = "none";
      if (job.state === "done" && job.summary) {
        const unregistered = job.summary.unregistered || [];
        runStatusEl.textContent = `완료 — 등록 확인 ${job.summary.success}건 / 미등록 ${unregistered.length}건. "기안문서 관리" 화면에서 확인 후 상신해주세요.`;
        runStatusEl.style.color = unregistered.length > 0 ? "#b91c1c" : "#166534";
        if (job.summary.abortedEarly) {
          abortWarningEl.style.display = "block";
          abortWarningEl.textContent = `⚠ 안전 중단됨: ${job.summary.abortedEarly}`;
        }
        if (unregistered.length > 0 && job.summary.dismissed) {
          runStatusEl.textContent = `종료 — 등록 확인 ${job.summary.success}건 / 미등록 ${unregistered.length}건은 등록하지 않고 종료했습니다. "기안문서 관리" 화면에서 확인 후 상신해주세요.`;
          runStatusEl.style.color = "#374151";
        } else if (unregistered.length > 0) {
          unregisteredEl.style.display = "block";
          // 화면에서 항목을 추가/삭제하면 엑셀 행 번호가 밀려서 "행 번호로 재등록"이 엉뚱한 건을 고를 수 있다
          retryBtn.style.display = job.rowsShifted ? "none" : "";
          retryShiftedNote.style.display = job.rowsShifted ? "block" : "none";
          unregisteredListEl.innerHTML = unregistered
            .map((r) => `<div>- ${r.거래처} | ${r.type}=${r.value}${r.epay ? ` | 전자납부번호=${r.epay}` : ""} | ${r.금액.toLocaleString()}원</div>`)
            .join("");
        }
      }
      if (job.state === "error") {
        runStatusEl.textContent = `오류: ${job.error}`;
      }

      if (job.log && job.log.length > 0) {
        runLogEl.style.display = "block";
        runLogEl.textContent = job.log.join("\n");
        runLogEl.scrollTop = runLogEl.scrollHeight;
      }
    }

    function stopPolling() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    function startPolling() {
      stopPolling();
      pollTimer = setInterval(async () => {
        try {
          const job = await fetchHelperStatus();
          renderJob(job);
          if (!BUSY_STATES.includes(job.state)) stopPolling();
        } catch (err) {
          stopPolling();
          helperStatusEl.textContent = "도우미 서버와 연결이 끊겼습니다.";
          helperStatusEl.style.color = "#b91c1c";
        }
      }, 1500);
    }

    async function checkHelper({ silent } = {}) {
      try {
        const job = await fetchHelperStatus();
        helperStatusEl.textContent = "";
        runBtn.disabled = BUSY_STATES.includes(job.state);
        renderJob(job);
        if (BUSY_STATES.includes(job.state)) startPolling();
        return true;
      } catch (err) {
        if (!silent) {
          helperStatusEl.innerHTML =
            '도우미 서버에 연결할 수 없습니다. PC를 재시작하면 자동으로 켜지며, 지금 바로 쓰려면 <code>tools/helper-server/start-server-now.bat</code>을 실행해주세요.';
          helperStatusEl.style.color = "#b91c1c";
        }
        runBtn.disabled = false;
        return false;
      }
    }

    async function triggerRun(target, onlyRows) {
      runBtn.disabled = true;
      retryBtn.disabled = true;
      runStatusEl.textContent = onlyRows ? "미등록 건 재등록 요청을 보내는 중..." : "요청을 보내는 중...";
      runStatusEl.style.color = "#374151";
      runLogEl.style.display = "none";
      runLogEl.textContent = "";
      unregisteredEl.style.display = "none";
      try {
        const res = await fetch(`${HELPER_URL}/giro/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(onlyRows ? { date: target, onlyRows } : { date: target }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || `요청 실패 (${res.status})`);
        }
        startPolling();
      } catch (err) {
        runBtn.disabled = false;
        retryBtn.disabled = false;
        if (err.message.includes("fetch")) {
          checkHelper();
        } else {
          runStatusEl.textContent = "실행 실패: " + err.message;
          runStatusEl.style.color = "#b91c1c";
        }
      }
    }

    retryBtn.addEventListener("click", () => {
      if (!lastJob || !lastJob.summary || !lastJob.summary.unregistered || lastJob.summary.unregistered.length === 0) return;
      const rowNumbers = lastJob.summary.unregistered.map((r) => r.row);
      triggerRun(lastJob.date, rowNumbers);
    });

    dismissBtn.addEventListener("click", async () => {
      if (!lastJob || !lastJob.summary) return;
      dismissBtn.disabled = true;
      retryBtn.disabled = true;
      try {
        const res = await fetch(`${HELPER_URL}/giro/dismiss`, { method: "POST" });
        const job = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(job.error || `요청 실패 (${res.status})`);
        if (job.summary && !job.summary.dismissed) job.summary.dismissed = true;
        renderJob(job);
      } catch (err) {
        // 도우미 서버가 옛 버전(이 경로 없음)이거나 꺼져 있어도 화면에서는 종료 처리한다
        lastJob.summary.dismissed = true;
        renderJob(lastJob);
        console.warn("[giro] 종료 요청 실패(화면에서만 종료 처리):", err);
      }
    });

    runBtn.addEventListener("click", () => {
      const target = currentTarget();
      if (!target) {
        runStatusEl.textContent = "먼저 확인할 날짜를 골라주세요.";
        runStatusEl.style.color = "#b91c1c";
        return;
      }
      triggerRun(target);
    });

    checkHelper({ silent: true });
    renderFromCache(); // 우선 캐시로 바로 보여주고
    loadFromServer().then(() => renderFromCache()); // 서버 엑셀(실제 원본)을 읽어 갱신
  }

  window.HilineGiroDraftTool = { init: initGiroDraftTool };
})();
