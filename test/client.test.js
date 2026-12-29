/**
 * Browser-half tests.
 *
 * `lib/client.js` is a pre-built `window.__ModuleLoader__.load` bundle, so these
 * tests load it exactly the way the Web runtime does — a fake loader with the
 * baseline seed modules — and then drive `apply` against a fake cordis context.
 * What is worth testing here is the wiring the Plugins page depends on: the
 * namespace it waits for, the slot it registers into, the injected face, and
 * the strings the form renders.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const BUNDLE = join(HERE, '..', 'lib', 'client.js')

/**
 * Every `SettingsFormModel` the bundle constructed, in order, so tests can
 * inspect the field specs it built the form from.
 * @type {FakeFormModel[]}
 */
const formInstances = []

/**
 * A `SettingsFormModel` stand-in that records the specs it was built with and
 * reports a fixed snapshot, so the page can be rendered without a Host.
 */
class FakeFormModel {
  /**
   * @param {any} scope - settings scope.
   * @param {any[]} specs - field specs.
   */
  constructor(scope, specs) {
    this.scope = scope
    this.specs = specs
    this.staged = []
    this.disposed = false
    this.values = {
      chunkChars: 2000,
      sourceLanguage: 'auto',
      targetLanguage: '简体中文',
      localEndpoint: 'http://127.0.0.1:11434/v1',
      localModel: 'qwen2.5:7b',
    }
    this.saved = []
    formInstances.push(this)
  }

  /**
   * @param {(value: any) => any} project - projection callback.
   * @returns {{getSnapshot: () => any, subscribe: () => () => void}} the store.
   */
  bind(project) {
    return { getSnapshot: () => project(), subscribe: () => () => {} }
  }

  /** @returns {Record<string, boolean>} the form chrome state. */
  shell() {
    return {
      available: true,
      writable: true,
      dirty: this.staged.length > 0,
      invalid: false,
      saving: false,
      failed: false,
    }
  }

  /**
   * @param {string} field - field name.
   * @returns {Record<string, any>} one field's staged state.
   */
  field(field) {
    return { text: String(this.values[field] ?? ''), overridden: false, invalid: false }
  }

  /** @returns {Record<string, any>} the actions the page calls. */
  actions() {
    return {
      edit: (field, text) => {
        this.staged.push({ field, text })
      },
      resetField: (field) => {
        this.staged.push({ field, reset: true })
      },
      save: () => {
        this.saved.push(this.staged.slice())
      },
      discard: () => {
        this.staged.length = 0
      },
    }
  }

  /** @returns {void} */
  dispose() {
    this.disposed = true
  }
}

/**
 * Load the bundle through a fake `window.__ModuleLoader__`.
 * @returns {{id: string, exports: Record<string, any>, requireCalls: string[]}} the loaded module.
 */
function loadBundle() {
  /** @type {string[]} */
  const requireCalls = []
  const seeds = {
    'react/jsx-runtime': {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: Symbol('Fragment'),
    },
    '@deepseek-ai/dsh-client-ui-primitives': {
      SettingsForm: 'SettingsForm',
      SettingsValueField: 'SettingsValueField',
      SettingsFormModel: FakeFormModel,
      settingsNumberField: (field) => ({ kind: 'number', field }),
      settingsTextField: (field) => ({ kind: 'text', field }),
    },
  }
  /** @type {{id: string, exports: Record<string, any>} | undefined} */
  let loaded
  globalThis.window = {
    __ModuleLoader__: {
      load: ({ id, factory }) => {
        loaded = {
          id,
          exports: factory((specifier) => {
            requireCalls.push(specifier)
            if (!(specifier in seeds)) throw new Error(`unexpected require ${JSON.stringify(specifier)}`)
            return seeds[specifier]
          }),
        }
      },
    },
  }
  // eslint-disable-next-line no-new-func -- the bundle is a browser script, not a module
  new Function(readFileSync(BUNDLE, 'utf8'))()
  assert.ok(loaded !== undefined, 'the bundle must call window.__ModuleLoader__.load')
  return { ...loaded, requireCalls }
}

/**
 * Fake browser plugin context recording what `apply` registers.
 * @param {string[]} served - namespaces the Host settings mirror serves.
 * @returns {any} the fake context.
 */
