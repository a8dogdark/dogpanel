import { z } from 'zod';

/**
 * Catálogo del instalador de aplicaciones. Solo figuran las que DOGPANEL sabe instalar de
 * principio a fin desde su fuente oficial y con verificación de integridad.
 */

export const APP_IDS = ['wordpress', 'joomla', 'nextcloud'] as const;
export type AppId = (typeof APP_IDS)[number];

export interface AppVersion {
  version: string;
  /** Rama, para mostrar: "6.2", "33". */
  branch: string;
  url: string;
  /** Suma publicada por la fuente oficial; null = se obtiene al descargar (WordPress la publica aparte). */
  checksum: { algorithm: 'sha1' | 'sha256'; value: string | null; url: string | null };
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
  updatable: boolean;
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
    updatable: true,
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
    updatable: true,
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
    updatable: true,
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
      const blocked =
        app === 'wordpress'
          ? `${deny(`^${base}(xmlrpc\\.php|wp-config\\.php)$`)}${deny(`^${base}wp-content/uploads/.*\\.php$`)}`
          : `${deny(`^${base}configuration\\.php$`)}${deny(`^${base}(cache|logs|tmp|administrator/logs|images)/.*\\.php$`)}`;
      return `
    # ${APPS[app].name} en ${base}
    location ^~ ${base} {
${hidden}${blocked}${php(socket, '\\.php(/|$)', timeout)}        try_files $uri $uri/ ${base}index.php?$args;
    }
`;
    })
    .join('');
}
