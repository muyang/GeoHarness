//! Rule-based task parsing: `parseTaskRules()` from `server/planner/taskparse.ts`.
//!
//! This is the path the TypeScript server takes when no language model is
//! configured (or the model failed), so it is the one that must work on its own.
//!
//! What is faithful here: goal matching (every template pattern, first match wins;
//! then the open goals derived from the catalogue), area resolution from the map,
//! a named region or the study area, time resolution (year, month, "since", season
//! defaults, latest), and the output/acceptance sets the goal template declares.
//!
//! This function itself stays offline. The request handler fills named places
//! from the gazetteer after parsing (see `places::fill_area`); without a
//! gazetteer they stay a blocking question rather than silently using the study
//! area. Composite questions and follow-ups have their own shaping routines here.

use std::sync::OnceLock;

use fancy_regex::Regex;
use serde_json::{json, Map, Value};

use crate::knowledge;
use crate::store::Shared;

/// What a goal needs, whether it came from a dumped template or was derived
/// from the catalogue (`goalById` in TypeScript builds the same shape at runtime).
#[derive(Clone)]
struct GoalSpec {
    id: String,
    indicator: bool,
    time_blocking: bool,
    needs_period: bool,
    country_level: bool,
    imagery: bool,
    outputs: Vec<Value>,
    acceptance: Vec<Value>,
}

/// A goal template, as dumped from `GOALS` in `taskparse.ts`.
struct Template {
    id: String,
    indicator: bool,
    time_blocking: bool,
    needs_period: bool,
    country_level: bool,
    imagery: bool,
    outputs: Vec<Value>,
    acceptance: Vec<Value>,
    matchers: Vec<Regex>,
}

fn templates() -> &'static Vec<Template> {
    static TEMPLATES: OnceLock<Vec<Template>> = OnceLock::new();
    TEMPLATES.get_or_init(|| {
        gh_store::seed::seed()
            .goals
            .iter()
            .filter_map(|goal| {
                let matchers = goal
                    .get("match")
                    .and_then(Value::as_array)?
                    .iter()
                    .filter_map(|m| {
                        let source = m.get("source").and_then(Value::as_str)?;
                        let flags = m.get("flags").and_then(Value::as_str).unwrap_or("");
                        let pattern = if flags.contains('i') {
                            format!("(?i){source}")
                        } else {
                            source.to_string()
                        };
                        Regex::new(&pattern).ok()
                    })
                    .collect();
                Some(Template {
                    id: goal.get("id").and_then(Value::as_str)?.to_string(),
                    indicator: goal.get("indicator").and_then(Value::as_bool).unwrap_or(false),
                    time_blocking: goal
                        .get("timeBlocking")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    needs_period: goal
                        .get("needsPeriod")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    country_level: goal
                        .get("countryLevel")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    imagery: goal.get("imagery").and_then(Value::as_bool).unwrap_or(false),
                    outputs: goal
                        .get("outputs")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default(),
                    acceptance: goal
                        .get("acceptance")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default(),
                    matchers,
                })
            })
            .collect()
    })
}

/// Match strength: a CJK character carries about as much meaning as 2.5 Latin letters.
fn weight(text: &str) -> f64 {
    text.chars()
        .map(|c| if c as u32 > 0x2e80 { 2.5 } else { 1.0 })
        .sum()
}

fn is_ascii(text: &str) -> bool {
    text.is_ascii()
}

/// `hit()`: whole words for Latin terms, substrings for CJK.
fn hits(lower: &str, term: &str) -> bool {
    if !is_ascii(term) {
        return lower.contains(term);
    }
    let escaped = term.replace(['.', '*', '+', '?', '[', ']', '{', '}', '(', ')', '^', '$', '|', '\\'], "\\$0");
    Regex::new(&format!(r"(?i)\b{escaped}"))
        .map(|re| re.is_match(lower).unwrap_or(false))
        .unwrap_or(false)
}

/// `matchGoal()`: the first template whose patterns all match, else the open goals.
enum GoalMatch {
    Template(GoalSpec),
    /// An open goal: the shape decides the outputs and checks, as `goalById` does.
    Open { id: String, shape: String },
    None,
}

impl GoalMatch {
    fn spec(&self) -> Option<GoalSpec> {
        match self {
            GoalMatch::Template(spec) => Some(spec.clone()),
            GoalMatch::Open { id, shape } => Some(open_goal_spec(id, shape)),
            GoalMatch::None => None,
        }
    }
}

/// `goalById()` for an open goal: a table of the quantity, the map, and the
/// uncertainty report, with the check the shape implies.
///
/// One difference from TypeScript: a value-plausibility check is added when the
/// concept has known physical bounds, and that table is not ported yet, so these
/// tasks carry one acceptance criterion fewer when it would have applied.
fn open_goal_spec(id: &str, shape: &str) -> GoalSpec {
    let semantic = id.strip_prefix("kg:").unwrap_or(id);
    let (check_id, text, check) = match shape {
        "country" => (
            "source",
            t(
                "Official statistics per country, latest year unless one was asked for",
                "各国官方统计，未指定年份时为最新年份",
            ),
            "read:data",
        ),
        "points" => (
            "assigned",
            t("Every feature falls inside a unit", "每个要素都落在某个单元内"),
            "checks:points.assigned",
        ),
        _ => (
            "cover",
            t("Every unit has data", "每个单元都有数据"),
            "checks:coverage.complete",
        ),
    };
    GoalSpec {
        id: id.to_string(),
        indicator: true,
        time_blocking: false,
        needs_period: false,
        country_level: shape == "country",
        imagery: false,
        outputs: vec![
            json!({ "semantic": semantic, "form": "table", "groupBy": "admin.boundary" }),
            json!({ "semantic": "cartography.map", "form": "map" }),
            json!({ "semantic": "report.uncertainty", "form": "report" }),
        ],
        acceptance: vec![
            json!({ "id": check_id, "text": text, "check": check }),
            json!({ "id": "map", "text": t("Map of the result by unit", "按单元的结果地图"), "check": "output:cartography.map" }),
            json!({ "id": "note", "text": t("Data sources and their limits stated", "说明数据来源及其局限"), "check": "output:report.uncertainty" }),
        ],
    }
}

fn match_goal(store: &Shared, utterance: &str) -> GoalMatch {
    for template in templates() {
        if template.matchers.iter().all(|re| re.is_match(utterance).unwrap_or(false)) {
            return GoalMatch::Template(GoalSpec {
                id: template.id.clone(),
                indicator: template.indicator,
                time_blocking: template.time_blocking,
                needs_period: template.needs_period,
                country_level: template.country_level,
                imagery: template.imagery,
                outputs: template.outputs.clone(),
                acceptance: template.acceptance.clone(),
            });
        }
    }
    let lower = utterance.to_lowercase();
    let mut best: Option<(String, String, f64)> = None;
    for goal in knowledge::open_goals(store) {
        let score = goal
            .get("terms")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|term| hits(&lower, term))
            .map(weight)
            .fold(0.0_f64, f64::max);
        if score >= 4.0 && best.as_ref().map(|(_, _, s)| score > *s).unwrap_or(true) {
            best = Some((
                goal["id"].as_str().unwrap_or_default().to_string(),
                goal["shape"].as_str().unwrap_or("zones").to_string(),
                score,
            ));
        }
    }
    match best {
        Some((id, shape, _)) => GoalMatch::Open { id, shape },
        None => GoalMatch::None,
    }
}


#[derive(Clone)]
struct Criterion {
    id: String,
    goal: GoalSpec,
    direction: String,
    explicit: bool,
    change: Option<Value>,
}

struct CompositeSpec {
    method: &'static str,
    criteria: Vec<Criterion>,
    scale: Option<u64>,
    select: Option<(String, u64)>,
    trend: bool,
}

