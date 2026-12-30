# nife-webui

为正在运行的 **nife CLI** 提供浏览器界面。页面与终端共享会话、流式输出和审批对话框，也支持在同一进程中打开和切换多个后台会话。

## 快速开始

用户不需要编译，仓库已提交预构建的 `web/dist`。

```bash
# 全局安装扩展
nife install https://github.com/OliverMao/nife-webui

# 启动 nife，扩展会启动本地服务并打开浏览器
nife
```

在 CLI 中执行：

```text
/webui
```

随后使用终端输出的本地地址打开页面。默认端口为 `54321`。

其他安装方式：

```bash
# 本地仓库
nife install /absolute/path/to/nife-webui

# 仅本次运行有效，不写入持久化配置
nife -e https://github.com/OliverMao/nife-webui

# 更新已安装的扩展
nife update --extensions
```

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `/webui` | 启动桥接服务并打开 Web UI |
| `/webui off` | 关闭当前桥接服务 |
| `/webui auto on\|off` | 设置下次启动时是否自动开启和打开页面 |
| `/webui auto` | 查看自动启动设置 |
| `/webui pass <password>` | 设置访问密码 |
| `/webui pass` | 查看是否已设置密码 |
| `/webui pass off` | 移除密码，恢复带 `?t=TOKEN` 的链接 |

设置密码后，页面地址不再携带凭据，未登录访问者会看到登录页。首次启动时也可以直接设置密码；留空则跳过。

可用 `NIFE_WEBUI_PORT` 修改默认端口。单次启动不自动开启时可设置 `NIFE_WEBUI=0`。

## 主要功能

- **工作 / 聊天 / Agent**：在侧栏底部切换工作区，三种模式使用统一对话布局。聊天模式不调用工作工具。
- **新会话**：先在当前标签页编辑草稿，选择项目、模式和模型，首次发送才创建会话。切回历史后点击「新会话」可继续草稿，刷新页面会丢失未发送内容。直接在终端会话输入仍与 CLI 共享。
- **外观**：在设置中切换主题、界面密度和涂鸦背景。
- **常驻宠物奶盖**：点击奶盖可摸摸、喂鱼或让它打盹。拖动可以换位置，当前浏览器会分别记住宽屏和窄屏的位置。键盘聚焦奶盖后可用方向键移动、Home 键归位。在「设置 → 通用 → 常驻宠物」中可以关闭或归位。
- **多项目与多会话**：切换项目、搜索、置顶、重命名、删除，以及在回复进行时排队发送后续消息。
- **附件与渲染**：支持粘贴/拖拽图片和文件、Markdown、代码及数学公式渲染。
- **语音**：Omni LLM 语音输入、TTS 合成、音色库和语音参考。
- **图像**：生成、编辑图片，或以图片作为参考生成新图。
- **远程设备**：通过 SSH 在其他机器上执行工作会话的工具。
- **文件存储与公开访问**：兼容 S3 的对象存储，以及通过 nifetun 发布本地页面。

配置可通过设置页管理模型、同步、语音、图像生成、文件存储和 SSH 设备。常用配置文件包括：

```text
~/.nife/agent/models.json       # 模型及语音、图像等服务配置
~/.nife/agent/webui.json        # Web UI 与文件存储配置
~/.nife/agent/webui-hosts.json  # SSH 设备配置
```

## 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Enter` / `Shift+Enter` | 发送 / 换行 |
| `Ctrl/Cmd+K` | 搜索会话 |
| `Ctrl/Cmd+,` | 打开设置 |
| `Ctrl/Cmd+L` | 切换当前会话可用模型 |
| `Ctrl/Cmd+M` | 在 Work / Chat 之间切换 |
| `Ctrl/Cmd+Alt+N` | 打开或继续新会话草稿 |
| `Shift+Tab` | 切换思考级别 |

新建会话建议使用 `Ctrl/Cmd+Alt+N`，避免与浏览器可能占用的 `Ctrl/Cmd+N` 冲突。弹窗、设置、图片查看或搜索打开时，部分全局快捷键会暂停。

## 安全与隐私

- 桥接服务默认只监听 `127.0.0.1`。没有密码时，链接中的 `?t=TOKEN` 就是访问凭据，请勿随意分享。
- 通过 nifetun 发布的公开地址同样需要凭据；只有明确需要公开访问时才发布。
- “隐私对话”只控制本地会话是否保存，不能阻止模型服务商接收提示词，也不能阻止工具访问文件或外部服务。
- ModelHub 配置在保存或同步时会重新设置文件权限。Windows 使用系统自带的 Windows PowerShell 将文件访问权限定为当前账户，其他系统使用 `0600`。若 Windows 无法设置权限，保存会失败并保留原文件。
- 从旧版升级时，TTS 会在下次使用本地参考音频时更新带有 Windows 目录信息的缓存地址。旧版已上传的对象不会自动删除。
- SSH 密码会以明文保存在 `webui-hosts.json` 中，文件权限为 `0600`；优先使用密钥认证。
- S3 对象读取接口默认开放，上传对象的 key 应使用难以猜测的名称。临时上传文件位于 `~/.nife/cache/tmp/`，并在进程退出或清理时移除。

## 已知限制

- Web UI 的全局会话在 CLI 的项目级 `/resume` 列表中不可见，请从页面打开。
- Work 会话中的临时文件路径只在当前 nife 进程生命周期内有效；Chat 会把可读文本直接内联到消息中。
- Web 输入框不是所有 CLI 斜线命令的入口，模型、上下文压缩、新建和会话切换请使用页面控件或终端命令。
- 富文本同时粘贴文本和图片时，目前只保留图片。
- 设备会话不提供 `subagent` 工具，避免子代理意外在本机执行。

## 开发

```bash
npm install
npm test
npm run build
```

只修改 `web/src` 时才需要重新构建；`web/dist` 会随包发布。启动开发服务器并连接真实桥接服务：

```bash
WEBUI_TARGET=http://127.0.0.1:PORT npm run dev
# 按 /webui 输出的 PORT 和 TOKEN 打开
# http://127.0.0.1:5173/?t=TOKEN
```

测试需要现代 Node.js（已在 Node 25.1 上验证）。`extensions/` 包含服务端与工具扩展，`web/src/` 包含 React 前端（Vite + Tailwind CSS 4，界面复用 @vetta-org/ui 与 @vetta-org/theme-ui 的设计系统与组件），`web/dist/` 是预构建产物。
