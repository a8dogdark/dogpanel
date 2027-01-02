import { z } from 'zod';
import { appBindingSchema, renderAppLocations } from './apps.js';
import { phpSettingsSchema } from './php.js';
import { accountLimitsSchema, DOTNET_VERSIONS, type DotnetVersion } from './runtime.js';
import { homeDirectives } from './runtime.js';
import { appPortSchema, domainSchema, isSafeRelativePath, phpVersionSchema, slugSchema } from './validation.js';

export const SITE_TYPES = ['static', 'react', 'php', 'laravel', 'wordpress', 'node', 'python', 'aspnet', 'proxy'] as const;
export type SiteType = (typeof SITE_TYPES)[number];

export const SITE_TYPE_INFO: Record<SiteType, { label: string; runtime: 'nginx' | 'php' | 'process' | 'proxy'; defaultDocRoot: string }> = {
  static: { label: 'HTML estático', runtime: 'nginx', defaultDocRoot: 'public_html' },
  react: { label: 'React / SPA', runtime: 'nginx', defaultDocRoot: 'public_html' },
  php: { label: 'PHP', runtime: 'php', defaultDocRoot: 'public_html' },
  laravel: { label: 'Laravel', runtime: 'php', defaultDocRoot: 'public_html/public' },
  wordpress: { label: 'WordPress', runtime: 'php', defaultDocRoot: 'public_html' },
  node: { label: 'Node.js', runtime: 'process', defaultDocRoot: 'public_html' },
  python: { label: 'Python (WSGI/ASGI)', runtime: 'process', defaultDocRoot: 'public_html' },
  aspnet: { label: 'ASP.NET (.NET)', runtime: 'process', defaultDocRoot: 'public_html' },
  proxy: { label: 'Proxy inverso', runtime: 'proxy', defaultDocRoot: 'public' },
};

/**
 * Comando de una aplicación de proceso (Node/Python/ASP.NET). Se ejecuta como el
 * usuario sin privilegios del sitio. Juego de caracteres restringido: sin
 * $, %, comillas, ; | & ` ni saltos de línea, para que no pueda alterar la
 * unidad systemd ni introducir expansión de shell.
 */
export const APP_COMMAND_RE = /^[A-Za-z0-9 _./:=@+,-]{1,300}$/;
export const APP_COMMAND_FIRST = ['node', 'npm', 'pnpm', 'yarn', 'npx', 'python3', 'python', 'gunicorn', 'uvicorn', 'bun', 'dotnet'];

export const appCommandSchema = z
  .string()
  .trim()
  .regex(APP_COMMAND_RE, 'Caracteres no permitidos en el comando')
  .refine((c) => {
    const first = c.split(/\s+/)[0] ?? '';
    return APP_COMMAND_FIRST.includes(first) || /^(\.\/)?(venv\/bin|\.venv\/bin|node_modules\/\.bin)\/[A-Za-z0-9_.-]+$/.test(first);
  }, `El comando debe comenzar con: ${APP_COMMAND_FIRST.join(', ')} o un ejecutable de venv/node_modules`);

/** ASP.NET: se ejecuta la DLL publicada, con una ruta relativa a app/. */
const DOTNET_COMMAND_RE = /^dotnet ([A-Za-z0-9_][A-Za-z0-9_./-]*\.dll)( |$)/;

/** DLL que arranca un comando de ASP.NET; null si el comando no es válido. */
export function dotnetAssembly(command: string): string | null {
  const dll = DOTNET_COMMAND_RE.exec(command.trim())?.[1];
  return dll && isSafeRelativePath(dll) ? dll : null;
}

/** "dotnet" es exclusivo de los sitios ASP.NET (así no se esquivan los límites del plan). */
export function commandFitsType(type: string, command: string): boolean {
  return type === 'aspnet' ? dotnetAssembly(command) !== null : command.trim().split(/\s+/)[0] !== 'dotnet';
}

export const COMMAND_MISMATCH = 'ASP.NET usa «dotnet Aplicacion.dll»; los demás tipos no admiten dotnet';

