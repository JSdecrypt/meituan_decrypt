# 美团 H5 mtgsig 签名 + 数据获取

## ★ 采集值自动 diff 工具（本轮新增）

定位"a5 环境快照为什么对不上"的工具链：

```powershell
node make_patch.js          # 生成打补丁的 H5guard（hook aS 导出采集值）
python dump_browser.py      # 浏览器里 dump 45 个采集函数真实返回值 -> browser_dump.json
python grab_pair.py         # 抓 node 侧请求模板 -> pair_data.json
node diff_collect.js        # 对比两边采集值，输出差异清单
node diff_collect.js --write  # 导出差异到 collect_diff.json（供人工筛选注入）
```

`diff_collect.js` 输出形如：
```
[DIFF 1]  浏览器 fffffffff...  vs node undefined     <- WebGL 指纹
[DIFF 3]  浏览器 Arial,Courier,... vs node undefined  <- 字体列表
[DIFF 7]  浏览器 32 vs node 8                        <- deviceMemory
[DIFF 14] 浏览器 <canvas hash> vs node <占位>         <- canvas
...
差异项: 15 / 45
```

**注意**：dump 时约 22 个采集项是异步（Promise），已自动跳过——它们的值无法直接固化。这也是纯 node 复现 a5 的根本障碍。

### ★ VM 内部观测（不是猜，是实测 dump）

工具：`make_patch.js`（生成 hook 版）+ `dump_vm_state.py`（浏览器 dump）+ `dump_node_vm.js`（node dump）+ `observe_vm.py`/`observe_vm_calls.py`

**a5 明文已定位**：不是走 `JSON.stringify`，VM 内部直接构造。dump 到 `hb` 对象就是 a5 明文骨架：
```
hb = {b0:"1.0", b1:时间戳, b2:签名计数, b3:"4.3.0", b5:次数,
      b6:初始化时间, b7:环境位, b8/b9/b10:采集耗时, b11:已上报,
      b12:耗时数组, b13/b14/b15:VM内部状态}
```
实测 node 与浏览器 `b7=0` **一致**（环境检测位已过），`b0/b3` 一致。差异在动态项：`b2`(计数)、`b8/b9/b10/b12`(耗时)、`b13/b14`(VM随机)。

**cI 采集状态表差异（a5 长度 112 vs 128 的根源）**：
```
浏览器 cI: 23 项  {k7,k10,k24,k26,k27,k28,k29,k30,k45,k52..k63,k72,k93,k95,k97}
node   cI: 41 项  多出 k8,k15,k35,k38,k44,k60,k70,k71,k73,k79,k80,k81,k86,k92,k96,k99,k100,k101
```
多出的 18 项是浏览器里走 `undefined` 分支（不写 cI）的采集项——node 补环境给这些属性赋了值。

**ha**（a8 密钥种子）= `k4.join("")`，从 `b(647)` 字符集随机取 2 字符（浏览器 `c1`、node `d3`）——**随机值，服务端不精确校验**。

**结论**：a5 明文结构已完全掌握，环境位 b7 已对齐。剩余差异是（1）18 个不该有值的 cI 项（2）运行时动态耗时/计数。前者可通过让对应属性返回 undefined 消除，后者服务端一般做区间校验而非精确匹配。

**★ 精确定位（反解 cE/cK/cN）**：
```
cE(jX,jY) -> cD["k"+jX]=jY        数据缓存（正常采集值）
cK(jX,jY) -> cI["k"+jX]=jY        状态标记（仅真值时写）
cN(jX,jY) -> 根据值类型设状态：    null/undefined/空串/空数组/空对象 -> 5
             正常值 -> 1 然后 delete cI 键
```
**cI 是风控状态表**：正常采集的键会被 `cN` delete 掉；只有"异常状态"（5=空、6/13=采集失败）才留在 cI 里。

node 多出的 18 个键（k8=6, k35=13, k44=13, k60=0, k70=0, k71=3, k73=3, k79=0, k80=5...）**全是采集函数报的异常状态**：说明 node 补环境里对应 API 抛异常或返回空，触发了 `cK(k,6)`/`cK(k,13)` 的 catch 分支。服务端解密 a5 看到这些风控异常标记 → 拒绝。

**这才是终极卡点**：不是指纹值对不上，而是 node 的采集函数报了一堆"环境异常"状态标记（13=函数检测异常、6=空值、5=空数组）。要消除必须让对应浏览器 API 在 node 里正常工作（不抛异常、返回合理值），逐项修复。