function makeContext(served) {
  const effects = []
  const registrations = []
  /** @type {Map<string, any>} */
  const dicts = new Map()
  const ctx = {
    effects,
    registrations,
    injectedSlots: [],
    disposers: [],
    locale: {
      register: (ns, dictionary) => {
        dicts.set(ns, dictionary)
        return () => {}
      },
      bind: (ns) => (key) => dicts.get(ns)?.en?.[key] ?? key,
    },
    configForms: {
      get: (namespace) => {
        ctx.requestedNamespace = namespace
        return { namespace }
      },
      whileServed: (namespaces, register) => {
        ctx.watched = namespaces
        const live = namespaces.some((namespace) => served.includes(namespace))
        // The callback registers through `slots.inject` and returns a disposer,
        // which is not a registration and must not be recorded as one.
        if (live) ctx.disposers.push(register())
        return () => {}
      },
    },
    slots: {
      inject: (name, register) => {
        ctx.injectedSlots.push(name)
        return register()
      },
      register: (options, component) => {
        registrations.push({ options, component })
        return () => {}
      },
    },
    effect: (callback) => {
      effects.push(callback())
    },
  }
  return ctx
}

const bundle = loadBundle()

test('the bundle declares the module id the package name resolves to', () => {
  assert.equal(bundle.id, 'dsh-article-translator')
  assert.deepEqual([...new Set(bundle.requireCalls)].sort(), [
    '@deepseek-ai/dsh-client-ui-primitives',
    'react/jsx-runtime',
  ])
})

