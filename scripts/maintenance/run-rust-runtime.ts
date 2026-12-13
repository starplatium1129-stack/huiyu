import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as identity from '../lib/delivery-core.ts';
import * as nativeInputs from './desktop-rust-inputs.ts';
import * as development from '../lib/rust-development.ts';
import { desktopBuildProfile, desktopRuntimeExecutable, desktopRuntimeReceipt } from '../lib/desktop-build-environment.ts';


const root = path.resolve(import.meta.dirname, '../..');
const manifest = path.join(root, 'runtime-rs', 'Cargo.toml');
const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
const candidate = path.join(cargoHome, 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
const cargo = fs.existsSync(candidate) ? candidate : 'cargo';
const env: NodeJS.ProcessEnv = { ...process.env, CARGO_TARGET_DIR: path.join(root,'runtime-rs','target'), PATH: path.join(cargoHome, 'bin') + path.delimiter + (process.env.PATH || '') };

function run(args: string[], command = cargo, supplied = env): void {
  const result = spawnSync(command, args, { cwd: root, env: supplied, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

async function main(): Promise<void> {
  const action = process.argv[2];
  if (process.argv.includes('--help')) {
    if(action==='recover') console.log('run-rust-runtime recover --root <absolute project> --runtime-root <absolute runtime> [--showcase-root <absolute root>] [--backup-id <id>] [--out <new plan>] | --apply-plan <signed plan>');
    else console.log('run-rust-runtime <build|start|build-dev|start-dev|catalog|recover|contracts>\nbuild [--profile release|desktop-local]: locked runtime with a profile-specific binding\nstart: locked release runtime\nbuild-dev/start-dev: independent fast dev cache; no release receipt\nAICS_RUST_DEV_MODE=standard restores Cargo dev defaults; AICS_RUST_DEV_LINKER=default retains the configured linker\nrecover: existing release recovery executable; default is preview');
  } else if (action === 'contracts') {
    run(['run', '--locked', '--manifest-path', manifest, '-p', 'huiyu-contracts', '--', ...process.argv.slice(3)]);
  } else if ((action === 'build-dev' && process.argv.length === 3) || action === 'start-dev') {
    const built = await development.buildDevelopmentRuntime(root);
    console.log(`[rust dev] ${built.executable}`);
    if (action === 'start-dev') {
      run(process.argv.slice(3), built.executable, nativeInputs.developmentNativeEnvironment(root, built.env));
    }
  } else if (action === 'build') {
    const args = process.argv.slice(3);
    if (args.length && (args.length !== 2 || args[0] !== '--profile')) throw Error('Expected build [--profile release|desktop-local]');
    const profile = desktopBuildProfile(args[1]);
    const selected = nativeInputs.SOURCES;
    const before = await identity.snapshotParallel(root, selected);
    if (before.status !== 'complete') throw new Error('Rust source identity is incomplete');
    const executable = path.join(root, desktopRuntimeExecutable(profile));
    const receiptPath = path.join(root, desktopRuntimeReceipt(profile));
    if (process.env.AICS_DESKTOP_FORCE_BUILD !== '1' && fs.existsSync(executable) && fs.existsSync(receiptPath)) {
      try {
        const previous = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
        if (previous?.formatVersion === 1 && previous?.buildProfile === profile && previous?.source?.sha256 === before.sha256) {
          const stat = fs.statSync(executable);
          if (stat.isFile() && stat.size === previous.binary?.bytes) {
            const bytes = fs.readFileSync(executable);
            if (createHash('sha256').update(bytes).digest('hex') === previous.binary?.sha256) {
              console.log(`[rust ${profile}] Reusing verified huiyu-runtime.exe (sources unchanged)`);
              return;
            }
          }
        }
      } catch {
        // Stale or corrupt receipt: fall through to a fresh Cargo build.
      }
    }
    const flags = ['--manifest-path', manifest, '--locked', '--profile', profile];
    const linkerFlags = [env.RUSTFLAGS, env.CARGO_ENCODED_RUSTFLAGS, env.CARGO_BUILD_RUSTFLAGS, env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS].join(' ');
    const linker = !env.CARGO_BUILD_TARGET && !env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER
      && !/\blinker(?:=|\s)/.test(linkerFlags)
      ? development.bundledMsvcLinker(root, env, path.join(cargoHome, 'bin')) : undefined;
    if (linker) {
      console.log(`[rust ${profile}] Linking huiyu-runtime with rust-lld`);
      // Applying the linker only to this binary preserves Cargo's dependency cache.
      run(['rustc', ...flags, '--bin', 'huiyu-runtime', '--', '-C', `linker=${linker}`]);
    } else {
      run(['build', ...flags]);
    }
    const source = await identity.snapshotParallel(root, selected);
    if (source.sha256 !== before.sha256) throw new Error('Rust sources changed during the build; rebuild the stable candidate');
    const bytes = fs.readFileSync(executable);
    const directory = path.join(root, 'runtime', 'rust-evidence');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(receiptPath, JSON.stringify({ formatVersion: 1, buildProfile: profile, builtAt: new Date().toISOString(), source,
      binary: { path: path.relative(root, executable).replaceAll('\\', '/'), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } }, null, 2) + '\n');
  } else if(action==='start') {
    Object.assign(env,nativeInputs.developmentNativeEnvironment(root,env));
    run(['run','--manifest-path',manifest,'--locked','--release','--',...process.argv.slice(3)]);
  } else if(action==='catalog') {
    run(['run','--manifest-path',manifest,'--locked','--','catalog',...process.argv.slice(3)]);
  } else if(action==='recover') {
    const executable=path.join(root,'runtime-rs','target','release',process.platform==='win32'?'huiyu-runtime.exe':'huiyu-runtime');
    if(!fs.existsSync(executable))throw Error('Build the native recovery tool first: npm run wf -- rust:build');
    const result=spawnSync(executable,['maintenance-recovery',...process.argv.slice(3)],{cwd:root,env,windowsHide:true,stdio:'inherit'});
    if(result.error)throw result.error;
    process.exitCode=result.status ?? 1;
  } else {
    console.error('Expected build, start, build-dev, start-dev, catalog, recover or contracts; use --help');
    process.exitCode = 2;
  }
}
void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
