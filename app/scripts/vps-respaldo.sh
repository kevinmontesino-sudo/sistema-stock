#!/bin/bash
# Respaldo diario de la base sistema_stock DENTRO del servidor (VPS). Se instala una sola vez, como root:
#     bash vps-respaldo.sh --instalar
# Despues corre solo todos los dias a las 02:30 y guarda los ultimos 14. Los archivos quedan en /root/backups/stock.
# Es la copia "de adentro". La copia "de afuera" la baja la Mac del deposito todas las noches (respaldo-completo.sh).
set -u
DESTINO=/root/backups/stock
mkdir -p "$DESTINO" && chmod 700 "$DESTINO"

if [ "${1:-}" = "--instalar" ]; then
  cp "$0" /usr/local/sbin/respaldo-stock.sh && chmod 700 /usr/local/sbin/respaldo-stock.sh
  ( crontab -l 2>/dev/null | grep -v respaldo-stock.sh; echo "30 2 * * * /usr/local/sbin/respaldo-stock.sh >> /var/log/respaldo-stock.log 2>&1" ) | crontab -
  echo "Instalado: corre todos los dias a las 02:30. Probando ahora..."
fi

CONT=$(docker ps --filter "name=evolution_postgres" --format '{{.ID}}' | head -1)
[ -n "$CONT" ] || { echo "$(date '+%F %T') ERROR: no encuentro el contenedor evolution_postgres"; exit 1; }
ARCHIVO="$DESTINO/stock-$(date +%F_%H%M).dump"
docker exec "$CONT" sh -c 'pg_dump -U "$POSTGRES_USER" -Fc sistema_stock' > "$ARCHIVO.parcial" || { rm -f "$ARCHIVO.parcial"; echo "$(date '+%F %T') ERROR: fallo pg_dump"; exit 1; }
TABLAS=$(docker exec -i "$CONT" pg_restore --list < "$ARCHIVO.parcial" 2>/dev/null | grep -c " TABLE DATA ")
[ "${TABLAS:-0}" -ge 10 ] || { rm -f "$ARCHIVO.parcial"; echo "$(date '+%F %T') ERROR: respaldo incompleto ($TABLAS tablas)"; exit 1; }
mv "$ARCHIVO.parcial" "$ARCHIVO" && chmod 600 "$ARCHIVO"
find "$DESTINO" -name 'stock-*.dump' -mtime +14 -delete
echo "$(date '+%F %T') OK $(basename "$ARCHIVO") ($(du -h "$ARCHIVO" | cut -f1), $TABLAS tablas)"

# Copia AFUERA: se encripta y se sube a la nube (Cloudflare R2), carpeta vps/. Necesita /root/.config/xmenosmas/r2.env y clave-respaldos.txt.
# Si algo falla de aca en adelante, el respaldo de arriba ya esta hecho; solo se avisa con un error en el log.
CONF=/root/.config/xmenosmas
if [ -f "$CONF/r2.env" ] && [ -f "$CONF/clave-respaldos.txt" ]; then
  set -a; . "$CONF/r2.env"; set +a
  NOMBRE="$(basename "$ARCHIVO").enc"; TMP="$ARCHIVO.enc.parcial"
  s3() { local m="$1" r="$2"; shift 2; curl --silent --show-error --fail --max-time 600 --request "$m" --aws-sigv4 "aws:amz:auto:s3" --user "$R2_ACCESS_KEY_ID:$R2_SECRET_ACCESS_KEY" -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" "$@" "$R2_ENDPOINT/$R2_BUCKET/$r"; }
  nube_falla() { rm -f "$TMP"; echo "$(date '+%F %T') ERROR NUBE: $1"; exit 2; }
  openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -in "$ARCHIVO" -out "$TMP" -pass file:"$CONF/clave-respaldos.txt" || nube_falla "no pude encriptar"
  TAM=$(stat -c %s "$TMP")
  s3 PUT "vps/$NOMBRE" --upload-file "$TMP" --output /dev/null || nube_falla "fallo la subida de $NOMBRE"
  REMOTO=$(s3 HEAD "vps/$NOMBRE" --head 2>/dev/null | tr -d '\r' | awk 'tolower($1)=="content-length:" {print $2}')
  [ "${REMOTO:-0}" = "$TAM" ] || nube_falla "$NOMBRE quedo con tamano distinto en la nube ($REMOTO de $TAM)"
  rm -f "$TMP"
  echo "$(date '+%F %T') OK NUBE vps/$NOMBRE (verificado)"
  # Aviso de "no corrio": si en r2.env hay HEALTHCHECK_URL (healthchecks.io), se avisa que termino bien; si deja de avisar, ellos te escriben.
  [ -n "${HEALTHCHECK_URL:-}" ] && curl -fsS -m 10 "$HEALTHCHECK_URL" >/dev/null 2>&1
else
  echo "$(date '+%F %T') AVISO: falta $CONF/r2.env o clave-respaldos.txt; no se sube a la nube"
fi
