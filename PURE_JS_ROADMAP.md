# 美团 H5 `mtgsig` 纯 Node/JS 签名技术路线图（`PURE_JS_ROADMAP.md`）

> 本文档基于对 `f:\学习\美团` 现有源码（`env.js`、`pure_node_sign.js`、`H5guard_s3.js`、`package-v1.js`、`make_patch.js`、`cmp_plain.js`、`diff_collect.js`、`node_sign_inject.js`、`node_client.js`、`sign_rpc.py`、`node_replay.js`、`grab_pair.py`、`dump_browser.py`、`dump_vm_state.py`）与实测产物（`vm_state.json`、`node_vm_state.json`、`browser_dump.json`、`opcode_trace.json`、`node_trace.json`、`captured.json`、`pair_data.json`）的联合代码审计编写。

---

## 一、现状核查与核心结论

### 1.1 已打通与已验证的事实

1. **TLS/网络层不是 403 根因**：
   - `node_replay.js`（L22–65）使用 Node 原生 `https.request` 重放 `captured.json` 中浏览器抓到的 `mtgsig`、请求头（含 `sec-ch-ua*`、`user-agent`、`referer`、`content-type`）、POST body 与全部 Cookie，已在 `data_shopList.json` 中实测拿到 `code: "0"` 的真实数据（`README.md` L450、L477–485 记为 3/3 HTTP 200）。
   - 当前工程唯一稳定自动化拿数据的路径是 **`node_client.js` + `sign_rpc.py`**（L118–119 `/fetch` 在 Playwright Chromium 页面内完成签名并执行 `fetch`；注意 `node_client.js sign` 只打印 `mtgsig` 而不发请求，`sign_rpc.py` 的 `/sign` 未向 Node 回传浏览器 Cookie/请求头）。

2. **Node 沙箱中 `mtgsig` 核心密码学与主链路已打通**：
   - **`a1` / `a3` / `a6` / `a8` / `a9` / `a10` / `x0` / `d1` 结构与派生已完全定位**（`H5guard_s3.js` `kt` @ `295281`，结合 `opcode_trace.json` 验证）：
     - `a1 = "1.2"`，`a3 = d7()`（即 `WEBDFPID`），`a6 = kj`（设备令牌，已可通过 `pure_node_sign.js` 注入 `pair.a6`），`a9 = sdkVersion + ",9," + slot7`，`a10 = ha`（`hk()` 生成的 2 位十六进制随机串），`x0 = 4`。
     - **RC4 密钥（`slot 13`）并非未知硬件黑盒**：由 `hy(aO(new Uint8Array(hB(a6.substring(0, 10) + a2 + (slot7 % 7)))))` 确定性派生（`a2 = Date.now()`）。
     - **RC4 算法（`bO` @ `177926`、`bP` @ `179297`）**：`bO(jV, jW)` 为 `$_c_Nk` 控制流平坦化的 KSA，**带 `+ 31` 偏移**（`j = (j + s[i] + jV[i % jV.length] + 31) % 256`），随后调用标准 RC4 PRGA `bP(s, 0, jW)`，再经 `bW`（`179798`，自定义 Base64 字母表 `b(957) = "ZmserbBoHQtNP+wOcza/LpngG8yJq42KWYj0DSfdikx3VT16IlUAFM97hECvuRX5"`）编码输出 `a5`。
     - **`a8`**：取固定 16 字节掩码 `[70,34,113,87,8,191,201,73,37,41,81,250,41,82,57,79]` 交换 `[3]<->[13]` 与 `[7]<->[8]` 后，逐字节与 `slot 13[i]`（即 `a5` 密钥）及 `hg[slot3 % 17][i]` 异或输出 32 位小写十六进制。
     - **`d1`**：对 `METHOD + " " + path + " " + sortedQuery` + body 计算 MurmurHash2（`hC`，魔数 `1540483477`，种子 `a2 + (slot7 % 8) + 3`），拼接 `"4" + a1 + a2 + a3 + a5 + a6 + a8 + a9 + a10 + slot29 + slot7` 后经 `aQ(aP(...))` 变换得到 32 位十六进制。
   - **XHR 与动态脚本加载链路已在 `env.js`（`11:22:29`）补上**：
     - `XMLHttpRequest`（`env.js` L368–469）已接通真实 `http`/`https` 请求，使 `/v1/webdfpid` 回调写入 `cT = [1, elapsed]` 并通过 `cR(!1, data)` 更新 `cQ`（`vmVer`/`vmNum`/`vmStatus`）。
     - `loadScript`（`env.js` L109–156）与 `document.getElementsByTagName('script')`（L294–304）已能拉取并执行 `package-v1.js` 并触发 `onload`，驱动 `gv(1)`。

