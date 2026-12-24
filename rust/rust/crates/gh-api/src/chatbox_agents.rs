//! Workbench chatbox -> external capability nodes.
//!
//! Before this module the Workbench chat only knew the local planner and answer
//! paths. The external Agent nodes (239 Geo-SDG and 240 Earth Satellite
//! Observation) were reachable from `/api/agent/chat` and `/api/agent/tasks`,
//! but a message typed in the Workbench never reached them. This router closes
//! that gap for the two capability families the Workbench exposes.
//!
//! The router deliberately stays small and deterministic:
//! * a primary request is routed only when the message clearly asks for the
//!   capability itself and is not a GeoCard/workflow task;
//! * a follow-up continues with the external agent that answered the previous
//!   turn, unless the message is clearly a local task;
//! * missing configuration is reported in the conversation instead of silently
//!   falling back to a generic answer.
//!
//! Everything else continues through the existing `/api/tasks/parse` flow.

use std::time::Instant;

use serde_json::{json, Map, Value};

use crate::agents::{self, AgentNode, CallOutcome, Principal};
use crate::places;
use crate::store::Shared;

const MAX_HISTORY_ITEMS: usize = 8;
const MAX_HISTORY_CHARS: usize = 4_000;
const MAX_SATELLITE_RESULTS: usize = 30;
const MAX_TABLE_ROWS: usize = 50;
const MAX_FOLLOW_UP_CHARS: usize = 60;

/// Terms that make an utterance a satellite-observation request. The bare word
/// "卫星" is intentionally absent: navigation and other satellite topics are not
/// this capability. Brand and product names are included explicitly.
const SATELLITE_TERMS: &[&str] = &[
    "卫星影像",
    "卫星图像",
    "卫星图片",
    "卫星数据",
    "卫星图",
    "遥感影像",
    "遥感图像",
    "遥感数据",
    "高分卫星",
    "高分影像",
    "高分一号",
    "高分二号",
    "高分三号",
    "高分四号",
    "高分五号",
    "高分六号",
    "高分七号",
    "卫星过境",
    "过境分析",
    "卫星观测",
    "对地观测",
    "地球观测卫星",
    "地球卫星观测",
    "卫星遥感",
    "高分辨率卫星",
    "240",
    "satellite imagery",
    "satellite image",
    "satellite images",
    "satellite data",
    "satellite picture",
    "remote sensing image",
    "remote sensing imagery",
    "earth observation satellite",
    "earth observation",
    "high-resolution satellite",
    "high resolution satellite",
    "sentinel-1",
    "sentinel-2",
    "sentinel 1",
    "sentinel 2",
    "landsat",
    "worldview",
    "pleiades",
    "spot-6",
    "spot 6",
    "gf-1",
    "gf-2",
    "gf-3",
    "gf-4",
    "gf-5",
    "gf-6",
    "gf-7",
];

/// A request that asks for a satellite result (rather than a plan/workflow).
const QUERY_TERMS: &[&str] = &[
    "查询",
    "查找",
    "搜索",
    "检索",
    "推荐",
    "获取",
    "找出",
    "找",
    "看看",
    "查看",
    "显示",
    "列出",
    "列举",
    "有哪些",
    "有没有",
    "多少",
    "什么",
    "哪些",
    "是否",
    "能否",
    "筛选",
    "选择",
    "搜一下",
    "查一下",
    "找一下",
    "search",
    "find",
    "show",
    "list",
    "query",
    "recommend",
    "available",
    "what",
    "which",
    "where",
    "how many",
];

/// Local analysis/planning work belongs to the Workbench planner unless the
/// message also contains an explicit search/query request.
const SATELLITE_TASK_TERMS: &[&str] = &[
    "分析",
    "计算",
    "统计",
    "分类",
    "识别",
    "反演",
    "建模",
    "模型",
    "制图",
    "生成",
    "规划",
    "执行",
    "运行",
    "工作流",
    "制作",
    "预测",
    "处理",
    "融合",
    "缓冲区",
    "叠加",
    "裁剪",
    "波段",
    "指数",
    "analyze",
    "calculate",
    "classify",
    "process",
    "model",
    "map",
    "workflow",
    "run",
    "execute",
    "generate",
    "buffer",
    "statistics",
    "ndvi",
    "ndwi",
];

/// Clear indications that the user is building a local GeoHarness task rather
/// than asking an external capability node. Kept intentionally narrow: ordinary
/// search requests may mention a map or a download and still belong to 240.
const WORKBENCH_MARKERS: &[&str] = &[
    "geocard",
    "geo card",
    "工作流",
    "workflow",
    "画布",
    "canvas",
    "步骤",
    "steps",
    "依赖",
    "depends",
    "新建任务",
    "任务板",
    "运行任务",
    "执行任务",
    "规划任务",
    "工作区",
    "workspace",
];

