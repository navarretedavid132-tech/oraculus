# ORACULUS web y aprendizaje automático

## Ejecutar en la nube

La interfaz ya usa diseño adaptable para celular y el servidor acepta `PORT` y `HOST`. `render.yaml` prepara un servicio Node en Render:

- Comando de instalación: `npm ci --omit=dev`
- Comando de inicio: `npm start`
- Comprobación: `/api/health`
- El servicio debe escuchar en `0.0.0.0`; Render entrega una URL HTTPS que se puede abrir desde el teléfono.

Para publicarlo se necesita subir este proyecto a un repositorio Git privado o público y conectarlo a Render. No se debe publicar el archivo de datos `data/forecast-learning.json` ni credenciales.

## Persistencia

El registro local se guarda en `ORACULUS_DATA_DIR/forecast-learning.json`. En escritorio Electron se guarda bajo la carpeta de datos de usuario. En un servidor, `ORACULUS_DATA_DIR` debe apuntar a almacenamiento persistente para conservar el historial entre reinicios.

El servicio gratuito de Render sirve para revisar la web, pero duerme tras inactividad y su sistema de archivos es temporal. Para que el autoajuste conserve resultados en Render hay que asociar un disco persistente a un servicio compatible o configurar una base de datos persistente. No se activa una opción con cobro desde este proyecto.

## Qué aprende

ORACULUS registra las selecciones que llegó a mostrar, consulta el marcador final desde ESPN o los calendarios oficiales ANFP que ya usa, y mide si la selección fue acertada. Recalibra porcentajes por deporte, tipo de pronóstico y rango inicial de probabilidad, con suavizado para limitar el efecto de muestras pequeñas. Solo empieza a mover un rango tras reunir 12 resultados evaluables en esa categoría. Los mercados cuyo resultado no pueda comprobarse desde el marcador quedan fuera del aprendizaje.

Es una recalibración de probabilidades a partir de errores y aciertos observados; no demuestra que el pronóstico sea seguro ni cambia automáticamente variables cuya contribución no esté medida por el modelo.
