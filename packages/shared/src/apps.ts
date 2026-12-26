import { z } from 'zod';

/**
 * Catálogo del instalador de aplicaciones. Solo figuran las que DOGPANEL sabe instalar de
 * principio a fin desde su fuente oficial y con verificación de integridad.
 */

export const APP_IDS = ['wordpress', 'classicpress', 'woocommerce', 'joomla', 'drupal', 'prestashop', 'opencart', 'grav', 'serendipity', 'backdrop', 'nextcloud'] as const;
export type AppId = (typeof APP_IDS)[number];

export interface AppVersion {
  version: string;
  /** Rama, para mostrar: "6.2", "33". */
  branch: string;
  url: string;
  /**
   * Suma publicada por la fuente oficial; null = se consulta al descargar. «files» indica que la
   * fuente publica la suma de cada archivo en vez de la del paquete.
   */
  checksum: { algorithm: 'md5' | 'sha1' | 'sha256'; value: string | null; url: string | null; files?: boolean };
  minPhp: string;
  /** Primera versión de PHP que ya NO admite (exclusiva). */
  belowPhp: string | null;
}

export interface AppDefinition {
  id: AppId;
  name: string;
  /** Inicial y color de la tarjeta (no se reproducen los logotipos registrados de terceros). */
  mark: string;
  color: string;
  description: string;
  homepage: string;
  extensions: string[];
  recommendedExtensions: string[];
  minMemoryMb: number;
  diskMb: number;
  /** false = la aplicación no usa base de datos (guarda su contenido en archivos). */
  database: boolean;
  /** true = el panel puede actualizarla; si no, se actualiza con el método propio de la aplicación. */
  updatable: boolean;
  /** Zona de administración, relativa a la carpeta de instalación. */
  adminPath: string;
}

