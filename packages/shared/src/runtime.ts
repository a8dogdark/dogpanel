import { z } from 'zod';
import { effectivePostMb, type PhpSettings } from './php.js';

/**
 * Ejecución aislada de cada sitio: grupo de recursos por cuenta (cgroups), PHP-FPM propio,
 * tareas cron como unidades systemd y reglas de red entre clientes.
 */

/** Grupo de recursos de una cuenta: todo lo que ejecutan sus sitios cuelga de él. */
export const accountLimitsSchema = z.object({
  slice: z.string().regex(/^dogpanel-a[a-f0-9]{12}\.slice$/),
  cpuPercent: z.number().int().min(5).max(6400).nullable().default(null),
  memoryMb: z.number().int().min(64).max(1_048_576).nullable().default(null),
  tasks: z.number().int().min(16).max(100_000).nullable().default(null),
});
export type AccountLimits = z.infer<typeof accountLimitsSchema>;

export const sliceName = (accountId: string): string => `dogpanel-a${accountId.replace(/-/g, '').slice(0, 12)}.slice`;

export function renderSlice(a: AccountLimits): string {
  return `# Generado por DOGPANEL — límites de una cuenta.
[Unit]
Description=DOGPANEL recursos de una cuenta

[Slice]
CPUAccounting=true
MemoryAccounting=true
TasksAccounting=true
${a.cpuPercent ? `CPUQuota=${a.cpuPercent}%\n` : ''}${a.memoryMb ? `MemoryMax=${a.memoryMb}M\n` : ''}${a.tasks ? `TasksMax=${a.tasks}\n` : ''}`;
}

/**
 * Visibilidad de /home para el código de un cliente. Si su dominio está en
 * /home/<usuario>/dominios/, /home aparece vacío salvo su propia carpeta.
 */
export function homeDirectives(siteDir: string, readOnly: boolean, extraWritable: string[] = []): string[] {
  if (!/\/dominios\/[^/]+$/.test(siteDir)) return ['ProtectHome=true'];
  if (!readOnly) return ['ProtectHome=tmpfs', `BindPaths=${siteDir}`];
  return ['ProtectHome=tmpfs', `BindReadOnlyPaths=${siteDir}`, `BindPaths=${[`${siteDir}/tmp`, ...extraWritable].join(' ')}`];
}

/** Aislamiento común de las unidades que ejecutan código del cliente. */
function sandbox(siteDir: string, readOnly: boolean, extraWritable: string[] = []): string {
  // Sobre la cuota de disco, el sitio queda en solo lectura (salvo tmp/, para las sesiones).
  const writable = [readOnly ? `${siteDir}/tmp` : siteDir, ...extraWritable].join(' ');
  return `NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
${homeDirectives(siteDir, readOnly, extraWritable).join('\n')}
ReadWritePaths=${writable}
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
# No ver los procesos de otros usuarios (systemd 247+; versiones anteriores lo ignoran).
ProtectProc=invisible
`;
}

export interface PhpRuntime {
  slug: string;
  user: string;
  siteDir: string;
  /** Binario php-fpm de la versión elegida. */
  binary: string;
  configFile: string;
  maxChildren: number;
  settings: PhpSettings;
  account: AccountLimits | null;
  readOnly: boolean;
  /** Carpeta de .ini propia del sitio cuando tiene extensiones desactivadas. */
  iniScanDir?: string | null;
}

export const PLAN_FEATURES = ['php', 'node', 'python', 'apache', 'ssl', 'databases', 'sftp', 'cron', 'backups', 'dns', 'mail'] as const;
/** Permisos que un plan NO incluye hasta que el administrador los activa. */
export const PLAN_OPT_IN = ['aspnet', 'cloudflare'] as const;
export type PlanOptIn = (typeof PLAN_OPT_IN)[number];
export type PlanFeature = (typeof PLAN_FEATURES)[number] | PlanOptIn;
export const PLAN_FEATURE_LABEL: Record<PlanFeature, string> = {
  php: 'PHP',
  node: 'Node.js',
  python: 'Python',
  aspnet: 'ASP.NET',
  cloudflare: 'Cloudflare propio',
  apache: 'Apache',
  ssl: 'Certificados SSL',
  databases: 'Bases de datos',
  sftp: 'SFTP',
  cron: 'Tareas cron',
  backups: 'Copias de seguridad',
  dns: 'Zonas DNS',
  mail: 'Correo',
};

export const NODE_VERSIONS = ['20', '22', '24'] as const;
/** Versiones de .NET (SDK y runtime de ASP.NET Core) que administra el panel. */
export const DOTNET_VERSIONS = ['8', '10'] as const;
export type DotnetVersion = (typeof DOTNET_VERSIONS)[number];
export const PHP_EXTRA_VERSIONS = ['8.1', '8.2', '8.3', '8.4'] as const;
export const PHP_EXTENSIONS = ['bcmath', 'curl', 'gd', 'intl', 'mbstring', 'mysql', 'pgsql', 'sqlite3', 'xml', 'zip', 'soap', 'imagick', 'redis', 'opcache', 'apcu', 'gmp', 'ldap'] as const;

