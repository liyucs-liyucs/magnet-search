'use strict';

/* ============================================================
   磁力、115、ED2K检索 · 纯前端离线检索
   数据包 v5 布局（小端，v4 兼容）：每条记录可以是 磁力(BT) / ED2K / 115 共享 链接
     0  magic "MGDB"            4
     4  version                 2   = 5（4 也兼容）
     6  n                       4
     10 tlen                    4
     14 titles (UTF-8, \n 连接) tlen      (补齐至 4 字节)
        hashes                 20*n   BT=SHA1 / ED2K=MD4(前16字节) / 115=全零
        sizes                   2*n   (0.1GB 为单位, 0xFFFF=未知, 0xFFFE=封顶)
        ltypes                   n    0=磁力 1=ED2K 2=115 3=其他链接
        llen                    4
        links (UTF-8, \n 连接)  llen 每记录一行；磁力记录为空行（可用 hash 现拼）
        stlen                   4    v5 新增：体积文本段长度
        sizeTexts               stlen v5 新增：\n 连接，每条一个体积文本，空串=用数值 size
   体积文本用于突破 uint16 定点上限（约 6.5TB），支持 "120TB" / "1.5PB" 等自由文本。

   增量层（用户后导入的包）不拼进主库字符串，单独成层：
   索引空间 0..baseN-1 是主库，baseN..baseN+dn-1 是增量。
   好处是不用复制 40MB 的标题串，移动端不会因峰值内存被打爆。
   ============================================================ */

const DB_URL = 'data/mag.bin';
const PARTS_URL = 'data/parts.txt';  // 分片清单："片数 总字节"，存在则走并行分片下载
const VER_URL = 'data/ver.txt';   // 极小的版本号文件，用来击穿浏览器/CDN 缓存
const PUBDATE_URL = 'data/publish-date.txt';  // 发布日期（每次发布时写入当天日期）
// jsDelivr CDN（Cloudflare 国内节点，比 github.io 直连快得多）。
// 分片文件名已带版本号（mag-v<ver>-<i>.bin），URL 用 @main 即可；版本号变化=新URL，缓存天然击穿。
const CDN_BASE = 'https://cdn.jsdelivr.net/gh/liyucs-liyucs/magnet-search@main/data/';

/* 影片介绍：第三方影视资料站的公开查询接口（游客态，搜索 + 详情两步） */
const MOV_APP_ID = '83768d9ad4';
const MOV_IDENTITY = '23734adac0301bccdcb107c4aa21f96c';
const MOV_MIRRORS = [
  'https://www.0bt0.com', 'https://www.1bt0.com',
  'https://www.2bt0.com', 'https://www.6bt0.com', 'https://www.butai0.vip'
];
const MOV_CACHE_KEY = 'mag-movie-info-v1';
const MOV_CACHE_TTL = 30 * 24 * 3600 * 1000;  // 详情按 IP 计配额，缓存 30 天
const MOV_CACHE_MAX = 200;

const MAX_SHOW = 200;        // 最多渲染的结果条数
const MAX_ITER = 2000000;    // 单次扫描的命中次数上限（极常见子串才可能触及）
const PRE_RANK = 600;        // 大结果集先粗排保留的条数
const SMALL_SET = 6000;      // 小于此规模直接全量精排

const LT_BT = 0, LT_ED2K = 1, LT_115 = 2, LT_URL = 3;
const LT_LABEL = ['磁力', 'ED2K', '115', '链接'];

const IDB_NAME = 'magnet-search';
const IDB_VER = 2;
const IDB_STORE = 'packs';
const SNAP_STORE = 'snap';   // 主库快照 {key:'main', ver, buf}：版本一致时零下载
const MAX_IMPORT_ROWS = 100000;              // 单次导入条数上限
const MAX_IMPORT_BYTES = 16 * 1024 * 1024;   // 单文件大小上限（浏览器解析 xlsx 很吃内存）

const S = {
  ready: false,
  n: 0,            // 总数 = baseN + dn
  baseN: 0,        // 主库条数
  titles: '',
  lower: null,
  offs: null,
  u8: null,
  dv: null,
  hay: '',
  hashOff: 0, szOff: 0, ltOff: 0,
  links: '',       // 非磁力记录的链接（按记录顺序，\n 连接；磁力记录为空行）
  linkMap: null,   // 记录号 → 链接，只存非磁力记录
  sizeTexts: null, // v5：体积文本数组（主库每条一个，空串表示用数值 size）
  stOff: 0, stLen: 0, // v5 体积文本段在原始 buffer 里的位置（导出时用）
  // ---- 增量层 ----
  dn: 0,
  dTitles: '',
  dLower: null,
  dOffs: null,
  dHash: null,     // Uint8Array(20*dn)
  dSize: null,     // Uint16Array(dn)
  dLt: null,       // Uint8Array(dn)
  dLinkMap: null,  // 增量记录号 → 链接
  dLinks: '',      // 增量链接串（导出时用）
  dPkg: null,      // Uint16Array(dn) 每条属于哪个包，用于删除
  dHay: '',
  // 主库 hash 排序索引，导入去重时惰性构建
  hidx: null,
  hw: null,
  // 115 分享码集合（这类记录没有哈希，只能按链接里的分享码去重）
  c115: null,
};

const el = (id) => document.getElementById(id);
const ui = {
  boot: el('boot'), bootBar: el('bootBar'), bootFill: el('bootFill'),
  bootStatus: el('bootStatus'), bootErr: el('bootErr'),
  q: el('q'), clr: el('clr'), list: el('list'), idle: el('idle'),
  rbar: el('rbar'), rcount: el('rcount'), toast: el('toast'),
  statCount: el('statCount'), brandCnt: el('brandCnt'), footN: el('footN'),
  pubDate: el('pubDate'), hd: el('hd'),
};

let sortMode = 'rel';
let lastResults = null;
let searchTimer = 0;

/* ---------------- 工具 ---------------- */
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const fmtNum = (v) => v.toLocaleString('en-US');

function hashOf(i) {
  let s = '';
  if (i < S.baseN) {
    const o = S.hashOff + i * 20;
    for (let k = 0; k < 20; k++) s += HEX[S.u8[o + k]];
    return s;
  }
  const o = (i - S.baseN) * 20;
  for (let k = 0; k < 20; k++) s += HEX[S.dHash[o + k]];
  return s;
}

/* 链接类型：0=磁力 1=ED2K 2=115 3=其他 */
function ltOf(i) {
  return i < S.baseN ? S.u8[S.ltOff + i] : S.dLt[i - S.baseN];
}

/* 按类型返回正确长度的哈希串：磁力 40 位、ED2K 32 位（MD4）、115 为空 */
function hashHex(i) {
  const lt = ltOf(i);
  if (lt === LT_BT) return hashOf(i);
  if (lt === LT_ED2K) return hashOf(i).slice(0, 32);
  return '';
}

/* 记录对应的可复制链接 */
function linkOf(i) {
  const lt = ltOf(i);
  if (lt === LT_BT) return 'magnet:?xt=urn:btih:' + hashOf(i);
  const map = i < S.baseN ? S.linkMap : S.dLinkMap;
  if (!map) return '';
  return map.get(i < S.baseN ? i : i - S.baseN) || '';
}
function rawSize(i) {
  return i < S.baseN ? S.dv.getUint16(S.szOff + i * 2, true) : S.dSize[i - S.baseN];
}
function sizeOf(i) {
  const v = rawSize(i);
  return v === 0xFFFF ? 0 : v / 10;
}
/* 0xFFFF = 尚未查到；0 = 已确认体积但小于 0.1GB 精度下限 */
function sizeUnknown(i) { return rawSize(i) === 0xFFFF; }
/* v5 体积文本（TB/PB/自由文本），只对主库有意义；空串表示回退到数值 size */
function sizeTextOf(i) {
  if (i >= S.baseN || !S.sizeTexts) return '';
  return S.sizeTexts[i] || '';
}
/* 用于排序的真实体积（统一折算成 GB）：优先解析 v5 文本，否则用定点数值 */
function sizeValue(i) {
  const txt = sizeTextOf(i);
  if (txt) {
    const m = txt.match(/([\d.]+)\s*(PB|TB|GB)/i);
    if (m) {
      const v = parseFloat(m[1]) || 0;
      const u = m[2].toUpperCase();
      if (u === 'PB') return v * 1024 * 1024;
      if (u === 'TB') return v * 1024;
      return v;
    }
  }
  return sizeOf(i);
}
function fmtSize(v) {
  if (!v) return '';
  if (v >= 1024) return (v / 1024).toFixed(2) + ' TB';
  if (v >= 100) return v.toFixed(0) + ' GB';
  if (v >= 10) return v.toFixed(1) + ' GB';
  return v.toFixed(2) + ' GB';
}
function titleOf(i) {
  if (i < S.baseN) return S.titles.slice(S.offs[i], S.offs[i + 1] - 1);
  const k = i - S.baseN;
  return S.dTitles.slice(S.dOffs[k], S.dOffs[k + 1] - 1);
}
function lenOf(i) {
  if (i < S.baseN) return S.offs[i + 1] - S.offs[i] - 1;
  const k = i - S.baseN;
  return S.dOffs[k + 1] - S.dOffs[k] - 1;
}

function toast(msg) {
  ui.toast.textContent = msg;
  ui.toast.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => ui.toast.classList.remove('on'), 1500);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) { /* 落到兜底方案 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-999px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (e) {
    return false;
  }
}

/* ---------------- 加载 ---------------- */
function bootProgress(frac, text, indeterminate) {
  if (text) ui.bootStatus.textContent = text;
  if (indeterminate) {
    ui.bootBar.classList.add('indet');
    return;
  }
  ui.bootBar.classList.remove('indet');
  ui.bootFill.style.width = (Math.min(1, Math.max(0, frac)) * 100).toFixed(1) + '%';
}

function bootFail(msg, hint) {
  ui.bootBar.classList.remove('indet');
  ui.bootErr.hidden = false;
  ui.bootErr.innerHTML = msg + (hint ? '<br><span style="color:var(--dim)">' + hint + '</span>' : '');
  ui.bootStatus.textContent = '加载失败';
}

async function gunzip(blob, onProgress) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持解压（需要 Chrome 80+ / Safari 16.4+），请升级浏览器后重试。');
  }
  const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
    if (onProgress) onProgress(total);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out.buffer;
}

/* 先无缓存地读版本号（几十字节），用它给数据文件URL加后缀。
   数据更新→版本号变化→URL变化→浏览器必然重新下载，不再依赖用户手动强刷。 */
async function fetchDbVer() {
  try {
    const r = await fetch(VER_URL + '?t=' + Date.now(), { cache: 'no-store' });
    if (r.ok) {
      const v = (await r.text()).trim();
      if (/^[A-Za-z0-9_.-]{1,40}$/.test(v)) return v;
    }
  } catch (e) { /* 老站点没有版本文件，退回时间戳 */ }
  return String(Date.now());
}

/* 读取发布日期（每次发布写入的当天日期），无缓存；失败则隐藏标签，不影响主流程 */
async function loadPubDate() {
  if (!ui.pubDate) return;
  try {
    const r = await fetch(PUBDATE_URL + '?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return;
    const t = (await r.text()).trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
    if (!m) return;
    // 顶部紧凑显示「更 MM-DD」，title 暴露完整日期
    ui.pubDate.textContent = '更 ' + m[2] + '-' + m[3];
    ui.pubDate.title = '数据发布日期：' + m[1] + '-' + m[2] + '-' + m[3];
    ui.pubDate.hidden = false;
  } catch (e) { /* 老站点没有该文件，保持隐藏 */ }
}

/* 带超时的 fetch：单连接在国内到 github.io 常只有 ~40KB/s，
   10 分钟都下不完 22MB，浏览器/内置预览会卡死无任何回调。这里给每次请求
   设硬超时（默认 25s），超时抛出明确错误，避免无限等待。 */
async function fetchTimeout(url, opts, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms || 25000);
  try {
    return await fetch(url, Object.assign({ signal: ctl.signal }, opts || {}));
  } finally {
    clearTimeout(timer);
  }
}

/* 读一个分片（带进度回调），返回 Uint8Array。 */
async function readPart(url, onBytes, timeoutMs) {
  const res = await fetchTimeout(url, { cache: 'force-cache' }, timeoutMs);
  if (!res.ok) throw new Error('分片请求失败：HTTP ' + res.status);
  const total = Number(res.headers.get('content-length')) || 0;
  if (res.body && total > 0) {
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0, last = 0, sinceReport = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      sinceReport += value.length;
      if (got - last > 100000) { last = got; onBytes(sinceReport); sinceReport = 0; }
    }
    if (sinceReport > 0) onBytes(sinceReport);  // 补齐最后不足阈值的一段
    const out = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  onBytes(buf.length);
  return buf;
}

