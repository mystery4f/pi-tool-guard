// pi-tool-guard — Tool-level firewall for pi packages.
//
// Interactive overlay popup for toggling tools on/off at packageName/toolName level.
// UI pattern follows pi-mcp-adapter's mcp-panel: box-drawing borders, ANSI colors,
// fuzzy search, scrollable list with collapsible package groups.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ToolInfo {
    name: string;
    description: string;
    sourceInfo: { source: string; path: string; scope: string; origin: string };
}

interface DisableRule { packageName: string; toolName: string }

// ---------------------------------------------------------------------------
// ANSI theme (self-contained, no dependency on pi theme object)
// ---------------------------------------------------------------------------

const C = {
    border:   "38;2;80;80;80",
    title:    "1;36",
    selected: "1;37",
    active:   "32",       // green
    disabled: "33",       // yellow
    muted:    "38;2;120;120;120",
    dim:      "2",
    accent:   "36",
    hint:     "38;2;120;120;120",
};

function fg(code: string, text: string): string {
    return `\x1b[${code}m${text}\x1b[0m`;
}

// ---------------------------------------------------------------------------
// Package name extraction
// ---------------------------------------------------------------------------

function extractPackageName(source: string): string {
    if (source.startsWith("npm:")) {
        const rest = source.slice(4);
        const i = rest.indexOf("@");
        return i <= 0 ? rest : rest.slice(0, i);
    }
    if (source.startsWith("git:")) {
        const rest = source.slice(4).split("@")[0];
        const parts = rest.split("/");
        return parts[parts.length - 1] || rest;
    }
    if (source.includes(":")) {
        const parts = source.replace(/\\/g, "/").split("/").filter(Boolean);
        return parts[parts.length - 1] || source;
    }
    return source;
}

function extractPackageNameFromPath(path: string): string {
    const n = path.replace(/\\/g, "/");
    const nm = n.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/);
    if (nm) return nm[1];
    const gm = n.match(/git\/.*\/([^/]+)\//);
    if (gm) return gm[1];
    const parts = n.split("/").filter(Boolean);
    return parts[parts.length - 2] || parts[parts.length - 1] || "unknown";
}