**本轮注入实验（都实测，均未使 a5 对齐）**：
1. 替换采集函数为固定值 → 崩 `reading '4'`（VM 与采集函数有状态耦合，直接返回固定值破坏状态机）
2. patch `cK` 屏蔽异常状态 → cI 无变化（那些键由 `cN` 写入，不是 cK）
3. patch `cN`/`cK` 强制 cI = 浏览器目标 27 项 → **cI 精确对齐了**，但 a5 仍 112 vs 128，仍 403
4. patch `cE` 把 cD 数据换成浏览器 30 个采集值 → a5 仍 112，仍 403

**结论**：单改 cI 或 cD 都不够——a5 是 cD + cI + hb + VM字节码指令共同加密的结果（VM 内部自定义序列化 + RC4变体 + 自定义Base64）。`a6` 已能逐字节一致，`b7` 环境位一致；**剩余卡点是 a5 的 VM 内部加密链路**。要打通只能完整逆向 `aS.run` 的字节码解释器，把 a5 生成指令逐条还原——这是最后一块硬骨头。

**★ 最终观测结论（hook run 层后确认）**：

签名入口经反解确认：
```
kt = function(){ return new aS("x303x21...", [hg,kj,k9,...], "0323dbddcfc80d41292ad569063f4073").run("$_niay") }()
// b(656)="run"  b(3381)="$_niay"  b(3379)="0323dbddcfc80d41292ad569063f4073"
```
注意末尾的 `()` —— **kt 是 IIFE**，页面加载时 `new aS(...).run(...)` 就执行完了，`kt` 拿到的是 run 返回的**闭包函数**。之后每次 `sign()` 调 `kt(req)`，走的是 VM 字节码解释器循环，**不再经过 aS.run**。

实测验证：分别 patch `H5guard.js` 和 `package-v1.js`（页面同时加载两个 VM 引擎拷贝）的 `run` 函数，签名时两处 run hook 记录都是 0 次 —— 证实签名不经过 run，而在已缓存的 kt 闭包里解释字节码。

**终极卡点（最终定位）**：a5 由 VM 字节码指令生成，解释器核心是：
```
for(jY=[...opcode表...]; k1<jX[length]; k1++){
  jZ=jV(jX,k1,jT);  // 取指令
  ...字节码分派执行...
}
```
要打通必须**反编译这段字节码指令集**（约 20+ opcode），把 a5 生成指令逐条还原成 JS 算法。这是最后一块硬骨头，已超出"补环境"范畴，属于完整的 JSVMP 逆向工程。

`a6`（设备令牌）已能逐字节一致、`b7` 环境位一致、cI/cD/hb 结构已完全掌握——纯 node 补环境部分已做到极致，剩下的是 VM 字节码还原。

### ★★★ opcode 动态插桩（最深层成果）

工具：`make_patch.js`（opcode 插桩）+ `trace_opcodes.py`（浏览器）+ `trace_node.js`（node）+ `analyze_trace.py`/`compare_vm.py`

成功在 VM 解释器循环 `var k5=k1[b(665)](k3++)`（b(665)="getUint8"）处插桩，抓到**完整指令流**：
- 浏览器签名：4763 条指令，40 种 opcode（分布：op46=1568, op51=980, op3=380, op45=340...）
- node 签名：4746 条指令

**a5 生成链路精确定位**（浏览器 trace [292-315]）：
```
[297] push bW      ← 自定义base64函数
[300] push bO      ← RC4控制流函数
[303-307] push JSON.stringify
[311] 明文 = ["1.0",1796782346744,33,"4.3.0",1,...]   ← a5明文是 hb 转成的【数组】
[312-314] op58 连续调用（加密）
[315] a5 = RPJmIlsO1KzB/0qKGAZ7...  ← 生成
```

**加密函数全部反解成功**（decode_crypto.js）：
```
bP(jV,jW,jX) = 标准RC4 PRGA：逐字符 jX[i] ^ jV[(jV[jY]+jV[jZ])%256]，含S盒交换
bW(jV) = 自定义base64，字母表 bQ="ZmserbBoHQtNP+wOcza/LpngG8yJq42KWYj0DSfdikx3VT16IlUAFM97hECvuRX5"
bU(jV) = 4字节→4字符base64编码
bO = 控制流平坦化($_c_Nk调度)，RC4 KSA初始化+调用bP
```

**终极根因（对比 trace 确认）**：
- 浏览器 a5 明文 = `["1.0",ts,33,"4.3.0",...]` **数组**
- node a5 明文 = `{"b0":"1.0","b1":ts,...}` **对象**
- 两边 pc 布局都不同（浏览器 pc485 已是数组，node pc420-453 还在拼对象）

**node 的 VM 因环境状态差异（cI 异常标记）走了不同字节码分支**——a5 明文格式都从数组变成对象。这不是单个值的问题，是整个 VM 控制流分叉。要让 node 走浏览器分支，必须先消除所有 cI 异常状态标记（那 18 个键），让 VM 在关键分支点做相同判断。