/* 并行下载一组分片（指定 URL 生成器）。成功返回合并 Blob，失败抛错。 */
async function fetchPartSet(v, count, total, makeUrl, force, timeoutMs) {
  let got = 0, last = 0;
  const jobs = [];
  for (let i = 0; i < count; i++) {
    jobs.push(readPart(makeUrl(i), (n) => {
      got += n;
      if (got - last > 190000 || got >= total) {
        last = got;
        bootProgress(got / total, '并行下载 ' + (got / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + ' MB');
      }
    }, timeoutMs));
  }
  const chunks = await Promise.all(jobs);
  return new Blob(chunks);
}

/* 尝试分片下载。优先 jsDelivr CDN（国内快），失败回退 github.io 本地分片。
   成功返回合并后的 Blob；都失败返回 null，由调用方回退单文件 mag.bin。
   分片文件名带版本号（mag-v<ver>-<i>.bin），故 URL 本身即缓存键，无需额外击穿。 */
async function fetchParts(v, force) {
  let count, total;
  try {
    const pr = await fetchTimeout(PARTS_URL + '?v=' + encodeURIComponent(v) + (force ? '&nc=' + Date.now() : ''),
      { cache: 'no-store' }, 10000);
    if (!pr.ok) return null;
    const line = (await pr.text()).trim().split(/\s+/);
    count = parseInt(line[0], 10);
    total = parseInt(line[1], 10);
    if (!(count >= 2 && count <= 32) || !(total > 0)) return null;
  } catch (e) { return null; }

  const nc = force ? '&nc=' + Date.now() : '';
  const nameOf = (i) => 'mag-v' + v + '-' + i + '.bin';

  // ① jsDelivr CDN（含 nc 击穿缓存按钮；版本号已保证正常更新必是新 URL）
  if (!force) {
    try {
      bootProgress(0, '从 CDN 下载…', true);
      return await fetchPartSet(v, count, total,
        (i) => CDN_BASE + nameOf(i), force, 90000);
    } catch (e) {
      console.warn('CDN 分片下载失败，回退 github.io：', e.message);
    }
  }

  // ② github.io 本地分片（CDN 不可用/被墙/force 时用；同源，慢但稳）
  try {
    return await fetchPartSet(v, count, total,
      (i) => 'data/' + nameOf(i) + nc, force, 120000);
  } catch (e) {
    console.warn('本地分片下载失败，回退单文件：', e.message);
    return null;
  }
}

async function fetchDb(ver, force) {
  const v = ver || await fetchDbVer();
  // ① 优先并行分片下载（github.io 单连接限速，分片能显著提速）
  const partBlob = await fetchParts(v, force);
  if (partBlob) return partBlob;

  // ② 回退：单文件 mag.bin
  const res = await fetchTimeout(DB_URL + '?v=' + encodeURIComponent(v) + (force ? '&nc=' + Date.now() : ''),
    { cache: force ? 'no-store' : 'force-cache' }, 300000);
  if (!res.ok) throw new Error('数据文件请求失败：HTTP ' + res.status);
  const total = Number(res.headers.get('content-length')) || 0;
  let blob;

  if (res.body && total > 0) {
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    let last = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      if (got - last > 190000) {
        last = got;
        bootProgress(got / total, '下载索引 ' + (got / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + ' MB');
      }
    }
    blob = new Blob(chunks);
  } else {
    bootProgress(0, '下载索引…', true);
    blob = await res.blob();
  }
  return blob;
}

/* 把「\n 连接」的链接串按记录号建映射，只保留非磁力记录，磁力记录不占内存 */
function buildLinkMap(links, n, ltAt) {
  let any = false;
  for (let i = 0; i < n; i++) {
    if (ltAt(i) !== LT_BT) { any = true; break; }
  }
  if (!any) return null;
  const map = new Map();
  let pos = 0;
  for (let i = 0; i < n; i++) {
    let end = links.indexOf('\n', pos);
    if (end < 0) end = links.length;
    if (ltAt(i) !== LT_BT) map.set(i, links.slice(pos, end));
    pos = end + 1;
  }
  return map;
}

function parseDb(buf) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  if (u8[0] !== 77 || u8[1] !== 71 || u8[2] !== 68 || u8[3] !== 66) {
    throw new Error('数据文件格式不正确');
  }
  const ver = dv.getUint16(4, true);
  if (ver !== 4 && ver !== 5) throw new Error('数据版本不兼容：v' + ver + '（请刷新页面重新加载）');
  const n = dv.getUint32(6, true);
  const tlen = dv.getUint32(10, true);
  let p = 14;
  const titlesBytes = u8.subarray(p, p + tlen);
  p += tlen;
  p += (4 - (p % 4)) % 4;

  const hashOff = p;
  const szOff = hashOff + n * 20;
  const ltOff = szOff + n * 2;
  if (ltOff + n + 4 > u8.length) {
    throw new Error('数据长度校验失败（记录头越界）');
  }
  const llen = dv.getUint32(ltOff + n, true);
  const linksOff = ltOff + n + 4;
  if (linksOff + llen > u8.length) {
    throw new Error('数据长度校验失败（期望至少 ' + (linksOff + llen) + '，实际 ' + u8.length + '）');
  }

  // v5：links 之后是 stlen + sizeTexts；v4 没有这段
  let stOff = 0, stLen = 0;
  let sizeTexts = null;
  if (ver >= 5 && linksOff + llen + 4 <= u8.length) {
    stOff = linksOff + llen;
    stLen = dv.getUint32(stOff, true);
    if (stOff + 4 + stLen <= u8.length) {
      sizeTexts = new TextDecoder().decode(u8.subarray(stOff + 4, stOff + 4 + stLen)).split('\n');
      while (sizeTexts.length < n) sizeTexts.push('');
      sizeTexts.length = n;
    }
  }
  if (sizeTexts && sizeTexts.length !== n) sizeTexts = null;

  Object.assign(S, { u8, dv, n, baseN: n, hashOff, szOff, ltOff,
                     sizeTexts: sizeTexts, stOff: stOff, stLen: stLen });
  S.links = '';
  S.linkMap = null;
  S.c115 = null;

  S.titles = new TextDecoder().decode(titlesBytes);
  S.hay = S.titles;

  const offs = new Uint32Array(n + 1);
  let pos = 0;
  for (let i = 0; i < n; i++) {
    offs[i] = pos;
    const nl = S.titles.indexOf('\n', pos);
    pos = nl < 0 ? S.titles.length : nl + 1;
  }
  offs[n] = S.titles.length + 1;
  S.offs = offs;

  if (llen > 0) {
    S.links = new TextDecoder().decode(u8.subarray(linksOff, linksOff + llen));
    S.linkMap = buildLinkMap(S.links, n, (i) => u8[ltOff + i]);
  }
}

async function init() {
  try {
    if (location.protocol === 'file:') {
      bootFail('无法直接双击打开本地文件。',
        '浏览器不允许网页读取本地数据文件，请通过在线链接访问，或在本机用 http 服务打开（例如在目录下执行 <code>python -m http.server</code>）。');
      return;
    }
    bootProgress(0, '连接数据源…');
    const ver = await fetchDbVer();
    // ?force=1 手动强制重新下载（忽略本地快照），用于排查/校验
    const force = /[?&]force=1\b/.test(location.search);
    let buf, dbErr = null, parseMs = 0, fromSnap = false;

    // ① 版本一致则优先用本地快照，全程零网络下载
    if (!force) {
      try {
        const snap = await snapGet();
        if (snap && snap.ver === ver && snap.buf && snap.buf.byteLength > 0) {
          bootProgress(0.9, '读取本地缓存…', true);
          await new Promise((r) => setTimeout(r, 30));
          try {
            const t = performance.now();
            parseDb(snap.buf);              // parseDb 只读引用，不消费 buffer
            parseMs = Math.round(performance.now() - t);
            buf = snap.buf;
            fromSnap = true;
          } catch (e) {
            console.warn('本地快照解析失败，改为下载：', e.message);
          }
        }
      } catch (e) {
        console.warn('读取本地快照失败，改为下载：', e.message);
      }
    }

    // ② 无快照 / 版本变化 / 快照损坏 → 下载，成功后写入快照
    if (!fromSnap) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const task = await fetchDb(ver, attempt > 0);
        const head = new Uint8Array(await task.slice(0, 4).arrayBuffer());
        // 托管端可能对传输再做一层 gzip 并已由浏览器解码，用魔数区分，避免重复解压
        const isGzip = head[0] === 0x1f && head[1] === 0x8b;
        if (isGzip) {
          bootProgress(0.5, '解压索引…', true);
          await new Promise((r) => setTimeout(r, 30));
          buf = await gunzip(task);
        } else {
          bootProgress(0.9, '读取索引…', true);
          await new Promise((r) => setTimeout(r, 30));
          buf = await task.arrayBuffer();
        }
        bootProgress(0.9, '构建检索表…', true);
        await new Promise((r) => setTimeout(r, 30));
        try {
          const t = performance.now();
          parseDb(buf);
          parseMs = Math.round(performance.now() - t);
          dbErr = null;
          break;
        } catch (e) {
          dbErr = e;
          if (attempt === 0) {
            // 缓存里是旧版数据（v3/v2）或残缺文件，绕过缓存重试一次
            console.warn('缓存数据不兼容，绕过缓存重试：', e.message);
            bootProgress(0, '数据已更新，重新获取…');
            continue;
          }
        }
      }
      if (dbErr) throw dbErr;
      // 下载且解析成功 → 写快照；写失败不影响主流程（下次仍可正常下载）
      try { await snapPut(ver, buf); }
      catch (e) { console.warn('写入本地快照失败（不影响使用）：', e.message); }
    }
    const ms = parseMs;

    bootProgress(0.95, '读取本地增量…', true);
    try {
      await loadDelta();
    } catch (e) {
      console.warn('增量读取失败，按无增量启动', e);
    }

    S.ready = true;
    try { if (window.__clearBootWatchdog) window.__clearBootWatchdog(); } catch (_) {}
    bootProgress(1, '就绪');
    ui.boot.classList.add('gone');
    setTimeout(() => { ui.boot.style.display = 'none'; }, 420);

    refreshCounts(ms);
    loadPubDate();  // 发布日期独立异步加载，不阻塞检索就绪

    renderIdle();
    const fromHash = readHash();
    if (fromHash) {
      ui.q.value = fromHash;
      ui.clr.classList.add('on');
      runSearch(fromHash);
    }
    ui.q.focus({ preventScroll: true });
  } catch (err) {
    console.error(err);
    try { if (window.__clearBootWatchdog) window.__clearBootWatchdog(); } catch (_) {}
    bootFail('加载失败：' + (err && err.message ? err.message : String(err)),
      '请检查网络后刷新重试。');
  }
}

/* ---------------- 检索 ---------------- */
function normTerms(q) {
  return String(q)
    .toLowerCase()
    .split(/[\s\u3000,，;；|]+/)
    .map((t) => t.replace(/^[.\-_]+|[.\-_]+$/g, ''))
    .filter((t) => t.length > 0)
    .slice(0, 6);
}

/* 在单层内扫描一个词，命中索引写入 out（全局索引 = from0 + 层内偏移） */
function scanLayer(hay, offs, from0, count, term, out) {
  if (!count || !hay) return false;
  let from = 0;
  let idx = -1;
  let iter = 0;
  for (;;) {
    const pos = hay.indexOf(term, from);
    if (pos < 0) break;
    while (idx + 1 < count && offs[idx + 1] <= pos) idx++;
    const g = from0 + idx;
    if (out.length === 0 || out[out.length - 1] !== g) out.push(g);
    from = pos + 1;
    if (++iter >= MAX_ITER) return true;
  }
  return false;
}

function findRecords(term) {
  const out = [];
  let truncated = scanLayer(S.hay, S.offs, 0, S.baseN, term, out);
  if (S.dn) truncated = scanLayer(S.dHay, S.dOffs, S.baseN, S.dn, term, out) || truncated;
  return { list: out, truncated };
}

function intersect(a, b) {
  const out = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i], y = b[j];
    if (x === y) { out.push(x); i++; j++; }
    else if (x < y) i++;
    else j++;
  }
  return out;
}

/* 廉价分：不切片标题，只看长度与体积，用于大结果集粗排 */
function cheapScore(i) {
  const len = lenOf(i);
  const sz = sizeOf(i);
  return -Math.min(len, 600) * 0.5 + (sz > 0 ? Math.min(Math.log2(sz + 1) * 3.4, 32) : 0);
}

function scoreOf(i, q0, fullQ) {
  const t = titleOf(i).toLowerCase();
  let s = 0;
  if (t === fullQ) s += 1200;
  else if (t.startsWith(fullQ)) s += 420;
  const p = t.indexOf(q0);
  if (p > 0) s += Math.max(0, 130 - p * 0.7);
  s -= Math.min(t.length, 280) * 0.5;
  const sz = sizeOf(i);
  if (sz > 0) s += Math.min(Math.log2(sz + 1) * 3.4, 32);
  return s;
}

function preTrim(ids) {
  const keys = new Float64Array(ids.length);
  for (let k = 0; k < ids.length; k++) keys[k] = cheapScore(ids[k]);
  const order = new Array(ids.length);
  for (let k = 0; k < ids.length; k++) order[k] = k;
  order.sort((a, b) => keys[b] - keys[a]);
  const keep = Math.min(PRE_RANK, ids.length);
  const out = new Array(keep);
  for (let k = 0; k < keep; k++) out[k] = ids[order[k]];
  return out;
}

