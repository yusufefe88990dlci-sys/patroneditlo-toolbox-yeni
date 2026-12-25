import { readFileSync, writeFileSync } from 'node:fs';
import { getContent, saveContent } from './content-store.mjs';

const file = new URL('./site-content.json', import.meta.url);
if (process.argv[2] === 'export') {
  writeFileSync(file, JSON.stringify(await getContent(), null, 2) + '\n');
  console.log('İçerik site-content.json dosyasına aktarıldı.');
} else if (process.argv[2] === 'import') {
  await saveContent(JSON.parse(readFileSync(file, 'utf8')));
  console.log('İçerik veritabanına aktarıldı.');
} else {
  console.error('Kullanım: node content.mjs export|import');
  process.exitCode = 1;
}
