# pi-tool-guard

**Tool-level firewall for pi packages** — 按 `packageName/toolName` 粒度禁用工具。

## 解决什么问题

pi 的 `pi-extension-manager` 只能做到**包级别**的禁用（整个 package 开/关）。但实际冲突往往发生在**单个 tool 级别**：一个包有 5 个 tool，只有 1 个跟另一个包冲突。

`pi-tool-guard` 填补了这个空白：精确到 `packageName/toolName` 的禁用控制。

## 工作原理

```
所有扩展加载完毕
        ↓
session_start 事件触发
        ↓
pi-tool-guard 执行：
  1. pi.getAllTools()        → 获取全部 tool + sourceInfo（含包名）
  2. 匹配 disable 规则       → 找出需要禁用的 tool
  3. pi.getActiveTools()     → 获取当前激活列表
  4. pi.setActiveTools(...)  → 移除被禁用的 tool
        ↓
LLM 只看到未被禁用的 tool
```

## 安装

```bash
# 本地开发
pi install D:/Documents/Code/AI/pi-tool-guard

# 或添加到 settings.json
# "packages": ["D:\\Documents\\Code\\AI\\pi-tool-guard"]
```

## 使用

### 命令

```bash
# 查看所有 tool 及其禁用状态
/tool-guard list

# 禁用特定包的特定 tool
/tool-guard disable pi-simplify/some_tool

# 禁用特定包的所有 tool
/tool-guard disable pi-simplify/*

# 禁用任何包的同名 tool
/tool-guard disable */conflicting_tool

# 恢复（移除规则）
/tool-guard enable pi-simplify/some_tool
```

### 配置文件

规则持久化在 `~/.pi/agent/settings.json`：

```jsonc
{
  "vstack": {
    "toolGuard": {
      "disabledTools": [
        "pi-simplify/some_tool",
        "pi-fzf/*",
        "*/conflicting_tool"
      ]
    }
  }
}
```

## 规则语法

| 规则 | 含义 |
|------|------|
| `pkg/tool` | 禁用 `pkg` 包的 `tool` 工具 |
| `pkg/*` | 禁用 `pkg` 包的**所有**工具 |
| `*/tool` | 禁用**任何**包的 `tool` 工具 |
| `pkg` | 等同于 `pkg/*` |
| `@scope/pkg/tool` | 支持 npm scoped 包名 |

包名匹配支持模糊（`includes`），所以写 `simplify` 也能匹配 `pi-simplify`。

## 技术细节

### 为什么用 `setActiveTools` 而不是 `tool_call` 拦截？

| 方式 | 效果 | 缺点 |
|------|------|------|
| `setActiveTools` (本方案) | tool 从 LLM 可见列表中**完全消失** | 需在 session_start 时执行 |
| `tool_call` block | tool 仍可见，但调用时被拦截 | 浪费 context tokens，LLM 可能反复尝试 |

本方案用 `setActiveTools` 作为主防线，`tool_call` 作为安全网。

### API 依赖

```typescript
pi.getAllTools()      // → ToolInfo[] (含 sourceInfo.source = "npm:pi-simplify")
pi.getActiveTools()   // → string[] (当前激活的 tool 名)
pi.setActiveTools()   // → void (设置激活列表)
```

### 时序

```
Extension 加载阶段: 所有扩展的 factory 函数执行 → tool 注册完成
        ↓
ExtensionRunner.bindCore(): API 方法绑定
        ↓
session_start 事件: pi-tool-guard 在此执行过滤
        ↓
before_agent_start: 系统提示词构建（只包含 active tools）
        ↓
LLM 调用: LLM 只看到过滤后的 tools
```