function getPackageName(t: ToolInfo): string {
    return extractPackageName(t.sourceInfo.source) || extractPackageNameFromPath(t.sourceInfo.path);
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

function parseRule(s: string): DisableRule {
    const t = s.trim();
    const i = t.indexOf("/");
    return i === -1 ? { packageName: t, toolName: "*" } : { packageName: t.slice(0, i), toolName: t.slice(i + 1) };
}

function matchesRule(toolName: string, pkgName: string, rule: DisableRule): boolean {
    const pm = rule.packageName === "*" || rule.packageName === pkgName || pkgName.includes(rule.packageName);
    if (!pm) return false;
    return rule.toolName === "*" || rule.toolName === toolName || toolName.includes(rule.toolName);
}

function isToolDisabled(name: string, pkg: string, rules: DisableRule[]): boolean {
    return rules.some((r) => matchesRule(name, pkg, r));
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function getSettingsPath(): string { return join(homedir(), ".pi", "agent", "settings.json") }

function readSettings(): Record<string, any> {
    const p = getSettingsPath();
    if (!existsSync(p)) return {};
    try { return JSON.parse(readFileSync(p, "utf-8")) } catch { return {} }
}

function readDisabledRules(): DisableRule[] {
    const raw: string[] = readSettings()?.vstack?.toolGuard?.disabledTools ?? [];
    const out: string[] = [];
    for (const r of raw) {
        if (typeof r !== "string") continue;
        for (const p of r.split(",")) { const t = p.trim(); if (t) out.push(t) }
    }
    return out.map(parseRule);
}

function writeDisabledRules(rules: DisableRule[]): void {
    const s = readSettings();
    if (!s.vstack) s.vstack = {};
    if (!s.vstack.toolGuard) s.vstack.toolGuard = {};
    s.vstack.toolGuard.disabledTools = rules.map((r) =>
        r.toolName === "*" && r.packageName !== "*" ? r.packageName : `${r.packageName}/${r.toolName}`
    );
    writeFileSync(getSettingsPath(), JSON.stringify(s, null, 2), "utf-8");
}

// ---------------------------------------------------------------------------
// Apply filter
// ---------------------------------------------------------------------------

function applyToolFilter(pi: any): { total: number; disabled: number } {
    const rules = readDisabledRules();
    const all: ToolInfo[] = pi.getAllTools();
    const active: string[] = pi.getActiveTools();
    if (rules.length === 0) return { total: all.length, disabled: 0 };
    const kill = new Set<string>();
    for (const t of all) { if (isToolDisabled(t.name, getPackageName(t), rules)) kill.add(t.name) }
    if (kill.size > 0) pi.setActiveTools(active.filter((n: string) => !kill.has(n)));
    return { total: all.length, disabled: kill.size };
}

// ---------------------------------------------------------------------------
// Fuzzy search (same algorithm as mcp-panel)
// ---------------------------------------------------------------------------

function fuzzyScore(query: string, text: string): number {
    const lq = query.toLowerCase(), lt = text.toLowerCase();
    if (lt.includes(lq)) return 100 + (lq.length / lt.length) * 50;
    let score = 0, qi = 0, consec = 0;
    for (let i = 0; i < lt.length && qi < lq.length; i++) {
        if (lt[i] === lq[qi]) { score += 10 + consec; consec += 5; qi++ } else { consec = 0 }
    }
    return qi === lq.length ? score : 0;
}

// ---------------------------------------------------------------------------
// Panel data model
// ---------------------------------------------------------------------------

interface ToolRow { name: string; description: string; disabled: boolean; pkgIndex: number }
interface PkgGroup { name: string; expanded: boolean; tools: ToolRow[] }
interface VisibleItem { type: "pkg" | "tool"; pkgIndex: number; toolIndex?: number }

class ToolGuardPanel {
    private packages: PkgGroup[] = [];
    private visibleItems: VisibleItem[] = [];
    private cursor = 0;
    private scroll = 0;
    private search = "";
    private changed = false;
    private rules: DisableRule[];

    private static readonly MAX_VISIBLE = 14;

    constructor(
        allTools: ToolInfo[],
        rules: DisableRule[],
        private tui: { requestRender(): void },
        private done: () => void,
        private pi: any,
    ) {
        this.rules = rules;
        // Group by package
        const byPkg = new Map<string, ToolRow[]>();
        for (const t of allTools) {
            const pkg = getPackageName(t);
            if (!byPkg.has(pkg)) byPkg.set(pkg, []);
            byPkg.get(pkg)!.push({
                name: t.name,
                description: t.description ?? "",
                disabled: isToolDisabled(t.name, pkg, rules),
                pkgIndex: 0,
            });
        }
        let idx = 0;
        for (const [name, tools] of Array.from(byPkg.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
            tools.forEach(t => t.pkgIndex = idx);
            this.packages.push({ name, expanded: false, tools });
            idx++;
        }
        this.rebuildVisible();
        // Auto-expand packages that have disabled tools
        for (const pkg of this.packages) {
            if (pkg.tools.some(t => t.disabled)) pkg.expanded = true;
        }
        this.rebuildVisible();
    }

    // -------------------------------------------------------------------------
    // Visible items management
    // -------------------------------------------------------------------------

    private rebuildVisible(): void {
        this.visibleItems = [];
        for (let pi = 0; pi < this.packages.length; pi++) {
            const pkg = this.packages[pi];
            const showPkg = !this.search || this.pkgMatchesSearch(pkg);
            if (!showPkg) continue;
            this.visibleItems.push({ type: "pkg", pkgIndex: pi });
            if (pkg.expanded || this.search) {
                for (let ti = 0; ti < pkg.tools.length; ti++) {
                    if (this.search && fuzzyScore(this.search, pkg.tools[ti].name) === 0 &&
                        fuzzyScore(this.search, pkg.name) === 0) continue;
                    this.visibleItems.push({ type: "tool", pkgIndex: pi, toolIndex: ti });
                }
            }
        }
        this.cursor = Math.min(this.cursor, Math.max(0, this.visibleItems.length - 1));
    }

    private pkgMatchesSearch(pkg: PkgGroup): boolean {
        if (!this.search) return true;
        if (fuzzyScore(this.search, pkg.name) > 0) return true;
        return pkg.tools.some(t => fuzzyScore(this.search, t.name) > 0);
    }

    private moveCursor(delta: number): void {
        if (this.visibleItems.length === 0) return;
        this.cursor = Math.max(0, Math.min(this.visibleItems.length - 1, this.cursor + delta));
        const maxV = ToolGuardPanel.MAX_VISIBLE;
        if (this.cursor < this.scroll) this.scroll = this.cursor;
        else if (this.cursor >= this.scroll + maxV) this.scroll = this.cursor - maxV + 1;
    }

    // -------------------------------------------------------------------------
    // Toggle logic
    // -------------------------------------------------------------------------

    private toggleTool(pkgIdx: number, toolIdx: number): void {
        const pkg = this.packages[pkgIdx];
        const tool = pkg.tools[toolIdx];
        if (tool.disabled) {
            // Enable: remove matching rules
            const before = this.rules.length;
            this.rules = this.rules.filter(r => !matchesRule(tool.name, pkg.name, r));
            if (this.rules.length < before) { writeDisabledRules(this.rules); this.changed = true }
        } else {
            // Disable: add specific rule
            const nr: DisableRule = { packageName: pkg.name, toolName: tool.name };
            const ex = this.rules.some(r => r.packageName === nr.packageName && r.toolName === nr.toolName);
            if (!ex) { this.rules.push(nr); writeDisabledRules(this.rules); this.changed = true }
        }
        tool.disabled = !tool.disabled;
        applyToolFilter(this.pi);
    }

    private togglePkg(pkgIdx: number): void {
        const pkg = this.packages[pkgIdx];
        const allDisabled = pkg.tools.every(t => t.disabled);
        if (allDisabled) {
            // Enable all
            this.rules = this.rules.filter(r => !pkg.tools.some(t => matchesRule(t.name, pkg.name, r)));
        } else {
            // Disable all
            for (const t of pkg.tools) {
                if (!t.disabled) {
                    this.rules.push({ packageName: pkg.name, toolName: t.name });
                    t.disabled = true;
                }
            }
        }
        // Sync display
        const target = !allDisabled;
        for (const t of pkg.tools) t.disabled = target;
        writeDisabledRules(this.rules);
        this.changed = true;
        applyToolFilter(this.pi);
    }

    // -------------------------------------------------------------------------
    // Input handling
    // -------------------------------------------------------------------------

    handleInput(data: string): void {
        if (matchesKey(data, "ctrl+c")) { this.done(); return }
        if (matchesKey(data, "escape")) {
            if (this.search) { this.search = ""; this.rebuildVisible(); this.scroll = 0; this.tui.requestRender(); return }
            this.done(); return;
        }
        if (matchesKey(data, "up"))   { this.moveCursor(-1); this.tui.requestRender(); return }
        if (matchesKey(data, "down")) { this.moveCursor(1);  this.tui.requestRender(); return }
        if (matchesKey(data, "pageUp"))   { this.moveCursor(-ToolGuardPanel.MAX_VISIBLE); this.tui.requestRender(); return }
        if (matchesKey(data, "pageDown")) { this.moveCursor(ToolGuardPanel.MAX_VISIBLE);  this.tui.requestRender(); return }
        if (matchesKey(data, "home")) { this.cursor = 0; this.scroll = 0; this.tui.requestRender(); return }
        if (matchesKey(data, "end"))  { this.moveCursor(this.visibleItems.length); this.tui.requestRender(); return }

        // Toggle
        if (matchesKey(data, "space")) {
            const item = this.visibleItems[this.cursor];
            if (!item) return;
            if (item.type === "tool" && item.toolIndex !== undefined) this.toggleTool(item.pkgIndex, item.toolIndex);
            this.tui.requestRender();
            return;
        }

        // Expand / collapse or toggle
        if (matchesKey(data, "return") || matchesKey(data, "enter")) {
            const item = this.visibleItems[this.cursor];
            if (!item) return;
            if (item.type === "pkg") {
                this.packages[item.pkgIndex].expanded = !this.packages[item.pkgIndex].expanded;
                this.rebuildVisible();
            } else if (item.toolIndex !== undefined) {
                this.toggleTool(item.pkgIndex, item.toolIndex);
            }
            this.tui.requestRender();
            return;
        }

        // Search: backspace
        if (matchesKey(data, "backspace")) {
            if (this.search.length > 0) {
                this.search = this.search.slice(0, -1);
                this.rebuildVisible(); this.scroll = 0; this.tui.requestRender();
            }
            return;
        }
        if (matchesKey(data, "ctrl+u")) {
            this.search = ""; this.rebuildVisible(); this.scroll = 0; this.tui.requestRender(); return;
        }

        // Printable → search
        if (data.length === 1 && data.charCodeAt(0) >= 32) {
            this.search += data;
            this.rebuildVisible(); this.scroll = 0; this.tui.requestRender();
            return;
        }
    }

    // -------------------------------------------------------------------------
    // Render
    // -------------------------------------------------------------------------

    render(width: number): string[] {
        const innerW = Math.max(40, width - 2);
        const lines: string[] = [];

        // Helpers
        const row = (content: string) =>
            fg(C.border, "\u2502") + truncateToWidth(" " + content, innerW, "\u2026", true) + fg(C.border, "\u2502");
        const emptyRow = () => fg(C.border, "\u2502") + " ".repeat(innerW) + fg(C.border, "\u2502");
        const divider = () => fg(C.border, "\u251c" + "\u2500".repeat(innerW) + "\u2524");

        // Top border with centered title
        const titleText = " Tool Guard ";
        const blen = innerW - titleText.length;
        const lb = Math.floor(blen / 2), rb = blen - lb;
        lines.push(fg(C.border, "\u256d" + "\u2500".repeat(lb)) + fg(C.title, titleText) + fg(C.border, "\u2500".repeat(rb) + "\u256e"));

        lines.push(emptyRow());

        // Search bar
        const searchIcon = fg(C.border, "\u25CE");
        if (this.search) {
            const cursor = fg(C.selected, "\u2502");
            lines.push(row(`${searchIcon}  ${this.search}${cursor}`));
        } else {
            lines.push(row(`${searchIcon}  ${fg(C.dim, "\x1b[3m(type to search...)\x1b[23m")}`));
        }

        lines.push(emptyRow());
        lines.push(divider());
        lines.push(emptyRow());

        if (this.packages.length === 0) {
            lines.push(row(fg(C.hint, "\x1b[3mNo tools registered.\x1b[23m")));
            lines.push(emptyRow());
        } else if (this.visibleItems.length === 0) {
            lines.push(row(fg(C.hint, `\x1b[3mNo matches for "${this.search}"\x1b[23m`)));
            lines.push(emptyRow());
        } else {
            const maxV = ToolGuardPanel.MAX_VISIBLE;
            const total = this.visibleItems.length;
            const start = Math.max(0, Math.min(this.cursor - Math.floor(maxV / 2), total - maxV));
            const end = Math.min(start + maxV, total);

            if (start > 0) lines.push(row(fg(C.hint, `\u2191 ${start} earlier`)));

            for (let i = start; i < end; i++) {
                const item = this.visibleItems[i];
                const isCursor = i === this.cursor;
                const pkg = this.packages[item.pkgIndex];

                if (item.type === "pkg") {
                    lines.push(row(this.renderPkgRow(pkg, isCursor)));
                } else if (item.toolIndex !== undefined) {
                    lines.push(row(this.renderToolRow(pkg.tools[item.toolIndex], isCursor, innerW)));
                }
            }

            const hidden = total - end;
            if (hidden > 0) lines.push(row(fg(C.hint, `\u2193 ${hidden} more`)));
            lines.push(emptyRow());
        }

        lines.push(divider());
        lines.push(emptyRow());

        // Stats
        const allTools = this.packages.flatMap(p => p.tools);
        const disabledCount = allTools.filter(t => t.disabled).length;
        const stats = `${disabledCount}/${allTools.length} disabled` + (this.changed ? fg(C.active, "  \u2713 saved") : "");
        lines.push(row(fg(C.muted, stats)));
        lines.push(emptyRow());

        // Hints
        const hints = [
            "\x1b[3m\u2191\u2193\x1b[23m nav",
            "\x1b[3mspace\x1b[23m toggle",
            "\x1b[3m\u23CE\x1b[23m expand",
            "\x1b[3mesc\x1b[23m close",
        ];
        const hintLine = hints.join(fg(C.hint, "  "));
        lines.push(row(fg(C.hint, hintLine)));

        // Bottom border
        lines.push(fg(C.border, "\u2570" + "\u2500".repeat(innerW) + "\u256F"));

        return lines;
    }

    private renderPkgRow(pkg: PkgGroup, isCursor: boolean): string {
        const expandIcon = pkg.expanded ? "\u25BE" : "\u25B8";
        const cursor = isCursor ? fg(C.selected, expandIcon) : fg(C.border, pkg.expanded ? expandIcon : "\u00B7");

        const disabledCount = pkg.tools.filter(t => t.disabled).length;
        const totalCount = pkg.tools.length;
        let icon: string;
        if (disabledCount === totalCount && totalCount > 0) icon = fg(C.disabled, "\u25CF");
        else if (disabledCount > 0) icon = fg(C.disabled, "\u25D0");
        else icon = fg(C.active, "\u25CF");

        const name = isCursor ? `\x1b[1m${fg(C.selected, pkg.name)}\x1b[22m` : fg(C.accent, pkg.name);
        const info = fg(C.muted, `${disabledCount}/${totalCount}`);

        return `${cursor} ${icon} ${name}  ${info}`;
    }

    private renderToolRow(tool: ToolRow, isCursor: boolean, innerW: number): string {
        const icon = tool.disabled ? fg(C.disabled, "\u25CB") : fg(C.active, "\u25CF");
        const cursor = isCursor ? fg(C.selected, "\u25B8") : " ";
        const name = isCursor ? `\x1b[1m${fg(C.selected, tool.name)}\x1b[22m` : tool.name;

        const prefixLen = 6 + visibleWidth(tool.name);
        const maxDesc = Math.max(0, innerW - prefixLen - 6);
        const desc = maxDesc > 5 && tool.description
            ? fg(C.muted, "\u2014 " + truncateToWidth(tool.description, maxDesc, "\u2026"))
            : "";

        return `  ${cursor} ${icon} ${name} ${desc}`;
    }

    invalidate() {}
    dispose() {}
}

// ---------------------------------------------------------------------------
// Extension entry
// ---------------------------------------------------------------------------

export default function (pi: any) {
    pi.on("session_start", () => {
        const r = applyToolFilter(pi);
        if (r.disabled > 0) console.log(`[tool-guard] ${r.disabled}/${r.total} tools disabled`);
    });

    pi.registerCommand("tool-guard", {
        description: "Interactive tool manager \u2014 toggle tools on/off by packageName/toolName",
        async handler(args: string, ctx: any) {
            const sub = args.trim().split(/\s+/)[0];

            // Direct disable
            if (sub === "disable") {
                const ruleStr = args.trim().split(/\s+/).slice(1).join(" ");
                if (!ruleStr) { ctx.ui.notify("Usage: /tool-guard disable <pkg/tool>", "warning"); return }
                const rules = readDisabledRules();
                const nr = parseRule(ruleStr);
                if (!rules.some(r => r.packageName === nr.packageName && r.toolName === nr.toolName)) {
                    rules.push(nr); writeDisabledRules(rules); applyToolFilter(pi);
                }
                ctx.ui.notify(`Disabled: ${ruleStr}`, "info"); return;
            }

            // Direct enable
            if (sub === "enable") {
                const ruleStr = args.trim().split(/\s+/).slice(1).join(" ");
                if (!ruleStr) { ctx.ui.notify("Usage: /tool-guard enable <pkg/tool>", "warning"); return }
                const rules = readDisabledRules();
                const target = parseRule(ruleStr);
                writeDisabledRules(rules.filter(r => !(r.packageName === target.packageName && r.toolName === target.toolName)));
                ctx.ui.notify(`Enabled: ${ruleStr} (run /reload to apply)`, "info"); return;
            }

            // Default: interactive popup
            if (!ctx.hasUI) {
                ctx.ui.notify("Interactive mode requires TUI. Use /tool-guard disable <pkg/tool>", "warning"); return;
            }

            const allTools: ToolInfo[] = pi.getAllTools();
            const rules = readDisabledRules();

            await new Promise<void>((resolve) => {
                ctx.ui.custom(
                    (tui: any, _theme: any, _kb: any, done: () => void) =>
                        new ToolGuardPanel(allTools, rules, tui, () => { done(); resolve(); }, pi),
                    { overlay: true, overlayOptions: { anchor: "center", width: 80, maxHeight: 32 } },
                );
            });
        },
    });
}
