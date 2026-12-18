//! HTTP readers and writers use different Serde rules: Option on input accepts
//! missing or null; on output it is nullable *or* omitted according to its skip rule.
use super::ts;
use serde_derive_internals::{
    Ctxt, Derive,
    ast::{Container, Data, Style},
    attr::TagType,
};
use std::{fs, path::Path};
use syn::{GenericArgument, Item, PathArguments, Type};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Direction {
    Read,
    Write,
}
use Direction::{Read, Write};

type Source = (
    &'static str,
    &'static [(&'static str, &'static str, Direction)],
);
// Read = what TS receives; Write = what TS may send. Nothing from an engine or
// credential-bearing request is exported by walking an entire module.
const SOURCES: &[Source] = &[
    (
        "runtime-rs/crates/huiyu-contracts/src/control.rs",
        &[
            (
                "ControlPreferenceRequest",
                "ControlPreferenceRequest",
                Write,
            ),
            ("ControlPreferenceResult", "ControlPreferenceResult", Read),
            ("ControlShareLinkResult", "ControlShareLinkResult", Read),
            ("OperationStatus", "OperationStatus", Read),
            ("ControlOperationView", "ControlOperationView", Read),
            ("MuseTokenReply", "MuseTokenReply", Read),
            ("MuseRelayStorage", "MuseRelayStorage", Read),
            ("MuseRelayCapabilities", "MuseRelayCapabilities", Read),
            ("MuseRelayStatus", "MuseRelayStatus", Read),
            ("InferenceFileChecks", "InferenceFileChecks", Read),
            ("FileCheckBasis", "FileCheckBasis", Read),
            ("ConfigurationCheck", "ConfigurationCheck", Read),
            ("DependencyCheck", "DependencyCheck", Read),
            ("InferenceCheck", "InferenceCheck", Read),
            ("DiscoveryScope", "DiscoveryScope", Read),
            ("InferenceDiagnostics", "InferenceDiagnostics", Read),
        ],
    ),
    (
        "runtime-rs/crates/huiyu-inference/src/generation/native/config.rs",
        &[
            ("Settings", "InferenceSettingsWire", Read),
            ("Settings", "InferenceSettingsInput", Write),
        ],
    ),
    (
        "runtime-rs/crates/huiyu-inference/src/generation/native/local_python.rs",
        &[("Candidate", "LocalPythonCandidateWire", Read)],
    ),
    (
        "runtime-rs/src/control/inference/wire.rs",
        &[
            (
                "InferenceSettingsSnapshot",
                "InferenceSettingsSnapshot",
                Read,
            ),
            ("InferenceDiscoveryWire", "InferenceDiscoveryWire", Read),
            ("InferenceStatusWire", "InferenceStatusWire", Read),
        ],
    ),
    (
        "runtime-rs/src/control/inference_setup.rs",
        &[
            ("PrepareRequest", "PrepareInferenceRuntimeInput", Write),
            ("InspectRequest", "InspectInferenceModelInput", Write),
            ("ImportRequest", "ImportInferenceModelInput", Write),
        ],
    ),
    (
        "runtime-rs/src/control/native_setup.rs",
        &[
            ("Request", "ManagedInferenceRequest", Write),
            (
                "IdentifyCheckpointRequest",
                "IdentifyCheckpointRequest",
                Write,
            ),
        ],
    ),
    (
        "runtime-rs/src/control/native_setup/runners.rs",
        &[("RunnerRequest", "RunnerActionRequest", Write)],
    ),
    (
        "runtime-rs/crates/huiyu-contracts/src/media.rs",
        &[
            ("ImagePrewarmRequest", "ImagePrewarmRequest", Write),
            ("WorkspaceSource", "WorkspaceSource", Write),
            ("WorkspaceImage", "WorkspaceImageRequest", Write),
            ("ImageUploadReply", "ImageUploadReply", Read),
            ("VideoUploadReply", "VideoUploadReply", Read),
            ("VideoPromptPreviewReply", "VideoPromptPreviewReply", Read),
            ("VideoRetryRequest", "VideoRetryRequest", Write),
        ],
    ),
    (
        "runtime-rs/src/images/remote/muse/upscale.rs",
        &[("UpscaleRequest", "MuseUpscaleRequest", Write)],
    ),
    (
        "runtime-rs/crates/huiyu-inference/src/generation/receipts.rs",
        &[("Rejection", "GenerationRequestRejection", Read)],
    ),
];

