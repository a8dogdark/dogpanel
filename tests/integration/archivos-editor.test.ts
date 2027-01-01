import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExtractJobDTO } from '../../packages/shared/src/index';
import { ADMIN_PW, authed, login, passwordAccepted, startApi, type Session } from './helpers';

let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
let ana: Session;
let beto: Session;
let siteId: string;
let dir: string;
const PW = 'Mi-Clave-Propia-2026!';

type Method = 'GET' | 'POST' | 'PUT';
const call = (s: Session, method: Method, url: string, payload?: unknown) => ctx.app.inject({ method, url: `/api${url}`, headers: authed(s), payload: payload as object });
const read = (p: string) => call(ana, 'GET', `/files/read?siteId=${siteId}&path=${encodeURIComponent(p)}`);
const write = (p: string, content: string, baseHash?: string) => call(ana, 'PUT', '/files/write', { siteId, path: p, content, baseHash });
const create = (p: string, name: string, s = ana) => call(s, 'POST', '/files/new', { siteId, path: p, name });
const mode = async (p: string) => (await fs.stat(path.join(dir, p))).mode & 0o7777;
const leftovers = async (p: string) => (await fs.readdir(path.join(dir, p))).filter((n) => n.startsWith('.dp-'));

/** ZIP hecho con Python: válido, o con una ruta que intenta salir de la carpeta. */
function zip(target: string, entries: Record<string, number | string>) {
  const script = 'import sys,json,zipfile\nz=zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED)\nfor n,v in json.loads(sys.argv[2]).items(): z.writestr(n, v if isinstance(v,str) else bytes(v))\nz.close()';
  execFileSync('python3', ['-I', '-c', script, path.join(dir, target), JSON.stringify(entries)]);
}

async function background(p: string, extra: object = {}): Promise<{ job: ExtractJobDTO; seen: ExtractJobDTO[] }> {
  const r = await call(ana, 'POST', '/files/extract', { siteId, path: p, background: true, ...extra });
  expect(r.statusCode, r.body).toBe(202);
  let job = r.json() as ExtractJobDTO;
  const seen = [job];
  while (job.status === 'running') {
    await new Promise((res) => setTimeout(res, 2));
    job = (await call(ana, 'GET', `/files/extract/${job.id}?siteId=${siteId}`)).json() as ExtractJobDTO;
    seen.push(job);
  }
  return { job, seen };
}

beforeAll(async () => {
  ctx = await startApi();
  admin = await login(ctx.app, 'admin', ADMIN_PW);
  const planId = (await call(admin, 'POST', '/plans', { name: 'Plan', maxSites: 3, diskMb: 60 })).json().id as string;
  for (const username of ['ana', 'beto']) {
    expect((await call(admin, 'POST', '/accounts', { username, password: PW, planId })).statusCode).toBe(201);
    await passwordAccepted(ctx.app, username);
  }
  ana = await login(ctx.app, 'ana', PW);
  beto = await login(ctx.app, 'beto', PW);
  const site = (await call(ana, 'POST', '/domains', { siteId: null, name: 'editor.cl', kind: 'domain', type: 'static' })).json();
  siteId = site.id;
  dir = path.join(ctx.agent.config.sitesRoot, 'editor-cl');
}, 30_000);

afterAll(async () => ctx?.close());

describe('archivos nuevos', () => {
  it('crea txt, json, php, html, .htaccess y .env vacíos con permisos seguros', async () => {
    for (const name of ['nota.txt', 'config.json', 'index.php', 'pagina.html', '.htaccess', '.env', 'sin-extension']) {
      const r = await create('public_html', name);
      expect(r.statusCode, `${name} ${r.body}`).toBe(201);
      expect((await fs.stat(path.join(dir, 'public_html', name))).size).toBe(0);
      expect((await mode(`public_html/${name}`)) & 0o137).toBe(0);
    }
  });

  it('no pisa lo que existe ni acepta rutas o lugares no permitidos', async () => {
    await fs.writeFile(path.join(dir, 'public_html/nota.txt'), 'conservar');
    expect((await create('public_html', 'nota.txt')).statusCode).toBe(409);
    expect(await fs.readFile(path.join(dir, 'public_html/nota.txt'), 'utf8')).toBe('conservar');
    for (const name of ['', '..', '.', 'a/b', '../x', '.dp-upload-x']) expect((await create('public_html', name)).statusCode, name).toBeGreaterThanOrEqual(400);
    for (const p of ['', '../x', '/etc', 'public_html/../..', 'acme', 'backups', 'no-existe']) expect((await create(p, 'x.txt')).statusCode, p).toBeGreaterThanOrEqual(400);
    expect((await create('public_html', 'ajeno.txt', beto)).statusCode).toBe(404);
    await fs.symlink('/tmp', path.join(dir, 'public_html/fuera'));
    expect((await create('public_html/fuera', 'x.txt')).statusCode).toBe(400);
    await fs.rm(path.join(dir, 'public_html/fuera'));
  });
});

