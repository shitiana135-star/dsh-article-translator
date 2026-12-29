# dsh-article-translator

**简体中文** | [English](README.en.md)

分块 txt 翻译插件，用于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。

它存在的原因：让模型"把这篇 txt 翻译一下"会以三种可预期的方式失败，这里把三种都解决了。

| 失败方式 | 为什么会这样 | 本插件的做法 |
| --- | --- | --- |
| 模型把整个文件读进去，上下文爆掉 | 不读原文，模型就不知道该翻什么 | 翻译在插件内部调用本地模型完成，对话模型永远不读原文，只收到进度元数据 |
| 模型忘记自己翻到第几行了 | 进度存在对话里，而对话会被压缩 | 进度存在状态文件里。每次调用都报告「第 N 块 / 共 M 块」 |
| 每次写都从第 1 行开始，最后只剩最后一块 | 模型自己写输出文件，每次从头重写 | 对话模型永远不写输出文件。插件用所有已完成的块重写它 |

**分工**：对话模型（可以是云端 API）只负责发起任务、反复调用 `translate_run` 和查看进度；
原文与译文的读取、翻译、写盘全部发生在「插件 ↔ 本地模型」之间，工具返回值和错误信息里都不带正文。

## 安装

### 从远程仓库一键安装

远程地址必须是 Git 可识别的形式：以 `.git` 结尾、带 `git+` 前缀，或使用 `github:` / `gitee:` 这类主机简写。直接贴仓库网页地址（结尾没有 `.git`）会被 pnpm 当成 tarball 下载而失败。

```bash
# Gitee（默认分支 main）
dsh plugin --profile web add https://gitee.com/yjsRegicide/dsh-article-translator.git

# 指定分支或提交
dsh plugin --profile web add git+https://gitee.com/yjsRegicide/dsh-article-translator.git#main

# GitHub
dsh plugin --profile web add github:shitiana135-star/dsh-article-translator
```

`lib/` 已经随仓库提交，安装时不需要运行构建脚本，因此不需要配置 `allowBuilds`。
装好后重启 `dsh` 即可加载；`dsh plugin add` 会依据 `package.json` 里的
`dsh.bundle.patch` 自动把本包加入 profile 的 `dsh.profile.bundles`。

> 远程安装只会拉取远端分支上已经提交的内容。改完代码后要先把当前分支推送到
> 远端默认分支（例如 `main`），再执行上面的命令。

### 从本地目录安装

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
| 本地模型地址（`localEndpoint`） | 本地 OpenAI 兼容接口的基础地址，默认 `http://127.0.0.1:11434/v1`（Ollama）；原文只发往这个地址 |
| 本地模型（`localModel`） | 本地接口提供的模型名，例如 `qwen2.5:7b`；不填则无法翻译 |

保存是热更新的——不用重启，也不影响正在跑的任务。细节和 YAML 默认值见
[配置文件](#配置文件)。

## 使用

正常说话就行：

> 把 `article.txt` 翻译成中文，写到 `article.zh.txt`

插件的系统提示片段会告诉模型先调一次 `translate_start`，再循环调
`translate_run`，所以不需要任何特殊措辞。想手动驱动的话，三个工具是：

### `translate_start`

```
translate_start({ source, output, jobId?, sourceLanguage?, targetLanguage? })
```

流式读取原文、规划分块、写状态文件。`jobId` 默认取输出文件名的主干；对未完成
的任务重复调用是**续跑**而不是重新规划，所以重启或上下文压缩之后再调一次是安全的。

`sourceLanguage` 和 `targetLanguage` 是单次任务级别的覆盖：不传就用插件设置，
传了就会连同语言对一起记进状态文件，之后每一块都按同一套翻，中途改设置也不会
改变进行中的任务。

### `translate_run`

```
translate_run({ jobId, maxChunks? })   // 翻译接下来的 1~50 块，默认 1 块
```

插件读取下一批待翻块，逐块调用配置的本地模型翻译，把译文记进状态文件，并按顺序用
**所有**已完成的块重写输出文件。返回值只有 `jobId`、块数进度、`processed`、`done`、
输出路径和状态行，**不包含任何原文或译文**。重复调用直到 `done` 为 true。

本地模型请求失败、返回空译文或返回与原文相同的文本时，该块保持待翻状态、错误被
记录且不包含正文，再调一次 `translate_run` 即可重试。已翻过的块不会重复处理。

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
        localEndpoint: http://127.0.0.1:11434/v1  # 本地 OpenAI 兼容接口
        localModel: qwen2.5:7b   # 本地模型名，必须填写
        stateDir: .dsh-translate # 状态文件目录，相对会话工作目录
```

`chunkChars`、`sourceLanguage`、`targetLanguage`、`localEndpoint`、`localModel` 是
**热更新**的：在插件页保存后立刻作用到正在运行的插件。下一次 `translate_start` 会用
新块大小和新语言对；已经在跑的任务保持开始时的块大小和语言对。`translate_run` 每次
调用都读取当前的本地地址和模型名。

### 隐私边界与权限要求

代码保证：`translate_start`、`translate_run`、`translate_status` 的参数、结果、渲染
文本和错误信息都不含原文或译文；HTTP 错误只暴露状态码，响应体不会回显。但以下
内容仍然落在磁盘上：源文件、输出文件，以及 `.dsh-translate/<jobId>.json`（状态文件
里保存每块译文）。

因此**必须同时限制调度会话的工具权限**：如果对话模型（云端 API）所在会话还能使用
通用文件读取工具或 shell，它可以直接读源文件、输出文件或状态文件，绕过插件。请为
该会话禁用文件读取/shell 工具，或对源文件、输出路径和 `stateDir` 设置拒绝规则。
对话模型仍会看到文件路径、`jobId`、块数和进度这些元数据，这是正常且必要的。

`stateDir` 是普通配置，需要重启才生效——移动正在跑的任务的状态文件会把它变成孤儿。

状态文件位于会话工作目录下的 `<stateDir>/<jobId>.json`。删掉它即可重开一个任务。

## 开发

```bash
node test/chunk-plan.test.js
node test/state.test.js
node test/local-translator.test.js
node test/plugin.test.js
node test/client.test.js
node test/sandbox.test.js
```

在允许测试运行器开子进程的平台上，`node --test test/` 也能用；在 Windows 沙箱里
它会以 `spawn EPERM` 失败，所以这里是逐个直接跑。
