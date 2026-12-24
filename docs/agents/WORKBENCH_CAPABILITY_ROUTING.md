# 工作台 chatbox 与外部能力节点协同（239 / 240）

状态：2026-12-24

适用：Rust GeoHarness 的 Workbench chatbox（`/api/tasks/parse`）以及 Settings → Network
中的 239 Geo-SDG、240 地球卫星观测能力节点。

相关文档：

- [`SDG_239_DIRECT_INTEGRATION.md`](SDG_239_DIRECT_INTEGRATION.md)
- [`SATELLITE_240_INTEGRATION.md`](SATELLITE_240_INTEGRATION.md)

## 0. 结论

工作台 chatbox 现在会在进入本地解释器之前，先识别两类外部能力请求，并调用已配置的
能力节点：

| 能力 | 节点类型 | 触发示例 |
| --- | --- | --- |
| 地球卫星观测服务系统（240） | `satellite_external` / `satellite.chat` | “查询2026年7月15日的高分卫星影像” |
| Geo-SDG 评价系统（239） | `sdg_239`（或兼容的 `sdg_gateway`） | “墨西哥2024年SDG3得分多少？” |

模型答案会以普通 chat answer 返回，并附带 `answer.agent` 元数据；Workbench 会显示能力
节点、影像检索结果（缩略图、成像时间、云量、分辨率）或 SDG 表格。若识别到了能力
请求但节点未配置/缺少凭据，则返回 `answer.agentUnavailable`，并在对话中给出
“前往设置”的入口，而不是静默给出与能力节点无关的泛化回答。

本轮没有把 AutoGIS 接入这个 Agent 路由器：AutoGIS 是 GeoNode 桥（GeoCard 算子），
不是 Agent 节点；它仍通过独立的桥接进程和 GeoCard planner 使用，参见本文第 6 节。

## 1. 请求入口与判断

入口仍是 `POST /api/tasks/parse`（`rust/crates/gh-api/src/lib.rs`）。在本地模型/规则
解析之前，`chatbox_agents::route` 会读取以下输入：

- `utterance`：用户输入；
- `map`：地图上已框选的范围（若有）；
- `history`：最近对话；
- `sessionId`：当前 Workbench 会话；
- `prev`：当前任务（用于卫星区域回退）；
- `lastAgent`：上一条系统回答来自哪个外部能力节点（见第 2 节）。

### 1.1 首次请求的主路由

主路由是确定性的，不额外调用语言模型：

- 卫星：输入包含卫星影像/遥感影像/高分卫星/高分辨率卫星/240/Sentinel/Landsat 等
  词，且是查询型请求（有“查询/查找/推荐/有哪些”等），或者没有明显的本地分析词；
  一旦包含 GeoCard、工作流、运行任务等明确本地规划标记，则不自动切换。
- SDG：输入包含 `SDG` / `Geo-SDG` / `可持续发展目标` / `239` 等；或包含“目标 + 数字”
  并带“得分/评估/指标”等评价词。包含明确 GeoCard/工作流标记时不自动切换。
- 其他消息继续进入原有的模型/规则解析、GeoCard planner 和 run 流程。

节点按 `capability` 选择（卫星优先 `satellite.chat`；SDG 按意图优先
`sdg.spatial` / `sdg.knowledge` / `sdg.evaluate` / `sdg.chat`），并沿用现有 Agent
节点的凭据、健康检查、超时和 `GH_AGENT_CHAT_DEADLINE_MS` 截止时间。

### 1.2 未配置时的回答

如果请求被识别为 239 或 240，但对应族没有可用节点（或节点缺少必需的 API Key/
SSO Token），返回：

```json
{
  "answer": {
    "intent": "query",
    "text": "……未配置……缺少……",
    "by": "rules",
    "agentUnavailable": {
      "family": "satellite",
      "missing": ["appKey", "ssoToken"]
    }
  }
}
```

该回答不设置 `answer.agent`，不会被当成可继续对话的外部回答。UI 会显示能力节点
未配置标记和“前往设置”链接。

## 2. 多轮对话

前端在每条消息中带上 `lastAgent`：

```json
{
  "lastAgent": {
    "id": "sat-240",
    "capability": "satellite.chat",
    "conversationId": "<240 conversation id>"
  }
}
```

它来自上一条包含 `answer.agent` 的 chat 消息。服务端只在节点仍存在且凭据完整时使用它：

- 同一能力族的下一条主请求继续使用同一节点；
- 没有主触发词、但属于上一轮对话的短追加（例如“武汉市”“云量低于20%”“那7月16日呢”）
  继续路由到该节点；
- 输入出现明确的 GeoCard/工作流/本地分析任务时退出外部路由，交还本地 planner；
- 对 240，`conversationId` 显式传入 240 适配器的 `context.conversationId`，因此首轮
  即使 Workbench 会话尚未建立，多轮上下文仍可通过该 id 续接；
- 对 239，保留 `history`、`sessionId` 和当前 capability 对应的模式；当前请求已经有
  Workbench 会话 id 时，后续轮次会继续使用同一个 239 会话记忆（新建会话的第一条
  消息可能尚未分配 id，此时由 `history` 携带上一轮回答）。

注意：短回复续接以“上一条回答来自该能力节点”为前提；新会话或新建任务不会沿用。
如果外部节点返回了一次错误回答，后续消息仍会把它当作该能力节点对话尝试，直到节点
不可用或被本地任务打断。