function search(raw) {
  const t0 = performance.now();
  const terms = normTerms(raw);
  if (!terms.length) return null;

  // 特殊关键字「大包」：列出体积超过 1TB 的资源，按真实体积降序。
  // 支持「大包」单独使用，或与其它词组合（如「大包 4K」）做交集筛选。
  const bigIdx = terms.indexOf('大包');
  if (bigIdx >= 0) {
    const rest = terms.filter((_, k) => k !== bigIdx);
    const ids = [];
    for (let i = 0; i < S.n; i++) {
      if (sizeOf(i) <= 1000) continue;  // 数值 size 封顶 6553.4GB，1TB 以内直接排除
      if (rest.length && !rest.every((t) => titleOf(i).toLowerCase().includes(t))) continue;
      ids.push(i);
    }
    ids.sort((a, b) => sizeValue(b) - sizeValue(a));
    return {
      ids,
      total: ids.length,
      truncated: false,
      ms: Math.round(performance.now() - t0),
      terms: rest,
      bigPack: true,
    };
  }

  const needLower = terms.some((t) => /[a-z]/.test(t));
  if (needLower) {
    if (!S.lower) S.lower = S.titles.toLowerCase();
    if (S.dn && !S.dLower) S.dLower = S.dTitles.toLowerCase();
  }
  S.hay = needLower ? (S.lower || S.titles) : S.titles;
  S.dHay = S.dn ? (needLower ? (S.dLower || S.dTitles) : S.dTitles) : '';

  const scans = terms.map(findRecords);
  scans.sort((a, b) => a.list.length - b.list.length);

  let hits = scans[0].list;
  let truncated = scans[0].truncated;
  for (let k = 1; k < scans.length && hits.length; k++) {
    hits = intersect(hits, scans[k].list);
    truncated = truncated || scans[k].truncated;
  }

  let ids = hits;
  const realTotal = ids.length;

  const fullQ = terms.join(' ');
  const q0 = terms[0];

  if (sortMode === 'size') {
    let pool = ids.length > SMALL_SET ? preTrim(ids) : ids;
    pool.sort((a, b) => sizeOf(b) - sizeOf(a));
    ids = pool;
  } else {
    const pool = ids.length > SMALL_SET ? preTrim(ids) : ids;
    const scored = pool.map((i) => [i, scoreOf(i, q0, fullQ)]);
    scored.sort((a, b) => b[1] - a[1] || sizeOf(b[0]) - sizeOf(a[0]));
    ids = scored.map((x) => x[0]);
  }

  return {
    ids,
    total: realTotal,
    truncated,
    ms: Math.round(performance.now() - t0),
    terms,
  };
}

/* ---------------- 渲染 ---------------- */
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function titleNode(i, terms) {
  const title = titleOf(i);
  const lower = title.toLowerCase();
  const ranges = [];
  for (const t of terms) {
    let p = 0;
    while (p <= lower.length) {
      const k = lower.indexOf(t, p);
      if (k < 0) break;
      ranges.push([k, k + t.length]);
      p = k + t.length;
    }
  }
  if (!ranges.length) return document.createTextNode(title);
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  const frag = document.createDocumentFragment();
  let cur = 0;
  for (const [s, e] of merged) {
    if (s > cur) frag.appendChild(document.createTextNode(title.slice(cur, s)));
    const m = document.createElement('mark');
    m.textContent = title.slice(s, e);
    frag.appendChild(m);
    cur = e;
  }
  if (cur < title.length) frag.appendChild(document.createTextNode(title.slice(cur)));
  return frag;
}

function buildCard(i, terms) {
  const card = document.createElement('div');
  card.className = 'card';

  const t = document.createElement('div');
  t.className = 'title';
  t.appendChild(titleNode(i, terms));
  card.appendChild(t);

  const tags = document.createElement('div');
  tags.className = 'tags';
  // 增量层的记录（索引 ≥ 主库条数）是用户自己添加的数据，明确标注
  if (i >= S.baseN) {
    const localTag = document.createElement('span');
    localTag.className = 'tag local';
    localTag.textContent = '本地';
    localTag.title = '这条来自你自己添加的数据包，不在公共库里';
    tags.appendChild(localTag);
  }
  const lt = ltOf(i);
  if (lt !== LT_BT) {
    const kind = document.createElement('span');
    kind.className = 'tag lt' + (lt === LT_115 ? ' c115' : '');
    kind.textContent = LT_LABEL[lt] || '链接';
    tags.appendChild(kind);
  }
  const sz = sizeOf(i);
  const szText = sizeTextOf(i);
  const span = document.createElement('span');
  span.className = 'tag sz';
  // v5 体积文本优先（支持 TB/PB 与任意标注），没有才回退到数值 size
  span.textContent = szText || (sizeUnknown(i) ? '大小未知' : (sz ? fmtSize(sz) : '<0.1GB'));
  if (szText) span.title = '体积以文本形式记录（可超过 6.5TB 定点上限）';
  tags.appendChild(span);
  card.appendChild(tags);

  const foot = document.createElement('div');
  foot.className = 'foot';

  const mag = document.createElement('div');
  mag.className = 'mag';
  const link = linkOf(i) || '—';
  mag.textContent = link;
  mag.title = link;
  foot.appendChild(mag);

  const copy = document.createElement('button');
  copy.className = 'act primary';
  copy.textContent = '复制';
  copy.dataset.copy = link;
  foot.appendChild(copy);

  const open = document.createElement('button');
  open.className = 'act';
  open.textContent = '打开';
  open.dataset.open = link;
  foot.appendChild(open);

  // 影片介绍：按这条结果自身的标题提取片名，联网查询海报与简介
  const info = document.createElement('button');
  info.className = 'act';
  info.textContent = '介绍';
  info.dataset.movie = String(i);
  info.title = '查看影片介绍（海报、评分、简介）';
  foot.appendChild(info);

  card.appendChild(foot);
  return card;
}

function renderResults(r, raw) {
  lastResults = { r, raw };
  ui.idle.innerHTML = '';
  ui.rbar.hidden = false;
  ui.list.innerHTML = '';

  if (!r || !r.ids.length) {
    ui.rcount.innerHTML = r && r.bigPack ? '没有体积超过 1TB 的大包' : '没有匹配的结果';
    ui.list.innerHTML = r && r.bigPack
      ? '<div class="empty">当前库里没有体积超过 1TB 的资源。<br>可以试试「大包 4K」等组合词缩小范围。</div>'
      : '<div class="empty">换个更短的关键词试试，比如只输入片名主体，<br>或者去掉分辨率、字幕等后缀。</div>';
    return;
  }

  const shown = Math.min(r.ids.length, MAX_SHOW);
  ui.rcount.innerHTML = (r.bigPack ? '体积超 1TB 的大包 <b>' : '找到 <b>') +
    fmtNum(r.total) + (r.truncated ? '+' : '') + '</b> 条' +
    (r.total > shown ? '，显示前 ' + shown + ' 条' : '') +
    '<span class="tm">' + r.ms + ' ms</span>';

  const frag = document.createDocumentFragment();
  for (let k = 0; k < shown; k++) frag.appendChild(buildCard(r.ids[k], r.terms));
  ui.list.appendChild(frag);
  ui.list.scrollTop = 0;
}

function renderIdle() {
  lastResults = null;
  ui.rbar.hidden = true;
  ui.list.innerHTML = '';
  const picks = ['流浪地球', '三体', '奥本海默', '沙丘', '繁花', '狂飙', '星际穿越', '甄嬛传'];
  ui.idle.innerHTML =
    '<div class="hint">' +
    '<div class="big">输入片名，立刻拿到下载链接</div>' +
    '<div class="sub">' + fmtNum(S.n) + ' 条资源全部内置在页面里，检索在你自己的浏览器完成<br>' +
    (S.dn ? '其中 ' + fmtNum(S.dn) + ' 条来自你导入的包，点右上角 ＋ 可继续添加<br>' : '点右上角 ＋ 可以导入自己的磁力包<br>') +
    '输入「大包」可列出所有体积超 1TB 的资源（也支持「大包 4K」等组合）<br>' +
    '不需要联网查询，也不会记录你搜了什么</div>' +
    '<div class="sugg">' + picks.map((p) => '<button data-q="' + p + '">' + p + '</button>').join('') + '</div>' +
    '</div>';
}

/* ---------------- 影片介绍（联网查询，仅点击时触发） ----------------
   取自「不太灵」站点 App 的公开接口：搜索取 idcode → 详情取海报/简介。
   游客态即可用；详情按 IP 计浏览配额，故按片名做 localStorage 缓存。
   站点接口偶发 500 / 连接重置，失败自动切换镜像最多 3 个节点。       */

const MOV_TECH = /\b(?:19|20)\d{2}\b|\b\d{3,4}[pi]\b|\b(?:4|8)k\b|\b(?:hdr|dv|web-?dl|bluray|bdrip|remux|hdtv|x26[45]|h26[45]|hevc|ddp?\d|eac3|aac|dts|truehd|atmos)\b/i;
const MOV_JUNK = /^(?:第|全|完结|更新|共)\d+|^(?:简|繁|中|英|日|韩|国|粤|台|双语|内封|外挂).{0,4}字幕|^\[.*\]$|^【.*】$/;

/* 从一条资源的标题里提炼出可用于检索的片名（中文优先，其次英文） */
function movieNameOf(i) {
  let s = String(titleOf(i) || '').trim();
  try { s = decodeURIComponent(s); } catch (_) {}
  s = s.replace(/\s+[\d.]+\s*(?:TB|GB|MB|G|M)\s*$/i, '');   // 末尾体积
  s = s.replace(/[\[【][^\]】]{0,30}[\]】]/g, ' ');           // 中括号备注
  s = s.replace(/\.(?:torrent|mkv|mp4|iso)$/i, '');
  const parts = s.split(/[\s._+—–-]+/).filter(Boolean);
  const zh = parts.find((p) => /[\u4e00-\u9fa5]/.test(p) && !MOV_JUNK.test(p));
  if (zh) {
    // 中文片名常与英文/年份粘连，取连续中文主体（允许 2 及以上字）
    const m = zh.match(/[\u4e00-\u9fa5]{2,}/);
    if (m) return m[0].slice(0, 30);
  }
  const en = [];
  for (const p of parts) {
    if (!/^[A-Za-z][A-Za-z0-9'&]*$/.test(p)) break;
    if (MOV_TECH.test(p) || MOV_JUNK.test(p)) break;
    en.push(p);
    if (en.length >= 5) break;
  }
  return en.join(' ').slice(0, 60);
}

function movEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function movWithAuth(path) {
  return path + (path.indexOf('?') >= 0 ? '&' : '?') +
    'app_id=' + MOV_APP_ID + '&identity=' + MOV_IDENTITY;
}
function movGetJSON(base, path) {
  return fetch(base + movWithAuth(path), { credentials: 'omit' })
    .then((r) => {
      if (r.status >= 500 || r.status === 404) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then((j) => {
      if (!j || j.code !== 200) throw new Error((j && j.message) || '接口无数据');
      return j.data;
    });
}
/* 主节点失败自动换镜像，最多 3 个 */
function movTryMirrors(path) {
  let last = null;
  function next(k) {
    if (k >= Math.min(3, MOV_MIRRORS.length))
      return Promise.reject(last || new Error('全部节点失败'));
    return movGetJSON(MOV_MIRRORS[k], path).catch((e) => { last = e; return next(k + 1); });
  }
  return next(0);
}
function movHttpsify(u) {
  if (!u) return '';
  if (u.indexOf('//') === 0) return 'https:' + u;
  if (u.charAt(0) === '/') return MOV_MIRRORS[0] + u;
  if (u.indexOf('nopic') >= 0) return '';
  return u;
}
function movThumb(u) {
  if (!u) return '';
  const raw = u.replace(/^https?:\/\//, '');
  return 'https://images.weserv.nl/?url=' + encodeURIComponent(raw) + '&w=300&output=webp&q=72&we';
}
function movPickCode(o) {
  const m = String(o.mv || o.aurl || '').match(/\/mv\/(\d+)/);
  return o.idcode || o.doub_id || (m && m[1]) || o.id || '';
}

function movCacheLoad() {
  try { return JSON.parse(localStorage.getItem(MOV_CACHE_KEY) || '{}') || {}; }
  catch (_) { return {}; }
}
function movCacheGet(name) {
  const hit = movCacheLoad()[name];
  if (hit && hit.at && Date.now() - hit.at < MOV_CACHE_TTL && hit.data) return hit.data;
  return null;
}
function movCachePut(name, data) {
  try {
    const c = movCacheLoad();
    c[name] = { at: Date.now(), data };
    const keys = Object.keys(c);
    if (keys.length > MOV_CACHE_MAX) {
      keys.sort((a, b) => (c[a].at || 0) - (c[b].at || 0));
      for (let k = 0; k < keys.length - MOV_CACHE_MAX; k++) delete c[keys[k]];
    }
    localStorage.setItem(MOV_CACHE_KEY, JSON.stringify(c));
  } catch (_) {}
}

/* 片名 → 搜索 → 详情，返回海报 + 简介等 */
function lookupMovie(name) {
  const cached = movCacheGet(name);
  if (cached) return Promise.resolve(cached);
  return movTryMirrors('/prod/api/v1/getVideoList?sb=' + encodeURIComponent(name) +
    '&sk=all&page=1&limit=10').then((d) => {
    const rows = (d && (d.data || d.list)) || [];
    if (!rows.length) throw new Error('没有找到匹配的影片');
    const first = rows[0];
    const code = movPickCode(first);
    if (!code) throw new Error('搜索结果缺少影片编号');
    return movTryMirrors('/prod/api/v1/getVideoDetail?id=' + encodeURIComponent(code))
      .then((detail) => {
        if (detail && detail.need_view_verify)
          throw new Error('站点要求观看验证，请稍后再试（详情浏览按 IP 计配额）');
        const info = {
          title: detail.title || first.title || '',
          otitle: detail.otitle || '',
          poster: movHttpsify(detail.image || first.image || first.epic || first.pica || ''),
          rating: detail.doub_score || first.edbf || '',
          year: detail.years || first.niandai || '',
          region: detail.production_area || '',
          director: detail.director || '',
          cast: detail.performer || '',
          abstract: detail.abstract || ''
        };
        movCachePut(name, info);
        return info;
      });
  });
}

let movReq = 0;   // 并发序号，防止快速连点后旧结果覆盖新弹层

function openMovieModal(i) {
  const name = movieNameOf(i);
  if (!name) { toast('这条结果的标题里没识别出片名'); return; }
  const box = el('movieModal');
  const body = el('movieBody');
  const seq = ++movReq;
  box.hidden = false;
  document.body.style.overflow = 'hidden';
  body.innerHTML = '<div class="mv-state">正在查询「' + movEsc(name) + '」…</div>';
  lookupMovie(name).then((m) => {
    if (seq !== movReq) return;
    const meta = [m.year, m.region, m.rating ? '豆瓣 ' + m.rating : '',
      m.director ? '导演 ' + m.director : ''].filter(Boolean).map(movEsc).join(' · ');
    const poster = m.poster
      ? '<img class="mv-poster" src="' + movEsc(movThumb(m.poster)) + '" alt="" data-mv-origin="' +
        movEsc(m.poster) + '">'
      : '<div class="mv-poster mv-nopic">暂无海报</div>';
    body.innerHTML = '<div class="mv-card">' + poster +
      '<div class="mv-info"><div class="mv-title">' + movEsc(m.title) + '</div>' +
      (m.otitle && m.otitle !== m.title ? '<div class="mv-otitle">' + movEsc(m.otitle) + '</div>' : '') +
      (meta ? '<div class="mv-meta">' + meta + '</div>' : '') +
      (m.cast ? '<div class="mv-meta">主演 ' + movEsc(m.cast) + '</div>' : '') +
      '<div class="mv-abs">' + (movEsc(m.abstract) || '影片暂无简介') + '</div></div></div>' +
      '<div class="mv-foot">信息来自第三方影视资料站，仅供参考</div>';
    const img = body.querySelector('.mv-poster[data-mv-origin]');
    if (img) img.addEventListener('error', function () {
      if (this.src !== this.dataset.mvOrigin) this.src = this.dataset.mvOrigin;
      else { this.replaceWith(Object.assign(document.createElement('div'),
        { className: 'mv-poster mv-nopic', textContent: '暂无海报' })); }
    });
  }).catch((e) => {
    if (seq !== movReq) return;
    body.innerHTML = '<div class="mv-state err">查询失败：' +
      movEsc(e && e.message ? e.message : e) + '</div>' +
      '<div class="mv-foot">影片信息来自第三方站点，未收录或站点临时不可用时属正常现象，不影响资源检索与下载。</div>';
  });
}

function closeMovieModal() {
  el('movieModal').hidden = true;
  document.body.style.overflow = '';
  movReq++;
}

function readHash() {
  const h = location.hash.replace(/^#/, '');
  if (!h) return '';
  const m = h.match(/q=([^&]*)/);
  return m ? decodeURIComponent(m[1]) : '';
}

function writeHash(q) {
  const v = q ? '#q=' + encodeURIComponent(q) : '';
  if (v !== location.hash) history.replaceState(null, '', v || location.pathname + location.search);
}

/* ---------------- 增量层与本地存储 ---------------- */

let _packs = [];
let _packSeq = 0;

function refreshCounts(ms) {
  ui.statCount.textContent = fmtNum(S.n) + ' 条';
  ui.brandCnt.textContent =
    fmtNum(S.n) + ' 条' + (S.dn ? '（含自建 ' + fmtNum(S.dn) + '）' : '');
  ui.footN.textContent = fmtNum(S.n);
  const dot = el('addDot');
  if (dot) dot.hidden = !S.dn;
  const addBtn = el('addBtn');
  if (addBtn) addBtn.classList.toggle('has-new', !!S.dn);
}

function idb() {
  if (idb._db) return Promise.resolve(idb._db);
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) return reject(new Error('当前浏览器不支持本地存储'));
    const req = indexedDB.open(IDB_NAME, IDB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(SNAP_STORE)) {
        db.createObjectStore(SNAP_STORE, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => { idb._db = req.result; resolve(req.result); };
    req.onerror = () => reject(req.error || new Error('本地存储打开失败'));
  });
}

async function idbList() {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly');
    const req = tx.objectStore(IDB_STORE).getAll();
    req.onsuccess = () => resolve((req.result || []).sort((a, b) => a.at - b.at));
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(rec) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(rec);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('写入中断，可能存储空间不足'));
  });
}

async function idbDel(id) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* ---------------- 主库快照缓存（整包 + 版本比对） ----------------
   下载成功后把解压后的字节连同线上版本号存进 IndexedDB。
   下次启动先读极小的 ver.txt：版本一致就直接读快照，零下载；
   版本变化才重新下载并覆盖快照。存 ArrayBuffer，避免每次 JSON 序列化 22MB。 */
async function snapGet() {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SNAP_STORE, 'readonly');
    const req = tx.objectStore(SNAP_STORE).get('main');
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function snapPut(ver, buf) {
  const db = await idb();
  const copy = buf.slice(0);   // 独立拷贝，避免后续 parseDb 引用被复用
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SNAP_STORE, 'readwrite');
    tx.objectStore(SNAP_STORE).put({ key: 'main', ver: String(ver), buf: copy, at: Date.now() });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('快照写入中断，可能存储空间不足'));
  });
}

