#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
常驻签名 RPC 服务：持有浏览器，对外 HTTP 提供实时签名+数据获取。
由 node 主程序启动并持有本进程。

POST /sign   body: {"method","url","data"}  -> 返回 {"mtgsig"}
POST /fetch  body: {"method","url","data"}  -> 返回 {"status","body"}  (页面内签名+fetch)
GET  /health                                -> {"ok":true}
"""
import sys, json, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

from playwright.sync_api import sync_playwright

HOME = "https://h5.waimai.meituan.com/waimai/mindex/home"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")

SIGN_JS = """async (cfg) => {
  let req = {method: cfg.method, url: cfg.url, data: cfg.data || {}};
  req = await H5guard.sign(req);
  return {
    mtgsig: (req.headers && (req.headers.mtgsig || req.headers.Mtgsig)) || '',
    signedUrl: req.url
  };
}"""

FETCH_JS = """async (cfg) => {
  let req = {method: cfg.method, url: cfg.url, data: cfg.data || {}};
  req = await H5guard.sign(req);
  const opt = {method: cfg.method, credentials: 'include'};
  opt.headers = Object.assign({}, req.headers || {});
  if (cfg.method !== 'GET' && cfg.data) {
    const ct = opt.headers['Content-Type'] || opt.headers['content-type'] || '';
    if (ct.indexOf('json') >= 0) {
      if (!opt.headers['Content-Type'] && !opt.headers['content-type'])
        opt.headers['Content-Type'] = 'application/json';
      opt.body = JSON.stringify(cfg.data);
    } else {
      if (!opt.headers['Content-Type'] && !opt.headers['content-type'])
        opt.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      opt.body = new URLSearchParams(cfg.data).toString();
    }
  }
  const r = await fetch(req.url, opt);
  const t = await r.text();
  return {status: r.status, ct: r.headers.get('content-type') || '', body: t};
}"""

class Engine:
    def __init__(self):
        self.lock = threading.Lock()
        self.pw = None
        self.browser = None
        self.page = None

    def start(self):
        self.pw = sync_playwright().start()
        self.browser = self.pw.chromium.launch(
            headless=True, args=["--disable-blink-features=AutomationControlled"])
        ctx = self.browser.new_context(
            locale="zh-CN", user_agent=UA, viewport={"width": 1440, "height": 900})
        self.page = ctx.new_page()
        self.page.goto(HOME, wait_until="domcontentloaded", timeout=60000)
        self.page.wait_for_timeout(8000)

    def sign(self, cfg):
        with self.lock:
            return self.page.evaluate(SIGN_JS, cfg)

    def fetch(self, cfg):
        with self.lock:
            return self.page.evaluate(FETCH_JS, cfg)

    def stop(self):
        try:
            if self.browser: self.browser.close()
            if self.pw: self.pw.stop()
        except Exception:
            pass


engine = Engine()

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        n = int(self.headers.get("Content-Length", "0"))
        return json.loads(self.rfile.read(n).decode("utf-8")) if n else {}

    def do_GET(self):
        if self.path.startswith("/health"):
            self._send(200, {"ok": True})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        try:
            body = self._body()
            if self.path.startswith("/sign"):
                self._send(200, {"ok": True, **engine.sign(body)})
            elif self.path.startswith("/fetch"):
                self._send(200, {"ok": True, **engine.fetch(body)})
            else:
                self._send(404, {"error": "not found"})
        except Exception as e:
            self._send(500, {"ok": False, "error": str(e)})


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    print("[rpc] 启动浏览器引擎...", flush=True)
    engine.start()
    print("[rpc] 浏览器就绪，监听 127.0.0.1:%d" % port, flush=True)
    srv = HTTPServer(("127.0.0.1", port), Handler)
    srv.serve_forever()


if __name__ == "__main__":
    main()
