import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const distDir = path.join(rootDir, 'dist')

const PACKAGE_ID = 'dsh-agent-wrangler'

async function main() {
  await mkdir(distDir, { recursive: true })

  // Emit client TypeScript declaration files (.d.ts)
  execFileSync(
    process.execPath,
    [path.join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.client.json'],
    { cwd: rootDir, stdio: 'inherit' },
  )

  const result = await build({
    entryPoints: [path.join(rootDir, 'src', 'client', 'index.tsx')],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: ['es2022'],
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    sourcemap: false,
    minify: false,
  })

  const output = result.outputFiles?.[0]
  if (!output) {
    throw new Error('esbuild produced no client output')
  }

  const wrapped = [
    `window.__ModuleLoader__.load({`,
    `  id: ${JSON.stringify(PACKAGE_ID)},`,
    `  factory: (require) => {`,
    `    var module = { exports: {} };`,
    `    var exports = module.exports;`,
    output.text
      .split('\n')
      .map((line) => (line.length > 0 ? `    ${line}` : line))
      .join('\n'),
    `    return module.exports;`,
    `  }`,
    `});`,
    '',
  ].join('\n')

  await writeFile(path.join(distDir, 'client.js'), wrapped, 'utf8')
  console.log(`[build-client] emitted dist/client.js (${Buffer.byteLength(wrapped, 'utf8')} bytes)`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