const SDG_TERMS: &[&str] = &[
    "sdg",
    "geo-sdg",
    "geosdg",
    "geo sdg",
    "可持续发展目标",
    "2030年议程",
    "239",
];

const SDG_EVAL_TERMS: &[&str] = &[
    "得分",
    "评分",
    "排名",
    "评估",
    "进展",
    "表现",
    "指标值",
    "score",
    "rank",
    "evaluate",
    "evaluation",
    "progress",
    "performance",
];

const SDG_SPATIAL_TERMS: &[&str] = &[
    "空间",
    "地图",
    "图层",
    "mgci",
    "空间分布",
    "空间格局",
    "渲染",
    "格网",
    "网格",
    "gis",
];

const SDG_KNOWLEDGE_TERMS: &[&str] = &[
    "定义",
    "含义",
    "口径",
    "是什么",
    "什么是",
    "怎么理解",
    "指标解释",
    "解释",
    "知识库",
    "区别",
    "概念",
];

const FOLLOW_UP_TERMS: &[&str] = &[
    "那",
    "呢",
    "还有",
    "另外",
    "再",
    "换成",
    "改成",
    "如果",
    "继续",
    "详细",
    "具体",
    "这个",
    "这些",
    "它",
    "其中",
    "上面的",
    "刚才",
    "同样",
    "也",
    "更",
    "以及",
    "为什么",
    "怎么",
    "如何",
    "多少",
    "是什么",
    "what about",
    "how about",
    "also",
    "next",
    "then",
    "change",
    "switch",
    "same",
    "more",
    "detail",
    "explain",
    "why",
];

const SATELLITE_FOLLOW_UP_TERMS: &[&str] = &[
    "云量",
    "分辨率",
    "场景",
    "过境",
    "轨道",
    "重访",
    "覆盖",
    "影像",
    "卫星",
    "日期",
    "时间",
    "范围",
    "区域",
];

const SDG_FOLLOW_UP_TERMS: &[&str] = &[
    "国家", "地区", "年份", "目标", "指标", "得分", "评估", "排名", "进展",
];

const GLOBAL_TERMS: &[&str] = &[
    "全球",
    "全世界",
    "世界范围",
    "所有国家",
    "全球范围",
    "worldwide",
    "global",
    "all countries",
];

/// Only these scene properties are copied into the Workbench conversation.
/// The full recommendation remains available from `/api/sdg/*` and the agent
/// conversation itself; copying geometry and every catalogue field into session
/// state would make chats much larger for no visual benefit.
const SATELLITE_PROPERTY_KEYS: &[&str] = &[
    "title",
    "satellite",
    "platform",
    "sensor",
    "acquisitionDate",
    "cloudCover",
    "resolution",
    "quicklook",
    "provider",
    "providerId",
    "productLevel",
    "size",
    "storageStatus",
    "nameZh",
    "nameEn",
    "nameEs",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Family {
    Satellite,
    Sdg,
}

impl Family {
    fn key(self) -> &'static str {
        match self {
            Family::Satellite => "satellite",
            Family::Sdg => "sdg",
        }
    }

    fn topic_zh(self) -> &'static str {
        match self {
            Family::Satellite => "卫星影像检索",
            Family::Sdg => "Geo-SDG 评价",
        }
    }

    fn topic_en(self) -> &'static str {
        match self {
            Family::Satellite => "satellite image search",
            Family::Sdg => "Geo-SDG evaluation",
        }
    }

    fn label_zh(self) -> &'static str {
        match self {
            Family::Satellite => "地球卫星观测服务系统（240）",
            Family::Sdg => "Geo-SDG 评价系统（239）",
        }
    }

    fn label_en(self) -> &'static str {
        match self {
            Family::Satellite => "Earth Satellite Observation (240)",
            Family::Sdg => "Geo-SDG (239)",
        }
    }
}

/// The last external answer, as sent by the Workbench client with the next
/// message. This is only a routing hint: the node must still exist and be ready.
#[derive(Clone, Debug)]
struct LastAgent {
    id: String,
    capability: Option<String>,
    conversation_id: Option<String>,
}