/* 把若干包拼成增量层（不碰主库内存结构） */
function applyPacks(packs) {
  let total = 0;
  for (const p of packs) total += p.count;
  const dHash = new Uint8Array(total * 20);
  const dSize = new Uint16Array(total);
  const dLt = new Uint8Array(total);
  const dPkg = new Uint16Array(total);
  const parts = [];
  const linkParts = [];
  let r = 0;
  for (let pi = 0; pi < packs.length; pi++) {
    const p = packs[pi];
    if (!p.count) continue;
    parts.push(p.titles);
    dHash.set(new Uint8Array(p.hashes), r * 20);
    dSize.set(new Uint16Array(p.sizes), r);
    // 早期版本存下的包没有类型与链接，按纯磁力处理
    if (p.lts) dLt.set(new Uint8Array(p.lts), r);
    linkParts.push(p.links || (p.count > 1 ? '\n'.repeat(p.count - 1) : ''));
    dPkg.fill(pi, r, r + p.count);
    r += p.count;
  }
  const dTitles = parts.join('\n');
  const dLinks = linkParts.join('\n');
  const dOffs = new Uint32Array(total + 1);
  let pos = 0;
  for (let i = 0; i < total; i++) {
    dOffs[i] = pos;
    const nl = dTitles.indexOf('\n', pos);
    pos = nl < 0 ? dTitles.length : nl + 1;
  }
  dOffs[total] = dTitles.length + 1;

  S.dn = total;
  S.dTitles = dTitles;
  S.dLower = null;
  S.dOffs = dOffs;
  S.dHash = dHash;
  S.dSize = dSize;
  S.dLt = dLt;
  S.dLinks = dLinks;
  S.dLinkMap = total ? buildLinkMap(dLinks, total, (i) => dLt[i]) : null;
  S.dPkg = dPkg;
  S.dHay = '';
  S.n = S.baseN + total;
  S.c115 = null;
}

async function loadDelta() {
  _packs = await idbList();
  applyPacks(_packs);
}

/* 主库 hash 排序索引：导入时判断重复用，二分查找，不占常驻内存以外的东西 */
function buildHashIndex() {
  if (S.hidx) return;
  const n = S.baseN;
  if (!n || S.hashOff % 4 !== 0) return;
  const w = new Uint32Array(S.u8.buffer, S.hashOff, n * 5);
  const lt = S.u8.subarray(S.ltOff, S.ltOff + n);
  const idx = new Uint32Array(n);
  for (let i = 0; i < n; i++) idx[i] = i;
  idx.sort((a, b) => {
    const d0 = lt[a] - lt[b];
    if (d0) return d0 < 0 ? -1 : 1;
    const oa = a * 5, ob = b * 5;
    for (let k = 0; k < 5; k++) {
      const d = w[oa + k] - w[ob + k];
      if (d) return d < 0 ? -1 : 1;
    }
    return 0;
  });
  S.hw = w;
  S.hl = lt;
  S.hidx = idx;
}

/* 按（类型 + 哈希）二分；磁力与 ED2K 的哈希长度不同，必须连类型一起比 */
function keyExists(type, h20) {
  if (!S.hidx) return false;
  const w = S.hw;
  const hl = S.hl;
  const t = new Uint32Array(h20.buffer, h20.byteOffset, 5);
  let lo = 0, hi = S.hidx.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rec = S.hidx[mid];
    let c = hl[rec] - type;
    if (!c) {
      const o = rec * 5;
      for (let k = 0; k < 5; k++) {
        const d = w[o + k] - t[k];
        if (d) { c = d < 0 ? -1 : 1; break; }
      }
    }
    if (c === 0) return true;
    if (c < 0) lo = mid + 1; else hi = mid - 1;
  }
  return false;
}

function hashExists(h20) {
  return keyExists(LT_BT, h20);
}

/* 115 分享码集合：这类记录没有哈希，种子库和增量都要纳入 */
function ensure115() {
  if (S.c115) return S.c115;
  const set = new Set();
  const scan = (map, ltAt) => {
    if (!map) return;
    for (const [i, u] of map) {
      if (ltAt(i) !== LT_115) continue;
      const c = norm115(u);
      if (c) set.add(c);
    }
  };
  scan(S.linkMap, (i) => S.u8[S.ltOff + i]);
  scan(S.dLinkMap, (i) => S.dLt[i]);
  S.c115 = set;
  return set;
}

/* 一条记录的去重键：磁力/ED2K 用哈希，115 用分享码，其他链接用归一化 URL */
function recKey(r) {
  if (r.lt === LT_BT) return '0:' + r.hash;
  if (r.lt === LT_ED2K) return '1:' + r.hash;
  const c = norm115(r.link);
  return c ? '2:' + c : '3:' + normUrl(r.link);
}

function hexOf20(a, o) {
  let s = '';
  for (let k = 0; k < 20; k++) s += HEX[a[o + k]];
  return s;
}

/* ---------------- 数据包解析 ---------------- */

