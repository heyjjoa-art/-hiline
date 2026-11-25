/*
 * 하이라인닷넷 통합 도우미 서버.
 * 예전엔 지로 자동기안(8787)/메일 수신함(8788)/HIMS 동기화(8790) 세 서버가 따로 떠 있었는데,
 * 포트 하나(8787)에 경로 기반 라우팅(/giro/*, /mail/*, /hims/*, /hiworks/*)으로 합쳤다.
 * 시작프로그램 등록도 install-startup.js 하나로 통합.
 *
 * index.html의 메뉴들이 각각 이 서버를 호출한다:
 *   - "지로청구서 자동기안": GET /giro/status, POST /giro/run,
 *     POST /giro/dismiss, GET /giro/rows, POST /giro/rows/update|add|delete, PUT /giro/excel
 *     (지로납부번호.xlsx 조회/행 수정·추가·삭제/교체)
 *   - "메일": GET /mail/messages
 *   - "대리점 수수료 정산"의 HIMS 동기화: GET /hims/status, POST /hims/sync
 *   - "연차/복지제도"의 하이웍스 일정 동기화: GET /hiworks/status, POST /hiworks/sync
 *
 * 새 외부 사이트 연동을 추가할 때의 패턴: lib/<서비스명>-launch-chrome.js로 전용 Chrome
 * 프로필+CDP 포트를 만들고(로그인은 항상 사용자가 그 창에서 직접 함), lib/<서비스명>-scrape.js로
 * chromium.connectOverCDP해서 화면을 읽고, 여기 server.js에 상태/실행 라우트 두 개를 추가하면
 * 별도 서버·포트 없이 이 통합 서버에 합류한다.
 *
 * 실행: node server.js (포그라운드, 콘솔에 로그 표시)
 *   - PC 시작 시 자동 실행되도록 하려면 install-startup.js로 한 번 등록해두면 된다
 *     (Windows 시작프로그램 폴더에 숨김 실행 스크립트를 넣어둠).
 */
const http = require('http');
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const { runForDate } = require('./lib/giro-draft-runner');
const { parseAllGiroRows, validateGiroExcelBuffer, updateGiroRow, addGiroRow, deleteGiroRow } = require('./lib/giro-parse-excel');
const { launchChrome: launchGiroChrome, isChromeRunning: isGiroChromeRunning } = require('./lib/giro-launch-chrome');
const { fetchInbox } = require('./lib/mail');
const { fetchFeeRows } = require('./lib/hims-scrape');
const { computeSync, rowType, toHimsCustNo } = require('./lib/hims-match');
const { launchChrome: launchHimsChrome, isChromeRunning: isHimsChromeRunning, CDP_PORT: HIMS_CDP_PORT } = require('./lib/hims-launch-chrome');
const { launchChrome: launchHiworksChrome, isChromeRunning: isHiworksChromeRunning, CDP_PORT: HIWORKS_CDP_PORT } = require('./lib/hiworks-launch-chrome');
const { fetchYearLeaveEvents } = require('./lib/hiworks-scrape');
const { computeHiworksSync } = require('./lib/hiworks-match');

// 기본 8787. 다른 프로그램이 이 포트를 쓰고 있으면 HILINE_PORT로 바꿔 띄울 수 있다.
const PORT = Number(process.env.HILINE_PORT) || 8787;
// 서버 코드(server.js + lib/*.js) 내용으로 만든 버전 값. 실행 스크립트가 떠 있는 서버와 비교해서
// 코드가 바뀌었으면 옛 서버를 교체한다(아래 replaceOutdatedServer).
const SERVER_CODE_VERSION = (() => {
  const h = require('crypto').createHash('sha1');
  try {
    h.update(fs.readFileSync(__filename));
    const libDir = path.join(__dirname, 'lib');
    fs.readdirSync(libDir).filter((f) => f.endsWith('.js')).sort()
      .forEach((f) => h.update(fs.readFileSync(path.join(libDir, f))));
  } catch { /* 읽기 실패 시 server.js만으로 */ }
  return h.digest('hex').slice(0, 12);
})();

let giroJob = { state: 'idle', log: [] };
let himsJob = { state: 'idle', log: [] };
let hiworksJob = { state: 'idle', log: [] };

