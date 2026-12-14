use super::super::{Settings, adapters, observations};
use super::leases::{acquire_file_lease, identify_loras, lora_path, parse_lora_prompt, resolve_resources, stage_loras};
use super::media::{encode_fast_png, encode_preview_jpeg, fit_image_rgb, pad_image_gray};
use super::payload::{
    anima_hires, anima_text_sigmas, can_keep_anima_for_upscale, configure_anima_refinement, escape_moss_literal_prompt,
    graph_budget, h3_turbo_prompt, h3_video_payload, image_payload, image_sample_progress,
    lightx2v_sigmas, moss_official_sigmas, moss_output_corrupted, set_image_vae_tiling,
    wan_tile_pixels,
};
use super::moss_memory::{MossMemory, moss_activation_reserve, moss_staged_budget_gib};
use super::server::{
    GIB, PreviewCursor, ServerIdentity, WeightPlacement, accepted_job_path,
    anima_activation_reserve, fit_anima_budget, job_error_message, job_poll_path,
    parse_wan_log_metrics, server_args, should_disable_cuda_graphs, should_use_anima_int8,
    should_use_resident_vram, should_use_sage_attn, valid_job_id,
};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use image::{DynamicImage, ImageFormat, Rgb, RgbImage, Rgba};
use serde_json::json;
use std::{collections::BTreeMap, io::Cursor, path::{Path, PathBuf}};
use tokio_util::sync::CancellationToken;

#[test]
fn standalone_ultrasharp_keeps_only_the_same_resident_model_with_headroom() {
    let mut data = json!({"modelId":"anima","hiresOnly":true,"hiresUpscaler":"4x-UltraSharp"});
    let resident = WeightPlacement::AnimaResident;
    let enough = Some(3 * GIB);
    assert!(can_keep_anima_for_upscale(&data, "anima", resident, enough));
    assert!(!can_keep_anima_for_upscale(&data, "other", resident, enough));
    assert!(!can_keep_anima_for_upscale(&data, "anima", WeightPlacement::Disk, enough));
    assert!(!can_keep_anima_for_upscale(&data, "anima", resident, None));
    assert!(!can_keep_anima_for_upscale(&data, "anima", resident, Some(3 * GIB - 1)));
    data["hiresUpscaler"] = json!("Remacri");
    assert!(!can_keep_anima_for_upscale(&data, "anima", resident, enough));
}

#[test]
fn ultrasharp_refinement_uses_dedicated_settings_without_rewriting_prompt_weights() {
    let spec = adapters::model("anima-miaomiao-v1.6-sdcpp").unwrap();
    let data = json!({"width":832,"height":1216,"steps":25,"cfg":4.5,"seed":1,
        "prompt":"(red hair:1.4), [blue]", "negativePrompt":"(blurry:1.2)",
        "sampler":"res_multistep","scheduler":"simple","hiresFix":true,"hiresOnly":true,
        "hiresUpscaler":"4x-UltraSharp","hiresScale":1.5,"hiresDenoise":0.8,"hiresSteps":10,"hiresCfg":5.5});
    let (target, _) = anima_hires(spec, &data).unwrap();
    assert_eq!(target, (1248, 1824));
    let mut payload = image_payload(&json!({"input":data}), spec, vec![], &[], false).unwrap();
    configure_anima_refinement(&mut payload, &data, target, false);
    assert_eq!(payload["prompt"], "(red hair:1.4), [blue]");
    assert_eq!(payload["negative_prompt"], "(blurry:1.2)");
    assert_eq!(payload["sample_params"], json!({"sample_method":"euler","scheduler":"discrete",
        "sample_steps":10,"guidance":{"txt_cfg":5.5},"flow_shift":3.0}));
    assert_eq!(payload["strength"], 0.8);
}

#[test]
fn step_progress_uses_sampler_total_and_supports_stock_fields() {
    assert_eq!(image_sample_progress(&json!({"stage":"sampling","unit":"steps","completed":7,"total":8}), 10), Some((7, 8)));
    assert_eq!(image_sample_progress(&json!({"unit":"steps","completed":7}), 10), Some((7, 10)));
    assert_eq!(image_sample_progress(&json!({"stage":"vae_decode","unit":"steps","completed":7}), 10), None);
    assert_eq!(image_sample_progress(&json!({"unit":"steps","completed":9,"total":8}), 10), None);
}

#[test]
fn sd_cpp_polls_use_valid_job_ids_and_keep_the_preview_pass() {
    assert!(accepted_job_path(&json!({"id":"job_bad?result=png"})).is_err());
    let path = accepted_job_path(&json!({"id":"job_abc_0001"})).unwrap();
    let high = PreviewCursor::from_json(&json!({"pass":1,"step":8})).unwrap();
    let low = PreviewCursor::from_json(&json!({"pass":2,"step":1})).unwrap();
    assert_ne!(high, low);
    assert_eq!(job_poll_path(&path, "result=status&preview=1", Some(high)),
        "/sdcpp/v1/jobs/job_abc_0001?result=status&preview=1&after_preview=8&after_preview_pass=1");
    assert_eq!(job_poll_path(&path, "result=png", None), "/sdcpp/v1/jobs/job_abc_0001?result=png");
    assert_eq!(job_error_message(&json!({"error":{"message":"failed"}})), "failed");
}

#[test]
fn anima_prewarm_auto_reserves_activation_memory_and_caps_offload_to_available_vram() {
    let mut identity = ServerIdentity {
        runner: "sd-server.exe".into(), backend: "cuda0".into(), model_id: "anima".into(),
        weights: vec![], budget_gib: 8, placement: WeightPlacement::AnimaResident,
        int8_fused: false, has_loras: true, anima_loras: vec![], text_encoder_cpu: false,
    };
    let reserve = anima_activation_reserve(&json!({"width":832,"height":1216}));
    assert_eq!(reserve, GIB);
    assert_eq!(anima_activation_reserve(&json!({"width":832,"height":1216,"hiresFix":true,"hiresScale":2.0})), 2 * GIB);
    fit_anima_budget(&mut identity, 14 * GIB, 12 * GIB, reserve);
    assert_eq!(identity.placement, WeightPlacement::AnimaResident);
    fit_anima_budget(&mut identity, 7 * GIB, 12 * GIB, reserve);
    assert_eq!(identity.placement, WeightPlacement::Disk);
    assert_eq!(identity.budget_gib, 6);
}

