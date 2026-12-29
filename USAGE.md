# 使用说明

## 一、安装与生效

插件已登记到 web profile，但**必须重启 `dsh` 才生效**（profile manifest 只在启动时读一次）。

```bash
# 1. 停掉当前 dsh（Ctrl+C，或结束监听 3080 端口的进程）
# 2. 重新启动
dsh web
```

重启后打开 `http://127.0.0.1:3080`，插件就绪。

验证是否加载成功：

```bash
dsh --profile web --dump-config | grep -A4 article-translator
```

看到下面这段就说明挂上了：

```yaml
# == dsh-article-translator
- id: dsh-article-translator
  name: dsh-article-translator
  config:
    chunkChars: 2000
    sourceLanguage: auto
    targetLanguage: 简体中文
    stateDir: .dsh-translate
```

## 一·五、在 DSH 里直接改参数

打开 Web GUI → **插件（Plugins）** → 找到 **文章翻译 / Article translator** → 点开它的配置页：

| 字段 | 作用 |
|---|---|
| 每块字符数 `chunkChars` | 每次交给模型的原文字符数上限（含换行，不会超限） |
| 当前语言 `sourceLanguage` | 原文语言；填 `auto` 让模型自己判断 |
| 目标语言 `targetLanguage` | 译文语言，例如 `简体中文`、`English`、`日本語` |

这三个字段是**热更新**的：点保存立刻生效，不用重启 `dsh`，也不会打断正在跑的任务。
已经在跑的任务会继续用它开始时的那套块大小和语言，所以中途改设置不会污染已翻译的部分。

`stateDir`（状态文件目录）不在配置页里，因为移动正在跑的任务的状态文件会把它变成孤儿；要改请编辑 `cordis.patch.yml` 后重启。

## 二、日常使用（正常说话就行）

插件会往系统提示里注入一段规则，所以**不需要任何特殊措辞**：

> 把 `article.txt` 翻译成中文，写到 `article.zh.txt`

模型收到这句后会自己走正确流程：先 `translate_start` 建任务，再反复 `translate_next` 逐块翻译。

工作目录就是 `dsh` 启动时的目录，路径按它解析。想换目录，直接说"切到 D:\docs"或让模型调 `working_directory`。

## 三、它到底做了什么（以 `sample.txt` 为例）

`sample.txt` 共 8 行 310 字节，`chunkChars: 2000` 时其实一块就装得下；把配置调到 120 字符，就会按段落切成 3 块：

| 块 | 行范围 | 内容 |
|---|---|---|
| 1 | 1-3 | 灯塔与海浪那段 |
| 2 | 4-6 | 守塔人爬楼梯那段 |
| 3 | 7-8 | 暴风雨那段 |

模型一次只看到一块。翻完一块调 `translate_next({jobId, index, translation})` 存盘，插件立刻把**三块里已完成的全部**重新拼进输出文件。

所以：

- 上下文里永远只有一块原文，不会撑爆
- 进度记在 `.dsh-translate/<jobId>.json`，不靠模型记忆
- 输出文件每次都是"已完成块的完整拼接"，不可能只剩最后一块

## 四、三个工具（想手动控制时用）

### `translate_start`

```
translate_start({ source: "article.txt", output: "article.zh.txt" })
```

扫描源文件、切块、写状态文件。返回 `jobId`、总块数、总行数。

- `jobId` 省略时取输出文件名（`article.zh.txt` → `article`）
- **对未完成任务重复调用 = 续译**，不会重新切块。重启、上下文被压缩、隔天再来，都可以放心再调一次

### `translate_next`

```
translate_next({ jobId: "article" })                      // 取下一块
translate_next({ jobId: "article", index: 1, translation: "……" })  // 存这一块
```

- 不传 `index`/`translation` → 返回下一块原文 + 行范围 + 目标语言
- 传了 → 存盘并重写输出文件
- 已翻过的块再存一次会报错（`chunk N is already translated`），不会静默覆盖
- 状态文件被别人改过会报 `FS_STALE_VERSION`，宁可报错也不丢数据

### `translate_status`

```
translate_status({ jobId: "article" })
```

只看进度，不读任何正文。返回 `已翻/总数`、下一块行号、上次错误。上下文丢了的时候用它重新定位。

## 五、常见情况

**想重新翻译一遍**

删掉状态文件即可：

```bash
rm .dsh-translate/article.json
```

再调 `translate_start` 就是全新任务。

**中途报错 / 模型翻到一半断了**

什么都不用做，再调 `translate_next` 就接着来。已完成的块和输出文件都在。

**块太大，模型翻着翻着跑偏**

把 `chunkChars` 调小。**推荐直接在插件配置页改**（Web GUI → 插件 → 文章翻译），保存即生效，不用重启。

也可以改插件目录下的 `cordis.patch.yml` 里的默认值，重启后生效：

```yaml
- insert:
    - id: dsh-article-translator
      name: dsh-article-translator
      config:
        chunkChars: 1000
        sourceLanguage: auto
        targetLanguage: 简体中文
        stateDir: .dsh-translate
```

`chunkChars` 必须是正整数，写 0 或负数会直接报错（不会悄悄改成别的值）。
在配置页改 `chunkChars` 只影响**之后新建**的任务；已有任务保持原块边界继续翻完，不会被写坏。
如果确实想让已有任务按新块大小重切，删掉 `.dsh-translate/<jobId>.json` 再 `translate_start`。

**想换目标语言**

在配置页改「目标语言」即可，对之后新建的任务生效。只想给某一次任务换语言，就在请求里说清楚，模型会用 `translate_start` 的 `targetLanguage` 参数覆盖这一次。

**块太小，调用次数太多**

调大 `chunkChars`。2000 字符约 1000-1500 个英文单词，对大多数模型是安全的。

**原文没有空行、整篇一大段**

会按句末标点（`。！？.!?` 等）切。如果连标点都没有，就硬切。无论如何块与块首尾相接，拼起来严格等于原文件。

**中文/日文等多字节文本**

块边界按字节算，不会把多字节字符劈开。已测试。

**段落之间的空行**

模型翻译时通常只返回一个换行，会把段落粘成一整块。插件按源块结尾的换行数自动补齐，
不需要在提示里额外叮嘱模型。跨段的块补两个换行，段内的块补一个。

## 六、限制

- **只处理纯文本**（`.txt`、`.md` 这类）。不解析 PDF/DOCX。
- **不做术语表/风格记忆**：每块独立翻译，前后文一致性靠模型自己的判断。需要统一术语的话，在请求里把术语表说清楚，模型会在每块里沿用。
- **输出是覆盖式的**：插件每次重写整个输出文件，不是追加。这是有意的——正因如此才不可能出现"只剩最后一块"。但这也意味着**别手动改输出文件**，下次存盘会被插件重写掉。
- **并发不安全**：同一个 `jobId` 不要同时开两个会话翻。

## 七、跑测试

```bash
node test/chunk-plan.test.js   # 切块逻辑，11 例
node test/state.test.js        # 状态、输出拼接、空行补齐，13 例
node test/plugin.test.js       # 端到端（真实 defineTool）+ 热更新配置，14 例
node test/client.test.js       # 浏览器半边的配置页装配，9 例
node test/sandbox.test.js      # 沙箱策略传递，2 例
```

`node --test test/` 在这台 Windows 上会因 `spawn EPERM` 失败（内置 runner 要开子进程），所以逐个直接跑。

想看三个工具真实的输入输出，跑：

```bash
node demo.js
```

它会用真实文件系统完整走一遍「建任务 → 逐块翻译 → 收尾」，把每次调用的参数和返回值原样打印出来。