### 1.2 此前误判的根因纠正

| 此前判断 | 核查后的真实情况（代码/产物实证） |
|---|---|
| “Node `a5` 明文还是对象格式，浏览器是数组” | **错误（仅早期如此）**。`node_trace.json`（`10:14:13`）N[284]/N[301]/N[304] 已经序列化为 15 元数组 `["1.0",ts,1,"4.3.0",1,ts0,0,0,1,0,57,[27],"81","mnw9/9&",41]`（83 字节 -> `a5` 112 字符），格式与浏览器 `B[311]` 一致；短的原因是字段长度/状态不同，而非对象 vs 数组。 |
| “约 22 个采集项是异步 Promise 导致无法对比” | **错误**。`browser_dump.json`（`09:55:26`）与 `vm_state.json`（`10:03:03`）中 `45` 项的 `async` 计数均为 **`0`**（其中 `3` 项报错、`12` 项 `null`/`undefined`）。所谓异步采集函数是 `fP` 内部通过 `fe/fg/fs/ft/fJ` 回调写 `cE`/`cN`，并非 `__COLLECTORS` 直接返回 Promise。 |
| “`nj` 检测来自 `process`/`global` 泄漏” | **不准确**。`env.js` L680 已移除 `process`/`require`/`Buffer`/`module`/`global`，但 `diff_collect.js` 实测 `[11]` 仍为 `"nj"`。真实源头是 `H5guard_s3.js` `e0.envCkeck`（`@240762`）：`Function("return this")().constructor` 在 Node `vm` 中返回宿主 `Object`（`"Object" -> "nj"`），而非 `"Window"`。 |
| “`hb.b13` 无属性写入点、只能在 opcode 层硬改” | **错误**。`opcode_trace.json` `B[203..213]` 与 `node_trace.json` `N[195..205]` 证实 **`hb.b13` 就是 `eW.packageStatus`**（`-%9["packageStatus"]`），由 `f5(k4)` VM（`@250779`）在 `gv(0/1/2)`、`gs`、`gu`、`eY` 处写入，反映脚本包加载与上报生命周期。 |
| “`pure_node_sign.js` 已能清理 `cI` 异常键并自洽签名” | **存在逻辑缺陷**。`pure_node_sign.js` L48 为 `if(v===6||v===3||v===5||v===13)delete cI[k];`：首先它在 `H5guard.sign()` **之前**执行（L108 vs L111），签名过程中 `cI` 会被重新写入；其次盲删 `3/5/6/13` 会连同浏览器 `vm_state.json` 保留的正常状态键（如 `k24:5, k26:5, k28:3, k29:3, k30:5, k44:13, k52..59:5, k63:5, k71:13, k72:3, k92:13, k95:3, k97:3, k99:6`）一并删掉，同时对 `0` 占位键（`k60/k70/k79/k96`）无能为力。 |
| “Node 已自洽且被未知的硬件/S-box 绑定挡住” | **尚未验证到纯净基线**。硬盘上的 `node_vm_state.json`（`09:57:35`）与 `node_trace.json`（`10:14:13`）均早于 `11:22:29` 的 `env.js` XHR/script 修复；当前 `node diff_collect.js` 仍报 **`9 / 42` 项差异**，`env.js` 仍缺 `fetch`、`plugins`、`performance.timing`、字体/WebGL 测量及 `Window` 构造器伪装。 |

---

## 二、阶段一：修复观测与验证基建（先有准星再改环境）

在改动 `env.js` 前，必须先补齐 **post-`11:22`** 的可观测工具链（目前 `README.md` 提到的 `dump_node_vm.js`、`trace_node.js`、`trace_opcodes.py`、`compare_vm.py`、`test_variants.js` 均不在磁盘上）。

### 2.1 具体改造清单

1. **改造 `pure_node_sign.js` L48 / L108 的 `__fixCI` 逻辑**：
   - 将 `__fixCI` 改为只读打印 `cI`（**停止在 `sign()` 前盲删 `3/5/6/13`，避免误删浏览器保留键或掩盖真实环境缺陷**）。
   - 同时打印 `missing`（来自 `createEnv().missing`）与 `hb` / `cT` / `cQ`，确保每次跑 `pure_node_sign.js` 能看到真实缺失属性。

