# Ki-Buddy 的只读 API 和 MCP 工具

Ki-Buddy 在 macOS 上使用当前 Agents 账号关联的 KiGO 身份。管理员提供允许访问的路径、操作和参数。员工在助手编辑器中自行选择 Skill 和 MCP，服务端每次按当前权限处理请求。客户端不会自动建立助手或安装业务工具。

## 管理员配置

以下是虚构示例，不能直接用于真实服务。管理员通过获准的渠道提供完整的 `/Library/Application Support/KiBuddy/kigo.json`。文件和各级目录须归 root 所有，不允许组或其他用户写入，不使用符号链接。配置只包含固定 HTTPS 源、账号验证路径和经过审查的只读操作，不包含员工身份、口令或验证码。修改配置后完全退出并重新打开客户端，重新关联账号。

```json
{
  "origin": "https://catalog.example.invalid",
  "auth": {
    "send": "/account/send",
    "verify": "/account/check",
    "me": "/account/self",
    "logout": "/account/end"
  },
  "tools": {
    "api": [
      {
        "name": "browse",
        "path": "/sample/books",
        "parameters": ["keyword", "page"],
        "fields": ["total", "items"]
      }
    ],
    "mcp": [
      {
        "name": "library",
        "path": "/sample/mcp",
        "tools": [
          {
            "name": "lookup",
            "description": "按关键词查询图书",
            "readOnly": true,
            "parameters": ["query", "top_k"],
            "parameterTypes": { "top_k": "integer" }
          }
        ]
      }
    ]
  }
}
```

- `api` 只支持固定路径的 GET，返回 JSON 或 HTTP 204。服务端应使用 HTTP 状态码报告拒绝和故障。
- `mcp` 使用 Streamable HTTP，支持 JSON 和 SSE。管理员必须逐项确认工具只读并填写远端原名和 `readOnly: true`。每次调用都会重新发现工具，远端明确标记可写或具有破坏性的工具不可用。不要批准通用执行、自由转发或可以改变操作性质的参数。
- `parameters` 是允许提交的查询键，无参数时填 `[]`。值仅支持字符串、有限数字和布尔值。身份、凭据、请求头、方法和目标地址等控制字段不可作为参数。连接检查使用可选的 `description` 与 `parameterTypes` 展示静态说明，参数类型可选 `string`、`integer`、`number`、`boolean`，默认展示为 `string`。正式调用还会按远端公布的参数规格检查。
- `fields` 可选，用于限制返回的 JSON 顶层字段。省略时代表批准全部业务字段。MCP 优先读取 `structuredContent`，否则读取文本内容。配置了 `fields` 的工具须返回可投影的 JSON。服务端须只返回允许员工和模型查看的内容，客户端还会移除敏感字段并遮盖当前登录凭据。
- 工具配置不合法会停用工具转发，账号和普通对话仍可用。

## 员工安装

从获准渠道获取与客户端版本对应的 [kiBuddyTools.mjs](../../packages/desktop/src/process/services/ki-buddy/kigo/tools/kiBuddyTools.mjs)，保存到固定目录。示例使用 `/Users/example/Tools/kiBuddyTools.mjs`，请换成实际绝对路径。脚本使用 Node.js 20.3 以上版本，无须安装 npm 包。使用已有的 Agents 账号登录，在「设置 → 账号」核对环境并完成 KiGO 验证。验证码只在账号页填写。

### 在 Skill 中使用 API

按已有 Skill 导入流程添加自己的 `SKILL.md`，在助手编辑器中选择该 Skill。下方是使用虚构接口的文件内容示例。脚本在对话中执行，普通终端缺少对话身份会返回 `invalid_session`。如果对话中的 shell 找不到 `node`，使用获准的 Node.js 可执行文件绝对路径。

```markdown
---
name: sample-books
description: 查询虚构书目中的样例记录
---

用户请求查看图书样例时，执行以下命令。

    node /Users/example/Tools/kiBuddyTools.mjs api browse '{"keyword":"example","page":1}'

仅根据返回的 data 回答。遇到 unlinked 或 expired 时提示前往「设置 → 账号」验证 KiGO，禁止索要验证码。
```

第一个参数 `api` 选择调用方式，随后是批准的操作名和一个 JSON 对象。无参数时可以省略 JSON。编写动态脚本时使用独立参数传递序列化的 JSON，避免把用户输入拼成 shell 命令。

### 手动添加 MCP

在「设置 → 工具」手动导入 JSON，测试连接后在助手编辑器中选择刚添加的服务。

```json
{
  "mcpServers": {
    "sample-library": {
      "command": "node",
      "args": ["/Users/example/Tools/kiBuddyTools.mjs", "mcp", "library", "lookup"]
    }
  }
}
```

`library` 对应管理员配置中的服务名。其后的 `lookup` 是员工选择的远端工具原名，可继续追加其他批准的工具名。省略工具名列表时展示该服务全部获准的工具。请勿填写 `env`、授权头或远端地址。

连接检查只读取本地配置，不查询员工数据。已关联账号的对话会在远端发现工具，再按管理员配置和用户选择筛选。使用示例时，在新对话中要求助手用 `lookup` 查询关键词 `example`，返回至多两项。检查工具参数中的 `top_k` 是数字。

## 如何判断结果

| 返回值                       | 含义与操作                                                     |
| ---------------------------- | -------------------------------------------------------------- |
| `ok: true`                   | 查看 `data`。空列表、空 `items` 等结果会标记 `empty: true`     |
| `unlinked` / `expired`       | 尚未关联或登录已失效，前往「设置 → 账号」验证                  |
| `invalid_session`            | 缺少有效运行会话、调用已停止或关联已变化，在当前账号下新建对话 |
| `invalid_request`            | 检查操作名和参数，禁止提交凭据、他人身份或自定义目标           |
| `denied`                     | 操作未获批准或服务端拒绝访问，其他已授权工具仍可使用           |
| `unavailable` / `tool_error` | 服务不可用或远端工具报告错误，不能据此推断没有记录             |
| `cancelled`                  | 请求已取消，不会使用新身份重发                                 |

同一账号可在多个助手中选择相同的工具。取消关联、换号或退出后，旧请求会停止。已经使用过旧授权的运行令牌无法绑定新授权，重新关联后请新建对话。