#[test]
fn moss_runtime_budget_follows_free_vram_and_reserves_space_for_the_canvas() {
    use WeightPlacement::{Disk, MossCompact, MossResident, MossStaged};
    assert_eq!(moss_activation_reserve(&json!({"width":768,"height":1280})), GIB);
    assert_eq!(moss_activation_reserve(&json!({"width":1536,"height":1536})), 2 * GIB);
    let select = |preferred, free: Option<u64>, reserve| MossMemory::fit(
        preferred, 8, Some(16 * GIB), free.map(|free| free * GIB), reserve * GIB,
    );
    assert_eq!(select(MossStaged, None, 1), MossMemory { placement: MossStaged, budget_gib: 12 });
    assert_eq!(select(MossStaged, Some(13), 1), MossMemory { placement: MossStaged, budget_gib: 12 });
    assert_eq!(select(MossStaged, Some(13), 2), MossMemory { placement: MossStaged, budget_gib: 11 });
    assert_eq!(select(MossResident, Some(15), 1), MossMemory { placement: MossResident, budget_gib: 8 });
    assert_eq!(select(MossResident, Some(14), 2), MossMemory { placement: MossStaged, budget_gib: 12 });
    assert_eq!(select(MossStaged, Some(9), 2), MossMemory { placement: MossCompact, budget_gib: 6 });
    assert_eq!(select(Disk, Some(1), 2), MossMemory { placement: Disk, budget_gib: 1 });
}

#[test]
fn h3_video_arguments_and_turbo_binding() {
    let root = std::env::current_dir().unwrap().join("models");
    let components = adapters::h3_sd_assets(4).unwrap().into_iter()
        .map(|asset| (asset.flag.to_owned(), (root.join(asset.path), asset.sha256.into())))
        .collect();
    let loras = root.join("minimax-h3/loras");
    let args = server_args("cuda0", false, false, &components, 10, WeightPlacement::Disk, false, false, true, None, Some(&loras)).unwrap();
    for flag in ["--audio-vae", "--vae", "--diffusion-model", "--llm", "--sage-attn", "--mmap"] {
        assert!(args.iter().any(|argument| argument == flag), "{flag}");
    }
    assert!(args.windows(2).any(|pair| pair[0] == "--lora-model-dir" && Path::new(&pair[1]) == loras));
    assert!(args.windows(2).any(|pair| pair == ["--max-vram", "cuda0=10"]));
    assert!(args.windows(2).any(|pair| pair == ["--params-backend", "disk"]));
    assert!(args.windows(2).any(|pair| pair == ["--flash-attn", "on"]));
    assert!(!args.iter().any(|arg| arg == "--turbo-lora"));
    for steps in [4, 8] {
        assert_eq!(h3_turbo_prompt("a waterfall", steps).unwrap(), format!("a waterfall <lora:turbo-{steps}:1.0>"));
        let payload = h3_video_payload(&json!({"prompt":"a waterfall","steps":steps})).unwrap();
        assert_eq!(payload["prompt"], "a waterfall");
        assert_eq!(payload["lora"][0]["path"], format!("turbo-{steps}.safetensors"));
        assert_eq!(payload["sample_params"]["sample_steps"], steps);
        assert_eq!(payload["sample_params"]["guidance"]["txt_cfg"], 1.0);
    }
    assert!(h3_turbo_prompt("a waterfall <lora:../other:1.0>", 4).is_err());
    assert!(h3_turbo_prompt("a waterfall", 2).is_err());
}

#[test]
fn anima_lora_reuse_is_bound_to_order_strength_and_verified_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("loras");
    std::fs::create_dir(&root).unwrap();
    let first = root.join("first.safetensors");
    let second = root.join("second.safetensors");
    std::fs::write(&first, b"first LoRA").unwrap();
    std::fs::write(&second, b"second LoRA").unwrap();
    let entries = [json!({"path":first,"strength":0.8}), json!({"path":second,"strength":1.0})];
    let cancel = CancellationToken::new();
    let identity = identify_loras(&root, &entries, &cancel).unwrap();
    assert_eq!(identity, identify_loras(&root, &entries, &cancel).unwrap());
    let cache = temp.path().join("cache");
    let (target, leases) = stage_loras(&root, &cache, &entries, &identity, &cancel).unwrap();
    assert_eq!(std::fs::read(target.join("first.safetensors")).unwrap(), b"first LoRA");
    drop(leases);

    let reversed = [entries[1].clone(), entries[0].clone()];
    assert_ne!(identity, identify_loras(&root, &reversed, &cancel).unwrap());
    let mut stronger = entries.clone();
    stronger[0]["strength"] = json!(0.9);
    assert_ne!(identity, identify_loras(&root, &stronger, &cancel).unwrap());

    std::fs::write(&first, b"replacement LoRA").unwrap();
    assert_ne!(identity, identify_loras(&root, &entries, &cancel).unwrap());
    let error = stage_loras(&root, &cache, &entries, &identity, &cancel).err().unwrap();
    assert_eq!(error.code, "MODEL_CHANGED");
}

