
 */

const obsidian = require("obsidian");

const VIEW_TYPE_UNIFIED_OUTLINE = "unified-outline-view";
const OUTLINE_DEBUG = false; // 想永久开启就改成 true；日常请用命令「记录性能日志（30 秒）」

// 性能日志：命令开启一个时间窗，期间的计时会同时写入 window.__outlinePerfLogs，方便整段复制
function debugOn() {
    if (OUTLINE_DEBUG) return true;
    try { return !!(window.__outlineDebugUntil && Date.now() < window.__outlineDebugUntil); } catch (e) { return false; }
}
function perfLog(msg) {
    try {
        const arr = (window.__outlinePerfLogs = window.__outlinePerfLogs || []);
        arr.push(msg);
        if (arr.length > 500) arr.splice(0, arr.length - 500);
    } catch (e) { /* ignore */ }
    console.log(msg);
}

const LOCALE = window.moment.locale();
const isZh = LOCALE === "zh-cn" || LOCALE === "zh-tw" || LOCALE === "zh";
const t = {
    behavior: isZh ? "行为" : "Behavior",
    defaultExpand: isZh ? "默认展开级别" : "Default expand level",
    defaultExpandDesc: isZh ? "打开新大纲时默认展示的深度。" : "Set the default depth when opening a new outline.",
    appearance: isZh ? "外观" : "Appearance",
    showChildCount: isZh ? "显示子节点数徽章" : "Show child count badges",
    showChildCountDesc: isZh ? "在父节点旁边显示包含的子节点总数。" : "Display the number of descendant items next to parent nodes.",
    truncate: isZh ? "截断文本长度" : "Truncate text length",
    truncateDesc: isZh ? "过长标题的自动省略字符数（填 0 关闭限制）。" : "Maximum characters to display for long items. Set 0 to disable.",
    lightColor: isZh ? "浅色主题发光颜色" : "Light theme glow color",
    lightColorDesc: isZh ? "自定义浅色主题下当前编辑节点的发光颜色。" : "Custom glow color for the active item in light theme.",
    darkColor: isZh ? "深色主题发光颜色" : "Dark theme glow color",
    darkColorDesc: isZh ? "自定义深色主题下当前编辑节点的发光颜色。" : "Custom glow color for the active item in dark theme.",
    level: (num) => isZh ? `级别 ${num}` : `Level ${num}`,
    all: "全部",
    emptyState: isZh ? "暂无活跃的文档或白板" : "No active document or canvas",
    outlineTitle: isZh ? "结构大纲" : "Outline"
};

const DEFAULT_SETTINGS = {
    defaultExpandLevel: 99,
    truncateLength: 30,
    showChildCount: true,
    lightGlowColor: "#007aff",
    darkGlowColor: "#ffffff"
};

// 需要富文本渲染的语法提示。不含这些的行直接用纯文本，省掉 MarkdownRenderer。
const RICH_HINT = /\[\[|\]\(|\*\*|__|`|~~|==|!\[|\$[^$\n]+\$/;

// ===== 虚拟化参数 =====
const VIRTUAL_DEFAULT = false;  // 默认不用窗口化渲染；命令可临时开启（虚拟化模式已可用，逐项验证后再定）
const VROW_H = 22;        // 虚拟行固定高度（px）
const VBUFFER = 8;        // 视口上下各多渲染几行
const VINDENT = 14;       // 每级缩进（px）

// ===== 第9轮可调参数 =====
// SIDEBAR_ANIM=false → 侧边栏折叠完全不做高度动画（最快、最稳）
const SIDEBAR_ANIM = true;
// 子内容高度超过这个值时改用"精简动画"：只动高度、120ms、不叠透明度（避免大图层逐帧合成）
const SIDEBAR_ANIM_MAX_HEIGHT = 800;
const LIST_LINE_RE = /^([ \t]*)([-*+])\s+(.*)/;
const TASK_LINE_RE = /^\[(.)\]\s+(.*)/;

// ---------- 轻量工具（不依赖 Obsidian 的 DOM 扩展，便于测试） ----------
function makeEl(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined && text !== null) el.textContent = text;
    return el;
}
function addClass(el, c) { if (el && c) el.classList.add(c); }
function removeClass(el, c) { if (el && c) el.classList.remove(c); }
function hasClass(el, c) { return !!(el && el.classList && el.classList.contains(c)); }
function setText(el, text) { if (el) el.textContent = text; }
function truncateText(text, max) {
    return max > 0 && text.length > max ? text.substring(0, max) + "..." : text;
}
// 尾随防抖：连续触发时只在静默 ms 后执行一次（替代 Obsidian 的 debounce）
function trailingDebounce(fn, ms) {
    let timer = null;
    const wrapped = function (...args) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { timer = null; fn.apply(this, args); }, ms);
    };
    wrapped.cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
    return wrapped;
}
function perfStart() { return debugOn() && typeof performance !== "undefined" ? performance.now() : 0; }
function perfEnd(label, start, extra) {
    if (!debugOn() || !start || typeof performance === "undefined") return;
    const ms = (performance.now() - start).toFixed(1);
    perfLog("[outline] " + label + ": " + ms + "ms" + (extra ? " " + extra : ""));
}

function hasListMode(cache) {
    const fm = cache && cache.frontmatter;
    const cssClasses = fm && fm.cssclasses;
    if (Array.isArray(cssClasses)) return cssClasses.includes("list-outline-mode");
    if (typeof cssClasses === "string") return cssClasses.includes("list-outline-mode");
    return false;
}

// ---------- 列表解析（与原版规则一致） ----------
function parseListTree(lines) {
    const root = { level: -1, depth: 0, children: [] };
    const stack = [root];
    const nodes = [];
    let inCodeBlock = false, inYaml = false;
    for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i];
        if (i === 0 && lineText.trim() === "---") { inYaml = true; continue; }
        if (inYaml && lineText.trim() === "---") { inYaml = false; continue; }
        if (inYaml) continue;
        if (lineText.trim().startsWith("```") || lineText.trim().startsWith("~~~")) { inCodeBlock = !inCodeBlock; continue; }
        if (inCodeBlock) continue;
        const m = lineText.match(LIST_LINE_RE);
        if (!m) continue;
        const level = m[1].replace(/\t/g, "    ").length;
        const node = { text: m[3], line: i, level, depth: 0, desc: 0, children: [] };
        while (stack.length > 1 && stack[stack.length - 1].level >= level) stack.pop();
        const parent = stack[stack.length - 1];
        node.depth = parent.depth + 1;
        parent.children.push(node);
        stack.push(node);
        nodes.push(node);
    }
    // 自底向上算子孙数（避免每个节点递归重算）
    for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        let d = n.children.length;
        for (const c of n.children) d += c.desc;
        n.desc = d;
    }
    return { roots: root.children, nodes };
}
function listStructSig(nodes) {
    let s = nodes.length + "|";
    for (let i = 0; i < nodes.length; i++) s += nodes[i].line + "/" + nodes[i].level + ",";
    return s;
}

// ---------- 插件 ----------
class UnifiedOutlinePlugin extends obsidian.Plugin {
    async onload() {
        await this.loadSettings();
        await this.initLineTime();
        this.applyCustomColors();
        this.registerView(VIEW_TYPE_UNIFIED_OUTLINE, (leaf) => new UnifiedOutlineView(leaf, this));
        this.addRibbonIcon("list-tree", t.outlineTitle, () => this.activateView());
        // 免改文件抓性能日志：命令面板运行后 30 秒内的计时会写入 window.__outlinePerfLogs
        this.addCommand({
            id: "outline-toggle-virtual",
            name: "切换虚拟化渲染（诊断用）",
            callback: () => {
                const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_UNIFIED_OUTLINE)[0];
                const view = leaf && leaf.view;
                if (!view || typeof view.renderListVirtual !== "function") {
                    try { new obsidian.Notice("侧边栏大纲未打开"); } catch (e) { /* ignore */ }
                    return;
                }
                view._virtual = !view._virtual;
                try { new obsidian.Notice(view._virtual ? "虚拟化渲染：已开启（单行、无折叠动画；重启恢复默认关）" : "虚拟化渲染：已关闭（默认）"); } catch (e) { /* ignore */ }
                view.updateView(true);
            }
        });
        this.addCommand({
            id: "outline-toggle-anim",
            name: "切换折叠动画（诊断用）",
            callback: () => {
                let off = false;
                try {
                    window.__outlineAnimOff = !window.__outlineAnimOff;
                    off = window.__outlineAnimOff;
                } catch (e) { /* ignore */ }
                try { new obsidian.Notice(off ? "折叠动画：已关闭（即时切换）" : "折叠动画：已开启"); } catch (e) { /* ignore */ }
            }
        });
        this.addCommand({
            id: "outline-perf-check",
            name: "检查侧边栏渲染开销",
            callback: () => {
                const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_UNIFIED_OUTLINE)[0];
                const view = leaf && leaf.view;
                if (!view || typeof view._perfCheck !== "function") {
                    try { new obsidian.Notice("侧边栏大纲未打开"); } catch (e) { /* ignore */ }
                    return;
                }
                const msg = view._perfCheck();
                try { new obsidian.Notice(msg); } catch (e) { /* ignore */ }
            }
        });
        this.addCommand({
            id: "outline-perf-log",
            name: "记录性能日志（30 秒）",
            callback: () => {
                try {
                    window.__outlinePerfLogs = [];
                    window.__outlineDebugUntil = Date.now() + 30000;
                } catch (e) { /* ignore */ }
                try {
                    new obsidian.Notice("Outline 性能日志已开启 30 秒。复现完在控制台执行：copy(__outlinePerfLogs.join('\\n'))");
                } catch (e) { /* ignore */ }
            }
        });
        this.addSettingTab(new UnifiedOutlineSettingTab(this.app, this));
    }
    onunload() {
        const styleEl = document.getElementById("unified-outline-custom-colors");
        if (styleEl) styleEl.remove();
        if (this._ltTimer) {
            clearTimeout(this._ltTimer);
            this._ltTimer = null;
        }
        if (this._ltStyleEl && this._ltStyleEl.parentNode)
            this._ltStyleEl.parentNode.removeChild(this._ltStyleEl);
        document.body.classList.remove("line-time-right");
        document.body.classList.remove("line-time-off");
    }
    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }
    async saveSettings() {
        await this.saveData(this.settings);
    }
    applyCustomColors() {
        let styleEl = document.getElementById("unified-outline-custom-colors");
        if (!styleEl) {
            styleEl = document.createElement("style");
            styleEl.id = "unified-outline-custom-colors";
            document.head.appendChild(styleEl);
        }
        const lightRgb = this.hexToRgb(this.settings.lightGlowColor);
        const darkRgb = this.hexToRgb(this.settings.darkGlowColor);
        styleEl.textContent = `
            html body.theme-light, body.theme-light {
                --my-glow-color: ${this.settings.lightGlowColor};
                --my-glow-shadow: 0 0 6px 1px rgba(${lightRgb}, 0.4);
            }
            html body.theme-dark, body.theme-dark {
                --my-glow-color: ${this.settings.darkGlowColor};
                --my-glow-shadow: 0 0 8px 1.5px rgba(${darkRgb}, 0.65);
            }
        `;
    }
    hexToRgb(hex) {
        const sanitized = hex.replace("#", "");
        if (sanitized.length !== 6) return "0, 122, 255";
        const r = parseInt(sanitized.substring(0, 2), 16);
        const g = parseInt(sanitized.substring(2, 4), 16);
        const b = parseInt(sanitized.substring(4, 6), 16);
        return `${r}, ${g}, ${b}`;
    }
    async activateView() {
        const { workspace } = this.app;
        let leaf = workspace.getLeavesOfType(VIEW_TYPE_UNIFIED_OUTLINE)[0];
        if (!leaf) {
            leaf = workspace.getRightLeaf(false);
            if (leaf) await leaf.setViewState({ type: VIEW_TYPE_UNIFIED_OUTLINE, active: true });
        }
        if (leaf) workspace.revealLeaf(leaf);
    }
}

