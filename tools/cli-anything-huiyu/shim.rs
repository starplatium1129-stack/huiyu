use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    process::{Command, exit},
};

#[cfg(windows)]
const TARGET: &str = "huiyu-cli.exe";
#[cfg(not(windows))]
const TARGET: &str = "huiyu-cli";
#[cfg(windows)]
const RUNTIME_TARGET: &str = "huiyu-runtime.exe";
#[cfg(not(windows))]
const RUNTIME_TARGET: &str = "huiyu-runtime";

enum DispatchTarget {
    Runtime(PathBuf),
    Standalone(PathBuf),
}

fn runtime_target(exe: &Path) -> Option<PathBuf> {
    let bin = exe.parent()?;
    let root = bin.parent()?;
    let candidate = root.join("Engine").join(RUNTIME_TARGET);
    if candidate != exe && candidate.is_file() {
        return Some(candidate);
    }
    let tools = root;
    let gateway = tools.parent()?;
    let legacy_root = gateway.parent()?;
    if bin.file_name()?.eq_ignore_ascii_case("cli-anything-huiyu")
        && tools.file_name()?.eq_ignore_ascii_case("tools")
        && gateway.file_name()?.eq_ignore_ascii_case("gateway")
    {
        let migrated = legacy_root.join("Engine").join(RUNTIME_TARGET);
        if migrated != exe && migrated.is_file() {
            return Some(migrated);
        }
    }
    None
}

fn legacy_migrated_target(exe: &Path) -> Option<PathBuf> {
    let dir = exe.parent()?;
    let tools = dir.parent()?;
    let gateway = tools.parent()?;
    let root = gateway.parent()?;
    if dir.file_name()?.eq_ignore_ascii_case("cli-anything-huiyu")
        && tools.file_name()?.eq_ignore_ascii_case("tools")
        && gateway.file_name()?.eq_ignore_ascii_case("gateway")
    {
        return Some(root.join("Bin").join(TARGET));
    }
    None
}

fn resolve_target(exe: &Path) -> Option<DispatchTarget> {
    if let Some(runtime) = runtime_target(exe) {
        return Some(DispatchTarget::Runtime(runtime));
    }
    let sibling = exe.with_file_name(TARGET);
    if sibling != exe && sibling.is_file() {
        return Some(DispatchTarget::Standalone(sibling));
    }
    let migrated = legacy_migrated_target(exe)?;
    if migrated != exe && migrated.is_file() {
        return Some(DispatchTarget::Standalone(migrated));
    }
    None
}

#[cfg(windows)]
mod platform {
    use std::os::windows::io::AsRawHandle;
    use std::process::{Child, Command, exit};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetConsoleCtrlHandler(handler: *const core::ffi::c_void, add: i32) -> i32;
    }

    struct KillOnCloseJob(HANDLE);

    impl KillOnCloseJob {
        fn attach(child: &Child) -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() {
                    return None;
                }
                let job = Self(handle);
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of_val(&limits) as u32,
                ) == 0
                    || AssignProcessToJobObject(handle, child.as_raw_handle() as HANDLE) == 0
                {
                    return None;
                }
                Some(job)
            }
        }
    }

    impl Drop for KillOnCloseJob {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    pub fn exec(mut cmd: Command) -> ! {
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(error) => {
                eprintln!("huiyu-cli-shim: failed to launch huiyu-cli: {error}");
                exit(1);
            }
        };
        // Let the child handle Ctrl+C while this shim waits to forward its exit code.
        unsafe {
            let _ = SetConsoleCtrlHandler(core::ptr::null(), 1);
        }
        let _job = KillOnCloseJob::attach(&child);
        match child.wait() {
            Ok(status) => exit(status.code().unwrap_or(1)),
            Err(error) => {
                eprintln!("huiyu-cli-shim: failed waiting for huiyu-cli: {error}");
                exit(1);
            }
        }
    }
}

#[cfg(unix)]
mod platform {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, exit};

    pub fn exec(mut cmd: Command) -> ! {
        let error = cmd.exec();
        eprintln!("huiyu-cli-shim: failed to exec huiyu-cli: {error}");
        exit(1);
    }
}

fn main() {
    let exe = match std::env::current_exe() {
        Ok(path) => path,
        Err(error) => {
            eprintln!("huiyu-cli-shim: failed to resolve current executable: {error}");
            exit(1);
        }
    };
    let Some(target) = resolve_target(&exe) else {
        eprintln!(
            "huiyu-cli-shim: cannot locate {TARGET} alongside {}",
            exe.display()
        );
        exit(1);
    };
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let mcp_default = args.is_empty()
        && exe
            .file_stem()
            .is_some_and(|stem| stem.eq_ignore_ascii_case("huiyu-mcp"));
    let mut cmd = match target {
        DispatchTarget::Runtime(runtime) => {
            let mut c = Command::new(runtime);
            c.env("HUIYU_CLI_DISPATCH", "1")
                .env("HUIYU_CLI_INVOKED_EXE", &exe);
            c
        }
        DispatchTarget::Standalone(standalone) => Command::new(standalone),
    };
    if mcp_default {
        cmd.arg("mcp");
    } else {
        cmd.args(args);
    }
    platform::exec(cmd);
}
