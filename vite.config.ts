import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({ plugins: [react()],
  // Watching the Android build locks its folders on Windows and breaks Gradle.
  server: { watch: { ignored: ['**/android/**', '**/docs/**'] } },
  build: { target: 'es2020' } });
