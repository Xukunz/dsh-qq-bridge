import fs from 'node:fs';
// Frozen functional schema metadata only: never imports upstream runtime or reads secrets.
const catalog=JSON.parse(fs.readFileSync(new URL('./companion-upstream-catalog.json',import.meta.url),'utf8'));
export function companionSupportCatalog(){return structuredClone(catalog);}