impl LastAgent {
    fn parse(body: &Value) -> Option<Self> {
        let value = body.get("lastAgent")?;
        let id = value.get("id")?.as_str()?.trim();
        if id.is_empty()
            || id.len() > 64
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            return None;
        }
        let capability = value
            .get("capability")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty() && value.chars().count() <= 80)
            .map(str::to_string);
        let conversation_id = value
            .get("conversationId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty() && value.chars().count() <= 256)
            .map(str::to_string);
        Some(Self {
            id: id.to_string(),
            capability,
            conversation_id,
        })
    }
}

/// Called by `/api/tasks/parse` before the normal LLM/rules interpreter.
///
/// `Some(answer)` is a complete chat answer (including an explicit
/// `agentUnavailable` notice when the recognised capability is not configured).
/// `None` means the normal planner path should handle the message.
pub(crate) async fn route(store: &Shared, principal: &Principal, body: &Value) -> Option<Value> {
    let utterance = body.get("utterance")?.as_str()?.trim();
    if utterance.is_empty() {
        return None;
    }
    let hint = LastAgent::parse(body);
    let nodes = agents::load_nodes(store).unwrap_or_default();
    let lower = utterance.to_lowercase();
    let primary = primary_family(&lower);

    if let Some(family) = primary {
        let ready = ready_nodes(&nodes, family);
        if ready.is_empty() {
            return Some(unavailable_answer(&nodes, family, lang_is_zh(body)));
        }
        // Continue the same capability-node conversation when it is still
        // available. A new primary request in an active satellite session keeps
        // the same AOI and 240 conversation instead of jumping to a fresh one.
        let target = hint
            .as_ref()
            .and_then(|hint| ready.iter().find(|node| node.id == hint.id).cloned());

        let (target, capability) = if let Some(node) = target {
            if let Some(capability) = choose_capability_for_node(&node, family, utterance, None) {
                (Some(node), capability)
            } else {
                let capability = choose_capability_for_nodes(&ready, family, utterance, None)?;
                (None, capability)
            }
        } else {
            let Some(capability) = choose_capability_for_nodes(&ready, family, utterance, None)
            else {
                return Some(unavailable_answer(&nodes, family, lang_is_zh(body)));
            };
            (None, capability)
        };
        let continuation = target
            .as_ref()
            .zip(hint.as_ref())
            .filter(|(node, hint)| node.id == hint.id)
            .and_then(|(_, hint)| hint.conversation_id.clone());
        return Some(
            call_capability(
                store,
                principal,
                body,
                family,
                &ready,
                target.as_ref(),
                &capability,
                continuation.as_deref(),
            )
            .await,
        );
    }

    let hint = hint?;
    if !is_follow_up(&lower) {
        return None;
    }
    let node = nodes.iter().find(|node| node.id == hint.id)?;
    let family = family_of_node(&node.kind, &node.capabilities)?;
    let ready = ready_nodes(&nodes, family);
    if !ready.iter().any(|candidate| candidate.id == node.id) {
        return Some(unavailable_answer(&nodes, family, lang_is_zh(body)));
    }
    let capability =
        choose_capability_for_node(node, family, utterance, hint.capability.as_deref())?;
    let continuation = hint.conversation_id.as_deref();
    Some(
        call_capability(
            store,
            principal,
            body,
            family,
            &ready,
            Some(node),
            &capability,
            continuation,
        )
        .await,
    )
}

fn lang_is_zh(body: &Value) -> bool {
    body.get("lang")
        .and_then(Value::as_str)
        .map(|lang| lang.trim().to_ascii_lowercase().starts_with("zh"))
        .or_else(|| {
            body.get("utterance")
                .and_then(Value::as_str)
                .map(|text| text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)))
        })
        .unwrap_or(false)
}

fn has_any(text: &str, terms: &[&str]) -> bool {
    terms.iter().any(|term| text.contains(term))
}

fn has_workbench_marker(lower: &str) -> bool {
    has_any(lower, WORKBENCH_MARKERS)
}

fn mentions_sdg(lower: &str) -> bool {
    if has_any(lower, SDG_TERMS) {
        return true;
    }
    lower.contains("目标")
        && lower.chars().any(|c| c.is_ascii_digit())
        && has_any(lower, SDG_EVAL_TERMS)
}

fn primary_family(utterance: &str) -> Option<Family> {
    let lower = utterance.to_lowercase();
    let lower = lower.as_str();
    if has_workbench_marker(lower) {
        return None;
    }
    if has_any(lower, SATELLITE_TERMS) {
        let asks_for_result = has_any(lower, QUERY_TERMS);
        let asks_for_work = has_any(lower, SATELLITE_TASK_TERMS);
        if asks_for_result || !asks_for_work {
            return Some(Family::Satellite);
        }
    }
    if mentions_sdg(lower) {
        return Some(Family::Sdg);
    }
    None
}

