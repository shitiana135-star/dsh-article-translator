# dsh-article-translator

**简体中文** | [English](README.en.md)

分块 txt 翻译插件，用于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。

它存在的原因：让模型"把这篇 txt 翻译一下"会以三种可预期的方式失败，这里把三种都解决了。

| 失败方式 | 为什么会这样 | 本插件的做法 |
| --- | --- | --- |
| 模型把整个文件读进去，上下文爆掉 | 不读原文，模型就不知道该翻什么 | 模型永远不读原文。`translate_next` 每次只交给它一块 |
| 模型忘记自己翻到第几行了 | 进度存在对话里，而对话会被压缩 | 进度存在状态文件里。每次调用都报告「第 N 块 / 共 M 块」和下一块待翻的内容 |
| 每次写都从第 1 行开始，最后只剩最后一块 | 模型自己写输出文件，每次从头重写 | 模型永远不写输出文件。插件用所有已完成的块重写它 |

## 安装

```bash
dsh plugin --profile web add link:/path/to/this/directory
```

如果该目录已经 link 进 profile，也可以直接把它加进 profile 的
`dsh.profile.bundles` 数组和 `dependencies`：

```json
{
  "dsh": { "profile": { "bundles": ["...", "dsh-article-translator"] } },
  "dependencies": { "dsh-article-translator": "link:/path/to/this/directory" }
}
```

改完要重启 `dsh`：profile 清单只在启动时读一次。本包同时声明了 Host 半边
（`dsh.bundle.patch`）和浏览器半边（`dsh.client`），所以这次重启也会把配置页
注册到 Web GUI 里。

## 配置

在 Web GUI 打开 **插件（Plugins） → 文章翻译（Article translator）**，可以直接改：

| 字段 | 含义 |
| --- | --- |
| 每块字符数（`chunkChars`） | 一块携带多少原文字符 |
| 当前语言（`sourceLanguage`） | 原文用什么语言写的；填 `auto` 由模型按每块自行判断 |
| 目标语言（`targetLanguage`） | 译文用什么语言写 |

保存是热更新的——不用重启，也不影响正在跑的任务。细节和 YAML 默认值见
[配置文件](#配置文件)。

## 使用

正常说话就行：

> 把 `article.txt` 翻译成中文，写到 `article.zh.txt`

插件的系统提示片段会告诉模型先调一次 `translate_start`，再循环调
`translate_next`，所以不需要任何特殊措辞。想手动驱动的话，三个工具是：

### `translate_start`

```
translate_start({ source, output, jobId?, sourceLanguage?, targetLanguage? })
```

流式读取原文、规划分块、写状态文件。`jobId` 默认取输出文件名的主干；对未完成
的任务重复调用是**续跑**而不是重新规划，所以重启或上下文压缩之后再调一次是安全的。

`sourceLanguage` 和 `targetLanguage` 是单次任务级别的覆盖：不传就用插件设置，
传了就会连同语言对一起记进状态文件，之后每一块都按同一套翻，中途改设置也不会
改变进行中的任务。

### `translate_next`

```
translate_next({ jobId })                          // 取下一块
translate_next({ jobId, index, translation })       // 保存这一块
```

取块会返回该块的原文和它的行范围。保存会记录译文，并按顺序用**所有**已完成的块
重写输出文件。已经翻过的块不能重复保存；状态文件过期时的保存会明确报错，而不是
悄悄丢掉工作。

### `translate_status`

```
translate_status({ jobId })
```

报告进度、下一块待翻的内容和最后一次错误，不读取任何原文或译文。上下文压缩之后
用它来重新定位。

## 分块规则

- 每块最多 `chunkChars`（默认 2000）个字符，换行也计入上限；加入下一行会超限时
  先结束当前块。
- 空行会结束它所在的块，所以块边界落在段落之间而不是段落内部。开头连续的若干
  空行会并入它后面的那段，而不是单独变成一块全是换行的内容。
- 单行（含行尾换行）超过 `chunkChars` 时（压缩过的文本、没有段落分隔），会在
  不超过上限的前提下回退到最近的句末标点切开；句末标点放不下时退到分句标点，
  仍找不到可用边界才硬切。
- 任何块的字符数都不会高于 `chunkChars`。分块是字节精确且首尾相接的：把所有块
  的原文拼起来，严格等于原文件，包括 CRLF 换行。多字节字符永远不会被劈开。
- 超过 `maxChunkBytes`（200 000 字节）的块会让整个规划失败，而不是发出一个超大
  请求。

## 配置文件

可以在 Web GUI 的 **插件 → 文章翻译** 里设置，也可以写在 profile patch 里作为默认值：

```yaml
- insert:
    - id: dsh-article-translator
      name: dsh-article-translator
      config:
        chunkChars: 2000         # 每块的原文字符数
        sourceLanguage: auto     # 或具体语言，例如 English
        targetLanguage: 简体中文  # 译文使用的语言
        stateDir: .dsh-translate # 状态文件目录，相对会话工作目录
```

`chunkChars`、`sourceLanguage`、`targetLanguage` 是**热更新**的：在插件页保存后
立刻作用到正在运行的插件，下一次 `translate_start` 就用新值。已经在跑的任务会
保持它开始时的那套块大小和语言对，所以改设置永远不会污染已翻译的部分。

`stateDir` 是普通配置，需要重启才生效——移动正在跑的任务的状态文件会把它变成孤儿。

状态文件位于会话工作目录下的 `<stateDir>/<jobId>.json`。删掉它即可重开一个任务。

## 开发

```bash
node test/chunk-plan.test.js
node test/state.test.js
node test/plugin.test.js
node test/client.test.js
node test/sandbox.test.js
```

在允许测试运行器开子进程的平台上，`node --test test/` 也能用；在 Windows 沙箱里
它会以 `spawn EPERM` 失败，所以这里是逐个直接跑。
