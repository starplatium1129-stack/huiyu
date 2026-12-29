# Rebuilds blood-runtime/crates/huiyu-sqlite-ffi/vendor/lib/sqlite3.lib
# using the exact SQLite amalgamation and compile flags used by rusqlite/libsqlite3-sys.
param(
    [string]$SqliteC = "",
    [string]$Clang = "C:\Program Files\LLVM\bin\clang.exe",
    [string]$LlvmLib = "C:\Program Files\LLVM\bin\llvm-lib.exe"
)
$ErrorActionPreference = "Stop"

if (-not $SqliteC) {
    $cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE ".cargo" }
    $found = Get-ChildItem -Path (Join-Path $cargoHome "registry\src") -Filter "sqlite3.c" -Recurse -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -like "*\libsqlite3-sys-*\sqlite3\sqlite3.c" } |
        Sort-Object FullName -Descending |
        Select-Object -First 1
    if (-not $found) {
        throw "Could not find libsqlite3-sys sqlite3.c under $cargoHome. Pass -SqliteC <path>."
    }
    $SqliteC = $found.FullName
}

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$outDir = Join-Path $repoRoot "blood-runtime\crates\huiyu-sqlite-ffi\vendor\lib"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$obj = Join-Path $outDir "sqlite3.obj"
$lib = Join-Path $outDir "sqlite3.lib"

& $Clang -O2 -c $SqliteC -o $obj `
    -DSQLITE_ENABLE_API_ARMOR `
    -DSQLITE_ENABLE_COLUMN_METADATA `
    -DSQLITE_ENABLE_DBSTAT_VTAB `
    -DSQLITE_ENABLE_FTS3 `
    -DSQLITE_ENABLE_FTS3_PARENTHESIS `
    -DSQLITE_ENABLE_FTS5 `
    -DSQLITE_ENABLE_JSON1 `
    -DSQLITE_ENABLE_RTREE `
    -DSQLITE_ENABLE_STAT4 `
    -DSQLITE_THREADSAFE=1 `
    -DSQLITE_DQS=0 `
    -Wno-everything
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& $LlvmLib "/OUT:$lib" $obj
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Remove-Item -Force $obj
Write-Host "Built $lib from $SqliteC"
