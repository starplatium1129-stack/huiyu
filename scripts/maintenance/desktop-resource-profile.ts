import { errorMessage } from '../lib/runtime-errors.ts';

// Internal staging step, not an install/download or user-selected filesystem API.
import { applyResourceProfile } from '../lib/resource-install-packaging.ts';
async function main(args: string[]) {
  if (args.includes('--help') || args.includes('--plan')) {
    console.log('Internal desktop staging helper: <source root> <fresh gateway staging root> <full|base>. Called by desktop-stage-resources; does not install or download. Help/plan read no target files.');
    return;
  }
  if (args.length !== 3) throw new Error('Expected source root, fresh gateway staging root, and profile');
  await applyResourceProfile({ root: args[0], gatewayRoot: args[1], profile: args[2] });
}
if (import.meta.main) main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(errorMessage(error)); process.exitCode = 1;
});
