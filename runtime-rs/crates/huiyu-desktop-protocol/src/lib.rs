//! Stable wire formats between independently upgraded desktop and runtime executables.
//! This crate knows nothing about windows, transports, process ownership, or storage.
#![forbid(unsafe_code)]

pub mod catalog;
pub mod gateway;
