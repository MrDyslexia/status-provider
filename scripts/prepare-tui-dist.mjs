import { transformAsync } from '@babel/core'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
for (const name of ['tui', 'tui-v2']) {
  const sourcePath = path.join(rootDir, 'src', `${name}.tsx`)
  const code = await fs.readFile(sourcePath, 'utf8')
  const result = await transformAsync(code, {
    filename: sourcePath,
    configFile: false,
    babelrc: false,
    presets: [
      [
        'babel-preset-solid',
        {
          moduleName: '@opentui/solid',
          generate: 'universal',
        },
      ],
      ['@babel/preset-typescript'],
    ],
  })

  if (!result?.code) {
    throw new Error(`Babel transform produced no output for ${name}.tsx`)
  }

  await fs.writeFile(path.join(rootDir, 'dist', `${name}.js`), result.code, 'utf8')

  // Clean up intermediate files produced by TypeScript.
  for (const extension of ['tsx', 'jsx', 'jsx.map']) {
    await fs.rm(path.join(rootDir, 'dist', `${name}.${extension}`), { force: true })
  }
}