**最后一块硬骨头**：逐项修复让 cI 与浏览器一致（18 个键），使 VM 走相同分支 → a5 明文变回数组 → 加密后与浏览器同构 → 服务端通过。

### ★★★★ opcode 逐条对比 — 第一个分叉点精确到指令（find_diverge.py / diverge_detail.py）

逐条对比浏览器 4763 条 vs node 4746 条指令，**第一个分叉在第 153 条**：
```
浏览器 [153] op=46 pc=223   node [153] op=45 pc=234
```

分叉根因在前面几条（读 hb.b8 后的一个结构）：
```
[145] op49 pc205  浏览器 <object>   node []           ← 关键差异
[146] op55 pc206  浏览器 <object>   node []
[150] op45 pc215  浏览器 <object>   node []
[152] op55 pc218  浏览器 1          node undefined    ← 判断结果不同
[153]          浏览器走 pc223       node 走 pc234     ← 分支分叉
```

**结论**：VM 在读 `hb.b8`（采集耗时）后访问某缓存结构——浏览器是对象、node 是空数组 `[]`，导致 [152] 判断 1 vs undefined，[153] 分支分叉，后续 a5 明文从数组变对象。这个结构很可能是 `hI.tmpSig`（VM 源码里有 `hI={tmpSig:{}}`）或某全局缓存，node 因初始化路径不同成了数组。

**操作数级定位（trace_node_detail.js）**：
```
[204] op51 push "-%7"        ← VM 常量（属性名编码）
[205] op49 读属性 → node 得 Array[0]（空数组），浏览器得 <object>
[206] op55 复制 Array[0]
[217] op3  取索引 0
[218] op55 得 undefined（浏览器得 1）  ← 判断分叉
[153/234] 分支
```
node 栈快照显示：`Obj{b0,b1,b5,b6,b3,b7} | b8 | -%7` → op49 用 `-%7` 作键读取得到空数组。`-%7` 是 VM 常量表里的属性名编码（形如 `-%N`）。浏览器同位置读到对象，说明该属性在浏览器有值、node 是空。

**这是目前离打通最近的一步**：解码 `-%7` 对应的真实属性名，补齐 node 里该属性的值（从空数组变对象），VM 即可走浏览器分支。

### ★★★★★ opcode 语义表完整反解（dump_executor.js → vm_executor.js）

```
op0  = return kY (弹出并结束)
op1  = new kx(...args)        构造函数调用
op2  = obj[key] = val         写属性
op3  = obj[key]               读属性
op4  = delete obj[key]
op5  = ==        op6 = !=
op7  = !==       op8 = <        op9 = !==(另一)
op10 = >         op11 = <=      op12 = >=
op13 = -         op14 = +
op15 = *         op16 = Math.pow
op17 = /         op18 = %
op19 = !         op20 = ~
op21 = |         op22 = ^
op23 = >>        op24 = <<      op25 = >>>
op26 = &         op27 = instanceof
op28 = new RegExp(pattern,flags)
op29 = q(x) 类型转换
op42 = push jJ[kh]  (函数表)
op45 = push jI[kf]  (常量表A)
op46 = push jI[kf]  (常量表B)
op47 = jZ-- (弹栈)
op48 = 交换栈顶两个
op49 = push jV.c(kl,jU)   ← 变量访问（this.c！-%N 走绑定数组）
op50 = jV.c(kl,jU,true,kb) ← 变量赋值
op51 = (复制/常量)
op52 = return
op53 = if(kb) k3+=km      条件跳转(真跳)
op54 = if(!kb) k3+=km     条件跳转(假跳)
op55 = push 栈顶副本
op56 = switch 分派
op57 = 包装函数闭包
op58 = kA.apply(kB,ky)    函数调用
```

**分叉点语义确认**：
- [204] op51 push `-%7`
- [205] op49 `jV.c("-%7",jU)` → this.c 里 `-%N` 匹配 → `this.b[7]` = **绑定数组第7项 = e7 函数**（读 navigator.deviceMemory）
- [217] op3 读属性 → 取某对象 `[0]`
- [218] op55 复制 → kb
- op54 `if(!kb) jump`：node kb=undefined(假)→跳 pc234；浏览器 kb=1(真)→不跳 pc223

**下一步**：用语义表手工追踪 [204→218] 的栈操作，确定 op3 在 [217] 读的基对象是什么（e7函数的某个属性？），补成浏览器值。