const RE_HASH40 = /^[a-f0-9]{40}$/i;
const RE_HASH32 = /^[a-z2-7]{32}$/i;
const RE_MD4 = /^[a-f0-9]{32}$/i;
const RE_MAGNET = /magnet:\?\S*?xt=urn:btih:([a-z0-9]{40}|[a-z2-7]{32})/i;
const RE_MAGNET_G = /magnet:\?\S*?xt=urn:btih:([a-z0-9]{40}|[a-z2-7]{32})/ig;
const RE_ED2K = /ed2k:\/\/\|file\|([^|\r\n]*)\|(\d+)\|([0-9a-f]{32})\|/i;
const RE_ED2K_G = /ed2k:\/\/\|file\|[^|\r\n]*\|\d+\|[0-9a-f]{32}\|\/?/ig;
const RE_115 = /https?:\/\/(?:[\w-]+\.)*115(?:cdn)?\.com\/s\/[0-9a-zA-Z]+[^\s"'<>，。；]*/i;
const RE_115_G = /https?:\/\/(?:[\w-]+\.)*115(?:cdn)?\.com\/s\/[0-9a-zA-Z]+[^\s"'<>，。；]*/ig;
const RE_SIZE = /(\d+(?:\.\d+)?)\s*(tib|tb|gib|gb|mib|mb|t|g|m)(?![a-z])/i;
/* 「70.3Mb/s」是下载速度，不能当体积，匹配大小前先剔掉 */
const RE_SPEED = /\d+(?:\.\d+)?\s*(?:mb\/s|m\/s|mb_s|kb\/s|mbs)/ig;
function stripSpeed(s) { return String(s || '').replace(RE_SPEED, ' '); }
/* 自由文本里判断「这行像不像资源」：扩展名 / 画质标记 / 体积 */
const RE_FILE_EXT = /\.(mkv|mp4|avi|ts|m2ts|rmvb|mov|wmv|flv|iso|m4v|mpg|mpeg|vob|rar|zip|7z|ass|srt)\b/i;
const RE_QUALITY = /\b(2160p|1080p|720p|480p|4k|uhd|bluray|blu-ray|web-?dl|webrip|hdrip|hdtv|remux|hevc|x264|x265|h\.?264|h\.?265|aac|dts|atmos|truehd|hdr)\b/i;
/* 引导语如「提取码：」「点击链接下载」，不能当片名 */
const RE_JUNK = /^[（(\[【]?(分享|提取码|访问码|密码|链接|点击|下载|复制|拿走|自取|推荐|详情)[^，。,\n]{0,12}[）)\]】]?[:：]?$/;
/* 上下文里的提取码 */
const RE_115_CODE = /(?:提取码|访问码|提取碼|密码)\s*[:：=]?\s*([0-9a-zA-Z]{4,8})/i;
const COL_PATTERNS = [
  ['title', /标题|名称|片名|文件名|资源名|title|name|filename/i],
  ['mag', /magnet|ed2k|电驴|115|网盘|磁力|链接|地址|link|url/i],
  ['hash', /infohash|hash|哈希|特征码|md4/i],
  ['size', /大小|体积|尺寸|size|bytes/i],
];

function b32ToHex(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of String(s).toUpperCase()) {
    const v = A.indexOf(ch);
    if (v < 0) return '';
    bits += v.toString(2).padStart(5, '0');
  }
  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex.slice(0, 40);
}

function normHash(v) {
  const s = String(v || '').trim();
  if (RE_HASH40.test(s)) return s.toLowerCase();
  if (RE_HASH32.test(s)) return b32ToHex(s);
  return '';
}

function hashFromMagnet(s) {
  if (!s) return '';
  const m = RE_MAGNET.exec(String(s));
  return m ? normHash(m[1]) : '';
}

/* ED2K 的 MD4（32 位 hex） */
function normMd4(v) {
  const s = String(v || '').trim();
  return RE_MD4.test(s) ? s.toLowerCase() : '';
}

/* 115 分享码：只能用码去重，因为这类链接本身不含文件哈希 */
function norm115(url) {
  // 115 分享码区分大小写，不能转小写
  const m = /https?:\/\/(?:[\w-]+\.)*115(?:cdn)?\.com\/s\/([0-9a-zA-Z]+)/i.exec(String(url || ''));
  return m ? m[1] : '';
}

/* HTTP(S) 链接去重键：去掉协议和结尾斜杠后统一小写 */
function normUrl(url) {
  return String(url || '').trim().replace(/^https?:\/\//i, '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
}

/* 从任意文本里认出三种链接之一，返回 { lt, hash, link, bytes? } */
function extractLink(text) {
  const t = String(text || '');
  if (!t) return null;

  let m = RE_MAGNET.exec(t);
  if (m) {
    const h = normHash(m[1]);
    if (h) return { lt: LT_BT, hash: h, link: 'magnet:?xt=urn:btih:' + h };
  }

  m = RE_ED2K.exec(t);
  if (m) {
    const md4 = m[3].toLowerCase();
    const bytes = parseInt(m[2], 10);
    if (md4) {
      return {
        lt: LT_ED2K,
        hash: md4,
        link: 'ed2k://|file|' + m[1] + '|' + m[2] + '|' + md4 + '|/',
        bytes: isFinite(bytes) && bytes > 0 ? bytes : 0,
        name: m[1],
      };
    }
  }

  m = RE_115.exec(t);
  if (m) {
    const code = norm115(m[0]);
    if (code) {
      // 统一成 https://115.com/s/<码>[?password=xxx]，去掉尾部的杂字符
      const pw = /[?&]password=([0-9a-zA-Z]{1,16})/i.exec(m[0]);
      const link = 'https://115.com/s/' + code + (pw ? '?password=' + pw[1] : '');
      return { lt: LT_115, hash: '', link, code };
    }
  }

  return null;
}

/* 去掉标题里的各种链接，避免链接混进片名 */
const RE_ANY_LINK_G = /(magnet:\?\S*?xt=urn:btih:[a-z0-9]{40}|magnet:\?\S+)/ig;

function stripLinks(s) {
  return String(s || '')
    .replace(RE_MAGNET_G, ' ')
    .replace(RE_ED2K_G, ' ')
    .replace(RE_115_G, ' ')
    .replace(/\bbtih:[0-9a-z]{32,40}\b/gi, ' ')
    // 正则只吃到哈希，后面的 &dn=xxx / &tr=... 会残留并被误当成片名
    .replace(/[&?](?:dn|tr|ws|as|xs|kt|mt|xl)=[^&\s"'<>，。；]*/gi, ' ');
}

function bytesToTenthGB(bytes) {
  if (!bytes || !isFinite(bytes)) return 0xFFFF;
  return sizeToTenthGB(bytes / 1073741824, 'gb');
}

/* ed2k 链接里的文件名是 URL 编码的，解出来并去掉扩展名 */
function ed2kName(raw) {
  let n = String(raw || '');
  try { n = decodeURIComponent(n); } catch (e) { /* 保持原样 */ }
  n = n.replace(/^\s+|\s+$/g, '');
  n = n.replace(/\.(mkv|mp4|avi|rmvb|wmv|ts|m2ts|mov|flv|iso|m4v|mpg|mpeg|vob|srt|ass|zip|rar|7z)$/i, '');
  return n;
}

function hexToBytes(h) {
  const out = new Uint8Array(20);
  const s = String(h || '');
  for (let i = 0; i < 20; i++) {
    const pair = s.substr(i * 2, 2);
    out[i] = pair.length === 2 ? parseInt(pair, 16) : 0;
  }
  return out;
}

function sizeToTenthGB(num, unit) {
  const u = unit.toLowerCase();
  let gb = num;
  if (u[0] === 't') gb = num * 1024;
  else if (u[0] === 'm') gb = num / 1024;
  const v = Math.round(gb * 10);
  if (!isFinite(v) || v <= 0) return 0xFFFF;
  return Math.min(v, 0xFFFE);
}

function cleanTitle(s) {
  return stripLinks(s)
    .replace(/[\t,;|、]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—_:：.·]+|[\s\-–—_:：.·]+$/g, '')
    .slice(0, 300);
}

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else q = false;
      } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',' || c === '\t') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

function detectHeader(cells) {
  const map = { title: -1, mag: -1, hash: -1, size: -1, sizeUnit: '' };
  let hits = 0;
  for (let i = 0; i < cells.length; i++) {
    const v = String(cells[i] != null ? cells[i] : '').trim();
    if (!v || v.length > 24) continue;
    for (const [k, re] of COL_PATTERNS) {
      if (map[k] === -1 && re.test(v)) {
        map[k] = i;
        hits++;
        if (k === 'size') {
          if (/tb/i.test(v)) map.sizeUnit = 'tb';
          else if (/gb/i.test(v)) map.sizeUnit = 'gb';
          else if (/mb/i.test(v)) map.sizeUnit = 'mb';
        }
        break;
      }
    }
  }
  return hits >= 2 && (map.mag >= 0 || map.hash >= 0) ? map : null;
}

/* 一行无表头的自由文本 → 一条记录 */
function lineToRec(line) {
  const info = extractLink(line);
  if (!info) return null;
  let rest = stripLinks(stripSpeed(line));
  let size = 0xFFFF;
  if (info.bytes) {
    size = bytesToTenthGB(info.bytes);
  } else {
    const sm = rest.match(RE_SIZE);
    if (sm) {
      size = sizeToTenthGB(parseFloat(sm[1]), sm[2]);
      rest = rest.replace(sm[0], ' ');
    }
  }
  let title = cleanTitle(rest);
  if (!title && info.name) title = cleanTitle(ed2kName(info.name));
  if (!title) title = '(无标题) ' + (info.hash || info.code || '').slice(0, 8);
  return { title, hash: info.hash, size, lt: info.lt, link: info.link };
}

/* 有表头的一行 → 一条记录 */
function rowToRec(cells, map) {
  const cell = (k) => (map[k] >= 0 && map[k] < cells.length ? String(cells[map[k]] != null ? cells[map[k]] : '') : '');
  let info = extractLink(cell('mag'));
  if (!info) {
    for (const c of cells) {
      const x = extractLink(String(c != null ? c : ''));
      if (x) { info = x; break; }
    }
  }
  // 只有哈希、没有链接：磁力可以现拼，ED2K 用片名与大小补出完整链接
  if (!info) {
    const h40 = normHash(cell('hash')) || normHash(cell('mag'));
    if (h40) info = { lt: LT_BT, hash: h40, link: 'magnet:?xt=urn:btih:' + h40 };
    else {
      const md4 = normMd4(cell('hash')) || normMd4(cell('mag'));
      if (md4) info = { lt: LT_ED2K, hash: md4, link: '' };
    }
  }
  if (!info) return null;

  let title = cleanTitle(cell('title'));
  if (!title) {
    let best = '';
    for (let i = 0; i < cells.length; i++) {
      if (i === map.mag || i === map.hash) continue;
      const s = cleanTitle(cells[i]);
      if (!s) continue;
      if (s.length > best.length) best = s;
    }
    title = best;
  }
  if (!title && info.name) title = cleanTitle(ed2kName(info.name));
  if (!title) title = '(无标题) ' + (info.hash || info.code || '').slice(0, 8);

  let size = 0xFFFF;
  if (info.bytes) size = bytesToTenthGB(info.bytes);
  const st = cell('size').match(RE_SIZE);
  if (size === 0xFFFF && st) size = sizeToTenthGB(parseFloat(st[1]), st[2]);
  if (size === 0xFFFF && map.sizeUnit) {
    const num = parseFloat(cell('size').replace(/[^\d.]/g, ''));
    if (isFinite(num) && num > 0) size = sizeToTenthGB(num, map.sizeUnit);
  }
  if (size === 0xFFFF) {
    for (const c of cells) {
      const sm = String(c != null ? c : '').match(RE_SIZE);
      if (sm) { size = sizeToTenthGB(parseFloat(sm[1]), sm[2]); break; }
    }
  }

  // 只有哈希的 ED2K 记录：用片名和大小还原出标准 ed2k 链接
  let link = info.link;
  if (info.lt === LT_ED2K && !link) {
    const bytes = size === 0xFFFF ? 0 : Math.round(size * 107374182.4);
    link = 'ed2k://|file|' + encodeURIComponent(title) + '|' + bytes + '|' + info.hash + '|/';
  }
  return { title, hash: info.hash, size, lt: info.lt, link };
}

/* 二维数组（来自表格）→ 记录数组，自动判断有没有表头 */
function rowsToRecords(rows) {
  if (!rows || !rows.length) return [];
  let map = null;
  let start = 0;
  for (let r = 0; r < Math.min(3, rows.length); r++) {
    const m = detectHeader(rows[r] || []);
    if (m) { map = m; start = r + 1; break; }
  }
  const out = [];
  if (map) {
    for (let r = start; r < rows.length; r++) {
      const rec = rowToRec(rows[r] || [], map);
      if (rec) out.push(rec);
    }
  } else {
    for (let r = 0; r < rows.length; r++) {
      const rec = lineToRec((rows[r] || []).map((v) => String(v != null ? v : '')).join(' '));
      if (rec) out.push(rec);
    }
  }
  return out;
}

/* 一行文本 → 片名。引导语返回空；只含大小也返回空（大小由 size 字段负责） */
function titleFrom(s) {
  const ct = cleanTitle(s);
  if (!ct || ct.length < 2 || RE_JUNK.test(ct)) return '';
  return ct.replace(RE_SIZE, ' ')
    .replace(/[【\[（(]\s*[】\]）)]/g, ' ')   // 抠掉大小后剩下的空括号
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—_:：.·]+|[\s\-–—_:：.·]+$/g, '');
}

function isFileLine(s) {
  return RE_SIZE.test(s) || RE_FILE_EXT.test(s) || RE_QUALITY.test(s);
}

/* 在链接行与其后若干行里找提取码；撞上下一个链接就停，避免串到别的分享 */
function find115Code(lines, lo, hi) {
  const end = Math.min(lines.length, hi + 5);
  for (let k = Math.max(0, lo); k < end; k++) {
    const s = String(lines[k] || '').trim();
    if (!s) continue;
    if (k > hi && extractLink(s)) break;
    const m = RE_115_CODE.exec(s);
    if (m) return m[1];
  }
  return '';
}

/* 自由文本：逐行找链接，用相邻描述行 / 文件列表 / 提取码 补成规范记录
   （115 链接本身不含文件名和大小，只能这样从上下文还原） */
function parseLoose(rawLines, preferDown) {
  const n = rawLines.length;
  const used = new Uint8Array(n);
  const out = [];

  for (let i = 0; i < n; i++) {
    const s = stripSpeed(String(rawLines[i] || '').trim());
    if (!s || used[i]) continue;
    const info = extractLink(s);
    if (!info) continue;
    used[i] = 1;

    let size = info.bytes ? bytesToTenthGB(info.bytes) : 0xFFFF;
    if (size === 0xFFFF) {
      const sm = s.match(RE_SIZE);
      if (sm) size = sizeToTenthGB(parseFloat(sm[1]), sm[2]);
    }
    let title = titleFrom(s);
    let tailEnd = i;

    // 向上找紧邻的描述行
    const tryUp = () => {
      if (title) return;
      for (let j = i - 1; j >= 0 && j >= i - 2; j--) {
        const t = stripSpeed(String(rawLines[j] || '').trim());
        if (!t || extractLink(t)) break;
        const ct = titleFrom(t);
        if (!ct) continue;
        title = ct;
        if (size === 0xFFFF) {
          const sm = t.match(RE_SIZE);
          if (sm) size = sizeToTenthGB(parseFloat(sm[1]), sm[2]);
        }
        used[j] = 1;
        break;
      }
    };

    // 向下收集同一分享下的文件列表（第一条做标题，后续补大小）
    const tryDown = () => {
      if (title) return;
      let taken = 0;
      let end = i;
      for (let j = i + 1; j < n && taken < 8; j++) {
        const t = stripSpeed(String(rawLines[j] || '').trim());
        if (!t || extractLink(t) || !isFileLine(t)) break;
        used[j] = 1;
        end = j;
        taken++;
        if (!title) title = titleFrom(t);
        if (size === 0xFFFF) {
          const sm = t.match(RE_SIZE);
          if (sm) size = sizeToTenthGB(parseFloat(sm[1]), sm[2]);
        }
      }
      if (taken) tailEnd = end;
    };

    // 115 分享是「链接 / 片名 / 访问码」，片名在链接下面；
    // ED2K 和磁力多是「片名 / 链接」，片名在上面。同一栏常常两种混着排。
    if (preferDown && info.lt === LT_115) { tryDown(); tryUp(); } else { tryUp(); tryDown(); }

    // 3) 115 缺提取码：从上下文补上，否则联网解析只会返回「请输入访问码」
    let link = info.link;
    if (info.lt === LT_115 && link.indexOf('password=') < 0) {
      const pw = find115Code(rawLines, i - 2, tailEnd);
      if (pw) link = link + '?password=' + pw;
    }

    if (!title && info.name) title = cleanTitle(ed2kName(info.name));
    if (!title) title = '(无标题) ' + String(info.code || info.hash || '').slice(0, 8);

    out.push({ title, hash: info.hash, size, lt: info.lt, link });
  }
  return out;
}

/* 表格（二维）→ 记录：按列切开，每列当成一条独立的文本流再配对
   腾讯文档这类"多栏资源墙"每栏都是「链接 / 片名 / 访问码」的重复，
   整行当一条会串到隔壁栏，按列分组才能对上号 */
function parseGrid(rows) {
  let ncols = 0;
  for (const r of rows) if (r.length > ncols) ncols = r.length;
  const out = [];
  const seen = new Set();
  for (let c = 0; c < ncols; c++) {
    const lines = [];
    for (const r of rows) {
      const v = String(r[c] != null ? r[c] : '').trim();
      if (v) lines.push(v);
    }
    if (!lines.length) continue;
    for (const rec of parseLoose(lines, true)) {
      const k = recKey(rec);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(rec);
    }
  }
  return out;
}

