import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Windows-only test flake workaround (see docs/decisions.md, "Vitest on Windows: duplicate module instances").
    // On Windows, Vite's realpath helper switches from fs.realpathSync (keeps the path casing it is given, e.g.
    // "e:/...") to fs.realpathSync.native (canonical "E:/...") once an async `net use` call finishes. Files resolved
    // before and after that switch get different module ids, so the same file can load twice and `instanceof`
    // (FetchServiceError, FormDParseError, ...) fails across the copies. Skipping the realpath step keeps ids stable.
    // Tests only: production runs compiled Node without Vite. No effect on Linux (no symlinked dependencies).
    preserveSymlinks: true,
  },
});