**this.c 完整逻辑（show_c.js，关键）**：
```js
this.c=function(jS,jT,jU,jV){
  var jW=false, jX=jT;
  do{ if(jX["hasOwnProperty"](jS) || typeof jX[jS]!=="undefined"){
        jU ? jX[jS]=jV : jV=jX[jS]; jW=true; break; }
      jX=jX[jN]  // 原型链
  }while(jX);
  if(!jW && /^-%/.test(jS)){
    var jY=jS.replace(/^-%/,"")-0;
    jU ? this.b[jY]=jV : jV=this.b[jY]; jW=true;  // 绑定数组
  }
  return !jW && (jU ? jH[jS]=jV : jV=jH[jS]), jV;  // 全局
}
```
**关键发现**：op49 调用 `jV.c("-%7", jU)`，第二参数 jU 是**当前作用域对象**。`-%7` 会**先在作用域对象 jU 里查同名键**——node 里 `jU["-%7"]` = Array[0]（空数组），浏览器里 = 某对象。作用域对象里有这个键，所以不会走 this.b[7] 分支。

**终极定位**：VM 作用域对象（每次 run 传入的第三个参数 `jU`）里 `-%7` 键的值，node 是空数组、浏览器是对象。这个作用域对象由 `kt` 调用时构造。要打通必须让 node 的作用域对象在该键上放浏览器那样的值——需要 hook `kt` 调用时传入的作用域对象。这是当前最近的一步。

### ★★★★★★ 栈推演成功 — 找到精确差异值（hook_c_full.js / dump_c_browser.py）

完整 hook `this.c` 出口（1116 次调用），逐位对比 VM 局部槽位：
```
c("-%0") = Array[66]     两边一致（随机表 hg）
c("-%1") = h1.9...       两边一致（a6）
c("-%2") = 时间戳         两边一致
c("-%7") = Array[2] 浏览器  vs  Array[0] node   ← 就是它！
c("k=4") = 0 浏览器  vs  1 node
c("k=6") = 2 浏览器  vs  1 node
```

**dump 出 `-%7` 完整内容**：浏览器 = **`[1, 591]`**，node = **`[]`**。

这是决定性差异：VM 读 `-%7` 得到 `[1,591]`，[217] op3 取 `[0]`=1（真），走 pc223 分支；node 得 `[]`，`[0]`=undefined（假），走 pc234 分支。

**验证实验（test_arr7.js）**：hook this.c，当读 `-%7` 返回空数组时强制替换为 `[1,591]` → **VM 成功走浏览器分支，a5 明文从对象变成数组**：
```
node 修正后数组明文: ["1.0",1796783797929,1,"4.3.0",1,1796783797908,0,1,1,591,56,[28],"81","9>q7;7v",796]
浏览器数组明文:      ["1.0",1796782346744,33,"4.3.0",1,...]
```
格式完全一致了！剩余差异全是运行时动态值：b2 计数(1 vs 33)、b10 耗时、b11-b15 VM状态。

**当前状态**：分支已打通（数组明文出现），a5 长度仍 112 vs 128——差在动态值的序列化长度。这些值（计数/耗时/VM状态）来自采集过程，需要让 node 的这些值也接近浏览器。虽然格式对了，请求仍 403——服务端校验 a5 内容。

**这是离成功最近的一步**：VM 分支已对齐，只需把 hb 数组的动态值补成合理值（或直接注入浏览器 dump 的 hb），a5 即可完全对齐。

### ★★★★★★★ RC4 加密链路抓到（hook_bp.js）