// ---------- 视图 ----------
class UnifiedOutlineView extends obsidian.ItemView {
    constructor(leaf, plugin) {
        super(leaf);
        this.plugin = plugin;
        this.currentExpandLevel = this.plugin.settings.defaultExpandLevel;

        this._updating = false;
        this._dirty = false;

        // 行缓存：{ line, depth, node, rowEl, textEl, caretEl, childrenEl, ancestors }
        this._rows = [];
        this._rowByLine = new Map();
        this._activeRow = null;
        this._activeAncestors = [];

        this._mode = "";          // "list" | "heading" | "canvas" | "empty"
        this._currentActiveFile = null;
        this._headerEl = null;
        this._headerKey = "";
        this._titleEl = null;
        this._segContainer = null;
        this._segBtns = new Map();

        this._structSig = "";
        this._headingSig = "";
        this._textsHash = "";

        // 富文本懒渲染
        this._richCache = new Map();
        this._io = null;
        this._ioRoot = null;

        // 可见性缓存（避免每次事件都调 el.isShown() 触发强制同步布局）
        this._visible = true;
        this._visibilityMeasured = false;
        this._resizeObserver = null;

        // 动画状态：动画期间暂停后台更新/高亮，结束后补一次
        this._animCount = 0;
        this._pendingAfterAnim = false;

        // 虚拟化渲染（默认关；命令可临时开启，重启恢复默认关）
        this._virtual = VIRTUAL_DEFAULT;
        this._vRoots = null;
        this._vCollapsed = new Set();   // 存"折叠节点"的路径 key
        this._vRows = [];
        this._vSpacer = null;
        this._vRendered = new Map();
        this._vActiveIdx = -1;
        this._vRaf = 0;
        this._vScrollBound = false;

        // 白板轮询
        this._pollingTimer = null;
        this._pollingFile = null;
        this._lastDataHash = "";
        this._pollingInterval = 1000;
        this._activeFileRecheckTimer = null;
        this._activeFileRecheckCount = 0;

        this._canvasEventRefs = [];
        this.currentCanvas = null;
        this._lastTaskToggleTime = 0;
    }

    getViewType() { return VIEW_TYPE_UNIFIED_OUTLINE; }
    getDisplayText() { return t.outlineTitle; }
    getIcon() { return "list-tree"; }