/** Destino de proxy: http(s)://host:puerto[/ruta] con host loopback, IP o dominio válido. */
export const proxyTargetSchema = z
  .string()
  .trim()
  .regex(/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|[a-z0-9.-]+):\d{1,5}(\/[A-Za-z0-9._~/-]*)?$/, 'Destino inválido (ej. http://127.0.0.1:3000)');

export const docRootSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._/-]+$/, 'Ruta inválida')
  .refine((p) => isSafeRelativePath(p) && !p.startsWith('.'), 'Ruta inválida');

/** Carpetas de cada sitio que no sirven como carpeta de un proyecto: las del sistema y las públicas. */
const NOT_PROJECT_DIRS = ['logs', 'tmp', 'acme', 'backups', 'process', 'public', 'public_html'];

/**
 * Carpeta privada de un proyecto (desde donde se ejecuta o se compila), relativa a la raíz del
 * sitio. El nombre lo elige el usuario; sin espacios porque va en la unidad de systemd.
 */
export const appDirSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}(\/[A-Za-z0-9_][A-Za-z0-9._-]{0,63}){0,3}$/, 'Nombre de carpeta no válido (sin espacios; p. ej. mi-proyecto)')
  .refine((p) => !NOT_PROJECT_DIRS.includes(p.split('/')[0]!), 'Use una carpeta propia, fuera de las públicas y de las del sistema');

/** Nombre de un proyecto dentro de deploy/. */
export const projectNameSchema = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/, 'Nombre de proyecto no válido (sin espacios ni barras)');

/** Carpetas privadas de cada sitio: nunca pueden publicarse. */
export function isPrivateDocRoot(docRoot: string): boolean {
  return ['deploy', 'process'].includes(docRoot.split('/').filter((s) => s && s !== '.')[0] ?? '');
}

export const siteSpecSchema = z.object({
  /** Cuenta propietaria del dominio: decide su carpeta en /home. */
  owner: z.object({ id: z.string().uuid(), name: z.string().regex(/^[a-z0-9._-]{1,32}$/) }).nullable().optional(),
  slug: slugSchema,
  domain: domainSchema,
  aliases: z.array(domainSchema).max(50).default([]),
  type: z.enum(SITE_TYPES),
  docRoot: docRootSchema,
  phpVersion: phpVersionSchema.nullable().default(null),
  appPort: appPortSchema.nullable().default(null),
  /** Límite de memoria del plan; null = el predeterminado del servidor. */
  appMemoryMb: z.number().int().min(64).max(65536).nullable().optional(),
  appCommand: appCommandSchema.nullable().default(null),
  appDir: appDirSchema.default('app'),
  proxyTarget: proxyTargetSchema.nullable().default(null),
  enabled: z.boolean().default(true),
  ssl: z
    .object({ certPath: z.string().regex(/^\/[A-Za-z0-9._/-]+$/), keyPath: z.string().regex(/^\/[A-Za-z0-9._/-]+$/) })
    .nullable()
    .default(null),
  forceHttps: z.boolean().default(true),
  /** Cuenta propietaria (límites de recursos); null = sitio del servidor. */
  account: accountLimitsSchema.nullable().optional(),
  /** Disco del plan superado: el sitio queda en solo lectura. */
  readOnly: z.boolean().optional(),
  /** Tope de disco por sitio si el sistema de archivos tiene cuotas activas. */
  diskQuotaMb: z.number().int().min(1).max(100_000_000).nullable().optional(),
  /** Tráfico mensual del plan agotado: el sitio responde 509. */
  overTraffic: z.boolean().optional(),
  phpSettings: phpSettingsSchema.optional(),
  nodeVersion: z.string().regex(/^\d{2}$/).nullable().optional(),
  dotnetVersion: z.enum(DOTNET_VERSIONS).nullable().optional(),
  webServer: z.enum(['nginx', 'apache']).optional(),
  apachePort: appPortSchema.nullable().optional(),
  clientMaxBodyMb: z.number().int().min(1).max(1100).default(64),
  /** Extensiones de PHP que este sitio no carga. */
  phpExtensionsOff: z.array(z.string().regex(/^[A-Za-z0-9_]{1,40}$/)).max(200).default([]),
  /** Extensiones desactivadas por la administración en cada versión de PHP. */
  phpExtensionsOffByVersion: z.record(z.string(), z.array(z.string().regex(/^[A-Za-z0-9_]{1,40}$/)).max(200)).default({}),
  /** Aplicaciones instaladas en subcarpetas (o la raíz) que necesitan reglas propias de Nginx. */
  apps: z.array(appBindingSchema).max(20).default([]),
});
export type SiteSpec = z.infer<typeof siteSpecSchema>;