// 세 기능(특히 지로/HIMS의 Playwright/CDP 쪽)에서 가끔 예기치 못한 비동기 오류(다이얼로그 이벤트
// 경합 등)가 나면 그걸로 프로세스 전체가 죽어서 세 메뉴 전부 "연결할 수 없음"이 되는 문제가 있었다
// (2026-07-20, 지로 서버 단독 운영 시 확인됨). 통합 후에는 한쪽 문제가 서버 전체를 죽이면
// 영향 범위가 더 커지므로, 최상위에서 잡아서 서버는 계속 띄워두고 활성 작업만 오류 처리한다.
process.on('uncaughtException', (err) => {
  console.error('처리되지 않은 오류(서버는 계속 실행됩니다):', err);
  markActiveJobsError(err.message);
});
process.on('unhandledRejection', (err) => {
  console.error('처리되지 않은 Promise 거부(서버는 계속 실행됩니다):', err);
  markActiveJobsError(err instanceof Error ? err.message : String(err));
});
function markActiveJobsError(message) {
  [giroJob, himsJob, hiworksJob].forEach((job) => {
    if (job.state !== 'idle' && job.state !== 'done' && job.state !== 'error') {
      job.state = 'error';
      job.error = message;
      job.finishedAt = Date.now();
    }
  });
}

function isBusy(job) {
  return job.state !== 'idle' && job.state !== 'done' && job.state !== 'error';
}

// ───────────────────────── 지로 자동기안 ─────────────────────────

function pushGiroLog(msg) {
  const line = `[${new Date().toLocaleTimeString('ko-KR')}] ${msg}`;
  console.log('[giro]', line);
  giroJob.log.push(line);
  if (giroJob.log.length > 500) giroJob.log.shift();
}

async function startGiroJob(targetDate, onlyRows) {
  giroJob = { state: 'launching-chrome', date: targetDate, onlyRows: onlyRows || null, log: [], startedAt: Date.now() };
  pushGiroLog(
    onlyRows && onlyRows.length > 0
      ? `날짜 [${targetDate}] 미등록 ${onlyRows.length}건 재등록을 시작합니다.`
      : `날짜 [${targetDate}] 자동 기안을 시작합니다.`
  );
  try {
    const configPath = path.join(__dirname, 'giro-config.json');
    if (!fs.existsSync(configPath)) {
      throw new Error('giro-config.json이 없습니다. giro-config.example.json을 복사해서 만들어주세요.');
    }
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const excelPath = path.resolve(__dirname, config.excelPath);

    if (await isGiroChromeRunning()) {
      pushGiroLog('이미 실행 중인 Chrome(디버깅 포트 9222)에 연결합니다.');
    } else {
      pushGiroLog('전용 Chrome을 새로 실행합니다...');
      launchGiroChrome();
    }
    giroJob.state = 'waiting-login';

    const summary = await runForDate(targetDate, {
      excelPath,
      debugDir: __dirname,
      onlyRows,
      log: (msg) => {
        pushGiroLog(msg);
        if (giroJob.state === 'waiting-login' && msg.includes('로그인을 확인했습니다')) {
          giroJob.state = 'running';
        }
      },
    });

    giroJob.state = 'done';
    giroJob.summary = summary;
    giroJob.finishedAt = Date.now();
  } catch (e) {
    giroJob.state = 'error';
    giroJob.error = e.message;
    giroJob.finishedAt = Date.now();
    pushGiroLog(`오류: ${e.message}`);
  }
}

// ── 지로납부번호.xlsx (자동기안이 실제로 읽는 원본 파일) ──
// 예전엔 화면의 "다시 업로드"가 브라우저 localStorage에만 저장돼서, 자동기안은 여전히 옛 엑셀을
// 읽는 문제가 있었다. 이제 화면의 업로드/행 수정은 전부 이 서버 파일에 반영한다.
// 덮어쓰기 전 파일은 <프로젝트>/data/giro-backups/에 보관(개인정보·계좌 관련이라 data/는 .gitignore).
const GIRO_BACKUP_DIR = path.join(__dirname, '..', '..', 'data', 'giro-backups');
const GIRO_BACKUP_MAX = 50;

function giroExcelPath() {
  const configPath = path.join(__dirname, 'giro-config.json');
  if (!fs.existsSync(configPath)) {
    throw new Error('giro-config.json이 없습니다. giro-config.example.json을 복사해서 만들어주세요.');
  }
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  return path.resolve(__dirname, config.excelPath);
}

function backupGiroExcel(file) {
  if (!fs.existsSync(file)) return;
  fs.mkdirSync(GIRO_BACKUP_DIR, { recursive: true });
  const base = path.basename(file, '.xlsx');
  fs.copyFileSync(file, path.join(GIRO_BACKUP_DIR, `${base}.${Date.now()}.xlsx`));
  const olds = fs.readdirSync(GIRO_BACKUP_DIR).filter((f) => f.startsWith(base + '.')).sort();
  while (olds.length > GIRO_BACKUP_MAX) fs.unlinkSync(path.join(GIRO_BACKUP_DIR, olds.shift()));
}

function giroFileError(e) {
  if (e && (e.code === 'EBUSY' || e.code === 'EPERM')) {
    return '엑셀 파일이 다른 프로그램(Excel 등)에서 열려 있어 저장할 수 없습니다. 파일을 닫고 다시 시도해주세요.';
  }
  return e.message;
}

