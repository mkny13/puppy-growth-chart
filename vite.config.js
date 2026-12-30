import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `base` applies to production builds and `vite preview` so dev stays at `/`
export default defineConfig(({ command, isPreview }) => ({
  plugins: [react()],
  base: command === 'build' || isPreview ? '/puppy-growth-chart/' : '/',
}));
