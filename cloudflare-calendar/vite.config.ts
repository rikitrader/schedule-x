import { defineConfig } from 'vite'

export default defineConfig(({ mode }) => ({
  // Unit tests run in Node; the Workers runtime module only exists at Cloudflare.
  resolve: mode === 'test' ? { alias: { 'cloudflare:workers': new URL('./src/test/workers-runtime.ts', import.meta.url).pathname } } : {},
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // index.html is the shared calendar; dispatch.html is the WCPR dispatch board (the Worker picks by tenant).
    rollupOptions: { input: { main: 'index.html', dispatch: 'dispatch.html' } },
  },
}))
