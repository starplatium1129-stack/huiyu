use super::*;
pub use huiyu_catalog::image_catalog::catalog;
pub use huiyu_catalog::image_catalog::{CATALOG, styles};
pub fn model(id: &str) -> Result<&'static Value> {
    CATALOG["MODELS"]
        .get(id)
        .ok_or_else(|| error("UNKNOWN_MODEL", "未知生成模型"))
}
pub fn lora(id: &str) -> Option<&'static Value> {
    CATALOG["LORAS"].get(id)
}
pub fn contract() -> &'static Value {
    &CATALOG["contract"]
}
