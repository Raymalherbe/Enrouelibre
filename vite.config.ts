import { defineConfig } from 'vite';

// GitHub Pages sert un dépôt de projet depuis /<nom-du-depot>/.
// Le mode "pages" (utilisé par .github/workflows/pages.yml) prefixe les URLs ;
// le mode par défaut reste à la racine pour le développement local.
export default defineConfig(({ mode }) => ({
  base: mode === 'pages' ? '/Enrouelibre/' : '/',
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
    allowedHosts: ['.style.dev', '.agent37.app'],
  },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 1600,
  },
}));
