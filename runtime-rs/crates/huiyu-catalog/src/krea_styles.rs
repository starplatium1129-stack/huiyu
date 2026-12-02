use crate::image_catalog;
use huiyu_core::error::{ApiError, Result};
use serde_json::Value;

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct Style {
    pub id: String,
    pub strength: f64,
}

pub fn custom_name(id: &str) -> Option<&str> {
    let name = id.strip_prefix("krea2/")?;
    let (stem, ext) = name.rsplit_once('.')?;
    let base = stem.split('.').next()?.trim_end().to_ascii_uppercase();
    let reserved = matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        base.strip_prefix(prefix).is_some_and(|n| {
            matches!(
                n,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    });
    (ext.eq_ignore_ascii_case("safetensors")
        && !stem.trim_matches([' ', '.']).is_empty()
        && name.encode_utf16().count() <= 255
        && !reserved
        && !name.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
        && !name.chars().any(char::is_control))
    .then_some(name)
}

pub fn file_name(id: &str) -> Result<&str> {
    image_catalog::styles()[id]["file"]
        .as_str()
        .or_else(|| custom_name(id).map(|_| id))
        .ok_or_else(|| {
            ApiError::new(
                400,
                "UNKNOWN_STYLE_LORA",
                "请选择已登记或已放入 loras/krea2 的风格 LoRA",
            )
        })
}

fn strength(value: &Value) -> Result<f64> {
    value
        .as_f64()
        .filter(|n| n.is_finite() && (-2.0..=2.0).contains(n))
        .ok_or_else(|| {
            ApiError::new(
                400,
                "INVALID_PARAMETER",
                "Krea 2 风格 LoRA 强度须为 -2 到 2 的数值",
            )
        })
}

pub fn selection(input: &Value, krea: bool) -> Result<Vec<Style>> {
    let legacy = input.get("styleLoraId").filter(|v| !v.is_null());
    let weight = input.get("styleLoraStrength");
    let stack = input.get("styleLoras");
    if !krea && (legacy.is_some() || weight.is_some() || stack.is_some()) {
        return Err(ApiError::new(
            400,
            "WRONG_ROUTE_FAMILY",
            "风格 LoRA 仅适用于 Krea 2",
        ));
    }
    let first_id = legacy
        .map(|v| {
            v.as_str()
                .ok_or_else(|| ApiError::new(400, "UNKNOWN_STYLE_LORA", "风格 LoRA ID 需为文本"))
        })
        .transpose()?;
    let first_weight = weight.map(strength).transpose()?;
    if let Some(stack) = stack {
        let rows = stack
            .as_array()
            .filter(|rows| rows.len() <= 2)
            .ok_or_else(|| {
                ApiError::new(
                    400,
                    "INVALID_PARAMETER",
                    "styleLoras 必须是包含最多两个风格的数组",
                )
            })?;
        let mut result: Vec<Style> = Vec::with_capacity(rows.len());
        for row in rows {
            let style = <Style as serde::Deserialize>::deserialize(row).map_err(|_| {
                ApiError::new(
                    400,
                    "INVALID_PARAMETER",
                    "每个风格需包含 id 和数值 strength",
                )
            })?;
            file_name(&style.id)?;
            strength(&row["strength"])?;
            if result
                .iter()
                .any(|used| used.id.eq_ignore_ascii_case(&style.id))
            {
                return Err(ApiError::new(
                    400,
                    "INVALID_PARAMETER",
                    "同一个风格 LoRA 不能重复叠加",
                ));
            }
            result.push(style);
        }
        if first_id.is_some_and(|id| result.first().is_none_or(|s| id != s.id))
            || first_weight
                .is_some_and(|weight| result.first().is_none_or(|s| weight != s.strength))
        {
            return Err(ApiError::new(
                400,
                "INVALID_PARAMETER",
                "旧版风格 ID 或强度与 styleLoras 首项不一致",
            ));
        }
        return Ok(result);
    }
    if let Some(id) = first_id {
        file_name(id)?;
        return Ok(vec![Style {
            id: id.into(),
            strength: first_weight.unwrap_or(1.0),
        }]);
    }
    if first_weight.is_some() {
        return Err(ApiError::new(
            400,
            "INVALID_PARAMETER",
            "指定风格强度时需要选择 LoRA",
        ));
    }
    Ok(vec![])
}
