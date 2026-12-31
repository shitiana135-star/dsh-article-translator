/**
 * Locate the @deepseek-ai packages that ship inside an installed DSH CLI.
 *
 * The host plugin imports `@deepseek-ai/schemastery` and
 * `@deepseek-ai/dsh-tools`; a bare `node` run has no DSH installation on the
 * resolution path, so tests remap those specifiers onto the installed copies.
 * The install location differs per machine (nvm prefix, npm global prefix,
 * AppData, …), so probe the usual roots instead of hardcoding one.
 * Set `DSH_MODULES_DIR` to point at the folder that contains `schemastery`.
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** @returns {string|undefined} the folder holding the @deepseek-ai packages. */
function findDshModules() {
  const override = process.env.DSH_MODULES_DIR
  if (override !== undefined && override.length > 0) return override

  /** @type {string[]} */
  const roots = []
  const nodeDir = dirname(process.execPath)
  roots.push(join(nodeDir, 'node_modules'))
  for (const entry of (process.env.PATH ?? '').split(';')) {
    if (entry.length > 0) roots.push(join(entry, 'node_modules'))
  }
  if (process.env.APPDATA !== undefined) roots.push(join(process.env.APPDATA, 'npm', 'node_modules'))
  roots.push('/usr/local/lib/node_modules', '/usr/lib/node_modules')

  for (const root of roots) {
    for (const candidate of [
      join(root, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'),
      join(root, '@deepseek-ai'),
    ]) {
      if (existsSync(join(candidate, 'schemastery', 'lib', 'index.mjs'))
        && existsSync(join(candidate, 'dsh-tools', 'lib', 'index.js'))) {
        return candidate
      }
    }
  }
  throw new Error('cannot locate the installed @deepseek-ai DSH packages; set DSH_MODULES_DIR')
}

/** Base `file:` URL of the installed @deepseek-ai packages, ending in `/`. */
export const DSH_MODULES = `${pathToFileURL(findDshModules()).href.replace(/\/?$/, '/')}`

/** Import specifier remaps for the two DSH packages the plugin itself imports. */
export const DSH_MODULE_MAP = {
  '@deepseek-ai/schemastery': `${DSH_MODULES}schemastery/lib/index.mjs`,
  '@deepseek-ai/dsh-tools': `${DSH_MODULES}dsh-tools/lib/index.js`,
}
