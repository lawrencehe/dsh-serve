import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const path = relative => fileURLToPath(new URL(relative, import.meta.url))
const common = {
  bundle: true,
  platform: 'browser',
  target: 'es2022',
}

await Promise.all([
  build({
    ...common,
    entryPoints: [path('../src/client.ts')],
    outfile: path('../lib/client.js'),
    format: 'iife',
  }),
  build({
    ...common,
    entryPoints: [path('../src/chart-renderer.ts')],
    outfile: path('../lib/client.echarts.js'),
    format: 'cjs',
    minify: true,
    legalComments: 'none',
    banner: { js: '/*! Apache ECharts and bundled dependencies. See the accompanying license and notice files. */\nwindow.__ModuleLoader__.load({ id: "@dsh-serve/dsh-plugin-component-debug", chunk: "client.echarts.js", factory() { const module = { exports: {} };' },
    footer: { js: 'return module.exports; } });' },
  }),
  ...[
    ['echarts/LICENSE', 'echarts.LICENSE'],
    ['echarts/NOTICE', 'echarts.NOTICE'],
    ['echarts/licenses/LICENSE-d3', 'echarts.d3.LICENSE'],
    ['zrender/LICENSE', 'zrender.LICENSE'],
    ['tslib/LICENSE.txt', 'tslib.LICENSE'],
  ].map(async ([source, target]) => {
    const license = await readFile(path('../node_modules/' + source), 'utf8')
    await writeFile(path('../lib/' + target), license.replaceAll('\r\n', '\n'))
  }),
])