    async onOpen() {
        this._debouncedUpdate = trailingDebounce(() => this.updateView(), 200);
        this._debouncedHighlight = trailingDebounce(() => {
            if (Date.now() - this._lastTaskToggleTime < 700) return;
            this._highlight(true);
        }, 120);

        this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.updateView()));
        this.registerEvent(this.app.workspace.on("file-open", () => this.updateView()));
        this.registerEvent(this.app.workspace.on("editor-change", () => {
            if (!this._isVisible()) return;   // 侧边栏不可见时不做任何重建
            if (this._animCount > 0) { this._pendingAfterAnim = true; return; }  // 折叠动画期间先不打断
            this._debouncedUpdate();
            this._debouncedHighlight();
        }));
        this.registerEvent(this.app.metadataCache.on("changed", (file) => {
            if (file !== this.app.workspace.getActiveFile()) return;
            if (!this._isVisible()) return;
            if (this._animCount > 0) { this._pendingAfterAnim = true; return; }
            const cache = this.app.metadataCache.getFileCache(file) || {};
            const mode = hasListMode(cache) ? "list" : "heading";
            // 列表模式的正文来自 editor-change，不必因元数据变化重建；
            // 标题模式完全依赖 metadataCache，必须跟随刷新（refreshHeading 里会先比对签名，代价很低）；
            // 模式切换（list ↔ heading）也必须重建。
            if (this._mode === "heading" || this._mode !== mode) this._debouncedUpdate();
        }));
        this.registerDomEvent(document, "selectionchange", () => {
            if (!this._rows.length || !this._isVisible()) return;
            if (this._animCount > 0) { this._pendingAfterAnim = true; return; }
            this._debouncedHighlight();
        });

        // 用 ResizeObserver 维护"是否可见"，替代 el.isShown()（后者会强制同步布局）
        if (typeof ResizeObserver === "function") {
            this._resizeObserver = new ResizeObserver((entries) => {
                const rect = entries[0] && entries[0].contentRect;
                if (!rect) return;
                this._visible = rect.width > 0 && rect.height > 0;
                this._visibilityMeasured = true;
            });
            try { this._resizeObserver.observe(this.contentEl); } catch (e) { /* ignore */ }
        }

        await this.updateView(true);
    }

    async onClose() {
        this.stopPolling();
        this.unregisterCanvasEvents();
        if (this._io) { this._io.disconnect(); this._io = null; }
        if (this._resizeObserver) { this._resizeObserver.disconnect(); this._resizeObserver = null; }
        if (this._debouncedUpdate) this._debouncedUpdate.cancel();
        if (this._debouncedHighlight) this._debouncedHighlight.cancel();
        this._rows = [];
        this._rowByLine.clear();
    }

    _isVisible() {
        // 缓存优先：ResizeObserver 已经告诉我们尺寸；没有测量过时退化为"是否挂载"
        if (this._visibilityMeasured) return this._visible;
        const el = this.contentEl;
        return !!(el && el.isConnected);
    }

    // ----- 主入口 -----
    async updateView(force = false) {
        if (this._animCount > 0) { this._pendingAfterAnim = true; return; }  // 动画期间不重建，避免与重排叠加
        if (this._updating) { this._dirty = true; return; }
        this._updating = true;
        const started = perfStart();
        try {
            const activeFile = this.app.workspace.getActiveFile();
            if (!activeFile) { this._renderEmpty(); return; }
            const ext = activeFile.extension;
            if (ext === "canvas") { await this.renderCanvas(activeFile, force); return; }
            if (ext !== "md") { this._renderEmpty(); return; }
            const cache = this.app.metadataCache.getFileCache(activeFile) || {};
            const listMode = hasListMode(cache);
            const mode = listMode ? "list" : "heading";
            const sameFile = this._currentActiveFile === activeFile.path;
            const view = this.getMarkdownViewForFile(activeFile);
            if (!view) { this._renderEmpty(); return; }

            if (mode === "list" && this._virtual) {
                this.renderListVirtual(activeFile, view);
                return;
            }

            if (mode !== this._mode || !sameFile || force || !this._headerEl || !this._rootEl()) {
                this._currentActiveFile = activeFile.path;
                if (mode === "list") this.renderListFull(activeFile, view);
                else this.renderHeadingFull(activeFile, cache, view);
            } else if (mode === "list") {
                this.refreshList(activeFile, view);
            } else {
                this.refreshHeading(activeFile, cache, view);
            }
        } catch (err) {
            console.error("Unified Outline render error:", err);
            this.contentEl.empty();
            this.contentEl.appendChild(makeEl("div", "outline-empty-state", "渲染出错: " + (err && err.message ? err.message : err)));
            this._mode = "empty";
        } finally {
            perfEnd("updateView", started);
            this._updating = false;
            if (this._dirty) {
                this._dirty = false;
                setTimeout(() => this.updateView(), 0);
            }
        }
    }

    _rootEl() {
        return this.contentEl.querySelector(".outline-root-container");
    }

    _renderEmpty() {
        if (this._mode === "empty" && this.contentEl.querySelector(".outline-empty-state")) {
            this.stopPolling();
            this.unregisterCanvasEvents();
            return;
        }
        this.stopPolling();
        this.unregisterCanvasEvents();
        this.contentEl.empty();
        this.contentEl.appendChild(makeEl("div", "outline-empty-state", t.emptyState));
        this._mode = "empty";
        this._headerEl = null;
        this._headerKey = "";
        this._rows = [];
        this._rowByLine.clear();
        this._activeRow = null;
        this._activeAncestors = [];
    }

    // ----- 头部（只建一次；同文件不重建） -----
    _ensureHeader(file, view) {
        const key = file.path + "|" + this._mode;
        if (this._headerEl && this._headerKey === key) {
            if (this._titleEl) setText(this._titleEl, file.basename);
            this._syncSegUI();
            return this._headerEl;
        }
        this._headerKey = key;
        const header = makeEl("div", "outline-header-container");
        const titleEl = makeEl("div", "outline-title-header", file.basename);
        const controls = makeEl("div", "outline-controls");
        const seg = makeEl("div", "outline-segmented-control");
        this._segBtns.clear();
        [1, 2, 3, 4, 5, 6].forEach((lv) => {
            const btn = makeEl("div", "segmented-btn", lv.toString());
            btn.addEventListener("click", () => {
                this.currentExpandLevel = lv;
                this._syncSegUI();
                this.expandToLevel(lv);
            });
            this._segBtns.set(lv, btn);
            seg.appendChild(btn);
        });
        const allBtn = makeEl("div", "segmented-btn", t.all);
        allBtn.addEventListener("click", () => {
            this.currentExpandLevel = 99;
            this._syncSegUI();
            this.expandToLevel(99);
        });
        this._segBtns.set(99, allBtn);
        seg.appendChild(allBtn);
        controls.appendChild(seg);
        if (view && view.editor) {
            const group = makeEl("div", "outline-btn-group");
            const topBtn = makeEl("button", "outline-btn");
            topBtn.setAttribute("title", "Top");
            obsidian.setIcon(topBtn, "arrow-up-to-line");
            topBtn.addEventListener("click", () => {
                view.editor.setCursor({ line: 0, ch: 0 });
                view.editor.scrollIntoView({ from: { line: 0, ch: 0 }, to: { line: 0, ch: 0 } }, true);
            });
            const bottomBtn = makeEl("button", "outline-btn");
            bottomBtn.setAttribute("title", "Bottom");
            obsidian.setIcon(bottomBtn, "arrow-down-to-line");
            bottomBtn.addEventListener("click", () => {
                const last = view.editor.lastLine();
                view.editor.setCursor({ line: last, ch: 0 });
                view.editor.scrollIntoView({ from: { line: last, ch: 0 }, to: { line: last, ch: 0 } }, true);
            });
            group.appendChild(topBtn);
            group.appendChild(bottomBtn);
            controls.appendChild(group);
        }
        header.appendChild(titleEl);
        header.appendChild(controls);
        this._headerEl = header;
        this._titleEl = titleEl;
        this._segContainer = seg;
        this._syncSegUI();
        return header;
    }

    _syncSegUI() {
        for (const [lv, btn] of this._segBtns) {
            if (lv === this.currentExpandLevel) addClass(btn, "is-active");
            else removeClass(btn, "is-active");
        }
    }

    _mount(header, rootEl) {
        if (this._headerEl && this._headerEl.parentElement === this.contentEl) {
            // 头部已在位
        } else {
            this.contentEl.appendChild(header);
        }
        const oldRoot = this._rootEl();
        if (oldRoot) oldRoot.remove();
        this.contentEl.appendChild(rootEl);
    }

    // ----- 列表模式：全量渲染（只建纯文本 DOM，同步） -----
    renderListFull(file, view) {
        const started = perfStart();
        this._mode = "list";
        this._currentActiveFile = file.path;
        const text = view.editor.getValue();
        const lines = text.split("\n");
        const parsed = parseListTree(lines);

        if (this._io) { this._io.disconnect(); }
        this._rows = [];
        this._rowByLine.clear();
        this._activeRow = null;
        this._activeAncestors = [];

        const header = this._ensureHeader(file, view);
        const rootEl = makeEl("div", "outline-root-container list-mode markdown-rendered contains-task-list");
        const frag = document.createDocumentFragment();
        const body = makeEl("div");
        for (const node of parsed.roots) this._buildListSubtree(node, body, file, view, []);
        while (body.firstChild) frag.appendChild(body.firstChild);
        rootEl.appendChild(frag);

        // 行数组按行号升序（列表树 DFS 天然递增，这里兜底排序一次）
        this._rows.sort((a, b) => a.line - b.line);
        this._structSig = listStructSig(parsed.nodes);
        this._mount(header, rootEl);
        this.expandToLevel(this.currentExpandLevel);
        this._highlight(false);
        perfEnd("renderListFull", started, "nodes=" + parsed.nodes.length);
    }

    _buildListSubtree(node, parentEl, file, view, ancestors) {
        const ref = this._buildListRow(node, file, view, ancestors);
        parentEl.appendChild(ref.nodeEl);
        if (node.children.length) {
            const childrenEl = makeEl("div", "outline-children");
            ref.childrenEl = childrenEl;
            ref.nodeEl.appendChild(childrenEl);
            const childAncestors = ancestors.concat([ref]);
            for (const child of node.children) this._buildListSubtree(child, childrenEl, file, view, childAncestors);
        }
    }

    _buildListRow(node, file, view, ancestors) {
        const made = this._createRowEl(node, file, view, ancestors);
        this._rows.push(made.ref);
        this._rowByLine.set(node.line, made.ref);
        made.ref.nodeEl = made.nodeEl;
        return made.ref;
    }

    // 创建一行的 DOM（不含子级容器），返回 { nodeEl, ref }
    _createRowEl(node, file, view, ancestors) {
        const hasChildren = node.children.length > 0;
        const nodeEl = makeEl("div", "outline-node");
        nodeEl.setAttribute("data-level", String(node.depth));
        const depthCls = Math.min(node.depth, 6);
        const row = makeEl("div", "outline-row list-row" + (hasChildren ? " list-heading-depth-" + depthCls : ""));
        row.setAttribute("data-line", String(node.line));

        const ref = {
            line: node.line, depth: node.depth, node, rowEl: row, nodeEl,
            caretEl: null, childrenEl: null, textEl: null,
            ancestors: ancestors || []
        };

        // 折叠三角
        const caret = makeEl("div", "outline-caret");
        if (hasChildren) {
            obsidian.setIcon(caret, "chevron-down");
            caret.addEventListener("click", (e) => this._toggleCollapse(ref, e));
        } else {
            addClass(caret, "is-empty");
        }
        ref.caretEl = caret;
        row.appendChild(caret);

        // 任务或圆点
        let displayText = node.text;
        const taskMatch = displayText.match(TASK_LINE_RE);
        if (taskMatch) {
            displayText = taskMatch[2];
            const taskChar = taskMatch[1];
            addClass(row, "task-list-item");
            row.setAttribute("data-task", taskChar);
            const cb = makeEl("input", "task-list-item-checkbox");
            cb.type = "checkbox";
            cb.setAttribute("data-task", taskChar);   // 关键：主题/插件按此属性渲染勾与"进行中"等状态（原版有，此前遗漏）
            cb.checked = taskChar !== " ";
            if (cb.checked) addClass(row, "is-checked");
            cb.addEventListener("click", (e) => this._toggleTask(e, ref, view));
            row.appendChild(cb);
        } else {
            row.appendChild(makeEl("div", "outline-bullet"));
        }

        // 文本：先同步纯文本；含富文本语法时再懒渲染升级
        const textEl = makeEl("div", "outline-text");
        textEl.textContent = truncateText(displayText, this.plugin.settings.truncateLength);
        row.appendChild(textEl);
        ref.textEl = textEl;
        if (RICH_HINT.test(displayText)) this._queueRich(textEl, displayText, file);

        // 子节点数徽章
        if (hasChildren && this.plugin.settings.showChildCount) {
            row.appendChild(makeEl("div", "outline-badge", String(node.desc)));
        }

        // 点击跳转
        row.addEventListener("click", () => {
            if (!view || !view.editor) return;
            view.editor.setCursor({ line: node.line, ch: 0 });
            view.editor.scrollIntoView({ from: { line: node.line, ch: 0 }, to: { line: node.line, ch: 0 } }, true);
            if (view.leaf) view.leaf.focus();
        });
        nodeEl.appendChild(row);
        return { nodeEl, ref };
    }

    _toggleTask(e, ref, view) {
        e.preventDefault();
        e.stopPropagation();
        this._lastTaskToggleTime = Date.now();
        const row = ref.rowEl;
        const currentChar = row.getAttribute("data-task") || " ";
        const nextChar = currentChar === " " ? "x" : " ";
        row.setAttribute("data-task", nextChar);
        const cb = row.querySelector(".task-list-item-checkbox");
        if (cb) {
            cb.checked = nextChar !== " ";
            cb.setAttribute("data-task", nextChar);
        }
        if (nextChar === " ") removeClass(row, "is-checked"); else addClass(row, "is-checked");
        const editor = view.editor;
        const lineText = editor.getLine(ref.line);
        const m = lineText.match(/^(\s*[-*+]\s*\[)(.)(\].*)/);
        if (m) {
            editor.replaceRange(m[1] + nextChar + m[3],
                { line: ref.line, ch: 0 }, { line: ref.line, ch: lineText.length });
        }
        // 不整树重建：等 editor-change 的差分更新自己改这一行
    }

    // ----- 列表模式：增量刷新（结构没变时只改变化的行） -----
    refreshList(file, view) {
        const started = perfStart();
        const text = view.editor.getValue();
        const parsed = parseListTree(text.split("\n"));
        const sig = listStructSig(parsed.nodes);

        if (sig !== this._structSig || parsed.nodes.length !== this._rows.length) {
            this.renderListFull(file, view);   // 结构变了：整树重建（现在很便宜）
            return;
        }
        let changed = 0;
        for (let i = 0; i < parsed.nodes.length; i++) {
            const node = parsed.nodes[i];
            const ref = this._rows[i];
            if (ref.node.text === node.text) continue;
            changed++;
            ref.node = node;
            ref.depth = node.depth;
            this._rebuildRow(ref, node, file, view);
        }
        if (this._titleEl && this._titleEl.textContent !== file.basename) setText(this._titleEl, file.basename);
        this._highlight(false);
        perfEnd("refreshList", started, "changed=" + changed);
    }

    _rebuildRow(ref, node, file, view) {
        const oldRow = ref.rowEl;
        const parent = oldRow.parentElement;
        const oldTextEl = ref.textEl;
        if (oldTextEl && this._io) {
            try { this._io.unobserve(oldTextEl); } catch (e) { /* ignore */ }
        }
        const made = this._createRowEl(node, file, view, ref.ancestors);
        ref.rowEl = made.ref.rowEl;
        ref.caretEl = made.ref.caretEl;
        ref.textEl = made.ref.textEl;
        // 保留折叠状态
        if (ref.childrenEl && ref.caretEl && hasClass(ref.childrenEl, "is-hidden")) {
            addClass(ref.caretEl, "is-collapsed");
        }
        if (parent) parent.replaceChild(ref.rowEl, oldRow);
    }

    _toggleCollapse(ref, e) {
        if (e && e.stopPropagation) e.stopPropagation();
        const childrenEl = ref.childrenEl;
        if (!childrenEl) return;
        const hidden = hasClass(childrenEl, "is-hidden");
        if (hidden) this._expandChildren(ref, true);
        else this._collapseChildren(ref, true);
    }

    // ----- 折叠动画（侧边栏专属；正文折叠是 CM6 原生行为，见 styles.css 说明） -----
    _prefersReducedMotion() {
        try {
            if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
                return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            }
        } catch (e) { /* ignore */ }
        return false;
    }

    _clearChildrenInline(el) {
        if (!el || !el.style) return;
        el.style.transition = "";
        el.style.maxHeight = "";
        el.style.overflow = "";
        el.style.opacity = "";
        el.style.transform = "";
        el.style.willChange = "";
        el.style.contain = "";
    }

    // ----- 动画期间的性能开关 -----
    // max-height 过渡会逐帧重排；侧边栏节点多时重排范围大 → 掉帧、鼠标发黏。
    // 办法：动画期间给内容根节点加 class，CSS 里限制重排范围（contain）、
    // 临时关掉 header 的 backdrop-filter。结束后立刻恢复。
    _beginAnim() {
        this._animCount = (this._animCount || 0) + 1;
        if (this._animCount !== 1) return;
        if (debugOn() && typeof performance !== "undefined") {
            this._animT0 = performance.now();
            this._startFrameProbe();
        }
        if (this.contentEl) this.contentEl.classList.add("outline-animating");
    }

    // 只在调试窗口内启用：记录动画期间的帧数与最大帧间隔（>50ms 说明渲染掉帧，与 JS 无关）
    _startFrameProbe() {
        if (typeof requestAnimationFrame !== "function" || typeof performance === "undefined") return;
        this._frameProbe = { last: performance.now(), max: 0, frames: 0, raf: 0 };
        const tick = () => {
            const p = this._frameProbe;
            if (!p) return;
            const now = performance.now();
            const gap = now - p.last;
            p.last = now;
            if (gap > p.max) p.max = gap;
            p.frames++;
            p.raf = requestAnimationFrame(tick);
        };
        this._frameProbe.raf = requestAnimationFrame(tick);
    }

    _stopFrameProbe() {
        const p = this._frameProbe;
        if (!p) return;
        this._frameProbe = null;
        if (p.raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(p.raf);
        if (debugOn()) {
            perfLog("[outline] 动画期间帧数: " + p.frames + "，最大帧间隔: " + p.max.toFixed(0) + "ms");
        }
    }

    _endAnim() {
        this._animCount = Math.max(0, (this._animCount || 1) - 1);
        if (this._animCount !== 0) return;
        this._stopFrameProbe();
        if (debugOn() && this._animT0 && typeof performance !== "undefined") {
            perfLog("[outline] 折叠动画总耗时: " + (performance.now() - this._animT0).toFixed(0) + "ms"
                + (this._pendingAfterAnim ? "（期间有被推迟的更新）" : ""));
            this._animT0 = 0;
        }
        if (this.contentEl) this.contentEl.classList.remove("outline-animating");
        // 动画期间被推迟的更新/高亮，在这里补一次（放到下一帧，避免与收尾布局撞在一起）
        if (this._pendingAfterAnim) {
            this._pendingAfterAnim = false;
            setTimeout(() => {
                if (this._animCount > 0) { this._pendingAfterAnim = true; return; }
                this.updateView();
                this._highlight(false);
            }, 0);
        }
    }

    // 折叠时长按内容高度缩放：小内容 140ms 起，大内容最多 340ms。
    // 高度越大，"底部裁切线"扫过速度越快；配合透明度淡出，可见部分才有可感知的消失过程。
    _animDuration(h) {
        if (typeof h !== "number" || !isFinite(h)) return 180;
        return Math.min(200, Math.max(120, Math.round(h / 4)));
    }

    // 当前实际渲染高度（用于"动画途中反向"从当前位置继续，避免跳回满高/零高）
    _currentRenderedHeight(el) {
        try {
            if (typeof el.getBoundingClientRect === "function") {
                const h = el.getBoundingClientRect().height;
                if (typeof h === "number" && isFinite(h)) return h;
            }
        } catch (e) { /* ignore */ }
        return typeof el.scrollHeight === "number" ? el.scrollHeight : 0;
    }

    // 取消某节点上未完成的动画（清监听/计时器，并平衡 _animCount）
    _cancelNodeAnim(ref) {
        const a = ref && ref._anim;
        if (!a) return;
        if (a.timer) { clearTimeout(a.timer); a.timer = 0; }
        if (a.listener && ref.childrenEl) {
            try { ref.childrenEl.removeEventListener("transitionend", a.listener); } catch (e) { /* ignore */ }
        }
        a.listener = null;
        if (a.active) { a.active = false; this._endAnim(); }
    }

    _runChildrenAnim(ref, fromH, toH, dur, fade, collapseAfter) {
        const el = ref.childrenEl;
        const a = (ref._anim = ref._anim || { token: 0, timer: 0, listener: null, active: false });
        const token = ++a.token;
        this._beginAnim();
        a.active = true;
        el.style.contain = "layout paint";
        el.style.willChange = fade ? "max-height, opacity" : "max-height";
        el.style.overflow = "hidden";
        el.style.transition = "none";
        el.style.maxHeight = fromH + "px";
        if (fade) el.style.opacity = fromH > 0 ? "1" : "0";
        void el.offsetHeight;
        el.style.transition = fade
            ? "max-height " + dur + "ms cubic-bezier(0.22, 0.61, 0.36, 1), opacity " + dur + "ms ease"
            : "max-height " + dur + "ms cubic-bezier(0.22, 0.61, 0.36, 1)";
        el.style.maxHeight = toH + "px";
        if (fade) el.style.opacity = toH > 0 ? "1" : "0";

        let finished = false;
        const finish = () => {
            if (finished) return;
            finished = true;
            if (a.token !== token) return;              // 已被新动画接管
            el.removeEventListener("transitionend", finish);
            if (a.timer) { clearTimeout(a.timer); a.timer = 0; }
            a.listener = null;
            a.active = false;
            if (collapseAfter) el.classList.add("is-hidden");
            this._clearChildrenInline(el);
            this._endAnim();
        };
        a.listener = finish;
        el.addEventListener("transitionend", finish);
        a.timer = setTimeout(finish, dur + 60);
    }

    // 动画总开关：常量 SIDEBAR_ANIM + 运行时开关 window.__outlineAnimOff（命令可切）
    _animEnabled() {
        if (!SIDEBAR_ANIM) return false;
        try { return !window.__outlineAnimOff; } catch (e) { return true; }
    }

    // 快速连点降级：短时间多次触发时直接即时切换，避免反复强制布局导致掉帧
    _rapidMode() {
        if (!this._animEnabled()) return true;
        const now = Date.now();
        this._animStamps = (this._animStamps || []).filter((t) => now - t < 700);
        this._animStamps.push(now);
        return this._animStamps.length > 4;
    }

    // 诊断：一次性测量侧边栏的 DOM 规模与"一次强制布局"的耗时
    _perfCheck() {
        const root = this.contentEl ? this.contentEl.querySelector(".outline-root-container") : null;
        const rows = this._rows.length;
        const nodes = root ? root.querySelectorAll(".outline-node").length : 0;
        let forced = 0;
        if (root && typeof performance !== "undefined") {
            const t0 = performance.now();
            void root.offsetHeight;   // 强制同步布局
            forced = performance.now() - t0;
        }
        const msg = "[outline] 自检：行数=" + rows + "，DOM 节点=" + nodes +
            "，一次强制布局=" + forced.toFixed(1) + "ms，折叠动画=" + (this._animEnabled() ? "开" : "关");
        perfLog(msg);
        return msg;
    }

    _expandChildren(ref, animate) {
        const el = ref.childrenEl;
        if (!el) return;
        if (ref.caretEl) ref.caretEl.classList.remove("is-collapsed");
        const wasHidden = hasClass(el, "is-hidden");
        if (wasHidden) el.classList.remove("is-hidden");
        const fromH = wasHidden ? 0 : this._currentRenderedHeight(el);
        const target = typeof el.scrollHeight === "number" ? el.scrollHeight : 0;
        this._cancelNodeAnim(ref);
        if (!animate || target <= 0 || this._prefersReducedMotion() || this._rapidMode()) {
            this._clearChildrenInline(el);
            return;
        }
        const light = target > SIDEBAR_ANIM_MAX_HEIGHT;
        const dur = light ? 120 : this._animDuration(target);
        this._runChildrenAnim(ref, fromH, target, dur, !light, false);
    }

    _collapseChildren(ref, animate) {
        const el = ref.childrenEl;
        if (!el) return;
        if (ref.caretEl) ref.caretEl.classList.add("is-collapsed");
        const fromH = this._currentRenderedHeight(el);
        this._cancelNodeAnim(ref);
        if (!animate || this._prefersReducedMotion() || this._rapidMode()) {
            el.classList.add("is-hidden");
            this._clearChildrenInline(el);
            return;
        }
        const light = fromH > SIDEBAR_ANIM_MAX_HEIGHT;
        const dur = light ? 120 : this._animDuration(fromH);
        this._runChildrenAnim(ref, fromH, 0, dur, !light, true);
    }

    // ================= 虚拟化渲染（窗口化） =================
    // 思路：把树摊平成"行表"，只渲染视口附近几十行，绝对定位到各自的 top。
    // 行固定高度 → 不需要测量；折叠/展开 = 改折叠集合 + 重算行表（不碰上千个 DOM）。

    _virtualReady() {
        // 只有"列表模式"才用虚拟化；标题模式/白板模式保持原渲染
        return !!this._virtual && this._mode === "list";
    }

    // 摊平：返回 [{ node, depth, key }]；折叠集合里的节点不展开其子级
    _flattenTree(roots, collapsedSet) {
        const out = [];
        const walk = (nodes, depth, parentKey) => {
            for (const n of nodes) {
                const key = parentKey ? parentKey + "\u0000" + n.text : n.text;
                out.push({ node: n, depth, key });
                if (n.children && n.children.length && !collapsedSet.has(key)) {
                    walk(n.children, depth + 1, key);
                }
            }
        };
        walk(roots, 1, "");
        return out;
    }

    _ensureVirtualScroll() {
        if (this._vScrollBound) return;
        this._vScrollBound = true;
        this.registerDomEvent(this.contentEl, "scroll", () => {
            if (this._vRaf) return;
            const raf = (typeof requestAnimationFrame === "function")
                ? requestAnimationFrame
                : (fn) => setTimeout(fn, 16);
            this._vRaf = raf(() => {
                this._vRaf = 0;
                this._renderVirtualWindow();
            });
        }, { passive: true });
    }

    renderListVirtual(file, view) {
        const started = perfStart();
        this._mode = "list";
        this._currentActiveFile = file.path;
        const text = view.editor.getValue();
        const parsed = parseListTree(text.split("\n"));
        this._vRoots = parsed.roots;
        if (!this._vCollapsed) this._vCollapsed = new Set();

        // 从树形渲染切过来时，清掉可能残留的动画状态（否则头部/区域样式会停在动画态）
        this._animCount = 0;
        if (this.contentEl) this.contentEl.classList.remove("outline-animating");

        const header = this._ensureHeader(file, view);
        const rootEl = makeEl("div", "outline-root-container virtual-mode");
        const spacer = makeEl("div", "outline-virtual-spacer");
        rootEl.appendChild(spacer);
        this._vSpacer = spacer;
        this._vRendered = new Map();
        this._vActiveIdx = -1;

        this._ensureVirtualScroll();
        this._mount(header, rootEl);
        this._rebuildVirtualRows();
        this._afterVirtualRowsChanged();
        perfEnd("renderListVirtual", started);
    }

    _rebuildVirtualRows() {
        if (!this._vRoots || !this._vSpacer) return;
        this._vRows = this._flattenTree(this._vRoots, this._vCollapsed);
        this._vSpacer.style.height = (this._vRows.length * VROW_H) + "px";
        for (const el of this._vRendered.values()) { if (el && el.remove) el.remove(); }
        this._vRendered = new Map();
        this._vActiveIdx = -1;
    }

    _renderVirtualWindow() {
        if (!this._vSpacer || !this._vRows.length) return;
        const scroller = this.contentEl;
        const scrollTop = (typeof scroller.scrollTop === "number" ? scroller.scrollTop : 0) || 0;
        const viewport = (typeof scroller.clientHeight === "number" && scroller.clientHeight > 0) ? scroller.clientHeight : 600;
        let first = Math.max(0, Math.floor(scrollTop / VROW_H) - VBUFFER);
        let last = Math.min(this._vRows.length - 1, Math.ceil((scrollTop + viewport) / VROW_H) + VBUFFER);
        if (last < first) {                       // 越界兜底：至少渲染开头一屏，避免整块空白
            first = 0;
            last = Math.min(this._vRows.length - 1, Math.ceil(viewport / VROW_H));
        }

        for (const [idx, el] of Array.from(this._vRendered)) {
            if (idx < first || idx > last) {
                if (el && el.remove) el.remove();
                this._vRendered.delete(idx);
            }
        }
        const view = this.getMarkdownViewForFile(this.app.workspace.getActiveFile());
        for (let i = first; i <= last; i++) {
            if (this._vRendered.has(i)) continue;
            const el = this._createVirtualRow(this._vRows[i], i, view);
            this._vSpacer.appendChild(el);
            this._vRendered.set(i, el);
        }
        // 恢复当前行高亮
        if (this._vActiveIdx >= 0 && this._vRendered.has(this._vActiveIdx)) {
            addClass(this._vRendered.get(this._vActiveIdx), "is-active");
        }
    }

    _createVirtualRow(info, idx, view) {
        const node = info.node;
        const row = makeEl("div", "outline-vrow");
        row.style.position = "absolute";
        row.style.top = (idx * VROW_H) + "px";
        row.style.left = "0";
        row.style.right = "0";
        row.style.height = VROW_H + "px";
        row.style.paddingInlineStart = (8 + (info.depth - 1) * VINDENT) + "px";
        row.setAttribute("data-line", String(node.line));

        const hasChildren = node.children && node.children.length > 0;
        const collapsed = this._vCollapsed.has(info.key);
        const ref = { line: node.line, node, rowEl: row, depth: info.depth, key: info.key, textEl: null, caretEl: null };

        const caret = makeEl("div", "outline-caret");
        if (hasChildren) {
            obsidian.setIcon(caret, "chevron-down");
            if (collapsed) addClass(caret, "is-collapsed");
            caret.addEventListener("click", (e) => {
                if (e && e.stopPropagation) e.stopPropagation();
                if (this._vCollapsed.has(info.key)) this._vCollapsed.delete(info.key);
                else this._vCollapsed.add(info.key);
                this._rebuildVirtualRows();
                this._afterVirtualRowsChanged();
            });
        } else {
            addClass(caret, "is-empty");
        }
        ref.caretEl = caret;
        row.appendChild(caret);

        let displayText = node.text;
        const taskMatch = displayText.match(TASK_LINE_RE);
        if (taskMatch) {
            displayText = taskMatch[2];
            const taskChar = taskMatch[1];
            addClass(row, "task-list-item");
            row.setAttribute("data-task", taskChar);
            const cb = makeEl("input", "task-list-item-checkbox");
            cb.type = "checkbox";
            cb.setAttribute("data-task", taskChar);
            cb.checked = taskChar !== " ";
            if (cb.checked) addClass(row, "is-checked");
            cb.addEventListener("click", (e) => this._toggleTask(e, ref, view));
            row.appendChild(cb);
        } else {
            row.appendChild(makeEl("div", "outline-bullet"));
        }

        const textEl = makeEl("div", "outline-text");
        textEl.textContent = truncateText(displayText, this.plugin.settings.truncateLength);
        textEl.title = displayText;   // 单行省略号，完整内容悬停可见
        row.appendChild(textEl);
        ref.textEl = textEl;

        if (hasChildren && this.plugin.settings.showChildCount) {
            row.appendChild(makeEl("div", "outline-badge", String(node.desc)));
        }

        row.addEventListener("click", () => {
            if (!view || !view.editor) return;
            view.editor.setCursor({ line: node.line, ch: 0 });
            view.editor.scrollIntoView({ from: { line: node.line, ch: 0 }, to: { line: node.line, ch: 0 } }, true);
            if (view.leaf) view.leaf.focus();
        });
        return row;
    }

    // 虚拟模式下的光标高亮：行表按行号升序 → 二分
    _vHighlight(doScroll) {
        if (!this._vRows.length) return;
        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile || activeFile.extension !== "md") return;
        const view = this.getMarkdownViewForFile(activeFile);
        if (!view) return;
        const cursorLine = view.editor.getCursor().line;
        let lo = 0, hi = this._vRows.length - 1, ans = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (this._vRows[mid].node.line <= cursorLine) { ans = mid; lo = mid + 1; } else hi = mid - 1;
        }
        if (ans < 0) return;

        if (doScroll) {
            const scroller = this.contentEl;
            const st = (typeof scroller.scrollTop === "number" ? scroller.scrollTop : 0) || 0;
            const vh = (scroller.clientHeight > 0 ? scroller.clientHeight : 600);
            const top = ans * VROW_H;
            if (top < st || top + VROW_H > st + vh) {
                scroller.scrollTop = Math.max(0, top - Math.floor(vh / 2));
                this._renderVirtualWindow();
            }
        }

        if (ans === this._vActiveIdx) return;
        if (this._vActiveIdx >= 0 && this._vRendered.has(this._vActiveIdx)) {
            removeClass(this._vRendered.get(this._vActiveIdx), "is-active");
        }
        this._vActiveIdx = ans;
        if (this._vRendered.has(ans)) addClass(this._vRendered.get(ans), "is-active");
    }

    // 行表变化后的统一收尾：
    // ① 把 scrollTop 夹到新的最大滚动范围内（否则窗口会算到行表外 → 整块空白/透明）
    // ② 再渲染窗口；③ 重新定位高亮
    _afterVirtualRowsChanged() {
        const scroller = this.contentEl;
        if (scroller && this._vRows.length) {
            const viewport = (scroller.clientHeight > 0 ? scroller.clientHeight : 600);
            const maxTop = Math.max(0, this._vRows.length * VROW_H - viewport);
            const st = typeof scroller.scrollTop === "number" ? scroller.scrollTop : 0;
            if (st > maxTop) scroller.scrollTop = maxTop;
        }
        this._renderVirtualWindow();
        this._highlight(false);
    }

    // 虚拟模式下 expandToLevel：重建折叠集合
    _virtualExpandToLevel(level) {
        if (!this._vRoots) return;
        this._vCollapsed = new Set();
        const walk = (nodes, depth, parentKey) => {
            for (const n of nodes) {
                const key = parentKey ? parentKey + "\u0000" + n.text : n.text;
                if (depth >= level) this._vCollapsed.add(key);
                if (n.children && n.children.length) walk(n.children, depth + 1, key);
            }
        };
        walk(this._vRoots, 1, "");
        this._rebuildVirtualRows();
        this._afterVirtualRowsChanged();
    }

    // ----- 富文本懒渲染（可见才渲染，按文本缓存） -----
    _queueRich(textEl, rawText, file) {
        textEl._outlineRaw = rawText;
        textEl._outlineFile = file;
        const cached = this._richCache.get(rawText);
        if (cached) {
            this._paintRich(textEl, cached);
            return;
        }
        if (!this._io) this._initIO();
        if (this._io) this._io.observe(textEl);
        else this._renderRichNow(textEl);
    }

    _initIO() {
        if (typeof IntersectionObserver !== "function") return;
        this._io = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                const el = entry.target;
                try { this._io.unobserve(el); } catch (e) { /* ignore */ }
                if (!el.isConnected) continue;
                this._renderRichNow(el);
            }
        }, { root: this.contentEl, rootMargin: "250px" });
    }

    _renderRichNow(el) {
        const raw = el._outlineRaw;
        const file = el._outlineFile;
        if (!raw) return;
        const cached = this._richCache.get(raw);
        if (cached) { this._paintRich(el, cached); return; }
        const tmp = makeEl("div");
        Promise.resolve()
            .then(() => obsidian.MarkdownRenderer.renderMarkdown(raw, tmp, file ? file.path : "", this))
            .then(() => {
                // 去掉 <p> 包裹（与原版一致）
                const p = tmp.querySelector("p");
                if (p) {
                    while (p.firstChild) tmp.appendChild(p.firstChild);
                    p.remove();
                }
                const frag = document.createDocumentFragment();
                while (tmp.firstChild) frag.appendChild(tmp.firstChild);
                this._richCache.set(raw, frag);
                if (el.isConnected) this._paintRich(el, this._richCache.get(raw));
            })
            .catch((err) => {
                console.error("Failed to render list item:", err);
                el.textContent = raw;
            });
    }

    _paintRich(el, frag) {
        if (!frag) return;
        el.textContent = "";
        el.appendChild(frag.cloneNode(true));
    }

    // ----- 标题模式 -----
    _headingsSig(headings) {
        if (!headings) return "0";
        let s = headings.length + "|";
        for (const h of headings) s += h.level + ":" + h.position.start.line + ":" + h.heading.length + ",";
        return s;
    }

    renderHeadingFull(file, cache, view) {
        this._mode = "heading";
        this._currentActiveFile = file.path;
        const headings = cache.headings || [];
        this._headingSig = this._headingsSig(headings);
        this._rows = [];
        this._rowByLine.clear();
        this._activeRow = null;
        this._activeAncestors = [];
        if (this._io) this._io.disconnect();

        const header = this._ensureHeader(file, view);
        const rootEl = makeEl("div", "outline-root-container heading-mode");
        if (!headings.length) {
            rootEl.appendChild(makeEl("div", "outline-empty-state", t.emptyState));
        } else {
            const roots = [];
            const stack = [];
            for (const h of headings) {
                const node = { heading: h, depth: 0, desc: 0, children: [] };
                while (stack.length > 0 && stack[stack.length - 1].heading.level >= h.level) stack.pop();
                if (stack.length === 0) roots.push(node); else stack[stack.length - 1].children.push(node);
                node.depth = stack.length + 1;
                stack.push(node);
            }
            const count = (n) => { let d = n.children.length; for (const c of n.children) d += count(c); n.desc = d; return d; };
            for (const r of roots) count(r);
            for (const r of roots) this._buildHeadingSubtree(r, rootEl, view, []);
            this._rows.sort((a, b) => a.line - b.line);
        }
        this._mount(header, rootEl);
        this.expandToLevel(this.currentExpandLevel);
        this._highlight(false);
    }

    _buildHeadingSubtree(node, parentEl, view, ancestors) {
        const hasChildren = node.children.length > 0;
        const nodeEl = makeEl("div", "outline-node");
        nodeEl.setAttribute("data-level", String(node.depth));
        const row = makeEl("div", "outline-row heading-row heading-level-" + node.heading.level);
        row.setAttribute("data-line", String(node.heading.position.start.line));
        const ref = {
            line: node.heading.position.start.line, depth: node.depth, node,
            rowEl: row, nodeEl, caretEl: null, childrenEl: null, textEl: null, ancestors
        };
        const caret = makeEl("div", "outline-caret");
        if (hasChildren) {
            obsidian.setIcon(caret, "chevron-down");
            caret.addEventListener("click", (e) => this._toggleCollapse(ref, e));
        } else addClass(caret, "is-empty");
        ref.caretEl = caret;
        row.appendChild(caret);
        const textEl = makeEl("div", "outline-text heading-text");
        textEl.textContent = truncateText(node.heading.heading, this.plugin.settings.truncateLength);
        row.appendChild(textEl);
        ref.textEl = textEl;
        if (hasChildren && this.plugin.settings.showChildCount) row.appendChild(makeEl("div", "outline-badge", String(node.desc)));
        row.addEventListener("click", () => {
            if (!view || !view.editor) return;
            const line = node.heading.position.start.line;
            view.editor.setCursor({ line, ch: 0 });
            view.editor.scrollIntoView({ from: { line, ch: 0 }, to: { line, ch: 0 } }, true);
            if (view.leaf) view.leaf.focus();
        });
        nodeEl.appendChild(row);
        parentEl.appendChild(nodeEl);
        this._rows.push(ref);
        this._rowByLine.set(ref.line, ref);
        if (hasChildren) {
            const childrenEl = makeEl("div", "outline-children");
            ref.childrenEl = childrenEl;
            nodeEl.appendChild(childrenEl);
            const nextAncestors = ancestors.concat([ref]);
            for (const child of node.children) this._buildHeadingSubtree(child, childrenEl, view, nextAncestors);
        }
    }

    refreshHeading(file, cache, view) {
        const sig = this._headingsSig(cache.headings || []);
        if (sig === this._headingSig) return;
        this.renderHeadingFull(file, cache, view);
    }

    // ----- 白板模式 -----
    async renderCanvas(file, force) {
        const view = this.getCanvasViewForFile(file);
        if (!view || view.getViewType() !== "canvas") { this._renderEmpty(); return; }
        const canvas = view.canvas;
        if (!canvas) { this._renderEmpty(); return; }
        this._mode = "canvas";
        this._currentActiveFile = file.path;
        if (this.currentCanvas !== canvas) {
            this.unregisterCanvasEvents();
            this.currentCanvas = canvas;
            this.registerCanvasEvents(canvas);
        }
        this.startPolling(file);
        let data, tree;
        try {
            data = canvas.getData();
            tree = this.buildCanvasTree(data.nodes || []);
        } catch (e) { return; }
        const hash = this.hashData(data);
        const oldRoot = this._rootEl();
        if (!force && hash === this._lastDataHash && oldRoot) { this._highlight(false); return; }
        this._lastDataHash = hash;
        this._rows = [];
        this._rowByLine.clear();
        this._activeRow = null;
        this._activeAncestors = [];
        if (this._io) this._io.disconnect();
        const header = this._ensureHeader(file, null);
        const rootEl = makeEl("div", "outline-root-container canvas-outline canvas-mode");
        if ((data.nodes || []).length === 0) rootEl.appendChild(makeEl("div", "outline-empty-state", t.emptyState));
        for (const rootNode of tree) this._buildCanvasSubtree(rootNode, rootEl, canvas, 1);
        this._mount(header, rootEl);
        this.expandToLevel(this.currentExpandLevel);
    }

    _buildCanvasSubtree(treeNode, parentEl, canvas, depth) {
        const nodeData = treeNode.data;
        const hasChildren = treeNode.children.length > 0;
        const nodeEl = makeEl("div", "outline-node");
        nodeEl.setAttribute("data-level", String(depth));
        const row = makeEl("div", "outline-row canvas-row");
        const ref = { line: -1, depth, node: treeNode, rowEl: row, nodeEl, caretEl: null, childrenEl: null, textEl: null, ancestors: [] };
        const caret = makeEl("div", "outline-caret");
        if (hasChildren) {
            obsidian.setIcon(caret, "chevron-down");
            caret.addEventListener("click", (e) => this._toggleCollapse(ref, e));
        } else addClass(caret, "is-empty");
        ref.caretEl = caret;
        row.appendChild(caret);
        const iconEl = makeEl("div", "canvas-icon");
        let label = "Untitled";
        if (nodeData.type === "group") {
            obsidian.setIcon(iconEl, "box-select");
            label = nodeData.label || "Group";
            addClass(row, "is-canvas-group");
        } else if (nodeData.type === "file") {
            obsidian.setIcon(iconEl, "file-text");
            label = nodeData.file ? nodeData.file.split(/[/\\]/).pop() || "File" : "File";
        } else if (nodeData.type === "text") {
            obsidian.setIcon(iconEl, "type");
            label = nodeData.text ? nodeData.text.split("\n")[0] : "Empty text";
        } else if (nodeData.type === "link") {
            obsidian.setIcon(iconEl, "link");
            label = nodeData.url || "Link";
        }
        row.appendChild(iconEl);
        const textEl = makeEl("div", "outline-text canvas-text", truncateText(label, this.plugin.settings.truncateLength));
        row.appendChild(textEl);
        ref.textEl = textEl;
        if (hasChildren && this.plugin.settings.showChildCount) {
            row.appendChild(makeEl("div", "outline-badge", String(this._countCanvasDescendants(treeNode))));
        }
        row.addEventListener("click", (e) => {
            e.stopPropagation();
            const target = canvas.nodes.get(nodeData.id);
            if (target) {
                canvas.deselectAll();
                canvas.select(target);
                canvas.zoomToSelection();
                this.contentEl.querySelectorAll(".is-active").forEach((el) => el.classList.remove("is-active"));
                addClass(row, "is-active");
            }
        });
        nodeEl.appendChild(row);
        parentEl.appendChild(nodeEl);
        this._rows.push(ref);
        if (hasChildren) {
            const childrenEl = makeEl("div", "outline-children");
            ref.childrenEl = childrenEl;
            nodeEl.appendChild(childrenEl);
            for (const child of treeNode.children) this._buildCanvasSubtree(child, childrenEl, canvas, depth + 1);
        }
    }

    _countCanvasDescendants(node) {
        let d = node.children.length;
        for (const c of node.children) d += this._countCanvasDescendants(c);
        return d;
    }

    // ----- 折叠 / 展开（O(n) 用行数组，不再 querySelector） -----
    // 批量（级别按钮/首次渲染）不做动画：避免几十个节点同时过渡造成卡顿与视觉噪音。
    expandToLevel(targetLevel) {
        if (this._virtualReady()) { this._virtualExpandToLevel(targetLevel); return; }
        for (const ref of this._rows) {
            if (!ref.childrenEl || !ref.caretEl) continue;
            this._cancelNodeAnim(ref);                   // 先取消该节点未完成的动画
            this._clearChildrenInline(ref.childrenEl);   // 清掉单节点动画可能留下的内联样式
            ref._animToken = (ref._animToken || 0) + 1;  // 作废进行中的单节点动画回调
            const hide = ref.depth >= targetLevel;
            ref.childrenEl.classList.toggle("is-hidden", hide);
            ref.caretEl.classList.toggle("is-collapsed", hide);
        }
    }

    // ----- 光标高亮（二分 + 未变化直接返回，不再每键全量扫描） -----
    _findRow(line) {
        const rows = this._rows;
        let lo = 0, hi = rows.length - 1, ans = null;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (rows[mid].line <= line) { ans = rows[mid]; lo = mid + 1; }
            else hi = mid - 1;
        }
        return ans;
    }

    _highlight(doScroll = false) {
        if (this._animCount > 0) { this._pendingAfterAnim = true; return; }  // 动画期间不读布局/不改 class
        if (this._virtualReady()) { this._vHighlight(doScroll); return; }
        if (!this._rows.length || this._rows[0].line < 0) return;  // 白板模式无行号
        if (!this._isVisible()) return;
        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile || activeFile.extension !== "md") return;
        const view = this.getMarkdownViewForFile(activeFile);
        if (!view) return;
        const cursorLine = view.editor.getCursor().line;
        const ref = this._findRow(cursorLine);
        if (!ref) return;

        if (ref !== this._activeRow) {
            if (this._activeRow) removeClass(this._activeRow.rowEl, "is-active");
            for (const a of this._activeAncestors) removeClass(a.rowEl, "is-active-parent");
            addClass(ref.rowEl, "is-active");
            const ancestors = ref.ancestors || [];
            for (const a of ancestors) {
                addClass(a.rowEl, "is-active-parent");
                if (a.childrenEl && hasClass(a.childrenEl, "is-hidden")) {
                    a.childrenEl.classList.remove("is-hidden");
                    if (a.caretEl) a.caretEl.classList.remove("is-collapsed");
                }
            }
            this._activeRow = ref;
            this._activeAncestors = ancestors;
        }
        if (doScroll) this._scrollRowIntoView(ref);
    }

    _scrollRowIntoView(ref) {
        if (!ref || !ref.rowEl) return;
        if (this._animCount > 0) return;   // 动画期间不读布局（getBoundingClientRect 会强制同步布局）
        const run = () => {
            if (this._animCount > 0) return;
            const container = this.contentEl;
            if (!container || !ref.rowEl.isConnected) return;
            const containerRect = container.getBoundingClientRect();
            const rowRect = ref.rowEl.getBoundingClientRect();
            if (rowRect.top < containerRect.top || rowRect.bottom > containerRect.bottom) {
                ref.rowEl.scrollIntoView({ behavior: "smooth", block: "center" });
            }
        };
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
        else run();
    }

    // ----- 白板轮询 -----
    startPolling(file) {
        if (!file) return;
        if (this._pollingTimer && this._pollingFile === file.path) return;
        if (this._pollingTimer) { clearInterval(this._pollingTimer); this._pollingTimer = null; }
        this._pollingFile = file.path;
        this._pollingTimer = window.setInterval(() => {
            if (typeof document !== "undefined" && document.hidden) return;  // 后台不跑
            const activeFile = this.app.workspace.getActiveFile();
            if (!activeFile || activeFile.path !== file.path) { this.stopPolling(); return; }
            const view = this.getCanvasViewForFile(activeFile);
            if (!view || view.getViewType() !== "canvas") return;
            const canvas = view.canvas;
            if (!canvas) return;
            let hash;
            try { hash = this.hashData(canvas.getData()); } catch (e) { return; }
            if (hash !== this._lastDataHash) this.updateView();
        }, this._pollingInterval);
    }

    stopPolling() {
        if (this._pollingTimer) { clearInterval(this._pollingTimer); this._pollingTimer = null; }
        this._pollingFile = null;
        this._lastDataHash = "";
        if (this._activeFileRecheckTimer) { clearTimeout(this._activeFileRecheckTimer); this._activeFileRecheckTimer = null; }
    }

    scheduleActiveFileRecheck() {
        if (this._activeFileRecheckTimer) return;
        this._activeFileRecheckCount = (this._activeFileRecheckCount || 0) + 1;
        if (this._activeFileRecheckCount > 6) {
            this._activeFileRecheckCount = 0;
            this.stopPolling();
            this.unregisterCanvasEvents();
            this.contentEl.empty();
            this.contentEl.appendChild(makeEl("div", "outline-empty-state", t.emptyState));
            this._mode = "empty";
            return;
        }
        this._activeFileRecheckTimer = window.setTimeout(() => {
            this._activeFileRecheckTimer = null;
            this.updateView();
        }, 120);
    }

    hashData(data) {
        const json = JSON.stringify(data);
        let hash = 0;
        for (let i = 0; i < json.length; i++) {
            const char = json.charCodeAt(i);
            hash = (hash << 5) - hash + char;
            hash |= 0;
        }
        return (hash + json.length).toString();
    }

    getMarkdownViewForFile(file) {
        if (!file) return null;
        const leaves = this.app.workspace.getLeavesOfType("markdown");
        for (const leaf of leaves) {
            if (leaf.view instanceof obsidian.MarkdownView && leaf.view.file && leaf.view.file.path === file.path) return leaf.view;
        }
        return null;
    }

    getCanvasViewForFile(file) {
        if (!file) return null;
        const leaves = this.app.workspace.getLeavesOfType("canvas");
        for (const leaf of leaves) {
            if (leaf.view && leaf.view.getViewType() === "canvas" && leaf.view.file && leaf.view.file.path === file.path) return leaf.view;
        }
        return null;
    }

    registerCanvasEvents(canvas) {
        if (!canvas) return;
        const refresh = () => {
            let hash;
            try { hash = this.hashData(canvas.getData()); } catch (e) { return; }
            if (hash !== this._lastDataHash) this.updateView();
        };
        const eventNames = ["change", "modified", "update", "node-change", "edge-change",
            "node:change", "edge:change", "node-data-change", "edge-data-change", "data-change"];
        for (const name of eventNames) {
            try { this._canvasEventRefs.push(canvas.on(name, refresh)); } catch (e) { /* ignore */ }
        }
    }

    unregisterCanvasEvents() {
        if (this.currentCanvas && this._canvasEventRefs.length) {
            for (const ref of this._canvasEventRefs) {
                try { this.currentCanvas.off(ref); } catch (e) { /* ignore */ }
            }
        }
        this._canvasEventRefs = [];
        this.currentCanvas = null;
    }

    buildCanvasTree(nodes) {
        const groups = nodes.filter((n) => n.type === "group");
        groups.sort((a, b) => a.width * a.height - b.width * b.height);
        const treeNodes = nodes.map((n) => ({ data: n, children: [] }));
        const nodeMap = new Map(treeNodes.map((tn) => [tn.data.id, tn]));
        const findParentGroup = (node) => {
            const cx = node.x + node.width / 2, cy = node.y + node.height / 2;
            for (const g of groups) {
                if (g.id === node.id) continue;
                if (cx >= g.x && cx <= g.x + g.width && cy >= g.y && cy <= g.y + g.height) return g;
            }
            return null;
        };
        const parentId = new Map();
        for (const tn of treeNodes) {
            const parent = findParentGroup(tn.data);
            if (parent && nodeMap.has(parent.id)) parentId.set(tn.data.id, parent.id);
        }
        const isCyclic = (startId) => {
            const seen = new Set([startId]);
            let cur = startId;
            while (parentId.has(cur)) {
                cur = parentId.get(cur);
                if (seen.has(cur)) return true;
                seen.add(cur);
            }
            return false;
        };
        const rootNodes = [];
        for (const tn of treeNodes) {
            const pid = parentId.get(tn.data.id);
            if (pid !== undefined && !isCyclic(tn.data.id)) nodeMap.get(pid).children.push(tn);
            else rootNodes.push(tn);
        }
        return rootNodes.sort((a, b) => a.data.type === "group" ? -1 : 1);
    }
}

