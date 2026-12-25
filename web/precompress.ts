// Writes `<file>.br` and `<file>.gz` beside every built js/css asset, for
// src/webBuild.ts's webHandler to serve. A Vite plugin rather than a step of
// that module's build: a relaunch stages the build from the OLD server's code,
// but Vite reads this config from the new checkout.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import type { Plugin } from 'vite';

const br = promisify(brotliCompress);
const gz = promisify(gzip);

export function precompress(): Plugin {
  return {
    name: 'cc-precompress',
    apply: 'build',
    writeBundle: {
      order: 'post',
      async handler({ dir }, bundle) {
        if (!dir) throw new Error('precompress: the build has no output dir');
        await Promise.all(Object.keys(bundle).filter((name) => /^assets\/.*\.(?:js|css)$/.test(name)).map(async (name) => {
          const file = path.join(dir, name);
          const body = await readFile(file);
          await Promise.all([
            br(body, { params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } })
              .then((out) => writeFile(`${file}.br`, out)),
            gz(body, { level: constants.Z_BEST_COMPRESSION }).then((out) => writeFile(`${file}.gz`, out)),
          ]);
        }));
      },
    },
  };
}
