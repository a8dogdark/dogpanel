import { resolveBinary } from '../../apps/agent/src/exec';
import { buildMemoryMb } from '../../apps/agent/src/handlers/sites';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PLACEHOLDER_MARK, siteFsOp } from '../../apps/agent/src/sitefs';
import { safeEntryName } from '../../apps/agent/src/unzip';

// Los ZIP se crean con el módulo de Python: permite fabricar también los maliciosos.
function zip(file: string, script: string) {
  const r = spawnSync('python3', ['-I', '-c', `import zipfile,sys\nz=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED)\n${script}\nz.close()`, file], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
}

let site: string;
const at = (p: string) => path.join(site, p);
const text = (p: string) => fs.readFile(at(p), 'utf8');
const extract = (p: string, extra: object = {}) => siteFsOp(site, { op: 'extract', path: p, ...extra }) as Promise<{ added: number; skippedCount: number; skipped: string[]; links: number }>;

beforeEach(async () => {
  site = await fs.mkdtemp(path.join(os.tmpdir(), 'dp-zip-'));
  for (const d of ['public_html', 'deploy', 'process', 'tmp']) await fs.mkdir(at(d));
});
afterEach(() => fs.rm(site, { recursive: true, force: true }));

const stagesLeft = async () => (await fs.readdir(site, { recursive: true })).filter((n) => path.basename(n).startsWith('.dp-'));

describe('descomprimir ZIP', () => {
  it('extrae en la carpeta del propio archivo, con carpetas y contenido íntegro', async () => {
    zip(at('deploy/p.zip'), "z.writestr('mi-proyecto/src/app.js', 'x'*100000)\nz.writestr('mi-proyecto/vacio.txt', '')\nz.writestr('nombre con espacios ñ.txt', 'hola')");
    expect(await extract('deploy/p.zip')).toMatchObject({ added: 2, skippedCount: 0 });
    expect((await text('deploy/mi-proyecto/src/app.js')).length).toBe(100000);
    expect(await text('deploy/nombre con espacios ñ.txt')).toBe('hola');
    expect(await stagesLeft()).toEqual([]);
  });

  it('admite los ZIP de Windows con barras invertidas', async () => {
    zip(at('public_html/w.zip'), "i=zipfile.ZipInfo('a')\ni.filename='css\\\\estilo.css'\nz.writestr(i,'body{}')");
    await extract('public_html/w.zip');
    expect(await text('public_html/css/estilo.css')).toBe('body{}');
  });

  it('reemplaza la página inicial del panel y conserva lo demás salvo que se pida sobrescribir', async () => {
    await fs.writeFile(at('public_html/index.html'), `<p>${PLACEHOLDER_MARK}</p>`);
    await fs.writeFile(at('public_html/mio.txt'), 'original');
    zip(at('public_html/w.zip'), "z.writestr('index.html','nuevo')\nz.writestr('mio.txt','del-zip')");
    expect(await extract('public_html/w.zip')).toMatchObject({ added: 1, skipped: ['mio.txt'] });
    expect(await text('public_html/index.html')).toBe('nuevo');
    expect(await text('public_html/mio.txt')).toBe('original');
    await extract('public_html/w.zip', { overwrite: true });
    expect(await text('public_html/mio.txt')).toBe('del-zip');
  });

  it.each(['../fuera.txt', '/etc/fuera.txt', 'a/../../fuera.txt', '..\\\\fuera.txt', 'C:/fuera.txt'])('rechaza la ruta %s sin escribir nada', async (name) => {
    zip(at('public_html/m.zip'), `z.writestr('antes.txt','x')\ni=zipfile.ZipInfo('a')\ni.filename='${name}'\nz.writestr(i,'x')`);
    await expect(extract('public_html/m.zip')).rejects.toMatchObject({ code: 'PATH_FORBIDDEN' });
    expect(await fs.readdir(at('public_html'))).toEqual(['m.zip']);
    expect(await stagesLeft()).toEqual([]);
  });

  it('no crea enlaces simbólicos', async () => {
    zip(at('public_html/l.zip'), "i=zipfile.ZipInfo('pw')\ni.create_system=3\ni.external_attr=0o120777<<16\nz.writestr(i,'/etc/passwd')\nz.writestr('ok.txt','1')");
    expect(await extract('public_html/l.zip')).toMatchObject({ added: 1, links: 1 });
    await expect(fs.lstat(at('public_html/pw'))).rejects.toThrow();
  });

  it('tampoco los de un tar', async () => {
    await fs.symlink('/etc/passwd', at('deploy/pw'));
    await fs.writeFile(at('deploy/ok.txt'), '1');
    expect(spawnSync('tar', ['-czf', at('public_html/l.tar.gz'), '-C', at('deploy'), 'pw', 'ok.txt']).status).toBe(0);
    expect(await extract('public_html/l.tar.gz')).toMatchObject({ added: 1, links: 1 });
    await expect(fs.lstat(at('public_html/pw'))).rejects.toThrow();
  });

  it('no escribe a través de un enlace que ya existía en el destino', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'dp-out-'));
    await fs.symlink(outside, at('public_html/sub'));
    zip(at('public_html/s.zip'), "z.writestr('sub/x.txt','x')");
    expect(await extract('public_html/s.zip', { overwrite: true })).toMatchObject({ skipped: ['sub'] });
    expect(await fs.readdir(outside)).toEqual([]);
    await fs.rm(outside, { recursive: true });
  });

  it('aplica el límite de espacio antes de escribir y ante cabeceras que mienten', async () => {
    zip(at('public_html/b.zip'), "z.writestr('grande', b'\\0'*5000000)");
    await expect(extract('public_html/b.zip', { maxBytes: 1_000_000 })).rejects.toMatchObject({ code: 'TOO_LARGE' });
    // Declara 10 bytes en el directorio central y contiene 5 MB.
    const buf = await fs.readFile(at('public_html/b.zip'));
    buf.writeUInt32LE(10, buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 24);
    await fs.writeFile(at('public_html/b.zip'), buf);
    await expect(extract('public_html/b.zip', { maxBytes: 1_000_000 })).rejects.toMatchObject({ code: 'BAD_ARCHIVE' });
    await expect(fs.lstat(at('public_html/grande'))).rejects.toThrow();
    expect(await stagesLeft()).toEqual([]);
  });

  it('informa de un archivo dañado o que no es ZIP', async () => {
    await fs.writeFile(at('public_html/no.zip'), 'esto no es un zip, solo texto suficientemente largo');
    await expect(extract('public_html/no.zip')).rejects.toMatchObject({ code: 'BAD_ARCHIVE' });
  });

  it('normaliza las rutas inofensivas', () => {
    expect(safeEntryName('./a//b/')).toBe('a/b');
  });
});

