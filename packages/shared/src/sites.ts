import { z } from 'zod';
import { appPortSchema, domainSchema, isSafeRelativePath, phpVersionSchema, slugSchema } from './validation.js';

export const SITE_TYPES = ['static', 'react', 'php', 'laravel', 'wordpress', 'node', 'python', 'proxy'] as const;
export type SiteType = (typeof SITE_TYPES)[number];

export const SITE_TYPE_INFO: Record<SiteType, { label: string; runtime: 'nginx' | 'php' | 'process' | 'proxy'; defaultDocRoot: string }> = {
  static: { label: 'HTML estático', runtime: 'nginx', defaultDocRoot: 'public' },
  react: { label: 'React / SPA', runtime: 'nginx', defaultDocRoot: 'public' },
  php: { label: 'PHP', runtime: 'php', defaultDocRoot: 'public' },
  laravel: { label: 'Laravel', runtime: 'php', defaultDocRoot: 'app/public' },
  wordpress: { label: 'WordPress', runtime: 'php', defaultDocRoot: 'public' },
  node: { label: 'Node.js', runtime: 'process', defaultDocRoot: 'public' },
  python: { label: 'Python (WSGI/ASGI)', runtime: 'process', defaultDocRoot: 'public' },
  proxy: { label: 'Proxy inverso', runtime: 'proxy', defaultDocRoot: 'public' },
};

/**
 * Comando de una aplicación de proceso (Node/Python). Se ejecuta como el
 * usuario sin privilegios del sitio. Juego de caracteres restringido: sin
 * $, %, comillas, ; | & ` ni saltos de línea, para que no pueda alterar la
 * unidad systemd ni introducir expansión de shell.
 */
export const APP_COMMAND_RE = /^[A-Za-z0-9 _./:=@+,-]{1,300}$/;
export const APP_COMMAND_FIRST = ['node', 'npm', 'pnpm', 'yarn', 'npx', 'python3', 'python', 'gunicorn', 'uvicorn', 'bun'];

export const appCommandSchema = z
  .string()
  .trim()
  .regex(APP_COMMAND_RE, 'Caracteres no permitidos en el comando')
  .refine((c) => {
    const first = c.split(/\s+/)[0] ?? '';
    return APP_COMMAND_FIRST.includes(first) || /^(\.\/)?(venv\/bin|\.venv\/bin|node_modules\/\.bin)\/[A-Za-z0-9_.-]+$/.test(first);
  }, `El comando debe comenzar con: ${APP_COMMAND_FIRST.join(', ')} o un ejecutable de venv/node_modules`);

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

export const siteSpecSchema = z.object({
  slug: slugSchema,
  domain: domainSchema,
  aliases: z.array(domainSchema).max(50).default([]),
  type: z.enum(SITE_TYPES),
  docRoot: docRootSchema,
  phpVersion: phpVersionSchema.nullable().default(null),
  appPort: appPortSchema.nullable().default(null),
  appCommand: appCommandSchema.nullable().default(null),
  proxyTarget: proxyTargetSchema.nullable().default(null),
  enabled: z.boolean().default(true),
  ssl: z
    .object({ certPath: z.string().regex(/^\/[A-Za-z0-9._/-]+$/), keyPath: z.string().regex(/^\/[A-Za-z0-9._/-]+$/) })
    .nullable()
    .default(null),
  forceHttps: z.boolean().default(true),
  clientMaxBodyMb: z.number().int().min(1).max(1024).default(64),
});
export type SiteSpec = z.infer<typeof siteSpecSchema>;

export interface RenderPaths {
  siteDir: string;
  phpFpmSocket?: string | null;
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
        spec.type === 'wordpress'
          ? `\n    location = /xmlrpc.php {\n        deny all;\n    }\n\n    location ~* /wp-content/uploads/.*\\.php$ {\n        deny all;\n    }\n`
          : '';
      return `${common}\n    location / {\n        try_files ${front};\n    }\n${wpExtra}\n    location ~ \\.php$ {\n        try_files $uri =404;\n        fastcgi_split_path_info ^(.+\\.php)(/.+)$;\n        fastcgi_pass unix:${sock};\n        fastcgi_index index.php;\n        include fastcgi_params;\n        fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;\n        fastcgi_param DOCUMENT_ROOT $realpath_root;\n        fastcgi_read_timeout 120s;\n    }\n`;
    }
    case 'node':
    case 'python':
    case 'proxy': {
      const target = spec.type === 'proxy' ? spec.proxyTarget : `http://127.0.0.1:${spec.appPort ?? 3000}`;
      return `    root ${root};\n\n    location / {\n        proxy_pass ${target};\n        proxy_http_version 1.1;\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Proto $scheme;\n        proxy_set_header Upgrade $http_upgrade;\n        proxy_set_header Connection $connection_upgrade_dp;\n        proxy_read_timeout 300s;\n    }\n`;
    }
  }
}