export const APPS: Record<AppId, AppDefinition> = {
  wordpress: {
    id: 'wordpress',
    name: 'WordPress',
    mark: 'W',
    color: '#21759b',
    description: 'Blogs y sitios web. El gestor de contenidos más extendido.',
    homepage: 'https://wordpress.org',
    extensions: ['mysqli'],
    recommendedExtensions: ['curl', 'dom', 'gd', 'intl', 'mbstring', 'xml', 'zip'],
    minMemoryMb: 128,
    diskMb: 150,
    database: true,
    updatable: true,
    adminPath: 'wp-admin/',
  },
  classicpress: {
    id: 'classicpress',
    name: 'ClassicPress',
    mark: 'C',
    color: '#057f99',
    description: 'Gestor de contenidos ligero derivado de WordPress, sin editor de bloques.',
    homepage: 'https://www.classicpress.net',
    extensions: ['mysqli'],
    recommendedExtensions: ['curl', 'dom', 'gd', 'intl', 'mbstring', 'xml', 'zip'],
    minMemoryMb: 128,
    diskMb: 150,
    database: true,
    updatable: true,
    adminPath: 'wp-admin/',
  },
  woocommerce: {
    id: 'woocommerce',
    name: 'WooCommerce',
    mark: 'Wc',
    color: '#7f54b3',
    description: 'Tienda en línea: instala WordPress con la extensión oficial WooCommerce ya activada.',
    homepage: 'https://woocommerce.com',
    extensions: ['dom', 'mbstring', 'mysqli'],
    recommendedExtensions: ['curl', 'gd', 'intl', 'xml', 'zip'],
    minMemoryMb: 256,
    diskMb: 400,
    database: true,
    updatable: true,
    adminPath: 'wp-admin/',
  },
  drupal: {
    id: 'drupal',
    name: 'Drupal',
    mark: 'D',
    color: '#0678be',
    description: 'Gestor de contenidos flexible para proyectos complejos.',
    homepage: 'https://www.drupal.org',
    extensions: ['dom', 'gd', 'mbstring', 'pdo_mysql', 'simplexml', 'xml'],
    recommendedExtensions: ['curl', 'intl', 'zip'],
    minMemoryMb: 256,
    diskMb: 300,
    database: true,
    updatable: false,
    adminPath: 'user/login',
  },
  prestashop: {
    id: 'prestashop',
    name: 'PrestaShop',
    mark: 'P',
    color: '#df0067',
    description: 'Tienda en línea con catálogo, carrito y gestión de pedidos.',
    homepage: 'https://prestashop-project.org',
    extensions: ['curl', 'dom', 'fileinfo', 'gd', 'intl', 'mbstring', 'pdo_mysql', 'simplexml', 'zip'],
    recommendedExtensions: [],
    minMemoryMb: 512,
    diskMb: 1000,
    database: true,
    updatable: false,
    adminPath: '',
  },
  opencart: {
    id: 'opencart',
    name: 'OpenCart',
    mark: 'O',
    color: '#2ac4ea',
    description: 'Tienda en línea sencilla y ligera.',
    homepage: 'https://www.opencart.com',
    extensions: ['curl', 'gd', 'mbstring', 'mysqli', 'zip'],
    recommendedExtensions: [],
    minMemoryMb: 256,
    diskMb: 300,
    database: true,
    updatable: false,
    adminPath: 'admin/',
  },
  grav: {
    id: 'grav',
    name: 'Grav',
    mark: 'G',
    color: '#4a4a55',
    description: 'Blog o sitio sin base de datos: el contenido se guarda en archivos.',
    homepage: 'https://getgrav.org',
    extensions: ['ctype', 'curl', 'dom', 'gd', 'mbstring', 'xml', 'zip'],
    recommendedExtensions: ['intl'],
    minMemoryMb: 128,
    diskMb: 200,
    database: false,
    updatable: true,
    adminPath: 'admin',
  },
  serendipity: {
    id: 'serendipity',
    name: 'Serendipity',
    mark: 'S',
    color: '#4f7a28',
    description: 'Motor de blogs clásico, ligero y con muchos complementos.',
    homepage: 'https://s9y.org',
    extensions: ['intl', 'mysqli', 'xml'],
    recommendedExtensions: ['curl', 'gd', 'mbstring', 'zip'],
    minMemoryMb: 128,
    diskMb: 100,
    database: true,
    updatable: false,
    adminPath: 'serendipity_admin.php',
  },
  backdrop: {
    id: 'backdrop',
    name: 'Backdrop CMS',
    mark: 'B',
    color: '#1b6b8f',
    description: 'Gestor de contenidos para organizaciones pequeñas, derivado de Drupal 7.',
    homepage: 'https://backdropcms.org',
    extensions: ['dom', 'gd', 'mbstring', 'pdo_mysql', 'xml'],
    recommendedExtensions: ['curl', 'intl', 'zip'],
    minMemoryMb: 128,
    diskMb: 100,
    database: true,
    updatable: false,
    adminPath: 'user/login',
  },
  joomla: {
    id: 'joomla',
    name: 'Joomla',
    mark: 'J',
    color: '#d9542c',
    description: 'Gestor de contenidos para portales y sitios corporativos.',
    homepage: 'https://www.joomla.org',
    extensions: ['dom', 'mysqli', 'simplexml', 'xml'],
    recommendedExtensions: ['curl', 'gd', 'intl', 'mbstring', 'zip'],
    minMemoryMb: 256,
    diskMb: 200,
    database: true,
    updatable: true,
    adminPath: 'administrator/',
  },
  nextcloud: {
    id: 'nextcloud',
    name: 'Nextcloud',
    mark: 'N',
    color: '#0082c9',
    description: 'Archivos, calendarios y contactos en su propia nube.',
    homepage: 'https://nextcloud.com',
    extensions: ['ctype', 'curl', 'dom', 'gd', 'mbstring', 'pdo_mysql', 'posix', 'simplexml', 'xmlreader', 'xmlwriter', 'zip'],
    recommendedExtensions: ['bcmath', 'gmp', 'intl', 'fileinfo'],
    minMemoryMb: 512,
    diskMb: 1200,
    database: true,
    updatable: true,
    adminPath: '',
  },
};

