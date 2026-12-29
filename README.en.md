# dsh-article-translator

[简体中文](README.md) | **English**

*This is the English copy of the project README. The two files are kept in
step; the Simplified Chinese one is the source of truth.*

Chunked txt translation for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

It exists because asking a model to "translate this txt file" fails in three
predictable ways, and all three are fixed here:

| Failure | Why it happens | What this plugin does |
| --- | --- | --- |
| The model reads the whole file and runs out of context | Reading is the only way the model knows what to translate | Translation runs inside the plugin through a local model; the conversation model never reads the source and only receives progress metadata |
| The model forgets which line it reached | Progress lives in the conversation, which gets compacted | Progress lives in a state file. Every call reports `chunk N of M` |
| Every write starts at line 1, so only the last chunk survives | The model writes the output file itself and rewrites it from scratch | The conversation model never writes the output. The plugin rewrites it from all finished chunks |

**Division of labour**: the conversation model (which may be a cloud API) only starts
jobs, calls `translate_run` and reads progress. Reading, translating and writing the
document all happen between the plugin and the local model; tool results and error
messages never contain document text.

## Install

### Install from a remote repository

The remote address must be a git spec: end with `.git`, use a `git+` prefix, or
use a host shorthand such as `github:` / `gitee:`. Pasting the repository's web
page URL (without `.git`) makes pnpm treat it as a tarball and fail.

```bash
# Gitee (default branch main)
dsh plugin --profile web add https://gitee.com/yjsRegicide/dsh-article-translator.git

# Pin a branch or commit
dsh plugin --profile web add git+https://gitee.com/yjsRegicide/dsh-article-translator.git#main

# GitHub
dsh plugin --profile web add github:shitiana135-star/dsh-article-translator
```

`lib/` is committed, so no build script runs during installation and no
`allowBuilds` entry is needed. Restart `dsh` after installing; `dsh plugin add`
reads `dsh.bundle.patch` from `package.json` and appends this package to the
profile's `dsh.profile.bundles` automatically.

> A remote install only sees committed content on the remote branch. Push your
> branch to the remote default branch (for example `main`) before running the
> commands above.

### Install from a local directory

```bash
dsh plugin --profile web add link:/path/to/this/directory
```

Or, if the directory is already linked into the profile, add it to the
profile's `dsh.profile.bundles` array and its `dependencies`:

```json
{
  "dsh": { "profile": { "bundles": ["...", "dsh-article-translator"] } },
  "dependencies": { "dsh-article-translator": "link:/path/to/this/directory" }
}
```

Restart `dsh` afterwards: the profile manifest is read at boot. The package
declares both a Host half (`dsh.bundle.patch`) and a browser half
(`dsh.client`), so the restart also registers the settings page in the Web GUI.

## Configure

Open **Plugins → Article translator** in the Web GUI and edit:

| Field | Meaning |
| --- | --- |
| Characters per chunk (`chunkChars`) | How much source text one chunk carries |
| Source language (`sourceLanguage`) | What the documents are written in; `auto` lets the model detect it per chunk |
| Target language (`targetLanguage`) | What the translations are written in |
| Local model endpoint (`localEndpoint`) | Base URL of the local OpenAI-compatible API, default `http://127.0.0.1:11434/v1` (Ollama); source text is sent only here |
| Local model (`localModel`) | Model name served by the local endpoint, for example `qwen2.5:7b`; required to translate |

