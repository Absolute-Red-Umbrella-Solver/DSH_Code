import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = new URL('../dist/', import.meta.url);
const project = fileURLToPath(new URL('../', import.meta.url));

/**
 * 从 esbuild 记录的产物输入定位 npm 包。使用最后一层 node_modules，
 * 同时支持直接依赖、作用域包和 pnpm 的传递依赖布局。
 * @param {string} source 进入构建产物的输入路径。
 * @returns {string[]} 第三方包目录的绝对路径。本项目自身的输入返回空数组。
 */
function findPackageRoot(source) {
  const segments = resolve(project, source).split(sep);
  const modules = segments.lastIndexOf('node_modules');
  if (modules < 0) return [];
  const packageSegments = segments[modules + 1]?.startsWith('@') ? 2 : 1;
  return [segments.slice(0, modules + 1 + packageSegments).join(sep)];
}

/**
 * 读取包中随源码发布的完整许可文本。只保留包名、版本与声明文本，避免把本机路径写入 VSIX。
 * @param {string} root 包目录的绝对路径。
 * @returns {Promise<{label: string, text: string}>} 可写入第三方声明的内容。
 */
async function readNotice(root) {
  const { name, version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const label = `${name}@${version}`;
  const files = await readdir(root, { withFileTypes: true });
  const licenseNames = files
    .filter((file) => file.isFile() && /^(licen[cs]e|copying)(?:[.-].+)?$/i.test(file.name))
    .map((file) => file.name)
    .sort();
  if (licenseNames.length === 0) {
    throw new Error(`未找到已打包依赖 ${label} 的许可文件。`);
  }
  const texts = await Promise.all(licenseNames.map((file) => readFile(join(root, file), 'utf8')));
  return { label, text: texts.map((text) => text.trim()).join('\n\n') };
}

const bundledInputs = JSON.parse(await readFile(new URL('bundle-inputs.json', dist), 'utf8'));
const packageRoots = [...new Set(bundledInputs.flatMap(findPackageRoot))];
const notices = await Promise.all(packageRoots.map(readNotice));
const byPackage = new Map(notices.map(({ label, text }) => [label, text]));
const sections = [...byPackage.keys()].sort().map((label) => `${label}\n\n${byPackage.get(label)}`);
const content = ['Third-Party Notices', ...sections].join('\n\n---\n\n');
await writeFile(new URL('THIRD_PARTY_NOTICES.txt', dist), `${content}\n`);