#[test]
fn pinned_sdcpp_release_and_backend_arguments() {
    let manifest = adapters::sd_cpp_runtime_manifest();
    let legacy = &adapters::manifest()["keyframeRuntime"];
    assert_eq!(manifest["release"], "master-1199-6f3aac6");
    assert_eq!(legacy["release"], manifest["release"]);
    let cuda = &manifest["variants"][0];
    let vulkan = &manifest["variants"][1];
    assert_eq!(cuda["runtimeId"], "sdcpp-master-1199-6f3aac6-cuda12");
    assert_eq!(vulkan["runtimeId"], "sdcpp-master-1199-6f3aac6-vulkan");
    assert_eq!(cuda["downloadBytes"], 993089831);
    assert_eq!(vulkan["downloadBytes"], 32507865);
    assert_eq!(cuda["requiredFreeBytes"], 2600000000_u64);
    assert_eq!(vulkan["requiredFreeBytes"], 268435456);
    assert_eq!(cuda["serverFiles"].as_object().unwrap().len(), 23);
    assert_eq!(vulkan["serverFiles"].as_object().unwrap().len(), 20);
    assert_eq!(cuda["serverFiles"], legacy["serverFiles"]);
    for (file, archive) in cuda["files"].as_array().unwrap().iter().zip(legacy["archives"].as_array().unwrap()) {
        for key in ["bytes", "sha256", "url"] { assert_eq!(file[key], archive[key]); }
    }
    assert_eq!(cuda["files"][0]["sha256"], "a90bcee62d686bc1c00863085ad007b638fe9ec2d2dd666e1ef2dcedfbac22fb");
    assert_eq!(cuda["files"][1]["sha256"], "fe20366827d357c00797eebb58244dddab7fd9a348d70090c3871004c320f38d");
    assert_eq!(vulkan["files"][0]["sha256"], "eede8c37f9d9131bb84af81b16b6dbc8444668e593db9b53701249712b2a9869");

    let qwen = adapters::model("qwen-image-2.1-manga-int8").unwrap();
    let dir = std::env::current_dir().unwrap().join("validated-loras");
    let args = server_args("cuda0", false, false, &BTreeMap::new(), 12, WeightPlacement::Disk, false, false, true, qwen["modelArgs"].as_str(), Some(&dir)).unwrap();
    assert!(args.iter().any(|arg| arg == "--sage-attn"));
    assert!(args.windows(2).any(|pair| pair == ["--model-args", "qwen_image_2_1_prefix_cache=on"]));
    assert!(args.windows(2).any(|pair| pair[0] == "--lora-model-dir" && Path::new(&pair[1]) == dir));
    assert!(args.windows(2).any(|pair| pair == ["--max-vram", "cuda0=12"]));
    assert!(args.windows(2).any(|pair| pair == ["--conditioning-cache-size", "32"]));
    let args = server_args("vulkan0", false, false, &BTreeMap::new(), 8, WeightPlacement::Disk, false, false, true, None, None).unwrap();
    assert!(!args.iter().any(|arg| ["--sage-attn", "--model-args", "--lora-model-dir"].contains(&arg.as_str())));
    #[cfg(windows)]
    {
        let weights = BTreeMap::from([("diffusion-model".to_owned(), (PathBuf::from(r"\\?\C:\models\weights.safetensors"), String::new()))]);
        let args = server_args("cuda0", false, false, &weights, 8, WeightPlacement::Disk, false, false, true, None, None).unwrap();
        assert!(args.windows(2).any(|pair| pair == ["--diffusion-model", r"C:\models\weights.safetensors"]));
    }
}

#[test]
fn anima_server_args_switch_between_resident_and_disk_parameters() {
    let components = BTreeMap::new();
    assert!(!should_use_sage_attn("anima-miaomiao-v1.6-sdcpp"));
    assert!(!should_use_sage_attn("moss-miaomiao-base-v1.1-sdcpp"));
    assert!(should_use_sage_attn("qwen-image-2.1-manga-int8"));

    let resident_prepacked = server_args("cuda0", false, false, &components, 8, WeightPlacement::AnimaResident, true, true, false, None, None).unwrap();
    assert_eq!(resident_prepacked, [
        "--backend", "cuda0", "--eager-load", "--mmap",
        "--linear-type", "dit=i8", "--conditioning-cache-size", "32",
        "--flash-attn", "on", "--rng", "cpu",
    ]);
    let resident_fallback = server_args("cuda0", false, false, &components, 8, WeightPlacement::AnimaResident, true, false, false, None, None).unwrap();
    assert_eq!(resident_fallback, [
        "--backend", "cuda0", "--eager-load", "--mmap",
        "--type", "q8_0", "--linear-type", "dit=i8", "--conditioning-cache-size", "32",
        "--flash-attn", "on", "--rng", "cpu",
    ]);
    let resident_bf16 = server_args("cuda0", false, false, &components, 8, WeightPlacement::AnimaResident, false, false, false, None, None).unwrap();
    assert_eq!(resident_bf16, [
        "--backend", "cuda0", "--eager-load", "--mmap", "--conditioning-cache-size", "32",
        "--flash-attn", "on", "--rng", "cpu",
    ]);
    let offload = server_args("cuda0", false, false, &components, 8, WeightPlacement::Disk, false, false, false, None, None).unwrap();
    assert_eq!(offload, [
        "--backend", "cuda0", "--max-vram", "cuda0=8", "--params-backend", "disk",
        "--mmap", "--disable-prefetch", "--conditioning-cache-size", "32", "--flash-attn", "on", "--rng", "cpu",
    ]);
}

#[test]
fn cuda_graphs_policy_allows_stable_resident_and_staged_paths_only() {
    use WeightPlacement::*;
    for safe in [AnimaResident, MossResident, MossStaged] {
        assert!(!should_disable_cuda_graphs("cuda0", safe, false, false, None));
        assert!(should_disable_cuda_graphs("cuda0", safe, true, false, None));
        assert!(should_disable_cuda_graphs("cuda0", safe, false, true, None));
        assert!(should_disable_cuda_graphs("cuda0", safe, false, false, Some("0")));
    }
    for streaming in [Disk, MossCompact] {
        assert!(should_disable_cuda_graphs("cuda0", streaming, false, false, None));
        assert!(!should_disable_cuda_graphs("cuda0", streaming, false, false, Some("1")));
    }
    assert!(!should_disable_cuda_graphs("vulkan0", Disk, true, true, Some("0")));
}

