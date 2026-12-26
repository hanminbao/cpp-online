# cpp-online — 自托管在线 C++ 编译器

一个轻量、免登录、无广告的在线 C++ 编译器。写代码 → 点运行 → 看结果。

## 本地运行

```bash
cd cpp-online
node server.js
```

然后打开浏览器访问：<http://127.0.0.1:3000>

> 端口可用环境变量修改：`PORT=8080 node server.js`

## 功能

- 单文件 C++ 代码编辑器（`main.cpp`），带行号、当前行高亮、错误行/警告行标记
- **代码补全**（`Tab`/`Enter` 接受，`Esc` 关闭，`Ctrl+Space` 手动触发）：
  - 前缀补全：关键字、标准库符号、局部变量/函数/结构体成员、代码片段
  - 成员补全：`v.` / `p->` / `Type::`，能推断 `vector<int>`、`std::map`、`string`、自定义 struct、`auto` 等类型
  - 片段模板：`fori` / `for` / `if` / `main` / `vec` / `sort` / `lambda` 等，带占位符可连续 `Tab` 跳转
  - 缺失的 `#include` 会在补全时自动补齐（如搜索 `sort` 自动加 `<algorithm>`）
- 一键编译并运行，**实时流式输出**（编译错误、程序输出边跑边出）
- 编译错误里的 `main.cpp:行:列` 可点击直接跳到出错位置
- 支持标准输入（stdin）
- 编译选项：C++ 标准（c++11/14/17/20/23）、优化级别（O0-O3）、警告开关
- 模板库：Hello World / 求和 / 排序 / 斐波那契 / 单词统计
- 编辑辅助：自动缩进、括号/引号自动补全、`Ctrl+/` 注释切换、`Tab`/`Shift+Tab` 整块缩进
- 「格式化」按钮（按花括号层级自动重排缩进，`Ctrl+Shift+F`）
- 运行可取消（`Esc` 或「取消」按钮）
- 最近 12 次成功运行的代码历史（模板右侧「历史」下拉，可一键恢复）
- 运行耗时（编译 ms / 运行 ms）与编译缓存命中提示
- 下载 `main.cpp`、复制输出
- 代码自动保存在浏览器 localStorage（刷新不丢）
- `Ctrl+Enter` 运行，`Ctrl+S` 保存
- 服务端每次编译/运行使用独立临时目录，带超时与输出长度限制

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/compiler` | 编译器信息 + 可选标准/优化级别 |
| GET | `/api/health` | 健康检查 + 缓存条目数/并发数 |
| POST | `/api/run` | `{code, stdin, options}` → 编译运行结果（一次性 JSON） |
| POST | `/api/run-stream` | 同参数，SSE 流式返回 `compile-output` / `run-output` / `result` 等事件 |

## 编译器

服务端需要一个 `g++`。查找顺序：

1. 环境变量 `CXX`（如 `CXX=C:\path\to\g++.exe`）
2. 系统 `PATH` 里的 `g++` / `clang++`
3. 项目自带的便携编译器：`tools/winlibs/<版本>/bin/g++.exe`

未找到编译器时，页面右上角会显示「未找到编译器」，`/api/compiler` 返回 `null`。

## 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址（公网部署改 `0.0.0.0`） |
| `CXX` | — | 指定编译器路径 |

## 安全提醒

这是面向**个人/本地使用**的轻量实现：每次请求独立临时目录、编译 15s / 运行 3s 超时、输出 64KB 上限。

如果你要让**陌生人**使用，务必再加一层隔离（Docker 容器、禁网、降权、只读文件系统、cgroup 限额等），并把 `HOST` 放到反向代理后。

## 免费托管思路

后端需要跑 `g++`，纯静态托管（GitHub Pages / Netlify）放不了后端。可选：

- **容器平台**（如 Fly.io / Render / Railway 等支持 Docker 的免费/低价方案）—— 需要一个 Dockerfile 和 `g++`
- **一台小 VPS**（低至十几元/月）—— 装 `g++` 后 `node server.js` 即可
- 国内平台需备案/实名，按你实际情况选

部署时把 `HOST=0.0.0.0`，并限制访问来源。

## 目录结构

```
cpp-online/
├─ server.js        # Node 后端：静态文件 + /api/run + /api/run-stream（SSE）
├─ public/
│  ├─ index.html
│  ├─ style.css
│  ├─ app.js        # 编辑器主逻辑
│  └─ lib/
│     ├─ cxxlib.js          # 标准库/成员/片段/包含头数据
│     ├─ completion.js      # 纯补全引擎（前缀、成员、类型推断）
│     └─ autocomplete-ui.js # 补全弹窗 UI 与键盘交互
├─ package.json
└─ README.md
```

## 测试

`tools/` 下（在 workspace 根目录运行）：

- `node tools/test_completion.js` — 补全引擎单元测试（37 项）
- `node tools/test_ac_ui.js` — 无头浏览器补全弹窗 UI 测试（14 项）
- `node tools/test_ui.js` — 无头浏览器整体 UI 测试（20 项）
- `node tools/test_stream.js` — SSE 流式与并发去重测试
- `node tools/test_v2.js` — 后端选项/缓存/超时测试（10 项）
- `node tools/shot_ac.js` — 截取补全弹窗截图

> 测试需要本地服务运行在 <http://127.0.0.1:3000>（`cd cpp-online && node server.js`），并安装 Microsoft Edge。
