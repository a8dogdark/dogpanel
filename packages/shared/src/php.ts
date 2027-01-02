import { z } from 'zod';

/** Parámetros y extensiones de PHP que DOGPANEL administra por sitio. */

/** Tamaños de subida que se ofrecen (MB). 1 GB es el máximo absoluto de DOGPANEL. */
export const UPLOAD_SIZES_MB = [128, 256, 512, 1024] as const;
export const MAX_UPLOAD_MB = 1024;
/** Holgura que se añade a post_max_size y a Nginx: un formulario ocupa algo más que su archivo. */
export const POST_OVERHEAD_MB = 8;

/** Valores con los que arranca el PHP de un sitio mientras nadie los cambie. La subida la recortan el plan y el servidor. */
export const PHP_DEFAULTS = {
  uploadMaxMb: MAX_UPLOAD_MB,
  // post_max_size no se fija aquí: sigue siempre a la subida (más la holgura del formulario).
  // Recibir un archivo no lo carga en memoria: 256 MB bastan y caben en un equipo de 2 GB.
  memoryLimitMb: 256,
  maxExecutionSeconds: 300,
  maxInputSeconds: 300,
} as const;

export const PHP_OPTIONS = {
  memoryLimitMb: [64, 128, 256, 512, 1024],
  maxExecutionSeconds: [30, 60, 120, 300, 600],
  maxInputSeconds: [30, 60, 120, 300, 600],
  maxInputVars: [1000, 3000, 5000, 10000, 20000],
  maxFileUploads: [20, 50, 100, 200],
  sessionLifetimeSeconds: [1440, 3600, 14400, 86400, 604800],
} as const;

export const phpSettingsSchema = z
  .object({
    memoryLimitMb: z.number().int().min(32).max(1024),
    uploadMaxMb: z.number().int().min(1).max(MAX_UPLOAD_MB),
    postMaxMb: z.number().int().min(1).max(MAX_UPLOAD_MB),
    maxExecutionSeconds: z.number().int().min(5).max(600),
    maxInputSeconds: z.number().int().min(5).max(600),
    maxInputVars: z.number().int().min(100).max(20000),
    maxFileUploads: z.number().int().min(1).max(200),
    sessionLifetimeSeconds: z.number().int().min(300).max(604800),
    displayErrors: z.boolean(),
    allowUrlFopen: z.boolean(),
    shortOpenTag: z.boolean(),
    timezone: z.string().max(64).regex(/^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+){0,2}$/),
  })
  .partial()
  .strict();
export type PhpSettings = z.infer<typeof phpSettingsSchema>;

/** post_max_size que se aplica: nunca menor que la subida, más la holgura del formulario. */
export function effectivePostMb(s: PhpSettings): number | null {
  if (s.uploadMaxMb === undefined && s.postMaxMb === undefined) return null;
  return Math.max(s.postMaxMb ?? 0, s.uploadMaxMb ?? 0) + POST_OVERHEAD_MB;
}

/** client_max_body_size de Nginx para un sitio. */
export function clientBodyMb(s: PhpSettings): number {
  const post = effectivePostMb(s);
  return post === null ? 64 : Math.max(64, post + 1);
}

export const extensionNameSchema = z.string().regex(/^[A-Za-z0-9_]{1,40}$/, 'Nombre de extensión inválido');

export interface ExtensionInfo {
  label: string;
  /** Extensiones sin las que no puede cargarse. */
  requires?: string[];
  /** Sufijo del paquete en Debian/Ubuntu (php8.x-<deb>) y en AlmaLinux (php-<rhel>). Sin ellos no se ofrece instalar. */
  deb?: string;
  rhel?: string;
  /** Sufijo en los repositorios Remi (PHP adicional en AlmaLinux), si difiere del de AlmaLinux. */
  remi?: string;
}

const pkg = (label: string, deb: string, rhel: string, requires?: string[], remi?: string): ExtensionInfo => ({ label, deb, rhel, requires, remi });