#[test]
fn anima_resident_vram_requires_cuda_and_model_specific_headroom() {
    let standard_id = "anima-base-v1.0-sdcpp";
    let large_id = "anima-miaomiao-2.9b-beta1.1-sdcpp";
    let spec = adapters::model(standard_id).unwrap();
    let gib = |value: u64| value * 1024 * 1024 * 1024;
    for (id, diffusion_bytes, int8_fused, minimum_gib) in [
        (standard_id, 5_000_000_000, true, 10),
        (standard_id, 5_000_000_001, true, 12),
        (large_id, 5_000_000_000, true, 12),
        (standard_id, 5_000_000_000, false, 12),
        (large_id, 5_000_000_000, false, 14),
    ] {
        let allowed = |backend, policy, vram_bytes| {
            should_use_resident_vram(spec, id, Some(diffusion_bytes), backend, policy, int8_fused, || vram_bytes)
        };
        for policy in ["auto", "resident"] {
            assert!(allowed("cuda0", policy, Some(gib(16))));
            assert!(allowed("cuda0", policy, Some(gib(minimum_gib))));
            assert!(!allowed("cuda0", policy, Some(gib(minimum_gib) - 1)));
            assert!(!allowed("cuda0", policy, Some(gib(8))));
            assert!(!allowed("cuda0", policy, None));
            assert!(!allowed("vulkan0", policy, Some(gib(16))));
        }
        assert!(!allowed("cuda0", "offload", Some(gib(16))));
    }
    assert!(should_use_anima_int8(spec, "cuda0", false));
    assert!(should_use_anima_int8(spec, "cuda0", true));
    assert!(!should_use_anima_int8(spec, "vulkan0", false));
    let moss_id = "moss-image-base-sdcpp";
    let moss = adapters::model(moss_id).unwrap();
    assert!(!should_use_resident_vram(moss, moss_id, Some(6_000_000_000), "cuda0", "resident", false, || Some(gib(16))));
    assert!(!should_use_anima_int8(moss, "cuda0", false));
}

#[test]
fn moss_placement_respects_adapter_policy_and_preserves_int8_weights() {
    use WeightPlacement::*;
    let choose = |device, policy, gib| WeightPlacement::moss(
        device, policy, Some(5_413_701_910), Some(gib * (1u64 << 30) - (10 << 20)),
    );
    assert_eq!(choose("cuda0", "offload", 16), MossStaged);
    assert_eq!(choose("cuda0", "resident", 16), MossResident);
    assert_eq!(choose("cuda0", "resident", 12), MossStaged);
    assert_eq!(choose("cuda0", "resident", 8), MossCompact);
    assert_eq!(choose("vulkan0", "resident", 16), Disk);
    assert_eq!(WeightPlacement::moss("cuda0", "resident", None, Some(24 << 30)), Disk);
    assert_eq!(WeightPlacement::moss("cuda0", "resident", Some(6_000_000_000), Some(24 << 30)), Disk);
    assert_eq!(WeightPlacement::moss("cuda0", "offload", Some(5_413_701_910), None), Disk);
    let fixed = std::env::var_os("AICS_MOSS_ADAPTIVE_IDLE").as_deref() == Some(std::ffi::OsStr::new("0"));
    for (mode, ttl) in [
        (MossStaged, Some(if fixed { "30" } else { "45" })),
        (MossCompact, Some(if fixed { "12" } else { "24" })),
        (MossResident, None),
    ] {
        let args = server_args("cuda0", false, false, &BTreeMap::new(), 8, mode, false, false, false, None, None).unwrap();
        assert!(!args.iter().any(|arg| matches!(arg.as_str(), "--type" | "--linear-type" | "--params-backend" | "--sage-attn")));
        assert!(args.windows(2).any(|p| p == ["--flash-attn", "on"]));
        assert!(args.windows(2).any(|p| p == ["--conditioning-cache-size", "32"]));
        assert_eq!(args.windows(2).any(|p| p == ["--max-vram", "cuda0=8"]), mode != MossResident);
        let actual = args.windows(2).find(|p| p[0] == "--weight-residency-ttl").map(|p| p[1].as_str());
        assert_eq!(actual, ttl);
        assert_eq!(args.iter().any(|arg| arg == "--eager-load"), mode == MossResident);
    }
}

#[test]
fn anima_observation_keeps_only_typed_packing_evidence() {
    let mut raw = json!({"adapter":"anima-miaomiao-v1.6-sdcpp", "modelSha256":"b".repeat(64),
        "runner":"sd-cpp","memoryPolicy":"resident","weightReuse":true,
        "quantization":"w8a8-int8","animaPrepacked":true,"cudaKernels":"ada-h256-v1"});
    let result = observations::capture(&raw);
    assert_eq!(result["animaPrepacked"], true);
    assert_eq!(result["cudaKernels"], "ada-h256-v1");
    assert_eq!(result["performanceVerified"], false);
    raw["cudaKernels"] = json!("ada-h256-ext-v1");
    assert_eq!(observations::capture(&raw)["cudaKernels"], "ada-h256-ext-v1");
    raw["animaPrepacked"] = json!("yes");
    assert!(observations::capture(&raw).get("animaPrepacked").is_none());
    assert!(observations::capture(&raw).get("cudaKernels").is_none());
    raw["animaPrepacked"] = json!(true);
    raw["cudaKernels"] = json!("ada-h256-v1");
    raw["adapter"] = json!("moss-image-base-sdcpp");
    assert!(observations::capture(&raw).get("animaPrepacked").is_none());
    assert_eq!(observations::capture(&raw)["cudaKernels"], "ada-h256-v1");
    raw["cudaKernels"] = json!("unknown");
    assert!(observations::capture(&raw).get("cudaKernels").is_none());
}