fn contains_date_or_time(lower: &str) -> bool {
    let month = [
        "january",
        "february",
        "march",
        "april",
        "may",
        "june",
        "july",
        "august",
        "september",
        "october",
        "november",
        "december",
    ];
    if has_any(lower, &month)
        || has_any(
            lower,
            &[
                "today",
                "tomorrow",
                "yesterday",
                "this week",
                "next week",
                "今天",
                "明天",
                "昨天",
                "本周",
                "下周",
                "今年",
                "去年",
                "明年",
            ],
        )
    {
        return true;
    }
    let digit = lower.chars().any(|c| c.is_ascii_digit());
    digit
        && (lower.contains('年')
            || lower.contains('月')
            || lower.contains('日')
            || lower.contains('-')
            || lower.contains('/'))
}

fn is_follow_up(utterance: &str) -> bool {
    let lower = utterance.to_lowercase();
    let lower = lower.as_str();
    if has_workbench_marker(lower) || has_any(lower, SATELLITE_TASK_TERMS) {
        return false;
    }
    if has_any(lower, FOLLOW_UP_TERMS)
        || contains_date_or_time(lower)
        || has_any(lower, SATELLITE_FOLLOW_UP_TERMS)
        || has_any(lower, SDG_FOLLOW_UP_TERMS)
        || has_any(lower, SATELLITE_TERMS)
        || mentions_sdg(lower)
    {
        return true;
    }
    lower.chars().count() <= MAX_FOLLOW_UP_CHARS
}

fn supports_family(node: &AgentNode, family: Family) -> bool {
    match family {
        Family::Satellite => {
            node.is_satellite()
                || node
                    .capabilities
                    .iter()
                    .any(|capability| capability.to_ascii_lowercase().starts_with("satellite."))
        }
        Family::Sdg => {
            node.is_sdg_direct()
                || node.kind == "sdg_gateway"
                || node
                    .capabilities
                    .iter()
                    .any(|capability| capability.to_ascii_lowercase().starts_with("sdg."))
        }
    }
}

fn family_of_node(kind: &str, capabilities: &[String]) -> Option<Family> {
    let satellite = kind == "satellite_external"
        || capabilities
            .iter()
            .any(|capability| capability.to_ascii_lowercase().starts_with("satellite."));
    if satellite {
        return Some(Family::Satellite);
    }
    if kind == "sdg_239"
        || kind == "sdg_gateway"
        || capabilities
            .iter()
            .any(|capability| capability.to_ascii_lowercase().starts_with("sdg."))
    {
        return Some(Family::Sdg);
    }
    None
}

fn missing_requirements(node: &AgentNode, family: Family) -> Vec<&'static str> {
    let mut missing = Vec::new();
    match family {
        Family::Satellite => {
            if node.api_key().is_none() {
                missing.push("appKey");
            }
            if node.bearer_token().is_none() {
                missing.push("ssoToken");
            }
        }
        Family::Sdg => {
            if node.is_sdg_direct() {
                if node.api_key().is_none() {
                    missing.push("apiKey");
                }
                if node.bearer_token().is_none() {
                    missing.push("ssoToken");
                }
            } else if node.kind == "sdg_gateway" {
                if node.api_key().is_none() {
                    missing.push("apiKey");
                }
            } else {
                if node.api_key_env.is_some() && node.api_key().is_none() {
                    missing.push("apiKey");
                }
                if (node.bearer_token_env.is_some() || node.bearer_token_file.is_some())
                    && node.bearer_token().is_none()
                {
                    missing.push("ssoToken");
                }
            }
        }
    }
    missing
}

fn ready_nodes(nodes: &[AgentNode], family: Family) -> Vec<AgentNode> {
    nodes
        .iter()
        .filter(|node| node.enabled && supports_family(node, family))
        .filter(|node| missing_requirements(node, family).is_empty())
        .cloned()
        .collect()
}

fn add_missing(out: &mut Vec<&'static str>, items: impl IntoIterator<Item = &'static str>) {
    for item in items {
        if !out.contains(&item) {
            out.push(item);
        }
    }
}

fn missing_text(missing: &[&str], zh: bool) -> String {
    let labels: Vec<&str> = missing
        .iter()
        .map(|item| match (item, zh) {
            (&"appKey", true) => "外部应用密钥",
            (&"appKey", false) => "the external app key",
            (&"apiKey", true) => "239 Agent API Key",
            (&"apiKey", false) => "the 239 Agent API Key",
            (&"ssoToken", true) => "SSO Token",
            (&"ssoToken", false) => "the SSO Token",
            (&"disabled", true) => "节点已被禁用",
            (&"disabled", false) => "the node is disabled",
            (other, _) => other,
        })
        .collect();
    if zh {
        labels.join("、")
    } else {
        labels.join(", ")
    }
}