// Nested references can name a type in the same write direction (WorkspaceSource)
// or the read view of a type with both directions (Settings).
pub(crate) fn type_name(name: &str) -> Option<&'static str> {
    SOURCES
        .iter()
        .flat_map(|(_, entries)| *entries)
        .find(|(rust, _, _)| *rust == name)
        .map(|(_, ts, _)| *ts)
}

fn first_arg(ty: &Type) -> Option<&Type> {
    let Type::Path(p) = ty else {
        return None;
    };
    let PathArguments::AngleBracketed(args) = &p.path.segments.last()?.arguments else {
        return None;
    };
    match args.args.first()? {
        GenericArgument::Type(t) => Some(t),
        _ => None,
    }
}
fn ident(ty: &Type) -> String {
    let Type::Path(p) = ty else {
        panic!("unsupported HTTP type");
    };
    p.path.segments.last().unwrap().ident.to_string()
}

// Only incoming replies get runtime guards. Numeric checks match what JS can
// represent safely; endpoint-specific authority/nonempty/range checks stay with the caller.
fn guard(ty: &Type, expr: &str) -> String {
    let name = ident(ty);
    match name.as_str() {
        "Value" => format!("{expr} !== undefined"),
        "HttpOk" => format!("{expr} === true"),
        "bool" => format!("typeof {expr} === 'boolean'"),
        "String" | "PathBuf" => format!("typeof {expr} === 'string'"),
        "u8" | "u16" | "u32" | "u64" | "usize" => {
            let max = match name.as_str() {
                "u8" => "0xff",
                "u16" => "0xffff",
                "u32" => "0xffffffff",
                _ => "Number.MAX_SAFE_INTEGER",
            };
            format!("uint({expr}, {max})")
        }
        "Option" => format!(
            "({expr} === null || {})",
            guard(first_arg(ty).unwrap(), expr)
        ),
        "Vec" => format!(
            "(Array.isArray({expr}) && {expr}.every(item => {}))",
            guard(first_arg(ty).unwrap(), "item")
        ),
        other => format!(
            "is{}({expr})",
            type_name(other).expect("unsupported HTTP guard")
        ),
    }
}

