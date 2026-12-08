# DSH Code 项目说明

DSH Code 是 VS Code 右侧的会话扩展，使用 TypeScript 扩展宿主和 React Webview。默认由官方 DeepSeek Harness SDK 驱动会话，支持工作区只读工具及活动时间线、Markdown 回复、图片输入、停止生成、经授权的编辑器和文件引用、模型与推理档位切换，以及重载后的会话恢复。也可显式选择本地演示。

SDK 使用标准输入输出与它启动的同版本 Harness CLI 通信。扩展不安装 DSH 原生插件，也不连接用户已正常启动的 `dsh web`、使用其令牌或共享原有 Web 会话。SDK 支持的连接方式见[官方 SDK 使用文档](https://unpkg.com/@deepseek-ai/dsh-sdk-client@0.2.2-rc.5/README.zh.md#use-this-package)。

## 在 VS Code 中运行

从源码开发需要本地桌面版 VS Code 1.147 或更新的 1.x、独立 Node.js 24.9 或以上、pnpm 12.14，以及有模型访问权限的 DeepSeek API Key。在项目目录执行：

```powershell
pnpm install --frozen-lockfile
pnpm build
code .
```

按 `F5` 启动扩展开发宿主。显示辅助侧栏并选择 **DSH Code**，也可从命令面板运行 `dshCode.chat.focus`。SDK 在首次发送时启动。入队前出错会保留草稿。无需 API Key 的演示可在 VS Code 用户设置中将 `dshCode.runtime` 设为 `demo`，然后重载窗口。

### 保存和替换 API Key

在右侧聊天栏顶部点击钥匙图标（**设置 DeepSeek API Key**），在 VS Code 的密码框中粘贴完整 Key，按 `Enter` 保存。再次点击同一图标即可替换；取消不会修改已保存的 Key。输入只去除首尾空白，不截断密钥。Key 保存在当前 VS Code 环境的扩展安全存储中，不写入项目、普通设置或聊天记录。保存成功表示已写入本机，模型服务在实际发送时验证 Key。

已保存的 Key 从下一轮发送开始生效，无需重启，并且只用于 DeepSeek 官方服务。仍可在启动 VS Code 前通过 `DEEPSEEK_API_KEY` 配置凭据；没有已保存的 Key 时才会读取该变量及可选的 `DEEPSEEK_BASE_URL`。自定义服务应使用自己的凭据，不要将官方 Key 发给第三方。要恢复环境变量模式，在命令面板运行 **DSH Code: 清除已保存的 DeepSeek API Key** 并确认。若修改了启动环境变量，完全退出 VS Code 后从已配置变量的终端重新打开。

### 本机路径

| 用途 | VS Code 用户设置 | 环境变量 | 未配置时 |
| --- | --- | --- | --- |
| 独立 Node.js | `dshCode.harness.nodeExecutable` | `DSH_CODE_NODE_EXECUTABLE` | 在 `PATH` 的绝对目录中找 Node |
| 匹配的 CLI 入口 | `dshCode.harness.cliEntry` | `DSH_CODE_CLI_ENTRY` | 从扩展项目依赖中解析 SDK 自带的 CLI |

路径设置仅接受本机绝对路径，用户设置优先于环境变量。`pnpm package:vsix` 生成的包包含 SDK 工作进程，但不捆绑 CLI。安装 VSIX 后通常需要手动将 CLI 入口指向已安装的 `@deepseek-ai/dsh` 包内的 `lib/bin.js`。本版要求 `0.2.2-rc.5`，兼容版本跟随 `package.json` 中固定的 SDK 依赖，不自动调用全局 `dsh` 或下载 CLI。

在已安装项目依赖的目录中，可取出匹配的 CLI 路径供 VSIX 使用：

```powershell
$env:DSH_CODE_CLI_ENTRY = node -e "const fromSdk = require('node:module').createRequire(require.resolve('@deepseek-ai/dsh-sdk-client/package.json')); console.log(fromSdk.resolve('@deepseek-ai/dsh/lib/bin.js'));"
```

从该 PowerShell 启动 VS Code，或将输出路径填入 `dshCode.harness.cliEntry` 的用户设置。

### 编辑器引用

- 在编辑器右键菜单选择 **DSH Code: 引用选区** 或 **引用当前文件**。Windows 和 Linux 的快捷键分别是 `Ctrl+Alt+Shift+J` 和 `Ctrl+Alt+Shift+K`，macOS 使用 `Cmd` 代替 `Ctrl`。资源管理器的文件右键菜单也可加入引用，侧栏的文件选择器仍可使用。
- 空白对话提供「解释选区」「审阅当前文件」和「修复建议」，加入引用并生成待发送草稿。点击输入区的引用标签可回到文件或选区。
- 编辑器入口要求受信任的本地工作区，选区须为单个连续选区。每轮最多引用 6 个 UTF-8 附件，每项最多 32 KiB。未保存的缓冲区会单独标注，引用后如果内容版本发生变化，需要重新加入。默认在发送前确认要提交的文本范围。

### 图片输入

- 选择 Flash 后可以在输入框粘贴或拖入图片，也可通过添加图片按钮选择文件。支持 PNG、JPEG、WebP 和 GIF，单张最多 2 MiB，每轮最多 3 张。可随文字一起发送，也可单独发送图片。
- 草稿区显示缩略预览。切换到 V4 Pro 后草稿图片保留，移除图片或切回 Flash 后即可发送。侧栏聊天记录只保存图片引用标签，Harness 的续聊附件由 SDK 自身管理。

### 模型和会话

- 侧栏通过 SDK 启动 `sdk-minimal`，并在启动补丁中启用 Harness 内置身份声明。新会话的系统提示词以 `You are an AI agent powered by DeepSeek Harness.` 开头。安装新版 VSIX 后重载 VS Code，点击新建对话可在独立的上下文中复测。
- Flash、V4 Pro 的目录窗口均为 1,048,576 tokens。Flash 支持图像，V4 Pro 支持文本。图片能力显示在模型列表中。推理强度支持关闭、低、高、最高，默认高，下一轮发送时生效。
- 窗口显示最近一次模型请求上报的输入，计算时包含缓存读写。悬停或展开用量可看本轮与会话累计的未缓存输入、输出、缓存读和缓存写。本轮汇总工具调用前后各次模型请求已上报的用量。窗口上限缺失时使用模型目录值，演示用量标注为估算。
- 当前对话按工作区和运行模式保存在 VS Code 本地存储。重载后恢复最近至多 200 条完整消息（总量上限 4 MiB）、附件标签、模型、推理档位和会话累计用量。草稿、当前附件和授权需重新设置。
- 模型、凭据、服务地址匹配且旧 SDK 会话可用时，下一轮自动续聊。切换模型或失去旧上下文时，旧消息继续显示，侧栏标记上下文重置。新建对话清空当前本地聊天记录。

### 停止生成与查看回复

- 生成时点击停止按钮，或在侧栏内按 `Esc`。显示「已停止」后可以继续提问。已经入队的用户消息留在原会话，尚未入队的草稿保留在输入框。
- 提交超过 10 秒未收到宿主确认时，侧栏保留草稿并提供重试。新建对话收到宿主确认后才清空草稿。运行失败可在错误旁重试上一轮，沿用原问题、图片和文件引用。文件会按当前权限重新校验。
- Harness 回复支持 Markdown 列表、表格和代码高亮。每个代码块右上角可复制。HTTP(S) 外链须在 VS Code 确认，行内代码中的相对路径（如 `src/extension.ts:26`）可打开受信任的本地工作区文件。在多根工作区中，路径须指向唯一文件。

### 工作区只读工具

- 受信任的本地工作区启用 `read`、`glob` 和 `grep`。多根工作区使用第一个文件夹作为会话 `cwd`，侧栏显示当前范围。工具返回的文件片段随会话发送给所选模型。引用权限仍作用于手动添加的附件。
- `read` 返回带行号的 UTF-8 文本，单文件最多 1 MiB，每次最多 200 行和 16 KiB 输出。`glob` 匹配相对路径，`grep` 区分大小写按字面搜索。三个工具仅访问首根内的普通文件，跳过链接、版本控制目录、`node_modules` 和常见凭据文件。
- 工具活动按调用顺序显示在对应提问后。展开卡片可查看文件名、状态、耗时及失败原因。停止时正在运行的卡片标为已取消，结束状态及摘要随聊天记录保存。
- 受限模式或工具补丁加载失败时，侧栏提示原因并使用无工作区工具的隔离会话。CLI 版本不匹配时，使用可用的匹配 CLI 进入隔离会话。缺少可用的匹配 CLI 时，文字请求使用带标记的本地演示，图片请求提示配置匹配的 CLI。升级后首次续用旧隔离会话时，侧栏保留已有消息并标记上下文重置。[变更记录](CHANGELOG.md)

### 工作区写入审批

- `dshCode.workspace.write` 默认关闭。在 VS Code 用户设置中开启后，下一轮可在受信任的本地首个工作区文件夹请求 `write` 或 `edit`。侧栏显示当前档位，手动引用文件的读取权限独立生效。
- 每次写入都需在侧栏选择「允许一次」或「拒绝」。审批显示工具、可识别的目标路径和模型理由，60 秒未决定会自动拒绝。停止会取消待处理审批。
- 写入仅限已有目录下的普通 UTF-8 文本文件，每轮最多 10 个目标，单文件最多 1 MiB。越界、链接和敏感文件在审批前即被拒绝，批准后还会复核文件和目录是否发生变化。批量补丁、移动、删除、diff 和撤销暂不可用。M3 真模型及远端 CI 验收状态见[M3 验收记录](docs/M3验收记录.md)。

### 验证和调试

`pnpm typecheck` 检查类型，`pnpm test` 运行单元测试，`pnpm build` 后用 `pnpm test:harness` 验证实际 SDK 与本机模拟模型通信。Forgejo 在推送和 PR 上执行同一组检查。回环使用合成凭据，覆盖模型参数、图片内容块、用量、停止、会话恢复、工具边界、写入审批和降级。

启动失败时可从命令面板运行 **DSH Code: 运行诊断**。`DSH Code` 输出频道显示 Node 和 CLI 版本、会话及进程 `cwd`、实际启动补丁和最近 200 行脱敏后的 worker stderr。当前扩展运行中的审批记录显示工具名、结果和时间。

Windows 下已通过扩展使用的工作进程完成一次官方 Flash 模型调用，取得真实回复和用量。VS Code 侧栏的真实模型操作及 Pro 模型仍需验收，详见[项目计划](docs/项目计划.md)。

## 目录和职责

| 位置 | 归属 | 职责 |
| --- | --- | --- |
| `src/extension.ts` | VS Code 扩展入口 | 组装 SDK 或演示执行器并注册聊天视图 |
| `src/shared/protocol/` | VS Code 宿主和 Webview 公共 | 定义两端共用的消息、状态与输入约束 |
| `src/extension/chat/`、`src/extension/webview/` | VS Code 宿主私有 | 分别处理会话及授权、Webview 消息和资源 |
| `src/extension/harness/` | SDK 适配私有 | 校验启动配置、管理凭据、工作进程和诊断，投影回复与工具活动 |
| `src/extension/harness/workspace/` | CLI 工作区工具私有 | 通过启动补丁注册只读操作，校验路径并限制文件扫描与输出 |
| `src/webview/features/chat/`、`src/webview/platform/` | VS Code Webview 私有 | 分别处理聊天交互、VS Code 消息接口 |
| `scripts/`、`test/` | 构建与验证 | SDK 回环测试、VSIX 许可和单元回归 |

## 开发约定

- 函数完成一项明确任务，文件集中承载一类职责。只有存在真实复用场景时才提取公共模块。
- 以中文注释说明职责、参数和返回值，重点记录接口边界、设计原因和容易遗漏的限制。
- 阶段目标和验收状态变更时更新[项目计划](docs/项目计划.md)。将验证证据和可执行的后续任务同步到[项目记忆与交接](docs/项目记忆与交接.md)。
