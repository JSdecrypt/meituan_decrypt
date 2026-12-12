'use strict';
/**
 * 美团外卖 H5 纯 Node 客户端（零浏览器、零 pair_data.json 依赖）
 *
 * 架构：
 *  - 单次初始化 env.js + H5guard_s3.js，完成 /v1/webdfpid + package-v1.js + 采集闭环（~3.3s）
 *  - 热会话复用于后续无限次签名与请求（单次签名/发包毫秒级）
 *  - 严格向 H5guard.sign() 传入原始 application/x-www-form-urlencoded 字符串，保证 d1 与请求体完全一致
 *
 * 模块导出：
 *   const { PureMeituanClient, deepUnwrap, extractShops } = require('./pure_node_client');
 *
 * CLI 用法：
 *   node pure_node_client.js shopList [--lat 22473079] [--lng 113910209] [--page 0] [--pages 1] [--page-size 20] [--save [file]] [--trace]
 *   node pure_node_client.js rcmd [--lat 22473079] [--lng 113910209] [--save [file]] [--trace]
 *   node pure_node_client.js sign <url> [rawBody] [--trace]
 *   node pure_node_client.js custom <url> [rawBody] [--trace]
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const https = require('https');
const crypto = require('crypto');
const { createEnv } = require('./env');

const BASE_DIR = __dirname;
const H5GUARD_PATH = path.join(BASE_DIR, 'H5guard_s3.js');

const DEFAULT_HEADERS = {
  'sec-ch-ua-platform': '"Windows"',
  'referer': 'https://h5.waimai.meituan.com/',
  'accept-language': 'zh-CN',
  'sec-ch-ua': '"Chromium";v="148", "HeadlessChrome";v="148", "Not/A)Brand";v="99"',
  'sec-ch-ua-mobile': '?0',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'accept': 'application/json',
  'content-type': 'application/x-www-form-urlencoded'
};

/** 生成与真实浏览器 _lxsdk_cuid / openh5_uuid 格式一致的设备标识 */
function generateDeviceUuid() {
  const tsHex = Date.now().toString(16);
  const randHex = crypto.randomBytes(8).toString('hex').slice(0, 15);
  return `${tsHex}-${randHex}-26001d51-13c680-${tsHex}`;
}

/** 构造独立纯 Node 启动用 Cookie（不含旧 WEBDFPID，触发完整会话初始化） */
function buildDefaultCookie(uuid, visitId) {
  return [
    'wm_order_channel=default',
    'swim_line=default',
    'utm_source=',
    'igateApp=igate',
    `_lxsdk_cuid=${uuid}`,
    `_lxsdk=${uuid}`,
    `openh5_uuid=${uuid}`,
    `uuid=${uuid}`,
    'isIframe=false',
    'showTopHeader=show',
    'isTcMpa=false',
    'terminal=i',
    `w_visitid=${visitId}`
  ].join('; ');
}

/** 从 Cookie 串中剔除指定键 */
function stripCookieKeys(cookieStr, keysToDrop) {
  const drop = new Set(keysToDrop);
  return String(cookieStr || '')
    .split(/;\s*/)
    .filter(kv => {
      if (!kv) return false;
      const eq = kv.indexOf('=');
      const name = eq >= 0 ? kv.slice(0, eq).trim() : kv.trim();
      return !drop.has(name);
    })
    .join('; ');
}