fn unavailable_answer(nodes: &[AgentNode], family: Family, zh: bool) -> Value {
    let family_nodes: Vec<&AgentNode> = nodes
        .iter()
        .filter(|node| supports_family(node, family))
        .collect();
    let mut missing = Vec::new();
    if family_nodes.is_empty() {
        match family {
            Family::Satellite => add_missing(&mut missing, ["appKey", "ssoToken"]),
            Family::Sdg => add_missing(&mut missing, ["apiKey", "ssoToken"]),
        };
    } else {
        for node in &family_nodes {
            add_missing(&mut missing, missing_requirements(node, family));
        }
        if missing.is_empty() {
            missing.push("disabled");
        }
    }
    let label = if zh {
        family.label_zh()
    } else {
        family.label_en()
    };
    let missing_display = missing_text(&missing, zh);
    let text = if zh {
        if family_nodes.is_empty() {
            format!(
                "已识别为{}请求，但当前未配置{}能力节点。管理员可在“设置 → 网络”中配置后重试。",
                family.topic_zh(),
                label
            )
        } else {
            format!(
                "已识别为{}请求，但{}缺少{}，因此未调用。请在“设置 → 网络”中补齐后重试。",
                family.topic_zh(),
                label,
                missing_display
            )
        }
    } else if family_nodes.is_empty() {
        format!(
            "This looked like a {} request, but {} is not configured. An administrator can configure it in Settings → Network and try again.",
            family.topic_en(),
            label
        )
    } else {
        format!(
            "This looked like a {} request, but {} is missing {}. Configure it in Settings → Network and try again.",
            family.topic_en(),
            label,
            missing_display
        )
    };
    let mut unavailable = json!({
        "family": family.key(),
        "missing": missing,
    });
    if let Some(node) = family_nodes.first() {
        unavailable["node"] = json!(node.id);
        unavailable["name"] = json!(node.name);
    }
    json!({
        "intent": "query",
        "text": text,
        "by": "rules",
        "places": [],
        "followUps": [],
        "agentUnavailable": unavailable,
    })
}

fn choose_capability_for_node(
    node: &AgentNode,
    family: Family,
    utterance: &str,
    preferred: Option<&str>,
) -> Option<String> {
    let mut preferences: Vec<&str> = Vec::new();
    if let Some(preferred) = preferred {
        preferences.push(preferred);
    }
    preferences.extend(family_capability_preferences(family, utterance));
    preferences.push("agent.chat");
    for preference in preferences {
        if node
            .capabilities
            .iter()
            .any(|capability| capability.eq_ignore_ascii_case(preference))
        {
            return Some(preference.to_string());
        }
    }
    node.capabilities
        .iter()
        .find(|capability| capability.starts_with(&format!("{}.", family.key())))
        .cloned()
        .or_else(|| node.capabilities.first().cloned())
}

fn choose_capability_for_nodes(
    nodes: &[AgentNode],
    family: Family,
    utterance: &str,
    preferred: Option<&str>,
) -> Option<String> {
    let mut preferences: Vec<&str> = Vec::new();
    if let Some(preferred) = preferred {
        preferences.push(preferred);
    }
    preferences.extend(family_capability_preferences(family, utterance));
    preferences.push("agent.chat");
    for preference in preferences {
        if nodes.iter().any(|node| {
            node.capabilities
                .iter()
                .any(|capability| capability.eq_ignore_ascii_case(preference))
        }) {
            return Some(preference.to_string());
        }
    }
    nodes
        .iter()
        .flat_map(|node| node.capabilities.iter())
        .find(|capability| capability.starts_with(&format!("{}.", family.key())))
        .cloned()
}

fn family_capability_preferences(family: Family, utterance: &str) -> Vec<&'static str> {
    match family {
        Family::Satellite => vec!["satellite.chat", "agent.chat"],
        Family::Sdg => {
            let lower = utterance.to_lowercase();
            let preferred = if has_any(&lower, SDG_SPATIAL_TERMS) {
                "sdg.spatial"
            } else if has_any(&lower, SDG_KNOWLEDGE_TERMS) {
                "sdg.knowledge"
            } else if has_any(&lower, SDG_EVAL_TERMS) {
                "sdg.evaluate"
            } else {
                "sdg.chat"
            };
            vec![preferred, "sdg.chat", "agent.chat"]
        }
    }
}

