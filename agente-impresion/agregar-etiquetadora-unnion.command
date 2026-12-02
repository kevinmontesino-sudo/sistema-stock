#!/bin/bash
# DOBLE CLICK: agrega la etiquetadora Unnion LP4206D en esta Mac y le imprime una etiqueta de prueba.
# No necesita driver: el sistema le manda las etiquetas "en crudo" (TSPL). La impresora queda con el nombre "Etiquetas_Unnion_4206".
cd "$(dirname "$0")"
echo "=== Etiquetadora Unnion LP4206D en esta Mac ==="
echo "Tiene que estar enchufada por USB, ENCENDIDA y con el rollo de etiquetas puesto."
echo
TODAS=$(lpinfo -v 2>/dev/null | awk '$2 ~ /^usb:\/\// {print $2}')
CANDIDATAS=$(echo "$TODAS" | grep -iv "EPSON\|HP\|Xprinter\|TM-T\|POS-80\|POS80" | grep -v '^$')
MEJOR=$(echo "$CANDIDATAS" | grep -i "unnion\|4206")
[ -n "$MEJOR" ] && CANDIDATAS="$MEJOR"
N=$(echo "$CANDIDATAS" | grep -c .)
if [ "$N" -eq 0 ]; then
  CANDIDATAS="$TODAS"; N=$(echo "$CANDIDATAS" | grep -c .)
fi
if [ "$N" -eq 0 ]; then
  echo "No veo ninguna impresora por USB."
  echo "Revisa: cable USB de datos, impresora encendida, otro puerto USB. Despues volve a abrir este archivo."
  read -n 1 -s -r -p "Apreta una tecla para cerrar..."; exit 1
fi
if [ "$N" -eq 1 ]; then
  URI="$CANDIDATAS"
else
  echo "Veo varias impresoras USB:"; echo "$CANDIDATAS" | nl
  read -r -p "Escribi el numero de la etiquetadora Unnion y Enter: " K
  URI=$(echo "$CANDIDATAS" | sed -n "${K}p")
  [ -n "$URI" ] || { echo "Numero invalido."; read -n 1 -s -r; exit 1; }
fi
NOMBRE="Etiquetas_Unnion_4206"
echo "Impresora elegida: $URI  ->  $NOMBRE"
if ! lpadmin -p "$NOMBRE" -E -v "$URI" -m raw 2>/dev/null && ! lpadmin -p "$NOMBRE" -E -v "$URI" -m drv:///sample.drv/generic.ppd 2>/dev/null; then
  echo "Hace falta la clave de la Mac para crear la impresora:"
  sudo lpadmin -p "$NOMBRE" -E -v "$URI" -m raw || sudo lpadmin -p "$NOMBRE" -E -v "$URI" -m drv:///sample.drv/generic.ppd || { echo "No se pudo crear la impresora."; read -n 1 -s -r; exit 1; }
fi
cupsenable "$NOMBRE" 2>/dev/null; cupsaccept "$NOMBRE" 2>/dev/null
echo "Imprimiendo UNA etiqueta de prueba..."
printf 'SIZE 50 mm,30 mm\r\nGAP 3 mm,0\r\nDIRECTION 1\r\nCLS\r\nTEXT 30,60,"3",0,1,1,"X MENOS MAS"\r\nTEXT 30,120,"2",0,1,1,"PRUEBA ETIQUETA UNNION"\r\nBARCODE 30,160,"128",60,1,0,2,2,"PRUEBA001"\r\nPRINT 1\r\n' | lp -d "$NOMBRE" -o raw >/dev/null && echo "Prueba enviada: tiene que salir UNA etiqueta."
echo
if curl -s -m 3 http://127.0.0.1:9101 >/dev/null; then
  echo "El agente de impresion ESTA funcionando en esta Mac."
else
  echo "FALTA el agente de impresion: hace doble click en INSTALAR-MAC.command (esta en la misma carpeta)."
fi
echo
read -n 1 -s -r -p "Listo. Apreta una tecla para cerrar..."