impl GoalSpec {
    fn first_semantic(&self) -> String {
        self.outputs
            .first()
            .and_then(|o| o.get("semantic"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    }

    fn has_group_by(&self) -> bool {
        self.outputs
            .first()
            .and_then(|o| o.get("groupBy"))
            .and_then(Value::as_str)
            .map(|g| !g.is_empty())
            .unwrap_or(false)
    }
}

fn goal_by_id(store: &Shared, id: &str) -> Option<GoalSpec> {
    if let Some(spec) = match_goal(store, id).spec() {
        if spec.id == id {
            return Some(spec);
        }
    }
    for template in templates() {
        if template.id == id {
            return Some(GoalSpec {
                id: template.id.clone(),
                indicator: template.indicator,
                time_blocking: template.time_blocking,
                needs_period: template.needs_period,
                country_level: template.country_level,
                imagery: template.imagery,
                outputs: template.outputs.clone(),
                acceptance: template.acceptance.clone(),
            });
        }
    }
    let open = knowledge::open_goals(store)
        .into_iter()
        .find(|g| g.get("id").and_then(Value::as_str) == Some(id))?;
    let shape = open.get("shape").and_then(Value::as_str).unwrap_or("zones");
    Some(open_goal_spec(id, shape))
}

fn zone_goal(goal: &GoalSpec) -> bool {
    !goal.id.starts_with("composite.")
        && goal.id != "flood.exposure"
        && goal.has_group_by()
}

fn zone_goal_match(store: &Shared, text: &str) -> Option<Criterion> {
    let mut goal = match_goal(store, text).spec()?;
    if !zone_goal(&goal) {
        return None;
    }
    // The broad land-cover template also matches "forest share"; when the
    // question says forest cover, the open goal the forest data card backs is
    // the quantity asked for (the TypeScript model-first reader makes the same choice).
    let lower = text.to_lowercase();
    if goal.id == "indicator.landcover"
        && (lower.contains("forest") || text.contains("森林"))
        && (lower.contains("share") || lower.contains("cover") || text.contains("覆盖"))
    {
        if let Some(forest) = goal_by_id(store, "kg:environment.forest_area_share") {
            goal = forest;
        }
    }
    Some(Criterion {
        id: goal.id.clone(),
        goal,
        direction: "high".into(),
        explicit: false,
        change: None,
    })
}

fn rx(pattern: &str) -> Option<Regex> {
    Regex::new(&format!("(?i){pattern}")).ok()
}

fn re_test(pattern: &str, text: &str) -> bool {
    rx(pattern).map(|re| re.is_match(text).unwrap_or(false)).unwrap_or(false)
}

fn re_find<'a>(pattern: &str, text: &'a str) -> Option<String> {
    rx(pattern)?.find(text).ok().flatten().map(|m| m.as_str().to_string())
}

fn per_scale(text: &str) -> u64 {
    let t = text.to_lowercase();
    if t.contains("1,000,000") || t.contains("million") || t.contains("百万") {
        1_000_000
    } else if t.contains("100,000") || t.contains("十万") {
        100_000
    } else if t.contains("10,000") || t.contains("万") {
        10_000
    } else if t.contains("1,000") || t.contains("thousand") || t.contains("千") {
        1_000
    } else {
        1
    }
}

const RE_PER: &str = r"\bper\s+(?:capita|person|head|inhabitant|resident|(?:1,?000|10,?000|100,?000|1,?000,?000|thousand|million)\s*(?:people|persons|inhabitants|residents|population)?)\b|每\s*(?:千|万|十万|百万)\s*人|人均";
const RE_SELECT: &str = r"\b(?:where|which|find|identify|locate|rank|ranking|prioriti[sz]e|priority|suitab\w*|candidates?|best (?:places|areas|locations|sites)|score)\b|哪些|哪里|找出|识别|筛选|排名|排序|优先|适合|适宜|候选|综合|评分|选址";
const RE_CLAUSE: &str = r"\s*(?:,|，|、|;|；|\band\b|\bwith\b|\bbut\b|\bwhile\b|\bwhere\b|\bwhose\b|\bthat\b|且|并且|而且|同时|但是?|而|和|与|以及)\s*";
const RE_LOW: &str = r"\b(?:low|lower|lowest|least|less|few|fewer|fewest|lack\w*|insufficient\w*|inadequate|poor\w*|weak\w*|limited|scarce|shortage|under-?served|below|little|worst|slow\w*|declin\w*|cold\w*)\b|不足|缺乏|较少|偏少|少|低|差|欠缺|薄弱|短缺|落后|不够|慢|下降";
const RE_HIGH: &str = r"\b(?:high|higher|highest|most|many|more|large|larger|great\w*|rapid\w*|fast\w*|quick\w*|grow\w*|strong\w*|dense|above|rich|plenty|abundant|good|best|top|hot\w*|warm\w*)\b|多|高|快|大|密集|丰富|强|充足|好|增长";
const RE_CHANGE: &str = r"\b(?:grow|grew|grown|growth|growing|increase\w*|rise|risen|rising|rose|decline\w*|decrease\w*|fell|fall(?:en|ing)?|drop\w*|shr[iu]nk\w*|chang\w*|trend\w*)\b|变化|变动|增长|增加|增速|减少|下降|上升|萎缩|扩张";
const RE_DECLINE: &str = r"\b(?:decline\w*|decrease\w*|fell|fall(?:en|ing)?|drop\w*|shr[iu]nk\w*|loss|lost)\b|减少|下降|萎缩|流失";
const RE_ANNUAL: &str = r"\b(?:annual(?:ly|ised|ized)?|per year|a year|yearly|cagr)\b|每年|年均|年平均";
const RE_ABSOLUTE: &str = r"\b(?:absolute|how many more|how many fewer|net (?:gain|loss))\b|绝对|增加了多少|减少了多少";
const RE_TREND: &str = r"\b(?:trends?|time[- ]series|year[- ]by[- ]year|every year|each year|yearly (?:values|series|figures)|over time|trajector\w*)\b|趋势|逐年|历年|年度变化|时间序列|每年的?变化";
const RE_SPAN: &str = r"(?:between|from)\s+(\d{4})\s+(?:and|to|until|till)\s+(\d{4})|(\d{4})\s*(?:-|–|—|~|to|至|到)\s*(\d{4})\s*年?";
const RE_SINCE: &str = r"\bsince\s+(\d{4})|(?:自|从)\s*(\d{4})\s*年?(?:以来|起|开始)?|(\d{4})\s*年?\s*(?:以来|至今)";
const RE_PAST: &str = r"\b(?:over |in )?the (?:past|last)\s+(\d{1,2}|ten|five|twenty)\s+years\b|(?:近|过去|最近)\s*(\d{1,2}|十|五|二十|两)\s*年";
const RE_EVERY: &str = r"\bevery\s+(\d{1,2}|two|five|ten)\s+years\b|每\s*(\d{1,2}|两|五|十)\s*年";
const RE_TOP: &str = r"\btop\s*(\d{1,3})\b|\b(\d{1,3})\s*(?:best|top|most|highest|priority)\b|前\s*(\d{1,3})\s*(?:个|名|位)?";

#[derive(Clone)]
struct Span {
    from: String,
    to: String,
    text: Option<String>,
}

fn year_num(text: &str) -> Option<u32> {
    let n: u32 = text.parse().ok()?;
    (1900..=2100).contains(&n).then_some(n)
}

fn change_span(utterance: &str) -> Option<Span> {
    if let Some(found) = re_find(RE_SPAN, utterance) {
        if let Some(caps) = rx(RE_SPAN).and_then(|re| re.captures(utterance).ok().flatten()) {
            let a = caps.get(1).or_else(|| caps.get(3)).and_then(|m| year_num(m.as_str()));
            let b = caps.get(2).or_else(|| caps.get(4)).and_then(|m| year_num(m.as_str()));
            if let (Some(a), Some(b)) = (a, b) {
                if a < b {
                    return Some(Span { from: a.to_string(), to: b.to_string(), text: Some(found) });
                }
            }
        }
    }
    if let Some(caps) = rx(RE_SINCE).and_then(|re| re.captures(utterance).ok().flatten()) {
        if let Some(y) = caps.get(1).or_else(|| caps.get(2)).or_else(|| caps.get(3)).and_then(|m| year_num(m.as_str())) {
            return Some(Span { from: y.to_string(), to: "latest".into(), text: caps.get(0).map(|m| m.as_str().to_string()) });
        }
    }
    if let Some(caps) = rx(RE_PAST).and_then(|re| re.captures(utterance).ok().flatten()) {
        let k = caps.get(1).or_else(|| caps.get(2)).map(|m| m.as_str()).unwrap_or("");
        let years = match k {
            "ten" | "十" => Some(10),
            "five" | "五" => Some(5),
            "twenty" | "二十" => Some(20),
            "two" | "两" => Some(2),
            other => other.parse::<u32>().ok(),
        };
        if let Some(years) = years {
            let now = chrono::Utc::now().year();
            return Some(Span { from: (now - years as i32).to_string(), to: "latest".into(), text: caps.get(0).map(|m| m.as_str().to_string()) });
        }
    }
    None
}

use chrono::Datelike;

fn clauses(text: &str) -> Vec<String> {
    let Some(re) = rx(RE_CLAUSE) else { return vec![text.to_string()] };
    let mut out = Vec::new();
    for part in re.split(text) {
        if let Ok(part) = part {
            let part = part.trim();
            if part.chars().count() >= 2 {
                out.push(part.to_string());
            }
        }
    }
    out
}

fn has_change_word(goal: &GoalSpec) -> bool {
    let semantic = goal.first_semantic().to_lowercase();
    semantic.contains("growth") || semantic.contains("change") || semantic.contains("loss") || semantic.contains("trend") || semantic.ends_with("_rate")
}

/// The top-N / bottom-N count written in a question, for a model-first builder
/// that did not derive it from the same utterance.
pub fn top_n_select(utterance: &str) -> Option<(String, u64)> {
    top_select(utterance)
}

fn top_select(utterance: &str) -> Option<(String, u64)> {
    let caps = rx(RE_TOP)?.captures(utterance).ok().flatten()?;
    let n = caps.get(1).or_else(|| caps.get(2)).or_else(|| caps.get(3))?.as_str().parse::<u64>().ok()?;
    Some(("top_n".into(), n))
}

/// `compositeTask()` in the TypeScript rules: rate/ratio, change/trend and
/// multi-criteria tasks, with the criteria derived from the same goal matcher
/// the rest of the parser uses.
fn composite_spec(store: &Shared, utterance: &str) -> Option<CompositeSpec> {
    // A per-population rate. "GDP per capita" is an indicator's own name, not a ratio.
    if let Some(per_text) = re_find(RE_PER, utterance) {
        let full = match_goal(store, utterance).spec();
        let name_itself = full
            .as_ref()
            .map(|g| {
                let s = g.first_semantic();
                s.contains("per_capita") || s.contains("density") || s.contains("share") || s.contains("rate")
            })
            .unwrap_or(false);
        if !name_itself {
            let stripped = rx(RE_PER).map(|re| re.replace_all(utterance, " ").into_owned()).unwrap_or_else(|| utterance.to_string());
            if let Some(num) = zone_goal_match(store, &stripped) {
                let semantic = num.goal.first_semantic();
                if !semantic.starts_with("population.") {
                    let denom_id = if num.goal.country_level { "kg:population.total" } else { "indicator.population" };
                    if let Some(pop) = goal_by_id(store, denom_id) {
                        if zone_goal(&pop) {
                            let scale = per_scale(&per_text);
                            let mut a = num.clone();
                            a.explicit = true;
                            let mut b = Criterion { id: pop.id.clone(), goal: pop, direction: "high".into(), explicit: true, change: None };
                            b.id = "indicator.population".into();
                            return Some(CompositeSpec {
                                method: "ratio",
                                criteria: vec![a, b],
                                scale: (scale > 1).then_some(scale),
                                select: top_select(utterance),
                                trend: false,
                            });
                        }
                    }
                }
            }
        }
    }

    let span = change_span(utterance);
    let rest = span
        .as_ref()
        .and_then(|s| s.text.as_ref())
        .map(|text| utterance.replace(text.as_str(), " "))
        .unwrap_or_else(|| utterance.to_string());
    let trend = re_test(RE_TREND, utterance);
    let mut crits: Vec<Criterion> = Vec::new();
    for clause in clauses(&rest) {
        let Some(mut crit) = zone_goal_match(store, &clause) else { continue };
        if crits.iter().any(|c| c.goal.first_semantic() == crit.goal.first_semantic()) {
            continue;
        }
        let changing = (re_test(RE_CHANGE, &clause) || re_test(RE_TREND, &clause)) && !has_change_word(&crit.goal);
        let low = if changing { re_test(RE_DECLINE, &clause) } else { re_test(RE_LOW, &clause) };
        let high = re_test(RE_HIGH, &clause);
        crit.direction = if low { "low" } else { "high" }.into();
        crit.explicit = low || high || changing;
        if changing {
            let mode = if trend { "trend" } else if re_test(RE_ANNUAL, &clause) { "annual_percent" } else if re_test(RE_ABSOLUTE, &clause) { "absolute" } else { "percent" };
            let now = chrono::Utc::now().year();
            let from = span.as_ref().map(|s| s.from.clone()).unwrap_or_else(|| (now - if trend { 20 } else { 10 }).to_string());
            let to = span.as_ref().map(|s| s.to.clone()).unwrap_or_else(|| "latest".into());
            let mut change = json!({ "from": from, "to": to, "mode": mode });
            if trend {
                if let Some(caps) = rx(RE_EVERY).and_then(|re| re.captures(utterance).ok().flatten()) {
                    let key = caps.get(1).or_else(|| caps.get(2)).map(|m| m.as_str()).unwrap_or("");
                    let every = match key { "two" | "两" => Some(2), "five" | "五" => Some(5), "ten" | "十" => Some(10), n => n.parse::<u64>().ok() };
                    if let Some(every) = every {
                        change["every"] = json!(every);
                    }
                }
            }
            crit.change = Some(change);
        }
        crits.push(crit);
    }

    if crits.len() == 1 && crits[0].change.is_some() && (span.is_some() || !re_test(RE_SELECT, utterance)) {
        let trend_task = trend;
        return Some(CompositeSpec { method: "change", criteria: crits, scale: None, select: top_select(utterance), trend: trend_task });
    }
    if crits.len() >= 2 && re_test(RE_SELECT, utterance) {
        let trend_task = crits.first().and_then(|c| c.change.as_ref()).and_then(|ch| ch.get("mode")).and_then(Value::as_str) == Some("trend");
        return Some(CompositeSpec { method: "weighted_sum", criteria: crits, scale: None, select: top_select(utterance), trend: trend_task });
    }
    None
}

/// The acceptance list `buildComposite()` creates: method checks, per-criterion
/// checks (minus map/note/range), then the method's own range/map/note checks.
fn composite_acceptance(spec: &CompositeSpec, out_semantic: &str) -> Vec<Value> {
    let mut acceptance: Vec<Value> = Vec::new();
    let mut push = |id: &str, text: Value, check: &str| {
        acceptance.push(json!({ "id": id, "text": text, "check": check }));
    };
    if spec.method == "ratio" {
        push("join", t("Numerator and denominator cover the same zones", "分子与分母覆盖同一组分区"), "checks:join.complete");
        push("den", t("Every zone has a positive population", "每个分区人口为正"), "checks:denominator.positive");
    } else if spec.trend {
        push("join", t("At least 80% of zones have every period (none imputed)", "至少 80% 的分区具备每一期数据（不做插补）"), "checks:join.complete");
        push("count", t("At least three periods", "至少三个时期"), "checks:periods.count");
    } else if spec.method == "change" {
        push("join", t("At least 80% of zones have both periods (none imputed)", "至少 80% 的分区具备两期数据（不做插补）"), "checks:join.complete");
    } else {
        push("join", t("At least 80% of zones have every criterion (none imputed)", "至少 80% 的分区具备全部准则（不做插补）"), "checks:join.complete");
        push("score", t("Scores within [0, 1]", "得分位于 [0, 1]"), "checks:score.bounded");
    }
    if spec.criteria.iter().any(|c| c.change.is_some()) {
        push(
            "periods",
            t(
                if spec.trend { "The periods really differ" } else { "The two periods really differ" },
                if spec.trend { "各期确实不同" } else { "两期确实不同" },
            ),
            "checks:periods.distinct",
        );
    }
    for (i, criterion) in spec.criteria.iter().enumerate() {
        for a in &criterion.goal.acceptance {
            let Some(id) = a.get("id").and_then(Value::as_str) else { continue };
            if ["map", "note", "range"].contains(&id) {
                continue;
            }
            let mut item = a.clone();
            item["id"] = json!(format!("c{}.{}", i + 1, id));
            if let Some(text) = item.get_mut("text").and_then(Value::as_object_mut) {
                for (lang, value) in text.iter_mut() {
                    if let Some(s) = value.as_str() {
                        let prefix = if lang.starts_with("zh") { format!("准则 {}：", i + 1) } else { format!("Criterion {}: ", i + 1) };
                        *value = json!(format!("{prefix}{s}"));
                    }
                }
            }
            acceptance.push(item);
        }
    }
    if out_semantic == "analysis.composite_index" || out_semantic == "analysis.rate_per_population" {
        acceptance.push(json!({
            "id": "range",
            "text": t("Every value physically plausible (a bounded analysis result)", "所有数值在合理物理范围内（有界的分析结果）"),
            "check": "checks:range.plausible",
        }));
    }
    acceptance.push(json!({ "id": "map", "text": t("Map of the result by unit", "按单元的结果地图"), "check": "output:cartography.map" }));
    acceptance.push(json!({ "id": "note", "text": t("Criteria, weights and data limits stated", "说明准则、权重与数据局限"), "check": "output:report.uncertainty" }));
    acceptance
}

/// The model-first counterpart of `compositeFromCriteria()`: several indicators
/// chosen by the model are combined into the platform's ranking task. The base
/// task supplies area, period and zone level; the criteria supply the rest.
pub fn composite_from_criteria(
    store: &Shared,
    utterance: &str,
    map: &MapContext,
    lang_hint: Option<&str>,
    criteria: &[(String, String)],
) -> Option<Value> {
    let mut crits: Vec<Criterion> = Vec::new();
    for (id, direction) in criteria {
        let Some(goal) = goal_by_id(store, id) else { continue };
        if !zone_goal(&goal) {
            continue;
        }
        if crits.iter().any(|c| c.goal.first_semantic() == goal.first_semantic()) {
            continue;
        }
        crits.push(Criterion {
            id: goal.id.clone(),
            goal,
            direction: direction.clone(),
            explicit: false,
            change: None,
        });
        if crits.len() >= 6 {
            break;
        }
    }
    if crits.len() < 2 {
        return None;
    }
    let mut task = parse_task_rules_base(store, utterance, map, lang_hint, None);
    let spec = CompositeSpec {
        method: "weighted_sum",
        criteria: crits,
        scale: None,
        select: None,
        trend: false,
    };
    apply_composite(&mut task, &spec, utterance);
    Some(task)
}

fn apply_composite(task: &mut Value, spec: &CompositeSpec, utterance: &str) {
    let method = spec.method;
    let trend_task = method == "change" && spec.criteria.first().and_then(|c| c.change.as_ref()).and_then(|ch| ch.get("mode")).and_then(Value::as_str) == Some("trend");
    let goal = match method {
        "ratio" => "composite.ratio",
        "change" if trend_task => "composite.trend",
        "change" => "composite.change",
        _ => "composite.score",
    };
    let out_semantic = match method {
        "ratio" => "analysis.rate_per_population",
        "change" if trend_task => "analysis.trend",
        "change" => "analysis.change",
        _ => "analysis.composite_index",
    };
    let group_by = task
        .pointer("/outputs/value/0/groupBy")
        .and_then(Value::as_str)
        .unwrap_or("admin.boundary")
        .to_string();
    let criteria: Vec<Value> = spec.criteria.iter().enumerate().map(|(i, c)| {
        let semantic = c.goal.first_semantic();
        let mut out = json!({
            "id": format!("c{}", i + 1),
            "semantic": semantic,
            "goal": c.id,
            "direction": c.direction,
            "weight": 1,
            "label": { "en": semantic, "zh-CN": semantic },
            "status": if c.explicit { "explicit" } else { "assumption" },
        });
        if let Some(change) = &c.change {
            out["change"] = change.clone();
        }
        out
    }).collect();
    let mut composite = json!({
        "method": method,
        "criteria": criteria,
        "normalize": "minmax",
    });
    if let Some((rule, n)) = &spec.select {
        composite["select"] = json!({ "rule": rule, "value": n });
    }
    if let Some(scale) = spec.scale {
        composite["scale"] = json!(scale);
    }
    let status = if spec.criteria.iter().all(|c| c.explicit) { "explicit" } else { "assumption" };
    let country = spec.criteria.iter().any(|c| c.goal.country_level);
    // A country-level composite with no place named compares all countries, as
    // the ordinary country-level task does.
    if country {
        let area_missing = task
            .pointer("/area/value")
            .map(Value::is_null)
            .unwrap_or(true);
        if area_missing {
            task["area"] = json!({
                "value": { "name": "World", "bbox": [-180.0, -60.0, 180.0, 60.0] },
                "status": "assumption",
                "source": "default",
                "blocking": false,
                "note": { "en": "No region named: comparing all countries.", "zh-CN": "未指定地区：比较全球所有国家。" },
            });
        }
    }
    task["goal"] = json!({
        "value": goal,
        "status": "explicit",
        "source": "user",
        "blocking": false,
        "note": { "en": "Composite task read from the question.", "zh-CN": "由问题读出的复合任务。" },
    });
    let group_by = if country { "admin.boundary.l0".to_string() } else { group_by };
    task["outputs"]["value"] = json!([
        { "semantic": out_semantic, "form": "table", "groupBy": group_by },
        { "semantic": "cartography.map", "form": "map" },
        { "semantic": "report.uncertainty", "form": "report" },
    ]);
    task["composite"] = json!({
        "value": composite,
        "status": status,
        "source": "user",
        "blocking": false,
        "note": { "en": "Composite method read from the question.", "zh-CN": "由问题读出的复合方法。" },
    });
    task["acceptance"] = json!(composite_acceptance(spec, out_semantic));
    // Time for the other criteria: the later period of the change, as in the TS builder.
    if let Some(change) = spec.criteria.iter().find_map(|c| c.change.as_ref()) {
        if let Some(to) = change.get("to").and_then(Value::as_str) {
            if let Some(y) = year_num(to) {
                task["time"] = json!({
                    "value": { "start": format!("{y}-01-01"), "end": format!("{y}-12-31") },
                    "status": "explicit", "source": "user", "blocking": false,
                });
            }
        }
    }
    let _ = utterance;
}

/// `MapContext` from the request body: a drawn box beats anything read from text.
#[derive(Clone, Default)]
pub struct MapContext {
    pub bbox: Option<[f64; 4]>,
    pub selection: Option<String>,
    pub iso3: Option<String>,
}

impl MapContext {
    pub fn from_json(value: Option<&Value>) -> Self {
        let Some(map) = value else {
            return Self::default();
        };
        let bbox = map.get("bbox").and_then(Value::as_array).and_then(|b| {
            let nums: Vec<f64> = b.iter().filter_map(Value::as_f64).collect();
            (nums.len() == 4).then(|| [nums[0], nums[1], nums[2], nums[3]])
        });
        Self {
            bbox,
            selection: map.get("selection").and_then(Value::as_str).map(str::to_string),
            iso3: map.get("iso3").and_then(Value::as_str).map(str::to_string),
        }
    }
}

fn t(en: &str, zh: &str) -> Value {
    json!({ "en": en, "zh-CN": zh })
}

fn field(value: Value) -> Value {
    json!({ "value": value, "status": "explicit", "source": "user", "blocking": false })
}

fn assumption(value: Value, note: Option<Value>) -> Value {
    let mut out = json!({ "value": value, "status": "assumption", "source": "default", "blocking": false });
    if let Some(note) = note {
        out["note"] = note;
    }
    out
}

fn missing(note: Value) -> Value {
    json!({ "value": null, "status": "missing", "blocking": true, "note": note })
}

/// `REGIONS`: the approximate boxes a country-level question is read as.
const REGIONS: [(&str, &str, &str, [f64; 4]); 15] = [
    ("south[- ]?east asia|asean|东南亚", "Southeast Asia", "东南亚", [92.0, -11.0, 141.0, 29.0]),
    ("south asia|南亚", "South Asia", "南亚", [60.0, 5.0, 98.0, 38.0]),
    ("east asia|东亚", "East Asia", "东亚", [73.0, 18.0, 146.0, 54.0]),
    ("central asia|中亚", "Central Asia", "中亚", [46.0, 35.0, 88.0, 56.0]),
    ("middle east|west asia|中东|西亚", "Middle East", "中东", [25.0, 12.0, 63.0, 42.0]),
    ("sub-?saharan|撒哈拉以南", "Sub-Saharan Africa", "撒哈拉以南非洲", [-18.0, -35.0, 52.0, 18.0]),
    ("\\basia\\b|亚洲", "Asia", "亚洲", [25.0, -11.0, 150.0, 56.0]),
    ("\\bafrica|非洲", "Africa", "非洲", [-18.0, -35.0, 52.0, 38.0]),
    ("\\beurope|欧洲", "Europe", "欧洲", [-25.0, 34.0, 45.0, 71.0]),
    ("latin america|south america|南美|拉美", "South America", "南美洲", [-82.0, -56.0, -34.0, 13.0]),
    ("central america|caribbean|中美洲|加勒比", "Central America & Caribbean", "中美洲与加勒比", [-93.0, 7.0, -59.0, 24.0]),
    ("north america|北美", "North America", "北美洲", [-170.0, 14.0, -52.0, 72.0]),
    ("oceania|pacific islands|大洋洲", "Oceania", "大洋洲", [110.0, -48.0, 180.0, 0.0]),
    ("\\bamericas\\b|美洲", "Americas", "美洲", [-170.0, -56.0, -34.0, 72.0]),
    (
        "\\b(world|global|worldwide|all countries|every country)\\b|全球|世界|各国|所有国家",
        "World",
        "全球",
        [-180.0, -60.0, 180.0, 84.0],
    ),
];

fn region_of(utterance: &str) -> Option<(&'static str, &'static str, [f64; 4])> {
    REGIONS.iter().find_map(|(pattern, en, zh, bbox)| {
        Regex::new(pattern)
            .ok()
            .filter(|re| re.is_match(utterance).unwrap_or(false))
            .map(|_| (*en, *zh, *bbox))
    })
}

fn has_cjk(text: &str) -> bool {
    text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
}

pub(crate) fn study_area(store: &Shared) -> (String, String, [f64; 4]) {
    let state = store.lock();
    let area = state.extra.get("studyArea").cloned().unwrap_or(Value::Null);
    drop(state);
    let en = area
        .get("name")
        .and_then(|n| n.get("en"))
        .and_then(Value::as_str)
        .unwrap_or("Study area")
        .to_string();
    let zh = area
        .get("name")
        .and_then(|n| n.get("zh-CN"))
        .and_then(Value::as_str)
        .unwrap_or("研究区")
        .to_string();
    let bbox = area
        .get("bbox")
        .and_then(Value::as_array)
        .map(|b| {
            let nums: Vec<f64> = b.iter().filter_map(Value::as_f64).collect();
            [nums[0], nums[1], nums[2], nums[3]]
        })
        .unwrap_or([114.2, 30.5, 114.4, 30.66]);
    (en, zh, bbox)
}

fn map_area(map: &MapContext) -> Option<Value> {
    map.bbox.map(|bbox| {
        json!({
            "value": {
                "name": map.selection.clone().unwrap_or_else(|| "Selection".to_string()),
                "bbox": bbox,
                "iso3": map.iso3,
            },
            "status": "explicit",
            "source": "map",
            "blocking": false,
        })
    })
}

/// The years, months and "since" a question states.
fn year_of(utterance: &str) -> Option<u32> {
    let re = Regex::new(r"\b(19[89]\d|20\d{2})\b|(19[89]\d|20\d{2})\s*年").ok()?;
    let caps = re.captures(utterance).ok()??;
    caps.iter()
        .skip(1)
        .flatten()
        .next()
        .and_then(|m| m.as_str().parse().ok())
}

fn month_of(utterance: &str) -> Option<u32> {
    let re = Regex::new(r"(?i)\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|(\d{1,2})\s*月").ok()?;
    let caps = re.captures(utterance).ok()??;
    if let Some(name) = caps.get(1) {
        let months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
        let needle = &name.as_str().to_lowercase()[..3];
        return months.iter().position(|m| *m == needle).map(|i| i as u32 + 1);
    }
    caps.get(2)?.as_str().parse().ok().filter(|m| (1..=12).contains(m))
}

fn since_year(utterance: &str) -> Option<u32> {
    let re = Regex::new(
        r"\b(?:since|from|after)\s+(19[89]\d|20\d{2})\b|(?:自|从)\s*(19[89]\d|20\d{2})\s*年?|(19[89]\d|20\d{2})\s*年?\s*(?:以来|至今|起)",
    )
    .ok()?;
    let caps = re.captures(utterance).ok()??;
    caps.iter()
        .skip(1)
        .flatten()
        .next()
        .and_then(|m| m.as_str().parse().ok())
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400) => 29,
        2 => 28,
        _ => 30,
    }
}

