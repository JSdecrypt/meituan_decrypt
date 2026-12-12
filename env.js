'use strict';

/**
 * 美团 H5 H5guard.js 补环境核心（Node + vm）
 * 目标：让 JSVMP 在沙箱里跑到 sign() 出口，产出 mtgsig
 */

const NODE_CRYPTO = require('crypto');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// 页面加载起始时间（模拟 performance.timing 基准）与高精度计时原点
const START = Date.now() - 3000;
const HR0 = process.hrtime.bigint();

// 采集项 [14]：真实浏览器 canvas 指纹（python dump_browser.py 生成 canvas_hash.txt）
let CANVAS_DATAURL = '';
try {
  const _ch = require('path').join(__dirname, 'canvas_hash.txt');
  if (require('fs').existsSync(_ch)) CANVAS_DATAURL = require('fs').readFileSync(_ch, 'utf8').trim();
} catch (e) {}

// 这些 key 在 window / document / navigator 上走 has -> false、get -> undefined
const AUTO_KEYS = new Set([
  'webdriver', '_Selenium_IDE_Recorder', 'callSelenium', '_selenium',
  '__webdriver_script_fn', '__driver_evaluate', '__webdriver_evaluate',
  '__selenium_evaluate', '__fxdriver_evaluate', '__driver_unwrapped',
  '__webdriver_unwrapped', '__selenium_unwrapped', '__fxdriver_unwrapped',
  '__webdriverFunc', 'domAutomation', 'domAutomationController',
  '__lastWatirAlert', '__lastWatirConfirm', '__lastWatirPrompt',
  'cd_frame_id_'
]);

// 覆盖用的 toString 函数本身也要是 native 的，这样 String(X.toString) 才等于 [native code]
const NATIVE_TOSTRING_VALUE = function toString() { return 'function toString() { [native code] }'; };
Object.defineProperty(NATIVE_TOSTRING_VALUE, 'toString', {
  configurable: true, value: NATIVE_TOSTRING_VALUE
});

// 大写构造函数：String(Window) === 'function Window() { [native code] }'
//             String(Window.toString) === 'function toString() { [native code] }'
function nativeFn(label, impl) {
  const f = impl || function () {};
  const ts = function toString() { return 'function ' + label + '() { [native code] }'; };
  Object.defineProperty(ts, 'toString', { configurable: true, value: NATIVE_TOSTRING_VALUE });
  Object.defineProperty(f, 'toString', { configurable: true, value: ts });
  return f;
}

// 实例对象：String(window) === '[object Window]'（真实浏览器行为）
function nativeObjectTag(label) {
  const ts = function toString() { return '[object ' + label + ']'; };
  Object.defineProperty(ts, 'toString', { configurable: true, value: NATIVE_TOSTRING_VALUE });
  return ts;
}