// ---------- 设置页（与原版一致） ----------
class UnifiedOutlineSettingTab extends obsidian.PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }
    display() {
        const { containerEl } = this;
        containerEl.empty();
        new obsidian.Setting(containerEl).setHeading().setName(t.behavior);
        new obsidian.Setting(containerEl).setName(t.defaultExpand).setDesc(t.defaultExpandDesc).addDropdown(
            (d) => d.addOption("1", t.level("1")).addOption("2", t.level("2")).addOption("3", t.level("3"))
                .addOption("4", t.level("4")).addOption("5", t.level("5")).addOption("6", t.level("6"))
                .addOption("99", t.all).setValue(this.plugin.settings.defaultExpandLevel.toString())
                .onChange(async (v) => {
                    this.plugin.settings.defaultExpandLevel = parseInt(v, 10);
                    await this.plugin.saveSettings();
                })
        );
        new obsidian.Setting(containerEl).setHeading().setName(t.appearance);
        new obsidian.Setting(containerEl).setName(t.lightColor).setDesc(t.lightColorDesc).addColorPicker(
            (color) => color.setValue(this.plugin.settings.lightGlowColor).onChange(async (value) => {
                this.plugin.settings.lightGlowColor = value;
                this.plugin.applyCustomColors();
                await this.plugin.saveSettings();
            })
        );
        new obsidian.Setting(containerEl).setName(t.darkColor).setDesc(t.darkColorDesc).addColorPicker(
            (color) => color.setValue(this.plugin.settings.darkGlowColor).onChange(async (value) => {
                this.plugin.settings.darkGlowColor = value;
                this.plugin.applyCustomColors();
                await this.plugin.saveSettings();
            })
        );
        new obsidian.Setting(containerEl).setName(t.showChildCount).setDesc(t.showChildCountDesc).addToggle(
            (t2) => t2.setValue(this.plugin.settings.showChildCount).onChange(async (v) => {
                this.plugin.settings.showChildCount = v;
                await this.plugin.saveSettings();
            })
        );
        new obsidian.Setting(containerEl).setName(t.truncate).setDesc(t.truncateDesc).addText(
            (text) => text.setValue(this.plugin.settings.truncateLength.toString()).onChange(async (v) => {
                const parsed = parseInt(v, 10);
                if (!isNaN(parsed)) {
                    this.plugin.settings.truncateLength = parsed;
                    await this.plugin.saveSettings();
                }
            })
        );

        new obsidian.Setting(containerEl).setHeading().setName(LT_T.heading);
        new obsidian.Setting(containerEl).setName(LT_T.enabled).setDesc(LT_T.enabledDesc).addToggle(
            (tg) => tg.setValue(this.plugin.settings.lineTime.enabled).onChange(async (v) => {
                this.plugin.settings.lineTime.enabled = v;
                this.plugin._ltApplyPosition();
                await this.plugin.saveSettings();
            })
        );
        new obsidian.Setting(containerEl).setName(LT_T.position).addDropdown(
            (d) => d.addOption("left", LT_T.left).addOption("right", LT_T.right).setValue(this.plugin.settings.lineTime.position).onChange(async (v) => {
                this.plugin.settings.lineTime.position = v;
                this.plugin._ltApplyPosition();
                await this.plugin.saveSettings();
            })
        );
        new obsidian.Setting(containerEl).setName(LT_T.format).setDesc(LT_T.formatDesc).addDropdown(
            (d) => d.addOption("full", LT_T.full).addOption("smart", LT_T.smart).addOption("custom", LT_T.custom).setValue(this.plugin.settings.lineTime.format).onChange(async (v) => {
                this.plugin.settings.lineTime.format = v;
                this.plugin._ltApplyPosition();
                await this.plugin.saveSettings();
            })
        );
        new obsidian.Setting(containerEl).setName(LT_T.customFormat).setDesc(LT_T.customFormatDesc).addText(
            (t) => t.setPlaceholder("YY-MM-DD HH:mm").setValue(this.plugin.settings.lineTime.customFormat).onChange((v) => {
                this.plugin.settings.lineTime.customFormat = v;
                this.plugin._ltScheduleRefresh();
            })
        );
    }
}