function parseText(text) {
  const raw = String(text).replace(/\r\n?/g, '\n').split('\n');
  const lines = raw.filter((l) => l.trim());
  if (!lines.length) return [];
  const head = splitCsvLine(lines[0]);
  if (detectHeader(head)) return rowsToRecords(lines.map(splitCsvLine));
  // 有制表符 = 从表格/腾讯文档复制出来的，按列走
  const grid = raw.map((l) => (l.indexOf('\t') >= 0 ? l.split('\t') : splitCsvLine(l)));
  if (grid.length && grid.some((r) => r.length > 1)) return parseGrid(grid);
  return parseLoose(raw);
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = resolve;
    s.onerror = () => reject(new Error('解析组件加载失败，请检查网络后重试'));
    document.head.appendChild(s);
  });
}

async function ensureXlsx() {
  if (window.XLSX) return window.XLSX;
  impStatus('正在加载表格解析组件…');
  await loadScript('vendor/xlsx.full.min.js');
  if (!window.XLSX) throw new Error('表格解析组件不可用');
  return window.XLSX;
}

async function parseFile(file) {
  if (file.size > MAX_IMPORT_BYTES) {
    throw new Error('文件 ' + (file.size / 1048576).toFixed(1) + 'MB 过大，浏览器解析会内存不足。' +
      '建议先拆成小块，或用 tools/merge-pack.py 走本地合并。');
  }
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  let recs;
  if (ext === 'xlsx' || ext === 'xls') {
    const XLSX = await ensureXlsx();
    const buf = new Uint8Array(await file.arrayBuffer());
    impStatus('正在解析表格…');
    await tick();
    const wb = XLSX.read(buf, { type: 'array' });
    recs = [];
    for (const name of wb.SheetNames) {
      const ws = wb.Sheets[name];
      if (!ws) continue;
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: false });
      const part = rowsToRecords(rows);
      if (part.length) recs.push(...part);
      if (recs.length > MAX_IMPORT_ROWS) break;
    }
  } else {
    impStatus('正在解析文本…');
    await tick();
    recs = parseText(await file.text());
  }
  if (recs.length > MAX_IMPORT_ROWS) {
    throw new Error('识别到 ' + fmtNum(recs.length) + ' 条，超过单次 ' +
      fmtNum(MAX_IMPORT_ROWS) + ' 条上限。请先拆分成小块，或用 tools/merge-pack.py 本地合并。');
  }
  return recs;
}

/* ---------------- 导入 / 导出 ---------------- */

const tick = () => new Promise((r) => setTimeout(r, 16));
let _pending = null;

function impStatus(t) {
  const s = el('impStatus');
  if (s) s.textContent = t || '';
}

function impOpen() {
  el('imp').hidden = false;
  document.body.style.overflow = 'hidden';
  renderPacks();
  refreshLocalMaint();
  refreshSyncUser();
}

function impClose() {
  el('imp').hidden = true;
  document.body.style.overflow = '';
  _pending = null;
  el('impRes').hidden = true;
  el('paste').value = '';
  impStatus('');
}

function fmtDate(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/* 去重：包内重复 + 已有增量 + 种子库 */
function dedupe(recs) {
  buildHashIndex();
  const dset = new Set();
  for (let i = 0; i < S.dn; i++) {
    const lt = S.dLt[i];
    if (lt === LT_115 || lt === LT_URL) {
      const u = S.dLinkMap ? (S.dLinkMap.get(i) || '') : '';
      const c = norm115(u);
      dset.add(c ? '2:' + c : '3:' + normUrl(u));
    } else {
      dset.add(lt + ':' + hexOf20(S.dHash, i * 20).slice(0, lt === LT_ED2K ? 32 : 40));
    }
  }
  const s115 = ensure115();
  const seen = new Set();
  const keep = [];
  let dup = 0;
  for (const r of recs) {
    const key = recKey(r);
    const share = r.lt >= LT_115 ? norm115(r.link) : '';
    const exists = seen.has(key) || dset.has(key) ||
      (r.lt >= LT_115 ? (share ? s115.has(share) : false) : keyExists(r.lt, hexToBytes(r.hash)));
    if (exists) { dup++; continue; }
    if (share) s115.add(share);
    seen.add(key);
    keep.push(r);
  }
  return { keep, dup, total: recs.length };
}

function setPending(name, recs) {
  _pending = { name, recs };
  const res = el('impRes');
  res.hidden = false;
  const sample = recs.slice(0, 3).map((r) =>
    '<div class="pv-row"><span class="pv-t">' + esc(r.title.slice(0, 64)) + '</span>' +
    '<span class="pv-s">' + (r.size === 0xFFFF ? '—' : (r.size ? fmtSize(r.size / 10) : '<0.1GB')) + '</span></div>'
  ).join('');
  res.innerHTML =
    '<div class="pv-h">' + esc(name) + '</div>' +
    '<div class="pv-b">识别到 <b>' + fmtNum(recs.length) + '</b> 条记录，导入前会与现有 ' + fmtNum(S.n) + ' 条自动去重</div>' +
    '<div class="pv-sample">' + sample + '</div>' +
    '<div class="pv-acts">' +
    '<button class="imp-btn" id="okBtn">导入这些记录</button>' +
    '<button class="imp-btn ghost" id="cancelBtn">取消</button></div>';
  el('okBtn').onclick = doImport;
  el('cancelBtn').onclick = () => { _pending = null; res.hidden = true; };
}

async function doImport() {
  if (!_pending) return;
  const { name, recs } = _pending;
  impStatus('正在去重…');
  await tick();
  let stat;
  try {
    stat = dedupe(recs);
  } catch (e) {
    impStatus('');
    toast('去重失败：' + (e.message || e));
    return;
  }
  const { keep, dup } = stat;
  if (!keep.length) {
    impStatus('');
    toast('没有新记录，' + fmtNum(dup) + ' 条都已存在');
    return;
  }
  impStatus('正在写入本地存储…');
  await tick();

  const titles = keep.map((r) => r.title).join('\n');
  const hashes = new Uint8Array(keep.length * 20);
  const sizes = new Uint16Array(keep.length);
  const lts = new Uint8Array(keep.length);
  const links = keep.map((r) => (r.lt === LT_BT ? '' : r.link)).join('\n');
  for (let i = 0; i < keep.length; i++) {
    const r = keep[i];
    hashes.set(hexToBytes(r.hash), i * 20);
    sizes[i] = r.size;
    lts[i] = r.lt;
  }
  const rec = {
    id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name,
    at: Date.now(),
    count: keep.length,
    titles,
    hashes: hashes.buffer,
    sizes: sizes.buffer,
    lts: lts.buffer,
    links,
  };

  try {
    await idbPut(rec);
  } catch (e) {
    impStatus('');
    toast('写入失败：' + (e.message || e) + '（可能浏览器存储空间不足）');
    return;
  }

  await loadDelta();
  refreshCounts();
  impStatus('');
  el('impRes').hidden = true;
  _pending = null;
  el('paste').value = '';
  renderPacks();
  toast('已导入 ' + fmtNum(keep.length) + ' 条' + (dup ? '，跳过重复 ' + fmtNum(dup) : ''));
  if (ui.q.value.trim()) runSearch(ui.q.value);
  else renderIdle();
}

function renderPacks() {
  const box = el('impList');
  const expBtn = el('expBtn');
  if (!box) return;
  if (!_packs.length) {
    box.innerHTML = '<div class="pk-empty">还没有导入过数据包</div>';
    if (expBtn) expBtn.hidden = true;
    return;
  }
  if (expBtn) expBtn.hidden = false;
  box.innerHTML = _packs.map((p) =>
    '<div class="pk"><div class="pk-m"><div class="pk-n">' + esc(p.name) + '</div>' +
    '<div class="pk-s">' + fmtNum(p.count) + ' 条 · ' + fmtDate(p.at) + '</div></div>' +
    '<button class="pk-x" data-del="' + p.id + '">删除</button></div>'
  ).join('');
}

async function delPack(id) {
  await idbDel(id);
  await loadDelta();
  refreshCounts();
  renderPacks();
  refreshLocalMaint();
  toast('已删除该数据包');
  if (ui.q.value.trim()) runSearch(ui.q.value);
  else renderIdle();
}

/* ---------------- 本地数据维护 ----------------
   只操作用户自己导入的包（IndexedDB），不碰公共库。
   115 分享有效性需用户自己核对，这里提供逐条删除入口。 */

/* 把一个包按行号集合剔除若干条，返回新的包记录（保持 id/name/at 不变） */
function dropFromPack(pack, dropSet) {
  const n = pack.count;
  const titles = String(pack.titles || '').split('\n');
  const links = String(pack.links || '').split('\n');
  const hashes = new Uint8Array(pack.hashes || new ArrayBuffer(0));
  const sizes = new Uint16Array(pack.sizes || new ArrayBuffer(0));
  const lts = pack.lts ? new Uint8Array(pack.lts) : null;
  const keep = [];
  for (let i = 0; i < n; i++) if (!dropSet.has(i)) keep.push(i);
  if (!keep.length) return null; // 全删了 → 交给调用方 idbDel 整包

  const kHashes = new Uint8Array(keep.length * 20);
  const kSizes = new Uint16Array(keep.length);
  const kLts = new Uint8Array(keep.length);
  keep.forEach((src, dst) => {
    if (src * 20 + 20 <= hashes.length) kHashes.set(hashes.subarray(src * 20, src * 20 + 20), dst * 20);
    kSizes[dst] = sizes[src] || 0;
    kLts[dst] = lts ? (lts[src] || 0) : LT_BT;
  });
  return {
    id: pack.id,
    name: pack.name,
    at: pack.at,
    count: keep.length,
    titles: keep.map((i) => titles[i] || '').join('\n'),
    hashes: kHashes.buffer,
    sizes: kSizes.buffer,
    lts: kLts.buffer,
    links: keep.map((i) => links[i] || '').join('\n'),
  };
}

/* 收集本地所有 115 记录，带包 id 与包内序号，供逐条删除 */
function collectLocal115() {
  const out = [];
  for (const p of _packs) {
    const lts = p.lts ? new Uint8Array(p.lts) : null;
    const titles = String(p.titles || '').split('\n');
    const links = String(p.links || '').split('\n');
    const n = Math.min(p.count, titles.length);
    for (let i = 0; i < n; i++) {
      const lt = lts ? (lts[i] || 0) : LT_BT;
      if (lt !== LT_115) continue;
      out.push({
        pid: p.id,
        idx: i,
        packName: p.name,
        title: titles[i] || '',
        link: links[i] || '',
        size: p.sizes ? (new Uint16Array(p.sizes)[i] || 0) : 0,
      });
    }
  }
  return out;
}

let _showLocal115 = false;

function renderLocal115() {
  const box = el('maint115');
  const sub = el('maint115Sub');
  const list = el('maint115List');
  const btn = el('local115Btn');
  if (!box || !list) return;
  if (!_showLocal115) { box.hidden = true; if (btn) btn.textContent = '查看本地 115 链接'; return; }
  box.hidden = false;
  if (btn) btn.textContent = '收起本地 115 链接';
  const items = collectLocal115();
  sub.textContent = items.length
    ? '本地共 ' + fmtNum(items.length) + ' 条 115 链接，请自行打开核对；失效的可点「删除」'
    : '本地数据里没有 115 链接';
  if (!items.length) { list.innerHTML = ''; return; }
  list.innerHTML = items.map((it, k) =>
    '<div class="m115"><div class="m115-m">' +
      '<div class="m115-t" title="' + esc(it.title) + '">' + esc(it.title || '(无标题)') + '</div>' +
      '<div class="m115-s">' + esc(it.packName) + ' · ' + (sizeUnknownRaw(it.size) ? '大小未知' : (it.size ? fmtSize(it.size / 10) : '<0.1GB')) + '</div>' +
    '</div>' +
    '<button class="m115-b" data-o115="' + k + '">打开核对</button>' +
    '<button class="m115-b d115" data-d115="' + k + '">删除</button></div>'
  ).join('');
  list._items = items;
}

/* raw size 的未知判断（数字形态，非索引） */
function sizeUnknownRaw(v) { return v === 0xFFFF; }

/* 删除本地某一条 115 记录：重打包其所属包 */
async function delLocal115(k) {
  const list = el('maint115List');
  const it = list && list._items && list._items[k];
  if (!it) return;
  if (!confirm('删除这条本地 115 记录？\n\n' + (it.title || '(无标题)') + '\n\n只删你自己设备上的数据，不影响公共库。')) return;
  const pack = _packs.find((p) => p.id === it.pid);
  if (!pack) { toast('该数据包已不存在'); return; }
  const np = dropFromPack(pack, new Set([it.idx]));
  try {
    if (np) await idbPut(np);
    else await idbDel(pack.id);
  } catch (e) {
    toast('本地写入失败：' + (e.message || e));
    return;
  }
  await afterLocalChange();
  toast('已删除 1 条本地 115 记录');
}

/* 清空全部本地数据 */
async function clearAllLocal() {
  if (!_packs.length) { toast('本地还没有数据'); return; }
  if (!confirm('清空全部本地数据（' + fmtNum(S.dn) + ' 条 / ' + _packs.length + ' 个包）？\n\n此操作不可恢复，只影响你自己设备，不影响公共库。')) return;
  try {
    for (const p of _packs.slice()) await idbDel(p.id);
  } catch (e) {
    toast('清空失败：' + (e.message || e));
    return;
  }
  _showLocal115 = false;
  await afterLocalChange();
  toast('已清空全部本地数据');
}

function refreshLocalMaint() {
  const btn = el('clearAllBtn');
  if (btn) btn.textContent = _packs.length ? '清空所有本地数据（' + fmtNum(S.dn) + '）' : '清空所有本地数据';
  renderLocal115();
  refreshSyncUser();
}

/* ---------------- 我的数据接力（用户名归属 + 融合导入） ----------------
   纯前端、零协议依赖：把本机增量包导出成一个带用户名/指纹的私有文件，
   换设备时导入：先校验用户名一致，再把每条记录走现有 dedupe 融合去重，
   只写入增量，不覆盖主库、不覆盖已有本地数据。 */

const SYNC_USER_KEY = 'mag_sync_user';

function getSyncUser() {
  try { return (localStorage.getItem(SYNC_USER_KEY) || '').trim(); }
  catch (e) { return ''; }
}
function setSyncUser(name) {
  try { localStorage.setItem(SYNC_USER_KEY, (name || '').trim()); }
  catch (e) { /* 隐私模式下写不了，忽略 */ }
}
/* 指纹只作归属标识显示，不是加密（纯前端没有秘密可言） */
function userFp(name) {
  const s = (name || '').trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function refreshSyncUser() {
  const name = getSyncUser();
  const inp = el('syncUserName');
  if (inp && document.activeElement !== inp && inp.value !== name) inp.value = name;
  const tag = el('syncUserTag');
  if (tag) {
    tag.innerHTML = name
      ? '本机用户名：<b>' + esc(name) + '</b>　指纹 <code>' + userFp(name) + '</code>'
      : '<span style="color:var(--warn)">尚未设置用户名（导出私有数据前请先设置）</span>';
  }
}

function saveSyncUser() {
  const inp = el('syncUserName');
  const name = (inp ? inp.value : '').trim();
  if (!name) { toast('请输入用户名'); return; }
  if (name.length > 40) { toast('用户名最多 40 个字'); return; }
  setSyncUser(name);
  refreshSyncUser();
  toast('用户名已保存：' + name);
}

/* ArrayBuffer / Uint8Array ↔ base64 */
function abToB64(ab) {
  const bytes = ab instanceof Uint8Array ? ab : new Uint8Array(ab);
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(s);
}
function b64ToU8(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/* ---------------- 覆盖式保存（File System Access API） ----------------
   支持 Chrome / Edge：首次让用户选一个固定文件，句柄存 IndexedDB，
   之后导出直接写入同一文件（真正覆盖，不会在下载目录堆 mag (1).bin）。
   不支持的浏览器（Safari / Firefox）自动回退到普通下载。              */
const FSA_DB = 'magnet-search-fsa';
const FSA_STORE = 'handles';
const FSA_VER = 1;

function fsaDB() {
  if (fsaDB._db) return Promise.resolve(fsaDB._db);
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) return reject(new Error('no indexeddb'));
    const req = indexedDB.open(FSA_DB, FSA_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(FSA_STORE)) db.createObjectStore(FSA_STORE, { keyPath: 'key' });
    };
    req.onsuccess = () => { fsaDB._db = req.result; resolve(req.result); };
    req.onerror = () => reject(req.error || new Error('fsa db open failed'));
  });
}
async function fsaGet(key) {
  const db = await fsaDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(FSA_STORE, 'readonly').objectStore(FSA_STORE).get(key);
    req.onsuccess = () => resolve(req.result ? req.result.handle : null);
    req.onerror = () => reject(req.error);
  });
}
async function fsaSet(key, handle) {
  const db = await fsaDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FSA_STORE, 'readwrite');
    tx.objectStore(FSA_STORE).put({ key, handle });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('写入中断'));
  });
}
async function fsaDel(key) {
  const db = await fsaDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FSA_STORE, 'readwrite');
    tx.objectStore(FSA_STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* 普通下载兜底 */
function plainDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 8000);
}