test('the ids the page registers under match the manifest and the patch', () => {
  const root = join(HERE, '..')
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')

  // `dsh-client-modules` keys the browser module by package name, and the
  // settings mirror keys the namespace by the patch row's `id`. A mismatch in
  // either shows up as a page that never appears, so pin all three here.
  assert.equal(pkg.name, bundle.exports.PACKAGE)
  assert.equal(pkg.name, bundle.id)

  const row = patch.slice(patch.indexOf('id: ')).split('\n')[0]
  assert.equal(row.trim(), `id: ${bundle.exports.ROW_ID}`)
  assert.equal(bundle.exports.ROW_ID, bundle.exports.NAMESPACE)
  assert.equal(bundle.exports.NAMESPACE, pkg.name)

  // The bundle must be the file the manifest exports, or the Host throws at boot.
  assert.equal(pkg.exports['./client'].default, './lib/client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
})

test('apply registers the bundle page and the row page for the settings namespace', async () => {
  const ctx = makeContext(['dsh-article-translator'])
  await bundle.exports.apply(ctx)

  assert.deepEqual(ctx.watched, ['dsh-article-translator'])
  assert.equal(ctx.requestedNamespace, 'dsh-article-translator')
  assert.deepEqual(ctx.injectedSlots.sort(), ['plugins.bundle.config', 'plugins.row.config'])

  const bySlot = new Map(ctx.registrations.map((entry) => [entry.options?.name, entry.options]))
  assert.equal(bySlot.get('plugins.bundle.config').key, 'dsh-article-translator')
  assert.equal(bySlot.get('plugins.row.config').key, 'dsh-article-translator#dsh-article-translator')
  for (const options of bySlot.values()) {
    assert.equal(options.locale, 'dsh-article-translator')
    assert.equal(typeof options.label, 'function')
  }
  assert.equal(ctx.disposers.length, 2, 'each slot registration returns its disposer')
  for (const disposer of ctx.disposers) assert.equal(typeof disposer, 'function')
})

test('the injected face carries the snapshot hook and the form actions', async () => {
  const ctx = makeContext(['dsh-article-translator'])
  await bundle.exports.apply(ctx)
  const registration = ctx.registrations.find((entry) => entry.options?.name === 'plugins.bundle.config')
  const face = registration.options.inject()

  assert.ok(face.hooks.articleTranslatorConfig !== undefined, 'the page binds a snapshot hook')
  for (const action of ['edit', 'resetField', 'save', 'discard']) {
    assert.equal(typeof face[action], 'function', `${action} must be injected`)
  }
  // No service or model leaks into render props: the page reads one snapshot.
  assert.equal(face.model, undefined)

  const snapshot = face.hooks.articleTranslatorConfig.getSnapshot()
  assert.equal(snapshot.chunkChars.text, '2000')
  assert.equal(snapshot.targetLanguage.text, '简体中文')
  assert.equal(snapshot.localEndpoint.text, 'http://127.0.0.1:11434/v1')
  assert.equal(snapshot.localModel.text, 'qwen2.5:7b')
  assert.equal(snapshot.available, true)
})

/**
 * Build the props the Plugins page hands a slot component: the injected actions
 * plus one `use<Name>` hook per injected store, exactly as the renderer binds
 * them.
 * @param {Record<string, any>} face - the value returned by the registration's `inject()`.
 * @param {(key: string) => string} t - bound translator.
 * @returns {Record<string, any>} render props.
 */
function slotProps(face, t) {
  const props = { t }
  for (const [name, action] of Object.entries(face)) {
    if (name === 'hooks') continue
    props[name] = action
  }
  for (const [name, store] of Object.entries(face.hooks)) {
    const hookName = `use${name[0].toUpperCase()}${name.slice(1)}`
    props[hookName] = (selector) => selector(store.getSnapshot())
  }
  return props
}

test('the summary view is a one-liner and the page view renders the form', async () => {
  const ctx = makeContext(['dsh-article-translator'])
  await bundle.exports.apply(ctx)
  const registration = ctx.registrations.find((entry) => entry.options?.name === 'plugins.bundle.config')
  const face = registration.options.inject()
  const props = { ...slotProps(face, (key) => key), view: 'summary' }

  const summary = registration.component(props)
  assert.equal(summary, 'description')

  const page = registration.component({ ...props, view: 'page' })
  assert.equal(page.type, 'SettingsForm')
  const fields = page.props.children.props.children
  assert.deepEqual(fields.map((field) => field.props.id), [
    'plugin-config-article-translator-chunkChars',
    'plugin-config-article-translator-sourceLanguage',
    'plugin-config-article-translator-targetLanguage',
    'plugin-config-article-translator-localEndpoint',
    'plugin-config-article-translator-localModel',
  ])
  assert.equal(fields[0].props.numeric, true, 'the chunk size must be a numeric field')
  assert.equal(fields[1].props.numeric, false, 'a language is free text')
  assert.equal(fields[3].props.numeric, false, 'the local endpoint is free text')
  assert.equal(fields[4].props.numeric, false, 'the local model name is free text')
  assert.deepEqual(bundle.exports.FIELDS, ['chunkChars', 'sourceLanguage', 'targetLanguage', 'localEndpoint', 'localModel'])
  // The shipped `SettingsValueField` reads `resetLabel`, not `reset`.
  for (const field of fields) {
    assert.equal(field.props.resetLabel, 'reset')
    assert.equal(field.props.disabled, false, 'a writable deployment leaves the fields editable')
  }
})

test('a read-only deployment disables every field', async () => {
  const ctx = makeContext(['dsh-article-translator'])
  await bundle.exports.apply(ctx)
  const form = formInstances.at(-1)
  form.shell = () => ({ ...Object.getPrototypeOf(form).shell.call(form), writable: false })

  const registration = ctx.registrations.find((entry) => entry.options?.name === 'plugins.bundle.config')
  const face = registration.options.inject()
  const page = registration.component({ ...slotProps(face, (key) => key), view: 'page' })

  for (const field of page.props.children.props.children) {
    assert.equal(field.props.disabled, true)
  }
})

test('a staged edit reaches the form model through the injected actions', async () => {
  const ctx = makeContext(['dsh-article-translator'])
  await bundle.exports.apply(ctx)
  const registration = ctx.registrations.find((entry) => entry.options?.name === 'plugins.bundle.config')
  const face = registration.options.inject()

  face.edit('chunkChars', '500')
  face.resetField('targetLanguage')
  const snapshot = face.hooks.articleTranslatorConfig.getSnapshot()
  assert.equal(snapshot.dirty, true, 'a staged edit marks the form dirty')

  face.save()
  face.discard()
  assert.equal(face.hooks.articleTranslatorConfig.getSnapshot().dirty, false)
})

test('the form is built from the primitives\' string-taking field helpers', async () => {
  const ctx = makeContext(['dsh-article-translator'])
  await bundle.exports.apply(ctx)
  // `settingsNumberField`/`settingsTextField` take the field NAME, not an
  // options object; passing an object silently builds a form for `undefined`.
  const form = formInstances.at(-1)
  assert.deepEqual(form.specs, [
    { kind: 'number', field: 'chunkChars' },
    { kind: 'text', field: 'sourceLanguage' },
    { kind: 'text', field: 'targetLanguage' },
    { kind: 'text', field: 'localEndpoint' },
    { kind: 'text', field: 'localModel' },
  ])
})

test('the page is labelled in both shipped locales', async () => {
  const dicts = new Map()
  const ctx = makeContext(['dsh-article-translator'])
  ctx.locale.register = (ns, dictionary) => {
    dicts.set(ns, dictionary)
    return () => {}
  }
  ctx.locale.bind = (ns) => (key) => dicts.get(ns)?.en?.[key] ?? key
  await bundle.exports.apply(ctx)

  const registration = ctx.registrations.find((entry) => entry.options?.name === 'plugins.bundle.config')
  assert.equal(registration.options.label(), 'Article translator')

  const dictionary = dicts.get('dsh-article-translator')
  assert.ok(dictionary.zh.title.length > 0)
  assert.ok(dictionary.en.title.length > 0)
  for (const key of Object.keys(dictionary.en)) {
    assert.equal(typeof dictionary.zh[key], 'string', `zh must translate "${key}"`)
  }
})