#[test]
fn sd_cpp_image_payload_maps_editing_sampling_and_loras() {
    let qwen = adapters::model("qwen-image-2.1-manga-int8").unwrap();
    let mut request = json!({"input":{"prompt":"story", "steps":8, "cfg":1, "width":512,"height":512,"seed":1}});
    let text = image_payload(&request, qwen, vec![], &[], false).unwrap();
    assert!(text.get("ref_images").is_none());
    assert_eq!(text["sample_params"]["custom_sigmas"].as_array().unwrap().len(), 9);
    let edit = image_payload(&request, qwen, vec!["source".into(), "reference".into()], &[], false).unwrap();
    assert_eq!(edit["ref_images"], json!(["source", "reference"]));

    let anima = adapters::model("anima-base-v1.0-sdcpp").unwrap();
    request["input"]["prompt"] = json!("story <lora:ink-v1:0.75>");
    request["input"]["negativePrompt"] = json!("blurry");
    request["input"]["sampler"] = json!("res_multistep");
    request["input"]["scheduler"] = json!("normal");
    request["input"]["denoisingStrength"] = json!(0.65);
    let loras = [json!({"path":"selected/ink-v1.safetensors","strength":0.75})];
    let edit = image_payload(&request, anima, vec!["source".into()], &loras, false).unwrap();
    assert_eq!(edit["init_image"], "source");
    assert_eq!(edit["strength"], 0.65);
    assert_eq!(edit["negative_prompt"], "blurry");
    assert_eq!(edit["sample_params"]["sample_method"], "res_multistep");
    assert_eq!(edit["sample_params"]["scheduler"], "discrete");
    assert_eq!(edit["prompt"], "story");
    assert_eq!(edit["lora"][0], json!({"path":"ink-v1.safetensors","multiplier":0.75,"is_high_noise":false}));
}

#[test]
fn moss_image_payload_sets_spectrum_only_when_requested() {
    let spec = adapters::model("moss-image-base-sdcpp").unwrap();
    let mut request = json!({"input":{"prompt":"art","mossAcceleration":"spectrum","mossSpectrumFlexWindow":0.75}});
    let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
    assert_eq!(payload["cache_mode"], "spectrum");
    assert_eq!(payload["cache_option"], "warmup=8,window=2,flex=0.75,stop=0.80");
    assert!(payload["sample_params"].get("cache_mode").is_none());

    request["input"]["mossAcceleration"] = json!("off");
    let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
    assert!(payload.get("cache_mode").is_none());
    assert!(payload.get("cache_option").is_none());

    request["input"]["mossAcceleration"] = json!("spectrum");
    request["input"]["steps"] = json!(30);
    request["input"]["mossSpectrumFlexWindow"] = json!(0.00);
    let payload = image_payload(&request, spec, vec![], &[], true).unwrap();
    assert_eq!(payload["sample_params"]["sample_method"], "euler");
    assert_eq!(payload["sample_params"]["sample_steps"], 30);
    let sigmas = payload["sample_params"]["custom_sigmas"].as_array().unwrap();
    assert_eq!(sigmas.len(), 31);
    assert_eq!(sigmas[0], 1.0);
    assert_eq!(sigmas[29], 0.024);
    assert_eq!(sigmas[30], 0.0);
    assert_eq!(payload["vae_tiling_params"], json!({"enabled": true, "tile_size_w": 512, "tile_size_h": 512}));
    assert_eq!(payload["cache_option"], "warmup=8,window=2,flex=0.00,stop=0.80");

    request["input"]["mossSampler"] = json!("er-sde");
    request["input"]["mossAcceleration"] = json!("off");
    let preview = image_payload(&request, spec, vec![], &[], true).unwrap();
    assert_eq!(preview["sample_params"]["sample_method"], "er_sde");
    assert!(preview["sample_params"].get("custom_sigmas").is_none());
    assert_eq!(preview["vae_tiling_params"], json!({"enabled": true, "tile_size_w": 512, "tile_size_h": 512}));

    assert_eq!(moss_staged_budget_gib(Some(16 << 30), 8), 12);
    assert_eq!(moss_staged_budget_gib(Some(12 << 30), 8), 8);
}

#[test]
fn anima_image_payload_tiles_when_offloaded_or_either_side_is_large() {
    let spec = adapters::model("anima-base-v1.0-sdcpp").unwrap();
    for (width, height, resident_vram, tiled) in [
        (832, 1216, true, false),
        (1536, 1536, true, false),
        (2048, 2048, true, true),
        (832, 1216, false, true),
    ] {
        let request = json!({"input":{"prompt":"art","width":width,"height":height}});
        let payload = image_payload(&request, spec, vec![], &[], resident_vram).unwrap();
        assert_eq!(payload["vae_tiling_params"]["enabled"], tiled);
    }
    let request = json!({"input":{"prompt":"art","width":832,"height":1216}});
    let mut payload = image_payload(&request, spec, vec![], &[], true).unwrap();
    payload["width"] = json!(1024);
    payload["height"] = json!(1600);
    set_image_vae_tiling(&mut payload, true);
    assert_eq!(payload["vae_tiling_params"]["enabled"], true);
}

#[test]
fn anima_quality_text_schedules_match_python_without_changing_refinement() {
    // Reference values from the installed Python Anima FlowMatch scheduler.
    for (scheduler, last) in [("normal", 0.008928572), ("sgm_uniform", 0.101340041)] {
        let sigmas = anima_text_sigmas(scheduler, 30).unwrap();
        assert_eq!(sigmas.len(), 31);
        assert_eq!((sigmas[0], sigmas[30]), (1.0, 0.0));
        assert!((sigmas[29] - last).abs() < 1e-7, "{scheduler}");
        assert!(sigmas.windows(2).all(|pair| pair[0] > pair[1]));
    }
    assert_eq!(anima_text_sigmas("normal", 1), Some(vec![1.0, 0.0]));
    assert!(anima_text_sigmas("simple", 30).is_none());

    let spec = adapters::model("anima-miaomiao-v1.6-sdcpp").unwrap();
    let mut request = json!({"input":{"prompt":"art", "steps":30, "scheduler":"normal"}});
    let payload = image_payload(&request, spec, vec![], &[], true).unwrap();
    assert_eq!(payload["sample_params"]["custom_sigmas"], json!(anima_text_sigmas("normal", 30)));
    let edit = image_payload(&request, spec, vec!["init".into()], &[], true).unwrap();
    assert!(edit["sample_params"].get("custom_sigmas").is_none());
    request["input"]["hiresFix"] = json!(true);
    let hires = image_payload(&request, spec, vec![], &[], true).unwrap();
    assert!(hires["sample_params"].get("custom_sigmas").is_none());
}

