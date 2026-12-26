import net from 'node:net';

/** Cliente FastCGI mínimo: una petición GET a un PHP-FPM por su socket Unix. */

const BEGIN = 1, END = 3, PARAMS = 4, STDIN = 5, STDOUT = 6, STDERR = 7;

function record(type: number, content: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt8(1, 0);
  head.writeUInt8(type, 1);
  head.writeUInt16BE(1, 2);
  head.writeUInt16BE(content.length, 4);
  return Buffer.concat([head, content]);
}

function pair(name: string, value: string): Buffer {
  const len = (n: number) => {
    if (n < 128) return Buffer.from([n]);
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n + 0x80000000);
    return b;
  };
  const k = Buffer.from(name);
  const v = Buffer.from(value);
  return Buffer.concat([len(k.length), len(v.length), k, v]);
}

export function fastcgiGet(socket: string, script: string, timeoutMs = 10_000): Promise<{ body: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socket);
    const chunks: Buffer[] = [];
    const fail = (e: Error) => {
      conn.destroy();
      reject(e);
    };
    conn.setTimeout(timeoutMs, () => fail(new Error('PHP no respondió a tiempo')));
    conn.on('error', fail);
    conn.on('connect', () => {
      const params = Object.entries({ SCRIPT_FILENAME: script, SCRIPT_NAME: '/probe.php', REQUEST_METHOD: 'GET', SERVER_PROTOCOL: 'HTTP/1.1', GATEWAY_INTERFACE: 'CGI/1.1' });
      conn.write(
        Buffer.concat([
          record(BEGIN, Buffer.from([0, 1, 0, 0, 0, 0, 0, 0])),
          record(PARAMS, Buffer.concat(params.map(([k, v]) => pair(k, v)))),
          record(PARAMS, Buffer.alloc(0)),
          record(STDIN, Buffer.alloc(0)),
        ]),
      );
    });
    conn.on('data', (d) => chunks.push(Buffer.from(d)));
    conn.on('close', () => {
      let buf = Buffer.concat(chunks);
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let ended = false;
      while (buf.length >= 8) {
        const type = buf.readUInt8(1);
        const len = buf.readUInt16BE(4);
        const content = buf.subarray(8, 8 + len);
        if (type === STDOUT) out.push(content);
        else if (type === STDERR) err.push(content);
        else if (type === END) ended = true;
        buf = buf.subarray(8 + len + buf.readUInt8(6));
      }
      if (!ended) return reject(new Error('Respuesta incompleta de PHP'));
      const all = Buffer.concat(out).toString('utf8');
      const sep = all.indexOf('\r\n\r\n');
      resolve({ body: sep >= 0 ? all.slice(sep + 4) : all, stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}