async function giroRowsResponse() {
  const file = giroExcelPath();
  if (!fs.existsSync(file)) throw new Error(`엑셀 파일이 없습니다: ${file}`);
  const rows = await parseAllGiroRows(file);
  return { ok: true, fileName: path.basename(file), modifiedAt: fs.statSync(file).mtime.toISOString(), rows };
}

// ───────────────────────── HIMS 동기화 ─────────────────────────

function pushHimsLog(msg) {
  const line = `[${new Date().toLocaleTimeString('ko-KR')}] ${msg}`;
  console.log('[hims]', line);
  himsJob.log.push(line);
  if (himsJob.log.length > 500) himsJob.log.shift();
}

async function runHimsSync(records, year) {
  himsJob = { state: 'connecting', log: [], startedAt: Date.now() };
  pushHimsLog(`대리점 수수료 정산(${year}년) HIMS 동기화를 시작합니다.`);
  try {
    if (!(await isHimsChromeRunning())) {
      pushHimsLog('전용 Chrome이 꺼져있어 새로 실행합니다. 창이 뜨면 HIMS에 로그인해주세요...');
      launchHimsChrome();
      throw new Error('전용 Chrome을 새로 띄웠습니다. 로그인 후 다시 동기화를 눌러주세요.');
    }

    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${HIMS_CDP_PORT}`);
    const contexts = browser.contexts();
    const pages = contexts[0] ? contexts[0].pages() : [];
    const page = pages[pages.length - 1];
    if (!page) throw new Error('전용 Chrome 창을 찾을 수 없습니다. launch-chrome-hims.bat을 다시 실행해주세요.');

    himsJob.state = 'fetching';
    const custNos = [...new Set(
      records.filter((r) => rowType(r) === 'normal' && r.customerNo && r.contractNo && !r.closed).map((r) => toHimsCustNo(r.customerNo))
    )];
    pushHimsLog(`대상 고객 ${custNos.length}명의 요금납부정보를 조회합니다...`);

    const feeRowsByCustNo = new Map();
    for (let i = 0; i < custNos.length; i++) {
      const custNo = custNos[i];
      try {
        const rows = await fetchFeeRows(page, custNo);
        feeRowsByCustNo.set(custNo, rows);
        pushHimsLog(`(${i + 1}/${custNos.length}) ${custNo} — ${rows.length}건 조회됨`);
      } catch (e) {
        if (/로그인이 필요합니다/.test(e.message)) throw e; // 로그인 풀림 — 전체 중단
        pushHimsLog(`(${i + 1}/${custNos.length}) ${custNo} — 조회 실패: ${e.message}`);
      }
    }

    himsJob.state = 'computing';
    const result = computeSync(records, year, feeRowsByCustNo);
    pushHimsLog(
      `계산 완료 — 칸 ${result.cellUpdates.length}건 갱신 대상, 이월금 ${
        result.carryUpdates.filter((u) => u.value).length
      }건, 총지급금액 ${
        (result.totalUpdates || []).filter((u) => u.value).length
      }건, 조회 실패 고객 ${result.notFoundCustomers.length}명, 이월금 계산 생략된 블록 ${
        result.skippedBlocks.length
      }개, 전체 종료돼 건드리지 않은 블록 ${
        (result.closedBlocks || []).length
      }개, 대상연도 청구건 못 찾은 계약 ${result.noContractMatch.length}건`
    );

    await browser.close(); // CDP 연결만 해제 (사용자의 실제 Chrome 창은 닫히지 않음)

    himsJob.state = 'done';
    himsJob.result = result;
    himsJob.finishedAt = Date.now();
  } catch (e) {
    himsJob.state = 'error';
    himsJob.error = e.message;
    himsJob.finishedAt = Date.now();
    pushHimsLog(`오류: ${e.message}`);
  }
}

// ───────────────────────── 하이웍스 일정(연차휴가) 동기화 ─────────────────────────
// scheduler.office.hiworks.com 캘린더에 "[연차휴가] 이름" 형식으로 등록된 일정을 읽어서
// 연차/복지제도의 연차사용내역에 없는 날짜만 채워 넣는다(있는 날짜는 건드리지 않고,
// 앱에만 있고 하이웍스엔 없는 날짜도 지우지 않음 — 삭제는 사용자가 직접 함).

function pushHiworksLog(msg) {
  const line = `[${new Date().toLocaleTimeString('ko-KR')}] ${msg}`;
  console.log('[hiworks]', line);
  hiworksJob.log.push(line);
  if (hiworksJob.log.length > 500) hiworksJob.log.shift();
}

async function runHiworksSync(records, year, leaveSlotCount) {
  hiworksJob = { state: 'connecting', log: [], startedAt: Date.now() };
  pushHiworksLog(`하이웍스 일정(${year}년) 동기화를 시작합니다.`);
  try {
    if (!(await isHiworksChromeRunning())) {
      pushHiworksLog('전용 Chrome이 꺼져있어 새로 실행합니다. 창이 뜨면 하이웍스에 로그인해주세요...');
      launchHiworksChrome();
      throw new Error('전용 Chrome을 새로 띄웠습니다. 로그인 후 다시 동기화를 눌러주세요.');
    }

    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${HIWORKS_CDP_PORT}`);
    const contexts = browser.contexts();
    const pages = contexts[0] ? contexts[0].pages() : [];
    // 마지막 탭이 "오피스 홈" 등 다른 화면일 수 있어서(달력 제목을 못 찾던 원인) 일정 탭을 URL로 찾는다.
    let page = pages.find((p) => /scheduler\.office\.hiworks\.com/i.test(p.url()));
    if (!page) {
      page = pages[pages.length - 1];
      if (!page) throw new Error('전용 Chrome 창을 찾을 수 없습니다. launch-chrome-hiworks.bat을 다시 실행해주세요.');
      pushHiworksLog('하이웍스 일정 탭이 없어 현재 탭을 일정 화면으로 이동합니다.');
      await page.goto('https://scheduler.office.hiworks.com/calendar/checked', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[class*="CalendarHeader"]', { timeout: 15000 }).catch(() => {});
    }
    await page.bringToFront().catch(() => {});

    hiworksJob.state = 'fetching';
    const byNameDates = await fetchYearLeaveEvents(page, year, pushHiworksLog);

    await browser.close(); // CDP 연결만 해제 (사용자의 실제 Chrome 창은 닫히지 않음)

    hiworksJob.state = 'computing';
    const result = computeHiworksSync(records, byNameDates, leaveSlotCount, year);
    pushHiworksLog(
      `계산 완료 — ${result.updates.length}명 갱신 대상, 이름 매칭 실패 ${result.unmatchedNames.length}건, ` +
      `앱에만 있는 날짜(참고용) ${result.appOnlyByName.length}명`
    );

    hiworksJob.state = 'done';
    hiworksJob.result = result;
    hiworksJob.finishedAt = Date.now();
  } catch (e) {
    hiworksJob.state = 'error';
    hiworksJob.error = e.message;
    hiworksJob.finishedAt = Date.now();
    pushHiworksLog(`오류: ${e.message}`);
  }
}