fn today() -> String {
    chrono::Utc::now().format("%Y-%m-%d").to_string()
}

/// Which administrative level the answer groups by, following the TypeScript
/// `zoneLevel`: the words in the question, then the place's own level, with
/// counties first-level in the countries where they are (Kenya's 47 counties …).
fn zone_level_for(
    utterance: &str,
    iso3: Option<&str>,
    admin_level: Option<i64>,
    kind: Option<&str>,
) -> String {
    let has = |pattern: &str| {
        fancy_regex::Regex::new(&format!("(?i){pattern}"))
            .ok()
            .and_then(|re| re.is_match(utterance).ok())
            .unwrap_or(false)
    };
    let level = if has(r"by country|per country|each country|countries|各国|每个国家|分国家|哪些国家|这些国家|各个国家") {
        "admin.boundary.l0".to_string()
    } else if has(r"canton") {
        "admin.boundary.l1".to_string()
    } else if has(r"\bcount(?:y|ies)\b")
        && !has(r"sub-?count")
        && matches!(iso3, Some("KEN" | "LBR" | "NOR" | "HUN" | "ROU" | "HRV" | "SWE" | "EST" | "LTU" | "TWN"))
    {
        "admin.boundary.l1".to_string()
    } else if has(r"\bvillages?\b|\bhamlets?\b|各村|村级|行政村") {
        "admin.boundary.l5".to_string()
    } else if has(r"\bwards?\b|\bcommunes?\b|sub-?locations?|parish(?:es)?|各乡镇|乡镇|街道") {
        "admin.boundary.l4".to_string()
    } else if has(r"district|county|counties|各区|分区|区县|各县|县区|每个区|每个县") {
        if iso3 == Some("CHN") { "admin.boundary.l3".to_string() } else { "admin.boundary.l2".to_string() }
    } else if has(r"prefecture") && iso3.is_some() && iso3 != Some("CHN") {
        "admin.boundary.l1".to_string()
    } else if has(r"prefecture|by city|per city|each city|cities|各市|地级市|每个市|分市|州市|各地州") {
        "admin.boundary.l2".to_string()
    } else if has(r"各州|每个州") {
        if iso3 == Some("CHN") { "admin.boundary.l2".to_string() } else { "admin.boundary.l1".to_string() }
    } else if has(r"province|by state|per state|each state|states|region|各省|分省|省份|每个省") {
        "admin.boundary.l1".to_string()
    } else if kind == Some("group") {
        "admin.boundary.l0".to_string()
    } else {
        let own = admin_level.unwrap_or(1);
        let finer = if kind == Some("district") { (own + 1).min(5) } else if own == 0 { 1 } else if iso3 == Some("CHN") { 3 } else { 2 };
        format!("admin.boundary.l{finer}")
    };
    // Open prefecture boundaries for China are not on the network.
    if level == "admin.boundary.l2" && iso3 == Some("CHN") {
        "admin.boundary.l3".to_string()
    } else {
        level
    }
}

/// Replace the task's zone level after the gazetteer resolved its place. A
/// country-level answer (all outputs already at l0) is left alone; the TS
/// `indicatorTask` chooses l0 for country-level goals regardless of the words.
pub fn apply_place_zone_level(task: &mut Value, utterance: &str, place: &Value) {
    let current = task
        .pointer("/outputs/value/0/groupBy")
        .and_then(Value::as_str)
        .unwrap_or("");
    if current.is_empty() || current == "admin.boundary.l0" {
        return;
    }
    let iso3 = place.get("iso3").and_then(Value::as_str);
    let admin_level = place.get("admin_level").and_then(Value::as_i64);
    let kind = place.get("kind").and_then(Value::as_str);
    let level = zone_level_for(utterance, iso3, admin_level, kind);
    if let Some(outputs) = task.pointer_mut("/outputs/value").and_then(Value::as_array_mut) {
        for output in outputs {
            if let Some(object) = output.as_object_mut() {
                if object.contains_key("groupBy") {
                    object.insert("groupBy".to_string(), json!(level));
                }
            }
        }
    }
}

/// `parseTaskRules()`: the rules-only reading of a question. Composite
/// questions are shaped first (ratio, change, trend, multi-criteria); the
/// ordinary task is still built underneath for area, time and the zone level.
pub fn parse_task_rules(
    store: &Shared,
    utterance: &str,
    map: &MapContext,
    lang_hint: Option<&str>,
) -> Value {
    let composite = composite_spec(store, utterance);
    let mut task = parse_task_rules_base(store, utterance, map, lang_hint, None);
    if let Some(spec) = composite {
        apply_composite(&mut task, &spec, utterance);
    }
    task
}

/// Build a task for a goal the caller chose (the model-first interpreter), while
/// still parsing area, time and the zone level from the question. This is the
/// Rust equivalent of `parseTaskRules(..., { goal })` in the TypeScript
/// interpreter.
pub fn parse_task_rules_goal(
    store: &Shared,
    utterance: &str,
    map: &MapContext,
    lang_hint: Option<&str>,
    goal_id: &str,
) -> Value {
    parse_task_rules_base(store, utterance, map, lang_hint, Some(goal_id))
}