describe('carpetas del dominio', () => {
  it('deploy y app, si el cliente las crea, son carpetas corrientes', async () => {
    await fs.mkdir(at('app'));
    await expect(siteFsOp(site, { op: 'remove', path: 'app' })).resolves.toMatchObject({ deleted: true });
    await expect(siteFsOp(site, { op: 'rename', path: 'deploy', newName: 'otro' })).resolves.toBeTruthy();
    await fs.rename(at('otro'), at('deploy'));
  });

  it.each(['public_html', 'process'])('%s no se puede eliminar, renombrar ni mover', async (dir) => {
    for (const q of [{ op: 'remove', path: dir }, { op: 'rename', path: dir, newName: 'x' }, { op: 'move', path: dir, dest: 'tmp/x' }] as const) {
      await expect(siteFsOp(site, q)).rejects.toMatchObject({ code: 'PROTECTED' });
    }
  });

  it('publica solo los archivos generados: sin .env, dependencias ni enlaces', async () => {
    const out = 'deploy/web/dist';
    await fs.mkdir(at(`${out}/assets`), { recursive: true });
    await fs.mkdir(at(`${out}/node_modules`));
    await fs.writeFile(at(`${out}/index.html`), 'app');
    await fs.writeFile(at(`${out}/assets/a.js`), 'js');
    await fs.writeFile(at(`${out}/.env`), 'SECRETO=1');
    await fs.symlink('/etc/passwd', at(`${out}/pw`));
    await fs.writeFile(at('public_html/index.html'), 'anterior');
    await siteFsOp(site, { op: 'publish', from: 'deploy/web', path: 'public_html' });
    expect((await fs.readdir(at('public_html'))).sort()).toEqual(['assets', 'index.html']);
    expect(await text('public_html/index.html')).toBe('app');
    // El proyecto queda como estaba.
    expect(await text(`${out}/index.html`)).toBe('app');
  });
});

describe('programas que usa el traslado a /home', () => {
  // En modo de pruebas la copia se hace en Node: sin esto, un programa no autorizado pasa inadvertido.
  it('el agente puede ejecutar cp, semanage y restorecon', () => {
    for (const name of ['cp', 'semanage', 'restorecon', 'usermod']) expect(() => resolveBinary(name), name).not.toThrow();
  });
});

describe('memoria para compilar', () => {
  it('usa al menos 1 GB salvo que el plan fije otro límite', () => {
    expect(buildMemoryMb(null, 256)).toBe(1024);
    expect(buildMemoryMb(null, 2048)).toBe(2048);
    expect(buildMemoryMb(512, 256)).toBe(512);
  });
});

