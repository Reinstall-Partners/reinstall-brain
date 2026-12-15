// Compatibility entry for existing installations.
import { realpathSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { assignment, route } from '../../tools/delegate.mjs';
export { route };

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const input = JSON.parse(process.argv[2]);
    if (process.argv.includes('--ci')) input.evidence = JSON.parse(readFileSync(0, 'utf8')).evidence;
    console.log(JSON.stringify(input.host ? assignment(input) : route(input)));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}