fn four_numbers(values: &[Value]) -> Option<[f64; 4]> {
    let numbers: Vec<f64> = values.iter().filter_map(Value::as_f64).collect();
    (numbers.len() == 4).then(|| [numbers[0], numbers[1], numbers[2], numbers[3]])
}

fn bbox_of(value: &Value) -> Option<[f64; 4]> {
    value
        .get("bbox")
        .and_then(Value::as_array)
        .and_then(|values| four_numbers(values))
}

fn map_bbox(body: &Value) -> Option<[f64; 4]> {
    body.get("map")
        .and_then(|map| map.get("bbox"))
        .and_then(Value::as_array)
        .and_then(|values| four_numbers(values))
}

fn previous_area_bbox(body: &Value) -> Option<[f64; 4]> {
    body.get("prev")
        .and_then(|previous| previous.get("area"))
        .and_then(|area| area.get("value"))
        .and_then(bbox_of)
}

fn has_global_scope(lower: &str) -> bool {
    has_any(lower, GLOBAL_TERMS)
}

fn place_value(place: &Value, zh: bool) -> Option<String> {
    let name = if zh {
        place.get("name_zh").and_then(Value::as_str)
    } else {
        place.get("name_en").and_then(Value::as_str)
    }
    .or_else(|| place.get("name_en").and_then(Value::as_str))
    .or_else(|| place.get("name_zh").and_then(Value::as_str));
    name.map(str::to_string)
}

/// Build the spatial context for a capability call. For satellite requests a
/// new conversation uses the drawn map, a named place, the previous task, or the
/// configured study area in that order. A continuation never applies the study
/// area fallback for the last time, so a date-only follow-up keeps the AOI the
/// agent already has.
fn capability_context(
    store: &Shared,
    body: &Value,
    utterance: &str,
    family: Family,
    continuation: bool,
) -> Value {
    let lower = utterance.to_lowercase();
    let zh = lang_is_zh(body);
    let mut context = Map::new();
    if let Some(map) = body.get("map").and_then(Value::as_object) {
        if let Some(bbox) = map.get("bbox").cloned() {
            context.insert("bbox".into(), bbox);
        }
        if let Some(selection) = map.get("selection").cloned() {
            context.insert("selection".into(), selection);
        }
        if let Some(iso3) = map.get("iso3").cloned() {
            context.insert("iso3".into(), iso3);
        }
    }
    if family == Family::Satellite {
        let mut explicit_bbox = map_bbox(body);
        if explicit_bbox.is_none() && !has_global_scope(&lower) {
            if let Ok(places) = places::find(store, utterance) {
                if let Some(place) = places.iter().find(|place| bbox_of(place).is_some()) {
                    explicit_bbox = bbox_of(place);
                    if let Some(key) = place.get("key").cloned() {
                        context.insert("place".into(), key);
                    }
                    if let Some(name) = place_value(place, zh) {
                        context.insert("placeName".into(), json!(name));
                    }
                    if let Some(iso3) = place.get("iso3").cloned() {
                        context.insert("iso3".into(), iso3);
                    }
                }
            }
        }
        if explicit_bbox.is_none() && !continuation && !has_global_scope(&lower) {
            explicit_bbox = previous_area_bbox(body);
        }
        if explicit_bbox.is_none() && !continuation && !has_global_scope(&lower) {
            let (en, zh_name, bbox) = crate::planner::study_area(store);
            explicit_bbox = Some(bbox);
            context.insert("studyArea".into(), json!({ "en": en, "zh-CN": zh_name }));
        }
        if let Some(bbox) = explicit_bbox {
            context.insert("bbox".into(), json!(bbox));
        }
    }
    context.insert("source".into(), json!("geoharness-workbench"));
    Value::Object(context)
}

fn agent_history(body: &Value) -> Vec<Value> {
    let empty = Vec::new();
    let history = body
        .get("history")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let start = history.len().saturating_sub(MAX_HISTORY_ITEMS);
    history[start..]
        .iter()
        .filter_map(|message| {
            let role = message.get("role").and_then(Value::as_str)?;
            let role = match role {
                "user" => "user",
                "assistant" | "agent" | "system" => "assistant",
                _ => return None,
            };
            let text = message
                .get("text")
                .or_else(|| message.get("content"))
                .and_then(Value::as_str)?
                .trim();
            if text.is_empty() {
                return None;
            }
            let content: String = text.chars().take(MAX_HISTORY_CHARS).collect();
            Some(json!({ "role": role, "content": content }))
        })
        .collect()
}