// ───────────────────────── HTTP 라우팅 ─────────────────────────

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(body));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

// ───────────────────────── 화면 데이터 저장소 (연차/복지포인트) ─────────────────────────
// 브라우저 localStorage는 주소(file:// / localhost / 127.0.0.1 ...)마다 따로라 "데이터가 사라진 것처럼"
// 보이는 사고가 반복됐다. 그래서 화면 데이터의 원본을 이 서버의 파일(<프로젝트>/data/store/)로 둔다.
// localStorage는 화면이 쓰는 캐시일 뿐이고, 저장할 때마다 여기로도 보낸다.
// ⚠ 직원 개인정보라 data/ 폴더는 .gitignore에 있다(저장소가 공개라 절대 올리면 안 됨).
const STORE_DIR = path.join(__dirname, '..', '..', 'data', 'store');
const STORE_BACKUP_DIR = path.join(__dirname, '..', '..', 'data', 'store-backups');
const STORE_BACKUP_MAX = 100; // 키별로 덮어쓰기 직전 값을 최대 이만큼 보관
// 연차/복지제도(hiline_welfare_*) + 상품별 매출액(hiline_product_sales_*)
const STORE_KEY_RE = /^hiline_(welfare|product_sales)_[A-Za-z0-9_.\-]{1,120}$/;

function storeFile(key) { return path.join(STORE_DIR, key + '.json'); }

function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function storeReadAll() {
  const out = {};
  if (!fs.existsSync(STORE_DIR)) return out;
  fs.readdirSync(STORE_DIR).forEach((f) => {
    if (!f.endsWith('.json')) return;
    const key = f.slice(0, -5);
    if (STORE_KEY_RE.test(key)) out[key] = fs.readFileSync(path.join(STORE_DIR, f), 'utf8');
  });
  return out;
}