export const EXTENSION_CATALOG: Record<string, ExtensionInfo> = {
  apcu: pkg('APCu (caché en memoria)', 'apcu', 'pecl-apcu'),
  bcmath: pkg('BCMath (cálculo de precisión)', 'bcmath', 'bcmath'),
  bz2: pkg('Compresión Bzip2', 'bz2', 'common'),
  curl: pkg('cURL (peticiones HTTP)', 'curl', 'common'),
  dom: { ...pkg('DOM (documentos XML)', 'xml', 'xml') },
  gd: pkg('GD (imágenes)', 'gd', 'gd'),
  gmp: pkg('GMP (números grandes)', 'gmp', 'gmp'),
  igbinary: pkg('igbinary (serialización)', 'igbinary', 'pecl-igbinary'),
  imagick: pkg('ImageMagick', 'imagick', 'pecl-imagick', undefined, 'pecl-imagick-im7'),
  intl: pkg('Internacionalización (ICU)', 'intl', 'intl'),
  ldap: pkg('LDAP', 'ldap', 'ldap'),
  mbstring: pkg('Cadenas multibyte', 'mbstring', 'mbstring'),
  memcached: pkg('Memcached', 'memcached', 'pecl-memcached', ['igbinary', 'msgpack']),
  mysqli: pkg('MySQLi (MariaDB)', 'mysql', 'mysqlnd', ['mysqlnd']),
  mysqlnd: pkg('Controlador nativo MySQL', 'mysql', 'mysqlnd'),
  opcache: pkg('OPcache (acelerador)', 'opcache', 'opcache'),
  pdo: { label: 'PDO (acceso a bases de datos)' },
  pdo_mysql: pkg('PDO MySQL/MariaDB', 'mysql', 'mysqlnd', ['pdo', 'mysqlnd']),
  pdo_pgsql: pkg('PDO PostgreSQL', 'pgsql', 'pgsql', ['pdo']),
  pdo_sqlite: pkg('PDO SQLite', 'sqlite3', 'pdo', ['pdo']),
  pgsql: pkg('PostgreSQL', 'pgsql', 'pgsql'),
  posix: pkg('POSIX (procesos y usuarios)', 'common', 'process'),
  redis: pkg('Redis', 'redis', 'pecl-redis6', ['igbinary']),
  simplexml: pkg('SimpleXML', 'xml', 'xml'),
  soap: pkg('SOAP (servicios web)', 'soap', 'soap'),
  sqlite3: pkg('SQLite 3', 'sqlite3', 'pdo'),
  xml: pkg('XML', 'xml', 'xml'),
  xmlreader: pkg('XMLReader', 'xml', 'xml', ['dom']),
  xmlwriter: pkg('XMLWriter', 'xml', 'xml'),
  xsl: pkg('XSL (transformaciones XML)', 'xml', 'xml', ['dom']),
  zip: pkg('ZIP', 'zip', 'pecl-zip'),
};

export const INSTALLABLE_EXTENSIONS = Object.entries(EXTENSION_CATALOG)
  .filter(([, e]) => e.deb && e.rhel)
  .map(([name]) => name);

export const extensionLabel = (name: string): string => EXTENSION_CATALOG[name]?.label ?? name;

/**
 * Desactivar una extensión arrastra a las que dependen de ella. `requires` solo cuenta si la
 * dependencia está presente en el servidor (p. ej. igbinary es opcional según el paquete).
 */
export function disabledClosure(disabled: Iterable<string>, available: Iterable<string>): string[] {
  const off = new Set(disabled);
  const all = [...available];
  for (let changed = true; changed; ) {
    changed = false;
    for (const name of all) {
      if (!off.has(name) && EXTENSION_CATALOG[name]?.requires?.some((r) => off.has(r))) {
        off.add(name);
        changed = true;
      }
    }
  }
  return [...off].sort();
}