/// The rules-only body, without composite shaping.
fn parse_task_rules_base(
    store: &Shared,
    utterance: &str,
    map: &MapContext,
    lang_hint: Option<&str>,
    forced_goal: Option<&str>,
) -> Value {
    let lang = lang_hint
        .map(str::to_string)
        .unwrap_or_else(|| if has_cjk(utterance) { "zh-CN".into() } else { "en".into() });
    let zh = lang.starts_with("zh");

    let matched = match_goal(store, utterance);
    let forced = forced_goal.and_then(|id| goal_by_id(store, id).map(|spec| (id.to_string(), spec)));
    let (spec, goal_value, open_id) = match forced {
        Some((id, spec)) => {
            let open = !templates().iter().any(|t| t.id == id);
            (Some(spec), Value::String(id.clone()), open.then_some(id))
        }
        None => {
            let spec = matched.spec();
            let goal_value = spec
                .as_ref()
                .map(|s| Value::String(s.id.clone()))
                .unwrap_or(Value::Null);
            let open_id = match &matched {
                GoalMatch::Open { id, .. } => Some(id.clone()),
                _ => None,
            };
            (spec, goal_value, open_id)
        }
    };
    let id = gh_core::new_id("task");
    let template = spec.as_ref();

    let (sa_en, sa_zh, sa_bbox) = study_area(store);

    // Area: a drawn box beats text; then a region; a country-level goal with no
    // region compares all countries; otherwise the study area is assumed and said so.
    let area = if let Some(area) = map_area(map) {
        area
    } else if let Some((en, zh_name, bbox)) = region_of(utterance) {
        json!({
            "value": { "name": if zh { zh_name } else { en }, "bbox": bbox },
            "status": "explicit",
            "source": "user",
            "blocking": false,
            "note": t(
                &format!("{en}: the approximate box {bbox:?}."),
                &format!("{zh_name}：近似范围 {bbox:?}。"),
            ),
        })
    } else if utterance.to_lowercase().contains("study area") || utterance.contains("研究区") {
        json!({
            "value": { "name": sa_en, "bbox": sa_bbox },
            "status": "explicit",
            "source": "user",
            "blocking": false,
        })
    } else if template.map(|tpl| tpl.indicator && !tpl.country_level).unwrap_or(false) {
        // An indicator task is about a place it names or a box the user drew.
        // Named places need the gazetteer, which this port does not have yet, so
        // say what will actually work instead of silently analysing the study area.
        json!({
            "value": null,
            "status": "missing",
            "blocking": true,
            "note": t(
                "Which place? Name a place the gazetteer knows, or draw an area on the map.",
                "哪个地方？请写一个地名，或在地图上绘制区域。",
            ),
        })
    } else if template.map(|tpl| tpl.country_level).unwrap_or(false) {
        json!({
            "value": { "name": if zh { "全球" } else { "World" }, "bbox": [-180.0, -60.0, 180.0, 84.0] },
            "status": "assumption",
            "source": "default",
            "blocking": false,
            "note": t(
                "No region named: comparing all countries. Name a region (e.g. Africa, Southeast Asia) or draw an area to narrow it.",
                "未指定地区：比较全球所有国家。可写出地区（如非洲、东南亚）或在地图上绘制范围来缩小。",
            ),
        })
    } else {
        json!({
            "value": { "name": sa_en, "bbox": sa_bbox },
            "status": "assumption",
            "source": "default",
            "blocking": false,
            "note": t(
                &format!("No area given; using the study area ({sa_en}), the only area with fetched data. Draw or select an area inside it to narrow the analysis."),
                &format!("未指定区域，暂用研究区（{sa_zh}），这是目前已获取数据的唯一区域。可在其中绘制或选择区域以缩小范围。"),
            ),
        })
    };

    // Time: "since 2020" first, then a stated year (with an optional month), then
    // the goal's own default (imagey season / last full year), else latest data.
    let time = if let Some(year) = since_year(utterance) {
        field(json!({ "start": format!("{year}-01-01"), "end": today() }))
    } else if let Some(year) = year_of(utterance) {
        match month_of(utterance) {
            Some(month) => field(json!({
                "start": format!("{year}-{month:02}-01"),
                "end": format!("{year}-{month:02}-{:02}", days_in_month(year, month)),
            })),
            None => field(json!({ "start": format!("{year}-01-01"), "end": format!("{year}-12-31") })),
        }
    } else if template.map(|tpl| tpl.imagery).unwrap_or(false) {
        // The last full northern-hemisphere summer, like the TypeScript default.
        let year = chrono::Utc::now().format("%Y").to_string().parse::<i64>().unwrap_or(2026) - 1;
        assumption(
            json!({ "start": format!("{year}-06-01"), "end": format!("{year}-08-31") }),
            Some(t(
                &format!("No period given: using the last full summer ({year}-06-01 … {year}-08-31), when vegetation is out; the latest images would be winter for half the year. Name a month, season or year for another period."),
                &format!("未指定时段：使用最近一个完整夏季（{year}-06-01 … {year}-08-31），此时植被最茂盛；直接取最新影像在半年时间里会是冬季。可指定月份、季节或年份。"),
            )),
        )
    } else if template.map(|tpl| tpl.needs_period).unwrap_or(false) {
        let year = chrono::Utc::now().format("%Y").to_string().parse::<i64>().unwrap_or(2026) - 1;
        assumption(
            json!({ "start": format!("{year}-01-01"), "end": format!("{year}-12-31") }),
            Some(t(
                &format!("No period given: using the last full year ({year})."),
                &format!("未指定时段：使用最近一个完整年份（{year}）。"),
            )),
        )
    } else if template.map(|tpl| tpl.time_blocking).unwrap_or(false) {
        missing(t(
            "Which flood event (date or week)? The flood extent must match it.",
            "是哪一次洪水（日期或周）？洪水范围必须与之对应。",
        ))
    } else {
        assumption(
            Value::Null,
            Some(t("Latest available data", "使用最新可用数据")),
        )
    };

    let outputs = match &template {
        Some(tpl) if tpl.indicator => {
            // Grouped by the zone level the question asks for; country-level goals
            // stay per country, everything else defaults to districts.
            let level = if tpl.country_level {
                "admin.boundary.l0"
            } else {
                "admin.boundary.l3"
            };
            let list: Vec<Value> = tpl
                .outputs
                .iter()
                .map(|o| {
                    if o.get("groupBy").is_some() {
                        let mut out = o.clone();
                        out["groupBy"] = json!(level);
                        out
                    } else {
                        o.clone()
                    }
                })
                .collect();
            json!({
                "value": list,
                "status": "assumption",
                "source": "planner",
                "blocking": false,
                "note": t(
                    "Grouped by the zone level within the place you named; ask \"by district\", \"by province\" … for another level.",
                    "在所提地点内按区县分组；可说\"按区县\"\"按省\"等更换层级。",
                ),
            })
        }
        Some(tpl) => json!({
            "value": tpl.outputs,
            "status": "assumption",
            "source": "planner",
            "blocking": false,
            "note": t(
                "Derived from the goal; edit if you need a different product.",
                "由目标推断；如需其他产品请修改。",
            ),
        }),
        _ => missing(t(
            "What should the result be? e.g. exposed population, coverage, change over time.",
            "希望得到什么结果？例如暴露人口、覆盖率、随时间变化。",
        )),
    };

    let acceptance = template.map(|tpl| Value::Array(tpl.acceptance.clone())).unwrap_or(json!([]));

    let mut task = Map::new();
    task.insert("id".into(), json!(id));
    task.insert("lang".into(), json!(lang));
    task.insert("utterance".into(), json!(utterance));
    let goal_is_set = !goal_value.is_null();
    task.insert(
        "goal".into(),
        if !goal_is_set {
            missing(t(
                "What should the result be? e.g. exposed population, coverage, change over time.",
                "希望得到什么结果？例如暴露人口、覆盖率、随时间变化。",
            ))
        } else {
            field(goal_value.clone())
        },
    );
    task.insert("area".into(), area);
    task.insert("time".into(), time);
    task.insert("outputs".into(), outputs);
    task.insert(
        "data".into(),
        json!({
            "value": {},
            "status": "assumption",
            "source": "planner",
            "blocking": false,
            "note": t("The planner chooses data; pin a card to override.", "由规划器选择数据；可固定某个 GeoCard。"),
        }),
    );
    // The transit-coverage goal defaults to a ten-minute walk, as the rules do.
    let minutes = Regex::new(r"(\d{1,2})\s*(?:-|\s)?(?:min|minute|分钟)")
        .ok()
        .and_then(|re| re.captures(utterance).ok().flatten())
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u32>().ok());
    let params = match (&goal_value, minutes) {
        (Value::String(id), Some(m)) if id == "accessibility.transit_coverage" => field(json!({ "minutes": m })),
        (Value::String(id), None) if id == "accessibility.transit_coverage" => assumption(
            json!({ "minutes": 10 }),
            Some(t("Assumed a 10-minute walk at 4.8 km/h.", "假设步行 10 分钟、速度 4.8 km/h。")),
        ),
        _ => field(json!({})),
    };
    task.insert("params".into(), params);
    task.insert("acceptance".into(), acceptance);
    task.insert("createdAt".into(), json!(gh_core::now_iso()));
    task.insert(
        "interpretation".into(),
        json!({
            "by": "rules",
            "assumptions": [],
            "checks": [if open_id.is_some() { "goal:catalogue" } else { "goal:template" }],
        }),
    );
    let mut task = Value::Object(task);
    if open_id.is_some() {
        task["openGoal"] = json!(true);
    }
    task
}


// ── planning ────────────────────────────────────────────────────────────
//
// `planTask()` from `server/planner/loop.ts`, contract planner only: there is no
// model here, so this is the deterministic path that binds cards by the semantics
// their ports declare. A plan that cannot be completed is still returned, with the
// issues that stopped it — the same shape the TypeScript server sends, so the
// workbench can draw the plan and say what is missing.

/// Cards the caller may plan with. Private workspace files and unpublished user
/// cards of other people never enter a plan, even though the executor could not
/// run them for this caller anyway.
fn cards_for(store: &Shared, user: Option<&gh_core::User>) -> Vec<Value> {
    cards_of(store)
        .into_iter()
        .filter(|card| crate::retrieval::can_see(store, card, user))
        .collect()
}

fn cards_of(store: &Shared) -> Vec<Value> {
    let state = store.lock();
    state
        .cards
        .iter()
        .chain(state.user_cards.iter())
        .cloned()
        .collect()
}

fn semantic_of(port: &Value) -> Option<&str> {
    port.get("semantic").and_then(Value::as_str)
}

fn outputs_of(card: &Value) -> Vec<&Value> {
    card.get("invocable")
        .and_then(|i| i.get("outputs"))
        .and_then(Value::as_array)
        .map(|list| list.iter().collect())
        .unwrap_or_default()
}

fn inputs_of(card: &Value) -> Vec<&Value> {
    card.get("invocable")
        .and_then(|i| i.get("inputs"))
        .and_then(Value::as_array)
        .map(|list| list.iter().collect())
        .unwrap_or_default()
}

fn produces(card: &Value, semantic: &str) -> bool {
    outputs_of(card)
        .iter()
        .any(|port| semantic_of(port) == Some(semantic))
}

/// Prefer local, then reviewed public, then third-party data.
fn rank(card: &Value) -> u8 {
    match (
        card.get("source").and_then(Value::as_str),
        card.get("status").and_then(Value::as_str),
    ) {
        (Some("local"), _) => 0,
        (Some("public"), Some("public")) => 1,
        (Some("public"), _) => 2,
        _ => 3,
    }
}

fn pick_producer<'a>(cards: &'a [Value], semantic: &str, kind: Option<&str>) -> Option<&'a Value> {
    cards
        .iter()
        .filter(|card| produces(card, semantic))
        .filter(|card| {
            kind.map(|k| {
                outputs_of(card)
                    .iter()
                    .any(|port| port.get("kind").and_then(Value::as_str) == Some(k))
            })
            .unwrap_or(true)
        })
        .min_by_key(|card| rank(card))
}

fn default_params(card: &Value) -> Map<String, Value> {
    let mut params = Map::new();
    for param in card
        .get("invocable")
        .and_then(|i| i.get("params"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let (Some(name), Some(default)) =
            (param.get("name").and_then(Value::as_str), param.get("default"))
        {
            params.insert(name.to_string(), default.clone());
        }
    }
    params
}

fn task_gaps(task: &Value) -> Vec<String> {
    let zh = task.get("lang").and_then(Value::as_str) == Some("zh-CN");
    let mut gaps = Vec::new();
    for field in ["goal", "area", "time", "outputs"] {
        let Some(value) = task.get(field) else { continue };
        let blocking = value.get("blocking").and_then(Value::as_bool).unwrap_or(false);
        let status = value.get("status").and_then(Value::as_str).unwrap_or("");
        if blocking && status != "explicit" {
            let note = value
                .get("note")
                .and_then(|n| n.get(if zh { "zh-CN" } else { "en" }))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            gaps.push(if note.is_empty() {
                format!("Please specify: {field}")
            } else {
                note
            });
        }
    }
    gaps
}


// ── deterministic chains ────────────────────────────────────────────────────
//
// The ported contract-chain planner for the shapes the offline benchmark and
// delivery use: an indicator's data → zone statistic → choropleth → note, and
// the composite chains (zone-ratio, zone-score + zone-select, zone-change).
// It starts from the task's goal/criteria, reads the card's declared ports and
// binds the zone, period and data references the same way the TypeScript
// template planner does. Unknown shapes fall through to the older chain builder.

fn bbox4(value: &Value) -> Option<[f64; 4]> {
    let list = value.as_array()?;
    let nums: Vec<f64> = list.iter().filter_map(Value::as_f64).collect();
    (nums.len() == 4).then(|| [nums[0], nums[1], nums[2], nums[3]])
}

fn task_bbox(task: &Value) -> Option<[f64; 4]> {
    task.pointer("/area/value/bbox").and_then(bbox4)
}

fn overlaps(a: [f64; 4], b: [f64; 4]) -> bool {
    !(b[2] < a[0] || b[0] > a[2] || b[3] < a[1] || b[1] > a[3])
}

fn contains(outer: [f64; 4], inner: [f64; 4]) -> bool {
    outer[0] <= inner[0] + 1e-6 && outer[1] <= inner[1] + 1e-6 && outer[2] >= inner[2] - 1e-6 && outer[3] >= inner[3] - 1e-6
}

fn card_bbox(card: &Value) -> Option<[f64; 4]> {
    card.pointer("/discoverable/coverage/bbox").and_then(bbox4)
}

fn card_binding_protocol(card: &Value) -> &str {
    card.pointer("/invocable/binding/protocol").and_then(Value::as_str).unwrap_or("")
}

fn card_first_output(card: &Value) -> Option<&Value> {
    card.get("invocable")?.get("outputs")?.as_array()?.first()
}

/// A data card that can be read for `semantic`, ranked like the TypeScript
/// source ranking: open data first, data whose coverage contains the area, and
/// more local coverage over a partial layer.
fn pick_data_card<'a>(cards: &'a [Value], semantic: &str, area: Option<[f64; 4]>) -> Option<&'a Value> {
    let mut best: Option<(&Value, i32)> = None;
    for card in cards {
        if card.get("type").and_then(Value::as_str) != Some("data") {
            continue;
        }
        let source = card.get("source").and_then(Value::as_str).unwrap_or("");
        let status = card.get("status").and_then(Value::as_str).unwrap_or("");
        if status != "public" && source != "local" {
            continue;
        }
        if card_binding_protocol(card) != "geomcp" {
            continue;
        }
        // A live source that refuses requests this large cannot serve the area
        // (OSM's hospital query is capped at 150 square degrees; the DR Congo is
        // larger, which is why that request has to be refused honestly).
        if let (Some(max_area), Some(area)) = (
            card.pointer("/invocable/maxAreaDeg2").and_then(Value::as_f64),
            area,
        ) {
            let deg2 = (area[2] - area[0]) * (area[3] - area[1]);
            if deg2 > max_area {
                continue;
            }
        }
        let Some(out) = card_first_output(card) else { continue };
        if out.get("semantic").and_then(Value::as_str) != Some(semantic) {
            continue;
        }
        let mut score = 0i32;
        if card.pointer("/invocable/auth").and_then(Value::as_str) == Some("public") {
            score += 8;
        }
        if source == "local" {
            score += 1;
        }
        if let Some(bbox) = card_bbox(card) {
            if let Some(area) = area {
                if !overlaps(bbox, area) {
                    continue;
                }
                score += if contains(bbox, area) { 6 } else { 2 };
            }
        } else if area.is_some() {
            score += 1;
        }
        if card.pointer("/discoverable/provider/node").and_then(Value::as_str) == Some("ggpg") {
            score += 1;
        }
        if best.as_ref().map(|(_, s)| score > *s).unwrap_or(true) {
            best = Some((card, score));
        }
    }
    best.map(|(card, _)| card)
}

