import { copyFileSync } from 'node:fs';

// Like the workspace license, the attribution accompanies each packed bundle.
copyFileSync(new URL('../NOTICE', import.meta.url), 'NOTICE');