describe('subida por tramos', () => {
  const id = 'a'.repeat(32);
  const b64 = (s: string) => Buffer.from(s).toString('base64');

  it('solo coloca el archivo al terminar, respeta la sobrescritura y el límite', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dp-part-'));
    const write = (text: string, done: boolean, extra: { overwrite?: boolean; maxBytes?: number; abort?: boolean } = {}) =>
      siteFsOp(root, { op: 'write', path: 'a.txt', contentBase64: b64(text), overwrite: extra.overwrite ?? false, maxBytes: extra.maxBytes, part: { id, done, abort: extra.abort } });
    const text = () => fs.readFile(path.join(root, 'a.txt'), 'utf8');

    await write('uno-', false);
    await expect(text()).rejects.toThrow();
    await write('dos', true);
    expect(await text()).toBe('uno-dos');

    await expect(write('x', false)).rejects.toThrow('ya existe');
    await write('nuevo', false, { overwrite: true });
    expect(await text()).toBe('uno-dos');
    await write('', false, { abort: true });
    await write('final', true, { overwrite: true });
    expect(await text()).toBe('final');

    await write('1234', false, { overwrite: true, maxBytes: 6 });
    await expect(write('5678', true, { overwrite: true, maxBytes: 6 })).rejects.toThrow('máximo');
    expect(await text()).toBe('final');
    expect(await fs.readdir(root)).toEqual(['a.txt']);

    const part = await siteFsOp(root, { op: 'read', path: 'a.txt', maxBytes: 100, offset: 2, length: 2 });
    expect(part).toMatchObject({ size: 5, contentBase64: b64('na') });
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe('archivos grandes y cuota', () => {
  const write = (p: string, data: string, part: object) =>
    siteFsOp(site, { op: 'write', path: p, contentBase64: Buffer.from(data).toString('base64'), overwrite: false, part: { id: 'a'.repeat(32), done: false, ...part } });

  it('reconstruye por tramos, admite repetir un tramo y no deja restos', async () => {
    await write('public_html/v.bin', 'hola ', { offset: 0, total: 10 });
    await write('public_html/v.bin', 'mundo', { offset: 5, total: 10 });
    await write('public_html/v.bin', 'mundo', { offset: 5, total: 10, done: true });
    expect(await text('public_html/v.bin')).toBe('hola mundo');
    expect(await stagesLeft()).toEqual([]);
  });

  it('no acepta huecos ni un tamaño distinto del declarado', async () => {
    await expect(write('public_html/h.bin', 'x', { offset: 5, total: 6 })).rejects.toMatchObject({ code: 'OFFSET' });
    await expect(write('public_html/h2.bin', 'abc', { offset: 0, total: 9, done: true })).rejects.toMatchObject({ code: 'INCOMPLETE' });
    await expect(fs.stat(at('public_html/h2.bin'))).rejects.toThrow();
  });

  it('lee ZIP64 y mide lo que ocupará antes de extraer', async () => {
    // force_zip64 escribe los tamaños en el campo extra, como en un ZIP de más de 4 GB.
    zip(at('public_html/g.zip'), "with z.open('grande.bin','w',force_zip64=True) as f:\n  f.write(b'x'*200000)\nfor i in range(3):\n  z.writestr('n%d.txt'%i,'y')");
    expect(await siteFsOp(site, { op: 'measure', path: 'public_html/g.zip', archive: true })).toEqual({ bytes: 200003 });
    await extract('public_html/g.zip');
    expect((await text('public_html/grande.bin')).length).toBe(200000);
  });

  it('lee el directorio ZIP64 cuando hay más de 65535 elementos', async () => {
    zip(at('public_html/m.zip'), "for i in range(66000):\n  z.writestr('d/%d'%i,'')");
    expect(await siteFsOp(site, { op: 'measure', path: 'public_html/m.zip', archive: true })).toEqual({ bytes: 0 });
  }, 30_000);

  it('no extrae nada si el contenido no cabe, aunque el ZIP sea pequeño', async () => {
    zip(at('public_html/bomba.zip'), "z.writestr('a.bin','0'*5_000_000)");
    expect((await fs.stat(at('public_html/bomba.zip'))).size).toBeLessThan(100_000);
    await expect(extract('public_html/bomba.zip', { maxBytes: 1_000_000 })).rejects.toMatchObject({ code: 'TOO_LARGE' });
    expect(await fs.readdir(at('public_html'))).toEqual(['bomba.zip']);
    expect(await stagesLeft()).toEqual([]);
  });
});
