Tarea para el sistema FICHA (no toques el repositorio del sistema de stock: esa parte la hace Claude).

OBJETIVO
Un botón "Separar mercadería" en la ficha que lleve al empleado, ya identificado, a la pantalla de separación del sistema de stock, sin pedirle otra contraseña.

ANTES DE PROGRAMAR, CONFIRMAME
¿Cada empleado entra a la ficha con SU PROPIO usuario (no uno compartido por local)? Si no es así, frená y avisame: sin eso no se puede saber quién es.

QUÉ HACER
1. Botón "Separar mercadería", visible para los empleados que iniciaron sesión y son de Zelarrayan, San Lorenzo o Depósito. (Quién puede entrar de verdad lo decide el sistema de stock.)
2. El botón llama a una ruta del SERVIDOR de la ficha que arma un "pase" firmado y devuelve un formulario que se envía solo, por POST, a:
   https://stock-caja-ventas.xmenosmasprendas.com/separar/entrar
   Content-Type: application/x-www-form-urlencoded, un solo campo: pase

FORMATO DEL PASE
datos = base64url( JSON UTF-8 con:
  {
    "destino": "separar",
    "empleadoId": <número: el mismo id que devuelve GET /api/empleados-activos>,
    "nombre": "<nombre del empleado>",
    "exp": <hora actual en segundos unix + 60>,
    "nonce": "<32 caracteres hexadecimales al azar, distinto cada vez>"
  }
)
firma = base64url( HMAC-SHA256( clave = PASE_SEPARAR_SECRET, mensaje = datos ) )
pase = datos + "." + firma
(base64url sin "=" de relleno)

SEGURIDAD (obligatorio)
- El pase se arma SOLO en el servidor. PASE_SEPARAR_SECRET nunca llega al navegador, no se escribe en el código ni en el repositorio, ni se muestra en logs.
- empleadoId y nombre salen de la sesión del empleado en el servidor, NUNCA de un parámetro que mande el navegador.
- El pase no va en la URL.
- Empleado dado de baja o sin sesión: no se arma ningún pase.
- No uses la llave global de automatización ni cambies las llaves que ya usa el stock (STOCK_API_KEY).

CONFIGURACIÓN
Variable de entorno nueva en la ficha: PASE_SEPARAR_SECRET. La genera y la carga Kevin en Easypanel (la misma en los dos sistemas). No inventes un valor por defecto: si falta, el botón no se muestra.

AL TERMINAR
Decime: qué archivos tocaste, qué usuarios ven el botón y cómo identificás al empleado logueado.