fn declaration(input: syn::DeriveInput, name: &str, direction: Direction) -> String {
    let read = direction == Read;
    let cx = Ctxt::new();
    let parsed = Container::from_ast(
        &cx,
        &input,
        if read {
            Derive::Serialize
        } else {
            Derive::Deserialize
        },
        &input.ident,
    );
    cx.check().expect("invalid HTTP DTO");
    let parsed = parsed.unwrap();
    let attrs = &parsed.attrs;
    assert!(
        matches!(attrs.tag(), TagType::External)
            && !attrs.transparent()
            && attrs.type_from().is_none()
            && attrs.type_try_from().is_none()
            && attrs.type_into().is_none()
            && attrs.default().is_none(),
        "custom {name}"
    );
    match parsed.data {
        Data::Enum(variants) => {
            let mut values = vec![];
            for variant in variants {
                assert!(matches!(variant.style, Style::Unit) && !variant.attrs.untagged());
                if read && variant.attrs.skip_serializing()
                    || !read && variant.attrs.skip_deserializing()
                {
                    continue;
                }
                if read {
                    values.push(format!("{:?}", variant.attrs.name().serialize_name().value));
                } else {
                    values.extend(
                        variant
                            .attrs
                            .aliases()
                            .iter()
                            .map(|n| format!("{:?}", n.value)),
                    );
                }
            }
            let mut result = format!("export type {name} = {}\n", values.join(" | "));
            if read {
                let check = values
                    .iter()
                    .map(|v| format!("value === {v}"))
                    .collect::<Vec<_>>()
                    .join(" || ");
                result.push_str(&format!("export function is{name}(value: unknown): value is {name} {{\n  return {check}\n}}\n"));
            }
            result
        }
        Data::Struct(Style::Struct, fields) => {
            let mut members = String::new();
            let mut checks = vec!["record(value)".to_owned()];
            let mut alias_sets = vec![];
            let mut bases = vec![];
            for field in fields {
                let f = field.attrs;
                if read && f.skip_serializing() || !read && f.skip_deserializing() {
                    continue;
                }
                assert!(
                    f.serialize_with().is_none() && f.deserialize_with().is_none(),
                    "custom field in {name}"
                );
                if f.flatten() {
                    assert!(
                        read && f.skip_serializing_if().is_none(),
                        "unsupported flattened input or optional in {name}"
                    );
                    let base =
                        type_name(&ident(field.ty)).expect("flatten requires a registered object");
                    checks.push(format!("is{base}(value)"));
                    bases.push(base);
                    continue;
                }
                let mut ty = field.ty;
                let key = if read {
                    &f.name().serialize_name().value
                } else {
                    &f.name().deserialize_name().value
                };
                let optional = if read {
                    if let Some(skip) = f.skip_serializing_if() {
                        assert!(
                            skip.path.segments.len() == 2
                                && skip.path.segments[0].ident == "Option"
                                && skip.path.segments[1].ident == "is_none"
                                && ident(ty) == "Option"
                        );
                        ty = first_arg(ty).unwrap();
                        true
                    } else {
                        false
                    }
                } else {
                    !f.default().is_none() || ident(ty) == "Option"
                };
                let opt = if optional { "?" } else { "" };
                // Serde rejects canonical+alias together. A TS write type must not
                // require the canonical spelling when an old wire key is supplied.
                if !read && f.aliases().len() > 1 {
                    let spellings = f
                        .aliases()
                        .iter()
                        .map(|n| format!("{:?}", n.value))
                        .collect::<Vec<_>>()
                        .join(" | ");
                    let one = format!("WireSpelling<{spellings}, {}>", ts(ty));
                    alias_sets.push(if optional {
                        format!("({one} | {{ [K in {spellings}]?: never }})")
                    } else {
                        one
                    });
                } else {
                    members.push_str(&format!("  {key:?}{opt}: {}\n", ts(ty)));
                }
                if read {
                    let expr = format!("value[{key:?}]");
                    let check = guard(ty, &expr);
                    checks.push(if optional {
                        format!("({expr} === undefined || {check})")
                    } else {
                        check
                    });
                }
            }
            let extends = if bases.is_empty() {
                String::new()
            } else {
                format!(" extends {}", bases.join(", "))
            };
            let mut result = if alias_sets.is_empty() {
                format!("export interface {name}{extends} {{\n{members}}}\n")
            } else {
                assert!(bases.is_empty());
                format!(
                    "export type {name} = {{\n{members}}} & {}\n",
                    alias_sets.join(" & ")
                )
            };
            if read {
                result.push_str(&format!("export function is{name}(value: unknown): value is {name} {{\n  return {}\n}}\n", checks.join("\n    && ")));
            }
            result
        }
        _ => panic!("unsupported HTTP DTO {name}"),
    }
}

pub(crate) fn generate(root: &Path) -> String {
    let mut out = String::from(
        "// Generated by huiyu-contracts. Run npm run contracts:generate to update.\n\n",
    );
    out += "const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)\n";
    out += "const uint = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max\n";
    out += "type WireSpelling<K extends string, V> = { [P in K]: { [Q in P]: V } & { [Q in Exclude<K, P>]?: never } }[K]\n";
    for &(path, entries) in SOURCES {
        let file = syn::parse_file(&fs::read_to_string(root.join(path)).expect(path)).expect(path);
        for &(rust, ts, direction) in entries {
            let input = file
                .items
                .iter()
                .find_map(|item| match item {
                    Item::Struct(s) if s.ident == rust => Some(s.clone().into()),
                    Item::Enum(e) if e.ident == rust => Some(e.clone().into()),
                    _ => None,
                })
                .unwrap_or_else(|| panic!("{path}: missing {rust}"));
            out.push('\n');
            out += &declaration(input, ts, direction);
        }
    }
    out
}
