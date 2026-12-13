#!/bin/sh
set -eu
cd "$(dirname "$0")/server116"
# Paper 1.16.5 (mundo activo: forest en server.properties). Java 8 si existe.
if [ -x /usr/lib/jvm/java-8-openjdk-amd64/jre/bin/java ]; then JAVA_BIN=/usr/lib/jvm/java-8-openjdk-amd64/jre/bin/java; else JAVA_BIN="$(command -v java)"; fi
echo "Usando: $JAVA_BIN"
# FIFO de consola: permite cierre limpio con `echo stop > ../paper-console.fifo`.
FIFO="$PWD/../paper-console.fifo"
rm -f "$FIFO"; mkfifo "$FIFO"
trap 'rm -f "$FIFO"' EXIT INT TERM
# Mantener el FIFO abierto para escritura (evita EOF al no haber productores).
exec 9<>"$FIFO"
"$JAVA_BIN" -Xms512M -Xmx1G -jar paper-1.16.5.jar nogui < "$FIFO"
