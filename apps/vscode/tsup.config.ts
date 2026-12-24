import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/extension.ts'],
  format: ['cjs'],
  platform: 'node',
  target: 'node18',
  external: ['vscode'],
  noExternal: ['@ai-toolkit/platform-contracts'],
  dts: false,
  sourcemap: true,
  clean: false,
});
