# DSH Code 隐私说明

更新日期：2026-12-24

DSH Code 是运行在本地桌面版 VS Code 中的扩展。本扩展不收费，也不提供代理或代管额度服务；模型调用使用使用者自备的 DeepSeek API Key 直连 DeepSeek 官方服务（未保存 Key 时允许通过 `DEEPSEEK_BASE_URL` 指向自建服务），费用由使用者与对应服务提供方结算。

## 发送给模型服务的数据

- 你输入的提示文本、图片（仅支持图片的模型）、引用的编辑器选区或文件片段；
- 工作区工具读取到的文件内容与搜索结果；
- 模型的工具调用参数、审批理由、命令执行的标准输出与标准错误（均为经截断、脱敏后的内容）；
- 会话上下文与用量统计。

以上数据由 VS Code 扩展进程经本机的 Harness CLI 子进程发送到模型服务。扩展开发者不接收、不存储这些数据，也不收集遥测；工作进程环境设置了 `DSH_TELEMETRY_DISABLED=1`。

## 本机保存的数据

- **DeepSeek API Key**：保存在 VS Code 的安全存储（SecretStorage）中，不写入项目文件、普通设置或聊天记录，也不显示在诊断日志中。清除 Key 可在命令面板运行 **DSH Code: 清除已保存的 DeepSeek API Key**。
- **聊天记录与快照**：保存在 VS Code 为扩展分配的私有存储目录（会话 JSON，以及用于“撤销本轮修改”的文件快照），按工作区与会话范围保存，不随工作区文件提交。
- **Harness 运行数据**：CLI 的 profile 补丁、历史与临时目录位于扩展私有存储的 `harness-home` 中；`stderr` 诊断只保留最近 200 行并脱敏。
- **运行环境配置**：`dshCode.harness.nodeExecutable`、`dshCode.harness.cliEntry` 等设置保存在 VS Code 用户设置中。

## 本机操作

- 工作区文件工具默认只读；文件写入与命令执行默认关闭，需使用者在用户设置中显式开启，并在每次操作时审批。
- `run_command` 以当前本机用户权限执行，不受文件或网络沙箱约束；命令造成的修改不进入撤销快照。请在开启前确认信任当前工作区与所输入的任务。
- 外部链接需在 VS Code 中确认后才会打开。

## 第三方

扩展依赖并调用 DeepSeek Harness SDK/CLI（`@deepseek-ai/dsh`）及 DeepSeek 模型服务，相关数据处理同时适用其条款与隐私政策；第三方组件许可见随扩展分发的 `dist/THIRD_PARTY_NOTICES.txt`。

如本说明有变更，将随扩展版本更新并在仓库中记录。
