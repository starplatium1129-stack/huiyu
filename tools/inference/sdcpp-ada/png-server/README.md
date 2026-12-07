# sd.cpp PNG server

The Windows server loads the DLLs from the verified 6f3aac6 CUDA or Vulkan runtime directory, including the existing Ada overlay when selected. Job responses are JSON by default. When a single PNG is ready, polling with `?result=png` returns it as `image/png`.

Build with the MSVC x64 toolchain and the pinned upstream checkout and import library.

```powershell
git -C $sdRoot apply (Resolve-Path tools/inference/sdcpp-ada/png-result.patch)
cmake -S tools/inference/sdcpp-ada/png-server -B $buildDir -G Ninja -DCMAKE_BUILD_TYPE=Release "-DSD_ROOT=$sdRoot" "-DSD_IMPORT_LIBRARY=$sdImportLibrary"
cmake --build $buildDir --target sd-server
```

The pinned build is in the parent directory as `sd-server-png.exe`. The desktop resource stage checks its SHA-256. At runtime the gateway verifies every file in the overlay before loading it. If the overlay is unavailable, the installed server's JSON response still feeds the same workspace save path.

Job polling accepts `after_preview=<step>` and optional `after_preview_pass=<pass>` to omit previews already delivered. `?result=status` omits the completed result on job status and cancellation responses. Add `preview=1` to a status poll for live previews. Fetch the plain job URL once the video is complete. Cancellation uses the existing sd.cpp job cancellation API and its checkpoints.