2. **新建 `dump_node_vm.js`（对齐 `dump_vm_state.py`）**：
   - 复用 `env.js` + `H5guard_patched.js`（`make_patch.js` 已注入 `__getCI`、`__getHB`、`__getHa`、`__COLLECTORS`）+ `pair_data.json`。
   - 等待 `cT`、`package-v1.js`（`gv(1)`）和 `gv(2)` 就绪后调用 `H5guard.sign(...)`，输出到 `node_vm_state.json`（含 `sig`、`cI`、`hb`、`ha`、`missing`），与 `vm_state.json` 做同口径键对键对比。

3. **新建 `trace_node.js` + `trace_opcodes.py` + `compare_vm.py`（基于 `make_patch.js` 已有 `window.__TRACE`）**：
   - `make_patch.js`（L15–17）已在 `var k5=k1[b(665)](k3++);` 注入 `window.__TRACE.logs.push({op:k5, pc:k3, top:...})`。
   - **补丁小修**：若需观测采集调用序列，在 `make_patch.js` 的 `aS` hook 中为 `jD` 包装 `window.__VMCALL`（目前 `observe_vm_calls.py` 读取 `window.__VMCALL` 但 `make_patch.js` 未注入，导致 `vm_calls.json` 为空）。
   - 运行 `trace_node.js` 与 `trace_opcodes.py` 刷新 `node_trace.json` 与 `opcode_trace.json`，用 `compare_vm.py` 检查 `[153]` 分叉是否已消除、以及后续第一个新分叉点在哪一条指令。

4. **建立固定验收基线脚本（`grab_pair.py` + `pure_node_sign.js --send`）**：
   - 每次验证前先跑 `python grab_pair.py` 拿新鲜 `pair_data.json`（避免 Cookie/`a6` 过期干扰），再跑对比与 `--send` 发包测试。

### 2.2 阶段一验收门禁

- `node dump_node_vm.js` 成功生成最新 `node_vm_state.json`，能完整打印 `cI`、`hb`、`env.missing`。
- `compare_vm.py` 能定位最新 `env.js` 下的**第一条** `op`/`pc` 分叉指令，以及 `bP` 明文数组各槽位精确值。

---

## 三、阶段二：逐项消除 `env.js` 与 45 采集器差异

### 3.1 当前基线差异汇总

- **`node diff_collect.js` 实测（`9 / 42`）**：`[1]`、`[2]`、`[3]`、`[11]`、`[17]`、`[23]`、`[26]`、`[33]`、`[43]`。
- **`cI` 差异（`vm_state.json` 28 键 vs 旧 `node_vm_state.json` 40 键）**：
  - 仅 Node 多出的 14 键：`k8:6`、`k15:5`、`k35:13`、`k38:6`、`k60:0`、`k70:0`、`k73:3`、`k79:0`、`k80:5`、`k81:5`、`k86:5`、`k96:0`、`k100:13`、`k101:13`。
  - 值不一致的 6 键：`k44(13->3)`、`k71(13->3)`、`k92(13->3)`、`k95(3->0)`、`k97(3->0)`、`k99(6->3)`。
  - 仅浏览器有的 2 键：`k27:5`、`kundefined:3`。

### 3.2 按优先级修复方案（均落在 `env.js`）

#### P0-1：伪装 `Window` 全局构造器，消除 `[11] = "nj"`（`k27`）
- **根因**：`H5guard_s3.js` `e0.envCkeck()`（`@240762`）执行 `Function("return this")()`，在 Node `vm` 中返回 `sandbox` 上下文全局对象，读取 `.constructor + ""` 匹配正则 `/ (\w+)|$/`，得到 `"Object"` -> 写入 **`"nj"`**（浏览器为 `"Window"` -> `""`）。
- **修复位置**：`env.js` L612–681（`windowBase` 与 `sandbox` 构造处）。
- **实现要点**：
  1. 在 `sandbox` 与 `windowBase` 上通过 `Object.defineProperty(..., 'constructor', { value: Window, configurable: true, writable: true, enumerable: false })` 定义**不可枚举**的 `constructor`（避免污染 `for (var k in window)` 枚举顺序，影响 `eJ`/`e2`）。
  2. 确保 `String(Window)` 为 `'function Window() { [native code] }'`（`nativeFn('Window')` 已满足），且不要替换 `Object.getPrototypeOf(sandbox)`，以免破坏全局对象对 `Object.prototype` 方法的继承或触发异常。
  3. 验证 `vm.runInContext('Function("return this")().constructor === Window', sandbox)` 与 `diff_collect.js` `[11]` 变为空串 `""`。
  - *注意*：`vm_state.json` 中浏览器 `cI` 有 `k27: 5`（因 `eb()` 返回 `""`，`cN(27, "")` 写 `5`），修复后 Node 侧 `k27` 应从缺失转为 `5`（对齐浏览器）。

