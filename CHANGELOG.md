# Cambios

## 0.2.0

**Para actualizar un bot que ya tienes:** `pnpm install`, luego `pnpm db:apply:remote` y al final `pnpm run deploy`. Se conservan tu carpeta `member/`, tu `wrangler.toml` y tus conversaciones. Ahora hace falta **Node 22.19 o más nuevo**.

### Mensajes que se perdían o se repetían
- Si la IA falla o la base de datos tiene un problema, el cliente recibe respuesta en vez de silencio.
- Los mensajes seguidos de un cliente se contestan juntos, en orden y una sola vez.
- Las respuestas largas ya no se cortan a los 30 segundos.
- Lo que escribe el cliente mientras el bot está en pausa queda registrado.
- Un cliente que insiste suma a su ticket abierto en vez de abrir otro, y al resolver el ticket el bot vuelve a contestar.
- A quien repite el mismo mensaje se le avisa y se abre un ticket, en vez de dejar de contestarle sin explicación.

### Canales
- Los webhooks comprueban quién llama y descartan los avisos duplicados.
- WhatsApp: recibos de entrega y ventana de 24 horas visibles en el panel; el número del cliente queda como contacto del lead.
- Instagram: nombre del contacto, y ya no se pierden reels, posts ni videos compartidos.
- Fotos y notas de voz se descargan bien en más proveedores.

### Respuestas y base de conocimiento
- La búsqueda devuelve el contenido y ya no descarta buenos resultados. Los archivos largos se parten.
- Al reindexar se borra lo que ya no existe.
- El catálogo entiende plurales y negaciones, y cuenta el total real.
- El bot conoce la hora de tu negocio en cada turno (`BOT_TIMEZONE`).
- Las listas y los enlaces llegan completos.

### Panel
- Borrar conversaciones, tickets y leads.
- Notas para el bot separadas de lo que lee el cliente, y un color por contacto.
- Horas y gráficas en la zona de tu negocio. El CSV abre bien en Excel.
- El chat ya no se corta en ventanas medianas.

### Modelos y dependencias
- Los bots con un modelo apagado pasan solos a su reemplazo.
- Dependencias al día, sin vulnerabilidades conocidas al publicar.

### Instalador (`forjabot` 1.1.41)
- Las instrucciones para publicar después de actualizar funcionan e incluyen la base de datos.
- Avisa si tu versión de Node es vieja.

Gracias a quienes mandaron PRs y reportes: muchos de estos arreglos son suyos.
