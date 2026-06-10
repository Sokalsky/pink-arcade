// vite already builds straight into ../public/bugger (see vite.config.js).
// This script just verifies the output exists so `npm run build` fails loudly.
import { existsSync } from 'fs';
if (!existsSync(new URL('../public/bugger/index.html', import.meta.url))) {
  console.error('BB client build missing: public/bugger/index.html');
  process.exit(1);
}
console.log('BB client build verified at public/bugger/');