#### P0-2：补齐 `performance.timing`、`window.fetch`、`navigator.plugins`
- **`performance.timing`（消除 `[2] complete|0|0|0`）**：
  - **位置**：`env.js` L642–645。
  - **方案**：在 `START = Date.now() - 3000` 基础上填充合理单调递增值：`navigationStart: START`、`domLoading: START + 120`、`domContentLoadedEventStart: START + 180`、`domContentLoadedEventEnd: START + 190`（`browser_dump.json` 中 `[2]` 为 `complete|1796781316605|1796781316605|1796781316469`）。
- **`window.fetch`（当前完全缺失）**：
  - **位置**：`env.js` `windowBase`（L616 附近）。
  - **方案**：基于 `Request`/`Response`/`Headers` 与 Node `http`/`https` 实现标准 `fetch(input, init)`（返回 `Promise<Response>`），同时允许 `H5guard.init({ fetchHook: true })` 时正常包一层或探测原生形态（`nativeFn('fetch', ...)`）。
- **`navigator.plugins`（当前为普通 `[]`，L328）**：
  - **方案**：参照 `mimeTypes`（`MimeTypeArray`，L328–335）构造 `PluginArray` 原型链与不可枚举 `length: 0`、`item()`、`namedItem()`（或 5 个标准 Chromium PDF 插件项，视 `browser_dump.json` `[10]` 为 `[]` 而定：无头 Chrome 下 `plugins` 长度为 0，但原型名应为 `PluginArray`）。

#### P1-1：补齐字体/排版测量（`[3]`、`[26]`、`k60`）与 WebGL（`[17]`）
- **字体探测 `[3]`（`dy()` 75 种字体）与 `[26]`、`k60`（`dw(al)`）**：
  - **根因**：`env.js` `makeElement`（L164–165）所有元素 `offsetWidth = 0, offsetHeight = 0`；`ctx2d.measureText`（L208）固定返回 `String(s).length * 6`，与字体名无关，导致 `dy()` 判定所有字体均未命中（返回 `undefined`）及 `dw()`/`k60` 异常（`k60: 0`）。
  - **方案**：
    1. 在 `makeElement` 中为 `offsetWidth`/`offsetHeight` 实现基于 `style.fontFamily` / `textContent` 的 getter：当 `style.fontFamily` 包含标准 Windows/Chrome 字体清单（与 `browser_dump.json` `[3]` 的 75 种字体对齐）时返回有差异的宽高，使其与回退字体 `monospace`/`sans-serif`/`serif` 产生像素差，从而让 `dy()` 精确返回与浏览器一致的字体列表。
    2. 同样让 `ctx2d.measureText(s)` 根据当前 `this.font` 区分已知字体与未知字体宽度，并结合 `canvas.toDataURL()` 固化（已有 `canvas_hash.txt`）消除 `[26]` 差异。
- **WebGL `[17]`（`ey()` @ `247455`）**：
  - **根因**：`diff_collect.js` 中 `[17]` 仍为 `undefined`，而 `env.js` L216–252 已有 `WebGLRenderingContext`。需核对 `ey()`（`247455`）在 `eh()` 中如何创建上下文并读取 `0x1F02`（`VERSION`）及其他参数（如 `getContext('webgl2')` 或 `getShaderPrecisionFormat`、`getSupportedExtensions` 等未补属性）。通过 `env.missing` 日志定位 `eh()`/`ey()` 实际访问的缺失字段并补全。

#### P1-2：补齐 `e2` 枚举属性（`[1]`、`k8`）与 `window.chrome` / `history`（`k38`, `k95`, `k97`）
- **位置**：`env.js` `windowBase` / `navigator` / `history`。
- **方案**：
  - `navigator`、`history`、`window` 上补充 `e2()`（`@242201`）探测的常见属性，使 `[1]` 从 `undefined` 收敛并消除 `k8: 6`（异常状态）。
  - 补充 `history: { length: 2, state: null, scrollRestoration: 'auto', back(){}, forward(){}, go(){}, pushState(){}, replaceState(){} }`，消除 `k38: 6`。
  - 检查 `eH`（`k95`）与 `eJ`（`k97`）对 `window.chrome`（无头 Chrome 下 `vm_state.json` 显示 `k95: 3, k97: 3`，即 `window.chrome` 不存在或缺少 `runtime`——注意 `node_vm_state.json` 为 `k95: 0, k97: 0`，需确认补全 `env.js` 后 `k95/k97` 是否自然变为 `3`）。