export const phpUnitName = (slug: string): string => `dogpanel-php-${slug}.service`;
export const phpSocket = (slug: string): string => `/run/dogpanel-php-${slug}/fpm.sock`;

export function renderPhpConfig(o: PhpRuntime): string {
  const s = o.settings;
  const set = (k: string, v: string | number | boolean | undefined) => {
    if (v === undefined || v === '') return '';
    return typeof v === 'boolean' ? `php_admin_flag[${k}] = ${v ? 'on' : 'off'}\n` : `php_admin_value[${k}] = ${v}\n`;
  };
  const mb = (v: number | null | undefined) => (v === null || v === undefined ? undefined : `${v}M`);
  return `; Generado por DOGPANEL — PHP del sitio ${o.slug}
[global]
error_log = ${o.siteDir}/logs/php-error.log
daemonize = no

[${o.slug}]
; El proceso entero se ejecuta como el usuario del sitio; el servidor web entra por el grupo.
listen = ${phpSocket(o.slug)}
listen.mode = 0660
pm = ondemand
pm.max_children = ${o.maxChildren}
pm.process_idle_timeout = 30s
pm.max_requests = 500
chdir = ${o.siteDir}
${set('open_basedir', `${o.siteDir}/:/tmp/`)}${set('upload_tmp_dir', `${o.siteDir}/tmp`)}${set('session.save_path', `${o.siteDir}/tmp`)}${set('sys_temp_dir', `${o.siteDir}/tmp`)}${set('error_log', `${o.siteDir}/logs/php-error.log`)}${set('log_errors', true)}${set('disable_functions', 'exec,passthru,shell_exec,system,proc_open,popen,pcntl_exec,dl,symlink,link')}${set('memory_limit', mb(s.memoryLimitMb))}${set('upload_max_filesize', mb(s.uploadMaxMb))}${set('post_max_size', mb(effectivePostMb(s)))}${set('max_execution_time', s.maxExecutionSeconds)}${set('max_input_time', s.maxInputSeconds)}${set('max_input_vars', s.maxInputVars)}${set('max_file_uploads', s.maxFileUploads)}${set('session.gc_maxlifetime', s.sessionLifetimeSeconds)}${set('display_errors', s.displayErrors)}${set('allow_url_fopen', s.allowUrlFopen)}${set('short_open_tag', s.shortOpenTag)}${set('date.timezone', s.timezone)}security.limit_extensions = .php
`;
}

export function renderPhpUnit(o: PhpRuntime): string {
  return `# Generado por DOGPANEL — PHP-FPM del sitio ${o.slug}
[Unit]
Description=DOGPANEL PHP ${o.slug}
After=network.target

[Service]
Type=simple
User=${o.user}
Group=${o.user}
${o.account ? `Slice=${o.account.slice}\n` : ''}RuntimeDirectory=dogpanel-php-${o.slug}
RuntimeDirectoryMode=0750
UMask=0027
${o.iniScanDir ? `Environment=PHP_INI_SCAN_DIR=${o.iniScanDir}\n` : ''}ExecStart=${o.binary} --nodaemonize --fpm-config ${o.configFile}
ExecReload=/bin/kill -USR2 $MAINPID
Restart=on-failure
RestartSec=3
TasksMax=128
SocketBindDeny=tcp:10000-29999
${sandbox(o.siteDir, o.readOnly)}
[Install]
WantedBy=multi-user.target
`;
}

export const cronUnitName = (id: string): string => `dogpanel-cron-${id}.service`;

export function renderCronUnit(o: { id: string; user: string; siteDir: string; logFile: string; account: AccountLimits | null; readOnly: boolean }): string {
  return `# Generado por DOGPANEL — tarea cron ${o.id}
[Unit]
Description=DOGPANEL cron ${o.id}

[Service]
Type=oneshot
User=${o.user}
Group=${o.user}
${o.account ? `Slice=${o.account.slice}\n` : ''}ExecStart=/usr/lib/dogpanel/cron-wrapper ${o.id}
UMask=0027
TimeoutStartSec=3600
TasksMax=128
SocketBindDeny=tcp:10000-29999
${sandbox(o.siteDir, o.readOnly, [o.logFile])}`;
}