/** 合并两段 Cookie 串，后者同名覆盖前者 */
function mergeCookies(baseStr, overrideStr) {
  const map = new Map();
  for (const src of [baseStr, overrideStr]) {
    for (const seg of String(src || '').split(/;\s*/)) {
      if (!seg) continue;
      const eq = seg.indexOf('=');
      if (eq <= 0) continue;
      map.set(seg.slice(0, eq).trim(), seg.slice(eq + 1).trim());
    }
  }
  return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

/** 按键值顺序序列化 application/x-www-form-urlencoded 表单串 */
function encodeForm(fields) {
  return Object.entries(fields)
    .map(([k, v]) => `${k}=${encodeURIComponent(v == null ? '' : String(v))}`)
    .join('&');
}

/** 构造接口请求 URL */
function buildEndpointUrl(endpointPath) {
  return `https://i.waimai.meituan.com${endpointPath}?set_name=&region_id=&_=${Date.now()}&yodaReady=h5&csecplatform=4&csecversion=4.3.0`;
}

/** 发送 HTTPS POST 请求 */
function httpsPost(url, headers, bodyStr, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const buf = Buffer.from(bodyStr, 'utf8');
    const finalHeaders = Object.assign({}, headers, { 'Content-Length': buf.length });
    const req = https.request(url, { method: 'POST', headers: finalHeaders, timeout: timeoutMs }, resp => {
      const chunks = [];
      resp.on('data', c => chunks.push(c));
      resp.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({ status: resp.statusCode, headers: resp.headers, body });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`HTTPS POST timeout (${timeoutMs}ms)`)));
    req.write(buf);
    req.end();
  });
}

/** 递归解包嵌套 JSON 字符串 */
function deepUnwrap(x, depth = 0) {
  if (depth > 12) return x;
  if (typeof x === 'string') {
    const s = x.trim();
    if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
      try { return deepUnwrap(JSON.parse(s), depth + 1); } catch (e) { return x; }
    }
    return x;
  }
  if (Array.isArray(x)) return x.map(v => deepUnwrap(v, depth + 1));
  if (x && typeof x === 'object') {
    const out = {};
    for (const k of Object.keys(x)) out[k] = deepUnwrap(x[k], depth + 1);
    return out;
  }
  return x;
}

/** 从解包后的响应对象中提取去重店铺信息 */
function extractShops(obj) {
  const shops = [];
  const seen = new Set();
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.poi_name) {
      const id = node.poi_id_str || node.wm_poi_id || node.poi_name;
      if (!seen.has(id)) {
        seen.add(id);
        shops.push({
          id: node.poi_id_str || node.wm_poi_id || null,
          name: node.poi_name,
          score: node.wm_poi_score,
          monthSales: node.month_sales_tip,
          minPrice: node.min_price_tip,
          delivery: node.shipping_fee_tip,
          avgPrice: node.avg_price_tip,
          distance: node.distance,
          time: node.delivery_time_tip
        });
      }
      return;
    }
    for (const k of Object.keys(node)) walk(node[k]);
  }
  walk(obj);
  return shops;
}

/**
 * 纯 Node 美团 H5 客户端，维护单个常驻 H5guard VM 上下文以复用会话签名。
 */
class PureMeituanClient {
  /**
   * @param {Object} [options]
   * @param {string} [options.lat='22473079'] 纬度（乘 1e6）
   * @param {string} [options.lng='113910209'] 经度（乘 1e6）
   * @param {string} [options.uuid] 自定义设备 UUID
   * @param {string} [options.cookie] 覆盖初始 Cookie 串
   * @param {Object} [options.headers] 附加/覆盖请求头
   * @param {number} [options.readyTimeoutMs=10000] 初始化等待超时（毫秒）
   * @param {boolean} [options.trace=false] 是否打印会话初始化与 mtgsig 逐步生成轨迹
   */
  constructor(options = {}) {
    this.lat = String(options.lat || '22473079');
    this.lng = String(options.lng || '113910209');
    this.uuid = String(options.uuid || generateDeviceUuid());
    this.visitId = crypto.randomUUID();
    this._baseCookie = options.cookie
      ? stripCookieKeys(options.cookie, ['WEBDFPID', 'utm_source_rg'])
      : buildDefaultCookie(this.uuid, this.visitId);
    this._headers = Object.assign({}, DEFAULT_HEADERS, options.headers || {});
    this.readyTimeoutMs = options.readyTimeoutMs || 10000;
    this.trace = Boolean(options.trace);

    this._sandbox = null;
    this._h5guard = null;
    this._initPromise = null;
    this._timers = new Set();
    this._intervals = new Set();
    this._closed = false;
  }

  _logTrace(stage, msg) {
    if (this.trace) console.log(`[trace:${stage}] ${msg}`);
  }

