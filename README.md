# Serial Studio · 现代串口调试工作台

基于 Web Serial API + 本地 Python 桥接的调试工作台:串口零配置即开即连,并支持蓝牙 BLE GATT 外设调试。六套主题(默认极光白昼 + 125% 显示大小)、界面 80%–200% 可调缩放,HEX 与 ASCII 双向视图,自带帧聚合、校验和、循环发送、快捷指令与速率曲线。

![界面](screenshot.png)

## 快速开始

```bash
# 方式一:双击 启动.bat(自动找 Python 并打开浏览器)
# 方式二:
python serve.py          # 默认 http://127.0.0.1:8787
python serve.py --port 9000 --no-browser
# 方式三:
npm start
```

浏览器要求 **Chrome / Edge 89+**。Web Serial 只在安全上下文可用,所以必须经 `http://127.0.0.1` 或 `https://` 访问 —— 直接双击 `index.html`(file://)拿不到串口权限。

没硬件也能体验:打开 <http://127.0.0.1:8787/?demo=1>,或点左侧「启动模拟设备」。模拟器支持 `AT` `ATI` `VER` `STAT` `RESET` `LED` `HELP` 七条命令,并每 3 秒主动上报一行温度/电压/RSSI。

## 桌面版（WebView2，推荐）

桌面版默认推荐「系统自带 Edge WebView2 + 进程内本地后端」：用 `pywebview` 调系统 WebView2 内核开原生独立窗口，后端直接在本进程内启动 `serve.py` 的 HTTP/WebSocket 服务（不开 Python 子进程，也不随包分发 Chromium）。串口（pyserial）、蓝牙 BLE（bleak）逻辑与浏览器版完全一致；配置写入 `%APPDATA%\Serial Studio\config.json`（卸载后用户配置目录默认保留；单独跑 `python serve.py` 仍是项目根目录 `config.json`），localStorage 持久化目录为 `%APPDATA%\Serial Studio\webview2`（本地固定优先端口 `18753–18762`，被占用时自动退回随机端口）。

系统要求：Windows 10/11 且已安装 Microsoft WebView2 Runtime（Win11 与近年 Win10 一般已自带，本机已验证；若缺失可安装微软官方 WebView2 Runtime Evergreen 引导包，或改用下方 Electron 方案，不依赖系统 WebView2）。

### 直接拿安装包 / 单文件版

在 `dist-webview2/` 下（已构建时，实测仅 12.9–13.0 MB，比 Electron 版小约 90%）：
- `SerialStudio-WebView2-Setup-1.0.0.exe`（12.94 MB）：NSIS 安装包，默认装到 `%LOCALAPPDATA%\Programs\Serial Studio`（免管理员权限），也可改安装目录，自动建开始菜单和桌面快捷方式，带卸载程序（「设置-应用」列表可见）
- `SerialStudio-WebView2-1.0.0.exe`（13.03 MB）：免安装单文件 exe，拷到任意目录双击即用（首次运行自解压 Python 运行库到临时目录）

### 开发与自行打包

```bash
# 1. 安装 Python 依赖（串口 + BLE + pywebview + 打包器；pythonnet 随 pywebview 自动安装）
py -3.12 -m pip install pyserial bleak pywebview pyinstaller

# 2. 开发直接起窗口（改前端 JS 后先 node build.mjs 同步 index.html 内联脚本）
node build.mjs
py -3.12 desktop.py        # 或 npm run webview:dev（需 PATH 中 python 指向真实解释器）
# 需要 WebView2 开发者工具时：SERIAL_STUDIO_DEBUG=1 py -3.12 desktop.py

# 3. 一键打包单文件 exe + NSIS 安装包到 dist-webview2/
npm run dist:webview
# 只打单文件 exe（不调用 makensis）：
npm run dist:webview:only-exe
# 端到端测试（需先打包）：验证页面渲染、HTTP/WS 桥、localStorage 持久化、关窗退出、NSIS 静默装卸
npm run test:webview
```

打包说明：
- `scripts/build-webview2.mjs` 内部先跑 `node build.mjs`，再用 PyInstaller `--onefile --windowed` 把 `desktop.py` 与前端静态资源、`icon.ico` 打成单文件（产物在 `dist-webview2/`）。
- 安装包通过本机 NSIS 的 `makensis.exe` 生成（脚本会依次查找环境变量 `MAKENSIS`、PATH、以及 electron-builder 缓存目录中的 makensis；找不到时只产出免安装单文件 exe 并提示跳过安装包）。也可通过环境变量 `MAKENSIS=<makensis.exe 路径>` 显式指定。
- 安装包与 exe 均未做代码签名，首次运行可能触发 Windows SmartScreen 提示（属未签名软件的常见现象）。

## 桌面版（Electron 备选方案）

若目标机器没有 WebView2 Runtime、或希望完全自包含 Chromium 运行时，可改用 Electron 方案：「Electron 窗口壳 + 内嵌 Python 后端子进程」，前端从 `http://127.0.0.1:<随机端口>/` 加载，串口与蓝牙逻辑同样复用。配置同样写到 `%APPDATA%\Serial Studio\config.json`。代价是包体约 115–126 MB（自带整套 Chromium）。

### Electron 产物（`dist/` 目录）

在 `dist/` 下（已构建时）：
- `SerialStudio-Setup-1.0.0.exe`：NSIS 安装包，可选安装目录，自动创建开始菜单和桌面快捷方式，带卸载程序
- `SerialStudio-Portable-1.0.0.exe`：免安装单文件版，双击即开独立桌面窗口（首次运行会自解压到临时目录，启动稍慢几秒）

### 从源码构建 Electron 版

环境要求：Node 18+、Python 3.12（本机推荐用 `py -3.12`，避开 WindowsApps 的 `python` 占位 stub）。

```bash
# 1. 安装 Python 依赖（串口 + BLE + 打包器）
py -3.12 -m pip install pyserial bleak pyinstaller

# 2. 安装 Electron 与 electron-builder（国内网络建议先配镜像加速二进制下载）
npm install
# 若 Electron 二进制下载慢/失败，可执行（默认 npmmirror 镜像）：
npm run setup:electron
# electron-builder 下载 Electron/NSIS 慢时，打包前可设镜像（PowerShell）：
# $env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"

# 3. 开发调试：Electron 窗口默认用 Python 源码跑 serve.py（避免改代码后旧后端 exe 静默遮蔽）
#    解释器优先选 VIRTUAL_ENV / 项目 .venv / py -3.12 中已装 pyserial+bleak 的环境
#    如需测试预打包后端：PowerShell 下 $env:SERIAL_STUDIO_DEV_PREBUILT="1"
npm run electron:dev

# 4. 一键产出 NSIS 安装包 + Portable 单文件到 dist/
#    内部会先执行 node build.mjs 和 PyInstaller 打后端 exe 到 backend-dist/，再执行 electron-builder
npm run dist
# 也可只打其中一种：npm run dist:nsis 或 npm run dist:portable
```

说明：
- `npm run electron:dev` 由 `scripts/electron-dev.mjs` 启动，会自动清除终端里可能存在的 `ELECTRON_RUN_AS_NODE` 环境变量；若绕过脚本直接敲 `electron .`，在注入了 `ELECTRON_RUN_AS_NODE=1` 的终端里需先手动清除（PowerShell：`Remove-Item Env:ELECTRON_RUN_AS_NODE`；bash：`unset ELECTRON_RUN_AS_NODE`）。
- 开发模式下后端配置写到 Electron 的 `userData`（`%APPDATA%\Serial Studio\config.json`），不污染项目根目录的 `config.json`；单独运行 `python serve.py` 行为不变（仍写项目根目录 `config.json`）。
- 桌面版当前仅支持 Windows x64（后端 PyInstaller 打包参数和 electron-builder target 均面向 win x64）。
- 桌面链路测试：`npm run test:python`（Python 后端/BLE 单测）、`npm run test:electron`（Electron 正常启停 + 启动失败故障注入，不需要先打安装包）。

## 功能

**连接**
- 端口下拉列表来自已授权设备,插拔自动刷新;首次连接弹系统选择框,授权后同一站点免二次确认
- 波特率常用值 9600 → 2000000,数据位 7/8,校验 None/Even/Odd,停止位 1/1.5/2,流控 None/硬件/软件
- DTR / RTS 手动置位,可做 ESP32 等板子的复位时序
- 设备拔出自动断开并提示,不会卡在假连接状态
- 连接方式支持「串口 / 蓝牙 BLE」一键切换,两套参数互不干扰
- BLE 扫描附近设备(显示名称/MAC/RSSI),连接时自动匹配 NUS 等 GATT 服务;连接后可下拉切换 Service / Notify / Write 特征而无需重连
- BLE 写入按链路 MTU 自动分包,通知数据复用 24ms 切帧、HEX/ASCII 视图、校验和、循环发送与快捷指令

**接收**
- HEX / ASCII 一键切换,同一份数据两种视图
- 按空闲 24ms 切帧:高波特率下自动归并整行,不会逐字节刷屏;多行数据保持原样缩进
- 时间戳开关、关键字过滤(命中高亮 + `匹配/总数` 计数)、暂停刷新(暂停期间仍继续缓存)、清空
- 单条日志显示字节数;上限 2000 条,超出丢弃最旧
- 导出为 `.log`,每行带时间戳与方向,方便贴进工单

**发送**
- ASCII 模式可追加行尾 `无 / LF / CRLF`,HEX 模式按字节精确发送(不偷偷加换行)
- 输入校验:`48 65`、`4865`、`0x48,0x65` 都认,非法字符与奇数字节会直接报错而不是发脏数据
- 校验和:`CRC16/Modbus`(小端)、`SUM8`、`XOR8`,发送前自动追加
- 循环发送可设间隔;历史记录 `↑` / `↓` 回翻
- 快捷指令:常用命令存成本地按钮,一键发出,支持增删与 HEX 模式

**观测**
- 收发字节数、帧数、运行时长、实时速率(B/s)
- 双序列滚动速率曲线,canvas 绘制,随窗口自适应

**外观**
- 顶栏调色板按钮打开「外观」:暗夜极光 / 极光白昼 / 深海蓝调 / 星云紫 / 琥珀终端 / 樱粉晨光 六套主题,点选即时生效
- 显示大小 80%–200%(5% 步进)滑块,另有 100% / 110% / 125% / 150% / 175% 预设;2K / 4K 屏建议 125%–175%
- 开箱默认「极光白昼」亮色主题 + 125% 显示大小;主题、缩放、串口参数、行尾、循环间隔、时间戳与 HEX/ASCII 视图自动保存,刷新后保持;窄窗口或高缩放下自动切换为紧凑布局

### 配置文件

- 用 `python serve.py` 或 `启动.bat` 打开时,设置自动保存到项目根目录的 `config.json`(带缩进的 UTF-8 JSON,可手工编辑);同时写一份到浏览器 `localStorage` 作兜底
- 每次修改先同步写 `localStorage` 并标记为待同步,约 200ms 防抖后写入 `config.json`,服务端确认成功才清除标记;网络错误、超时或 5xx 会自动退避重试(1s → 2s → 4s → 最长 8s)
- 没有待同步修改时启动优先读 `config.json`;文件缺失、接口不可用或内容不是合法 JSON 对象时退回 `localStorage`,两者都没有才用内置默认值。若上次写盘被关闭页面打断,下次启动以待同步的本地副本为准并自动补写,不会被旧文件覆盖。手工改完文件刷新页面即可生效,无需清浏览器缓存
- 损坏的配置文件不会导致页面崩溃,只读加载时也不会被覆盖;下一次在界面里改设置会用当前完整配置重写它
- 字段:`baud`、`dataBits`、`parity`、`stopBits`、`flow`、`eol`、`repeatMs`、`theme`、`uiScale`、`showTs`、`viewMode`,以及 BLE 相关 `transport`(`"serial"` 默认 / `"ble"`)、`bleAddress`(默认 `""`)、`bleService`、`bleRxChar`、`bleTxChar`(三个 UUID 字符串,默认 `""`,连接成功且特征匹配时自动采用,不存在则回退自动匹配)。`theme` 可取 `dark` / `light` / `ocean` / `violet` / `amber` / `rose`,`uiScale` 范围 80–200;非法主题或越界缩放会在内存中归一到可用值

## 快捷键

| 按键 | 作用 |
| --- | --- |
| `Ctrl` / `⌘` + `Enter` | 发送当前输入 |
| `Ctrl` + `K` | 清空日志 |
| `Ctrl` + `P` | 暂停 / 恢复刷新 |
| `↑` / `↓` | 输入框内回翻历史 |
| `Esc` | 关闭弹层,或断开串口 |

## 目录结构

```
serial-studio/
├── index.html          页面骨架与图标精灵
├── styles.css          设计令牌 + 六套主题 + 外观面板 + 响应式
├── js/
│   ├── format.js       纯函数:HEX/ASCII 编解码、校验和、格式化
│   ├── serial.js       Web Serial + /ws 串口桥 + /ws/ble 蓝牙通道 + 内置模拟设备
│   ├── logview.js      日志视图:切帧渲染、过滤高亮、导出
│   ├── send.js         发送面板:构造载荷、历史、循环、快捷指令
│   └── app.js          装配层:状态机、统计、图表、外观设置、快捷键
├── ble_bridge.py       BLE 桥接:bleak + /ws/ble(纯函数匹配/分包 + BleSession 会话)
├── desktop.py          WebView2 桌面入口:进程内启动 serve.py + pywebview 原生窗口
├── electron/
│   └── main.cjs        Electron 主进程(备选):拉起后端子进程、开窗口、退出时清理进程树
├── scripts/
│   ├── build-webview2.mjs   WebView2 单文件 exe + NSIS 安装包一键打包脚本
│   ├── installer-webview2.nsi  WebView2 版 NSIS 安装/卸载脚本
│   ├── build-backend.mjs  PyInstaller 后端打包脚本(产出到 backend-dist/,Electron 用)
│   ├── electron-dev.mjs   启动 Electron dev 并清除 ELECTRON_RUN_AS_NODE
│   └── setup-electron.mjs 安装/修复 Electron 二进制(默认走 npmmirror 镜像)
├── electron-builder.yml   electron-builder 配置(NSIS 安装包 + Portable,后端放 extraResources)
├── build/icon.ico      Windows 应用图标
├── backend-dist/       (构建产物,已 gitignore)后端 exe
├── dist/               (构建产物,已 gitignore)Electron 安装包与 Portable
├── dist-webview2/      (构建产物,已 gitignore)WebView2 单文件 exe 与 NSIS 安装包
├── test/smoke.mjs      format.js 断言(18 项)
├── test/ble_bridge_test.py   BLE 纯函数与 BleSession 单测(12 项,FakeBleakClient)
├── test/serial_ble_test.mjs  SerialManager BLE 通道单测(7 项,FakeWebSocket)
├── config.json         用户设置(默认极光白昼 + 125%,可手工编辑)
├── serve.py            本地服务器:静态文件 + /api/config + /api/ports + /api/ble + /ws + /ws/ble
└── 启动.bat            Windows 一键启动
```

`index.html` 里的脚本是由 `build.mjs` 从 `js/*.js` 合并内联的产物 —— 这样页面不发起外部 JS 请求,浏览器扩展(广告拦截、安全插件)也就无法用 `ERR_BLOCKED_BY_CLIENT` 拦掉它们。**改完 `js/` 下的源码要执行一次:**

```bash
node build.mjs
```

再刷新页面。源文件保持拆分是为了可读与可测(`test/smoke.mjs` 直接 import `js/format.js`)。

## 测试

```bash
npm test                                  # 依次跑 node test/smoke.mjs 与 node test/serial_ble_test.mjs
py -3.12 -m unittest test.ble_bridge_test test.serve_packaging_test -v
```

`smoke.mjs` 覆盖 HEX 解析的各种写法与报错、CRLF 归一、控制字符降级、非法 UTF-8 退化显示、`CRC16/Modbus` 标准校验值(`123456789` → `0x4B37`)、校验和字节序、字节格式化等(18 项);`serial_ble_test.mjs` 覆盖 BLE 连接握手、发送分包通道隔离、切换特征回执与错误、通知切帧、被动/主动断开、扫描与后端探测(7 项);`ble_bridge_test.py` 覆盖 UUID 归一、端点匹配、MTU 分包、扫描结果归一与 `BleSession` 连接/配置/写入/断连(12 项,不依赖真实蓝牙硬件)。

注:`test/` 目录没有 `__init__.py`,Python 3.12 下 `unittest discover -s test` 不会收集用例,请用上面的模块路径命令运行。

## 两种串口后端

启动后页面会先探测 `GET /api/ports`:

| 后端 | 条件 | 下拉框行为 |
| --- | --- | --- |
| **本地桥接**(默认) | `serve.py` 能 import `pyserial` | 直接列出系统全部 COM 口,点选即连 |
| Web Serial | 没有 pyserial,但浏览器支持 | 只能列出"已授权"端口,首次要走系统选择框 |

本地桥接装一次即可:

```bash
pip install pyserial
```

它由 `bridge.py` 实现:服务端用 pyserial 独占 COM 口,页面通过 `/ws` 一条 WebSocket 收发
(文本帧走 JSON 控制指令 `open` / `close` / `signals`,二进制帧就是串口原始字节)。
因为句柄在 Python 这边,浏览器的串口权限策略、扩展拦截都不再影响收发。

注意一个 COM 口同一时间只能被一方占用:本地桥接连上后,串口助手、Arduino IDE、
烧录工具再打开同一端口会报"拒绝访问"。

## 蓝牙 (BLE) 调试

BLE 由服务端 `ble_bridge.py` 通过可选依赖 `bleak` 实现,页面经 `/ws/ble` 与后端通信(二进制帧走原始收发,文本帧走 JSON 控制指令 `scan` / `connect` / `config` / `close`)。

`bleak` 是可选依赖,不装也能正常用串口(界面切到蓝牙时会提示安装并禁用蓝牙按钮)。要装到**实际运行 `serve.py` 的那个 Python**:

```bash
# 推荐用 Python 3.12(Windows 下 WinRT 预编译包匹配最稳)
py -3.12 -m pip install bleak
# 用哪个 python 启动 serve.py,就用哪个 python -m pip install bleak
```

- 支持 BLE 4.0+ GATT 外设(如 Nordic NUS 透传 `6E400001-…`、HM-10/CC2541 等);经典蓝牙 SPP 虚拟出的 COM 口请用「串口」模式直接连,不走 BLE 面板
- 使用步骤:连接方式选「蓝牙 BLE」→ 点右侧扫描按钮 → 下拉选设备 → 点「连接蓝牙」→ 自动选好服务/接收/发送特征(可在下拉框切换,免重连 GATT)→ 下方正常用 ASCII/HEX、行尾、校验和、循环与快捷指令发送。BLE 没有波特率与 DTR/RTS,对应控件自动隐藏或禁用
- 行为说明:单包负载上限为 `MTU-3`(最小按 20 字节),超长发送自动分包顺序写出;同时支持无响应/有响应写时优先无响应写;纯 Notify 特征的设备可只收不发(接收与发送特征至少保留一个);偏好的 `bleAddress` 与服务/特征 UUID 随 `config.json` 保存,换设备或 UUID 不存在时自动回退匹配

## Web Serial 模式下端口列表为空?

没有 pyserial 时会退回 Web Serial,它只显示**你授权过**的串口,不是系统里所有 COM 口 —— 这是权限模型,不是故障:

1. 点「连接串口」,在系统选择框里勾选设备并确认;之后该设备会常驻列表。
2. 选择框里也没有设备 → 装 USB 转串口驱动(WCH CH34x / CP210x / FTDI),在设备管理器确认有 COM 口。
3. 页面必须经 `http://127.0.0.1` 或 `https://` 打开,`file://` 拿不到权限。
4. 能选中但打不开 → COM 口被串口助手、Arduino IDE 等占用,先关掉。

本机当前系统串口可用 PowerShell 自查:

```powershell
Get-CimInstance Win32_SerialPort | Select-Object DeviceID, Name
```

## 已知限制

- Web Serial 仅 Chromium 系桌面浏览器支持,Firefox / Safari / 移动端不可用
- 数据位只开放 7 与 8:Web Serial 规范本身不支持 5/6 位
- 硬件流控依赖驱动的 RTS/CTS 行为,部分 USB 转串口芯片会在驱动层忽略
- 日志缓存在内存中,刷新页面即清空(快捷指令与发送历史例外,存在 localStorage)
- BLE 仅支持 GATT 外设,不含经典蓝牙 SPP 直连(SPP 请走系统虚拟串口)
- BLE 吞吐与单包长度受链路 MTU 与外设广播/连接间隔限制,不适用于要求固定波特率时序的场景
