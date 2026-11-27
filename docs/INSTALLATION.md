# Instalación en un servidor (VPS)

> **Antes de un servidor en producción**, pruebe en un VPS o máquina virtual de laboratorio con la misma distribución. Ver [COMPATIBILITY.md](COMPATIBILITY.md).

## 1. Requisitos

| Requisito | Mínimo |
|---|---|
| Sistema | Ubuntu 22.04/24.04/26.04, Debian 11/12/13, Raspberry Pi OS (Debian 11-13), Fedora ≥ 39 |
| Arquitectura | x86_64/amd64, aarch64/arm64, armv7l (ARMv6 e i386 no soportadas) |
| Init | systemd |
| RAM | 1 GB (recomendado 2 GB o swap) |
| Disco libre | 1 GB en `/opt`, 2 GB en `/var` |
| Acceso | root o sudo; conexión a los repositorios de la distribución |
| Puertos | 8443/tcp (panel, configurable); 80/443 para los sitios (Nginx) |

El instalador **se detiene sin hacer cambios** si algo no se cumple (sin systemd, arquitectura o distribución no soportada, Apache ocupando el puerto 80 sin Nginx, recursos insuficientes).

## 2. Obtener el paquete

En su equipo de desarrollo:

```bash
pnpm install && pnpm release
scp release/dogpanel-1.0.0.tar.gz release/dogpanel-1.0.0.tar.gz.sha256 usuario@SERVIDOR:
```

En el servidor:

```bash
sha256sum -c dogpanel-1.0.0.tar.gz.sha256     # debe indicar: La suma coincide / OK
tar -xzf dogpanel-1.0.0.tar.gz
cd dogpanel-1.0.0
```

> No se utiliza `curl | bash`: el instalador es un archivo local que puede leer antes de ejecutarlo.

## 3. Diagnóstico previo (sin cambios)

```bash
./installer/install.sh --check
```

No requiere root ni modifica nada. Muestra distribución, versión, arquitectura, kernel, CPU, RAM, disco (y si es SSD/HDD), virtualización, firewall, SELinux, IPs, software existente (Node.js, Nginx, Apache, PostgreSQL, MariaDB, PHP, Python, Docker, Fail2ban, SSH), instalaciones previas, perfil recomendado y conflictos.

## 4. Instalación interactiva

```bash
sudo ./installer/install.sh
```

El instalador pregunta:

1. **Perfil** LITE / STANDARD / PERFORMANCE (recomienda uno según la RAM).
2. **Puerto HTTPS** del panel (8443 por defecto; verifica que esté libre).
3. **IP de acceso** (la que usará en el navegador; se incluye en el certificado junto con todas las IPs del servidor).
   Si no hay IP pública en las interfaces, ofrece (opcionalmente) consultarla en `api.ipify.org`.
4. **Orígenes permitidos**: solo red local (CIDR detectado), solo su IP actual de SSH, IPs/CIDR concretos, o cualquier origen (exige escribir `PUBLICO`). Se aplica en Nginx (`allow/deny`) y, si acepta, en el firewall.
5. **Firewall**: si ufw/firewalld está activo, pide permiso para **añadir** una regla para el puerto del panel. Nunca activa, desactiva ni reinicia el firewall, ni borra reglas.
6. **Componentes opcionales**: certbot y Fail2ban.
7. **Administrador**: usuario, email opcional y contraseña (oculta, dos veces). Política: ≥ 12 caracteres con mayúscula, minúscula, número y símbolo, sin contener el usuario. **No existe contraseña predeterminada.**

Después muestra el resumen completo (paquetes que faltan, puertos, directorios, servicios y archivos que se crearán) y pide confirmación antes de tocar el sistema.

### Pasos que ejecuta