/** Subcarpeta dentro de la carpeta pública: vacía = la raíz del dominio. */
export const appPathSchema = z
  .string()
  .trim()
  .max(100)
  .regex(/^([a-z0-9][a-z0-9_-]{0,39}(\/[a-z0-9][a-z0-9_-]{0,39}){0,2})?$/, 'Carpeta inválida: use minúsculas, números, - y _');

export const appBindingSchema = z.object({ app: z.enum(APP_IDS), path: appPathSchema }).strict();
export type AppBinding = z.infer<typeof appBindingSchema>;

/** Usuario administrador y contraseña de la aplicación (se entregan al instalador y no se guardan). */
export const appAdminUserSchema = z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_.-]{2,39}$/, 'Usuario: 3 a 40 caracteres, empezando por letra');
export const appAdminPasswordSchema = z
  .string()
  .min(12, 'La contraseña debe tener al menos 12 caracteres')
  .max(72)
  .regex(/^[\x21-\x7e]+$/, 'La contraseña no admite espacios ni caracteres especiales fuera de ASCII');

/** "8.3" >= "8.2". */
export function phpAtLeast(version: string, min: string): boolean {
  const n = (v: string) => v.split('.').slice(0, 2).reduce((acc, x) => acc * 100 + Number(x), 0);
  return n(version) >= n(min);
}

export const phpSupported = (version: string, v: Pick<AppVersion, 'minPhp' | 'belowPhp'>): boolean =>
  phpAtLeast(version, v.minPhp) && (v.belowPhp === null || !phpAtLeast(version, v.belowPhp));

function php(socket: string, pattern: string, timeout: number, extra = ''): string {
  return `        location ~ ${pattern} {
            fastcgi_split_path_info ^(.+?\\.php)(/.*)$;
            set $dp_path_info $fastcgi_path_info;
            try_files $fastcgi_script_name =404;
            fastcgi_pass unix:${socket};
            fastcgi_index index.php;
            include fastcgi_params;
            fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;
            fastcgi_param DOCUMENT_ROOT $realpath_root;
            fastcgi_param PATH_INFO $dp_path_info;
${extra}            fastcgi_read_timeout ${timeout}s;
        }
`;
}

const deny = (pattern: string) => `        location ~ ${pattern} { deny all; }\n`;

const wordpressBlocked = (base: string) => `${deny(`^${base}(xmlrpc\\.php|wp-config\\.php)$`)}${deny(`^${base}wp-content/uploads/.*\\.php$`)}`;

/** Sin reescrituras, PrestaShop no sirve las imágenes de productos y categorías. */
function prestashopImages(base: string): string {
  const out: string[] = [];
  for (let digits = 1; digits <= 7; digits++) {
    const dirs = Array.from({ length: digits }, (_v, i) => `$${i + 1}`);
    out.push(`        rewrite "^${base}${'(\\d)'.repeat(digits)}(-[\\w-]+)?/.+\\.(jpg|webp|avif)$" ${base}img/p/${dirs.join('/')}/${dirs.join('')}$${digits + 1}.$${digits + 2} last;\n`);
  }
  out.push(`        rewrite "^${base}c/(\\d+)(-[\\w-]+)?/.+\\.(jpg|webp|avif)$" ${base}img/c/$1$2.$3 last;\n`);
  return out.join('');
}

/** Las rutas de administración de PrestaShop caen en su propio controlador, no en el de la tienda. */
const prestashopAdmin = (base: string) =>
  `        location ~ "^${base}(?<dp_admin>admin-[a-z0-9]+)/" { try_files $uri $uri/ ${base}$dp_admin/index.php$is_args$args; }\n`;