#[test]
fn anima_image_payload_sets_easycache_only_when_enabled() {
    let spec = adapters::model("anima-base-v1.0-sdcpp").unwrap();
    let mut request = json!({"input":{"prompt":"art","teaCache":true}});
    let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
    assert_eq!(payload["cache_mode"], "easycache");
    assert_eq!(payload["cache_option"], "threshold=0.100,start=0.12,end=0.95");
    assert!(payload["sample_params"].get("cache_mode").is_none());

    for (threshold, expected) in [
        (0.10, "threshold=0.100,start=0.12,end=0.95"),
        (0.12, "threshold=0.120,start=0.12,end=0.95"),
        (0.15, "threshold=0.150,start=0.12,end=0.95"),
        (0.18, "threshold=0.180,start=0.10,end=0.95"),
        (0.20, "threshold=0.200,start=0.10,end=0.95"),
    ] {
        request["input"]["teaCacheThresh"] = json!(threshold);
        let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
        assert_eq!(payload["cache_option"], expected);
    }

    request["input"]["teaCache"] = json!(false);
    let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
    assert!(payload.get("cache_mode").is_none());
    assert!(payload.get("cache_option").is_none());
}

#[test]
fn resolve_miaomiao_selects_the_exact_checkpoint_sha256() {
    use adapters::sd_cpp_test_files::{model_assets, runtime, sized_file};

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let id = "anima-miaomiao-2.9b-beta1.1-sdcpp";
    let model_dir = root.join(id);
    runtime(root);
    model_assets(root, id);
    let path = model_dir.join("miaomiaoHarem_29BBETA11.safetensors");
    for (bytes, sha256) in [
        (5_843_203_272, "0fb5286099cb6059c5be09c1eb50d222ac6eae9626d761166b7514f8e38ded12"),
        (5_843_202_344, "1ebb6820fa4095b2ea391850b06f7e2091eb603212229b36285a6e09d3a609d3"),
    ] {
        sized_file(&path, b"fixture", bytes);
        let (_, _, components) = resolve_resources(root, &model_dir, id, None).unwrap();
        assert_eq!(components["diffusion-model"], (path.canonicalize().unwrap(), sha256.into()));
    }
    let (_, _, components) = resolve_resources(root, &model_dir, id, None).unwrap();
    let (path_to_verify, sha256) = &components["diffusion-model"];
    let error = acquire_file_lease(path_to_verify, sha256, &CancellationToken::new())
        .err().unwrap();
    assert_eq!(error.code, "MODEL_INVALID");
    assert!(error.message.contains("SHA-256"));

    sized_file(&path, b"fixture", 5_843_202_345);
    assert_eq!(resolve_resources(root, &model_dir, id, None).err().unwrap().code, "MODEL_INCOMPLETE");
}

#[test]
fn moss_uses_legacy_weights_tokenizer_and_native_sampling_contract() {
    use adapters::sd_cpp_test_files::{model_assets, runtime, sized_file};

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let id = "moss-miaomiao-base-v1.1-sdcpp";
    let legacy = root.join("moss-miaomiao-base-v1.1");
    let diffusion = legacy.join("transformer/miaomiaoHaremMOSS_baseV11_int8.safetensors");
    let tokenizer = legacy.join("tokenizer/tokenizer.json");
    runtime(root);
    for asset in adapters::sd_cpp_assets(id).unwrap() {
        let path = match asset.flag {
            "diffusion-model" => diffusion.clone(),
            "tokenizer" => tokenizer.clone(),
            _ => root.join(&asset.path),
        };
        sized_file(&path, b"test fixture", asset.bytes);
    }
    let (_, _, components) = resolve_resources(root, &legacy, id, None).unwrap();
    assert_eq!(components["diffusion-model"].0, diffusion.canonicalize().unwrap());
    assert_eq!(components["tokenizer"].0, tokenizer.canonicalize().unwrap());
    assert!(!root.join(id).exists());
    assert!(!root.join("_shared/moss-qwen35-tokenizer.json").exists());
    let args = server_args("cuda0", false, false, &components, 8, WeightPlacement::Disk, false, false, false, None, None).unwrap();
    for flag in ["--diffusion-model", "--llm", "--vae", "--tokenizer"] {
        assert!(args.windows(2).any(|pair| pair[0] == flag && Path::new(&pair[1]).is_file()), "{flag}");
    }
    model_assets(root, id);
    let (_, _, components) = resolve_resources(root, &root.join(id), id, None).unwrap();
    assert!(components["diffusion-model"].0.starts_with(root.join(id).canonicalize().unwrap()));
    assert!(components["tokenizer"].0.starts_with(root.join("_shared").canonicalize().unwrap()));

    let mut request = json!({"input":{"prompt":"art","negativePrompt":"blur","width":768,"height":1280,"seed":5}});
    let spec = adapters::model(id).unwrap();
    let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
    assert_eq!(payload["negative_prompt"], "blur");
    assert_eq!(payload["sample_params"], json!({
        "sample_method":"euler","sample_steps":50,"scheduler":"discrete","flow_shift":5,
        "custom_sigmas":moss_official_sigmas(50, 5.0),
        "guidance":{"txt_cfg":3.5}
    }));
    request["input"]["mossSampler"] = json!("er-sde");
    let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
    assert_eq!(payload["sample_params"], json!({
        "sample_method":"er_sde","sample_steps":25,"scheduler":"simple","flow_shift":5,
        "guidance":{"txt_cfg":2.5}
    }));
    request["input"]["cfg"] = json!(4.0);
    request["input"]["steps"] = json!(30);
    let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
    assert_eq!(payload["sample_params"]["guidance"]["txt_cfg"], 4.0);
    assert_eq!(payload["sample_params"]["sample_steps"], 30);
}