/* 主入口：把 blob 覆盖写入已绑定的文件；无绑定则让用户选一次；
   不支持 / 用户取消 / 权限失效时回退普通下载。返回 {mode, name} */
async function saveBlob(blob, key, suggestedName, mime) {
  const pickSupported = typeof window.showSaveFilePicker === 'function';
  if (!pickSupported) { plainDownload(blob, suggestedName); return { mode: 'download', name: suggestedName }; }
  try {
    let handle = await fsaGet(key);
    let needPick = !handle;
    if (handle) {
      try {
        const opt = { mode: 'readwrite' };
        const perm = await handle.queryPermission(opt);
        if (perm === 'denied') needPick = true;
        else if (perm === 'prompt') {
          // 必须由用户手势触发，这里正处于按钮 click 调用链
          const asked = await handle.requestPermission(opt);
          if (asked !== 'granted') needPick = true;
        }
      } catch (_) { needPick = true; }
    }
    if (needPick) {
      handle = await window.showSaveFilePicker({
        suggestedName,
        types: [{ description: suggestedName.split('.').pop().toUpperCase() + ' 文件', accept: { [mime]: ['.' + suggestedName.split('.').pop()] } }],
      });
      await fsaSet(key, handle);
    }
    const w = await handle.createWritable();
    await w.write(blob);
    await w.close();
    return { mode: 'overwrite', name: handle.name || suggestedName };
  } catch (e) {
    if (e && e.name === 'AbortError') return { mode: 'cancel', name: '' };  // 用户主动取消，不下载
    try { await fsaDel(key); } catch (_) {}
    plainDownload(blob, suggestedName);
    return { mode: 'download', name: suggestedName };
  }
}

/* 让用户重新选择目标文件（清除已记住的句柄） */
async function resetExportTarget() {
  try {
    await fsaDel('private');
    await fsaDel('merged');
    toast('已清除导出文件绑定，下次导出会让你重新选择保存位置');
  } catch (e) {
    toast('清除失败：' + (e.message || e));
  }
}

/* 导出本机所有增量包（带用户名 + 指纹），存成文本 JSON 文件 */
async function exportPrivate() {
  const name = getSyncUser();
  if (!name) { toast('请先设置用户名再导出'); return; }
  if (!_packs.length) { toast('还没有本地数据可导出'); return; }
  impStatus('正在打包私有数据…');
  await tick();
  try {
    const packs = _packs.map((p) => ({
      name: p.name || '', at: p.at || Date.now(), count: p.count,
      titles: p.titles || '',
      hashes: abToB64(p.hashes), sizes: abToB64(p.sizes),
      lts: p.lts ? abToB64(p.lts) : '', links: p.links || '',
    }));
    const payload = {
      app: 'mag-sync', v: 1, user: name, fp: userFp(name),
      at: Date.now(), total: S.dn, packs,
    };
    const text = JSON.stringify(payload);
    const blob = new Blob([text], { type: 'application/json' });
    const safe = name.replace(/[^\w\u4e00-\u9fa5-]/g, '_').slice(0, 24) || 'user';
    const res = await saveBlob(blob, 'private', '私有数据_' + safe + '.json', 'application/json');
    impStatus('');
    if (res.mode === 'cancel') { toast('已取消导出'); return; }
    const how = res.mode === 'overwrite' ? '已覆盖保存到 ' + res.name : '已导出';
    toast(how + '（' + fmtNum(S.dn) + ' 条 / ' + (blob.size / 1024).toFixed(0) + 'KB）');
  } catch (e) {
    impStatus('');
    toast('导出失败：' + (e.message || e));
  }
}

let _syncPending = null;  // 待验证导入的私有包对象

/* 读私有数据文件 → 解析 → 弹出用户名验证 */
async function pickPrivateFile(file) {
  if (!file) return;
  impStatus('正在读取私有数据…');
  await tick();
  try {
    const text = await file.text();
    const obj = JSON.parse(text);
    if (!obj || obj.app !== 'mag-sync' || !Array.isArray(obj.packs)) {
      throw new Error('不是有效的私有数据文件');
    }
    _syncPending = obj;
    const box = el('syncVerify');
    box.hidden = false;
    el('syncVerifyH').textContent =
      '该文件属于用户名「' + (obj.user || '未命名') + '」，含 ' + fmtNum(obj.total || 0) + ' 条数据' +
      (obj.fp ? '（指纹 ' + obj.fp + '）' : '');
    el('syncVerifyName').value = '';
    setSyncMsg('', '');
    el('syncVerifyName').focus();
    impStatus('');
  } catch (e) {
    impStatus('');
    _syncPending = null;
    toast('读取失败：' + (e.message || e));
  }
}

function setSyncMsg(t, cls) {
  const m = el('syncVerifyMsg');
  if (!m) return;
  m.textContent = t || '';
  m.className = 'sync-verify-msg' + (cls ? ' ' + cls : '');
}

/* 验证用户名一致后，融合导入（去重 + 增量） */
async function confirmPrivateImport() {
  if (!_syncPending) return;
  const typed = (el('syncVerifyName').value || '').trim();
  if (!typed) { setSyncMsg('请输入该文件的用户名', 'err'); return; }
  if (typed !== (_syncPending.user || '').trim()) {
    setSyncMsg('用户名不匹配，无法导入', 'err');
    return;
  }
  const obj = _syncPending;
  impStatus('正在展开记录…');
  await tick();
  try {
    const recs = [];
    for (const p of obj.packs) {
      const titles = (p.titles || '').split('\n');
      const hs = b64ToU8(p.hashes || '');
      const sz = b64ToU8(p.sizes || '');
      const lt = p.lts ? b64ToU8(p.lts) : null;
      const links = (p.links || '').split('\n');
      const cnt = Math.min(p.count || 0, titles.length);
      for (let i = 0; i < cnt; i++) {
        const t = titles[i];
        if (t === undefined) continue;
        const l = lt ? lt[i] : LT_BT;
        const off = i * 20;
        let hash = '';
        if (l === LT_BT || l === LT_ED2K) {
          let s = '';
          for (let k = 0; k < 20; k++) s += HEX[hs[off + k] || 0];
          hash = l === LT_ED2K ? s.slice(0, 32) : s;
        }
        const size = sz.length >= i + 2 ? (sz[i * 2] | (sz[i * 2 + 1] << 8)) : 0xFFFF;
        recs.push({
          title: t, lt: l, hash, size,
          link: l === LT_BT ? '' : (links[i] || ''),
        });
      }
    }
    if (!recs.length) throw new Error('文件里没有可导入的记录');

    impStatus('正在与现有数据去重…');
    await tick();
    const { keep, dup } = dedupe(recs);
    if (!keep.length) {
      impStatus('');
      setSyncMsg('全部 ' + fmtNum(dup) + ' 条已存在，无需导入', 'ok');
      toast('没有新记录，' + fmtNum(dup) + ' 条都已存在');
      return;
    }

    impStatus('正在写入本地存储…');
    await tick();
    const titles = keep.map((r) => r.title).join('\n');
    const hashes = new Uint8Array(keep.length * 20);
    const sizes = new Uint16Array(keep.length);
    const lts = new Uint8Array(keep.length);
    const links = keep.map((r) => (r.lt === LT_BT ? '' : r.link)).join('\n');
    for (let i = 0; i < keep.length; i++) {
      const r = keep[i];
      hashes.set(hexToBytes(r.hash || '0000000000000000000000000000000000000000'), i * 20);
      sizes[i] = r.size;
      lts[i] = r.lt;
    }
    const rec = {
      id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name: '接力导入·' + obj.user, at: Date.now(), count: keep.length,
      titles, hashes: hashes.buffer, sizes: sizes.buffer, lts: lts.buffer, links,
    };
    await idbPut(rec);
    if (!getSyncUser()) setSyncUser(obj.user);

    await afterLocalChange();
    impStatus('');
    el('syncVerify').hidden = true;
    _syncPending = null;
    setSyncMsg('', '');
    toast('融合导入 ' + fmtNum(keep.length) + ' 条' + (dup ? '，跳过重复 ' + fmtNum(dup) + ' 条' : ''));
  } catch (e) {
    impStatus('');
    setSyncMsg('导入失败：' + (e.message || e), 'err');
  }
}

function cancelPrivateImport() {
  _syncPending = null;
  const box = el('syncVerify');
  if (box) box.hidden = true;
  setSyncMsg('', '');
}

/* ---------------- 一键导回原网址数据（引导式向导） ----------------
   同源策略下本页无法读旧域名的 IndexedDB，旧域名又是平台 451 页面不可注入。
   故做成向导：内置提取脚本供复制，客户在旧网址控制台跑一次导出 JSON，
   回到本页走既有的私有数据导入链路恢复。 */
const OLD_SITE_URL = 'https://magnet-search-73907.app.workbuddy.host/?sharecode=BACNM7H7SG';

function setRestoreMsg(t, cls) {
  const m = el('rwMsg');
  if (!m) return;
  m.textContent = t || '';
  m.className = 'rw-msg' + (cls ? ' ' + cls : '');
}

function toggleRestoreWizard(show) {
  const box = el('restoreWizard');
  if (!box) return;
  box.hidden = !show;
  if (!show) setRestoreMsg('', '');
  else box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function openOldSite() {
  try { window.open(OLD_SITE_URL, '_blank', 'noopener'); }
  catch (e) { setRestoreMsg('打开失败，请手动复制地址访问：' + OLD_SITE_URL, 'err'); }
}

async function copyRestoreScript() {
  const src = el('restoreScriptSrc');
  if (!src) { setRestoreMsg('内置脚本读取失败，请刷新页面重试', 'err'); return; }
  const text = (src.textContent || '').trim();
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch (e) { /* 回退 */ }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch (e) { ok = false; }
  }
  setRestoreMsg(
    ok ? '脚本已复制。到旧网址页面按 F12 打开控制台，粘贴回车即可导出 JSON。'
       : '自动复制失败，请展开页面源码里的 restoreScriptSrc 手动复制。',
    ok ? 'ok' : 'err'
  );
}

function pickRestoreFile() {
  const input = el('syncFile');
  if (input) input.click();
}

