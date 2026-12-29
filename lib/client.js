/**
 * Browser half of dsh-article-translator: the configuration page.
 *
 * The three knobs the plugin actually reads per call — chunk size, source
 * language, target language — are declared `volatile()` in the Host schema, so
 * the Plugins page can write them into the running plugin without remounting
 * it. This half renders that form and nothing else: it never touches a
 * translation job, so a page left open cannot interfere with one.
 *
 * The bundle is a hand-written `window.__ModuleLoader__.load` factory because
 * this repository has no client build step; `dsh-client-modules` serves the
 * file as-is. Only `react`, `react/jsx-runtime` and
 * `@deepseek-ai/dsh-client-ui-primitives` are required, and all three are
 * baseline seeds of the module loader.
 */
window.__ModuleLoader__.load({
  id: 'dsh-article-translator',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, '__esModule', { value: true })

    const { jsx, jsxs } = require('react/jsx-runtime')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')

    /**
     * The Host plugin entry id this page configures. The row in
     * `cordis.patch.yml` is named exactly like the package, which is also what
     * `dsh-client-modules` requires to mount a browser half at all.
     */
    const NAMESPACE = 'dsh-article-translator'

    /** Package name, the key the Plugins page files a bundle's form under. */
    const PACKAGE = 'dsh-article-translator'

    /** Row id declared by `cordis.patch.yml`; a row's form key is `bundle#row`. */
    const ROW_ID = 'dsh-article-translator'

    /** Dictionary namespace owned by this plugin. */
    const LOCALE_NS = 'dsh-article-translator'

    /** Fields the form edits, in display order. */
    const FIELDS = ['chunkChars', 'sourceLanguage', 'targetLanguage', 'localEndpoint', 'localModel']

    /** English copy; the other dictionaries fall back to it key by key. */
    const en = {
      title: 'Article translator',
      description: 'Chunk size, languages and local translation model for the chunked txt translator.',
      chunkChars: 'Characters per chunk',
      chunkCharsHint: 'Maximum number of source characters handed to the model in one piece, including line breaks. Pieces never exceed this limit; they end at a complete sentence boundary whenever one fits.',
      sourceLanguage: 'Source language',
      sourceLanguageHint: 'Language the documents are written in. "auto" lets the model detect it from each chunk.',
      targetLanguage: 'Target language',
      targetLanguageHint: 'Language translations are written in, for example 简体中文 or English.',
      localEndpoint: 'Local model endpoint',
      localEndpointHint: 'Base URL of the local OpenAI-compatible API, for example http://127.0.0.1:11434/v1 (Ollama). Source text is sent only to this endpoint.',
      localModel: 'Local model',
      localModelHint: 'Model name served by the local endpoint, for example qwen2.5:7b. Translation runs on this model; the conversation model only receives progress.',
      overridden: 'Custom',
      reset: 'Reset',
      invalidNumber: 'Enter a whole number of at least 1, or clear the field for the default.',
      invalidText: 'Enter a language name, or clear the field for the default.',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'The deployment did not accept these values; they are left for you to correct.',
      unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
      readOnly: 'This deployment stores settings read-only.',
    }

    const zh = {
      title: '文章翻译',
      description: '分块 txt 翻译器的分块大小、语言与本地翻译模型设置。',
      chunkChars: '每块字符数',
      chunkCharsHint: '每次交给模型的原文字符数上限（包含换行）。内容不会超过此上限，并会尽量在上限内以完整句末结尾。',
      sourceLanguage: '当前语言',
      sourceLanguageHint: '原文使用的语言。填 auto 时由模型按每块内容自行判断。',
      targetLanguage: '目标语言',
      targetLanguageHint: '译文使用的语言，例如 简体中文 或 English。',
      localEndpoint: '本地模型地址',
      localEndpointHint: '本地 OpenAI 兼容接口的基础地址，例如 http://127.0.0.1:11434/v1（Ollama）。原文只发送到这个地址。',
      localModel: '本地模型',
      localModelHint: '本地接口提供的模型名，例如 qwen2.5:7b。翻译由它完成，对话模型只看到进度。',
      overridden: '已自定义',
      reset: '重置',
      invalidNumber: '请输入不小于 1 的整数，或清空以使用默认值。',
      invalidText: '请输入语言名称，或清空以使用默认值。',
      save: '保存',
      saving: '保存中…',
      saveFailed: '部署未接受这些值，已保留以便修正。',
      unavailable: '该插件未加载，暂时无法配置。',
      readOnly: '该部署以只读方式保存设置。',
    }

    /**
     * Label bag for `SettingsForm`, resolved once per render.
     * @param {(key: string) => string} t - bound translator.
     * @returns {Record<string, string>} the labels the form needs.
     */
    function formLabels(t) {
      return {
        unavailable: t('unavailable'),
        readOnly: t('readOnly'),
        saveFailed: t('saveFailed'),
        save: t('save'),
        saving: t('saving'),
      }
    }

    /**
     * Build the `SettingsValueField` props for one field from the page snapshot.
     * @param {Record<string, any>} snapshot - the controller's published snapshot.
     * @param {Record<string, any>} actions - the form's `edit`/`resetField` actions.
     * @param {string} field - field name.
     * @param {boolean} numeric - whether the field is a number.
     * @param {boolean} disabled - whether the Host stores settings read-only.
     * @param {(key: string) => string} t - bound translator.
     * @returns {Record<string, any>} props for `SettingsValueField`.
     */
    function fieldProps(snapshot, actions, field, numeric, disabled, t) {
      const state = snapshot[field]
      return {
        id: `plugin-config-article-translator-${field}`,
        label: t(field),
        hint: t(`${field}Hint`),
        overriddenLabel: t('overridden'),
        resetLabel: t('reset'),
        invalidLabel: t(numeric ? 'invalidNumber' : 'invalidText'),
        numeric,
        disabled,
        text: state.text,
        overridden: state.overridden,
        invalid: state.invalid,
        onEdit: (text) => {
          actions.edit(field, text)
        },
        onReset: () => {
          actions.resetField(field)
        },
      }
    }

    /**
     * The page: a one-liner in the card list, the form on the plugin page.
     * @param {Record<string, any>} props - slot props plus this page's face.
     * @returns {any} React nodes.
     */
    function ArticleTranslatorCard(props) {
      const { t, edit, resetField } = props
      const snapshot = props.useArticleTranslatorConfig((value) => value)
      if (props.view === 'summary') return t('description')
      const disabled = !snapshot.writable
      const actions = { edit, resetField }
      return jsx(primitives.SettingsForm, {
        state: snapshot,
        labels: formLabels(t),
        onSave: props.save,
        onDiscard: props.discard,
        children: jsxs('div', {
          children: [
            jsx(primitives.SettingsValueField, fieldProps(snapshot, actions, 'chunkChars', true, disabled, t)),
            jsx(primitives.SettingsValueField, fieldProps(snapshot, actions, 'sourceLanguage', false, disabled, t)),
            jsx(primitives.SettingsValueField, fieldProps(snapshot, actions, 'targetLanguage', false, disabled, t)),
            jsx(primitives.SettingsValueField, fieldProps(snapshot, actions, 'localEndpoint', false, disabled, t)),
            jsx(primitives.SettingsValueField, fieldProps(snapshot, actions, 'localModel', false, disabled, t)),
          ],
        }),
      })
    }

    /**
     * Bridges the Host settings namespace onto the page's staged form.
     *
     * The model owns staging, validation and the ordered write; this class only
     * projects it into the one snapshot the slot hook publishes.
     */
    class ConfigController {
      /**
       * @param {any} scope - bound settings scope for `NAMESPACE`.
       */
      constructor(scope) {
        this.form = new primitives.SettingsFormModel(scope, [
          primitives.settingsNumberField('chunkChars'),
          primitives.settingsTextField('sourceLanguage'),
          primitives.settingsTextField('targetLanguage'),
          primitives.settingsTextField('localEndpoint'),
          primitives.settingsTextField('localModel'),
        ])
        this.store = this.form.bind(() => this.projection())
      }

      /**
       * @returns {Record<string, any>} the snapshot the page renders.
       */
      projection() {
        return {
          ...this.form.shell(),
          chunkChars: this.form.field('chunkChars'),
          sourceLanguage: this.form.field('sourceLanguage'),
          targetLanguage: this.form.field('targetLanguage'),
          localEndpoint: this.form.field('localEndpoint'),
          localModel: this.form.field('localModel'),
        }
      }

      /**
       * @returns {Record<string, any>} the hook and actions the slot injects.
       */
      inject() {
        return {
          hooks: { articleTranslatorConfig: this.store },
          ...this.form.actions(),
        }
      }

      /** Release accepted-value subscriptions. */
      dispose() {
        this.form.dispose()
      }
    }

    /** Required browser services (cordis fiber inject). */
    const inject = ['slots', 'locale', 'configForms']

    /**
     * Mount the configuration page while the Host serves this plugin's
     * namespace. A profile that never composed the Host half shows no trace of
     * the page, which is why registration waits on `whileServed`.
     *
     * Two slots carry the same form, because they are the two ways a bundle's
     * settings are reached: the bundle's own page shows it directly, and each
     * row's configure control opens the same page for that row. Both are keyed
     * by ids this package controls (`dsh-article-translator` is the entry id,
     * the package name, and the row id in `cordis.patch.yml`).
     * @param {any} ctx - the browser plugin context.
     * @returns {void}
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(LOCALE_NS, { en, zh }), 'article-translator: dictionaries')
      const t = ctx.locale.bind(LOCALE_NS)
      const controller = new ConfigController(ctx.configForms.get(NAMESPACE))
      ctx.effect(() => () => {
        controller.dispose()
      }, 'article-translator: form subscription')

      const page = {
        locale: LOCALE_NS,
        label: () => t('title'),
        inject: () => controller.inject(),
      }

      ctx.effect(() => ctx.configForms.whileServed([NAMESPACE], () => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: PACKAGE,
        ...page,
      }, ArticleTranslatorCard))), 'article-translator: bundle settings page')

      ctx.effect(() => ctx.configForms.whileServed([NAMESPACE], () => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: `${PACKAGE}#${ROW_ID}`,
        ...page,
      }, ArticleTranslatorCard))), 'article-translator: row settings page')
    }

    exports.name = 'article-translator-settings'
    exports.inject = inject
    exports.apply = apply
    exports.NAMESPACE = NAMESPACE
    exports.PACKAGE = PACKAGE
    exports.ROW_ID = ROW_ID
    exports.FIELDS = FIELDS
    return module.exports
  },
})