#### P1-3：对齐异步采集器（`k35`、`k47`、`k71/44/92`、`k73`、`k99`）与 `cI` 状态表
- **`k35`（`fe` AudioContext，`@251383`）**：当前 Node 无 `OfflineAudioContext`/`webkitOfflineAudioContext`，`fe` 在 `catch` 或缺 API 分支落入 `k35: 13`（浏览器 `vm_state.json` 无 `k35`）。需提供一个最小可用的 `OfflineAudioContext`（`createOscillator`, `createDynamicsCompressor`, `startRendering` 返回带 `getChannelData` 的 `AudioBuffer` 并触发 `oncomplete` / Promise），使 `fe` 走完回调并由 `cN` 删除 `k35`。
- **`k71/44/92`（`fs` WebRTC，`@253170`）**：注意浏览器 `vm_state.json` 中 **`k71: 13, k44: 13, k92: 13`**（挂起未完成），而旧 `node_vm_state.json` 为 `3`（`RTCPeerConnection` 不支持）。若补上 `RTCPeerConnection` 桩（创建 offer 后保持 pending 或按浏览器行为在签名时刻仍为 `13`），可将 `k71/44/92` 从 `3` 对齐到 `13`！
- **`k73`（`ft` `navigator.userAgentData`，`@254270`）**：浏览器 `vm_state.json` **无 `k73`**（`userAgentData.getHighEntropyValues` 已正常完成并被 `cN` 删除），而 Node 缺少 `navigator.userAgentData`（`k73: 3`）。补上 `navigator.userAgentData = { brands: [...], mobile: false, platform: 'Windows', getHighEntropyValues() { return Promise.resolve({...}); } }`。
- **`k99`（`fJ` `localStorage`/`indexedDB`，`@256228`）**：浏览器 `vm_state.json` 为 `k99: 6`（无 `indexedDB` 或读取后进 catch? 需看 `fJ` 完整分支，旧 Node 为 `k99: 3` 因缺 `window.indexedDB`）。补齐与浏览器行为一致的 `indexedDB` / `localStorage` 路径。
- **阶段二验收门禁**：
  1. `node diff_collect.js` 差异项从 `9/42` 降至仅剩合理的动态/时间戳项（`[11]` 必须为 `""`，`[2]` 时间戳非 `0`，`[3]`/`[17]`/`[26]` 不再为 `undefined`）。
  2. `node dump_node_vm.js` 输出的 `cI` 键集合与 `vm_state.json`（28 键）基本一致，消除 `k8:6, k15:5, k35:13, k38:6, k60:0, k70:0, k79:0, k80..k86:5, k96:0, k100..k101:13` 等 Node 独有异常键。

---

## 四、阶段三：对齐 VM 生命周期状态（`cT`、`cQ`、`ga`/`b12`、`eW.packageStatus`/`b13`）与 `package-v1.js` 联动

实测已确认 `a5` 明文为 15 元数组：`[b0, b1, b2, b3, b5, b6, b7, b8, b9, b10, b11, b12, b13, b14, b15]`。即便 45 个采集器都正常，如果生命周期未就绪时就调用 `H5guard.sign()`，`hb` 与 `cQ` 仍会与浏览器分叉。

### 4.1 生命周期机制对照

1. **`cT` 与 `cQ`（来自 `cZ()` `/v1/webdfpid` 请求，完成后调用 `cR(!1, data)`）**：
   - `cT` 写入 `[1, elapsed]` -> 决定 `hb.b8 = 1`、`hb.b10 = elapsed`，消除 `opcode_trace` `[153]` 分叉（`-%7`）。
   - `cR(!1, data)` 更新 `cQ` -> 决定 `hb.b9 = cQ.vmStatus`（浏览器为 `3`）、`hb.b14 = cQ.vmVer`、`hb.b15 = cQ.vmNum`。
2. **`ga`（`b12`）与 `eW.packageStatus`（`b13`）**：
   - `gv(0)`（开始加载 `package-v1.js`）、`gv(1)`（`package-v1.js` `onload`）、`gv(2)`（VM 内部完成）写入 `ga[0..2]`（即 `b12` 3 元素数组）并触发 `f5(k4)`（`@250779`），将生命周期 bitmask 与 `d6()`（`sessionId`）编码为 4 字符十六进制写入 `eW.packageStatus`（即 `b13`，如浏览器 `"e6f4"` / `"65f0"`，旧 Node 仅 `"01"` / `"81"`）。
   - `eW.reportedDataFlag` 决定 `hb.b11`，由 `cD` 数据上报流程触发。

