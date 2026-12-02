use super::*;
pub use huiyu_catalog::image_catalog::catalog;
pub(super) use huiyu_catalog::image_catalog::{CATALOG, styles};
pub(super) fn model(id: &str) -> Result<&'static Value> {
    CATALOG["MODELS"]
        .get(id)
        .ok_or_else(|| error("UNKNOWN_MODEL", "未知生成模型"))
}
pub(super) fn lora(id: &str) -> Option<&'static Value> {
    CATALOG["LORAS"].get(id)
}
pub(super) fn contract() -> &'static Value {
    &CATALOG["contract"]
}
