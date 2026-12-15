import { build } from 'esbuild';

const common = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  sourcemap: false,
};

await Promise.all([
  build({
    ...common,
    entryPoints: ['src/lambda/processor.ts'],
    outfile: 'dist/lambda/processor.js',
  }),
  build({
    ...common,
    entryPoints: ['src/lambda/failure-handler.ts'],
    outfile: 'dist/lambda/failure-handler.js',
  }),
]);
