import { describe, expect, it } from 'vitest';
import {
  checkPasswordPolicy,
  dbIdentSchema,
  domainSchema,
  fileModeSchema,
  isIpOrCidr,
  isSafeRelativePath,
  relPathSchema,
  servicePasswordSchema,
  cronCommandSchema,
  slugFromDomain,
  siteSystemUser,
  unixUserSchema,
  appCommandSchema,
  proxyTargetSchema,
} from '@dogpanel/shared';

describe('dominios', () => {
  it.each(['ejemplo.com', 'sub.ejemplo.co', 'a-b.example.org', 'xn--bcher-kva.ch'])('acepta %s', (d) => {
    expect(domainSchema.safeParse(d).success).toBe(true);
  });
  it('normaliza a minúsculas', () => expect(domainSchema.parse(' Ejemplo.COM ')).toBe('ejemplo.com'));
  it.each(['', 'localhost', '-a.com', 'a..com', 'ejemplo.com;rm -rf /', 'ejemplo.com\nserver_name x', '*.ejemplo.com', 'ejemplo.com/', '../etc'])(
    'rechaza %j',
    (d) => expect(domainSchema.safeParse(d).success).toBe(false),
  );
});

describe('identificadores', () => {
  it('BD: válidos e inválidos', () => {
    expect(dbIdentSchema.safeParse('mi_bd1').success).toBe(true);
    for (const bad of ['1bd', 'Bd', 'bd-1', "bd'; DROP", 'a'.repeat(33), 'mysql', 'postgres', 'dogpanel']) {
      expect(dbIdentSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
  it('usuarios del sistema', () => {
    expect(unixUserSchema.safeParse('cliente_1').success).toBe(true);
    for (const bad of ['root', 'www-data', 'A', '1abc', 'a b', 'a:b']) expect(unixUserSchema.safeParse(bad).success, bad).toBe(false);
  });
  it('slug y usuario de sitio', () => {
    expect(slugFromDomain('www.Mi-Sitio.com')).toBe('www-mi-sitio-com');
    expect(slugFromDomain('123.com')).toBe('s-123-com');
    expect(siteSystemUser('mi-sitio-com')).toBe('dp_mi_sitio_com');
  });
});

describe('IP / CIDR', () => {
  it.each(['10.0.0.1', '192.168.1.0/24', '::1', '2001:db8::/32', '0.0.0.0/0'])('acepta %s', (v) => expect(isIpOrCidr(v)).toBe(true));
  it.each(['256.1.1.1', '10.0.0.1/33', 'abc', '10.0.0.1/24/1', '1.2.3', '"; rm', ''])('rechaza %j', (v) => expect(isIpOrCidr(v)).toBe(false));
});

describe('rutas relativas (path traversal)', () => {
  it.each(['', 'public', 'public/index.html', 'a/b/c.txt', './a'])('acepta %j', (p) => expect(isSafeRelativePath(p)).toBe(true));
  it.each(['/etc/passwd', '../x', 'a/../../b', 'a/..', 'a\0b', '\\windows', 'a\nb'])('rechaza %j', (p) => expect(isSafeRelativePath(p)).toBe(false));
  it('normaliza', () => expect(relPathSchema.parse('./a//b/./c/')).toBe('a/b/c'));
});

describe('permisos de archivos', () => {
  it.each(['644', '755', '600', '750', '640'])('acepta %s', (m) => expect(fileModeSchema.safeParse(m).success).toBe(true));
  it.each(['777', '666', '4755', '7', 'abc', '646'])('rechaza %s', (m) => expect(fileModeSchema.safeParse(m).success).toBe(false));
});

describe('política de contraseñas', () => {
  it('acepta una contraseña fuerte', () => expect(checkPasswordPolicy('Un4-Clave-Segura!').ok).toBe(true));
  it('rechaza débiles', () => {
    expect(checkPasswordPolicy('corta1!A').ok).toBe(false);
    expect(checkPasswordPolicy('sinmayusculas123!').ok).toBe(false);
    expect(checkPasswordPolicy('SINMINUSCULAS123!').ok).toBe(false);
    expect(checkPasswordPolicy('SinNumerosAqui!!').ok).toBe(false);
    expect(checkPasswordPolicy('SinSimbolos12345').ok).toBe(false);
    expect(checkPasswordPolicy('Admin-Admin-2026!', 'admin').ok).toBe(false);
  });
  it('contraseñas de servicio sin caracteres peligrosos', () => {
    expect(servicePasswordSchema.safeParse('Abc123!@#xyzQ').success).toBe(true);
    for (const bad of ["abc'def123456", 'abc"def123456', 'abc\\def123456', 'abc def123456', 'abc\ndef123456']) {
      expect(servicePasswordSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe('comandos', () => {
  it('cron: una sola línea', () => {
    expect(cronCommandSchema.safeParse('php artisan schedule:run').success).toBe(true);
    expect(cronCommandSchema.safeParse('echo a\n* * * * * root rm -rf /').success).toBe(false);
  });
  it('apps: lista de ejecutables y caracteres seguros', () => {
    expect(appCommandSchema.safeParse('node server.js').success).toBe(true);
    expect(appCommandSchema.safeParse('venv/bin/gunicorn -b 127.0.0.1:8000 app:app').success).toBe(true);
    for (const bad of ['bash -c x', 'node a.js; rm -rf /', 'node $(id)', 'node %h', 'node a.js\nExecStartPre=/bin/sh', '/bin/sh']) {
      expect(appCommandSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
  it('proxy: destino http(s) con puerto', () => {
    expect(proxyTargetSchema.safeParse('http://127.0.0.1:3000').success).toBe(true);
    expect(proxyTargetSchema.safeParse('http://127.0.0.1:3000; return 200').success).toBe(false);
    expect(proxyTargetSchema.safeParse('file:///etc/passwd').success).toBe(false);
  });
});