describe('editor', () => {
  it('guarda txt, json y php, y al reabrir el contenido es el mismo, byte a byte', async () => {
    const samples = { 'nota.txt': '\uFEFFlínea 1\r\nlínea 2\r\n', 'config.json': '{"a": 1}\n', 'index.php': "<?php\necho 'ñ';\n" };
    for (const [name, content] of Object.entries(samples)) {
      const p = `public_html/${name}`;
      const before = (await read(p)).json();
      const saved = await write(p, content, before.hash);
      expect(saved.statusCode, saved.body).toBe(200);
      const after = (await read(p)).json();
      expect(after.content).toBe(content);
      expect(after.hash).toBe(saved.json().hash);
      expect(await fs.readFile(path.join(dir, p), 'utf8')).toBe(content);
    }
    expect(await leftovers('public_html')).toEqual([]);
  });

  it('conserva los permisos originales y no hace ejecutable lo que no lo era', async () => {
    const file = path.join(dir, 'public_html/nota.txt');
    for (const m of [0o600, 0o640, 0o644, 0o750]) {
      await fs.chmod(file, m);
      expect((await write('public_html/nota.txt', `modo ${m}`)).statusCode).toBe(200);
      expect(await mode('public_html/nota.txt')).toBe(m);
    }
    await fs.chmod(file, 0o440);
    const r = await write('public_html/nota.txt', 'no');
    expect(r.json().error.code).toBe('READ_ONLY');
    expect(await mode('public_html/nota.txt')).toBe(0o440);
    expect(await fs.readFile(file, 'utf8')).not.toBe('no');
    await fs.chmod(file, 0o640);
    await fs.link(file, path.join(dir, 'public_html/otro-enlace'));
    expect((await write('public_html/nota.txt', 'no')).json().error.code).toBe('METADATA');
    await fs.rm(path.join(dir, 'public_html/otro-enlace'));
  });

  it('detecta que el archivo cambió o desapareció mientras se editaba', async () => {
    const p = 'public_html/config.json';
    const { hash } = (await read(p)).json();
    await fs.writeFile(path.join(dir, p), 'cambiado por SFTP');
    const r = await write(p, 'mi versión', hash);
    expect(r.json().error.code).toBe('CONFLICT');
    expect(await fs.readFile(path.join(dir, p), 'utf8')).toBe('cambiado por SFTP');
    await fs.rm(path.join(dir, p));
    expect((await write(p, 'x', hash)).json().error.code).toBe('CONFLICT');
    await expect(fs.stat(path.join(dir, p))).rejects.toThrow();
  });

  it('no abre binarios ni otras codificaciones, ni escribe en carpetas internas o fuera', async () => {
    await fs.writeFile(path.join(dir, 'public_html/img.bin'), Buffer.from([1, 0, 2]));
    await fs.writeFile(path.join(dir, 'public_html/latin1.txt'), Buffer.from([0x61, 0xf1, 0x6f]));
    expect((await read('public_html/img.bin')).statusCode).toBe(415);
    expect((await read('public_html/latin1.txt')).statusCode).toBe(415);
    await fs.mkdir(path.join(dir, 'acme'), { recursive: true });
    expect((await write('acme/reto', 'x')).statusCode).toBeGreaterThanOrEqual(400);
    for (const p of ['../fuera.txt', '/etc/passwd', 'public_html/../../x']) expect((await write(p, 'x')).statusCode, p).toBeGreaterThanOrEqual(400);
    expect((await call(beto, 'PUT', '/files/write', { siteId, path: 'public_html/nota.txt', content: 'x' })).statusCode).toBe(404);
    expect((await write('public_html/grande.txt', 'ñ'.repeat(1_500_000))).statusCode).toBe(413);
  });

  it('respeta la cuota al crecer un archivo y permite achicarlo', async () => {
    const filler = path.join(dir, 'public_html/relleno');
    await fs.writeFile(filler, Buffer.alloc(60 * 1024 * 1024));
    expect((await write('public_html/nota.txt', 'x'.repeat(4000))).json().error.code).toBe('QUOTA_EXCEEDED');
    expect((await write('public_html/nota.txt', '')).statusCode).toBe(200);
    await fs.rm(filler);
  });
});

