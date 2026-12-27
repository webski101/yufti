// Serves the repository root for the reveal page. Local use only.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const served = ['web', 'evidence'].map(dir => resolve(root, dir) + sep); // never .keys/
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };
createServer(async (request, response) => {
  let path = new URL(request.url, 'http://localhost').pathname;
  if (path === '/') { response.writeHead(302, { location: '/web/' }).end(); return; }
  if (path.endsWith('/')) path += 'index.html';
  const file = resolve(root, `.${path}`);
  try {
    if (!served.some(dir => file.startsWith(dir))) throw new Error('not served');
    const body = await readFile(file);
    response.writeHead(200, { 'content-type': `${types[extname(file)] ?? 'application/octet-stream'}; charset=utf-8` }).end(body);
  } catch { response.writeHead(404).end('Not found'); }
}).listen(8080, '127.0.0.1', () => console.log('http://127.0.0.1:8080/web/'));
