import { fileURLToPath } from 'node:url';

// pnpm 12 reads settings from the workspace YAML rather than this package's
// .npmrc. Scope Forge's required setting to its process without hoisting the
// entire example workspace, whose package-relative typeRoots need isolated modules.
process.env.PNPM_CONFIG_NODE_LINKER = 'hoisted';

// Keep Commander's executable path pointed at Forge so its subcommands resolve.
const cliPath = fileURLToPath(import.meta.resolve('@electron-forge/cli/dist/electron-forge.js'));
process.argv[1] = cliPath;
await import(cliPath);
