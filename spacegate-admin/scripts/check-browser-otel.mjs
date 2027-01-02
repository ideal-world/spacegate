import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const workspace = fileURLToPath(new URL('../', import.meta.url))
const forbidden = /(?:^|[/\\])@opentelemetry[/\\](?:sdk-[^/\\]+|exporter-[^/\\]+|context-async-hooks|otlp-[^/\\]+|resources|core)(?:[/\\]|$)/

for (const app of ['spacegate-admin-web', 'spacegate-admin-app', 'spacegate-admin-desktop']) {
  await build({
    root: path.join(workspace, 'apps', app),
    build: { write: false },
    plugins: [{
      name: 'spacegate-browser-otel-boundary',
      generateBundle(_options, bundle) {
        const modules = new Set(Object.values(bundle).flatMap(output => output.type === 'chunk' ? Object.keys(output.modules) : []))
        const imports = Object.values(bundle).flatMap(output => output.type === 'chunk' ? [...output.imports, ...output.dynamicImports] : [])
        const violations = [...modules, ...imports].filter(module => forbidden.test(module))
        if (violations.length > 0)
          throw new Error(`Node OTel modules in ${app}: ${violations.join(', ')}`)
        process.stdout.write(`${app}: checked ${modules.size} bundled modules; no Node OTel SDK/exporter dependencies\n`)
      },
    }],
  })
}