### 4.2 具体改造与排查方案

1. **用事件/状态就绪等待替代硬编码 `waitCT(8000)` + `> 3000ms`（`pure_node_sign.js` L81–102）**：
   - 在 `aS` hook 中同时暴露 `__getCQ`（读取 `cQ`）、`__getGA`（读取 `ga`）、`__getEW`（读取 `eW`）。
   - 等待条件改为：**`cT[0] === 1` 且 `cQ.vmStatus === 3` 且 `ga.length >= 3` 且 `String(eW.packageStatus).length >= 4`**（超时上限可设 10s），确保 `package-v1.js` 不仅 `onload`（`gv(1)`），且内部初始化与 `gv(2)` 执行完毕后再签名。
2. **排查 `package-v1.js` 在 Node 沙箱中的运行错误与 `gv(2)` 未触发原因**：
   - 当前 `env.js` `loadScript`（L135）用 `try { vmMod.runInContext(...) } catch (e) { err = e; }` 静默捕获执行异常（L116 内联脚本甚至完全吞掉异常），且 `console.log`/`warn` 被静音（L650）。
   - 改造 `env.js` `loadScript`：暴露加载 URL、HTTP 状态、执行异常栈到调试日志（仅诊断开关开启时），检查 `package-v1.js` 加载后 `gv(2)` 是否被正常触发、以及 `cD` 上报请求（XHR/fetch/Beacon）在沙箱中是否发出并成功。
3. **补充 `navigator.sendBeacon`（若上报依赖）**：检查 `H5guard_s3.js` / `package-v1.js` 上报通道是否调用 `navigator.sendBeacon` 或 `Image().src`（当前 `env.js` L591 `Image` 为空函数且未实现 `src` setter 发请求，也没有 `navigator.sendBeacon`）。

### 4.3 阶段三验收门禁

- `node dump_node_vm.js` 输出中：
  - `hb.b8 === 1`，`hb.b9 === 3`，`hb.b10 > 0`，`hb.b12` 为 3 元素数组，`hb.b13` 为 4 字符十六进制（如 `"e6f4"` 量级），`hb.b14`/`b15` 由 `/v1/webdfpid` 响应动态更新。
  - `compare_vm.py` 对比 `opcode_trace.json` 与 `node_trace.json`：**`[153]` 处 `-%7` 分叉彻底消失**，Node 生成的 `a5` 长度达到 **128 字符**（与浏览器同构）。

---

## 五、阶段四：全量发包验收与两条终局路线对比

### 5.1 端到端发包验收流程

1. 运行 `python grab_pair.py` 获取新鲜 `pair_data.json`（含实时有效 `Cookie`、`a6`、表单参数）。
2. **在关闭任何人工伪造 `__fixCI` / `fixed_values.json` 的前提下**，运行 `node pure_node_sign.js --send`（确保发送层携带完整 `pair.headers` 与 `pair.cookie`）。
3. **A/B 对照测试（`test_variants.js`）**：
   - 基线 A：`node_replay.js` 重放同一套真实抓取 -> 确认目标窗口期内接口返回 HTTP 200。
   - **实验 B**：相同 `url`/`post`/`cookie`/`headers`，仅将 `mtgsig` 替换为 `pure_node_sign.js` 在最新 `env.js` 下实时生成的新签名（使用新鲜 `Date.now()` 与重新计算的 `a5`/`a8`/`d1`）-> 验证是否返回 **HTTP 200 & `code: "0"`**。
   - 进阶 C：修改 `post` 业务参数（如 `page_index: "1"`）由 Node 自主重新签名发包 -> 验证脱离静态重放、实现动态参数纯 JS 签名拿数据。

### 5.2 两条终局路线对比

| 维度 | 路线 A：补全 `env.js` 沙箱运行 `H5guard_s3.js` + `package-v1.js` | 路线 B：脱离 `H5guard_s3.js` 纯算法直出（基于已反解 `slot13`/`bO`/`bW`/`a8`/`d1`） |
|---|---|---|
| **原理** | 修复 `env.js` 全部探测点，原封不动跑美团原生 JSVMP | 用 Node 直接实现 `slot13` + `bO(RC4+31)` + `bW(Base64)` + `a8` + `d1(MurmurHash2+aP/aQ)` + 构造 15 元 `hb` 数组 |
| **优势** | 与线上脚本版本自动保持语义一致；`cD` 异步采集/上报/状态机由原生代码维护 | 零 DOM/Canvas/WebGL 补环境负担，耗时极低（毫秒级），彻底免疫 `envCkeck`/`nj` 检测 |
| **核心难点** | 需对齐全部浏览器指纹（WebGL/字体/`AudioContext`/`cI` 28 键），对抗风控升级成本高 | 仍需解决 **`a6` 设备令牌生成/续期**、`WEBDFPID`（`a3`）与 `cQ`（`vmVer`/`vmNum`）接口获取，以及 `aQ(aP(...))` 中 `d1` 后段变换（`B[4121..4759]`）的完整还原与 **`cD` 上报会话校验** |
| **推荐策略** | **优先推进路线 A 至阶段三/四验证服务端校验边界** | 若路线 A 跑通后需追求高并发/低内存，或作为算法备份再抽离核心密码学（仍需保留 `/v1/webdfpid` 会话初始化） |