export interface RenderPaths {
  /** Nginx ≥ 1.25.1: usar la directiva "http2 on". */
  http2Directive?: boolean;
  siteDir: string;
  phpFpmSocket?: string | null;
  /** El servidor tiene el mapa $dp_attack (dogpanel-guard.conf). */
  attackGuard?: boolean;
}

function serverNames(spec: SiteSpec): string {
  return [spec.domain, ...spec.aliases].join(' ');
}

function locationBlock(spec: SiteSpec, paths: RenderPaths): string {
  const root = `${paths.siteDir}/${spec.docRoot}`;
  const common = `    root ${root};\n    index index.html index.htm${SITE_TYPE_INFO[spec.type].runtime === 'php' ? ' index.php' : ''};\n`;
  switch (spec.type) {
    case 'static':
      return `${common}\n    location / {\n        try_files $uri $uri/ =404;\n    }\n`;
    case 'react':
      return `${common}\n    location /assets/ {\n        expires 30d;\n        add_header Cache-Control "public, immutable";\n        try_files $uri =404;\n    }\n\n    location / {\n        try_files $uri $uri/ /index.html;\n    }\n`;
    case 'php':
    case 'laravel':
    case 'wordpress': {
      const sock = paths.phpFpmSocket ?? '/run/php/php-fpm.sock';
      const front = spec.type === 'php' ? '$uri $uri/ =404' : '$uri $uri/ /index.php?$query_string';
      const wpExtra =
        spec.type === 'wordpress' && !spec.apps.length
          ? `\n    location = /xmlrpc.php {\n        deny all;\n    }\n\n    location ~* /wp-content/uploads/.*\\.php$ {\n        deny all;\n    }\n`
          : '';
      // Las reglas de las aplicaciones van antes: entre expresiones regulares gana la primera.
      const apps = renderAppLocations(spec.apps, sock, Math.max(120, (spec.phpSettings?.maxExecutionSeconds ?? 0) + 10));
      const rootApp = spec.apps.some((a) => a.path === '');
      const rootLocation = rootApp ? '' : `\n    location / {\n        try_files ${front};\n    }\n`;
      return `${common}${apps}${rootLocation}${wpExtra}\n    location ~ \\.php$ {\n        try_files $uri =404;\n        fastcgi_split_path_info ^(.+\\.php)(/.+)$;\n        fastcgi_pass unix:${sock};\n        fastcgi_index index.php;\n        include fastcgi_params;\n        fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;\n        fastcgi_param DOCUMENT_ROOT $realpath_root;\n        fastcgi_read_timeout ${Math.max(120, (spec.phpSettings?.maxExecutionSeconds ?? 0) + 10)}s;\n    }\n`;
    }
    case 'node':
    case 'python':
    case 'aspnet':
    case 'proxy': {
      const target = spec.type === 'proxy' ? spec.proxyTarget : `http://127.0.0.1:${spec.appPort ?? 3000}`;
      return `    root ${root};\n\n    location / {\n        proxy_pass ${target};\n        proxy_http_version 1.1;\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Proto $scheme;\n        proxy_set_header Upgrade $http_upgrade;\n        proxy_set_header Connection $connection_upgrade_dp;\n        proxy_read_timeout 300s;\n    }\n`;
    }
  }
}