fn workbench_session_id(body: &Value) -> Option<String> {
    body.get("sessionId")
        .or_else(|| body.get("session_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(512).collect())
}

async fn call_capability(
    store: &Shared,
    principal: &Principal,
    body: &Value,
    family: Family,
    ready: &[AgentNode],
    target: Option<&AgentNode>,
    capability: &str,
    continuation: Option<&str>,
) -> Value {
    let utterance = body
        .get("utterance")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let continuation_flag = target.is_some();
    let mut context = capability_context(
        store,
        body,
        utterance,
        family,
        continuation_flag || continuation.is_some(),
    );
    if let Some(conversation_id) = continuation {
        if let Some(object) = context.as_object_mut() {
            object.insert("conversationId".into(), json!(conversation_id));
        }
    }
    let session_id = workbench_session_id(body);
    let history = agent_history(body);
    let lang = body
        .get("lang")
        .and_then(Value::as_str)
        .unwrap_or(if lang_is_zh(body) { "zh" } else { "en" });
    let mut request = json!({
        "message": utterance,
        "history": history,
        "context": context,
        "lang": lang,
        "options": { "include_cards": true, "include_trace": false }
    });
    if let Some(session_id) = &session_id {
        request["session_id"] = json!(session_id);
    }

    let (candidates, explicit) = match agents::select_candidates(
        ready,
        target.map(|node| node.id.as_str()),
        Some(capability),
        None,
    ) {
        Ok(selection) => selection,
        Err(_) => {
            return unavailable_answer(ready, family, lang_is_zh(body));
        }
    };
    let prepared = match agents::prepare_request(
        &request,
        &principal.session_namespace(),
        gh_core::new_id("wb"),
        session_id.as_deref(),
        Some(capability),
        None,
    ) {
        Ok(prepared) => prepared,
        Err(_) => {
            return unavailable_answer(ready, family, lang_is_zh(body));
        }
    };
    let outcome = agents::invoke(
        &candidates,
        &prepared.body,
        Some(Instant::now() + agents::chat_deadline()),
        if explicit { 1 } else { 2 },
        None,
    )
    .await;
    let node = outcome
        .node_id
        .as_deref()
        .and_then(|id| candidates.iter().find(|node| node.id == id))
        .or_else(|| target)
        .or_else(|| candidates.first());
    match node {
        Some(node) => agent_answer(node, &outcome, capability, continuation),
        None => unavailable_answer(ready, family, lang_is_zh(body)),
    }
}

fn agent_answer(
    node: &AgentNode,
    outcome: &CallOutcome,
    capability: &str,
    continuation: Option<&str>,
) -> Value {
    let success = outcome.ok();
    let body = &outcome.body;
    let error = if success {
        None
    } else {
        Some(
            body.get("error")
                .cloned()
                .unwrap_or_else(|| json!({ "code": "UPSTREAM_UNAVAILABLE", "message": "the capability node did not answer" })),
        )
    };
    let text = if success {
        body.get("answer")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        error
            .as_ref()
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("The capability node did not answer.")
            .to_string()
    };
    let status = body
        .get("status")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            if success {
                "success".into()
            } else {
                "error".into()
            }
        });
    let conversation_id = body
        .get("conversationId")
        .or_else(|| body.get("conversation_id"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| continuation.map(str::to_string));
    let mut agent = json!({
        "id": node.id,
        "name": node.name,
        "kind": node.kind,
        "capability": capability,
        "baseUrl": node.base_url,
        "status": status,
        "route": body.get("route").cloned().unwrap_or(Value::Null),
        "interrupted": body.get("interrupted").and_then(Value::as_bool).unwrap_or(false),
    });
    if let Some(conversation_id) = conversation_id {
        agent["conversationId"] = json!(conversation_id);
    }
    if let Some(error) = error {
        agent["error"] = error;
    }
    if success {
        let cards = project_cards(node, body);
        if !cards.is_empty() {
            agent["cards"] = Value::Array(cards);
        }
    }
    json!({
        "intent": "agent",
        "text": text,
        "by": "agent",
        "places": [],
        "followUps": [],
        "agent": agent,
    })
}

fn project_cards(node: &AgentNode, body: &Value) -> Vec<Value> {
    if node.is_satellite() {
        let mut cards = Vec::new();
        if let Some(recommendation) = body.get("recommendation").filter(|value| value.is_object()) {
            cards.push(json!({
                "type": "satellite_recommendation",
                "title": "Satellite image recommendations",
                "data": compact_recommendation(recommendation),
            }));
        }
        return cards;
    }
    let mut cards = Vec::new();
    if let Some(items) = body.get("cards").and_then(Value::as_array) {
        for card in items.iter().take(4) {
            cards.push(trim_card(card));
        }
    }
    cards
}

fn compact_recommendation(value: &Value) -> Value {
    let features = value
        .get("search_results")
        .and_then(|results| results.get("features"))
        .and_then(Value::as_array)
        .or_else(|| value.get("features").and_then(Value::as_array));
    let total = features.map(|features| features.len()).unwrap_or(0);
    let compact_features: Vec<Value> = features
        .map(|features| {
            features
                .iter()
                .take(MAX_SATELLITE_RESULTS)
                .filter_map(|feature| {
                    let id = feature.get("id").cloned().unwrap_or(Value::Null);
                    let mut properties = Map::new();
                    if let Some(source) = feature.get("properties").and_then(Value::as_object) {
                        for key in SATELLITE_PROPERTY_KEYS {
                            if let Some(value) = source.get(*key) {
                                properties.insert((*key).to_string(), value.clone());
                            }
                        }
                    }
                    Some(json!({
                        "id": id,
                        "collection": feature.get("collection").cloned().unwrap_or(Value::Null),
                        "properties": Value::Object(properties),
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "type": "FeatureCollection",
        "features": compact_features,
        "totalFeatures": total,
        "truncated": total > MAX_SATELLITE_RESULTS,
        "search_backend": value.get("search_backend").cloned().unwrap_or(Value::Null),
        "search_error": value.get("search_error").cloned().unwrap_or(Value::Null),
        "coverage_warning": value.get("coverage_warning").cloned().unwrap_or(Value::Null),
        "disclaimer": value.get("disclaimer").cloned().unwrap_or(Value::Null),
    })
}

fn trim_card(card: &Value) -> Value {
    let mut card = card.clone();
    let rows_total = card
        .get("rows")
        .and_then(Value::as_array)
        .map(|rows| rows.len());
    if let Some(rows) = card.get_mut("rows").and_then(Value::as_array_mut) {
        rows.truncate(MAX_TABLE_ROWS);
    }
    if let Some(total) = rows_total {
        if total > MAX_TABLE_ROWS {
            card["rowsTotal"] = json!(total);
        }
    }
    card
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn satellite_search_is_primary_but_local_analysis_is_not() {
        assert_eq!(
            primary_family("查询2026年7月15日的高分卫星影像"),
            Some(Family::Satellite)
        );
        assert_eq!(primary_family("高分卫星影像"), Some(Family::Satellite));
        assert_eq!(primary_family("用高分卫星影像做洪水分析"), None);
        assert_eq!(primary_family("查询高分卫星影像并导出一个工作流"), None);
    }

    #[test]
    fn sdg_evaluation_is_primary() {
        assert_eq!(
            primary_family("墨西哥2024年SDG3得分多少？"),
            Some(Family::Sdg)
        );
        assert_eq!(primary_family("目标3得分"), Some(Family::Sdg));
        assert_eq!(primary_family("创建SDG工作流"), None);
    }

    #[test]
    fn follow_ups_keep_the_conversation_but_tasks_break_out() {
        assert!(is_follow_up("那2026年7月16日呢"));
        assert!(is_follow_up("武汉市"));
        assert!(is_follow_up("云量低于20%"));
        assert!(!is_follow_up("用高分卫星影像做洪水分析"));
        assert!(!is_follow_up("帮我规划一个 GeoCard 工作流"));
    }

    #[test]
    fn satellite_card_projection_keeps_metadata_but_not_geometry() {
        let recommendation = json!({
            "search_results": {
                "type": "FeatureCollection",
                "features": [{
                    "id": "scene-1",
                    "collection": "sentinel-2-l2a",
                    "geometry": { "type": "Polygon", "coordinates": [] },
                    "properties": {
                        "title": "S2 scene",
                        "satellite": "Sentinel-2",
                        "cloudCover": 12.5,
                        "resolution": 10,
                        "quicklook": "/quicklook/scene-1.jpg",
                        "providerId": "prod-1",
                        "unknown": "dropped"
                    }
                }]
            },
            "search_error": null
        });
        let compact = compact_recommendation(&recommendation);
        assert_eq!(compact["totalFeatures"], 1);
        assert_eq!(compact["features"][0]["id"], "scene-1");
        assert_eq!(
            compact["features"][0]["properties"]["satellite"],
            "Sentinel-2"
        );
        assert!(compact["features"][0].get("geometry").is_none());
        assert!(compact["features"][0]["properties"]
            .get("unknown")
            .is_none());
    }
}