module.exports = UnifiedOutlinePlugin;
module.exports.default = UnifiedOutlinePlugin;


// ===== 行时间（合并自 Line Time 插件） =====
var LT_PREFIX_LEN = 40;
var LT_SAVE_DELAY = 1200;
var LT_VIEW_DATA = new WeakMap();
var LT_STYLE_ID = "line-time-style";
var ltCm = null;
try {
  ltCm = require("@codemirror/view");
} catch (e) {
  console.error("[line-time] 无法加载 @codemirror/view", e);
}

var ltState = null;
try {
  ltState = require("@codemirror/state");
} catch (e) {
  console.error("[line-time] 无法加载 @codemirror/state", e);
}
var LT_REFRESH = ltState ? ltState.StateEffect.define() : null;
function ltHasRefresh(update) {
  if (!LT_REFRESH) return false;
  for (var i = 0; i < update.transactions.length; i++) {
    var tr = update.transactions[i];
    for (var j = 0; j < tr.effects.length; j++) {
      if (tr.effects[j].is(LT_REFRESH)) return true;
    }
  }
  return false;
}

var LT_CSS = `/* ===== 左侧模式：时间贴在行号左边 ===== */
.cm-gutter.cm-lt-gutter {
  /* 时间列放在行号右边，行号位置不动；时间隐藏时行号也不动 */
  order: 1;
  border-right: none;
}

/* 跟行号一样按行首对齐（行号就在行首），不能垂直居中：
   遇到标题、折行、嵌入块这种高一点的行，垂直居中会让时间往下漂。 */
.cm-gutter.cm-lt-gutter .cm-gutterElement {
  padding: 0 4px 0 2px;
  text-align: right;
  white-space: nowrap;
}

.cm-lt-time {
  display: inline-block;
  width: 8ch;
  text-align: right;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  user-select: none;
  padding-right: 6px;
}

/* 编辑器变窄时（例如右边侧边栏打开）自动收起左侧时间列，别把行号挤在一起 */
body .cm-editor.cm-lt-narrow .cm-lt-gutter {
  display: none !important;
}

/* 完全没有时间时不占宽度，旧笔记左边不会多一条空档 */
.cm-lt-time.cm-lt-zero {
  width: 0;
  padding: 0;
}

.cm-lt-spacer {
  visibility: hidden;
}

/* ===== 右侧模式：时间挂在行元素上，和文字同一行，不会飘 ===== */

/* 左侧时间列隐藏。CM6 基础样式给 .cm-gutter 加了 display:flex !important */
body.line-time-right .cm-lt-gutter {
  display: none !important;
}

body.line-time-right .cm-line {
  position: relative !important;
}

body.line-time-right .cm-line[data-lt]::after {
  content: attr(data-lt);
  position: absolute;
  right: -58px;
  bottom: 0;
  font-size: 0.75em;
  line-height: 1.5;
  color: var(--text-faint);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  pointer-events: none;
  user-select: none;
}

/* 整行是 ![[...]] 嵌入块时，行元素被替换掉了，时间挂在块本身 */


/* 正文右边没有留白时（没开限制行宽 / 窗口很窄），从正文里扣出放时间的宽度 */
body.line-time-right .cm-editor.cm-lt-tight .cm-content {
  padding-right: 64px !important;
}

body.is-mobile.line-time-right .cm-editor.cm-lt-tight .cm-content {
  padding-right: 52px !important;
}

body.is-mobile.line-time-right .cm-line[data-lt]::after {
  right: -46px;
  font-size: 0.65em;
}

/* ===== 完整格式（年月日 时分）：列更宽，右侧也要多留空间 ===== */
body.line-time-full .cm-lt-time {
  width: 16ch;
}

body.line-time-full.line-time-right .cm-line[data-lt]::after {
  right: -118px;
}


body.line-time-full.line-time-right .cm-editor.cm-lt-tight .cm-content {
  padding-right: 124px !important;
}

body.line-time-off .cm-lt-gutter { display: none !important; }
body.line-time-off .cm-line[data-lt]::after { display: none !important; }

/* ===== 任务复选框：只对"已完成 [x]"去掉勾 =====
   进行中 [/]、取消 [-] 保持原样，不要动它们。 */
div.workspace-leaf-content[data-type="unified-outline-view"] .outline-root-container .outline-row input.task-list-item-checkbox[data-task="x"],
div.workspace-leaf-content[data-type="unified-outline-view"] .outline-root-container .outline-row input.task-list-item-checkbox[data-task="X"] {
  -webkit-mask-image: none !important;
  mask-image: none !important;
  background-image: none !important;
}
div.workspace-leaf-content[data-type="unified-outline-view"] .outline-root-container .outline-row input.task-list-item-checkbox[data-task="x"]::before,
div.workspace-leaf-content[data-type="unified-outline-view"] .outline-root-container .outline-row input.task-list-item-checkbox[data-task="x"]::after,
div.workspace-leaf-content[data-type="unified-outline-view"] .outline-root-container .outline-row input.task-list-item-checkbox[data-task="X"]::before,
div.workspace-leaf-content[data-type="unified-outline-view"] .outline-root-container .outline-row input.task-list-item-checkbox[data-task="X"]::after {
  content: none !important;
  display: none !important;
}

/* 正文（list-outline-mode）：同样只对 [x] 行去勾 */
body .list-outline-mode .cm-line.HyperMD-task-line[data-task="x"] input.task-list-item-checkbox,
body .list-outline-mode .cm-line.HyperMD-task-line[data-task="X"] input.task-list-item-checkbox {
  -webkit-mask-image: none !important;
  mask-image: none !important;
  background-image: none !important;
}
body .list-outline-mode .cm-line.HyperMD-task-line[data-task="x"] input.task-list-item-checkbox::before,
body .list-outline-mode .cm-line.HyperMD-task-line[data-task="x"] input.task-list-item-checkbox::after,
body .list-outline-mode .cm-line.HyperMD-task-line[data-task="X"] input.task-list-item-checkbox::before,
body .list-outline-mode .cm-line.HyperMD-task-line[data-task="X"] input.task-list-item-checkbox::after {
  content: none !important;
  display: none !important;
}
`;