#[test]
fn moss_escapes_literal_delimiters_and_supports_cpu_te_fallback() {
    assert_eq!(
        escape_moss_literal_prompt(r#"rossi (arknights), \(already\), {"bbox": [64, 96, 1216, 672]}"#),
        r#"rossi \(arknights\), \(already\), {"bbox": \[64, 96, 1216, 672\]}"#
    );
    let spec = adapters::model("moss-miaomiao-base-v1.1-sdcpp").unwrap();
    let request = json!({"input":{
        "prompt": "1girl, rossi (arknights), overhead shot, [64, 96]",
        "negativePrompt": "(bad), [abstract]",
        "width": 768,
        "height": 1280,
        "seed": 5
    }});
    let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
    assert_eq!(payload["prompt"], r"1girl, rossi \(arknights\), overhead shot, \[64, 96\]");
    // Negative prompt keeps intentional emphasis syntax intact.
    assert_eq!(payload["negative_prompt"], "(bad), [abstract]");

    // CPU text encoder fallback keeps GPU max-vram and BF16 FlashAttention (no SageAttn on MOSS).
    let args = server_args("cuda0", true, false, &BTreeMap::new(), 12, WeightPlacement::MossStaged, false, false, false, None, None).unwrap();
    assert!(args.windows(2).any(|p| p == ["--backend", "cuda0,te=cpu"]));
    assert!(args.windows(2).any(|p| p == ["--max-vram", "cuda0=12"]));
    assert!(args.windows(2).any(|p| p == ["--flash-attn", "on"]));
    assert!(!args.iter().any(|arg| arg == "--sage-attn"));

    // Clean smooth image (even emerald green) is never flagged as corrupted.
    let smooth_green = DynamicImage::ImageRgb8(RgbImage::from_fn(64, 64, |x, y| {
        Rgb([(20 + x / 4) as u8, (180 + y / 4) as u8, (40 + x / 4) as u8])
    }));
    assert!(!moss_output_corrupted(&smooth_green));

    // Catastrophic neon-green clipped high-frequency striped corruption is detected.
    let corrupted = DynamicImage::ImageRgb8(RgbImage::from_fn(64, 64, |x, y| {
        if (x + y) % 2 == 0 {
            Rgb([0, 255, 10])
        } else {
            Rgb([255, 255, 240])
        }
    }));
    assert!(moss_output_corrupted(&corrupted));
}

#[test]
fn lora_tags_and_paths_reject_filename_injection() {
    assert_eq!(parse_lora_prompt("art <lora:ink_01:0.75><lora:detail:-0.5>").unwrap(),
        ("art".into(), vec![("ink_01", 0.75), ("detail", -0.5)]));
    for tag in [
        "<lora:../ink:1>", "<lora:C:\\ink:1>", "<lora:ink:1:2>", "<lora:ink:1",
        "<lora:ink:3>", "<lora:NUL:1>", "<lora:ink:NaN>", "<LORA:ink:1>",
        "<lora:ink:1><lora:INK:1>", "<lora:ink.safetensors:1>", "<lora:ink:1><lora:../../path:1>"
    ] {
        assert!(parse_lora_prompt(tag).is_err(), "{tag}");
    }
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("loras");
    std::fs::create_dir(&root).unwrap();
    let path = root.join("ink_01.safetensors");
    std::fs::write(&path, b"selected").unwrap();
    assert_eq!(lora_path(&root, "ink_01").unwrap(), path);
    assert!(lora_path(&root, "../outside").is_err());
    let loras = [json!({"path":path,"strength":1})];
    let cache = temp.path().join("cache");
    let cancel = CancellationToken::new();
    let identified = identify_loras(&root, &loras, &cancel).unwrap();
    let (target, _leases) = stage_loras(&root, &cache, &loras, &identified, &cancel).unwrap();
    assert_eq!(std::fs::read(target.join("ink_01.safetensors")).unwrap(), b"selected");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&path, root.join("linked.safetensors")).unwrap();
        assert!(lora_path(&root, "linked").is_err());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::symlink_file;
        // Developer Mode or SeCreateSymbolicLinkPrivilege is needed on Windows.
        if symlink_file(&path, root.join("linked.safetensors")).is_ok() {
            assert!(lora_path(&root, "linked").is_err());
        }
    }
}

#[test]
fn wan_graph_budget_and_tile_pixels_match_tiers_and_tokens() {
    let spec = adapters::model("wan2.2-i2v-a14b-gguf").expect("wan spec");
    let b_cons =
        graph_budget(&json!({"width": 832, "height": 480, "frames": 33}), spec, "conservative");
    assert_eq!(b_cons, spec["graphBudgetGiB"]["conservative480"].as_u64().unwrap());
    assert_eq!(wan_tile_pixels("conservative", b_cons, spec), 128);

    let b_bal =
        graph_budget(&json!({"width": 832, "height": 480, "frames": 33}), spec, "balanced");
    assert_eq!(b_bal, spec["graphBudgetGiB"]["balanced480"].as_u64().unwrap());
    assert_eq!(wan_tile_pixels("balanced", b_bal, spec), 256);

    let b_high =
        graph_budget(&json!({"width": 832, "height": 480, "frames": 49}), spec, "balanced");
    assert_eq!(b_high, spec["graphBudgetGiB"]["highTokenCount"].as_u64().unwrap());
    assert_eq!(wan_tile_pixels("balanced", b_high, spec), 256);

    let b_720 =
        graph_budget(&json!({"width": 1280, "height": 720, "frames": 81}), spec, "balanced");
    assert_eq!(b_720, spec["graphBudgetGiB"]["highTokenCount720"].as_u64().unwrap_or(11));
    assert_eq!(wan_tile_pixels("balanced", b_720, spec), 384);
}

#[test]
fn lightx2v_sigmas_four_steps_matches_python() {
    let sigmas = lightx2v_sigmas(4);
    assert_eq!(sigmas.len(), 5);
    assert!((sigmas[0] - 1.0).abs() < 1e-12);
    assert!((sigmas[1] - 0.9375).abs() < 1e-12);
    assert!((sigmas[2] - (2.5 / 3.0)).abs() < 1e-12);
    assert!((sigmas[3] - 0.625).abs() < 1e-12);
    assert!((sigmas[4] - 0.0).abs() < 1e-12);
}

