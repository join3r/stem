import { execSync } from 'node:child_process';

// E2E drives the BUILT app under dist/ (electron.launch points at
// dist/main/index.js), so compile main + preload + renderer before the run.
// Skip the typecheck the `npm run build` script does — that's the lint/CI job;
// here we just need fresh bundles.
export default function globalSetup(): void {
  // Several suites sharing one fresh build (e.g. the visual matrix specs run in
  // parallel) set this so they don't rebuild dist/ under each other.
  if (process.env.STEM_E2E_SKIP_BUILD === '1') return;
  execSync('npx electron-vite build', { stdio: 'inherit' });
}