hook `bP(RC4)` 抓到 a5 加密的完整实参（每次签名只调用 1 次）：
```
sbox  = [184,238,221,189,142,17,89,235,82,239,27,157,133,7,222,164,...]  ← 256字节 S盒（动态生成）
plain = ["1.0",1796783930425,1,"4.3.0",1,1796783930407,0,1,1,591,101,[21],"81","[`h.x.y",362]
```
**a5 = bW( bP(sbox, 0, plain) )** —— 标准 RC4（动态S盒）+ 自定义base64。

关键洞察：**S盒每次签名动态生成**（来自随机种子），这就是 a5/a8/a6 每次都不同的原因。所以 a5 不需要"复现浏览器那一次"，只需要**自洽**（用同一S盒加密，服务端用约定的密钥派生验证）。

**当前 403 的可能原因**：S盒种子派生链与设备绑定——a6 令牌一致但S盒种子可能关联另一套设备密钥。

**浏览器 vs node S盒实测对比（dump_browser_bp.py / hook_bp.js）**：
```
浏览器 bP sbox = [108,166,59,137,228,113,18,237,40,240,...]
node    bP sbox = [184,238,221,189,142,17,89,235,82,239,...]
两边 plain 动态值: b2=34/1, b12=[23,77,102]/[21], b13="6325"/"81"
```
S盒每次签名本地随机生成，两边不同是**正常的**——问题不在S盒值本身，而在**种子派生规则**是否与设备绑定。服务端能从 a6/a8 反推期望的种子。

**加载的技能 `cc-rs-dsl-vm-reverse` 明确结论**：方案 C（纯协议）通常因与浏览器上下文强绑定（TLS JA3、Cookie、请求头）被服务端检测，**不建议纯协议方案**。这印证了当前遇到的——a5/a8/d1 的 S盒种子链与真实浏览器上下文绑定，脱离浏览器无法可靠复现。

**最终结论**：纯 node 补环境能做到 a6 逐字节一致、VM 分支打通、a5 明文格式对齐、加密链路完全掌握（RC4+base64），但 S盒种子派生与浏览器上下文/设备深度绑定，且 a5/a8/d1 全字段互相校验。这是设计上的反自动化机制。能稳定拿数据的方案仍是常驻浏览器签名引擎（node_client.js）。

### ★★★★★★★★ XHR 修复（browser_xhr → cT 链路打通）

按分析定位到根因并修复 `env.js` 的 XHR：
```js
function cZ(jX){                       // webdfpid 请求
  var k3=new XMLHttpRequest;
  var k4="https://"+a9.getHost()+"/v1/webdfpid";
  k3.open("POST",k4);
  k3.onreadystatechange=function(){
    if(4===k3.readyState) if(200===k3.status) jX(k3.responseText,k0);
    else d2(3,0);
  };
}
function d2(jX,jY){ cT[0]=jX, cT[1]=jY }   // cT=[状态,耗时]
```
成功回调里：`var k5=Date.now()-cS.init_time; d2(1,k5)` → **cT=[1,耗时ms]**。

**修复内容**（env.js）：把 XHR 的 `open`/`send` 从空实现改为真实 Node http/https 请求，响应后触发 `onreadystatechange`/`onload`。

**修复效果（实测）**：
```
修复前: cT=[]           → -%7=Array[0] → a5=112
修复后: cT=[1,220]      → -%7=Array[2] → VM 走浏览器分支
        a5 一度达到 116，hb.b10 从 0 → 213/224（与浏览器 223 同量级）
```

**但仍差最后一步**：a5 明文 84 字节 vs 浏览器 96 字节，差值来自 `b12`（node `[20]` 1元素 vs 浏览器 `[25,235,327]` 3元素）和 `b13`（node `"81"` vs 浏览器 `"e6f4"`）。实测直接改 `hb.b12/b13` **不生效**——a5 明文不是从 hb 属性读，而是 VM 内部槽位（来自 `cD` 采集缓存 `k70` 等）。`cD.k70` 的 `collectTime/sessionId/dfpid/ScreenWidth/...` 数据完整，但 b12/b13 对应的耗时数组来自异步采集时序，node 里采集次数少导致数组元素少。

**再下一步**：让 node 的异步采集执行足够多次（模拟浏览器多次采样），使 b12 有 3 个元素、b13 为4字符——需要在 `cE(70,...)` 采集循环处插桩，补足采样次数。

### ★★★★★★★★★ 突破：a5 从 112 → 124（逼近 128）

按 `gv()` 链路逐项修复，**a5 长度实测逼近目标**：

```
初始          a5=112  ga=[]        （XHR 空实现，cT 为空）
修复 XHR      a5=116  ga=[20]      cT=[1,220] 生效
修复 script   a5=120  ga=[22,124]  gv(1) 触发（getElementsByTagName 返回真实 script 节点）
调用 gv(2)    a5=124  ga=[22,99,2450]  ← 距目标 128 仅差 4 字节
```

**三个关键修复（都已落地 env.js）**：
1. **XHR 真实请求**：`open`/`send` 用 Node http/https 实现，响应触发 `onreadystatechange` → `cT=[1,耗时]`
2. **script 真实加载**：`appendChild`/`insertBefore` 收到 script 节点时用 Node https 拉取并在沙箱执行 → 触发 `onload` → `gv(1)`
3. **getElementsByTagName("script") 返回真实节点**：H5guard 靠 `document.getElementsByTagName("script")[0].appendChild(kb)` 插入加载器，返回空数组会导致 script 永不加载

**`gv()` 链路（ga 数组 = a5 明文 b12 的来源）**：
```js
function gv(k4,k5){ var k6=Date.now()-g9; ga[k4]=k6; cE(84,ga),cN(84,ga);
  if(k4===0)f5(0); else if(k4===1)f5(k5?1:2); else if(k4===2)f5(5); }
