use super::*;
use serde_json::Map;
use text::nonempty;

pub(super) const MAX_LAYOUT_ITEMS: usize = 16;
const MAX_ITEM_CAPTION_CHARS: usize = 2000;
const MAX_ITEM_TEXT_CHARS: usize = 600;
const MAX_PROMPT_UTF16: usize = 12_000;

fn quality_caption(caption: &str) -> String {
    static TAGS: std::sync::LazyLock<Vec<&str>> = std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!("../../moss-quality.json"))
            .expect("bundled MOSS quality tags")
    });
    let authored: Vec<_> = caption.split([',', '\n']).map(str::trim).collect();
    let mut parts: Vec<_> = TAGS.iter().copied()
        .filter(|tag| !authored.iter().any(|token| token.eq_ignore_ascii_case(tag)))
        .collect();
    parts.push(caption);
    parts.join(", ")
}

fn invalid_layout() -> ApiError {
    ApiError::new(503, "SCENE_LAYOUT_INVALID", "目录配方的 MOSS 布局或原始画幅无效，请重新打包远程资料")
}

/// Only the catalog owns the source canvas. Custom prompts and saved jobs bypass this step.
pub(super) fn resize_catalog_prompt(payload: &mut Value, width: u64, height: u64) -> Result<()> {
    let prompt = payload["prompt"].as_str().ok_or_else(invalid_layout)?;
    if !prompt.trim_start().starts_with('{') {
        return Ok(());
    }
    let mut layout: Value = serde_json::from_str(prompt).map_err(|_| invalid_layout())?;
    if layout["bbox_coord_space"] != "abs_centralized" || layout["bbox_format"] != "yxyx" {
        return Err(invalid_layout());
    }
    let source_width = payload["width"].as_u64().filter(|n| *n > 0).ok_or_else(invalid_layout)?;
    let source_height = payload["height"].as_u64().filter(|n| *n > 0).ok_or_else(invalid_layout)?;
    let items =
        layout["items"].as_array_mut().filter(|items| !items.is_empty()).ok_or_else(invalid_layout)?;
    let changed = (width, height) != (source_width, source_height);
    for item in items {
        let [top, left, bottom, right] =
            <[f64; 4] as serde::Deserialize>::deserialize(&item["bbox"]).map_err(|_| invalid_layout())?;
        let (x0, x1) = scale_interval(left, right, source_width, width)?;
        let (y0, y1) = scale_interval(top, bottom, source_height, height)?;
        if width != source_width {
            item["bbox"][1] = json!(x0);
            item["bbox"][3] = json!(x1);
        }
        if height != source_height {
            item["bbox"][0] = json!(y0);
            item["bbox"][2] = json!(y1);
        }
    }
    let caption =
        layout["summary"]["caption"].as_str().and_then(nonempty).ok_or_else(invalid_layout)?;
    let effective = quality_caption(caption);
    if changed || effective != caption {
        layout["summary"]["caption"] = json!(effective);
        let prompt = serde_json::to_string_pretty(&layout)?;
        if prompt.encode_utf16().count() > MAX_PROMPT_UTF16 {
            return Err(ApiError::invalid("目录布局提示词超过 12000 字符"));
        }
        payload["prompt"] = json!(prompt);
    }
    Ok(())
}

fn scale_interval(start: f64, end: f64, from: u64, to: u64) -> Result<(i64, i64)> {
    let source = from as f64;
    if !(start >= -source / 2. && start < end && end <= source / 2.) {
        return Err(invalid_layout());
    }
    let target = to as f64;
    // Round outwards so even subpixel features retain positive area at smaller sizes.
    let low = (start * target / source).floor();
    let high = (end * target / source).ceil();
    if !(low >= -target / 2. && low < high && high <= target / 2.) {
        return Err(ApiError::invalid("目标画幅无法容纳目录中的 MOSS 元素框，请检查宽高"));
    }
    Ok((low as i64, high as i64))
}

fn strip_json_fence(source: &str) -> Option<&str> {
    let trimmed = source.trim();
    if trimmed.starts_with('{') {
        return Some(trimmed);
    }
    let rest = trimmed.strip_prefix("```")?;
    let body = if let Some(after) = rest.strip_prefix("json").or_else(|| rest.strip_prefix("JSON")) {
        after
    } else {
        rest
    };
    let body = body.trim_start();
    if !body.starts_with('{') {
        return None;
    }
    let inner = body.strip_suffix("```")?.trim();
    inner.starts_with('{').then_some(inner)
}

