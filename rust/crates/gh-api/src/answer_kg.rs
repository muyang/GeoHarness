//! Answer-side GeoKG knowledge: peer-published case studies with their papers,
//! curated GIS methods/principles/pitfalls, and unreviewed discovery leads.
//!
//! The TypeScript server builds a full graph over cards, concepts, cases,
//! papers, GIS knowledge and candidates (`server/kg/graph.ts`) and retrieves a
//! subgraph. This module keeps the part answers need: direct lexical retrieval
//! over the same case/paper/knowledge/candidate sources, rendered into the
//! `answer.kg` shape the workbench already renders. It is intentionally
//! conservative: knowledge is only attached when the question matches it
//! clearly.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use serde_json::{json, Value};

use crate::store::Shared;

const STOP: &[&str] = &[
    "the", "of", "in", "and", "for", "to", "by", "with", "what", "how", "many", "are", "is", "show",
    "me", "a", "an", "on", "at", "per", "from", "which", "where", "do", "does", "can", "i", "you",
    "it", "this", "that", "be", "as", "or", "each", "all", "my", "we", "about", "there", "any",
    "some", "into", "than", "its", "their", "not", "one", "use", "used", "using", "data", "map",
    "measure", "compute", "calculate", "get", "find", "should", "would", "could", "need", "want",
    "way", "best", "good",
];

const ZONE_WORDS: &[&str] = &[
    "district", "districts", "county", "counties", "sub-county", "province", "provinces", "state",
    "states", "region", "regions", "zone", "zones", "ward", "wards", "city", "cities", "country",
    "countries", "municipality", "prefecture", "commune", "village", "villages", "admin", "level",
    "unit", "units",
];

/// A Chinese bigram spanning a function character ("区在", "在哪") matches by accident.
const CJK_FUNCTION: &str = "的在是哪里么吗呢了和与及或把被从按我你他它这那有怎样如何请给个各些";

fn is_cjk(ch: char) -> bool {
    matches!(ch, '\u{4e00}'..='\u{9fff}')
}

fn stem(word: &str) -> String {
    if word.len() > 4 && word.ends_with("ies") {
        format!("{}y", &word[..word.len() - 3])
    } else if word.len() > 3 && word.ends_with('s') && !word.ends_with("ss") {
        word[..word.len() - 1].to_string()
    } else {
        word.to_string()
    }
}

/// `terms()` from TypeScript's knowledge graph: English words (plus hyphen
/// parts, lightly stemmed) and Chinese character bigrams, without question and
/// generic zone words.
pub fn terms(text: &str) -> Vec<String> {
    let lower = text.to_lowercase();
    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut flush = |current: &mut String, tokens: &mut Vec<String>| {
        let word = current.trim_matches(|c: char| !c.is_ascii_alphanumeric()).to_string();
        current.clear();
        if word.len() > 1 {
            tokens.push(word);
        }
    };
    for ch in lower.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '\'' | '.' | '-') {
            current.push(ch);
        } else {
            flush(&mut current, &mut tokens);
        }
    }
    flush(&mut current, &mut tokens);

    let mut latin: Vec<String> = Vec::new();
    for mut word in tokens {
        if word.ends_with("'s") {
            word.truncate(word.len() - 2);
        }
        if word.len() <= 1 || STOP.contains(&word.as_str()) || ZONE_WORDS.contains(&word.as_str()) {
            continue;
        }
        latin.push(stem(&word));
    }
    let mut out = latin.clone();
    for word in latin.iter().filter(|w| w.contains('-')) {
        for part in word.split('-') {
            if part.len() > 1 && !STOP.contains(&part) {
                out.push(stem(part));
            }
        }
    }

    let chars: Vec<char> = lower.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if !is_cjk(chars[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < chars.len() && is_cjk(chars[i]) {
            i += 1;
        }
        let run = &chars[start..i];
        if run.len() <= 2 {
            let word: String = run.iter().collect();
            if !word.chars().any(|c| CJK_FUNCTION.contains(c)) {
                out.push(word);
            }
        } else {
            for pair in run.windows(2) {
                if pair.iter().any(|c| CJK_FUNCTION.contains(*c)) {
                    continue;
                }
                out.push(pair.iter().collect());
            }
        }
    }
    out
}