## 3. 上下文

### 239

`message`、`history`、`sessionId`、语言和 `map` 信息随请求传入。SDG 路由不注入默认
研究区，国家/年份/目标仍由消息本身和 239 的 Supervisor 解析；地图上的范围仅作为
可用上下文。

### 240

对新的 240 对话，空间上下文按以下优先级生成：

1. 地图上已有的框选（`map.bbox`）；
2. 消息中可被地名服务解析的地名及其 bbox；
3. 当前任务已有区域（`prev.area.value.bbox`）；
4. 平台配置的研究区（默认武汉）。

如果是同一 240 对话的续接，且用户没有给出新的地图/地名，则不再注入研究区回退值，
避免把上一轮已经确定的 AOI 覆盖掉。全球范围词（如“全球”“worldwide”）会跳过研究区
回退，由 240 智能体自行处理。

240 对话中的约束、工具调用、历史推荐和 `passes` 仍保留在 240 会话内；Workbench
chat 只投影本轮必要的检索元数据，不把完整 `recommendation` GeoJSON 全部写入会话状态。

## 4. 回答契约

成功的 240 / 239 回答形如：

```json
{
  "answer": {
    "intent": "agent",
    "text": "<模型回答>",
    "by": "agent",
    "places": [],
    "followUps": [],
    "agent": {
      "id": "sat-240",
      "name": "地球卫星观测服务系统（240）",
      "kind": "satellite_external",
      "capability": "satellite.chat",
      "baseUrl": "http://192.168.100.240:5173",
      "status": "success",
      "interrupted": false,
      "conversationId": "<240 conversation id>",
      "cards": [
        {
          "type": "satellite_recommendation",
          "title": "Satellite image recommendations",
          "data": {
            "type": "FeatureCollection",
            "features": [],
            "totalFeatures": 0,
            "truncated": false,
            "search_error": null
          }
        }
      ]
    }
  }
}
```

- 239 的 `cards` 中保留 `table` 卡片，Workbench 显示为表格；行数最多保留 50 行，
  超出时在 `rowsTotal` 标记。
- 240 的 `satellite_recommendation` 最多投影 30 景；只保留常用属性
  （标题、卫星/平台、传感器、成像时间、云量、分辨率、快视图路径等），不把 geometry
  写入会话状态。完整结果仍可通过 `/api/sdg/*` 和 240 对话读取。
- `agent.error` 存在时，`text` 是该失败的可读信息，`by` 仍为 `agent`，用于在 chat 中
  明确显示“调用过但失败”，避免被误认为本地泛化回答。
- `agent.interrupted` 为真时，UI 显示“需要补充信息”，后续短回复继续发给该节点。

`lastAgent` 字段和 `agent` / `agentUnavailable` 类型在
`web/src/lib/store.ts` 中定义；判断逻辑在
`web/src/pages/Workbench.tsx` 和 `web/src/pages/workbench/Answer.tsx`。

## 5. 代码与测试

核心文件：

- `rust/crates/gh-api/src/chatbox_agents.rs`：能力识别、节点选择、上下文、240 对话
  id、回答投影和未配置提示；
- `rust/crates/gh-api/src/lib.rs`：在 `/api/tasks/parse` 入口调用路由；
- `web/src/lib/store.ts`：`agent` / `agentUnavailable` 类型；
- `web/src/pages/Workbench.tsx`：计算并发送 `lastAgent`；
- `web/src/pages/workbench/Answer.tsx`：能力节点标记、影像列表、SDG 表格和设置链接。

测试：

- 单元测试（`chatbox_agents`）覆盖卫星/SDG 主触发、本地任务退出和 240 卡片投影；
- 集成测试（`rust/crates/gh-api/tests/agents.rs`）用 mock 240 / mock 239 覆盖：
  - 工作台查询实际调用 240 并投影结果；
  - 同一会话的日期追加继续使用 240 `conversationId`，且不重置 AOI；
  - 工作台 SDG 评价查询实际调用 239 并保留表格卡片；
  - 未配置能力节点时返回 `agentUnavailable`。

## 6. 配置与边界

- 239 需要 239 Agent API Key + SSO Token（当前 24 小时）；240 需要
  `X-External-App-Key` + SSO Bearer Token。配置方式与字段见对应接入文档和
  Settings → Network。缺少凭据时不会发请求。
- AutoGIS 不是 Agent 节点，不在本路由器范围内。它仍通过
  `scripts/autogis_bridge.py` 作为 GeoNode 桥运行，并把 GeoCard 导入 planner；
  其 token 必须存在，且桥接进程需要运行并被注册到 `GH_PEERS`。当前本地
  `npm run dev` 不启动它，未配置 token 时也不能执行 AutoGIS 任务。
- 本路由器是确定性的，不调用额外 LLM 来分类意图；只覆盖 239 和 240 两个已知能力
  族，不会自动把所有 `/api/agent/chat` 节点都接入 Workbench。
- 240 的 `satellite_passes` 过境分析/图表卡片不在 Workbench chat 中渲染；仍可通过
  240 会话及 `/api/sdg/*` 能力接口获取。239 的图表/Explore 工作流也未在 chat 中
  重建。
- Workbench 目前不为 240 的影像 footprint 增加地图图层；检索结果以列表和缩略图
  呈现，完整数据可继续在 240 或目标 API 中处理。