---

## 六、风险与退出准则（Stop-Loss）

为避免在逆向补环境上无限投入，设定明确的硬性止损线：

1. **触发止损的条件（满足任一即停止纯 JS 攻关，切回混合架构）**：
   - **条件 1（环境对齐后仍 403）**：完成阶段二与阶段三后，`cI` 键集合与 `vm_state.json` 一致、`"nj"` 已消除、`[153]` opcode 分叉消失且 `a5` 长度达到 128、明文结构完全同构，但使用新鲜 `pair_data.json` 执行阶段四 A/B 测试时，A（重放）200 而 B（Node 签名）仍稳定返回 403 —— 说明服务端对 `cD` 上报内容（45 项底层指纹真实性/跨请求一致性，如 `canvas`/`WebGL`/字体哈希与 `a6` 之间的服务端关联校验）或 `package-v1.js` 内部风控校验存在沙箱无法低成本伪造的强绑定。
   - **条件 2（浏览器风控升级或高频变版本）**：美团更新 `H5guard.js` / `package-v1.js` 字节码或调整 `4.3.0` 采集键位，导致修复成本持续高于维护浏览器实例。
   - **条件 3（ROI 阈值）**：阶段二 + 阶段三累计投入超过预设工时上限（如 2–3 人日）仍无法在 `test_variants.js` 拿到首个 Node 实时签名 HTTP 200。

2. **止损回退方案（当前已验证可用）**：
   - **主生产路径**：使用 **`node_client.js` + `sign_rpc.py`**（常驻 headless Chromium 仅启动一次，后续 `/fetch` 约 0.3s/次，已实测 HTTP 200 并产出 `data_shopList.json`）。
   - **轻量纯 Node 分离路径**：若希望网络请求由 Node 集群发出，可将 `sign_rpc.py` 扩展导出浏览器上下文 Cookie（`WEBDFPID`/`_lxsdk*`/`openh5_uuid`）与标准请求头，再由 Node `https` 携带 `/sign` 结果并发请求（基于 `node_replay.js` 已证明 Node TLS 栈可过网关）。

---

## 七、实测执行记录与突破结论（2026-12-09）

按本路线图第一至第四阶段完成代码改造与实测验证，**纯 Node 补环境直出 `mtgsig` 拿真实业务数据已全线打通（HTTP 200）**，结论如下：

### 7.1 已完成文件与基建清单
- **`env.js`（完成 P0 + P1 + `cD`/`k124` + 生命周期联动修复）**：实现 VM 独立内建域与不可枚举 `Window` 构造器、`Map` 化 `document.cookie` Jar（合并 `Set-Cookie` 不覆写 `WEBDFPID`）、`performance.timing`、`performance.now()` 高精度浮点、`window.fetch`、`PluginArray`、`history`、`OfflineAudioContext`、`RTCPeerConnection`（mDNS `.local` 候选）、`navigator.userAgentData`、`navigator.sendBeacon`（`text/plain;charset=UTF-8`）、`document.getElementById`/`getElementsByTagName`/`scripts`、73 种字体 `offsetWidth/Height` 与 Unicode `clientWidth/Height`、内存态 `indexedDB`、`StorageImpl` + Proxy（仅枚举存储键）、`EventTarget` + `window.postMessage`、`atob`/`btoa` 原生伪装、`Symbol.toStringTag`、`top/document/location` 不可配置描述符、`audio/video.canPlayType`、`MediaSource`/`MediaRecorder`、`speechSynthesis.getVoices()`、`e2()` 241 项属性与 104 项 `on*` 句柄。
- **`pure_node_sign.js`（已升级为纯 Node 独立会话拿数主入口）**：移除 `pair.a6` 注入与 `sign()` 前盲删 `cI`，自动剥离旧 `WEBDFPID` 触发 Node 独立 `/v1/webdfpid`，等待全链路就绪（`cT[0]===1 && cQ.vmStatus===3 && ga.length>=3 && pkg.length>=4 && 3.2s`），以原始表单字符串传入 `H5guard.sign`，支持 `--send` 与 `--page <n> --offset <n>` 动态分页签名发包。
- **`make_patch.js`（更新并重新生成 `H5guard_patched.js`）**：暴露 `__getCD`/`__getCI`/`__getHB`/`__getHa`/`__getCT`/`__getCQ`/`__getGA`/`__getEW`/`__COLLECTORS`/`__TRACE`。
- **`dump_node_vm.js` / `dump_browser_net.py` / `compare_cd_net.py`**：完成 `cD`（`k0..k124`）、`cI` 与遥测网络请求（`webdfpid`、`cache-token`、`bio/info/report`、`osake/junmai`、`osake/ginjo`、`horn`）的端到端对齐诊断。
- **`trace_node.js` / `compare_vm.py` / `test_variants.js`**：完成字节码控制流逐条对比与 A/B/B2/B3/C 实时发包对照。