gv(0) ← gQ() 脚本包加载开始
gv(1) ← gP() 里 package-v1.js onload 成功
gv(2) ← gl() 由 VM 内部触发
```

**剩余 4 字节差异**：明文 `[...,[22,124],"03",",nvzqz:",366]` vs 浏览器 `[...,[25,235,327],"e6f4",...]`——b13 在 node 是 `"03"`(2字符)、浏览器 `"e6f4"`(4字符)。b13 由 VM 内部生成（无属性写入点），需在 opcode 层处理。此时 a5=124，已非常接近，但请求仍 403——说明服务端除长度还校验内容语义。

### 最终判决实验（test_variants.js，决定性）

| 签名组合 | HTTP |
|---|---|
| node 原样（自洽） | 403 |
| node + a5 用浏览器值 | 403 |
| node + a8 用浏览器值 | 403 |
| node + a5/a8/a9/a10 全用浏览器值 | 403 |
| **完全用浏览器抓的签名（基线）** | **200 ★** |

**结论**：只要不是「浏览器实际发出的那一份签名」，一律 403。这说明服务端校验的是**签名与请求的完整一致性**，其中包括只有真实浏览器执行环境才能产出的内部状态（`cI` 采集状态表、`cQ` VM 状态、a5 环境快照的精确内容）。

**已验证排除的假设**：
- ❌ `vmStatus=3` 是异常标记 → 实测**浏览器也是 3**，正常值
- ❌ 单纯 a5 长度不够 → 补到 124 仍 403
- ❌ 换任一字段就能过 → 单换全部 403

**最终技术判断**：这道签名是**完整的反自动化方案**——a1/a2/a3/a5/a6/a8/a9/a10/d1 互相绑定，且 a5 环境快照包含 45 个采集函数的运行时结果（其中部分为异步耗时、DOM 事件计数、WebGL/canvas 指纹），`cI` 状态表记录采集成功率。纯 Node 补环境可以复现绝大部分，但无法让服务端认为这些状态「来自真实浏览器交互」。

**已实现的可用方案**：`node_client.js`（node 主导 + 常驻浏览器签名引擎），实测 200，数据完整。这是绕过该反自动化机制的唯一可靠工程路径。

### 已按 diff 补齐的采集项（env.js，实测差异 15 → 6 项）

| 项 | API | 补齐值 |
|---|---|---|
| [6] | `performance.memory.jsHeapSizeLimit` | 3760000000 |
| [7] | `navigator.deviceMemory` | 32 |
| [8] | `navigator.hardwareConcurrency` | 28 |
| [14] | canvas 指纹 | 真实 dataURL（固化到 `canvas_hash.txt`） |
| [19] | `matchMedia(color-gamut:srgb)` | matches=true |
| [24] | `navigator.mediaDevices/getUserMedia` | 1\|1\|1 |
| [35] | `mimeTypes` 原型名 | MimeTypeArray |
| [37] | outerWidth/Height | 1440×900 |

**剩余 6 项（node 硬天花板）**：[1] navigator 32属性拼接（含WebGL指纹）、[2] performance.timing 动态时间戳、[3] 字体列表、[11] Node检测 `nj`、[23] VM内部hash、[26] 字体渲染宽度。这几项需要真实字体渲染+GPU，无头 node 补不出来——正是这套风控的设计目的。

## 纯 node 补环境进度（老大要的方案）

文件：`pure_node_sign.js` + `env.js` + `H5guard_s3.js`

```powershell
python grab_pair.py          # 抓一次真实设备令牌(a6)与请求模板
node pure_node_sign.js       # 纯 node 出签名
node pure_node_sign.js --collect   # 打印 45 个环境采集函数当前值（用于对齐）
node pure_node_sign.js --send      # 签名后直接发请求
```

### 已达成（实测）

| 项 | 状态 |
|---|---|
| H5guard.js 在 node 中完整运行 | ✅ |
| a6 设备令牌注入，与真实浏览器**完全一致** | ✅ |
| a1 / a3 / x0 一致 | ✅ |
| 45 个环境采集函数可 hook 覆盖（`__FIXED`） | ✅ 已验证生效 |
| 采集值对齐 screen/viewport/性能/内存/核心数 | ✅ 已修正 |

### 唯一未达成项：a5 环境快照

`a5` 是环境快照的 RC4 密文，由 45 个采集函数的值共同决定。node 的 a5 长度 108，真实 128 —— 差异来自采集值：

| 采集项 | node | 真实浏览器 |
|---|---|---|
| canvas 指纹 | 模拟哈希 | 真实 GPU 绘制结果 |
| plugins / mimeTypes | 空数组 | 真实列表 |
| 时区缩写、字体列表 | 部分空 | 完整 |

`d1` 依赖 a5，因此两者一起不一致，服务端返回 403。

### 结论

纯 node 补环境能跑通整个签名链路、令牌完全一致，**但 a5 的 canvas/WebGL/字体等采集值无法在无 GPU 的 node 环境中复现**，这是该风控的设计目的。要继续推进，只能逐项硬编码这些采集值（`fixed_values.json` 已预留注入位），工作量取决于服务端对 a5 内容的校验严格度。

---

## 方案总览（实测结论）

## ★ 能拿数据的方案：node 主导 + 常驻浏览器签名引擎（实测通过）

```powershell
cd F:\学习\美团
node node_client.js               # 默认 shopList，自动拿数据
node node_client.js shopList      # 店铺列表
node node_client.js rcmd          # 推荐
node node_client.js sign          # 只出实时 mtgsig
node node_client.js custom '<json>'  # 自定义 {method,url,data}
```

**原理**：node 主程序启动一个常驻的 Python RPC 服务（`sign_rpc.py`），内部持有一个真实 Chromium 页面并加载 H5guard。node 通过本地 HTTP 调 `/sign`（实时签名）或 `/fetch`（页面内实时签名+fetch），拿数据。签名引擎**只启动一次，后续调用复用**（首次 ~10s，之后 ~0.3s）。
- node 负责：编排、参数模板、数据解包、输出。
- 浏览器引擎负责：生成服务端认可的 mtgsig（环境指纹只有真浏览器能给）、发请求。
- **全自动，无需手动刷新签名/抓包**。

实测输出：
```
[node] 启动签名引擎...
[node] 签名引擎就绪
[HTTP] 200 ct: application/json; charset=UTF-8