function storeWrite(key, value) {
  fs.mkdirSync(STORE_DIR, { recursive: true });
  const file = storeFile(key);
  if (fs.existsSync(file)) {
    const prev = fs.readFileSync(file, 'utf8');
    if (prev === value) return false;
    fs.mkdirSync(STORE_BACKUP_DIR, { recursive: true });
    fs.writeFileSync(path.join(STORE_BACKUP_DIR, `${key}.${Date.now()}.json`), prev, 'utf8');
    const olds = fs.readdirSync(STORE_BACKUP_DIR).filter((f) => f.startsWith(key + '.')).sort();
    while (olds.length > STORE_BACKUP_MAX) fs.unlinkSync(path.join(STORE_BACKUP_DIR, olds.shift()));
  }
  // 쓰는 도중 꺼져도 원본이 깨지지 않게 임시 파일에 쓴 뒤 교체한다.
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, value, 'utf8');
  fs.renameSync(tmp, file);
  return true;
}

// ───────────────────────── 정적 파일 서빙 ─────────────────────────
// index.html을 file://로 열면 브라우저가 origin을 "null"(불투명)로 취급해서 제약이 많다
// (PDF 인쇄 불가, IndexedDB 제한, 로컬 fetch 차단 등). 그래서 이 서버가 프로젝트 폴더를
// http://localhost:8787 로 같이 서빙한다. file://로 여는 기존 방식도 그대로 동작한다.