/** Lo que cada aplicación nunca debe servir ni ejecutar desde la web. */
const BLOCKED: Record<Exclude<AppId, 'nextcloud'>, (base: string) => string> = {
  wordpress: wordpressBlocked,
  classicpress: wordpressBlocked,
  woocommerce: wordpressBlocked,
  joomla: (base) => `${deny(`^${base}configuration\\.php$`)}${deny(`^${base}(cache|logs|tmp|administrator/logs|images)/.*\\.php$`)}`,
  drupal: (base) =>
    deny(`^${base}(sites/[^/]+/files/.*\\.php|sites/[^/]+/private/|sites/[^/]+/settings.*\\.php|vendor/)`) +
    deny(`^${base}.*\\.(engine|inc|install|make|module|profile|po|sh|sql|theme|twig|yml|yaml)$`),
  prestashop: (base) => `${deny(`^${base}(app|classes|config|download|img|src|upload|var|vendor)/.*\\.(php|yml|yaml|xml|log|twig|tpl)$`)}${prestashopImages(base)}`,
  opencart: (base) => deny(`^${base}(system/|config(-dist)?\\.php$|admin/config(-dist)?\\.php$|image/.*\\.php$)`),
  serendipity: (base) =>
    deny(`^${base}(serendipity_config_local\\.inc\\.php$|(uploads|archives|templates_c)/.*\\.php$)`) + deny(`^${base}(sql|docs|deployment)/|^${base}.*\\.(tpl|sql|db)$`),
  backdrop: (base) =>
    deny(`^${base}(settings(\\.local)?\\.php$|files/config_|files/.*\\.php$)`) + deny(`^${base}.*\\.(engine|inc|install|module|profile|po|sh|sql|theme|tpl\\.php|info|json)$`),
  grav: (base) =>
    deny(`^${base}(cache|bin|logs|backup|tests|tmp)/`) +
    deny(`^${base}(system|vendor|user)/.*\\.(txt|xml|md|html|yaml|yml|php|pl|py|cgi|twig|sh|bat|json|lock)$`) +
    deny(`^${base}(LICENSE\\.txt|composer\\.(json|lock)|nginx\\.conf|web\\.config|README\\.md|CHANGELOG\\.md)$`),
};

/** Reglas de Nginx de las aplicaciones de un sitio. Las carpetas más profundas van primero. */
export function renderAppLocations(apps: AppBinding[], socket: string, timeout: number): string {
  return [...apps]
    .sort((a, b) => b.path.length - a.path.length)
    .map(({ app, path }) => {
      const base = path ? `/${path}/` : '/';
      const hidden = deny('/\\.(?!well-known)');
      if (app === 'nextcloud') {
        const wellKnown = ['carddav', 'caldav']
          .map((n) => (path === '' ? `\n    location = /.well-known/${n} { return 301 /remote.php/dav/; }\n` : ''))
          .join('');
        return `
    # Nextcloud en ${base}
    location ^~ ${base} {
${hidden}${deny(`^${base}(build|tests|config|lib|3rdparty|templates|data)(/|$)`)}${deny(`^${base}(autotest|occ|issue|indie|db_|console)`)}${php(
          socket,
          `^${base}.*\\.php(/|$)`,
          Math.max(timeout, 3600),
          '            fastcgi_param front_controller_active true;\n            fastcgi_request_buffering off;\n',
        )}        try_files $uri $uri/ ${base}index.php$request_uri;
    }
${wellKnown}`;
      }
      const blocked = BLOCKED[app](base);
      const query = app === 'drupal' || app === 'opencart' || app === 'grav' ? '$query_string' : '$args';
      return `
    # ${APPS[app].name} en ${base}
    location ^~ ${base} {
${hidden}${blocked}${php(socket, '\\.php(/|$)', timeout)}${app === 'prestashop' ? prestashopAdmin(base) : ''}        try_files $uri $uri/ ${base}index.php?${query};
    }
`;
    })
    .join('');
}