  /** 初始化沙箱与 H5guard 会话（幂等，并发调用共享同一次初始化） */
  async init() {
    if (this._closed) throw new Error('PureMeituanClient is closed');
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._doInit().catch(err => {
      this._initPromise = null;
      throw err;
    });
    return this._initPromise;
  }

  async _doInit() {
    let code = fs.readFileSync(H5GUARD_PATH, 'utf8');
    const needle = 'function aS(jC,jD,jE){';
    const idx = code.indexOf(needle);
    if (idx < 0) throw new Error('H5guard_s3.js entry hook target not found');

    // 仅挂只读就绪探针，不篡改 cI / kj / a6
    const hook = needle +
      'try{if(jD&&jD.length>20&&!window.__VMHOOK){window.__VMHOOK=1;' +
        'window.__getCI=function(){try{return cI;}catch(e){return null;}};' +
        'window.__getCT=function(){try{return cT;}catch(e){return null;}};' +
        'window.__getCQ=function(){try{return cQ;}catch(e){return null;}};' +
        'window.__getGA=function(){try{return ga;}catch(e){return null;}};' +
        'window.__getEW=function(){try{return eW;}catch(e){return null;}};' +
      '}}catch(e){}';
    code = code.slice(0, idx) + hook + code.slice(idx + needle.length);

    const { sandbox, window } = createEnv();
    this._installTimerTracking(sandbox, window);
    this._logTrace('init', `uuid=${this.uuid}, stripped WEBDFPID/utm_source_rg, calling H5guard.init()`);
    vm.createContext(sandbox);
    vm.runInContext('document.cookie=' + JSON.stringify(this._baseCookie) + ';', sandbox);
    vm.runInContext(code, sandbox, { filename: 'H5guard_s3.js', timeout: 30000 });

    const H5guard = vm.runInContext('window.H5guard', sandbox);
    if (!H5guard || typeof H5guard.sign !== 'function') {
      throw new Error('H5guard.sign failed to mount');
    }
    try {
      const r = H5guard.init({
        xhrHook: false,
        fetchHook: false,
        domains: ['i.waimai.meituan.com'],
        geo: false
      });
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch (e) {}

    this._sandbox = sandbox;
    this._h5guard = H5guard;
    await this._waitReady(this.readyTimeoutMs);
    return this;
  }

  _installTimerTracking(sandbox, win) {
    const timers = this._timers;
    const intervals = this._intervals;
    const origSetTimeout = sandbox.setTimeout;
    const origClearTimeout = sandbox.clearTimeout;
    const origSetInterval = sandbox.setInterval;
    const origClearInterval = sandbox.clearInterval;

    const trackedSetTimeout = (fn, ms, ...args) => {
      const id = origSetTimeout(() => {
        timers.delete(id);
        if (typeof fn === 'function') fn(...args);
      }, ms);
      timers.add(id);
      return id;
    };
    const trackedClearTimeout = id => {
      timers.delete(id);
      return origClearTimeout(id);
    };
    const trackedSetInterval = (fn, ms, ...args) => {
      const id = origSetInterval(fn, ms, ...args);
      intervals.add(id);
      return id;
    };
    const trackedClearInterval = id => {
      intervals.delete(id);
      return origClearInterval(id);
    };

    for (const target of [sandbox, win]) {
      target.setTimeout = trackedSetTimeout;
      target.clearTimeout = trackedClearTimeout;
      target.setInterval = trackedSetInterval;
      target.clearInterval = trackedClearInterval;
    }
  }

  _readVmState() {
    return vm.runInContext(
      '({cI:window.__getCI?window.__getCI():null,' +
      'cT:window.__getCT?window.__getCT():null,cQ:window.__getCQ?window.__getCQ():null,' +
      'ga:window.__getGA?window.__getGA():null,eW:window.__getEW?window.__getEW():null,' +
      'cookie:document.cookie})',
      this._sandbox
    );
  }

  async _waitReady(maxMs) {
    const t0 = Date.now();
    let loggedDfp = false;
    let loggedPkg = false;
    while (Date.now() - t0 < maxMs) {
      const elapsed = Date.now() - t0;
      const st = this._readVmState();
      const dfpOk = Array.isArray(st.cT) && st.cT[0] === 1 && st.cQ && st.cQ.vmStatus === 3;
      const pkgOk = Array.isArray(st.ga) && st.ga.length >= 3 && st.eW && String(st.eW.packageStatus || '').length >= 4;
      if (!loggedDfp && dfpOk) {
        loggedDfp = true;
        this._logTrace('dfp', `/v1/webdfpid -> cT=${JSON.stringify(st.cT)}, cQ=${JSON.stringify(st.cQ)} (${elapsed}ms)`);
      }
      if (!loggedPkg && pkgOk) {
        loggedPkg = true;
        this._logTrace('pkg', `package-v1.js -> ga=${JSON.stringify(st.ga)}, eW.packageStatus=${JSON.stringify(st.eW.packageStatus)} (${elapsed}ms)`);
      }
      const timersOk = elapsed >= 3200 &&
        ((st.cI && st.cI.k60 !== 0 && st.cI.k95 !== 0 && st.cI.k96 !== 0 && st.cI.k97 !== 0) || elapsed >= 3500);
      if (dfpOk && pkgOk && timersOk) {
        const ciKeys = st.cI ? Object.keys(st.cI).length : 0;
        this._logTrace('ready', `g1() 3s timers settled in ${elapsed}ms, cI=${ciKeys} keys`);
        return st;
      }
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`H5guard VM readiness timeout (${maxMs}ms)`);
  }

  /**
   * 对请求生成实时 mtgsig 签名。
   * 重要：H5guard.sign 接收原始表单字符串（而非 Object），确保 hq() 与实际请求体字节一致。
   *
   * @param {string} method HTTP 方法，如 'POST'
   * @param {string} url 完整请求 URL
   * @param {string|Object} rawBody 原始请求体字符串（若传对象则序列化为 form-urlencoded）
   */
  async sign(method, url, rawBody = '') {
    await this.init();
    const normMethod = String(method || 'POST').toUpperCase();
    const bodyStr = typeof rawBody === 'string' ? rawBody : encodeForm(rawBody);
    const t0 = Date.now();
    let res = this._h5guard.sign({
      method: normMethod,
      url,
      data: bodyStr
    });
    if (res && typeof res.then === 'function') res = await res;
    const costMs = Date.now() - t0;
    const mtgsig = String(res && res.headers ? (res.headers.mtgsig || res.headers.Mtgsig) : res);
    const vmCookie = String(vm.runInContext('document.cookie', this._sandbox) || '');
    if (this.trace) {
      this._printSignTrace(normMethod, url, Buffer.byteLength(bodyStr, 'utf8'), costMs, mtgsig);
    }
    return {
      mtgsig,
      cookie: mergeCookies(this._baseCookie, vmCookie),
      url,
      body: bodyStr
    };
  }

  _printSignTrace(method, url, bodyBytes, costMs, mtgsig) {
    this._logTrace('sign', `${method} ${url} | rawBodyLen=${bodyBytes}B | time=${costMs}ms`);
    try {
      const o = JSON.parse(mtgsig);
      const a5 = String(o.a5 || '');
      const a6 = String(o.a6 || '');
      console.log(`  a1=${o.a1}  a2=${o.a2}  x0=${o.x0}  a9=${o.a9}  a10=${o.a10} (ha)`);
      console.log(`  a3(WEBDFPID)=${o.a3}`);
      console.log(`  a5(slot13+bO[RC4+31]+bW[b957], len=${a5.length})=${a5}`);
      console.log(`  a6(dh(cD), len=${a6.length})=${a6}`);
      console.log(`  a8(slot13^mask^hg)=${o.a8}`);
      console.log(`  d1(hC(ks)+aQ(aP(...)))=${o.d1}`);
    } catch (e) {}
    console.log(`  mtgsig=${mtgsig}`);
  }

  /** 签名并发送 POST 请求，返回状态码、原始响应与解包后的 JSON */
  async post(url, rawBody = '', extraHeaders = {}) {
    const signed = await this.sign('POST', url, rawBody);
    const reqHeaders = {};
    for (const [k, v] of Object.entries(Object.assign({}, this._headers, extraHeaders))) {
      const kl = k.toLowerCase();
      if (kl === 'content-length' || kl === 'mtgsig' || kl === 'cookie') continue;
      reqHeaders[k] = v;
    }
    reqHeaders['Cookie'] = signed.cookie;
    reqHeaders['mtgsig'] = signed.mtgsig;

    const resp = await httpsPost(signed.url, reqHeaders, signed.body);
    let json = null;
    let unwrapped = null;
    try {
      json = JSON.parse(resp.body);
      unwrapped = deepUnwrap(json);
    } catch (e) {}
    return {
      status: resp.status,
      headers: resp.headers,
      body: resp.body,
      json,
      unwrapped,
      mtgsig: signed.mtgsig
    };
  }

  /** 拉取单页店铺列表 */
  async fetchShopList({ page = 0, pageSize = 20, lat, lng, sortType = '', filterCodes = '' } = {}) {
    const pageNum = Number(page) || 0;
    const sizeNum = Number(pageSize) || 20;
    const url = buildEndpointUrl('/tsp/open/openh5/home/shopList');
    const body = encodeForm({
      optimus_code: '10',
      optimus_risk_level: '71',
      pageSize: String(sizeNum),
      page_index: String(pageNum),
      offset: String(pageNum * sizeNum),
      content_personalized_switch: '0',
      sort_type: sortType,
      slider_select_data: '',
      activity_filter_codes: filterCodes,
      wm_latitude: String(lat || this.lat),
      wm_longitude: String(lng || this.lng),
      wmUuidDeregistration: '0',
      wmUserIdDeregistration: '0',
      openh5_uuid: this.uuid,
      uuid: this.uuid
    });
    return this.post(url, body);
  }

  /** 拉取首页推荐模块 */
  async fetchRcmd({ lat, lng } = {}) {
    const url = buildEndpointUrl('/tsp/open/openh5/home/rcmd');
    const body = encodeForm({
      optimus_code: '10',
      optimus_risk_level: '71',
      wm_latitude: String(lat || this.lat),
      wm_longitude: String(lng || this.lng),
      wmUuidDeregistration: '0',
      wmUserIdDeregistration: '0',
      openh5_uuid: this.uuid,
      uuid: this.uuid
    });
    return this.post(url, body);
  }

  /** 释放沙箱引用并清理已追踪的 VM 定时器 */
  close() {
    this._closed = true;
    for (const id of this._timers) clearTimeout(id);
    for (const id of this._intervals) clearInterval(id);
    this._timers.clear();
    this._intervals.clear();
    this._h5guard = null;
    this._sandbox = null;
    this._initPromise = null;
  }
}

/* ---------------- CLI 解析与执行 ---------------- */

function parseCliArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { cmd: positional[0] || 'shopList', positional: positional.slice(1), flags };
}

