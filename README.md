# dsh-article-translator

Chunked txt translation for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

It exists because asking a model to "translate this txt file" fails in three
predictable ways, and all three are fixed here:

| Failure | Why it happens | What this plugin does |
| --- | --- | --- |
| The model reads the whole file and runs out of context | Reading is the only way the model knows what to translate | The model never reads the source. `translate_next` hands it exactly one planned chunk |
| The model forgets which line it reached | Progress lives in the conversation, which gets compacted | Progress lives in a state file. Every call reports `chunk N of M` and the next pending chunk |
| Every write starts at line 1, so only the last chunk survives | The model writes the output file itself and rewrites it from scratch | The model never writes the output. The plugin rewrites it from all finished chunks |

## Install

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

Restart `dsh` afterwards: the profile manifest is read at boot.

## Use

Ask for a translation normally:

> 把 `article.txt` 翻译成中文，写到 `article.zh.txt`

The plugin's system prompt section tells the model to call `translate_start`
once and then `translate_next` in a loop, so no special wording is needed. If
you want to drive it by hand, the three tools are:

### `translate_start`

```
translate_start({ source, output, jobId?, targetLanguage? })
```

Streams the source, plans chunks and writes the state file. `jobId` defaults to
the output file's stem; re-running it on an unfinished job resumes rather than
replans, so it is safe to call again after a restart or a context reset.

### `translate_next`

```
translate_next({ jobId })                          // fetch the next chunk
translate_next({ jobId, index, translation })       // save that chunk
```

Fetching returns the chunk's source text and its line range. Saving records the
translation and rewrites the output file from **every** finished chunk, in
order. A chunk that is already translated cannot be saved twice, and a save that
follows a stale state file fails loudly instead of losing work.

### `translate_status`

```
translate_status({ jobId })
```

Reports progress, the next pending chunk, and the last error, without reading
any source or output text. Use it to re-orient after compaction.

## Chunking rules

- Lines accumulate until the chunk reaches `chunkChars` (default 2000).
- A blank line closes the chunk it ends, so boundaries fall between paragraphs
  rather than inside them. A leading run of blank lines joins the paragraph
  after it instead of becoming a chunk of newlines.
- A single line longer than `chunkChars` (minified text, no paragraph breaks) is
  split at sentence boundaries; a line with no usable boundary is hard-cut.
- Chunks are byte-exact and contiguous: concatenating every chunk's source text
  reproduces the original file, including CRLF endings. Multi-byte characters
  are never split.
- A chunk above `maxChunkBytes` (200 000) fails the plan rather than sending an
  oversized request.

## Configuration

```yaml
- insert:
    - id: dsh-article-translator
      name: dsh-article-translator
      config:
        chunkChars: 2000        # source characters per chunk
        stateDir: .dsh-translate # state files, relative to the session cwd
```

State lives in `<stateDir>/<jobId>.json` inside the session working directory.
Delete that file to start a job over.

## Development

```bash
node test/chunk-plan.test.js
node test/state.test.js
node test/plugin.test.js
```

`node --test test/` also works on platforms that let the test runner spawn child
processes; on a Windows sandbox it fails with `spawn EPERM`, which is why the
files are run directly.
