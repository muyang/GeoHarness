//! Conversion between `serde_json::Value` and the SDK's own `Json` type.
//!
//! The two are structurally the same JSON value space; the SDK keeps numbers as
//! `f64` and objects in a `BTreeMap`, so the mapping is mechanical. Writing it
//! here — instead of re-parsing through strings — keeps card payloads intact and
//! makes the boundary explicit: everything inside `gh-api` is serde_json, and
//! only the calls into `geonexus_core` see the SDK's types.

use geonexus_core::Json;
use serde_json::Value;

pub fn to_sdk(value: &Value) -> Option<Json> {
    Some(match value {
        Value::Null => Json::Null,
        Value::Bool(b) => Json::Bool(*b),
        Value::Number(n) => Json::Number(n.as_f64()?),
        Value::String(s) => Json::String(s.clone()),
        Value::Array(items) => Json::Array(items.iter().map(to_sdk).collect::<Option<Vec<_>>>()?),
        Value::Object(map) => {
            let mut out = std::collections::BTreeMap::new();
            for (key, item) in map {
                out.insert(key.clone(), to_sdk(item)?);
            }
            Json::Object(out)
        }
    })
}

pub fn from_sdk(json: &Json) -> Value {
    match json {
        Json::Null => Value::Null,
        Json::Bool(b) => Value::Bool(*b),
        // The SDK stores numbers as f64. Turning 1.0 back into a float would
        // change every `"level": 1` into `"level": 1.0` on the wire, so whole
        // numbers within i64's exact range are written back as integers.
        // (Negative zero is kept as a float: it is not the same value as 0.)
        Json::Number(n) => {
            let integral = n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_992.0;
            let negative_zero = *n == 0.0 && n.is_sign_negative();
            if integral && !negative_zero {
                Value::Number((*n as i64).into())
            } else {
                serde_json::Number::from_f64(*n)
                    .map(Value::Number)
                    .unwrap_or(Value::Null)
            }
        }
        Json::String(s) => Value::String(s.clone()),
        Json::Array(items) => Value::Array(items.iter().map(from_sdk).collect()),
        Json::Object(map) => Value::Object(
            map.iter()
                .map(|(key, item)| (key.clone(), from_sdk(item)))
                .collect(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_a_nested_document() {
        let value = serde_json::json!({
            "a": [1, 2.5, "three", null, true],
            "b": { "nested": { "x": -0.0 } },
        });
        let back = from_sdk(&to_sdk(&value).unwrap());
        assert_eq!(back, value);
    }

    #[test]
    fn integers_stay_integers() {
        let back = from_sdk(&to_sdk(&serde_json::json!(42)).unwrap());
        assert_eq!(back, serde_json::json!(42));
        assert!(back.as_i64().is_some());
    }
}