/// Validates and compiles custom MOSS prompts (plain text, JSON layout string, or explicit `layout` object).
/// Supports:
/// 1. Native `abs_centralized` + `yxyx` (validates pixel bounds against target canvas).
/// 2. Pixel draft `abs` + `xyxy` (converts to `abs_centralized` / `yxyx`).
/// 3. Normalized `0..=1` (including `assistLayout` output from `/api/muse/interrogate`) or `rel_1000` (`0..=1000`),
///    automatically converted to target canvas `abs_centralized` / `yxyx` integer pixel boxes.
pub(super) fn compile_custom_prompt(
    prompt: Option<&str>,
    layout: Option<&Value>,
    width: u64,
    height: u64,
) -> Result<String> {
    if let Some(layout_value) = layout {
        return compile_layout_value(layout_value, prompt, width, height);
    }
    let prompt_text = prompt
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| ApiError::invalid("请输入 prompt 或有效的 MOSS layout 布局对象"))?;
    let Some(json_source) = strip_json_fence(prompt_text) else {
        return Ok(prompt_text.to_owned());
    };
    let parsed: Value = serde_json::from_str(json_source)
        .map_err(|_| ApiError::invalid("MOSS 布局 JSON 无法解析，请检查引号、逗号和括号"))?;
    compile_layout_value(&parsed, None, width, height)
}

#[derive(Clone, Copy)]
pub(super) enum CoordMode {
    Centered,
    Pixels,
    Relative { scale: f64, xyxy: bool },
}

impl CoordMode {
    pub(super) fn parse(object: &Map<String, Value>, source: &str) -> Result<Self> {
        let space = object.get("bbox_coord_space").and_then(Value::as_str);
        let format = object.get("bbox_format").and_then(Value::as_str);
        match (space, format) {
            (Some("abs_centralized"), Some("yxyx")) => Ok(Self::Centered),
            (Some("abs"), Some("xyxy")) => Ok(Self::Pixels),
            (None, None | Some("yxyx")) => Ok(Self::Relative { scale: 1., xyxy: false }),
            (Some(space @ ("normalized" | "rel_0_1" | "rel_1000")), None | Some("xyxy" | "yxyx")) => {
                Ok(Self::Relative {
                    scale: if space == "rel_1000" { 1000. } else { 1. },
                    xyxy: format == Some("xyxy"),
                })
            }
            _ => Err(ApiError::invalid(format!(
                "{source}坐标支持 abs_centralized/yxyx、abs/xyxy、normalized(0..1)/yxyx(或xyxy) 或 rel_1000/yxyx(或xyxy)"
            ))),
        }
    }

    fn yxyx(self, coords: [f64; 4]) -> [f64; 4] {
        match self {
            Self::Pixels | Self::Relative { xyxy: true, .. } => [coords[1], coords[0], coords[3], coords[2]],
            _ => coords,
        }
    }

    pub(super) fn to_unit(self, coords: [f64; 4], width: f64, height: f64) -> [f64; 4] {
        let [top, left, bottom, right] = self.yxyx(coords);
        match self {
            Self::Relative { scale, .. } => [top, left, bottom, right].map(|n| n / scale),
            Self::Pixels => [top / height, left / width, bottom / height, right / width],
            Self::Centered => {
                let y = |v| (v + height / 2.) / height;
                let x = |v| (v + width / 2.) / width;
                [y(top), x(left), y(bottom), x(right)]
            }
        }
    }
}

pub(super) fn valid_relative_box([y1, x1, y2, x2]: [f64; 4], scale: f64) -> bool {
    0. <= y1 && y1 < y2 && y2 <= scale && 0. <= x1 && x1 < x2 && x2 <= scale
}

pub(super) fn layout_items<'a>(object: &'a Map<String, Value>, source: &str) -> Result<&'a Vec<Value>> {
    object
        .get("items")
        .and_then(Value::as_array)
        .filter(|items| (1..=MAX_LAYOUT_ITEMS).contains(&items.len()))
        .ok_or_else(|| ApiError::invalid(format!("{source}的 items 须包含 1–{MAX_LAYOUT_ITEMS} 个元素")))
}

pub(super) fn item_label<'a>(item: &'a Value, context: &str) -> Result<&'a str> {
    if !item.is_object() {
        return Err(ApiError::invalid(format!("{context}必须是对象")));
    }
    item["label"]
        .as_str()
        .filter(|label| matches!(*label, "character" | "object" | "text"))
        .ok_or_else(|| ApiError::invalid(format!("{context}的 label 仅支持 character、object 或 text")))
}

