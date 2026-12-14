//! The catalogue every fresh deployment starts with.
//!
//! The data is *generated* from `server/seed.ts` (`npx tsx scripts/dump-seed.ts`)
//! rather than re-typed here: one definition of the catalogue, no drift. It is
//! embedded in the binary so a server started anywhere serves the same cards.

use std::sync::OnceLock;

use serde::Deserialize;
use serde_json::Value;

const SEED_JSON: &str = include_str!("../seed/seed.json");

#[derive(Debug, Clone, Deserialize)]
pub struct Seed {
    #[serde(rename = "studyArea", default)]
    pub study_area: Value,
    #[serde(default)]
    pub cards: Vec<Value>,
    #[serde(default)]
    pub concepts: Vec<Value>,
    #[serde(default)]
    pub nodes: Vec<Value>,
    #[serde(default)]
    pub geo: Value,
    /// The static goal templates (labels live in prose, so they are dumped).
    #[serde(default)]
    pub goals: Vec<Value>,
    /// The resource directory: tables and archives a data gap can point at.
    #[serde(default)]
    pub resources: Vec<Value>,
    /// The expert skills the planner may consult, with the operators they use.
    #[serde(rename = "expertSkills", default)]
    pub expert_skills: Vec<Value>,
}

pub fn seed() -> &'static Seed {
    static SEED: OnceLock<Seed> = OnceLock::new();
    SEED.get_or_init(|| {
        serde_json::from_str(SEED_JSON).expect("the embedded seed is valid JSON generated at build time")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_seed_is_not_empty() {
        let seed = seed();
        assert!(seed.cards.len() >= 30, "cards: {}", seed.cards.len());
        assert!(seed.concepts.len() >= 40, "concepts: {}", seed.concepts.len());
    }

    #[test]
    fn every_seed_card_has_the_fields_the_api_reads() {
        for card in &seed().cards {
            for key in ["id", "version", "type", "source", "status", "discoverable"] {
                assert!(card.get(key).is_some(), "{key} missing on {:?}", card.get("id"));
            }
            assert!(card["discoverable"].get("name").is_some());
        }
    }
}