async function afterLocalChange() {
  await loadDelta();
  refreshCounts();
  renderPacks();
  refreshLocalMaint();
  if (ui.q.value.trim()) runSearch(ui.q.value);
  else renderIdle();
}

async function gzipBytes(bytes) {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持压缩（需要 Chrome 80+ / Safari 16.4+）');
  }
  const st = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return await new Response(st).blob();
}

async function exportMerged() {
  if (!S.dn) { toast('还没有自建数据可合并'); return; }
  impStatus('正在打包合并…');
  await tick();
  try {
    const bn = S.baseN;
    const dn = S.dn;
    const total = bn + dn;
    let baseTitles = S.titles;
    if (baseTitles.endsWith('\n')) baseTitles = baseTitles.slice(0, -1);
    const allTitles = baseTitles + (dn ? '\n' + S.dTitles : '');
    const tb = new TextEncoder().encode(allTitles);
    const pad = (4 - ((14 + tb.length) % 4)) % 4;

    // 主库链接串：若为空说明主库全是磁力记录，需要补出 bn 个空行
    const baseLinks = S.links || (bn > 1 ? '\n'.repeat(bn - 1) : '');
    const allLinks = dn ? baseLinks + '\n' + S.dLinks : baseLinks;
    const lb = new TextEncoder().encode(allLinks);
    // v5 体积文本段：主库沿用原文本，增量层（本地导入）没有文本体积，留空
    const sizeTextParts = new Array(total);
    for (let i = 0; i < bn; i++) sizeTextParts[i] = (S.sizeTexts && S.sizeTexts[i]) || '';
    for (let i = 0; i < dn; i++) sizeTextParts[bn + i] = '';
    const sb = new TextEncoder().encode(sizeTextParts.join('\n'));

    const buf = new Uint8Array(14 + tb.length + pad + total * 22 + total + 4 + lb.length + 4 + sb.length);
    const dv = new DataView(buf.buffer);
    buf[0] = 77; buf[1] = 71; buf[2] = 68; buf[3] = 66;
    dv.setUint16(4, 5, true);
    dv.setUint32(6, total, true);
    dv.setUint32(10, tb.length, true);
    buf.set(tb, 14);

    let p = 14 + tb.length + pad;
    buf.set(S.u8.subarray(S.hashOff, S.hashOff + bn * 20), p);
    buf.set(S.dHash, p + bn * 20);
    p += total * 20;
    buf.set(S.u8.subarray(S.szOff, S.szOff + bn * 2), p);
    for (let i = 0; i < dn; i++) dv.setUint16(p + (bn + i) * 2, S.dSize[i], true);
    p += total * 2;
    buf.set(S.u8.subarray(S.ltOff, S.ltOff + bn), p);
    if (dn) buf.set(S.dLt, p + bn);
    p += total;
    dv.setUint32(p, lb.length, true);
    p += 4;
    buf.set(lb, p);
    p += lb.length;
    dv.setUint32(p, sb.length, true);
    p += 4;
    buf.set(sb, p);

    impStatus('正在压缩…');
    await tick();
    const gz = await gzipBytes(buf);
    const res = await saveBlob(gz, 'merged', 'mag.bin', 'application/octet-stream');
    impStatus('');
    if (res.mode === 'cancel') { toast('已取消导出'); return; }
    const how = res.mode === 'overwrite' ? '已覆盖保存到 ' + res.name : '已导出';
    toast(how + '（' + (gz.size / 1048576).toFixed(1) + 'MB）');
  } catch (e) {
    impStatus('');
    toast('导出失败：' + (e.message || e));
  }
}

async function handleFiles(files) {
  for (const file of files) {
    try {
      impStatus('正在读取 ' + file.name + '…');
      const recs = await parseFile(file);
      impStatus('');
      if (!recs.length) {
        toast(file.name + '：没找到可识别的链接（磁力 / ED2K / 115）');
        continue;
      }
      setPending(file.name, recs);
    } catch (e) {
      impStatus('');
      toast(e.message || '解析失败');
    }
  }
}

/* ---------------- 在线腾讯文档 ----------------
   腾讯文档的正文画在 canvas 上，dop-api 接口又要求 Referer、不给 CORS 头，
   纯前端没法直接 fetch。所以这里两条路：
     1) 本机助手 tools/tdoc-import.py --serve 开着时，按 URL 直读（全自动）
     2) 否则引导用户点开文档全选复制，从剪贴板读（复制出来就是带制表符的整表） */
const TDOC_HOST = /^https?:\/\/([\w-]+\.)*docs\.qq\.com\//i;
const TDOC_BRIDGE = 'http://127.0.0.1:8899';

function tdocUrlValue() {
  const raw = (el('tdUrl').value || '').trim();
  if (!raw) return '';
  return /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
}

async function tdocBridge(url) {
  if (!window.AbortController) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 2500);
  try {
    const r = await fetch(TDOC_BRIDGE + '/tdoc?url=' + encodeURIComponent(url), { signal: ctl.signal });
    if (!r.ok) return null;
    const j = await r.json();
    return j && Array.isArray(j.rows) && j.rows.length ? j.rows : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function clipText() {
  try {
    if (!navigator.clipboard || !navigator.clipboard.readText) return '';
    return String((await navigator.clipboard.readText()) || '');
  } catch (e) {
    return '';
  }
}

function looksLikeLinks(s) {
  return /magnet:\?/i.test(s) || /ed2k:\/\/\|file\|/i.test(s) || /115(?:cdn)?\.com\/s\//i.test(s);
}

async function tdocClipImport() {
  const txt = await clipText();
  if (!txt.trim()) { toast('剪贴板是空的，先在文档里全选复制'); return; }
  if (!looksLikeLinks(txt)) { toast('剪贴板里没找到磁力 / ED2K / 115 链接'); return; }
  const recs = parseText(txt);
  if (!recs.length) { toast('识别失败，可以把内容粘贴到下面的输入框再试'); return; }
  el('tdTip').classList.remove('warn');
  setPending('剪贴板 · 腾讯文档', recs);
}

async function tdocRead() {
  const url = tdocUrlValue();
  if (!url) { toast('先粘贴腾讯文档链接'); return; }
  if (!TDOC_HOST.test(url)) { toast('这不是腾讯文档链接'); return; }
  const btn = el('tdBtn');
  btn.disabled = true;
  impStatus('正在读取腾讯文档…');
  try {
    const rows = await tdocBridge(url);
    if (rows) {
      const recs = parseGrid(rows);
      impStatus('');
      if (!recs.length) { toast('这份文档里没找到磁力 / ED2K / 115 链接'); return; }
      el('tdTip').classList.remove('warn');
      setPending('腾讯文档 · 在线表格', recs);
      return;
    }
    // 也许用户已经复制过了，直接读剪贴板
    const txt = await clipText();
    if (txt && looksLikeLinks(txt)) {
      const recs = parseText(txt);
      if (recs.length) {
        impStatus('');
        el('tdTip').classList.remove('warn');
        setPending('剪贴板 · 腾讯文档', recs);
        return;
      }
    }
    impStatus('');
    el('tdTip').classList.add('warn');
    toast('网页读不到腾讯文档正文：点「打开文档」全选复制，再点「从剪贴板导入」');
  } finally {
    btn.disabled = false;
  }
}

function tdocOpen() {
  const url = tdocUrlValue();
  if (!url) { toast('先粘贴腾讯文档链接'); return; }
  if (!TDOC_HOST.test(url)) { toast('这不是腾讯文档链接'); return; }
  window.open(url, '_blank', 'noopener');
  toast('在文档里 Ctrl+A 全选、Ctrl+C 复制，然后回来点「从剪贴板导入」');
}

/* ---------------- 事件 ---------------- */
function runSearch(raw) {
  if (!S.ready) return;
  const q = String(raw || '').trim();
  ui.clr.classList.toggle('on', q.length > 0);
  if (!q) {
    renderIdle();
    writeHash('');
    return;
  }
  const r = search(q);
  renderResults(r, q);
  writeHash(q);
}

function scheduleSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => runSearch(ui.q.value), 170);
}

ui.q.addEventListener('input', scheduleSearch);
ui.q.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); clearTimeout(searchTimer); runSearch(ui.q.value); ui.q.blur(); }
  if (e.key === 'Escape') { ui.q.value = ''; runSearch(''); }
});
ui.clr.addEventListener('click', () => {
  ui.q.value = '';
  ui.q.focus();
  runSearch('');
});

document.querySelector('.sorts').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  sortMode = b.dataset.sort;
  [...b.parentNode.querySelectorAll('button')].forEach((c) => c.classList.toggle('on', c === b));
  if (ui.q.value.trim()) runSearch(ui.q.value);
});

ui.idle.addEventListener('click', (e) => {
  const b = e.target.closest('[data-q]');
  if (!b) return;
  ui.q.value = b.dataset.q;
  runSearch(b.dataset.q);
});

ui.list.addEventListener('click', async (e) => {
  const mv = e.target.closest('[data-movie]');
  if (mv) {
    openMovieModal(Number(mv.dataset.movie));
    return;
  }
  const c = e.target.closest('[data-copy]');
  if (c) {
    const ok = await copyText(c.dataset.copy);
    if (ok) {
      c.textContent = '已复制';
      c.classList.add('done');
      setTimeout(() => { c.textContent = '复制'; c.classList.remove('done'); }, 1400);
    } else {
      toast('复制失败，请长按链接手动复制');
    }
    return;
  }
  const o = e.target.closest('[data-open]');
  if (o) {
    const url = o.dataset.open || '';
    if (/^https?:/i.test(url)) {
      window.open(url, '_blank', 'noopener');
    } else {
      toast('正在唤起下载工具…');
      location.href = url;
    }
  }
});

/* 影片介绍弹层：遮罩关闭 / ✕ / Esc */
{
  const modal = el('movieModal');
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target.classList.contains('mv-mask') || e.target.closest('#mvClose')) closeMovieModal();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal && !modal.hidden) closeMovieModal();
  });
}

window.addEventListener('scroll', () => {
  ui.hd.classList.toggle('stuck', window.scrollY > 4);
}, { passive: true });

window.addEventListener('hashchange', () => {
  const q = readHash();
  if (q !== ui.q.value) {
    ui.q.value = q;
    runSearch(q);
  }
});

/* ---------------- 导入面板 ---------------- */
{
  const addBtn = el('addBtn');
  if (addBtn) addBtn.addEventListener('click', impOpen);

  el('impClose').addEventListener('click', impClose);
  el('imp').addEventListener('click', (e) => {
    if (e.target.classList.contains('imp-mask')) impClose();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el('imp').hidden) impClose();
  });

  const drop = el('drop');
  drop.addEventListener('click', () => el('file').click());
  el('file').addEventListener('change', (e) => {
    const fs = [...e.target.files];
    e.target.value = '';
    if (fs.length) handleFiles(fs);
  });
  ['dragenter', 'dragover'].forEach((t) =>
    drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); })
  );
  ['dragleave', 'drop'].forEach((t) =>
    drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); })
  );
  drop.addEventListener('drop', (e) => {
    const fs = [...((e.dataTransfer && e.dataTransfer.files) || [])];
    if (fs.length) handleFiles(fs);
  });

  el('pasteBtn').addEventListener('click', () => {
    const text = el('paste').value.trim();
    if (!text) { toast('先粘贴内容'); return; }
    const recs = parseText(text);
    if (!recs.length) { toast('没找到可识别的链接（磁力 / ED2K / 115）'); return; }
    setPending('粘贴的内容', recs);
  });

  el('impList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-del]');
    if (b) delPack(b.dataset.del);
  });

  /* ---- 本地数据维护 ---- */
  el('local115Btn').addEventListener('click', () => {
    _showLocal115 = !_showLocal115;
    renderLocal115();
  });
  el('clearAllBtn').addEventListener('click', clearAllLocal);
  el('maint115List').addEventListener('click', (e) => {
    const o = e.target.closest('[data-o115]');
    if (o) {
      const it = el('maint115List')._items[+o.dataset.o115];
      if (it && /^https?:/i.test(it.link)) window.open(it.link, '_blank', 'noopener');
      else toast('这条没有可打开的链接');
      return;
    }
    const d = e.target.closest('[data-d115]');
    if (d) delLocal115(+d.dataset.d115);
  });

  /* ---- 我的数据接力 ---- */
  el('syncUserBtn').addEventListener('click', saveSyncUser);
  el('syncUserName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveSyncUser(); }
  });
  el('syncExportBtn').addEventListener('click', exportPrivate);
  el('syncImportBtn').addEventListener('click', () => el('syncFile').click());
  el('resetExportBtn').addEventListener('click', resetExportTarget);
  el('syncFile').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) pickPrivateFile(f);
  });
  el('syncVerifyOk').addEventListener('click', confirmPrivateImport);
  el('syncVerifyCancel').addEventListener('click', cancelPrivateImport);
  el('syncVerifyName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); confirmPrivateImport(); }
  });
  /* 一键导回原网址数据向导 */
  el('restoreOldBtn').addEventListener('click', () => toggleRestoreWizard(true));
  el('rwClose').addEventListener('click', () => toggleRestoreWizard(false));
  el('rwOpenOld').addEventListener('click', openOldSite);
  el('rwCopyScript').addEventListener('click', copyRestoreScript);
  el('rwPickFile').addEventListener('click', pickRestoreFile);

  el('expBtn').addEventListener('click', exportMerged);

  /* ---- 在线腾讯文档 ---- */
  el('tdBtn').addEventListener('click', tdocRead);
  el('tdOpen').addEventListener('click', tdocOpen);
  el('tdClip').addEventListener('click', tdocClipImport);
  el('tdUrl').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); tdocRead(); }
  });
}

init();