// 프로젝트 루트 = tools/helper-server 에서 두 단계 위
const SITE_ROOT = path.resolve(__dirname, '..', '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

// 프로젝트 폴더 밖(예: /../../Windows/...)으로 빠져나가지 못하게 막는다
function resolveSitePath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  if (decoded === '/' || decoded === '') decoded = '/index.html';

  const full = path.resolve(SITE_ROOT, '.' + decoded);
  const rel = path.relative(SITE_ROOT, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

function serveStatic(pathname, res) {
  const filePath = resolveSitePath(pathname);
  if (!filePath) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('접근할 수 없는 경로입니다.');
    return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('파일을 찾을 수 없습니다: ' + pathname);
      return;
    }
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    // 도구 파일을 고치고 새로고침했는데 옛 파일이 뜨면 헷갈리므로 캐시를 끈다
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath)
      .on('error', () => res.end())
      .pipe(res);
  });
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  // ── 지로 자동기안 ──
  if (req.method === 'GET' && pathname === '/giro/status') {
    sendJson(res, 200, giroJob);
    return;
  }
  if (req.method === 'POST' && pathname === '/giro/run') {
    if (isBusy(giroJob)) {
      sendJson(res, 409, { error: '이미 진행 중인 작업이 있습니다. 완료 후 다시 시도해주세요.' });
      return;
    }
    readJsonBody(req).then((parsed) => {
      const targetDate = parsed.date;
      const onlyRows = Array.isArray(parsed.onlyRows) ? parsed.onlyRows : null;
      if (!targetDate) {
        sendJson(res, 400, { error: 'date가 필요합니다.' });
        return;
      }
      if (onlyRows && giroJob.rowsShifted) {
        sendJson(res, 409, { error: '그 사이 화면에서 항목을 추가/삭제해서 엑셀 행 위치가 바뀌었습니다. "기안문서 관리"에서 등록 여부를 확인한 뒤 필요하면 "자동 기안 시작"으로 다시 실행해주세요.' });
        return;
      }
      startGiroJob(targetDate, onlyRows); // fire-and-forget
      sendJson(res, 202, { ok: true });
    });
    return;
  }
  if (req.method === 'GET' && pathname === '/giro/rows') {
    giroRowsResponse()
      .then((body) => sendJson(res, 200, body))
      .catch((e) => sendJson(res, 500, { ok: false, error: e.message }));
    return;
  }
  // 한 행의 금액/지로번호/전자납부번호 수정 → 엑셀 파일에 바로 저장
  if (req.method === 'POST' && pathname === '/giro/rows/update') {
    if (isBusy(giroJob)) {
      sendJson(res, 409, { ok: false, error: '자동 기안이 진행 중이라 지금은 수정할 수 없습니다. 끝난 뒤 다시 시도해주세요.' });
      return;
    }
    readJsonBody(req).then(async (body) => {
      const rowNumber = Number(body.row);
      if (!Number.isInteger(rowNumber) || rowNumber < 2) {
        sendJson(res, 400, { ok: false, error: '수정할 행 번호가 올바르지 않습니다.' });
        return;
      }
      try {
        const file = giroExcelPath();
        backupGiroExcel(file);
        await updateGiroRow(file, rowNumber, { vendor: body.vendor, giroNo: body.giroNo, epayNo: body.epayNo, amount: body.amount }, body.expect);
        console.log('[giro]', `엑셀 ${rowNumber}행 수정됨`);
        sendJson(res, 200, await giroRowsResponse());
      } catch (e) {
        console.error('[giro] 행 수정 실패', e.message);
        sendJson(res, e.status || 500, { ok: false, error: giroFileError(e) });
      }
    });
    return;
  }
  // 항목 추가 / 삭제 — 아래 행들의 번호가 밀리므로, 지난 작업의 "미등록 건만 다시 등록"(행 번호 기반)은 막는다
  if (req.method === 'POST' && (pathname === '/giro/rows/add' || pathname === '/giro/rows/delete')) {
    if (isBusy(giroJob)) {
      sendJson(res, 409, { ok: false, error: '자동 기안이 진행 중이라 지금은 추가/삭제할 수 없습니다. 끝난 뒤 다시 시도해주세요.' });
      return;
    }
    const isAdd = pathname === '/giro/rows/add';
    readJsonBody(req).then(async (body) => {
      try {
        const rowNumber = Number(body.row);
        if (!isAdd && (!Number.isInteger(rowNumber) || rowNumber < 2)) {
          throw Object.assign(new Error('삭제할 행 번호가 올바르지 않습니다.'), { status: 400 });
        }
        const file = giroExcelPath();
        backupGiroExcel(file);
        let addedRow = null;
        if (isAdd) {
          addedRow = await addGiroRow(file, body);
          console.log('[giro]', `엑셀 ${addedRow}행에 항목 추가됨`);
        } else {
          await deleteGiroRow(file, rowNumber, body.expect);
          console.log('[giro]', `엑셀 ${rowNumber}행 삭제됨`);
        }
        if (giroJob.summary) giroJob.rowsShifted = true;
        sendJson(res, 200, { ...(await giroRowsResponse()), addedRow });
      } catch (e) {
        console.error(`[giro] 항목 ${isAdd ? '추가' : '삭제'} 실패`, e.message);
        sendJson(res, e.status || (/입력|올바르지/.test(e.message) ? 400 : 500), { ok: false, error: giroFileError(e) });
      }
    });
    return;
  }
  // 엑셀 파일 통째로 교체 (화면의 "다시 업로드")
  if (req.method === 'PUT' && pathname === '/giro/excel') {
    if (isBusy(giroJob)) {
      sendJson(res, 409, { ok: false, error: '자동 기안이 진행 중이라 지금은 업로드할 수 없습니다. 끝난 뒤 다시 시도해주세요.' });
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > 10 * 1024 * 1024) { tooLarge = true; return; }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (tooLarge) { sendJson(res, 413, { ok: false, error: '파일이 너무 큽니다(10MB 초과).' }); return; }
      const buf = Buffer.concat(chunks);
      try {
        await validateGiroExcelBuffer(buf);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: '지로납부번호 엑셀로 읽을 수 없습니다: ' + e.message });
        return;
      }
      try {
        const file = giroExcelPath();
        backupGiroExcel(file);
        const tmp = file + '.uploading';
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, file);
        console.log('[giro]', '지로납부번호 엑셀 교체됨');
        sendJson(res, 200, await giroRowsResponse());
      } catch (e) {
        console.error('[giro] 엑셀 교체 실패', e);
        sendJson(res, 500, { ok: false, error: giroFileError(e) });
      }
    });
    return;
  }

  // 미등록 건을 재등록하지 않고 이번 작업을 마무리한다 (서버 상태에 표시만 남김 — 지로 사이트는 건드리지 않음)
  if (req.method === 'POST' && pathname === '/giro/dismiss') {
    if (isBusy(giroJob)) {
      sendJson(res, 409, { error: '진행 중인 작업이 있어 종료할 수 없습니다.' });
      return;
    }
    if (giroJob.state === 'done' && giroJob.summary && !giroJob.summary.dismissed) {
      giroJob.summary.dismissed = true;
      const n = (giroJob.summary.unregistered || []).length;
      pushGiroLog(`미등록 ${n}건은 등록하지 않고 작업을 종료했습니다.`);
    }
    sendJson(res, 200, giroJob);
    return;
  }

  // ── 메일 수신함 ──
  if (req.method === 'GET' && pathname === '/mail/messages') {
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '20', 10) || 20, 100);
    const configPath = path.join(__dirname, 'mail-config.json');
    fetchInbox(limit, configPath)
      .then((messages) => sendJson(res, 200, { ok: true, messages }))
      .catch((err) => {
        console.error('[mail]', err);
        sendJson(res, 500, { ok: false, error: err.message });
      });
    return;
  }

  // ── HIMS 동기화 ──
  if (req.method === 'GET' && pathname === '/hims/status') {
    sendJson(res, 200, himsJob);
    return;
  }
  if (req.method === 'POST' && pathname === '/hims/sync') {
    if (isBusy(himsJob)) {
      sendJson(res, 409, { error: '이미 진행 중인 동기화가 있습니다. 완료 후 다시 시도해주세요.' });
      return;
    }
    readJsonBody(req).then((parsed) => {
      const records = Array.isArray(parsed.records) ? parsed.records : null;
      const year = parsed.year || new Date().getFullYear();
      if (!records) {
        sendJson(res, 400, { error: 'records가 필요합니다.' });
        return;
      }
      runHimsSync(records, year); // fire-and-forget
      sendJson(res, 202, { ok: true });
    });
    return;
  }

  // ── 하이웍스 일정(연차휴가) 동기화 ──
  if (req.method === 'GET' && pathname === '/hiworks/status') {
    sendJson(res, 200, hiworksJob);
    return;
  }
  if (req.method === 'POST' && pathname === '/hiworks/sync') {
    if (isBusy(hiworksJob)) {
      sendJson(res, 409, { error: '이미 진행 중인 작업이 있습니다. 완료 후 다시 시도해주세요.' });
      return;
    }
    readJsonBody(req).then((parsed) => {
      const records = Array.isArray(parsed.records) ? parsed.records : null;
      const year = parsed.year || new Date().getFullYear();
      const leaveSlotCount = parsed.leaveSlotCount || 25;
      if (!records) {
        sendJson(res, 400, { error: 'records가 필요합니다.' });
        return;
      }
      runHiworksSync(records, year, leaveSlotCount); // fire-and-forget
      sendJson(res, 202, { ok: true });
    });
    return;
  }

  // ── 화면 데이터 저장소 ──
  if (req.method === 'GET' && pathname === '/__hiline/store') {
    try { sendJson(res, 200, { ok: true, items: storeReadAll() }); }
    catch (e) { sendJson(res, 500, { ok: false, error: e.message }); }
    return;
  }
  if (req.method === 'PUT' && pathname.startsWith('/__hiline/store/')) {
    const key = decodeURIComponent(pathname.slice('/__hiline/store/'.length));
    if (!STORE_KEY_RE.test(key)) { sendJson(res, 400, { ok: false, error: '허용되지 않는 키' }); return; }
    readRawBody(req, 20 * 1024 * 1024).then((value) => {
      if (!value) { sendJson(res, 400, { ok: false, error: '빈 값은 저장하지 않습니다.' }); return; }
      try { JSON.parse(value); } catch { sendJson(res, 400, { ok: false, error: 'JSON 형식이 아닙니다.' }); return; }
      try { sendJson(res, 200, { ok: true, changed: storeWrite(key, value) }); }
      catch (e) { console.error('[store]', e); sendJson(res, 500, { ok: false, error: e.message }); }
    }).catch((e) => sendJson(res, 413, { ok: false, error: e.message }));
    return;
  }

  // ── 상태 확인 ──
  // 이 서버가 "정적 서빙까지 되는 새 버전"인지 판별하는 용도.
  // 옛 버전이 떠 있으면 이 경로가 404라, 실행 스크립트가 그걸로 구분해서 안내할 수 있다.
  if (req.method === 'GET' && pathname === '/__hiline/health') {
    // version: 실행 스크립트가 "떠 있는 서버가 지금 코드와 같은지" 판단하는 데 쓴다(다르면 교체).
    // features: 화면이 "이 서버가 내 기능을 아는 버전인지" 확인하는 데 쓴다.
    sendJson(res, 200, { ok: true, static: true, port: PORT, version: SERVER_CODE_VERSION, features: ['store:product_sales'] });
    return;
  }

  // ── 정적 파일 (index.html 허브 자체를 http로 띄운다) ──
  // API 경로에 안 걸린 GET 요청은 프로젝트 폴더의 파일로 처리한다.
  if (req.method === 'GET') {
    serveStatic(pathname, res);
    return;
  }

  res.writeHead(404);
  res.end();
});