function createEnv(options) {
  options = options || {};
  const sink = options.onMissing || function () {};
  const missing = new Set();

  function miss(label, prop) {
    const key = label + '.' + prop;
    missing.add(key);
    sink(label, prop);
  }

  // 通用兜底 Proxy：缺失属性返回 undefined 并记录，自动化属性直接隐藏
  function wrap(base, label, extraLookup) {
    return new Proxy(base, {
      get(t, p, r) {
        if (typeof p !== 'string') return Reflect.get(t, p, r);
        const k = p;
        if (AUTO_KEYS.has(k)) return undefined;
        if (Reflect.has(t, p)) return Reflect.get(t, p, r);
        if (extraLookup) {
          const hit = extraLookup(p);
          if (hit && hit.found) return hit.value;
        }
        miss(label, k);
        return undefined;
      },
      has(t, p) {
        if (typeof p !== 'string') return Reflect.has(t, p);
        if (AUTO_KEYS.has(p)) return false;
        if (Reflect.has(t, p)) return true;
        if (extraLookup && extraLookup(p).found) return true;
        return false;
      },
      set(t, p, v) { t[p] = v; return true; },
      deleteProperty(t, p) { delete t[p]; return true; },
      ownKeys(t) { return Reflect.ownKeys(t); },
      getOwnPropertyDescriptor(t, p) { return Reflect.getOwnPropertyDescriptor(t, p); }
    });
  }

  const storageMaps = new WeakMap();
  function StorageImpl() {}
  Object.defineProperties(StorageImpl.prototype, {
    getItem: { value(k) { const m = storageMaps.get(this); return m && m.has(String(k)) ? m.get(String(k)) : null; }, enumerable: false },
    setItem: { value(k, v) { const m = storageMaps.get(this); if (m) m.set(String(k), String(v)); }, enumerable: false },
    removeItem: { value(k) { const m = storageMaps.get(this); if (m) m.delete(String(k)); }, enumerable: false },
    clear: { value() { const m = storageMaps.get(this); if (m) m.clear(); }, enumerable: false },
    key: { value(i) { const m = storageMaps.get(this); return m ? (Array.from(m.keys())[i] || null) : null; }, enumerable: false },
    length: { get() { const m = storageMaps.get(this); return m ? m.size : 0; }, enumerable: false }
  });

  function makeStorage(label) {
    const inst = new StorageImpl();
    const m = new Map();
    storageMaps.set(inst, m);
    return new Proxy(inst, {
      get(t, p, r) {
        if (typeof p !== 'string') return Reflect.get(t, p, r);
        if (Reflect.has(t, p)) {
          const v = Reflect.get(t, p, t);
          return typeof v === 'function' ? v.bind(t) : v;
        }
        if (m.has(p)) return m.get(p);
        return undefined;
      },
      set(t, p, v) {
        if (typeof p === 'string') m.set(p, String(v));
        return true;
      },
      deleteProperty(t, p) {
        if (typeof p === 'string') m.delete(p);
        return true;
      },
      has(t, p) {
        if (typeof p !== 'string') return Reflect.has(t, p);
        return m.has(p) || Reflect.has(t, p);
      },
      ownKeys() {
        return Array.from(m.keys());
      },
      getOwnPropertyDescriptor(t, p) {
        if (typeof p === 'string' && m.has(p)) {
          return { value: m.get(p), writable: true, enumerable: true, configurable: true };
        }
        return Reflect.getOwnPropertyDescriptor(t, p);
      }
    });
  }

  // 供 loadScript 使用的沙箱引用（createEnv 末尾赋值）
  let sandboxRef = null;

  // 真实加载 <script src>：拉取远程 JS 并在沙箱执行，完成后触发 onload
  const httpMod = require('http');
  const httpsMod = require('https');
  const vmMod = require('vm');
  const ENV_DEBUG = !!process.env.ENV_DEBUG;
  function dbgLog(...a) {
    if (ENV_DEBUG) process.stderr.write('[env] ' + a.map(String).join(' ') + '\n');
  }

  function loadScript(node) {
    try {
      if (!node || node.tagName !== 'SCRIPT') return;
      const src = node.src;
      if (!src) {
        // 内联脚本：直接执行 text 内容
        if (node.text) {
          try { vmMod.runInContext(String(node.text), sandboxRef); } catch (e) { dbgLog('inline script err:', e && e.stack ? e.stack : e); }
        }
        return;
      }
      let u;
      try { u = new URL(src); } catch (e) { return; }
      const mod = u.protocol === 'https:' ? httpsMod : httpMod;
      const req = mod.get({
        hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + (u.search || ''),
        headers: { 'User-Agent': UA, 'Referer': 'https://h5.waimai.meituan.com/' },
        timeout: 15000
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          dbgLog('loadScript', res.statusCode, src, 'len=' + body.length);
          let err = null;
          try {
            vmMod.runInContext(body, sandboxRef, { filename: u.pathname, timeout: 20000 });
          } catch (e) {
            err = e;
            dbgLog('loadScript exec err:', src, e && e.stack ? e.stack : e);
          }
          // 触发 onload / onerror（这是 gv(1)/gv(2) 的关键触发点）
          setTimeout(() => {
            try {
              if (err) {
                if (typeof node.onerror === 'function') node.onerror(err);
              } else {
                if (typeof node.onload === 'function') node.onload();
              }
            } catch (e) { dbgLog('loadScript cb err:', e && e.stack ? e.stack : e); }
          }, 0);
        });
      });
      req.on('error', e => {
        dbgLog('loadScript net err:', src, e);
        setTimeout(() => {
          try { if (typeof node.onerror === 'function') node.onerror(e); } catch (x) {}
        }, 0);
      });
      req.end();
    } catch (e) { dbgLog('loadScript outer err:', e); }
  }

  // 浏览器端 73 种已安装字体（browser_dump.json[3]）与 dw() 不支持的字符码位（browser_dump.json[26] -> "9edf7ffff8"）
  const BROWSER_FONTS = new Set([
    'Arial', 'Courier', 'Courier New', 'Georgia', 'Helvetica', 'Times', 'Times New Roman',
    'Trebuchet MS', 'Verdana', 'Microsoft JhengHei', 'Arial Black', 'Arial Narrow',
    'Comic Sans MS', 'Impact', 'Microsoft Sans Serif', 'Tahoma', 'Wingdings', 'Wingdings 2',
    'Wingdings 3', 'Microsoft YaHei', 'SimSun', 'Book Antiqua', 'Bookman Old Style',
    'Calibri', 'Cambria', 'Cambria Math', 'Century', 'Century Gothic', 'Consolas',
    'Lucida Console', 'Lucida Sans Unicode', 'Monotype Corsiva', 'MS Gothic', 'MS PGothic',
    'MS Reference Sans Serif', 'MS Sans Serif', 'MS Serif', 'Palatino Linotype',
    'Segoe Print', 'Segoe Script', 'Segoe UI', 'Segoe UI Light', 'Segoe UI Semibold',
    'Segoe UI Symbol', 'Bookshelf Symbol 7', 'Candara', 'Constantia', 'Corbel', 'Ebrima',
    'FangSong', 'Gabriola', 'KaiTi', 'Leelawadee', 'Malgun Gothic', 'Marlett',
    'Microsoft Himalaya', 'Microsoft New Tai Lue', 'Microsoft PhagsPa', 'Microsoft Tai Le',
    'Microsoft Uighur', 'Microsoft Yi Baiti', 'MingLiU_HKSCS-ExtB', 'MingLiU-ExtB',
    'Mongolian Baiti', 'MS Reference Specialty', 'MS UI Gothic', 'MT Extra', 'MV Boli',
    'NSimSun', 'PMingLiU-ExtB', 'SimHei', 'SimSun-ExtB', 'Sylfaen'
  ]);
  const DW_UNSUPPORTED_CPS = new Set([
    55295, 7077, // sentinel
    29986, 38991, 27721, 23383, 20206, 21517, 54620, 44544, 7070, 7060, 7082, 7059
  ]);

  function makeElement(tag) {
    const upperTag = String(tag).toUpperCase();
    let cw, ch, ow, oh;
    const el = {
      tagName: upperTag,
      nodeName: upperTag,
      nodeType: 1,
      id: '', className: '', innerHTML: '', outerHTML: '', textContent: '',
      get clientWidth() {
        if (cw !== undefined) return cw;
        if (upperTag === 'BODY') return 1440;
        const m = /&#(\d+)/.exec(String(this.innerHTML || ''));
        if (m) return DW_UNSUPPORTED_CPS.has(Number(m[1])) ? 16 : 24;
        return 0;
      },
      set clientWidth(v) { cw = v; },
      get clientHeight() {
        if (ch !== undefined) return ch;
        if (upperTag === 'BODY') return 900;
        const m = /&#(\d+)/.exec(String(this.innerHTML || ''));
        if (m) return 20;
        return 0;
      },
      set clientHeight(v) { ch = v; },
      get offsetWidth() {
        if (ow !== undefined) return ow;
        if (upperTag === 'BODY') return 1440;
        const ff = this.style && this.style.fontFamily;
        if (ff) {
          const m = /^\s*'([^']+)'/.exec(String(ff)) || /^\s*"([^"]+)"/.exec(String(ff));
          return m && BROWSER_FONTS.has(m[1]) ? 128 : 120;
        }
        return 0;
      },
      set offsetWidth(v) { ow = v; },
      get offsetHeight() {
        if (oh !== undefined) return oh;
        if (upperTag === 'BODY') return 900;
        const ff = this.style && this.style.fontFamily;
        if (ff) {
          const m = /^\s*'([^']+)'/.exec(String(ff)) || /^\s*"([^"]+)"/.exec(String(ff));
          return m && BROWSER_FONTS.has(m[1]) ? 22 : 20;
        }
        return 0;
      },
      set offsetHeight(v) { oh = v; },
      scrollWidth: 0, scrollHeight: 0,
      scrollTop: 0, scrollLeft: 0,
      src: '', text: '',
      style: wrap({}, 'style<' + tag + '>'),
      children: [], childNodes: [], attributes: {},
      appendChild(c) {
        this.children.push(c); this.childNodes.push(c);
        if (c && c.tagName === 'SCRIPT' && !scriptNodes.includes(c)) scriptNodes.push(c);
        loadScript(c);
        return c;
      },
      insertBefore(c) {
        this.children.push(c);
        if (c && c.tagName === 'SCRIPT' && !scriptNodes.includes(c)) scriptNodes.push(c);
        loadScript(c);
        return c;
      },
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; },
      setAttribute(k, v) { this.attributes[k] = v; if (k === 'src') this.src = String(v); },
      getAttribute(k) {
        if (this.attributes[k] !== undefined) return this.attributes[k];
        if (upperTag === 'SCRIPT' && k === 'src' && this.src) return this.src;
        return null;
      },
      removeAttribute(k) { delete this.attributes[k]; if (k === 'src') this.src = ''; },
      hasAttribute(k) { return this.attributes[k] !== undefined || (upperTag === 'SCRIPT' && k === 'src' && !!this.src); },
      getBoundingClientRect() { return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      canPlayType(mime) {
        const s = String(mime || '').toLowerCase();
        if (upperTag === 'AUDIO') {
          if (/ogg/.test(s)) return 'probably';
          if (/mpeg|mp3|wav|aac/.test(s)) return 'probably';
          if (/m4a|mp4/.test(s)) return 'maybe';
          return '';
        }
        if (upperTag === 'VIDEO') {
          if (/ogg|theora/.test(s)) return '';
          if (/mp4|h264|avc1|webm|vp8|vp9|mpeg/.test(s)) return 'probably';
          return '';
        }
        return '';
      },
      addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
      focus() {}, blur() {}, click() {},
      toString: nativeObjectTag('HTMLElement')
    };
    return wrap(el, 'element<' + tag + '>');
  }

  const scriptNodes = [];

  function makeCanvas() {
    const ops = [];
    const rec = (name, args) => { ops.push(name + '(' + Array.prototype.slice.call(args).join(',') + ')'); };
    const ctx2d = wrap({
      fillStyle: '#000000', strokeStyle: '#000000', font: '10px sans-serif',
      globalAlpha: 1, globalCompositeOperation: 'source-over', lineWidth: 1,
      textAlign: 'start', textBaseline: 'alphabetic',
      fillText() { rec('fillText', arguments); }, strokeText() { rec('strokeText', arguments); },
      fillRect() { rec('fillRect', arguments); }, strokeRect() { rec('strokeRect', arguments); },
      clearRect() { rec('clearRect', arguments); },
      beginPath() { rec('beginPath', arguments); }, closePath() { rec('closePath', arguments); },
      moveTo() { rec('moveTo', arguments); }, lineTo() { rec('lineTo', arguments); },
      arc() { rec('arc', arguments); }, arcTo() { rec('arcTo', arguments); },
      quadraticCurveTo() { rec('quadraticCurveTo', arguments); }, bezierCurveTo() { rec('bezierCurveTo', arguments); },
      rect() { rec('rect', arguments); }, fill() { rec('fill', arguments); }, stroke() { rec('stroke', arguments); }, clip() { rec('clip', arguments); },
      save() { rec('save', arguments); }, restore() { rec('restore', arguments); },
      translate() { rec('translate', arguments); }, rotate() { rec('rotate', arguments); }, scale() { rec('scale', arguments); }, transform() { rec('transform', arguments); },
      setTransform() { rec('setTransform', arguments); }, resetTransform() { rec('resetTransform', arguments); }, drawImage() { rec('drawImage', arguments); },
      createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
      getImageData(x, y, w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
      putImageData() { rec('putImageData', arguments); },
      measureText(s) { return { width: String(s).length * 6, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 }; },
      createLinearGradient() { return { addColorStop() {} }; },
      createRadialGradient() { return { addColorStop() {} }; },
      createPattern() { return {}; },
      isPointInPath() { return false; },
      toString: nativeObjectTag('CanvasRenderingContext2D')
    }, 'ctx2d');

    const gl = wrap({
      VENDOR: 0x1F00, RENDERER: 0x1F01, VERSION: 0x1F02, SHADING_LANGUAGE_VERSION: 0x8B8C,
      UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246,
      MAX_TEXTURE_SIZE: 0x0D33, MAX_RENDERBUFFER_SIZE: 0x84E8,
      drawingBufferWidth: 30, drawingBufferHeight: 30,
      getExtension(name) {
        if (name === 'WEBGL_debug_renderer_info') {
          return { UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246 };
        }
        return wrap({}, 'glExt<' + name + '>');
      },
      getSupportedExtensions() { return ['WEBGL_debug_renderer_info']; },
      getParameter(p) {
        switch (p) {
          case 0x1F00: return 'WebKit';
          case 0x1F01: return 'WebKit WebGL';
          case 0x1F02: return 'WebGL 1.0 (OpenGL ES 2.0 Chromium)';
          case 0x8B8C: return 'WebGL GLSL ES 1.0';
          case 0x9245: return 'Google Inc. (Google)';
          case 0x9246: return 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';
          case 0x0D33: return 16384;
          case 0x84E8: return 16384;
          default: return 0;
        }
      },
      createShader() { return {}; }, shaderSource() {}, compileShader() {},
      getShaderParameter() { return true; }, getShaderInfoLog() { return ''; },
      createProgram() { return {}; }, attachShader() {}, linkProgram() {},
      getProgramParameter() { return true; }, getProgramInfoLog() { return ''; },
      useProgram() {}, deleteShader() {}, deleteProgram() {},
      createBuffer() { return {}; }, bindBuffer() {}, bufferData() {}, deleteBuffer() {},
      createTexture() { return {}; }, bindTexture() {}, texImage2D() {}, texParameteri() {},
      viewport() {}, clearColor() {}, clear() {}, enable() {}, disable() {},
      getContextAttributes() { return { alpha: true, antialias: true, depth: true, stencil: false, premultipliedAlpha: true, preserveDrawingBuffer: false }; },
      isContextLost() { return false; },
      toString: nativeObjectTag('WebGLRenderingContext')
    }, 'webgl');

    return wrap({
      __ops: ops,
      width: 30, height: 30, clientWidth: 30, clientHeight: 30,
      style: wrap({}, 'canvasStyle'),
      getContext(type) {
        const t = String(type);
        if (t === '2d') return ctx2d;
        if (t === 'webgl' || t === 'experimental-webgl') return gl;
        return null;
      },
      toDataURL() {
        // 采集项 [14]：真实浏览器的 canvas 指纹（从 browser_dump.json 固化）
        if (!CANVAS_DATAURL) return 'data:image/png;base64,';
        return CANVAS_DATAURL;
      },
      toBlob(cb) { cb && cb(null); },
      addEventListener() {}, removeEventListener() {},
      getBoundingClientRect() { return { x: 0, y: 0, width: 30, height: 30, top: 0, left: 0, right: 30, bottom: 30 }; },
      toString: nativeObjectTag('HTMLCanvasElement')
    }, 'canvas');
  }

  const htmlEl = makeElement('html');
  const bodyEl = makeElement('body');
  const headEl = makeElement('head');
  bodyEl.clientWidth = 1440; bodyEl.clientHeight = 900;
  bodyEl.offsetWidth = 1440; bodyEl.offsetHeight = 900;
  htmlEl.appendChild(headEl); htmlEl.appendChild(bodyEl);

  // 初始化页面默认 H5guard <script> 节点（供 n2/n15 及 getElementsByTagName('script')[0].parentNode 使用）
  const initialScriptHolder = makeElement('script');
  initialScriptHolder.src = 'https://s3plus.meituan.net/v1/mss_73c173222e3640a9a3501c784003a2bc/h5guard/H5guard.js';
  initialScriptHolder.parentNode = headEl;
  scriptNodes.push(initialScriptHolder);

  const cookieJar = new Map([['wm_uuid', 'demo-device-id'], ['Hm_lvt_demo', '1']]);
  const COOKIE_ATTRS = new Set(['domain', 'path', 'expires', 'max-age', 'samesite', 'secure', 'httponly']);

  const document = wrap({
    get cookie() {
      return Array.from(cookieJar.entries()).map(([k, v]) => k + '=' + v).join('; ');
    },
    set cookie(str) {
      String(str || '').split(';').forEach(part => {
        const seg = part.trim();
        if (!seg) return;
        const eq = seg.indexOf('=');
        if (eq <= 0) return;
        const name = seg.slice(0, eq).trim();
        if (COOKIE_ATTRS.has(name.toLowerCase())) return;
        cookieJar.set(name, seg.slice(eq + 1).trim());
      });
    },
    referrer: '', title: '美团外卖', readyState: 'complete',
    hidden: false, msHidden: false, webkitHidden: false, visibilityState: 'visible',
    characterSet: 'UTF-8', charset: 'UTF-8', contentType: 'text/html',
    compatMode: 'CSS1Compat',
    documentElement: htmlEl, body: bodyEl, head: headEl,
    get scripts() { return scriptNodes.slice(); },
    createElement(tag) { return String(tag).toLowerCase() === 'canvas' ? makeCanvas() : makeElement(tag); },
    createElementNS(ns, tag) { return this.createElement(tag); },
    createTextNode(t) { return wrap({ nodeValue: t, textContent: t, nodeType: 3 }, 'textNode'); },
    createDocumentFragment() { return makeElement('fragment'); },
    createEvent(type) {
      return {
        type: String(type || '').toLowerCase(),
        data: undefined, origin: '', source: null,
        initEvent(t) { this.type = String(t); },
        initMessageEvent(t, b, c, d, o, l, s) { this.type = String(t); this.data = d; this.origin = o; this.source = s; }
      };
    },
    getElementById(id) {
      const target = String(id);
      if (!target) return null;
      const walk = node => {
        if (!node) return null;
        if (node.id !== '' && node.id !== undefined && String(node.id) === target) return node;
        const ch = node.children || [];
        for (let i = 0; i < ch.length; i++) {
          const hit = walk(ch[i]);
          if (hit) return hit;
        }
        return null;
      };
      return walk(htmlEl);
    },
    getElementsByTagName(tag) {
      const t = String(tag).toLowerCase();
      if (t === 'script') {
        return scriptNodes.slice();
      }
      if (t === 'body') return [bodyEl];
      if (t === 'head') return [headEl];
      if (t === 'html') return [htmlEl];
      const out = [];
      const upper = t.toUpperCase();
      const walk = node => {
        if (!node) return;
        if (node.tagName === upper) out.push(node);
        const ch = node.children || [];
        for (let i = 0; i < ch.length; i++) walk(ch[i]);
      };
      walk(htmlEl);
      return out;
    },
    getElementsByClassName() { return []; },
    getElementsByName() { return []; },
    querySelector(sel) {
      if (/url_set_id/.test(String(sel))) return wrap({ content: '0', name: 'url_set_id' }, 'meta');
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    write() {}, writeln() {}, open() {}, close() {},
    hasFocus() { return true; },
    toString: nativeObjectTag('Document')
  }, 'document');

  const navBase = {
    userAgent: UA,
    appVersion: UA.slice(UA.indexOf(')') + 2),
    platform: 'Win32', vendor: 'Google Inc.', vendorSub: '',
    appCodeName: 'Mozilla', appName: 'Netscape', product: 'Gecko', productSub: '20030107',
    language: 'zh-CN', languages: ['zh-CN'],
    hardwareConcurrency: 28, deviceMemory: 32, maxTouchPoints: 10,
    pdfViewerEnabled: false,
    cookieEnabled: true, onLine: true, doNotTrack: null,
    vibrate() { return false; },
    connection: {},
    geolocation: { getCurrentPosition() {}, watchPosition() {}, clearWatch() {} },
    mediaCapabilities: { decodingInfo() { return Promise.resolve({ supported: true }); } },
    userActivation: { hasBeenActive: false, isActive: false },
    mediaSession: {}, clipboard: {}, credentials: {}, keyboard: {}, locks: {},
    serviceWorker: {}, storage: {}, presentation: {}, bluetooth: {}, usb: {},
    requestMediaKeySystemAccess() { return Promise.reject(new Error('not supported')); },
    registerProtocolHandler() {},
    // plugins / mimeTypes 原型链名需分别为 PluginArray / MimeTypeArray（采集项 10/35）
    plugins: (function () {
      function PluginArray() {}
      PluginArray.prototype.item = function () { return null; };
      PluginArray.prototype.namedItem = function () { return null; };
      PluginArray.prototype.refresh = function () {};
      const arr = new PluginArray();
      Object.defineProperty(arr, 'length', { value: 0 });
      return arr;
    })(), mimeTypes: (function () {
      function MimeTypeArray() {}
      MimeTypeArray.prototype.item = function () { return null; };
      MimeTypeArray.prototype.namedItem = function () { return null; };
      const arr = new MimeTypeArray();
      Object.defineProperty(arr, 'length', { value: 0 });
      return arr;
    })(),
    // 采集项 [73] navigator.userAgentData
    userAgentData: {
      brands: [
        { brand: 'Chromium', version: '148' },
        { brand: 'HeadlessChrome', version: '148' },
        { brand: 'Not/A)Brand', version: '99' }
      ],
      mobile: false,
      platform: 'Windows',
      getHighEntropyValues() {
        return Promise.resolve({
          architecture: 'x86',
          bitness: '64',
          brands: [
            { brand: 'Chromium', version: '148' },
            { brand: 'HeadlessChrome', version: '148' },
            { brand: 'Not/A)Brand', version: '99' }
          ],
          mobile: false,
          model: '',
          platform: 'Windows',
          platformVersion: '10.0',
          uaFullVersion: '148.0.7778.96'
        });
      }
    },
    sendBeacon(url, data) {
      try {
        const u = new URL(String(url), location.href);
        const mod = u.protocol === 'https:' ? httpsMod : httpMod;
        let ct = 'text/plain;charset=UTF-8';
        let payload = '';
        if (data != null) {
          if (typeof data === 'string') payload = data;
          else if (data instanceof Blob) {
            if (data.type) ct = data.type;
            payload = (data._parts || []).map(String).join('');
          } else {
            payload = String(data);
          }
        }
        const req = mod.request({
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: u.pathname + (u.search || ''),
          method: 'POST',
          headers: {
            'User-Agent': UA,
            'Content-Type': ct,
            'Content-Length': Buffer.byteLength(payload)
          },
          timeout: 5000
        }, res => { res.resume(); });
        req.on('error', () => {});
        if (payload) req.write(payload);
        req.end();
        return true;
      } catch (e) {
        return false;
      }
    },
    // 采集项 24: mediaDevices / getUserMedia
    mediaDevices: { getUserMedia() { return Promise.resolve({}); }, enumerateDevices() { return Promise.resolve([]); } },
    getUserMedia() { return Promise.resolve({}); },
    javaEnabled: nativeFn('javaEnabled', function () { return false; }),
    getBattery() { return Promise.resolve({ charging: true, chargingTime: 0, dischargingTime: Infinity, level: 1 }); },
    permissions: { query() { return Promise.resolve({ state: 'prompt' }); } },
    toString: nativeObjectTag('Navigator')
  };
  const navigator = wrap(navBase, 'navigator');
  Object.defineProperty(navigator, Symbol.toStringTag, {
    value: 'Navigator', writable: false, enumerable: false, configurable: false
  });

  const screen = wrap({
    width: 1440, height: 900, availWidth: 1440, availHeight: 900,
    colorDepth: 24, pixelDepth: 24,
    orientation: { type: 'landscape-primary', angle: 0 },
    toString: nativeObjectTag('Screen')
  }, 'screen');

  const location = wrap({
    href: 'https://h5.waimai.meituan.com/waimai/mindex/home',
    protocol: 'https:', host: 'h5.waimai.meituan.com',
    hostname: 'h5.waimai.meituan.com', port: '',
    pathname: '/waimai/mindex/home', search: '', hash: '',
    origin: 'https://h5.waimai.meituan.com',
    replace() {}, assign() {}, reload() {},
    toString() { return 'https://h5.waimai.meituan.com/waimai/mindex/home'; }
  }, 'location');

  // 可被脚本 hook/实例化的网络相关类（原型方法齐全）
  function makeXHR() {
    const http = require('http');
    const https = require('https');
    const { URL } = require('url');

    function XMLHttpRequest() {
      this.readyState = 0;
      this.status = 0;
      this.statusText = '';
      this.responseText = '';
      this.response = '';
      this.responseType = '';
      this.withCredentials = false;
      this.timeout = 0;
      this.headers = {};
      this._method = 'GET';
      this._url = '';
      this.onreadystatechange = null;
      this.onload = null;
      this.onerror = null;
      this.ontimeout = null;
      this._aborted = false;
    }

    XMLHttpRequest.prototype.open = function (method, url) {
      this._method = String(method || 'GET').toUpperCase();
      this._url = String(url || '');
      this.readyState = 1;
      if (typeof this.onreadystatechange === 'function') {
        try { this.onreadystatechange(); } catch (e) {}
      }
    };
    XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
      this.headers[String(k)] = String(v);
    };

    // 真实发出请求：这是让 cT=[1,elapsed] 能写入的关键
    XMLHttpRequest.prototype.send = function (body) {
      const self = this;
      const startTs = Date.now();
      let u;
      try { u = new URL(self._url); } catch (e) {
        self.readyState = 4; self.status = 0;
        if (typeof self.onreadystatechange === 'function') { try { self.onreadystatechange(); } catch (x) {} }
        if (typeof self.onerror === 'function') { try { self.onerror(); } catch (x) {} }
        return;
      }
      const mod = u.protocol === 'https:' ? https : http;
      const payload = body == null ? null : (typeof body === 'string' ? body : String(body));
      const hdrs = Object.assign({}, self.headers);
      if (payload != null && !Object.keys(hdrs).some(h => h.toLowerCase() === 'content-type')) {
        hdrs['Content-Type'] = 'text/plain;charset=UTF-8';
      }
      if (payload != null && !Object.keys(hdrs).some(h => h.toLowerCase() === 'content-length')) {
        hdrs['Content-Length'] = Buffer.byteLength(payload);
      }
      const req = mod.request({
        protocol: u.protocol, hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + (u.search || ''),
        method: self._method, headers: hdrs, timeout: self.timeout || 20000
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          if (self._aborted) return;
          const text = Buffer.concat(chunks).toString('utf8');
          self.status = res.statusCode;
          self.statusText = res.statusMessage || '';
          self.responseText = text;
          self.response = text;
          self._headers = res.headers;
          self.readyState = 4;
          if (typeof self.onreadystatechange === 'function') {
            try { self.onreadystatechange(); } catch (e) {}
          }
          if (typeof self.onload === 'function') {
            try { self.onload(); } catch (e) {}
          }
        });
      });
      req.on('error', () => {
        if (self._aborted) return;
        self.status = 0; self.readyState = 4;
        if (typeof self.onreadystatechange === 'function') { try { self.onreadystatechange(); } catch (e) {} }
        if (typeof self.onerror === 'function') { try { self.onerror(); } catch (e) {} }
      });
      req.on('timeout', () => {
        req.destroy();
        if (typeof self.ontimeout === 'function') { try { self.ontimeout(); } catch (e) {} }
      });
      if (payload != null) req.write(payload);
      req.end();
    };
    XMLHttpRequest.prototype.abort = function () {
      this._aborted = true;
      this.readyState = 0;
    };
    XMLHttpRequest.prototype.getAllResponseHeaders = function () {
      const h = this._headers || {};
      return Object.keys(h).map(k => k + ': ' + h[k]).join('\r\n');
    };
    XMLHttpRequest.prototype.getResponseHeader = function (k) {
      const h = this._headers || {};
      const lower = String(k).toLowerCase();
      for (const key in h) if (key.toLowerCase() === lower) return h[key];
      return null;
    };
    XMLHttpRequest.prototype.overrideMimeType = function () {};
    return nativeFn('XMLHttpRequest', XMLHttpRequest);
  }

  function makeHeaders() {
    function Headers(init) {
      this._m = {};
      if (init) {
        if (init instanceof Headers) {
          const that = this;
          init.forEach(function (v, k) { that._m[k] = v; });
        } else if (typeof init.forEach === 'function') {
          const that = this;
          init.forEach(function (v, k) { that._m[k] = v; });
        } else {
          for (const k in init) this._m[k] = init[k];
        }
      }
    }
    Headers.prototype.append = function (k, v) { this._m[k] = String(v); };
    Headers.prototype.set = function (k, v) { this._m[k] = String(v); };
    Headers.prototype.get = function (k) { return this._m[k] === undefined ? null : this._m[k]; };
    Headers.prototype.has = function (k) { return this._m[k] !== undefined; };
    Headers.prototype.delete = function (k) { delete this._m[k]; };
    Headers.prototype.forEach = function (cb) { for (const k in this._m) cb(this._m[k], k, this); };
    Headers.prototype.keys = function () { return Object.keys(this._m); };
    Headers.prototype.values = function () { return Object.values(this._m); };
    Headers.prototype.entries = function () { return Object.entries(this._m); };
    return nativeFn('Headers', Headers);
  }

  function makeRequest() {
    function Request(url, init) {
      init = init || {};
      this.url = String(url);
      this.method = init.method || 'GET';
      this.headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers || {});
      this.mode = init.mode || 'cors';
      this.credentials = init.credentials || 'same-origin';
      this.cache = init.cache || 'default';
      this.redirect = init.redirect || 'follow';
      this.referrer = init.referrer || '';
      this._body = init.body;
    }
    Request.prototype.clone = function () { return new Request(this.url, {}); };
    return nativeFn('Request', Request);
  }

  function makeResponse() {
    function Response(body, init) {
      init = init || {};
      this._body = body;
      this.status = init.status || 200;
      this.ok = this.status >= 200 && this.status < 300;
      this.statusText = init.statusText || '';
      this.headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers || {});
      this.redirected = !!init.redirected;
      this.type = init.type || 'basic';
      this.url = init.url || '';
    }
    Response.prototype.clone = function () { return new Response(this._body, { status: this.status, statusText: this.statusText, headers: this.headers, url: this.url }); };
    Response.prototype.text = function () { return Promise.resolve(String(this._body == null ? '' : this._body)); };
    Response.prototype.json = function () { return Promise.resolve(JSON.parse(String(this._body || '{}'))); };
    Response.prototype.arrayBuffer = function () {
      const buf = Buffer.from(String(this._body == null ? '' : this._body), 'utf8');
      return Promise.resolve(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    };
    return nativeFn('Response', Response);
  }

  function makeFetch() {
    return nativeFn('fetch', function fetch(input, init) {
      return new Promise((resolve, reject) => {
        try {
          const isReq = input instanceof Request;
          const rawUrl = isReq ? input.url : String(input);
          const u = new URL(rawUrl, location.href);
          const opt = init || {};
          const method = String(opt.method || (isReq ? input.method : 'GET')).toUpperCase();
          const hdrObj = {};
          const srcHdrs = opt.headers || (isReq ? input.headers : null);
          if (srcHdrs) {
            if (typeof srcHdrs.forEach === 'function') {
              srcHdrs.forEach((v, k) => { hdrObj[String(k)] = String(v); });
            } else {
              for (const k in srcHdrs) hdrObj[String(k)] = String(srcHdrs[k]);
            }
          }
          const body = opt.body !== undefined ? opt.body : (isReq ? input._body : null);
          const payload = body == null ? null : (typeof body === 'string' ? body : String(body));
          if (payload != null && !Object.keys(hdrObj).some(h => h.toLowerCase() === 'content-length')) {
            hdrObj['Content-Length'] = Buffer.byteLength(payload);
          }
          const mod = u.protocol === 'https:' ? httpsMod : httpMod;
          const req = mod.request({
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + (u.search || ''),
            method,
            headers: hdrObj,
            timeout: 20000
          }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              resolve(new Response(text, {
                status: res.statusCode,
                statusText: res.statusMessage || '',
                headers: res.headers,
                url: u.href
              }));
            });
          });
          req.on('error', reject);
          req.on('timeout', () => { req.destroy(); reject(new Error('fetch timeout')); });
          if (payload != null) req.write(payload);
          req.end();
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  function makeOfflineAudioContext() {
    function makeParam(val) {
      return { value: val, setValueAtTime() {} };
    }
    function OfflineAudioContext(channels, length, sampleRate) {
      this.length = length || 44100;
      this.sampleRate = sampleRate || 44100;
      this.currentTime = 0;
      this.destination = {};
      this.oncomplete = null;
    }
    OfflineAudioContext.prototype.createOscillator = function () {
      return {
        type: 'sine',
        frequency: makeParam(440),
        connect() {},
        start() {},
        disconnect() {}
      };
    };
    OfflineAudioContext.prototype.createDynamicsCompressor = function () {
      return {
        threshold: makeParam(-24),
        knee: makeParam(30),
        ratio: makeParam(12),
        reduction: makeParam(0),
        attack: makeParam(0.003),
        release: makeParam(0.25),
        connect() {},
        disconnect() {}
      };
    };
    OfflineAudioContext.prototype.startRendering = function () {
      const self = this;
      const len = Math.max(5000, self.length || 5000);
      const buf = new Float32Array(len);
      for (let i = 4500; i < 5000; i++) {
        buf[i] = 0.24808695;
      }
      // 精确对齐 browser_cd_net.json k35 = "124.04347527516074"
      let sum = 0;
      for (let i = 4500; i < 4999; i++) sum += buf[i];
      buf[4999] = 124.04347527516074 - sum;
      const renderedBuffer = {
        length: len,
        sampleRate: self.sampleRate,
        numberOfChannels: 1,
        getChannelData() { return buf; }
      };
      return new Promise(resolve => {
        setTimeout(() => {
          try {
            if (typeof self.oncomplete === 'function') {
              self.oncomplete({ renderedBuffer });
            }
          } catch (e) {}
          resolve(renderedBuffer);
        }, 5);
      });
    };
    return nativeFn('OfflineAudioContext', OfflineAudioContext);
  }

  function makeRTCPeerConnection() {
    function RTCPeerConnection(cfg) {
      this._cfg = cfg || {};
      this.signalingState = 'stable';
      this.iceConnectionState = 'new';
      this.onicecandidate = null;
      this.oniceconnectionstatechange = null;
    }
    RTCPeerConnection.prototype.createDataChannel = function () { return {}; };
    RTCPeerConnection.prototype.createOffer = function (okCb) {
      const desc = { type: 'offer', sdp: 'v=0\r\no=- 0 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' };
      if (typeof okCb === 'function') {
        setTimeout(() => okCb(desc), 0);
        return;
      }
      return Promise.resolve(desc);
    };
    RTCPeerConnection.prototype.setLocalDescription = function (desc) {
      this.localDescription = desc;
      const self = this;
      setTimeout(() => {
        if (self.signalingState === 'closed') return;
        if (typeof self.onicecandidate === 'function') {
          try {
            self.onicecandidate({
              candidate: {
                candidate: 'candidate:2674226712 1 udp 2113937151 a1b2c3d4-e5f6-4789-abcd-ef0123456789.local 54321 typ host generation 0 ufrag abcd network-cost 999',
                sdpMid: '0',
                sdpMLineIndex: 0
              }
            });
          } catch (e) {}
        }
        setTimeout(() => {
          if (self.signalingState === 'closed') return;
          if (typeof self.onicecandidate === 'function') {
            try { self.onicecandidate({ candidate: null }); } catch (e) {}
          }
        }, 5);
      }, 5);
      return Promise.resolve();
    };
    RTCPeerConnection.prototype.close = function () {
      this.signalingState = 'closed';
      this.iceConnectionState = 'closed';
    };
    return nativeFn('RTCPeerConnection', RTCPeerConnection);
  }

  function makeURLSearchParams() {
    function URLSearchParams(s) {
      this._m = {};
      if (s) {
        String(s).replace(/^\?/, '').split('&').forEach(function (kv) {
          if (!kv) return;
          const i = kv.indexOf('=');
          const k = decodeURIComponent(i < 0 ? kv : kv.slice(0, i));
          const v = decodeURIComponent(i < 0 ? '' : kv.slice(i + 1));
          this._m[k] = v;
        }, this);
      }
    }
    URLSearchParams.prototype.get = function (k) { return this._m[k] === undefined ? null : this._m[k]; };
    URLSearchParams.prototype.set = function (k, v) { this._m[k] = String(v); };
    URLSearchParams.prototype.has = function (k) { return this._m[k] !== undefined; };
    URLSearchParams.prototype.append = function (k, v) { this._m[k] = String(v); };
    URLSearchParams.prototype.toString = function () {
      return Object.keys(this._m).map(function (k) {
        return encodeURIComponent(k) + '=' + encodeURIComponent(this._m[k]);
      }, this).join('&');
    };
    return nativeFn('URLSearchParams', URLSearchParams);
  }

  function makeBlob() {
    function Blob(parts) { this._parts = parts || []; this.size = 0; this.type = ''; }
    Blob.prototype.arrayBuffer = function () { return Promise.resolve(new ArrayBuffer(0)); };
    Blob.prototype.text = function () { return Promise.resolve(''); };
    return nativeFn('Blob', Blob);
  }

  function makeFormData() {
    function FormData() { this._m = {}; }
    FormData.prototype.append = function (k, v) { this._m[k] = v; };
    FormData.prototype.set = function (k, v) { this._m[k] = v; };
    FormData.prototype.get = function (k) { return this._m[k]; };
    FormData.prototype.has = function (k) { return this._m[k] !== undefined; };
    return nativeFn('FormData', FormData);
  }

  const XMLHttpRequest = makeXHR();
  const Headers = makeHeaders();
  const Request = makeRequest();
  const Response = makeResponse();
  const fetch = makeFetch();
  const OfflineAudioContext = makeOfflineAudioContext();
  const RTCPeerConnection = makeRTCPeerConnection();
  const URLSearchParams = makeURLSearchParams();
  const Blob = makeBlob();
  const FormData = makeFormData();

  const Window = nativeFn('Window');
  const Navigator = nativeFn('Navigator');
  Object.setPrototypeOf(navBase, Navigator.prototype);
  const Document = nativeFn('Document');
  const HTMLElement = nativeFn('HTMLElement');
  const HTMLCanvasElement = nativeFn('HTMLCanvasElement');
  const MediaSource = nativeFn('MediaSource');
  MediaSource.isTypeSupported = nativeFn('isTypeSupported', function () { return true; });
  const MediaRecorder = nativeFn('MediaRecorder');
  MediaRecorder.isTypeSupported = nativeFn('isTypeSupported', function (t) { return !/audio\/mpeg/i.test(String(t)); });
  const HTMLVideoElement = nativeFn('HTMLVideoElement');
  const HTMLAudioElement = nativeFn('HTMLAudioElement');
  const AudioContext = nativeFn('AudioContext', OfflineAudioContext);
  const Notification = nativeFn('Notification');
  Notification.permission = 'default';

  const idbDatabases = new Map();
  function makeIndexedDB() {
    function getDb(name) {
      let stores = idbDatabases.get(name);
      if (!stores) {
        stores = new Map();
        idbDatabases.set(name, stores);
      }
      return {
        name,
        objectStoreNames: {
          contains(s) { return stores.has(s); }
        },
        createObjectStore(s) {
          if (!stores.has(s)) stores.set(s, new Map());
          return {};
        },
        transaction(s) {
          if (!stores.has(s)) stores.set(s, new Map());
          const storeMap = stores.get(s);
          return {
            objectStore() {
              return {
                get(key) {
                  const req = { result: undefined, error: null, onsuccess: null, onerror: null };
                  setTimeout(() => {
                    req.result = storeMap.has(key) ? storeMap.get(key) : undefined;
                    if (typeof req.onsuccess === 'function') {
                      try { req.onsuccess({ target: req }); } catch (e) {}
                    }
                  }, 0);
                  return req;
                },
                put(val, key) {
                  const req = { result: key, error: null, onsuccess: null, onerror: null };
                  setTimeout(() => {
                    storeMap.set(key, val);
                    if (typeof req.onsuccess === 'function') {
                      try { req.onsuccess({ target: req }); } catch (e) {}
                    }
                  }, 0);
                  return req;
                },
                add(val, key) { return this.put(val, key); }
              };
            }
          };
        }
      };
    }
    return wrap({
      open(name) {
        const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
        setTimeout(() => {
          const existed = idbDatabases.has(name);
          const db = getDb(name);
          req.result = db;
          if (!existed && typeof req.onupgradeneeded === 'function') {
            try { req.onupgradeneeded({ target: req }); } catch (e) {}
          }
          if (typeof req.onsuccess === 'function') {
            try { req.onsuccess({ target: req }); } catch (e) {}
          }
        }, 0);
        return req;
      }
    }, 'indexedDB');
  }
  const HTMLDivElement = nativeFn('HTMLDivElement');
  const HTMLSpanElement = nativeFn('HTMLSpanElement');
  const HTMLIFrameElement = nativeFn('HTMLIFrameElement');
  const Image = nativeFn('Image');
  const Event = nativeFn('Event');
  const CustomEvent = nativeFn('CustomEvent');
  const Storage = nativeFn('Storage');
  const Screen = nativeFn('Screen');
  const Location = nativeFn('Location');
  const WebGLRenderingContext = nativeFn('WebGLRenderingContext');
  const CanvasRenderingContext2D = nativeFn('CanvasRenderingContext2D');

  // JS 内置对象名集合：不把宿主域 BUILTINS 覆盖到 sandbox，避免 Function("return this")() 落回宿主 global；
  // 访问 window.<builtin> 时懒委托到 VM 上下文自身的内建对象。
  const BUILTINS = {
    Object, Function, Array, String, Boolean, Number, BigInt, Symbol,
    Math, JSON, Date, RegExp, Error, TypeError, RangeError, ReferenceError,
    SyntaxError, EvalError, URIError, Promise, Map, Set, WeakMap, WeakSet,
    Proxy, Reflect, Int8Array, Uint8Array, Uint8ClampedArray, Int16Array,
    Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array,
    BigInt64Array, BigUint64Array, ArrayBuffer, SharedArrayBuffer, DataView,
    Intl, encodeURI, decodeURI, encodeURIComponent, decodeURIComponent,
    isNaN, isFinite, parseFloat, parseInt, eval, NaN, Infinity, undefined
  };
  const BUILTIN_NAMES = new Set(Object.keys(BUILTINS));
  let vmGlobalCache = null;
  function lookupBuiltin(prop) {
    if (!BUILTIN_NAMES.has(prop)) return { found: false, value: undefined };
    if (!vmGlobalCache && sandboxRef && vmMod.isContext(sandboxRef)) {
      try { vmGlobalCache = vmMod.runInContext('this', sandboxRef); } catch (e) {}
    }
    const src = vmGlobalCache || BUILTINS;
    return { found: true, value: src[prop] };
  }

  const winListeners = new Map();

  const windowBase = {
    Window, Navigator, Document, HTMLElement, HTMLCanvasElement,
    HTMLDivElement, HTMLSpanElement, HTMLIFrameElement, HTMLVideoElement, HTMLAudioElement,
    XMLHttpRequest, Headers, Request, Response, fetch, URLSearchParams, Blob, FormData,
    OfflineAudioContext, webkitOfflineAudioContext: OfflineAudioContext,
    AudioContext, webkitAudioContext: AudioContext,
    MediaSource, MediaRecorder, Notification,
    CSS: { supports: nativeFn('supports', () => true) },
    RTCPeerConnection, webkitRTCPeerConnection: RTCPeerConnection,
    Image, Event, CustomEvent, Storage, Screen, Location,
    WebGLRenderingContext, CanvasRenderingContext2D,
    document, navigator, location, screen,
    history: wrap({
      length: 2,
      state: null,
      scrollRestoration: 'auto',
      back() {},
      forward() {},
      go() {},
      pushState(s) { this.state = s; },
      replaceState(s) { this.state = s; },
      toString: nativeObjectTag('History')
    }, 'history'),
    localStorage: makeStorage('localStorage'),
    sessionStorage: makeStorage('sessionStorage'),
    innerWidth: 1440, innerHeight: 900, outerWidth: 1440, outerHeight: 900,
    screenX: 0, screenY: 0, screenLeft: 0, screenTop: 0,
    pageXOffset: 0, pageYOffset: 0, scrollX: 0, scrollY: 0,
    devicePixelRatio: 1,
    visualViewport: { width: 1440, height: 900, scale: 1 },
    clientInformation: navigator,
    opener: null, closed: false,
    origin: 'https://h5.waimai.meituan.com',
    external: {}, styleMedia: {}, isSecureContext: true,
    locationbar: { visible: true }, menubar: { visible: true },
    personalbar: { visible: true }, scrollbars: { visible: true },
    statusbar: { visible: true }, toolbar: { visible: true },
    caches: {},
    customElements: { define() {}, get() {} },
    speechSynthesis: {
      getVoices() {
        return [
          { voiceURI: 'Microsoft Huihui - Chinese (Simplified, PRC)', name: 'Microsoft Huihui - Chinese (Simplified, PRC)', lang: 'zh-CN', localService: true, default: true },
          { voiceURI: 'Microsoft Yaoyao - Chinese (Simplified, PRC)', name: 'Microsoft Yaoyao - Chinese (Simplified, PRC)', lang: 'zh-CN', localService: true, default: false },
          { voiceURI: 'Microsoft Kangkang - Chinese (Simplified, PRC)', name: 'Microsoft Kangkang - Chinese (Simplified, PRC)', lang: 'zh-CN', localService: true, default: false },
          { voiceURI: 'Microsoft Zira - English (United States)', name: 'Microsoft Zira - English (United States)', lang: 'en-US', localService: true, default: false }
        ];
      }
    },
    trustedTypes: {},
    stop() {}, moveTo() {}, moveBy() {}, resizeTo() {}, resizeBy() {},
    scroll() {}, scrollBy() {}, find() { return false; }, getSelection() { return null; },
    captureEvents() {}, releaseEvents() {},
    queueMicrotask(fn) { Promise.resolve().then(fn); },
    requestIdleCallback(cb) { return setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 0); },
    cancelIdleCallback(id) { clearTimeout(id); },
    createImageBitmap() { return Promise.resolve({}); },
    indexedDB: makeIndexedDB(),
    // 采集项 [19]: matchMedia("(color-gamut: srgb)") / [35]: orientation / forced-colors
    matchMedia(q) {
      const s = String(q);
      const matches = /color-gamut:\s*srgb|orientation:\s*landscape|forced-colors:\s*none/.test(s);
      return wrap({
        matches, media: s, onchange: null,
        addListener() {}, removeListener() {},
        addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; }
      }, 'mediaQuery');
    },
    length: 0,
    atob: nativeFn('atob', function atob(s) { return Buffer.from(String(s), 'base64').toString('binary'); }),
    btoa: nativeFn('btoa', function btoa(s) { return Buffer.from(String(s), 'binary').toString('base64'); }),
    crypto: NODE_CRYPTO.webcrypto || { getRandomValues(a) { NODE_CRYPTO.randomFillSync(a); return a; } },
    // 采集项 [2] performance.timing, [6] performance.memory.jsHeapSizeLimit, [n13] performance.now() 高精度浮点
    performance: {
      now() { return Number(process.hrtime.bigint() - HR0) / 1e6; },
      timeOrigin: START,
      timing: {
        navigationStart: START, domLoading: START + 120,
        domContentLoadedEventStart: START + 180, domContentLoadedEventEnd: START + 190
      },
      memory: { jsHeapSizeLimit: 3760000000, totalJSHeapSize: 20000000, usedJSHeapSize: 10000000 }
    },
    // 静音脚本内部 console，避免污染签名结果输出（真实 err 仍透出）
    console: {
      log() {}, info() {}, debug() {}, warn() {}, dir() {}, trace() {},
      error(...a) { process.stderr.write('[h5guard] ' + a.map(String).join(' ') + '\n'); },
      time() {}, timeEnd() {}, group() {}, groupEnd() {}, table() {}, assert() {}
    },
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame(cb) { return setTimeout(function () { cb(Date.now()); }, 16); },
    cancelAnimationFrame(id) { clearTimeout(id); },
    addEventListener(type, fn) {
      if (typeof fn !== 'function') return;
      const t = String(type);
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t).add(fn);
    },
    removeEventListener(type, fn) {
      const s = winListeners.get(String(type));
      if (s) s.delete(fn);
    },
    dispatchEvent(evt) {
      if (!evt || !evt.type) return true;
      const t = String(evt.type);
      const s = winListeners.get(t);
      if (s) {
        for (const fn of Array.from(s)) {
          try { fn.call(window, evt); } catch (e) { dbgLog('event listener err:', t, e); }
        }
      }
      const propFn = windowBase['on' + t];
      if (typeof propFn === 'function') {
        try { propFn.call(window, evt); } catch (e) { dbgLog('on' + t + ' err:', e); }
      }
      return true;
    },
    postMessage(data, targetOrigin) {
      if (targetOrigin && targetOrigin !== '*' && targetOrigin !== location.origin) return;
      setTimeout(() => {
        windowBase.dispatchEvent({
          type: 'message',
          data,
          origin: location.origin,
          source: window,
          lastEventId: '',
          ports: []
        });
      }, 0);
    },
    alert() {}, confirm() { return true; }, prompt() { return ''; },
    getComputedStyle() { return wrap({ fontSize: '16px', fontFamily: 'Arial', color: 'rgb(0, 0, 0)' }, 'computedStyle'); },
    open() {}, close() {}, focus() {}, blur() {}, scrollTo() {}, print() {},
    name: '', status: '', onload: null,
    toString: nativeObjectTag('Window')
  };

  // e2() 检测的 window.on* 事件属性（设为 null 使 void 0 === win[p] 为 false -> 位 1；保留 5 个浏览器未定义项为 undefined）
  [
    'onabort', 'onafterprint', 'onanimationend', 'onanimationiteration', 'onanimationstart',
    'onappinstalled', 'onauxclick', 'onbeforeinstallprompt', 'onbeforeprint', 'onbeforeunload',
    'onblur', 'oncancel', 'oncanplay', 'oncanplaythrough', 'onchange', 'onclick', 'onclose',
    'oncontextmenu', 'oncuechange', 'ondblclick', 'ondevicemotion', 'ondeviceorientation',
    'ondeviceorientationabsolute', 'ondrag', 'ondragend', 'ondragenter', 'ondragleave',
    'ondragover', 'ondragstart', 'ondrop', 'ondurationchange', 'onemptied', 'onended',
    'onerror', 'onfocus', 'onformdata', 'ongotpointercapture', 'onhashchange', 'oninput',
    'oninvalid', 'onkeydown', 'onkeypress', 'onkeyup', 'onlanguagechange', 'onloadeddata',
    'onloadedmetadata', 'onloadstart', 'onlostpointercapture', 'onmessage', 'onmessageerror',
    'onmousedown', 'onmouseenter', 'onmouseleave', 'onmousemove', 'onmouseout', 'onmouseover',
    'onmouseup', 'onmousewheel', 'onoffline', 'ononline', 'onpagehide', 'onpageshow', 'onpause',
    'onplay', 'onplaying', 'onpointercancel', 'onpointerdown', 'onpointerenter',
    'onpointerleave', 'onpointermove', 'onpointerout', 'onpointerover', 'onpointerrawupdate',
    'onpointerup', 'onpopstate', 'onprogress', 'onratechange', 'onrejectionhandled', 'onreset',
    'onresize', 'onscroll', 'onsearch', 'onseeked', 'onseeking', 'onselect',
    'onselectionchange', 'onselectstart', 'onstalled', 'onstorage', 'onsubmit', 'onsuspend',
    'ontimeupdate', 'ontoggle', 'ontouchstart', 'ontransitionend', 'onunhandledrejection',
    'onunload', 'onvolumechange', 'onwaiting', 'onwebkitanimationend',
    'onwebkitanimationiteration', 'onwebkitanimationstart', 'onwebkittransitionend', 'onwheel'
  ].forEach(k => { windowBase[k] = null; });

  // 伪装全局构造器为 Window（不可枚举，避免污染 for..in 枚举；消除 e0.envCkeck -> "nj"）
  Object.defineProperty(windowBase, 'constructor', {
    value: Window, configurable: true, writable: true, enumerable: false
  });
  Object.defineProperty(windowBase, Symbol.toStringTag, {
    value: 'Window', writable: false, enumerable: false, configurable: false
  });
  Object.defineProperty(windowBase, 'undefined', {
    value: undefined, writable: false, enumerable: false, configurable: false
  });

  const window = wrap(windowBase, 'window', lookupBuiltin);
  windowBase.window = window;
  windowBase.self = window;
  windowBase.globalThis = window;
  windowBase.parent = window;
  windowBase.frames = window;
  Object.defineProperty(windowBase, 'top', { value: window, writable: false, enumerable: true, configurable: false });
  Object.defineProperty(windowBase, 'document', { value: document, writable: false, enumerable: true, configurable: false });
  Object.defineProperty(windowBase, 'location', { value: location, writable: false, enumerable: true, configurable: false });

  const sandbox = {};
  Object.assign(sandbox, windowBase);
  Object.defineProperty(sandbox, 'constructor', {
    value: Window, configurable: true, writable: true, enumerable: false
  });
  Object.defineProperty(sandbox, Symbol.toStringTag, {
    value: 'Window', writable: false, enumerable: false, configurable: false
  });
  sandbox.window = window;
  sandbox.self = window;
  sandbox.globalThis = window;
  sandbox.parent = window;
  Object.defineProperty(sandbox, 'top', { value: window, writable: false, enumerable: true, configurable: false });
  Object.defineProperty(sandbox, 'document', { value: document, writable: false, enumerable: true, configurable: false });
  Object.defineProperty(sandbox, 'location', { value: location, writable: false, enumerable: true, configurable: false });
  // 沙箱里刻意保持没有 process / require / Buffer / module / global

  sandboxRef = sandbox;
  return { sandbox, window, document, navigator, screen, location, missing, wrap };
}

module.exports = { createEnv, nativeFn, nativeObjectTag, AUTO_KEYS };