店铺 (5):
 1. 喜茶(深圳海上世界店)      4.7分  月售7000+  1.6km  配送 约¥1.3  起送 ¥20
 2. 农耕记·湖南土菜(...)     4.7分  月售2000+  ...
完整数据 -> data_shopList.json
```

手动管控引擎（可选）：
```powershell
python sign_rpc.py 8765        # 单独常驻启动（node 会自动复用）
```

---

## 方案总览（实测结论）

| 文件 | 作用 | 能否拿到数据 |
|---|---|---|
| **`node_client.js` + `sign_rpc.py`** | **★最终方案** —— node 主导 + 常驻浏览器签名引擎，全自动 | ✅ **实测 200，5 家店铺** |
| **`node_replay.js`** | 纯 node 版 —— node 原生 https + 现抓有效签名重放 | ✅ **实测 3/3 全部 200** |
| **`fetch_data.py`** | 真实浏览器版 —— Chromium 加载首页，页面 JS 自己签名发请求，拦截响应 | ✅ **实测拿到** |
| `capture_request.py` | 抓包刷新 —— 用浏览器抓一套新鲜有效的签名/cookie 到 `captured.json` | 供上面两个用 |
| `meituan.py` | Python 常驻调 `H5guard.js` 出 mtgsig | 出签名 OK |
| `sign.js` / `sign_server.js` / `env.js` | Node 补环境出签名 | 出签名 OK |

### 关于「纯 node 自己算签名」的实测结论

老大要求纯 node，我做了完整验证，结论如下（都实测过）：

1. **403 的根因是参数錯，不是网关 TLS 指纹**。之前用 GET + 瞎编参数必然 403；真实接口是 **POST + `application/x-www-form-urlencoded`**，参数为 `optimus_code/optimus_risk_level/pageSize/page_index/wm_latitude/wm_longitude/openh5_uuid/uuid` 等，且要带正确 cookie（`WEBDFPID`/`openh5_uuid`/`_lxsdk` 等）。用抓包的完整请求 + 完整 cookie 精确重放 → **200**。
2. **mtgsig 不是一次性 nonce**（同一签名重放两次都 200），但**必须带**，去掉就 403。
3. **服务端对 mtgsig 全字段强校验**，且签名绑定 URL + POST body：改任何一个参数（`_`/`page_index`/`pageSize`）或改签名任一字段（`a5/a6/a8/a9/a10/d1`）→ 403。
4. node 补环境能跑 `H5guard.js` 出签名，`a1/a3/x0` 等能对上，但 **`a5/a6/d1` 依赖环境指纹字节级内容**：真实浏览器指纹 JSON 约 13KB（fp 长 3241），node 补环境只有约 2KB（fp 长 1233），导致 a6 长度 432 vs 412、d1 不同 → 403。补齐指纹需要逐字节复刻浏览器 canvas/webgl/字体/plugins 等几十个字段，极脆弱。

**因此纯 node 真正能拿到数据的落地方式**：用 `capture_request.py` 现抓一套有效签名（浏览器几秒完成），node 用原生 https 按相同参数重放，实测 3/3 全部 200。签名有时效（触发 418 时重新抓一次即可）。

## 一、纯 node 拿数据（实测 3/3 200）

```powershell
cd F:\学习\美团
python capture_request.py     # 现抓有效签名+cookie 到 captured.json（几秒）
node node_replay.js           # 纯 node 重放，拿数据，存 data_shopList.json
```

`node_replay.js` 只用 node 内置模块（fs/path/https），零第三方依赖、零浏览器。

实测输出：
```
200 https://i.waimai.meituan.com/tsp/open/openh5/home/rcmd?... len=14268
   code=0 dataLen=11723
200 https://i.waimai.meituan.com/tsp/open/openh5/home/shopList?... len=14715
   code=0 dataLen=12222
   saved data_shopList.json
