use super::super::*;
use super::{MOSS_PREVIEW_SETTINGS, SceneSelection, Upscale};

fn apply_upscale(payload: &mut Value, family: &str, upscale: Option<Upscale>) -> Result<()> {
    let Some(upscale) = upscale else {
        return Ok(());
    };
    let name = match upscale {
        Upscale::Off => {
            if family == "anima" {
                payload["hiresFix"] = json!(false);
            }
            return Ok(());
        }
        Upscale::UltraSharp => "4x-UltraSharp",
        Upscale::Remacri => "Remacri",
    };
    if family != "anima" {
        return Err(ApiError::invalid("UltraSharp 和 Remacri 随出图放大仅适用于 Anima"));
    }
    payload["hiresFix"] = json!(true);
    payload["hiresUpscaler"] = json!(name);
    payload["hiresScale"] = json!(1.5);
    // The native Anima backend uses Euler/Normal with shift 3 for UltraSharp.
    payload["hiresDenoise"] = json!(0.8);
    payload["hiresSteps"] = json!(10);
    payload["hiresCfg"] = json!(5.5);
    Ok(())
}

pub(super) fn check_uploaded_name(name: &str, field: &str) -> Result<()> {
    if !inputs::valid_name(name) {
        return Err(ApiError::invalid(format!(
            "{field} 必须是 /api/{{family}}/images/raw 返回的有效已上传图像名称"
        )));
    }
    Ok(())
}

pub(super) fn set_option<T: serde::Serialize>(payload: &mut Value, key: &str, value: Option<T>) {
    if let Some(value) = value {
        payload[key] = json!(value);
    }
}

impl SceneSelection {
    pub(in super::super) fn apply_options(&self, payload: &mut Value, family: &str) -> Result<()> {
        self.apply_styles(payload, family)?;
        self.apply_tea_cache_options(payload, family)?;
        self.apply_moss_options(payload, family)?;
        self.apply_edit_options(payload, family)?;
        apply_upscale(payload, family, self.upscale)
    }

    pub(in super::super) fn apply_sampling(&self, payload: &mut Value, negative: Option<&str>) {
        set_option(payload, "negative", negative);
        set_option(payload, "steps", self.steps);
        set_option(payload, "cfg", self.cfg);
        set_option(payload, "sampler", self.sampler.as_deref());
        set_option(payload, "scheduler", self.scheduler.as_deref());
    }

    pub(in super::super) fn prompt_size(
        &self,
        family: &str,
        default: impl FnOnce() -> Option<(u64, u64)>,
    ) -> Result<(u64, u64)> {
        match submission::dimensions(self.width, self.height)? {
            Some(size) => Ok(size),
            None if matches!(family, "qwen-image" | "keyframe") => Ok((1024, 1024)),
            None => default().ok_or_else(|| ApiError::invalid("此模型需要显式指定 width 和 height")),
        }
    }

    pub(in super::super) fn check_layout_family(&self, family: &str) -> Result<()> {
        if self.layout.is_some() && family != "moss-image" {
            return Err(ApiError::invalid("layout 参数仅适用于 MOSS 图像模型"));
        }
        Ok(())
    }

    pub(in super::super) fn has_character_lora(&self) -> bool {
        self.character.is_some() || self.lora_id.is_some() || self.lora_strength.is_some()
    }

    pub(in super::super) fn has_tea_cache(&self) -> bool {
        self.tea_cache.is_some() || self.tea_cache_thresh.is_some()
    }

    pub(in super::super) fn has_moss_options(&self) -> bool {
        self.moss_sampler.is_some()
            || self.moss_acceleration.is_some()
            || self.moss_spectrum_flex_window.is_some()
    }

    pub(in super::super) fn has_styles(&self) -> bool {
        self.style_lora_id.is_some() || self.style_lora_strength.is_some() || self.style_loras.is_some()
    }

    fn apply_styles(&self, payload: &mut Value, family: &str) -> Result<()> {
        if !self.has_styles() {
            return Ok(());
        }
        let styles = krea_styles::selection(
            &krea_styles::fields(
                self.style_lora_id.as_deref(),
                self.style_lora_strength,
                self.style_loras.as_deref(),
            ),
            family == "krea2",
        )?;
        if styles.is_empty() {
            if let Some(fields) = payload.as_object_mut() {
                for key in ["styleLoraId", "styleLoraStrength", "styleLoras"] {
                    fields.remove(key);
                }
            }
        } else {
            krea_styles::write_selection(payload, &styles);
        }
        Ok(())
    }

    fn apply_tea_cache_options(&self, payload: &mut Value, family: &str) -> Result<()> {
        if !self.has_tea_cache() {
            return Ok(());
        }
        if family != "anima" {
            return Err(ApiError::invalid("TeaCache 开关和阈值仅适用于 Anima"));
        }
        set_option(payload, "teaCache", self.tea_cache);
        if let Some(threshold) = self.tea_cache_thresh {
            payload["teaCacheThresh"] =
                validation::number(&json!(threshold), "teaCacheThresh", 0., 1., false)?;
        }
        Ok(())
    }