fn zone_card_id(cards: &[Value], task: &Value) -> Option<String> {
    let group_by = task
        .pointer("/outputs/value/0/groupBy")
        .and_then(Value::as_str)
        .unwrap_or("admin.boundary");
    // "admin.boundary" without a level: prefer the study area's own district
    // layer when the task lies inside it (the GGPG ADM2 layer has no China
    // features, so a generic level 2 would make the plan unrunnable there).
    if group_by == "admin.boundary" {
        let local = cards.iter().find(|c| c.get("id").and_then(Value::as_str) == Some("gc:data/admin-districts"));
        if let (Some(area), Some(local)) = (task_bbox(task), local) {
            if card_bbox(local).map(|bbox| overlaps(bbox, area)).unwrap_or(false) {
                return Some("gc:data/admin-districts".to_string());
            }
        }
    }
    let level = group_by
        .rsplit('.')
        .next()
        .and_then(|last| last.strip_prefix('l'))
        .and_then(|n| n.parse::<u32>().ok())
        .unwrap_or(2);
    // Level 1 has no gb-adm1 in the catalogue: provinces/states come from the
    // Natural Earth admin1 layer. The OCHA COD layers are DRC-specific; they
    // are only a fallback after the global layer for the level.
    let candidates: Vec<String> = match level {
        0 => vec!["gc:data/ggpg.gb-adm0".into(), "gc:data/ggpg.ne-countries".into()],
        1 => vec!["gc:data/ggpg.ne-admin1".into(), "gc:data/ggpg.cod-adm1".into()],
        2 => vec!["gc:data/ggpg.gb-adm2".into(), "gc:data/ggpg.cod-adm2".into()],
        3 => vec![
            "gc:data/ggpg.gb-adm3".into(),
            "gc:data/ggpg.cod-adm3".into(),
            "gc:data/admin-districts".into(),
        ],
        4 => vec!["gc:data/ggpg.gb-adm4".into(), "gc:data/ggpg.cod-adm4".into()],
        _ => vec![format!("gc:data/ggpg.gb-adm{level}")],
    };
    for id in candidates {
        if cards.iter().any(|c| c.get("id").and_then(Value::as_str) == Some(id.as_str())) {
            return Some(id);
        }
    }
    None
}

struct Chain {
    cards: Vec<Value>,
    steps: Vec<Value>,
    groups: Vec<Value>,
    fallbacks: Vec<Value>,
    n: usize,
}

impl Chain {
    fn new(cards: &[Value]) -> Self {
        Self { cards: cards.to_vec(), steps: Vec::new(), groups: Vec::new(), fallbacks: Vec::new(), n: 0 }
    }

    fn card(&self, id: &str) -> Option<&Value> {
        self.cards.iter().find(|c| c.get("id").and_then(Value::as_str) == Some(id))
    }

    fn add(&mut self, card_id: &str, inputs: Map<String, Value>, params: Map<String, Value>) -> Option<String> {
        let card = self.card(card_id)?.clone();
        self.n += 1;
        let id = format!("s{}", self.n);
        let mut all = default_params(&card);
        for (k, v) in params {
            all.insert(k, v);
        }
        let port = outputs_of(&card)
            .first()
            .and_then(|p| p.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("output")
            .to_string();
        self.steps.push(json!({
            "id": id,
            "cardId": card_id,
            "inputs": Value::Object(inputs),
            "params": Value::Object(all),
            "title": card.get("discoverable").and_then(|d| d.get("name")).and_then(|n| n.get("en")),
            "rationale": format!("{card_id} produces this step's output."),
        }));
        Some(format!("step:{id}.{port}"))
    }

    fn add_map_and_note(&mut self, table_ref: &str) -> Option<()> {
        self.add(
            "gc:operator/choropleth",
            Map::from_iter([("features".to_string(), json!(table_ref))]),
            Map::new(),
        )?;
        self.add(
            "gc:skill/uncertainty-note",
            Map::from_iter([("result".to_string(), json!(table_ref))]),
            Map::new(),
        )?;
        Some(())
    }
}

fn card_ref(card_id: &str, period: Option<&str>) -> String {
    match period {
        Some(period) if !period.is_empty() => format!("card:{card_id}@{period}"),
        _ => format!("card:{card_id}"),
    }
}

fn aggregate_card_ref(
    chain: &mut Chain,
    card_id: &str,
    semantic: &str,
    zones: Option<&str>,
    period: Option<&str>,
) -> Option<String> {
    let card = chain.card(card_id)?;
    let out = card_first_output(card)?;
    let kind = out.get("kind").and_then(Value::as_str).unwrap_or("");
    let geometry = out.get("geometry").and_then(Value::as_str).unwrap_or("");
    let value_kind = out.get("valueKind").and_then(Value::as_str).unwrap_or("");
    let _ = semantic;
    if kind == "raster" {
        let operators = if value_kind == "count" {
            ["gc:operator/zonal-stats", "gc:operator/zonal-mean"]
        } else {
            ["gc:operator/zonal-mean", "gc:operator/zonal-stats"]
        };
        let zones = zones?;
        for op in operators {
            let mut inputs = Map::new();
            inputs.insert("values".into(), json!(card_ref(card_id, period)));
            inputs.insert("zones".into(), json!(format!("card:{zones}")));
            if let Some(reference) = chain.add(op, inputs, Map::new()) {
                return Some(reference);
            }
        }
        None
    } else if kind == "vector" && geometry == "point" {
        let zones = zones?;
        let mut inputs = Map::new();
        inputs.insert("points".into(), json!(card_ref(card_id, period)));
        inputs.insert("zones".into(), json!(format!("card:{zones}")));
        chain.add("gc:operator/point-count", inputs, Map::new())
    } else {
        Some(card_ref(card_id, period))
    }
}

/// One zone-level criterion of a composite (or a single indicator's value).
fn produce_criterion(
    chain: &mut Chain,
    criterion: &Value,
    task: &Value,
) -> Option<String> {
    let semantic = criterion.get("semantic").and_then(Value::as_str)?;
    let area = task_bbox(task);
    let zones = zone_card_id(&chain.cards, task);
    if semantic == "accessibility.population_coverage" {
        let zones = zones?;
        let minutes = task
            .pointer("/params/value/minutes")
            .and_then(Value::as_u64)
            .unwrap_or(10);
        let mut inputs = Map::new();
        inputs.insert("stops".into(), json!("card:gc:data/osm-bus-stops"));
        inputs.insert("network".into(), json!("card:gc:data/osm-walk-network"));
        let service_area = chain.add("gc:operator/walk-service-area", inputs, Map::from_iter([("minutes".to_string(), json!(minutes))]))?;
        let population_card = pick_data_card(&chain.cards, "population.count", area)?;
        let population_id = population_card.get("id").and_then(Value::as_str)?.to_string();
        let mut inputs = Map::new();
        inputs.insert("service_area".into(), json!(service_area));
        inputs.insert("population".into(), json!(format!("card:{population_id}")));
        inputs.insert("zones".into(), json!(format!("card:{zones}")));
        return chain.add("gc:operator/coverage-ratio", inputs, Map::new());
    }
    if semantic == "population.density" {
        let zones = zones?;
        let population_card = pick_data_card(&chain.cards, "population.count", area)?;
        let population_id = population_card.get("id").and_then(Value::as_str)?.to_string();
        let mut inputs = Map::new();
        inputs.insert("values".into(), json!(format!("card:{population_id}")));
        inputs.insert("zones".into(), json!(format!("card:{zones}")));
        return chain.add("gc:operator/zonal-density", inputs, Map::new());
    }
    let id = pick_data_card(&chain.cards, semantic, area)
        .and_then(|c| c.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string)?;
    aggregate_card_ref(chain, &id, semantic, zones.as_deref(), None)
}

fn selected_top(task: &Value) -> Option<(String, u64)> {
    let select = task.get("composite")?.get("value")?.get("select")?;
    let rule = select.get("rule").and_then(Value::as_str)?.to_string();
    let value = select.get("value").and_then(Value::as_u64)?;
    Some((rule, value))
}

/// The table a change criterion produces: both periods read from the same data
/// card (pinned to each period), aggregated to the zones, then compared by
/// zone-change. The caller adds the map/note or feeds it to zone-score.
fn change_table_ref(chain: &mut Chain, task: &Value, criterion: &Value) -> Option<String> {
    let semantic = criterion.get("semantic").and_then(Value::as_str)?;
    let change = criterion.get("change")?.clone();
    let from = change.get("from").and_then(Value::as_str)?;
    let to = change.get("to").and_then(Value::as_str)?;
    let mode = change.get("mode").and_then(Value::as_str).unwrap_or("percent");
    let area = task_bbox(task);
    let card = pick_data_card(&chain.cards, semantic, area)?.clone();
    let id = card.get("id").and_then(Value::as_str)?.to_string();
    let zones = zone_card_id(&chain.cards, task);
    let before = aggregate_card_ref(chain, &id, semantic, zones.as_deref(), Some(from))?;
    let after = aggregate_card_ref(chain, &id, semantic, zones.as_deref(), Some(to))?;
    let mut params = Map::new();
    params.insert("mode".into(), json!(mode));
    params.insert("from".into(), json!(from));
    params.insert("to".into(), json!(to));
    if let (Ok(a), Ok(b)) = (from.parse::<i64>(), to.parse::<i64>()) {
        if b > a {
            params.insert("years".into(), json!(b - a));
        }
    }
    let mut inputs = Map::new();
    inputs.insert("before".into(), json!(before));
    inputs.insert("after".into(), json!(after));
    chain.add("gc:operator/zone-change", inputs, params)
}

/// A trend: one zone statistic over every period, then a line fitted per zone by
/// zone-trend. The periods become a loop group (`@each`), matching the TypeScript
/// plan shape so the runner/benchmark can expand it.
fn trend_chain(chain: &mut Chain, task: &Value, semantic: &str, change: &Value) -> Option<()> {
    let from = change.get("from").and_then(Value::as_str)?;
    let to = change.get("to").and_then(Value::as_str).unwrap_or("latest");
    let from_year: i32 = from.parse().ok()?;
    let area = task_bbox(task);
    let card = pick_data_card(&chain.cards, semantic, area)?.clone();
    let card_id = card.get("id").and_then(Value::as_str)?.to_string();
    let end_year: i32 = if to == "latest" {
        card.pointer("/discoverable/coverage/temporal/end")
            .and_then(Value::as_str)
            .and_then(|d| d.get(0..4))
            .and_then(|y| y.parse().ok())
            .unwrap_or_else(|| chrono::Utc::now().year())
    } else {
        to.parse().ok()?
    };
    let every = change.get("every").and_then(Value::as_u64).unwrap_or(1).max(1) as i32;
    let mut years: Vec<i64> = Vec::new();
    let mut y = from_year;
    while y <= end_year {
        years.push(y as i64);
        y += every;
    }
    if y - every != end_year {
        years.push(end_year as i64);
    }
    if years.len() < 3 {
        return None;
    }
    let zones = zone_card_id(&chain.cards, task);
    // The aggregation step reads the card once per period.
    let out = card_first_output(&card)?;
    let kind = out.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind != "raster" && !(kind == "vector" && out.get("geometry").and_then(Value::as_str) == Some("point")) {
        return None;
    }
    let agg = aggregate_card_ref(chain, &card_id, semantic, zones.as_deref(), Some("each"))?;
    let step_id = agg.strip_prefix("step:")?.split('.').next()?.to_string();
    chain.groups.push(json!({
        "id": format!("g{}", chain.groups.len() + 1),
        "steps": [step_id],
        "over": "period",
        "values": years,
    }));
    let series = format!("{agg}[]");
    let mut inputs = Map::new();
    inputs.insert("series".into(), json!(series));
    let mut params = Map::new();
    params.insert("mode".into(), json!("percent_per_year"));
    params.insert("labels".into(), json!(years.iter().map(|y| y.to_string()).collect::<Vec<_>>().join(",")));
    let table_ref = chain.add("gc:operator/zone-trend", inputs, params)?;
    chain.add_map_and_note(&table_ref)
}

fn composite_chain(chain: &mut Chain, task: &Value) -> Option<()> {
    let comp = task.get("composite")?.get("value")?.clone();
    let method = comp.get("method").and_then(Value::as_str)?;
    let criteria = comp.get("criteria").and_then(Value::as_array)?.clone();
    match method {
        "change" => {
            if criteria.len() != 1 {
                return None;
            }
            let criterion = criteria.first()?;
            let semantic = criterion.get("semantic").and_then(Value::as_str)?;
            let change = criterion.get("change")?.clone();
            if change.get("mode").and_then(Value::as_str) == Some("trend") {
                return trend_chain(chain, task, semantic, &change);
            }
            let table_ref = change_table_ref(chain, task, criterion)?;
            chain.add_map_and_note(&table_ref)
        }
        "ratio" => {
            if criteria.len() < 2 {
                return None;
            }
            let numerator = produce_criterion(chain, criteria.first()?, task)?;
            let denominator = produce_criterion(chain, criteria.get(1)?, task)?;
            let scale = comp.get("scale").and_then(Value::as_u64).unwrap_or(1);
            let mut inputs = Map::new();
            inputs.insert("numerator".into(), json!(numerator));
            inputs.insert("denominator".into(), json!(denominator));
            let mut params = Map::new();
            params.insert("scale".into(), json!(scale));
            let table_ref = chain.add("gc:operator/zone-ratio", inputs, params)?;
            chain.add_map_and_note(&table_ref)
        }
        "weighted_sum" => {
            if criteria.len() < 2 {
                return None;
            }
            let mut refs = Vec::new();
            for criterion in &criteria {
                let reference = if criterion.get("change").is_some() {
                    change_table_ref(chain, task, criterion)?
                } else {
                    produce_criterion(chain, criterion, task)?
                };
                refs.push(reference);
            }
            let mut inputs = Map::new();
            for (i, reference) in refs.iter().enumerate() {
                inputs.insert(format!("c{}", i + 1), json!(reference));
            }
            let directions: Vec<String> = criteria.iter().map(|c| c.get("direction").and_then(Value::as_str).unwrap_or("high").to_string()).collect();
            let weights: Vec<String> = criteria.iter().map(|c| c.get("weight").and_then(Value::as_u64).unwrap_or(1).to_string()).collect();
            let labels: Vec<String> = criteria.iter().map(|c| c.get("label").and_then(|l| l.get("en")).and_then(Value::as_str).or_else(|| c.get("semantic").and_then(Value::as_str)).unwrap_or("criterion").to_string()).collect();
            let top = selected_top(task).map(|(_, n)| n).unwrap_or(0);
            let mut params = Map::new();
            params.insert("directions".into(), json!(directions.join(",")));
            params.insert("weights".into(), json!(weights.join(",")));
            params.insert("labels".into(), json!(labels.join("|")));
            params.insert("normalize".into(), json!("minmax"));
            params.insert("top".into(), json!(top));
            let mut table_ref = chain.add("gc:operator/zone-score", inputs, params)?;
            if let Some((rule, value)) = selected_top(task) {
                let mut inputs = Map::new();
                inputs.insert("zones".into(), json!(table_ref.clone()));
                let mut params = Map::new();
                params.insert("rule".into(), json!(rule));
                params.insert("value".into(), json!(value));
                table_ref = chain.add("gc:operator/zone-select", inputs, params)?;
            }
            chain.add_map_and_note(&table_ref)
        }
        _ => None,
    }
}

fn indicator_chain(chain: &mut Chain, task: &Value) -> Option<()> {
    let semantic = task.pointer("/outputs/value/0/semantic").and_then(Value::as_str)?;
    // The same producer rules as a composite criterion: density comes from the
    // count raster through zonal-density, transit coverage from its local chain,
    // and other indicators from their data card and zone statistic.
    let criterion = json!({
        "semantic": semantic,
        "goal": task.pointer("/goal/value").cloned().unwrap_or(Value::Null),
        "direction": "high",
    });
    let table_ref = produce_criterion(chain, &criterion, task)?;
    chain.add_map_and_note(&table_ref)
}

fn card_node(card: &Value) -> String {
    card.pointer("/invocable/binding/uri")
        .and_then(Value::as_str)
        .and_then(|uri| uri.strip_prefix("geomcp://"))
        .and_then(|rest| rest.split('/').next())
        .unwrap_or("")
        .to_string()
}

/// An open data card on another node that can stand in for `primary` when its
/// node fails: same semantic/kind and covering (or touching) the area.
fn alternative_card<'a>(
    cards: &'a [Value],
    primary_semantic: &str,
    primary: &Value,
    area: Option<[f64; 4]>,
) -> Option<&'a Value> {
    let primary_id = primary.get("id").and_then(Value::as_str)?;
    let node = card_node(primary);
    let out = card_first_output(primary)?;
    let kind = out.get("kind").and_then(Value::as_str).unwrap_or("");
    let geometry = out.get("geometry").and_then(Value::as_str).unwrap_or("");
    let value_kind = out.get("valueKind").and_then(Value::as_str).unwrap_or("");
    let mut best: Option<(&Value, i32)> = None;
    for card in cards {
        let id = card.get("id").and_then(Value::as_str).unwrap_or("");
        if id == primary_id || card.get("type").and_then(Value::as_str) != Some("data") {
            continue;
        }
        if card.pointer("/extensions/workspace").is_some() || card.pointer("/extensions/guest").is_some() {
            continue;
        }
        let status = card.get("status").and_then(Value::as_str).unwrap_or("");
        let source = card.get("source").and_then(Value::as_str).unwrap_or("");
        if status != "public" && source != "local" {
            continue;
        }
        if card.pointer("/invocable/auth").and_then(Value::as_str) != Some("public") {
            continue;
        }
        if card_node(card) == node || card_node(card).is_empty() {
            continue;
        }
        let Some(co) = card_first_output(card) else { continue };
        if co.get("semantic").and_then(Value::as_str) != Some(primary_semantic)
            || co.get("kind").and_then(Value::as_str).unwrap_or("") != kind
            || co.get("geometry").and_then(Value::as_str).unwrap_or("") != geometry
            || co.get("valueKind").and_then(Value::as_str).unwrap_or("") != value_kind
        {
            continue;
        }
        let mut score = 0i32;
        if source == "local" {
            score += 1;
        }
        if let Some(bbox) = card_bbox(card) {
            if let Some(area) = area {
                if !overlaps(bbox, area) {
                    continue;
                }
                score += if contains(bbox, area) { 5 } else { 2 };
            }
        }
        if best.as_ref().map(|(_, s)| score > *s).unwrap_or(true) {
            best = Some((card, score));
        }
    }
    best.map(|(card, _)| card)
}