pub(super) fn valid_canvas(canvas: &str) -> bool {
    matches!(canvas, "single" | "multi_panel" | "collage")
}

fn compile_layout_value(
    value: &Value,
    fallback_caption: Option<&str>,
    width: u64,
    height: u64,
) -> Result<String> {
    let object = value.as_object().ok_or_else(|| ApiError::invalid("MOSS 布局必须是 JSON 对象"))?;
    if ["bbox_coord_space", "bbox_format"].iter().any(|key| object.get(*key).is_some_and(|v| !v.is_string()))
    {
        return Err(ApiError::invalid("bbox_coord_space 和 bbox_format 必须是字符串"));
    }
    let mode = CoordMode::parse(object, "MOSS 布局")?;

    if matches!(mode, CoordMode::Pixels) {
        for (key, target) in [("width", width), ("height", height)] {
            if object.get(key).is_some_and(|value| value.as_u64() != Some(target)) {
                return Err(ApiError::invalid(format!(
                    "MOSS 像素草稿 {key} 与目标画幅 {width}×{height} 不一致"
                )));
            }
        }
    }

    let summary_obj = match object.get("summary") {
        None | Some(Value::Null) => None,
        Some(Value::Object(map)) => Some(map),
        Some(_) => return Err(ApiError::invalid("MOSS 布局 summary 必须是对象")),
    };

    let canvas = match summary_obj.and_then(|summary| summary.get("canvas")).or_else(|| object.get("canvas"))
    {
        None | Some(Value::Null) => "single",
        Some(Value::String(kind)) if valid_canvas(kind) => kind.as_str(),
        _ => {
            return Err(ApiError::invalid("MOSS 布局 canvas 仅支持 single、multi_panel 或 collage"));
        }
    };

    fn field_caption(value: Option<&Value>) -> Option<&str> {
        value.and_then(Value::as_str).and_then(nonempty)
    }
    let caption = fallback_caption
        .and_then(nonempty)
        .or_else(|| field_caption(summary_obj.and_then(|summary| summary.get("caption"))))
        .or_else(|| field_caption(object.get("caption")))
        .ok_or_else(|| {
            ApiError::invalid("MOSS 布局需要非空的 summary.caption（或在 prompt 中提供画面总描述）")
        })?;

    let raw_items = layout_items(object, "MOSS 布局")?;
    let mut normalized_items = Vec::with_capacity(raw_items.len());
    for (index, item) in raw_items.iter().enumerate() {
        let context = format!("布局第 {} 项", index + 1);
        let label = item_label(item, &context)?;
        let item_caption = item["caption"]
            .as_str()
            .and_then(nonempty)
            .filter(|text| text.chars().count() <= MAX_ITEM_CAPTION_CHARS)
            .ok_or_else(|| {
                ApiError::invalid(format!("{context}需要 1–{MAX_ITEM_CAPTION_CHARS} 字的 caption"))
            })?;
        let text = match item.get("text") {
            None | Some(Value::Null) => None,
            Some(Value::String(text)) => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    None
                } else if trimmed.chars().count() > MAX_ITEM_TEXT_CHARS {
                    return Err(ApiError::invalid(format!(
                        "{context}的 text 不能超过 {MAX_ITEM_TEXT_CHARS} 字"
                    )));
                } else {
                    Some(trimmed)
                }
            }
            Some(_) => {
                return Err(ApiError::invalid(format!("{context}的 text 必须是字符串")));
            }
        };
        if label == "text" && text.is_none() {
            return Err(ApiError::invalid(format!("{context} label=text 时必须填写非空 text")));
        }

        let raw_box = parse_box(&item["bbox"], &context)?;
        let centered = convert_box(raw_box, mode, width, height, &context)?;
        normalized_items.push(layout_item(label, item_caption, centered, text));
    }
    render_layout(
        canvas,
        caption,
        normalized_items,
        "编译后的 MOSS 布局 JSON 超过 12000 字符上限，请精简描述或元素数量",
    )
}

pub(super) fn layout_item(label: &str, caption: &str, bbox: [i64; 4], text: Option<&str>) -> Value {
    let mut item = json!({"label": label, "caption": caption, "bbox": bbox});
    if let Some(text) = text {
        item["text"] = json!(text);
    }
    item
}