describe('descompresión en segundo plano', () => {
  beforeAll(async () => {
    await fs.mkdir(path.join(dir, 'public_html/zips'), { recursive: true });
  });

  it('un ZIP pequeño termina y entrega el resultado', async () => {
    zip('public_html/zips/chico.zip', { 'a/b.txt': 'hola' });
    const { job } = await background('public_html/zips/chico.zip');
    expect(job).toMatchObject({ status: 'done', percent: null, result: { added: 1, skippedCount: 0 } });
    expect(await fs.readFile(path.join(dir, 'public_html/zips/a/b.txt'), 'utf8')).toBe('hola');
  });

  it('un ZIP grande informa un porcentaje creciente y no se puede lanzar dos veces', async () => {
    zip('public_html/zips/grande.zip', Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`g/${i}.bin`, 2 * 1024 * 1024])));
    const first = await call(ana, 'POST', '/files/extract', { siteId, path: 'public_html/zips/grande.zip', background: true });
    const again = await call(ana, 'POST', '/files/extract', { siteId, path: 'public_html/zips/grande.zip', background: true });
    expect(again.statusCode).toBe(409);
    const list = (await call(ana, 'GET', `/files/extract?siteId=${siteId}`)).json() as ExtractJobDTO[];
    expect(list.map((j) => j.id)).toEqual([first.json().id]);
    expect((await call(beto, 'GET', `/files/extract/${first.json().id}?siteId=${siteId}`)).statusCode).toBe(404);
    const percents: number[] = [];
    let job = first.json() as ExtractJobDTO;
    while (job.status === 'running') {
      job = (await call(ana, 'GET', `/files/extract/${job.id}?siteId=${siteId}`)).json() as ExtractJobDTO;
      if (job.percent !== null) percents.push(job.percent);
    }
    expect(job.status).toBe('done');
    expect(percents.length).toBeGreaterThan(0);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
    expect(Math.max(...percents)).toBeLessThanOrEqual(100);
    expect(await leftovers('public_html/zips')).toEqual([]);
  }, 30_000);

  it('un ZIP inválido, con rutas maliciosas o sin cuota termina en error sin dejar restos', async () => {
    await fs.writeFile(path.join(dir, 'public_html/zips/roto.zip'), 'esto no es un zip');
    zip('public_html/zips/malo.zip', { '../../fuera.txt': 'x' });
    zip('public_html/zips/enorme.zip', { 'e/1.bin': 70 * 1024 * 1024 });
    for (const [name, text] of [
      ['roto', /ZIP válido/],
      ['malo', /ruta no permitida/],
      ['enorme', /espacio suficiente/],
    ] as const) {
      const { job } = await background(`public_html/zips/${name}.zip`);
      expect(job.status, name).toBe('error');
      expect(job.error, name).toMatch(text);
    }
    await expect(fs.stat(path.join(dir, 'fuera.txt'))).rejects.toThrow();
    await expect(fs.stat(path.join(dir, 'public_html/zips/e'))).rejects.toThrow();
    expect(await leftovers('public_html/zips')).toEqual([]);
    expect((await ctx.db.query('SELECT 1 FROM disk_reservations')).rows).toHaveLength(0);
  }, 30_000);

  it('limpia el resto de una extracción cuyo proceso ya no existe', async () => {
    await fs.mkdir(path.join(dir, 'public_html/zips/.dp-extract-999999999-abc'), { recursive: true });
    zip('public_html/zips/otro.zip', { 'o.txt': 'o' });
    await background('public_html/zips/otro.zip');
    expect(await leftovers('public_html/zips')).toEqual([]);
  });

  it('un tar no inventa porcentaje', async () => {
    execFileSync('tar', ['-czf', path.join(dir, 'public_html/zips/t.tar.gz'), '-C', path.join(dir, 'public_html/zips'), 'a']);
    const { job, seen } = await background('public_html/zips/t.tar.gz', { overwrite: true });
    expect(job.status).toBe('done');
    expect(seen.every((j) => j.percent === null)).toBe(true);
  });
});