function loadCookieFile(filePath) {
  const abs = path.resolve(BASE_DIR, filePath);
  const raw = fs.readFileSync(abs, 'utf8').trim();
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    if (parsed.cookie) return String(parsed.cookie);
    if (Array.isArray(parsed.cookies)) {
      return parsed.cookies.map(c => `${c.name}=${c.value}`).join('; ');
    }
  }
  return raw;
}

function printShops(shops) {
  shops.forEach((s, i) => {
    const idx = String(i + 1).padStart(2, ' ');
    const name = String(s.name || '').padEnd(28);
    console.log(`${idx}. ${name} ${s.score || '-'}分  ${s.monthSales || '-'}  ${s.distance || '-'}  ${s.delivery || '-'}  ${s.minPrice || '-'}`);
  });
}

async function runCli() {
  const { cmd, positional, flags } = parseCliArgs(process.argv.slice(2));
  const clientOpts = {
    lat: flags.lat,
    lng: flags.lng,
    trace: Boolean(flags.trace)
  };
  if (flags['cookie-file']) {
    clientOpts.cookie = loadCookieFile(String(flags['cookie-file']));
  }

  const client = new PureMeituanClient(clientOpts);
  const tInit0 = Date.now();
  await client.init();
  console.log(`[pure-node] 会话就绪 (${Date.now() - tInit0}ms, uuid=${client.uuid})`);

  try {
    if (cmd === 'shopList') {
      const startPage = Number(flags.page || 0);
      const pages = Math.max(1, Number(flags.pages || 1));
      const pageSize = Number(flags['page-size'] || 20);
      const pageResults = [];
      const allShops = [];
      const seenIds = new Set();

      for (let i = 0; i < pages; i++) {
        const page = startPage + i;
        const tReq0 = Date.now();
        const res = await client.fetchShopList({ page, pageSize });
        const costMs = Date.now() - tReq0;
        const pageShops = res.unwrapped ? extractShops(res.unwrapped) : [];
        const code = res.json ? res.json.code : 'n/a';
        console.log(`[shopList] page=${page} HTTP ${res.status} code=${code} len=${res.body.length} shops=${pageShops.length} (${costMs}ms)`);
        if (res.status !== 200) {
          console.error(res.body.slice(0, 300));
        }
        for (const s of pageShops) {
          const key = s.id || s.name;
          if (!seenIds.has(key)) {
            seenIds.add(key);
            allShops.push(s);
          }
        }
        pageResults.push({ page, status: res.status, data: res.unwrapped || res.body });
      }

      console.log(`\n去重后共 ${allShops.length} 家店铺:`);
      printShops(allShops);

      if (flags.save) {
        const saveName = flags.save === true ? 'data_shopList_pure.json' : String(flags.save);
        const savePath = path.resolve(BASE_DIR, saveName);
        const payload = pages === 1 ? pageResults[0].data : { pages: pageResults, shops: allShops };
        fs.writeFileSync(savePath, JSON.stringify(payload, null, 2), 'utf8');
        console.log(`\n已保存 -> ${savePath}`);
      }
    } else if (cmd === 'rcmd') {
      const tReq0 = Date.now();
      const res = await client.fetchRcmd();
      const code = res.json ? res.json.code : 'n/a';
      console.log(`[rcmd] HTTP ${res.status} code=${code} len=${res.body.length} (${Date.now() - tReq0}ms)`);
      const outObj = res.unwrapped || res.body;
      console.log(typeof outObj === 'string' ? outObj.slice(0, 2000) : JSON.stringify(outObj, null, 2).slice(0, 3000));
      if (flags.save) {
        const saveName = flags.save === true ? 'data_rcmd_pure.json' : String(flags.save);
        const savePath = path.resolve(BASE_DIR, saveName);
        fs.writeFileSync(savePath, typeof outObj === 'string' ? outObj : JSON.stringify(outObj, null, 2), 'utf8');
        console.log(`\n已保存 -> ${savePath}`);
      }
    } else if (cmd === 'sign') {
      const url = positional[0];
      if (!url) throw new Error('用法: node pure_node_client.js sign <url> [rawBody]');
      const rawBody = positional[1] || '';
      const tReq0 = Date.now();
      const signed = await client.sign('POST', url, rawBody);
      console.log(`[sign] (${Date.now() - tReq0}ms)`);
      console.log('mtgsig:', signed.mtgsig);
      console.log('cookie:', signed.cookie);
    } else if (cmd === 'custom') {
      const url = positional[0];
      if (!url) throw new Error('用法: node pure_node_client.js custom <url> [rawBody]');
      const rawBody = positional[1] || '';
      const tReq0 = Date.now();
      const res = await client.post(url, rawBody);
      console.log(`[custom] HTTP ${res.status} len=${res.body.length} (${Date.now() - tReq0}ms)`);
      const outObj = res.unwrapped || res.body;
      console.log(typeof outObj === 'string' ? outObj.slice(0, 3000) : JSON.stringify(outObj, null, 2).slice(0, 3000));
    } else {
      throw new Error(`未知命令: ${cmd}（支持 shopList / rcmd / sign / custom）`);
    }
  } finally {
    client.close();
  }
}

if (require.main === module) {
  runCli()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('[error]', err && err.stack ? err.stack : String(err));
      process.exit(1);
    });
}

module.exports = {
  PureMeituanClient,
  deepUnwrap,
  extractShops,
  encodeForm,
  mergeCookies,
  stripCookieKeys
};