### 7.2 三个决定性突破（从 403 到 200 的核心根因）
1. **环境、`cD`/`k124` 与 VM 生命周期全面对齐**：
   - `diff_collect.js` 降至 `4/43`（`[1]` `e2()` 掩码、`[2]` `performance.timing`、`[3]` 73 字体、`[11]` 消除 `"nj"`、`[26]` `"9edf7ffff8"` 全部一致）。
   - `cI` 稳定输出 **24 键**、`cD` 输出 **91 键**（与浏览器 `browser_cd_net.json` `24/24`、`91/91` 精确对应，`Browser-only=0`、`Node-only=0`）。
   - `trace_node.js --fresh-dfp` + `compare_vm.py` 验证 `[153]` 分叉消除、`[0..1027]` 控制流 100% 一致、`b8=1, b9=3`、3 元素 `ga`、4 字符 `hb.b13`、`a5_len=128`。
2. **去除 `pair.a6` 注入，采用纯 Node 独立会话（`B3`）**：
   - `dh(jX)`（`@207479`）将 `cD` 压缩加密生成 `a6`。若强行注入浏览器 `pair.a6`，会导致 `a6` 内嵌浏览器 `cD` 与 Node 通过 `/fingerprint/v1/notapp/bio/info/report` 上报的 `cD` 及新 `WEBDFPID` 相互冲突；改为不注入 `pair.a6`、由 Node 原生生成 `a6` 并配合 `/v1/webdfpid` 会话初始化，上下文完全自洽。
3. **修复签名入参格式：`H5guard.sign` 必须传原始 `pair.post` 字符串而非对象**：
   - `H5guard_s3.js` `hq()`（`@294750`）在收到非字符串对象 `data: postObj` 时会走 `JSON.stringify(k4.data)` 拼入 `ks` 计算 `d1`，而 `https.request` 实际发送的是 `application/x-www-form-urlencoded` 原始串 `pair.post`，导致签名体与请求体不一致被网关拒绝（403）。改为直接向 `H5guard.sign` 传入原始表单串 `pair.post`（动态分页时同步构造表单串）后，`d1` 与请求体严丝合缝对齐。

### 7.3 实测 200 验收结果
- **`node test_variants.js`**（`fresh-dfp` + 原始表单串 + 原生 `a6`）：
  - **Variant B3**（原请求参数，纯 Node 独立会话）：**`HTTP 200 len=12567 | code=0 msg="" dataLen=10374`**。
  - **Variant C**（动态参数 `page_index=1, offset=20` 重新签名）：**`HTTP 200 len=56442 | code=0 msg="" dataLen=46241`**。
- **`node pure_node_sign.js --send`**：
  - `[ready] 全链路就绪 (3276ms): ga=[19,106,151] eW={"collectDataFlag":42,"reportedDataFlag":124,"packageStatus":"6578"}`
  - `cI (24 keys)` 与浏览器完全一致，`a6(node) len: 452`，`a5 len: 128`
  - **`[HTTP] 200 len 12567`（`{"code":"0","msg":"","data":...}`）**。
- **`node pure_node_sign.js --page 1 --offset 20 --send`**：
  - **`[HTTP] 200 len 56191`（`{"code":"0","msg":"","data":...}`）**。

**最终结论**：美团 H5 `mtgsig` 纯 Node 补环境自研签名与动态参数直采链路已彻底打通（无需常驻浏览器即可实时签名并获取 200 真实业务数据）；`node_client.js` + `sign_rpc.py` 仍可作为浏览器对照/兜底方案保留。