// ───────────────────────── 시작 / 브라우저 열기 ─────────────────────────
// `node server.js --open` 으로 실행하면 서버를 켜고 화면(허브)까지 브라우저로 띄운다.
// 이미 서버가 떠 있으면 새로 띄우지 않고 브라우저만 연다 — 그래서 실행 스크립트를
// 여러 번 눌러도 안전하다. 시작프로그램으로 자동 실행되는 쪽은 --open 없이 돌아서
// 부팅할 때마다 브라우저가 뜨지는 않는다.

const OPEN_BROWSER = process.argv.includes('--open');
const SITE_URL = `http://localhost:${PORT}/`;

function openBrowser(url) {
  const { spawn } = require('child_process');
  try {
    if (process.platform === 'win32') {
      // start의 첫 인자는 창 제목으로 먹히므로 빈 제목("")을 먼저 준다
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (err) {
    console.log(`브라우저를 자동으로 열지 못했습니다. 직접 열어주세요: ${url}`);
  }
}

// 떠 있는 서버의 GET 응답(JSON)을 읽는다. 실패하면 null.
function getLocalJson(p) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: 2000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) { resolve(null); return; }
        try { resolve(JSON.parse(body)); } catch { resolve({}); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

// 포트를 쓰고 있는 프로세스가 "우리 server.js를 돌리는 node"일 때만 PID를 돌려준다(Windows 전용).
function findOurServerPid() {
  if (process.platform !== 'win32') return null;
  const { execSync } = require('child_process');
  try {
    const out = execSync('netstat -ano -p TCP', { encoding: 'utf8' });
    const line = out.split(/\r?\n/).find((l) => new RegExp(`127\\.0\\.0\\.1:${PORT}\\s+\\S+\\s+LISTENING`).test(l));
    const pid = line && Number(line.trim().split(/\s+/).pop());
    if (!pid || pid === process.pid) return null;
    const cmd = execSync(
      `powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine"`,
      { encoding: 'utf8' }
    );
    return /node(\.exe)?"?\s.*server\.js/i.test(cmd) ? pid : null;
  } catch {
    return null;
  }
}

// 코드가 바뀐 뒤에도 옛 서버가 계속 떠 있으면 새 기능(예: 상품별 매출액 저장)이 안 보인다.
// 실행 스크립트를 다시 누르면, 진행 중인 작업이 없을 때 옛 서버를 끄고 새 코드로 다시 띄운다.
async function replaceOutdatedServer() {
  const IDLE = ['idle', 'done', 'error'];
  for (const p of ['/giro/status', '/hims/status', '/hiworks/status']) {
    const st = await getLocalJson(p);
    if (st && st.state && !IDLE.includes(st.state)) {
      console.error(`기존 도우미 서버가 작업 중이라(${p} → ${st.state}) 교체하지 않았습니다. 작업이 끝난 뒤 다시 실행하세요.`);
      return false;
    }
  }
  const pid = findOurServerPid();
  if (!pid) return false;
  console.log(`예전 코드로 떠 있는 도우미 서버(PID ${pid})를 새 코드로 교체합니다...`);
  try { process.kill(pid); } catch (e) { console.error('기존 서버를 끄지 못했습니다:', e.message); return false; }
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (!(await getLocalJson('/__hiline/health'))) return true;
  }
  return false;
}

let replaceTried = false;
server.on('error', async (err) => {
  if (err.code !== 'EADDRINUSE') {
    console.error('서버를 시작하지 못했습니다:', err.message);
    process.exit(1);
  }

  // 포트를 이미 누가 쓰고 있다 — 지금 코드와 같은 서버면 브라우저만 열고 끝낸다.
  const health = await getLocalJson('/__hiline/health');
  if (health && health.version === SERVER_CODE_VERSION) {
    console.log(`도우미 서버가 이미 실행 중입니다 (포트 ${PORT}).`);
    if (OPEN_BROWSER) {
      console.log(`  화면 열기 → ${SITE_URL}`);
      openBrowser(SITE_URL);
    }
    process.exit(0);
  }

  // 예전 코드로 떠 있는 우리 서버 → 교체 시도 (한 번만)
  if (!replaceTried) {
    replaceTried = true;
    if (await replaceOutdatedServer()) {
      server.listen(PORT, '127.0.0.1');
      return;
    }
  }

  if (health) {
    // 교체는 못 했지만 화면은 서빙되는 버전 — 브라우저는 열어준다(새 기능은 안 보일 수 있음)
    console.log(`도우미 서버가 이미 실행 중이지만 예전 코드입니다 (포트 ${PORT}). 새 기능을 쓰려면 기존 Node.js를 종료 후 다시 실행하세요.`);
    if (OPEN_BROWSER) openBrowser(SITE_URL);
    process.exit(0);
  }

  // 옛 버전이 떠 있는 경우 — 그냥 브라우저를 열면 404만 보여서 원인을 알기 어렵다.
  console.error('');
  console.error(`포트 ${PORT}을(를) 이미 쓰고 있는데, 화면(허브) 서빙이 안 되는 옛 버전입니다.`);
  console.error('예전에 실행해둔 도우미 서버가 아직 떠 있는 상태입니다. 아래 중 하나로 해결하세요.');
  console.error('');
  console.error('  1) 작업 관리자에서 기존 "Node.js" 프로세스를 종료한 뒤 이 파일을 다시 실행');
  console.error('  2) 또는 PC를 재시작 (시작프로그램이 새 버전으로 다시 띄웁니다)');
  console.error('');
  console.error(`  포트를 바꿔서 띄우려면:  set HILINE_PORT=8899 && node server.js --open`);
  console.error('');
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`하이라인닷넷 통합 도우미 서버 실행 중`);
  console.log(`  화면 열기 → ${SITE_URL}`);
  console.log('이 창은 도구를 쓰는 동안 계속 열려있어야 합니다.');
  if (OPEN_BROWSER) openBrowser(SITE_URL);
});
