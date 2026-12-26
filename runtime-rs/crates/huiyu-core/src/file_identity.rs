use std::io::Result;
use std::{fs::File, path::Path};
mod version;
pub use version::Version;
pub use version::change_time_ns;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub struct FileId {
    pub volume: u64,
    pub index: u128,
    pub links: u32,
}

/// Identity for a regular, non-reparse file opened by the caller.
pub fn file(file: &File) -> Result<FileId> {
    let metadata = file.metadata()?;
    if !metadata.is_file() || is_reparse(&metadata) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Expected a regular file without reparse data",
        ));
    }
    #[cfg(windows)]
    let (volume, index) = {
        use std::{ffi::c_void, os::windows::io::AsRawHandle};
        #[repr(C)]
        struct FileIdInfo {
            volume: u64,
            index: [u8; 16],
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetFileInformationByHandleEx(
                handle: *mut c_void,
                class: i32,
                info: *mut c_void,
                size: u32,
            ) -> i32;
        }
        let mut info = std::mem::MaybeUninit::<FileIdInfo>::uninit();
        if unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                18, // FileIdInfo
                info.as_mut_ptr().cast(),
                std::mem::size_of::<FileIdInfo>() as u32,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        let info = unsafe { info.assume_init() };
        (info.volume, u128::from_le_bytes(info.index))
    };
    let legacy = opened(file)?;
    #[cfg(not(windows))]
    let (volume, index) = (legacy.dev, u128::from(legacy.ino));
    Ok(FileId {
        volume,
        index,
        links: u32::try_from(legacy.links).map_err(std::io::Error::other)?,
    })
}

fn is_reparse(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Identity {
    pub dev: u64,
    pub ino: u64,
    pub links: u64,
}

#[cfg(windows)]
pub fn opened(file: &File) -> Result<Identity> {
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct Info {
        attributes: u32,
        creation: [u32; 2],
        access: [u32; 2],
        write: [u32; 2],
        volume: u32,
        size_high: u32,
        size_low: u32,
        links: u32,
        index_high: u32,
        index_low: u32,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandle(handle: *mut std::ffi::c_void, info: *mut Info) -> i32;
    }
    let mut info = std::mem::MaybeUninit::<Info>::uninit();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let info = unsafe { info.assume_init() };
    Ok(Identity {
        dev: info.volume as u64,
        ino: ((info.index_high as u64) << 32) | info.index_low as u64,
        links: info.links as u64,
    })
}
#[cfg(unix)]
pub fn opened(file: &File) -> Result<Identity> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok(Identity {
        dev: metadata.dev(),
        ino: metadata.ino(),
        links: metadata.nlink(),
    })
}
#[cfg(not(any(windows, unix)))]
pub fn opened(_: &File) -> Result<Identity> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "File identity is unavailable on this platform",
    ))
}

pub fn path(file: &Path, directory: bool) -> Result<Identity> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(if directory { 0x02000000 } else { 0 });
    }
    #[cfg(not(windows))]
    let _ = directory;
    opened(&options.open(file)?)
}
