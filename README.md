# obsidian-bullet-list-outline

An outline plugin for Obsidian that supports bullet lists, headings, and canvas — with a per-line last-edited time.

<img width="1717" height="1186" alt="list-outline-mode" src="https://github.com/user-attachments/assets/d4b89752-ec76-4a71-973a-c1c41ad5912c" />

<img width="1717" height="1186" alt="swich" src="https://github.com/user-attachments/assets/a83ba744-4172-4069-95f5-46291fb5439e" />


[English](#english) | [中文说明](#中文说明)

---

## English

A simple sidebar outline plugin for Obsidian. It provides a tree-view outline for unordered lists, document headings, and canvas files.

### Recent Updates
- Line time (new): shows when each line was last edited, next to the line numbers or at the end of the line. Never written into your notes.
- Outline Toggle: the list outline mode can be enabled or disabled per document via frontmatter (cssclasses: list-outline-mode).
- Outline Switching: the sidebar outline automatically adapts to the active document, supporting Heading, List, and Canvas outlines.
- Level Management: global default expansion level plus per-item expand/collapse controls in the sidebar.
- Navigation: "Jump to Top" and "Jump to Bottom" buttons in the sidebar.
- Display Adjustments: custom glow colors for light/dark themes and a configurable truncation length for long items.ay lengths.

### Core Features
- List Outline Mode: unordered list items are displayed hierarchically with heading-like visual styles. Add cssclasses: list-outline-mode to the YAML frontmatter of a note to enable it.
- Outline Switching: the sidebar automatically adapts to the active document — Heading Outline, List Outline, and Canvas Outline.
- Line Time: every line keeps its own "last edited" timestamp (see below).

### Installation
*Note: requires Obsidian v1.5.7 or higher.*

**Community Plugins**
1. Go to **Settings** > **Community plugins**.
2. Turn off *Restricted mode*.
3. Search for **Bullet List Outline** and install.

**Manual**
1. Download `main.js`, `manifest.json`, and `styles.css` from [Releases](https://github.com/yyldps/obsidian-bullet-list-outline/releases).
2. Place them in your vault under `.obsidian/plugins/bullet-list-outline/`.
3. Reload Obsidian and enable the plugin.

### Contact & License
* **Issues**: [GitHub Issues](https://github.com/yyldps/obsidian-bullet-list-outline/issues)
* **Email**: yyldps@163.com
* **License**: [MIT](LICENSE)

### Acknowledgements
* This plugin was inspired by [obsidian-quiet-outline]([https://github.com/author/plugin](https://github.com/guopenghui/obsidian-quiet-outline)). 

---

## 中文说明

一款 Obsidian 侧边栏大纲插件，支持显示无序列表、正文标题以及白板（Canvas）的结构化大纲，并为每一行记录“最后编辑时间”。


### 近期更新
- 行时间（新增）：在行号旁或行末显示每一行最后一次编辑的时间，不写入笔记正文。
- 模式开关：通过文档属性（frontmatter）直接开启或关闭列表大纲模式（cssclasses: list-outline-mode）。
- 大纲切换：侧边栏自动跟随当前文档，支持标题大纲、列表大纲和白板大纲。
- 层级控制：全局默认展开层级，并可在侧边栏逐项展开或折叠。
- 快速跳转：侧边栏提供“跳转至顶部”和“跳转至底部”。
- 显示优化：明亮/暗色主题下可自定义高亮颜色，可限制过长条目的显示长度。

### 核心功能
- 列表大纲模式：无序列表项按层级呈现为类似标题的视觉样式。在笔记顶部的 YAML 属性区添加 cssclasses: list-outline-mode 即可开启。
- 大纲切换：侧边栏自动跟随当前文档，目前支持标题大纲、列表大纲和白板大纲。
- 行时间：每一行记录并显示自己的“最后编辑时间”。

### 安装方式
*注：需要 Obsidian v1.5.7 及以上版本。*

**插件市场安装**
1. 打开 **设置** > **第三方插件**，关闭**安全模式**。
2. 搜索 **Bullet List Outline** 并安装启用。

**手动安装**
1. 从 [Releases](https://github.com/yyldps/obsidian-bullet-list-outline/releases) 下载最新版本的 `main.js`、`manifest.json` 与 `styles.css`。
2. 将文件放入 `.obsidian/plugins/bullet-list-outline/` 文件夹。
3. 重启 Obsidian 并启用插件。

### 联系与协议
* **反馈**：[提交 Issue](https://github.com/yyldps/obsidian-bullet-list-outline/issues)
* **邮箱**：yyldps@163.com
* **开源协议**：[MIT](LICENSE)

### 鸣谢
* 本插件的开发灵感来源于 [obsidian-quiet-outline]([https://github.com/author/plugin](https://github.com/guopenghui/obsidian-quiet-outline)). 