const COMMON_TAIL = (spec: SiteSpec, siteDir: string) => `
    client_max_body_size ${spec.clientMaxBodyMb}m;
    # Nginx lee todos los sitios: no debe seguir enlaces hacia archivos de otro propietario.
    disable_symlinks if_not_owner from=${siteDir};

    access_log ${siteDir}/logs/access.log;
    error_log ${siteDir}/logs/error.log warn;

    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    location ~ /\\.(?!well-known) {
        deny all;
    }
`;

const ACME = (siteDir: string) => `    location ^~ /.well-known/acme-challenge/ {
        root ${siteDir}/acme;
        default_type "text/plain";
        try_files $uri =404;
    }
`;

/** Solicitud maliciosa reconocida: se anota (Fail2ban bloquea la IP al leerlo) y se redirige fuera. */
export const ATTACK_GUARD = `    access_log /var/log/nginx/dogpanel-attacks.log dp_attack if=$dp_attack;
    if ($dp_attack) {
        return 302 https://www.google.com/;
    }
`;

/**
 * Genera el virtual host de Nginx de un sitio. El agente NO acepta
 * configuraciones de texto libre: siempre renderiza desde un SiteSpec validado.
 */
export function renderNginxVhost(input: SiteSpec, paths: RenderPaths): string {
  const spec = siteSpecSchema.parse(input);
  const { siteDir } = paths;
  const guard = paths.attackGuard ? ATTACK_GUARD : '';
  // Desde Nginx 1.25.1 "listen ... http2" está obsoleto y se usa la directiva "http2 on".
  const tls = paths.http2Directive
    ? `    listen 443 ssl;\n    listen [::]:443 ssl;\n    http2 on;\n`
    : `    listen 443 ssl http2;\n    listen [::]:443 ssl http2;\n`;
  const header = `# Generado por DOGPANEL — no editar manualmente (se sobrescribe).\n# Sitio: ${spec.domain} (${spec.slug}) tipo=${spec.type}\n`;
  // Un «access_log» propio anula el heredado: los bloques sin registro suyo conservan el general.
  const inherited = paths.attackGuard ? '    access_log /var/log/nginx/access.log;\n' : '';
  if (spec.overTraffic) {
    const listen = spec.ssl
      ? `${tls}    ssl_certificate ${spec.ssl.certPath};\n    ssl_certificate_key ${spec.ssl.keyPath};\n`
      : '';
    return `${header}
server {
    listen 80;
    listen [::]:80;
${listen}    server_name ${serverNames(spec)};
${guard}${inherited}${ACME(siteDir)}
    location / {
        default_type "text/plain; charset=utf-8";
        return 509 "Este sitio ha superado el trafico mensual de su plan.";
    }
}
`;
  }
  // Con Apache, Nginx solo recibe la petición (y TLS) y la entrega al Apache propio del sitio.
  const body =
    spec.webServer === 'apache' && spec.apachePort
      ? locationBlock({ ...spec, type: 'proxy', proxyTarget: `http://127.0.0.1:${spec.apachePort}` }, paths)
      : locationBlock(spec, paths);
  const tail = COMMON_TAIL(spec, siteDir);

  if (spec.ssl) {
    const redirect = spec.forceHttps
      ? `    location / {\n        return 301 https://$host$request_uri;\n    }\n`
      : body;
    return `${header}
server {
    listen 80;
    listen [::]:80;
    server_name ${serverNames(spec)};
${guard}${spec.forceHttps ? inherited : ''}${ACME(siteDir)}
${redirect}${spec.forceHttps ? '' : tail}}

server {
${tls}    server_name ${serverNames(spec)};

    ssl_certificate ${spec.ssl.certPath};
    ssl_certificate_key ${spec.ssl.keyPath};
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:dogpanel_ssl:10m;
    add_header Strict-Transport-Security "max-age=31536000" always;
${guard}${ACME(siteDir)}
${body}${tail}}
`;
  }
  return `${header}
server {
    listen 80;
    listen [::]:80;
    server_name ${serverNames(spec)};
${guard}${ACME(siteDir)}
${body}${tail}}
`;
}

