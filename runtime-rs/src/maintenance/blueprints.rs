

use super::{Error, Result, fs};
use serde_json::Value;
use std::{collections::HashSet, path::Path};
pub use store::load;
pub(crate) use store::load_popular;
pub(crate) use validate::validate_items;

fn reserved(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    matches!(name.as_str(), "con" | "prn" | "aux" | "nul")
        || ((name.starts_with("com") || name.starts_with("lpt"))
            && name.len() == 4
            && matches!(name.as_bytes()[3], b'1'..=b'9'))
}
fn safe_name(name: &str) -> bool {
    name.ends_with(".json")
        && name
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && !name.eq_ignore_ascii_case("manifest.json")
        && !reserved(name.split('.').next().unwrap_or(""))
}
/// Pretty-print the already ECMAScript-serialized JSON without changing number
/// spelling or numeric property enumeration. Persisted products match Node bytes.
pub fn json_text(value: &Value) -> String {
    let compact = crate::storage::stringify(value);
    let mut output = String::new();
    let mut characters = compact.chars().peekable();
    let (mut depth, mut quoted, mut escaped, mut previous) = (0usize, false, false, '\0');
    while let Some(c) = characters.next() {
        if quoted {
            output.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                quoted = false;
            }
            previous = c;
            continue;
        }
        match c {
            '"' => {
                quoted = true;
                output.push(c);
            }
            '{' | '[' => {
                output.push(c);
                depth += 1;
                if !matches!(characters.peek(), Some('}' | ']')) {
                    output.push('\n');
                    output.extend(std::iter::repeat_n(' ', depth * 2));
                }
            }
            '}' | ']' => {
                depth -= 1;
                if !matches!(previous, '{' | '[') {
                    output.push('\n');
                    output.extend(std::iter::repeat_n(' ', depth * 2));
                }
                output.push(c);
            }
            ',' => {
                output.push_str(",\n");
                output.extend(std::iter::repeat_n(' ', depth * 2));
            }
            ':' => output.push_str(": "),
            _ => output.push(c),
        }
        previous = c;
    }
    output.push('\n');
    output
}

mod store {
    use super::*;
    use crate::file_paths;
    fn json(bytes: &[u8], label: &str) -> Result<Value> {
        serde_json::from_slice(bytes).map_err(|_| {
            Error::new(
                400,
                "BLUEPRINT_SOURCE_INVALID",
                format!("{label} 不是合法 JSON"),
            )
        })
    }
    fn read_sources(root: &Path, folder: &str, field: &str) -> Result<Vec<Value>> {
        fs::safe(root, true, false)?;
        fs::safe(&root.join("data"), true, false)?;
        let directory = root.join("data").join(folder);
        fs::safe(&directory, true, false)?;
        let file = directory.join("manifest.json");
        let bytes = fs::read(&file, false)?.unwrap();
        let manifest = json(&bytes, &format!("{folder}/manifest.json"))?;
        drop(bytes);
        let entries = manifest["files"]
            .as_array()
            .filter(|items| !items.is_empty())
            .ok_or_else(|| {
                Error::new(
                    400,
                    "BLUEPRINT_SOURCE_INVALID",
                    format!("data/{folder}/manifest.json 必须声明非空 files 数组"),
                )
            })?;
        let (mut rows, mut names) = (Vec::new(), HashSet::new());
        for entry in entries {
            let name = entry["file"]
                .as_str()
                .filter(|name| safe_name(name))
                .ok_or_else(|| Error::path("分片文件名不安全"))?;
            if !names.insert(name.to_ascii_lowercase()) {
                return Err(Error::path("分片文件名在 Windows 大小写不敏感下重复"));
            }
            let file = directory.join(name);
            let bytes = fs::read(&file, false)?.unwrap();
            let mut data = json(&bytes, name)?;
            drop(bytes);
            let values = data
                .get_mut(field)
                .and_then(Value::as_array_mut)
                .ok_or_else(|| Error::invalid(format!("{name} 根必须含 {field} 数组")))?;
            rows.append(values);
        }
        Ok(rows)
    }
    pub fn load(root: &Path) -> Result<Vec<Value>> {
        let root = file_paths::absolute(root)?;
        read_sources(&root, "blueprints", "blueprints")
    }
    pub(crate) fn load_popular(root: &Path) -> Result<Vec<Value>> {
        read_sources(&file_paths::absolute(root)?, "popular", "characters")
    }
}

mod validate {
    use super::*;
    pub(crate) fn validate_items(items: &[Value]) -> Result<()> {
        if items.len() > 10000 {
            return Err(Error::invalid("蓝图 数据格式或数量超出限制"));
        }
        let mut ids = HashSet::new();
        for item in items {
            crate::maintenance::generated::validate(item, true)?;
            let id = item["id"]
                .as_str()
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| Error::invalid("蓝图 ID 必须非空且唯一"))?;
            if !ids.insert(id) {
                return Err(Error::invalid(format!("蓝图 ID 必须非空且唯一：{id}")));
            }
            for field in ["characterId", "title"] {
                if item[field].as_str().is_none_or(|s| s.trim().is_empty()) {
                    return Err(Error::invalid(format!("蓝图缺少 {field}：{id}")));
                }
            }
            if !item["promptTokens"].is_array() || !item["negativeTokens"].is_array() {
                return Err(Error::invalid(format!(
                    "蓝图 promptTokens/negativeTokens 必须为数组：{id}"
                )));
            }
            if !item["promptProse"].is_string() {
                return Err(Error::invalid(format!("蓝图缺少 promptProse：{id}")));
            }
        }
        Ok(())
    }
}