var LT_T = {
  heading: isZh ? "行时间" : "Line time",
  enabled: isZh ? "显示每行最后编辑时间" : "Show last edited time for each line",
  enabledDesc: isZh ? "在行号旁或行末显示这一行最后一次改动的时间。" : "Show when each line was last edited, next to the line number or at the end of the line.",
  position: isZh ? "显示位置" : "Position",
  left: isZh ? "左侧（行号旁）" : "Left (next to line numbers)",
  right: isZh ? "右侧（行末）" : "Right (end of line)",
  format: isZh ? "时间格式" : "Time format",
  formatDesc: isZh ? "完整：12-08 22:03（跨年自动带年份）；智能：今天 22:03 / 昨天 / 12-07" : "Full: 12-08 22:03 (year when different); Smart: today 22:03 / yesterday / 12-07",
  full: isZh ? "完整（12-08 22:03）" : "Full (12-08 22:03)",
  smart: isZh ? "智能（今天 22:03）" : "Smart (today 22:03)",
  custom: isZh ? "自定义" : "Custom",
  customFormat: isZh ? "自定义格式" : "Custom format",
  customFormatDesc: isZh ? "与上面的「自定义」配合使用。例如 YY-MM-DD HH:mm、DD HH:mm、YYMM" : "Used when format is Custom. e.g. YY-MM-DD HH:mm, DD HH:mm, YYMM"
};

