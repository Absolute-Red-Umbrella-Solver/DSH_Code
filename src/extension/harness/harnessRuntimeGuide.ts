import * as vscode from 'vscode';
import { probeHarnessRuntime } from './harnessRuntimeProbe.ts';
import {
  HARNESS_CLI_INSTALL_COMMAND, MIN_HARNESS_CLI_VERSION, type HarnessLaunch,
} from './readHarnessLaunch.ts';

const OPEN_SETTINGS = '打开设置';
const COPY_COMMAND = '复制安装命令';
const OPEN_GUIDE = '查看安装说明';
const SETUP_ACTION = '配置运行环境';
const README_SECTION = '安装与使用（Windows 内测）';

let onboardingPrompted = false;

/**
 * 显式命令“配置运行环境”：就绪时报告版本与路径，否则给出可复制的安装步骤。
 * @param readLaunch 启动路径解析器；演示模式下由调用方处理。
 * @param extensionUri 用于打开随扩展分发的 README。
 */
export async function configureHarnessRuntime(
  readLaunch: () => Promise<HarnessLaunch>, extensionUri: vscode.Uri,
): Promise<void> {
  const probe = await probeHarnessRuntime(readLaunch);
  if (probe.ok) {
    const { nodeVersion, cliVersion, cliEntry } = probe.launch;
    void vscode.window.showInformationMessage(
      `DSH Code 本机环境检查通过：Node.js ${nodeVersion}，Harness CLI ${cliVersion}（${cliEntry}）。`,
    );
    return;
  }
  await showSetupGuide(probe.reason, extensionUri);
}

/**
 * 激活后检查一次运行环境；未就绪时给出非阻塞提示，避免每次打开窗口都弹窗，就绪时不打扰用户。
 */
export async function promptRuntimeOnboarding(
  readLaunch: () => Promise<HarnessLaunch>, extensionUri: vscode.Uri,
): Promise<void> {
  if (onboardingPrompted) return;
  onboardingPrompted = true;
  try {
    const probe = await probeHarnessRuntime(readLaunch);
    if (probe.ok) return;
    const selection = await vscode.window.showWarningMessage(
      `DSH Code 运行环境未就绪：${probe.reason}`,
      SETUP_ACTION, OPEN_GUIDE,
    );
    if (selection === SETUP_ACTION) await configureHarnessRuntime(readLaunch, extensionUri);
    else if (selection === OPEN_GUIDE) await openReadme(extensionUri);
  } catch {
    // 引导失败不能影响扩展激活。
  }
}

async function showSetupGuide(reason: string, extensionUri: vscode.Uri): Promise<void> {
  const steps = [
    `DSH Code 需要本机 Node.js 和 Harness CLI（@deepseek-ai/dsh，最低 ${MIN_HARNESS_CLI_VERSION}）。`,
    '1. Node.js 至少为 24.9，且需满足 CLI 的 engines.node，内测建议使用 24.22.3。',
    `2. 如未安装兼容的 CLI，在终端执行：${HARNESS_CLI_INSTALL_COMMAND}`,
    '3. 执行 npm root -g 查看全局包目录，把其中 @deepseek-ai\\dsh\\lib\\bin.js 的绝对路径填入用户设置 dshCode.harness.cliEntry。',
    '4. 如果 Node.js 不在 PATH 中，把 node.exe 的绝对路径填入用户设置 dshCode.harness.nodeExecutable。',
    '5. 完成后重新运行命令“DSH Code: 配置运行环境”复检。',
  ];
  const selection = await vscode.window.showWarningMessage(
    `DSH Code 运行环境未就绪：${reason}`, { modal: true, detail: steps.join('\n') }, COPY_COMMAND, OPEN_SETTINGS, OPEN_GUIDE,
  );
  if (selection === COPY_COMMAND) {
    await vscode.env.clipboard.writeText(HARNESS_CLI_INSTALL_COMMAND);
    void vscode.window.showInformationMessage(`已复制安装命令：${HARNESS_CLI_INSTALL_COMMAND}`);
  } else if (selection === OPEN_SETTINGS) {
    await vscode.commands.executeCommand('workbench.action.openSettings', 'dshCode.harness');
  } else if (selection === OPEN_GUIDE) {
    await openReadme(extensionUri);
  }
}

/** 打开随扩展分发的 README；打开失败时退回提示文档位置。 */
async function openReadme(extensionUri: vscode.Uri): Promise<void> {
  try {
    const readme = vscode.Uri.joinPath(extensionUri, 'README.md');
    await vscode.window.showTextDocument(readme, { preview: true });
  } catch {
    void vscode.window.showInformationMessage(`请查看扩展目录中的 README.md「${README_SECTION}」一节。`);
  }
}
