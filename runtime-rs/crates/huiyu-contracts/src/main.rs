//! Generate wire types from Rust source without linking Tauri or the inference runtime.
mod http_codegen;

use serde_derive_internals::{
    Ctxt, Derive,
    ast::{Container, Data, Style},
    attr::RenameRule,
};
use std::{collections::BTreeSet, env, fs, path::Path};
use syn::{FnArg, GenericArgument, Item, Pat, PathArguments, ReturnType, Type};

// Explicit opt-in. Only these declarations may cross the frontend boundary.
const SOURCES: &[(&str, &[&str])] = &[
    (
        "runtime-rs/crates/huiyu-storage/src/task_contract.rs",
        &[
            "TaskKind",
            "TaskStatus",
            "RecoveryState",
            "ResultState",
            "DeliveryState",
            "ResultRef",
            "TaskRecord",
            "TaskSummary",
        ],
    ),
    (
        "desktop-tauri/src-tauri/src/live2d_renderer/mod.rs",
        &["OverlayRect"],
    ),
    (
        "desktop-tauri/src-tauri/src/live2d_renderer/alpha_mask.rs",
        &["AlphaMaskSnapshot"],
    ),
    (
        "desktop-tauri/src-tauri/src/window_state.rs",
        &["StartupMode"],
    ),
    (
        "desktop-tauri/src-tauri/src/companion_window.rs",
        &["ReadyKind"],
    ),
    (
        "desktop-tauri/src-tauri/src/credentials.rs",
        &["chat_credential_read", "chat_credential_write"],
    ),
    (
        "desktop-tauri/src-tauri/src/chat_dock.rs",
        &["set_chat_docked", "get_chat_docked"],
    ),
    (
        "desktop-tauri/src-tauri/src/bridge.rs",
        &[
            "companion_mark_ready",
            "companion_set_interactive_regions",
            "companion_set_static_mask",
            "get_startup_mode",
            "set_startup_mode",
            "open_companion_chat",
            "hide_companion_chat",
            "toggle_always_on_top",
            "set_live2d_enabled",
            "is_packaged",
            "notify",
        ],
    ),
    (
        "desktop-tauri/src-tauri/src/updater_cmd.rs",
        &[
            "UpdateOffer",
            "UpdateCheck",
            "desktop_update_check",
            "desktop_update_cancel",
            "desktop_update_install",
            "desktop_update_release_page",
        ],
    ),
];

pub(crate) fn ts(ty: &Type) -> String {
    if let Type::Tuple(tuple) = ty
        && tuple.elems.is_empty()
    {
        return "void".into();
    }
    let Type::Path(path) = ty else {
        panic!("unsupported wire type")
    };
    let part = path.path.segments.last().unwrap();
    let name = part.ident.to_string();
    let args = match &part.arguments {
        PathArguments::None => vec![],
        PathArguments::AngleBracketed(list) => list
            .args
            .iter()
            .map(|arg| {
                let GenericArgument::Type(inner) = arg else {
                    panic!("expected type argument")
                };
                ts(inner)
            })
            .collect(),
        _ => panic!("unsupported wire type {name}"),
    };
    match (name.as_str(), args.as_slice()) {
        ("bool", []) => "boolean".into(),
        ("String" | "PathBuf", []) => "string".into(),
        ("HttpOk", []) => "true".into(),
        ("u8" | "u16" | "u32" | "usize" | "i32" | "u64" | "i64" | "f64", []) => "number".into(),
        ("Value", []) => "unknown".into(),
        ("Map", [key, value]) if key == "string" => format!("Record<string, {value}>"),
        ("Vec", [item]) => format!("Array<{item}>"),
        ("Option", [item]) => format!("{item} | null"),
        ("Arc", [item]) | ("Result", [item, _]) => item.clone(),
        (_, [])
            if SOURCES
                .iter()
                .any(|(_, names)| names.contains(&name.as_str())) =>
        {
            name
        }
        (_, []) if http_codegen::type_name(&name).is_some() => {
            http_codegen::type_name(&name).unwrap().into()
        }
        _ => panic!("unsupported wire type {name}"),
    }
}

