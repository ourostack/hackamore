// Node refuses to strip types from a .ts file under node_modules, and an install from GitHub puts this package there while
// the Ouro AX kit in lib/ is .ts. This hook strips them itself, only for that kit, so an installed copy runs the same as a clone.
// A clone needs no hook, so it registers none: a load hook puts Node's module loader on a less-trodden path, where it has
// stopped with an internal assertion before (nodejs/node#58515, hackamore#1091).
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const KIT = '/lib/ouro-ui/registry/ouro/ax/';

if (import.meta.url.includes('/node_modules/')) {
  registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith('file:') && url.endsWith('.ts') && url.includes(KIT) && url.includes('/node_modules/')) {
        const source = stripTypeScriptTypes(fs.readFileSync(fileURLToPath(url), 'utf8'));
        return { format: 'module', source, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}
