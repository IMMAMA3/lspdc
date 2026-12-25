import { cloudflare } from '@cloudflare/vite-plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// base: './' keeps asset URLs relative, so the built client works both at a
// GitHub Pages project subpath (user.github.io/repo/) and at a custom domain.
export default defineConfig({ base: './', plugins: [react(), cloudflare()] })