fn dto(input: syn::DeriveInput) -> String {
    let cx = Ctxt::new();
    let parsed = Container::from_ast(&cx, &input, Derive::Serialize, &input.ident);
    cx.check().expect("invalid serde attributes");
    let container = parsed.unwrap();
    let name = &input.ident;
    let attrs = &container.attrs;
    assert!(
        matches!(attrs.tag(), serde_derive_internals::attr::TagType::External)
            && !attrs.transparent()
            && attrs.type_from().is_none()
            && attrs.type_try_from().is_none()
            && attrs.type_into().is_none(),
        "custom representation for {name}"
    );
    match container.data {
        Data::Struct(Style::Struct, fields) => {
            let mut out = format!("export interface {name} {{\n");
            for field in fields {
                let attrs = field.attrs;
                assert!(
                    !attrs.flatten()
                        && attrs.serialize_with().is_none()
                        && attrs.deserialize_with().is_none()
                );
                assert!(!attrs.skip_serializing() && !attrs.skip_deserializing());
                let key = &attrs.name().serialize_name().value;
                assert_eq!(key, &attrs.name().deserialize_name().value);
                let mut ty = ts(field.ty);
                let optional = if let Some(skip) = attrs.skip_serializing_if() {
                    assert!(skip.path.segments.last().unwrap().ident == "is_none");
                    ty = ty.strip_suffix(" | null").unwrap().to_owned();
                    "?"
                } else {
                    ""
                };
                out.push_str(&format!("  {key:?}{optional}: {ty}\n"));
            }
            out + "}\n"
        }
        Data::Enum(variants) => {
            let values = variants
                .into_iter()
                .map(|v| {
                    assert!(
                        matches!(v.style, Style::Unit)
                            && !v.attrs.skip_serializing()
                            && !v.attrs.skip_deserializing()
                            && !v.attrs.untagged()
                    );
                    let key = &v.attrs.name().serialize_name().value;
                    assert_eq!(key, &v.attrs.name().deserialize_name().value);
                    format!("{key:?}")
                })
                .collect::<Vec<_>>();
            format!("export type {name} = {}\n", values.join(" | "))
        }
        _ => panic!("unsupported DTO {name}"),
    }
}

fn command(function: syn::ItemFn) -> String {
    let sig = function.sig;
    let name = sig.ident;
    assert!(function.attrs.iter().any(|attr| {
        matches!(&attr.meta, syn::Meta::Path(path) if path.segments.len() == 2 && path.segments[0].ident == "tauri" && path.segments[1].ident == "command")
    }), "missing or customized tauri command {name}");
    let mut args = vec![];
    for input in sig.inputs {
        let FnArg::Typed(arg) = input else {
            panic!("unexpected receiver")
        };
        let Pat::Ident(key) = *arg.pat else {
            panic!("expected named argument")
        };
        if let Type::Path(path) = &*arg.ty
            && matches!(
                path.path
                    .segments
                    .last()
                    .unwrap()
                    .ident
                    .to_string()
                    .as_str(),
                "AppHandle" | "WebviewWindow" | "State"
            )
        {
            continue;
        }
        let key = RenameRule::CamelCase.apply_to_field(&key.ident.to_string());
        args.push(format!("{key}: {}", ts(&arg.ty)));
    }
    let params = if args.is_empty() {
        "[]".into()
    } else {
        format!("[args: {{ {} }}]", args.join(", "))
    };
    let result = match sig.output {
        ReturnType::Default => "void".into(),
        ReturnType::Type(_, ty) => ts(&ty),
    };
    format!("  {name}: {{ params: {params}, result: {result} }}\n")
}

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .unwrap();
    let mut output = String::from(
        "// Generated by huiyu-contracts. Run npm run contracts:generate to update.\n",
    );
    let mut commands = String::from("export interface DesktopCommands {\n");
    for &(file, names) in SOURCES {
        let mut missing: BTreeSet<_> = names.iter().copied().collect();
        let source = fs::read_to_string(root.join(file)).expect(file);
        for item in syn::parse_file(&source).expect(file).items {
            match item {
                Item::Struct(s) if missing.remove(s.ident.to_string().as_str()) => {
                    output.push_str(&dto(s.into()))
                }
                Item::Enum(e) if missing.remove(e.ident.to_string().as_str()) => {
                    output.push_str(&dto(e.into()))
                }
                Item::Fn(f) if missing.remove(f.sig.ident.to_string().as_str()) => {
                    commands.push_str(&command(f))
                }
                _ => {}
            }
        }
        assert!(missing.is_empty(), "{file}: missing {missing:?}");
    }
    output.push_str(&commands);
    output.push_str("}\n");
    let check = env::args().any(|arg| arg == "--check");
    update(root, "types/runtime.generated.ts", output, check);
    update(
        root,
        "types/runtime-http.generated.ts",
        http_codegen::generate(root),
        check,
    );
}

fn update(root: &Path, path: &str, output: String, check: bool) {
    let target = root.join(path);
    if fs::read_to_string(&target).is_ok_and(|s| s.replace("\r\n", "\n") == output) {
        return;
    }
    if check {
        eprintln!("{path} is stale. Run npm run contracts:generate.");
        std::process::exit(1);
    }
    fs::write(target, output).unwrap();
}
