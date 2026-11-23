import type { SecretStorage } from 'vscode';

const API_KEY_SECRET = 'deepseekApiKey';

/**
 * 清理复制时带入的首尾空白，保留密钥的完整内容。拒绝内部空白及不能直接用于请求头的字符。
 * @param value 用户粘贴的原始输入，或启动环境中的变量值。
 * @returns 可用于认证的密钥；空值或格式不合法时返回 undefined。
 */
export function normalizeHarnessApiKey(value: string | undefined): string | undefined {
  const key = value?.trim();
  return key && /^[!-~]+$/.test(key) ? key : undefined;
}

/** 读取本扩展的安全存储。未保存时返回 undefined，存储故障不能当成未配置。 */
export async function readStoredHarnessApiKey(secrets: Pick<SecretStorage, 'get'>): Promise<string | undefined> {
  try {
    return await secrets.get(API_KEY_SECRET);
  } catch {
    throw new Error('无法读取 DeepSeek API Key，请检查 VS Code 的安全存储。');
  }
}

/**
 * 原位保存或替换同一条安全存储记录。
 * @param input 密码框提交的完整输入。
 * @returns 校验失败时返回 false 并保留旧值；只有存储成功才返回 true，写入异常由调用方处理。
 */
export async function storeHarnessApiKey(secrets: Pick<SecretStorage, 'store'>, input: string): Promise<boolean> {
  const key = normalizeHarnessApiKey(input);
  if (key === undefined) return false;
  await secrets.store(API_KEY_SECRET, key);
  return true;
}

/** 删除存储中的密钥，不修改启动环境。 */
export async function clearHarnessApiKey(secrets: Pick<SecretStorage, 'delete'>): Promise<void> {
  await secrets.delete(API_KEY_SECRET);
}

/**
 * 每轮发送才读取凭据，避免扩展启动时缓存旧密钥。不修改宿主的 process.env。
 * @param secrets VS Code 安全存储的读取接口。
 * @param env 扩展启动环境，其中的密钥与地址仅在没有已保存密钥时使用。
 */
export async function readHarnessWorkerEnvironment(
  secrets: Pick<SecretStorage, 'get'>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  const stored = await readStoredHarnessApiKey(secrets);
  const key = normalizeHarnessApiKey(stored ?? env.DEEPSEEK_API_KEY);
  if (stored !== undefined && key === undefined) {
    throw new Error('已保存的 DeepSeek API Key 无效，请在侧栏替换。');
  }

  return {
    SystemRoot: env.SystemRoot,
    DEEPSEEK_API_KEY: key,
    // 使用已保存的密钥时，让 SDK 选择官方地址，防止启动环境把密钥发往自定义地址。
    DEEPSEEK_BASE_URL: stored === undefined ? env.DEEPSEEK_BASE_URL : undefined,
    NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS,
  };
}