/// A public data card that can replace `primary` at run time. Unlike the
/// plan-time fallback helper this may sit on the same node (but another node is
/// preferred), because a failed source is not necessarily a failed node.
fn alternative_card_any<'a>(
    cards: &'a [Value],
    primary_semantic: &str,
    primary: &Value,
    area: Option<[f64; 4]>,
    avoid: &[String],
) -> Option<&'a Value> {
    let primary_id = primary.get("id").and_then(Value::as_str)?;
    let node = card_node(primary);
    let out = card_first_output(primary)?;
    let kind = out.get("kind").and_then(Value::as_str).unwrap_or("");
    let geometry = out.get("geometry").and_then(Value::as_str).unwrap_or("");
    let value_kind = out.get("valueKind").and_then(Value::as_str).unwrap_or("");
    let mut best: Option<(&Value, i32)> = None;
    for card in cards {
        let id = card.get("id").and_then(Value::as_str).unwrap_or("");
        if id == primary_id || avoid.iter().any(|a| a == id) || card.get("type").and_then(Value::as_str) != Some("data") {
            continue;
        }
        if card.pointer("/extensions/workspace").is_some() || card.pointer("/extensions/guest").is_some() {
            continue;
        }
        let status = card.get("status").and_then(Value::as_str).unwrap_or("");
        let source = card.get("source").and_then(Value::as_str).unwrap_or("");
        if status != "public" && source != "local" {
            continue;
        }
        if card.pointer("/invocable/auth").and_then(Value::as_str) != Some("public") {
            continue;
        }
        let alt_node = card_node(card);
        if alt_node.is_empty() {
            continue;
        }
        let Some(co) = card_first_output(card) else { continue };
        if co.get("semantic").and_then(Value::as_str) != Some(primary_semantic)
            || co.get("kind").and_then(Value::as_str).unwrap_or("") != kind
            || co.get("geometry").and_then(Value::as_str).unwrap_or("") != geometry
            || co.get("valueKind").and_then(Value::as_str).unwrap_or("") != value_kind
        {
            continue;
        }
        let mut score = 0i32;
        // A different node is the strongest sign that a node-local failure can
        // be worked around; same-node alternatives may still be worth trying.
        if alt_node != node {
            score += 20;
        }
        if source == "local" {
            score += 1;
        }
        if let Some(bbox) = card_bbox(card) {
            if let Some(area) = area {
                if !overlaps(bbox, area) {
                    continue;
                }
                score += if contains(bbox, area) { 5 } else { 2 };
            }
        }
        if best.as_ref().map(|(_, s)| score > *s).unwrap_or(true) {
            best = Some((card, score));
        }
    }
    best.map(|(card, _)| card)
}

/// Build a runtime copy of `step` that reads another public source for its
/// non-period data-card inputs. Mirrors the TypeScript `alternativeStep()`:
/// a failed step (with no planned fallback, outside a loop) may be retried with
/// the closest compatible open source. Returns the cloned step with its
/// `runtimeReplan` metadata; the executor assigns a new id and checks it.
pub fn runtime_alternative_step(store: &Shared, step: &Value, task: &Value, avoid: &[String]) -> Option<Value> {
    let cards = cards_of(store);
    let area = task_bbox(task);
    let inputs = step.get("inputs")?.as_object()?;
    let mut swapped = inputs.clone();
    let mut swaps: Vec<Value> = Vec::new();
    for (port, reference) in inputs {
        let Some(raw) = reference.as_str() else { continue };
        let Some(rest) = raw.strip_prefix("card:") else { continue };
        if rest.contains('@') {
            continue;
        }
        let primary = cards.iter().find(|c| c.get("id").and_then(Value::as_str) == Some(rest))?;
        let semantic = card_first_output(primary).and_then(|o| o.get("semantic")).and_then(Value::as_str)?;
        if semantic.starts_with("admin.boundary") {
            continue;
        }
        let Some(alt) = alternative_card_any(&cards, semantic, primary, area, avoid) else { continue };
        let Some(alt_id) = alt.get("id").and_then(Value::as_str) else { continue };
        swapped.insert(port.clone(), json!(format!("card:{alt_id}")));
        swaps.push(json!({ "port": port, "from": rest, "to": alt_id, "semantic": semantic }));
    }
    if swaps.is_empty() {
        return None;
    }
    let mut copy = step.clone();
    copy["inputs"] = Value::Object(swapped);
    copy["runtimeReplan"] = json!({ "swaps": swaps });
    Some(copy)
}

/// Keep an alternative step ready for the first few operator steps whose data
/// card has another open source on a different node (the TypeScript planner's
/// fallbacks). Pinned/loop inputs are left alone.
fn add_fallbacks(chain: &mut Chain, task: &Value) {
    let area = task_bbox(task);
    let originals = chain.steps.clone();
    let loop_steps: Vec<String> = chain
        .groups
        .iter()
        .flat_map(|g| g.get("steps").and_then(Value::as_array).cloned().unwrap_or_default())
        .filter_map(|s| s.as_str().map(str::to_string))
        .collect();
    for step in originals {
        if chain.fallbacks.len() >= 3 {
            break;
        }
        let id = step.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        if loop_steps.iter().any(|s| s == &id) {
            continue;
        }
        let Some(inputs) = step.get("inputs").and_then(Value::as_object) else { continue };
        let mut swapped = inputs.clone();
        let mut swaps: Vec<(String, String)> = Vec::new();
        for (port, reference) in inputs {
            let Some(raw) = reference.as_str() else { continue };
            let Some(rest) = raw.strip_prefix("card:") else { continue };
            if rest.contains('@') {
                continue;
            }
            let Some(primary) = chain.card(rest).cloned() else { continue };
            let Some(semantic) = card_first_output(&primary).and_then(|o| o.get("semantic")).and_then(Value::as_str) else { continue };
            if semantic.starts_with("admin.boundary") {
                continue;
            }
            if let Some(alt) = alternative_card(&chain.cards, semantic, &primary, area) {
                if let Some(alt_id) = alt.get("id").and_then(Value::as_str) {
                    swapped.insert(port.clone(), json!(format!("card:{alt_id}")));
                    swaps.push((alt_id.to_string(), semantic.to_string()));
                }
            }
        }
        if swaps.is_empty() {
            continue;
        }
        chain.n += 1;
        let new_id = format!("s{}", chain.n);
        let mut copy = step.clone();
        copy["id"] = json!(new_id);
        copy["inputs"] = Value::Object(swapped);
        copy["title"] = json!(format!("{} (fallback)", step.get("title").and_then(Value::as_str).unwrap_or(&id)));
        copy["rationale"] = json!(format!("Ready if {id} fails: {}", swaps.iter().map(|(alt, _)| alt.as_str()).collect::<Vec<_>>().join(", ")));
        chain.steps.push(copy);
        chain.fallbacks.push(json!({
            "step": id,
            "use": new_id,
            "when": ["failed"],
            "note": swaps.iter().map(|(alt, sem)| format!("{alt} instead of the primary source for {sem}")).collect::<Vec<_>>().join("; "),
        }));
    }
}

/// Concepts in a composite task that no data source can produce for this area.
/// The caller returns them as `gaps` and leaves the plan empty — the honest
/// answer when the requested quantity cannot be read, not a plausible chain
/// over a different quantity.
fn missing_composite_criteria(store: &Shared, task: &Value, user: Option<&gh_core::User>) -> Vec<Value> {
    let Some(goal) = task.pointer("/goal/value").and_then(Value::as_str) else { return vec![] };
    if !goal.starts_with("composite.") {
        return vec![];
    }
    let Some(criteria) = task.pointer("/composite/value/criteria").and_then(Value::as_array) else { return vec![] };
    let cards = cards_for(store, user);
    let area = task_bbox(task);
    let mut gaps = Vec::new();
    for criterion in criteria {
        let Some(semantic) = criterion.get("semantic").and_then(Value::as_str) else { continue };
        let available = match semantic {
            "population.density" => pick_data_card(&cards, "population.count", area).is_some(),
            "accessibility.population_coverage" => {
                ["gc:data/osm-bus-stops", "gc:data/osm-walk-network"]
                    .iter()
                    .all(|id| cards.iter().any(|c| c.get("id").and_then(Value::as_str) == Some(id)))
            }
            _ => pick_data_card(&cards, semantic, area).is_some(),
        };
        if !available {
            gaps.push(json!({
                "semantic": semantic,
                "goal": criterion.get("goal"),
                "reason": format!("no readable data source covers this area for {semantic}"),
            }));
        }
    }
    gaps
}