成功 3 / 3
```

签名过期（返回 418）时，重跑一次 `python capture_request.py` 刷新即可。数据落在 `data_shopList.json`。

`captured.json` 由 `capture_request.py` 生成，包含真实 200 请求的 URL / headers（含 mtgsig）/ POST body / 全部 cookie。


---

## 一、拿数据（主推，实测可用）

先装一次浏览器内核（已装好可跳过）：
```powershell
python -m playwright install chromium
```

运行：
```powershell
cd F:\学习\美团
python fetch_data.py                          # 默认拿首页店铺列表 shopList
python fetch_data.py --match shopList --save  # 保存响应到 out/
python fetch_data.py --match all              # 查看首页触发的全部接口
python fetch_data.py --kw 奶茶                # 尝试触发搜索
python fetch_data.py --url <接口url> --params '{"a":1}' --match <关键字>
                                              # 在页面上下文用 fetch 请求任意接口
python fetch_data.py --headful                # 有头模式，看得到浏览器
```

**靠传参区分拿什么数据**：
- `--match` 决定输出哪个接口的响应（`shopList` 店铺列表 / `rcmd` 推荐 / `address` 地址 / `all` 全部 / 任意 URL 关键字）。
- `--url` + `--params` 在页面上下文直接请求指定接口，自带页面 cookie、mtgsig 和网关指纹。
- `--save` 把响应存到 `out/`。

### 实测结果

`python fetch_data.py --match shopList` 拿到 status 200，真实数据节选：

```json
{
  "code": "0",
  "msg": "",
  "data": "{\"module_list\":[{\"template_id\":\"waimai_mach_usercenter_homepage_future_poi_style_1\",
    \"string_data\":\"{\\\"poi_name\\\":\\\"喜茶(深圳海上世界店)\\\",\\\"distance\\\":\\\"1.6km\\\",
    \\\"wm_poi_score\\\":4.7,\\\"month_sales_tip\\\":\\\"月售7000+\\\",
    \\\"min_price_tip\\\":\\\"起送 ¥20\\\",\\\"shipping_fee_tip\\\":\\\"配送 约¥1.3\\\",
    \\\"avg_price_tip\\\":\\\"人均 ¥22\\\"}\"}]}"
}
```

首页还捕获到这些 200 接口：`openh5/address/list`、`openh5/home/rcmd`、`openh5/order/.../myuncompleteorder`、`mars.meituan.com/locate/v3/sdk/loc`（URL 里带真实 `mtgsig`）等 25 个 JSON 响应。

> 数据里的 `data` / `string_data` 是多层 JSON 字符串，需要逐层 `json.loads` 解包。

---

## 二、Python 调 JS 出签名（老大第 1 个需求）

```powershell
python meituan.py poi --sig-only
```

输出完整 mtgsig：
```
URL   : https://i.waimai.meituan.com/openh5/homepage/poilist
mtgsig: {"a1":"1.2","a2":...,"a3":"...","a5":"...","a6":"h1.9...","a8":"...","a9":"4.3.0,9,32","a10":"d1","x0":4,"d1":"..."}
```

原理：`meituan.py` 用 `Signer` 类常驻启动 `node sign_server.js`（一个 node 进程复用设备令牌/随机表，避免每次重启导致 `a3`/`a6` 漂移），stdin 逐行喂请求、stdout 逐行收签名。

去掉 `--sig-only` 就发真实请求，但会被网关 403 —— 这正是需要 `fetch_data.py` 的原因。

---

## 三、Node 直接出签名

```powershell
node sign.js
```

输出 mtgsig + 字段解析。脚本 `H5guard_s3.js` 已内置（345KB，来自美团 CDN），改 `sign.js` 里的 `req` 即可签任意请求。

---

## 文件清单

| 文件 | 作用 |
|---|---|
| `fetch_data.py` | **主推**：真实浏览器拿数据，靠参数区分数据类型 |
| `meituan.py` | Python 调 JS 出 mtgsig（+ 尝试请求） |
| `sign.js` | Node 直接出签名 |
| `sign_server.js` | 常驻签名服务（供 Python 调用） |
| `env.js` | Node vm 补环境核心 |
| `H5guard_s3.js` | 内置真实 H5guard 脚本 |

## 补环境要点（env.js）

- 脚本把 `window` 当全局对象用，已把所有 JS 内置对象挂到 window/sandbox。
- native toString：大写构造 `function X() { [native code] }`、实例 `[object X]`。
- 自动化属性 webdriver/selenium 等 has trap 返回 false。
- 沙箱无 process/require/Buffer/module/global。
- DOM/Canvas/WebGL/字体探测全补。
- XHR/Headers/Request/Response/fetch 可实例化可 hook。
