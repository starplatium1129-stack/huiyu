# AI-CG-Studio

Run executable checks to verify all changes:
- `npm run typecheck`
- `npm run lint:js`
- `npm run lint:contrast`
- `npm run lint:animations`
- `npm run lint:colors`
- `npm run lint:ui-contracts`
- `npm test`
- `npm run build`
- `npm run wf -- --help`

Git hygiene: check `git status`/`git diff` before editing; never run `git add .` or `git reset --hard`. Put temporary files in `runtime/tmp/<task>/`.