/// A raster data source that can serve one of `semantics`, ranked over the
/// task area. Hazard data are often narrower concepts (flood extent is a kind
/// of hazard extent), so the caller can offer several meanings.
fn pick_raster_card<'a>(
    cards: &'a [Value],
    semantics: &[&str],
    area: Option<[f64; 4]>,
) -> Option<&'a Value> {
    let rasters: Vec<Value> = cards
        .iter()
        .filter(|card| {
            card_first_output(card)
                .and_then(|port| port.get("kind"))
                .and_then(Value::as_str)
                == Some("raster")
        })
        .cloned()
        .collect();
    for semantic in semantics {
        if let Some(found) = pick_data_card(&rasters, semantic, area) {
            let id = found.get("id").and_then(Value::as_str)?.to_string();
            return cards.iter().find(|card| card.get("id").and_then(Value::as_str) == Some(id.as_str()));
        }
    }
    None
}

/// The population raster for a flood overlay is chosen for the hazard's
/// coverage, not for the larger reporting area. The deliverable may be per
/// district all over Wuhan while the available flood mask is Central Wuhan;
/// aligning a Central Wuhan mask to a global population grid would be 98%
/// NoData. Among sources that cover the hazard, the smallest coverage (the
/// most local one) wins, so the mask is aligned to the local grid.
fn pick_population_for_hazard<'a>(
    cards: &'a [Value],
    hazard: &Value,
    area: Option<[f64; 4]>,
) -> Option<&'a Value> {
    let target = card_bbox(hazard).or(area);
    if let Some(target) = target {
        let mut best: Option<(&Value, f64)> = None;
        for card in cards {
            let Some(port) = card_first_output(card) else { continue };
            if port.get("kind").and_then(Value::as_str) != Some("raster")
                || port.get("semantic").and_then(Value::as_str) != Some("population.count")
            {
                continue;
            }
            let Some(bbox) = card_bbox(card) else { continue };
            if !contains(bbox, target) {
                continue;
            }
            if pick_data_card(std::slice::from_ref(card), "population.count", Some(target)).is_none() {
                continue;
            }
            let deg2 = (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]);
            if best.map(|(_, best_deg2)| deg2 < best_deg2).unwrap_or(true) {
                best = Some((card, deg2));
            }
        }
        if let Some((card, _)) = best {
            return Some(card);
        }
    }
    pick_raster_card(cards, &["population.count"], area)
}

/// Flood exposure: hazard mask → align to the population grid (a boolean mask
/// becomes the share of each population cell) → exposure overlay → zonal
/// statistics → map and uncertainty note.
///
/// This is the shape the TypeScript contract planner produces and its validator
/// repair turns a boolean mask into `method: fraction`. Returning an honest
/// missing-resource result here avoids a plan whose overlay has an unconnected
/// `hazard` input.
fn flood_chain(chain: &mut Chain, task: &Value) -> Result<Vec<String>, &'static str> {
    let mut assumptions: Vec<String> = Vec::new();
    let area = task_bbox(task);
    let hazard = pick_raster_card(&chain.cards, &["hazard.extent", "flood.extent"], area)
        .ok_or("hazard.extent")?
        .clone();
    let hazard_id = hazard.get("id").and_then(Value::as_str).ok_or("hazard.extent")?.to_string();
    let population = pick_population_for_hazard(&chain.cards, &hazard, area)
        .ok_or("population.count")?
        .clone();
    let population_id = population
        .get("id")
        .and_then(Value::as_str)
        .ok_or("population.count")?
        .to_string();
    // Population is not the event period (the flood is July 2026, WorldPop ends
    // in 2020). Pin the read to the source's latest instead of asking the node
    // for 2026 population cells it cannot supply; the uncertainty note carries
    // the age difference.
    let population_ref = format!("card:{population_id}@latest");
    let zones = zone_card_id(&chain.cards, task).ok_or("admin.boundary")?;
    let method = match card_first_output(&hazard)
        .and_then(|port| port.get("valueKind"))
        .and_then(Value::as_str)
    {
        Some("boolean") => "fraction",
        Some("count") => "sum",
        _ => "bilinear",
    };
    let mut align_inputs = Map::new();
    align_inputs.insert("source".into(), json!(format!("card:{hazard_id}")));
    align_inputs.insert("reference".into(), json!(population_ref));
    let aligned = chain
        .add(
            "gc:operator/raster-align",
            align_inputs,
            Map::from_iter([("method".to_string(), json!(method))]),
        )
        .ok_or("gc:operator/raster-align")?;
    let mut overlay_inputs = Map::new();
    overlay_inputs.insert("hazard".into(), json!(aligned));
    overlay_inputs.insert("population".into(), json!(population_ref));
    let exposed = chain
        .add("gc:operator/exposure-overlay", overlay_inputs, Map::new())
        .ok_or("gc:operator/exposure-overlay")?;
    let mut stats_inputs = Map::new();
    stats_inputs.insert("values".into(), json!(exposed));
    stats_inputs.insert("zones".into(), json!(format!("card:{zones}")));
    let table = chain
        .add("gc:operator/zonal-stats", stats_inputs, Map::new())
        .ok_or("gc:operator/zonal-stats")?;
    chain.add_map_and_note(&table).ok_or("cartography.map")?;
    let task_end = task.pointer("/time/value/end").and_then(Value::as_str);
    let population_end = population
        .pointer("/discoverable/coverage/temporal/end")
        .and_then(Value::as_str);
    if let (Some(task_end), Some(population_end)) = (task_end, population_end) {
        if population_end < task_end {
            assumptions.push(format!(
                "Population comes from the latest available WorldPop coverage (through {population_end}), not the flood event period."
            ));
        }
    }
    if let (Some(area), Some(covered)) = (area, card_bbox(&hazard)) {
        if !contains(covered, area) {
            assumptions.push(
                "The available flood mask covers only part of the requested area; districts outside its coverage have no flood cells.".into(),
            );
        }
    }
    Ok(assumptions)
}

fn specialized_plan(store: &Shared, task: &Value, user: Option<&gh_core::User>) -> Option<Value> {
    let goal = task.pointer("/goal/value").and_then(Value::as_str)?;
    let flood = goal == "flood.exposure";
    if !(flood || goal.starts_with("indicator.") || goal.starts_with("composite.") || goal.starts_with("kg:")) {
        return None;
    }
    // Only the product shapes this planner can finish; others keep the old builder.
    let outputs = task.pointer("/outputs/value")?.as_array()?.clone();
    if outputs.len() < 2 {
        return None;
    }
    let rest: Vec<&str> = outputs.iter().skip(1).filter_map(|o| o.get("semantic").and_then(Value::as_str)).collect();
    if !(rest.contains(&"cartography.map") && rest.contains(&"report.uncertainty")) {
        return None;
    }
    let cards = cards_for(store, user);
    let mut chain = Chain::new(&cards);
    let mut assumptions: Vec<String> = Vec::new();
    if flood {
        match flood_chain(&mut chain, task) {
            Ok(notes) => assumptions = notes,
            Err(semantic) => return Some(json!({
                "status": "failed",
                "planner": "template",
                "plan": null,
                "report": {
                    "ok": false,
                    "issues": [{
                        "code": "MISSING_RESOURCE",
                        "severity": "error",
                        "message": format!("No readable source covers this area for {semantic}."),
                    }],
                },
                "attempts": [{ "n": 1, "origin": "template", "ok": false }],
                "questions": [],
                "gaps": [{
                    "semantic": semantic,
                    "goal": goal,
                    "reason": format!("no readable data source covers this area for {semantic}"),
                }],
            })),
        }
    } else if goal.starts_with("composite.") {
        composite_chain(&mut chain, task)?;
    } else {
        indicator_chain(&mut chain, task)?;
    }
    // Flood fallbacks would need their own grid alignment. The reference drops
    // fallbacks that fail validation; keeping the primary chain is safer.
    if !flood {
        add_fallbacks(&mut chain, task);
    }
    let mut plan = json!({
        "id": gh_core::new_id("plan"),
        "taskId": task.get("id"),
        "origin": "template",
        "attempt": 1,
        "steps": chain.steps,
        "assumptions": assumptions,
    });
    if !chain.groups.is_empty() {
        plan["groups"] = json!(chain.groups);
    }
    if !chain.fallbacks.is_empty() {
        plan["fallbacks"] = json!(chain.fallbacks);
    }
    let report = crate::validator::validate_plan(store, &plan, Some(task));
    let ok = report.get("ok").and_then(Value::as_bool).unwrap_or(false);
    Some(json!({
        "status": if ok { "planned" } else { "failed" },
        "planner": "template",
        "plan": plan,
        "report": report,
        "attempts": [{ "n": 1, "origin": "template", "ok": ok }],
        "questions": [],
    }))
}