/** Reglas entre clientes: cada puerto de aplicación solo es de su dueño y del servidor web. */
export function renderNetguard(ports: Array<{ port: number; uid: number }>, webUid: number): string {
  const rules = [...ports]
    .sort((a, b) => a.port - b.port)
    .map(
      (p) => `    # conectarse: solo root, el servidor web y el propio sitio
    oifname "lo" tcp dport ${p.port} meta skuid != { 0, ${webUid}, ${p.uid} } reject with tcp reset
    # responder desde ese puerto: solo el propio sitio (nadie más puede suplantarlo)
    oifname "lo" tcp sport ${p.port} meta skuid != { 0, ${webUid}, ${p.uid} } drop
    iifname != "lo" tcp dport ${p.port} drop
`,
    )
    .join('');
  const out = rules.split('\n').filter((l) => !l.includes('iifname')).join('\n');
  const inbound = rules.split('\n').filter((l) => l.includes('iifname')).join('\n');
  return `#!/usr/sbin/nft -f
# Generado por DOGPANEL — aislamiento de puertos entre clientes.
table inet dogpanel
delete table inet dogpanel
table inet dogpanel {
  chain salida {
    type filter hook output priority 0; policy accept;
${out}
  }
  chain entrada {
    type filter hook input priority 0; policy accept;
${inbound}
  }
}
`;
}

// ───────────────────────────── Apache por sitio ─────────────────────────────

export const webUnitName = (slug: string): string => `dogpanel-web-${slug}.service`;

/**
 * Apache propio de un sitio. Nginx recibe la petición (TLS y ACME incluidos) y la entrega
 * a este Apache, que corre como el usuario del sitio: sus .htaccess no afectan a nadie más.
 */
export function renderApacheConfig(o: {
  slug: string;
  domain: string;
  port: number;
  root: string;
  siteDir: string;
  modulesDir: string;
  phpSocket: string | null;
  mimeTypes: string;
  maxBodyMb?: number;
}): string {
  const mods = ['mpm_event', 'authz_core', 'authz_host', 'authn_core', 'authn_file', 'authz_user', 'auth_basic', 'access_compat', 'dir', 'mime', 'rewrite', 'headers', 'setenvif', 'alias', 'deflate', 'expires', 'filter', 'proxy', 'proxy_fcgi', 'remoteip'];
  const run = `/run/dogpanel-web-${o.slug}`;
  // Debian compila "unixd" dentro del binario; en EL es un módulo: <IfFile> cubre ambos.
  const load = ['unixd', ...mods].map((m) => `<IfFile "${o.modulesDir}/mod_${m}.so">\n  LoadModule ${m}_module ${o.modulesDir}/mod_${m}.so\n</IfFile>`).join('\n');
  return `# Generado por DOGPANEL — Apache del sitio ${o.slug}
ServerRoot "${run}"
PidFile ${run}/httpd.pid
DefaultRuntimeDir ${run}
Mutex file:${run} default
${load}
Listen 127.0.0.1:${o.port}
ServerName ${o.domain}
ServerTokens Prod
ServerSignature Off
TraceEnable Off
ErrorLog ${o.siteDir}/logs/apache-error.log
LogLevel warn
StartServers 1
ServerLimit 2
ThreadsPerChild 16
MaxRequestWorkers 32
MinSpareThreads 4
MaxSpareThreads 16
TypesConfig ${o.mimeTypes}
DocumentRoot "${o.root}"
LimitRequestBody ${(o.maxBodyMb ?? 64) * 1048576}
RemoteIPHeader X-Forwarded-For
RemoteIPInternalProxy 127.0.0.1
SetEnvIf X-Forwarded-Proto https HTTPS=on

<Directory />
  Options SymLinksIfOwnerMatch
  AllowOverride None
  Require all denied
</Directory>
<Directory "${o.root}">
  Options SymLinksIfOwnerMatch
  AllowOverride All
  Require all granted
</Directory>
<FilesMatch "^\\.ht">
  Require all denied
</FilesMatch>
DirectoryIndex ${o.phpSocket ? 'index.php ' : ''}index.html index.htm
${
  o.phpSocket
    ? `<FilesMatch "\\.php$">
  <If "-f %{REQUEST_FILENAME}">
    SetHandler "proxy:unix:${o.phpSocket}|fcgi://localhost"
  </If>
</FilesMatch>
`
    : ''
}`;
}

export function renderApacheUnit(o: {
  slug: string;
  user: string;
  port: number;
  siteDir: string;
  binary: string;
  configFile: string;
  account: AccountLimits | null;
  readOnly: boolean;
}): string {
  return `# Generado por DOGPANEL — Apache del sitio ${o.slug}
# dp-port: ${o.port} ${o.user}
[Unit]
Description=DOGPANEL Apache ${o.slug}
After=network.target dogpanel-netguard.service
Wants=dogpanel-netguard.service

[Service]
Type=simple
User=${o.user}
Group=${o.user}
${o.account ? `Slice=${o.account.slice}\n` : ''}RuntimeDirectory=dogpanel-web-${o.slug}
RuntimeDirectoryMode=0700
UMask=0027
ExecStart=${o.binary} -DFOREGROUND -f ${o.configFile}
Restart=on-failure
RestartSec=3
TasksMax=128
SocketBindAllow=tcp:${o.port}
SocketBindDeny=tcp:10000-29999
${sandbox(o.siteDir, o.readOnly)}
[Install]
WantedBy=multi-user.target
`;
}
