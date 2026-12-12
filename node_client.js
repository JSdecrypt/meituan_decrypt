'use strict';

/**
 * 纯 node 主程序（全自动，无需手动刷新签名）
 * node 启动常驻浏览器签名 RPC（Python 子进程），通过 HTTP 拿实时签名/数据。
 * node 自身只做编排 + 数据处理。
 *
 * 用法：
 *   node node_client.js                           # 默认 shopList 店铺列表
 *   node node_client.js shopList                  # 同上
 *   node node_client.js rcmd                      # 推荐
 *   node node_client.js sign                      # 只拿签名
 *   node node_client.js custom '<json配置>'       # 自定义请求
 */

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

const BASE = __dirname;
const PORT = 8765;
const RPC_PY = path.join(BASE, 'sign_rpc.py');

// 请求模板：靠类型区分拿什么数据
const TEMPLATES = {
  shopList: {
    method: 'POST',
    url: 'https://i.waimai.meituan.com/tsp/open/openh5/home/shopList?set_name=&region_id=&yodaReady=h5&csecplatform=4&csecversion=4.3.0',
    data: {
      optimus_code: '10', optimus_risk_level: '71',
      pageSize: '20', page_index: '0', offset: '0',
      content_personalized_switch: '0', sort_type: '',
      slider_select_data: '', activity_filter_codes: '',
      wm_latitude: '22473079', wm_longitude: '113910209',
      wmUuidDeregistration: '0', wmUserIdDeregistration: '0'
    }
  },
  rcmd: {
    method: 'POST',
    url: 'https://i.waimai.meituan.com/tsp/open/openh5/home/rcmd?set_name=&region_id=&yodaReady=h5&csecplatform=4&csecversion=4.3.0',
    data: {
      optimus_code: '10', optimus_risk_level: '71',
      wm_latitude: '22473079', wm_longitude: '113910209',
      wmUuidDeregistration: '0', wmUserIdDeregistration: '0'
    }
  }
};

function httpPost(endpoint, obj) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(obj), 'utf8');
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: endpoint, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length }
    }, resp => {
      const chunks = [];
      resp.on('data', c => chunks.push(c));
      resp.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(new Error('bad json: ' + Buffer.concat(chunks).toString('utf8').slice(0,200))); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function httpGet(endpoint) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: endpoint }, resp => {
      const chunks = [];
      resp.on('data', c => chunks.push(c));
      resp.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { resolve({}); }
      });
    });
    req.on('error', reject);
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function waitReady(timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await httpGet('/health');
      if (r && r.ok) return true;
    } catch (e) {}
    await sleep(300);
  }
  return false;
}

// 递归解包：对象/数组里的 JSON 字符串全部尝试 parse
function deepUnwrap(x, depth) {
  depth = depth || 0;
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
    const o = {};
    for (const k in x) o[k] = deepUnwrap(x[k], depth + 1);
    return o;
  }
  return x;
}

// 提取店铺列表（数据已 deepUnwrap）
function extractShops(obj) {
  const shops = [];
  const seen = new Set();
  function walk(x) {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (x.poi_name && !seen.has(x.poi_name)) {
      seen.add(x.poi_name);
      shops.push({
        name: x.poi_name,
        score: x.wm_poi_score,
        monthSales: x.month_sales_tip,
        minPrice: x.min_price_tip,
        delivery: x.shipping_fee_tip,
        avgPrice: x.avg_price_tip,
        distance: x.distance,
        time: x.delivery_time_tip
      });
      return;
    }
    for (const k in x) walk(x[k]);
  }
  walk(obj);
  return shops;
}

async function main() {
  const args = process.argv.slice(2);
  const kind = args[0] || 'shopList';

  // 先看是否已有常驻 RPC 在跑，有就复用（浏览器只启动一次）
  let child = null;
  let alreadyUp = false;
  try { alreadyUp = !!(await httpGet('/health')).ok; } catch (e) {}

  if (alreadyUp) {
    console.log('[node] 复用已运行的签名引擎');
  } else {
    console.log('[node] 启动签名引擎...');
    child = spawn('python', [RPC_PY, String(PORT)], {
      cwd: BASE, stdio: 'ignore', detached: true
    });
    child.unref();  // 让 RPC 脱离 node 独立常驻，浏览器只启动一次
  }

  const cleanup = () => {};

  let ready = await waitReady(60000);
  if (!ready) {
    console.error('[node] 签名引擎启动超时');
    cleanup();
    process.exit(1);
  }
  console.log('[node] 签名引擎就绪');

  let cfg;
  if (kind === 'custom') {
    cfg = JSON.parse(args[1]);
  } else if (kind === 'sign') {
    cfg = TEMPLATES.shopList;
  } else {
    cfg = TEMPLATES[kind] || TEMPLATES.shopList;
  }

  try {
    if (kind === 'sign') {
      const r = await httpPost('/sign', cfg);
      console.log('[mtgsig]', r.mtgsig);
    } else {
      const r = await httpPost('/fetch', cfg);
      console.log('[HTTP]', r.status, 'ct:', r.ct);
      const obj = deepUnwrap(r.body);
      if (kind === 'shopList') {
        const shops = extractShops(obj);
        console.log('\n店铺 (' + shops.length + '):');
        shops.slice(0, 20).forEach((s, i) => {
          const idx = String(i + 1).padStart(2, ' ');
          const name = String(s.name || '').padEnd(30);
          console.log(idx + '. ' + name + ' ' + (s.score || '-') + '分  ' +
            (s.monthSales || '-') + '  ' + (s.distance || '-') + '  ' +
            (s.delivery || '-') + '  ' + (s.minPrice || '-'));
        });
        fs.writeFileSync(path.join(BASE, 'data_shopList.json'), JSON.stringify(obj, null, 2));
        console.log('\n完整数据 -> data_shopList.json');
      } else {
        console.log(JSON.stringify(obj, null, 2).slice(0, 4000));
      }
    }
  } catch (e) {
    console.error('[node] 请求失败:', e.message);
  } finally {
    cleanup();
    process.exit(0);
  }
}

main();