Saving is live — no restart, and no effect on a job already running. See
[Configuration](#configuration) for the details and the YAML defaults.

## Use

Ask for a translation normally:

> 把 `article.txt` 翻译成中文，写到 `article.zh.txt`

The plugin's system prompt section tells the model to call `translate_start`
once and then `translate_run` in a loop, so no special wording is needed. If
you want to drive it by hand, the three tools are:

### `translate_start`

```
translate_start({ source, output, jobId?, sourceLanguage?, targetLanguage? })
```

Streams the source, plans chunks and writes the state file. `jobId` defaults to
the output file's stem; re-running it on an unfinished job resumes rather than
replans, so it is safe to call again after a restart or a context reset.

`sourceLanguage` and `targetLanguage` are per-job overrides: without them the
job takes the plugin settings, and the pair is recorded in the state so every
later chunk is translated the same way even if the settings change meanwhile.

### `translate_run`

```
translate_run({ jobId, maxChunks? })   // translate the next 1-50 chunks, default 1
```

The plugin reads the next pending chunk(s), calls the configured local model for
each one, records the translations in the state file and rewrites the output
file from **every** finished chunk, in order. The result carries only `jobId`,
progress counts, `processed`, `done`, the output path and a status line — never
source or translated text. Call it repeatedly until `done` is true.

When the local model fails, returns an empty translation or returns text
identical to the source, the chunk stays pending, the error is recorded without
document text, and the next `translate_run` retries it.

### `translate_status`

```
translate_status({ jobId })
```

Reports progress, the next pending chunk, and the last error, without reading
any source or output text. Use it to re-orient after compaction.

## Chunking rules

- Every chunk has at most `chunkChars` characters (default 2000), including line
  breaks; the current chunk closes before the next line would cross the limit.
- A blank line closes the chunk it ends, so boundaries fall between paragraphs
  rather than inside them. A leading run of blank lines joins the paragraph
  after it instead of becoming a chunk of newlines.
- A single line (including its trailing newline) longer than `chunkChars`
  (minified text, no paragraph breaks) is split by backing up to the last
  sentence ending that fits. If no sentence ending fits, it backs up to clause
  punctuation; only a line with no usable boundary is hard-cut.
- No chunk can exceed `chunkChars`. Chunks are byte-exact and contiguous:
  concatenating every chunk's source text reproduces the original file,
  including CRLF endings. Multi-byte characters are never split.
- A chunk above `maxChunkBytes` (200 000) fails the plan rather than sending an
  oversized request.

## Configuration

Set these from **Plugins → Article translator** in the Web GUI, or as defaults in
the profile patch:

```yaml
- insert:
    - id: dsh-article-translator
      name: dsh-article-translator
      config:
        chunkChars: 2000         # source characters per chunk
        sourceLanguage: auto     # or a language name, e.g. English
        targetLanguage: 简体中文  # language translations are written in
        localEndpoint: http://127.0.0.1:11434/v1  # local OpenAI-compatible API
        localModel: qwen2.5:7b   # local model name, required
        stateDir: .dsh-translate # state files, relative to the session cwd
```

`chunkChars`, `sourceLanguage`, `targetLanguage`, `localEndpoint` and
`localModel` are **live**: saving them in the Plugins page reaches the running
plugin without a restart. The next `translate_start` uses the new chunk size and
language pair; a job already in flight keeps what it started with.
`translate_run` reads the current local endpoint and model on every call.

### Privacy boundary and permissions

The code guarantees that `translate_start`, `translate_run`, `translate_status`
arguments, results, rendered text and error messages contain no source or
translated text, and HTTP errors expose only the status code. But the source
file, the output file and `.dsh-translate/<jobId>.json` (which stores every
translated chunk) still live on disk.

You **must also restrict the orchestrator session's tools**: if the conversation
model (cloud API) can still use generic file-read or shell tools, it can read the
source, output or state file directly and bypass the plugin. Disable those tools
or deny the source path, output path and `stateDir` for that session. The
conversation model still sees file paths, `jobId`, chunk counts and progress,
which is expected.

`stateDir` is ordinary configuration and needs a restart, because moving a
running job's state file would orphan it.

State lives in `<stateDir>/<jobId>.json` inside the session working directory.
Delete that file to start a job over.

## Development

```bash
node test/chunk-plan.test.js
node test/state.test.js
node test/local-translator.test.js
node test/plugin.test.js
node test/client.test.js
node test/sandbox.test.js
```

`node --test test/` also works on platforms that let the test runner spawn child
processes; on a Windows sandbox it fails with `spawn EPERM`, which is why the
files are run directly.