    fn apply_moss_options(&self, payload: &mut Value, family: &str) -> Result<()> {
        if family != "moss-image" && self.has_moss_options() {
            return Err(ApiError::invalid(
                "仅 MOSS 可指定 mossSampler、mossAcceleration 和 mossSpectrumFlexWindow",
            ));
        }
        if let Some(sampler) = &self.moss_sampler {
            if sampler == "er-sde" && payload["mossSampler"] != "er-sde" {
                // Drop the bundled Euler preset. Explicit options are applied after this step.
                let fields = payload.as_object_mut().ok_or_else(unavailable)?;
                for key in MOSS_PREVIEW_SETTINGS {
                    fields.remove(key);
                }
            }
            payload["mossSampler"] = json!(sampler);
        }
        set_option(payload, "mossAcceleration", self.moss_acceleration.as_deref());
        set_option(payload, "mossSpectrumFlexWindow", self.moss_spectrum_flex_window);
        Ok(())
    }

    pub(in super::super) fn has_edit_fields(&self) -> bool {
        self.init_image.is_some() || self.reference_images.is_some() || self.has_anima_edit_fields()
    }

    pub(in super::super) fn has_anima_edit_fields(&self) -> bool {
        self.denoising_strength.is_some()
            || self.mask_image.is_some()
            || self.mask_prompt.is_some()
            || self.mask_threshold.is_some()
            || self.grow_mask_by.is_some()
            || self.sketch_control.is_some()
            || self.regions.is_some()
    }

    pub(in super::super) fn has_manga_fields(&self) -> bool {
        self.operation.is_some()
            || self.pen_lines.is_some()
            || self.pen_lines_polarity.is_some()
            || self.pen_lines_fit.is_some()
            || self.auto_lines.is_some()
            || self.levels.is_some()
            || self.finish.is_some()
            || self.panel.is_some()
            || self.rewrite.is_some()
    }

    fn apply_edit_options(&self, payload: &mut Value, family: &str) -> Result<()> {
        if !self.has_edit_fields() {
            return Ok(());
        }
        if let Some(init) = &self.init_image {
            if !matches!(family, "anima" | "qwen-image" | "keyframe") {
                return Err(ApiError::invalid("initImage 仅适用于 Anima、Qwen-Image 和 Keyframe 模型"));
            }
            check_uploaded_name(init, "initImage")?;
            payload["initImage"] = json!(init);
        }
        if let Some(references) = &self.reference_images {
            if !matches!(family, "qwen-image" | "keyframe") {
                return Err(ApiError::invalid("referenceImages 仅适用于 Qwen-Image 和 Keyframe 模型"));
            }
            for name in references {
                check_uploaded_name(name, "referenceImages")?;
            }
            payload["referenceImages"] = json!(references);
        }
        if self.has_anima_edit_fields() {
            if family != "anima" {
                return Err(ApiError::invalid(
                    "denoisingStrength、maskImage、maskPrompt、maskThreshold、growMaskBy、sketchControl 和 regions 仅适用于 Anima",
                ));
            }
            if self.denoising_strength.is_some() && self.init_image.is_none() {
                return Err(ApiError::invalid("denoisingStrength 需要同时提供 initImage"));
            }
            if let Some(mask) = &self.mask_image {
                check_uploaded_name(mask, "maskImage")?;
            }
            if let Some(image) = self.sketch_control.as_ref().and_then(|sketch| sketch["image"].as_str()) {
                check_uploaded_name(image, "sketchControl.image")?;
            }
            set_option(payload, "denoisingStrength", self.denoising_strength);
            set_option(payload, "maskImage", self.mask_image.as_deref());
            set_option(payload, "maskPrompt", self.mask_prompt.as_deref());
            set_option(payload, "maskThreshold", self.mask_threshold);
            set_option(payload, "growMaskBy", self.grow_mask_by);
            set_option(payload, "sketchControl", self.sketch_control.as_ref());
            set_option(payload, "regions", self.regions.as_ref());
        }
        Ok(())
    }

    pub(in super::super) fn has_cast(&self) -> bool {
        self.cast.is_some()
            || self.formation.is_some()
            || self.interaction.is_some()
            || self.reference_caption.is_some()
            || self.reference_tags.is_some()
            || self.reference_layout.is_some()
            || self.reference_identity_terms.is_some()
    }

    pub(in super::super) fn is_custom(&self) -> bool {
        self.prompt.is_some()
            || self.layout.is_some()
            || matches!(self.kind.as_deref(), Some("prompt" | "manga"))
            || self.model_id.as_deref() == Some("manga-screen")
    }

    pub(in super::super) fn uses_prompt_only_fields(&self) -> bool {
        self.negative.is_some()
            || self.steps.is_some()
            || self.cfg.is_some()
            || self.sampler.is_some()
            || self.scheduler.is_some()
            || self.has_character_lora()
            || self.layout.is_some()
            || self.reference_images.is_some()
            || self.has_cast()
            || self.has_manga_fields()
    }
}
