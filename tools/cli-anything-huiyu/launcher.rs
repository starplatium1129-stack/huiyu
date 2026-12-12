use std::{
    env, io,
    process::{self, Command, ExitStatus},
};

const VERSION: &str = "1.2.0";

#[cfg(windows)]
#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptGenRandom(h_algorithm: *mut core::ffi::c_void, pb_buffer: *mut u8, cb_buffer: u32, dw_flags: u32) -> i32;
}

#[cfg(windows)]
fn uuid_v4() -> Option<String> {
    let mut b = [0u8; 16];
    // BCRYPT_USE_SYSTEM_PREFERRED_RNG = 0x0000_0002
    let status = unsafe { BCryptGenRandom(core::ptr::null_mut(), b.as_mut_ptr(), 16, 2) };
    if status != 0 { return None; }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    Some(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    ))
}

fn valid_agent(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty() && bytes.len() <= 32
        && bytes[0].is_ascii_alphanumeric()
        && bytes.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-')
}

// Sub-millisecond native fast path for pure local commands (avoids ~80ms Node startup).
fn try_fast_path() -> Option<i32> {
    let mut json = false;
    let mut rest = Vec::new();
    for arg in env::args().skip(1) {
        if arg == "--json" { json = true; }
        else if arg == "--compact" { /* no-op for local commands */ }
        else { rest.push(arg); }
    }
    if rest.len() != 1 { return None; }
    match rest[0].as_str() {
        "--version" | "-v" | "version" => {
            if json { println!(r#"{{"name":"cli-anything-huiyu","version":"{VERSION}"}}"#); }
            else { println!("cli-anything-huiyu {VERSION}"); }
            Some(0)
        }
        #[cfg(windows)]
        "key" => {
            let agent = env::var("HUIYU_CLI_SCOPE").ok().filter(|s| !s.is_empty())
                .or_else(|| env::var("HUIYU_CLI_AGENT").ok().filter(|s| !s.is_empty()));
            if let Some(ref a) = agent && !valid_agent(a) { return None; }
            let id = uuid_v4()?;
            let key = match agent { Some(a) => format!("{a}_{id}"), None => id };
            if json { println!(r#"{{"requestKey":"{key}"}}"#); }
            else { println!("{{ requestKey: '{key}' }}"); }
            Some(0)
        }
        _ => None,
    }
}

fn launch() -> io::Result<ExitStatus> {
    let exe = env::current_exe()?;
    let bin = exe.parent().ok_or_else(|| io::Error::other("缺少命令行目录"))?;
    let root = if bin.ends_with("gateway/tools/cli-anything-huiyu") {
        bin.ancestors().nth(3)
    } else {
        bin.parent()
    }.ok_or_else(|| io::Error::other("缺少安装目录"))?;
    let mcp = exe.file_stem().is_some_and(|name| name.eq_ignore_ascii_case("huiyu-mcp"));
    let mut cmd = Command::new(root.join("Engine/Node/node.exe"));
    if env::var_os("NODE_COMPILE_CACHE").is_none() {
        cmd.env("NODE_COMPILE_CACHE", env::temp_dir().join("huiyu-cli-v8-cache"));
    }
    cmd.arg(root.join("Tools/CLI/cli.mjs"));
    let mut args = env::args_os().skip(1).peekable();
    if mcp && args.peek().is_none() {
        cmd.arg("mcp");
    }
    if mcp || args.peek().is_some_and(|arg| arg == "mcp") {
        cmd.env("HUIYU_MCP_PARENT_PID", process::id().to_string());
    }
    cmd.args(args).status()
}

fn main() {
    if let Some(code) = try_fast_path() {
        process::exit(code);
    }
    match launch() {
        Ok(status) => process::exit(status.code().unwrap_or(1)),
        Err(error) => {
            eprintln!("无法启动绘遇命令行，请核对桌面安装目录：{error}");
            process::exit(1);
        }
    }
}
