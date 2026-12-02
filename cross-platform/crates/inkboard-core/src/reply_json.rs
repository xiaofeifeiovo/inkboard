// Foundation's JSONSerialization accepts a trailing comma and retains the first
// value for duplicate object keys. serde_json's default Value has different rules.
use serde::{
    de::{MapAccess, SeqAccess, Visitor},
    Deserialize, Deserializer,
};
use serde_json::{Map, Value};
use std::fmt;
struct FirstValue(Value);
impl<'de> Deserialize<'de> for FirstValue {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(JsonVisitor).map(Self)
    }
}
struct JsonVisitor;
impl<'de> Visitor<'de> for JsonVisitor {
    type Value = Value;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }
    fn visit_i64<E>(self, n: i64) -> Result<Value, E> {
        Ok(n.into())
    }
    fn visit_u64<E>(self, n: u64) -> Result<Value, E> {
        Ok(n.into())
    }
    fn visit_f64<E>(self, n: f64) -> Result<Value, E> {
        Ok(n.into())
    }
    fn visit_bool<E>(self, b: bool) -> Result<Value, E> {
        Ok(b.into())
    }
    fn visit_str<E>(self, s: &str) -> Result<Value, E> {
        Ok(s.into())
    }
    fn visit_string<E>(self, s: String) -> Result<Value, E> {
        Ok(s.into())
    }
    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(FirstValue(v)) = a.next_element()? {
            items.push(v)
        }
        Ok(Value::Array(items))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Value, A::Error> {
        let mut obj = Map::new();
        while let Some((key, FirstValue(v))) = a.next_entry::<String, FirstValue>()? {
            obj.entry(key).or_insert(v);
        }
        Ok(Value::Object(obj))
    }
}
pub(super) fn parse(text: &str) -> Option<Value> {
    let mut cleaned = text.as_bytes().to_vec();
    let mut quoted = false;
    let mut i = 0;
    let mut previous = 0;
    while i < cleaned.len() {
        let c = cleaned[i];
        if quoted && c == b'\\' {
            i += 2;
            continue;
        }
        if c == b'"' {
            quoted = !quoted
        }
        if !quoted && c == b',' && !matches!(previous, b'[' | b'{' | b',') {
            let next = cleaned[i + 1..]
                .iter()
                .copied()
                .find(|c| !matches!(c, b' ' | b'\t' | b'\r' | b'\n'));
            if matches!(next, Some(b'}' | b']')) {
                cleaned[i] = b' '
            }
        }
        if !matches!(c, b' ' | b'\t' | b'\r' | b'\n') {
            previous = c
        }
        i += 1;
    }
    serde_json::from_slice::<FirstValue>(&cleaned)
        .ok()
        .map(|v| v.0)
}
