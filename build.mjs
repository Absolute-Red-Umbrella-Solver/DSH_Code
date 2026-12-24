import { writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

// VS Code 宿主、SDK 工作进程和 Webview 各自使用对应运行环境的模块格式。
const bundles = await Promise.all([
  build({
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.cjs',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    external: ['vscode'],
    sourcemap: true,
    metafile: true,
  }),
  build({
    entryPoints: ['src/extension/harness/harnessWorker.ts'],
    outfile: 'dist/harness-worker.mjs',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    sourcemap: true,
    metafile: true,
  }),
  build({
    entryPoints: ['src/extension/harness/workspace/workspaceToolsPlugin.ts'],
    outfile: 'dist/harness-workspace-tools.mjs',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    sourcemap: true,
    metafile: true,
  }),
  build({
    entryPoints: ['src/webview/main.tsx'],
    outdir: 'dist/webview',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    jsx: 'automatic',
    // Webview 的图片策略只允许 data:，将本地 PNG 内联到引用它的资源中。
    loader: { '.png': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
    sourcemap: true,
    metafile: true,
  }),
]);

// 记录各产物实际引用的依赖文件，打包时据此收集第三方许可。
const bundledInputs = bundles.flatMap(({ metafile }) =>
  Object.values(metafile.outputs).flatMap(({ inputs }) => Object.keys(inputs)),
);
await writeFile('dist/bundle-inputs.json', JSON.stringify([...new Set(bundledInputs)].sort()));