#[test]
fn image_pad_and_fit_preserve_exact_geometry() {
    let mut src = image::RgbaImage::from_pixel(400, 200, Rgba([255, 0, 0, 255]));
    src.put_pixel(0, 0, Rgba([0, 255, 0, 0]));
    let dyn_img = DynamicImage::ImageRgba8(src);

    let cancel = CancellationToken::new();
    let padded = pad_image_gray(dyn_img.clone(), 1024, 1024, &cancel).unwrap();
    assert_eq!((padded.width(), padded.height()), (1024, 1024));
    let top_left = padded.to_rgb8().get_pixel(0, 0).0;
    assert_eq!(top_left, [127, 127, 127]);

    let fitted = fit_image_rgb(dyn_img, 832, 480, &cancel).unwrap();
    assert_eq!((fitted.width(), fitted.height()), (832, 480));
}

#[test]
fn preview_jpeg_encoding_respects_size_and_dimension_limits() {
    let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(1024, 512, Rgb([64, 128, 192])));
    let png_b64 = encode_fast_png(&img).expect("png");
    let url = encode_preview_jpeg(&png_b64).expect("preview url");
    let encoded = url.strip_prefix("data:image/jpeg;base64,").expect("jpeg prefix");
    let raw = B64.decode(encoded).expect("decode jpeg");
    assert!(raw.len() <= 96 * 1024);
    let dims = image::ImageReader::with_format(Cursor::new(raw), ImageFormat::Jpeg)
        .into_dimensions()
        .expect("jpeg dims");
    assert!(dims.0 <= 384 && dims.1 <= 384);
    assert_eq!(dims, (384, 192));
}

#[test]
fn parse_wan_log_metrics_extracts_passes_vae_and_tensor_loads() {
    let log = "\
[I] loading tensors completed\n\
[I] encode_first_stage completed, taking 450 ms\n\
[I] sampling(high noise) completed, taking 12.5s\n\
[I] loading tensors completed\n\
[I] sampling completed, taking 11.2s\n\
[I] decode_first_stage completed, taking 3.4s\n";
    let metrics = parse_wan_log_metrics(log);
    assert_eq!(metrics.tensor_loads, 2);
    assert_eq!(metrics.expert_times.get("high"), Some(&12.5));
    assert_eq!(metrics.expert_times.get("low"), Some(&11.2));
    assert!((metrics.vae_times["encode"] - 0.45).abs() < 1e-6);
    assert!((metrics.vae_times["decode"] - 3.4).abs() < 1e-6);
}

#[test]
fn sd_cpp_status_requires_zero_python() {
    let temp = tempfile::tempdir().expect("tempdir");
    let models_root = temp.path().join("models");
    let runner_dir = models_root.join("_runners/sd-cpp");
    std::fs::create_dir_all(&runner_dir).expect("runner dir");
    for name in adapters::sd_cpp_runtime_manifest()["variants"][0]["serverFiles"]
        .as_object()
        .unwrap()
        .keys()
    {
        std::fs::write(runner_dir.join(name), b"x").expect("server file");
    }
    assert!(adapters::sd_cpp_runtime_ready(&models_root));

    let settings = Settings {
        engine: "native".into(),
        video_engine: Some("native".into()),
        acceleration: "auto".into(),
        memory_policy: "auto".into(),
        adapter_memory_policy: "offload".into(),
        python: temp.path().join("nonexistent/python.exe"),
        adapter_python: None,
        worker: temp.path().join("nonexistent/worker.py"),
        models_root: models_root.clone(),
        loras_root: temp.path().join("loras"),
        remote_url: String::new(),
        remote_key: String::new(),
        remote_serve: false,
        remote_port: 3211,
        environment_overrides: Vec::new(),
    };
    let status = adapters::Status::new(&settings);
    assert!(status.runtime_error.is_some());
    let wan = status.model("wan2.2-i2v-a14b-gguf");
    let reason = wan["unavailableReason"].as_str().unwrap_or("");
    assert!(
        !reason.contains("Python") && !reason.contains("运行库"),
        "unexpected python requirement for sd-cpp model: {reason}"
    );
}

#[test]
fn file_lease_pins_file_and_detects_validity() {
    let temp = tempfile::tempdir().expect("tempdir");
    let file_path = temp.path().join("weight.bin");
    let payload = b"huiyu-sdcpp-test-weight";
    std::fs::write(&file_path, payload).expect("write");
    let expected = hex::encode(aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, payload).as_ref());
    let cancel = CancellationToken::new();
    let lease = acquire_file_lease(&file_path, &expected, &cancel).expect("lease");
    #[cfg(windows)]
    {
        assert!(lease.valid(), "Windows NTFS file lease should be active and valid");
        // Concurrent write must be denied while lease is held.
        assert!(
            std::fs::OpenOptions::new().write(true).open(&file_path).is_err(),
            "lease must block concurrent writes"
        );
    }
    drop(lease);
    // A failed component must drop every successful sibling's lease too.
    let mut files = BTreeMap::new();
    assert!(super::leases::verify_components(&files, &cancel).is_err());
    files.insert("diffusion-model".into(), (file_path.clone(), expected));
    let other = temp.path().join("encoder.bin");
    std::fs::write(&other, b"unexpected contents").unwrap();
    files.insert("llm".into(), (other, "0".repeat(64)));
    let error = super::leases::verify_components(&files, &cancel).err().expect("bad encoder hash");
    assert_eq!(error.code, "MODEL_INVALID");
    // After dropping lease, writes succeed again.
    assert!(std::fs::OpenOptions::new().write(true).open(&file_path).is_ok());
}

#[test]
fn anima_prewarm_follows_the_pinned_servers_job_id_format() {
    assert!(valid_job_id("job_19b244648e5_00000001"));
    assert!(!valid_job_id("job_1234/../../models"));
}