pub(super) fn render_layout(
    canvas: &str,
    caption: &str,
    items: Vec<Value>,
    length_error: &str,
) -> Result<String> {
    let rendered = serde_json::to_string_pretty(&json!({
        "summary": {
            "canvas": canvas,
            "caption": quality_caption(caption),
        },
        "items": items,
        "bbox_coord_space": "abs_centralized",
        "bbox_format": "yxyx",
    }))?;
    if rendered.encode_utf16().count() > MAX_PROMPT_UTF16 {
        return Err(ApiError::invalid(length_error));
    }
    Ok(rendered)
}

pub(super) fn parse_box(value: &Value, context: &str) -> Result<[f64; 4]> {
    let array = value
        .as_array()
        .filter(|coords| coords.len() == 4)
        .ok_or_else(|| ApiError::invalid(format!("{context}的 bbox 必须是 4 个数字")))?;
    let mut coords = [0.0_f64; 4];
    for (slot, raw) in coords.iter_mut().zip(array.iter()) {
        let number = raw
            .as_f64()
            .filter(|n| n.is_finite())
            .ok_or_else(|| ApiError::invalid(format!("{context}的 bbox 包含无效数字")))?;
        *slot = number;
    }
    if !(coords[0] < coords[2] && coords[1] < coords[3]) {
        return Err(ApiError::invalid(format!("{context}的 bbox 结束坐标必须大于起始坐标")));
    }
    Ok(coords)
}

fn convert_box(
    coords: [f64; 4],
    mode: CoordMode,
    width: u64,
    height: u64,
    context: &str,
) -> Result<[i64; 4]> {
    let half_w = width as f64 / 2.0;
    let half_h = height as f64 / 2.0;
    match mode {
        CoordMode::Centered => {
            let [top, left, bottom, right] = coords;
            if !(top >= -half_h && bottom <= half_h && left >= -half_w && right <= half_w) {
                return Err(ApiError::invalid(format!(
                    "{context}的 bbox 超出 {width}×{height} 中心坐标范围（y: [-{half_h}, {half_h}], x: [-{half_w}, {half_w}]）"
                )));
            }
            let top = top.round() as i64;
            let left = left.round() as i64;
            let bottom = bottom.round() as i64;
            let right = right.round() as i64;
            if !(top < bottom && left < right) {
                return Err(ApiError::invalid(format!("{context}的 bbox 取整后面积为零")));
            }
            Ok([top, left, bottom, right])
        }
        CoordMode::Pixels => {
            let [y1, x1, y2, x2] = mode.yxyx(coords);
            if !(x1 >= 0.0 && x2 <= width as f64 && y1 >= 0.0 && y2 <= height as f64) {
                return Err(ApiError::invalid(format!(
                    "{context}的 abs/xyxy bbox 超出 0..{width} × 0..{height} 画幅"
                )));
            }
            let top = (y1.floor() - half_h) as i64;
            let left = (x1.floor() - half_w) as i64;
            let bottom = (y2.ceil() - half_h) as i64;
            let right = (x2.ceil() - half_w) as i64;
            if !(top as f64 >= -half_h
                && bottom as f64 <= half_h
                && left as f64 >= -half_w
                && right as f64 <= half_w
                && top < bottom
                && left < right)
            {
                return Err(ApiError::invalid(format!("{context}的像素框换算后超出 {width}×{height} 画幅")));
            }
            Ok([top, left, bottom, right])
        }
        CoordMode::Relative { scale, .. } => {
            if !valid_relative_box(coords, scale) {
                return Err(ApiError::invalid(format!(
                    "{context}的归一化 bbox 须满足 0 <= y1 < y2 <= {scale} 且 0 <= x1 < x2 <= {scale}"
                )));
            }
            Ok(unit_to_pixels(mode.to_unit(coords, width as f64, height as f64), width, height))
        }
    }
}

pub(super) fn unit_to_pixels([y1, x1, y2, x2]: [f64; 4], width: u64, height: u64) -> [i64; 4] {
    // Generated formations can meet the edge of the canvas. Reserve at least one pixel per axis.
    fn interval(start: f64, end: f64, size: u64) -> (i64, i64) {
        let size = size as f64;
        let half = size / 2.;
        let (min, max) = ((-half).ceil() as i64, half.floor() as i64);
        let pixel = |n: f64| {
            let unit = if n.is_finite() { n.clamp(0., 1.) } else { 0. };
            (unit * size - half).round() as i64
        };
        let low = pixel(start).clamp(min, max - 1);
        let high = pixel(end).clamp(min + 1, max).max(low + 1);
        (low, high)
    }
    let (top, bottom) = interval(y1, y2, height);
    let (left, right) = interval(x1, x2, width);
    [top, left, bottom, right]
}