| # | Paso | Detalle |
|---|---|---|
| 1 | Privilegios | Exige root; los servicios del panel no se ejecutan como root (salvo el agente) |
| 2 | Compatibilidad | Distribución, arquitectura, systemd, gestor de paquetes |
| 3 | Instalaciones previas | Ofrece reparar conservando datos (para actualizar use `update.sh`) |
| 4 | Recursos | RAM, swap, disco, conflictos de puertos, artefactos del paquete |
| 5 | Dependencias | Solo las que faltan (apt/dnf). Node.js del sistema si es ≥ 20.11; si no, binario oficial de nodejs.org **verificado por SHA-256** en `/opt/dogpanel/node` (no altera el Node del sistema) |
| 6–7 | Directorios y usuario | Usuario de sistema `dogpanel` sin shell |
| 8–9 | PostgreSQL | Inicializa el clúster si es nuevo (Fedora), crea rol y BD `dogpanel`, verifica conexión *peer* |
| 10 | Entorno y secretos | `dogpanel.env` y `agent.key` (32 bytes aleatorios) |
| 11–13 | Frontend, API, agente | Copia a `/opt/dogpanel/releases/<ver>` y enlaza `current` |
| 14 | systemd | `dogpanel-agent` y `dogpanel-api` con endurecimiento |
| 15 | TLS | Certificado autofirmado ECDSA P-256 (825 días) con SAN de todas las IPs |
| 16 | Nginx | Añade `conf.d/dogpanel-panel.conf` y `conf.d/dogpanel-sites.conf`; `nginx -t` y revierte si falla |
| 17 | Firewall / SELinux | Regla del puerto del panel (si se autorizó); contextos SELinux en Fedora |
| 18–19 | Permisos y logs | Sin 777; secretos 0640/0600; logrotate; wrapper de cron; CLI `dogpanel`; Fail2ban |
| 20 | Migraciones | Esquema de base de datos |
| 21 | Administrador | Creado con hash scrypt; la contraseña se pasa por stdin y nunca se registra |
| 22–25 | Servicios y salud | Arranque, comprobación de servicios y peticiones reales a la API y a `https://127.0.0.1:PUERTO` |
| 26 | Resultado | URL, IPs, puerto, certificado (ruta y huella SHA-256), servicios, ubicaciones, comandos |

Todo se registra en `/var/log/dogpanel/install.log` (sin contraseñas).

### Instalación desatendida

```bash
umask 077; printf '%s\n' 'Una-Clave-Muy-Segura-2026!' > /root/dp-admin.pw
sudo ./installer/install.sh --yes --profile STANDARD --port 8443 \
  --access-ip 192.168.1.100 --allow 192.168.1.0/24 \
  --admin-user admin --admin-password-file /root/dp-admin.pw
shred -u /root/dp-admin.pw
```

Opciones: `./installer/install.sh --help`.

### Recuperación de una instalación fallida

Si un paso falla, el instalador indica el paso, la línea y el registro. Todos los pasos son **idempotentes**: corrija la causa y vuelva a ejecutar `install.sh` (se reanuda conservando lo hecho). Para revertir: `sudo ./installer/uninstall.sh`. Los archivos de terceros modificados (nunca se modifica `nginx.conf`) tienen copia `*.bak-<fecha>`.

## 5. Qué cambia en el servidor

| Tipo | Elemento |
|---|---|
| Paquetes (si faltan) | Debian/Ubuntu: `ca-certificates curl openssl tar xz-utils iproute2 cron logrotate procps nginx postgresql postgresql-client` (+ `certbot`, `fail2ban`). Fedora: equivalentes (`cronie`, `postgresql-server`, `policycoreutils-python-utils`…) |
| Usuarios | `dogpanel` (sistema). Por cada sitio: `dp_<sitio>`. Por cada cuenta SFTP: el usuario elegido (grupo `dogpanel-sftp`) |
| Servicios | `dogpanel-agent`, `dogpanel-api`; habilita `nginx` y `postgresql`; por sitio: `dogpanel-app-<sitio>` (Node/Python) |
| Nginx | `conf.d/dogpanel-panel.conf`, `conf.d/dogpanel-sites.conf`, `/etc/nginx/dogpanel/sites/` |
| Otros | `/etc/dogpanel/`, `/opt/dogpanel/`, `/var/lib/dogpanel`, `/var/log/dogpanel`, `/var/www/dogpanel`, `/var/backups/dogpanel`, `/usr/local/sbin/dogpanel`, `/usr/lib/dogpanel/cron-wrapper`, `/etc/logrotate.d/dogpanel`, `/etc/cron.d/dogpanel-jobs` (al crear tareas), `/etc/ssh/sshd_config.d/50-dogpanel-sftp.conf` (al crear la primera cuenta SFTP) |
| Firewall | Solo la regla del puerto del panel, si se autorizó |

**No** se modifica: `nginx.conf`, sitios Nginx existentes, `pg_hba.conf`, `sshd_config` principal, reglas de firewall existentes, Docker.