function ltPad2(n) {
  return n < 10 ? "0" + n : String(n);
}
function ltDayStart(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
function ltShortTime(ts) {
  var d = new Date(ts);
  var now = new Date();
  var diffDays = Math.round((ltDayStart(now) - ltDayStart(d)) / 86400000);
  if (diffDays === 0) return ltPad2(d.getHours()) + ":" + ltPad2(d.getMinutes());
  if (diffDays === 1) return isZh ? "昨天" : "Yesterday";
  if (d.getFullYear() === now.getFullYear()) return ltPad2(d.getMonth() + 1) + "-" + ltPad2(d.getDate());
  return String(d.getFullYear()).slice(-2) + "-" + ltPad2(d.getMonth() + 1) + "-" + ltPad2(d.getDate());
}
function ltFullTime(ts) {
  var d = new Date(ts);
  return d.getFullYear() + "-" + ltPad2(d.getMonth() + 1) + "-" + ltPad2(d.getDate()) + " " + ltPad2(d.getHours()) + ":" + ltPad2(d.getMinutes());
}
function ltFmtTime(ts, format, custom) {
  if (format === "smart") return ltShortTime(ts);
  if (format === "custom") {
    var pat = (custom || "").trim();
    if (pat && typeof window !== "undefined" && window.moment) {
      return window.moment(ts).format(pat);
    }
  }
  var d = new Date(ts);
  var now = new Date();
  var hm = ltPad2(d.getHours()) + ":" + ltPad2(d.getMinutes());
  var md = ltPad2(d.getMonth() + 1) + "-" + ltPad2(d.getDate());
  if (d.getFullYear() === now.getFullYear()) return md + " " + hm;
  return d.getFullYear() + "-" + md + " " + hm;
}

function ltFrontmatterEnd(doc) {
  if (doc.lines < 2) return 0;
  if (doc.line(1).text.trim() !== "---") return 0;
  for (var i = 2; i <= doc.lines; i++) {
    if (doc.line(i).text.trim() === "---") return i;
  }
  return 0;
}
function ltCursorLines(view) {
  var set = new Set();
  var doc = view.state.doc;
  var ranges = view.state.selection.ranges;
  for (var i = 0; i < ranges.length; i++) {
    var a = doc.lineAt(ranges[i].from).number;
    var b = doc.lineAt(ranges[i].to).number;
    for (var j = a; j <= b; j++) set.add(j);
  }
  return set;
}
function ltMergeRecordSets(a, b) {
  var out = {};
  function add(src) {
    if (!src || typeof src !== "object") return;
    Object.keys(src).forEach(function (path) {
      var rec = src[path];
      if (!rec || !Array.isArray(rec.lines)) return;
      if (!out[path]) out[path] = { updated: 0, lines: [] };
      var dst = out[path];
      if ((rec.updated || 0) > dst.updated) dst.updated = rec.updated || 0;
      var byLine = new Map();
      dst.lines.forEach(function (item) { byLine.set(item.l, item); });
      rec.lines.forEach(function (item) {
        if (!item || typeof item.l !== "number") return;
        var cur = byLine.get(item.l);
        if (!cur || (item.t || 0) > (cur.t || 0)) byLine.set(item.l, item);
      });
      dst.lines = Array.from(byLine.values()).sort(function (x, y) { return x.l - y.l; });
    });
  }
  add(a);
  add(b);
  return out;
}

function ltIsUserEdit(update) {
  for (var i = 0; i < update.transactions.length; i++) {
    var tr = update.transactions[i];
    if (!tr.docChanged) continue;
    if (tr.isUserEvent("input") || tr.isUserEvent("delete") || tr.isUserEvent("move") || tr.isUserEvent("undo") || tr.isUserEvent("redo")) return true;
  }
  return false;
}
function ltBuildNextMap(current, oldDoc, newDoc, changes, userEdited, now) {
  var next = new Map();
  var fm = ltFrontmatterEnd(newDoc);
  current.forEach(function (item, line) {
    if (line < 1 || line > oldDoc.lines) return;
    var pos = -1;
    try {
      pos = changes.mapPos(oldDoc.line(line).from, 1);
    } catch (e) {
      pos = -1;
    }
    if (pos < 0 || pos > newDoc.length) return;
    var target = newDoc.lineAt(pos);
    var text = target.text;
    if (!text.trim()) return;
    if (target.number <= fm) return;
    var prefix = text.trimStart().slice(0, LT_PREFIX_LEN);
    if (item.p && !prefix.startsWith(item.p)) return;
    next.set(target.number, { t: item.t, p: prefix });
  });
  if (userEdited) {
    changes.iterChangedRanges(function (fromA, toA, fromB, toB) {
      var startPos = Math.min(fromB, newDoc.length);
      var endPos = Math.min(Math.max(toB, fromB), newDoc.length);
      var start = newDoc.lineAt(startPos).number;
      var endLine = newDoc.lineAt(endPos).number;
      if (toB > fromB && endPos === newDoc.lineAt(endPos).from && endLine > start) {
        endLine -= 1;
      }
      for (var l = start; l <= endLine; l++) {
        if (l <= fm) continue;
        var text = newDoc.line(l).text;
        if (!text.trim()) continue;
        next.set(l, { t: now, p: text.trimStart().slice(0, LT_PREFIX_LEN) });
      }
    });
  }
  return next;
}

function ltCreateExtension(host) {
  if (!ltCm) return [];
  var ViewPlugin = ltCm.ViewPlugin;
  var gutter = ltCm.gutter;
  var GutterMarker = ltCm.GutterMarker;

  var TimeMarker = class extends GutterMarker {
    constructor(text, title, hidden, zero) {
      super();
      this.text = text;
      this.title = title;
      this.hidden = hidden;
      this.zero = zero;
    }
    eq(other) {
      return other instanceof TimeMarker && other.text === this.text && other.title === this.title && other.hidden === this.hidden && other.zero === this.zero;
    }
    toDOM() {
      var el = document.createElement("span");
      el.className = "cm-lt-time" + (this.hidden ? " cm-lt-spacer" : "") + (this.zero ? " cm-lt-zero" : "");
      el.textContent = this.text;
      return el;
    }
  };

  var fullSpacer = new TimeMarker("00-00", "", true, false);
  var zeroSpacer = new TimeMarker("", "", true, true);
  function hasTimes(view) {
    var map = LT_VIEW_DATA.get(view);
    return !!map && map.size > 0;
  }
  function makeMarker(view, lineNumber) {
    var map = LT_VIEW_DATA.get(view);
    if (!map || map.size === 0) return null;
    var item = map.get(lineNumber);
    if (!item) return null;
    return new TimeMarker(ltFmtTime(item.t, host.settings.lineTime.format, host.settings.lineTime.customFormat), ltFullTime(item.t), false, false);
  }

  var timestamps = ViewPlugin.fromClass(
    class {
      constructor(view) {
        this.view = view;
        this.path = null;
        this._embedTimer = null;
        var map = new Map();
        var info = obsidian.editorInfoField ? view.state.field(obsidian.editorInfoField, false) : null;
        var file = info && info.file ? info.file : null;
        if (file && file.path) {
          this.path = file.path;
          var lt = host.settings.lineTime;
          var record = lt && lt.records ? lt.records[file.path] : null;
          var doc = view.state.doc;
          if (record && Array.isArray(record.lines)) {
            var fm = ltFrontmatterEnd(doc);
            for (var i = 0; i < record.lines.length; i++) {
              var item = record.lines[i];
              if (!item || typeof item.l !== "number" || typeof item.t !== "number") continue;
              if (item.l < 1 || item.l > doc.lines) continue;
              if (item.l <= fm) continue;
              var text = doc.line(item.l).text;
              if (!text.trim()) continue;
              var prefix = text.trimStart().slice(0, LT_PREFIX_LEN);
              if (typeof item.p === "string" && item.p && !prefix.startsWith(item.p)) continue;
              map.set(item.l, { t: item.t, p: prefix });
            }
          }
        }
        LT_VIEW_DATA.set(view, map);
        this.deco = this.buildDeco();
        this.syncRoom();
        this.scheduleEmbeds();
      }

      buildDeco() {
        var map = LT_VIEW_DATA.get(this.view);
        if (!map || map.size === 0) return ltCm.Decoration.none;
        var doc = this.view.state.doc;
        var ranges = [];
        map.forEach(function (item, line) {
          if (line < 1 || line > doc.lines) return;
          var l = doc.line(line);
          if (!l.text.trim()) return;
          ranges.push(ltCm.Decoration.line({ attributes: { "data-lt": ltFmtTime(item.t, host.settings.lineTime.format, host.settings.lineTime.customFormat) } }).range(l.from));
        });
        return ranges.length ? ltCm.Decoration.set(ranges, true) : ltCm.Decoration.none;
      }

      syncRoom() {
        var view = this.view;
        if (!view || !view.contentDOM || !view.scrollDOM) return;
        var room = Math.max(0, view.scrollDOM.clientWidth - view.contentDOM.clientWidth);
        view.dom.classList.toggle("cm-lt-tight", room < 140);
        view.dom.classList.toggle("cm-lt-narrow", (view.contentDOM.clientWidth || 0) < 560);
      }

      scheduleEmbeds() {
        var self = this;
        if (this._embedTimer) return;
        this._embedTimer = setTimeout(function () {
          self._embedTimer = null;
          self.syncEmbeds();
        }, 0);
      }

      syncEmbeds() {
        var view = this.view;
        if (!view || !view.contentDOM) return;
        var nodes = view.contentDOM.querySelectorAll(".internal-embed, .cm-embed-block, .markdown-embed");
        if (!nodes.length) return;
        var map = LT_VIEW_DATA.get(view);
        var cur = ltCursorLines(view);
        for (var i = 0; i < nodes.length; i++) {
          var el = nodes[i];
          if (el.parentElement && el.parentElement.closest(".internal-embed, .cm-embed-block, .markdown-embed")) continue;
          var pos = -1;
          try {
            pos = view.posAtDOM(el, 0);
          } catch (e) {
            pos = -1;
          }
          if (pos < 0) {
            el.removeAttribute("data-lt");
            continue;
          }
          var n = view.state.doc.lineAt(pos).number;
          var text = view.state.doc.line(n).text.trim();
          if (!/^!\[\[.*\]\]$/.test(text)) {
            el.removeAttribute("data-lt");
            continue;
          }
          var item = map && map.get(n);
          if (item && !cur.has(n)) el.setAttribute("data-lt", ltFmtTime(item.t, host.settings.lineTime.format, host.settings.lineTime.customFormat));
          else el.removeAttribute("data-lt");
        }
      }

      update(update) {
        if (update.geometryChanged || update.viewportChanged) this.syncRoom();
        this.scheduleEmbeds();
        if (!update.docChanged) {
          if (ltHasRefresh(update)) this.deco = this.buildDeco();
          return;
        }
        var current = LT_VIEW_DATA.get(this.view) || new Map();
        var next = ltBuildNextMap(current, update.startState.doc, update.state.doc, update.changes, ltIsUserEdit(update), Date.now());
        LT_VIEW_DATA.set(this.view, next);
        if (this.path) host._ltMark(this.path, next);
        this.deco = this.buildDeco();
      }

      destroy() {
        if (this._embedTimer) clearTimeout(this._embedTimer);
        LT_VIEW_DATA.delete(this.view);
      }
    },
    { decorations: function (v) { return v.deco; } }
  );

  var timeGutter = gutter({
    class: "cm-lt-gutter",
    lineMarkerChange: function (update) { return update.docChanged || update.selectionSet || ltHasRefresh(update); },
    lineMarker: function (view, line) { return makeMarker(view, view.state.doc.lineAt(line.from).number); },
    widgetMarker: function (view, widget, block) {
      var n = view.state.doc.lineAt(block.from).number;
      if (ltCursorLines(view).has(n)) return null;
      return makeMarker(view, n);
    },
    initialSpacer: function (view) { return hasTimes(view) ? fullSpacer : zeroSpacer; },
    updateSpacer: function (spacer, update) { return hasTimes(update.view) ? fullSpacer : zeroSpacer; }
  });

  return [timestamps, timeGutter];
}

UnifiedOutlinePlugin.prototype.initLineTime = async function () {
  var s = this.settings;
  var lt = s.lineTime;
  if (!lt || typeof lt !== "object") lt = {};
  if (typeof lt.enabled !== "boolean") lt.enabled = true;
  if (lt.position !== "right") lt.position = "left";
  if (lt.format !== "smart" && lt.format !== "custom") lt.format = "full";
  if (typeof lt.customFormat !== "string" || !lt.customFormat) lt.customFormat = "YY-MM-DD HH:mm";
  if (!lt.records || typeof lt.records !== "object") lt.records = {};
  s.lineTime = lt;
  this._ltTimer = null;
  this._ltInjectStyle();
  this._ltApplyPosition();
  await this._ltMergeDeviceFiles();
  if (ltCm) this.registerEditorExtension(ltCreateExtension(this));
  var self = this;
  this.registerEvent(this.app.vault.on("rename", function (file, oldPath) {
    if (s.lineTime.records[oldPath]) {
      s.lineTime.records[file.path] = s.lineTime.records[oldPath];
      delete s.lineTime.records[oldPath];
      self._ltScheduleSave();
    }
  }));
  this.registerEvent(this.app.vault.on("delete", function (file) {
    if (s.lineTime.records[file.path]) {
      delete s.lineTime.records[file.path];
      self._ltScheduleSave();
    }
  }));
};

UnifiedOutlinePlugin.prototype._ltInjectStyle = function () {
  if (document.getElementById(LT_STYLE_ID)) return;
  var el = document.createElement("style");
  el.id = LT_STYLE_ID;
  el.textContent = LT_CSS;
  document.head.appendChild(el);
  this._ltStyleEl = el;
};

UnifiedOutlinePlugin.prototype._ltApplyPosition = function () {
  var lt = this.settings.lineTime || {};
  var enabled = lt.enabled !== false;
  document.body.classList.toggle("line-time-off", !enabled);
  document.body.classList.toggle("line-time-right", enabled && lt.position === "right");
  document.body.classList.toggle("line-time-full", lt.format !== "smart");
  this._ltRefreshEditors();
};

UnifiedOutlinePlugin.prototype._ltScheduleRefresh = function () {
  var self = this;
  if (this._ltRefreshTimer) clearTimeout(this._ltRefreshTimer);
  this._ltRefreshTimer = setTimeout(function () {
    self._ltRefreshTimer = null;
    self._ltRefreshEditors();
    self.saveSettings();
  }, 500);
};

UnifiedOutlinePlugin.prototype._ltDeviceId = function () {
  var lt = this.settings.lineTime;
  if (!lt.deviceId) lt.deviceId = "d" + Math.random().toString(36).slice(2, 10);
  return lt.deviceId;
};

UnifiedOutlinePlugin.prototype._ltMergeDeviceFiles = async function () {
  var dir = this.manifest && this.manifest.dir;
  var adapter = this.app && this.app.vault && this.app.vault.adapter;
  if (!dir || !adapter) return;
  var listing;
  try {
    listing = await adapter.list(dir);
  } catch (e) {
    return;
  }
  var files = (listing.files || []).filter(function (f) { return /\/data\.lt\.[^/]+\.json$/.test(f); });
  if (!files.length) return;
  var merged = this.settings.lineTime.records;
  var changed = false;
  for (var i = 0; i < files.length; i++) {
    try {
      var other = JSON.parse(await adapter.read(files[i]));
      if (other && other.records) {
        merged = ltMergeRecordSets(merged, other.records);
        changed = true;
      }
    } catch (e) { /* ignore */ }
  }
  if (changed) {
    this.settings.lineTime.records = merged;
    this._ltScheduleSave();
  }
};

UnifiedOutlinePlugin.prototype._ltWriteDeviceFile = async function () {
  var dir = this.manifest && this.manifest.dir;
  var adapter = this.app && this.app.vault && this.app.vault.adapter;
  if (!dir || !adapter) return;
  try {
    var path = dir + "/data.lt." + this._ltDeviceId() + ".json";
    await adapter.write(path, JSON.stringify({ records: this.settings.lineTime.records }));
  } catch (e) { /* ignore */ }
};

UnifiedOutlinePlugin.prototype._ltRefreshEditors = function () {
  if (!this.app || !this.app.workspace || !LT_REFRESH) return;
  this.app.workspace.iterateAllLeaves(function (leaf) {
    var view = leaf.view;
    var cm = view && view.editor && view.editor.cm;
    if (cm && cm.dispatch) {
      try { cm.dispatch({ effects: LT_REFRESH.of(null) }); } catch (e) { /* ignore */ }
    }
  });
};

UnifiedOutlinePlugin.prototype._ltScheduleSave = function () {
  var self = this;
  if (this._ltTimer) clearTimeout(this._ltTimer);
  this._ltTimer = setTimeout(function () {
    self._ltTimer = null;
    self.saveSettings();
    self._ltWriteDeviceFile();
  }, LT_SAVE_DELAY);
};

UnifiedOutlinePlugin.prototype._ltMark = function (path, map) {
  var lt = this.settings.lineTime;
  if (!lt || lt.enabled === false) return;
  var lines = [];
  map.forEach(function (item, l) {
    lines.push({ l: l, p: item.p, t: item.t });
  });
  lines.sort(function (a, b) { return a.l - b.l; });
  lt.records[path] = { updated: Date.now(), lines: lines };
  this._ltScheduleSave();
};