/** Lanzador que carga .env sin privilegios (lo instala el instalador). */
export const APP_LAUNCHER = '/usr/lib/dogpanel/app-run';

/** Unidad systemd para una aplicación Node.js / Python / ASP.NET del sitio. */
export function renderAppUnit(opts: {
  slug: string;
  domain: string;
  user: string;
  workDir: string;
  /** Carpeta del sitio; hace falta si workDir está a más de un nivel (deploy/proyecto). */
  siteDir?: string;
  command: string;
  port: number;
  memoryMaxMb: number;
  /** PATH del proceso: debe incluir el Node.js del panel (puede ser privado, fuera del PATH). */
  path?: string;
  slice?: string | null;
  readOnly?: boolean;
  /** Solo ASP.NET: versión de .NET del sitio. */
  dotnetVersion?: DotnetVersion | null;
}): string {
  const cmd = appCommandSchema.parse(opts.command);
  const [first, ...rest] = cmd.split(/\s+/);
  const exec = first && (first.includes('/') ? `${opts.workDir}/${first.replace(/^\.\//, '')}` : `/usr/bin/env ${first}`);
  // Carpeta del sitio. Se calcula aquí porque systemd rechaza rutas con "..".
  const siteDir = opts.siteDir ?? opts.workDir.replace(/\/+[^/]+\/*$/, '');
  // ASP.NET no lee PORT ni HOST. LatestPatch: recibe parches, pero nunca salta de versión.
  const dotnet = opts.dotnetVersion
    ? `# dp-dotnet: ${opts.dotnetVersion} ${dotnetAssembly(cmd)}
Environment=ASPNETCORE_URLS=http://127.0.0.1:${opts.port}
Environment=ASPNETCORE_FORWARDEDHEADERS_ENABLED=true
Environment=DOTNET_ROLL_FORWARD=LatestPatch
`
    : '';
  return `# Generado por DOGPANEL — aplicación de ${opts.domain}
# dp-port: ${opts.port} ${opts.user}
# dp-appdir: ${opts.workDir.slice(siteDir.length + 1)}
[Unit]
Description=DOGPANEL app ${opts.domain}
After=network.target dogpanel-netguard.service
Wants=dogpanel-netguard.service

[Service]
Type=simple
User=${opts.user}
Group=${opts.user}
${opts.slice ? `Slice=${opts.slice}\n` : ''}SocketBindAllow=tcp:${opts.port}
SocketBindDeny=tcp:10000-29999
WorkingDirectory=${opts.workDir}
Environment=PORT=${opts.port}
Environment=HOST=127.0.0.1
Environment=NODE_ENV=production
# El usuario del sitio no puede escribir en la raíz del sitio: cachés de npm/pip y similares van a tmp/.
Environment=HOME=${siteDir}/tmp
${opts.path ? `Environment=PATH=${opts.path}\n` : ''}${dotnet}# Sin búfer: la salida de Python llega a app.log al momento.
Environment=PYTHONUNBUFFERED=1
# .env lo lee el lanzador, ya con el usuario del sitio. systemd no debe leerlo: lo haría como
# root y un enlace simbólico le entregaría las variables de otro cliente.
ExecStart=${[APP_LAUNCHER, `${opts.workDir}/.env`, exec, ...rest].join(' ')}
Restart=on-failure
RestartSec=5
MemoryMax=${opts.memoryMaxMb}M
TasksMax=256
# No ver los procesos de otros usuarios (systemd 247+; versiones anteriores lo ignoran).
ProtectProc=invisible
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
${homeDirectives(siteDir, opts.readOnly ?? false).join('\n')}
ReadWritePaths=${opts.readOnly ? `${siteDir}/tmp` : siteDir}
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictSUIDSGID=true
StandardOutput=append:${siteDir}/logs/app.log
StandardError=append:${siteDir}/logs/app.log

[Install]
WantedBy=multi-user.target
`;
}

export function appUnitName(slug: string): string {
  return `dogpanel-app-${slug}.service`;
}
