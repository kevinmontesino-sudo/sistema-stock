#!/bin/bash
# Sube el respaldo mas nuevo a la nube (Cloudflare R2), ENCRIPTADO. La nube nunca ve tus datos en claro.
# Necesita (todo en ~/.config/xmenosmas, carpeta privada):
#   r2.env                 -> R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_ENDPOINT, R2_BUCKET
#   clave-respaldos.txt    -> la clave para encriptar (se crea sola la primera vez; GUARDALA tambien en tu gestor de contrasenas)
# Uso:  bash respaldo-nube.sh            (lo llama solo respaldo-completo.sh despues de cada respaldo)
# Para restaurar un archivo de la nube:  bash respaldo-nube.sh --bajar NOMBRE.dump.enc   (lo deja desencriptado en ~/respaldos-stock-completos)
set -u
CONF="${CONF_DIR:-$HOME/.config/xmenosmas}"
DESTINO="${RESPALDOS_DIR:-$HOME/respaldos-stock-completos}"
LOG="$DESTINO/respaldo.log"
SSL=/usr/bin/openssl

aviso() { osascript -e "display notification \"$1\" with title \"Respaldo en la nube\"" >/dev/null 2>&1; }
falla() { echo "$(date '+%F %T') ERROR NUBE: $1" >> "$LOG"; echo "ERROR: $1" >&2; aviso "No se pudo subir el respaldo a la nube: $1"; exit 1; }

[ -f "$CONF/r2.env" ] || falla "falta $CONF/r2.env"
set -a; . "$CONF/r2.env"; set +a
[ -n "${R2_ACCESS_KEY_ID:-}" ] && [ -n "${R2_SECRET_ACCESS_KEY:-}" ] && [ -n "${R2_ENDPOINT:-}" ] && [ -n "${R2_BUCKET:-}" ] || falla "r2.env incompleto"

if [ ! -f "$CONF/clave-respaldos.txt" ]; then
  ( umask 077; "$SSL" rand -base64 32 > "$CONF/clave-respaldos.txt" )
  echo "$(date '+%F %T') Se creo la clave de encriptacion en $CONF/clave-respaldos.txt (guardarla en el gestor de contrasenas)" >> "$LOG"
fi

s3() { # s3 METODO RUTA [args de curl...]
  local m="$1" r="$2"; shift 2
  curl --silent --show-error --fail --max-time 600 --request "$m" --aws-sigv4 "aws:amz:auto:s3" --user "$R2_ACCESS_KEY_ID:$R2_SECRET_ACCESS_KEY" \
    -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" "$@" "$R2_ENDPOINT/$R2_BUCKET/$r"
}

if [ "${1:-}" = "--bajar" ]; then
  N="${2:?falta el nombre del archivo (ej. stock-2026-12-23_1106.dump.enc)}"
  case "$N" in vps/*) RUTA="$N";; *) RUTA="stock/$N";; esac   # los del servidor estan en la carpeta vps/
  B="$(basename "$N")"
  s3 GET "$RUTA" --output "$DESTINO/$B.tmp" || falla "no pude bajar $N"
  "$SSL" enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in "$DESTINO/$B.tmp" -out "$DESTINO/${B%.enc}" -pass file:"$CONF/clave-respaldos.txt" || falla "no pude desencriptar (clave equivocada?)"
  rm -f "$DESTINO/$B.tmp"; echo "Listo: $DESTINO/${B%.enc}"; exit 0
fi

ULTIMO=$(ls -t "$DESTINO"/stock-*.dump 2>/dev/null | head -1)
[ -n "$ULTIMO" ] || falla "no hay respaldos locales en $DESTINO"
NOMBRE="$(basename "$ULTIMO").enc"
TMP="$(mktemp "$DESTINO/.subiendo.XXXXXX")"; trap 'rm -f "$TMP"' EXIT
"$SSL" enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -in "$ULTIMO" -out "$TMP" -pass file:"$CONF/clave-respaldos.txt" || falla "no pude encriptar"
TAM=$(stat -f %z "$TMP")
s3 PUT "stock/$NOMBRE" --upload-file "$TMP" --output /dev/null || falla "fallo la subida de $NOMBRE"
# Se comprueba que quedo en la nube con el mismo tamano.
REMOTO=$(s3 HEAD "stock/$NOMBRE" --head 2>/dev/null | tr -d '\r' | awk 'tolower($1)=="content-length:" {print $2}')
[ "${REMOTO:-0}" = "$TAM" ] || falla "$NOMBRE quedo con tamano distinto en la nube ($REMOTO de $TAM)"
echo "$(date '+%F %T') OK NUBE $NOMBRE ($(du -h "$TMP" | cut -f1), verificado)" >> "$LOG"
echo "Subido y verificado: $NOMBRE"
