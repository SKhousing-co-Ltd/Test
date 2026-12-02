import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ command }) => ({
  plugins: [react()],
  // The dev launcher points every sibling worktree at one ignored local config
  // directory. Builds keep Vite's normal env loading behavior.
  ...(command === 'serve' && process.env.KANAME_ENV_DIR
    ? { envDir: process.env.KANAME_ENV_DIR }
    : {}),
}));