fn localized(value: &Value, zh: bool) -> Option<String> {
    if let Some(text) = value.as_str() {
        return Some(text.to_string());
    }
    let object = value.as_object()?;
    let key = if zh { "zh-CN" } else { "en" };
    object
        .get(key)
        .or_else(|| object.get("en"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn add_text(tf: &mut HashMap<String, f64>, text: &str, weight: f64) {
    if text.trim().is_empty() {
        return;
    }
    for term in terms(text) {
        *tf.entry(term).or_default() += weight;
    }
}

fn add_localized(tf: &mut HashMap<String, f64>, value: Option<&Value>, weight: f64) {
    let Some(value) = value else { return };
    if !value.is_object() {
        if let Some(text) = value.as_str() {
            add_text(tf, text, weight);
        }
        return;
    }
    for key in ["en", "zh-CN"] {
        if let Some(text) = value.get(key).and_then(Value::as_str) {
            add_text(tf, text, weight);
        }
    }
}

fn add_strings(tf: &mut HashMap<String, f64>, value: Option<&Value>, weight: f64) {
    if let Some(list) = value.and_then(Value::as_array) {
        for item in list {
            if let Some(text) = item.as_str() {
                add_text(tf, text, weight);
            }
        }
    }
}

fn normalized_id(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(|s| s.replace(['.', '_', '/', ':', '-'], " "))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Case,
    Gis,
    Candidate,
}

struct Doc {
    kind: Kind,
    index: usize,
    tf: HashMap<String, f64>,
    len: f64,
    labels: Vec<String>,
    cls: Option<String>,
    score: f64,
}

impl Doc {
    fn new(kind: Kind, index: usize, tf: HashMap<String, f64>, labels: Vec<String>, cls: Option<String>) -> Self {
        let len = tf.values().sum();
        Self { kind, index, tf, len, labels, cls, score: 0.0 }
    }
}

fn label_for_match(label: &str) -> String {
    let lower = label.trim().to_lowercase();
    if let Some(start) = lower.rfind(" (") {
        if lower.ends_with(')') {
            return lower[..start].trim().to_string();
        }
    }
    lower
}

fn labels_of(value: &Value, key: &str) -> Vec<String> {
    let Some(field) = value.get(key) else { return Vec::new() };
    ["en", "zh-CN"]
        .iter()
        .filter_map(|lang| field.get(*lang).and_then(Value::as_str))
        .map(str::to_string)
        .collect()
}

fn case_tf(case: &Value, papers: &HashMap<String, &Value>) -> HashMap<String, f64> {
    let mut tf = HashMap::new();
    add_localized(&mut tf, case.get("name"), 3.0);
    add_localized(&mut tf, case.get("summary"), 1.0);
    add_localized(&mut tf, case.get("example"), 2.0);
    add_localized(&mut tf, case.get("caveats"), 1.0);
    if let Some(steps) = case.get("steps").and_then(Value::as_array) {
        for step in steps {
            add_localized(&mut tf, Some(step), 1.0);
        }
    }
    for key in ["concept", "goal", "sdg"] {
        if let Some(text) = normalized_id(case, key) {
            add_text(&mut tf, &text, 2.0);
        }
    }
    add_strings(&mut tf, case.get("data"), 1.0);
    add_strings(&mut tf, case.get("operators"), 1.0);
    if let Some(list) = case.get("papers").and_then(Value::as_array) {
        for doi in list.iter().filter_map(Value::as_str) {
            if let Some(paper) = papers.get(&doi.to_lowercase()) {
                if let Some(title) = paper.get("title").and_then(Value::as_str) {
                    add_text(&mut tf, title, 1.0);
                }
            }
        }
    }
    tf
}

fn gis_tf(entry: &Value) -> HashMap<String, f64> {
    let mut tf = HashMap::new();
    add_localized(&mut tf, entry.get("label"), 3.0);
    add_localized(&mut tf, entry.get("text"), 1.0);
    add_strings(&mut tf, entry.get("keywords"), 2.0);
    for key in ["about", "operators"] {
        if let Some(list) = entry.get(key).and_then(Value::as_array) {
            for value in list {
                if let Some(text) = value.as_str() {
                    add_text(&mut tf, &text.replace(['.', '_', '/', ':', '-'], " "), 1.0);
                }
            }
        }
    }
    if let Some(id) = entry.get("id").and_then(Value::as_str) {
        add_text(&mut tf, &id.replace(['.', '_'], " "), 1.0);
    }
    if let Some(refs) = entry.get("refs").and_then(Value::as_array) {
        for reference in refs {
            if let Some(title) = reference.get("title").and_then(Value::as_str) {
                add_text(&mut tf, title, 1.0);
            }
            if let Some(doi) = reference.get("doi").and_then(Value::as_str) {
                add_text(&mut tf, doi, 1.0);
            }
        }
    }
    tf
}

fn candidate_tf(candidate: &Value) -> HashMap<String, f64> {
    let mut tf = HashMap::new();
    if let Some(title) = candidate.get("title").and_then(Value::as_str) {
        add_text(&mut tf, title, 3.0);
    }
    if let Some(theme) = candidate.get("theme").and_then(Value::as_str) {
        add_text(&mut tf, theme, 2.0);
    }
    add_strings(&mut tf, candidate.get("keywords"), 2.0);
    for key in ["id", "doi", "creators", "published"] {
        if let Some(text) = candidate.get(key).and_then(Value::as_str) {
            add_text(&mut tf, &text.replace(['.', '_', '/', ':', '-'], " "), 1.0);
        }
    }
    tf
}

fn candidate_ready(candidate: &Value) -> bool {
    candidate.get("status").and_then(Value::as_str) == Some("candidate")
}

fn case_operators(case: &Value) -> HashSet<String> {
    case.get("operators")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

fn gis_operators(entry: &Value) -> HashSet<String> {
    entry
        .get("operators")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

fn paper_output(doi: &str, papers: &HashMap<String, &Value>) -> Value {
    let mut out = json!({
        "doi": doi,
        "title": doi,
        "url": format!("https://doi.org/{doi}"),
    });
    if let Some(paper) = papers.get(&doi.to_lowercase()) {
        if let Some(title) = paper.get("title").and_then(Value::as_str) {
            out["title"] = json!(title);
        }
        if let Some(url) = paper.get("url").and_then(Value::as_str) {
            out["url"] = json!(url);
        }
        for key in ["authors", "year"] {
            if let Some(value) = paper.get(key) {
                if !value.is_null() {
                    out[key] = value.clone();
                }
            }
        }
    }
    out
}

fn paper_ref(p: &Value) -> String {
    let doi = p.get("doi").and_then(Value::as_str).unwrap_or("");
    let authors = p.get("authors").and_then(Value::as_str).unwrap_or("");
    let first = authors.split(',').next().unwrap_or("").trim();
    let et_al = if authors.contains(',') { " et al." } else { "" };
    let year = p.get("year").and_then(Value::as_u64).map(|y| y.to_string()).unwrap_or_default();
    format!("{first}{et_al} {year}, doi:{doi}").trim().to_string()
}

fn paper_cite(p: &Value, doi: &str) -> String {
    let authors = p.get("authors").and_then(Value::as_str).unwrap_or("");
    let first = authors.split(',').next().unwrap_or("").trim();
    let et_al = if authors.contains(',') { " et al." } else { "" };
    let year = p.get("year").and_then(Value::as_u64).map(|y| format!("({y}) ")).unwrap_or_default();
    let title = p.get("title").and_then(Value::as_str).unwrap_or(doi);
    let venue = p.get("venue").and_then(Value::as_str).map(|v| format!(", {v}")).unwrap_or_default();
    format!("{first}{et_al} {year}{title}{venue} — doi:{doi}").trim().to_string()
}

#[derive(Default)]
pub struct KnowledgeData {
    cases: Vec<Value>,
    papers: Vec<Value>,
    candidates: Vec<Value>,
    gis: Vec<Value>,
}

pub struct Enrichment {
    pub kg: Value,
    pub context: Vec<String>,
    /// Discovery lines for the model prompt; marked as unreviewed leads there.
    pub leads: Vec<String>,
    pub rules: String,
    pub follow_ups: Vec<String>,
}

fn cache_gis() -> Vec<Value> {
    static GIS: OnceLock<Vec<Value>> = OnceLock::new();
    GIS.get_or_init(|| {
        serde_json::from_str::<Vec<Value>>(include_str!("gis_knowledge.json")).unwrap_or_default()
    })
    .clone()
}

struct Seen {
    cases: HashSet<String>,
    papers: HashSet<String>,
    candidates: HashSet<String>,
}

impl Seen {
    fn new() -> Self {
        Self { cases: HashSet::new(), papers: HashSet::new(), candidates: HashSet::new() }
    }
}

impl KnowledgeData {
    pub fn load(store: &Shared) -> Self {
        let injected = {
            let guard = store.lock();
            guard.extra.get("peerKnowledge").cloned()
        };
        let mut seen = Seen::new();
        let mut data = Self::default();
        if let Some(value) = injected {
            data.merge_peer_value(&value, &mut seen);
        }
        let cache = crate::files::data_dir().join("cache");
        if let Ok(entries) = std::fs::read_dir(cache) {
            let mut paths: Vec<_> = entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .map(|name| name.ends_with("-knowledge.json"))
                        .unwrap_or(false)
                })
                .collect();
            paths.sort();
            for path in paths {
                if let Ok(bytes) = std::fs::read(path) {
                    if let Ok(value) = serde_json::from_slice::<Value>(&bytes) {
                        data.merge_peer_value(&value, &mut seen);
                    }
                }
            }
        }
        data.gis = cache_gis();
        data
    }

    fn merge_peer_value(&mut self, value: &Value, seen: &mut Seen) {
        if let Some(array) = value.as_array() {
            for item in array {
                self.merge_peer_value(item, seen);
            }
            return;
        }
        let Some(object) = value.as_object() else { return };
        if object.contains_key("cases") || object.contains_key("papers") || object.contains_key("candidates") {
            if let Some(cases) = value.get("cases").and_then(Value::as_array) {
                for case in cases {
                    let id = case.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    if !id.is_empty() && seen.cases.insert(id) {
                        self.cases.push(case.clone());
                    }
                }
            }
            if let Some(papers) = value.get("papers").and_then(Value::as_array) {
                for paper in papers {
                    let doi = paper
                        .get("doi")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_lowercase();
                    if !doi.is_empty() && seen.papers.insert(doi) {
                        self.papers.push(paper.clone());
                    }
                }
            }
            if let Some(datasets) = value
                .get("candidates")
                .and_then(|c| c.get("datasets"))
                .and_then(Value::as_array)
            {
                for candidate in datasets {
                    let id = candidate
                        .get("doi")
                        .and_then(Value::as_str)
                        .or_else(|| candidate.get("id").and_then(Value::as_str))
                        .unwrap_or("")
                        .to_lowercase();
                    if !id.is_empty() && seen.candidates.insert(id) {
                        self.candidates.push(candidate.clone());
                    }
                }
            }
        } else {
            for item in object.values() {
                if item.is_object() {
                    self.merge_peer_value(item, seen);
                }
            }
        }
    }

    pub fn retrieve(&self, utterance: &str, zh: bool) -> Option<Enrichment> {
        if utterance.trim().is_empty() {
            return None;
        }
        let mut query_terms: Vec<String> = terms(utterance);
        let mut seen = HashSet::new();
        query_terms.retain(|term| seen.insert(term.clone()));
        if query_terms.is_empty() {
            return None;
        }

        let mut papers: HashMap<String, &Value> = HashMap::new();
        for paper in &self.papers {
            if let Some(doi) = paper.get("doi").and_then(Value::as_str) {
                papers.entry(doi.to_lowercase()).or_insert(paper);
            }
        }

        let mut docs: Vec<Doc> = Vec::new();
        for (index, case) in self.cases.iter().enumerate() {
            let labels = labels_of(case, "name");
            docs.push(Doc::new(
                Kind::Case,
                index,
                case_tf(case, &papers),
                labels,
                None,
            ));
        }
        for (index, entry) in self.gis.iter().enumerate() {
            let labels = labels_of(entry, "label");
            docs.push(Doc::new(
                Kind::Gis,
                index,
                gis_tf(entry),
                labels,
                entry.get("cls").and_then(Value::as_str).map(str::to_string),
            ));
        }
        for (index, candidate) in self.candidates.iter().enumerate() {
            let labels = candidate
                .get("title")
                .and_then(Value::as_str)
                .map(|s| vec![s.to_string()])
                .unwrap_or_default();
            docs.push(Doc::new(
                Kind::Candidate,
                index,
                candidate_tf(candidate),
                labels,
                None,
            ));
        }
        if docs.is_empty() {
            return None;
        }

        let mut df: HashMap<String, usize> = HashMap::new();
        let mut total_len = 0.0f64;
        for doc in &docs {
            for term in doc.tf.keys() {
                *df.entry(term.clone()).or_default() += 1;
            }
            total_len += doc.len;
        }
        let n = docs.len() as f64;
        let avg = (total_len / n).max(1e-9);
        let lower_query = utterance.to_lowercase();

        for doc in docs.iter_mut() {
            let mut score = 0.0f64;
            let mut matched = 0usize;
            for term in &query_terms {
                let Some(f) = doc.tf.get(term).copied() else { continue };
                matched += 1;
                let doc_freq = *df.get(term).unwrap_or(&0) as f64;
                let idf = (1.0 + (n - doc_freq + 0.5) / (doc_freq + 0.5)).ln();
                score += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * doc.len / avg));
            }
            if score <= 0.0 {
                continue;
            }
            if query_terms.len() > 1 {
                score *= 0.4 + 0.6 * (matched as f64 / query_terms.len() as f64);
            }
            if doc.labels.iter().any(|label| {
                let label = label_for_match(label);
                label.chars().count() >= 4 && lower_query.contains(&label)
            }) {
                score *= 1.8;
            }
            if matches!(doc.kind, Kind::Case | Kind::Gis) {
                score *= 1.25;
            }
            doc.score = score;
        }

        let best = docs.iter().map(|doc| doc.score).fold(0.0f64, f64::max);
        if best <= 0.0 {
            return None;
        }
        for doc in docs.iter_mut() {
            doc.score /= best;
        }

        let mut case_docs: Vec<usize> = docs
            .iter()
            .enumerate()
            .filter(|(_, doc)| doc.kind == Kind::Case && doc.score >= 0.3f64.max(0.55))
            .map(|(index, _)| index)
            .collect();
        case_docs.sort_by(|a, b| docs[*b].score.partial_cmp(&docs[*a].score).unwrap_or(std::cmp::Ordering::Equal));
        case_docs.truncate(2);

        let mut knowledge_docs: Vec<usize> = docs
            .iter()
            .enumerate()
            .filter(|(_, doc)| doc.kind == Kind::Gis && doc.score >= 0.3f64.max(0.5))
            .map(|(index, _)| index)
            .collect();
        knowledge_docs.sort_by(|a, b| docs[*b].score.partial_cmp(&docs[*a].score).unwrap_or(std::cmp::Ordering::Equal));
        knowledge_docs.truncate(4);

        let mut discovered_docs: Vec<usize> = docs
            .iter()
            .enumerate()
            .filter(|(_, doc)| doc.kind == Kind::Candidate && doc.score >= 0.35f64.max(0.5))
            .map(|(index, _)| index)
            .collect();
        discovered_docs.sort_by(|a, b| {
            let ready_a = candidate_ready(&self.candidates[docs[*a].index]);
            let ready_b = candidate_ready(&self.candidates[docs[*b].index]);
            ready_b
                .cmp(&ready_a)
                .then_with(|| docs[*b].score.partial_cmp(&docs[*a].score).unwrap_or(std::cmp::Ordering::Equal))
        });
        discovered_docs.truncate(3);

        // A method asked about directly: show the published case that applies it.
        if case_docs.is_empty() {
            if let Some(knowledge_index) = knowledge_docs.first() {
                if docs[*knowledge_index].cls.as_deref() == Some("Method") {
                    let method = &self.gis[docs[*knowledge_index].index];
                    let operators = gis_operators(method);
                    let mut users: Vec<usize> = docs
                        .iter()
                        .enumerate()
                        .filter(|(_, doc)| {
                            doc.kind == Kind::Case
                                && case_operators(&self.cases[doc.index])
                                    .iter()
                                    .any(|op| operators.contains(op))
                        })
                        .map(|(index, _)| index)
                        .collect();
                    users.sort_by(|a, b| {
                        docs[*b].score.partial_cmp(&docs[*a].score).unwrap_or(std::cmp::Ordering::Equal)
                    });
                    if let Some(index) = users.first() {
                        case_docs.push(*index);
                    }
                }
            }
        }

        if case_docs.is_empty() && knowledge_docs.is_empty() && discovered_docs.is_empty() {
            return None;
        }

        let mut case_json: Vec<Value> = Vec::new();
        let mut case_paper_values: Vec<Vec<Value>> = Vec::new();
        let mut context: Vec<String> = Vec::new();
        let mut follow_ups: Vec<String> = Vec::new();
        for index in &case_docs {
            let case = &self.cases[docs[*index].index];
            let case_papers: Vec<Value> = case
                .get("papers")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(Value::as_str)
                        .map(|doi| paper_output(doi, &papers))
                        .collect()
                })
                .unwrap_or_default();
            let id = case.get("id").and_then(Value::as_str).unwrap_or("");
            let name = localized(case.get("name").unwrap_or(&Value::Null), zh)
                .unwrap_or_else(|| id.to_string());
            let summary = localized(case.get("summary").unwrap_or(&Value::Null), zh).unwrap_or_default();
            let mut view = json!({
                "id": format!("case:{id}"),
                "name": name,
                "summary": summary,
                "papers": case_papers,
            });
            if let Some(example) = case.get("example").and_then(|v| localized(v, zh)) {
                view["example"] = json!(example);
                if !follow_ups.contains(&example) {
                    follow_ups.push(example);
                }
            }
            case_json.push(view);

            let steps: Vec<String> = case
                .get("steps")
                .and_then(Value::as_array)
                .map(|steps| {
                    steps
                        .iter()
                        .enumerate()
                        .filter_map(|(i, step)| localized(step, zh).map(|s| format!("{}. {s}", i + 1)))
                        .collect()
                })
                .unwrap_or_default();
            let data: Vec<String> = case
                .get("data")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            let operators: Vec<String> = case
                .get("operators")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            let cites: Vec<String> = case_papers
                .iter()
                .map(|paper| {
                    let doi = paper.get("doi").and_then(Value::as_str).unwrap_or("");
                    papers
                        .get(&doi.to_lowercase())
                        .map(|source| paper_cite(source, doi))
                        .unwrap_or_else(|| format!("doi:{doi}"))
                })
                .collect();
            let caveat = case.get("caveats").and_then(|v| localized(v, zh));
            context.push(if zh {
                format!(
                    "案例研究「{}」：{} 步骤：{}{}{}{}{}",
                    name,
                    summary,
                    steps.join(" "),
                    if data.is_empty() { String::new() } else { format!(" 数据：{}。", data.join("; ")) },
                    if operators.is_empty() { String::new() } else { format!(" 算子：{}。", operators.join("; ")) },
                    if cites.is_empty() { String::new() } else { format!(" 文献：{}。", cites.join("; ")) },
                    caveat.map(|c| format!(" 注意：{c}")).unwrap_or_default()
                )
            } else {
                format!(
                    "Case study \"{}\": {} Steps: {}{}{}{}{}",
                    name,
                    summary,
                    steps.join(" "),
                    if data.is_empty() { String::new() } else { format!(" Data: {}.", data.join("; ")) },
                    if operators.is_empty() { String::new() } else { format!(" Operators: {}.", operators.join("; ")) },
                    if cites.is_empty() { String::new() } else { format!(" Papers: {}.", cites.join("; ")) },
                    caveat.map(|c| format!(" Caveat: {c}")).unwrap_or_default()
                )
            });
            case_paper_values.push(case_papers);
        }

        let mut knowledge_json: Vec<Value> = Vec::new();
        for index in &knowledge_docs {
            let entry = &self.gis[docs[*index].index];
            let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
            let cls = entry.get("cls").and_then(Value::as_str).unwrap_or("");
            let name = localized(entry.get("label").unwrap_or(&Value::Null), zh).unwrap_or_else(|| id.to_string());
            let text = localized(entry.get("text").unwrap_or(&Value::Null), zh).unwrap_or_default();
            knowledge_json.push(json!({
                "id": format!("gis:{id}"),
                "cls": cls,
                "name": name,
                "text": text,
            }));
            let kind = match (cls, zh) {
                ("Method", true) => "方法",
                ("Principle", true) => "原则",
                ("Pitfall", true) => "误区",
                (other, _) => other,
            };
            let refs: Vec<String> = entry
                .get("refs")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|r| {
                            let title = r.get("title").and_then(Value::as_str)?;
                            let doi = r.get("doi").and_then(Value::as_str);
                            Some(match doi {
                                Some(doi) => format!("{title}, doi:{doi}"),
                                None => title.to_string(),
                            })
                        })
                        .take(2)
                        .collect()
                })
                .unwrap_or_default();
            context.push(format!(
                "{kind} — {name}: {text}{}",
                if refs.is_empty() { String::new() } else { format!(" ({})", refs.join("; ")) }
            ));
        }

        let mut discovered_json: Vec<Value> = Vec::new();
        let mut leads: Vec<String> = Vec::new();
        for index in &discovered_docs {
            let candidate = &self.candidates[docs[*index].index];
            let doi = candidate
                .get("doi")
                .and_then(Value::as_str)
                .or_else(|| candidate.get("id").and_then(Value::as_str))
                .unwrap_or("");
            let title = candidate.get("title").and_then(Value::as_str).unwrap_or(doi);
            let paper_list: Vec<Value> = candidate
                .get("papers")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut view = json!({
                "id": format!("cand:{}", doi.to_lowercase()),
                "title": title,
                "papers": paper_list,
                "ready": candidate_ready(candidate),
                "reasons": candidate.get("reasons").cloned().unwrap_or(json!([])),
            });
            if let Some(url) = candidate.get("url").filter(|v| v.is_string()) {
                view["url"] = url.clone();
            }
            if let Some(licence) = candidate.get("licence").filter(|v| v.is_string()) {
                view["licence"] = licence.clone();
            }
            discovered_json.push(view);

            let licence = candidate.get("licence").and_then(Value::as_str);
            let first_doi = candidate
                .get("papers")
                .and_then(Value::as_array)
                .and_then(|list| list.first())
                .and_then(Value::as_str);
            let url = candidate.get("url").and_then(Value::as_str);
            leads.push(format!(
                "{}{}{}{}",
                title,
                licence.map(|l| format!(" [{l}]")).unwrap_or_default(),
                first_doi.map(|doi| format!(" — doi:{doi}")).unwrap_or_default(),
                url.map(|u| format!(" {u}")).unwrap_or_default()
            ));
        }

        let mut rules_lines: Vec<String> = Vec::new();
        for (i, case) in case_docs.iter().map(|i| &self.cases[docs[*i].index]).enumerate() {
            let name = localized(case.get("name").unwrap_or(&Value::Null), zh)
                .unwrap_or_else(|| case.get("id").and_then(Value::as_str).unwrap_or("").to_string());
            let summary = localized(case.get("summary").unwrap_or(&Value::Null), zh).unwrap_or_default();
            let refs: Vec<String> = case_paper_values
                .get(i)
                .into_iter()
                .flatten()
                .map(paper_ref)
                .collect();
            let refs = if refs.is_empty() { String::new() } else if zh { format!("（{}）", refs.join("; ")) } else { format!(" ({})", refs.join("; ")) };
            rules_lines.push(if zh {
                format!("已发表的案例方法「{name}」：{summary}{refs}")
            } else {
                format!("Published method — {name}: {summary}{refs}")
            });
        }
        let limit = if case_docs.is_empty() { 3 } else { 2 };
        for index in knowledge_docs.iter().take(limit) {
            let entry = &self.gis[docs[*index].index];
            let name = localized(entry.get("label").unwrap_or(&Value::Null), zh)
                .unwrap_or_else(|| entry.get("id").and_then(Value::as_str).unwrap_or("").to_string());
            let text = localized(entry.get("text").unwrap_or(&Value::Null), zh).unwrap_or_default();
            rules_lines.push(format!("{name}: {text}"));
        }
        if !discovered_json.is_empty() {
            rules_lines.push(if zh {
                "发现但尚未审核、尚未在平台提供的开放数据（仅供参考）：".to_string()
            } else {
                "Found by discovery, not yet reviewed and not on the platform (leads only):".to_string()
            });
            for line in &leads {
                rules_lines.push(format!("· {line}"));
            }
        }

        Some(Enrichment {
            kg: json!({
                "cases": case_json,
                "knowledge": knowledge_json,
                "discovered": discovered_json,
            }),
            context,
            leads,
            rules: rules_lines.join("\n"),
            follow_ups: follow_ups.into_iter().take(3).collect(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn l(en: &str, zh: &str) -> Value {
        json!({ "en": en, "zh-CN": zh })
    }

    fn sample() -> KnowledgeData {
        KnowledgeData {
            cases: vec![json!({
                "id": "rural-access-index",
                "name": l("Rural Access Index (SDG 9.1.1)", "农村道路可达性指数（SDG 9.1.1）"),
                "summary": l("Share of rural people within 2 km of an all-season road.", "全天候道路 2 公里内农村人口比例。"),
                "steps": [l("Gridded population", "格网人口"), l("Road buffer", "道路缓冲区")],
                "concept": "accessibility.rural_access",
                "goal": "indicator.rural_access",
                "papers": ["10.1596/1813-9450-7876"],
                "operators": ["gc:operator/access-share"],
                "example": l("Rural access index by county in Kenya", "肯尼亚各县农村道路可达性指数"),
                "caveats": l("Roads stand in for all-season roads.", "道路是全天候道路的替代。")
            })],
            papers: vec![json!({
                "doi": "10.1596/1813-9450-7876",
                "title": "New Rural Access Index",
                "authors": "Iimi A, Ahmed F",
                "year": 2016,
                "url": "https://doi.org/10.1596/1813-9450-7876"
            })],
            candidates: vec![json!({
                "id": "10.5281/zenodo.1",
                "doi": "10.5281/zenodo.1",
                "theme": "cropland",
                "title": "Global cropland extent fractions 2000-2022 at 250 m",
                "url": "https://doi.org/10.5281/zenodo.1",
                "licence": "cc-by-sa-4.0",
                "papers": [],
                "status": "needs-review",
                "reasons": ["no paper DOI documents it"]
            })],
            gis: vec![
                json!({
                    "id": "principle.counts_vs_density",
                    "cls": "Principle",
                    "label": l("Sum counts, never average them", "计数求和，不可平均"),
                    "text": l("Counts are added up over a zone; a density is the zone total divided by the zone area.", "计数在分区内求和；密度是分区总量除以分区面积。"),
                    "keywords": ["count", "density", "sum", "average", "aggregation"]
                }),
                json!({
                    "id": "method.rural_access_index",
                    "cls": "Method",
                    "label": l("Rural Access Index", "农村可达性指数"),
                    "text": l("Share of the rural population within 2 km of an all-season road.", "全天候道路 2 公里内农村人口比例。"),
                    "keywords": ["rural access index", "all-season road"],
                    "operators": ["gc:operator/access-share"],
                    "refs": [{ "title": "Iimi et al. (2016)", "doi": "10.1596/1813-9450-7876" }]
                }),
            ],
        }
    }

    #[test]
    fn a_case_question_cites_its_paper_and_example() {
        let result = sample().retrieve("How is the rural access index computed?", false).expect("knowledge");
        assert_eq!(result.kg["cases"][0]["id"], "case:rural-access-index");
        assert_eq!(result.kg["cases"][0]["papers"][0]["doi"], "10.1596/1813-9450-7876");
        assert!(result.kg["cases"][0]["papers"][0]["authors"].as_str().unwrap().contains("Iimi"));
        assert!(result.rules.contains("doi:10.1596/1813-9450-7876"), "{}", result.rules);
        assert!(result.follow_ups.iter().any(|q| q.contains("Kenya")));
        assert!(result.kg["knowledge"].as_array().unwrap().iter().any(|k| k["id"] == "gis:method.rural_access_index"));
    }

    #[test]
    fn a_mixed_question_retrieves_the_gis_principle() {
        let result = sample().retrieve("Should I average population counts by district?", false).expect("knowledge");
        assert!(
            result.kg["knowledge"].as_array().unwrap().iter().any(|k| k["id"] == "gis:principle.counts_vs_density"),
            "{}",
            result.kg
        );
    }

    #[test]
    fn discovery_is_a_lead_and_not_a_reviewed_source() {
        let result = sample().retrieve("Find data on global cropland extent", false).expect("knowledge");
        assert_eq!(result.kg["discovered"][0]["id"], "cand:10.5281/zenodo.1");
        assert_eq!(result.kg["discovered"][0]["ready"], false);
        assert!(result.rules.contains("leads only"), "{}", result.rules);
        assert!(result.leads[0].contains("Global cropland extent"));
        assert!(result.follow_ups.is_empty());
    }
}
