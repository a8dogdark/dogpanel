#!/bin/sh
# DOGPANEL — recarga Nginx tras renovar certificados (solo si la configuración es válida).
nginx -t >/dev/null 2>&1 && systemctl reload nginx
