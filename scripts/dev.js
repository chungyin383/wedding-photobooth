import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import './build.js';
import {localBindings} from './local-bindings.js';

const {default:worker} = await import('../dist/server/index.js');
const env = {
  ...localBindings(),
  PASSWORD: process.env.PASSWORD,
  SESSION_SECRET: process.env.SESSION_SECRET
};
const cliPort = process.argv.indexOf('--port');
const port = cliPort < 0 ? Number(process.env.PORT || 3000) : Number(process.argv[cliPort + 1]);

createServer(async (incoming, outgoing) => {
  try {
    const base = 'http://' + incoming.headers.host;
    const {method, headers} = incoming;
    const body = method === 'GET' || method === 'HEAD' ? undefined : Readable.toWeb(incoming);
    const response = await worker.fetch(new Request(new URL(incoming.url, base), {method, headers, body, duplex:'half'}), env);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(outgoing);
    else outgoing.end();
  } catch (failure) {
    console.error(failure);
    outgoing.writeHead(500).end();
  }
}).listen(port, '0.0.0.0', () => console.log('Preview listening on port ' + port));