/// `POST /api/plan`: turn a TaskSpec into steps over the catalogue.
pub fn plan_task(store: &Shared, task: &Value, user: Option<&gh_core::User>) -> Value {
    let planner = "template";
    let gaps = task_gaps(task);
    if !gaps.is_empty() {
        return json!({
            "status": "needs_input",
            "planner": planner,
            "plan": null,
            "report": null,
            "attempts": [],
            "questions": gaps,
        });
    }

    if let Some(view) = specialized_plan(store, task, user) {
        return view;
    }
    let gaps = missing_composite_criteria(store, task, user);
    if !gaps.is_empty() {
        return json!({
            "status": "failed",
            "planner": "template",
            "plan": null,
            "report": {
                "ok": false,
                "issues": gaps.iter().map(|g| json!({
                    "code": "MISSING_RESOURCE",
                    "severity": "error",
                    "message": g.get("reason").cloned().unwrap_or(Value::Null),
                })).collect::<Vec<_>>(),
            },
            "attempts": [],
            "questions": [],
            "gaps": gaps,
        });
    }

    let cards = cards_for(store, user);
    let requirements: Vec<Value> = task
        .get("outputs")
        .and_then(|o| o.get("value"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if requirements.is_empty() {
        return json!({
            "status": "needs_input",
            "planner": planner,
            "plan": null,
            "report": null,
            "attempts": [],
            "questions": ["What should the result be?"],
        });
    }

    let mut steps: Vec<Value> = Vec::new();
    let mut issues: Vec<Value> = Vec::new();
    let mut previous: Option<(String, String)> = None;

    for (index, requirement) in requirements.iter().enumerate() {
        let semantic = requirement.get("semantic").and_then(Value::as_str).unwrap_or("");
        let step_id = format!("s{}", index + 1);
        let Some(card) = pick_producer(&cards, semantic, None) else {
            issues.push(json!({
                "code": "UNKNOWN_CARD",
                "severity": "error",
                "message": format!("No card in the catalogue produces {semantic}."),
            }));
            continue;
        };
        let card_id = card.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let mut inputs = Map::new();

        if let Some((prev_step, port)) = &previous {
            if let Some(port_needed) = inputs_of(card).first() {
                let name = port_needed.get("name").and_then(Value::as_str).unwrap_or("input");
                inputs.insert(name.to_string(), json!(format!("step:{prev_step}.{port}")));
            }
        } else {
            for port in inputs_of(card) {
                let Some(name) = port.get("name").and_then(Value::as_str) else { continue };
                let needed = semantic_of(port).unwrap_or("");
                // A wildcard input (the zones a value is grouped into) is bound by
                // the area, not by a card; leave it for the run step to fill.
                if needed == "*" || needed.is_empty() {
                    continue;
                }
                match pick_producer(&cards, needed, port.get("kind").and_then(Value::as_str)) {
                    Some(source) => {
                        let source_id =
                            source.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                        inputs.insert(name.to_string(), json!(format!("card:{source_id}")));
                    }
                    None => {}
                }
            }
        }

        let first_output = outputs_of(card)
            .first()
            .and_then(|p| p.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("output")
            .to_string();
        let mut step = json!({
            "id": step_id,
            "cardId": card_id,
            "title": card.get("discoverable").and_then(|d| d.get("name")).and_then(|n| n.get("en")),
            "inputs": Value::Object(inputs),
            "params": Value::Object(default_params(card)),
            "rationale": format!("Produces {semantic}."),
        });
        step["rationale"] = json!(format!("Produces {semantic}."));
        // Presentation steps (a map, a figure) do not become the source the next
        // step reads: the report and any further computation read the table.
        let first_kind = outputs_of(card)
            .first()
            .and_then(|p| p.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("table");
        let reads_table = first_kind != "document";
        steps.push(step);
        if reads_table || previous.is_none() {
            previous = Some((format!("s{}", index + 1), first_output));
        }
    }

    // An input the planned card declares but nothing connects is an error in the
    // report; the plan is still returned so the user sees how far it got.
    for step in &steps {
        let Some(card) = cards
            .iter()
            .find(|c| c.get("id").and_then(Value::as_str) == step.get("cardId").and_then(Value::as_str))
        else {
            continue;
        };
        let bound: Vec<String> = step
            .get("inputs")
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        for port in inputs_of(card) {
            let Some(name) = port.get("name").and_then(Value::as_str) else { continue };
            if port.get("required") == Some(&Value::Bool(false)) {
                continue;
            }
            if !bound.iter().any(|b| b == name) {
                issues.push(json!({
                    "code": "MISSING_INPUT",
                    "severity": "error",
                    "stepId": step.get("id"),
                    "input": name,
                    "message": format!("Required input \"{name}\" of step {} is not connected.",
                        step.get("id").and_then(Value::as_str).unwrap_or("?")),
                }));
            }
        }
    }

    let ok = issues
        .iter()
        .all(|issue| issue.get("severity").and_then(Value::as_str) != Some("error"));
    let plan = json!({
        "id": gh_core::new_id("plan"),
        "taskId": task.get("id"),
        "origin": "template",
        "attempt": 1,
        "steps": steps,
        "assumptions": [],
    });
    json!({
        "status": if ok { "planned" } else { "failed" },
        "planner": planner,
        "plan": plan,
        "report": { "ok": ok, "issues": issues },
        "attempts": [{ "n": 1, "origin": "template", "ok": ok }],
        "questions": [],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Shared {
        std::sync::Arc::new(crate::store::SharedState::new(
            gh_store::State::fresh(),
            std::path::PathBuf::from("/tmp/nonexistent-test-store.json"),
        ))
    }

    fn goal_with_acceptance(id: &str, checks: Vec<Value>) -> GoalSpec {
        GoalSpec {
            id: id.to_string(),
            indicator: true,
            time_blocking: false,
            needs_period: false,
            country_level: true,
            imagery: false,
            outputs: vec![json!({ "semantic": id, "form": "table", "groupBy": "admin.boundary.l0" })],
            acceptance: checks,
        }
    }

    fn data_card_for_replan(id: &str, node: &str, bbox: [f64; 4]) -> Value {
        json!({
            "id": id, "type": "data", "source": "third_party", "status": "public",
            "invocable": {
                "auth": "public",
                "binding": { "protocol": "geomcp", "uri": format!("geomcp://{node}/layer.get") },
                "outputs": [{ "name": "features", "semantic": "x.semantic", "kind": "vector", "geometry": "polygon" }],
            },
            "discoverable": { "coverage": { "bbox": bbox } },
        })
    }

    #[test]
    fn runtime_replanning_prefers_another_node_but_accepts_one_node() {
        let primary = data_card_for_replan("gc:data/p", "a", [0.0, 0.0, 10.0, 10.0]);
        let same_node = data_card_for_replan("gc:data/same", "a", [0.0, 0.0, 10.0, 10.0]);
        let other_node = data_card_for_replan("gc:data/other", "b", [0.0, 0.0, 10.0, 10.0]);
        let cards = vec![primary.clone(), same_node.clone(), other_node.clone()];
        let chosen = alternative_card_any(&cards, "x.semantic", &primary, None, &[]).unwrap();
        assert_eq!(chosen["id"], "gc:data/other");
        let chosen_same = alternative_card_any(&cards[..2], "x.semantic", &primary, None, &[]).unwrap();
        assert_eq!(chosen_same["id"], "gc:data/same");
        assert!(alternative_card_any(&cards[..2], "x.semantic", &primary, None, &["gc:data/same".to_string()]).is_none());
    }

    #[test]
    fn composite_acceptance_comes_from_the_method_and_criteria() {
        let criterion = |id: &str| Criterion {
            id: id.to_string(),
            goal: goal_with_acceptance(
                id,
                vec![
                    json!({ "id": "source", "text": { "en": "Official statistics", "zh-CN": "官方统计" }, "check": "read:data" }),
                    json!({ "id": "range", "text": { "en": "Range", "zh-CN": "范围" }, "check": "checks:range.plausible" }),
                    json!({ "id": "map", "text": { "en": "Map", "zh-CN": "地图" }, "check": "output:cartography.map" }),
                    json!({ "id": "note", "text": { "en": "Note", "zh-CN": "说明" }, "check": "output:report.uncertainty" }),
                ],
            ),
            direction: "high".into(),
            explicit: false,
            change: None,
        };
        let spec = CompositeSpec {
            method: "weighted_sum",
            criteria: vec![criterion("indicator.forest"), criterion("indicator.co2")],
            scale: None,
            select: None,
            trend: false,
        };
        let checks: Vec<String> = composite_acceptance(&spec, "analysis.composite_index")
            .iter()
            .filter_map(|a| a.get("check").and_then(Value::as_str).map(str::to_string))
            .collect();
        assert!(checks.contains(&"checks:join.complete".to_string()));
        assert!(checks.contains(&"checks:score.bounded".to_string()));
        assert!(checks.contains(&"read:data".to_string()));
        assert!(checks.contains(&"checks:range.plausible".to_string()));
        assert!(!checks.contains(&"checks:ratio.bounded".to_string()));
        let ids: Vec<String> = composite_acceptance(&spec, "analysis.composite_index")
            .iter()
            .filter_map(|a| a.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        assert!(ids.contains(&"c1.source".to_string()) && ids.contains(&"c2.source".to_string()));
        assert!(!ids.contains(&"c1.map".to_string()) && !ids.contains(&"c1.range".to_string()));
    }

    #[test]
    fn model_criteria_build_a_weighted_ranking() {
        let store = store();
        let task = composite_from_criteria(
            &store,
            "population and elevation in Kenya",
            &MapContext::default(),
            Some("en"),
            &[
                ("indicator.population".into(), "high".into()),
                ("indicator.elevation".into(), "low".into()),
            ],
        )
        .expect("two criteria");
        assert_eq!(task["goal"]["value"], "composite.score");
        let criteria = task["composite"]["value"]["criteria"].as_array().unwrap();
        assert_eq!(criteria.len(), 2);
        assert_eq!(criteria[0]["goal"], "indicator.population");
        assert_eq!(criteria[1]["direction"], "low");
    }

    #[test]
    fn a_model_chosen_goal_rebuilds_its_outputs() {
        let store = store();
        // The words alone would read a population count; the model chose land cover.
        let task = parse_task_rules_goal(&store, "population by province in Kenya", &MapContext::default(), Some("en"), "indicator.landcover");
        assert_eq!(task["goal"]["value"], "indicator.landcover");
        assert_eq!(task["outputs"]["value"][0]["semantic"], "landcover.share");
        assert!(task["acceptance"].as_array().unwrap().iter().any(|a| a["check"] == "checks:ratio.bounded"));
    }

    #[test]
    fn zone_level_words_follow_the_country() {
        let kenya = |q: &str| zone_level_for(q, Some("KEN"), Some(0), Some("country"));
        assert_eq!(kenya("population by county"), "admin.boundary.l1");
        assert_eq!(kenya("population by sub-county"), "admin.boundary.l2");
        assert_eq!(kenya("population by province"), "admin.boundary.l1");
        assert_eq!(zone_level_for("district", Some("CHN"), Some(2), Some("city")), "admin.boundary.l3");
        assert_eq!(zone_level_for("district", Some("KEN"), Some(2), Some("city")), "admin.boundary.l2");
        assert_eq!(zone_level_for("by prefecture", Some("JPN"), Some(0), Some("country")), "admin.boundary.l1");
        assert_eq!(zone_level_for("各州", Some("CHN"), Some(1), Some("province")), "admin.boundary.l3");
        assert_eq!(zone_level_for("by country", Some("BRA"), Some(0), Some("country")), "admin.boundary.l0");
    }

    #[test]
    fn a_resolved_place_moves_the_outputs_to_its_level() {
        let mut task = json!({
            "outputs": { "value": [
                { "semantic": "population.count", "form": "table", "groupBy": "admin.boundary.l3" },
                { "semantic": "cartography.map", "form": "map" }
            ] }
        });
        let place = json!({ "iso3": "KEN", "admin_level": 0, "kind": "country" });
        apply_place_zone_level(&mut task, "population by county", &place);
        assert_eq!(task["outputs"]["value"][0]["groupBy"], "admin.boundary.l1");
        assert_eq!(task["outputs"]["value"][1].get("groupBy"), None);

        let mut national = json!({
            "outputs": { "value": [{ "semantic": "x", "form": "table", "groupBy": "admin.boundary.l0" }] }
        });
        apply_place_zone_level(&mut national, "population by county", &place);
        assert_eq!(national["outputs"]["value"][0]["groupBy"], "admin.boundary.l0");
    }

    #[test]
    fn the_study_area_is_assumed_when_none_is_named() {
        let task = parse_task_rules(&store(), "How many people live in the flood zone?", &MapContext::default(), None);
        assert_eq!(task["area"]["status"], "assumption");
        assert_eq!(task["area"]["value"]["name"], "Central Wuhan");
        assert_eq!(task["lang"], "en");
    }

    #[test]
    fn a_named_wuhan_flood_defers_its_area_to_the_gazetteer() {
        let task = parse_task_rules(
            &store(),
            "2026 年 7 月武汉洪水中，各区县有多少人口暴露？",
            &MapContext::default(),
            None,
        );
        assert_eq!(task["goal"]["value"], "flood.exposure");
        assert_eq!(task["time"]["value"]["start"], "2026-07-01");
        assert_eq!(task["time"]["value"]["end"], "2026-07-31");
        // The parser must not make the central study-area box an explicit Wuhan
        // answer; the request handler fills named places from the gazetteer.
        assert_eq!(task["area"]["status"], "assumption", "{task}");
        assert_eq!(task["area"]["source"], "default", "{task}");
    }

    #[test]
    fn a_flood_exposure_plan_connects_and_aligns_its_hazard_mask() {
        let store = store();
        let mut task = parse_task_rules(
            &store,
            "2026 年 7 月武汉洪水中，各区县有多少人口暴露？",
            &MapContext::default(),
            None,
        );
        task["area"] = json!({
            "value": {
                "name": "武汉", "place": "osm:R3076268",
                "iso3": "CHN", "bbox": [113.6967, 29.9731, 115.0769, 31.3622]
            },
            "status": "assumption", "source": "gazetteer", "blocking": false
        });
        task["outputs"]["value"][0]["groupBy"] = json!("admin.boundary.l3");
        // The live peer supplies a global population card and a true Wuhan
        // district layer. The hazard's Central Wuhan coverage must still choose
        // the local 100 m population grid for alignment, while the reporting
        // zones are the true Wuhan ADM3 units.
        {
            let mut state = store.lock();
            state.cards.push(json!({
                "id": "gc:data/ggpg.worldpop-1km-2020", "type": "data",
                "source": "third_party", "status": "public",
                "discoverable": {
                    "coverage": { "bbox": [-180, -90, 180, 90] },
                    "provider": { "id": "worldpop", "node": "ggpg" }
                },
                "invocable": {
                    "binding": { "protocol": "geomcp", "uri": "geomcp://ggpg/worldpop" },
                    "outputs": [{
                        "name": "population", "kind": "raster",
                        "semantic": "population.count", "valueKind": "count",
                        "resolution": { "value": 1, "unit": "km" }
                    }]
                }
            }));
            state.cards.push(json!({
                "id": "gc:data/ggpg.gb-adm3", "type": "data",
                "source": "public", "status": "public",
                "discoverable": { "coverage": { "bbox": [-180, -90, 180, 90] } },
                "invocable": {
                    "binding": { "protocol": "geomcp", "uri": "geomcp://ggpg/adm3" },
                    "outputs": [{ "name": "zones", "kind": "vector", "semantic": "admin.boundary.l3" }]
                }
            }));
        }
        let view = plan_task(&store, &task, None);
        assert_eq!(view["status"], "planned", "{view}");
        let steps = view["plan"]["steps"].as_array().expect("steps");
        let cards: Vec<&str> = steps.iter().filter_map(|s| s["cardId"].as_str()).collect();
        assert_eq!(
            cards,
            vec![
                "gc:operator/raster-align",
                "gc:operator/exposure-overlay",
                "gc:operator/zonal-stats",
                "gc:operator/choropleth",
                "gc:skill/uncertainty-note"
            ],
            "{view}"
        );
        assert_eq!(steps[0]["inputs"]["source"], "card:gc:data/s1-flood-mask");
        assert_eq!(steps[0]["params"]["method"], "fraction");
        assert_eq!(steps[1]["inputs"]["hazard"], "step:s1.aligned");
        assert_eq!(steps[0]["inputs"]["reference"], "card:gc:data/worldpop-2020@latest");
        assert_eq!(steps[1]["inputs"]["population"], "card:gc:data/worldpop-2020@latest");
        assert_eq!(steps[2]["inputs"]["values"], "step:s2.exposed");
        assert_eq!(steps[2]["inputs"]["zones"], "card:gc:data/ggpg.gb-adm3");
        let notes: Vec<&str> = view["plan"]["assumptions"]
            .as_array()
            .expect("assumptions")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(notes.iter().any(|n| n.contains("latest available WorldPop")), "{view}");
        assert!(notes.iter().any(|n| n.contains("covers only part")), "{view}");
        assert!(view["report"]["issues"].as_array().expect("issues").is_empty(), "{view}");
    }

    #[test]
    fn a_generic_planner_reports_a_missing_required_input_once() {
        let store = store();
        let mut task = parse_task_rules(
            &store,
            "2026 年 7 月武汉洪水中，各区县有多少人口暴露？",
            &MapContext::default(),
            None,
        );
        // Force the older generic builder: the audit below its port-binding loop
        // must report the unconnected hazard exactly once.
        task["goal"]["value"] = json!("sandbox");
        let view = plan_task(&store, &task, None);
        let issues = view["report"]["issues"].as_array().expect("issues");
        let hazards = issues
            .iter()
            .filter(|issue| issue["code"] == "MISSING_INPUT" && issue["input"] == "hazard")
            .count();
        assert_eq!(hazards, 1, "{view}");
    }

    #[test]
    fn a_year_becomes_a_period_and_a_month_narrows_it() {
        let store = store();
        let year = parse_task_rules(&store, "population density in 2023", &MapContext::default(), None);
        assert_eq!(year["time"]["value"]["start"], "2023-01-01");
        assert_eq!(year["time"]["value"]["end"], "2023-12-31");

        let month = parse_task_rules(&store, "rainfall in July 2024", &MapContext::default(), None);
        assert_eq!(month["time"]["value"]["start"], "2024-07-01");
        assert_eq!(month["time"]["value"]["end"], "2024-07-31");
    }

    #[test]
    fn a_drawn_box_beats_text() {
        let map = MapContext { bbox: Some([1.0, 2.0, 3.0, 4.0]), selection: Some("drawn".into()), iso3: None };
        let task = parse_task_rules(&store(), "how many people", &map, None);
        assert_eq!(task["area"]["source"], "map");
        assert_eq!(task["area"]["value"]["bbox"], json!([1.0, 2.0, 3.0, 4.0]));
    }

    #[test]
    fn chinese_questions_are_answered_in_chinese() {
        let task = parse_task_rules(&store(), "武汉各区人口密度", &MapContext::default(), None);
        assert_eq!(task["lang"], "zh-CN");
        assert!(task["goal"]["value"].is_string() || task["goal"]["status"] == "missing");
    }

    #[test]
    fn an_unknown_question_asks_what_the_result_should_be() {
        let task = parse_task_rules(&store(), "hello there", &MapContext::default(), None);
        assert_eq!(task["goal"]["status"], "missing");
        assert_eq!(task["outputs"]["status"], "missing");
    }
}