## 6. Acceso al panel por IP y HTTPS {#certificado}

Al terminar verá algo como:

```
URL:            https://192.168.1.100:8443
Certificado:    /etc/dogpanel/tls/panel.crt
Huella SHA-256: AB:CD:…
```

El certificado es **autofirmado**: el navegador mostrará una advertencia hasta que confíe en él. Compruebe que la huella del navegador coincide con la del instalador (`sudo openssl x509 -in /etc/dogpanel/tls/panel.crt -noout -fingerprint -sha256`).

### Confiar en el certificado desde un equipo cliente

Copie el certificado (es público; la clave privada nunca sale del servidor):

```bash
scp usuario@SERVIDOR:/etc/dogpanel/tls/panel.crt dogpanel.crt
```

- **Windows**: doble clic en `dogpanel.crt` → Instalar certificado → Equipo local → "Entidades de certificación raíz de confianza".
- **macOS**: `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain dogpanel.crt`
- **Linux (Debian/Ubuntu)**: `sudo cp dogpanel.crt /usr/local/share/ca-certificates/dogpanel.crt && sudo update-ca-certificates`
- **Linux (Fedora)**: `sudo cp dogpanel.crt /etc/pki/ca-trust/source/anchors/ && sudo update-ca-trust`
- **Firefox** (usa su propio almacén): Ajustes → Privacidad y seguridad → Certificados → Ver certificados → Autoridades → Importar.
- **Android/iOS**: instale el `.crt` como certificado de CA de usuario y actívelo en los ajustes de confianza.

Cierre y vuelva a abrir el navegador.

### Acceso desde otro equipo de la red local

1. El equipo debe estar dentro de los orígenes permitidos (ver `sudo dogpanel url` y `/etc/dogpanel/install.conf`, clave `DP_ALLOWED`).
2. Si el firewall estaba inactivo durante la instalación y lo activa después, permita el puerto:
   - ufw: `sudo ufw allow proto tcp from 192.168.1.0/24 to any port 8443`
   - firewalld: `sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="192.168.1.0/24" port port="8443" protocol="tcp" accept' && sudo firewall-cmd --reload`
   - nftables: `sudo nft add rule inet filter input ip saddr 192.168.1.0/24 tcp dport 8443 accept` (adapte tabla/cadena)
3. Pruebe la conexión: `curl -k https://IP:8443/api/health` → `{"ok":true,...}`.

### Acceso remoto, dominio propio y certificado de CA

- **IP pública**: vuelva a ejecutar el instalador con `--allow` incluyendo su IP o CIDR (evite `any`). En un VPS, el firewall del proveedor también debe permitir el puerto.
- **Dominio propio con Let's Encrypt** para el panel: cree un registro DNS `panel.midominio.com → IP` y emita un certificado (por ejemplo, creando el sitio `panel.midominio.com` en DOGPANEL y usando el módulo SSL). Después sustituya el certificado autofirmado por enlaces simbólicos, para que las renovaciones se apliquen solas:
  ```bash
  sudo ln -sf /etc/letsencrypt/live/panel.midominio.com/fullchain.pem /etc/dogpanel/tls/panel.crt
  sudo ln -sf /etc/letsencrypt/live/panel.midominio.com/privkey.pem  /etc/dogpanel/tls/panel.key
  sudo nginx -t && sudo systemctl reload nginx
  ```
  Acceda entonces con `https://panel.midominio.com:8443`. El instalador y el actualizador **no** sobrescriben certificados que no generaron ellos. Cualquier otro certificado de CA (PEM: cadena completa + clave) se instala igual, copiando los archivos en esas dos rutas.
- **Cambiar el puerto**: `sudo /opt/dogpanel/current/installer/install.sh --port NUEVO`.

## 7. Comprobación

```bash
sudo dogpanel doctor
sudo dogpanel status
sudo journalctl -u dogpanel-api -u dogpanel-agent -n 100
```

## 8. Siguientes pasos

1. Inicie sesión y revise **Seguridad → Firewall** y **Servicios**.
2. Instale los componentes que necesite en **Software** (PHP-FPM, MariaDB, certbot…).
3. Cree su primer sitio en **Sitios web**.
4. Programe backups en **Backups → Programación** y cópielos fuera del servidor.