const COMMON_TAIL = (spec: SiteSpec, siteDir: string) => `
    client_max_body_size ${spec.clientMaxBodyMb}m;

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

/**
 * Genera el virtual host de Nginx de un sitio. El agente NO acepta
 * configuraciones de texto libre: siempre renderiza desde un SiteSpec validado.
 */
export function renderNginxVhost(input: SiteSpec, paths: RenderPaths): string {
  const spec = siteSpecSchema.parse(input);
  const { siteDir } = paths;
  const header = `# Generado por DOGPANEL — no editar manualmente (se sobrescribe).\n# Sitio: ${spec.domain} (${spec.slug}) tipo=${spec.type}\n`;
  const body = locationBlock(spec, paths);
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
${ACME(siteDir)}
${redirect}${spec.forceHttps ? '' : tail}}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name ${serverNames(spec)};

    ssl_certificate ${spec.ssl.certPath};
    ssl_certificate_key ${spec.ssl.keyPath};
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:dogpanel_ssl:10m;
    add_header Strict-Transport-Security "max-age=31536000" always;
${ACME(siteDir)}
${body}${tail}}
`;
  }
  return `${header}
server {
    listen 80;
    listen [::]:80;
    server_name ${serverNames(spec)};
${ACME(siteDir)}
${body}${tail}}
`;
}

/** Pool PHP-FPM dedicado por sitio, ejecutado con el usuario del sitio. */
export function renderPhpFpmPool(opts: {
  slug: string;
  user: string;
  listenSocket: string;
  listenOwner: string;
  siteDir: string;
  maxChildren: number;
}): string {
  return `; Generado por DOGPANEL — pool del sitio ${opts.slug}
[dogpanel-${opts.slug}]
user = ${opts.user}
group = ${opts.user}
listen = ${opts.listenSocket}
listen.owner = ${opts.listenOwner}
listen.group = ${opts.listenOwner}
listen.mode = 0660
pm = ondemand
pm.max_children = ${opts.maxChildren}
pm.process_idle_timeout = 30s
pm.max_requests = 500
chdir = ${opts.siteDir}
php_admin_value[open_basedir] = ${opts.siteDir}/:/tmp/
php_admin_value[upload_tmp_dir] = ${opts.siteDir}/tmp
php_admin_value[session.save_path] = ${opts.siteDir}/tmp
php_admin_value[error_log] = ${opts.siteDir}/logs/php-error.log
php_admin_flag[log_errors] = on
php_admin_value[disable_functions] = exec,passthru,shell_exec,system,proc_open,popen
security.limit_extensions = .php
`;
}

/** Unidad systemd para una aplicación Node.js / Python del sitio. */
export function renderAppUnit(opts: {
  slug: string;
  domain: string;
  user: string;
  workDir: string;
  command: string;
  port: number;
  memoryMaxMb: number;
}): string {
  const cmd = appCommandSchema.parse(opts.command);
  const [first, ...rest] = cmd.split(/\s+/);
  const exec = first && (first.includes('/') ? `${opts.workDir}/${first.replace(/^\.\//, '')}` : `/usr/bin/env ${first}`);
  return `# Generado por DOGPANEL — aplicación de ${opts.domain}
[Unit]
Description=DOGPANEL app ${opts.domain}
After=network.target

[Service]
Type=simple
User=${opts.user}
Group=${opts.user}
WorkingDirectory=${opts.workDir}
Environment=PORT=${opts.port}
Environment=HOST=127.0.0.1
Environment=NODE_ENV=production
EnvironmentFile=-${opts.workDir}/.env
ExecStart=${[exec, ...rest].join(' ')}
Restart=on-failure
RestartSec=5
MemoryMax=${opts.memoryMaxMb}M
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${opts.workDir}/..
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictSUIDSGID=true
StandardOutput=append:${opts.workDir}/../logs/app.log
StandardError=append:${opts.workDir}/../logs/app.log

[Install]
WantedBy=multi-user.target
`;
}

export function appUnitName(slug: string): string {
  return `dogpanel-app-${slug}.service`;
}
